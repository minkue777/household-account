import { randomBytes } from "node:crypto";
import { Timestamp, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { measureCurrentInteractiveLatency } from "../../../observability/interactiveLatency";
import { isDevicePilot, matchesDevicePilot, parseDevicePublicKey, type DevicePilotKey } from "./devicePilot";
import { isDeviceOnlyHousehold, verifyKmsAccountRequest } from "./deviceOnly";
import { memberCapabilities } from "../access/firebaseAccessPersistence";

export interface KeyService {
  wrap(householdId: string, key: Buffer): Promise<string>;
  unwrap(householdId: string, wrapped: string): Promise<Buffer>;
}

export function cloudKeyService(projectId: () => string, token: () => Promise<string>): KeyService {
  async function invoke(action: "encrypt" | "decrypt", id: string, body: Record<string, string>) {
    const project = projectId();
    if (!/^[a-z][a-z0-9-]{4,29}$/.test(project)) throw new Error("PRIVATE_PROJECT_MISSING");
    const key = "projects/" + project + "/locations/asia-northeast3/keyRings/household-privacy/cryptoKeys/household-storage";
    const response = await fetch("https://cloudkms.googleapis.com/v1/" + key + ":" + action, {
      method: "POST",
      headers: { Authorization: "Bearer " + await token(), "Content-Type": "application/json" },
      body: JSON.stringify({
        ...body, additionalAuthenticatedData: Buffer.from(JSON.stringify(["household-key-v1", project, id])).toString("base64"),
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error("PRIVATE_KMS_UNAVAILABLE_" + response.status);
    const result = await response.json() as Record<string, string>;
    const value = result[action === "encrypt" ? "ciphertext" : "plaintext"];
    if (typeof value !== "string" || !value) throw new Error("PRIVATE_KMS_INVALID_RESPONSE");
    return value;
  }
  return {
    wrap: (id, key) => invoke("encrypt", id, { plaintext: key.toString("base64") }),
    unwrap: async (id, ciphertext) => Buffer.from(await invoke("decrypt", id, { ciphertext }), "base64"),
  };
}

export function protectedMetadata(data?: DocumentData): boolean {
  if (!data || (data.encryptionVersion === undefined && data.encryptedHouseholdKey === undefined)) return false;
  if (data.encryptionVersion !== 1 || typeof data.encryptedHouseholdKey !== "string" || !data.encryptedHouseholdKey) {
    throw new Error("PRIVATE_POLICY_INVALID");
  }
  return true;
}

export class HouseholdKeys {
  private readonly pending = new Map<string, Promise<Buffer | undefined>>();
  private readonly cache = new Map<string, { key: Buffer; until: number }>();

  constructor(private readonly raw: Firestore, private readonly kms: KeyService) {}

  async createMetadata(id: string) {
    if (isDeviceOnlyHousehold(id)) throw new Error("PRIVATE_DEVICE_KEY_REQUIRED");
    const encryptedHouseholdKey = await this.kms.wrap(id, randomBytes(32));
    // 새 가구 생성이 커밋되기 전에는 캐시에 키를 넣지 않습니다.
    return { encryptionVersion: 1, encryptedHouseholdKey };
  }

  async forCreation(id: string): Promise<DocumentData> {
    if (isDeviceOnlyHousehold(id)) throw new Error("PRIVATE_DEVICE_KEY_REQUIRED");
    const policy = (await this.raw.doc("operations/householdPrivacy").get()).data();
    if (!policy || policy.encryptNewHouseholds === false) return {};
    if (policy.version !== 1 || policy.encryptNewHouseholds !== true) throw new Error("PRIVATE_POLICY_INVALID");
    return this.createMetadata(id);
  }

  async forMember(id: string, uid: string, memberId: string, includeCatalog = false, devicePublicKey?: string) {
    // 매 요청에서 가구와 회원을 함께 확인합니다. 여기서 읽은 키 메타데이터는 서버 안에서만 씁니다.
    const root = this.raw.collection("households").doc(id);
    const binding = root.collection("memberships").doc(uid);
    // 기기용 묶음마다 권한을 다시 확인하되 가구·회원의 다른 설정은 내려받지 않습니다.
    const [house, member, ...extra] = await this.raw.getAll(root, binding,
      ...(includeCatalog ? [root.collection("categoryCatalog").doc("current")] : []),
      ...(devicePublicKey !== undefined ? [this.raw.doc("operations/devicePrivacyPilot")] : []),
      ...(includeCatalog ? [] : [{ fieldMask: [
        "lifecycleState", "deletedAt", "householdId", "memberId", "principalUid", "status", "capabilities",
        "encryptionVersion", "encryptedHouseholdKey", "devicePilot", "version",
      ] }]));
    const catalog = includeCatalog ? extra[0] : undefined;
    const record = house.data();
    const membership = member.data();
    if (!record || record.deletedAt != null || (record.lifecycleState ?? "active") !== "active" ||
        membership?.lifecycleState !== "active" || membership.memberId !== memberId ||
        membership.householdId !== id || !memberCapabilities(membership).includes("household.read") ||
        (membership.status !== undefined && membership.status !== "active") ||
        (membership.principalUid !== undefined && membership.principalUid !== uid)) {
      return undefined;
    }
    let pilot: DevicePilotKey | undefined;
    if (devicePublicKey !== undefined) {
      if (!matchesDevicePilot(id, extra[extra.length - 1]?.data(), record)) return;
      try { pilot = parseDevicePublicKey(devicePublicKey); }
      catch { throw new Error("DEVICE_PUBLIC_KEY_INVALID"); }
    }
    if (!protectedMetadata(record)) {
      if (isDeviceOnlyHousehold(id)) throw new Error("PRIVATE_DEVICE_KEY_REQUIRED");
      return { kind: "plain" as const, catalog };
    }
    // 기기가 키를 보유한 조회는 권한만 확인하고 캐시와 KMS에 접근하지 않습니다.
    return { kind: "protected" as const, root, loadKey: () => this.getOrLoad(id, record), catalog, pilot };
  }

  get(id: string): Promise<Buffer | undefined> {
    return this.getOrLoad(id);
  }

  private async getOrLoad(id: string, record?: DocumentData): Promise<Buffer | undefined> {
    if (isDeviceOnlyHousehold(id)) await verifyKmsAccountRequest(this.raw, id);
    const cached = this.cache.get(id);
    if (cached && cached.until > Date.now()) return cached.key;
    const pending = this.pending.get(id);
    if (pending) return pending;
    const load = this.load(id, record).finally(() => this.pending.delete(id));
    this.pending.set(id, load);
    return load;
  }

  async diagnosticExpiry(id: string, path: string, repeated: boolean) {
    if (isDeviceOnlyHousehold(id)) {
      if (!await isDevicePilot(this.raw, id)) throw new Error("PRIVATE_POLICY_INVALID");
    } else if (!await this.get(id)) return {};
    const original = repeated ? await this.raw.doc(path).get() : undefined;
    // 같은 단축어 본문을 다시 수신해도 최초 수신 시각으로부터 72시간만 보관합니다.
    const first = original?.createTime?.toMillis() ?? Date.now();
    return { privacyExpiresAt: Timestamp.fromMillis(first + 72 * 3600_000) };
  }

  private async load(id: string, record?: DocumentData) {
    const metadata = record ?? (await this.raw.collection("households").doc(id).get()).data();
    if (!metadata) throw new Error("PRIVATE_HOUSEHOLD_MISSING");
    if (!protectedMetadata(metadata)) {
      if (isDeviceOnlyHousehold(id)) throw new Error("PRIVATE_DEVICE_KEY_REQUIRED");
      return undefined;
    }
    const key = await measureCurrentInteractiveLatency("privacy-key-open",
      () => this.kms.unwrap(id, metadata.encryptedHouseholdKey));
    if (key.length !== 32) throw new Error("PRIVATE_KEY_INVALID");
    const now = Date.now();
    for (const [owner, entry] of this.cache) {
      if (entry.until <= now || this.cache.size >= 128) this.cache.delete(owner);
    }
    this.cache.set(id, { key, until: now + 300_000 });
    return key;
  }
}

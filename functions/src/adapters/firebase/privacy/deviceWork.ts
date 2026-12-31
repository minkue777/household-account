import { AsyncLocalStorage } from "node:async_hooks";
import { createDecipheriv, randomBytes } from "node:crypto";
import { Timestamp, type Firestore, type DocumentData } from "firebase-admin/firestore";
import { isDeviceOnlyHousehold, seal, usesDeviceKey } from "./deviceOnly";
import { restorePrivateValue, serializePrivateValue, fieldBytes, sealCaptureFields } from "./fieldCipher";
import { readDeviceAccess } from "./devicePilotAccess";
import { sha256 } from "../access/firebaseAccessPersistence";
import type { HouseholdCommandActor, HouseholdCommandEnvelope } from "../../../bootstrap/commands/householdCommand";

type FieldSession = Pick<DeviceWork, "read" | "write" | "publicClassificationReady"> & {
  subject: Omit<Subject, "session">;
};
const sessions = new AsyncLocalStorage<FieldSession>();
const stores = new WeakMap<Firestore, Firestore>();
const idPattern = /^[0-9a-f]{64}$/;
const error = () => new Error("DEVICE_WORK_UNAVAILABLE");

export function bindDeviceWork(db: Firestore, raw: Firestore) {
  stores.set(db, raw);
}

type Subject = { householdId: string; memberId: string; uid: string; session: string };
type Item = { path: string; mode: "seal" | "open"; fields: Record<string, unknown> };
type Job = { item: Item; resolve: (result: DocumentData) => void; reject: (reason: Error) => void };
function workRef(db: Firestore, subject: Subject) {
  const { householdId, uid, session } = subject;
  if (!idPattern.test(session) || !uid || uid.includes("/") || !isDeviceOnlyHousehold(householdId)) throw error();
  const raw = stores.get(db);
  if (!raw) throw error();
  return raw.doc(`households/${householdId}/deviceWork/${uid}/sessions/${session}`);
}

// No write access to the exchange from Firestore clients. Responses are authenticated by
// the ephemeral reply secret, which only the household device can unwrap.
export async function answerDeviceWork(db: Firestore, subject: Subject, messageId: string, answer: string) {
  if (!idPattern.test(messageId) || typeof answer !== "string" || answer.length > 850_000 ||
      !/^[A-Za-z0-9_-]{38,}$/.test(answer)) throw error();
  const ref = workRef(db, subject);
  await ref.firestore.runTransaction(async tx => {
    const data = (await tx.get(ref)).data();
    if (data?.messageId !== messageId || data.memberId !== subject.memberId ||
        !(data.expiresAt instanceof Timestamp) || data.expiresAt.toMillis() <= Date.now()) throw error();
    if (data.answer === answer) return;
    if (data.answer !== undefined) throw error();
    // 요청과 응답을 한 문서에 함께 담으면 큰 묶음은 문서 크기 제한을 넘는다.
    tx.set(ref, { messageId, memberId: subject.memberId, expiresAt: data.expiresAt, answer });
  });
}

function checkReply(item: Item, value: unknown): DocumentData {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== Object.keys(item.fields).length) throw error();
  const values = value as DocumentData;
  for (const name of Object.keys(item.fields)) {
    if (!Object.prototype.hasOwnProperty.call(values, name)) throw error();
    if (item.mode === "seal") {
      if (typeof values[name] !== "string" ||
          fieldBytes(values[name]).length !== 44 + Buffer.byteLength(JSON.stringify(item.fields[name]))) throw error();
    }
  }
  return item.mode === "seal" ? values : JSON.parse(JSON.stringify(value), restorePrivateValue);
}

export class DeviceWork {
  private pending: Job[] = [];
  private busy = false;
  private failed = false;
  private closed = false;
  private cancel?: () => void;
  private readonly reference;
  private readonly cache = new Map<string, Promise<DocumentData>>();
  private merge?: { unread: Set<string>; writes: Set<string> };
  constructor(db: Firestore, readonly subject: Subject, private readonly publicKey: string,
    readonly publicClassificationReady = false) {
    this.reference = workRef(db, subject);
  }

  // 두 원본을 기기에서 확인한 뒤에만 해당 거래와 처리 기록을 가구 공개키로 암호화합니다.
  static prepareLedgerMerge(actor: HouseholdCommandActor, command: HouseholdCommandEnvelope, target: string, source: string) {
    const work = sessions.getStore();
    if (!(work instanceof DeviceWork)) return;
    const { householdId, uid, memberId } = work.subject;
    if (actor.householdId !== householdId || actor.principalUid !== uid || actor.actingMemberId !== memberId ||
        command.command !== "ledger.merge-transactions.v1" || target === source || work.merge ||
        !target || !source || target.includes("/") || source.includes("/")) throw error();
    const ledger = `households/${householdId}/ledgerTransactions/`;
    const unread = new Set([ledger + target, ledger + source]);
    work.merge = { unread, writes: new Set([
      ...unread, ledger + "merged:" + command.commandId,
      "commandReceipts/household-finance-ledger-transformation/receipts/" + sha256(householdId + "\0" + command.commandId),
      "commandReceipts/household-command/receipts/" + sha256(uid + "\0" + command.idempotencyKey),
    ]) };
  }

  read(path: string, fields: DocumentData) {
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw error();
    // 모든 보호 필드를 삭제한 문서는 빈 맵을 가질 수 있다.
    if (!Object.keys(fields).length) return Promise.resolve({});
    const id = JSON.stringify([path, fields]);
    const existing = this.cache.get(id);
    if (existing) return existing;
    const opened = this.queue({ path, mode: "open", fields });
    this.cache.set(id, opened);
    return opened;
  }

  write(path: string, values: DocumentData) {
    if (!this.closed && !this.failed && this.merge?.unread.size === 0 && this.merge.writes.has(path)) {
      return Promise.resolve(sealCaptureFields(this.publicKey, this.subject.householdId, path, values));
    }
    return this.queue({ path, mode: "seal", fields: serializePrivateValue(values) as DocumentData });
  }

  private queue(item: Item): Promise<DocumentData> {
    if (this.failed || this.closed) return Promise.reject(error());
    return new Promise((resolve, reject) => {
      this.pending.push({ item, resolve, reject });
      if (!this.busy) {
        this.busy = true;
        setImmediate(() => void this.flush());
      }
    });
  }

  private async flush() {
    while (!this.closed && this.pending.length) {
      const group: Job[] = [];
      let bytes = 0;
      while (this.pending.length && group.length < 100) {
        const length = Buffer.byteLength(JSON.stringify(this.pending[0].item));
        if (group.length && bytes + length > 340_000) break;
        bytes += length;
        group.push(this.pending.shift()!);
      }
      try {
        if (bytes > 400_000) throw error();
        const values = await this.exchange(group.map(job => job.item));
        if (!Array.isArray(values) || values.length !== group.length) throw error();
        const checked = group.map(({ item }, i) => checkReply(item, values[i]));
        group.forEach((job, i) => {
          if (job.item.mode === "open") this.merge?.unread.delete(job.item.path);
          job.resolve(checked[i]);
        });
      } catch {
        this.failed = true;
        for (const job of [...group, ...this.pending.splice(0)]) job.reject(error());
      }
    }
    this.busy = false;
  }

  private async exchange(items: Item[]) {
    const { householdId, memberId, session, uid } = this.subject;
    const messageId = randomBytes(32).toString("hex");
    const secret = randomBytes(32);
    const expiresAt = Timestamp.fromMillis(Date.now() + 15_000);
    const aad = JSON.stringify(["device-work-v1", householdId, memberId, uid, session, messageId]);
    const ref = this.reference;
    const { packet } = seal(this.publicKey, householdId, messageId,
      JSON.stringify({ aad, secret: secret.toString("base64url"), items }));
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await ref.create({ memberId, messageId, packet, expiresAt });
      if (this.closed) throw error();
      const answer = await new Promise<string>((resolve, reject) => {
        this.cancel = () => reject(error());
        timer = setTimeout(this.cancel, 15000);
        unsubscribe = ref.onSnapshot(snapshot => {
          const data = snapshot.data();
          if (data?.messageId === messageId && typeof data.answer === "string") resolve(data.answer);
        }, () => reject(error()));
      });
      const encrypted = Buffer.from(answer, "base64url");
      if (encrypted.length <= 28) throw error();
      const cipher = createDecipheriv("aes-256-gcm", secret, encrypted.subarray(0, 12));
      cipher.setAAD(Buffer.from(aad));
      cipher.setAuthTag(encrypted.subarray(-16));
      const clear = Buffer.concat([cipher.update(encrypted.subarray(12, -16)), cipher.final()]);
      try { return JSON.parse(clear.toString("utf8")); }
      finally { clear.fill(0); }
    } finally {
      if (timer) clearTimeout(timer);
      this.cancel = undefined;
      unsubscribe?.();
      secret.fill(0);
      await ref.firestore.runTransaction(async tx => {
        if ((await tx.get(ref)).get("messageId") === messageId) tx.delete(ref);
      });
    }
  }

  close() {
    this.closed = true;
    this.cancel?.();
    this.cache.clear();
    for (const job of this.pending.splice(0)) job.reject(error());
  }
}

// 접속 시 이미 확인한 준비 상태만 재사용합니다. 기기 교환 없이 들어온 요청은 여기서 판단하지 않습니다.
export function pendingDeviceClassification(id: string) {
  const session = sessions.getStore();
  return session?.subject.householdId === id && !session.publicClassificationReady;
}

export function deviceWorkFor(id: string) {
  const active = sessions.getStore();
  if (!usesDeviceKey(id)) {
    if (active) throw error();
    return undefined;
  }
  if (!active || active.subject.householdId !== id) throw new Error("PRIVATE_DEVICE_KEY_REQUIRED");
  return active;
}

export function withDeviceFields<T>(work: FieldSession, operation: () => Promise<T>) {
  return sessions.run(work, operation);
}

export async function runDeviceWork<T>(db: Firestore, subject: Subject, operation: () => Promise<T>): Promise<T> {
  const { householdId, uid, memberId } = subject;
  const policy = await db.runTransaction(async tx => {
    const { config } = await readDeviceAccess(db, tx, householdId, uid, memberId, "authorize");
    return config.data();
  }, { readOnly: true });
  if (policy?.inboxReady !== true || typeof policy.inboxPublicKey !== "string") throw error();
  const work = new DeviceWork(db, subject, policy.inboxPublicKey, policy.publicClassificationReady === true);
  try { return await sessions.run(work, operation); }
  finally { work.close(); }
}

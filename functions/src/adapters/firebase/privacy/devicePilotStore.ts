import { createHash, randomBytes } from "node:crypto";
import { FieldPath, Timestamp, type Firestore } from "firebase-admin/firestore";
import { FirebaseHouseholdCommandMembershipAdapter } from "../commands/firebaseHouseholdCommandInfrastructure";
import { parseLocalDate, resolveSeoulMonthBoundary } from "../../../platform/shared-kernel/seoulDateTime";
import { matchesDevicePilot, parseDevicePublicKey, sealDevicePayload } from "./devicePilot";
import { isDeviceOnlyHousehold, isKmsAccount, probeInbox, seal } from "./deviceOnly";
import { wrapDeviceEnrollmentKey } from "./householdPrivacy";
import { checkDeviceMember, deviceRequest, DeviceRequestError, invalid, validDeviceId } from "./devicePilotAccess";
import { pairDevice, pairingFields } from "./devicePairing";
import { membershipGeneration } from "../access/firebaseAccessPersistence";
import { quickEditRef, takeQuickEdits } from "../payment-capture/deviceQuickEdits";

export { DeviceRequestError } from "./devicePilotAccess";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function accessDevicePilot(db: Firestore, uid: string, input: unknown) {
  const action = (input as { action?: unknown } | null)?.action;
  const quickEdit = action === "inbox" && (input as { quickEdit?: unknown }).quickEdit === true;
  const notificationsOnly = action === "settle" && (input as { notificationsOnly?: unknown }).notificationsOnly === true;
  if (action !== "visit" && action !== "page" && action !== "authorize" && action !== "probe" &&
      action !== "inbox" && action !== "apply" && action !== "settle" &&
      action !== "prepare" && action !== "confirm" && action !== "enroll" && action !== "pair") invalid();
  const request = deviceRequest(input, ["action", "householdId", "memberId",
    ...(quickEdit ? ["quickEdit"] : []),
    ...(notificationsOnly ? ["notificationsOnly"] : []),
    ...(action === "pair" ? pairingFields((input as { step?: unknown }).step) : []),
    ...(action === "enroll" ? ["devicePublicKey"] : []),
    ...(action === "apply" ? ["messageId", "body"] : []),
    ...(action === "settle" && (input as { captureFieldVersion?: unknown }).captureFieldVersion === 1
      ? ["captureFieldVersion"] : []),
    ...(action === "probe" || action === "prepare" ? ["publicKey"] : []),
    ...(action === "confirm" ? ["messageId", "proof"] : []),
    ...(action === "page" ? ["after", "devicePublicKey"] : [])]);
  const { householdId, memberId, after } = request;
  if (!validDeviceId(uid) || !validDeviceId(householdId) || !validDeviceId(memberId)) invalid();
  if (action === "page" && (typeof after !== "string" || (after && parseLocalDate(after).kind !== "success"))) invalid();

  const adapter = new FirebaseHouseholdCommandMembershipAdapter(db);
  const root = db.collection("households").doc(householdId);
  return db.runTransaction(async transaction => {
    const [config, house, binding, profile, claim] = await transaction.getAll(
      db.doc("operations/devicePrivacyPilot"), root, root.collection("memberships").doc(uid),
      root.collection("members").doc(memberId), adapter.claimReference(uid));
    const data = house.data();
    if (!matchesDevicePilot(householdId, config.data(), data) || data?.householdId !== householdId) {
      throw new DeviceRequestError("permission-denied");
    }
    const caller = await checkDeviceMember(adapter, transaction, householdId, uid, memberId, action, binding, profile, claim);
    if (action === "pair") return pairDevice(transaction, root, adapter, caller!, request);
    // 등록 기기는 매 묶음의 읽기 권한만 확인한다. 키 조회와 정산을 실행하지 않는다.
    if (action === "authorize") return { action, householdId, memberId, principalUid: uid } as const;
    if (action === "visit" || action === "enroll") {
      // 가입 시각은 회원이 입력한 날짜 대신 Firestore의 문서 생성 시각을 사용합니다.
      // 전환 준비가 끝나면 이전 인스턴스에서도 캐시와 KMS 접근 전에 최초 전달을 닫습니다.
      const { enabledAt, inboxReady } = config.data()!;
      const canEnroll = claim.exists && !isDeviceOnlyHousehold(householdId) &&
        (inboxReady === undefined || inboxReady === false) &&
        enabledAt instanceof Timestamp && enabledAt <= config.readTime &&
        binding.createTime instanceof Timestamp && binding.createTime <= enabledAt;
      if (action === "visit") {
        if (isKmsAccount(householdId, uid, memberId)) {
          if (inboxReady !== true || config.get("inboxKmsAccountHash") !== process.env.DEVICE_KMS_ACCOUNT_HASH) {
            throw new DeviceRequestError("failed-precondition");
          }
          return { action, householdId, kmsAccount: true } as const;
        }
        return { action, householdId, ...(canEnroll ? { autoEnroll: true } : {}) } as const;
      }
      let device;
      try { device = parseDevicePublicKey(request.devicePublicKey); } catch { return invalid(); }
      if (!canEnroll) throw new DeviceRequestError("failed-precondition");
      const wrappedKey = await wrapDeviceEnrollmentKey(db, householdId, uid, memberId, device);
      return { action, householdId, memberId, principalUid: uid, keyId: device.keyId, wrappedKey } as const;
    }
    if (action === "prepare" || action === "confirm") {
      // 확인 기록은 본인 계정의 준비 여부만 나타낸다. 수신 공개키와 전환 설정은 여기서 바꾸지 않는다.
      const readiness = root.collection("deviceReadiness").doc(uid);
      const now = Date.now();
      if (action === "prepare") {
        if (typeof request.publicKey !== "string") invalid();
        const messageId = randomBytes(32).toString("hex");
        const proof = randomBytes(32).toString("hex");
        const body = JSON.stringify(["device-prepare-v1", householdId, messageId, proof]);
        let packet;
        try { packet = seal(request.publicKey, householdId, messageId, body).packet; }
        catch { return invalid(); }
        transaction.set(readiness, { memberId, messageId, proofHash: digest(proof),
          keyHash: digest(request.publicKey), expiresAt: Timestamp.fromMillis(now + 120_000) });
        return { action, messageId, packet } as const;
      }
      const { messageId, proof } = request;
      if (typeof messageId !== "string" || !/^[0-9a-f]{64}$/.test(messageId) ||
          typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof)) invalid();
      const prior = (await transaction.get(readiness)).data();
      if (prior?.memberId !== memberId || prior.messageId !== messageId || prior.proofHash !== digest(proof) ||
          !(prior.expiresAt instanceof Timestamp) || prior.expiresAt.toMillis() <= now) {
        throw new DeviceRequestError("failed-precondition");
      }
      transaction.set(readiness, { memberId, keyHash: prior.keyHash, confirmedAt: Timestamp.fromMillis(now),
        expiresAt: Timestamp.fromMillis(now + 7 * 86400_000) });
      return { action, ready: true } as const;
    }
    if (action === "probe") {
      if (typeof request.publicKey !== "string") invalid();
      try { return { action, ...probeInbox(request.publicKey, householdId) } as const; }
      catch { return invalid(); }
    }
    if (action === "inbox" || action === "apply" || action === "settle") {
      const settings = config.data();
      if (!isDeviceOnlyHousehold(householdId) || isKmsAccount(householdId, uid, memberId) || settings?.inboxReady !== true ||
          typeof settings.inboxPublicKey !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(settings.inboxPublicKey)) {
        throw new DeviceRequestError("failed-precondition");
      }
      if (action === "inbox") {
        const generation = membershipGeneration(claim.exists ? claim : binding).membershipGeneration;
        // 전환 전에 받은 미처리 건을 먼저 비우고 빈 자리에 새 예외만 채웁니다.
        const [legacy, retries, pending] = await Promise.all([
          transaction.get(root.collection("deviceCaptureInbox")
            .where("status", "==", "stored").orderBy("createdAt", "asc").limit(10)),
          transaction.get(root.collection("captureSubmissionReceipts")
            .where("retryAt", ">", 0).orderBy("retryAt", "asc").limit(10)),
          quickEdit && generation ? transaction.get(quickEditRef(root, uid, memberId, generation)) : undefined,
        ]);
        const rows = [...legacy.docs, ...retries.docs].slice(0, 10).map(doc => {
          const entry = doc.data();
          if (entry.status !== "stored" || entry.householdId !== householdId || entry.messageId !== doc.id || !/^[a-f0-9]{64}$/.test(doc.id) ||
              !entry.packet || typeof entry.packet.ciphertext !== "string" || typeof entry.packet.iv !== "string" ||
              typeof entry.packet.ephemeral !== "string") throw new DeviceRequestError("failed-precondition");
          const { ephemeral, iv, ciphertext } = entry.packet;
          return { messageId: doc.id, packet: { ephemeral, iv, ciphertext } };
        });
        const quickEditIds = pending ? await takeQuickEdits(transaction, root, pending, memberId) : [];
        return { action, rows, ...(quickEditIds.length ? { quickEditIds } : {}) } as const;
      }
      if (action === "settle") return { action, householdId, memberId, ...(notificationsOnly ? { notificationsOnly: true } : {}),
        ...(request.captureFieldVersion === 1 ? { captureFieldVersion: 1 as const } : {}) } as const;
      const { messageId, body } = request;
      if (typeof messageId !== "string" || !/^[a-f0-9]{64}$/.test(messageId) ||
          typeof body !== "string" || !body || Buffer.byteLength(body) > 750_000) invalid();
      return { action, householdId, memberId, messageId, body } as const;
    }
    let pilot;
    try { pilot = parseDevicePublicKey(request.devicePublicKey); } catch { return invalid(); }
    // 날짜가 누락되거나 손상된 마감도 건너뛰지 않도록 문서 ID를 기준으로 넘깁니다.
    const query = root.collection("deviceAssetClosings").orderBy(FieldPath.documentId()).limit(10);
    const page = await transaction.get(after ? query.startAfter(after) : query);
    const rows = page.docs.map(doc => {
      const { localDate, closing } = doc.data();
      if (doc.id !== localDate || parseLocalDate(doc.id).kind !== "success" || closing?.localDate !== doc.id ||
          Object.keys(closing).length !== 6 || typeof closing.sourceCheckpoint !== "string" || !closing.sourceCheckpoint ||
          typeof closing.calculatedAt !== "string" || !Number.isFinite(Date.parse(closing.calculatedAt)) ||
          resolveSeoulMonthBoundary({ instant: closing.calculatedAt, zoneId: "Asia/Seoul" }).localDate !== doc.id ||
          !Array.isArray(closing.assets) || !Array.isArray(closing.typeKeys) || !closing.ownerDisplayNames ||
          typeof closing.ownerDisplayNames !== "object" || Array.isArray(closing.ownerDisplayNames)) {
        throw new DeviceRequestError("failed-precondition");
      }
      return { localDate: doc.id, sealed: sealDevicePayload(pilot, householdId, "asset-closing:" + doc.id, closing) };
    });
    return { action, rows } as const;
  // 최초 전달은 문서를 쓰지 않지만 키를 감쌀 때까지 전환 설정과 회원 권한의 읽기 잠금을 유지합니다.
  }, quickEdit || action === "prepare" || action === "confirm" || action === "enroll" || action === "pair"
    ? { readOnly: false } : { readOnly: true });
}

import { createHash, generateKeyPairSync } from "node:crypto";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FirebaseHouseholdCommandMembershipAdapter } from "../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";
import { categoryCatalogDocument } from "../support/category-catalog-document";
import { paymentCommand } from "../support/capture-submission-command";
import { InMemoryFirestore } from "../support/in-memory-firestore";

const id = "pilot";
const message = "국민1234승인\n10,000원\n12/18 08:50 합성가맹점";
const rejection = "새 형식 승인 4,200원";
const diagnostic = {
  packageName: "com.android.mms", title: "발신자", text: rejection, bigText: "", textLines: [], fullText: rejection,
  postedAtMillis: Date.parse("2026-12-18T08:50:00+09:00"),
};
const raw = {
  contractVersion: "android-raw-notification.v1", observationId: "observation.approval",
  packageName: "viva.republica.toss", notification: {
    postedAt: "2026-12-12T10:00:00+09:00", title: "토스",
    textLines: ["토스뱅크 체크카드 | 합성 가게", "10,000원 결제", "500원 캐시백"],
  },
};
const typed = {
  ...paymentCommand({ rootIdempotencyKey: "typed", originChannel: "android-notification" }).envelope,
  parser: { parserId: "kb-card-parser", parserVersion: "2.0.0" },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("../../src/config");
  vi.doUnmock("../../src/adapters/firebase/payment-capture/deviceCaptureInbox");
  vi.restoreAllMocks();
});

async function setup(householdId = id) {
  vi.resetModules();
  vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", id);
  vi.stubEnv("DEVICE_KMS_ACCOUNT_HASH", "");
  vi.stubEnv("SHORTCUT_CREDENTIAL_PEPPER", "synthetic-shortcut-fixture".repeat(2));
  vi.stubEnv("SHORTCUT_CREDENTIAL_KEY_VERSION", "fixture");
  vi.stubEnv("SHORTCUT_INSTALL_URL", "https://www.icloud.com/shortcuts/fixture");
  const memory = new InMemoryFirestore();
  const { privacyFirestore } = await import("../../src/adapters/firebase/privacy/householdPrivacy");
  const unavailable = vi.fn(async (): Promise<never> => { throw new Error("KMS_OFFLINE"); });
  const unwrap = vi.fn(async (): Promise<Buffer> => unavailable());
  const db = privacyFirestore(memory as unknown as Firestore, { wrap: unavailable, unwrap });
  memory.seed("households/" + householdId, {
    householdId, lifecycleState: "active",
    ...(householdId === id ? { encryptionVersion: 1, encryptedHouseholdKey: "fixture", devicePilot: true } : {}),
  });
  const member = { householdId, principalUid: "user", memberId: "member", lifecycleState: "active", status: "active",
    capabilities: ["household.read", "household.write"] };
  memory.seed(new FirebaseHouseholdCommandMembershipAdapter(db).claimReference("user").path, member);
  memory.seed("households/" + householdId + "/memberships/user", member);
  memory.seed("households/" + householdId + "/members/member", { ...member, linkedPrincipalUid: "user" });
  memory.seed("operations/devicePrivacyPilot", { version: 1, householdId: id, inboxReady: true,
    inboxPublicKey: generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x });
  const enqueue = vi.fn<typeof import("../../src/adapters/firebase/payment-capture/deviceCaptureInbox").enqueueDeviceCapture>()
    .mockResolvedValue("queued");
  const send = vi.fn(async (_message: unknown) => "synthetic");
  vi.doMock("../../src/config", () => ({ db, REGION: "asia-northeast3", messaging: { send } }));
  vi.doMock("../../src/adapters/firebase/payment-capture/deviceCaptureInbox", async () => ({
    ...await vi.importActual<typeof import("../../src/adapters/firebase/payment-capture/deviceCaptureInbox")>(
      "../../src/adapters/firebase/payment-capture/deviceCaptureInbox"),
    enqueueDeviceCapture: enqueue,
  }));
  const { submitCaptureEnvelope, submitAndroidRawNotification } = await import("../../src/bootstrap/firebaseCaptureSubmission");
  const { submitNotificationDiagnostic } = await import("../../src/bootstrap/firebaseNotificationDiagnostic");
  const { createFirebaseShortcutCredentialLifecycle } = await import("../../src/bootstrap/commands/shortcutCredentialHouseholdCommandHandlers");
  const issued = await createFirebaseShortcutCredentialLifecycle(db).issue({
    session: { householdId, principalUid: "user", memberId: "member", membershipState: "active", householdState: "active" },
    requestedAt: new Date().toISOString(), idempotencyKey: "issue",
  });
  if (issued.kind !== "issued") throw new Error("FIXTURE_CREDENTIAL_REQUIRED");
  const { rawCredential, credentialId } = issued;
  const { addExpenseFromMessage } = await import("../../src/bootstrap/firebaseShortcutHttp");
  const context = { auth: { uid: "user", token: {} } } as Parameters<typeof submitAndroidRawNotification.run>[1];
  async function shortcut(text: string, key = "fixture", credential = rawCredential) {
    const headers: Record<string, string> = {
      authorization: "Bearer " + credential, "content-type": "application/json", "idempotency-key": key,
    };
    const request = {
      method: "POST", ip: "192.0.2.1", get: (name: string) => headers[name],
      body: { contractVersion: "shortcut-payment.v1", message: text },
    };
    const result = { status: 0, body: undefined as unknown };
    const response = {
      set() {}, status(code: number) { result.status = code; return this; },
      send(body: unknown) { result.body = body; }, json(body: unknown) { result.body = body; },
    };
    type Args = Parameters<typeof addExpenseFromMessage>;
    await addExpenseFromMessage(request as unknown as Args[0], response as unknown as Args[1]);
    return result;
  }
  return { memory, unavailable, unwrap, db, enqueue, context, credentialId, shortcut, send, submitNotificationDiagnostic,
    submitCaptureEnvelope, submitAndroidRawNotification };
}

function allowAccount(memory: InMemoryFirestore, uid = "user", memberId = "member") {
  const inboxKmsAccountHash = createHash("sha256").update(JSON.stringify([id, uid, memberId])).digest("hex");
  vi.stubEnv("DEVICE_KMS_ACCOUNT_HASH", inboxKmsAccountHash);
  const path = "operations/devicePrivacyPilot";
  memory.seed(path, { ...memory.document(path), inboxKmsAccountHash });
}

describe("기기 전용 가구에서 지정된 발신자의 자동 결제", () => {
  it("본인 Android 신·구 버전과 단축어 지출을 바로 암호화 저장하고 알림 실패도 중복 없이 재시도한다", async () => {
    const { db, memory, context, unwrap, enqueue, send, shortcut, submitCaptureEnvelope, submitAndroidRawNotification } = await setup();
    allowAccount(memory);
    const { runWithKmsAccount, usesDeviceKey } = await import("../../src/adapters/firebase/privacy/deviceOnly");
    const snapshot = Object.getPrototypeOf(await memory.doc("test/snapshot").get());
    snapshot.createTime = Timestamp.fromMillis(1000);
    try {
      unwrap.mockResolvedValue(Buffer.alloc(32, 9));
      await runWithKmsAccount(id, "user", "member", async () => {
        const root = db.collection("households").doc(id);
        await root.collection("categoryCatalog").doc("current").set(
          categoryCatalogDocument(id, [{ categoryId: "etc" }], { defaultCategoryId: "etc" }));
        for (const companyLabel of ["국민", "토스"]) {
          await root.collection("registeredCards").doc(companyLabel).set({
            householdId: id, ownerMemberId: "member", companyLabel,
            ...(companyLabel === "국민" ? { lastFour: "1234" } : {}),
          });
        }
      });
      await expect(submitAndroidRawNotification.run(raw, context)).resolves.toMatchObject({
        result: { completion: "terminal", transactionResult: { kind: "created" } },
      });
      await expect(submitCaptureEnvelope.run(typed, context)).resolves.toMatchObject({
        result: { completion: "terminal", transactionResult: { kind: "created" } },
      });
      const registeredAt = "2026-12-01T00:00:00Z";
      memory.seed("notificationEndpoints/endpoint", { householdId: id, memberId: "member", status: "active", platform: "ios-pwa",
        registrationId: "synthetic", registrationVersion: 1, bindingVersion: 1, deviceInfo: {}, fid: "test", registeredAt, lastConfirmedAt: registeredAt });
      const { FirebaseDeliveryAssuranceStore } = await import("../../src/adapters/firebase/notifications/firebaseNotificationDeliveryAdapters");
      vi.spyOn(FirebaseDeliveryAssuranceStore.prototype, "readExpensePreview").mockRejectedValueOnce(new Error("DELIVERY_UNAVAILABLE"));
      await expect(shortcut(message)).resolves.toMatchObject({ status: 503 });
      expect(send).not.toHaveBeenCalled();
      await expect(shortcut(message)).resolves.toMatchObject({ status: 200, body: { transaction: { kind: "created" } } });
      await expect(shortcut(message)).resolves.toMatchObject({ status: 200 });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        fid: "test", notification: { title: "합성가맹점 10,000원 결제" },
      }));
      expect(memory.documentsInCollection("outboxEvents")).toContainEqual(expect.objectContaining({
        value: expect.objectContaining({ payload: expect.objectContaining({ originChannel: "ios-shortcut", deviceDelivery: true }) }),
      }));
      const transactions = memory.documentsInCollection("households/" + id + "/ledgerTransactions");
      expect(transactions).toHaveLength(3);
      for (const { value } of transactions) expect(value.privateFieldsV1).toBeDefined();
      expect(JSON.stringify(transactions)).not.toMatch(/합성가맹점|합성 가게/);
      expect(usesDeviceKey(id)).toBe(true);
      expect(enqueue).not.toHaveBeenCalled();
      const config = "operations/devicePrivacyPilot";
      memory.seed(config, { ...memory.document(config), inboxKmsAccountHash: "0".repeat(64) });
      await expect(shortcut(message)).resolves.toMatchObject({ status: 403 });
      await expect(submitCaptureEnvelope.run(typed, context)).rejects.toMatchObject({ code: "permission-denied" });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      delete snapshot.createTime;
    }
  });

  it.each([["other", "member"], ["user", "other"]])("UID 또는 회원이 다른 %s/%s 지정은 단축어·Android에 적용하지 않는다", async (uid, memberId) => {
    const { memory, enqueue, context, shortcut, submitAndroidRawNotification, submitCaptureEnvelope, unwrap } = await setup();
    allowAccount(memory, uid, memberId);
    await expect(submitAndroidRawNotification.run({ ...raw, principalUid: uid }, context)).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(submitCaptureEnvelope.run({ ...typed, memberId }, context)).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(submitAndroidRawNotification.run(raw, context)).resolves.toMatchObject({ result: { deviceProcessing: "queued" } });
    await expect(submitCaptureEnvelope.run(typed, context)).resolves.toMatchObject({ result: { deviceProcessing: "queued" } });
    await expect(shortcut(message)).resolves.toMatchObject({ status: 204 });
    expect(enqueue).toHaveBeenCalledTimes(3);
    expect(unwrap).not.toHaveBeenCalled();
  });

  it("단축어 포인터 교체나 회원 쓰기 권한 회수 후에는 서버 키를 열지 않는다", async () => {
    const { memory, context, shortcut, submitAndroidRawNotification, enqueue, unwrap } = await setup();
    allowAccount(memory);
    const snapshot = Object.getPrototypeOf(await memory.doc("test/snapshot").get());
    snapshot.createTime = Timestamp.fromMillis(1000);
    try {
      const [pointer] = memory.documentsInCollection("households/" + id + "/shortcutCredentialSubjects");
      memory.seed(pointer.path, { ...pointer.value, credentialId: "replacement" });
      await expect(shortcut(message)).resolves.toMatchObject({ status: 403 });
      memory.seed(pointer.path, pointer.value);
      const binding = "households/" + id + "/memberships/user";
      memory.seed(binding, { ...memory.document(binding), capabilities: ["household.read"] });
      await expect(shortcut(message)).resolves.toMatchObject({ status: 403 });
      await expect(submitAndroidRawNotification.run(raw, context)).rejects.toMatchObject({ code: "permission-denied" });
      expect(unwrap).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      delete snapshot.createTime;
    }
  });
});

describe("기기 전용 가구의 결제 수신", () => {
  it("실제 수신함에 Android와 단축어 결제를 각각 한 번만 봉인하고 원문을 저장하지 않는다", async () => {
    const { memory, unavailable, enqueue, context, shortcut, submitAndroidRawNotification } = await setup();
    const realInbox = await vi.importActual<typeof import("../../src/adapters/firebase/payment-capture/deviceCaptureInbox")>(
      "../../src/adapters/firebase/payment-capture/deviceCaptureInbox",
    );
    enqueue.mockImplementation(realInbox.enqueueDeviceCapture);
    // 메모리 저장소에 없는 생성 시각만 보충해 실제 회원 세대 검사까지 거친다.
    const snapshot = Object.getPrototypeOf(await memory.doc("test/snapshot").get());
    snapshot.createTime = Timestamp.fromMillis(1000);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { result } = await submitAndroidRawNotification.run(raw, context);
        expect(result).toMatchObject({ completion: "terminal", deviceProcessing: "queued" });
        expect(result.quickEditPending).toBe(attempt === 0 ? true : undefined);
        await expect(shortcut(message)).resolves.toMatchObject({ status: 204 });
      }
    } finally {
      delete snapshot.createTime;
    }
    const stored = memory.documentsInCollection("households/" + id + "/deviceCaptureInbox");
    expect(stored).toHaveLength(2);
    for (const { value } of stored) expect(value).toMatchObject({ packet: { ciphertext: expect.any(String) } });
    expect(JSON.stringify(memory.paths().map(path => memory.document(path)))).not.toMatch(/합성가맹점|합성 가게|캐시백/);
    expect(memory.paths("notification_debug_logs/")).toEqual([]);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("실패 진단은 Android와 단축어 모두 파서 거절만 72시간 보관하며 KB Pay·인증·성공은 제외한다", async () => {
    const { memory, unavailable, enqueue, context, shortcut, submitNotificationDiagnostic } = await setup();
    const writes = vi.spyOn(memory, "write");
    const before = Date.now();
    await expect(submitNotificationDiagnostic.run({ ...diagnostic, text: message, fullText: message }, context))
      .resolves.toMatchObject({ result: { kind: "Skipped", reason: "PARSED" } });
    await expect(shortcut("[카드알림]\nKB Pay\n" + rejection, "kb")).resolves.toMatchObject({ status: 422 });
    await expect(shortcut("인증번호 123456", "auth")).resolves.toMatchObject({ status: 422 });
    expect(memory.paths("notification_debug_logs/")).toEqual([]);
    await expect(submitNotificationDiagnostic.run(diagnostic, context))
      .resolves.toMatchObject({ result: { kind: "Collected" } });
    await expect(shortcut(rejection)).resolves.toMatchObject({ status: 422 });
    const logs = writes.mock.calls.filter(([path]) => path.startsWith("notification_debug_logs/"));
    expect(logs).toHaveLength(2);
    for (const [, log] of logs) {
      expect(log).toMatchObject({ parserOutcome: "rejected", householdId: id, text: rejection });
      const expiresAt = (log.privacyExpiresAt as Timestamp).toMillis();
      expect(expiresAt).toBeGreaterThanOrEqual(before + 72 * 3600_000);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + 72 * 3600_000);
    }
    expect(enqueue).not.toHaveBeenCalled();
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("Android 원문과 이전 봉투는 검증한 결제만 전달하고 암호문 저장 후 전송을 종료한다", async () => {
    const { enqueue, context, submitAndroidRawNotification, submitCaptureEnvelope, unavailable, memory } = await setup();
    const reads = vi.spyOn(memory, "document");
    await expect(submitAndroidRawNotification.run(raw, context)).resolves.toEqual({
      contractVersion: "capture-submission-response.v1",
      result: { observationId: raw.observationId, completion: "terminal", deviceProcessing: "queued", quickEditPending: true },
    });
    expect(enqueue.mock.calls[0][1]).toMatchObject({
      actor: { householdId: id, actingMemberId: "member" }, rootIdempotencyKey: raw.observationId,
      envelope: { originChannel: "android-notification", paymentObservation: { amountInWon: 10000 } },
    });
    expect(JSON.stringify(enqueue.mock.calls[0][1])).not.toContain("캐시백");
    enqueue.mockResolvedValueOnce("duplicate");
    await expect(submitCaptureEnvelope.run(typed, context)).resolves.toMatchObject({ result: {
      completion: "terminal", deviceProcessing: "queued",
      transactionResult: { kind: "rejected", code: "DEVICE_PROCESSING_QUEUED" },
    } });
    expect(reads.mock.calls.every(([path]) => path.startsWith("principalMembershipClaims/"))).toBe(true);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("Android 권한·출처·진단 검사를 유지하며 저장 실패나 충돌을 처리 완료로 응답하지 않는다", async () => {
    const { enqueue, context, submitAndroidRawNotification, submitCaptureEnvelope, submitNotificationDiagnostic, memory } = await setup();
    await expect(submitAndroidRawNotification.run(raw, {} as typeof context)).rejects.toMatchObject({ code: "unauthenticated" });
    await expect(submitCaptureEnvelope.run({ ...typed, parser: { ...typed.parser, parserId: "wrong" } }, context))
      .resolves.toMatchObject({ result: { transactionResult: { kind: "rejected" } } });
    await expect(submitNotificationDiagnostic.run({
      ...diagnostic, packageName: "com.kbcard.cxh.appcard",
    }, context)).resolves.toMatchObject({ result: { kind: "Skipped" } });
    expect(memory.paths("notification_debug_logs/")).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
    enqueue.mockRejectedValueOnce(new Error("DEVICE_INBOX_UNAVAILABLE")).mockResolvedValueOnce("conflict");
    await expect(submitAndroidRawNotification.run(raw, context)).rejects.toMatchObject({ code: "internal" });
    await expect(submitAndroidRawNotification.run(raw, context)).rejects.toMatchObject({ code: "already-exists" });
  });

  it("취소 또는 결제 중복으로 잔액만 저장한 경우에는 대기 편집창을 열지 않는다", async () => {
    const { enqueue, context, submitAndroidRawNotification, submitCaptureEnvelope } = await setup();
    const cancel = { ...typed, paymentObservation: { ...typed.paymentObservation, observationType: "cancellation" } };
    const cancelled = await submitCaptureEnvelope.run(cancel, context);
    expect(cancelled.result.deviceProcessing).toBe("queued");
    expect(cancelled.result.quickEditPending).toBeUndefined();
    enqueue.mockResolvedValueOnce("balance-only");
    const duplicate = await submitAndroidRawNotification.run(raw, context);
    expect(duplicate.result.deviceProcessing).toBe("queued");
    expect(duplicate.result.quickEditPending).toBeUndefined();
  });

  it("단축어 승인과 중복은 완료 본문 없이 응답하고 동일 키의 다른 입력은 거절한다", async () => {
    const { shortcut, enqueue, memory, credentialId, unavailable } = await setup();
    await expect(shortcut(message)).resolves.toEqual({ status: 204, body: "" });
    await expect(shortcut(message)).resolves.toEqual({ status: 204, body: "" });
    await expect(shortcut(message.replace("10,000", "12,000"))).resolves.toMatchObject({ status: 409 });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [, command, submittedCredential] = enqueue.mock.calls[0];
    expect(submittedCredential).toBe(credentialId);
    expect(command.envelope).toMatchObject({ originChannel: "ios-shortcut", paymentObservation: { amountInWon: 10000 } });
    expect(JSON.stringify(command)).not.toContain(credentialId);
    expect(JSON.stringify(memory.documentsInCollection("shortcutHttpReceipts"))).not.toContain("합성가맹점");
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("전환 전에 완료한 단축어 요청은 암호화된 이전 결과를 열거나 다시 저장하지 않는다", async () => {
    const { shortcut, enqueue, memory, unavailable } = await setup();
    await expect(shortcut(message)).resolves.toMatchObject({ status: 204 });
    const [{ path, value }] = memory.documentsInCollection("shortcutHttpReceipts");
    const { deviceReceipt: _deviceReceipt, ...common } = value;
    const legacy = { ...common, privateHouseholdIdV1: id, privateFieldsV1: { result: "offline" } };
    memory.seed(path, legacy);
    enqueue.mockClear();
    await expect(shortcut(message)).resolves.toEqual({ status: 204, body: "" });
    await expect(shortcut(message.replace("10,000", "12,000"))).resolves.toMatchObject({ status: 409 });
    expect(memory.document(path)).toEqual(legacy);
    expect(enqueue).not.toHaveBeenCalled();
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("단축어 인증 실패는 저장하지 않고 장애 후 같은 키로 재시도할 수 있다", async () => {
    const { shortcut, enqueue, memory, unavailable } = await setup();
    await expect(shortcut(message, "fixture", "wrong")).resolves.toMatchObject({ status: 401 });
    expect(enqueue).not.toHaveBeenCalled();
    expect(memory.paths("notification_debug_logs/")).toEqual([]);
    enqueue.mockRejectedValueOnce(new Error("DEVICE_INBOX_UNAVAILABLE"));
    await expect(shortcut(message)).resolves.toMatchObject({ status: 503 });
    await expect(shortcut(message)).resolves.toMatchObject({ status: 204 });
    expect(enqueue.mock.calls[0][1]).toEqual(enqueue.mock.calls[1][1]);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("일반 가구의 파서 거절 진단은 이전대로 유지하고 기기 설정을 조회하지 않는다", async () => {
    const { memory, shortcut, enqueue } = await setup("other");
    const reads = vi.spyOn(memory, "document");
    await expect(shortcut("지원하지 않는 알림")).resolves.toMatchObject({ status: 422 });
    expect(memory.paths("notification_debug_logs/")).toHaveLength(1);
    expect(reads.mock.calls.map(([path]) => path)).not.toContain("operations/devicePrivacyPilot");
    expect(enqueue).not.toHaveBeenCalled();
  });
});

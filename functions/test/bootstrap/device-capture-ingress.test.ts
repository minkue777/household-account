import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync } from "node:crypto";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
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
const currencyEnvelope = {
  ...typed,
  sourceEvidence: { ...typed.sourceEvidence, packageName: "gov.gyeonggi.ggcard", sourceType: "gyeonggi-local-currency" },
  parser: { parserId: "gyeonggi-local-currency-parser", parserVersion: "1.0.0" },
  paymentObservation: { ...typed.paymentObservation, cardEvidence: { companyLabel: "경기지역화폐" },
    localCurrencyType: "gyeonggi" },
  balanceObservation: { branchId: "balance-typed", currencyType: "gyeonggi", balanceInWon: 88000, observedAt: typed.observedAt },
};

function expectNoBalance(memory: InMemoryFirestore, root: string) {
  for (const collection of ["balances", root + "localCurrencyBalances", root + "balanceObservationReceipts", root + "homePreferences"]) {
    expect(memory.documentsInCollection(collection), collection).toEqual([]);
  }
  expect(memory.document(root.slice(0, -1))).not.toHaveProperty("selectedLocalCurrencyType");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("../../src/config");
  vi.doUnmock("../../src/adapters/firebase/payment-capture/deviceCapture");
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
  const enqueue = vi.fn<typeof import("../../src/adapters/firebase/payment-capture/deviceCapture").submitDeviceCapture>()
    .mockResolvedValue("queued");
  const send = vi.fn(async (_message: unknown) => "synthetic");
  vi.doMock("../../src/config", () => ({ db, REGION: "asia-northeast3", messaging: { send } }));
  vi.doMock("../../src/adapters/firebase/payment-capture/deviceCapture", async () => ({
    ...await vi.importActual<typeof import("../../src/adapters/firebase/payment-capture/deviceCapture")>(
      "../../src/adapters/firebase/payment-capture/deviceCapture"),
    submitDeviceCapture: enqueue,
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

async function readyForImmediateCapture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T10:05:01+09:00"));
  onTestFinished(() => { vi.useRealTimers(); });
  const fixture = await setup();
  const { memory, db, enqueue } = fixture;
  const snapshot = Object.getPrototypeOf(await memory.doc("test/snapshot").get());
  snapshot.createTime = Timestamp.fromMillis(1000);
  onTestFinished(() => { delete snapshot.createTime; });
  const inbox = await vi.importActual<typeof import("../../src/adapters/firebase/payment-capture/deviceCapture")>(
    "../../src/adapters/firebase/payment-capture/deviceCapture");
  enqueue.mockImplementation(inbox.submitDeviceCapture);
  const deviceKey = Buffer.alloc(32, 8);
  const info = Buffer.from(JSON.stringify(["device-inbox-private-v1", id]));
  const seed = Buffer.from(hkdfSync("sha256", deviceKey, Buffer.alloc(32), info, 32));
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), seed]),
    format: "der", type: "pkcs8" });
  memory.seed("operations/devicePrivacyPilot", { version: 1, householdId: id, inboxReady: true,
    inboxPublicKey: createPublicKey(key).export({ format: "jwk" }).x, publicClassificationReady: true });
  const root = "households/" + id + "/";
  const { categories, ...catalog } = categoryCatalogDocument(id, [{ categoryId: "etc" }, { categoryId: "food" }],
    { defaultCategoryId: "etc" });
  memory.seed(root + "categoryCatalog/current", { ...catalog, categoryOptionsVersion: catalog.catalogVersion,
    categoryOptions: categories.map(({ budgetInWon: _budget, ...row }) => row),
    privateFieldsV1: { categories: "unreadable-budget" } });
  memory.seed(root + "merchantRules/rule", { publicRuleVersion: 1, householdId: id, keyword: "합성",
    matchType: "contains", priority: 1, mapping: { categoryId: "food", merchant: "테스트 상점" } });
  for (const companyLabel of ["국민", "토스", "경기지역화폐"]) {
    memory.seed(root + "registeredCards/" + companyLabel, { householdId: id, ownerMemberId: "member", companyLabel,
      ...(companyLabel === "국민" ? { lastFour: "1234" } : {}) });
  }
  const registeredAt = "2026-12-01T00:00:00Z";
  memory.seed("notificationEndpoints/endpoint", { householdId: id, memberId: "member", status: "active", platform: "ios-pwa",
    registrationId: "synthetic", registrationVersion: 1, bindingVersion: 1, deviceInfo: {}, fid: "test", registeredAt, lastConfirmedAt: registeredAt });
  const { decodeProtectedDocument, openMap, sealField } = await import("../../src/adapters/firebase/privacy/fieldCipher");
  const { DeviceWork, runDeviceWork } = await import("../../src/adapters/firebase/privacy/deviceWork");
  const { replayDeviceCapture } = await import("../../src/bootstrap/firebaseCaptureSubmission");
  const actor = { householdId: id, principalUid: "user", actingMemberId: "member" };
  const rows = () => memory.documentsInCollection(root + "ledgerTransactions");
  const decode = (path: string) => decodeProtectedDocument(deviceKey, id, path, memory.document(path)!);
  // 앱이 열리기 전에는 기기에서 읽기/쓰기를 수행할 방법이 없습니다.
  function linkDevice() {
    vi.spyOn(DeviceWork.prototype, "read").mockImplementation(async (path, fields) => openMap(deviceKey, id, path, fields));
    vi.spyOn(DeviceWork.prototype, "write").mockImplementation(async (path, values) =>
      Object.fromEntries(Object.entries(values).map(([name, value]) => [name, sealField(deviceKey, id, path, name, value)])));
  }
  const session = { householdId: id, uid: "user", memberId: "member", session: "b".repeat(64) };
  function connect() {
    linkDevice();
    return (index = 0, originalPayload?: string) => {
      const command = enqueue.mock.calls[index][1];
      const { balanceObservation: _balance, ...envelope } = command.envelope;
      const { v1ReceiptSuffix: _suffix, ...payment } = command;
      return runDeviceWork(db, session, () => replayDeviceCapture(actor, {
        messageId: inbox.deviceCaptureMessageId(command), payload: originalPayload ?? JSON.stringify({ ...payment, envelope }),
      }));
    };
  }
  async function retryNotifications() {
    linkDevice();
    const { retryDeviceCaptureNotifications } = await import("../../src/bootstrap/firebaseNotificationOutbox");
    return runDeviceWork(db, session, () => retryDeviceCaptureNotifications(id));
  }
  const { accessDevicePilot } = await import("../../src/adapters/firebase/privacy/devicePilotStore");
  const inboxPage = (quickEdit = true) => accessDevicePilot(db, "user", {
    householdId: id, memberId: "member", action: "inbox", ...(quickEdit ? { quickEdit } : {}),
  });
  return { ...fixture, rows, decode, root, connect, inboxPage, retryNotifications };
}

describe("지정된 가구원에게만 보내는 안드로이드 경기지역화폐 잔액", () => {
  async function routed() {
    const fixture = await readyForImmediateCapture();
    const { root, memory, context, submitAndroidRawNotification } = fixture;
    const house = root.slice(0, -1);
    const route = (sourceMemberId: string) => memory.seed(house, { ...memory.document(house),
      androidBalance: { sourceMemberId, viewerMemberId: "viewer" } });
    route("member");
    memory.seed(root + "members/viewer", { householdId: id, memberId: "viewer", lifecycleState: "active" });
    const sendBalance = (observationId: string, balance: string, seconds: number, title = "잔액 안내") =>
      submitAndroidRawNotification.run({ ...raw, observationId, packageName: "gov.gyeonggi.ggcard", notification: {
        postedAt: new Date(Date.now() + seconds * 1000).toISOString(), title,
        textLines: ["테스트약국", "희망화성지역화폐_민트 총 보유 잔액 " + balance + "원"],
      } }, context);
    return { ...fixture, sendBalance, route, path: root + "localCurrencyBalances/android-viewer" };
  }

  it("아이폰이 먼저 등록한 결제와 중복이어도 안드로이드 잔액만 기기 공개키로 보관한다", async () => {
    const { shortcut, path, memory, rows, sendBalance, decode, unavailable } = await routed();
    await expect(shortcut("[카드알림]\n결제 완료 3,500원\n테스트약국\n희망화성지역화폐 총 보유 잔액 50,000원"))
      .resolves.toMatchObject({ status: 204 });
    expect(memory.document(path)).toBeUndefined();
    expect(rows()).toHaveLength(1);
    await sendBalance("android", "96,500", 0, "결제 완료 3,500원");
    expect(rows()).toHaveLength(1);
    expect(memory.document(path)).toEqual({ householdId: id, updatedAt: new Date(),
      lastObservationId: "android", privateFieldsV1: { balanceInWon: expect.any(String) } });
    expect(decode(path)).toMatchObject({ balanceInWon: 96500 });
    await shortcut("[카드알림]\n결제 완료 1,000원\n테스트카페\n희망화성지역화폐 총 보유 잔액 49,000원", "ios-next");
    expect(decode(path)).toMatchObject({ balanceInWon: 96500 });
    await sendBalance("cancel", "100,000", 1, "결제 취소 3,500원");
    expect(decode(path)).toMatchObject({ balanceInWon: 100000 });
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("시각 역전·재전송·불완전한 알림은 무시하고 0원 안내도 지출 없이 반영한다", async () => {
    const { sendBalance, path, memory, root, rows, decode, unavailable } = await routed();
    await sendBalance("latest", "1,234", 0);
    const first = memory.document(path);
    expect(decode(path)).toMatchObject({ balanceInWon: 1234 });
    await sendBalance("late", "8,765", -3);
    await sendBalance("latest", "1,234", 0);
    await sendBalance("invalid", "1,2", 1);
    await sendBalance("promotion", "2,000", 2, "(광고) 혜택 안내");
    await sendBalance("future", "3,456", 86400);
    expect(memory.document(path)).toEqual(first);
    await sendBalance("empty", "0", 3);
    expect(decode(path)).toMatchObject({ balanceInWon: 0 });
    expect(memory.documentsInCollection(root + "localCurrencyBalances")).toHaveLength(1);
    expect(rows()).toHaveLength(0);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("발신 가구원이 다르거나 수신자가 탈퇴하면 잔액을 남기지 않는다", async () => {
    const { sendBalance, path, route, memory, root } = await routed();
    route("other");
    await sendBalance("other", "3,456", 0);
    expect(memory.document(path)).toBeUndefined();
    route("member");
    memory.seed(root + "members/viewer", { householdId: id, memberId: "viewer", lifecycleState: "removed" });
    await sendBalance("removed", "3,455", 1);
    expect(memory.document(path)).toBeUndefined();
  });
});

describe("기기 방문 후 공개키만으로 처리하는 결제", () => {
  it("앱을 닫은 동안 승인·분류·상세 알림을 끝내고 기기에서 같은 지출을 다시 만들지 않는다", async () => {
    const { shortcut, memory, root, rows, decode, send, inboxPage, unavailable } = await readyForImmediateCapture();
    for (let n = 0; n < 2; n++) await expect(shortcut(message)).resolves.toEqual({ status: 204, body: "" });
    expect(rows()).toHaveLength(1);
    expect(decode(rows()[0].path)).toMatchObject({ amountInWon: 10000, merchant: "테스트 상점",
      originalMerchant: "합성가맹점", categoryId: "food" });
    expect(JSON.stringify(memory.paths().map(path => memory.document(path)))).not.toContain("합성가맹점");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ notification: { title: "테스트 상점 10,000원 결제" } }));
    expect(memory.documentsInCollection(root + "deviceCaptureInbox")).toHaveLength(0);
    expect(memory.documentsInCollection(root + "deviceCaptureDedup")).toHaveLength(0);
    expect(memory.documentsInCollection(root + "captureSubmissionReceipts")).toHaveLength(0);
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("새 Android는 즉시 등록한 승인과 예산 없는 목록을 받고, 같은 요청만 60초 이내 다시 열 수 있다", async () => {
    const { submitAndroidRawNotification, context, memory, rows, decode, inboxPage, enqueue, unavailable } = await readyForImmediateCapture();
    const request = { ...raw, nativeQuickEdit: "ab".repeat(32) };
    const time = Date.parse(raw.notification.postedAt);
    vi.setSystemTime(time);
    const { result } = await submitAndroidRawNotification.run(request, context);
    const [entry] = rows();
    const transactionId = entry.path.split("/").at(-1);
    const stored = decode(entry.path);
    expect(result).toEqual({
      observationId: raw.observationId, completion: "terminal",
      transactionResult: {
        kind: "created", transactionId, captureLineageId: stored.captureLineageId, aggregateVersion: 1, editable: true,
        quickEditSnapshot: {
          nativeQuickEdit: true, transactionId, aggregateVersion: 1, merchant: "테스트 상점", amountInWon: 10000,
          accountingDate: stored.accountingDate, localTime: stored.localTime, categoryId: "food", memo: stored.memo,
          categories: ["etc", "food"].map(categoryId => ({ categoryId, name: categoryId, color: "#123456" })),
        },
      },
    });
    expect(JSON.stringify(enqueue.mock.calls[0][1])).not.toContain(request.nativeQuickEdit);
    const documents = JSON.stringify(memory.paths().map(path => memory.document(path)));
    expect(documents).not.toContain(request.nativeQuickEdit);
    expect(documents).not.toContain("합성 가게");
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    const ignored = { observationId: raw.observationId, completion: "terminal", deviceProcessing: "queued" };
    for (const attempt of [raw, { ...request, nativeQuickEdit: "cd".repeat(32) }, { ...request, observationId: "other" }]) {
      expect((await submitAndroidRawNotification.run(attempt, context)).result).toEqual({
        ...ignored, observationId: attempt.observationId,
      });
    }
    await expect(submitAndroidRawNotification.run({ ...request, notification: { ...request.notification,
      postedAt: "2026-12-12T10:00:01+09:00" } }, context)).rejects.toMatchObject({ code: "already-exists" });
    vi.setSystemTime(time + 60_000);
    expect((await submitAndroidRawNotification.run(request, context)).result).toEqual(result);
    expect(rows()).toEqual([entry]);
    vi.setSystemTime(time + 60_001);
    expect((await submitAndroidRawNotification.run(request, context)).result).toEqual(ignored);
    vi.setSystemTime(time + 1000);
    memory.seed(entry.path, { ...entry.value, aggregateVersion: 2 });
    expect((await submitAndroidRawNotification.run(request, context)).result).toEqual(ignored);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("동시 승인마다 편집 토큰을 분리하고 같은 회원이 재가입해도 과거 승인을 열지 않는다", async () => {
    const { submitAndroidRawNotification, context, memory, rows, db, unavailable } = await readyForImmediateCapture();
    vi.setSystemTime(new Date(raw.notification.postedAt));
    const first = { ...raw, nativeQuickEdit: "aa".repeat(32) };
    const second = { ...raw, nativeQuickEdit: "bb".repeat(32), observationId: "second", notification: {
      ...raw.notification, textLines: ["토스뱅크 체크카드 | 합성 카페", "5,000원 결제"],
    } };
    const submit = (request: typeof first) => submitAndroidRawNotification.run(request, context);
    const both = await Promise.all([submit(first), submit(second)]);
    expect(both.map(response => response.result.transactionResult)).toMatchObject([
      { quickEditSnapshot: { amountInWon: 10000, nativeQuickEdit: true } },
      { quickEditSnapshot: { amountInWon: 5000, nativeQuickEdit: true } },
    ]);
    expect(await Promise.all([submit(first), submit(second)])).toEqual(both);
    const wrong = await submit({ ...first, nativeQuickEdit: second.nativeQuickEdit });
    expect(wrong.result.transactionResult).toBeUndefined();
    const claim = new FirebaseHouseholdCommandMembershipAdapter(db).claimReference("user").path;
    memory.seed(claim, { ...memory.document(claim), aggregateVersion: 2 });
    await expect(submit(first)).rejects.toMatchObject({ code: "already-exists" });
    expect(rows()).toHaveLength(2);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("Android 정상 승인은 재처리 봉투와 복호화 없이 본인 앱에 거래 ID만 한 번 돌려준다", async () => {
    const { submitAndroidRawNotification, context, memory, root, rows, decode, inboxPage, send, unavailable } = await readyForImmediateCapture();
    vi.setSystemTime(new Date(raw.notification.postedAt));
    await expect(submitAndroidRawNotification.run(raw, context)).resolves.toEqual({
      contractVersion: "capture-submission-response.v1",
      result: { observationId: raw.observationId, completion: "terminal", deviceProcessing: "queued", quickEditPending: true },
    });
    expect(rows()).toHaveLength(1);
    const [entry] = rows();
    expect(decode(entry.path)).toMatchObject({ merchant: "테스트 상점", amountInWon: 10000, categoryId: "food" });
    memory.remove(root + "registeredCards/토스");
    memory.remove(root + "categoryCatalog/current");
    for (const name of ["deviceCaptureInbox", "deviceCaptureDedup", "captureSubmissionReceipts"]) {
      expect(memory.documentsInCollection(root + name)).toHaveLength(0);
    }
    const [receipt] = memory.documentsInCollection("commandReceipts/payment-capture-ledger/receipts");
    expect(receipt.value.status).toBe("completed");
    expect(receipt.value).not.toHaveProperty("packet");
    expect(memory.document(root + "deviceSignals/captures")).toEqual({ changedAt: expect.anything() });
    await expect(inboxPage(false)).resolves.toEqual({ action: "inbox", rows: [] });
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [], quickEditIds: [entry.path.split("/").at(-1)] });
    await expect(submitAndroidRawNotification.run(raw, context)).resolves.toMatchObject({
      result: { completion: "terminal" },
    });
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    expect(rows()).toEqual([entry]);
    expect(send).not.toHaveBeenCalled();
    expect(unavailable).not.toHaveBeenCalled();
  });

  it.each(["edit", "delete", "expired", "rejoined"])("편집할 수 없는 승인(%s)은 다시 저장하거나 퀵에딧을 열지 않는다", async change => {
    const { submitAndroidRawNotification, context, memory, rows, inboxPage, send, unavailable, db } = await readyForImmediateCapture();
    vi.setSystemTime(new Date(raw.notification.postedAt));
    await submitAndroidRawNotification.run(raw, context);
    const [entry] = rows();
    if (change === "delete") memory.remove(entry.path);
    if (change === "edit") memory.seed(entry.path, { ...entry.value, aggregateVersion: 2 });
    if (change === "expired") vi.setSystemTime(Date.now() + 60_001);
    if (change === "rejoined") {
      const claim = new FirebaseHouseholdCommandMembershipAdapter(db).claimReference("user").path;
      memory.seed(claim, { ...memory.document(claim), aggregateVersion: 2 });
    }
    const previous = rows();
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    expect(rows()).toEqual(previous);
    expect(send).not.toHaveBeenCalled();
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("연속 결제는 수신 시각 순서대로 전달하고 중복 승인은 제외한다", async () => {
    const { submitAndroidRawNotification, context, inboxPage, rows, decode, unavailable } = await readyForImmediateCapture();
    vi.setSystemTime(new Date(raw.notification.postedAt));
    await submitAndroidRawNotification.run(raw, context);
    await submitAndroidRawNotification.run({ ...raw, observationId: "second", notification: { ...raw.notification,
      postedAt: new Date(Date.now() - 10_000).toISOString(), textLines: ["토스뱅크 체크카드 | 합성 카페", "5,000원 결제"],
    } }, context);
    await submitAndroidRawNotification.run({ ...raw, observationId: "duplicate" }, context);
    expect(rows()).toHaveLength(2);
    const ids = [...rows()].sort((a, b) => Number(decode(a.path).amountInWon) - Number(decode(b.path).amountInWon))
      .map(entry => entry.path.split("/").at(-1));
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [], quickEditIds: ids });
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    expect(unavailable).not.toHaveBeenCalled();
  });

  it.each([false, true])("전송이 1분 넘게 지연된 승인은 저장만 하고 Android 앱을 깨우지 않는다 (네이티브 %s)", async native => {
    const { submitAndroidRawNotification, context, rows, inboxPage, unavailable } = await readyForImmediateCapture();
    vi.setSystemTime(Date.parse(raw.notification.postedAt) + 60_001);
    const { result } = await submitAndroidRawNotification.run(native ? { ...raw, nativeQuickEdit: "ab".repeat(32) } : raw, context);
    expect(result.completion).toBe("terminal");
    expect(result.quickEditPending).toBeUndefined();
    expect(result.transactionResult).toBeUndefined();
    expect(rows()).toHaveLength(1);
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    expect(unavailable).not.toHaveBeenCalled();
  });

  it.each([false, true])("[T-BAL-002][BAL-002][T-BAL-007] 지역화폐 지출의 재전송·중복에 잔액이나 추가 편집을 남기지 않는다 (네이티브 %s)", async native => {
    const { submitAndroidRawNotification, context, rows, memory, decode, root, inboxPage, connect, unavailable } = await readyForImmediateCapture();
    vi.setSystemTime(new Date(raw.notification.postedAt));
    const request = { ...raw, ...(native ? { nativeQuickEdit: "ef".repeat(32) } : {}), packageName: "gov.gyeonggi.ggcard", notification: {
      postedAt: raw.notification.postedAt, title: "결제 완료 3,500원",
      textLines: ["테스트약국", "희망화성지역화폐 총 보유 잔액 96,500원"],
    } };
    const { result } = await submitAndroidRawNotification.run(request, context);
    const replay = await submitAndroidRawNotification.run(request, context);
    if (native) {
      expect(result.transactionResult).toMatchObject({ kind: "created",
        quickEditSnapshot: { nativeQuickEdit: true, merchant: "테스트약국", amountInWon: 3500 } });
      expect(replay.result).toEqual(result);
    } else {
      expect(result.quickEditPending).toBe(true);
      expect(replay.result.quickEditPending).toBeUndefined();
    }
    const duplicate = await submitAndroidRawNotification.run({ ...request, observationId: "second",
      notification: { ...request.notification, textLines: ["테스트약국", "희망화성지역화폐 총 보유 잔액 99,000원"] } }, context);
    expect(duplicate.result.quickEditPending).toBeUndefined();
    expect(duplicate.result.transactionResult).toBeUndefined();
    expect(rows()).toHaveLength(1);
    const [entry] = rows();
    expect(decode(entry.path)).toMatchObject({ amountInWon: 3500, localCurrencyType: "gyeonggi" });
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", ...(native ? {} : { quickEditIds: [entry.path.split("/").at(-1)] }),
      rows: [] });
    const replayOnDevice = connect();
    await expect(replayOnDevice()).rejects.toThrow();
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    expect(rows()).toEqual([entry]);
    expectNoBalance(memory, root);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("[T-BAL-006] Android 구버전 복합 승인과 취소는 지역화폐 거래만 처리하고 잔액을 저장하지 않는다", async () => {
    const { submitCaptureEnvelope, context, rows, memory, decode, root, inboxPage, connect, unavailable } = await readyForImmediateCapture();
    vi.setSystemTime(new Date(currencyEnvelope.observedAt));
    const submit = () => submitCaptureEnvelope.run(currencyEnvelope, context);
    await expect(submit()).resolves.toMatchObject({ result: { completion: "terminal", quickEditPending: true,
      balanceResult: { kind: "rejected", code: "BALANCE_TRACKING_DISABLED" } } });
    expect((await submit()).result.quickEditPending).toBeUndefined();
    expect(rows()).toHaveLength(1);
    const [entry] = rows();
    expect(decode(entry.path)).toMatchObject({ amountInWon: 12000, localCurrencyType: "gyeonggi" });
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [], quickEditIds: [entry.path.split("/").at(-1)] });
    expectNoBalance(memory, root);
    const cancellation = await submitCaptureEnvelope.run({ ...currencyEnvelope, observationId: "cancel",
      paymentObservation: { ...currencyEnvelope.paymentObservation, observationType: "cancellation", branchId: "cancel-payment" },
      balanceObservation: { ...currencyEnvelope.balanceObservation, balanceInWon: 100000, branchId: "cancel-balance" },
    }, context);
    expect(cancellation.result.quickEditPending).toBeUndefined();
    expect(rows()).toEqual([entry]);
    const replay = connect();
    await expect(replay(2)).resolves.toEqual({ status: "applied" });
    await expect(replay(2)).resolves.toEqual({ status: "duplicate" });
    expect(rows()).toHaveLength(0);
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    expectNoBalance(memory, root);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it.each(["iOS", "Android raw"])("%s 지역화폐 승인·취소는 잔액을 재처리 봉투에 포함하지 않는다", async platform => {
    const { shortcut, submitAndroidRawNotification, context, rows, memory, decode, root, connect, inboxPage, unavailable } =
      await readyForImmediateCapture();
    const submit = async (action: "완료" | "취소", balance: string) => {
      const observationId = action === "완료" ? "payment" : "cancellation";
      const title = "결제 " + action + " 3,500원";
      const textLines = ["테스트약국", "희망화성지역화폐 총 보유 잔액 " + balance + "원"];
      if (platform === "iOS") {
        await expect(shortcut(["[카드알림]", title, ...textLines].join("\n"), observationId))
          .resolves.toMatchObject({ status: 204 });
      } else {
        const { result } = await submitAndroidRawNotification.run({
          ...raw, observationId, packageName: "gov.gyeonggi.ggcard",
          notification: { title, textLines, postedAt: new Date().toISOString() },
        }, context);
        expect(result.completion).toBe("terminal");
        expect(result.quickEditPending).toBe(action === "완료" ? true : undefined);
      }
    };
    await submit("완료", "96,500");
    expect(rows()).toHaveLength(1);
    const [entry] = rows();
    expect(decode(entry.path)).toMatchObject({ localCurrencyType: "gyeonggi", amountInWon: 3500 });
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [],
      ...(platform === "Android raw" ? { quickEditIds: [entry.path.split("/").at(-1)] } : {}) });
    await submit("취소", "100,000");
    expect(rows()).toEqual([entry]);
    expectNoBalance(memory, root);
    const replay = connect();
    await expect(replay(1)).resolves.toEqual({ status: "applied" });
    await expect(replay(1)).resolves.toEqual({ status: "duplicate" });
    expect(rows()).toHaveLength(0);
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    expectNoBalance(memory, root);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("이전 버전에서 승인 후 남긴 잔액 전용 재시도는 원본을 검증하고 잔액 갱신 없이 종결한다", async () => {
    const { submitCaptureEnvelope, context, rows, memory, root, connect, enqueue, inboxPage, unavailable } = await readyForImmediateCapture();
    await submitCaptureEnvelope.run(currencyEnvelope, context);
    const [entry] = rows();
    const [receipt] = memory.documentsInCollection(root + "captureSubmissionReceipts");
    const { actor, rootIdempotencyKey, envelope } = enqueue.mock.calls[0][1];
    const { paymentObservation: _payment, ...balanceOnly } = envelope;
    const pending = { actor, rootIdempotencyKey, envelope: balanceOnly };
    const { deviceCaptureMessageId, deviceCaptureProof } = await import("../../src/adapters/firebase/payment-capture/deviceCapture");
    const { sealInboxMessage } = await import("../../src/adapters/firebase/privacy/deviceOnly");
    const publicKey = String(memory.document("operations/devicePrivacyPilot")!.inboxPublicKey);
    const messageId = deviceCaptureMessageId(pending);
    const { packet } = sealInboxMessage(publicKey, id, messageId, pending);
    const payload = JSON.stringify(pending);
    const proof = deviceCaptureProof(id, messageId, String(receipt.value.membershipGeneration), publicKey, packet, payload);
    memory.seed(receipt.path, { ...receipt.value, status: "stored", retryAt: Date.now(), packet, proof });
    const replay = connect();
    await expect(replay(0, payload.replace("88000", "10000"))).rejects.toThrow();
    await expect(replay(0, payload)).resolves.toEqual({ status: "applied" });
    await expect(replay(0, payload)).resolves.toEqual({ status: "duplicate" });
    expect(memory.document(receipt.path)).not.toHaveProperty("packet");
    expect(memory.document(receipt.path)).toMatchObject({ status: "applied", retryAt: 0 });
    expect(rows()).toEqual([entry]);
    expectNoBalance(memory, root);
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("Android 지정 카드 승인은 다른 가구원의 iPhone에 즉시 알리고 기기 재처리 때 다시 보내지 않는다", async () => {
    const { submitCaptureEnvelope, context, memory, root, send, retryNotifications, unavailable } = await readyForImmediateCapture();
    memory.seed(root + "notificationRecipientPreferences/member", { androidCardRecipients: { "국민:1234": "recipient" } });
    memory.seed(root + "members/recipient", { lifecycleState: "active" });
    memory.seed("notificationEndpoints/recipient", { ...memory.document("notificationEndpoints/endpoint"),
      memberId: "recipient", fid: "recipient", registrationId: "recipient" });
    await submitCaptureEnvelope.run({ ...typed, observedAt: "2026-12-18T10:05:01+09:00",
      paymentObservation: { ...typed.paymentObservation, occurredLocalDate: "2026-12-18" } }, context);
    expect(memory.documentsInCollection("outboxEvents")[0].value.payload).toMatchObject({ cardRecipientMemberId: "recipient" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ notification: { title: "가맹점 A 12,000원 결제" } }));
    expect(memory.documentsInCollection(root + "deviceCaptureInbox")).toHaveLength(0);
    await retryNotifications();
    expect(send).toHaveBeenCalledTimes(1);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("다른 식별자로 도착한 같은 승인은 추가하지 않고 과거 거래가 필요한 취소는 기기 연결 때 적용한다", async () => {
    const { submitCaptureEnvelope, context, rows, memory, root, connect, unavailable } = await readyForImmediateCapture();
    await submitCaptureEnvelope.run(typed, context);
    expect(rows()).toHaveLength(1);
    await submitCaptureEnvelope.run({ ...typed, observationId: "second" }, context);
    expect(rows()).toHaveLength(1);
    expect(memory.documentsInCollection(root + "deviceCaptureInbox")).toHaveLength(0);
    await submitCaptureEnvelope.run({ ...typed, observationId: "cancel",
      paymentObservation: { ...typed.paymentObservation, observationType: "cancellation", branchId: "payment-cancel" } }, context);
    expect(rows()).toHaveLength(1);
    const replay = connect();
    await expect(replay(0)).rejects.toThrow();
    await expect(replay(2)).resolves.toMatchObject({ status: "applied" });
    await expect(replay(2)).resolves.toEqual({ status: "duplicate" });
    expect(rows()).toHaveLength(0);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("iOS 알림이 지연돼도 지역화폐 승인만 즉시 저장하고 다음 연결에서 알림만 보낸다", async () => {
    const { shortcut, rows, memory, root, retryNotifications, send, decode, unavailable } = await readyForImmediateCapture();
    const { FirebaseDeliveryAssuranceStore } = await import("../../src/adapters/firebase/notifications/firebaseNotificationDeliveryAdapters");
    vi.spyOn(FirebaseDeliveryAssuranceStore.prototype, "readExpensePreview").mockRejectedValueOnce(new Error("delivery"));
    await expect(shortcut("[카드알림]\n결제 완료 3,500원\n테스트약국\n희망화성지역화폐 총 보유 잔액 96,500원"))
      .resolves.toMatchObject({ status: 204 });
    expect(rows()).toHaveLength(1);
    const [entry] = rows();
    expect(decode(entry.path)).toMatchObject({ amountInWon: 3500, localCurrencyType: "gyeonggi" });
    expectNoBalance(memory, root);
    expect(send).not.toHaveBeenCalled();
    expect(memory.documentsInCollection(root + "deviceCaptureInbox")).toHaveLength(0);
    expect(memory.documentsInCollection(root + "captureSubmissionReceipts").some(r => r.value.packet)).toBe(false);
    expect(memory.document(root + "deviceSignals/captures")).toEqual({
      changedAt: expect.anything(), notificationRetry: expect.any(String),
    });
    await retryNotifications();
    await retryNotifications();
    expect(memory.documentsInCollection("outboxEvents").some(r => r.value.deviceCaptureRetry)).toBe(false);
    expect(rows()).toEqual([entry]);
    expectNoBalance(memory, root);
    expect(send).toHaveBeenCalledTimes(1);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it.each(["delete", "edit", "rejoined"])("iOS 알림 재시도 전 지출이나 회원이 바뀌면 발송하지 않는다 (%s)", async change => {
    const { shortcut, rows, memory, retryNotifications, send, unavailable, db } = await readyForImmediateCapture();
    const { FirebaseDeliveryAssuranceStore } = await import("../../src/adapters/firebase/notifications/firebaseNotificationDeliveryAdapters");
    vi.spyOn(FirebaseDeliveryAssuranceStore.prototype, "readExpensePreview").mockRejectedValueOnce(new Error("delivery"));
    await expect(shortcut(message)).resolves.toMatchObject({ status: 204 });
    const [entry] = rows();
    if (change === "delete") memory.seed(entry.path, { ...entry.value, lifecycleState: "deleted", deletedAt: "2026-12-18T08:51:00+09:00" });
    if (change === "edit") memory.seed(entry.path, { ...entry.value, aggregateVersion: 2 });
    if (change === "rejoined") {
      const claim = new FirebaseHouseholdCommandMembershipAdapter(db).claimReference("user").path;
      memory.seed(claim, { ...memory.document(claim), aggregateVersion: 2 });
    }
    const previous = rows();
    expect(memory.documentsInCollection("outboxEvents").some(r => r.value.deviceCaptureRetry === id)).toBe(true);
    await retryNotifications();
    expect(rows()).toEqual(previous);
    expect(memory.documentsInCollection("outboxEvents").some(r => r.value.deviceCaptureRetry)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(unavailable).not.toHaveBeenCalled();
  });

  it.each(["iOS", "Android raw", "Android typed"])("%s 잔액 단독 알림은 지출·알림·진단·재시도 없이 종료한다", async platform => {
    const { shortcut, submitAndroidRawNotification, submitCaptureEnvelope, context, memory, rows, root, inboxPage, send, unavailable } = await readyForImmediateCapture();
    const title = "경기지역화폐";
    const text = "희망화성지역화폐 총 보유 잔액 88,000원";
    if (platform === "iOS") {
      await expect(shortcut("[카드알림]\n" + title + "\n" + text)).resolves.toMatchObject({ status: 204 });
    } else {
      const { paymentObservation: _payment, ...onlyBalance } = currencyEnvelope;
      const { result } = platform === "Android raw"
        ? await submitAndroidRawNotification.run({ ...raw, packageName: "gov.gyeonggi.ggcard",
          notification: { ...raw.notification, textLines: [text], title } }, context)
        : await submitCaptureEnvelope.run(onlyBalance, context);
      if (platform === "Android typed") {
        expect(result).toMatchObject({ completion: "terminal", balanceResult: { kind: "rejected", code: "BALANCE_TRACKING_DISABLED" } });
      } else {
        expect(result).toMatchObject({ completion: "terminal" });
        expect(result).not.toHaveProperty("balanceResult");
      }
      expect(result.quickEditPending).toBeUndefined();
      expect(result.transactionResult).toBeUndefined();
    }
    expect(memory.paths("notification_debug_logs/")).toEqual([]);
    expect(memory.documentsInCollection(root + "captureSubmissionReceipts")).toEqual([]);
    expect(memory.documentsInCollection(root + "deviceSignals")).toEqual([]);
    await expect(inboxPage()).resolves.toEqual({ action: "inbox", rows: [] });
    expectNoBalance(memory, root);
    expect(rows()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("카테고리 전환이 끝나지 않으면 공개키 저장을 시도하지 않고 승인 전체를 보존한다", async () => {
    const { shortcut, rows, memory, root, send, unavailable } = await readyForImmediateCapture();
    memory.remove(root + "categoryCatalog/current");
    await expect(shortcut(message)).resolves.toMatchObject({ status: 204 });
    expect(rows()).toHaveLength(0);
    expect(memory.documentsInCollection(root + "captureSubmissionReceipts")[0].value).toMatchObject({
      status: "stored", packet: { ciphertext: expect.any(String) },
    });
    expect(send).not.toHaveBeenCalled();
    expect(unavailable).not.toHaveBeenCalled();
  });
});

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
      const replay = await submitAndroidRawNotification.run({ ...raw, nativeQuickEdit: "de".repeat(32) }, context);
      expect(replay.result.transactionResult).toMatchObject({ kind: "created" });
      expect(replay.result.transactionResult).not.toHaveProperty("quickEditSnapshot.nativeQuickEdit");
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
  it("분류 준비 전 Android와 단축어 결제를 예외 영수증에 한 번만 봉인한다", async () => {
    const { memory, unavailable, enqueue, context, shortcut, submitAndroidRawNotification } = await setup();
    const realInbox = await vi.importActual<typeof import("../../src/adapters/firebase/payment-capture/deviceCapture")>(
      "../../src/adapters/firebase/payment-capture/deviceCapture",
    );
    enqueue.mockImplementation(realInbox.submitDeviceCapture);
    // 메모리 저장소에 없는 생성 시각만 보충해 실제 회원 세대 검사까지 거친다.
    const snapshot = Object.getPrototypeOf(await memory.doc("test/snapshot").get());
    snapshot.createTime = Timestamp.fromMillis(1000);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { result } = await submitAndroidRawNotification.run(attempt ? raw : { ...raw, nativeQuickEdit: "ac".repeat(32) }, context);
        expect(result).toMatchObject({ completion: "terminal", deviceProcessing: "queued" });
        expect(result.transactionResult).toBeUndefined();
        expect(enqueue.mock.calls[0][1]).not.toHaveProperty("nativeQuickEdit");
        expect(result.quickEditPending).toBe(attempt === 0 ? true : undefined);
        await expect(shortcut(message)).resolves.toMatchObject({ status: 204 });
      }
    } finally {
      delete snapshot.createTime;
    }
    const stored = memory.documentsInCollection("households/" + id + "/captureSubmissionReceipts");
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

  it("취소 또는 결제 중복에는 대기 편집창을 열지 않는다", async () => {
    const { enqueue, context, submitAndroidRawNotification, submitCaptureEnvelope } = await setup();
    const cancel = { ...typed, paymentObservation: { ...typed.paymentObservation, observationType: "cancellation" } };
    const cancelled = await submitCaptureEnvelope.run(cancel, context);
    expect(cancelled.result.deviceProcessing).toBe("queued");
    expect(cancelled.result.quickEditPending).toBeUndefined();
    enqueue.mockResolvedValueOnce("duplicate");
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

  it("일반 가구에는 기존 승인 결과를 보내며 편집 토큰을 원문 해시와 영수증에서 제외한다", async () => {
    const { memory, submitAndroidRawNotification, context, enqueue } = await setup("other");
    const snapshot = Object.getPrototypeOf(await memory.doc("test/snapshot").get());
    snapshot.createTime = Timestamp.fromMillis(1000);
    onTestFinished(() => { delete snapshot.createTime; });
    memory.seed("households/other/categoryCatalog/current", categoryCatalogDocument("other", [{ categoryId: "etc" }],
      { defaultCategoryId: "etc" }));
    memory.seed("households/other/registeredCards/토스", {
      householdId: "other", ownerMemberId: "member", companyLabel: "토스",
    });
    const request = { ...raw, nativeQuickEdit: "aa".repeat(32) };
    const current = await submitAndroidRawNotification.run(request, context);
    expect(current.result.transactionResult).toMatchObject({ kind: "created", quickEditSnapshot: { amountInWon: 10000 } });
    expect(current.result.transactionResult).not.toHaveProperty("quickEditSnapshot.nativeQuickEdit");
    expect(await submitAndroidRawNotification.run(raw, context)).toEqual(current);
    expect(JSON.stringify(memory.paths().map(path => memory.document(path)))).not.toContain(request.nativeQuickEdit);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each(["Android", "iOS"])("일반 가구의 %s 지역화폐 결제는 재전송해도 지출 한 건만 저장한다", async platform => {
    const { memory, submitAndroidRawNotification, context, shortcut, enqueue } = await setup("other");
    const snapshot = Object.getPrototypeOf(await memory.doc("test/snapshot").get());
    snapshot.createTime = Timestamp.fromMillis(1000);
    onTestFinished(() => { delete snapshot.createTime; });
    const root = "households/other/";
    memory.seed(root + "categoryCatalog/current", categoryCatalogDocument("other", [{ categoryId: "etc" }],
      { defaultCategoryId: "etc" }));
    memory.seed(root + "registeredCards/경기지역화폐", {
      householdId: "other", ownerMemberId: "member", companyLabel: "경기지역화폐",
    });
    const title = "결제 완료 3,500원";
    const textLines = ["테스트약국", "희망화성지역화폐 총 보유 잔액 96,500원"];
    for (let attempt = 0; attempt < 2; attempt++) {
      if (platform === "Android") {
        const response = await submitAndroidRawNotification.run({ ...raw, packageName: "gov.gyeonggi.ggcard",
          notification: { ...raw.notification, title, textLines } }, context);
        expect(response.result).toMatchObject({ completion: "terminal", transactionResult: { kind: "created",
          quickEditSnapshot: { amountInWon: 3500 } } });
        expect(response.result).not.toHaveProperty("balanceResult");
      } else {
        await expect(shortcut(["[카드알림]", title, ...textLines].join("\n"))).resolves.toMatchObject({
          status: 200, body: { transaction: { kind: "created" } },
        });
      }
    }
    expect(memory.documentsInCollection(root + "ledgerTransactions")).toMatchObject([
      { value: { amountInWon: 3500, localCurrencyType: "gyeonggi" } },
    ]);
    expectNoBalance(memory, root);
    expect(memory.paths("notification_debug_logs/")).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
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

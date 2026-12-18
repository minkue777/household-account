import { generateKeyPairSync, randomBytes } from "node:crypto";
import { FieldPath, type Firestore } from "firebase-admin/firestore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FirebaseHouseholdCommandMembershipAdapter } from "../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";
import { FirebaseCaptureLedgerPersistence } from "../../src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence";
import { FirebaseShortcutMessageDiagnosticAdapter } from "../../src/adapters/firebase/payment-capture/firebaseShortcutMessageDiagnostic";
import { accessDevicePilot } from "../../src/adapters/firebase/privacy/devicePilotStore";
import type { KeyService } from "../../src/adapters/firebase/privacy/householdKeys";
import { privacyFirestore } from "../../src/adapters/firebase/privacy/householdPrivacy";
import { createFirebaseHouseholdQueryRegistry } from "../../src/bootstrap/householdQueryRegistry";
import { createHouseholdQueryRouter } from "../../src/bootstrap/queries/householdQueryRouter";
import { settleRecurringOnDeviceVisit } from "../../src/operations/scheduling/recurringScheduledPages";
import { InMemoryFirestore } from "../support/in-memory-firestore";

const householdId = "pilot";
const root = "households/" + householdId;
const ledger = root + "/ledgerTransactions/";
const membership = {
  householdId, memberId: "member", principalUid: "user", lifecycleState: "active", status: "active",
  capabilities: ["household.read", "household.write"],
};
const devicePublicKey = generateKeyPairSync("rsa", { modulusLength: 3072 })
  .publicKey.export({ format: "der", type: "spki" }).toString("base64");
const device = { devicePublicKey, deviceFormat: "compact-v1", transactionType: "expense", monthCache: true };
const expense = { householdId, accountingDate: "2026-12-10", amountInWon: 3250, merchant: "가상 상점" };
const unavailable = { kind: "error", queryId: "read", code: "PRIVATE_DATA_UNAVAILABLE", retryable: true };

beforeEach(() => {
  vi.spyOn(FieldPath, "documentId").mockReturnValue("__name__" as unknown as FieldPath);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

function fixture() {
  const raw = new InMemoryFirestore();
  const blocked = new Set<string>();
  const vault = new Map<string, { scope: string; key: Buffer }>();
  const kms: KeyService = {
    async wrap(scope, key) {
      if (blocked.has(scope)) throw new Error("KMS_OFFLINE");
      const token = randomBytes(16).toString("hex");
      vault.set(token, { scope, key: Buffer.from(key) });
      return token;
    },
    async unwrap(scope, token) {
      if (blocked.has(scope)) throw new Error("KMS_OFFLINE");
      const entry = vault.get(token);
      if (!entry || entry.scope !== scope) throw new Error("WRONG_SCOPE");
      return Buffer.from(entry.key);
    },
  };
  const connect = () => privacyFirestore(raw as unknown as Firestore, kms);
  raw.seed("operations/householdPrivacy", { version: 1, encryptNewHouseholds: true });
  raw.seed("operations/devicePrivacyPilot", { version: 1, householdId });
  raw.seed(root + "/memberships/user", membership);
  raw.seed(root + "/members/member", { householdId, memberId: "member", linkedPrincipalUid: "user", lifecycleState: "active" });
  const db = connect();
  raw.seed(new FirebaseHouseholdCommandMembershipAdapter(db).claimReference("user").path, membership);
  const snapshot = () => raw.paths().map(path => [path, raw.document(path)]);
  return { raw, db, connect, blocked, kms, snapshot };
}

async function pilot() {
  const setup = fixture();
  await setup.db.doc(root).create({ householdId, lifecycleState: "active", devicePilot: true });
  return setup;
}

function read(db: Firestore, query: string, payload: Record<string, unknown>) {
  return createHouseholdQueryRouter({
    handlers: createFirebaseHouseholdQueryRegistry(db),
    memberships: new FirebaseHouseholdCommandMembershipAdapter(db),
  }).execute({
    principalUid: "user", request: { contractVersion: "household-query.v1", queryId: "read", householdId, query, payload },
  });
}

describe("로그인한 기기에 기존 가구 키를 처음 전달할 때", () => {
  const request = { action: "enroll", householdId, memberId: "member", devicePublicKey };

  it("취소·비활성·다른 로그인과 기기 작업 옵션을 거절하고 로그인해도 가입 시점을 확인할 수 없으면 전달하지 않는다", async () => {
    const { db, kms, snapshot } = await pilot();
    const before = snapshot();
    const unwrap = vi.spyOn(kms, "unwrap");
    const token = { uid: "user", firebase: { sign_in_provider: "google.com" } };
    const verifyIdToken = vi.fn().mockResolvedValue(token);
    const info = vi.fn();
    const warn = vi.fn();
    vi.doMock("firebase-functions/v1", async importOriginal => ({
      ...await importOriginal<typeof import("firebase-functions/v1")>(), logger: { info, warn },
    }));
    vi.doMock("../../src/config", () => ({ db, REGION: "asia-northeast3" }));
    vi.doMock("firebase-admin/auth", () => ({ getAuth: () => ({ verifyIdToken }) }));
    try {
      const { syncDevicePrivacy } = await import("../../src/bootstrap/firebaseDevicePrivacy");
      type Context = Parameters<typeof syncDevicePrivacy.run>[1];
      const context = { auth: { uid: "user", rawToken: "session" } } as Context;
      const denied = { code: "permission-denied", message: "DEVICE_PRIVACY_UNAVAILABLE" };
      await expect(syncDevicePrivacy.run(request, {} as Context)).rejects.toMatchObject({ code: "unauthenticated" });
      await expect(syncDevicePrivacy.run(request, { auth: { uid: "user" } } as Context)).rejects.toMatchObject(denied);
      for (const error of ["auth/id-token-revoked", "auth/user-disabled"]) {
        verifyIdToken.mockRejectedValueOnce(new Error(error));
        await expect(syncDevicePrivacy.run(request, context)).rejects.toMatchObject(denied);
      }
      for (const step of ["issue", "claim", "poll", "send", "receive", "cancel"]) {
        const pair = { action: "pair", householdId, memberId: "member", step };
        verifyIdToken.mockRejectedValueOnce(new Error("auth/id-token-revoked"));
        await expect(syncDevicePrivacy.run(pair, context)).rejects.toMatchObject(denied);
        expect(verifyIdToken).toHaveBeenLastCalledWith("session", true);
      }
      verifyIdToken.mockResolvedValueOnce({ ...token, uid: "another" });
      await expect(syncDevicePrivacy.run(request, context)).rejects.toMatchObject(denied);
      verifyIdToken.mockResolvedValueOnce({ ...token, firebase: { sign_in_provider: "anonymous" } });
      await expect(syncDevicePrivacy.run(request, context)).rejects.toMatchObject(denied);
      const deviceOperation = { memberId: "member", session: "a".repeat(64) };
      await expect(syncDevicePrivacy.run({ ...request, deviceOperation }, context)).rejects.toMatchObject({ code: "invalid-argument" });
      await expect(syncDevicePrivacy.run(request, context)).rejects.toMatchObject({ code: "failed-precondition" });
      await expect(syncDevicePrivacy.run({ ...request, action: "unknown-private-input" }, context))
        .rejects.toMatchObject({ code: "invalid-argument" });
      expect(warn).not.toHaveBeenCalled();
      const recurring = await import("../../src/operations/scheduling/recurringScheduledPages");
      const settle = vi.spyOn(recurring, "settleRecurringOnDeviceVisit");
      const visit = { action: "visit", householdId, memberId: "member" };
      await expect(syncDevicePrivacy.run(visit, context)).resolves.toEqual({ action: "visit", settled: true });
      expect(info).toHaveBeenCalledWith("device-privacy-step", { action: "enroll", success: false });
      expect(info).toHaveBeenLastCalledWith("device-privacy-step", {
        action: "visit", settled: true, autoEnroll: false, deviceInbox: false,
      });
      for (const call of info.mock.calls.slice(0, -1)) {
        expect(call).toEqual(["device-privacy-step", { action: "enroll", success: false }]);
      }
      settle.mockRejectedValueOnce(new Error("가맹점명 등 기록하면 안 되는 오류 본문"));
      await expect(syncDevicePrivacy.run(visit, context)).resolves.toEqual({ action: "visit", settled: false });
      expect(warn.mock.calls).toEqual([["device-sync-failed", { action: "visit", stage: "recurring", reason: "internal" }]]);
      settle.mockRestore();
      expect(verifyIdToken).toHaveBeenLastCalledWith("session", true);
      expect(unwrap).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(before);
    } finally {
      vi.doUnmock("firebase-functions/v1");
      vi.doUnmock("firebase-admin/auth");
      vi.doUnmock("../../src/config");
    }
  });

  it("파일럿·계정·쓰기 권한·전송 키 검사를 통과하기 전에는 가구 키를 열지 않는다", async () => {
    const { db, kms, raw } = await pilot();
    const unwrap = vi.spyOn(kms, "unwrap");
    const run = () => accessDevicePilot(db, "user", request);
    const claim = new FirebaseHouseholdCommandMembershipAdapter(db).claimReference("user").path;
    for (const patch of [{ devicePublicKey: "invalid" }, { devicePublicKey: null }, { key: "extra" }]) {
      await expect(accessDevicePilot(db, "user", { ...request, ...patch })).rejects.toMatchObject({ code: "invalid-argument" });
    }
    for (const [path, change] of [
      ["operations/devicePrivacyPilot", { householdId: "other" }],
      [root, { lifecycleState: "deleted" }], [root, { devicePilot: false }],
      [claim, { principalUid: "former" }], [claim, { capabilities: ["household.read"] }],
      [root + "/memberships/user", { capabilities: ["household.read"] }],
      [root + "/members/member", { linkedPrincipalUid: "former" }],
    ] as const) {
      const prior = raw.document(path)!;
      raw.seed(path, { ...prior, ...change });
      await expect(run()).rejects.toMatchObject({ code: "permission-denied" });
      raw.seed(path, prior);
    }
    raw.remove(claim);
    await expect(run()).rejects.toMatchObject({ code: "permission-denied" });
    expect(unwrap).not.toHaveBeenCalled();
  });
});

describe("KMS로만 포장한 기존 가구 키에 접근할 수 없을 때", () => {
  it("기기 전용 가구는 이미 열린 키도 재사용하지 않고 다른 가구에 영향을 주지 않는다", async () => {
    const { db, connect, kms, snapshot } = await pilot();
    await db.doc(ledger + "entry").set(expense);
    await db.doc("households/other").create({ householdId: "other" });
    const before = snapshot();
    const unwrap = vi.spyOn(kms, "unwrap");
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    for (const current of [db, connect()]) {
      const entry = current.doc(ledger + "entry");
      await expect(entry.get()).rejects.toThrow("PRIVATE_DEVICE_KEY_REQUIRED");
      await expect(entry.update({ memo: "기기 전용" })).rejects.toThrow("PRIVATE_DEVICE_KEY_REQUIRED");
    }
    expect(unwrap).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    const other = db.doc("households/other/ledgerTransactions/entry");
    await other.set({ amountInWon: 6700 });
    expect((await other.get()).get("amountInWon")).toBe(6700);
    expect(unwrap).toHaveBeenCalledWith("other", expect.any(String));
  });

  it("수신 준비는 권한과 공개키를 확인한 뒤 KMS 없이 일회성 증명만 발급한다", async () => {
    const { db, raw, kms, snapshot } = await pilot();
    const key = generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x!;
    const request = { action: "prepare", householdId, memberId: "member", publicKey: key };
    const unwrap = vi.spyOn(kms, "unwrap");
    const before = snapshot();
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    await expect(accessDevicePilot(db, "user", { ...request, action: "probe" })).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(accessDevicePilot(db, "user", { ...request, publicKey: "invalid" })).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(accessDevicePilot(db, "user", { ...request, payload: "test" })).rejects.toMatchObject({ code: "invalid-argument" });
    expect(snapshot()).toEqual(before);
    await expect(accessDevicePilot(db, "user", request)).resolves.toMatchObject({
      action: "prepare", messageId: expect.stringMatching(/^[0-9a-f]{64}$/),
      packet: { ciphertext: expect.any(String), iv: expect.any(String), ephemeral: expect.any(String) },
    });
    const pending = (await db.doc(root + "/deviceReadiness/user").get()).data();
    expect(pending).toEqual({ memberId: "member", messageId: expect.stringMatching(/^[0-9a-f]{64}$/),
      keyHash: expect.stringMatching(/^[0-9a-f]{64}$/), proofHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      expiresAt: expect.anything() });
    raw.seed(root + "/memberships/user", { ...membership, status: "removed" });
    await expect(accessDevicePilot(db, "user", request)).rejects.toMatchObject({ code: "permission-denied" });
    expect((await db.doc(root + "/deviceReadiness/user").get()).data()).toEqual(pending);
    expect(unwrap).not.toHaveBeenCalled();
  });

  it.each([
    ["ledger.get-home-month.v1", { month: "2026-12" }, {
      transactions: [{ data: expense }], catalog: { categories: [{ budgetInWon: 9000 }] },
      balances: [],
    }],
    ["ledger.get-search-page.v1", device, { scanned: 1, sealedRows: { ciphertext: expect.any(String) } }],
    ["ledger.get-range-page.v1", { ...device, startDate: "2026-12-01", endDate: "2026-12-31", overview: true },
      { scanned: 1, sealedMonthKeys: { ciphertext: expect.any(String) } }],
    ["reporting.get-asset-history.v1", { endDate: "2026-12-31" }, { rows: [{ data: { total: 8400 } }] }],
    ["reporting.get-dividend-year.v1", { year: 2026 }, { events: [{ data: { eligibleQuantity: 12, totalAmount: 630 } }] }],
  ] as const)("%s 조회는 새 인스턴스에서 빈 결과나 평문으로 대체하지 않는다", async (query, payload, expected) => {
    const { db, blocked, connect } = await pilot();
    await db.doc(ledger + "entry").set(expense);
    await db.doc(root + "/categoryCatalog/current").set({ householdId, categories: [{ budgetInWon: 9000 }] });
    await db.doc(root + "/localCurrencyBalances/local").set({ balanceInWon: 2100 });
    await db.doc(root + "/assetSnapshots/day").set({ localDate: "2026-12-10", total: 8400 });
    await db.doc("dividend_events/one").set({ householdId, paymentYear: 2026, eligibleQuantity: 12, totalAmount: 630 });
    await expect(read(db, query, payload)).resolves.toMatchObject({ kind: "success", data: expected });
    blocked.add(householdId);
    await expect(read(connect(), query, payload)).resolves.toEqual(unavailable);
  });

  it("기기 키용 지출·수입 검색과 지출 통계는 서버 키 없이 권한을 재검사하고 암호문만 반환한다", async () => {
    const { db, blocked, connect, kms, raw } = await pilot();
    await db.doc(ledger + "entry").set(expense);
    await db.doc(ledger + "deposit").set({ ...expense, transactionType: "income" });
    blocked.add(householdId);
    const unwrap = vi.spyOn(kms, "unwrap");
    const local = { ...device, deviceFormat: "compact-local-v1", gzipHeader: true };
    const cold = connect();
    for (const [name, payload] of [
      ["ledger.get-search-page.v1", local],
      ["ledger.get-search-page.v1", { ...local, transactionType: "income" }],
      ["ledger.get-range-page.v1", { ...local, overview: true, startDate: "2026-12-01", endDate: "2026-12-31" }],
    ] as const) {
      const result = await read(cold, name, payload);
      expect(result).toMatchObject({ kind: "success", data: { kind: "compact", sealedRows: { ciphertext: expect.any(String) },
        months: { "2026-12": expect.any(String) } } });
      expect(result).not.toHaveProperty("data.sealedMonthKeys");
      expect(JSON.stringify(result)).not.toContain(expense.merchant);
    }
    raw.remove(root + "/memberships/user");
    await expect(read(cold, "ledger.get-search-page.v1", local)).resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
    expect(unwrap).not.toHaveBeenCalled();
  });

  it("기기 공개키만으로는 캐시 만료 후 카테고리 필드 키를 새로 받을 수 없다", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, blocked, raw } = await pilot();
    const path = root + "/categoryCatalog/current";
    await db.doc(path).set({ householdId, categories: [{ name: "식비", budgetInWon: 9000 }] });
    const encrypted = (raw.document(path)!.privateFieldsV1 as Record<string, string>).categories;
    const fields = { categories: Buffer.from(encrypted, "base64").subarray(0, 16).toString("base64") };
    const request = () => read(db, "privacy.open-fields.v1", { devicePublicKey, items: [{ path, fields }] });
    const success = { kind: "success", data: { sealedKeys: { ciphertext: expect.any(String) } } };
    await expect(request()).resolves.toMatchObject(success);
    blocked.add(householdId);
    vi.setSystemTime(Date.now() + 24 * 3600_000);
    await expect(request()).resolves.toEqual(unavailable);
    blocked.clear();
    await expect(request()).resolves.toMatchObject(success);
  });

  it("가구 방문 권한이 있어도 이전 마감 금액을 복원하지 못하면 미접속 기간을 빈 목록으로 넘기지 않는다", async () => {
    const { db, blocked, connect } = await pilot();
    const localDate = "2026-12-10";
    await db.doc(root + "/deviceAssetClosings/" + localDate).set({ localDate, closing: {
      localDate, calculatedAt: localDate + "T14:55:00.000Z", sourceCheckpoint: "fixture",
      assets: [{ currentBalance: 9250 }], typeKeys: ["stock"], ownerDisplayNames: {},
    } });
    const visit = { householdId, memberId: "member", action: "visit" };
    const page = { ...visit, action: "page", after: "", devicePublicKey };
    await expect(accessDevicePilot(db, "user", page)).resolves.toMatchObject({ rows: [{ localDate }] });
    blocked.add(householdId);
    const cold = connect();
    await expect(accessDevicePilot(cold, "user", visit)).resolves.toMatchObject({ action: "visit" });
    await expect(accessDevicePilot(cold, "user", page)).rejects.toThrow("KMS_OFFLINE");
  });

  it("정기지출의 미처리 월을 보존하고 복구 후 한 번씩만 반영한다", async () => {
    const { db, blocked, connect, snapshot } = await pilot();
    await db.doc("recurring_expenses/phone").set({
      householdId, creatorMemberId: "member", merchant: "통신비", amount: 12000,
      dayOfMonth: 1, firstApplicableMonth: "2026-11", category: "fixed", memo: "", isActive: true,
    });
    const previous = snapshot();
    blocked.add(householdId);
    const cold = connect();
    const settle = () => settleRecurringOnDeviceVisit(cold, householdId, new Date("2026-12-10T03:00:00Z"));
    await expect(settle()).rejects.toThrow("RECURRING_TARGET_PROCESS_FAILED");
    expect(snapshot()).toEqual(previous);
    blocked.clear();
    await expect(settle()).resolves.toBe(2);
    await expect(settle()).resolves.toBe(0);
  });

  it("공개 종목코드 조회는 가능해도 수량을 열거나 평가액을 부분 갱신할 수 없다", async () => {
    const { db, blocked, connect, snapshot } = await pilot();
    const path = root + "/assets/account/positions/stock";
    await db.doc(path).set({ householdId, instrumentCode: "000001", quantity: 4, currentPrice: 2000 });
    const before = snapshot();
    blocked.add(householdId);
    const cold = connect();
    const position = cold.doc(path);
    const [quote] = await cold.getAll(position, { fieldMask: ["instrumentCode"] });
    expect(quote.data()).toEqual({ instrumentCode: "000001" });
    await expect(position.get()).rejects.toThrow("KMS_OFFLINE");
    await expect(position.update({ currentPrice: 3000 })).rejects.toThrow("KMS_OFFLINE");
    expect(snapshot()).toEqual(before);
  });

  it("미처리 단축어 원문은 보호 가구의 보관 기한을 정할 수 없을 때 남기지 않는다", async () => {
    const { raw, blocked, connect } = await pilot();
    const retain = () => new FirebaseShortcutMessageDiagnosticAdapter(connect()).retain({
      actor: { householdId, principalUid: "user", actingMemberId: "member", capabilities: ["paymentCapture:submit"] },
      credentialIdHash: "credential", payloadHash: "payload", rawMessage: "테스트", normalizedMessage: "테스트",
      parserRejectionCode: "UNSUPPORTED_CARD_COMPANY", requestedAt: "2026-12-10T10:00:00+09:00",
    });
    blocked.add(householdId);
    await expect(retain()).rejects.toThrow("KMS_OFFLINE");
    expect(raw.paths("notification_debug_logs/")).toEqual([]);
    blocked.clear();
    await retain();
    expect(raw.documentsInCollection("notification_debug_logs")).toMatchObject([
      { value: { fullText: "테스트", privacyExpiresAt: expect.any(Date) } },
    ]);
  });

  it("승인·재전송·취소에서 암호화 실패 시 지출이나 완료 기록을 일부만 남기지 않는다", async () => {
    const { blocked, connect, snapshot, raw } = await pilot();
    const data = {
      creatorMemberId: "member", sourceType: "kb-card", parser: { parserId: "kb-card-parser", parserVersion: "2.0.0" },
      amountInWon: expense.amountInWon, merchant: expense.merchant, canonicalCardId: "card",
      cardEvidence: { companyLabel: "국민", maskedToken: "1234" },
    };
    const approval = { householdId, downstreamKey: "sale", branch: {
      ...data, observationId: "sale", originChannel: "android-notification" as const, rawPayloadHash: "sha256:" + "1".repeat(64),
      occurredAt: "2026-12-10T10:00:00+09:00", accountingDate: expense.accountingDate,
      originalMerchant: expense.merchant, categoryId: "food", memo: "",
    } };
    const cancel = { householdId, downstreamKey: "cancel", branch: {
      ...data, observationId: "cancel", rawPayloadHash: "sha256:" + "2".repeat(64),
      observedAt: "2026-12-11T10:00:00+09:00", cancellationDate: "2026-12-11",
    } };
    const retry = { kind: "retryable-failure", code: "LEDGER_UNAVAILABLE" };
    const capture = () => new FirebaseCaptureLedgerPersistence(connect());
    const before = snapshot();
    blocked.add(householdId);
    await expect(capture().recordApproval(approval)).resolves.toEqual(retry);
    expect(snapshot()).toEqual(before);
    blocked.clear();
    await expect(capture().recordApproval(approval)).resolves.toMatchObject({ kind: "recorded" });
    const recorded = snapshot();
    expect(raw.paths(ledger)).toHaveLength(1);
    expect(raw.document(raw.paths(ledger)[0])).not.toHaveProperty("amountInWon");
    blocked.add(householdId);
    await expect(capture().recordApproval(approval)).resolves.toEqual(retry);
    await expect(capture().cancel(cancel)).resolves.toEqual(retry);
    expect(snapshot()).toEqual(recorded);
    blocked.clear();
    await expect(capture().cancel(cancel)).resolves.toMatchObject({ kind: "cancelled" });
  });

  it("다른 보호 가구의 키를 재사용하거나 평문 가구로 전환하지 않는다", async () => {
    const { db, raw, blocked, connect, snapshot } = await pilot();
    await db.doc(ledger + "entry").set(expense);
    await db.doc("households/other").create({ householdId: "other" });
    raw.seed("households/legacy", { householdId: "legacy" });
    blocked.add(householdId);
    const cold = connect();
    const other = cold.doc("households/other/ledgerTransactions/entry");
    await other.set({ amountInWon: 8000 });
    expect((await other.get()).get("amountInWon")).toBe(8000);
    const before = snapshot();
    const entry = cold.doc(ledger + "entry");
    await expect(entry.get()).rejects.toThrow("KMS_OFFLINE");
    await expect(entry.update({ memo: "변경" })).rejects.toThrow("KMS_OFFLINE");
    blocked.add("new");
    await expect(cold.doc("households/new").create({ householdId: "new" })).rejects.toThrow("KMS_OFFLINE");
    expect(snapshot()).toEqual(before);
    const legacy = cold.doc("households/legacy/ledgerTransactions/entry");
    await legacy.set({ amountInWon: 1000 });
    expect(raw.document(legacy.path)).toEqual({ amountInWon: 1000 });
  });

});

import { randomBytes } from "node:crypto";
import { FieldPath, type DocumentData, type DocumentReference, type Firestore } from "firebase-admin/firestore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDeviceMarketClosing } from "../../../src/adapters/firebase/portfolio/deviceMarketClosings";
import { FirebasePortfolioRuntimeStore } from "../../../src/adapters/firebase/portfolio/firebasePortfolioRuntimeStore";
import { DeviceWork, runDeviceWork } from "../../../src/adapters/firebase/privacy/deviceWork";
import { principalClaimId } from "../../../src/adapters/firebase/access/firebaseAccessPersistence";
import { withDeviceOperation } from "../../../src/bootstrap/deviceOperation";
import { openMap, sealField } from "../../../src/adapters/firebase/privacy/fieldCipher";
import { privacyFirestore, readMemberCategoryCatalog } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { readPublicCaptureConfiguration } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureConfigurationQuery";
import { publishClassification } from "../../../src/adapters/firebase/privacy/publicClassification";
import { FirebaseCategoryCatalogStore } from "../../../src/adapters/firebase/categories/firebaseCategoryCatalogStore";
import { readUsableCategoryIds } from "../../../src/adapters/firebase/categories/firebaseCategoryReferenceReader";
import { FirebasePaymentConfigurationAtomicStore } from "../../../src/adapters/firebase/payment-configuration/firebasePaymentConfigurationAtomicStore";
import { createMerchantRuleCategoryArchiveApplication } from "../../../src/contexts/payment-capture/configuration/public";
import { createAssetAutomationScheduledPages } from "../../../src/operations/scheduling/assetAutomationScheduledPages";
import { createAssetValuationScheduledPages } from "../../../src/operations/scheduling/assetValuationScheduledPages";
import { createDividendScheduledPages } from "../../../src/operations/scheduling/dividendScheduledPages";
import { createRecurringScheduledPages } from "../../../src/operations/scheduling/recurringScheduledPages";
import { settleDeviceVisit } from "../../../src/operations/scheduling/deviceVisit";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const id = "selected";
const root = "households/" + id;
const stock = root + "/assets/stock";
const position = stock + "/positions/etf";
const snapshots = root + "/assetSnapshots/";
const observations = root + "/deviceMarketClosings/";
const now = new Date("2026-03-20T03:00:00Z");
const clock = { asOfDate: "2026-03-20", processedAt: now.toISOString(), pageSize: 50 };
const session = { householdId: id, memberId: "member", uid: "user", session: "a".repeat(64) };
const active = { householdId: id, lifecycleState: "active", aggregateVersion: 1 };

beforeEach(() => {
  vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", id);
  vi.spyOn(FieldPath, "documentId").mockReturnValue("__name__" as unknown as FieldPath);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

async function fixture() {
  const raw = Object.assign(new InMemoryFirestore(), {
    bulkWriter: () => ({ set: (ref: DocumentReference, data: DocumentData) => ref.set(data), async close() {} }),
  });
  const kms = vi.fn(async (): Promise<never> => { throw new Error("NO_KMS"); });
  const db = privacyFirestore(raw as unknown as Firestore, { wrap: kms, unwrap: kms });
  // 실제 저장 코덱은 그대로 두고 기기에 요청하는 필드 암복호화만 합성 키로 대체합니다.
  const key = randomBytes(32);
  const reads = vi.spyOn(DeviceWork.prototype, "read").mockImplementation(async (path, fields) => openMap(key, id, path, fields));
  const writes = vi.spyOn(DeviceWork.prototype, "write").mockImplementation(async (path, fields) =>
    Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, sealField(key, id, path, name, value)])));
  raw.seed("operations/devicePrivacyPilot", { version: 1, householdId: id, inboxReady: true, inboxPublicKey: "synthetic" });
  raw.seed(root, { ...active, devicePilot: true, encryptionVersion: 1, encryptedHouseholdKey: "offline" });
  const member = { ...active, principalUid: session.uid, memberId: session.memberId, status: "active" };
  raw.seed("principalMembershipClaims/" + principalClaimId(session.uid), member);
  raw.seed(root + "/memberships/user", member);
  raw.seed(root + "/members/member", { ...active, memberId: session.memberId, linkedPrincipalUid: session.uid });
  const device = <T>(operation: () => Promise<T>) => runDeviceWork(db, session, operation);
  const read = (path: string) => device(async () => (await db.doc(path).get()).data());
  const visit = () => device(() => settleDeviceVisit(db, id, now));
  await device(async () => {
    await db.doc(stock).set({ ...active, assetId: "stock", type: "stock", currentBalance: 98765 });
    await db.doc(position).set({ ...active, assetId: "stock", positionId: "etf", market: "KRX", instrumentType: "etf",
      instrumentCode: "102110", instrumentName: "사용자 지정 이름", quantity: 3, averagePriceInWon: 15000 });
  });
  writes.mockClear();
  const close = async (date: string, priceInWon: number, observedDate = date) => {
    const at = date + "T14:55:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(at));
    const quote = { priceInWon, observedAt: observedDate + "T14:55:00.000Z", provider: "test" };
    try {
      await recordDeviceMarketClosing(db, id, date, at, { async getQuote() { return { kind: "success", quote }; } });
    } finally { vi.useRealTimers(); }
  };
  return { raw, db, device, read, visit, reads, writes, kms, close, key };
}

describe("기기 전용 가구 예약과 접속 정산", () => {
  it("기기 작업마다 권한과 가구 설정을 함께 한 번 읽고 다음 요청의 변경은 즉시 반영한다", async () => {
    const { raw, db, kms } = await fixture();
    const observed = vi.spyOn(raw, "document");
    const config = "operations/devicePrivacyPilot";
    const execute = vi.fn(async () => "ok");
    const run = () => withDeviceOperation(db, session.uid, {
      householdId: id, deviceOperation: { memberId: session.memberId, session: session.session },
    }, execute);
    await expect(run()).resolves.toBe("ok");
    for (const path of [root, config, root + "/memberships/user", root + "/members/member",
      "principalMembershipClaims/" + principalClaimId(session.uid)]) {
      expect(observed.mock.calls.filter(([key]) => key === path)).toHaveLength(1);
    }
    raw.seed(config, { ...raw.document(config), inboxReady: false });
    await expect(run()).rejects.toThrow("DEVICE_WORK_UNAVAILABLE");
    raw.seed(config, { ...raw.document(config), inboxReady: true });
    raw.remove(root + "/members/member");
    await expect(run()).rejects.toMatchObject({ code: "permission-denied" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(kms).not.toHaveBeenCalled();
  });

  it("갱신된 기기가 분류만 공개하고 예산과 거래 메모는 원래 암호문으로 유지한다", async () => {
    const { raw, db, key, device, visit, reads, writes, kms } = await fixture();
    const config = "operations/devicePrivacyPilot";
    const catalog = root + "/categoryCatalog/current";
    const rule = root + "/merchantRules/shop";
    const claim = root + "/merchantRuleClaims/claim";
    const ledger = root + "/ledgerTransactions/test";
    const projection = root + "/runtimeProjections/payment-capture-configuration-v1";
    const option = { categoryId: "food", name: "식비", color: "#123456", state: "active", sortOrder: 1, version: 3 };
    const categories = [{ ...option, budgetInWon: 321987, futurePrivateField: "미공개" }];
    const sealed = { categories: sealField(key, id, catalog, "categories", categories) };
    const mapping = { merchant: "카페", categoryId: "food", memo: "규칙 문구" };
    raw.seed(catalog, { householdId: id, schemaVersion: 1, catalogVersion: 4, defaultCategoryId: "food",
      categoryAliases: { old: "food" }, privateFieldsV1: sealed });
    raw.seed(rule, { householdId: id, matchType: "exact", active: true, privateFieldsV1: {
      keyword: sealField(key, id, rule, "keyword", "커피"), mapping: sealField(key, id, rule, "mapping", mapping),
    } });
    raw.seed(claim, { householdId: id, kind: "exact", privateFieldsV1: { token: sealField(key, id, claim, "token", "커피") } });
    raw.seed(projection, { householdId: id, privateFieldsV1: { merchantRules: "discard" } });
    raw.seed(ledger, { householdId: id, privateFieldsV1: { memo: sealField(key, id, ledger, "memo", "거래 메모") } });
    raw.seed(root + "/memberships/user", { ...active, memberId: "member", principalUid: "user",
      status: "active", capabilities: ["household.read", "household.write"] });
    const before = raw.document(ledger);
    const observed = vi.spyOn(raw, "document");
    const expectSingleRead = async () => {
      observed.mockClear();
      await expect(device(() => readUsableCategoryIds(db, id))).resolves.toEqual(new Set(["food", "old"]));
      expect(observed.mock.calls.filter(([path]) => path === catalog)).toHaveLength(1);
    };
    await expectSingleRead();
    await visit();
    expect(raw.document(config)?.publicClassificationReady).toBeUndefined();
    await expect(publishClassification(db, id)).rejects.toThrow();
    await device(() => settleDeviceVisit(db, id, now, 1));
    expect(raw.document(config)?.publicClassificationReady).toBe(true);
    expect(raw.document(catalog)).toMatchObject({ categoryOptionsVersion: 4, privateFieldsV1: sealed });
    expect(raw.document(catalog)?.categoryOptions).toEqual([option]);
    expect(raw.document(ledger)).toEqual(before);
    expect(raw.document(rule)).toMatchObject({ keyword: "커피", publicRuleVersion: 1, mapping });
    expect(raw.document(rule)).not.toHaveProperty("privateFieldsV1");
    expect(raw.document(claim)?.token).toBe("커피");
    expect(raw.document(projection)).toBeUndefined();
    reads.mockClear();
    writes.mockClear();
    await expectSingleRead();
    await device(() => publishClassification(db, id));
    const result = await db.runTransaction(tx => readPublicCaptureConfiguration(tx, db, id));
    expect(result?.merchantRules).toMatchObject([{ keyword: "커피", mapping }]);
    expect(result?.activeCategoryIds).toEqual(new Set(["food", "old"]));
    await expect(readMemberCategoryCatalog(db, id, "user", "member")).resolves.toMatchObject({
      categories: [{ ...option, budgetInWon: null }],
    });
    await expect(readMemberCategoryCatalog(db, id, "user", "other")).resolves.toBeUndefined();
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(kms).not.toHaveBeenCalled();
  });

  it("기존 가맹점 규칙의 경로상 소유자와 비어 있는 선택 항목을 접속 시 한 번만 정리한다", async () => {
    const { raw, db, key, device, kms } = await fixture();
    const catalog = root + "/categoryCatalog/current";
    const rule = root + "/merchantRules/legacy";
    const claim = root + "/merchantRuleClaims/old";
    raw.seed(catalog, { householdId: id, schemaVersion: 1, catalogVersion: 1, defaultCategoryId: null,
      privateFieldsV1: { categories: sealField(key, id, catalog, "categories", []) } });
    raw.seed(rule, { active: true, privateFieldsV1: {
      keyword: sealField(key, id, rule, "keyword", null),
      merchantKeyword: sealField(key, id, rule, "merchantKeyword", "카페"),
      mapping: sealField(key, id, rule, "mapping", { categoryId: "food", merchant: null, memo: null }),
    } });
    raw.seed(claim, { privateFieldsV1: { token: sealField(key, id, claim, "token", "카페") } });
    const run = () => device(() => settleDeviceVisit(db, id, now, 1));
    await expect(run()).resolves.toBe(true);
    expect(raw.document(rule)).toMatchObject({ householdId: id, publicRuleVersion: 1, merchantKeyword: "카페" });
    expect(raw.document(rule)?.mapping).toEqual({ categoryId: "food" });
    expect(raw.document(claim)).toMatchObject({ householdId: id, publicRuleVersion: 1, token: "카페" });
    const migrated = raw.document(rule);
    await expect(run()).resolves.toBe(true);
    expect(raw.document(rule)).toEqual(migrated);
    expect(kms).not.toHaveBeenCalled();
  });

  it("잘못된 규칙의 중첩 정보는 평문으로 내리지 않고 전체 공개 전환을 취소한다", async () => {
    const { raw, db, key, device } = await fixture();
    const catalog = root + "/categoryCatalog/current";
    const rule = root + "/merchantRules/bad";
    raw.seed(catalog, { householdId: id, schemaVersion: 1, catalogVersion: 1, defaultCategoryId: null,
      privateFieldsV1: { categories: sealField(key, id, catalog, "categories", []) } });
    raw.seed(rule, { householdId: id, privateFieldsV1: {
      keyword: sealField(key, id, rule, "keyword", "카페"),
      mapping: sealField(key, id, rule, "mapping", { amountInWon: 12345 }),
    } });
    const report = vi.fn();
    await expect(device(() => settleDeviceVisit(db, id, now, 1, report))).rejects.toThrow("MERCHANT_RULE_INVALID");
    expect(report).toHaveBeenCalledWith("classification", expect.objectContaining({ message: "MERCHANT_RULE_INVALID" }));
    expect(raw.document(catalog)).not.toHaveProperty("categoryOptions");
    expect(raw.document(rule)).not.toHaveProperty("keyword");
    expect(raw.document("operations/devicePrivacyPilot")).not.toHaveProperty("publicClassificationReady");
    raw.seed(rule, { householdId: "other", keyword: "다른 가구" });
    await expect(device(() => publishClassification(db, id))).rejects.toThrow(/MERCHANT_RULE_SCOPE_INVALID|PRIVACY_HOUSEHOLD_MISMATCH/);
    expect(raw.document("operations/devicePrivacyPilot")).not.toHaveProperty("publicClassificationReady");
  });

  it("설정 변경과 동시에 표시 정보와 분류 규칙을 교체하고 다른 가구의 보호 정책은 유지한다", async () => {
    const { raw, db, key, device, read, kms } = await fixture();
    const catalog = root + "/categoryCatalog/current";
    const rule = root + "/merchantRules/cafe";
    raw.seed(root + "/memberships/user", { ...active, memberId: "member", principalUid: "user",
      status: "active", capabilities: ["household.read", "household.write"] });
    const category = { categoryId: "food", name: "식비", color: "#123456", state: "active",
      sortOrder: 1, version: 1, budgetInWon: 250000 };
    raw.seed(catalog, { householdId: id, schemaVersion: 1, catalogVersion: 1, defaultCategoryId: "food",
      privateFieldsV1: { categories: sealField(key, id, catalog, "categories", [category]) } });
    raw.seed(rule, { householdId: id, matchType: "contains", priority: 1, active: true, aggregateVersion: 1,
      privateFieldsV1: { keyword: sealField(key, id, rule, "keyword", "카페"),
        mapping: sealField(key, id, rule, "mapping", { categoryId: "old" }),
        memo: sealField(key, id, rule, "memo", "공개할 수 없는 필드") } });
    const store = new FirebaseCategoryCatalogStore(db, { householdId: id, principalUid: session.uid, commandId: "rename",
      payloadFingerprint: "rename", requestedAt: now.toISOString() });
    await device(() => store.transact(current => ({
      state: { ...current, catalogVersion: current.catalogVersion + 1,
        categories: current.categories.map(item => ({ ...item, name: "음식", version: item.version + 1 })) },
      value: { kind: "success" as const },
    })));
    const archive = createMerchantRuleCategoryArchiveApplication(new FirebasePaymentConfigurationAtomicStore(db));
    await expect(device(() => archive.remap({ householdId: id, processId: "archive", sourceCategoryId: "old",
      destinationCategoryId: "food", occurredAt: now.toISOString() }))).resolves.toEqual({ kind: "success" });
    expect(raw.document(rule)?.privateFieldsV1).toEqual({ memo: expect.any(String) });
    expect(raw.document(rule)).not.toHaveProperty("memo");
    expect((await read(rule))?.memo).toBe("공개할 수 없는 필드");
    expect((await read(catalog))?.categories).toEqual([{ ...category, name: "음식", version: 2 }]);
    const result = await db.runTransaction(tx => readPublicCaptureConfiguration(tx, db, id));
    expect(result?.merchantRules).toMatchObject([{ keyword: "카페", mapping: { categoryId: "food" } }]);
    await expect(readMemberCategoryCatalog(db, id, "user", "member")).resolves.toMatchObject({
      categories: [{ categoryId: "food", name: "음식", color: "#123456", budgetInWon: null }],
    });
    expect(kms).not.toHaveBeenCalled();
    const other = "households/other";
    raw.seed(other, { householdId: "other", encryptionVersion: 1, encryptedHouseholdKey: "fixture" });
    const otherDb = privacyFirestore(raw as unknown as Firestore, { wrap: kms, unwrap: async () => key });
    const otherRef = otherDb.doc(other + "/merchantRules/r");
    await otherRef.set({ householdId: "other", keyword: "약국", mapping: { categoryId: "health" } });
    expect(raw.document(otherRef.path)).toMatchObject({ privateFieldsV1: { keyword: expect.any(String), mapping: expect.any(String) } });
    expect(raw.document(otherRef.path)).not.toHaveProperty("publicRuleVersion");
    await expect(otherRef.set({ householdId: "other", keyword: "약국", publicRuleVersion: 1 })).rejects.toThrow();
  });

  it("기기 키 가구의 시세 수집 실패도 공급자 상태에 포함하고 보유 정보는 전달하지 않는다", async () => {
    const { db, reads, kms } = await fixture();
    const scheduledFor = "2026-03-17T14:55:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(scheduledFor));
    const recordRun = vi.fn(async () => {});
    const pages = createAssetValuationScheduledPages({ database: db, executionKey: "test", scheduledFor, asOfDate: "2026-03-17" }, {
      deviceQuotes: { async getQuote() { return { kind: "failure", code: "INVALID_PROVIDER_DATA", retryable: false }; } },
      providerHealth: { recordRun },
    });
    const refresh = await pages.nextPage();
    expect(refresh?.targets[0].outcome).toMatchObject({ kind: "FAILED", code: "DEVICE_MARKET_PRICE_MISSING" });
    expect(recordRun).toHaveBeenCalledTimes(1);
    expect(recordRun).toHaveBeenCalledWith(expect.objectContaining({
      provider: "naver-domestic", observedAt: scheduledFor, finalResult: { kind: "INVALID_DATA", code: "INVALID_PROVIDER_DATA" },
    }));
    expect(JSON.stringify(recordRun.mock.calls)).not.toMatch(/102110|quantity|사용자 지정|98765|averagePrice/);
    expect(reads).not.toHaveBeenCalled();
    expect(kms).not.toHaveBeenCalled();
  });

  it("예약 실행은 시장 가격만 보존하고 날짜가 다른 시세로 과거 자산을 만들지 않는다", async () => {
    const { raw, db, kms, reads, writes, visit, read, close } = await fixture();
    const original = raw.document(position);
    const signal = root + "/deviceSignals/captures";
    raw.seed(signal, { changedAt: "prior", notificationRetry: "existing" });
    const scheduledFor = "2026-03-17T14:55:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(scheduledFor));
    const pages = createAssetValuationScheduledPages({ database: db, executionKey: "test", scheduledFor, asOfDate: "2026-03-17" }, {
      deviceQuotes: { async getQuote() {
        return { kind: "success", quote: { priceInWon: 12000, observedAt: scheduledFor, provider: "test" } };
      } },
    });
    const refresh = await pages.nextPage();
    expect(refresh?.targets[0].outcome.kind).toBe("SUCCEEDED");
    expect(raw.document(signal)).toMatchObject({
      changedAt: "prior", notificationRetry: "existing", settlementRevision: expect.anything(),
    });
    const snapshot = await pages.nextPage("asset-valuation:snapshot", undefined, targetId =>
      refresh ? { targetIdHash: targetId, ...refresh.targets[0].outcome } : undefined);
    expect(snapshot?.targets[0].outcome).toMatchObject({ kind: "SKIPPED", receipt: "DEVICE_VISIT_REQUIRED" });
    vi.useRealTimers();
    await close("2026-03-17", 99999);
    await expect(close("2026-03-18", 123, "2026-03-19")).rejects.toThrow("DEVICE_MARKET_PRICE_MISSING");
    await close("2026-03-19", 13000);
    expect(raw.paths(snapshots)).toHaveLength(0);
    expect(raw.paths(observations)).toHaveLength(3);
    expect(raw.document(observations + "2026-03-18")).toMatchObject({
      status: "review-required", reason: "DEVICE_MARKET_PRICE_MISSING",
    });
    expect(JSON.stringify(raw.document(observations + "2026-03-17"))).not.toMatch(/quantity|사용자 지정|98765|averagePrice/);
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    await visit();
    expect((await read(snapshots + "2026-03-17"))?.total).toBe(36000);
    expect(await read(snapshots + "2026-03-18")).toBeUndefined();
    expect((await read(snapshots + "2026-03-19"))?.total).toBe(39000);
    expect(raw.document(snapshots + "2026-03-17")).not.toHaveProperty("total");
    expect(raw.document(position)).toEqual(original);
    const first = raw.document(snapshots + "2026-03-17");
    await visit();
    expect(raw.document(snapshots + "2026-03-17")).toEqual(first);
    expect(kms).not.toHaveBeenCalled();
  });

  it("10일씩 이어서 마감하고 그 사이 시세 갱신은 허용하되 보유량 수정은 정산 후에 반영한다", async () => {
    const { db, device, visit, close, raw, read, kms } = await fixture();
    for (let day = 1; day <= 11; day++) await close("2026-03-" + String(day).padStart(2, "0"), 12000 + day);
    const store = new FirebasePortfolioRuntimeStore(db);
    const execute = (refresh: boolean) => {
      const commandName = refresh ? "portfolio.refresh-market-values.v1" : "portfolio.update-position.v1";
      return device(() => store.transact({
        householdId: id, principalUid: "user", actorMemberId: "member", commandId: commandName,
        idempotencyKey: commandName, commandName, payloadFingerprint: commandName, occurredAt: now.toISOString(),
      }, state => ({
        writes: true, events: [], value: { kind: "success", value: {} },
        state: { ...state,
          assets: state.assets.map(a => ({ ...a, currentBalance: refresh ? 90000 : 120000, aggregateVersion: a.aggregateVersion + 1 })),
          positions: state.positions.map(p => ({ ...p, aggregateVersion: p.aggregateVersion + 1,
            ...(refresh ? { lastQuote: { priceInWon: 30000, observedAt: now.toISOString(), provider: "test" } } : { quantity: 4 }) })),
        },
      })));
    };
    expect(await execute(true)).toMatchObject({ value: { kind: "success" } });
    expect(raw.document(position)?.quoteVersionRange).toEqual({ from: 1, to: 2 });
    expect(await visit()).toBe(false);
    expect(raw.paths(snapshots)).toHaveLength(10);
    expect(await execute(false)).toMatchObject({ value: { kind: "error", code: "DEVICE_SETTLEMENT_REQUIRED", retryable: true } });
    expect((await read(position))?.quantity).toBe(3);
    expect(await visit()).toBe(true);
    expect((await read(snapshots + "2026-03-01"))?.total).toBe(36003);
    expect((await read(snapshots + "2026-03-11"))?.total).toBe(36033);
    expect(await execute(false)).toMatchObject({ value: { kind: "success" } });
    expect((await read(position))?.quantity).toBe(4);
    expect(kms).not.toHaveBeenCalled();
  });

  it("정기지출은 한 요청에 4건만 처리하고 다음 요청에서 이어간다", async () => {
    const { db, raw, device, visit } = await fixture();
    await device(() => db.doc("recurring_expenses/phone").set({ householdId: id, creatorMemberId: "member", merchant: "통신비",
      amount: 28000, dayOfMonth: 18, firstApplicableMonth: "2025-11", category: "fixed", isActive: true }));
    expect(await visit()).toBe(false);
    expect(raw.paths(root + "/ledgerTransactions/")).toHaveLength(4);
    expect(await visit()).toBe(true);
    expect(raw.paths(root + "/ledgerTransactions/")).toHaveLength(5);
  });

  it("사용자 보유량이 바뀐 뒤 과거 시세와 새 수량을 섞지 않는다", async () => {
    const { db, device, visit, close, raw } = await fixture();
    await close("2026-03-17", 12000);
    await device(() => db.doc(position).update({ quantity: 20, aggregateVersion: 2 }));
    await close("2026-03-19", 10000);
    await expect(visit()).rejects.toThrow("DEVICE_MARKET_SETTLEMENT_INCOMPLETE");
    expect(raw.document(snapshots + "2026-03-17")).toBeUndefined();
    expect(raw.document(observations + "2026-03-17")?.status).toBe("review-required");
    expect(raw.document(observations + "2026-03-19")?.status).toBe("settled");
  });

  it("정기지출·적금·대출은 미접속 중 처리하지 않고 방문 시 원래 발생일로 한 번씩 반영한다", async () => {
    const { db, raw, device, visit, read, close, kms } = await fixture();
    await device(async () => {
      await db.doc("recurring_expenses/phone").set({ householdId: id, creatorMemberId: "member", merchant: "통신비",
        amount: 28000, dayOfMonth: 18, firstApplicableMonth: "2026-02", category: "fixed", isActive: true });
      for (const type of ["loan", "savings"]) {
        const loan = type === "loan";
        const data = { householdId: id, assetId: type, planId: type, configuredDay: 18,
          operation: loan ? "loan-repayment" : "savings-contribution" };
        await db.doc(root + "/assets/" + type).set({ ...active, assetId: type, type, subType: loan ? "credit" : "installment",
          currentBalance: 1000000 });
        await db.doc(root + "/assetAutomationPlans/" + type).set({ ...data, status: "active", nextDueDate: "2026-02-18",
          currentRevision: 1, aggregateVersion: 1, firstApplicableMonth: "2026-01", activationMonthDisposition: "applicable" });
        await db.doc(root + "/assetAutomationPlanRevisions/" + type + "_1").set({ ...data,
          revision: 1, effectiveFrom: "2026-01-01T00:00:00+09:00", amountInWon: 100000,
          ...(loan ? { repaymentMethod: "equal-principal-and-interest", annualInterestRate: 0 } : {}) });
      }
    });
    const daily = await createRecurringScheduledPages({ ...clock, database: db }).nextPage();
    expect(daily?.targets).toEqual([]);
    const auto = await createAssetAutomationScheduledPages({ ...clock, database: db, occurrenceId: "scheduled" }).nextPage();
    expect(auto?.targets[0].outcome).toEqual({ kind: "SKIPPED", receipt: "DEVICE_VISIT_REQUIRED" });
    await close("2026-03-17", 12000);
    await close("2026-03-18", 12000);
    expect(raw.paths(root + "/assetAutomationExecutions/")).toHaveLength(0);
    expect(raw.paths(root + "/ledgerTransactions/")).toHaveLength(0);
    await visit();
    await visit();
    expect(raw.paths(root + "/assetAutomationExecutions/")).toHaveLength(4);
    expect(raw.paths(root + "/ledgerTransactions/")).toHaveLength(2);
    expect((await read(root + "/assets/loan"))?.currentBalance).toBe(800000);
    expect((await read(root + "/assets/savings"))?.currentBalance).toBe(1200000);
    expect((await read(snapshots + "2026-03-17"))?.total).toBe(236000);
    expect((await read(snapshots + "2026-03-18"))?.total).toBe(436000);
    expect(kms).not.toHaveBeenCalled();
  });

  it("KIND 공시만 수집한 뒤 접속할 때 기준일 수량으로 지급 처리하고 개인 이력은 보호한다", async () => {
    const { db, raw, device, visit, read, kms } = await fixture();
    await device(() => db.doc(stock + "/positionHistory/history").set({ householdId: id, positionId: "etf", assetId: "stock",
      instrument: { market: "KRX", instrumentType: "ETF", code: "102110" }, snapshotDate: "2026-03-10", quantity: 5,
      observedAt: "2026-03-10T14:55:00Z", sourceVersion: 1, operation: "update" }));
    const signal = root + "/deviceSignals/captures";
    raw.seed(signal, { changedAt: "prior", notificationRetry: "existing" });
    const pages = createDividendScheduledPages({ ...clock, database: db, executionKey: "test", periodFrom: "2025-03-20",
      periodTo: "2026-03-20", observedAt: "2026-03-20T10:00:00Z", resolveKrxEtfNames: async () => new Map([["102110", "정식 이름"]]),
      disclosures: {
        async discover({ instrumentName, instrumentCode }) {
          return { kind: "success", attempts: 1, disclosures: [{
            source: "KIND", sourceDisclosureId: "20260310000123", disclosureState: "active", instrumentName,
            instrumentCode, perShareAmount: 120, recordDate: "2026-03-10", paymentDate: "2026-03-18",
            disclosedAt: "2026-03-09", sourceReferenceHash: "test",
          }] };
        },
        async recheck() { return { kind: "no-data", code: "EMPTY", attempts: 1 }; },
      },
    });
    const result = await pages.nextPage();
    expect(result?.targets[0].outcome.kind).toBe("SUCCEEDED");
    expect(raw.paths("dividend_events/")).toHaveLength(0);
    expect(raw.document(signal)).toMatchObject({
      changedAt: "prior", notificationRetry: "existing", settlementRevision: expect.anything(),
    });
    const stored = raw.document(raw.paths(root + "/deviceDividendDisclosures/")[0]);
    expect(stored).toMatchObject({ disclosure: { instrumentName: "정식 이름" } });
    expect(JSON.stringify(stored)).not.toMatch(/quantity|사용자 지정/);
    await visit();
    const events = raw.paths("dividend_events/");
    expect(events).toHaveLength(1);
    expect(await read(events[0])).toMatchObject({ status: "paid", eligibleQuantity: 5, totalAmount: 600 });
    expect(raw.document(events[0])).not.toHaveProperty("totalAmount");
    expect((await read("dividend_snapshots/selected_2026"))?.monthlyAmounts[2]).toBe(600);
    await visit();
    expect(raw.paths("dividend_events/")).toEqual(events);
    expect(kms).not.toHaveBeenCalled();
  });
});

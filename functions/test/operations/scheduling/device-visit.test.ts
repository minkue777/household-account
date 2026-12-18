import { randomBytes } from "node:crypto";
import { FieldPath, type DocumentData, type DocumentReference, type Firestore } from "firebase-admin/firestore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDeviceMarketClosing } from "../../../src/adapters/firebase/portfolio/deviceMarketClosings";
import { FirebasePortfolioRuntimeStore } from "../../../src/adapters/firebase/portfolio/firebasePortfolioRuntimeStore";
import { DeviceWork, runDeviceWork } from "../../../src/adapters/firebase/privacy/deviceWork";
import { openMap, sealField } from "../../../src/adapters/firebase/privacy/fieldCipher";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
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
  return { raw, db, device, read, visit, reads, writes, kms, close };
}

describe("기기 전용 가구 예약과 접속 정산", () => {
  it("예약 실행은 시장 가격만 보존하고 날짜가 다른 시세로 과거 자산을 만들지 않는다", async () => {
    const { raw, db, kms, reads, writes, visit, read, close } = await fixture();
    const original = raw.document(position);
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
    const snapshot = await pages.nextPage("asset-valuation:snapshot", undefined, targetId =>
      refresh ? { targetIdHash: targetId, ...refresh.targets[0].outcome } : undefined);
    expect(snapshot?.targets[0].outcome).toMatchObject({ kind: "SKIPPED", receipt: "DEVICE_VISIT_REQUIRED" });
    vi.useRealTimers();
    await close("2026-03-17", 99999);
    await expect(close("2026-03-18", 123, "2026-03-19")).rejects.toThrow("DEVICE_MARKET_PRICE_MISSING");
    await close("2026-03-19", 13000);
    expect(raw.paths(snapshots)).toHaveLength(0);
    expect(raw.paths(observations)).toHaveLength(2);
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
    const pages = createDividendScheduledPages({ ...clock, database: db, executionKey: "test", periodFrom: "2025-03-20",
      periodTo: "2026-03-20", observedAt: now.toISOString(), resolveKrxEtfNames: async () => new Map([["102110", "정식 이름"]]),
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

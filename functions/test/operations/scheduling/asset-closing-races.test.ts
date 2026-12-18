import type { Firestore } from "firebase-admin/firestore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDeviceMarketClosing, settleMarketClosings } from "../../../src/adapters/firebase/portfolio/deviceMarketClosings";
import { FirebasePortfolioRuntimeStore } from "../../../src/adapters/firebase/portfolio/firebasePortfolioRuntimeStore";
import { createAssetValuationScheduledPages } from "../../../src/operations/scheduling/assetValuationScheduledPages";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const id = "test-house";
const root = "households/" + id;
const stock = root + "/assets/stock";
const date = "2026-03-17";
const at = date + "T14:55:00.000Z";
const closing = root + "/deviceMarketClosings/" + date;
const signal = root + "/deviceSignals/captures";
const snapshot = root + "/assetSnapshots/" + date;
const active = { householdId: id, lifecycleState: "active", aggregateVersion: 1 };
const quote = { kind: "success", quote: { priceInWon: 12000, observedAt: at, provider: "test" } } as const;

function fixture() {
  const raw = new InMemoryFirestore();
  const db = raw as unknown as Firestore;
  raw.seed(root, { ...active, devicePilot: true, encryptionVersion: 1 });
  raw.seed("operations/devicePrivacyPilot", { version: 1, householdId: id });
  raw.seed(stock, { ...active, assetId: "stock", type: "stock", currentBalance: 10000 });
  function add(code: string) {
    raw.seed(stock + "/positions/" + code, { ...active, assetId: "stock", positionId: code, market: "KRX",
      instrumentType: "etf", instrumentCode: code, instrumentName: "종목", quantity: 2, averagePriceInWon: 5000 });
  }
  add("102110");
  const close = (getQuote: Parameters<typeof recordDeviceMarketClosing>[4]["getQuote"]) =>
    recordDeviceMarketClosing(db, id, date, at, { getQuote });
  const visit = () => settleMarketClosings(db, id, date);
  const edit = () => new FirebasePortfolioRuntimeStore(db).transact({
    commandName: "portfolio.update-position.v1", commandId: "edit", idempotencyKey: "edit", payloadFingerprint: "edit",
    householdId: id, principalUid: "user", actorMemberId: "member", occurredAt: at,
  }, state => ({ writes: false, events: [], value: { kind: "success", value: {} }, state }));
  return { raw, db, add, close, visit, edit };
}

function savings(raw: InMemoryFirestore, version: number, currentBalance: number) {
  raw.seed(root + "/assets/savings", { ...active, assetId: "savings", type: "savings", subType: "installment",
    aggregateVersion: version, currentBalance });
}

function contribution(raw: InMemoryFirestore, processedAt: string, effectiveDate = date, resultingAssetVersion = 2) {
  savings(raw, 2, 1100000);
  raw.seed(root + "/assetAutomationExecutions/deposit", { assetId: "savings", status: "applied", effectiveDate,
    processedAt, createdAt: new Date(), balanceDeltaInWon: 100000, resultingAssetVersion });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at));
  vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", id);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("23:55 미접속 자산 마감", () => {
  it("23:55 예약 후 실제 수집 전에 반영한 납입은 보유 버전에서 다시 빼지 않는다", async () => {
    const { raw, close, visit } = fixture();
    vi.setSystemTime(new Date(date + "T14:55:04Z"));
    contribution(raw, new Date().toISOString());
    vi.setSystemTime(new Date(date + "T14:55:10Z"));
    await close(async () => quote);
    await expect(visit()).resolves.toBe(true);
    expect(raw.document(snapshot)?.total).toBe(1124000);
    expect(raw.document(closing)?.status).toBe("settled");
  });

  it.each([[date, 1124000], ["2026-03-18", 1024000]] as const)(
    "23:54:59 시작하여 수집 후 커밋된 납입은 적용일 %s 기준으로 반영한다", async (effectiveDate, total) => {
      const { raw, close, visit } = fixture();
      savings(raw, 1, 1000000);
      await close(async () => quote);
      vi.setSystemTime(new Date(date + "T14:55:01Z"));
      contribution(raw, date + "T14:54:59Z", effectiveDate);
      await expect(visit()).resolves.toBe(true);
      expect(raw.document(snapshot)?.total).toBe(total);
    },
  );

  it("납입 건수가 맞아도 실제 자산과 실행 버전이 다르면 잔액을 추정하지 않는다", async () => {
    const { raw, close, visit } = fixture();
    savings(raw, 1, 1000000);
    await close(async () => quote);
    vi.setSystemTime(new Date(date + "T14:55:01Z"));
    contribution(raw, new Date().toISOString(), date, 3);
    await expect(visit()).rejects.toThrow("DEVICE_MARKET_SETTLEMENT_INCOMPLETE");
    expect(raw.document(snapshot)).toBeUndefined();
    expect(raw.document(closing)).toMatchObject({ status: "review-required", reason: "DEVICE_MARKET_AUTOMATION_MISMATCH" });
  });

  it("외부 조회 중 추가한 종목은 이전 보유량과 섞지 않고 다음 편집을 허용한다", async () => {
    const { raw, close, add, edit, visit } = fixture();
    await expect(close(async () => {
      add("005930");
      return quote;
    })).rejects.toThrow("DEVICE_MARKET_HOLDINGS_CHANGED");
    expect(raw.document(closing)).toMatchObject({ status: "review-required", reason: "DEVICE_MARKET_HOLDINGS_CHANGED" });
    expect(raw.document(signal)).toBeUndefined();
    expect(await visit()).toBe(true);
    expect(raw.document(snapshot)).toBeUndefined();
    expect(await edit()).toMatchObject({ value: { kind: "success" } });
  });

  it.each(["new-position", "missing-price", "wrong-date"])("이미 대기하던 %s 문제를 분리하여 반복 실패를 막는다", async issue => {
    const { raw, close, add, edit, visit } = fixture();
    await close(async () => quote);
    if (issue === "new-position") add("005930");
    if (issue === "missing-price") await raw.doc(closing).update({ observations: [] });
    if (issue === "wrong-date") await raw.doc(closing).update({ calculatedAt: "2026-03-18T14:55:00Z" });
    await expect(visit()).rejects.toThrow("DEVICE_MARKET_SETTLEMENT_INCOMPLETE");
    expect(raw.document(closing)?.status).toBe("review-required");
    expect(await visit()).toBe(true);
    expect(raw.document(snapshot)).toBeUndefined();
    expect(await edit()).toMatchObject({ value: { kind: "success" } });
  });

  it("일시 실패한 종목만 다시 요청하고 재실행 때도 먼저 확인한 당일 가격을 보존한다", async () => {
    const { raw, add, close, visit } = fixture();
    add("005930");
    raw.seed(signal, { changedAt: "preserved" });
    let failures = 0;
    await expect(close(async ({ instrumentCode }) => {
      if (instrumentCode === "102110") return quote;
      failures++;
      if (failures === 1) throw new Error("TIMEOUT");
      return { kind: "failure", code: "TEMPORARY", retryable: true };
    })).rejects.toThrow("DEVICE_MARKET_PRICE_MISSING");
    expect(failures).toBe(3);
    expect(raw.document(closing)).toMatchObject({ status: "review-required", observations: [{ symbol: "KRX:102110" }] });
    expect(raw.document(signal)).toEqual({ changedAt: "preserved" });
    const retried: string[] = [];
    await close(async ({ instrumentCode }) => {
      retried.push(instrumentCode);
      return { kind: "success", quote: { ...quote.quote, priceInWon: 15000 } };
    });
    expect(retried).toEqual(["005930"]);
    expect(raw.document(signal)).toMatchObject({ changedAt: "preserved", settlementRevision: expect.any(Date) });
    expect(raw.document(closing)?.reason).toBeUndefined();
    expect(await visit()).toBe(true);
    expect(raw.document(snapshot)?.total).toBe(54000);
    expect(raw.document(closing)?.status).toBe("settled");
  });

  it("자정 이후 늦게 호출된 예약은 당일 시세를 전날 가격으로 확정하지 않는다", async () => {
    const { raw, close, edit } = fixture();
    vi.setSystemTime(new Date("2026-03-17T15:00:01Z"));
    const query = vi.fn(async () => quote);
    await expect(close(query)).rejects.toThrow("DEVICE_MARKET_DATE_MISMATCH");
    expect(query).not.toHaveBeenCalled();
    expect(raw.document(closing)).toMatchObject({ status: "review-required", reason: "DEVICE_MARKET_DATE_MISMATCH" });
    expect(raw.document(snapshot)).toBeUndefined();
    expect(await edit()).toMatchObject({ value: { kind: "success" } });
  });

  it("시세 조회 중 가구가 삭제되면 새 마감이나 정산 요청을 남기지 않는다", async () => {
    const { raw, close } = fixture();
    await expect(close(async () => {
      await raw.doc(root).update({ lifecycleState: "deleted", deletedAt: at });
      return quote;
    })).resolves.toBe("inactive");
    expect(raw.document(closing)).toBeUndefined();
    expect(raw.document(signal)).toBeUndefined();
  });
});

describe("일반 가구 예약 마감", () => {
  it("진행 중인 갱신을 완료로 보지 않고 예약 갱신이 끝난 뒤의 잔액만 저장한다", async () => {
    const { raw, db } = fixture();
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", "");
    raw.seed(root, active);
    let busy = true;
    const job = createAssetValuationScheduledPages({ database: db, executionKey: "daily", scheduledFor: at, asOfDate: date }, {
      households: { async next() { return { householdId: id, active: true }; } },
      refresh: { async refreshMarketValues() {
        if (busy) return { kind: "success", value: { skippedReason: "MARKET_REFRESH_IN_PROGRESS" } };
        await raw.doc(stock).update({ currentBalance: 24000 });
        return { kind: "success", value: { refreshedCount: 1 } };
      } },
    });
    const refresh = await job.nextPage();
    const project = () => job.nextPage("asset-valuation:snapshot", undefined, targetIdHash =>
      ({ targetIdHash, ...refresh!.targets[0].outcome }));
    expect((await project())?.targets[0].outcome).toMatchObject({ kind: "FAILED", retryable: true });
    expect(raw.document(snapshot)).toBeUndefined();
    busy = false;
    expect((await project())?.targets[0].outcome.kind).toBe("SUCCEEDED");
    expect(raw.document(snapshot)?.total).toBe(24000);
  });

  it("대상 조회가 끝난 후 삭제된 가구에는 시세와 스냅샷을 저장하지 않는다", async () => {
    const { raw, db } = fixture();
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", "");
    raw.seed(root, { ...active, lifecycleState: "deleted", deletedAt: at });
    const refresh = await new FirebasePortfolioRuntimeStore(db).transact({
      commandName: "portfolio.refresh-market-values.v1", commandId: "refresh", idempotencyKey: "refresh",
      payloadFingerprint: "refresh", householdId: id, principalUid: "system:asset-valuation-daily", actorMemberId: "system", occurredAt: at,
    }, () => { throw new Error("삭제 후 변경 금지"); });
    expect(refresh).toMatchObject({ value: { value: { skippedReason: "HOUSEHOLD_NOT_ACTIVE" } } });
    const job = createAssetValuationScheduledPages({ database: db, executionKey: "daily", scheduledFor: at, asOfDate: date }, {
      households: { async next() { return { householdId: id, active: true }; } },
    });
    const page = await job.nextPage("asset-valuation:snapshot", undefined, targetIdHash =>
      ({ targetIdHash, kind: "SUCCEEDED", receipt: "refresh" }));
    expect(page?.targets[0].outcome.kind).toBe("FAILED");
    expect(raw.document(snapshot)).toBeUndefined();
  });
});

import type { DocumentData, DocumentReference, Firestore } from "firebase-admin/firestore";
import { afterEach, describe, expect, it, vi } from "vitest";
import { settleDeviceDividends } from "../../../src/adapters/firebase/dividends/deviceDisclosures";
import { FirebaseScheduledJobExecutionRepository } from "../../../src/adapters/firebase/operations/firebaseScheduledJobStores";
import type { KindDividendDisclosure, KindDividendDiscoveryResult } from "../../../src/contexts/portfolio/dividends/application/ports/out/dividendScheduledRuntimePorts";
import { createDividendScheduledPages } from "../../../src/operations/scheduling/dividendScheduledPages";
import { createScheduledJobExecutionApplication } from "../../../src/platform/external-operations/application/scheduledJobExecutionApplication";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

vi.mock("firebase-functions", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const id = "home";
const day = "2026-12-18";
const scheduled = day + "T10:00:00.000Z";
const root = "households/" + id;
const asset = root + "/assets/stock";
const disclosurePath = root + "/deviceDividendDisclosures/";
const signal = root + "/deviceSignals/captures";
const annual = "dividend_snapshots/home_2026";
const active = { householdId: id, lifecycleState: "active", aggregateVersion: 1 };
const empty = { kind: "no-data", attempts: 0, code: "EMPTY" } as const;
const unavailable = { kind: "retryable-failure", attempts: 1, code: "TIMEOUT" } as const;

function fact(index: number): KindDividendDisclosure {
  return { source: "KIND", sourceDisclosureId: "2026121000000" + index, instrumentCode: "102110", instrumentName: "ETF",
    recordDate: "2026-12-15", paymentDate: day, perShareAmount: 10, disclosedAt: "2026-12-10",
    disclosureState: "active", sourceReferenceHash: "ref" + index };
}

function setup(device = true) {
  vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", device ? id : "");
  const raw = Object.assign(new InMemoryFirestore(), {
    bulkWriter: () => ({ set: (ref: DocumentReference, data: DocumentData) => ref.set(data), async close() {} }),
  });
  const database = raw as unknown as Firestore;
  if (device) raw.seed("operations/devicePrivacyPilot", { version: 1, householdId: id, inboxReady: true });
  raw.seed(root, { ...active, ...(device && { devicePilot: true, encryptionVersion: 1 }) });
  raw.seed(asset, { ...active, assetId: "stock" });
  raw.seed(asset + "/positions/etf", { ...active, assetId: "stock", market: "KRX", instrumentType: "etf",
    instrumentCode: "102110", instrumentName: "개인 별칭", quantity: 5, updatedAt: scheduled });
  const history = (date: string, quantity: number, assetId = "stock") => raw.seed(root + "/assets/" + assetId + "/positionHistory/" + date, {
    householdId: id, assetId, positionId: "etf", instrument: { market: "KRX", code: "102110" },
    snapshotDate: date, quantity, observedAt: date + "T06:00:00Z", sourceVersion: quantity, operation: "update",
  });
  function event(index: number, status: "fixed" | "announced" | "paid", overrides = {}) {
    const path = "dividend_events/" + index;
    raw.seed(path, { ...active, ...fact(index), sourceAssetIds: ["stock"], eventId: "event" + index, status,
      ...(status === "announced" ? {} : { eligibleQuantity: 5, totalAmount: 50 }), ...overrides });
    return path;
  }
  function pages(discover: () => Promise<KindDividendDiscoveryResult>, observedAt = scheduled) {
    return createDividendScheduledPages({
      database, executionKey: "daily-" + observedAt, asOfDate: day, periodFrom: "2025-12-18", periodTo: day,
      observedAt, pageSize: 50, resolveKrxEtfNames: async () => new Map([["102110", "ETF"]]),
      disclosures: { discover, recheck: async () => empty },
    });
  }
  const visit = (at = scheduled) => settleDeviceDividends(database, id, day, at);
  return { raw, database, history, event, pages, visit };
}

describe("기기 키 가구 배당 정산", () => {
  it.each(["deleted", "during-fetch", "mismatch"])("비활성 가구는 건너뛰고 설정 불일치만 실패한다 (%s)", async mode => {
    const { raw, pages } = setup();
    const disable = () => raw.seed(root, { ...active, lifecycleState: "deleted", deletedAt: scheduled });
    if (mode === "deleted") disable();
    if (mode === "mismatch") raw.seed("operations/devicePrivacyPilot", { householdId: "other", version: 1 });
    const discover = vi.fn(async () => {
      disable();
      return { kind: "success" as const, attempts: 1, disclosures: [fact(1)] };
    });
    const result = await pages(discover).nextPage();
    expect(result?.targets[0].outcome).toMatchObject(mode === "mismatch" ? { kind: "FAILED" } :
      { kind: "SKIPPED", receipt: "HOUSEHOLD_NOT_ACTIVE" });
    expect(discover).toHaveBeenCalledTimes(mode === "during-fetch" ? 1 : 0);
    expect(raw.paths(disclosurePath)).toHaveLength(0);
    expect(raw.document(signal)).toBeUndefined();
  });

  it("당일 이른 접속 시 전일 수량으로 확정하지 않고 새 공시가 없어도 19시에 기기를 깨운다", async () => {
    const { raw, history, event, visit, pages } = setup();
    raw.seed(signal, { changedAt: "payment" });
    history("2026-12-17", 5);
    const path = event(1, "announced", { recordDate: day, paymentDate: "2026-12-22" });
    expect(await visit(day + "T09:59:59.999Z")).toBe(true);
    expect(raw.document(path)?.status).toBe("announced");
    history(day, 10);
    await pages(async () => empty).nextPage();
    expect(raw.document(signal)).toMatchObject({ changedAt: "payment", settlementRevision: expect.any(Date) });
    expect(await visit()).toBe(true);
    expect(raw.document(path)).toMatchObject({ status: "fixed", eligibleQuantity: 10, totalAmount: 100 });
  });

  it("같은 종목을 두 계좌에서 수집한 뒤 한 계좌의 종목을 삭제해도 양쪽 기준일 수량을 한 번만 더한다", async () => {
    const { raw, history, visit, pages } = setup();
    raw.seed(root + "/assets/isa", { ...active, assetId: "isa" });
    raw.seed(root + "/assets/isa/positions/etf", { ...raw.document(asset + "/positions/etf"), assetId: "isa" });
    history("2026-12-15", 5);
    history("2026-12-15", 3, "isa");
    await pages(async () => ({ kind: "success", disclosures: [fact(1)], attempts: 1 })).nextPage();
    const saved = raw.document(raw.paths(disclosurePath)[0]);
    expect(saved?.sourceAssetIds).toEqual(["isa", "stock"]);
    expect(JSON.stringify(saved)).not.toMatch(/quantity|개인 별칭/);
    raw.remove(asset + "/positions/etf");
    expect(await visit()).toBe(true);
    expect(await visit()).toBe(true);
    expect(raw.paths("dividend_events/")).toHaveLength(1);
    expect(raw.document(raw.paths("dividend_events/")[0])).toMatchObject({ status: "paid", totalAmount: 80 });
    expect(raw.document(annual)?.monthlyAmounts).toMatchObject([...Array(11).fill(0), 80]);
  });

  it("최초 공시 조회와 지급 트랜잭션 사이에 수집한 취소를 유실하지 않는다", async () => {
    const { raw, event, visit, pages } = setup();
    const path = event(1, "fixed");
    const run = raw.runTransaction.bind(raw);
    vi.spyOn(raw, "runTransaction").mockImplementationOnce(async operation => {
      await pages(async () => ({ kind: "success", attempts: 0,
        disclosures: [{ ...fact(1), disclosureState: "cancelled" }] })).nextPage();
      return run(operation);
    });
    expect(await visit()).toBe(false);
    expect(raw.document(path)?.status).toBe("fixed");
    expect(await visit()).toBe(true);
    expect(raw.document(path)).toBeUndefined();
  });

  it("다음 묶음의 취소·정정을 미리 지급 처리하지 않는다", async () => {
    const { raw, event, visit, history } = setup();
    history("2026-12-15", 5);
    for (let i = 0; i < 6; i++) {
      event(i, i < 4 ? "paid" : "fixed");
      const change = i === 4 ? { disclosureState: "cancelled" } :
        i === 5 ? { perShareAmount: 20, sourceReferenceHash: "changed" } : {};
      raw.seed(disclosurePath + i, { status: "pending", observedAt: scheduled, disclosure: { ...fact(i), ...change } });
    }
    expect(await visit()).toBe(false);
    expect(raw.document("dividend_events/4")?.status).toBe("fixed");
    expect(await visit()).toBe(true);
    expect(raw.document("dividend_events/4")).toBeUndefined();
    expect(raw.document("dividend_events/5")).toMatchObject({ status: "paid", totalAmount: 100 });
    expect(raw.document(annual)?.monthlyAmounts).toMatchObject([...Array(11).fill(0), 300]);
  });

  it("대기 공시가 많아도 네 건과 다음 한 건만 읽고 마지막 취소까지 적용한 뒤 지급한다", async () => {
    const { raw, event, visit } = setup();
    const normal = event(1, "fixed");
    const cancelled = event(22, "fixed");
    for (let i = 10; i <= 22; i++) {
      raw.seed(disclosurePath + i, { status: "pending", observedAt: scheduled, sourceAssetIds: ["stock"],
        disclosure: { ...fact(i), disclosureState: "cancelled" } });
    }
    const query = raw.collection(root + "/deviceDividendDisclosures").orderBy("__name__");
    const reads = vi.spyOn(Object.getPrototypeOf(query) as typeof query, "get");
    for (let i = 0; i < 3; i++) {
      expect(await visit()).toBe(false);
      expect(raw.document(normal)?.status).toBe("fixed");
      expect(raw.document(cancelled)?.status).toBe("fixed");
    }
    expect(await visit()).toBe(true);
    const pages = await Promise.all(reads.mock.results.map(call => call.value));
    const pending = pages.filter(page => page.docs[0]?.ref.parent.path === query.collectionPath);
    expect(pending.map(page => page.size)).toEqual([5, 5, 5, 1]);
    expect(raw.document(cancelled)).toBeUndefined();
    expect(raw.document(normal)?.status).toBe("paid");
    expect(raw.document(annual)?.monthlyAmounts).toMatchObject([...Array(11).fill(0), 50]);
  });

  it("보류된 정정 다섯 건 뒤의 취소 공시를 찾아 적용하고 보류 건은 지급하지 않는다", async () => {
    const { raw, event, visit } = setup();
    for (let i = 0; i < 5; i++) {
      event(i, "fixed");
      raw.seed(disclosurePath + i, { status: "pending", observedAt: scheduled, sourceAssetIds: ["stock"],
        heldEventId: "event" + i, disclosure: { ...fact(i), perShareAmount: 20, sourceReferenceHash: "changed" } });
    }
    const cancelled = event(5, "fixed");
    raw.seed(disclosurePath + 5, { status: "pending", observedAt: scheduled, sourceAssetIds: ["stock"],
      disclosure: { ...fact(5), disclosureState: "cancelled" } });
    raw.seed(root + "/deviceSignals/dividends", { cycle: day + ":closed", pendingCursor: "4" });
    expect(await visit()).toBe(false);
    expect(raw.document(cancelled)).toBeUndefined();
    expect(await visit()).toBe(true);
    for (let i = 0; i < 5; i++) expect(raw.document("dividend_events/" + i)?.status).toBe("fixed");
  });

  it("보유 이력이 없는 첫 네 건을 건너뛰고 이후 지급 건을 마감한다", async () => {
    const { raw, event, visit } = setup();
    for (let i = 0; i < 4; i++) event(i, "announced");
    const last = event(4, "fixed");
    expect(await visit()).toBe(false);
    expect(await visit()).toBe(true);
    expect(raw.document("dividend_events/0")?.status).toBe("announced");
    expect(raw.document(last)?.status).toBe("paid");
    expect(raw.document(annual)?.monthlyAmounts).toMatchObject([...Array(11).fill(0), 50]);
  });

  it("계좌 근거가 일부 빠진 확정 건과 정정은 보류하고 뒤쪽 정상 지급과 합계 갱신을 계속한다", async () => {
    const { raw, history, event, visit } = setup();
    history("2026-12-15", 5);
    for (let i = 0; i < 4; i++) event(i, "fixed", { sourceAssetIds: ["stock", "isa"],
      eligibilityContributions: [{ assetId: "stock", quantity: 5 }] });
    for (let i = 4; i < 9; i++) {
      event(i, "fixed");
      raw.seed(disclosurePath + i, { status: "pending", observedAt: scheduled, sourceAssetIds: ["stock", "isa"],
        disclosure: { ...fact(i), perShareAmount: 20, sourceReferenceHash: "changed" } });
    }
    const normal = event(9, "fixed");
    for (let i = 0; i < 3; i++) expect(await visit()).toBe(false);
    expect(await visit()).toBe(true);
    for (let i = 0; i < 9; i++) expect(raw.document("dividend_events/" + i)?.status).toBe("fixed");
    expect(raw.document(normal)?.status).toBe("paid");
    expect(raw.document(annual)?.events).toMatchObject({ event9: { status: "paid" } });
    history("2026-12-15", 3, "isa");
    for (let i = 0; i < 3; i++) expect(await visit()).toBe(false);
    expect(await visit()).toBe(true);
    expect(raw.document("dividend_events/4")).toMatchObject({ status: "paid", totalAmount: 160 });
    expect(raw.document(annual)?.events).toMatchObject({ event8: { totalAmount: 160 } });
  });

  it("정정 근거 조회 중 인프라 장애는 근거 미관측과 구분해서 재시도한다", async () => {
    const { raw, event, history, visit } = setup();
    const path = event(1, "fixed");
    raw.seed(disclosurePath + 1, { status: "pending", observedAt: scheduled, sourceAssetIds: ["stock"],
      disclosure: { ...fact(1), perShareAmount: 20, sourceReferenceHash: "changed" } });
    history("2026-12-15", 5);
    vi.spyOn(raw, "collectionGroup").mockImplementationOnce(() => { throw new Error("unavailable"); });
    await expect(visit()).rejects.toThrow("DEVICE_DIVIDEND_SETTLEMENT_INCOMPLETE");
    expect(raw.document(path)?.status).toBe("fixed");
    expect(raw.document(disclosurePath + 1)?.status).toBe("pending");
    expect(await visit()).toBe(true);
    expect(raw.document(path)).toMatchObject({ status: "paid", totalAmount: 100 });
  });

  it("지급 완료 직후 합계 기록에 실패해도 공시 없는 다음 정산에서 복구한다", async () => {
    const { raw, event, visit } = setup();
    const path = event(1, "fixed");
    const write = raw.write.bind(raw);
    vi.spyOn(raw, "write").mockImplementation((ref, ...args) => {
      if (ref === annual) throw new Error("projection failed");
      write(ref, ...args);
    });
    await expect(visit()).rejects.toThrow("projection failed");
    expect(raw.document(path)?.status).toBe("paid");
    expect(raw.document(annual)).toBeUndefined();
    vi.restoreAllMocks();
    expect(await visit()).toBe(true);
    expect(raw.document(annual)?.monthlyAmounts).toMatchObject([...Array(11).fill(0), 50]);
  });

  it("기기 키 가구만 KIND를 조회해도 3회 연속 전체 실패로 집계한다", async () => {
    const { raw, pages } = setup();
    for (let i = 14; i <= 16; i++) {
      const run = pages(async () => unavailable, "2026-12-" + i + "T10:00:00Z");
      const discovery = await run.nextPage();
      expect(discovery?.targets[0].outcome.kind).toBe("FAILED");
      await run.nextPage(discovery?.checkpointAfter);
    }
    expect(raw.document(raw.paths("operations/runtime/providerHealth/")[0])).toMatchObject({
      status: "outage", consecutiveFailedRuns: 3,
    });
  });
});

it("기존 가구도 정정 이력이 부족한 건만 보류하고 뒤에 있는 같은 종목 취소와 지급을 처리한다", async () => {
  const { raw, event, pages } = setup(false);
  const corrected = event(1, "fixed");
  const cancelled = event(2, "fixed");
  const normal = event(3, "fixed");
  const run = pages(async () => ({ kind: "success", attempts: 1, disclosures: [
    { ...fact(1), perShareAmount: 20, sourceReferenceHash: "corrected" },
    { ...fact(2), disclosureState: "cancelled" },
  ] }));
  const discovery = await run.nextPage();
  expect(discovery?.targets[0].outcome.kind).toBe("FAILED");
  await run.nextPage(discovery?.checkpointAfter);
  expect(raw.document(corrected)?.status).toBe("fixed");
  expect(raw.document(cancelled)).toBeUndefined();
  expect(raw.document(normal)?.status).toBe("paid");
});

it("기존 가구에서 같은 실행의 재시도로 지급 건이 생기면 이전 성공한 연간 합계도 다시 계산한다", async () => {
  const { raw, database, history, pages } = setup(false);
  history("2026-12-15", 5);
  const repository = new FirebaseScheduledJobExecutionRepository(database, () => scheduled);
  const execute = (response: KindDividendDiscoveryResult) => createScheduledJobExecutionApplication({
    repository, pages: pages(async () => response), clock: { now: () => scheduled }, observations: { record() {} },
    identity: { runId: () => "daily", hash: value => value, leaseToken: (_, attempt) => "attempt-" + attempt },
  }).run({ jobName: "dividend-hourly", executionKey: "daily-" + scheduled, workerId: "worker",
    scheduledFor: scheduled, deadlineAt: day + "T10:04:00.000Z" });
  expect((await execute(unavailable)).status).toBe("PARTIAL_FAILURE");
  expect(raw.paths("dividend_events/")).toHaveLength(0);
  expect((await execute({ kind: "success", disclosures: [fact(1)], attempts: 0 })).status).toBe("COMPLETE");
  expect(raw.document(annual)?.monthlyAmounts).toMatchObject([...Array(11).fill(0), 50]);
});

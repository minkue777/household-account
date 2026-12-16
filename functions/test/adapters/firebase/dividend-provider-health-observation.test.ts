import type * as firestore from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FirebaseDividendProviderObservation } from "../../../src/adapters/firebase/dividends/firebaseDividendProviderObservation";
import { FirebaseDividendEventRuntimeRepository } from "../../../src/adapters/firebase/dividends/firebaseDividendEventRuntimeRepository";
import { KindEtfDividendDisclosureSource } from "../../../src/adapters/http/kindEtfDividendDisclosureSource";
import { createDividendScheduledRuntimeApplication } from "../../../src/contexts/portfolio/dividends/application/dividendScheduledRuntimeApplication";
import { InMemoryFirestore, documentReadPaths } from "../../support/in-memory-firestore";

vi.mock("firebase-functions", () => ({ logger: { info: vi.fn(), error: vi.fn() } }));

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe("EXT-001 실제 KIND 관측 저장소와 Cloud Monitoring 전이 로그", () => {
  it("중복 알림은 추가 읽기 없이 최초 결과만 남기고 실행 요약은 한 번에 읽는다", async () => {
    const memory = new InMemoryFirestore();
    const observations = new FirebaseDividendProviderObservation(memory as unknown as firestore.Firestore);
    const run = { executionKey: "daily", observedAt: "2026-09-01T11:00:00+09:00" };
    const input = { ...run, targetId: "instrument:aaa", attempts: 1 };
    await observations.record({ ...input, resultKind: "SUCCESS" });
    await observations.record({ ...input, resultKind: "CONTRACT_FAILURE" });
    expect(memory.transactionReads()).toEqual([]);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();

    const transaction = memory.runTransaction.bind(memory);
    const batches: string[][] = [];
    memory.runTransaction = operation => transaction(async tx => {
      const getAll = tx.getAll.bind(tx);
      tx.getAll = (...refs) => {
        batches.push(documentReadPaths(refs));
        return getAll(...refs);
      };
      return operation(tx);
    });
    await observations.finalizeRun(run);
    const [health] = memory.paths("operations/runtime/providerHealth/");
    expect(batches).toEqual([[memory.paths("operations/runtime/providerHealthRunReceipts/")[0], health]]);
    expect(memory.document(health)).toMatchObject({ lastRunSucceededTargets: 1, lastRunFailedTargets: 0 });
  });

  it("중복과 다른 문서 생성 실패를 숨기거나 성공 로그로 기록하지 않는다", async () => {
    const memory = new InMemoryFirestore();
    const observations = new FirebaseDividendProviderObservation(memory as unknown as firestore.Firestore);
    const failure = Object.assign(new Error("UNAVAILABLE"), { code: 14 });
    vi.spyOn(memory, "write").mockImplementationOnce(() => { throw failure; });
    await expect(observations.record({
      executionKey: "daily", observedAt: "2026-09-01T11:00:00+09:00",
      targetId: "instrument:aaa", attempts: 1, resultKind: "SUCCESS",
    })).rejects.toBe(failure);
    expect(logger.info).not.toHaveBeenCalled();
    expect(memory.paths("operations/runtime/providerObservationReceipts/")).toEqual([]);
  });

  it("공시 번호 없는 구형 이벤트의 로컬 no-data는 KIND 장애 streak와 열린 경보를 해제하지 않는다", async () => {
    const memory = new InMemoryFirestore();
    memory.seed("dividend_events/legacy", { householdId: "house", instrumentCode: "ETF", instrumentName: "ETF", recordDate: "2026-09-01", paymentDate: "2099-09-20", perShareAmount: 100, status: "fixed", eligibleQuantity: 1, totalAmount: 100, aggregateVersion: 1 });
    const database = memory as unknown as firestore.Firestore;
    const observations = new FirebaseDividendProviderObservation(database);
    const http = { execute: vi.fn(async () => { throw new Error("legacy identity must not call HTTP"); }) };
    const runtime = createDividendScheduledRuntimeApplication({
      disclosures: new KindEtfDividendDisclosureSource(http),
      events: new FirebaseDividendEventRuntimeRepository(database),
      holdings: { async listActiveKrxEtfTargets() { return { items: [] }; }, async listPositionHistory() { return []; } },
      providerObservations: observations,
    });
    for (let sequence = 1; sequence <= 4; sequence += 1) {
      const executionKey = `outage:${sequence}`;
      const observedAt = `2026-09-0${sequence}T11:00:00+09:00`;
      await observations.record({ executionKey, observedAt, targetId: "instrument:current", resultKind: "CONTRACT_FAILURE", errorCode: "HTTP_STATUS_NOT_SUPPORTED", attempts: 1, httpStatus: 403 });
      await runtime.runLifecyclePage({ limit: 10, executionKey, observedAt, asOfDate: "2026-09-20" });
    }
    expect(http.execute).not.toHaveBeenCalled();
    expect(memory.document(memory.paths("operations/runtime/providerHealth/")[0])).toMatchObject({ status: "outage", consecutiveFailedRuns: 4, alertState: "open", lastRunFailedTargets: 1, lastRunSucceededTargets: 0 });
    expect(memory.paths("operations/runtime/providerObservationReceipts/")).toHaveLength(4);
    expect(vi.mocked(logger.info).mock.calls.filter(([event]) => event === "provider-health-alert-resolved")).toHaveLength(0);
  });

  it("부분 실패는 degraded, 전체 실패 3회는 open, 부분 복구는 동일 경보 resolve이며 replay가 중복 경보를 만들지 않는다", async () => {
    const channel = "projects/test/notificationChannels/provider-email";
    vi.stubEnv("CLOUD_MONITORING_NOTIFICATION_CHANNEL", channel);
    const memory = new InMemoryFirestore();
    const observations = new FirebaseDividendProviderObservation(memory as unknown as firestore.Firestore);
    const finish = async (sequence: number, partialSuccess: boolean) => {
      const executionKey = `dividend-hourly:household-secret:${sequence}`;
      const observedAt = `2026-09-0${sequence}T11:00:00+09:00`;
      for (const [index, resultKind] of (partialSuccess ? ["SUCCESS", "CONTRACT_FAILURE"] : ["CONTRACT_FAILURE", "CONTRACT_FAILURE"]).entries()) {
        const input = {
          executionKey, observedAt, targetId: `instrument:private-${index}`,
          resultKind: resultKind as "SUCCESS" | "CONTRACT_FAILURE", attempts: 3,
          ...(resultKind === "CONTRACT_FAILURE" ? { errorCode: "HTTP_STATUS_NOT_SUPPORTED", httpStatus: 403, stage: "search" } : {}),
        };
        await observations.record(input);
        await observations.record(input);
      }
      await observations.finalizeRun({ executionKey, observedAt });
      await observations.finalizeRun({ executionKey, observedAt });
      const healthPath = memory.paths("operations/runtime/providerHealth/")[0];
      return memory.document(healthPath);
    };
    const alertPayloads = () => [...vi.mocked(logger.error).mock.calls, ...vi.mocked(logger.info).mock.calls]
      .filter(([event]) => event === "provider-health-alert" || event === "provider-health-alert-resolved")
      .map(([, payload]) => payload as Record<string, unknown>);

    expect(await finish(1, true)).toMatchObject({ provider: "KIND", operation: "dividend-disclosure", status: "degraded", consecutiveFailedRuns: 0, alertState: "closed", lastRunSucceededTargets: 1, lastRunFailedTargets: 1 });
    expect(alertPayloads()).toHaveLength(0);
    expect(await finish(2, false)).toMatchObject({ status: "degraded", consecutiveFailedRuns: 1, alertState: "closed" });
    expect(await finish(3, false)).toMatchObject({ status: "degraded", consecutiveFailedRuns: 2, alertState: "closed" });
    expect(alertPayloads()).toHaveLength(0);
    expect(await finish(4, false)).toMatchObject({ status: "outage", consecutiveFailedRuns: 3, alertState: "open", lastRunFailedTargets: 2, version: 4 });
    expect(alertPayloads()).toEqual([expect.objectContaining({ eventType: "provider-health-alert-transition", transition: "opened", notificationChannelResource: channel })]);
    expect(await finish(5, true)).toMatchObject({ status: "degraded", consecutiveFailedRuns: 0, alertState: "closed", recoveredAt: "2026-09-05T11:00:00+09:00", version: 5 });
    const alerts = alertPayloads();
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toMatchObject({ transition: "resolved", alertIdentity: alerts[0].alertIdentity, notificationChannelResource: channel });
    expect(memory.paths("operations/runtime/providerObservationReceipts/")).toHaveLength(10);
    expect(memory.paths("operations/runtime/providerHealthRunReceipts/")).toHaveLength(5);
    const exported = JSON.stringify({ alerts, info: vi.mocked(logger.info).mock.calls, error: vi.mocked(logger.error).mock.calls });
    expect(exported).not.toContain("household-secret");
    expect(exported).not.toContain("instrument:private-");
  });
});

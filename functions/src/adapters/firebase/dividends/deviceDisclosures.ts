import type { Firestore } from "firebase-admin/firestore";
import { createDividendScheduledRuntimeApplication } from "../../../contexts/portfolio/dividends/application/dividendScheduledRuntimeApplication";
import type { KindDividendDisclosure, KindDividendDisclosurePort, KindDividendDiscoveryResult } from "../../../contexts/portfolio/dividends/application/ports/out/dividendScheduledRuntimePorts";
import { withConcurrency } from "../../../contexts/portfolio/core/application/portfolioMarketRefreshPolicy";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";
import { isDevicePilot } from "../privacy/devicePilot";
import { FirebaseDividendHoldingQuery } from "../portfolio/firebaseDividendHoldingQuery";
import { hash } from "../portfolio/firebasePortfolioRuntimeValues";
import { FirebaseDividendEventRuntimeRepository } from "./firebaseDividendEventRuntimeRepository";

const collection = "deviceDividendDisclosures";

/** 수량과 사용자 입력 종목명은 읽지 않습니다. KIND 조회에는 종목 카탈로그의 정식 이름을 씁니다. */
export async function recordDeviceDisclosures(
  db: Firestore, id: string, source: KindDividendDisclosurePort, catalog: () => Promise<ReadonlyMap<string, string>>,
  observedAt: string, periodFrom: string, periodTo: string,
) {
  if (!isDeviceOnlyHousehold(id) || !await isDevicePilot(db, id)) throw new Error("DEVICE_DIVIDEND_SCOPE_INVALID");
  const root = db.collection("households").doc(id);
  const [positions, assets, events] = await Promise.all([
    db.collectionGroup("positions").where("householdId", "==", id).select("market", "instrumentCode", "lifecycleState").get(),
    root.collection("assets").select("lifecycleState", "deletedAt").get(),
    db.collection("dividend_events").where("householdId", "==", id)
      .select("status", "instrumentCode", "stockCode", "sourceDisclosureId").get(),
  ]);
  const active = new Set(assets.docs.filter(doc => doc.get("lifecycleState") === "active" && !doc.get("deletedAt"))
    .map(doc => doc.ref.path));
  const codes = new Set<string>();
  for (const position of positions.docs) {
    const data = position.data();
    if (active.has(position.ref.parent.parent?.path ?? "") && data.market === "KRX" &&
        data.lifecycleState === "active" && typeof data.instrumentCode === "string") codes.add(data.instrumentCode.toUpperCase());
  }
  const pending = events.docs.filter(doc => doc.get("status") !== "paid" && doc.get("sourceDisclosureId"));
  if (!codes.size && !pending.length) return;
  const names = await catalog();
  const facts = new Map<string, KindDividendDisclosure>();
  let failed = false;
  const collect = (code: string, result: KindDividendDiscoveryResult) => {
    if (result.kind === "success") {
      for (const item of result.disclosures) {
        if (item.instrumentCode === code) facts.set(hash(code + ":" + item.sourceDisclosureId), item);
      }
    } else if (result.kind !== "no-data") failed = true;
  };
  await withConcurrency([...codes], 2, async instrumentCode => {
    const instrumentName = names.get(instrumentCode);
    if (instrumentName) collect(instrumentCode, await source.discover({ instrumentCode, instrumentName, periodFrom, periodTo }));
  });
  await withConcurrency(pending, 2, async doc => {
    const instrumentCode = doc.get("instrumentCode") ?? doc.get("stockCode");
    const instrumentName = names.get(instrumentCode);
    const sourceDisclosureId = doc.get("sourceDisclosureId");
    if (instrumentName) collect(instrumentCode, await source.recheck({ instrumentCode, instrumentName, sourceDisclosureId }));
  });
  await withConcurrency([...facts], 8, async ([key, disclosure]) => {
    const ref = root.collection(collection).doc(key);
    await db.runTransaction(async tx => {
      const old = (await tx.get(ref)).data();
      if (old && (old.observedAt >= observedAt || old.disclosure.sourceReferenceHash === disclosure.sourceReferenceHash &&
          old.disclosure.disclosureState === disclosure.disclosureState)) return;
      tx.set(ref, { observedAt, disclosure, status: "pending" });
    });
  });
  if (failed) throw new Error("DEVICE_DISCLOSURE_UNAVAILABLE");
}

/** 기기에 의한 요청에서만 보유 이력·정정·지급·연도별 합산을 기존 정책대로 실행합니다. */
export async function settleDeviceDividends(db: Firestore, id: string, asOfDate: string, observedAt: string) {
  const root = db.collection("households").doc(id);
  const limit = 4;
  const snapshot = await root.collection(collection).where("status", "==", "pending").limit(limit + 1).get();
  const batch = snapshot.docs.slice(0, limit);
  const facts = batch.map(doc => doc.get("disclosure") as KindDividendDisclosure);
  const executionKey = "device-dividends:" + asOfDate + ":" + hash(JSON.stringify([
    id, batch.map(doc => [doc.id, doc.get("observedAt")]),
  ]));
  const find = async (code: string, sourceId?: string): Promise<KindDividendDiscoveryResult> => {
    const disclosures = facts.filter(item => item.instrumentCode === code && (!sourceId || item.sourceDisclosureId === sourceId));
    return disclosures.length ? { kind: "success", disclosures, attempts: 0 } :
      { kind: "no-data", code: "NO_CACHED_DISCLOSURE", attempts: 0 };
  };
  const events = new FirebaseDividendEventRuntimeRepository(db, {
    householdId: id, asOfDate, sources: new Set(facts.map(item => item.sourceDisclosureId)),
  });
  const workflow = createDividendScheduledRuntimeApplication({
    events, holdings: new FirebaseDividendHoldingQuery(db, async () => new Set(facts.map(item => item.instrumentCode)), id),
    disclosures: {
      discover: input => find(input.instrumentCode),
      recheck: input => find(input.instrumentCode, input.sourceDisclosureId),
    },
    // 저장된 공시 재생은 외부 제공자 호출이 아닙니다.
    providerObservations: { async record() {}, async finalizeRun() {} },
  });
  let incomplete = false;
  if (facts.length) {
    let cursor: string | undefined;
    do {
      const result = await workflow.runDiscoveryPage({
        observedAt, executionKey, cursor, limit: 100, periodFrom: asOfDate, periodTo: asOfDate, concurrency: 2,
      });
      if (result.items.some(item => item.kind === "failed")) incomplete = true;
      cursor = result.nextCursor;
    } while (cursor);
  }
  const lifecycle = await workflow.runLifecyclePage({ asOfDate, observedAt, executionKey, limit });
  if (incomplete || lifecycle.items.some(item => item.kind === "failed")) {
    throw new Error("DEVICE_DIVIDEND_SETTLEMENT_INCOMPLETE");
  }
  if (facts.length || lifecycle.items.length) {
    await events.rebuildAllAnnualProjections({ sourceCheckpoint: executionKey, observedAt });
  }
  if (batch.length) {
    await db.runTransaction(async tx => {
      const current = await tx.getAll(...batch.map(doc => doc.ref));
      current.forEach((doc, index) => {
        if (doc.get("observedAt") === batch[index].get("observedAt")) tx.update(doc.ref, { status: "settled" });
      });
    });
  }
  return snapshot.size <= limit && !lifecycle.nextCursor;
}

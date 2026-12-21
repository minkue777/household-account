import { FieldValue, type Firestore, type Transaction } from "firebase-admin/firestore";
import { createDividendScheduledRuntimeApplication, recordDateClosed } from "../../../contexts/portfolio/dividends/application/dividendScheduledRuntimeApplication";
import type { KindDividendDisclosure, KindDividendDisclosurePort, KindDividendDiscoveryResult } from "../../../contexts/portfolio/dividends/application/ports/out/dividendScheduledRuntimePorts";
import { withConcurrency } from "../../../contexts/portfolio/core/application/portfolioMarketRefreshPolicy";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";
import { matchesDevicePilot } from "../privacy/devicePilot";
import { FirebaseDividendHoldingQuery } from "../portfolio/firebaseDividendHoldingQuery";
import { activePortfolioHousehold, hash } from "../portfolio/firebasePortfolioRuntimeValues";
import { FirebaseDividendEventRuntimeRepository } from "./firebaseDividendEventRuntimeRepository";

const collection = "deviceDividendDisclosures";

// 기준일 이후 매도·삭제해도 최초 수집 시점의 계좌에서 수량 이력을 찾을 수 있도록 ID만 보존합니다.
async function activeAssets(db: Firestore, id: string) {
  const root = db.collection("households").doc(id);
  const [positions, assets] = await Promise.all([
    db.collectionGroup("positions").where("householdId", "==", id).select("market", "instrumentCode", "lifecycleState").get(),
    root.collection("assets").select("lifecycleState", "deletedAt").get(),
  ]);
  const active = new Set(assets.docs.filter(doc => doc.get("lifecycleState") === "active" && !doc.get("deletedAt"))
    .map(doc => doc.ref.path));
  const byCode = new Map<string, Set<string>>();
  for (const position of positions.docs) {
    const data = position.data();
    const asset = position.ref.parent.parent;
    if (!asset || !active.has(asset.path) || data.market !== "KRX" ||
        data.lifecycleState !== "active" || typeof data.instrumentCode !== "string") continue;
    const code = data.instrumentCode.toUpperCase();
    const ids = byCode.get(code) ?? new Set<string>();
    ids.add(asset.id);
    byCode.set(code, ids);
  }
  return byCode;
}

/** 수량과 사용자 입력 종목명은 읽지 않습니다. KIND 조회에는 종목 카탈로그의 정식 이름을 씁니다. */
export async function recordDeviceDisclosures(
  db: Firestore, id: string, source: KindDividendDisclosurePort, catalog: () => Promise<ReadonlyMap<string, string>>,
  observedAt: string, periodFrom: string, periodTo: string,
  observe: (target: string, result: KindDividendDiscoveryResult) => Promise<boolean>,
) {
  if (!isDeviceOnlyHousehold(id)) throw new Error("DEVICE_DIVIDEND_SCOPE_INVALID");
  const root = db.collection("households").doc(id);
  const active = async (reader: Transaction | Firestore) => {
    const [house, pilot] = await reader.getAll(root, db.doc("operations/devicePrivacyPilot"));
    if (!activePortfolioHousehold(house.data())) return false;
    if (!matchesDevicePilot(id, pilot.data(), house.data())) throw new Error("DEVICE_DIVIDEND_SCOPE_INVALID");
    return true;
  };
  if (!await active(db)) return "inactive";
  const [assets, events, queued] = await Promise.all([
    activeAssets(db, id),
    db.collection("dividend_events").where("householdId", "==", id)
      .select("status", "instrumentCode", "stockCode", "sourceDisclosureId").get(),
    root.collection(collection).where("status", "==", "pending").select("disclosure").get(),
  ]);
  const rechecks = new Map<string, { instrumentCode: string; sourceDisclosureId: string }>();
  for (const doc of events.docs) {
    const instrumentCode = doc.get("instrumentCode") ?? doc.get("stockCode");
    const sourceDisclosureId = doc.get("sourceDisclosureId");
    if (doc.get("status") !== "paid" && instrumentCode && sourceDisclosureId) {
      rechecks.set(instrumentCode + ":" + sourceDisclosureId, { instrumentCode, sourceDisclosureId });
    }
  }
  // 보유 종목을 이미 삭제해 아직 이벤트가 없는 경우에도 최초 수집한 공시를 다시 확인합니다.
  for (const doc of queued.docs) {
    const { instrumentCode, sourceDisclosureId } = doc.get("disclosure") as KindDividendDisclosure;
    if (!assets.has(instrumentCode)) {
      rechecks.set(instrumentCode + ":" + sourceDisclosureId, { instrumentCode, sourceDisclosureId });
    }
  }
  if (!assets.size && !queued.size && !events.docs.some(doc => doc.get("status") !== "paid")) return "empty";
  const names = await catalog();
  const facts = new Map<string, KindDividendDisclosure>();
  let failed = false;
  const collect = async (code: string, target: string, result: KindDividendDiscoveryResult) => {
    await observe(target, result);
    if (result.kind === "success") {
      for (const item of result.disclosures) {
        if (item.instrumentCode === code) facts.set(hash(code + ":" + item.sourceDisclosureId), item);
      }
    } else if (result.kind !== "no-data") failed = true;
  };
  await withConcurrency([...assets.keys()], 2, async instrumentCode => {
    const instrumentName = names.get(instrumentCode);
    if (instrumentName) await collect(instrumentCode, "instrument:" + instrumentCode,
      await source.discover({ instrumentCode, instrumentName, periodFrom, periodTo }));
  });
  await withConcurrency([...rechecks.values()], 2, async ({ instrumentCode, sourceDisclosureId }) => {
    const instrumentName = names.get(instrumentCode);
    if (instrumentName) await collect(instrumentCode, "disclosure:" + sourceDisclosureId + ":" + instrumentCode,
      await source.recheck({ instrumentCode, instrumentName, sourceDisclosureId }));
  });
  // KIND 응답을 기다리는 동안 가구가 삭제될 수 있습니다. 여러 계좌의 공시와
  // 완료 신호를 함께 커밋해 접속 정산이 일부 정정만 보고 지급하지 않게 합니다.
  const recorded = await db.runTransaction(async tx => {
    if (!await active(tx)) return false;
    const progress = root.collection("deviceSignals").doc("dividends");
    const [state, ...previous] = await tx.getAll(progress, ...[...facts.keys()].map(key => root.collection(collection).doc(key)));
    for (const doc of previous) {
      const disclosure = facts.get(doc.id)!;
      const old = doc.data();
      const ids = new Set<string>(old?.sourceAssetIds ?? []);
      for (const asset of assets.get(disclosure.instrumentCode) ?? []) ids.add(asset);
      if (old && (old.observedAt >= observedAt || old.disclosure.sourceReferenceHash === disclosure.sourceReferenceHash &&
          old.disclosure.disclosureState === disclosure.disclosureState && ids.size === old.sourceAssetIds?.length)) continue;
      tx.set(doc.ref, { observedAt, disclosure, sourceAssetIds: [...ids].sort(), status: "pending" });
    }
    tx.set(progress, { revision: (state.get("revision") ?? 0) + 1, cursor: null, pendingCursor: null }, { merge: true });
    // 새 공시가 없어도 오전에 열었던 기기가 19시 이후 기준일 수량을 확정해야 합니다.
    tx.set(root.collection("deviceSignals").doc("captures"), {
      settlementRevision: FieldValue.serverTimestamp(),
    }, { merge: true });
    return true;
  });
  if (!recorded) return "inactive";
  if (failed) throw new Error("DEVICE_DISCLOSURE_UNAVAILABLE");
  return "recorded";
}

/** 기기에 의한 요청에서만 보유 이력·정정·지급·연도별 합산을 기존 정책대로 실행합니다. */
export async function settleDeviceDividends(db: Firestore, id: string, asOfDate: string, observedAt: string) {
  const root = db.collection("households").doc(id);
  const progress = root.collection("deviceSignals").doc("dividends");
  const limit = 4;
  // 버전부터 읽어야 공시 조회 사이에 새 수집이 끝난 경우에도 쓰기 시점에 감지합니다.
  const state = await progress.get();
  const cycle = asOfDate + (recordDateClosed(asOfDate, observedAt) ? ":closed" : ":open");
  const cursor = state.get("cycle") === cycle ? state.get("cursor") : null;
  const pendingCursor = state.get("cycle") === cycle ? state.get("pendingCursor") : null;
  const queue = root.collection(collection).where("status", "==", "pending").orderBy("__name__");
  // 처음부터 처리하면 다음 한 건으로 잔여 공시를 판별합니다. 이어갈 때는 앞선 보류 건도 지급 차단에 필요합니다.
  const pending = await (cursor || pendingCursor ? queue : queue.limit(limit + 1)).get();
  const held = new Map<string, string>();
  const ready = pending.docs.filter(doc => {
    const eventId = doc.get("heldEventId");
    if (!eventId) return true;
    held.set(doc.id, eventId);
    return !cursor && (!pendingCursor || doc.id > pendingCursor);
  });
  const batch = ready.slice(0, limit);
  const executionKey = "device-dividends:" + asOfDate + ":" + hash(JSON.stringify([
    id, state.get("revision"), batch.map(doc => [doc.id, doc.get("observedAt")]),
  ]));
  const events = new FirebaseDividendEventRuntimeRepository(db, {
    householdId: id, asOfDate, progress, revision: state.get("revision"),
  });
  const noRecheck = async () => ({ kind: "no-data" as const, code: "ALREADY_CHECKED", attempts: 0 });
  const workflow = createDividendScheduledRuntimeApplication({
    events, holdings: new FirebaseDividendHoldingQuery(db, undefined, id),
    disclosures: { discover: noRecheck, recheck: noRecheck },
    providerObservations: { async record() {}, async finalizeRun() {} },
  });

  // 지급 완료 후에는 정정할 수 없으므로 남은 모든 공시를 먼저 적용합니다.
  if (batch.length) {
    const legacy = batch.some(doc => !doc.get("sourceAssetIds")) ? await activeAssets(db, id) : undefined;
    for (const doc of batch) {
      const disclosure = doc.get("disclosure") as KindDividendDisclosure;
      const { instrumentCode: code, instrumentName: name } = disclosure;
      const result = await workflow.applyAnnouncement({
        householdId: id, targetId: id + ":" + code,
        sourceAssetIds: doc.get("sourceAssetIds") ?? [...legacy?.get(code) ?? []],
        instrument: { market: "KRX", instrumentType: "ETF", code, name, currency: "KRW" },
      }, disclosure, observedAt, "device-disclosure:" + hash(JSON.stringify([id, doc.id, doc.get("observedAt")])));
      if (result.kind !== "retryable-failure") held.delete(doc.id);
      else if (result.heldEventId && result.code !== "POSITION_HISTORY_READ_FAILED") held.set(doc.id, result.heldEventId);
      else if (result.code === "DIVIDEND_VERSION_CONFLICT") return false;
      else throw new Error("DEVICE_DIVIDEND_SETTLEMENT_INCOMPLETE");
    }
    const more = ready.length > limit;
    const saved = await db.runTransaction(async tx => {
      if (!await events.sameRevision(tx)) return false;
      const current = await tx.getAll(...batch.map(doc => doc.ref));
      if (current.some((doc, i) => doc.get("status") !== "pending" ||
          doc.get("observedAt") !== batch[i].get("observedAt"))) return false;
      for (const doc of current) {
        const heldEventId = held.get(doc.id);
        tx.update(doc.ref, heldEventId ? { heldEventId } : { status: "settled" });
      }
      // 완료 건은 대기열에서 빠지므로 보류 건을 건너뛸 때만 위치를 남깁니다.
      tx.set(progress, { cycle, cursor: null, pendingCursor: more && held.size ? batch.at(-1)!.id : null }, { merge: true });
      return true;
    });
    if (!saved || more) return false;
  }

  // 이력 근거가 없는 건은 미확정으로 남겨도 다음 요청은 그 뒤의 정상 건부터 이어갑니다.
  const blocked = new Set([...held.values()].map(id => "event:" + id));
  const lifecycle = await workflow.runLifecyclePage({
    asOfDate, observedAt, executionKey, limit, cursor: cursor ?? undefined, skipTarget: target => blocked.has(target),
  });
  if (lifecycle.items.some(item => item.kind === "skipped" && item.receipt === "DIVIDEND_VERSION_CONFLICT")) return false;
  if (lifecycle.items.some(item => item.kind === "failed" && item.code !== "POSITION_HISTORY_INCOMPLETE")) {
    throw new Error("DEVICE_DIVIDEND_SETTLEMENT_INCOMPLETE");
  }
  if (cursor || lifecycle.nextCursor) {
    const saved = await db.runTransaction(async tx => {
      if (!await events.sameRevision(tx)) return false;
      tx.set(progress, { cycle, cursor: lifecycle.nextCursor ?? null }, { merge: true });
      return true;
    });
    if (!saved) return false;
  }
  if (lifecycle.nextCursor) return false;
  if (state.get("projectionDirty") || batch.length || lifecycle.items.length) {
    await events.rebuildAllAnnualProjections({ sourceCheckpoint: executionKey, observedAt });
  }
  return true;
}

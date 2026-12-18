import { FieldValue, type DocumentData, type DocumentReference, type Firestore, type Transaction } from "firebase-admin/firestore";
import { createAssetSnapshotProjectionApplication } from "../../../contexts/portfolio/core/public";
import type { PortfolioCommandMetadata, PortfolioMarketTarget, PortfolioProviderHealthPort } from "../../../contexts/portfolio/core/application/ports/out/portfolioRuntimeStorePort";
import { revalueAsset } from "../../../contexts/portfolio/core/application/portfolioRuntimeValuation";
import { providerObservations, quoteWithRetries, withConcurrency } from "../../../contexts/portfolio/core/application/portfolioMarketRefreshPolicy";
import { resolveSeoulMonthBoundary } from "../../../platform/shared-kernel/public";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";
import { matchesDevicePilot } from "../privacy/devicePilot";
import { FirebaseAssetSnapshotProjectionStore } from "./firebaseAssetSnapshotProjection";
import { FirebasePortfolioRuntimeStateLoader, type LoadedState } from "./firebasePortfolioRuntimeStateLoader";
import { type FirebasePortfolioMarketData } from "./firebasePortfolioMarketData";
import { activePortfolioHousehold, hash, holdingVersion } from "./firebasePortfolioRuntimeValues";

type SymbolTarget = Pick<PortfolioMarketTarget, "market" | "instrumentCode" | "instrumentType">;
type Price = { symbol: string; provider: string; observedAt: string; priceInWon: number };
const gold = { market: "PHYSICAL_GOLD", instrumentCode: "KR-GOLD-DON" } as const;
const closings = "deviceMarketClosings";

function day(instant: string) {
  if (typeof instant !== "string" || !Number.isFinite(Date.parse(instant))) return undefined;
  return resolveSeoulMonthBoundary({ instant, zoneId: "Asia/Seoul" }).localDate;
}

function symbol({ market, instrumentCode }: SymbolTarget) {
  return market + ":" + instrumentCode.toUpperCase();
}

function versionHash(versions: [string, number][]) {
  return hash(JSON.stringify(versions.sort(([a], [b]) => a.localeCompare(b))));
}

function pricesFor(date: string, rows?: Price[]) {
  const prices = new Map<string, Price>();
  if (Array.isArray(rows)) for (const row of rows) {
    if (row?.symbol && day(row.observedAt) === date && Number.isFinite(row.priceInWon) && row.priceInWon > 0) {
      prices.set(row.symbol, row);
    }
  }
  return prices;
}

async function holdings(db: Firestore, tx: Transaction, root: DocumentReference) {
  const [assets, positions] = await Promise.all([
    tx.get(root.collection("assets").select("type", "subType", "lifecycleState", "aggregateVersion", "quoteVersionRange")),
    tx.get(db.collectionGroup("positions").where("householdId", "==", root.id).select(
      "market", "instrumentCode", "stockCode", "marketCode", "instrumentType", "lifecycleState", "aggregateVersion", "quoteVersionRange",
    )),
  ]);
  const targets = new Map<string, SymbolTarget>();
  const versions: [string, number][] = [];
  const active = new Set<string>();
  let missingCode = false;
  for (const doc of assets.docs) {
    const data = doc.data();
    if ((data.lifecycleState ?? "active") !== "active") continue;
    active.add(doc.id);
    versions.push([doc.id, holdingVersion(data)]);
    if (data.type === "gold" && data.subType === "physical") targets.set(symbol(gold), gold);
  }
  for (const doc of positions.docs) {
    const parent = doc.ref.parent.parent;
    const data = doc.data();
    if (!parent || parent.parent.path !== root.path + "/assets" || !active.has(parent.id) || data.lifecycleState === "deleted") continue;
    versions.push([parent.id + "/" + doc.id, holdingVersion(data)]);
    if (!["KRX", "US", "KOFIA_FUND", "UPBIT_KRW"].includes(data.market)) continue;
    const code = data.instrumentCode ?? data.stockCode ?? data.marketCode;
    if (typeof code !== "string" || !code.trim()) {
      missingCode = true;
      continue;
    }
    const target = { market: data.market, instrumentCode: code.toUpperCase(), instrumentType: data.instrumentType };
    targets.set(symbol(target), target);
  }
  return { targets, versions: versionHash(versions), missingCode };
}

/** 23:55에는 공개 종목의 시세만 수집합니다. 당일 성공한 시세는 같은 날의 재시도에서 재사용합니다. */
export async function recordDeviceMarketClosing(
  db: Firestore, id: string, localDate: string, calculatedAt: string,
  quotes: Pick<FirebasePortfolioMarketData, "getQuote">,
  health?: { store: PortfolioProviderHealthPort; metadata: PortfolioCommandMetadata },
) {
  if (!isDeviceOnlyHousehold(id) || day(calculatedAt) !== localDate) throw new Error("DEVICE_MARKET_SCOPE_INVALID");
  const root = db.collection("households").doc(id);
  const ref = root.collection(closings).doc(localDate);
  const read = async (tx: Transaction) => {
    const [house, pilot, current] = await tx.getAll(root, db.doc("operations/devicePrivacyPilot"), ref);
    if (!activePortfolioHousehold(house.data())) return { done: "inactive" } as const;
    if (!matchesDevicePilot(id, pilot.data(), house.data())) throw new Error("DEVICE_MARKET_SCOPE_INVALID");
    const previous = current.data();
    if (previous) {
      if (previous.status === "settled" || previous.status === "pending") return { done: "recorded" } as const;
      if (previous.reason !== "DEVICE_MARKET_PRICE_MISSING") throw new Error("DEVICE_MARKET_REVIEW_REQUIRED");
    }
    return { previous, state: await holdings(db, tx, root) };
  };
  const initial = await db.runTransaction(read, { readOnly: true });
  if ("done" in initial) return initial.done;
  const { targets, versions } = initial.state;
  const prices = pricesFor(localDate, initial.previous?.observations);
  const today = day(new Date().toISOString());
  let healthRecords: Promise<unknown> | undefined;
  if (today === localDate && (!initial.previous || initial.previous.versions === versions)) {
    const missing = [...targets.values()].filter(target => !prices.has(symbol(target)));
    const executions = await withConcurrency(missing, 5, async target => {
      const execution = await quoteWithRetries({
        async getQuote(item) {
          try { return await quotes.getQuote(item); }
          catch { return { kind: "failure", retryable: true, code: "MARKET_UNAVAILABLE" }; }
        },
      }, target);
      if (execution.result.kind === "success") prices.set(symbol(target), { symbol: symbol(target), ...execution.result.quote });
      return { target, ...execution };
    });
    if (health) {
      const observations = providerObservations({ metadata: health.metadata, scopeKey: "household", executions });
      healthRecords = Promise.allSettled(observations.map(async observation => health.store.recordRun(observation)));
    }
  }
  // 외부 호출 중 보유량·종목 변경이나 가구 삭제가 가능하므로 저장 트랜잭션에서 다시 확인합니다.
  const outcome = await db.runTransaction(async tx => {
    const current = await read(tx);
    if ("done" in current) return current.done;
    const merged = pricesFor(localDate, [...prices.values(), ...(current.previous?.observations ?? [])]);
    const observations = [...merged.values()];
    const reason = today !== localDate ? "DEVICE_MARKET_DATE_MISMATCH"
      : versions !== current.state.versions || (current.previous && current.previous.versions !== versions) ? "DEVICE_MARKET_HOLDINGS_CHANGED"
      : current.state.missingCode ? "DEVICE_MARKET_CODE_MISSING"
      : [...current.state.targets.keys()].some(key => !merged.has(key)) ? "DEVICE_MARKET_PRICE_MISSING" : undefined;
    const closing = { localDate, calculatedAt, versions, observations };
    if (reason) {
      tx.set(ref, { ...closing, status: "review-required", reason });
      return reason;
    }
    tx.set(ref, { ...closing, status: "pending", collectedAt: FieldValue.serverTimestamp() });
    tx.set(root.collection("deviceSignals").doc("captures"), { settlementRevision: FieldValue.serverTimestamp() }, { merge: true });
    return "recorded";
  }).finally(() => healthRecords);
  if (outcome === "inactive" || outcome === "recorded") return outcome;
  throw new Error(outcome);
}

function closingSource({ state, marketRefresh }: LoadedState, closing: DocumentData, executions: DocumentData[]) {
  const { localDate, calculatedAt } = closing;
  const versions: [string, number][] = [];
  const ownerDisplayNames: Record<string, string> = {};
  const balances = [];
  for (const asset of state.assets) {
    if (asset.lifecycleState !== "active") continue;
    const owner = asset.ownerRef;
    ownerDisplayNames[owner.kind === "household" ? "household" : "profile:" + owner.profileId] =
      owner.kind === "household" ? "가구" : asset.ownerDisplayName;
    const path = "households/" + asset.householdId + "/assets/" + asset.assetId;
    let aggregateVersion = holdingVersion(marketRefresh!.get(path)!.original);
    let currentBalance = asset.currentBalance;
    // 예약·요청 시각은 실제 커밋 순서와 다를 수 있습니다. 수집 후 연속으로 적용된 납입·상환만 되돌립니다.
    const lateChanges = executions.filter(item => item.assetId === asset.assetId && item.createdAt > closing.collectedAt)
      .sort((a, b) => b.resultingAssetVersion - a.resultingAssetVersion);
    let collectedVersion = aggregateVersion;
    for (const change of lateChanges) {
      if (change.resultingAssetVersion !== collectedVersion || !Number.isSafeInteger(change.balanceDeltaInWon) ||
          typeof change.effectiveDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(change.effectiveDate)) {
        return { reason: "DEVICE_MARKET_AUTOMATION_MISMATCH" };
      }
      collectedVersion--;
      if (change.effectiveDate > localDate) {
        currentBalance -= change.balanceDeltaInWon;
        aggregateVersion--;
      }
    }
    versions.push([asset.assetId, collectedVersion]);
    const positions = state.positions.filter(p => p.assetId === asset.assetId && p.lifecycleState === "active");
    for (const position of positions) {
      versions.push([asset.assetId + "/" + position.positionId,
        holdingVersion(marketRefresh!.get(path + "/positions/" + position.positionId)!.original)]);
    }
    balances.push({ asset, currentBalance, aggregateVersion, positions });
  }
  // 새 종목에 과거 시세가 없는 경우를 포함해 보유 상태를 먼저 검증합니다.
  if (versionHash(versions) !== closing.versions) return { reason: "DEVICE_MARKET_HOLDINGS_CHANGED" };
  const prices = pricesFor(localDate, closing.observations);
  const assets = [];
  for (const { asset, currentBalance, aggregateVersion, positions } of balances) {
    let balance = currentBalance;
    if (asset.type === "gold" && asset.subType === "physical" && asset.quantity !== undefined) {
      const quote = prices.get(symbol(gold));
      if (!quote) return { reason: "DEVICE_MARKET_PRICE_MISSING" };
      balance = Math.round(asset.quantity * quote.priceInWon);
    } else if (positions.length) {
      const valued = [];
      for (const position of positions) {
        if (position.market === "UNRESOLVED") {
          valued.push(position);
          continue;
        }
        const quote = prices.get(symbol({ market: position.market, instrumentCode: position.instrumentCode }));
        if (!quote) return { reason: "DEVICE_MARKET_PRICE_MISSING" };
        valued.push({ ...position, lastQuote: quote });
      }
      balance = revalueAsset(asset, valued, calculatedAt).currentBalance;
    }
    assets.push({ assetId: asset.assetId, ownerRef: asset.ownerRef, type: asset.type, currentBalance: balance, aggregateVersion });
  }
  return { assets, ownerDisplayNames };
}

async function requireReview(db: Firestore, ref: DocumentReference, reason: string) {
  // 먼저 마친 다른 기기의 결과를 뒤늦게 읽은 상태로 덮어쓰지 않습니다.
  await db.runTransaction(async tx => {
    const [house, current] = await tx.getAll(ref.parent.parent!, ref);
    if (activePortfolioHousehold(house.data()) && current.get("status") === "pending") {
      tx.update(ref, { status: "review-required", reason });
    }
  });
}

export async function settleMarketClosings(db: Firestore, id: string, asOfDate: string) {
  const root = db.collection("households").doc(id);
  const limit = 10;
  const pending = await root.collection(closings).where("status", "==", "pending").limit(limit + 1).get();
  const dates = pending.docs.filter(doc => doc.id <= asOfDate).sort((a, b) => a.id.localeCompare(b.id)).slice(0, limit);
  if (!dates.length) return true;
  // 기존 pending 문서는 최초 생성 때 보유 버전을 확정했습니다. 새 문서는 시세 재시도 후 확정 시각을 사용합니다.
  const closingsToSettle = dates.map(doc => ({
    doc, closing: { ...doc.data(), collectedAt: doc.get("collectedAt") ?? doc.createTime } as DocumentData,
  }));
  const since = closingsToSettle.map(({ closing }) => closing.collectedAt).reduce((a, b) => a < b ? a : b);
  const loader = new FirebasePortfolioRuntimeStateLoader(db);
  const [loaded, applied] = await db.runTransaction(tx => Promise.all([
    loader.load(tx, id, { automationPlans: false }, true),
    tx.get(root.collection("assetAutomationExecutions").where("createdAt", ">=", since)
      .select("assetId", "status", "effectiveDate", "createdAt", "resultingAssetVersion", "balanceDeltaInWon")),
  ]), { readOnly: true });
  const executions = applied.docs.map(doc => doc.data()).filter(item => item.status === "applied");
  let incomplete = false;
  await withConcurrency(closingsToSettle, 5, async ({ doc, closing }) => {
    const localDate = doc.id;
    if (closing.localDate !== localDate || day(closing.calculatedAt) !== localDate) {
      await requireReview(db, doc.ref, "DEVICE_MARKET_DATE_MISMATCH");
      incomplete = true;
      return;
    }
    const source = closingSource(loaded, closing, executions);
    if (source.reason !== undefined) {
      await requireReview(db, doc.ref, source.reason);
      incomplete = true;
      return;
    }
    const projection = createAssetSnapshotProjectionApplication({
      source: { async readCurrent() { return source; } },
      store: new FirebaseAssetSnapshotProjectionStore(db, doc.ref),
    });
    const result = await projection.project({ householdId: id, localDate,
      sourceCheckpoint: "device-market:" + localDate, calculatedAt: closing.calculatedAt });
    if (result.kind === "validation-error") await requireReview(db, doc.ref, result.code);
    if (result.kind !== "projected" && result.kind !== "replayed") incomplete = true;
  });
  if (incomplete) throw new Error("DEVICE_MARKET_SETTLEMENT_INCOMPLETE");
  return pending.size <= limit;
}

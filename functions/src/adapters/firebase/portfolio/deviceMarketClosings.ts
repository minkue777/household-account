import { type DocumentData, type Firestore } from "firebase-admin/firestore";
import { createAssetSnapshotProjectionApplication } from "../../../contexts/portfolio/core/public";
import type { PortfolioMarketTarget } from "../../../contexts/portfolio/core/application/ports/out/portfolioRuntimeStorePort";
import { revalueAsset } from "../../../contexts/portfolio/core/application/portfolioRuntimeValuation";
import { withConcurrency } from "../../../contexts/portfolio/core/application/portfolioMarketRefreshPolicy";
import { resolveSeoulMonthBoundary } from "../../../platform/shared-kernel/public";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";
import { isDevicePilot } from "../privacy/devicePilot";
import { FirebaseAssetSnapshotProjectionStore } from "./firebaseAssetSnapshotProjection";
import { FirebasePortfolioRuntimeStateLoader, type LoadedState } from "./firebasePortfolioRuntimeStateLoader";
import { type FirebasePortfolioMarketData } from "./firebasePortfolioMarketData";
import { hash, holdingVersion } from "./firebasePortfolioRuntimeValues";

type SymbolTarget = Pick<PortfolioMarketTarget, "market" | "instrumentCode" | "instrumentType">;
const gold = { market: "PHYSICAL_GOLD", instrumentCode: "KR-GOLD-DON" } as const;
const closings = "deviceMarketClosings";

function day(instant: string) {
  return resolveSeoulMonthBoundary({ instant, zoneId: "Asia/Seoul" }).localDate;
}

function symbol({ market, instrumentCode }: SymbolTarget) {
  return market + ":" + instrumentCode.toUpperCase();
}

function versionHash(versions: [string, number][]) {
  return hash(JSON.stringify(versions.sort(([a], [b]) => a.localeCompare(b))));
}

/** 23:55에는 공개 종목의 시세만 수집합니다. 당시 원본과 일치하는지는 버전 해시로 확인합니다. */
export async function recordDeviceMarketClosing(
  db: Firestore, id: string, localDate: string, calculatedAt: string,
  quotes: Pick<FirebasePortfolioMarketData, "getQuote">,
) {
  if (!isDeviceOnlyHousehold(id) || !await isDevicePilot(db, id) || day(calculatedAt) !== localDate) {
    throw new Error("DEVICE_MARKET_SCOPE_INVALID");
  }
  const root = db.collection("households").doc(id);
  const ref = root.collection(closings).doc(localDate);
  if ((await ref.get()).exists) return;
  // 자정이 지난 후 재실행한 작업은 어제 시세를 증명할 수 없습니다.
  if (day(new Date().toISOString()) !== localDate) throw new Error("DEVICE_MARKET_DATE_MISMATCH");
  const [assets, positions] = await db.runTransaction(tx => Promise.all([
    tx.get(root.collection("assets").select("type", "subType", "lifecycleState", "aggregateVersion", "quoteVersionRange")),
    tx.get(db.collectionGroup("positions").where("householdId", "==", id).select(
      "market", "instrumentCode", "stockCode", "marketCode", "instrumentType", "lifecycleState", "aggregateVersion", "quoteVersionRange",
    )),
  ]), { readOnly: true });

  const targets = new Map<string, SymbolTarget>();
  const versions: [string, number][] = [];
  const active = new Set<string>();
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
    if (typeof code !== "string" || !code.trim()) throw new Error("DEVICE_MARKET_CODE_MISSING");
    const target = { market: data.market, instrumentCode: code.toUpperCase(), instrumentType: data.instrumentType };
    targets.set(symbol(target), target);
  }
  const observations = await withConcurrency([...targets.values()], 5, async target => {
    const price = await quotes.getQuote(target);
    if (price.kind !== "success" || day(price.quote.observedAt) !== localDate ||
        !Number.isFinite(price.quote.priceInWon) || price.quote.priceInWon <= 0) return;
    return { symbol: symbol(target), ...price.quote };
  });
  if (observations.some(row => !row)) throw new Error("DEVICE_MARKET_PRICE_MISSING");
  await db.runTransaction(async tx => {
    if (!(await tx.get(ref)).exists) tx.create(ref, {
      localDate, calculatedAt, observations, versions: versionHash(versions), status: "pending",
    });
  });
}

function closingSource({ state, marketRefresh }: LoadedState, closing: DocumentData, executions: DocumentData[]) {
  const { localDate, calculatedAt } = closing;
  const prices = new Map<string, DocumentData>(closing.observations.map((row: DocumentData) => [row.symbol, row]));
  const versions: [string, number][] = [];
  const ownerDisplayNames: Record<string, string> = {};
  const price = (target: SymbolTarget) => {
    const quote = prices.get(symbol(target));
    if (!quote || day(quote.observedAt) !== localDate || !(quote.priceInWon > 0) || !Number.isFinite(quote.priceInWon)) {
      throw new Error("DEVICE_MARKET_PRICE_MISSING");
    }
    return { priceInWon: quote.priceInWon, observedAt: quote.observedAt, provider: quote.provider };
  };
  const assets = state.assets.filter(item => item.lifecycleState === "active").map(asset => {
    const owner = asset.ownerRef;
    ownerDisplayNames[owner.kind === "household" ? "household" : "profile:" + owner.profileId] =
      owner.kind === "household" ? "가구" : asset.ownerDisplayName;
    const path = "households/" + asset.householdId + "/assets/" + asset.assetId;
    let aggregateVersion = holdingVersion(marketRefresh!.get(path)!.original);
    let currentBalance = asset.currentBalance;
    // 방문 때 일괄 적용한 납입·상환 중 이 날짜 이후 금액만 역산합니다.
    const automatic = executions.filter(item => item.assetId === asset.assetId);
    const lateChanges = automatic.filter(item => Date.parse(item.processedAt) > Date.parse(calculatedAt));
    versions.push([asset.assetId, aggregateVersion - lateChanges.length]);
    for (const change of lateChanges) {
      if (change.effectiveDate > localDate) {
        currentBalance -= change.balanceDeltaInWon;
        aggregateVersion--;
      }
    }
    const positions = state.positions.filter(p => p.assetId === asset.assetId && p.lifecycleState === "active")
      .map(position => {
        versions.push([asset.assetId + "/" + position.positionId,
          holdingVersion(marketRefresh!.get(path + "/positions/" + position.positionId)!.original)]);
        return position.market === "UNRESOLVED" ? position :
          { ...position, lastQuote: price({ ...position, market: position.market }) };
      });
    if (asset.type === "gold" && asset.subType === "physical" && asset.quantity !== undefined) {
      currentBalance = Math.round(asset.quantity * price(gold).priceInWon);
    } else if (positions.length) {
      currentBalance = revalueAsset(asset, positions, calculatedAt).currentBalance;
    }
    return { assetId: asset.assetId, ownerRef: owner, type: asset.type, currentBalance, aggregateVersion };
  });
  if (versionHash(versions) !== closing.versions) return undefined;
  return { assets, ownerDisplayNames };
}

export async function settleMarketClosings(db: Firestore, id: string, asOfDate: string) {
  const root = db.collection("households").doc(id);
  const limit = 10;
  const pending = await root.collection(closings).where("status", "==", "pending").limit(limit + 1).get();
  const dates = pending.docs.filter(doc => doc.id <= asOfDate).sort((a, b) => a.id.localeCompare(b.id)).slice(0, limit);
  if (!dates.length) return true;
  const loader = new FirebasePortfolioRuntimeStateLoader(db);
  const [loaded, applied] = await db.runTransaction(tx => Promise.all([
    loader.load(tx, id, { automationPlans: false }, true),
    tx.get(root.collection("assetAutomationExecutions").where("processedAt", ">=", dates[0].get("calculatedAt"))
      .select("assetId", "status", "effectiveDate", "processedAt", "balanceDeltaInWon")),
  ]), { readOnly: true });
  const executions = applied.docs.map(doc => doc.data()).filter(item => item.status === "applied");
  const store = new FirebaseAssetSnapshotProjectionStore(db);
  let incomplete = false;
  await withConcurrency(dates, 5, async doc => {
    const closing = doc.data();
    const localDate = doc.id;
    if (closing.localDate !== localDate || day(closing.calculatedAt) !== localDate) throw new Error("DEVICE_MARKET_DATE_MISMATCH");
    const source = closingSource(loaded, closing, executions);
    if (!source) {
      // 운영 이관 등으로 원본이 이미 달라진 날은 추정하거나 이후의 정산·수정을 계속 막지 않습니다.
      await doc.ref.update({ status: "review-required" });
      incomplete = true;
      return;
    }
    const projection = createAssetSnapshotProjectionApplication({ source: { async readCurrent() { return source; } }, store });
    const result = await projection.project({ householdId: id, localDate,
      sourceCheckpoint: "device-market:" + localDate, calculatedAt: closing.calculatedAt });
    if (result.kind === "projected" || result.kind === "replayed") await doc.ref.update({ status: "settled" });
    else incomplete = true;
  });
  if (incomplete) throw new Error("DEVICE_MARKET_SETTLEMENT_INCOMPLETE");
  return pending.size <= limit;
}

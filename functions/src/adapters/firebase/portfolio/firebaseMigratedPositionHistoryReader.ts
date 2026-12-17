import type * as firestore from "firebase-admin/firestore";
import { isProtectedHousehold } from "../privacy/householdPrivacy";
import type { DividendPositionHistoryView } from "../../../contexts/portfolio/holdings/public";

/** 가구별로 한 번 열린 이관 근거는 해당 배당 작업에서만 공유합니다. 정식 이력은 매번 별도로 확인합니다. */
export function createMigratedPositionHistoryReader(database: firestore.Firestore) {
  const pending = new Map<string, Promise<DividendPositionHistoryView[] | undefined>>();
  return async function read(input: {
    readonly householdId: string; readonly assetIds: ReadonlySet<string>; readonly instrumentCode: string;
  }): Promise<readonly DividendPositionHistoryView[]> {
    const { householdId, assetIds, instrumentCode } = input;
    if (!assetIds.size) return [];
    let request = pending.get(householdId);
    if (!request) {
      request = isProtectedHousehold(database, householdId)
        .then(isProtected => isProtected ? loadPositions(database, householdId) : undefined)
        .catch(error => { pending.delete(householdId); throw error; });
      pending.set(householdId, request);
    }
    // 평문 가구는 기존 종목 인덱스로 범위를 제한합니다.
    const positions = await request ?? await loadPositions(database, householdId, instrumentCode);
    return positions.filter(row => row.instrumentCode === instrumentCode && assetIds.has(row.assetId));
  };
}

async function loadPositions(
  database: firestore.Firestore,
  householdId: string,
  instrumentCode?: string,
): Promise<DividendPositionHistoryView[]> {
  const plans = await database.collection("operationsMigrationPlans")
    .where("scope.householdId", "==", householdId).where("status", "==", "completed")
    .select("scope", "status", "candidateCount", "nextIndex", "createdAt").get();
  const observations: DividendPositionHistoryView[] = [];
  for (const plan of plans.docs) {
    const data = plan.data();
    if (data.scope?.householdId !== householdId || data.status !== "completed" ||
        !Number.isSafeInteger(data.candidateCount) || data.candidateCount < 1 ||
        data.nextIndex !== data.candidateCount || typeof data.createdAt !== "string" ||
        !Number.isFinite(Date.parse(data.createdAt))) continue;
    const observedAt = new Date(data.createdAt).toISOString();
    const snapshotDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date(observedAt));
    const positions = plan.ref.collection("candidates").where("logicalCollection", "==", "position");
    const candidates = await (instrumentCode === undefined
      ? positions : positions.where("targetData.instrumentCode", "==", instrumentCode))
      .select("action", "logicalCollection", "targetPath", "targetData").get();
    for (const candidate of candidates.docs) {
      const value = candidate.data();
      const position = value.targetData;
      if (value.action !== "create" || value.logicalCollection !== "position" ||
          typeof position !== "object" || position === null ||
          position.householdId !== householdId || typeof position.assetId !== "string" ||
          typeof position.positionId !== "string" || position.positionId.length === 0 ||
          position.market !== "KRX" || typeof position.instrumentCode !== "string" ||
          !["active", "deleted"].includes(position.lifecycleState) ||
          typeof position.quantity !== "number" || !Number.isFinite(position.quantity) || position.quantity < 0 ||
          !Number.isSafeInteger(position.aggregateVersion) || position.aggregateVersion < 1 ||
          value.targetPath !== `households/${householdId}/assets/${position.assetId}/positions/${position.positionId}`) continue;
      observations.push({ householdId, assetId: position.assetId,
        positionId: position.positionId, instrumentCode: position.instrumentCode,
        snapshotDate, observedAt, quantity: position.lifecycleState === "deleted" ? 0 : position.quantity,
        sourceVersion: `migration:${plan.id}:${candidate.id}:v${position.aggregateVersion}`,
      });
    }
  }
  return observations;
}

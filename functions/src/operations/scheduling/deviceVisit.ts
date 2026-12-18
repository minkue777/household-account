import type { Firestore } from "firebase-admin/firestore";
import { settleDeviceDividends } from "../../adapters/firebase/dividends/deviceDisclosures";
import { settleMarketClosings } from "../../adapters/firebase/portfolio/deviceMarketClosings";
import { FirebaseAssetAutomationRuntimeStore } from "../../adapters/firebase/portfolio/firebaseAssetAutomationRuntimeStore";
import { isDeviceOnlyHousehold } from "../../adapters/firebase/privacy/deviceOnly";
import { isDevicePilot } from "../../adapters/firebase/privacy/devicePilot";
import { publishClassification } from "../../adapters/firebase/privacy/publicClassification";
import { resolveSeoulMonthBoundary } from "../../platform/shared-kernel/public";
import { settleRecurringOnDeviceVisit } from "./recurringScheduledPages";

/** 인증된 기기 요청의 키가 유효한 동안만 실행합니다. 한 영역의 실패가 다른 정산을 중단하지 않습니다. */
export async function settleDeviceVisit(database: Firestore, householdId: string, now = new Date(), captureFieldVersion?: 1,
  onFailure?: (stage: string, cause: unknown) => void): Promise<boolean> {
  if (!isDeviceOnlyHousehold(householdId) || !await isDevicePilot(database, householdId)) {
    throw new Error("DEVICE_VISIT_REQUIRED");
  }
  const at = now.toISOString();
  const { localDate } = resolveSeoulMonthBoundary({ instant: at, zoneId: "Asia/Seoul" });
  const tasks = {
    classification: captureFieldVersion === 1 ? publishClassification(database, householdId).then(() => true) : true,
    recurring: settleRecurringOnDeviceVisit(database, householdId, now, 4).then(count => count < 4),
    dividends: settleDeviceDividends(database, householdId, localDate, at),
    assets: new FirebaseAssetAutomationRuntimeStore(database, householdId).settleOnVisit(localDate, at)
      .then(done => done ? settleMarketClosings(database, householdId, localDate) : false),
  };
  const results = await Promise.allSettled(Object.values(tasks));
  results.forEach((result, index) => {
    if (result.status === "rejected") onFailure?.(Object.keys(tasks)[index], result.reason);
  });
  const failure = results.find(result => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
  return results.every(result => result.status === "fulfilled" && result.value === true);
}

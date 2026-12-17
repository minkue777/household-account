import type { Firestore } from "firebase-admin/firestore";
import type { AssetStatisticsRequest } from "../../adapters/firebase/privacy/assetStatistics";
import { readMemberAssetStatistics } from "../../adapters/firebase/privacy/householdPrivacy";
import { requireHouseholdQueryActor, HouseholdQueryRejection, type HouseholdQueryHandler } from "./householdQuery";

function dateBound(value: unknown): value is string {
  return typeof value === "string" && /^(?!0000)\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u.test(value);
}

export function assetStatisticsQuery(db: Firestore, kind: AssetStatisticsRequest["kind"]): HouseholdQueryHandler {
  return {
    async execute(context) {
      const actor = requireHouseholdQueryActor(context);
      const { householdId, payload } = context.envelope;
      if (actor.householdId !== householdId || actor.principalUid !== context.principalUid) {
        throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      }
      const fields = kind === "history" ? ["endDate", "afterDate", "afterId"] : ["year", "afterId"];
      const { endDate, afterDate, afterId, year } = payload;
      if (Object.keys(payload).some(key => !fields.includes(key)) ||
          (afterId !== undefined && (typeof afterId !== "string" || !afterId.trim() || afterId === "." ||
            afterId === ".." || afterId.includes("/") || Buffer.byteLength(afterId) > 1500))) {
        throw new HouseholdQueryRejection("INVALID_PAYLOAD");
      }
      let request: AssetStatisticsRequest;
      if (kind === "history") {
        if (!dateBound(endDate) || (afterId === undefined) !== (afterDate === undefined) ||
            (afterDate !== undefined && (!dateBound(afterDate) || afterDate > endDate))) {
          throw new HouseholdQueryRejection("INVALID_PAYLOAD");
        }
        request = { kind, endDate, afterDate, afterId };
      } else {
        if (typeof year !== "number" || !Number.isInteger(year) || year < 1000 || year > 9999) {
          throw new HouseholdQueryRejection("INVALID_PAYLOAD");
        }
        request = { kind, year, afterId };
      }
      const result = await readMemberAssetStatistics(db, householdId, actor.principalUid, actor.actingMemberId, request)
        .catch(() => { throw new HouseholdQueryRejection("PRIVATE_DATA_UNAVAILABLE", true); });
      if (!result) throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      return result;
    },
  };
}

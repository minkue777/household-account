import type { Firestore } from "firebase-admin/firestore";
import { readMemberLedgerPage } from "../../adapters/firebase/privacy/householdPrivacy";
import { requireHouseholdQueryActor, HouseholdQueryRejection, type HouseholdQueryHandler } from "./householdQuery";

// 월 조회에서는 모든 달의 상한을 31일로 지정합니다.
function dateBound(value: unknown): value is string {
  return typeof value === "string" && /^(?!0000)\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u.test(value);
}

export function searchPageQuery(db: Firestore, mode: "search" | "range" = "search"): HouseholdQueryHandler {
  return {
    async execute(context) {
      const actor = requireHouseholdQueryActor(context);
      const { householdId, payload } = context.envelope;
      if (actor.householdId !== householdId || actor.principalUid !== context.principalUid) {
        throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      }
      const { transactionType, afterId, startDate, endDate, afterDate } = payload;
      const fields = mode === "range"
        ? ["transactionType", "afterId", "startDate", "endDate", "afterDate"]
        : ["transactionType", "afterId"];
      if ((transactionType !== "expense" && transactionType !== "income" && !(mode === "range" && transactionType === "all")) ||
          Object.keys(payload).some(key => !fields.includes(key)) ||
          (afterId !== undefined && (typeof afterId !== "string" || !afterId.trim() || afterId === "." ||
            afterId === ".." || afterId.includes("/") || Buffer.byteLength(afterId) > 1500))) {
        throw new HouseholdQueryRejection("INVALID_PAYLOAD");
      }
      let range;
      if (mode === "range") {
        if (!dateBound(startDate) || !dateBound(endDate) || startDate > endDate ||
            (afterId === undefined) !== (afterDate === undefined) ||
            (afterDate !== undefined && (!dateBound(afterDate) || afterDate < startDate || afterDate > endDate))) {
          throw new HouseholdQueryRejection("INVALID_PAYLOAD");
        }
        range = { startDate, endDate, ...(afterDate !== undefined ? { afterDate } : {}) };
      }
      const result = await readMemberLedgerPage(
        db, householdId, actor.principalUid, actor.actingMemberId, transactionType, afterId, range,
      ).catch(() => { throw new HouseholdQueryRejection("PRIVATE_DATA_UNAVAILABLE", true); });
      if (!result) throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      return result;
    },
  };
}

import type { Firestore } from "firebase-admin/firestore";
import { readMemberSearchPage } from "../../adapters/firebase/privacy/householdPrivacy";
import { requireHouseholdQueryActor, HouseholdQueryRejection, type HouseholdQueryHandler } from "./householdQuery";

export function searchPageQuery(db: Firestore): HouseholdQueryHandler {
  return {
    async execute(context) {
      const actor = requireHouseholdQueryActor(context);
      const { householdId, payload } = context.envelope;
      if (actor.householdId !== householdId || actor.principalUid !== context.principalUid) {
        throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      }
      const { transactionType, afterId } = payload;
      if ((transactionType !== "expense" && transactionType !== "income") ||
          Object.keys(payload).some(key => key !== "transactionType" && key !== "afterId") ||
          (afterId !== undefined && (typeof afterId !== "string" || !afterId.trim() || afterId === "." ||
            afterId === ".." || afterId.includes("/") || Buffer.byteLength(afterId) > 1500))) {
        throw new HouseholdQueryRejection("INVALID_PAYLOAD");
      }
      const result = await readMemberSearchPage(
        db, householdId, actor.principalUid, actor.actingMemberId, transactionType, afterId,
      ).catch(() => { throw new HouseholdQueryRejection("PRIVATE_DATA_UNAVAILABLE", true); });
      if (!result) throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      return result;
    },
  };
}

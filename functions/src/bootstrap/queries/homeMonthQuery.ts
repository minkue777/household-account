import type { Firestore } from "firebase-admin/firestore";
import { readMemberHomeMonth } from "../../adapters/firebase/privacy/householdPrivacy";
import { requireHouseholdQueryActor, HouseholdQueryRejection, type HouseholdQueryHandler } from "./householdQuery";

export function homeMonthQuery(db: Firestore): HouseholdQueryHandler {
  return {
    async execute(context) {
      const actor = requireHouseholdQueryActor(context);
      const { householdId, payload } = context.envelope;
      if (actor.householdId !== householdId || actor.principalUid !== context.principalUid) {
        throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      }
      const { month } = payload;
      if (typeof month !== "string" || !/^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/u.test(month) ||
          Object.keys(payload).length !== 1) {
        throw new HouseholdQueryRejection("INVALID_PAYLOAD");
      }
      const result = await readMemberHomeMonth(db, householdId, actor.principalUid, actor.actingMemberId, month)
        .catch(() => { throw new HouseholdQueryRejection("PRIVATE_DATA_UNAVAILABLE", true); });
      if (!result) throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      return result;
    },
  };
}

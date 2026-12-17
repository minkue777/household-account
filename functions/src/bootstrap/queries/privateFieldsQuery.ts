import type { Firestore } from "firebase-admin/firestore";
import { webReadablePrivatePath } from "../../adapters/firebase/privacy/fieldPolicy";
import { openMemberFields } from "../../adapters/firebase/privacy/householdPrivacy";
import { requireHouseholdQueryActor, HouseholdQueryRejection, type HouseholdQueryHandler } from "./householdQuery";

export function privateFieldsQuery(db: Firestore): HouseholdQueryHandler {
  return {
    async execute(context) {
      const { householdId, actingMemberId } = requireHouseholdQueryActor(context);
      const { items } = context.envelope.payload;
      if (householdId !== context.envelope.householdId || !Array.isArray(items) ||
          items.length < 1 || items.length > 100 || Object.keys(context.envelope.payload).length !== 1) {
        throw new HouseholdQueryRejection("INVALID_PAYLOAD");
      }
      let size = 0;
      for (const item of items) {
        if (!item || typeof item.path !== "string" || !item.path.startsWith("households/" + householdId + "/") ||
            !webReadablePrivatePath(item.path) || !item.fields || typeof item.fields !== "object" ||
            Array.isArray(item.fields) || Object.keys(item.fields).length > 128 ||
            Object.values(item.fields).some(field => typeof field !== "string")) {
          throw new HouseholdQueryRejection("INVALID_PAYLOAD");
        }
        size += Buffer.byteLength(JSON.stringify(item));
        if (size > 8_000_000) throw new HouseholdQueryRejection("INVALID_PAYLOAD");
      }
      const root = db.collection("households").doc(householdId);
      const [house, member] = await db.getAll(root, root.collection("memberships").doc(context.principalUid));
      const record = house.data();
      const membership = member.data();
      if (!record || record.deletedAt != null || (record.lifecycleState ?? "active") !== "active" ||
          membership?.lifecycleState !== "active" || membership.memberId !== actingMemberId ||
          membership.householdId !== householdId || (membership.status !== undefined && membership.status !== "active") ||
          (membership.principalUid !== undefined && membership.principalUid !== context.principalUid)) {
        throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      }
      try {
        return { items: await openMemberFields(db, householdId, items) };
      } catch {
        throw new HouseholdQueryRejection("PRIVATE_DATA_UNAVAILABLE", true);
      }
    },
  };
}

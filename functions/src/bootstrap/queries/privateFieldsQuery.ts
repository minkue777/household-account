import type { Firestore } from "firebase-admin/firestore";
import { validFieldSalts } from "../../adapters/firebase/privacy/fieldCipher";
import { webReadablePrivatePath } from "../../adapters/firebase/privacy/fieldPolicy";
import { openMemberFields } from "../../adapters/firebase/privacy/householdPrivacy";
import { requireHouseholdQueryActor, HouseholdQueryRejection, type HouseholdQueryHandler } from "./householdQuery";

function memberReadPath(path: string, householdId: string): boolean {
  // 최상위 정기 지출·배당 문서는 openMemberFields가 가구 키와 원래 문서 경로로 검증합니다.
  return webReadablePrivatePath(path) && (path.startsWith("households/" + householdId + "/")
    || /^(?:recurring_expenses|dividend_events|dividend_snapshots)\/[^/]+$/.test(path));
}

export function privateFieldsQuery(db: Firestore): HouseholdQueryHandler {
  return {
    async execute(context) {
      const { householdId, actingMemberId, capabilities } = requireHouseholdQueryActor(context);
      const { items, devicePublicKey } = context.envelope.payload;
      if (!capabilities.includes("household.read")) {
        throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      }
      if (householdId !== context.envelope.householdId || !Array.isArray(items) ||
          items.length < 1 || items.length > 100 ||
          Object.keys(context.envelope.payload).length !== (devicePublicKey === undefined ? 1 : 2) ||
          (devicePublicKey !== undefined && (typeof devicePublicKey !== "string" || !devicePublicKey || devicePublicKey.length > 640))) {
        throw new HouseholdQueryRejection("INVALID_PAYLOAD");
      }
      let size = 0;
      for (const item of items) {
        if (!item || typeof item.path !== "string" || !memberReadPath(item.path, householdId) ||
            !item.fields || typeof item.fields !== "object" ||
            Array.isArray(item.fields) || Object.keys(item.fields).length > 128 ||
            (devicePublicKey === undefined
              ? Object.values(item.fields).some(field => typeof field !== "string")
              : Object.keys(item).length !== 2 || !validFieldSalts(item.path, item.fields))) {
          throw new HouseholdQueryRejection("INVALID_PAYLOAD");
        }
        size += Buffer.byteLength(JSON.stringify(item));
        if (size > 8_000_000) throw new HouseholdQueryRejection("INVALID_PAYLOAD");
      }
      const opened = await openMemberFields(db, householdId, context.principalUid, actingMemberId, items, devicePublicKey).catch(error => {
        if (error instanceof Error && error.message === "DEVICE_PUBLIC_KEY_INVALID") {
          throw new HouseholdQueryRejection("INVALID_PAYLOAD");
        }
        throw new HouseholdQueryRejection("PRIVATE_DATA_UNAVAILABLE", true);
      });
      if (!opened) throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      return opened;
    },
  };
}

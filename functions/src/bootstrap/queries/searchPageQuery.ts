import type { Firestore } from "firebase-admin/firestore";
import { readMemberLedgerPage } from "../../adapters/firebase/privacy/householdPrivacy";
import { requirePrivateReadActor, HouseholdQueryRejection, type HouseholdQueryHandler } from "./householdQuery";

// 월 조회에서는 모든 달의 상한을 31일로 지정합니다.
function dateBound(value: unknown): value is string {
  return typeof value === "string" && /^(?!0000)\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u.test(value);
}

function validMonths(value: unknown): value is Record<string, string> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length <= 120 && Object.entries(value).every(([month, digest]) =>
      /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/u.test(month) && typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest));
}

export function searchPageQuery(db: Firestore, mode: "search" | "range" = "search"): HouseholdQueryHandler {
  return {
    async execute(context) {
      const actor = requirePrivateReadActor(context);
      const { householdId, payload } = context.envelope;
      const { transactionType, afterId, startDate, endDate, afterDate, devicePublicKey } = payload;
      const local = payload.deviceFormat === "compact-local-v1";
      const compact = local || payload.deviceFormat === "compact-v1";
      const knownMonths = compact ? (payload.knownMonths === undefined ? {} : payload.knownMonths) : undefined;
      const fields = mode === "range"
        ? ["transactionType", "afterId", "startDate", "endDate", "afterDate"]
        : ["transactionType", "afterId"];
      if (compact) fields.push("deviceFormat", "knownMonths");
      if (compact && payload.gzipHeader === true) fields.push("gzipHeader");
      const overview = compact && mode === "range" && transactionType === "expense" && payload.overview === true;
      const monthCache = compact && (mode === "search" || transactionType === "expense") && payload.monthCache === true;
      if (overview) fields.push("overview");
      if (monthCache) fields.push("monthCache");
      if ((transactionType !== "expense" && transactionType !== "income" && !(mode === "range" && transactionType === "all")) ||
          (compact && (!devicePublicKey || transactionType === "all")) ||
          (local && !monthCache) ||
          (knownMonths !== undefined && !validMonths(knownMonths)) ||
          Object.keys(payload).some(key => key !== "devicePublicKey" && !fields.includes(key)) ||
          (devicePublicKey !== undefined && (typeof devicePublicKey !== "string" || !devicePublicKey || devicePublicKey.length > 640)) ||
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
        db, householdId, actor.principalUid, actor.actingMemberId, transactionType, afterId, range, devicePublicKey,
        knownMonths, payload.gzipHeader === true, { overview, monthCache, local },
      ).catch(error => {
        if (error instanceof Error && error.message === "DEVICE_PUBLIC_KEY_INVALID") {
          throw new HouseholdQueryRejection("INVALID_PAYLOAD");
        }
        throw new HouseholdQueryRejection("PRIVATE_DATA_UNAVAILABLE", true);
      });
      if (!result) throw new HouseholdQueryRejection("HOUSEHOLD_FORBIDDEN");
      return result;
    },
  };
}

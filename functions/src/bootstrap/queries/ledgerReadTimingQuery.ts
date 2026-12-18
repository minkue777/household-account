import { logger } from "firebase-functions";
import { HouseholdQueryRejection, requirePrivateReadActor, type HouseholdQueryHandler } from "./householdQuery";

const allowed = new Map<string, number | readonly string[]>(Object.entries({
  operation: ["search", "statistics"],
  platform: ["android", "ios-pwa", "web"],
  result: ["success", "failure", "cancelled"],
  source: ["device", "server", "firestore", "cache", "unknown"],
  totalMs: 600_000, readMs: 600_000, requestMs: 600_000, decryptMs: 600_000, renderMs: 600_000,
  firstInputMs: 600_000, latestInputMs: 600_000, firstPageMs: 600_000, maxPageMs: 600_000,
  pages: 1_000, kib: 1_000_000,
}));

export const ledgerReadTimingQuery: HouseholdQueryHandler = {
  async execute(context) {
    requirePrivateReadActor(context);
    const { payload } = context.envelope;
    if (Object.keys(payload).length !== allowed.size) throw new HouseholdQueryRejection("INVALID_PAYLOAD");

    // 기기 복호화와 다음 페이지 요청이 겹칠 수 있습니다. 원본 요청과 식별자는 기록하지 않습니다.
    const record: Record<string, string | number> = { schemaVersion: "ledger-read-timing.v1" };
    for (const [name, value] of Object.entries(payload)) {
      const rule = allowed.get(name);
      if (typeof rule === "number" && typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= rule) {
        record[name] = value;
      } else if (Array.isArray(rule) && typeof value === "string" && rule.includes(value)) {
        record[name] = value;
      } else {
        throw new HouseholdQueryRejection("INVALID_PAYLOAD");
      }
    }
    logger.info("ledger-read-timing", record);
    return { recorded: true };
  },
};

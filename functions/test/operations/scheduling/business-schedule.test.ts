import { describe, expect, it } from "vitest";

import { businessCron, dueBusinessOccurrences } from "../../../src/operations/scheduling/businessSchedule";
import { loadScheduledJobDefinitions } from "../../../src/operations/scheduling/scheduledJobDefinitions";
import { expectedBusinessOccurrences, occurrenceFor } from "../../../src/operations/scheduling/scheduledOccurrence";

describe("업무 통합 예약", () => {
  it("공통 예약 시각만으로 서울 한 주의 업무 여섯 종류를 누락·중복 없이 실행한다", () => {
    const definitions = loadScheduledJobDefinitions();
    const [minutes, hours, ...days] = businessCron.split(" ");
    expect(days).toEqual(["*", "*", "*"]);
    const week = ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03"];
    const actual = week.flatMap(date => hours.split(",").flatMap(hour =>
      minutes.split(",").flatMap(minute =>
        dueBusinessOccurrences(`${date}T${hour.padStart(2, "0")}:${minute.padStart(2, "0")}:00+09:00`),
      ),
    ));
    const expected = week.flatMap(date => expectedBusinessOccurrences({
      observedAt: `${date}T23:59:59+09:00`,
      lookbackHours: 24,
      definitions,
    }));
    expect(actual).toEqual(expected);
    expect(new Set(actual.map(row => row.jobName)).size).toBe(6);
    expect(new Set(actual.map(row => row.executionKey)).size).toBe(7 * 8 + 5);
  });

  it("자정 재시도에는 기존 세 업무의 실행 키만 유지하고 전날 평가를 섞지 않는다", () => {
    const midnight = "2027-01-01T00:00:00+09:00";
    const expected = [
      occurrenceFor("asset-automation-daily", midnight),
      occurrenceFor("billing-cost-refresh", midnight),
      occurrenceFor("recurring-daily", midnight),
    ];
    expect(dueBusinessOccurrences(midnight)).toEqual(expected);
    expect(dueBusinessOccurrences("2026-12-31T15:00:00.000Z")).toEqual(expected);
    expect(dueBusinessOccurrences("2026-12-31T15:00:59.999Z")).toEqual(expected);
    expect(dueBusinessOccurrences("2027-01-01T00:01:00+09:00")).toEqual([]);
  });

  it("자산 평가는 23시 55분에만 등록하고 주말 배당과 빈 예약 시각을 건너뛴다", () => {
    const closing = "2026-12-31T23:55:00+09:00";
    expect(dueBusinessOccurrences(closing)).toEqual([occurrenceFor("asset-valuation-daily", closing)]);
    expect(dueBusinessOccurrences("2026-12-31T23:00:00+09:00")).toEqual([]);
    expect(dueBusinessOccurrences("2026-12-31T19:55:00+09:00")).toEqual([]);
    expect(dueBusinessOccurrences("2027-01-02T19:00:00+09:00")).toEqual([]);
    expect(() => dueBusinessOccurrences("invalid")).toThrow("SCHEDULE_TIME_INVALID");
  });
});

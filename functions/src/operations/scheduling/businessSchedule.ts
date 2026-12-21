import { loadScheduledJobDefinitions } from "./scheduledJobDefinitions";
import { expectedBusinessOccurrences, type ScheduledOccurrence } from "./scheduledOccurrence";
import { resolveSeoulMonthBoundary } from "../../platform/shared-kernel/seoulDateTime";

export const businessCron = "0,55 0,6,12,18,19,23 * * *";
const definitions = loadScheduledJobDefinitions();

export function seoulDate(instant: string): string {
  return resolveSeoulMonthBoundary({ instant, zoneId: definitions.timezone }).localDate;
}

export function dueBusinessOccurrences(scheduleTime: string): readonly ScheduledOccurrence[] {
  // 지연·재시도에도 감시 작업과 같은 서울 기준 실행 키를 사용합니다.
  const minute = new Date(scheduleTime).setUTCSeconds(0, 0);
  return expectedBusinessOccurrences({
    observedAt: scheduleTime,
    lookbackHours: 1 / 60,
    definitions,
  }).filter(({ scheduledFor }) => Date.parse(scheduledFor) === minute);
}

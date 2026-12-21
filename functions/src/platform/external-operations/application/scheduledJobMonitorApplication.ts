import { hasScheduledJobRecovered } from "./scheduledJobIncidentRecovery";
import type {
  ExpectedScheduledOccurrence,
  JobIncident,
  JobMonitorResult,
  MonitoredJobStatus,
  ScheduledJobMonitorInputPort,
} from "./ports/in/scheduledJobMonitorInputPort";
import type {
  JobIncidentIdentityPort,
  ScheduledJobMonitorRepositoryPort,
} from "./ports/out/scheduledJobMonitorRepositoryPort";

function after(observedAt: string, deadlineAt: string): boolean {
  return Date.parse(observedAt) > Date.parse(deadlineAt);
}

export function createScheduledJobMonitorApplication(dependencies: {
  readonly repository: ScheduledJobMonitorRepositoryPort;
  readonly incidentIds: JobIncidentIdentityPort;
  readonly recoverMissing?: (expected: ExpectedScheduledOccurrence) => Promise<void>;
}): ScheduledJobMonitorInputPort {
  return {
    async detectMissingOrOverdueRuns(input) {
      const replay = await dependencies.repository.getMonitorReceipt(
        input.monitorOccurrenceId,
      );
      if (replay !== undefined) return replay;

      const entries = await dependencies.repository.listMonitorEntries();
      const transitions: JobMonitorResult["transitions"][number][] = [];
      const openedIncidentIds: string[] = [];
      const resolvedIncidentIds: string[] = [];
      const missing: ExpectedScheduledOccurrence[] = [];

      for (const { expected, run: observed, openIncident: incident } of entries) {
        let run = observed;
        // 상태를 변경할 수 없고 열린 장애도 없으면 다른 실행의 복구 기록을 찾을 필요가 없습니다.
        if (!incident && run && run.status !== "EXPECTED" && run.status !== "RUNNING") continue;

        if (entries.some(({ run: candidate }) => candidate !== undefined && hasScheduledJobRecovered(
          incident ?? { occurrenceId: expected.occurrenceId, openedAt: expected.startGraceDeadlineAt }, candidate,
        ))) {
          if (incident?.state === "OPEN") {
            const resolved: JobIncident = {
              ...incident,
              state: "RESOLVED",
              resolvedAt: input.observedAt,
              alertResolveCount: incident.alertResolveCount + 1,
            };
            if (await dependencies.repository.resolveIncident(resolved)) {
              resolvedIncidentIds.push(resolved.incidentId);
            }
          }
          continue;
        }

        // 장애 기록 후 전달이 중단된 경우에만 열린 미시작 회차를 다시 전달합니다.
        if (run?.status === "MISSING" && incident?.state === "OPEN" && incident.reason === "MISSING") {
          missing.push(expected);
          continue;
        }

        let reason: JobIncident["reason"] | undefined;
        let from: MonitoredJobStatus | undefined;
        if (run === undefined || run.status === "EXPECTED") {
          if (after(input.observedAt, expected.startGraceDeadlineAt)) {
            from = "EXPECTED";
            reason = "MISSING";
            run = {
              ...expected,
              status: "MISSING",
              completedTargetReceipts: [],
            };
          }
        } else if (run.status === "RUNNING") {
          if (after(input.observedAt, run.executionDeadlineAt)) {
            from = "RUNNING";
            reason = "DEADLINE_OVERDUE";
          } else if (
            run.heartbeatDeadlineAt !== undefined &&
            after(input.observedAt, run.heartbeatDeadlineAt)
          ) {
            from = "RUNNING";
            reason = "HEARTBEAT_OVERDUE";
          }
          if (reason !== undefined) run = { ...run, status: "OVERDUE" };
        }

        if (reason === undefined || run === undefined || from === undefined) continue;

        const opening: JobIncident | undefined = incident === undefined ? {
          incidentId: dependencies.incidentIds.forOccurrence(expected.occurrenceId),
          occurrenceId: expected.occurrenceId,
          state: "OPEN",
          reason,
          openedAt: input.observedAt,
          alertOpenCount: 1,
          alertResolveCount: 0,
        } : undefined;
        const saved = await dependencies.repository.saveTransition(run, opening);
        if (saved === "stale") continue;
        transitions.push({
          occurrenceId: expected.occurrenceId,
          from,
          to: run.status,
          reason,
        });
        if (saved === "opened" && opening) {
          openedIncidentIds.push(opening.incidentId);
          if (reason === "MISSING") missing.push(expected);
        }
      }

      // 경보를 모두 저장한 후 독립적으로 전달합니다. 실패하면 완료 영수증을 남기지 않아 재시도할 수 있습니다.
      const { recoverMissing } = dependencies;
      if (recoverMissing) {
        const attempts = await Promise.allSettled(missing.map(async expected => recoverMissing(expected)));
        if (attempts.some(attempt => attempt.status === "rejected")) throw new Error("MISSING_JOB_DISPATCH_FAILED");
      }

      const result: JobMonitorResult = {
        kind: "complete",
        monitorOccurrenceId: input.monitorOccurrenceId,
        inspectedOccurrenceIds: entries.map(({ expected }) => expected.occurrenceId),
        transitions,
        openedIncidentIds,
        resolvedIncidentIds,
      };
      return dependencies.repository.saveMonitorReceipt(result);
    },

    async getRun(occurrenceId) {
      const run = await dependencies.repository.getRun(occurrenceId);
      if (run === undefined) throw new Error("SCHEDULED_JOB_RUN_NOT_FOUND");
      return run;
    },
    getIncident: (occurrenceId) => dependencies.repository.getIncident(occurrenceId),
  };
}

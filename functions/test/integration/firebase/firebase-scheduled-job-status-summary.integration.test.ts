import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, Timestamp, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FirebaseScheduledJobExecutionRepository, FirebaseScheduledJobExpectationWriter, FirebaseScheduledJobMonitorRepository, Sha256ScheduledJobIdentity } from '../../../src/adapters/firebase/operations/firebaseScheduledJobStores';
import { createScheduledJobMonitorApplication } from '../../../src/platform/external-operations/application/scheduledJobMonitorApplication';
import { scheduledJobDefinition } from '../../../src/operations/scheduling/scheduledJobDefinitions';
import * as projection from '../../../src/adapters/firebase/operations/scheduledJobStatusSummary';
import type { JobRun } from '../../../src/platform/external-operations/application/ports/in/scheduledJobExecutionInputPort';
// @ts-expect-error 일회성 운영 ESM은 별도 declaration을 배포하지 않습니다.
import { backfillScheduledJobStatuses } from '../../../scripts/backfill-scheduled-job-statuses.mjs';

const projectId = 'demo-household-scheduled-job-status';
const jobName = 'asset-automation-daily';
const now = '2026-09-18T00:05:00.000Z';
const totals = { target: 1, succeeded: 1, skipped: 0, failed: 0 };
const suite = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
let app: App;
let database: Firestore;
const operations = () => database.collection('operations').doc('runtime');
async function start(id: string, scheduledFor: string) {
  const runId = `${jobName}:${id}`;
  await new FirebaseScheduledJobExpectationWriter(database).ensure({ occurrenceId: runId, definition: scheduledJobDefinition(jobName), scheduledFor, executionKeyHash: id });
  const run: JobRun = { runId, jobName, executionKey: id, status: 'RUNNING', lastHeartbeatAt: now, targets: [], totals,
    lease: { token: id, ownerId: id, attempt: 1, expiresAt: '2026-09-18T00:15:00.000Z' } };
  await new FirebaseScheduledJobExecutionRepository(database, () => now).saveRun(run);
  return run;
}
const complete = (repository: FirebaseScheduledJobExecutionRepository, run: JobRun) => repository.completeRun(
  { ...run, status: 'COMPLETE', lease: undefined },
  { runId: run.runId, jobName, status: 'COMPLETE', totals, failures: [], startedAt: now, finishedAt: now }, run.lease!.token,
);

suite('Firebase scheduled job status summary', () => {
  beforeAll(() => { app = initializeApp({ projectId }, `job-status-${Date.now()}`); database = getFirestore(app); });
  beforeEach(async () => {
    const response = await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: 'DELETE' });
    if (!response.ok) throw new Error('EMULATOR_RESET_FAILED');
  });
  afterAll(async () => { if (app) await deleteApp(app); });

  it('실제 완료 transaction이 이전 장애를 한 번 해제하며 실패 이력과 늦은 monitor의 fencing을 유지한다', async () => {
    const oldId = `${jobName}:missing`;
    await operations().collection('scheduledJobRuns').doc(oldId).set({
      occurrenceId: oldId, runId: oldId, jobName, status: 'MISSING',
      scheduledFor: '2026-09-10T00:00:00.000Z', startGraceDeadlineAt: '2026-09-10T00:30:00.000Z',
      executionDeadlineAt: '2026-09-10T01:00:00.000Z', completedTargetReceipts: [],
    });
    const incident = { occurrenceId: oldId, incidentId: 'old-alarm', reason: 'MISSING' as const,
      state: 'OPEN' as const, openedAt: '2026-09-10T01:00:01.000Z', alertOpenCount: 1, alertResolveCount: 0 };
    await operations().collection('scheduledJobIncidents').doc(oldId).set(incident);
    const run = await start('recovery', '2026-09-18T00:00:00.000Z');
    await complete(new FirebaseScheduledJobExecutionRepository(database, () => now), run);
    const repository = new FirebaseScheduledJobMonitorRepository(database, () => now);
    expect(await repository.getIncident(oldId)).toMatchObject({ state: 'RESOLVED', alertResolveCount: 1,
      resolvedAt: now, recoveryOccurrenceId: run.runId });
    expect((await operations().collection('scheduledJobRuns').doc(oldId).get()).get('status')).toBe('MISSING');
    expect(await repository.saveTransition((await repository.getRun(oldId))!, incident)).toBe('stale');
    const monitor = createScheduledJobMonitorApplication({ repository, incidentIds: new Sha256ScheduledJobIdentity() });
    expect((await monitor.detectMissingOrOverdueRuns({ monitorOccurrenceId: 'after-recovery', observedAt: now })).resolvedIncidentIds).toEqual([]);
    expect(await repository.getIncident(oldId)).toMatchObject({ state: 'RESOLVED', alertResolveCount: 1 });
  });

  it.each(['EXPECTED', 'RUNNING'] as const)('장애 저장 실패 시 %s 상태와 요약을 보존하고 재검사 시 한 번만 연다', async status => {
    const occurrenceId = `${jobName}:interrupted`;
    const scheduledFor = '2026-09-17T12:00:00.000Z';
    if (status === 'RUNNING') {
      await start('interrupted', scheduledFor);
    } else {
      await new FirebaseScheduledJobExpectationWriter(database).ensure({
        occurrenceId, definition: scheduledJobDefinition(jobName), scheduledFor, executionKeyHash: 'interrupted',
      });
    }
    const run = operations().collection('scheduledJobRuns').doc(occurrenceId);
    const summary = operations().collection('scheduledJobStatuses').doc(jobName);
    const incident = operations().collection('scheduledJobIncidents').doc(occurrenceId);
    const before = (await database.getAll(run, summary)).map(doc => doc.data());
    const input = { monitorOccurrenceId: 'retry-after-incident-error', observedAt: now };
    const monitor = (db: Firestore) => createScheduledJobMonitorApplication({
      repository: new FirebaseScheduledJobMonitorRepository(db, () => now),
      incidentIds: new Sha256ScheduledJobIdentity(),
    });

    // 실행과 요약 저장은 허용한 채 장애 문서에 쓰는 순간에만 실패시킵니다.
    const failing = new Proxy(database, { get(target, property) {
      if (property === 'runTransaction') return (operation: Parameters<Firestore['runTransaction']>[0]) =>
        target.runTransaction(transaction => operation(new Proxy(transaction, { get(tx, method) {
          const value = Reflect.get(tx, method);
          if (method === 'create' || method === 'set' || method === 'update') {
            return (ref: DocumentReference, ...args: unknown[]) => {
              if (ref.path === incident.path) throw new Error('INCIDENT_WRITE_FAILED');
              return value.call(tx, ref, ...args);
            };
          }
          return typeof value === 'function' ? value.bind(tx) : value;
        } })));
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    await expect(monitor(failing).detectMissingOrOverdueRuns(input)).rejects.toThrow('INCIDENT_WRITE_FAILED');
    expect((await database.getAll(run, summary)).map(doc => doc.data())).toEqual(before);
    expect((await incident.get()).exists).toBe(false);
    expect((await operations().collection('scheduledJobMonitorReceipts').doc(input.monitorOccurrenceId).get()).exists).toBe(false);

    const result = await monitor(database).detectMissingOrOverdueRuns(input);
    const next = status === 'EXPECTED' ? 'MISSING' : 'OVERDUE';
    expect(result.transitions).toMatchObject([{ occurrenceId, from: status, to: next }]);
    expect(result.openedIncidentIds).toHaveLength(1);
    expect((await run.get()).get('status')).toBe(next);
    expect((await summary.get()).get('latestRun.status')).toBe(next);
    expect(await monitor(database).detectMissingOrOverdueRuns(input)).toEqual(result);
    expect((await monitor(database).detectMissingOrOverdueRuns({ ...input, monitorOccurrenceId: 'next' })).openedIncidentIds).toEqual([]);
    expect((await incident.get()).data()).toMatchObject({ state: 'OPEN', incidentId: result.openedIncidentIds[0], alertOpenCount: 1 });
  });

  it('같은 감시를 늦게 마친 요청이 최초 장애 목록·영수증·요약을 덮어쓰지 않는다', async () => {
    const occurrenceId = `${jobName}:late`;
    const input = { monitorOccurrenceId: 'delayed-worker', observedAt: now };
    await new FirebaseScheduledJobExpectationWriter(database).ensure({
      occurrenceId, definition: scheduledJobDefinition(jobName), scheduledFor: '2026-09-17T12:00:00.000Z', executionKeyHash: 'late',
    });
    const delayed = new FirebaseScheduledJobMonitorRepository(database, () => '2026-09-18T00:06:00.000Z');
    expect(await delayed.getMonitorReceipt(input.monitorOccurrenceId)).toBeUndefined();
    const first = await createScheduledJobMonitorApplication({
      repository: new FirebaseScheduledJobMonitorRepository(database, () => now),
      incidentIds: new Sha256ScheduledJobIdentity(),
    }).detectMissingOrOverdueRuns(input);
    expect(first.openedIncidentIds).toHaveLength(1);
    const receipt = operations().collection('scheduledJobMonitorReceipts').doc(input.monitorOccurrenceId);
    const summary = operations().collection('scheduledJobStatuses').doc('scheduled-job-monitor');
    const before = await database.getAll(receipt, summary);
    expect(await delayed.saveMonitorReceipt({ ...first, transitions: [], openedIncidentIds: [] })).toEqual(first);
    const after = await database.getAll(receipt, summary);
    expect(after.map(doc => doc.updateTime)).toEqual(before.map(doc => doc.updateTime));
    expect(await delayed.getMonitorReceipt(input.monitorOccurrenceId)).toEqual(first);
  });

  it('동시 완료·초기화 경합에도 최신 예약이 유지되며 완료 이력 TTL을 보존한다', async () => {
    const older = await start('older', '2026-09-17T00:00:00.000Z');
    const latest = await start('latest', '2026-09-18T00:00:00.000Z');
    const repository = new FirebaseScheduledJobExecutionRepository(database, () => now);
    await Promise.all([
      complete(repository, older), complete(repository, latest),
      backfillScheduledJobStatuses(database, { definitions: [{ jobName }], projection, apply: true }),
    ]);
    const summary = (await operations().collection('scheduledJobStatuses').doc(jobName).get()).data();
    expect(summary).toMatchObject({ latestRun: { occurrenceId: latest.runId, status: 'COMPLETE', totals },
      latestSuccessfulRun: { occurrenceId: latest.runId, status: 'COMPLETE' } });
    expect(summary).not.toHaveProperty('expiresAt');
    for (const run of [older, latest]) {
      expect((await operations().collection('scheduledJobRuns').doc(run.runId).get()).get('expiresAt')).toBeInstanceOf(Timestamp);
      expect((await operations().collection('scheduledJobResults').doc(run.runId).get()).get('status')).toBe('COMPLETE');
    }
    expect(await backfillScheduledJobStatuses(database, { definitions: [{ jobName }], projection, apply: true })).toMatchObject({ changed: 0 });
  }, 30_000);

  it('commit 이전 실패는 실행·결과·요약 모두 원복하고 같은 lease의 재시도로 수렴한다', async () => {
    const run = await start('atomic', '2026-09-18T00:00:00.000Z');
    const reference = operations().collection('scheduledJobStatuses').doc(jobName);
    const before = (await reference.get()).data();
    const abortingDatabase = new Proxy(database, { get(target, property) {
      if (property === 'runTransaction') return (operation: Parameters<Firestore['runTransaction']>[0]) => target.runTransaction(async transaction => {
        await operation(transaction); throw new Error('TEST_BEFORE_COMMIT');
      });
      const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
    } });
    await expect(complete(new FirebaseScheduledJobExecutionRepository(abortingDatabase, () => now), run)).rejects.toThrow('TEST_BEFORE_COMMIT');
    expect((await reference.get()).data()).toEqual(before);
    expect((await operations().collection('scheduledJobRuns').doc(run.runId).get()).get('status')).toBe('RUNNING');
    expect((await operations().collection('scheduledJobResults').doc(run.runId).get()).exists).toBe(false);
    await complete(new FirebaseScheduledJobExecutionRepository(database, () => now), run);
    expect((await reference.get()).data()).toMatchObject({ latestRun: { status: 'COMPLETE' } });
  });
});

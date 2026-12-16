import type * as firestore from 'firebase-admin/firestore';
import { expect, it, vi } from 'vitest';
import { FirebaseAdminDashboardReader } from '../../../src/adapters/firebase/admin/firebaseAdminDashboardReader';
import { InMemoryFirestore } from '../../support/in-memory-firestore';
import type { AdminFunctionLatencyReaderPort } from '../../../src/platform/admin-operations/application/adminOperationsDashboard';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture() {
  const households = deferred<void>();
  const members = deferred<void>();
  const householdRead = vi.fn(async () => {
    await households.promise;
    return { docs: [0, 1].map(index => ({
      id: `household-${index}`,
      data: () => ({ name: `가구 ${index}`, aggregateVersion: 1 }),
      ref: { path: `households/household-${index}` },
    })) };
  });
  const memberRead = vi.fn(async () => {
    await members.promise;
    const member = (path: string, id: string) => ({
      id, data: () => ({ displayName: id }), ref: { parent: { parent: { path } } },
    });
    return { docs: [
      member('households/household-1', 'second-member'),
      member('other/household-0', 'not-a-household'),
      member('households/household-0/other/household-1', 'nested'),
      member('households/missing', 'orphan'),
      member('households/household-0', 'first-member'),
    ] };
  });
  const finishReads = () => { members.resolve(); households.resolve(); };
  const emptyQuery = {
    get: async () => ({ docs: [] }),
    doc: () => ({ collection: () => emptyQuery }),
    orderBy: () => emptyQuery,
    limit: () => emptyQuery,
    where: () => emptyQuery,
    select: () => emptyQuery,
  };
  const database = {
    collection: (name: string) => name === 'households' ? { select: () => ({ get: householdRead }) } : emptyQuery,
    collectionGroup: (name: string) => name === 'members' ? { select: () => ({ get: memberRead }) } : emptyQuery,
    doc: () => ({ get: async () => ({ data: () => undefined }) }),
  } as unknown as firestore.Firestore;
  const latency = deferred<Awaited<ReturnType<AdminFunctionLatencyReaderPort['read']>>>();
  const loggingRead = vi.fn(() => latency.promise);
  const reader = new FirebaseAdminDashboardReader(database, {
    serviceName: 'test', revision: 'test', region: 'test',
  }, { read: loggingRead });
  const read = () => reader.read({ generatedAt: '2026-09-07T12:00:00Z', rangeDays: 14 });
  return { households, members, finishReads, memberRead, householdRead, latency, read, reader, loggingRead };
}

it('[T-ADM-004] returns the complete overview without reading Cloud Logging', async () => {
  const f = fixture();
  const pending = f.reader.readOverview({ generatedAt: '2026-09-07T12:00:00Z', rangeDays: 14 });
  f.finishReads();
  const result = await pending;
  expect(result.summary.activeMembers).toBe(2);
  expect(result.households.map(h => h.members[0].memberId)).toEqual(['first-member', 'second-member']);
  expect(result).not.toHaveProperty('functionLatency');
  expect(f.loggingRead).not.toHaveBeenCalled();
});

it('[T-ADM-004] combines daily counts only for matching members while preserving deleted and empty households', async () => {
  const db = new InMemoryFirestore();
  db.seed('households/active', { name: '가구', aggregateVersion: 5 });
  db.seed('households/deleted', { name: '삭제', deletedAt: '2026-09-07T08:00:00Z' });
  db.seed('households/empty', { name: '빈 가구' });
  for (const id of ['active', 'deleted']) {
    db.seed(`households/${id}/members/same`, { displayName: id, linkedPrincipalUid: 'private' });
    db.seed(`operations/runtime/memberAccessStats/${id}`, {
      householdId: id, memberId: 'same', totalAccessCount: 10, lastAccessAt: '2026-09-07T10:00:00Z',
      dailyAccessCounts: { '2026-09-01': 1, '2026-09-06': 3, '2026-09-07': id === 'active' ? 1 : 3 },
    });
  }
  db.seed('other/active/members/unrelated', { displayName: '외부' });
  db.seed('households/orphan/members/same', { displayName: '공백' });
  db.seed('notificationEndpoints/legacy', { platform: 'android', householdId: 'active', memberId: 'same' });
  const reader = new FirebaseAdminDashboardReader(db as unknown as firestore.Firestore, {
    serviceName: 'test', revision: 'test', region: 'test',
  });
  const dashboard = await reader.readOverview({ generatedAt: '2026-09-07T12:00:00Z', rangeDays: 7 });
  expect(dashboard.summary).toMatchObject({ activeHouseholds: 2, deletedHouseholds: 1, activeMembers: 2, todayAccessCount: 4 });
  expect(dashboard.dailyAccess.map(day => day.count)).toEqual([2, 0, 0, 0, 0, 6, 4]);
  expect(dashboard.households.find(h => h.householdId === 'active')).toMatchObject({
    aggregateVersion: 5, members: [{ displayName: 'active', linkedPrincipal: true, todayAccessCount: 1, androidAppVersions: [] }],
  });
  expect(dashboard.households.find(h => h.householdId === 'empty')?.members).toEqual([]);
  expect(dashboard.households.find(h => h.householdId === 'deleted')?.todayAccessCount).toBe(3);
  expect(JSON.stringify(dashboard)).not.toContain('private');
});

it('[T-ADM-004] 미해결 장애별 실행을 한 번에 조회하고 실행이 없는 장애와 진행 중인 장애를 유지한다', async () => {
  const db = new InMemoryFirestore();
  const base = 'operations/runtime';
  for (const [id, occurrenceId] of [['first', 'run1'], ['again', 'run1'], ['second', 'run2'], ['missing', 'run3']]) {
    db.seed(`${base}/scheduledJobIncidents/${id}`, {
      occurrenceId, state: 'OPEN', reason: 'MISSING', openedAt: '2026-09-07T01:00:00Z',
    });
  }
  db.seed(`${base}/scheduledJobRuns/run1`, { status: 'COMPLETE' });
  db.seed(`${base}/scheduledJobRuns/run2`, { status: 'RUNNING' });
  const reads = vi.spyOn(db, 'getAll');
  const reader = new FirebaseAdminDashboardReader(db as unknown as firestore.Firestore, {
    serviceName: 'test', revision: 'test', region: 'test',
  });
  const dashboard = await reader.readOverview({ generatedAt: '2026-09-07T12:00:00Z', rangeDays: 7 });
  expect(dashboard.incidents.map(i => i.occurrenceId).sort()).toEqual(['run2', 'run3']);
  expect(reads.mock.calls.map(call => call.slice(0, -1).map(ref => ref.id).sort())).toEqual([['run1', 'run2', 'run3']]);
  expect(reads.mock.calls[0].at(-1)).toEqual({ fieldMask: ['status'] });
});

it('[T-ADM-004] reads latency without reading household data', async () => {
  const f = fixture();
  const pending = f.reader.readFunctionLatency('2026-09-07T12:00:00Z');
  f.latency.resolve({ status: 'partial', windowHours: 24, operations: [] });
  expect(await pending).toEqual({ status: 'partial', windowHours: 24, operations: [] });
  expect(f.householdRead).not.toHaveBeenCalled();
  expect(f.memberRead).not.toHaveBeenCalled();
});

it('reads all household members while Cloud Logging is still pending and preserves household ownership', async () => {
  const f = fixture();
  let finished = false;
  const pending = f.read().then(value => { finished = true; return value; });
  // Member access starts only once, before even the household list resolves.
  expect(f.memberRead).toHaveBeenCalledTimes(1);
  expect(f.householdRead).toHaveBeenCalledTimes(1);
  f.finishReads();
  await Promise.resolve();
  expect(finished).toBe(false);
  f.latency.resolve({ status: 'available', windowHours: 24, operations: [] });
  const result = await pending;
  expect(result.households.map(h => [h.householdId, h.members.map(m => m.memberId)])).toEqual([
    ['household-0', ['first-member']], ['household-1', ['second-member']],
  ]);
  expect(result.summary.activeMembers).toBe(2);
  expect(result.functionLatency.status).toBe('available');
});

it('keeps household results when Cloud Logging is unavailable', async () => {
  const f = fixture();
  const pending = f.read();
  f.latency.reject(new Error('Logging unavailable'));
  f.finishReads();
  const result = await pending;
  expect(result.summary.activeMembers).toBe(2);
  expect(result.functionLatency).toEqual({ status: 'unavailable', windowHours: 24, operations: [] });
});

it('rejects a member read failure without waiting for Cloud Logging or returning incomplete member counts', async () => {
  const f = fixture();
  const pending = f.read();
  const rejected = expect(pending).rejects.toThrow('Member read unavailable');
  expect(f.memberRead).toHaveBeenCalledTimes(1);
  f.members.reject(new Error('Member read unavailable'));
  await rejected;
  f.households.resolve();
  f.latency.reject(new Error('Logging also unavailable'));
});

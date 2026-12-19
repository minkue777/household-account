import type * as firestore from 'firebase-admin/firestore';
import { expect, it } from 'vitest';
import { FirebaseAdminDashboardReader } from '../../../src/adapters/firebase/admin/firebaseAdminDashboardReader';
import { FirebaseMemberAccessStore } from '../../../src/adapters/firebase/operations/firebaseMemberAccessStore';
import { InMemoryFirestore } from '../../support/in-memory-firestore';

function setup() {
  const memory = new InMemoryFirestore();
  const database = Object.assign(memory, { doc: (path: string) => {
    const parts = path.split('/');
    return memory.collection(parts.slice(0, -1).join('/')).doc(parts.at(-1)!);
  } }) as unknown as firestore.Firestore;
  const reader = new FirebaseAdminDashboardReader(database, { serviceName: 'test', revision: 'test', region: 'test' });
  return { memory, database, reader };
}

it('[T-ADM-004] groups active Android versions per household member using the latest confirmation per version', async () => {
  const { memory, reader } = setup();
  for (const id of ['one', 'two']) {
    memory.seed(`households/${id}`, { name: id });
    memory.seed(`households/${id}/members/member`, { displayName: id, linkedPrincipalUid: `uid-${id}` });
  }
  const endpoint = (id: string, values: Record<string, unknown>) => memory.seed(`notificationEndpoints/${id}`, {
    householdId: 'one', memberId: 'member', platform: 'android', status: 'active', fid: 'private-installation',
    ...values,
  });
  endpoint('first', { deviceInfo: { appVersion: '2.0.12' }, lastConfirmedAt: '2026-11-08T01:00:00Z' });
  endpoint('second', { deviceInfo: { appVersion: '2.0.12' }, lastConfirmedAt: '2026-11-08T02:00:00Z' });
  endpoint('older-version-newer-confirmation', { deviceInfo: { appVersion: '1.2.17' }, lastConfirmedAt: '2026-11-09T01:00:00Z' });
  endpoint('unknown-version', { deviceInfo: { appVersion: ' ' }, lastConfirmedAt: 'invalid' });
  endpoint('foreign-household', { householdId: 'two', deviceInfo: { appVersion: '2.0.11' } });
  endpoint('foreign-member', { memberId: 'absent', deviceInfo: { appVersion: 'wrong-member' } });
  endpoint('inactive', { status: 'inactive', deviceInfo: { appVersion: 'inactive' } });
  endpoint('expired', { expiresAt: '2026-11-09T01:59:59Z', deviceInfo: { appVersion: 'expired' } });
  endpoint('expiry-boundary', { expiresAt: '2026-11-09T02:00:00Z', deviceInfo: { appVersion: 'expiry-boundary' } });
  endpoint('ios', { platform: 'ios-pwa', deviceInfo: { appVersion: 'web-version' } });

  const result = await reader.readOverview({ generatedAt: '2026-11-09T02:00:00Z', rangeDays: 1 });
  expect(result.households.find(row => row.householdId === 'one')?.members[0].androidAppVersions).toEqual([
    { version: '1.2.17', lastConfirmedAt: '2026-11-09T01:00:00.000Z' },
    { version: '2.0.12', lastConfirmedAt: '2026-11-08T02:00:00.000Z' },
    {},
  ]);
  expect(result.households.find(row => row.householdId === 'two')?.members[0].androidAppVersions).toEqual([{ version: '2.0.11' }]);
  expect(JSON.stringify(result)).not.toMatch(/private-installation|endpointId|deviceInfo/);
});

it('[T-ADM-004][T-ADM-005] 같은 알림 등록으로 APK를 업데이트해도 최근 Android 접속에서 버전을 갱신한다', async () => {
  const { memory, database, reader } = setup();
  const store = new FirebaseMemberAccessStore(database);
  const scope = { householdId: 'one', memberId: 'member' };
  memory.seed('households/one', { name: 'one' });
  memory.seed('households/one/members/member', { displayName: 'member', linkedPrincipalUid: 'uid' });
  const endpoint = { ...scope, platform: 'android', status: 'active', deviceInfo: { appVersion: '2.1.8' } };
  memory.seed('notificationEndpoints/android', { ...endpoint, lastConfirmedAt: '2026-12-18T12:00:00Z' });
  const visit = { ...scope, platform: 'android' as const, androidAppVersion: '2.1.9',
    visitId: 'upgrade', accessedAt: '2026-12-19T00:00:00.000Z' };
  await store.record(visit);
  await store.record({ ...scope, platform: 'web', visitId: 'web', accessedAt: '2026-12-19T01:00:00Z' });
  await store.record({ ...scope, platform: 'ios-pwa', visitId: 'ios', accessedAt: '2026-12-19T02:00:00Z' });
  await store.record({ ...visit, visitId: 'late', androidAppVersion: '2.1.7', accessedAt: '2026-12-18T23:00:00Z' });
  await store.record({ ...visit, androidAppVersion: '2.2.0', accessedAt: '2026-12-19T03:00:00Z' });
  const readMember = async () => (await reader.readOverview({
    generatedAt: '2026-12-19T05:00:00Z', rangeDays: 1,
  })).households[0].members[0];
  const member = await readMember();
  expect(member.totalAccessCount).toBe(4);
  expect(member.lastAccessAt).toBe('2026-12-19T02:00:00.000Z');
  expect(member.androidAppVersions).toEqual([
    { version: '2.1.9', lastConfirmedAt: visit.accessedAt },
    { version: '2.1.8', lastConfirmedAt: '2026-12-18T12:00:00.000Z' },
  ]);
  memory.seed('notificationEndpoints/android', { ...endpoint, lastConfirmedAt: '2026-12-19T04:00:00Z' });
  expect((await readMember()).androidAppVersions?.[0]?.version).toBe('2.1.8');
});

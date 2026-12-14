import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { FieldValue, getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FirebaseDeliveryAssuranceStore, FirebaseDeliveryMembershipQuery } from '../../../src/adapters/firebase/notifications/firebaseNotificationDeliveryAdapters';
import { createDeliveryAssuranceApplication } from '../../../src/contexts/notifications/application/deliveryAssuranceApplication';
import { createNotificationTargetPlanner } from '../../../src/contexts/notifications/public';
import { createNotificationHouseholdCommandHandlers } from '../../../src/bootstrap/commands/notificationHouseholdCommandHandlers';
import type { HouseholdCommandActor } from '../../../src/bootstrap/commands/householdCommand';

const projectId = 'demo-household-mobile-endpoint-commands';
const emulator = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip;
emulator('실제 SDK 설치 등록·해제', () => {
  let app: App;
  let db: Firestore;
  beforeAll(async () => {
    app = initializeApp({ projectId }, `mobile-endpoint-${Date.now()}`);
    db = getFirestore(app);
    const cleared = await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: 'DELETE' });
    if (!cleared.ok) throw new Error('EMULATOR_RESET_FAILED');
  });
  afterAll(async () => { await db.terminate(); await deleteApp(app); });

  it('[T-PUSH-008][PUSH-002/PUSH-003] 동시 등록은 한 설치를 원자 교체하고 이전 명의·버전의 해제와 현재 설치 로그아웃을 구분한다', async () => {
    const handlers = createNotificationHouseholdCommandHandlers(db);
    const actors: HouseholdCommandActor[] = ['a', 'b'].map(key => ({ principalUid: `uid-${key}`, householdId: `house-${key}`, actingMemberId: `member-${key}`, capabilities: ['household.write'] }));
    const execute = (actor: HouseholdCommandActor, command: string, payload: Record<string, unknown>) => handlers.get(command)!.execute({
      principalUid: actor.principalUid, actor, requestedAt: '2026-10-05T00:00:00.000Z',
      envelope: { contractVersion: 'household-command.v1', command, commandId: crypto.randomUUID(), idempotencyKey: crypto.randomUUID(), householdId: actor.householdId, payload },
    }) as Promise<{ kind: string; endpointId: string; registrationVersion: number }>;
    const results = await Promise.all(actors.map(actor => execute(actor, 'notifications.register-endpoint.v1', { fid: 'same-installation', platform: 'android', deviceInfo: {} })));
    expect(results.map(value => value.registrationVersion).sort()).toEqual([1, 2]);
    expect(new Set(results.map(value => value.endpointId)).size).toBe(1);
    const reference = db.doc(`notificationEndpoints/${results[0].endpointId}`);
    const saved = (await reference.get()).data()!;
    expect(saved).toMatchObject({ registrationVersion: 2, bindingVersion: 2, status: 'active' });
    expect((await db.collection('notificationEndpoints').get()).size).toBe(1);
    const current = actors.find(actor => actor.householdId === saved.householdId)!;
    const previous = actors.find(actor => actor !== current)!;
    for (const payload of [{ fid: 'same-installation', reason: 'logout' }, { fid: 'same-installation', reason: 'sdk-unregistered', expectedRegistrationVersion: 2 }]) {
      expect(await execute(previous, 'notifications.remove-endpoint.v1', payload)).toMatchObject({ kind: 'stale-ignored' });
      expect((await reference.get()).data()).toEqual(saved);
    }
    expect(await execute(current, 'notifications.remove-endpoint.v1', { fid: 'same-installation', reason: 'sdk-unregistered', expectedRegistrationVersion: 1 })).toMatchObject({ kind: 'stale-ignored' });
    expect(await execute(current, 'notifications.remove-endpoint.v1', { fid: 'same-installation', reason: 'sdk-unregistered', expectedRegistrationVersion: 2 })).toMatchObject({ kind: 'inactivated' });
    expect((await reference.get()).data()?.expiresAt?.toDate()).toBeInstanceOf(Date);
    expect(await execute(current, 'notifications.register-endpoint.v1', { fid: 'same-installation', platform: 'ios-pwa' })).toMatchObject({ registrationVersion: 3 });
    const active = (await reference.get()).data()!;
    expect(active).toMatchObject({ status: 'active', bindingVersion: 2 });
    expect(active.expiresAt).toBeUndefined();
    expect(active.inactiveAt).toBeUndefined();
    const other = await execute(current, 'notifications.register-endpoint.v1', { fid: 'other-installation', platform: 'android' });
    expect(await execute(current, 'notifications.remove-endpoint.v1', { fid: 'same-installation', reason: 'logout' })).toMatchObject({ kind: 'removed' });
    expect((await reference.get()).exists).toBe(false);
    expect((await db.doc(`notificationEndpoints/${other.endpointId}`).get()).exists).toBe(true);
  }, 30_000);

  it.each([
    ['queued', false, false],
    ['membership', false, false],
    ['preview', false, false],
    ['after-send', true, false],
    ['legacy-queue', false, false],
    ['legacy-result', true, false],
    ['current', true, true],
    ['legacy-endpoint', true, true],
  ] as const)('[T-PUSH-006][PUSH-008] 같은 설치의 등록과 전송이 겹쳐도 현재 등록의 404만 반영한다 %s',
    async (phase, sent, inactivated) => {
      const handlers = createNotificationHouseholdCommandHandlers(db);
      const now = '2026-12-13T00:00:00.000Z';
      const fid = `installation-${phase}`;
      const actor = { principalUid: 'uid', householdId: phase, actingMemberId: 'recipient', capabilities: ['household.write'] };
      const execute = (command: string, payload: Record<string, unknown>) => handlers.get(command)!.execute({
        principalUid: actor.principalUid, actor, requestedAt: now,
        envelope: { contractVersion: 'household-command.v1', command, commandId: crypto.randomUUID(),
          idempotencyKey: crypto.randomUUID(), householdId: actor.householdId, payload },
      });
      const register = async () => execute('notifications.register-endpoint.v1', { fid, platform: 'ios-pwa' }) as
        Promise<{ endpointId: string; registrationVersion: number }>;
      await db.doc(`households/${phase}/members/recipient`).set({ status: 'active' });
      await db.doc(`households/${phase}/ledgerTransactions/tx`).set({
        householdId: phase, transactionType: 'expense', lifecycleState: 'active',
        merchant: '동네 빵집', amountInWon: 12500, memo: '비공개',
      });
      const initial = await register();
      const endpoint = db.doc(`notificationEndpoints/${initial.endpointId}`);
      if (phase === 'legacy-endpoint') await endpoint.update({ registrationId: FieldValue.delete() });
      const first = (await endpoint.get()).data()!;
      const replace = async () => {
        expect(await execute('notifications.remove-endpoint.v1', { fid, reason: 'logout' })).toMatchObject({ kind: 'removed' });
        expect(await register()).toEqual(initial);
      };
      const store = new FirebaseDeliveryAssuranceStore(db);
      const membership = new FirebaseDeliveryMembershipQuery(db);
      const reservation = async () => (await db.collection('notificationDeliveries').where('householdId', '==', phase).get()).docs[0];
      const clearReservationIdentity = async () => (await reservation()).ref.update({ expectedRegistrationId: FieldValue.delete() });
      const sendOne = vi.fn(async () => {
        if (phase === 'after-send') await replace();
        if (phase === 'legacy-result') await clearReservationIdentity();
        return { kind: 'http-error' as const, httpStatus: 404, code: 'UNREGISTERED' };
      });
      const delivery = createDeliveryAssuranceApplication(createNotificationTargetPlanner(), membership, store, { sendOne }, { now: () => now });
      const accepted = await delivery.accept({
        eventId: `notify-${phase}`, eventType: 'HouseholdNotificationRequested.v1', producer: 'household-finance.ledger',
        occurredAt: now, householdId: phase, transactionId: 'tx', requesterMemberId: 'requester',
      });
      if (accepted.kind !== 'Queued') throw new Error('DELIVERY_NOT_QUEUED');
      const queued = await reservation();
      if (phase === 'legacy-queue') await clearReservationIdentity();
      if (phase === 'queued') await replace();
      if (phase === 'membership') vi.spyOn(membership, 'status').mockImplementationOnce(async () => {
        await replace();
        return 'active';
      });
      if (phase === 'preview') {
        const read = store.readExpensePreview.bind(store);
        vi.spyOn(store, 'readExpensePreview').mockImplementationOnce(async (householdId, expenseId) => {
          const preview = await read(householdId, expenseId);
          await replace();
          return preview;
        });
      }
      const [id] = accepted.deliveryIds;
      const result = await delivery.deliver(id);
      expect(result).toEqual(sent ? { kind: 'PermanentFailure', code: 'FID_UNREGISTERED' } : { kind: 'StaleTarget', code: 'ENDPOINT_CHANGED' });
      expect(await delivery.deliver(id)).toEqual(result);
      expect(sendOne).toHaveBeenCalledTimes(sent ? 1 : 0);
      if (sent) expect(sendOne).toHaveBeenCalledWith(expect.objectContaining({
        preview: { merchant: '동네 빵집', amountInWon: 12500 },
      }));
      expect((await queued.ref.get()).get('preview')).toBeUndefined();
      const latest = (await endpoint.get()).data()!;
      expect(latest).toMatchObject({ registrationVersion: 1, bindingVersion: 1, status: inactivated ? 'inactive' : 'active' });
      expect(queued.get('expectedRegistrationId')).toEqual(expect.any(String));
      if (phase !== 'legacy-endpoint') expect(queued.get('expectedRegistrationId')).toBe(first.registrationId);
      if (['queued', 'membership', 'preview', 'after-send'].includes(phase)) expect(latest.registrationId).not.toBe(first.registrationId);
      expect(initial).not.toHaveProperty('registrationId');
      if (inactivated) expect(latest.expiresAt.toDate()).toBeInstanceOf(Date);
      else expect(latest).not.toHaveProperty('expiresAt');
    });
});

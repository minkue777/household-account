import { categoryCatalogDocument } from "../../support/category-catalog-document";
import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';
import { createRecurringHouseholdCommandHandlers } from '../../../src/bootstrap/commands/recurringHouseholdCommandHandlers';
import { FirebaseRecurringFinanceUnitOfWork } from '../../../src/adapters/firebase/recurring/firebaseRecurringFinanceUnitOfWork';
import { createRecurringSchedulerWorkflowApplication } from '../../../src/contexts/household-finance/recurring/application/recurringSchedulerWorkflowApplication';
import { InMemoryFirestore } from '../../support/in-memory-firestore';
import { createHash } from 'node:crypto';
import { FirebaseRuntimeMigrationPlanBuilder } from '../../../src/adapters/firebase/migration/firebaseRuntimeMigrationPlanBuilder';
import { RUNTIME_MIGRATION_KIND, RUNTIME_MIGRATION_SCHEMA_SCOPE } from '../../../src/operations/migration/public';

function scheduler(memory: InMemoryFirestore) {
  return createRecurringSchedulerWorkflowApplication({
    unitOfWork: new FirebaseRecurringFinanceUnitOfWork(memory as unknown as Firestore),
    clock: { now: () => '2026-10-06T00:00:00Z', localDate: () => '2026-10-06' },
    ids: { transactionId: key => `transaction-${key}`, eventId: (key, type) => `${key}-${type}` },

  });
}

describe('[REC-006][T-REC-007] 실제 등록 handler와 Firebase scheduler creator', () => {
  it('현재 페이지에 포함된 구형 계획만 한 번에 대조하고 정식 계획을 우선한다', async () => {
    const memory = new InMemoryFirestore();
    const plan = { householdId: 'house', categoryId: 'fixed', merchant: '구형', creatorMemberId: 'member', firstApplicableMonth: '2026-10' };
    for (const id of ['b', 'c', 'd', 'e']) memory.seed('recurring_expenses/' + id, plan);
    for (const id of ['a', 'c']) memory.seed('households/house/recurringPlans/' + id, { ...plan, planId: id, merchant: '정식' });
    const reads = vi.spyOn(memory, 'getAll');
    const store = new FirebaseRecurringFinanceUnitOfWork(memory as unknown as Firestore);
    const page = await store.readPlanPage({ limit: 4 });
    expect(page.plans.map(item => [item.planId, item.merchant])).toEqual([['a', '정식'], ['b', '구형'], ['c', '정식'], ['d', '구형']]);
    expect(page.nextCursor).toBe('d');
    expect(reads.mock.calls.map(call => call.map(ref => ref.id))).toEqual([['b', 'd']]);
    const next = await store.readPlanPage({ limit: 4, afterPlanId: page.nextCursor });
    expect(next.plans.map(item => item.planId)).toEqual(['e']);
    expect(next.nextCursor).toBeUndefined();
  });

  it('payload의 creator를 받지 않고 다른 가구원의 일반 수정 뒤에도 최초 creator로 거래를 만든다', async () => {
    const memory = new InMemoryFirestore();
    memory.seed('households/house', { lifecycleState: 'active' });
    memory.seed('households/house/categoryCatalog/current', categoryCatalogDocument('house', [{ categoryId: 'fixed', name: '고정비', color: '#112233' }]));
    const handlers = createRecurringHouseholdCommandHandlers(memory as unknown as Firestore);
    const execute = (command: string, id: string, member: string, payload: Record<string, unknown>) => handlers.get(command)!.execute({
      principalUid: `uid-${member}`, requestedAt: '2026-09-06T00:00:00Z',
      actor: { principalUid: `uid-${member}`, householdId: 'house', actingMemberId: member, capabilities: ['household.write'] },
      envelope: { contractVersion: 'household-command.v1', householdId: 'house', command, commandId: id, idempotencyKey: id, payload },
    });
    const created = await execute('recurring.create-plan.v1', 'create', 'first-member', { creatorMemberId: 'forged', plan: { merchant: '정기', amount: 1000, category: 'fixed', dayOfMonth: 1, creatorMemberId: 'forged' } }) as { planId: string };
    await execute('recurring.update-plan.v1', 'update', 'second-member', { planId: created.planId, expectedVersion: 1, changes: { amount: 1200, creatorMemberId: 'second-member' } });
    expect(memory.document(`households/house/recurringPlans/${created.planId}`)).toMatchObject({ creatorMemberId: 'first-member', amountInWon: 1200 });
    const result = await scheduler(memory).processMonth({ actor: { kind: 'system', capabilities: ['recurring.process'] }, householdId: 'house', planId: created.planId, targetMonth: '2026-10' });
    expect(result).toMatchObject({ kind: 'created' });
    expect(memory.documentsInCollection('households/house/ledgerTransactions').map(document => document.value)).toEqual([
      expect.objectContaining({ creatorMemberId: 'first-member', amountInWon: 1200 }),
    ]);
  });

  it.each(['deleted', 'purging', 'missing'])('[REC-002] %s 가구에는 원장·처리 월·이벤트를 쓰지 않고 복원 뒤 누락 월만 한 번 처리한다', async lifecycleState => {
    const memory = new InMemoryFirestore();
    if (lifecycleState !== 'missing') memory.seed('households/house', { lifecycleState });
    memory.seed('recurring_expenses/legacy', {
      householdId: 'house', merchant: '통신비', category: 'fixed', amount: 1000, dayOfMonth: 1,
      firstApplicableMonth: '2026-09', creatorMemberId: 'member', isActive: true,
    });
    const before = memory.paths('');
    const app = scheduler(memory);
    const input = { actor: { kind: 'system' as const, capabilities: ['recurring.process' as const] },
      asOfDate: '2026-10-06', householdZoneId: 'Asia/Seoul' as const, limit: 10 };
    expect(await app.processDue(input)).toMatchObject({
      kind: 'success', results: [{ kind: 'no-data', reason: 'INACTIVE_HOUSEHOLD' }],
    });
    expect(memory.paths('')).toEqual(before);
    expect(memory.document('recurring_expenses/legacy')).not.toHaveProperty('processedThroughMonth');
    if (lifecycleState !== 'deleted') return;
    memory.seed('households/house', { lifecycleState: 'active' });
    await app.processDue(input);
    await app.processDue(input);
    expect(memory.documentsInCollection('households/house/ledgerTransactions')
      .map(doc => doc.value.recurringTargetMonth).sort()).toEqual(['2026-09', '2026-10']);
    expect(memory.paths('outboxEvents/')).toHaveLength(4);
  });

  it('[REC-003] 정상·이관 계획을 섞은 페이지의 다음 커서에서 대문자 계획을 건너뛰지 않는다', async () => {
    const memory = new InMemoryFirestore();
    const plan = { householdId: 'house', merchant: '통신비', category: 'fixed', amount: 1000,
      dayOfMonth: 1, firstApplicableMonth: '2026-09', creatorMemberId: 'member', isActive: true };
    memory.seed('households/house/recurringPlans/Z', { ...plan, planId: 'Z' });
    memory.seed('recurring_expenses/a', plan);
    const unit = new FirebaseRecurringFinanceUnitOfWork(memory as unknown as Firestore);
    const first = await unit.readPlanPage({ limit: 1 });
    const second = await unit.readPlanPage({ limit: 1, afterPlanId: first.nextCursor });
    expect([...first.plans, ...second.plans].map(item => item.planId)).toEqual(['Z', 'a']);
  });

  it('creator 없는 실제 legacy Plan은 현재 actor를 추정하지 않고 자동 거래를 만들지 않는다', async () => {
    const memory = new InMemoryFirestore();
    memory.seed('recurring_expenses/legacy', { householdId: 'house', merchant: 'Legacy', category: 'fixed', amount: 1000, dayOfMonth: 1, firstApplicableMonth: '2026-09', isActive: true });
    const before = memory.paths('');
    expect(await scheduler(memory).processDue({ actor: { kind: 'system', capabilities: ['recurring.process'] }, asOfDate: '2026-09-06', householdZoneId: 'Asia/Seoul', limit: 10 })).toMatchObject({ kind: 'success', results: [] });
    expect(memory.paths('')).toEqual(before);
    expect(memory.document('recurring_expenses/legacy')).not.toHaveProperty('creatorMemberId');
  });

  it('실제 migration builder는 기존 유효 creator를 바꾸는 명시 mapping을 차단한다', async () => {
    const memory = new InMemoryFirestore();
    memory.seed('households/house', { lifecycleState: 'active' });
    for (const member of ['first-member', 'second-member']) memory.seed(`households/house/members/${member}`, { memberId: member });
    memory.seed('recurring_expenses/legacy', { householdId: 'house', merchant: 'Legacy', category: 'fixed', amount: 1000, dayOfMonth: 1, firstApplicableMonth: '2026-09', creatorMemberId: 'first-member', isActive: true });
    const before = memory.paths('');
    const builder = new FirebaseRuntimeMigrationPlanBuilder(memory as unknown as Firestore, 'demo-creator');
    const candidate = await builder.build({
      scope: { projectId: 'demo-creator', householdId: 'house', migrationId: 'creator-conflict', migrationKind: RUNTIME_MIGRATION_KIND, schemaScope: RUNTIME_MIGRATION_SCHEMA_SCOPE, operatorId: 'operator' },
      mappings: { version: 1, householdIdHash: createHash('sha256').update('house').digest('hex'), recurringCreators: { legacy: 'second-member' } },
      plannedAt: '2026-09-06T00:00:00Z',
    });
    expect(candidate.unresolved).toContainEqual(expect.objectContaining({ code: 'SOURCE_DOCUMENT_INVALID', sourceCollection: 'recurring_expenses', detailCode: 'RECURRING_CREATOR_MAPPING_CONFLICT' }));
    expect(candidate.candidates.filter(item => item.logicalCollection === 'recurring' || item.logicalCollection === 'recurring-creator-receipt')).toEqual([]);
    expect(memory.paths('')).toEqual(before);
    expect(memory.document('recurring_expenses/legacy')).toMatchObject({ creatorMemberId: 'first-member' });
  });
});

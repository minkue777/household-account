import type * as firestore from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { FirebasePortfolioRefreshLease } from '../../../src/adapters/firebase/portfolio/firebasePortfolioRefreshLease';
import { receiptReference } from '../../../src/adapters/firebase/portfolio/firebasePortfolioRuntimeDocuments';
import { InMemoryFirestore } from '../../support/in-memory-firestore';

const metadata = (id: string, uid = 'uid') => ({ householdId: 'home', principalUid: uid, actorMemberId: 'member', commandId: id, idempotencyKey: id, commandName: 'portfolio.refresh-market-values.v1', payloadFingerprint: id, occurredAt: '2000-01-01T00:00:00Z' });
describe('market refresh durable cooldown', () => {
  it('release does not remove caller cooldown and client occurredAt cannot bypass it', async () => {
    const memory = new InMemoryFirestore();
    let now = 1_000_000;
    const lease = new FirebasePortfolioRefreshLease(memory as unknown as firestore.Firestore, () => now);
    expect(await lease.acquire(metadata('a'), 'all')).toEqual({ kind: 'acquired' });
    await lease.release(metadata('a'), 'all');
    expect(await lease.acquire({ ...metadata('b'), occurredAt: '2099-01-01T00:00:00Z' }, 'all')).toEqual({ kind: 'rate-limited', retryAfterMs: 30_000 });
    now += 30_000;
    expect(await lease.acquire(metadata('b'), 'all')).toEqual({ kind: 'acquired' });
  });
  it('pending receipt resumes completed target keys even after another command owned cooldown', async () => {
    const memory = new InMemoryFirestore();
    const database = memory as unknown as firestore.Firestore;
    const lease = new FirebasePortfolioRefreshLease(database, () => 1_000_000);
    await lease.acquire(metadata('other'), 'all'); await lease.release(metadata('other'), 'all');
    memory.seed(receiptReference(database, metadata('retry')).path, { status: 'pending', payloadFingerprint: 'retry', completedTargetKeys: ['stock:A'], result: { kind: 'error' } });
    expect(await lease.acquire(metadata('retry'), 'all')).toEqual({ kind: 'acquired', completedTargetKeys: ['stock:A'] });
  });

  it('같은 가구에서 다른 사용자도 갱신 중에는 대기하지만 해제 후에는 각자의 제한을 적용한다', async () => {
    const database = new InMemoryFirestore() as unknown as firestore.Firestore;
    const lease = new FirebasePortfolioRefreshLease(database, () => 1_000_000);
    const first = metadata('a');
    const second = metadata('b', 'other');
    expect(await lease.acquire(first, 'all')).toEqual({ kind: 'acquired' });
    expect(await lease.acquire(second, 'all')).toEqual({ kind: 'busy' });
    expect(await lease.acquire({ ...metadata('c'), householdId: 'another-home' }, 'all'))
      .toEqual({ kind: 'acquired' });
    await lease.release(first, 'all');
    expect(await lease.acquire(second, 'all')).toEqual({ kind: 'acquired' });
    await lease.release(second, 'all');
    expect(await lease.acquire(metadata('d'), 'all')).toEqual({ kind: 'rate-limited', retryAfterMs: 30_000 });
  });

  it('만료된 갱신이 뒤늦게 끝나도 새 갱신의 잠금을 해제할 수 없다', async () => {
    const database = new InMemoryFirestore() as unknown as firestore.Firestore;
    let now = 1_000_000;
    const lease = new FirebasePortfolioRefreshLease(database, () => now);
    const expired = metadata('expired');
    const current = metadata('current', 'other');
    const next = metadata('next');
    expect(await lease.acquire(expired, 'all')).toEqual({ kind: 'acquired' });
    now += 30_000;
    expect(await lease.acquire(current, 'all')).toEqual({ kind: 'acquired' });
    await lease.release(expired, 'all');
    expect(await lease.acquire(next, 'all')).toEqual({ kind: 'busy' });
    await lease.release(current, 'all');
    expect(await lease.acquire(next, 'all')).toEqual({ kind: 'acquired' });
  });

  it('다른 갱신 중에도 동일 요청은 저장한 결과를 반환하고 같은 키의 다른 요청은 거부한다', async () => {
    const memory = new InMemoryFirestore();
    const database = memory as unknown as firestore.Firestore;
    const lease = new FirebasePortfolioRefreshLease(database, () => 1_000_000);
    const completed = metadata('done');
    const current = metadata('current', 'other');
    const result = { kind: 'success', value: { refreshedCount: 1, failedCount: 0 } };
    memory.seed(receiptReference(database, completed).path, {
      status: 'completed', payloadFingerprint: completed.payloadFingerprint, result,
    });
    expect(await lease.acquire(current, 'all')).toEqual({ kind: 'acquired' });
    expect(await lease.acquire(completed, 'all')).toEqual({ kind: 'replayed', value: result });
    expect(await lease.acquire({ ...completed, payloadFingerprint: 'different' }, 'all'))
      .toEqual({ kind: 'payload-mismatch' });
    await lease.release(current, 'all');
    expect(await lease.acquire(metadata('next'), 'all')).toEqual({ kind: 'acquired' });
  });
});

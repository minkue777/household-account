import type { Firestore } from 'firebase-admin/firestore';
import { expect, it, vi } from 'vitest';
import { withShortcutReceiptOwnershipPreflight } from '../../../src/adapters/firebase/payment-capture/firebaseShortcutReceiptPurgePreflight';
import { InMemoryFirestore } from '../../support/in-memory-firestore';

it('소유자가 없는 성공 영수증에만 가구 목록을 읽고 같은 거래의 근거는 페이지에서 한 번 검증한다', async () => {
  const memory = new InMemoryFirestore();
  const guard = withShortcutReceiptOwnershipPreflight(memory as unknown as Firestore, { purgeHouseholdData: vi.fn() }, 10);
  const input = { householdId: 'h', processId: 'process', participant: 'household-finance' as const, checkpoint: 'household-finance:start' };
  const success = { result: { kind: 'success', transaction: { transactionId: 'tx' } } };
  memory.seed('households/h', { lifecycleState: 'deleted' });
  memory.seed('shortcutHttpReceipts/a', { householdId: 'h', ...success });
  memory.seed('shortcutHttpReceipts/b', { result: { kind: 'rejected' } });
  expect(await guard.purgeHouseholdData(input)).toMatchObject({ kind: 'page-processed' });
  expect(memory.transactionReads().map(r => r.path)).toEqual(['shortcutHttpReceipts']);

  const path = 'households/h/ledgerTransactions/tx';
  memory.seed(path, { householdId: 'h' });
  memory.seed('shortcutHttpReceipts/c', success);
  memory.seed('shortcutHttpReceipts/d', success);
  memory.clearTransactionReads();
  expect(await guard.purgeHouseholdData(input)).toMatchObject({ kind: 'page-processed' });
  expect(memory.transactionReads().map(r => r.path)).toEqual(['shortcutHttpReceipts', 'households', path]);
  for (const id of ['c', 'd']) expect(memory.document('shortcutHttpReceipts/' + id)).toEqual({ ...success, householdId: 'h' });
});

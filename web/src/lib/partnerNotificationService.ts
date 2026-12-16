import { getClientSessionScope, requireClientSessionScope } from '@/composition/clientSessionScope';

/**
 * 지출 알림 전송 요청
 */
export async function notifyPartner(id: string, expectedVersion: number): Promise<void> {
  const scope = requireClientSessionScope();
  const { ledgerCommands } = await import('@/features/ledger/application/ledgerCommands');
  if (scope !== getClientSessionScope()) return;
  await ledgerCommands.requestNotification(scope.householdId, id, expectedVersion);
}

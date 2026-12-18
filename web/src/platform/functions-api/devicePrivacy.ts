import { httpsCallable } from 'firebase/functions';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import { getFidSafeFirebaseFunctions } from './fidSafeFirebaseFunctions';

export function checkDeviceSession(scope: ClientSessionScope) {
  if (getClientSessionScope() !== scope || isClientSessionWriteBlocked(scope)
      || scope.accessMode !== 'member') throw new Error('DEVICE_SESSION_CHANGED');
}

export async function authorizeDeviceRead(scope: ClientSessionScope): Promise<void> {
  checkDeviceSession(scope);
  const { householdId, memberId, principalUid } = scope;
  const call = httpsCallable<unknown, Record<string, unknown>>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 15000 }
  );
  const { data } = await call({ action: 'authorize', householdId, memberId });
  checkDeviceSession(scope);
  if (data?.action !== 'authorize' || data.householdId !== householdId ||
      data.memberId !== memberId || data.principalUid !== principalUid) throw new Error('DEVICE_ACCESS_DENIED');
}

type InboxRow = {
  messageId: string;
  packet: { ephemeral: string; iv: string; ciphertext: string };
};

export async function requestInboxChallenge(scope: ClientSessionScope, action: 'probe' | 'prepare', publicKey: string) {
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, InboxRow & { action: string }>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 15000 }
  );
  const { data } = await call({ action, householdId: scope.householdId, memberId: scope.memberId, publicKey });
  checkDeviceSession(scope);
  if (data?.action !== action || typeof data.messageId !== 'string' || !/^[a-f0-9]{64}$/.test(data.messageId)
    || !data.packet) throw new Error('DEVICE_PROBE_INVALID');
  return data;
}

export async function confirmInboxPreparation(scope: ClientSessionScope, messageId: string, proof: string) {
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, { action: string; ready: boolean }>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 15000 }
  );
  const { data } = await call({
    action: 'confirm', householdId: scope.householdId, memberId: scope.memberId, messageId, proof,
  });
  checkDeviceSession(scope);
  if (data?.action !== 'confirm' || data.ready !== true) throw new Error('DEVICE_PREPARE_INCOMPLETE');
}

export async function settleDeviceVisit(scope: ClientSessionScope): Promise<boolean> {
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, { action: string; settled?: boolean; deviceInbox?: boolean }>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 95000 }
  );
  const { data } = await call({ action: 'visit', householdId: scope.householdId, memberId: scope.memberId });
  checkDeviceSession(scope);
  if (data?.action === 'visit' && data.deviceInbox === true) return true;
  if (data?.action !== 'visit' || data.settled !== true) throw new Error('DEVICE_VISIT_INCOMPLETE');
  return false;
}

export async function readDeviceInbox(scope: ClientSessionScope) {
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, { action: string; rows: InboxRow[] }>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 15000 }
  );
  const { data } = await call({ action: 'inbox', householdId: scope.householdId, memberId: scope.memberId });
  checkDeviceSession(scope);
  if (data?.action !== 'inbox' || !Array.isArray(data.rows) || data.rows.length > 10
    || data.rows.some(row => typeof row?.messageId !== 'string' || !/^[a-f0-9]{64}$/.test(row.messageId) || !row.packet)
    || new Set(data.rows.map(row => row.messageId)).size !== data.rows.length) throw new Error('DEVICE_INBOX_INVALID');
  return data.rows;
}

async function commitInbox(scope: ClientSessionScope, action: 'apply' | 'settle', fields?: { messageId: string; body: string }) {
  const { withDeviceOperation } = await import('@/platform/privacy/deviceOperation');
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, { action: string; applied?: boolean; settled?: boolean; transactionId?: string }>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 95000 }
  );
  const request = { action, householdId: scope.householdId, memberId: scope.memberId, ...fields };
  const data = await withDeviceOperation(scope, request, async payload => {
    checkDeviceSession(scope);
    return (await call(payload)).data;
  });
  checkDeviceSession(scope);
  if (data?.action !== action) throw new Error('DEVICE_INBOX_INVALID');
  return data;
}

export async function applyDeviceCapture(scope: ClientSessionScope, messageId: string, body: string) {
  const data = await commitInbox(scope, 'apply', { messageId, body });
  if (typeof data.applied !== 'boolean') throw new Error('DEVICE_APPLY_INCOMPLETE');
  if (data.applied && typeof data.transactionId === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(data.transactionId)) {
    return data.transactionId;
  }
}

export async function settleDeviceInbox(scope: ClientSessionScope) {
  const data = await commitInbox(scope, 'settle');
  if (typeof data.settled !== 'boolean') throw new Error('DEVICE_VISIT_INCOMPLETE');
  return data.settled;
}

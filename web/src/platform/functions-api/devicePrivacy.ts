import { httpsCallable } from 'firebase/functions';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import { getFidSafeFirebaseFunctions } from './fidSafeFirebaseFunctions';

export function checkDeviceSession(scope: ClientSessionScope) {
  if (getClientSessionScope() !== scope || isClientSessionWriteBlocked(scope)
      || scope.accessMode !== 'member') throw new Error('DEVICE_SESSION_CHANGED');
}

export async function requestDeviceEnrollment(
  scope: ClientSessionScope, device: { publicKey: string; keyId: string },
) {
  checkDeviceSession(scope);
  const { householdId, memberId, principalUid } = scope;
  const call = httpsCallable<unknown, Record<string, unknown>>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 20000 }
  );
  const { data } = await call({ action: 'enroll', householdId, memberId, devicePublicKey: device.publicKey });
  checkDeviceSession(scope);
  if (data?.action !== 'enroll' || data.householdId !== householdId || data.memberId !== memberId ||
      data.principalUid !== principalUid || data.keyId !== device.keyId ||
      typeof data.wrappedKey !== 'string' || data.wrappedKey.length !== 512) throw new Error('DEVICE_ENROLL_INVALID');
  return data.wrappedKey;
}

type PairRequest =
  | { step: 'invite' }
  | { step: 'approve'; code: string; principalUid: string }
  | { step: 'claim'; code: string; devicePublicKey: string }
  | { step: 'poll' | 'cancel'; code: string }
  | { step: 'send'; code: string; keyId: string; wrappedKey: string }
  | { step: 'receive'; code: string; keyId: string };

// 첫 로그인에는 회원 세션이 아직 없습니다. 계정은 서버가 로그인 토큰에서 확인합니다.
export async function requestInvitation(code: string, memberName: string) {
  const call = httpsCallable<unknown, Record<string, unknown>>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 20000 }
  );
  const { data } = await call({ action: 'invitation', code, memberName });
  if (data?.action !== 'invitation') throw new Error('INVALID_INVITATION');
  if (data.state === 'standard') return { state: data.state } as const;
  if ((data.state !== 'pending' && data.state !== 'approved') || typeof data.expiresAt !== 'string'
      || !Number.isFinite(Date.parse(data.expiresAt))) throw new Error('INVALID_INVITATION');
  return { state: data.state, expires: Date.parse(data.expiresAt) } as const;
}

export async function requestDevicePair(scope: ClientSessionScope, request: PairRequest) {
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, Record<string, unknown>>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 20000 }
  );
  const { data } = await call({ action: 'pair', householdId: scope.householdId, memberId: scope.memberId, ...request });
  checkDeviceSession(scope);
  if (data?.action !== 'pair' || data.step !== request.step) throw new Error('DEVICE_PAIR_INVALID');
  return data;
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

export async function requestInboxChallenge(scope: ClientSessionScope, publicKey: string) {
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, InboxRow & { action: string }>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 15000 }
  );
  const { data } = await call({ action: 'prepare', householdId: scope.householdId, memberId: scope.memberId, publicKey });
  checkDeviceSession(scope);
  if (data?.action !== 'prepare' || typeof data.messageId !== 'string' || !/^[a-f0-9]{64}$/.test(data.messageId)
    || !data.packet) throw new Error('DEVICE_PREPARE_INVALID');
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

export async function settleDeviceVisit(scope: ClientSessionScope) {
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, { action: string; settled?: boolean; deviceInbox?: boolean; autoEnroll?: boolean }>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 95000 }
  );
  const { data } = await call({ action: 'visit', householdId: scope.householdId, memberId: scope.memberId });
  checkDeviceSession(scope);
  if (data?.action !== 'visit') throw new Error('DEVICE_VISIT_INCOMPLETE');
  if (data.deviceInbox === true) return { mode: 'inbox' } as const;
  // 정기지출 처리 결과와 기기 연결 허용 여부는 독립적입니다.
  if (data.autoEnroll === true && typeof data.settled === 'boolean') {
    return { mode: 'enroll', settled: data.settled } as const;
  }
  if (data.settled !== true) throw new Error('DEVICE_VISIT_INCOMPLETE');
  return { mode: 'session', settled: true } as const;
}

function validTransactionId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(id);
}

export async function readDeviceInbox(scope: ClientSessionScope, quickEdit: boolean) {
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, { action: string; rows: InboxRow[]; quickEditIds?: string[] }>(
    getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 15000 }
  );
  const { data } = await call({
    action: 'inbox', householdId: scope.householdId, memberId: scope.memberId, ...(quickEdit ? { quickEdit } : {}),
  });
  checkDeviceSession(scope);
  const ids = data?.quickEditIds === undefined ? [] : data.quickEditIds;
  if (data?.action !== 'inbox' || !Array.isArray(data.rows) || data.rows.length > 10
    || data.rows.some(row => typeof row?.messageId !== 'string' || !/^[a-f0-9]{64}$/.test(row.messageId) || !row.packet)
    || new Set(data.rows.map(row => row.messageId)).size !== data.rows.length
    || !Array.isArray(ids) || ids.length > 100 || !ids.every(validTransactionId)
    || new Set(ids).size !== ids.length) throw new Error('DEVICE_INBOX_INVALID');
  return { rows: data.rows, quickEditIds: quickEdit ? ids : [] };
}

async function commitInbox(scope: ClientSessionScope, action: 'apply' | 'settle',
  fields?: { messageId: string; body: string } | { notificationsOnly: true }) {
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
  if (data.applied && validTransactionId(data.transactionId)) {
    return data.transactionId;
  }
}

export async function settleDeviceInbox(scope: ClientSessionScope, notificationsOnly = false) {
  const data = await commitInbox(scope, 'settle', notificationsOnly ? { notificationsOnly: true } : undefined);
  if (typeof data.settled !== 'boolean') throw new Error('DEVICE_VISIT_INCOMPLETE');
  return data.settled;
}

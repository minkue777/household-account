import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { firebaseConfig } from '@/platform/firebase/firebasePublicConfig';
import {
  authorizeDeviceRead, checkDeviceSession, confirmInboxPreparation, requestInboxChallenge,
} from '@/platform/functions-api/devicePrivacy';
import { readRecoveryChallenge } from '@/platform/read-model/firestoreReadModel';
import { markRecovery, recoveryEnabled } from './recoveryMarker';
import {
  importRecoveryKey, openLocalFields, readRecoveryKey, removeRecoveryKey, savedDuringCurrentPage, saveRecoveryKey,
} from './householdRecovery';

export function getRecoverySession(householdId: string, memberId: string) {
  const scope = getClientSessionScope();
  if (!scope || scope.householdId !== householdId || scope.memberId !== memberId) throw new Error('DEVICE_SESSION_CHANGED');
  checkDeviceSession(scope);
  return scope;
}

export function keyScope(scope: ClientSessionScope) {
  checkDeviceSession(scope);
  const { householdId, memberId, principalUid } = scope;
  return { projectId: firebaseConfig.projectId, householdId, memberId, principalUid };
}

export async function hasRecoveryKey(scope: ClientSessionScope) {
  return !!await readRecoveryKey(keyScope(scope));
}

async function challenge(scope: ClientSessionScope, key: CryptoKey) {
  await authorizeDeviceRead(scope);
  const item = await readRecoveryChallenge(scope.householdId);
  checkDeviceSession(scope);
  const result = await openLocalFields(key, scope.householdId, [item]);
  checkDeviceSession(scope);
  if (!Array.isArray(result.items[0]?.categories)) throw new Error('RECOVERY_CHALLENGE_INVALID');
}

// 일반 조회의 서버 복호화 경로와 분리합니다. 자동 연결이나 상태 갱신도 하지 않습니다.
export async function checkStoredConnection(scope: ClientSessionScope) {
  const owner = keyScope(scope);
  const key = await readRecoveryKey(owner);
  checkDeviceSession(scope);
  if (!key) return 'missing';
  if (savedDuringCurrentPage(owner)) return 'new';
  await challenge(scope, key);
  return 'verified';
}

export async function registerRecovery(
  scope: ClientSessionScope, envelope: string, code: string, current: () => boolean,
) {
  const key = await importRecoveryKey(keyScope(scope), envelope, code);
  await installRecoveryKey(scope, key, current);
}

export async function installRecoveryKey(scope: ClientSessionScope, key: CryptoKey, current: () => boolean) {
  const owner = keyScope(scope);
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  await challenge(scope, key);
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  await saveRecoveryKey(owner, key, current);
  // 메모리의 키와 별도로 기기를 다시 열었을 때 읽을 키를 검증합니다.
  await verifyRecovery(scope);
}

export async function verifyRecovery(scope: ClientSessionScope) {
  const key = await readRecoveryKey(keyScope(scope));
  if (!key) throw new Error('RECOVERY_KEY_MISSING');
  await challenge(scope, key);
  await markRecovery(scope, true);
}

export async function forgetRecovery(scope: ClientSessionScope) {
  await removeRecoveryKey(keyScope(scope));
  await markRecovery(scope, false);
}

export async function activeRecoveryKey(scope: ClientSessionScope) {
  if (!await recoveryEnabled(scope)) return;
  const key = await readRecoveryKey(keyScope(scope));
  if (!key) throw new Error('RECOVERY_KEY_MISSING');
  checkDeviceSession(scope);
  return key;
}

async function openInboxChallenge(scope: ClientSessionScope, action: 'probe' | 'prepare', current: () => boolean) {
  const key = await activeRecoveryKey(scope);
  if (!key) throw new Error('RECOVERY_KEY_MISSING');
  const { createInboxReceiver } = await import('./deviceInbox');
  const receiver = await createInboxReceiver(key, scope.householdId);
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  const { messageId, packet } = await requestInboxChallenge(scope, action, receiver.publicKey);
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  const text = await receiver.open(messageId, packet);
  checkDeviceSession(scope);
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  return { messageId, text };
}

/** 실제 알림과 등록 상태는 건드리지 않고, 새 공개키로 봉인한 확인 문구만 검증합니다. */
export async function probeRecoveryInbox(scope: ClientSessionScope, current: () => boolean): Promise<void> {
  const { messageId, text } = await openInboxChallenge(scope, 'probe', current);
  if (text !== JSON.stringify(['device-check-v1', scope.householdId, messageId])) throw new Error('DEVICE_PROBE_INVALID');
}

export async function prepareRecoveryInbox(scope: ClientSessionScope, current: () => boolean): Promise<void> {
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  await verifyRecovery(scope);
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  const { messageId, text } = await openInboxChallenge(scope, 'prepare', current);
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new Error('DEVICE_PREPARE_INVALID'); }
  if (!Array.isArray(body) || body.length !== 4 || body[0] !== 'device-prepare-v1' ||
    body[1] !== scope.householdId || body[2] !== messageId ||
    typeof body[3] !== 'string' || !/^[a-f0-9]{64}$/.test(body[3])) throw new Error('DEVICE_PREPARE_INVALID');
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  await confirmInboxPreparation(scope, messageId, body[3]);
}

export async function readLocalFields(scope: ClientSessionScope, items: Parameters<typeof openLocalFields>[2]) {
  const key = await activeRecoveryKey(scope);
  if (!key) throw new Error('RECOVERY_KEY_MISSING');
  await authorizeDeviceRead(scope);
  const opened = await openLocalFields(key, scope.householdId, items);
  checkDeviceSession(scope);
  return opened;
}

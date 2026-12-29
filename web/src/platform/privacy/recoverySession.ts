import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { firebaseConfig } from '@/platform/firebase/firebasePublicConfig';
import {
  authorizeDeviceRead, checkDeviceSession, confirmInboxPreparation, requestInboxChallenge,
} from '@/platform/functions-api/devicePrivacy';
import { readRecoveryChallenge } from '@/platform/read-model/firestoreReadModel';
import { markRecovery, recoveryStatus } from './recoveryMarker';
import { openLocalFields, readRecoveryKey, saveRecoveryKey } from './householdRecovery';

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
  await markRecovery(scope);
}

export async function activeRecoveryKey(scope: ClientSessionScope, mode: 'read' | 'verify' = 'read') {
  const status = await recoveryStatus(scope);
  if (status === 'removed') return;
  const key = await readRecoveryKey(keyScope(scope));
  if (!key && status === 'absent') return;
  if (!key) throw new Error('RECOVERY_KEY_MISSING');
  checkDeviceSession(scope);
  // 연결 표시만 사라진 경우에도 전환 후에는 서버에서 다시 발급받을 수 없습니다.
  if (status === 'absent' || mode === 'verify') {
    await challenge(scope, key);
    if (await recoveryStatus(scope) === 'removed') return;
    checkDeviceSession(scope);
    if (status === 'absent') await markRecovery(scope);
  }
  return key;
}

export async function prepareRecoveryInbox(scope: ClientSessionScope, current: () => boolean): Promise<void> {
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  // 저장된 키로 카테고리를 확인하고, 같은 키로 일회성 증명을 열어 수신도 검증합니다.
  const key = await activeRecoveryKey(scope, 'verify');
  if (!key) throw new Error('RECOVERY_KEY_MISSING');
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  const { createInboxReceiver } = await import('./deviceInbox');
  const receiver = await createInboxReceiver(key, scope.householdId);
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  const { messageId, packet } = await requestInboxChallenge(scope, receiver.publicKey);
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  const text = await receiver.open(messageId, packet);
  checkDeviceSession(scope);
  if (!current()) throw new Error('DEVICE_SESSION_CHANGED');
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new Error('DEVICE_PREPARE_INVALID'); }
  if (!Array.isArray(body) || body.length !== 4 || body[0] !== 'device-prepare-v1' ||
    body[1] !== scope.householdId || body[2] !== messageId ||
    typeof body[3] !== 'string' || !/^[a-f0-9]{64}$/.test(body[3])) throw new Error('DEVICE_PREPARE_INVALID');
  if (await recoveryStatus(scope) !== 'enabled' || !current()) throw new Error('DEVICE_SESSION_CHANGED');
  await confirmInboxPreparation(scope, messageId, body[3]);
}

type LocalItems = Parameters<typeof openLocalFields>[2];

// 일반 조회끼리만 진행 중인 확인을 공유합니다. 등록·재검증의 challenge는 각각 서버에 확인합니다.
const authorizing = new WeakMap<ClientSessionScope, Promise<void>>();

export async function prepareLocalFieldRead(scope: ClientSessionScope) {
  checkDeviceSession(scope);
  let approval = authorizing.get(scope);
  if (!approval) {
    approval = authorizeDeviceRead(scope).finally(() => authorizing.delete(scope));
    authorizing.set(scope, approval);
  }
  const [key] = await Promise.all([activeRecoveryKey(scope), approval]);
  if (!key) throw new Error('RECOVERY_KEY_MISSING');
  checkDeviceSession(scope);
  // 한 번의 조회에서 나뉜 묶음만 같은 키를 씁니다. 다음 조회·실시간 변경에는 보관하지 않습니다.
  return async (items: LocalItems) => {
    if (await recoveryStatus(scope) !== 'enabled') throw new Error('RECOVERY_KEY_MISSING');
    checkDeviceSession(scope);
    const opened = await openLocalFields(key, scope.householdId, items);
    checkDeviceSession(scope);
    return opened;
  };
}

export async function readLocalFields(scope: ClientSessionScope, items: LocalItems) {
  const read = await prepareLocalFieldRead(scope);
  return read(items);
}

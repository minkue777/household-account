import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { firebaseConfig } from '@/platform/firebase/firebasePublicConfig';
import { authorizeDeviceRead, checkDeviceSession } from '@/platform/functions-api/devicePrivacy';
import { readRecoveryChallenge } from '@/platform/read-model/firestoreReadModel';
import { markRecovery } from './recoveryMarker';
import {
  importRecoveryKey, openLocalFields, readRecoveryKey, removeRecoveryKey, saveRecoveryKey,
} from './householdRecovery';

export function getRecoverySession(householdId: string, memberId: string) {
  const scope = getClientSessionScope();
  if (!scope || scope.householdId !== householdId || scope.memberId !== memberId) throw new Error('DEVICE_SESSION_CHANGED');
  checkDeviceSession(scope);
  return scope;
}

function keyScope(scope: ClientSessionScope) {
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

export async function registerRecovery(
  scope: ClientSessionScope, envelope: string, code: string, current: () => boolean,
) {
  const owner = keyScope(scope);
  const key = await importRecoveryKey(owner, envelope, code);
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

export async function tryLocalFields(scope: ClientSessionScope, items: Parameters<typeof openLocalFields>[2]) {
  const key = await readRecoveryKey(keyScope(scope));
  if (!key) return;
  await authorizeDeviceRead(scope);
  const opened = await openLocalFields(key, scope.householdId, items);
  checkDeviceSession(scope);
  return opened;
}

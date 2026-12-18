import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { checkDeviceSession, requestDevicePair } from '@/platform/functions-api/devicePrivacy';
import { deviceBindings, preparingDevice } from './deviceBinding';
import { canInviteDevice, unwrapEnrollmentKey, wrapForInvitedDevice } from './householdRecovery';
import { activeRecoveryKey, hasRecoveryKey, installRecoveryKey, keyScope } from './recoverySession';

const codeFormat = /^[A-HJ-NP-Z2-9]{8}$/;

function check(scope: ClientSessionScope, signal: AbortSignal) {
  if (signal.aborted) throw new Error('DEVICE_PAIR_CANCELLED');
  checkDeviceSession(scope);
}

function wait(signal: AbortSignal, delay: number) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, delay);
    function cancel() {
      clearTimeout(timer);
      reject(new Error('DEVICE_PAIR_CANCELLED'));
    }
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
}

// 초대 코드는 두 기기의 요청을 연결하는 데만 쓰고, 가구 키는 수신 기기의 공개키로 감쌉니다.
export async function issueDeviceInvitation(
  scope: ClientSessionScope, signal: AbortSignal, onCode: (code: string, expiresAt: string) => void,
) {
  check(scope, signal);
  const issuer = await activeRecoveryKey(scope);
  if (!issuer || !canInviteDevice(issuer)) throw new Error('DEVICE_INVITE_UNAVAILABLE');
  check(scope, signal);
  const { code, expiresAt } = await requestDevicePair(scope, { step: 'issue' });
  if (typeof code !== 'string' || !codeFormat.test(code) || typeof expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(expiresAt))) throw new Error('DEVICE_PAIR_INVALID');
  let sent = false;
  try {
    check(scope, signal);
    onCode(code, expiresAt);
    for (let attempt = 0; Date.now() < Date.parse(expiresAt); attempt++) {
      await wait(signal, attempt < 10 ? 1800 : 4000);
      check(scope, signal);
      const { target } = await requestDevicePair(scope, { step: 'poll', code });
      if (target === null) continue;
      if (!target || typeof target !== 'object') throw new Error('DEVICE_PAIR_INVALID');
      const { principalUid, memberId, keyId, devicePublicKey } = target as Record<string, unknown>;
      if (typeof principalUid !== 'string' || !principalUid || typeof memberId !== 'string' || !memberId ||
          typeof keyId !== 'string' || typeof devicePublicKey !== 'string') throw new Error('DEVICE_PAIR_INVALID');
      check(scope, signal);
      const key = await activeRecoveryKey(scope);
      if (!key) throw new Error('RECOVERY_KEY_MISSING');
      const wrappedKey = await wrapForInvitedDevice(key, keyScope(scope), code,
        { principalUid, memberId, keyId, devicePublicKey });
      check(scope, signal);
      await requestDevicePair(scope, { step: 'send', code, keyId, wrappedKey });
      sent = true;
      return;
    }
    throw new Error('DEVICE_PAIR_EXPIRED');
  } finally {
    if (!sent) void requestDevicePair(scope, { step: 'cancel', code }).catch(() => {});
  }
}

export async function joinDeviceInvitation(scope: ClientSessionScope, input: string, signal: AbortSignal) {
  const code = input.trim().toUpperCase();
  check(scope, signal);
  if (!codeFormat.test(code) || await hasRecoveryKey(scope)) throw new Error('DEVICE_PAIR_INVALID');
  await preparingDevice(scope);
  check(scope, signal);
  const device = deviceBindings.get(scope);
  if (!device) throw new Error('DEVICE_SESSION_CHANGED');
  const current = () => !signal.aborted && deviceBindings.get(scope) === device;
  await requestDevicePair(scope, { step: 'claim', code, devicePublicKey: device.publicKey });
  const until = Date.now() + 300_000;
  while (Date.now() < until) {
    await wait(signal, 1800);
    check(scope, signal);
    const { wrappedKey } = await requestDevicePair(scope, { step: 'receive', code, keyId: device.keyId });
    if (wrappedKey === null) continue;
    if (typeof wrappedKey !== 'string' || wrappedKey.length !== 512) throw new Error('DEVICE_PAIR_INVALID');
    check(scope, signal);
    const key = await unwrapEnrollmentKey(keyScope(scope), device, wrappedKey, code);
    await installRecoveryKey(scope, key, current);
    return;
  }
  throw new Error('DEVICE_PAIR_EXPIRED');
}

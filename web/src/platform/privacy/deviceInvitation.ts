import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { checkDeviceSession, requestDevicePair, requestInvitation } from '@/platform/functions-api/devicePrivacy';
import { deviceBindings, preparingDevice } from './deviceBinding';
import { canInviteDevice, unwrapEnrollmentKey, wrapForInvitedDevice } from './householdRecovery';
import { activeRecoveryKey, hasRecoveryKey, installRecoveryKey, keyScope } from './recoverySession';

const codeFormat = /^[A-HJ-NP-Z2-9]{8}$/;

function check(scope: ClientSessionScope, signal: AbortSignal) {
  if (signal.aborted) throw new Error('DEVICE_PAIR_CANCELLED');
  checkDeviceSession(scope);
}

function wait(signal: AbortSignal, delay: number) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, delay);
    function cancel() {
      clearTimeout(timer);
      resolve();
    }
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
}

// 첫 방문자는 승인을 받은 다음에만 가입합니다. 일반 가구의 코드는 바로 가입할 수 있습니다.
export async function waitForInvitation(
  code: string, memberName: string, signal: AbortSignal, current: () => boolean, onPending: () => void,
) {
  if (!codeFormat.test(code)) throw new Error('초대 코드 8자리를 확인해 주세요.');
  for (let attempt = 0; current() && !signal.aborted; attempt++) {
    const result = await requestInvitation(code, memberName).catch(() => undefined);
    if (!current() || signal.aborted) break;
    if (!result) throw new Error('초대를 확인할 수 없습니다. 초대한 분에게 코드를 다시 요청해 주세요.');
    if (result.state === 'standard') return false;
    if (result.expires <= Date.now()) throw new Error('초대 코드가 만료되었습니다.');
    if (result.state === 'approved') return true;
    if (!attempt) onPending();
    await wait(signal, attempt < 10 ? 1800 : 4000);
  }
  return false;
}

// 가구 키는 가입 여부가 확인된 수신 기기의 공개키로만 감쌉니다.
export async function issueDeviceInvitation(
  scope: ClientSessionScope, signal: AbortSignal, onCode: (code: string, expiresAt: string) => void,
  onApproval: (applicant: { memberName: string; email?: string }) => Promise<boolean>,
) {
  check(scope, signal);
  const issuer = await activeRecoveryKey(scope);
  if (!issuer || !canInviteDevice(issuer)) throw new Error('DEVICE_INVITE_UNAVAILABLE');
  check(scope, signal);
  const { code, expiresAt } = await requestDevicePair(scope, { step: 'invite' });
  if (typeof code !== 'string' || !codeFormat.test(code) || typeof expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(expiresAt))) throw new Error('DEVICE_PAIR_INVALID');
  let completed = false;
  try {
    check(scope, signal);
    onCode(code, expiresAt);
    for (let attempt = 0; Date.now() < Date.parse(expiresAt); attempt++) {
      await wait(signal, attempt < 10 ? 1800 : 4000);
      check(scope, signal);
      const { target, applicant } = await requestDevicePair(scope, { step: 'poll', code });
      check(scope, signal);
      if (applicant) {
        const { principalUid, memberName, email } = applicant as Record<string, unknown>;
        if (target !== null || typeof principalUid !== 'string' || !principalUid ||
            typeof memberName !== 'string' || !memberName ||
            (email !== undefined && typeof email !== 'string')) throw new Error('DEVICE_PAIR_INVALID');
        const approved = await onApproval({ memberName, email });
        check(scope, signal);
        if (!approved) {
          await requestDevicePair(scope, { step: 'cancel', code });
          completed = true;
          return;
        }
        await requestDevicePair(scope, { step: 'approve', code, principalUid });
        continue;
      }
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
      completed = true;
      return;
    }
    throw new Error('DEVICE_PAIR_EXPIRED');
  } finally {
    if (!completed) void requestDevicePair(scope, { step: 'cancel', code }).catch(() => {});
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

import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import type { createSessionKey } from './deviceKeys';

// 키는 로그인 세션과 수명을 같이합니다. 다른 가구·다른 로그인에서는 재사용하지 않습니다.
export const deviceBindings = new WeakMap<ClientSessionScope, Awaited<ReturnType<typeof createSessionKey>>>();
const loading = new WeakMap<ClientSessionScope, Promise<void>>();

function newKey() {
  return import('./deviceFields').then(({ createSessionKey }) => createSessionKey());
}

export function warmDeviceKey(hint?: Pick<ClientSessionScope, 'principalUid' | 'householdId' | 'memberId'>) {
  if (!hint) return;
  const key = newKey();
  void key.catch(() => {}); // 인증이 끝난 뒤 해당 세션에서만 결과나 오류를 받습니다.
  return { ...hint, key };
}

export function prepareDevice(
  scope: ClientSessionScope, enabled: boolean | undefined, startup?: ReturnType<typeof warmDeviceKey>,
) {
  if (!enabled || scope.accessMode !== 'member' || getClientSessionScope() !== scope) {
    deviceBindings.delete(scope);
    loading.delete(scope);
    return;
  }
  if (loading.has(scope) || deviceBindings.has(scope)) return;
  const key = startup && startup.principalUid === scope.principalUid && startup.householdId === scope.householdId
    && startup.memberId === scope.memberId ? startup.key : newKey();
  const pending = key.then(device => {
    if (loading.get(scope) !== pending || getClientSessionScope() !== scope) return;
    deviceBindings.set(scope, device);
    loading.delete(scope);
  });
  loading.set(scope, pending);
  // 준비 실패는 이후 조회에도 전달합니다. 일반 복호화 요청으로 전환하지 않습니다.
  void pending.catch(() => {});
}

export function preparingDevice(scope: ClientSessionScope) { return loading.get(scope); }

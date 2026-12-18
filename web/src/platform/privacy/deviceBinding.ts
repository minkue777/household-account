import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';

// 로그아웃이나 가구 전환으로 새 세션이 생기면 직전 키를 사용하지 않습니다.
export const deviceBindings = new WeakMap<ClientSessionScope, { keyId: string; key: CryptoKey }>();
const loading = new WeakMap<ClientSessionScope, Promise<void>>();

export function prepareDevice(scope: ClientSessionScope, keyId: string | null | undefined) {
  if (keyId === undefined) {
    deviceBindings.delete(scope);
    loading.delete(scope);
    return;
  }
  if (!keyId || scope.accessMode !== 'member' || loading.has(scope) || deviceBindings.has(scope)) return;
  const pending = import('./deviceVault').then(async ({ readDeviceKey }) => {
    const key = await readDeviceKey({ ...scope, keyId });
    if (key && loading.get(scope) === pending && getClientSessionScope() === scope && !deviceBindings.has(scope)) {
      deviceBindings.set(scope, { keyId, key });
    }
  }).finally(() => { if (loading.get(scope) === pending) loading.delete(scope); });
  loading.set(scope, pending);
  void pending.catch(() => { /* 키 저장소 오류는 설정에서 재확인합니다. */ });
}

export function preparingDevice(scope: ClientSessionScope) { return loading.get(scope); }

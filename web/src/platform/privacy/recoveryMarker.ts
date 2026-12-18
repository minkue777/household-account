import type { ClientSessionScope } from '@/composition/clientSessionScope';

// 아직 등록하지 않은 사용자의 첫 화면에서는 복구 모듈과 IndexedDB를 열지 않습니다.
// 표시는 조회 최적화에만 사용하며 매번 실제 키와 서버 권한을 별도로 검사합니다.
const names = new WeakMap<ClientSessionScope, Promise<string>>();
function marker(scope: ClientSessionScope) {
  const prior = names.get(scope);
  if (prior) return prior;
  const value = new TextEncoder().encode(JSON.stringify([scope.principalUid, scope.householdId, scope.memberId]));
  const name = crypto.subtle.digest('SHA-256', value).then(hash =>
    'household-recovery-v1:' + btoa(String.fromCharCode(...Array.from(new Uint8Array(hash)))));
  names.set(scope, name);
  return name;
}

export async function recoveryEnabled(scope: ClientSessionScope) {
  if (typeof window === 'undefined') return false;
  try { return window.localStorage.getItem(await marker(scope)) === '1'; }
  catch { return false; }
}

export async function markRecovery(scope: ClientSessionScope, enabled: boolean) {
  const name = await marker(scope);
  if (enabled) window.localStorage.setItem(name, '1');
  else window.localStorage.removeItem(name);
}

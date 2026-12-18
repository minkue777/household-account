import type { ClientSessionScope } from '@/composition/clientSessionScope';

// 아직 등록하지 않은 사용자의 첫 화면에서는 복구 모듈과 IndexedDB를 열지 않습니다.
// 표시는 조회 최적화에만 사용하며 매번 실제 키와 서버 권한을 별도로 검사합니다.
const names = new WeakMap<ClientSessionScope, Promise<string>>();
const prefix = 'household-recovery-v1:';
export const RECOVERY_CHANGE_EVENT = 'household:recovery-changed';
function marker(scope: ClientSessionScope) {
  const prior = names.get(scope);
  if (prior) return prior;
  const value = new TextEncoder().encode(JSON.stringify([scope.principalUid, scope.householdId, scope.memberId]));
  const name = crypto.subtle.digest('SHA-256', value).then(hash =>
    prefix + btoa(String.fromCharCode(...Array.from(new Uint8Array(hash)))));
  names.set(scope, name);
  return name;
}

export async function recoveryStatus(scope: ClientSessionScope) {
  if (typeof window === 'undefined') return 'absent';
  // 저장소가 차단되거나 표시가 손상되면 등록 여부를 단정하지 않습니다.
  try {
    const value = window.localStorage.getItem(await marker(scope));
    if (value == null) return 'absent';
    if (value === '1') return 'enabled';
    // 이전 버전에서 연결을 해제한 기기는 다시 로그인해도 자동 발급하지 않습니다.
    if (value === 'removed') return 'removed';
  } catch { /* 저장소 오류의 상세 내용은 전달하지 않습니다. */ }
  throw new Error('RECOVERY_STORAGE_UNAVAILABLE');
}

export async function recoveryEnabled(scope: ClientSessionScope) {
  return await recoveryStatus(scope) === 'enabled';
}

// 다른 가구의 연결 상태나 준비 검사 시각은 현재 구독에 영향을 주지 않습니다.
export async function affectsRecovery(scope: ClientSessionScope, key: string | null) {
  if (key === null) return true;
  if (!key.startsWith(prefix) || key.endsWith(':checked')) return false;
  try { return key === await marker(scope); }
  catch { return true; } // 소유자를 확인할 수 없으면 구독에서 저장 상태를 다시 검사합니다.
}

export async function markRecovery(scope: ClientSessionScope) {
  const name = await marker(scope);
  if (window.localStorage.getItem(name) === '1') return;
  window.localStorage.setItem(name, '1');
  window.localStorage.removeItem(name + ':checked');
  window.dispatchEvent?.(new Event(RECOVERY_CHANGE_EVENT));
}

// 서버의 준비 증명은 7일간 유효합니다. 기기별로 만료 하루 전부터 다음 방문 때 갱신합니다.
export async function pendingReadinessCheck(scope: ClientSessionScope) {
  if (!await recoveryEnabled(scope)) return;
  const name = await marker(scope) + ':checked';
  const age = Date.now() - Number(window.localStorage.getItem(name));
  if (age >= 0 && age < 6 * 86400_000) return;
  return () => window.localStorage.setItem(name, String(Date.now()));
}

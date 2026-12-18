import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { getSeoulCalendarParts } from '@/lib/utils/date';
import type { ProtectedHomeMonth } from '@/platform/functions-api/householdQueryContract';
import { withinDeadline } from '@/platform/network/operationDeadline';
import { deviceBindings, preparingDevice } from '@/platform/privacy/deviceBinding';

// 경로를 고르는 힌트일 뿐입니다. 보호 여부와 읽기 권한은 요청마다 서버가 확인합니다.
const protection = new WeakMap<ClientSessionScope, boolean | Promise<boolean>>();
export function setHomeProtectionHint(scope: ClientSessionScope, hint: boolean | Promise<boolean>) {
  protection.set(scope, hint);
}

export function getMemberProtectionHint(scope: ClientSessionScope) {
  if (scope.accessMode !== 'member') return;
  // 등록된 기기는 서버가 미리 연 목록 대신 SDK의 암호문을 직접 읽습니다.
  if (deviceBindings.has(scope)) return false;
  const pending = preparingDevice(scope);
  if (pending) return pending.then(() => !deviceBindings.has(scope));
  const hint = protection.get(scope);
  // 보호 표시가 없는 구버전 캐시 때문에 가구 초기화 전체를 기다리지 않습니다.
  return hint instanceof Promise ? withinDeadline(hint, 350, 'HOME_HINT_TIMEOUT').catch(() => false) : hint;
}

type HomeRead = Promise<ProtectedHomeMonth | undefined>;
const pending = new WeakMap<ClientSessionScope, HomeRead>();

async function load(scope: ClientSessionScope, hint: true | Promise<boolean>) {
  if (hint !== true && !await hint) return;
  if (getClientSessionScope() !== scope) return;
  const { getHouseholdQueryClient } = await import('@/composition/webQueryRuntime');
  if (getClientSessionScope() !== scope) return;
  const { year, month } = getSeoulCalendarParts();
  const period = year + '-' + String(month).padStart(2, '0');
  const result = await getHouseholdQueryClient().execute(
    'ledger.get-home-month.v1', { month: period }, { householdId: scope.householdId }
  );
  if (getClientSessionScope() !== scope || result.kind === 'fallback') return;
  if (result.kind !== 'ready' || result.month !== period || !Array.isArray(result.transactions)
    || !Array.isArray(result.balances) || (result.catalog !== null && result.catalog?.householdId !== scope.householdId)
    || result.transactions.some(row => !row.id || row.data?.householdId !== scope.householdId
      || typeof row.data.accountingDate !== 'string' || !row.data.accountingDate.startsWith(period + '-')
      || !/^[a-f0-9]{64}$/.test(row.digest))) {
    throw new Error('INVALID_HOME_MONTH');
  }
  return result;
}

/** 첫 화면의 세 구독만 같은 결과를 나눠 씁니다. 다른 월·세션이나 이후 화면에는 전달하지 않습니다. */
export function readProtectedHome(scope: ClientSessionScope): HomeRead | undefined {
  if (scope.accessMode !== 'member') return;
  if (deviceBindings.has(scope)) return;
  const shared = pending.get(scope);
  if (shared) return shared;
  const hint = getMemberProtectionHint(scope);
  if (!hint) return;
  const request = load(scope, hint);
  pending.set(scope, request);
  const release = () => setTimeout(() => pending.delete(scope), 5000);
  void request.then(release, release);
  return request;
}

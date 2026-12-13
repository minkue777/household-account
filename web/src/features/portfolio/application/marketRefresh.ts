import { requireClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { portfolioCommands } from './portfolioCommands';

// 세션 객체는 로그인 또는 조회 권한 전환 때 교체됩니다. 같은 가구의 새 요청과 실패를 공유하지 않습니다.
const requests = new WeakMap<ClientSessionScope, Promise<void>>();

export function refreshAllMarketValues(): Promise<void> {
  const scope = requireClientSessionScope();
  const existing = requests.get(scope);
  if (existing) return existing;
  const pending = portfolioCommands.refreshMarketValues(scope.householdId, 'all')
    .then(() => undefined)
    .finally(() => { requests.delete(scope); });
  requests.set(scope, pending);
  return pending;
}

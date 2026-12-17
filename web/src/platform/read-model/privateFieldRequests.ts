import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { getHouseholdQueryClient } from '@/composition/webQueryRuntime';
import type { HouseholdQueryPayloads, HouseholdQueryResults } from '@/platform/functions-api/householdQueryContract';
import { isClientStartupInProgress } from '@/platform/performance/clientStartupDiagnostics';

type Items = HouseholdQueryPayloads['privacy.open-fields.v1']['items'];
type Result = HouseholdQueryResults['privacy.open-fields.v1'];
type Pending = {
  items: Items;
  bytes: number;
  current: () => boolean;
  resolve: (result: Result) => void;
  reject: (error: unknown) => void;
};

export const MAX_ITEMS = 100;
export const MAX_BYTES = 8_000_000;
const queues = new WeakMap<ClientSessionScope, Pending[]>();

function request(householdId: string, items: Items) {
  return getHouseholdQueryClient().execute('privacy.open-fields.v1', { items }, { householdId });
}

// 첫 요청은 즉시 보내고, 같은 세션에서 응답을 기다리는 동안 도착한 목록만 묶습니다.
// 대기열에 복호화 결과를 저장하지 않습니다.
async function drain(scope: ClientSessionScope, queue: Pending[]) {
  while (queue.length) {
    const group: Pending[] = [];
    const items: Items = [];
    let bytes = 0;
    while (queue.length) {
      const next = queue[0];
      if (!next.current()) {
        queue.shift();
        next.reject(new Error('SESSION_CHANGED'));
        continue;
      }
      if (items.length + next.items.length > MAX_ITEMS || bytes + next.bytes > MAX_BYTES) break;
      queue.shift();
      items.push(...next.items);
      bytes += next.bytes;
      group.push(next);
    }
    if (!group.length) break;
    try {
      const result = await request(scope.householdId, items);
      // 잘린 응답을 여러 호출에 부분 성공으로 돌려주지 않습니다.
      const complete = Array.isArray(result?.items) && result.items.length === items.length;
      let offset = 0;
      for (const part of group) {
        const end = offset + part.items.length;
        part.resolve({ items: complete ? result.items.slice(offset, end) : [] });
        offset = end;
      }
    } catch (error) {
      for (const part of group) part.reject(error);
    }
  }
  queues.delete(scope);
}

export function requestPrivateFields(scope: ClientSessionScope, items: Items, bytes: number, current: () => boolean) {
  const active = queues.get(scope);
  if (!active && !isClientStartupInProgress()) return request(scope.householdId, items);
  return new Promise<Result>((resolve, reject) => {
    const queue = active ?? [];
    queue.push({ items, bytes, current, resolve, reject });
    if (!active) {
      queues.set(scope, queue);
      void drain(scope, queue);
    }
  });
}

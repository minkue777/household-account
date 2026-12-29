import { getHouseholdQueryClient } from '@/composition/webQueryRuntime';
import type { HouseholdQueryPayloads } from '@/platform/functions-api/householdQueryContract';
import { deviceBindings, preparingDevice } from '@/platform/privacy/deviceBinding';
import { recoveryEnabled } from '@/platform/privacy/recoveryMarker';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import { isClientStartupInProgress } from '@/platform/performance/clientStartupDiagnostics';

type Items = HouseholdQueryPayloads['privacy.open-fields.v1']['items'];
type Result = { items: Array<Record<string, unknown>> };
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

export async function prepareHomeFieldRead(scope: ClientSessionScope) {
  if (scope.accessMode !== 'member' || (!deviceBindings.has(scope) && !preparingDevice(scope))) return;
  if (!await recoveryEnabled(scope)) return;
  const { prepareLocalFieldRead } = await import('@/platform/privacy/recoverySession');
  return prepareLocalFieldRead(scope);
}

async function request(scope: ClientSessionScope, items: Items, current?: () => boolean): Promise<Result> {
  const { householdId } = scope;
  const preparing = preparingDevice(scope);
  if ((preparing || deviceBindings.has(scope)) && await recoveryEnabled(scope)) {
    const { readLocalFields } = await import('@/platform/privacy/recoverySession');
    if (current && !current()) throw new Error('SESSION_CHANGED');
    return readLocalFields(scope, items);
  }
  if (preparing) {
    await preparing;
    if (getClientSessionScope() !== scope || !deviceBindings.has(scope)) throw new Error('SESSION_CHANGED');
  }
  const device = deviceBindings.get(scope);
  const client = getHouseholdQueryClient();
  if (!device) {
    const result = await client.execute('privacy.open-fields.v1', { items }, { householdId });
    if (!result?.items) throw new Error('PRIVATE_RESPONSE_INVALID');
    return result;
  }
  const { openDeviceFields } = await import('@/platform/privacy/deviceFields');
  if (current && !current()) throw new Error('SESSION_CHANGED');
  const check = () => {
    if (getClientSessionScope() !== scope || isClientSessionWriteBlocked(scope) ||
        scope.accessMode !== 'member' || deviceBindings.get(scope) !== device) throw new Error('SESSION_CHANGED');
  };
  check();
  const opened = await openDeviceFields(householdId, device, items, async salts => {
    check();
    const result = await client.execute('privacy.open-fields.v1',
      { items: salts, devicePublicKey: device.publicKey }, { householdId });
    check();
    return result.sealedKeys;
  });
  check();
  return opened;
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
      const result = await request(scope, items);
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
  // 100건을 채운 묶음은 다른 요청과 합쳐지지 않습니다. 상위의 3개 병렬 작업을 다시 직렬화하지 않습니다.
  if (items.length === MAX_ITEMS && (deviceBindings.has(scope) || preparingDevice(scope))) {
    return request(scope, items, current);
  }
  const active = queues.get(scope);
  if (!active && !isClientStartupInProgress()) return request(scope, items, current);
  return new Promise<Result>((resolve, reject) => {
    const queue = active ?? [];
    queue.push({ items, bytes, current, resolve, reject });
    if (!active) {
      queues.set(scope, queue);
      void drain(scope, queue);
    }
  });
}

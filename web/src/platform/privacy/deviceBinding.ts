import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { Platform } from '@/lib/utils/platform';
import type { createSessionKey } from './deviceKeys';

type SessionKey = Awaited<ReturnType<typeof createSessionKey>>;

// 키는 로그인 세션과 수명을 같이합니다. 다른 가구·다른 로그인에서는 재사용하지 않습니다.
export const deviceBindings = new WeakMap<ClientSessionScope, SessionKey>();
const loading = new WeakMap<ClientSessionScope, Promise<void>>();

async function generateInWorker() {
  const worker = new Worker(new URL('./sessionKey.worker.ts', import.meta.url));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<SessionKey>((resolve, reject) => {
      timer = setTimeout(reject, 5000);
      worker.onerror = worker.onmessageerror = () => reject();
      worker.onmessage = ({ data }: MessageEvent<SessionKey | null>) => {
        if (data?.key?.type !== 'private' || data.key.extractable !== false ||
            data.key.usages?.length !== 1 || data.key.usages[0] !== 'unwrapKey') {
          reject();
          return;
        }
        resolve(data);
      };
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}

function newKey() {
  const fields = import('./deviceFields');
  const local = () => fields.then(({ createSessionKey }) => createSessionKey());
  // iOS에서 키 생성이 화면 처리를 막지 않도록 합니다. 워커를 쓸 수 없어도 같은 방식으로 새 키를 만듭니다.
  if (typeof Worker === 'undefined' || !Platform.isIOS()) return local();
  void fields.catch(() => {}); // 첫 복호화에 필요한 모듈은 워커와 동시에 받습니다.
  return generateInWorker().catch(local);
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

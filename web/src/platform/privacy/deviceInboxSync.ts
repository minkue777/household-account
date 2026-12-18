import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { getTodayLocalDate } from '@/lib/utils/date';
import { applyDeviceCapture, checkDeviceSession, readDeviceInbox, settleDeviceInbox } from '@/platform/functions-api/devicePrivacy';
import { db, doc, onDocumentSnapshot } from '@/platform/read-model/firestoreReadModel';
import { notifyExpenseStatisticsMutation } from '@/platform/reporting/expenseStatisticsInvalidation';
import { createInboxReceiver } from './deviceInbox';
import { RECOVERY_CHANGE_EVENT } from './recoveryMarker';
import { activeRecoveryKey } from './recoverySession';

export type DeviceInboxIssue = 'missing' | 'unsupported' | 'retry';
const settled = new WeakMap<ClientSessionScope, string>();
const delays = [5000, 30000, 120000];

// 신호에는 결제 데이터가 없습니다. 최초 구독과 화면 복귀 때는 신호 유무와 무관하게
// 서버에 남은 봉투를 오래된 순서로 가져오며, 다른 기기가 처리한 건도 소비된 것으로 봅니다.
export function startDeviceInboxSync(
  scope: ClientSessionScope, report: (issue?: DeviceInboxIssue) => void, onNewExpenses: (ids: string[]) => void,
) {
  let generation = 0;
  let active = false;
  let running = false;
  let pending = false;
  let retries = 0;
  let timer: number;
  let settling: number | undefined;
  let settlementRetries = 0;
  let settlementTimer: number;
  let unsubscribe: (() => void) | undefined;

  function current(id: number) {
    if (!active || generation !== id) return false;
    try { checkDeviceSession(scope); return true; } catch { return false; }
  }

  async function drain(id: number) {
    const key = await activeRecoveryKey(scope);
    if (!current(id)) return;
    if (!key) throw new Error('RECOVERY_KEY_MISSING');
    let receiver: Awaited<ReturnType<typeof createInboxReceiver>> | undefined;
    const seen = new Set<string>();
    const edits: string[] = [];
    let changed = false;
    try {
      for (;;) {
        const rows = await readDeviceInbox(scope);
        if (!current(id)) return;
        if (rows.length && seen.size >= 100) throw new Error('DEVICE_INBOX_BACKLOG');
        for (const { messageId, packet } of rows) {
          if (seen.has(messageId)) throw new Error('DEVICE_INBOX_REPEATED');
          seen.add(messageId);
          receiver ??= await createInboxReceiver(key, scope.householdId);
          if (!current(id)) return;
          const body = await receiver.open(messageId, packet);
          if (!current(id)) return;
          const transactionId = await applyDeviceCapture(scope, messageId, body);
          if (!current(id)) return;
          changed = true;
          if (transactionId) edits.push(transactionId);
        }
        if (rows.length < 10) break;
      }
    } finally {
      // 월별 목록과 지역화폐 잔액은 실시간 구독이 반영합니다. 검색·통계만 묶어서 무효화합니다.
      if (changed && current(id)) {
        notifyExpenseStatisticsMutation(scope, scope.householdId);
        if (edits.length) onNewExpenses(edits);
      }
    }
  }

  // 장기간 미접속분은 여러 번에 나눠 마감합니다. 그동안 새 결제 신호는 별도로 처리합니다.
  async function settle(id: number) {
    const day = getTodayLocalDate();
    if (!current(id) || settling === id || settled.get(scope) === day) return;
    settling = id;
    window.clearTimeout(settlementTimer);
    try {
      for (let page = 0; page < 10; page++) {
        const done = await settleDeviceInbox(scope);
        if (!current(id)) return;
        if (done) {
          settled.set(scope, day);
          if (settlementRetries && !retries && unsubscribe) report();
          settlementRetries = 0;
          return;
        }
      }
    } catch {
      if (!current(id)) return;
      report('retry');
    } finally {
      if (settling === id) settling = undefined;
    }
    if (settlementRetries < delays.length) {
      settlementTimer = window.setTimeout(() => void settle(id), delays[settlementRetries++]);
    } else report('retry');
  }

  async function refresh() {
    const id = generation;
    if (!current(id)) return;
    window.clearTimeout(timer);
    if (running) { pending = true; return; }
    running = true;
    try {
      if (!unsubscribe) watch(id);
      await drain(id);
      if (current(id) && unsubscribe) { retries = 0; report(); }
      void settle(id);
    } catch (error) {
      if (!current(id)) return;
      const code = error instanceof Error ? error.message : '';
      if (code === 'RECOVERY_KEY_MISSING') report('missing');
      else if (code === 'DEVICE_INBOX_UNSUPPORTED') report('unsupported');
      else retry();
    } finally {
      running = false;
      if (pending) { pending = false; void refresh(); }
    }
  }

  function retry() {
    report('retry');
    window.clearTimeout(timer);
    if (retries < delays.length) timer = window.setTimeout(refresh, delays[retries++]);
  }

  function watch(id: number) {
    let previous: string | undefined;
    const signal = doc(db, 'households', scope.householdId, 'deviceSignals', 'captures');
    unsubscribe = onDocumentSnapshot(signal, { includeMetadataChanges: true }, snapshot => {
      if (!current(id) || snapshot.metadata.fromCache) return;
      const stamp = snapshot.data()?.changedAt;
      const version = stamp ? String(stamp.seconds) + '/' + String(stamp.nanoseconds) : 'empty';
      if (previous === version) return;
      previous = version;
      void refresh();
    }, () => {
      if (!current(id)) return;
      unsubscribe = undefined;
      retry();
    }, true);
  }

  function onStorage(event: StorageEvent) {
    if (event.key == null || event.key.startsWith('household-recovery-v1:')) restart();
  }
  function restart() { pause(); resume(); }
  function resume() {
    retries = 0;
    settlementRetries = 0;
    if (active) { void refresh(); return; }
    active = true;
    window.addEventListener(RECOVERY_CHANGE_EVENT, restart);
    window.addEventListener('storage', onStorage);
    // 첫 서버 스냅샷과 별도의 목록 요청이 중복되지 않게 하되, 구독 지연이 처리를 막지 않게 합니다.
    timer = window.setTimeout(refresh, 1200);
    try { watch(generation); } catch { void refresh(); }
  }
  function pause() {
    generation++;
    active = pending = false;
    window.clearTimeout(timer);
    window.clearTimeout(settlementTimer);
    unsubscribe?.();
    unsubscribe = undefined;
    window.removeEventListener(RECOVERY_CHANGE_EVENT, restart);
    window.removeEventListener('storage', onStorage);
  }
  return { pause, resume };
}

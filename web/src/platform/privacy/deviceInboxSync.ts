import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { AndroidBridge } from '@/lib/bridges/androidBridge';
import { getTodayLocalDate } from '@/lib/utils/date';
import { applyDeviceCapture, checkDeviceSession, readDeviceInbox, settleDeviceInbox } from '@/platform/functions-api/devicePrivacy';
import { db, doc, onDocumentSnapshot } from '@/platform/read-model/firestoreReadModel';
import { notifyExpenseStatisticsMutation } from '@/platform/reporting/expenseStatisticsInvalidation';
import { invalidateAssetStatisticsCache } from '@/platform/reporting/assetStatisticsQueryCache';
import { createInboxReceiver } from './deviceInbox';
import { affectsRecovery, RECOVERY_CHANGE_EVENT } from './recoveryMarker';
import { activeRecoveryKey } from './recoverySession';

type ReceiptIssue = 'missing' | 'unsupported' | 'retry';
export type DeviceInboxIssue = ReceiptIssue | 'settlement';
const settled = new WeakMap<ClientSessionScope, { day: string; revision?: string; retry?: string }>();
const delays = [5000, 30000, 120000];

function timestampId(stamp?: { seconds: number; nanoseconds: number }) {
  return stamp ? stamp.seconds + '/' + stamp.nanoseconds : undefined;
}

// 신호에는 결제 데이터가 없습니다. 최초 구독과 화면 복귀 때는 신호 유무와 무관하게
// 서버에 남은 봉투를 오래된 순서로 가져오며, 다른 기기가 처리한 건도 소비된 것으로 봅니다.
export function startDeviceInboxSync(
  scope: ClientSessionScope, report: (issue?: DeviceInboxIssue) => void, onNewExpenses: (ids: string[]) => void,
) {
  let generation = 0;
  let active = false;
  let deviceReady = false;
  let running = false;
  let pending = false;
  let retries = 0;
  let timer: number;
  let settling: number | undefined;
  let settlementRetries = 0;
  let settlementTimer: number;
  let unsubscribe: (() => void) | undefined;
  let inboxIssue: ReceiptIssue | undefined;
  let settlementFailed = false;
  let signalVersion: string | undefined;
  let settlementRevision = settled.get(scope)?.revision;
  let notificationRetry = settled.get(scope)?.retry;
  let syncedVersion: string | undefined;
  let offered: string[] = [];

  // 접속을 재개하거나 처리 결과가 뒤늦게 와도 같은 편집창을 다시 열지 않습니다.
  function offerEdits(ids: string[]) {
    const fresh = Array.from(new Set(ids)).filter(id => !offered.includes(id));
    if (!fresh.length) return false;
    offered = [...offered, ...fresh].slice(-100);
    onNewExpenses(fresh);
    return true;
  }

  // 수신과 정산은 동시에 끝날 수 있습니다. 수신 문제를 먼저 알리고 각 작업이 성공해야 해당 안내를 지웁니다.
  function reportStatus() {
    if (inboxIssue) report(inboxIssue);
    else if (settlementFailed) report('settlement');
    else report();
  }

  function current(id: number) {
    if (!active || generation !== id) return false;
    try { checkDeviceSession(scope); return true; } catch { return false; }
  }

  async function drain(id: number) {
    const key = await activeRecoveryKey(scope);
    if (!current(id)) return;
    if (!key) throw new Error('RECOVERY_KEY_MISSING');
    deviceReady = true;
    let receiver: Awaited<ReturnType<typeof createInboxReceiver>> | undefined;
    const seen = new Set<string>();
    const edits: string[] = [];
    // 최초 구독은 기준점입니다. 이후 가족이 등록한 승인도 봉투 없이 원장에 반영될 수 있습니다.
    const version = signalVersion;
    let changed = syncedVersion !== undefined && syncedVersion !== version;
    try {
      for (;;) {
        const { rows, quickEditIds } = await readDeviceInbox(scope, AndroidBridge.isAvailable());
        if (!current(id)) return;
        if (quickEditIds.length && offerEdits(quickEditIds)) changed = true;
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
      // 월별 목록은 실시간 구독이 반영합니다. 검색·통계만 묶어서 무효화합니다.
      if (current(id)) {
        syncedVersion = version;
        if (changed) notifyExpenseStatisticsMutation(scope, scope.householdId);
        if (edits.length) offerEdits(edits);
      }
    }
  }

  // 장기간 미접속분은 여러 번에 나눠 마감합니다. 그동안 새 결제 신호는 별도로 처리합니다.
  async function settle(id: number) {
    if (!current(id) || !deviceReady || settling === id) return;
    const day = getTodayLocalDate();
    const previous = settled.get(scope);
    const revision = settlementRevision;
    const retry = notificationRetry;
    const notificationsOnly = previous?.day === day && previous.revision === revision;
    if (notificationsOnly && (!retry || previous.retry === retry)) return;
    settling = id;
    window.clearTimeout(settlementTimer);
    let done = false;
    try {
      for (let page = 0; page < 10; page++) {
        done = await settleDeviceInbox(scope, notificationsOnly);
        if (!current(id)) return;
        if (done) break;
      }
    } catch {
      if (!current(id)) return;
      settlementFailed = true;
    } finally {
      if (settling === id) settling = undefined;
    }
    if (done) {
      settled.set(scope, { day, revision, retry });
      if (!notificationsOnly) invalidateAssetStatisticsCache();
      settlementRetries = 0;
      if (settlementFailed) {
        settlementFailed = false;
        reportStatus();
      }
    }
    // 처리 도중 넘어간 자정과 새 마감·공시·알림 신호를 최신 상태로 한 번 더 확인합니다.
    if (day !== getTodayLocalDate() || revision !== settlementRevision || (notificationRetry && retry !== notificationRetry)) {
      settlementRetries = 0;
      return void settle(id);
    }
    if (done) return;
    if (settlementRetries < delays.length) {
      settlementTimer = window.setTimeout(() => void settle(id), delays[settlementRetries++]);
    } else settlementFailed = true;
    if (settlementFailed) reportStatus();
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
      if (current(id) && unsubscribe) {
        retries = 0;
        inboxIssue = undefined;
        reportStatus();
      }
    } catch (error) {
      if (!current(id)) return;
      const code = error instanceof Error ? error.message : '';
      if (code === 'RECOVERY_KEY_MISSING') inboxIssue = 'missing';
      else if (code === 'DEVICE_INBOX_UNSUPPORTED') inboxIssue = 'unsupported';
      else return retry();
      deviceReady = false;
      reportStatus();
    } finally {
      running = false;
      // 결제 봉투 하나가 실패해도 연결된 기기의 별도 정산은 계속합니다.
      if (!settlementRetries) void settle(id);
      if (pending) { pending = false; void refresh(); }
    }
  }

  function retry() {
    inboxIssue = 'retry';
    reportStatus();
    window.clearTimeout(timer);
    if (retries < delays.length) timer = window.setTimeout(refresh, delays[retries++]);
  }

  function watch(id: number) {
    let initial = true;
    const signal = doc(db, 'households', scope.householdId, 'deviceSignals', 'captures');
    unsubscribe = onDocumentSnapshot(signal, { includeMetadataChanges: true }, snapshot => {
      if (!current(id) || snapshot.metadata.fromCache) return;
      const data = snapshot.data();
      const version = timestampId(data?.changedAt) ?? 'empty';
      const revision = timestampId(data?.settlementRevision);
      const retry = typeof data?.notificationRetry === 'string' ? data.notificationRetry : undefined;
      const readInbox = initial || signalVersion !== version;
      if (revision !== settlementRevision || retry !== notificationRetry) settlementRetries = 0;
      else if (!readInbox) return;
      initial = false;
      settlementRevision = revision;
      notificationRetry = retry;
      signalVersion = version;
      if (readInbox) void refresh();
      else if (!running) void settle(id);
    }, () => {
      if (!current(id)) return;
      unsubscribe = undefined;
      retry();
    }, true);
  }

  async function onStorage(event: StorageEvent) {
    const id = generation;
    if (await affectsRecovery(scope, event.key) && current(id)) restart();
  }
  function restart() { pause(); resume(); }
  function resume(manualRetry = false) {
    retries = 0;
    settlementRetries = 0;
    if (active) {
      if (manualRetry && settlementFailed && !inboxIssue) void settle(generation);
      else void refresh();
      return;
    }
    active = true;
    window.addEventListener(RECOVERY_CHANGE_EVENT, restart);
    window.addEventListener('storage', onStorage);
    // 첫 서버 스냅샷과 별도의 목록 요청이 중복되지 않게 하되, 구독 지연이 처리를 막지 않게 합니다.
    timer = window.setTimeout(refresh, 1200);
    try { watch(generation); } catch { void refresh(); }
  }
  function pause() {
    generation++;
    active = pending = deviceReady = false;
    window.clearTimeout(timer);
    window.clearTimeout(settlementTimer);
    unsubscribe?.();
    unsubscribe = undefined;
    window.removeEventListener(RECOVERY_CHANGE_EVENT, restart);
    window.removeEventListener('storage', onStorage);
  }
  return { pause, resume };
}

import {
  clearClientSessionScope, requireClientSessionScope, setClientSessionScope, setClientSessionWriteBlocked,
} from '@/composition/clientSessionScope';
import { startDeviceVisits } from '@/platform/privacy/deviceSession';
import { RECOVERY_CHANGE_EVENT } from '@/platform/privacy/recoveryMarker';
import { getExpenseStatisticsRevision } from '@/platform/reporting/expenseStatisticsInvalidation';
import { subscribeAssetStatisticsInvalidation } from '@/platform/reporting/assetStatisticsQueryCache';
import { ANDROID_NATIVE_RESUME_EVENT } from '@/platform/android-host/androidLifecycleEvents';

const mockCall = jest.fn();
const mockAndroid = jest.fn();
const mockKey = jest.fn();
const mockOpen = jest.fn();
const mockReceiver = jest.fn();
const mockSubscribe = jest.fn();
const mockUnsubscribe = jest.fn();
const mockOperation = jest.fn();
const mockEnroll = jest.fn();
const mockReadiness = jest.fn();
const mockPrepare = jest.fn();
jest.mock('@/platform/privacy/automaticRecovery', () => ({
  ensureAutomaticRecovery: (...args: unknown[]) => mockEnroll(...args),
}));
jest.mock('@/platform/privacy/recoveryMarker', () => ({
  ...jest.requireActual('@/platform/privacy/recoveryMarker'),
  pendingReadinessCheck: (...args: unknown[]) => mockReadiness(...args),
}));
jest.mock('firebase/functions', () => ({ httpsCallable: () => mockCall }));
jest.mock('@/lib/bridges/androidBridge', () => ({ AndroidBridge: { isAvailable: () => mockAndroid() } }));
jest.mock('@/platform/functions-api/fidSafeFirebaseFunctions', () => ({ getFidSafeFirebaseFunctions: () => ({}) }));
jest.mock('@/platform/privacy/recoverySession', () => ({
  activeRecoveryKey: () => mockKey(),
  prepareRecoveryInbox: (...args: unknown[]) => mockPrepare(...args),
}));
jest.mock('@/platform/privacy/deviceInbox', () => ({ createInboxReceiver: (...args: unknown[]) => mockReceiver(...args) }));
jest.mock('@/platform/privacy/deviceOperation', () => ({
  withDeviceOperation: (...args: unknown[]) => mockOperation(...args),
}));
jest.mock('@/platform/read-model/firestoreReadModel', () => ({
  db: {}, doc: (_db: unknown, ...path: string[]) => path.join('/'),
  onDocumentSnapshot: (...args: unknown[]) => mockSubscribe(...args),
}));

const identity = { householdId: 'home', memberId: 'me' };
const session = { ...identity, principalUid: 'user', accessMode: 'member' as const, sessionGeneration: 1 };
const issue = jest.fn();
const edits = jest.fn();
const row = (n: number) => ({ messageId: n.toString(16).padStart(64, '0'), packet: { ephemeral: 'a', iv: 'b', ciphertext: 'c' } });
const response = (rows: ReturnType<typeof row>[], quickEditIds?: unknown) => ({ data: { action: 'inbox', rows, quickEditIds } });
const actions = (name: string) => mockCall.mock.calls.map(([request]) => request).filter(data => data.action === name);
const flush = () => jest.advanceTimersByTimeAsync(0);
let visits: ReturnType<typeof startDeviceVisits>;
function signal(seconds: number, fromCache = false, notificationRetry?: string, revision?: number) {
  mockSubscribe.mock.calls.at(-1)![2]({ metadata: { fromCache }, data: () => ({
    changedAt: { seconds, nanoseconds: 0 }, notificationRetry,
    settlementRevision: revision === undefined ? undefined : { seconds: 5, nanoseconds: revision },
  }) });
}
async function start() {
  visits = startDeviceVisits(requireClientSessionScope(), issue, edits);
  await flush();
}

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-18T14:00:00Z') });
  jest.resetAllMocks();
  setClientSessionScope(session);
  mockAndroid.mockReturnValue(false);
  mockSubscribe.mockReturnValue(mockUnsubscribe);
  mockKey.mockResolvedValue('local-key');
  mockReceiver.mockResolvedValue({ open: mockOpen });
  mockOpen.mockResolvedValue(' {"test":true} ');
  mockOperation.mockImplementation((_scope, request, send) => send(request));
  mockCall.mockImplementation(async ({ action }) => {
    if (action === 'visit') return { data: { action, deviceInbox: true } };
    if (action === 'inbox') return response([]);
    if (action === 'apply') return { data: { action, applied: true, transactionId: 'new-event' } };
    return { data: { action, settled: true } };
  });
});
afterEach(() => {
  visits?.stop();
  clearClientSessionScope();
  jest.useRealTimers();
});

it('일반 가구는 visit 한 번으로 끝나고 별도 구독이나 기기 키 조회가 없다', async () => {
  mockCall.mockResolvedValue({ data: { action: 'visit', settled: true } });
  await start();
  await jest.advanceTimersByTimeAsync(60000);
  expect(mockSubscribe).not.toHaveBeenCalled();
  expect(mockKey).not.toHaveBeenCalled();
  expect(mockCall).toHaveBeenCalledTimes(1);
});

it('정산이 지연되어도 허용된 기기는 먼저 연결하고 정산만 다시 시도한다', async () => {
  const done = jest.fn();
  mockReadiness.mockResolvedValueOnce(done);
  mockCall.mockResolvedValueOnce({ data: { action: 'visit', settled: false, autoEnroll: true } })
    .mockResolvedValueOnce({ data: { action: 'visit', settled: true, autoEnroll: true } });
  await start();
  expect(mockEnroll).toHaveBeenCalledWith(requireClientSessionScope());
  expect(mockPrepare).toHaveBeenCalledTimes(1);
  expect(done).toHaveBeenCalledTimes(1);
  expect(actions('visit')).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(5000);
  expect(actions('visit')).toHaveLength(2);
  expect(mockEnroll).toHaveBeenCalledTimes(1);
  expect(issue).toHaveBeenLastCalledWith();
});

it('방문 정산이 계속 미완료이면 결제 수신 오류와 구분해 안내한다', async () => {
  mockCall.mockResolvedValue({ data: { action: 'visit', settled: false, autoEnroll: true } });
  await start();
  await jest.advanceTimersByTimeAsync(35000);
  expect(issue).toHaveBeenLastCalledWith('settlement');
  expect(actions('inbox')).toHaveLength(0);
  mockCall.mockResolvedValueOnce({ data: { action: 'visit', settled: true, autoEnroll: true } });
  visits.retry();
  await flush();
  expect(issue).toHaveBeenLastCalledWith();
});

it('검증 실패 시 완료로 표시하지 않고 다음 복귀 때 자동 연결을 반복하지 않고 다시 확인한다', async () => {
  const done = jest.fn();
  mockReadiness.mockResolvedValue(done);
  mockPrepare.mockRejectedValueOnce(new Error('offline'));
  mockCall.mockResolvedValue({ data: { action: 'visit', settled: true, autoEnroll: true } });
  await start();
  expect(done).not.toHaveBeenCalled();
  window.dispatchEvent(new Event(ANDROID_NATIVE_RESUME_EVENT));
  await flush();
  expect(mockEnroll).toHaveBeenCalledTimes(1);
  expect(mockPrepare).toHaveBeenCalledTimes(2);
  expect(done).toHaveBeenCalledTimes(1);
  expect(issue).toHaveBeenLastCalledWith();
});

it('신호로 누락분을 순서대로 처리하고 다른 기기의 선반영은 편집에서 제외한다', async () => {
  const revision = getExpenseStatisticsRevision();
  await start();
  expect(mockSubscribe.mock.calls[0][0]).toBe('households/home/deviceSignals/captures');
  signal(1, true);
  expect(mockKey).not.toHaveBeenCalled();
  mockCall.mockResolvedValueOnce(response([row(1), row(2)]))
    .mockResolvedValueOnce({ data: { action: 'apply', applied: false, transactionId: 'already' } });
  signal(1);
  signal(1);
  await flush();
  expect(mockReceiver).toHaveBeenCalledWith('local-key', 'home');
  expect(mockOpen).toHaveBeenCalledTimes(2);
  expect(mockCall.mock.calls.map(([request]) => request)).toEqual([
    { action: 'visit', ...identity }, { action: 'inbox', ...identity },
    ...[1, 2].map(id => ({ action: 'apply', ...identity, messageId: row(id).messageId, body: ' {"test":true} ' })),
    { action: 'settle', ...identity },
  ]);
  expect(mockOperation.mock.calls.map(([, request]) => request.action)).toEqual(['apply', 'apply', 'settle']);
  expect(edits).toHaveBeenCalledWith(['new-event']);
  expect(getExpenseStatisticsRevision()).toBe(revision + 1);
  signal(2);
  await flush();
  expect(actions('settle')).toHaveLength(1);
  expect(actions('inbox')).toHaveLength(2);
});

it('오늘 정산한 뒤에는 미발송 신호마다 알림만 한 번 재시도하고 지출을 재제출하지 않는다', async () => {
  const refresh = jest.fn();
  const unsubscribe = subscribeAssetStatisticsInvalidation(refresh);
  await start();
  signal(1);
  await flush();
  signal(1, false, 'first');
  await flush();
  signal(2, false, 'first');
  await flush();
  signal(3, false, 'second');
  await flush();
  unsubscribe();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(actions('settle')).toEqual([
    { action: 'settle', ...identity },
    { action: 'settle', ...identity, notificationsOnly: true },
    { action: 'settle', ...identity, notificationsOnly: true },
  ]);
  expect(actions('apply')).toHaveLength(0);
  expect(mockOpen).not.toHaveBeenCalled();
});

it('당일 새 마감과 배당 공시만 다시 정산하고 같은 신호·캐시·일반 결제는 추가 정산하지 않는다', async () => {
  await start();
  signal(1, false, undefined, 1);
  await flush();
  signal(1, true, undefined, 2);
  signal(1, false, undefined, 1);
  await flush();
  expect(actions('settle')).toHaveLength(1);
  signal(1, false, undefined, 2);
  signal(1, false, undefined, 2);
  await flush();
  signal(1, false, 'retry', 3);
  await flush();
  expect(actions('inbox')).toHaveLength(1);
  signal(2, false, 'retry', 3);
  await flush();
  expect(actions('inbox')).toHaveLength(2);
  expect(actions('settle')).toEqual(Array(3).fill({ action: 'settle', ...identity }));
  expect(actions('apply')).toHaveLength(0);
});

it('알림 재시도 중 마감 신호가 여러 번 도착하면 최신 신호로 한 번만 전체 정산한다', async () => {
  await start();
  signal(1);
  await flush();
  let finish!: () => void;
  mockCall.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ data: { action: 'settle', settled: true } });
  }));
  signal(1, false, 'retry');
  await flush();
  signal(1, false, 'retry', 1);
  signal(1, false, 'retry', 2);
  await flush();
  expect(actions('settle')).toHaveLength(2);
  finish();
  await flush();
  signal(1, false, 'retry', 2);
  await flush();
  expect(actions('settle')).toEqual([
    { action: 'settle', ...identity },
    { action: 'settle', ...identity, notificationsOnly: true },
    { action: 'settle', ...identity },
  ]);
  expect(actions('inbox')).toHaveLength(1);
});

it('서울 자정에 전날 정산이 진행 중이면 완료 직후 새 날짜도 한 번 정산한다', async () => {
  jest.setSystemTime(new Date('2026-12-18T14:59:59Z'));
  await start();
  let finish!: () => void;
  mockCall.mockResolvedValueOnce(response([])).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ data: { action: 'settle', settled: true } });
  }));
  signal(1);
  await jest.advanceTimersByTimeAsync(3000);
  expect(actions('visit')).toHaveLength(2);
  expect(actions('settle')).toHaveLength(1);
  finish();
  await flush();
  window.dispatchEvent(new Event(ANDROID_NATIVE_RESUME_EVENT));
  await flush();
  expect(actions('settle')).toEqual(Array(2).fill({ action: 'settle', ...identity }));
});

it('정산 실패와 새 마감·결제가 겹치면 최신 정산만 재개하고 이전 재시도는 남기지 않는다', async () => {
  await start();
  let fail!: () => void;
  mockCall.mockResolvedValueOnce(response([]))
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('offline')); }))
    .mockResolvedValueOnce(response([row(1)]));
  signal(1, false, undefined, 1);
  await flush();
  signal(2, false, undefined, 2);
  await flush();
  expect(actions('settle')).toHaveLength(1);
  expect(edits).toHaveBeenCalledWith(['new-event']);
  fail();
  await flush();
  expect(actions('settle')).toHaveLength(2);
  await jest.advanceTimersByTimeAsync(156000);
  expect(actions('settle')).toHaveLength(2);
  expect(actions('apply')).toHaveLength(1);
  expect(issue).toHaveBeenLastCalledWith();
});

it('한 번에 10건까지만 읽고 남은 페이지까지 처리한 뒤 정산한다', async () => {
  await start();
  mockCall.mockResolvedValueOnce(response(Array.from({ length: 10 }, (_, i) => row(i))));
  for (let i = 0; i < 10; i++) mockCall.mockResolvedValueOnce({ data: { action: 'apply', applied: false } });
  mockCall.mockResolvedValueOnce(response([row(10)]));
  signal(1);
  await flush();
  expect(actions('inbox')).toHaveLength(2);
  expect(actions('apply')).toHaveLength(11);
  expect(mockCall.mock.calls.at(-1)?.[0].action).toBe('settle');
});

it('Android에서 서버가 확정한 지출은 봉투를 열거나 재처리하지 않고 한 번만 편집에 전달한다', async () => {
  const revision = getExpenseStatisticsRevision();
  mockAndroid.mockReturnValue(true);
  await start();
  mockCall.mockResolvedValueOnce(response([], ['first', 'second']));
  signal(1);
  await flush();
  expect(actions('inbox')).toEqual([{ action: 'inbox', ...identity, quickEdit: true }]);
  expect(edits).toHaveBeenCalledWith(['first', 'second']);
  expect(mockReceiver).not.toHaveBeenCalled();
  expect(actions('apply')).toHaveLength(0);
  expect(actions('settle')).toHaveLength(1);
  mockCall.mockResolvedValueOnce(response([], ['second']));
  window.dispatchEvent(new Event(ANDROID_NATIVE_RESUME_EVENT));
  await flush();
  expect(edits).toHaveBeenCalledTimes(1);
  expect(getExpenseStatisticsRevision()).toBe(revision + 1);
});

it('같은 응답의 남은 처리보다 확정 지출 편집을 먼저 열고 후속 결과가 겹쳐도 한 번만 연다', async () => {
  mockAndroid.mockReturnValue(true);
  await start();
  mockCall.mockResolvedValueOnce(response([row(1)], ['new-event']));
  let complete!: (text: string) => void;
  mockOpen.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  signal(1);
  await flush();
  expect(edits).toHaveBeenCalledWith(['new-event']);
  expect(actions('apply')).toHaveLength(0);
  complete('remaining');
  await flush();
  expect(actions('apply')).toEqual([{ action: 'apply', ...identity, messageId: row(1).messageId, body: 'remaining' }]);
  expect(edits).toHaveBeenCalledTimes(1);
});

it('다른 기기는 편집을 요청하지 않고 새 신호에서만 봉투 없는 가족 지출의 통계를 갱신한다', async () => {
  const revision = getExpenseStatisticsRevision();
  await start();
  signal(1);
  await flush();
  expect(actions('inbox')).toEqual([{ action: 'inbox', ...identity }]);
  expect(getExpenseStatisticsRevision()).toBe(revision);
  signal(2);
  await flush();
  signal(2);
  window.dispatchEvent(new Event(ANDROID_NATIVE_RESUME_EVENT));
  await flush();
  expect(getExpenseStatisticsRevision()).toBe(revision + 1);
  expect(edits).not.toHaveBeenCalled();
});

it('편집 요청이 거부되면 편집 대상을 누락하지 않고 같은 조건으로 재시도한다', async () => {
  mockAndroid.mockReturnValue(true);
  await start();
  mockCall.mockRejectedValueOnce({ code: 'functions/invalid-argument' })
    .mockResolvedValueOnce({ data: { action: 'settle', settled: true } })
    .mockResolvedValueOnce(response([row(1)]));
  signal(1);
  await flush();
  expect(issue).toHaveBeenLastCalledWith('retry');
  expect(edits).not.toHaveBeenCalled();
  expect(actions('inbox')).toHaveLength(1);
  expect(actions('settle')).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(5000);
  expect(actions('inbox')).toEqual([
    { action: 'inbox', ...identity, quickEdit: true }, { action: 'inbox', ...identity, quickEdit: true },
  ]);
  expect(edits).toHaveBeenCalledWith(['new-event']);
});

it('응답 전 회원이 변경되면 확정 지출 편집을 시작하지 않는다', async () => {
  mockAndroid.mockReturnValue(true);
  await start();
  mockCall.mockImplementationOnce(async () => {
    setClientSessionScope({ ...session, memberId: 'other' });
    return response([], ['first']);
  });
  signal(1);
  await flush();
  expect(edits).not.toHaveBeenCalled();
  expect(actions('settle')).toHaveLength(0);
});

it.each([null, 'bad', [1], ['bad/path'], ['one', 'one'], Array.from({ length: 101 }, (_, i) => String(i))]
  .map(ids => ({ ids })))('잘못된 확정 지출 목록은 편집하지 않는다 (%#)', async ({ ids }) => {
    mockAndroid.mockReturnValue(true);
    await start();
    mockCall.mockResolvedValueOnce(response([], ids));
    signal(1);
    await flush();
    expect(edits).not.toHaveBeenCalled();
    expect(issue).toHaveBeenLastCalledWith('retry');
  });

it('복호화 도중 신호가 여러 번 와도 한 번 더 조회하며 동시에 처리하지 않는다', async () => {
  let complete!: (text: string) => void;
  mockOpen.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  await start();
  mockCall.mockResolvedValueOnce(response([row(1)]));
  signal(1);
  await flush();
  signal(2);
  signal(3);
  expect(actions('inbox')).toHaveLength(1);
  complete('body');
  await flush();
  expect(actions('inbox')).toHaveLength(2);
  expect(actions('apply')).toHaveLength(1);
});

it('다른 탭의 검사 기록은 구독을 유지하고 저장소 전체 초기화는 구독을 새로 연다', async () => {
  await start();
  window.dispatchEvent(new StorageEvent('storage', { key: 'household-recovery-v1:test:checked' }));
  await flush();
  expect(mockSubscribe).toHaveBeenCalledTimes(1);
  expect(mockUnsubscribe).not.toHaveBeenCalled();
  window.dispatchEvent(new StorageEvent('storage', { key: null }));
  await flush();
  expect(mockSubscribe).toHaveBeenCalledTimes(2);
  expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
});

it('복구키 미등록·분실 상태에서는 조회와 정산을 멈추고 등록 즉시 다시 시작한다', async () => {
  mockKey.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('RECOVERY_KEY_MISSING'));
  await start();
  signal(1);
  await flush();
  expect(issue).toHaveBeenLastCalledWith('missing');
  signal(2);
  await flush();
  expect(issue).toHaveBeenLastCalledWith('missing');
  signal(2, false, 'retry', 1);
  await flush();
  expect(mockCall).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event(RECOVERY_CHANGE_EVENT));
  signal(2);
  await flush();
  expect(actions('settle')).toHaveLength(1);
  expect(issue).toHaveBeenLastCalledWith();
});

it('기기 암호화가 지원되지 않으면 새 마감 신호가 와도 적용과 정산을 진행하지 않는다', async () => {
  mockReceiver.mockRejectedValueOnce(new Error('DEVICE_INBOX_UNSUPPORTED'));
  await start();
  mockCall.mockResolvedValueOnce(response([row(1)]));
  signal(1);
  await flush();
  signal(1, false, undefined, 1);
  await jest.advanceTimersByTimeAsync(156000);
  expect(issue).toHaveBeenLastCalledWith('unsupported');
  expect(actions('apply')).toHaveLength(0);
  expect(actions('settle')).toHaveLength(0);
});

it('수신함과 정산 실패를 재처리하고 성공한 날만 기억한다', async () => {
  await start();
  mockCall.mockResolvedValueOnce(response([row(1)]))
    .mockRejectedValueOnce(new Error('private'))
    .mockResolvedValueOnce({ data: { action: 'settle', settled: false } })
    .mockResolvedValueOnce({ data: { action: 'settle', settled: true } })
    .mockResolvedValueOnce(response([row(1)]))
    .mockResolvedValueOnce({ data: { action: 'apply', applied: true } });
  signal(1);
  await flush();
  expect(issue).toHaveBeenLastCalledWith('retry');
  expect(actions('settle')).toHaveLength(2);
  await jest.advanceTimersByTimeAsync(5000);
  expect(actions('apply')).toHaveLength(2);
  expect(actions('settle')).toHaveLength(2);
  await jest.advanceTimersByTimeAsync(3600000);
  expect(actions('visit')).toHaveLength(2);
  expect(actions('settle')).toHaveLength(3);
});

it.each(['open', 'apply'])('결제 한 건이 계속 실패해도 정산과 새 마감은 처리하고 수신 오류는 유지한다 (%s)', async stage => {
  if (stage === 'open') mockOpen.mockRejectedValue(new Error('invalid'));
  const normal = mockCall.getMockImplementation()!;
  mockCall.mockImplementation(async request => {
    if (request.action === 'inbox') return response([row(1)]);
    if (request.action === 'apply') throw new Error('retry');
    return normal(request);
  });
  await start();
  signal(1);
  await jest.advanceTimersByTimeAsync(156000);
  expect(actions('inbox')).toHaveLength(4);
  expect(actions('apply')).toHaveLength(stage === 'apply' ? 4 : 0);
  expect(actions('settle')).toHaveLength(1);
  signal(1, false, undefined, 1);
  await flush();
  expect(actions('settle')).toHaveLength(2);
  expect(issue).toHaveBeenLastCalledWith('retry');
  expect(edits).not.toHaveBeenCalled();
});

it('정산 미완료가 10회 이어지면 쉬었다가 이어서 처리하고 성공 후 중지한다', async () => {
  await start();
  mockCall.mockResolvedValueOnce(response([]));
  for (let i = 0; i < 10; i++) mockCall.mockResolvedValueOnce({ data: { action: 'settle', settled: false } });
  signal(1);
  await flush();
  expect(actions('settle')).toHaveLength(10);
  expect(actions('inbox')).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(5000);
  expect(actions('settle')).toHaveLength(11);
  signal(2);
  await flush();
  expect(actions('settle')).toHaveLength(11);
});

it('정산이 재시도 한도까지 미완료이면 알리고 수동으로 정산만 재개한다', async () => {
  await start();
  mockCall.mockResolvedValueOnce(response([]));
  for (let i = 0; i < 40; i++) mockCall.mockResolvedValueOnce({ data: { action: 'settle', settled: false } });
  signal(1);
  await jest.advanceTimersByTimeAsync(155000);
  expect(issue).toHaveBeenLastCalledWith('settlement');
  visits.retry();
  await flush();
  expect(actions('settle')).toHaveLength(41);
  expect(actions('inbox')).toHaveLength(1);
  expect(issue).toHaveBeenLastCalledWith();
});

it('두 작업이 실패한 뒤 수신만 복구되면 정산 오류가 남고 다시 시도는 정산만 실행한다', async () => {
  await start();
  mockCall.mockResolvedValueOnce(response([])).mockRejectedValueOnce(new Error('정산 실패'));
  signal(1);
  await flush();
  expect(issue).toHaveBeenLastCalledWith('settlement');
  mockCall.mockRejectedValueOnce(new Error('수신 실패'));
  signal(2);
  await flush();
  expect(issue).toHaveBeenLastCalledWith('retry');
  mockCall.mockResolvedValueOnce(response([row(1)]));
  signal(3);
  await flush();
  expect(edits).toHaveBeenCalledWith(['new-event']);
  expect(issue).toHaveBeenLastCalledWith('settlement');
  expect(actions('settle')).toHaveLength(1);
  visits.retry();
  await flush();
  expect(issue).toHaveBeenLastCalledWith();
  await jest.advanceTimersByTimeAsync(5000);
  expect(actions('inbox')).toHaveLength(3);
  expect(actions('settle')).toHaveLength(2);
});

it('정산이 먼저 복구돼도 남은 결제 수신 오류를 지우지 않는다', async () => {
  await start();
  mockCall.mockResolvedValueOnce(response([])).mockRejectedValueOnce(new Error('정산 실패'));
  signal(1);
  await jest.advanceTimersByTimeAsync(1000);
  mockCall.mockRejectedValueOnce(new Error('수신 실패'));
  signal(2);
  await jest.advanceTimersByTimeAsync(4000);
  expect(actions('settle')).toHaveLength(2);
  expect(issue).toHaveBeenLastCalledWith('retry');
  await jest.advanceTimersByTimeAsync(1000);
  expect(actions('inbox')).toHaveLength(3);
  expect(issue).toHaveBeenLastCalledWith();
});

it('긴 정산 응답을 기다리는 동안 새 결제를 먼저 반영하고 실패한 정산만 재시도한다', async () => {
  await start();
  let fail!: () => void;
  mockCall.mockResolvedValueOnce(response([]))
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
    .mockResolvedValueOnce(response([row(1)]));
  signal(1);
  await flush();
  signal(2);
  await flush();
  expect(actions('apply')).toHaveLength(1);
  expect(actions('settle')).toHaveLength(1);
  fail();
  await jest.advanceTimersByTimeAsync(5001);
  expect(actions('settle')).toHaveLength(2);
  expect(actions('inbox')).toHaveLength(2);
});

it('서버 신호가 늦어도 누락분을 읽고 잘못된 응답에는 제한된 횟수만 재시도한다', async () => {
  await start();
  mockCall.mockResolvedValue(response([row(1), row(1)]));
  await jest.advanceTimersByTimeAsync(300000);
  expect(actions('inbox')).toHaveLength(4);
  expect(mockOpen).not.toHaveBeenCalled();
  expect(issue).toHaveBeenLastCalledWith('retry');
  visits.retry();
  await flush();
  expect(actions('inbox')).toHaveLength(5);
});

it.each(['stop', 'other', 'blocked'])('복호화 중 세션이 바뀌면 적용하지 않는다 (%s)', async change => {
  await start();
  mockCall.mockResolvedValueOnce(response([row(1)]));
  mockOpen.mockImplementation(async () => {
    if (change === 'other') setClientSessionScope({ ...session, householdId: 'other' });
    if (change === 'blocked') setClientSessionWriteBlocked(requireClientSessionScope(), true);
    if (change === 'stop') visits.stop();
    return 'body';
  });
  signal(1);
  await jest.advanceTimersByTimeAsync(50000);
  expect(actions('apply')).toHaveLength(0);
  expect(actions('settle')).toHaveLength(0);
  expect(edits).not.toHaveBeenCalled();
});

it('오프라인 동안 구독을 해제하고 온라인·네이티브 복귀 때 기존 신호라도 다시 확인한다', async () => {
  const online = jest.spyOn(window.navigator, 'onLine', 'get');
  try {
    await start();
    signal(1);
    await flush();
    online.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
    signal(2);
    await flush();
    expect(actions('inbox')).toHaveLength(1);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await flush();
    signal(1);
    await flush();
    window.dispatchEvent(new Event(ANDROID_NATIVE_RESUME_EVENT));
    await flush();
    expect(actions('inbox')).toHaveLength(3);
    expect(actions('settle')).toHaveLength(1);
    visits.stop();
    expect(mockUnsubscribe).toHaveBeenCalledTimes(2);
  } finally { online.mockRestore(); }
});

it('오프라인 중 발생한 마감은 복귀한 첫 서버 신호로 정산하고 늦은 옛 구독은 무시한다', async () => {
  const online = jest.spyOn(window.navigator, 'onLine', 'get');
  try {
    await start();
    signal(1, false, undefined, 1);
    await flush();
    const oldSignal = mockSubscribe.mock.calls.at(-1)![2];
    online.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    signal(1, false, undefined, 2);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await flush();
    signal(1, true, undefined, 2);
    await jest.advanceTimersByTimeAsync(1500);
    expect(actions('settle')).toHaveLength(1);
    signal(1, false, undefined, 2);
    await flush();
    oldSignal({ metadata: { fromCache: false }, data: () => ({ settlementRevision: { seconds: 4, nanoseconds: 1 } }) });
    window.dispatchEvent(new Event(ANDROID_NATIVE_RESUME_EVENT));
    await flush();
    expect(actions('settle')).toEqual(Array(2).fill({ action: 'settle', ...identity }));
    expect(actions('visit')).toHaveLength(1);
  } finally { online.mockRestore(); }
});

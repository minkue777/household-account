import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { LedgerReadTiming, markStatisticsNavigation } from '@/platform/performance/ledgerReadTiming';

const mockReport = jest.fn();
jest.mock('@/composition/webQueryRuntime', () => ({
  getHouseholdQueryClient: () => ({ execute: mockReport }),
}));
jest.mock('@/platform/android-host/androidHostBridge', () => ({ isAndroidHostAvailable: () => true }));

const member = { principalUid: 'u', memberId: 'm', householdId: 'h', sessionGeneration: 1, accessMode: 'member' } as const;
beforeEach(() => {
  jest.useFakeTimers();
  mockReport.mockReset().mockResolvedValue({ recorded: true });
  setClientSessionScope(member);
});
afterEach(() => {
  clearClientSessionScope();
  jest.useRealTimers();
});

test('검색은 입력마다 전송하지 않고 표시된 첫 결과 한 건에 요청과 복호화의 겹친 시간을 독립적으로 남긴다', async () => {
  const sample = new LedgerReadTiming('search');
  sample.begin();
  sample.source = 'device';
  jest.advanceTimersByTime(100);
  sample.input();
  jest.advanceTimersByTime(400);
  sample.input();
  sample.page(0, 2048);
  jest.advanceTimersByTime(300);
  sample.decrypted(500);
  jest.advanceTimersByTime(200);
  sample.page(500, 1024);
  sample.resolved();
  sample.afterPaint(false);
  expect(mockReport).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(50);
  sample.input();
  sample.afterPaint(false);
  sample.cancel();
  await jest.advanceTimersByTimeAsync(50);
  expect(mockReport).toHaveBeenCalledTimes(1);
  const [name, sampleData] = mockReport.mock.calls[0];
  expect(name).toBe('ledger.report-read-timing.v1');
  expect(sampleData).toEqual({
    operation: 'search', source: 'device', platform: 'android', result: 'success',
    totalMs: 1000 + sampleData.renderMs, readMs: 1000, requestMs: 1000, decryptMs: 300,
    firstInputMs: 900 + sampleData.renderMs, latestInputMs: 500 + sampleData.renderMs, renderMs: expect.any(Number),
    firstPageMs: 500, maxPageMs: 500, pages: 2, kib: 3,
  });
  expect(sampleData.renderMs).toBeGreaterThan(0);
});

test('통계 진입부터 오류 표시까지 계측하고 전송이 실패해도 재시도하지 않는다', async () => {
  mockReport.mockRejectedValueOnce(new Error('offline'));
  markStatisticsNavigation();
  jest.advanceTimersByTime(250);
  const sample = new LedgerReadTiming('statistics');
  sample.begin();
  jest.advanceTimersByTime(10_000);
  sample.resolved();
  sample.afterPaint(true);
  await jest.advanceTimersByTimeAsync(50);
  sample.cancel();
  expect(mockReport).toHaveBeenCalledTimes(1);
  const report = mockReport.mock.calls[0][1];
  expect(report).toMatchObject({ operation: 'statistics', readMs: 10_000, result: 'failure' });
  expect(report.totalMs).toBe(10_250 + report.renderMs);
});

test('가구 전환과 관리자 열람은 전송하지 않고 원래 세션에서 중단한 조회만 구별한다', async () => {
  const old = new LedgerReadTiming('statistics');
  old.begin();
  old.afterPaint(false);
  setClientSessionScope({ ...member, accessMode: 'administrator-readonly' });
  const admin = new LedgerReadTiming('statistics');
  admin.begin();
  admin.afterPaint(false);
  await jest.advanceTimersByTimeAsync(50);
  expect(mockReport).not.toHaveBeenCalled();
  setClientSessionScope(member);
  const cancelled = new LedgerReadTiming('search');
  cancelled.begin();
  cancelled.input();
  cancelled.cancel();
  await jest.advanceTimersByTimeAsync(50);
  expect(mockReport).toHaveBeenCalledTimes(1);
  expect(mockReport.mock.calls[0][1].result).toBe('cancelled');
});

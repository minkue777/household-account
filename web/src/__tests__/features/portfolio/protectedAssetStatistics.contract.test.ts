import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { resetLoadedClientSessionState } from '@/composition/clientSessionResetRegistry';
import { getAllStockHoldings } from '@/lib/assetService';
import { getDocsFromServer } from '@/platform/read-model/firestoreServerReadModel';
import { setHomeProtectionHint } from '@/platform/read-model/protectedHome';
import { readAssetDividendStatistics } from '@/platform/reporting/assetDividendReadModel';
import { peekAssetStatisticsHistory, readAssetStatisticsHistory } from '@/platform/reporting/assetStatisticsReadModel';

const mockQuery = jest.fn();
jest.mock('@/composition/webQueryRuntime', () => ({ getHouseholdQueryClient: () => ({ execute: mockQuery }) }));
jest.mock('@/lib/assetService', () => ({ getAllStockHoldings: jest.fn() }));
jest.mock('@/platform/read-model/firestoreServerReadModel', () => ({
  db: {}, collection: jest.fn(), query: jest.fn(), where: jest.fn(), orderBy: jest.fn(), documentId: jest.fn(),
  limit: jest.fn(), startAfter: jest.fn(), getDocsFromServer: jest.fn(),
}));

const scope = { accessMode: 'member', householdId: 'home', principalUid: 'user', memberId: 'a', sessionGeneration: 1 } as const;
const ready = { kind: 'ready', householdId: scope.householdId, nextAfterId: null };
const yearPage = { ...ready, year: 2026, events: [], snapshot: null };
const endDate = '2026-12-31';
const row = (id: string, localDate: string, total: number) => ({ id, data: {
  localDate, total, financial: total, byType: { stock: total },
  byOwnerRefKey: { archived: total }, ownerDisplayNames: { archived: '이전 소유자' },
} });

beforeEach(() => {
  mockQuery.mockReset();
  jest.mocked(getDocsFromServer).mockReset();
  jest.mocked(getAllStockHoldings).mockReset().mockResolvedValue([]);
  resetLoadedClientSessionState();
  setClientSessionScope(scope);
  setHomeProtectionHint(requireClientSessionScope(), true);
});
afterEach(clearClientSessionScope);

it('수백 일의 소유자별 기록을 한 번에 읽고 동시 조회를 공유한다', async () => {
  const rows = Array.from({ length: 441 }, (_, i) => row(String(i), new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10), i));
  mockQuery.mockResolvedValueOnce({ ...ready, rows, nextAfterDate: null });
  const [result] = await Promise.all([readAssetStatisticsHistory(endDate), readAssetStatisticsHistory(endDate)]);
  expect(mockQuery.mock.calls).toEqual([['reporting.get-asset-history.v1', { endDate }, { householdId: 'home' }]]);
  expect(getDocsFromServer).not.toHaveBeenCalled();
  expect(result.filter(item => item.assetId === 'TOTAL')).toHaveLength(441);
  expect(result.at(-1)).toMatchObject({ balance: 440, changeAmount: 1 });
});

it('연도·페이지 경계와 빠진 날짜를 넘어 직전 잔액 대비 변동을 계산하고 같은 날 중복은 제외한다', async () => {
  const previous = '2025-12-31';
  mockQuery.mockResolvedValueOnce({ ...ready, rows: [row('a', previous, 100)], nextAfterDate: previous, nextAfterId: 'a' })
    .mockResolvedValueOnce({ ...ready, rows: [row('b', previous, 999), row('c', '2026-01-03', 0)], nextAfterDate: null });
  const result = await readAssetStatisticsHistory(endDate);
  expect(mockQuery).toHaveBeenLastCalledWith('reporting.get-asset-history.v1',
    { endDate, afterDate: previous, afterId: 'a' }, { householdId: 'home' });
  expect(result.filter(item => item.ownerKey === 'archived')).toEqual([
    expect.objectContaining({ balance: 100, changeAmount: 0, ownerDisplayName: '이전 소유자' }),
    expect.objectContaining({ balance: 0, changeAmount: -100, ownerDisplayName: '이전 소유자' }),
  ]);
});

it('이전 연도에 기록된 지급 예정과 0주 확정을 구분하고 월별 합계와 함께 반환한다', async () => {
  const event = { householdId: 'home', recordDate: '2025-12-30', paymentDate: '2026-01-03', instrumentCode: ' etf ' };
  mockQuery.mockResolvedValueOnce({ ...yearPage, snapshot: { monthlyData: [200], events: {} }, nextAfterId: 'last' })
    .mockResolvedValueOnce({ ...yearPage, events: [
      { id: 'old', data: event },
      { id: 'new', data: { ...event, paymentDate: '2026-12-01', eligibleQuantity: 0, totalAmount: 0 } },
    ] });
  await expect(readAssetDividendStatistics(2026)).resolves.toMatchObject({
    snapshot: { monthlyData: [200, ...Array(11).fill(0)] },
    events: [
      { id: 'new', eligibleQuantity: 0, totalAmount: 0 },
      { eventId: 'legacy-dividend:old', stockCode: 'ETF', paymentYear: 2026, eligibleQuantity: null, totalAmount: null },
    ],
  });
  expect(mockQuery.mock.calls).toEqual([
    ['reporting.get-dividend-year.v1', { year: 2026 }, { householdId: 'home' }],
    ['reporting.get-dividend-year.v1', { year: 2026, afterId: 'last' }, { householdId: 'home' }],
  ]);
  expect(getDocsFromServer).not.toHaveBeenCalled();
});

it('빈 연도만 내역 없음으로 표시하고 권한 오류나 다른 가구·연도는 일반 조회로 우회하지 않는다', async () => {
  mockQuery.mockResolvedValueOnce(yearPage).mockRejectedValueOnce(new Error('FORBIDDEN'))
    .mockResolvedValueOnce({ ...yearPage, householdId: 'other' }).mockResolvedValueOnce({ ...yearPage, year: 2025 });
  await expect(readAssetDividendStatistics(2026)).resolves.toEqual({ allHoldings: [], events: [], snapshot: null });
  await expect(readAssetDividendStatistics(2026)).rejects.toThrow('FORBIDDEN');
  await expect(readAssetDividendStatistics(2026)).rejects.toThrow('STATISTICS_DIVIDEND_INVALID');
  await expect(readAssetDividendStatistics(2026)).rejects.toThrow('STATISTICS_DIVIDEND_INVALID');
  expect(getDocsFromServer).not.toHaveBeenCalled();
});

it('같은 회원 정보로 세션이 다시 만들어져도 이전 배당 응답을 버리고 다음 페이지를 요청하지 않는다', async () => {
  mockQuery.mockImplementationOnce(async () => {
    clearClientSessionScope();
    setClientSessionScope(scope);
    setHomeProtectionHint(requireClientSessionScope(), true);
    return { ...yearPage, nextAfterId: 'old-session' };
  });
  await expect(readAssetDividendStatistics(2026)).rejects.toThrow('STATISTICS_SESSION_CHANGED');
  expect(mockQuery).toHaveBeenCalledTimes(1);
  expect(getDocsFromServer).not.toHaveBeenCalled();
});

it('세션이 바뀌면 다음 요청을 보내거나 부분 자산 통계를 캐시에 남기지 않는다', async () => {
  mockQuery.mockImplementationOnce(async () => {
    setClientSessionScope({ ...scope, sessionGeneration: 2 });
    return { ...ready, rows: [row('a', endDate, 10)], nextAfterDate: endDate, nextAfterId: 'a' };
  });
  await expect(readAssetStatisticsHistory(endDate)).rejects.toThrow('STATISTICS_SESSION_CHANGED');
  expect(mockQuery).toHaveBeenCalledTimes(1);
  setClientSessionScope(scope);
  expect(peekAssetStatisticsHistory(endDate)).toBeUndefined();
});

it('서버의 비보호 응답만 일반 경로로 넘기고 중복 커서는 실패 처리한다', async () => {
  mockQuery.mockResolvedValueOnce({ kind: 'fallback' })
    .mockResolvedValue({ ...yearPage, nextAfterId: 'repeated' });
  jest.mocked(getDocsFromServer).mockResolvedValueOnce({ docs: [] } as unknown as Awaited<ReturnType<typeof getDocsFromServer>>);
  await expect(readAssetStatisticsHistory(endDate)).resolves.toEqual([]);
  await expect(readAssetDividendStatistics(2026)).rejects.toThrow('STATISTICS_CURSOR_INVALID');
  expect(getDocsFromServer).toHaveBeenCalledTimes(1);
});

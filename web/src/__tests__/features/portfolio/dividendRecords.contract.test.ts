import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { getDocsFromServer } from '@/platform/read-model/firestoreServerReadModel';
import { getDividendEventsByYear, getDividendSnapshot } from '@/platform/reporting/dividendRecords';

jest.mock('@/platform/read-model/firestoreServerReadModel', () => ({
  collection: jest.fn(), query: jest.fn(), where: jest.fn(), db: {}, getDocsFromServer: jest.fn(),
}));

const read = jest.mocked(getDocsFromServer);
function documents(records: Record<string, Record<string, unknown>>) {
  const docs = Object.entries(records).map(([id, record]) => ({ id, data: () => record }));
  read.mockResolvedValue({ docs } as Awaited<ReturnType<typeof getDocsFromServer>>);
}

beforeEach(() => {
  read.mockReset();
  setClientSessionScope({ principalUid: 'uid', householdId: 'house', memberId: 'member', sessionGeneration: 1 });
});
afterEach(clearClientSessionScope);

test('[DIV-001] 가구의 연도별 확정 합계를 섞지 않고 누락된 월도 제자리에 둔다', async () => {
  documents({
    house_2025: { monthlyData: [9000] },
    house_2026: { monthlyData: ['2300', null, 'invalid', 500] },
    house_2027: { monthlyData: [...Array(11).fill(0), 100, 9750] },
  });
  await expect(getDividendSnapshot(2026)).resolves.toEqual({
    monthlyData: [2300, 0, 0, 500, ...Array(8).fill(0)], events: {},
  });
  await expect(getDividendSnapshot(2027)).resolves.toMatchObject({ monthlyData: [...Array(11).fill(0), 100] });
  await expect(getDividendSnapshot(2024)).resolves.toBeNull();
});

test('[DIV-002] 기준일과 지급 연도가 달라도 실제 지급 연도로 분류하고 미확정과 0주 확정을 구분한다', async () => {
  const december = { stockCode: ' etf ', stockName: '연말', recordDate: '2026-12-30', perShareAmount: '35' };
  documents({
    next: { ...december, paymentDate: '2027-01-02', paymentYear: 2027 },
    prior: { ...december, recordDate: '2025-12-30', paymentDate: '2026-01-03' },
    latest: { ...december, paymentDate: '2026-12-31', eventId: 'confirmed', eligibleQuantity: 0, totalAmount: 0 },
    undated: { ...december },
  });
  await expect(getDividendEventsByYear(2026)).resolves.toEqual([
    expect.objectContaining({ eventId: 'confirmed', eligibleQuantity: 0, totalAmount: 0 }),
    expect.objectContaining({
      id: 'prior', paymentYear: 2026, stockCode: 'ETF', perShareAmount: 35,
      eligibleQuantity: null, totalAmount: null,
    }),
  ]);
});

describe.each([
  { label: '확정액', load: getDividendSnapshot },
  { label: '공시', load: getDividendEventsByYear },
])('[DIV-001][DIV-002] 배당 $label 조회', ({ load }) => {
  test('권한 거부를 내역 없음으로 바꾸지 않는다', async () => {
    read.mockRejectedValueOnce(new Error('permission-denied'));
    await expect(load(2026)).rejects.toThrow('permission-denied');
  });

  test('로그아웃 후 기존 가구 자료를 조회하지 않는다', async () => {
    clearClientSessionScope();
    documents({});
    await expect(load(2026)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});

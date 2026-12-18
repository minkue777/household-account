import { calculateDeviceAssetDaily } from '@/platform/reporting/deviceAssetDaily';

function asset(assetId: string, type: string, currentBalance: number, profileId?: string) {
  return {
    assetId, type, currentBalance, aggregateVersion: 1, lifecycleState: 'active',
    ownerRef: profileId ? { kind: 'profile', profileId } : { kind: 'household' },
  };
}

function closing(localDate: string, assets: unknown[]) {
  return {
    localDate, calculatedAt: `${localDate}T14:55:00.000Z`,
    sourceCheckpoint: `asset-valuation-daily:${localDate}:test`, assets,
    ownerDisplayNames: { household: '가구', 'profile:a': '다온', 'profile:b': '하린' },
  };
}

it('접속하지 않은 사흘의 마감별 금액과 명의를 복구하고 사라진 자산은 그날부터 0원으로 남긴다', () => {
  const first = closing('2026-02-28', [
    asset('stock-a', 'stock', 300, 'a'), asset('stock-b', 'stock', 500, 'b'),
    asset('savings', 'savings', 200), asset('loan', 'loan', 700),
    asset('home', 'property', 2000), asset('gold', 'gold', 40, 'a'), asset('coin', 'crypto', 10, 'b'),
  ]);
  const second = closing('2026-03-01', [
    asset('stock-a', 'stock', 400, 'b'), asset('loan', 'loan', 600),
  ]);
  const third = closing('2026-03-02', []);
  const day1 = calculateDeviceAssetDaily(first, first.localDate);
  const day2 = calculateDeviceAssetDaily({
    ...second, ownerDisplayNames: { household: '가구', 'profile:b': '바뀐 이름' },
  }, second.localDate, day1);
  const day3 = calculateDeviceAssetDaily({ ...third, ownerDisplayNames: {} }, third.localDate, day2);
  expect(day1).toEqual({
    localDate: first.localDate, calculatedAt: first.calculatedAt, sourceCheckpoint: first.sourceCheckpoint,
    total: 2350, financial: 1050,
    byType: { savings: 200, stock: 800, crypto: 10, gold: 40, loan: -700, property: 2000 },
    byOwnerRefKey: { household: 1500, 'profile:a': 340, 'profile:b': 510 },
    ownerDisplayNames: first.ownerDisplayNames,
  });
  expect(day2).toMatchObject({
    total: -200, financial: 400, byType: { loan: -600, stock: 400, property: 0 },
    byOwnerRefKey: { household: -600, 'profile:a': 0, 'profile:b': 400 },
    ownerDisplayNames: { 'profile:a': '다온', 'profile:b': '바뀐 이름' },
  });
  expect(day3).toMatchObject({
    total: 0, financial: 0, byOwnerRefKey: { household: 0, 'profile:a': 0, 'profile:b': 0 },
    ownerDisplayNames: day2.ownerDisplayNames,
  });
  expect(() => calculateDeviceAssetDaily(second, second.localDate, day3)).toThrow('DEVICE_ASSET_CLOSING_INVALID');
});

const stock = asset('stock', 'stock', 100, 'a');
const sample = closing('2026-12-18', [stock]);
it.each([
  ['비어 있는 자료', null],
  ['다른 날짜', { ...sample, localDate: '2026-12-17' }],
  ['서울 날짜 경계', { ...sample, calculatedAt: '2026-12-18T15:01:00Z' }],
  ['근거 누락', { ...sample, sourceCheckpoint: '' }],
  ['같은 계좌 중복', { ...sample, assets: [stock, stock] }],
  ['잔액 누락', { ...sample, assets: [{ ...stock, currentBalance: undefined }] }],
  ['이미 음수인 대출', { ...sample, assets: [asset('loan', 'loan', -1)] }],
  ['합산 범위 초과', { ...sample, assets: [stock, asset('gold', 'gold', Number.MAX_SAFE_INTEGER)] }],
  ['알 수 없는 유형', { ...sample, assets: [{ ...stock, type: 'constructor' }] }],
  ['삭제 계좌 혼입', { ...sample, assets: [{ ...stock, lifecycleState: 'deleted' }] }],
  ['근거 버전 손상', { ...sample, assets: [{ ...stock, aggregateVersion: 0 }] }],
  ['명의 누락', { ...sample, ownerDisplayNames: {} }],
  ['프로필 참조 누락', { ...sample, assets: [{ ...stock, ownerRef: { kind: 'profile' } }] }],
])('%s 발생 시 잘못된 합계를 만들지 않는다', (_, data) => {
  expect(() => calculateDeviceAssetDaily(data, sample.localDate)).toThrow('DEVICE_ASSET_CLOSING_INVALID');
});

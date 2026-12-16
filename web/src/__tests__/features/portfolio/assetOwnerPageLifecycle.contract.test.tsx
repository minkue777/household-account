import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Asset } from '@/types/asset';
import type { AssetOwnerProfileView } from '@/features/access-household/domain/assetOwnerProfile';
import type { PreviousAssetDailySummary } from '@/features/portfolio/application/dailyAssetChangeSummary';

let mockHouseholdId = 'house-1';
let mockAdminView: { householdId: string; householdName: string } | null = null;
const mockCommand = jest.fn();
const mockProfiles = jest.fn();
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => ({ household: { id: mockHouseholdId, name: mockHouseholdId }, adminHouseholdView: mockAdminView, isSessionVerified: true, remoteReadEpoch: 0 }) }));
jest.mock('@/contexts/AppDialogContext', () => ({ useAppDialog: () => ({ showPrompt: jest.fn() }) }));
jest.mock('@/composition/webCommandRuntime', () => ({ getHouseholdCommandClient: () => ({ execute: mockCommand }) }));
jest.mock('@/composition/webQueryRuntime', () => ({ getHouseholdQueryClient: () => ({ execute: jest.fn() }) }));
jest.mock('@/platform/read-model/firestoreAssetOwnerProfileReadModel', () => ({ subscribeToAssetOwnerProfiles: (...args: unknown[]) => mockProfiles(...args) }));
jest.mock('@/composition/stockInstrumentCatalogRuntime', () => ({ warmStockInstrumentCatalog: jest.fn() }));
jest.mock('@/lib/assetService', () => ({ subscribeToAssets: jest.fn() }));
jest.mock('@/features/portfolio/application/marketRefresh', () => ({ refreshAllMarketValues: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/platform/read-model/assetDailyChangeReadModel', () => ({ readPreviousAssetDailySummary: jest.fn() }));
const mockHoldings = jest.fn();
jest.mock('@/lib/utils/useHouseholdHoldingSnapshots', () => ({ useHouseholdHoldingSnapshots: (...args: unknown[]) => {
  mockHoldings(...args);
  return { stockHoldings: [], cryptoHoldings: [], stockHoldingsReady: true, cryptoHoldingsReady: true };
} }));
jest.mock('@/components/assets/AssetList', () => ({ __esModule: true, default: ({ assets, onAssetClick }: { assets: Asset[]; onAssetClick: (asset: Asset) => void }) =>
  <div>{assets.map(item => <button key={item.id} aria-label={item.name} onClick={() => onAssetClick(item)} data-testid={`asset-owner-${item.id}`}>{item.owner}</button>)}</div> }));
jest.mock('@/components/assets/AssetAddModal', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/assets/AssetEditModal', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/assets/AssetHistoryModal', () => ({ __esModule: true, default: ({ onRetryHoldings }: { onRetryHoldings: () => void }) =>
  <button onClick={onRetryHoldings}>보유 재시도</button> }));
jest.mock('@/components/common/ModalOverlay', () => ({ __esModule: true, default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

import AssetsPage from '@/app/assets/page';
import { subscribeToAssets } from '@/lib/assetService';
import { refreshAllMarketValues } from '@/features/portfolio/application/marketRefresh';
import { readPreviousAssetDailySummary } from '@/platform/read-model/assetDailyChangeReadModel';
import { writeAssetOwnerProfileSnapshot, writeAssetSnapshot, writeDailyAssetChangeSnapshot } from '@/features/portfolio/application/portfolioReadSnapshot';
import { ALL_MEMBERS_OPTION } from '@/lib/assets/memberOptions';

const profile = (profileId: string, displayName: string, overrides: Partial<AssetOwnerProfileView> = {}): AssetOwnerProfileView => ({
  profileId, householdId: 'house-1', displayName, profileType: 'dependent', selectionVisibility: 'visible', lifecycleState: 'active', aggregateVersion: 1, ...overrides,
});
const profiles = [profile('p-a', '가람', { profileType: 'member' }), profile('p-hidden', '숨긴 명의', { selectionVisibility: 'hidden' }), profile('p-archived', '보관 명의', { lifecycleState: 'archived' })];
const dependent = profile('p-child', '다온');
const asset = (id: string, currentBalance: number, profileId?: string): Asset => ({
  id, aggregateVersion: 1, householdId: 'house-1', name: id, type: 'savings', ownerRef: profileId ? { kind: 'profile', profileId } : { kind: 'household' }, currentBalance, currency: 'KRW', isActive: true, order: 0, createdAt: new Date('2026-09-01'), updatedAt: new Date('2026-09-06'),
});
const assets = [asset('a', 1000, 'p-a'), asset('child', 2000, 'p-child'), asset('joint', 300)];
let publishAssets: (assets: Asset[]) => void;
let publishProfiles: (profiles: AssetOwnerProfileView[]) => void;
let resolvePrevious: (value: PreviousAssetDailySummary | undefined) => void;

describe('[AST-009][T-AST-011] 실제 AssetsPage·명의자 command·일간 cache 연결', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-09-06T03:00:00Z'));
    window.localStorage.clear();
    mockHouseholdId = 'house-1';
    mockAdminView = null;
    jest.mocked(refreshAllMarketValues).mockClear();
    mockCommand.mockReset().mockResolvedValue(dependent);
    mockProfiles.mockReset().mockImplementation((_householdId: string, listener: typeof publishProfiles) => { publishProfiles = listener; return jest.fn(); });
    jest.mocked(subscribeToAssets).mockReset().mockImplementation((listener, _cache, source) => {
      publishAssets = next => { listener(next); source?.(next, { fromCache: false }); };
      return jest.fn();
    });
    jest.mocked(readPreviousAssetDailySummary).mockReset().mockImplementation(() => new Promise(resolve => { resolvePrevious = resolve; }));
  });
  afterEach(() => { cleanup(); jest.useRealTimers(); });

  it.each([{ rows: assets }, { rows: [] }])('원본 $rows.length건의 서버 확인은 시세를 갱신하고 자산·일간 캐시를 다시 쓰지 않는다', async ({ rows }) => {
    render(<AssetsPage />);
    const source = jest.mocked(subscribeToAssets).mock.calls[0][2]!;
    const write = jest.spyOn(Storage.prototype, 'setItem');
    try {
      await act(async () => {
        resolvePrevious({ localDate: '2026-09-05', total: 3000, byOwnerRefKey: {} });
        source(rows, { fromCache: true });
      });
      expect(write).toHaveBeenCalledWith(expect.stringContaining('.assets.'), expect.any(String));
      expect(write).toHaveBeenCalledWith(expect.stringContaining('.asset-daily-change.'), expect.any(String));
      expect(refreshAllMarketValues).not.toHaveBeenCalled();
      write.mockClear();
      await act(async () => source(rows, { fromCache: false }));
      expect(refreshAllMarketValues).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it('명의자 이름 조합 중 Enter는 제출하지 않고 이전 등록이 완료돼도 다음 초안을 유지한다', async () => {
    let resolve!: (value: AssetOwnerProfileView) => void;
    mockCommand.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    render(<AssetsPage />);
    act(() => publishAssets(assets));
    fireEvent.click(screen.getByRole('button', { name: '자산 명의자 추가' }));
    const name = screen.getByLabelText('명의자 이름');
    fireEvent.change(name, { target: { value: '다오' } });
    fireEvent.keyDown(name, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(name, { key: 'Enter', keyCode: 229 });
    expect(mockCommand).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: '다온' } });
    fireEvent.keyDown(name, { key: 'Enter' });
    expect(mockCommand).toHaveBeenCalledWith('access.create-asset-owner-profile.v1', { displayName: '다온' }, { householdId: 'house-1' });
    fireEvent.change(name, { target: { value: '라온' } });
    await act(async () => resolve(dependent));
    expect(name).toHaveValue('라온');
    await act(async () => { fireEvent.keyDown(name, { key: 'Enter' }); });
    expect(name).toHaveValue('');
    expect(mockCommand).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('[ADM-004][JOB-AST-001] 관리자=%s도 첫 서버 자산 확인 뒤 한 번 갱신하고 후속 snapshot으로 반복하지 않는다', async administrator => {
    mockAdminView = administrator ? { householdId: 'house-1', householdName: '관리 대상' } : null;
    render(<AssetsPage />);
    const source = jest.mocked(subscribeToAssets).mock.calls[0][2]!;
    await act(async () => source(assets, { fromCache: true }));
    expect(refreshAllMarketValues).not.toHaveBeenCalled();
    await act(async () => publishAssets(assets));
    expect(refreshAllMarketValues).toHaveBeenCalledTimes(1);
    await act(async () => publishAssets(assets.map(item => ({ ...item, currentBalance: item.currentBalance + 1 }))));
    expect(refreshAllMarketValues).toHaveBeenCalledTimes(1);
  });

  it('보유 종목 재시도는 정상 자산 구독과 시세 갱신을 반복하지 않는다', async () => {
    render(<AssetsPage />);
    await act(async () => publishAssets([{ ...assets[0], type: 'stock' }]));
    fireEvent.click(screen.getByTestId('asset-owner-a'));
    const previous = mockHoldings.mock.calls.at(-1)[2];
    fireEvent.click(screen.getByRole('button', { name: '보유 재시도' }));
    expect(mockHoldings).toHaveBeenLastCalledWith('house-1', true, previous + 1);
    expect(subscribeToAssets).toHaveBeenCalledTimes(1);
    expect(refreshAllMarketValues).toHaveBeenCalledTimes(1);
  });

  it('서울 자정 뒤 복귀하면 이전 변동액을 지우고 바뀐 날짜의 전일 요약만 한 번 다시 읽는다', async () => {
    render(<AssetsPage />);
    await act(async () => {
      publishAssets(assets);
      resolvePrevious({ localDate: '2026-09-05', total: 3000, byOwnerRefKey: {} });
    });
    expect(screen.getByText(/% \(300원\)/)).toBeVisible();
    jest.setSystemTime(new Date('2026-09-06T15:00:01Z'));
    fireEvent.focus(window);
    fireEvent(window, new Event('pageshow'));
    expect(screen.queryByText(/% \(300원\)/)).not.toBeInTheDocument();
    expect(readPreviousAssetDailySummary).toHaveBeenCalledTimes(2);
    expect(readPreviousAssetDailySummary).toHaveBeenLastCalledWith('house-1', '2026-09-07');
    await act(async () => resolvePrevious({ localDate: '2026-09-06', total: 3100, byOwnerRefKey: {} }));
    expect(screen.getByText(/% \(200원\)/)).toBeVisible();
    expect(subscribeToAssets).toHaveBeenCalledTimes(1);
    expect(refreshAllMarketValues).toHaveBeenCalledTimes(1);
  });

  it('canonical 자산의 profileId로 표시 이름을 연결하고 프로필 이름 변경을 자산 재조회 없이 반영한다', async () => {
    render(<AssetsPage />);
    await act(async () => {
      publishAssets([...assets, asset('archived-owner', 50, 'p-archived')]);
      publishProfiles([...profiles, dependent]);
    });
    expect(screen.getByTestId('asset-owner-a')).toHaveTextContent('가람');
    expect(screen.getByTestId('asset-owner-child')).toHaveTextContent('다온');
    expect(screen.getByTestId('asset-owner-archived-owner')).toHaveTextContent('보관 명의');
    expect(screen.queryByRole('button', { name: '보관 명의' })).not.toBeInTheDocument();
    const subscriptionCount = jest.mocked(subscribeToAssets).mock.calls.length;
    await act(async () => { publishProfiles([profile('p-a', '새 이름'), dependent]); });
    expect(screen.getByTestId('asset-owner-a')).toHaveTextContent('새 이름');
    expect(subscribeToAssets).toHaveBeenCalledTimes(subscriptionCount);
  });

  it('dependent 추가는 실제 command를 호출하고 profileId 필터의 총액·변동을 함께 전환한다', async () => {
    render(<AssetsPage />);
    await act(async () => {
      publishAssets(assets); publishProfiles(profiles);
      resolvePrevious({ localDate: '2026-09-05', total: 3000, byOwnerRefKey: { 'profile:p-a': 900, 'profile:p-child': 1800, household: 300 } });
    });
    expect(screen.getByText(/3,300/)).toBeInTheDocument();
    expect(screen.getByText(/% \(300원\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '가람' }));
    expect(screen.getByText(/1,000/)).toBeInTheDocument();
    expect(screen.getByText(/% \(100원\)/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '숨긴 명의' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '보관 명의' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '자산 명의자 추가' }));
    fireEvent.change(screen.getByPlaceholderText('이름'), { target: { value: '다온' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '추가' })); });
    expect(mockCommand).toHaveBeenCalledWith('access.create-asset-owner-profile.v1', { displayName: '다온' }, { householdId: 'house-1' });
    await act(async () => { publishProfiles([...profiles, dependent]); });
    expect(screen.queryByRole('button', { name: /삭제|보관/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '닫기' }));
    fireEvent.click(screen.getByRole('button', { name: '다온' }));
    expect(screen.getByText(/2,000/)).toBeInTheDocument();
    expect(screen.getByText(/% \(200원\)/)).toBeInTheDocument();
    expect(screen.queryByText(/% \(100원\)/)).not.toBeInTheDocument();
    expect(readPreviousAssetDailySummary).toHaveBeenCalledTimes(1);
  });

  it('같은 서울 날짜 재진입은 cache를 먼저 표시하고 다음 날짜·다른 가구 재진입은 이전 변동을 표시하지 않는다', async () => {
    writeAssetSnapshot('house-1', assets);
    writeAssetOwnerProfileSnapshot('house-1', [...profiles, dependent]);
    writeDailyAssetChangeSnapshot('house-1', { [ALL_MEMBERS_OPTION]: 321, 'p-a': 123, 'p-child': 198 });
    const first = render(<AssetsPage />);
    expect(screen.getByText(/% \(321원\)/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '보관 명의' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '가람' }));
    expect(screen.getByText(/% \(123원\)/)).toBeInTheDocument();
    first.unmount();
    const sameDate = render(<AssetsPage />);
    expect(screen.getByText(/% \(321원\)/)).toBeInTheDocument();
    await act(async () => {
      publishAssets(assets); publishProfiles([...profiles, dependent]);
      resolvePrevious({ localDate: '2026-09-05', total: 3000, byOwnerRefKey: { 'profile:p-a': 900, 'profile:p-child': 1800 } });
    });
    expect(screen.getByText(/% \(300원\)/)).toBeInTheDocument();
    expect(screen.queryByText(/% \(321원\)/)).not.toBeInTheDocument();
    sameDate.unmount();
    jest.setSystemTime(new Date('2026-09-06T15:00:01Z'));
    const nextDate = render(<AssetsPage />);
    expect(screen.getByText(/3,300/)).toBeInTheDocument();
    expect(screen.queryByText(/% \(/)).not.toBeInTheDocument();
    mockHouseholdId = 'house-2';
    nextDate.rerender(<AssetsPage />);
    expect(screen.queryByText(/3,300/)).not.toBeInTheDocument();
    expect(screen.queryByText(/% \(/)).not.toBeInTheDocument();
    expect(readPreviousAssetDailySummary).toHaveBeenLastCalledWith('house-2', '2026-09-07');
  });
  it('최초 자산 조회 실패는 합계를 0으로 확정하지 않고 재시도한 성공을 표시한다', () => {
    render(<AssetsPage />);
    act(() => jest.mocked(subscribeToAssets).mock.calls[0][3]?.(new Error('offline')));
    expect(screen.getByRole('alert')).toHaveTextContent('자산 목록을 불러오지 못했습니다.');
    expect(screen.queryByText('총 자산')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    act(() => publishAssets(assets));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('asset-owner-a')).toBeInTheDocument();
    act(() => jest.mocked(subscribeToAssets).mock.calls.at(-1)?.[3]?.(new Error('offline again')));
    expect(screen.getByTestId('asset-owner-a')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(jest.mocked(subscribeToAssets).mock.calls.at(-1)?.[1]).toEqual(assets);
  });

});

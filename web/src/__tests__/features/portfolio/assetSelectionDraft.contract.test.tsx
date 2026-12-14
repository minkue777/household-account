import { setClientSessionScope, clearClientSessionScope } from '@/composition/clientSessionScope';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import AssetAddModal from '@/components/assets/AssetAddModal';
import { addAsset, addStockHolding } from '@/lib/assetService';
import { portfolioQueries } from '@/features/portfolio/application/portfolioQueries';
import type { StockSearchState } from '@/components/assets/HoldingSearchForm';
import type { StockPriceInfo, StockSearchResult } from '@/types/asset';

const mockShowAlert = jest.fn().mockResolvedValue(undefined);
jest.mock('@/lib/assetService', () => ({ addAsset: jest.fn(), addStockHolding: jest.fn(), addCryptoHolding: jest.fn() }));
jest.mock('@/contexts/AppDialogContext', () => ({ useAppDialog: () => ({ showAlert: mockShowAlert }) }));
jest.mock('@/features/portfolio/application/portfolioQueries', () => ({ portfolioQueries: {
  searchStocks: jest.fn().mockResolvedValue([]), searchCrypto: jest.fn().mockResolvedValue([]), getStockQuote: jest.fn(), getCryptoQuote: jest.fn(),
} }));
jest.mock('@/components/assets/HoldingSearchForm', () => ({ __esModule: true, default: ({ state, onAdd }: { state: StockSearchState; onAdd: () => void }) => <div>
  <button onClick={() => state.selectStock({ code: 'A', name: '주식 A', market: 'KRX' })}>A 선택</button>
  <button onClick={() => state.selectStock({ code: 'B', name: '주식 B', market: 'KRX' })}>B 선택</button>
  <button onClick={() => state.setSearchQuery('')}>선택 취소</button>
  <button onClick={() => state.setQuantityInput('3')}>수량 입력</button>
  <button onClick={onAdd}>초안에 종목 추가</button>
  <output data-testid="quote">{state.selectedStock?.code}:{state.currentPrice ?? '없음'}</output>
</div> }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const owners = [{ key: 'child', label: '라온', ownerRef: { kind: 'profile' as const, profileId: 'child' } }];
const quote = (instrument: StockSearchResult, price: number): StockPriceInfo => ({ ...instrument, price, change: 0, changePercent: 0, previousClose: price, currency: 'KRW', priceScale: 1 });

beforeEach(() => { jest.clearAllMocks(); (addAsset as jest.Mock).mockResolvedValue('account'); (addStockHolding as jest.Mock).mockResolvedValue('holding'); });

test('[HOLD-001] A→B 역순 시세 응답과 명의 목록 재조회가 B 종목 초안·실제 제출 값을 바꾸지 않는다', async () => {
  const a = deferred<StockPriceInfo>();
  const b = deferred<StockPriceInfo>();
  (portfolioQueries.getStockQuote as jest.Mock).mockImplementation(stock => stock.code === 'A' ? a.promise : b.promise);
  const props = { isOpen: true, onClose: jest.fn(), defaultType: 'stock' as const, defaultOwnerKey: 'child', ownerOptions: owners };
  const { rerender } = render(<AssetAddModal {...props} />);
  fireEvent.change(screen.getByPlaceholderText('예: 주식계좌, ISA, 연금저축'), { target: { value: '라온 주식' } });
  fireEvent.click(screen.getByText('A 선택'));
  fireEvent.click(screen.getByText('B 선택'));
  await act(async () => b.resolve(quote({ code: 'B', name: '주식 B', market: 'KRX' }, 200)));
  await act(async () => a.resolve(quote({ code: 'A', name: '주식 A', market: 'KRX' }, 100)));
  expect(screen.getByTestId('quote')).toHaveTextContent('B:200');
  rerender(<AssetAddModal {...props} ownerOptions={owners.map(owner => ({ ...owner }))} />);
  expect(screen.getByDisplayValue('라온 주식')).toBeInTheDocument();
  expect(screen.getByTestId('quote')).toHaveTextContent('B:200');
  fireEvent.click(screen.getByText('수량 입력'));
  fireEvent.click(screen.getByText('초안에 종목 추가'));
  fireEvent.click(screen.getByRole('button', { name: '추가' }));
  await waitFor(() => expect(addStockHolding).toHaveBeenCalledWith(expect.objectContaining({ assetId: 'account', stockCode: 'B', quantity: 3, currentPrice: 200 }), expect.any(Object)));
  expect(addAsset).toHaveBeenCalledWith(expect.objectContaining({ name: '라온 주식', ownerRef: owners[0].ownerRef }), expect.any(String), undefined);
});

test('[AST-001] 편집 중 삭제된 명의를 가구 명의로 바꿔 저장하지 않는다', async () => {
  const props = { isOpen: true, onClose: jest.fn(), defaultType: 'savings' as const, defaultOwnerKey: 'child', ownerOptions: owners };
  const { rerender } = render(<AssetAddModal {...props} />);
  fireEvent.change(screen.getByPlaceholderText('예: 비상금 통장, 체크카드'), { target: { value: '라온 적금' } });
  rerender(<AssetAddModal {...props} ownerOptions={[{ key: 'household', label: '가구', ownerRef: { kind: 'household' } }]} />);
  fireEvent.click(screen.getByRole('button', { name: '추가' }));
  await waitFor(() => expect(mockShowAlert).toHaveBeenCalledWith(expect.stringContaining('명의를 다시 선택')));
  expect(addAsset).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue('라온 적금')).toBeInTheDocument();
});

test('[HOLD-001] 닫은 편집의 시세 응답은 다시 연 창으로 돌아오지 않는다', async () => {
  const pending = deferred<StockPriceInfo>();
  (portfolioQueries.getStockQuote as jest.Mock).mockReturnValue(pending.promise);
  const props = { isOpen: true, onClose: jest.fn(), defaultType: 'stock' as const, ownerOptions: owners };
  const { rerender } = render(<AssetAddModal {...props} />);
  fireEvent.click(screen.getByText('A 선택'));
  rerender(<AssetAddModal {...props} isOpen={false} />);
  rerender(<AssetAddModal {...props} />);
  await act(async () => pending.resolve(quote({ code: 'A', name: '주식 A', market: 'KRX' }, 100)));
  expect(screen.getByTestId('quote')).toHaveTextContent(':없음');
});

test('여러 종목의 저장을 순차 확인하고 실패 후 같은 계좌의 남은 종목만 재시도한다', async () => {
  const onClose = jest.fn();
  const first = deferred<string>();
  jest.mocked(addStockHolding)
    .mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce('position-b');
  render(<AssetAddModal isOpen onClose={onClose} defaultType="stock" ownerOptions={owners} />);
  fireEvent.change(screen.getByPlaceholderText('예: 주식계좌, ISA, 연금저축'), { target: { value: '계좌' } });
  for (const code of ['A', 'B']) {
    fireEvent.click(screen.getByText(code + ' 선택'));
    fireEvent.click(screen.getByText('수량 입력'));
    fireEvent.click(screen.getByText('초안에 종목 추가'));
  }
  fireEvent.click(screen.getByRole('button', { name: '추가' }));
  await waitFor(() => expect(addStockHolding).toHaveBeenCalledTimes(1));
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => first.resolve('position-a'));
  expect(await screen.findByRole('button', { name: '남은 항목 저장' })).toBeEnabled();
  expect(screen.queryByText('주식 A')).not.toBeInTheDocument();
  expect(screen.getByText('주식 B')).toBeVisible();
  const calls = jest.mocked(addStockHolding).mock.calls;
  fireEvent.click(screen.getByRole('button', { name: '남은 항목 저장' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(addAsset).toHaveBeenCalledTimes(1);
  expect(calls.map(([row]) => row.stockCode)).toEqual(['A', 'B', 'B']);
  expect(calls[1][1]).toBe(calls[2][1]);
});

test('계좌 생성 응답이 유실되면 최초 요청과 같은 계좌 ID·입력으로 확인한 뒤 종목을 이어 저장한다', async () => {
  const onClose = jest.fn();
  jest.mocked(addAsset).mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce('account');
  render(<AssetAddModal isOpen onClose={onClose} defaultType="stock" ownerOptions={owners} />);
  fireEvent.change(screen.getByPlaceholderText('예: 주식계좌, ISA, 연금저축'), { target: { value: '계좌' } });
  fireEvent.click(screen.getByText('A 선택'));
  fireEvent.click(screen.getByText('수량 입력'));
  fireEvent.click(screen.getByText('초안에 종목 추가'));
  fireEvent.click(screen.getByRole('button', { name: '추가' }));
  await waitFor(() => expect(mockShowAlert).toHaveBeenCalled());
  expect(onClose).not.toHaveBeenCalled();
  expect(addStockHolding).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '추가' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  const [first, retry] = jest.mocked(addAsset).mock.calls;
  expect(first[1]).toEqual(expect.any(String));
  expect(retry).toEqual(first);
  expect(addStockHolding).toHaveBeenCalledTimes(1);
});


test.each([true, false])('계좌 생성 중 가구가 바뀌면 옛 응답이 새 가구의 종목·알림을 만들지 않는다 (성공 %s)', async success => {
  const pending = deferred<string>();
  const onClose = jest.fn();
  jest.mocked(addAsset).mockReturnValueOnce(success ? pending.promise : pending.promise.then(() => { throw new Error('old session'); }));
  setClientSessionScope({ householdId: 'before', memberId: 'old', principalUid: 'uid', sessionGeneration: 1 });
  try {
    const form = <AssetAddModal isOpen onClose={onClose} defaultType="stock" ownerOptions={owners} />;
    const { rerender } = render(form);
    fireEvent.change(screen.getByPlaceholderText('예: 주식계좌, ISA, 연금저축'), { target: { value: '이전 계좌' } });
    fireEvent.click(screen.getByText('A 선택'));
    fireEvent.click(screen.getByText('수량 입력'));
    fireEvent.click(screen.getByText('초안에 종목 추가'));
    fireEvent.click(screen.getByRole('button', { name: '추가' }));
    setClientSessionScope({ householdId: 'after', memberId: 'new', principalUid: 'uid', sessionGeneration: 2 });
    await act(async () => pending.resolve('old-account'));
    expect(addStockHolding).not.toHaveBeenCalled();
    expect(mockShowAlert).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    rerender(<AssetAddModal isOpen onClose={onClose} defaultType="stock" ownerOptions={owners} />);
    expect(screen.getByPlaceholderText('예: 주식계좌, ISA, 연금저축')).toHaveValue('');
    expect(screen.queryByText('주식 A')).not.toBeInTheDocument();
  } finally {
    clearClientSessionScope();
  }
});

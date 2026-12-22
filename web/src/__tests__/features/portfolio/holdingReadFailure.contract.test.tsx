import { fireEvent, render, screen, within } from '@testing-library/react';
import AssetHistoryModal from '@/components/assets/AssetHistoryModal';
import type { Asset, StockHolding } from '@/types/asset';
jest.mock('@/lib/assetService', () => ({ addStockHolding: jest.fn(), addCryptoHolding: jest.fn(), refreshAssetMarketValues: jest.fn() }));
jest.mock('@/features/portfolio/application/portfolioQueries', () => ({ portfolioQueries: {
  searchStocks: jest.fn(), getStockQuote: jest.fn(), searchCrypto: jest.fn(), getCryptoQuote: jest.fn(),
} }));
jest.mock('@/contexts/AppDialogContext', () => ({ useAppDialog: () => ({ showAlert: jest.fn() }) }));

const asset: Asset = { id: 'account', aggregateVersion: 1, householdId: 'house', name: '주식', type: 'stock', currentBalance: 10000,
  currency: 'KRW', isActive: true, order: 0, createdAt: new Date(), updatedAt: new Date() };
const holding: StockHolding = { id: 'position', aggregateVersion: 1, householdId: 'house', assetId: 'account', holdingType: 'cash',
  stockCode: 'cash', stockName: '현금', quantity: 1, currentPrice: 12345, market: 'KRX', createdAt: new Date(), updatedAt: new Date() };

test('미국 주식은 원화 시세와 평가액을 각각 원 단위로 표시하고 손익 계산에는 원 시세를 쓴다', () => {
  const stock: StockHolding = { ...holding, holdingType: 'stock', market: 'US', stockName: '미국 종목',
    stockCode: 'US:AAA', currentPrice: 12345.6789, avgPrice: 12000, quantity: 10 };
  render(<AssetHistoryModal isOpen asset={{ ...asset, initialInvestment: 120000 }} onClose={jest.fn()} onEditAsset={jest.fn()}
    stockHoldings={[stock]} cryptoHoldings={[]} stockHoldingsReady cryptoHoldingsReady />);
  expect(screen.getByLabelText('평가금액')).toHaveTextContent(/^123,457원$/);
  expect(screen.getByText('+3,457원')).toBeVisible();
  const row = screen.getByRole('button', { name: /미국 종목/ });
  expect(row).toHaveTextContent('123,457원');
  expect(row).toHaveTextContent('+2.88%');
  fireEvent.click(row);
  const editor = within(screen.getByRole('button', { name: /미국 종목/, expanded: true }));
  expect(editor.getByText('미국 · AAA')).toBeVisible();
  expect(editor.getByText('현재가')).toBeVisible();
  expect(editor.getByText((_, element) => element?.textContent === '12,346원')).toBeVisible();
  expect(screen.getByLabelText('평단')).toHaveValue('12,000');
  fireEvent.click(screen.getByRole('button', { name: '취소' }));
  expect(screen.getByRole('button', { name: /미국 종목/ })).toHaveTextContent('123,457원');
});

function openHolding(name: RegExp) {
  const row = screen.getByRole('button', { name, expanded: false });
  fireEvent.click(row);
}

test.each(['stock', 'crypto'] as const)('%s 편집은 계좌와 목록을 유지하고 선택한 행 하나만 펼친다', type => {
  const first = { id: 'first', aggregateVersion: 1, householdId: 'house', assetId: asset.id,
    quantity: 2, avgPrice: 12000, currentPrice: 12345, createdAt: new Date(), updatedAt: new Date() };
  const second = { ...first, id: 'second', quantity: 3, currentPrice: 25000 };
  const account = { ...asset, type, name: '투자 계좌' };
  const onClose = jest.fn();
  render(<AssetHistoryModal isOpen asset={account} onClose={onClose} onEditAsset={jest.fn()}
    stockHoldings={type === 'stock' ? [
      { ...first, market: 'US', stockCode: 'US:AAA', stockName: '첫 항목' },
      { ...second, market: 'US', stockCode: 'US:BBB', stockName: '둘째 항목' },
    ] : []}
    cryptoHoldings={type === 'crypto' ? [
      { ...first, marketCode: 'KRW-AAA', coinName: '첫 항목' },
      { ...second, marketCode: 'KRW-BBB', coinName: '둘째 항목' },
    ] : []}
    stockHoldingsReady cryptoHoldingsReady />);

  const dialog = screen.getByRole('dialog', { name: account.name });
  const modal = within(dialog);
  const placeholder = type === 'stock' ? '종목명 입력' : '코인명 입력';
  const search = modal.getByPlaceholderText(placeholder);
  const expectAccount = () => {
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(dialog).toHaveAccessibleName(account.name);
    expect(modal.getByRole('heading', { name: account.name })).toBeVisible();
    expect(modal.getByRole('definition', { name: '평가금액' })).toHaveTextContent('99,690원');
    expect(modal.getByPlaceholderText(placeholder)).toBe(search);
    expect(search).toBeVisible();
    if (type === 'stock') expect(modal.getByRole('group', { name: '보유 항목 추가 방식' })).toBeVisible();
    expect(modal.getByRole('button', { name: '시세 갱신' })).toBeVisible();
    expect(modal.getByRole('button', { name: '자산 수정' })).toBeVisible();
  };
  const expectCollapsed = () => {
    expectAccount();
    expect(modal.getByRole('button', { name: /첫 항목/, expanded: false })).toHaveTextContent('수량 2');
    expect(modal.getByRole('button', { name: /둘째 항목/, expanded: false })).toHaveTextContent('수량 3');
    expect(modal.queryByRole('button', { name: '저장' })).not.toBeInTheDocument();
  };

  expectCollapsed();
  openHolding(/첫 항목/);
  expectAccount();
  expect(modal.getByRole('button', { name: /둘째 항목/, expanded: false })).toBeVisible();
  const expanded = modal.getByRole('button', { name: /첫 항목/, expanded: true });
  expect(expanded).toBeVisible();
  expect(expanded).toHaveFocus();
  expect(expanded).toHaveAccessibleName(/현재가/);
  expect(expanded).toHaveTextContent(/현재가\s*12,345원/);
  expect(expanded.querySelector('svg')).toBeNull();
  const quantity = modal.getByLabelText('수량');
  expect(quantity).toHaveValue('2');
  expect(modal.getByLabelText(type === 'stock' ? '평단' : '평단 매수가')).toHaveValue('12,000');
  if (type === 'stock') expect(modal.getByLabelText('종목명')).toHaveValue('첫 항목');
  for (const name of ['삭제', '저장', '취소']) {
    expect(modal.getByRole('button', { name })).toBeEnabled();
  }
  fireEvent.change(quantity, { target: { value: '9' } });
  expect(quantity).toHaveValue('9');
  fireEvent.click(within(expanded).getByText('12,345원'));
  expectCollapsed();
  expect(modal.getByRole('button', { name: /첫 항목/ })).toHaveFocus();

  openHolding(/첫 항목/);
  expect(modal.getByLabelText('수량')).toHaveValue('2');
  fireEvent.change(modal.getByLabelText('수량'), { target: { value: '8' } });
  openHolding(/둘째 항목/);
  expectAccount();
  expect(modal.getByRole('button', { name: /첫 항목/, expanded: false })).toHaveTextContent('수량 2');
  expect(modal.getByRole('button', { name: /둘째 항목/, expanded: true })).toHaveTextContent(/현재가\s*25,000원/);
  expect(modal.getByLabelText('수량')).toHaveValue('3');
  fireEvent.click(modal.getByRole('button', { name: '취소' }));
  expectCollapsed();
  expect(modal.getByRole('button', { name: /둘째 항목/ })).toHaveFocus();
  expect(onClose).not.toHaveBeenCalled();
});

test('한글 조합 중에는 Esc를 무시하고 조합이 끝나면 Esc로 편집 행만 접는다', () => {
  const onClose = jest.fn();
  render(<AssetHistoryModal isOpen asset={asset} onClose={onClose} onEditAsset={jest.fn()}
    stockHoldings={[holding]} cryptoHoldings={[]} stockHoldingsReady cryptoHoldingsReady />);
  openHolding(/현금/);
  const name = screen.getByLabelText('종목명');
  name.focus();
  fireEvent.keyDown(name, { key: 'Escape', isComposing: true });
  expect(name).toHaveFocus();
  fireEvent.keyDown(name, { key: 'Escape' });
  expect(screen.getByRole('button', { name: /현금/, expanded: false })).toHaveFocus();
  expect(onClose).not.toHaveBeenCalled();
});

test.each(['stock', 'crypto'] as const)('최초 %s 조회 실패는 0원·빈 보유를 표시하지 않고 실제 빈 성공에서만 표시한다', type => {
  const retry = jest.fn();
  const props = { isOpen: true, onClose: jest.fn(), onEditAsset: jest.fn(), asset: { ...asset, type }, stockHoldings: [], cryptoHoldings: [],
    stockHoldingsReady: false, cryptoHoldingsReady: false, onRetryHoldings: retry };
  const view = render(<AssetHistoryModal {...props} stockHoldingsError={new Error('offline')} cryptoHoldingsError={new Error('offline')} />);
  expect(screen.getByLabelText('평가금액')).toHaveTextContent(/^확인 불가$/);
  expect(screen.queryByText(/보유 (항목|코인)이 없습니다/)).not.toBeInTheDocument();
  expect(screen.getByLabelText('평가금액')).not.toHaveTextContent(/^0원$/);
  fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
  expect(retry).toHaveBeenCalledTimes(1);
  view.rerender(<AssetHistoryModal {...props} stockHoldingsReady cryptoHoldingsReady />);
  expect(screen.getByLabelText('평가금액')).toHaveTextContent(/^0원$/);
  expect(screen.getByText(/보유 (항목|코인)이 없습니다/)).toBeInTheDocument();
});

test('이전 보유 자료가 있으면 실패 후에도 마지막 평가액을 유지한다', () => {
  render(<AssetHistoryModal isOpen asset={asset} onClose={jest.fn()} onEditAsset={jest.fn()} stockHoldings={[holding]} cryptoHoldings={[]}
    stockHoldingsReady cryptoHoldingsReady stockHoldingsError={new Error('offline')} />);
  expect(screen.getByLabelText('평가금액')).toHaveTextContent(/^12,345원$/);
  expect(screen.getByRole('alert')).toHaveTextContent('마지막 확인값');
  expect(screen.getByText('현금')).toBeInTheDocument();
});

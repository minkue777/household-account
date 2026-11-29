import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AssetAddModal from '@/components/assets/AssetAddModal';
import { addAsset } from '@/lib/assetService';
import { portfolioQueries } from '@/features/portfolio/application/portfolioQueries';
import type { PortfolioQuoteQueryResult } from '@/platform/functions-api';

jest.mock('@/lib/assetService', () => ({ addAsset: jest.fn(), addStockHolding: jest.fn(), addCryptoHolding: jest.fn() }));
jest.mock('@/contexts/AppDialogContext', () => ({ useAppDialog: () => ({ showAlert: jest.fn() }) }));
jest.mock('@/features/portfolio/application/portfolioQueries', () => ({ portfolioQueries: {
  searchStocks: jest.fn(), searchCrypto: jest.fn(), getPhysicalGoldQuote: jest.fn(),
} }));

const quote: PortfolioQuoteQueryResult = {
  instrument: { market: 'PHYSICAL_GOLD', code: 'KRX-GOLD-SPOT', name: 'KRX 금 현물', instrumentType: 'gold', priceScale: 1 },
  priceInWon: 517_123.6, observedAt: '2026-11-29T01:00:00Z', provider: 'naver-krx-gold-market',
};
const props = {
  isOpen: true, onClose: jest.fn(), defaultType: 'gold' as const,
  ownerOptions: [{ key: 'child', label: '지운', ownerRef: { kind: 'profile' as const, profileId: 'child' } }],
};
const submit = () => screen.getByRole('button', { name: '추가' });
function fillName() {
  fireEvent.change(screen.getByPlaceholderText('예: KRX 금현물, 금통장'), { target: { value: '돌반지' } });
}
beforeEach(() => {
  jest.clearAllMocks();
  (addAsset as jest.Mock).mockResolvedValue('gold-account');
  (portfolioQueries.getPhysicalGoldQuote as jest.Mock).mockResolvedValue(quote);
});

test('[AST-001][GOLD-001] 최초 등록은 양수 수량을 받고 소수점 돈·원 단위 평가액·명의·메모를 함께 저장한다', async () => {
  render(<AssetAddModal {...props} />);
  fillName();
  expect(screen.queryByText('현재 금액')).not.toBeInTheDocument();
  await screen.findByText('517,124원');
  for (const value of ['', '0', '.']) {
    fireEvent.change(screen.getByLabelText('보유량 (돈)'), { target: { value } });
    expect(submit()).toBeDisabled();
    fireEvent.click(submit());
  }
  expect(addAsset).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('보유량 (돈)'), { target: { value: '2.5' } });
  fireEvent.change(screen.getByPlaceholderText('메모 입력'), { target: { value: '돌 선물' } });
  expect(screen.getByLabelText('평가 금액')).toHaveTextContent('1,292,809원');
  fireEvent.click(submit());
  await waitFor(() => expect(addAsset).toHaveBeenCalledWith(expect.objectContaining({
    name: '돌반지', type: 'gold', subType: '실물', quantity: 2.5, currentBalance: 1_292_809,
    ownerRef: props.ownerOptions[0].ownerRef, memo: '돌 선물',
  })));
});

test('[GOLD-001] 조회 실패 때 0원으로 등록하지 않고 재조회해도 입력 수량을 보존한다', async () => {
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  (portfolioQueries.getPhysicalGoldQuote as jest.Mock).mockRejectedValueOnce(new Error('quote unavailable'));
  try {
    render(<AssetAddModal {...props} />);
    fillName();
    fireEvent.change(screen.getByLabelText('보유량 (돈)'), { target: { value: '0.5' } });
    await screen.findByText('현재 시세를 불러오지 못했습니다. 새로고침해 주세요.');
    expect(submit()).toBeDisabled();
    expect(addAsset).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '새로고침' }));
    await waitFor(() => expect(submit()).toBeEnabled());
    expect(screen.getByLabelText('보유량 (돈)')).toHaveValue('0.5');
    fireEvent.click(submit());
    await waitFor(() => expect(addAsset).toHaveBeenCalledWith(expect.objectContaining({ quantity: 0.5, currentBalance: 258_562 })));
  } finally { error.mockRestore(); }
});

test('[GOLD-001] 금 주식으로 변경하면 늦은 실물 시세·수량을 제출하지 않는다', async () => {
  let resolve!: (value: PortfolioQuoteQueryResult) => void;
  (portfolioQueries.getPhysicalGoldQuote as jest.Mock).mockReturnValue(new Promise<PortfolioQuoteQueryResult>(done => { resolve = done; }));
  render(<AssetAddModal {...props} />);
  fillName();
  fireEvent.change(screen.getByLabelText('보유량 (돈)'), { target: { value: '2' } });
  expect(submit()).toBeDisabled();
  fireEvent.click(screen.getAllByRole('button', { name: '주식' }).at(-1)!);
  await act(async () => resolve(quote));
  expect(screen.queryByLabelText('보유량 (돈)')).not.toBeInTheDocument();
  fireEvent.click(submit());
  await waitFor(() => expect(addAsset).toHaveBeenCalledTimes(1));
  expect((addAsset as jest.Mock).mock.calls[0][0]).toMatchObject({ type: 'gold', subType: '주식', currentBalance: 0 });
  expect((addAsset as jest.Mock).mock.calls[0][0]).not.toHaveProperty('quantity');
});

test('[GOLD-001] 창을 닫고 다시 열면 이전 입력과 늦은 시세를 재사용하지 않는다', async () => {
  let resolve!: (value: PortfolioQuoteQueryResult) => void;
  (portfolioQueries.getPhysicalGoldQuote as jest.Mock).mockReturnValueOnce(new Promise<PortfolioQuoteQueryResult>(done => { resolve = done; }));
  const { rerender } = render(<AssetAddModal {...props} />);
  fireEvent.change(screen.getByLabelText('보유량 (돈)'), { target: { value: '2' } });
  rerender(<AssetAddModal {...props} isOpen={false} />);
  (portfolioQueries.getPhysicalGoldQuote as jest.Mock).mockResolvedValue({ ...quote, priceInWon: 600_000 });
  rerender(<AssetAddModal {...props} />);
  await screen.findByText('600,000원');
  await act(async () => resolve(quote));
  expect(screen.getByLabelText('보유량 (돈)')).toHaveValue('');
  expect(screen.getByText('600,000원')).toBeInTheDocument();
  expect(screen.queryByText('517,124원')).not.toBeInTheDocument();
});

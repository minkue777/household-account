import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AssetAddModal from '@/components/assets/AssetAddModal';
import CryptoHoldingList from '@/components/assets/CryptoHoldingList';
import { portfolioQueries } from '@/features/portfolio/application/portfolioQueries';
import { addAsset, addCryptoHolding, updateCryptoHolding } from '@/lib/assetService';

jest.mock('@/lib/assetService', () => ({
  addAsset: jest.fn().mockResolvedValue('account'),
  addCryptoHolding: jest.fn().mockResolvedValue('coin'),
  updateCryptoHolding: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/features/portfolio/application/portfolioQueries', () => ({
  portfolioQueries: {
    searchCrypto: jest.fn().mockResolvedValue([
      { code: 'KRW-BTC', name: '비트코인' },
      { code: 'KRW-BCH', name: '비트코인캐시' },
    ]),
    getCryptoQuote: jest.fn().mockResolvedValue({ price: 99_000_000 }),
  },
}));

test('계좌 등록에서 한글을 조합하는 동안 코인 입력값만 표시하고 확정된 이름을 한 번 조회한다', async () => {
  jest.clearAllMocks();
  render(<AssetAddModal isOpen defaultType="crypto" onClose={jest.fn()}
    ownerOptions={[{ key: 'household', label: '가구', ownerRef: { kind: 'household' } }]} />);
  const input = screen.getByRole('textbox', { name: '코인 검색' });
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: 'ㅂ' } });
  fireEvent.change(input, { target: { value: '비' } });
  expect(input).toHaveValue('비');
  expect(portfolioQueries.searchCrypto).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input);
  expect(await screen.findByRole('button', { name: '비트코인 KRW-BTC' })).toBeVisible();
  expect(portfolioQueries.searchCrypto).toHaveBeenCalledWith('비');
  expect(portfolioQueries.searchCrypto).toHaveBeenCalledTimes(1);
});

test('코인 선택을 변경하고 목록에 담은 뒤 계좌를 추가하면 최종 코인과 소수 수량만 저장한다', async () => {
  const user = userEvent.setup();
  render(<AssetAddModal isOpen defaultType="crypto" onClose={jest.fn()}
    ownerOptions={[{ key: 'household', label: '가구', ownerRef: { kind: 'household' } }]} />);
  await user.type(screen.getByLabelText('계좌명'), '코인 계좌');
  await user.type(screen.getByRole('textbox', { name: '코인 검색' }), '비트');
  await user.click(await screen.findByRole('button', { name: '비트코인캐시 KRW-BCH' }));
  await user.click(screen.getByRole('button', { name: '비트코인캐시 변경' }));
  await user.click(await screen.findByRole('button', { name: '비트코인 KRW-BTC' }));
  expect(portfolioQueries.getCryptoQuote).toHaveBeenLastCalledWith({ code: 'KRW-BTC', name: '비트코인' });
  expect(await screen.findByText('99,000,000원')).toBeVisible();
  const quantity = screen.getByRole('textbox', { name: '보유 수량' });
  await user.type(quantity, '.');
  expect(screen.getByRole('button', { name: '코인 추가' })).toBeDisabled();
  await user.clear(quantity);
  await user.type(quantity, '0.12345678');
  const average = screen.getByRole('textbox', { name: '평균 매수가 (선택)' });
  await user.type(average, '12345678');
  expect(average).toHaveValue('12,345,678');
  await user.click(screen.getByRole('button', { name: '코인 추가' }));
  expect(screen.getByText(/0\.12345678/)).toBeVisible();
  expect(addAsset).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '추가' }));
  expect(addCryptoHolding).toHaveBeenCalledTimes(1);
  expect(addCryptoHolding).toHaveBeenCalledWith({
    assetId: 'account', marketCode: 'KRW-BTC', coinName: '비트코인',
    quantity: 0.12345678, avgPrice: 12_345_678, currentPrice: 99_000_000,
  }, expect.any(Object));
});

test('코인 편집을 취소하면 원래 수량이 유지되고 평단만 저장해도 작은 수량이 보존된다', async () => {
  const user = userEvent.setup();
  const holding = {
    id: 'coin', assetId: 'account', householdId: 'home', aggregateVersion: 3,
    coinName: '비트코인', marketCode: 'KRW-BTC', quantity: 0.00000001,
    avgPrice: 100, currentPrice: 0, createdAt: new Date(), updatedAt: new Date(),
  };
  render(<CryptoHoldingList assetId="account" holdings={[holding]}
    isLoading={false} isRefreshing={false} onRefresh={jest.fn()} />);
  const open = () => user.click(screen.getByRole('button', { name: /비트코인/, expanded: false }));
  await open();
  expect(screen.getByRole('button', { expanded: true })).toHaveTextContent('현재가0원');
  await user.clear(screen.getByLabelText('수량'));
  await user.type(screen.getByLabelText('수량'), '2.5');
  await user.click(screen.getByRole('button', { name: '취소' }));
  expect(updateCryptoHolding).not.toHaveBeenCalled();
  await open();
  expect(screen.getByLabelText('수량')).toHaveValue('0.00000001');
  await user.clear(screen.getByLabelText('평단 매수가'));
  await user.type(screen.getByLabelText('평단 매수가'), '4500');
  await user.click(screen.getByRole('button', { name: '저장' }));
  expect(updateCryptoHolding).toHaveBeenCalledWith('coin', 'account',
    { quantity: 0.00000001, avgPrice: 4500 }, 3, holding);
  await open();
  await user.clear(screen.getByLabelText('평단 매수가'));
  await user.click(screen.getByRole('button', { name: '저장' }));
  expect(updateCryptoHolding).toHaveBeenLastCalledWith('coin', 'account',
    { quantity: 0.00000001, avgPrice: 0 }, 3, holding);
});

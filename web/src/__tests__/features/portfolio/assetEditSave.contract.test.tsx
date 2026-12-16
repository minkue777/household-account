import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AssetEditModal from '@/components/assets/AssetEditModal';
import { updateAsset } from '@/lib/assetService';
import type { Asset } from '@/types/asset';

const mockAlert = jest.fn();
jest.mock('@/contexts/AppDialogContext', () => ({ useAppDialog: () => ({ showAlert: mockAlert }) }));
jest.mock('@/lib/assetService', () => ({ updateAsset: jest.fn() }));

const base: Asset = {
  id: 'account', householdId: 'house', aggregateVersion: 4, name: '생활비 통장',
  type: 'savings', subType: '예금', currentBalance: 1_000_000,
  currency: 'KRW', isActive: true, order: 0,
  createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-02-01'),
};
const loan: Asset = {
  ...base, type: 'loan', subType: '신용대출', loanInterestRate: 3.5,
  loanRepaymentMethod: '원리금균등상환', loanMonthlyPaymentAmount: 20_000,
};
const save = jest.mocked(updateAsset);
beforeEach(() => {
  jest.clearAllMocks();
  save.mockResolvedValue(undefined);
});

test('[AST-001] 편집 중 잔액이 갱신돼도 편집 시작 시점의 값과 버전으로 충돌을 판정하고, 늦은 거절도 알린다', async () => {
  let reject!: (reason: Error) => void;
  save.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }));
  const onClose = jest.fn();
  const { rerender } = render(<AssetEditModal isOpen asset={base} onClose={onClose} />);
  fireEvent.change(screen.getByDisplayValue(base.name), { target: { value: '변경한 이름' } });
  const latest = { ...base, aggregateVersion: 5, currentBalance: 1_200_000 };
  rerender(<AssetEditModal isOpen asset={latest} onClose={onClose} />);
  fireEvent.click(screen.getByRole('button', { name: '저장' }));
  expect(save).toHaveBeenCalledWith(base.id, expect.objectContaining({ name: '변경한 이름' }), 4, base);
  expect(onClose).toHaveBeenCalledTimes(1);
  rerender(<AssetEditModal isOpen={false} asset={null} onClose={onClose} />);
  await act(async () => reject(new Error('VERSION_MISMATCH')));
  expect(mockAlert).toHaveBeenCalledWith(expect.stringContaining('자산 수정에 실패'));
  expect(save).toHaveBeenCalledTimes(1);
});

test.each([
  { type: 'stock', subType: '' }, { type: 'crypto', subType: '' }, { type: 'gold', subType: '주식' },
] as const)('[HOLD-001] $type 계좌 이름 수정 시 보유 종목의 평가액을 직접 덮어쓰지 않는다', async change => {
  const onClose = jest.fn();
  render(<AssetEditModal isOpen asset={{ ...base, ...change }} onClose={onClose} />);
  expect(screen.queryByText('현재 잔액')).not.toBeInTheDocument();
  fireEvent.change(screen.getByDisplayValue(base.name), { target: { value: '새 이름' } });
  fireEvent.click(screen.getByRole('button', { name: '저장' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  const patch = save.mock.calls[0][1];
  expect(patch).toMatchObject({ ...change, name: '새 이름' });
  expect(patch).not.toHaveProperty('currentBalance');
  expect(patch).not.toHaveProperty('quantity');
});

test('[GOLD-001] 실물 금 보유량을 비우거나 평가액이 0원이 되면 기존 금액을 그대로 저장하지 않는다', () => {
  const asset = { ...base, type: 'gold' as const, subType: '실물', quantity: 2 };
  render(<AssetEditModal isOpen asset={asset} onClose={jest.fn()} />);
  const input = screen.getByLabelText('보유량 (돈)');
  const button = screen.getByRole('button', { name: '저장' });
  for (const value of ['', '0', '.', '0.00000001']) {
    fireEvent.change(input, { target: { value } });
    expect(button).toBeDisabled();
    fireEvent.click(button);
  }
  expect(save).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '0.5' } });
  expect(button).toBeEnabled();
});

test('[GOLD-001] 보유량이 메모에만 있던 구형 자산은 이름을 바꿔도 수량과 잔액을 추정해서 덮어쓰지 않는다', async () => {
  const asset = { ...base, type: 'gold' as const, subType: '실물', memo: '2돈' };
  render(<AssetEditModal isOpen asset={asset} onClose={jest.fn()} />);
  fireEvent.change(screen.getByDisplayValue(base.name), { target: { value: '돌반지' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '저장' })); });
  const patch = save.mock.calls[0][1];
  expect(patch).toMatchObject({ name: '돌반지', memo: '2돈' });
  expect(patch).not.toHaveProperty('quantity');
  expect(patch).not.toHaveProperty('currentBalance');
});

test('[GOLD-001] 실물 금의 보유 돈 수 수정은 최근 단가로 원 단위 재평가하고 메모는 유지한다', async () => {
  const asset = { ...base, type: 'gold' as const, subType: '실물', quantity: 2, currentBalance: 1_000_003, memo: '기념 선물' };
  render(<AssetEditModal isOpen asset={asset} onClose={jest.fn()} />);
  const valuation = screen.getByRole('status', { name: '평가 금액' });
  expect(valuation).toHaveTextContent(/^1,000,003원$/);
  expect(screen.queryByRole('textbox', { name: /평가 금액/ })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('보유량 (돈)'), { target: { value: '0.5' } });
  expect(valuation).toHaveTextContent(/^250,001원$/);
  fireEvent.click(screen.getByRole('button', { name: '저장' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(base.id, expect.objectContaining({
    currentBalance: 250_001, quantity: 0.5, memo: '기념 선물',
  }), 4, asset));
});

test.each([
  {
    label: '적금 납입', asset: { ...base, subType: '적금', recurringContributionAmount: 50_000 },
    expected: { recurringContributionAmount: 50_000, recurringContributionDay: 31 },
  },
  {
    label: '대출 상환', asset: loan,
    expected: { loanMonthlyPaymentAmount: 20_000, loanPaymentDay: 31, loanInterestRate: 3.5 },
  },
])('[AUTO-002] $label 날짜만 수정하면 기존 금액과 잔액을 보존하고 약정일을 31일로 저장한다', async ({ asset, expected }) => {
  render(<AssetEditModal isOpen asset={asset} onClose={jest.fn()} />);
  fireEvent.change(screen.getByPlaceholderText('예: 25'), { target: { value: '31' } });
  fireEvent.click(screen.getByRole('button', { name: '저장' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(base.id, expect.objectContaining({
    ...expected, currentBalance: base.currentBalance,
  }), 4, asset));
});

test('[AUTO-002] 만기일시상환으로 바꾸면 이전 월 상환액·상환일을 명시적으로 해제한다', async () => {
  const asset = { ...loan, loanPaymentDay: 23 };
  render(<AssetEditModal isOpen asset={asset} onClose={jest.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '만기일시상환' }));
  expect(screen.queryByPlaceholderText('예: 25')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '저장' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(base.id, expect.objectContaining({
    loanRepaymentMethod: '만기일시상환', loanMonthlyPaymentAmount: 0, loanPaymentDay: 0, loanInterestRate: 3.5,
  }), 4, asset));
});

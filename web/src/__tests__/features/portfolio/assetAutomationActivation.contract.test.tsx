import { act, fireEvent, render, screen } from '@testing-library/react';
import AssetAddModal from '@/components/assets/AssetAddModal';
import AssetEditModal from '@/components/assets/AssetEditModal';
import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { resetLoadedClientSessionState } from '@/composition/clientSessionResetRegistry';
import { portfolioOptimisticProjection } from '@/features/portfolio/application/portfolioOptimisticProjection';
import type { Asset } from '@/types/asset';
import { portfolioReplies } from '../../../../test-support/portfolioCommandReplies';

const mockExecute = jest.fn();
const mockAlert = jest.fn();
jest.mock('@/composition/webCommandRuntime', () => ({ getHouseholdCommandClient: () => ({ execute: mockExecute }) }));
jest.mock('@/contexts/AppDialogContext', () => ({ useAppDialog: () => ({ showAlert: mockAlert }) }));

const scope = { householdId: 'house', memberId: 'member', principalUid: 'uid', sessionGeneration: 1 };
const owners = [{ key: 'household', label: '가구', ownerRef: { kind: 'household' as const } }];
beforeEach(() => {
  jest.useFakeTimers();
  setClientSessionScope(scope);
  mockAlert.mockClear();
  mockExecute.mockReset().mockImplementation((name, payload, options) => {
    if (name === 'portfolio.create-asset.v1') {
      return portfolioReplies.createAsset(options.householdId, payload.asset, options.commandId);
    }
    return portfolioReplies.updateAsset(options.householdId, payload.assetId, payload.changes, payload.expectedVersion);
  });
});
afterEach(() => {
  jest.useRealTimers();
  resetLoadedClientSessionState();
  clearClientSessionScope();
});

test.each([
  { mode: '추가', value: '.5', expected: 0.5 },
  { mode: '수정', value: '0', expected: 0 },
  { mode: '수정', value: '', expected: 0 },
])('대출 $mode 중 .만 입력하면 전송하지 않고 금리 "$value"는 $expected%로 저장한다', async ({ mode, value, expected }) => {
  const adding = mode === '추가';
  if (adding) {
    render(<AssetAddModal isOpen defaultType="loan" ownerOptions={owners} onClose={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText(/^예: 전세대출/), { target: { value: '대출' } });
  } else {
    const loan: Asset = {
      id: 'loan', householdId: scope.householdId, aggregateVersion: 2, name: '대출', type: 'loan', subType: '신용대출',
      currentBalance: 1_000_000, currency: 'KRW', isActive: true, order: 0, loanInterestRate: 3.8,
      createdAt: new Date('2025-12-01'), updatedAt: new Date('2025-12-01'),
    };
    portfolioOptimisticProjection.subscribe(() => {}, scope.householdId).publish([loan], 'server');
    render(<AssetEditModal isOpen asset={loan} onClose={jest.fn()} />);
  }
  const input = screen.getByPlaceholderText('예: 3.8');
  const save = screen.getByRole('button', { name: adding ? '추가' : '저장' });
  fireEvent.change(input, { target: { value: '.' } });
  expect(input).toHaveValue('.');
  expect(save).toBeDisabled();
  fireEvent.click(save);
  expect(mockExecute).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value } });
  await act(async () => { fireEvent.click(save); });
  expect(mockExecute).toHaveBeenCalledTimes(1);
  const payload = mockExecute.mock.calls[0][1];
  expect((adding ? payload.asset : payload.changes).loanInterestRate).toBe(expected);
});

describe.each([
  { type: 'savings', subType: '적금', amount: 'recurringContributionAmount', day: 'recurringContributionDay', checkpoint: 'lastAutoContributionMonth' },
  { type: 'loan', subType: '신용대출', amount: 'loanMonthlyPaymentAmount', day: 'loanPaymentDay', checkpoint: 'lastAutoRepaymentMonth' },
] as const)('[T-AUTO-002] $subType 자동화', ({ type, subType, amount, day, checkpoint }) => {
  const existing: Asset = {
    id: 'existing', householdId: scope.householdId, aggregateVersion: 2, name: '계좌', type, subType,
    currentBalance: 1_000_000, currency: 'KRW', isActive: true, order: 0,
    createdAt: new Date('2025-12-01'), updatedAt: new Date('2025-12-01'),
    lastAutoContributionMonth: '', lastAutoRepaymentMonth: '',
  };
  function openEdit(asset: Asset) {
    portfolioOptimisticProjection.subscribe(() => {}, scope.householdId).publish([asset], 'server');
    render(<AssetEditModal isOpen asset={asset} onClose={jest.fn()} />);
  }

  async function submit(adding: boolean) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: adding ? '추가' : '저장' })); });
    expect(mockAlert).not.toHaveBeenCalled();
    expect(mockExecute).toHaveBeenCalledTimes(1);
    const [command, payload] = mockExecute.mock.calls[0];
    expect(command).toBe(adding ? 'portfolio.create-asset.v1' : 'portfolio.update-asset.v1');
    const fields = adding ? payload.asset : payload.changes;
    expect(fields).not.toHaveProperty('lastAutoContributionMonth');
    expect(fields).not.toHaveProperty('lastAutoRepaymentMonth');
    return fields;
  }

  test.each([
    { mode: '추가', today: '2026-03-18', paymentDay: 18 },
    { mode: '수정', today: '2026-03-18', paymentDay: 18 },
    { mode: '추가', today: '2026-02-28', paymentDay: 31 },
    { mode: '수정', today: '2026-02-28', paymentDay: 31 },
  ])('$today $mode 시 당일분을 처리 완료로 보내지 않고 약정일과 금액을 유지한다', async ({ mode, today, paymentDay }) => {
    jest.setSystemTime(new Date(today + 'T12:00:00+09:00'));
    const adding = mode === '추가';
    if (adding) {
      render(<AssetAddModal isOpen defaultType={type} ownerOptions={owners} onClose={jest.fn()} />);
      if (type === 'savings') fireEvent.click(screen.getByRole('button', { name: '적금' }));
      fireEvent.change(screen.getByPlaceholderText(/^예: (비상금 통장|전세대출)/), { target: { value: '계좌' } });
    } else {
      openEdit(existing);
    }
    if (type === 'loan') {
      fireEvent.change(screen.getByPlaceholderText('예: 3.8'), { target: { value: '3.5' } });
      fireEvent.click(screen.getByRole('button', { name: '원리금균등상환' }));
    }
    const [balance, monthly] = screen.getAllByPlaceholderText('0');
    if (adding) fireEvent.change(balance, { target: { value: '1000000' } });
    fireEvent.change(monthly, { target: { value: '20000' } });
    fireEvent.change(screen.getByPlaceholderText('예: 25'), { target: { value: String(paymentDay) } });
    const fields = await submit(adding);
    expect(fields).toMatchObject({ [amount]: 20_000, [day]: paymentDay });
  });

  test('지난달까지 처리된 계좌는 약정일이 지나 메모를 수정해도 이번 달 처리 이력을 만들지 않는다', async () => {
    jest.setSystemTime(new Date('2026-03-19T12:00:00+09:00'));
    openEdit({
      ...existing, [amount]: 20_000, [day]: 18, [checkpoint]: '2026-02',
      ...(type === 'loan' ? { loanInterestRate: 3.5, loanRepaymentMethod: '원리금균등상환' as const } : {}),
    });
    fireEvent.change(screen.getByPlaceholderText('메모 입력'), { target: { value: '메모만 변경' } });
    const fields = await submit(false);
    expect(fields).toMatchObject({ memo: '메모만 변경' });
    expect(portfolioOptimisticProjection.current(existing.id)?.[checkpoint]).toBe('2026-02');
  });
});

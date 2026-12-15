import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import CardSettings from '@/components/settings/CardSettings';
import RecurringExpenseSettings from '@/components/settings/RecurringExpenseSettings';

const mockCardAdd = jest.fn();
const mockRecurringAdd = jest.fn();
const mockRecurringUpdate = jest.fn();
const mockHousehold = { householdKey: 'house' };
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => mockHousehold }));
jest.mock('@/contexts/CategoryContext', () => ({ useCategoryContext: () => ({
  activeCategories: [{ key: 'food', label: '식비', color: '#000' }],
  getCategoryLabel: () => '식비', getCategoryColor: () => '#000',
}) }));
jest.mock('@/lib/registeredCardService', () => ({
  subscribeToRegisteredCards: (_scope: unknown, next: (cards: unknown[]) => void) => { next([]); return jest.fn(); },
  addRegisteredCard: (...args: unknown[]) => mockCardAdd(...args),
}));
jest.mock('@/lib/recurringExpenseService', () => ({
  subscribeToRecurringExpenses: (_house: string, next: (plans: unknown[]) => void) => {
    next([{ id: 'plan', merchant: '보험료', amount: 1000, category: 'food', dayOfMonth: 10, aggregateVersion: 3, isActive: true }]);
    return jest.fn();
  },
  addRecurringExpense: (...args: unknown[]) => mockRecurringAdd(...args),
  updateRecurringExpense: (...args: unknown[]) => mockRecurringUpdate(...args),
}));

beforeEach(() => {
  mockHousehold.householdKey = 'house';
  mockCardAdd.mockReset();
  mockRecurringAdd.mockReset();
  mockRecurringUpdate.mockReset();
  HTMLElement.prototype.scrollIntoView = jest.fn();
});

test('[CARD-001] 카드 등록 실패 후 입력을 유지하고 연속 저장을 한 번만 전송한다', async () => {
  let reject!: (error: Error) => void;
  mockCardAdd.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; })).mockResolvedValue('card');
  render(<CardSettings householdId="house" ownerMemberId="member" ownerName="본인" />);
  fireEvent.click(screen.getByRole('button', { name: /본인님 카드/ }));
  fireEvent.click(screen.getByRole('button', { name: '카드 등록' }));
  fireEvent.change(screen.getByPlaceholderText('예: 1234'), { target: { value: '1234' } });
  fireEvent.click(screen.getByRole('button', { name: '저장' }));
  fireEvent.click(screen.getByRole('button', { name: '저장' }));
  expect(mockCardAdd).toHaveBeenCalledTimes(1);
  await act(async () => reject(new Error('연결 실패')));
  expect(screen.getByRole('alert')).toHaveTextContent('연결 실패');
  expect(screen.getByDisplayValue('1234')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '저장' }));
  await waitFor(() => expect(screen.queryByDisplayValue('1234')).not.toBeInTheDocument());
  expect(mockCardAdd).toHaveBeenLastCalledWith({ householdId: 'house', owner: '본인', cardLabel: '삼성', cardLastFour: '1234' });
});

test('[REC-001] 새 정기 지출은 올바른 금액과 결제일만 저장하고 실패한 초안으로 재시도한다', async () => {
  let reject!: (error: Error) => void;
  mockRecurringAdd.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; })).mockResolvedValue('new');
  render(<RecurringExpenseSettings />);
  fireEvent.click(screen.getByRole('button', { name: /정기 지출/ }));
  const trigger = screen.getByRole('button', { name: '새 정기 지출 추가' });
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog', { name: '새 정기 지출 추가' });
  const form = within(dialog);
  const submit = form.getByRole('button', { name: '추가' });
  const merchant = form.getByLabelText('가맹점명');
  expect(merchant).toHaveFocus();
  fireEvent.change(merchant, { target: { value: '  정기 구독  ' } });
  fireEvent.click(form.getByRole('button', { name: '식비' }));
  const amount = form.getByLabelText('금액');
  const day = form.getByLabelText('결제일');
  fireEvent.change(day, { target: { value: '31' } });
  for (const value of ['0', '-1', '1.5']) {
    fireEvent.change(amount, { target: { value } });
    expect(submit).toBeDisabled();
  }
  fireEvent.change(amount, { target: { value: '4500' } });
  for (const value of ['0', '32', '1.5']) {
    fireEvent.change(day, { target: { value } });
    expect(submit).toBeDisabled();
  }
  fireEvent.change(day, { target: { value: '31' } });
  fireEvent.click(submit);
  expect(form.getByRole('button', { name: '취소' })).toBeDisabled();
  fireEvent.keyDown(dialog, { key: 'Escape' });
  expect(dialog).toBeInTheDocument();
  await act(async () => reject(new Error('연결 실패')));
  expect(form.getByRole('alert')).toHaveTextContent('연결 실패');
  expect(merchant).toHaveValue('  정기 구독  ');
  fireEvent.click(submit);
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  expect(mockRecurringAdd).toHaveBeenCalledTimes(2);
  expect(mockRecurringAdd).toHaveBeenLastCalledWith('house', {
    merchant: '정기 구독', amount: 4500, dayOfMonth: 31, category: 'food', memo: '',
  });
  expect(trigger).toHaveFocus();
});

test('[REC-001] 정기 지출을 끄는 중에는 중복 요청을 막고 저장 실패 시에는 켜진 상태로 재시도할 수 있다', async () => {
  let reject!: (error: Error) => void;
  mockRecurringUpdate.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  render(<RecurringExpenseSettings />);
  fireEvent.click(screen.getByRole('button', { name: /정기 지출/ }));
  const toggle = screen.getByRole('switch', { name: '보험료 정기 지출 자동 등록' });
  fireEvent.click(toggle);
  expect(toggle).toBeDisabled();
  fireEvent.click(toggle);
  expect(mockRecurringUpdate).toHaveBeenCalledTimes(1);
  expect(mockRecurringUpdate).toHaveBeenCalledWith('plan', { isActive: false }, 3);
  await act(async () => reject(new Error('연결 실패')));
  expect(screen.getByRole('alert')).toHaveTextContent('연결 실패');
  expect(toggle).toBeChecked();
  expect(toggle).toBeEnabled();
});

test('정기 계획 수정 실패 후 같은 version·초안을 재전송한다', async () => {
  mockRecurringUpdate.mockRejectedValueOnce(new Error('VERSION_MISMATCH')).mockResolvedValue(undefined);
  render(<RecurringExpenseSettings />);
  fireEvent.click(screen.getByRole('button', { name: /정기 지출/ }));
  fireEvent.click(screen.getByRole('button', { name: '보험료 정기 지출 수정' }));
  fireEvent.change(screen.getByDisplayValue('보험료'), { target: { value: '새 보험료' } });
  fireEvent.click(screen.getByRole('button', { name: '저장' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('VERSION_MISMATCH');
  expect(screen.getByDisplayValue('새 보험료')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '저장' }));
  await waitFor(() => expect(screen.queryByDisplayValue('새 보험료')).not.toBeInTheDocument());
  expect(mockRecurringUpdate.mock.calls[0]).toEqual(mockRecurringUpdate.mock.calls[1]);
  expect(mockRecurringUpdate.mock.calls[0]).toEqual(['plan', expect.objectContaining({ merchant: '새 보험료' }), 3]);
});

test('가구 전환 전에 보낸 저장 결과가 새 가구의 편집 폼을 닫지 않는다', async () => {
  let resolve!: () => void;
  mockRecurringUpdate.mockImplementation(() => new Promise<void>(done => { resolve = done; }));
  const view = render(<RecurringExpenseSettings />);
  fireEvent.click(screen.getByRole('button', { name: /정기 지출/ }));
  fireEvent.click(screen.getByRole('button', { name: '보험료 정기 지출 수정' }));
  fireEvent.click(screen.getByRole('button', { name: '저장' }));
  mockHousehold.householdKey = 'other';
  view.rerender(<RecurringExpenseSettings />);
  fireEvent.click(screen.getByRole('button', { name: '보험료 정기 지출 수정' }));
  fireEvent.change(screen.getByDisplayValue('보험료'), { target: { value: '새 가구 입력' } });
  await act(async () => resolve());
  expect(screen.getByDisplayValue('새 가구 입력')).toBeInTheDocument();
});

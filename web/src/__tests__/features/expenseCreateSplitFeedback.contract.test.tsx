import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

import AddExpenseModal from '@/components/expense/AddExpenseModal';
import ExpenseSplitModal from '@/components/expense/ExpenseSplitModal';
import type { Expense } from '@/types/expense';

const mockShowAlert = jest.fn().mockResolvedValue(undefined);
let mockActiveCategories = [
  {
    id: 'category-food',
    key: 'food',
    label: '식비',
    color: '#ef4444',
    budget: null,
    order: 0,
    isDefault: true,
    isActive: true,
    householdId: 'house-1',
  },
];

jest.mock('@/contexts/CategoryContext', () => ({
  useCategoryContext: () => ({
    activeCategories: mockActiveCategories,
    isLoading: false,
  }),
}));

jest.mock('@/contexts/AppDialogContext', () => ({
  useAppDialog: () => ({ showAlert: mockShowAlert }),
}));

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const expense: Expense = {
  id: 'expense-1',
  aggregateVersion: 1,
  date: '2026-07-27',
  merchant: '테스트 가맹점',
  amount: 10_000,
  category: 'food',
  transactionType: 'expense',
};

function splitAmountInputs(): HTMLInputElement[] {
  return screen.getAllByRole('textbox').filter(
    (input) => input.getAttribute('inputmode') === 'numeric'
  ) as HTMLInputElement[];
}

function displayedSplitAmounts(): number[] {
  return splitAmountInputs().map((input) => Number(input.value));
}

function editSplitAmount(index: number, amount: number): void {
  fireEvent.change(splitAmountInputs()[index], { target: { value: String(amount) } });
}

describe('거래 생성·분리 mutation feedback 계약', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockShowAlert.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test.each(['expense', 'income'] as const)('%s 수동 등록은 선택한 날짜를 유지하면서 서울 시각을 분 단위로 갱신한다', transactionType => {
    jest.useFakeTimers({ now: new Date('2026-12-26T14:59:59.950Z') });
    const { unmount } = render(
      <AddExpenseModal isOpen transactionType={transactionType} selectedDate="2026-12-12" onClose={jest.fn()} onAdd={jest.fn()} />
    );
    expect(screen.getByText('2026-12-12 · 23:59 · 수동')).toBeVisible();
    fireEvent.change(screen.getByLabelText('날짜'), { target: { value: '2026-12-14' } });
    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '3500' } });
    act(() => { jest.advanceTimersByTime(50); });
    expect(screen.getByText('2026-12-14 · 00:00 · 수동')).toBeVisible();
    expect(screen.getByLabelText('금액')).toHaveValue(3500);

    jest.setSystemTime(new Date('2026-12-26T15:07:12Z'));
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.getByText('2026-12-14 · 00:07 · 수동')).toBeVisible();
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  test.each(['expense', 'income'] as const)('%s 추가 시 지수·소수·범위 초과 금액과 빈 날짜는 저장하지 않는다', async transactionType => {
    const onAdd = jest.fn();
    render(<AddExpenseModal isOpen transactionType={transactionType} selectedDate="2026-12-12" onClose={jest.fn()} onAdd={onAdd} />);
    fireEvent.change(screen.getByLabelText(transactionType === 'income' ? '항목' : '가맹점명'), { target: { value: '테스트' } });
    const save = screen.getByRole('button', { name: '추가' });
    const amount = screen.getByLabelText('금액');
    for (const value of ['1e4', '1.5', '-100', '0', '9007199254740992']) {
      fireEvent.change(amount, { target: { value } });
      expect(save).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent('금액');
    }
    fireEvent.change(amount, { target: { value: '100' } });
    expect(save).toBeEnabled();
    fireEvent.change(screen.getByLabelText('날짜'), { target: { value: '' } });
    expect(save).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('날짜');
    expect(onAdd).not.toHaveBeenCalled();
  });

  test('지출 추가는 첫 두 글자가 같은 카테고리도 전체 이름으로 구별하고 선택한 ID와 입력값을 전달한다', async () => {
    const original = mockActiveCategories;
    const onAdd = jest.fn();
    mockActiveCategories = [
      { ...original[0], label: '식비/장보기' },
      { ...original[0], id: 'category-out', key: 'out', label: '식비/외식', isDefault: false, color: '#CBAA91' },
    ];
    try {
      render(<AddExpenseModal isOpen transactionType="expense" selectedDate="2026-12-12" onClose={jest.fn()} onAdd={onAdd} />);
      fireEvent.change(screen.getByLabelText('가맹점명'), { target: { value: '동네 식당' } });
      fireEvent.change(screen.getByLabelText('금액'), { target: { value: '13500' } });
      expect(screen.getByText('13,500')).toBeInTheDocument();
      expect(screen.getByText('(토)')).toBeVisible();
      const first = screen.getByRole('button', { name: '식비/장보기', pressed: true });
      const second = screen.getByRole('button', { name: '식비/외식', pressed: false });
      expect(first).toHaveTextContent('식비/장보기');
      expect(second).toHaveTextContent('식비/외식');
      expect(second.querySelector('[aria-hidden="true"]')).toHaveStyle({ backgroundColor: '#ECD400' });
      fireEvent.click(second);
      expect(first).toHaveAttribute('aria-pressed', 'false');
      expect(second).toHaveAttribute('aria-pressed', 'true');
      expect(second.querySelector('[aria-hidden="true"]')).toHaveStyle({ backgroundColor: '#ECD400' });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '추가' })); });
      expect(onAdd).toHaveBeenCalledWith('동네 식당', 13500, 'out', '2026-12-12', undefined, undefined);
    } finally {
      mockActiveCategories = original;
    }
  });

  test('카테고리 재조회는 입력 초안을 지우지 않고 사라진 선택은 저장을 거부한다', async () => {
    const original = mockActiveCategories;
    const props = { isOpen: true, onClose: jest.fn(), onAdd: jest.fn(), transactionType: 'expense' as const };
    const { rerender } = render(<AddExpenseModal {...props} />);
    fireEvent.change(screen.getByPlaceholderText('가맹점명을 입력하세요'), { target: { value: '작성 중인 가게' } });
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '12000' } });
    mockActiveCategories = original.map(item => ({ ...item }));
    rerender(<AddExpenseModal {...props} />);
    expect(screen.getByDisplayValue('작성 중인 가게')).toBeInTheDocument();
    mockActiveCategories = [];
    rerender(<AddExpenseModal {...props} />);
    fireEvent.click(screen.getByRole('button', { name: '추가' }));
    await waitFor(() => expect(mockShowAlert).toHaveBeenCalledWith(expect.stringContaining('카테고리를 다시 선택')));
    expect(props.onAdd).not.toHaveBeenCalled();
    mockActiveCategories = original;
  });

  test('월 분할은 금액과 개월 수가 유효할 때만 미리보기와 제출을 허용한다', async () => {
    const onAdd = jest.fn();
    render(<AddExpenseModal isOpen selectedDate="2026-12-12" onClose={jest.fn()} onAdd={onAdd} transactionType="expense" />);
    fireEvent.change(screen.getByLabelText('가맹점명'), { target: { value: '시장' } });
    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '6000' } });
    fireEvent.click(screen.getByRole('button', { name: '월별 분할' }));
    expect(screen.getByText('월 3,000원')).toBeVisible();
    const months = screen.getByLabelText('분할 개월 수');
    for (const value of ['1.5', '1e2', '-3', '0']) {
      fireEvent.change(months, { target: { value } });
      expect(screen.queryByText(/^월 [0-9,]+원$/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '추가' }));
      expect(onAdd).not.toHaveBeenCalled();
    }
    fireEvent.change(months, { target: { value: '3' } });
    expect(screen.getByText('월 2,000원')).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '추가' })); });
    expect(onAdd).toHaveBeenCalledWith('시장', 6000, 'food', '2026-12-12', undefined, 3);
  });

  test('같은 거래의 새 객체를 받아도 분할 초안을 초기화하지 않는다', () => {
    const props = { isOpen: true, onClose: jest.fn(), onSave: jest.fn() };
    const { rerender } = render(<ExpenseSplitModal {...props} expense={expense} />);
    editSplitAmount(0, 3000);
    rerender(<ExpenseSplitModal {...props} expense={{ ...expense }} />);
    expect(displayedSplitAmounts()).toEqual([3000, 7000]);
    rerender(<ExpenseSplitModal {...props} expense={expense} isOpen={false} />);
    rerender(<ExpenseSplitModal {...props} expense={expense} />);
    expect(displayedSplitAmounts()).toEqual([5000, 5000]);
  });

  test('[PWA-008] 갱신 거절 후 원래 태그·미완성 태그·분할 개월·메모를 복구하고 자동 전송하지 않는다', async () => {
    const command = deferred();
    const onAdd = jest.fn(() => command.promise);
    const onUpdateRequired = jest.fn();
    const props = { isOpen: true, transactionType: 'expense' as const, selectedDate: '2026-12-12', onClose: jest.fn(), onAdd, onUpdateRequired };
    const { rerender } = render(<AddExpenseModal {...props} />);
    fireEvent.change(screen.getByLabelText('가맹점명'), { target: { value: '시장' } });
    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '13200' } });
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '장보기' } });
    fireEvent.change(screen.getByPlaceholderText('태그 입력'), { target: { value: '과일' } });
    fireEvent.click(screen.getByRole('button', { name: '태그 추가' }));
    fireEvent.change(screen.getByPlaceholderText('태그 입력'), { target: { value: '사과' } });
    fireEvent.click(screen.getByRole('button', { name: '월별 분할' }));
    fireEvent.change(screen.getByLabelText('분할 개월 수'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: '추가' }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    rerender(<AddExpenseModal {...props} isOpen={false} />);
    await act(async () => { command.reject({ code: 'UPDATE_REQUIRED' }); });
    expect(onUpdateRequired).toHaveBeenCalledTimes(1);
    expect(mockShowAlert).not.toHaveBeenCalled();
    rerender(<AddExpenseModal {...props} initialDraft={onUpdateRequired.mock.calls[0][0]} />);
    expect(screen.getByDisplayValue('시장')).toBeVisible();
    expect(screen.getByDisplayValue('장보기')).toBeVisible();
    expect(screen.getByLabelText('금액')).toHaveValue(13200);
    expect(screen.getByRole('button', { name: '과일 태그 제거' })).toBeVisible();
    expect(screen.getByPlaceholderText('태그 입력')).toHaveValue('사과');
    expect(screen.getByLabelText('분할 개월 수')).toHaveValue(3);
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  test('수동 지출 추가는 즉시 닫되 중복 전송을 막고 원격 실패를 앱 알림으로 보여준다', async () => {
    const command = deferred();
    const onAdd = jest.fn(() => command.promise);
    const onClose = jest.fn();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <AddExpenseModal
        isOpen
        onClose={onClose}
        onAdd={onAdd}
        transactionType="expense"
      />
    );

    fireEvent.change(
      screen.getByPlaceholderText('가맹점명을 입력하세요'),
      { target: { value: '테스트 식당' } }
    );
    fireEvent.change(
      screen.getByPlaceholderText('0'),
      { target: { value: '12000' } }
    );

    const addButton = screen.getByRole('button', { name: '추가' });
    fireEvent.click(addButton);
    fireEvent.click(addButton);

    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '추가 중...' })).toBeDisabled();

    await act(async () => {
      command.reject(new Error('COMMAND_REJECTED'));
      await command.promise.catch(() => undefined);
    });

    await waitFor(() => {
      expect(mockShowAlert).toHaveBeenCalledWith(
        expect.stringContaining('지출을 저장하지 못했습니다'),
        '지출 추가 실패'
      );
    });
  });

  test('지출 분리는 즉시 닫되 중복 전송을 막고 원격 실패를 앱 알림으로 보여준다', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const command = deferred();
    const onSave = jest.fn(() => command.promise);
    const onClose = jest.fn();

    render(
      <ExpenseSplitModal
        expense={expense}
        isOpen
        onClose={onClose}
        onSave={onSave}
      />
    );

    const splitButton = screen.getByRole('button', { name: '나누기' });
    fireEvent.click(splitButton);
    fireEvent.click(splitButton);

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '나누는 중...' })).toBeDisabled();

    await act(async () => {
      command.reject(new Error('COMMAND_REJECTED'));
      await command.promise.catch(() => undefined);
    });

    await waitFor(() => {
      expect(mockShowAlert).toHaveBeenCalledWith(
        expect.stringContaining('지출을 나누지 못했습니다'),
        '지출 분리 실패'
      );
    });
  });

  test('항목 분리에서 구분 쉼표가 있는 금액은 허용하고 소수점과 지수는 숫자로 합치지 않는다', () => {
    render(<ExpenseSplitModal expense={expense} isOpen onClose={jest.fn()} onSave={jest.fn()} />);
    const amount = splitAmountInputs()[0];
    fireEvent.change(amount, { target: { value: '1,200' } });
    expect(displayedSplitAmounts()).toEqual([1200, 8800]);
    for (const value of ['1.5', '1e3', '-12', '1,2']) {
      fireEvent.change(amount, { target: { value } });
      expect(displayedSplitAmounts()).toEqual([1200, 8800]);
    }
  });

  test('두 분할 금액을 번갈아 수정하면 이전에 입력한 칸도 보정 금액을 표시하고 그대로 저장한다', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined);
    render(<ExpenseSplitModal expense={expense} isOpen onClose={jest.fn()} onSave={onSave} />);

    editSplitAmount(0, 1_000);
    expect(displayedSplitAmounts()).toEqual([1_000, 9_000]);
    editSplitAmount(1, 4_000);
    expect(displayedSplitAmounts()).toEqual([6_000, 4_000]);
    editSplitAmount(0, 2_500);
    expect(displayedSplitAmounts()).toEqual([2_500, 7_500]);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '나누기' }));
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].map((split: { amount: number }) => split.amount))
      .toEqual([2_500, 7_500]);
  });

  test('세 항목에서는 수정한 항목과 마지막 항목만 바뀌고 마지막을 수정하면 바로 앞 항목이 보정된다', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined);
    render(<ExpenseSplitModal expense={expense} isOpen onClose={jest.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: '항목 추가' }));

    editSplitAmount(0, 2_000);
    expect(displayedSplitAmounts()).toEqual([2_000, 5_000, 3_000]);
    editSplitAmount(1, 1_500);
    expect(displayedSplitAmounts()).toEqual([2_000, 1_500, 6_500]);
    editSplitAmount(2, 4_000);
    expect(displayedSplitAmounts()).toEqual([2_000, 4_000, 4_000]);
    expect(screen.getByText('10,000원 / 10,000원')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '나누기' }));
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].map((split: { amount: number }) => split.amount))
      .toEqual([2_000, 4_000, 4_000]);
  });

  test('네 항목에서도 앞서 정한 금액을 유지하며 마지막과 바로 앞 항목 사이에서 잔액을 보정한다', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined);
    render(<ExpenseSplitModal expense={expense} isOpen onClose={jest.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: '항목 추가' }));
    fireEvent.click(screen.getByRole('button', { name: '항목 추가' }));

    editSplitAmount(0, 2_000);
    editSplitAmount(1, 1_500);
    editSplitAmount(2, 2_500);
    expect(displayedSplitAmounts()).toEqual([2_000, 1_500, 2_500, 4_000]);
    editSplitAmount(3, 1_000);
    expect(displayedSplitAmounts()).toEqual([2_000, 1_500, 5_500, 1_000]);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '나누기' }));
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].map((split: { amount: number }) => split.amount))
      .toEqual([2_000, 1_500, 5_500, 1_000]);
  });

  test('금액을 입력한 항목을 삭제하면 남은 마지막 항목이 잔액을 흡수하고 표시와 저장값이 일치한다', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined);
    render(<ExpenseSplitModal expense={expense} isOpen onClose={jest.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: '항목 추가' }));
    fireEvent.click(screen.getByRole('button', { name: '항목 추가' }));
    editSplitAmount(0, 1_000);
    editSplitAmount(1, 2_000);
    editSplitAmount(2, 3_000);
    editSplitAmount(3, 2_500);
    expect(displayedSplitAmounts()).toEqual([1_000, 2_000, 4_500, 2_500]);

    fireEvent.click(screen.getByRole('button', { name: '항목 1 삭제' }));
    expect(displayedSplitAmounts()).toEqual([2_000, 4_500, 3_500]);
    fireEvent.click(screen.getByRole('button', { name: '항목 3 삭제' }));
    expect(displayedSplitAmounts()).toEqual([2_000, 8_000]);
    expect(screen.getByText('10,000원 / 10,000원')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '나누기' }));
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].map((split: { amount: number }) => split.amount))
      .toEqual([2_000, 8_000]);
  });

  test('원금을 초과해 입력한 금액은 유지하고 보정 대상만 0으로 만들며 합계 검증으로 저장을 거부한다', () => {
    const onSave = jest.fn();
    const onClose = jest.fn();
    render(<ExpenseSplitModal expense={expense} isOpen onClose={onClose} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: '항목 추가' }));

    editSplitAmount(0, 12_000);
    expect(displayedSplitAmounts()).toEqual([12_000, 5_000, 0]);
    expect(screen.getByText('17,000원 / 10,000원')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '나누기' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(mockShowAlert).toHaveBeenCalledWith(
      '분할 금액의 합(17,000원)이 원래 금액(10,000원)과 일치하지 않습니다.',
      '분할 금액 확인'
    );
  });
});

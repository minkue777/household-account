import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

import type { SplitItem } from '@/lib/expenseService';
import type { Expense } from '@/types/expense';

const mockRunSplitMonthsAction = jest.fn().mockResolvedValue(undefined);
const mockRunCancelSplitGroupAction = jest.fn().mockResolvedValue(undefined);
const mockRunUpdateSplitGroupAction = jest.fn().mockResolvedValue(undefined);
const mockNotifyPartner = jest.fn().mockResolvedValue(undefined);
const mockShowAlert = jest.fn().mockResolvedValue(undefined);

const mockExpenseEditModal = jest.fn((props: {
  expense: Expense;
  onClose: () => void;
  onSave: (updates: { memo?: string }) => void;
  onOpenSplit?: () => void;
  onSplitMonths?: (months: number) => void;
  onCancelSplitGroup?: () => void | Promise<void>;
  onUpdateSplitGroup?: (months: number) => void;
  onDelete?: () => void;
  onUnmerge?: () => void;
  onNotifyPartner?: () => Promise<void>;
}) => (
  <div data-testid="expense-edit-modal" data-expense-id={props.expense.id}>
    <button aria-label="편집 저장" onClick={() => props.onSave({ memo: '수정됨' })} />
    <button aria-label="편집 삭제" onClick={() => props.onDelete?.()} />
    <button aria-label="합치기 되돌리기" onClick={() => props.onUnmerge?.()} />
    <button aria-label="항목 분리" onClick={() => props.onOpenSplit?.()} />
    <button aria-label="월 분할" onClick={() => props.onSplitMonths?.(3)} />
    <button aria-label="월 분할 취소" onClick={() => props.onCancelSplitGroup?.()} />
    <button aria-label="월 분할 재구성" onClick={() => props.onUpdateSplitGroup?.(4)} />
    <button
      aria-label="알림 보내기"
      onClick={() => {
        void props.onNotifyPartner?.();
      }}
    />
    <button aria-label="편집 닫기" onClick={props.onClose} />
  </div>
));

const mockExpenseSplitModal = jest.fn((props: {
  expense: Expense;
  onClose: () => void;
  onSave: (splits: SplitItem[]) => void;
}) => (
  <div data-testid="expense-split-modal" data-expense-id={props.expense.id}>
    <button
      aria-label="분리 저장"
      onClick={() =>
        props.onSave([
          { merchant: '분리 1', amount: 4_000, category: 'food' },
          { merchant: '분리 2', amount: 6_000, category: 'food' },
        ])
      }
    />
    <button aria-label="분리 닫기" onClick={props.onClose} />
  </div>
));

jest.mock('@/contexts/CategoryContext', () => ({
  useCategoryContext: () => ({
    getCategoryLabel: (category: string) => category,
    getCategoryColor: () => '#000000',
  }),
}));

jest.mock('@/contexts/AppDialogContext', () => ({
  useAppDialog: () => ({ showAlert: mockShowAlert }),
}));

jest.mock('@/lib/utils/monthlySplitActions', () => ({
  runSplitMonthsAction: (...args: unknown[]) => mockRunSplitMonthsAction(...args),
  runCancelSplitGroupAction: (...args: unknown[]) => mockRunCancelSplitGroupAction(...args),
  runUpdateSplitGroupAction: (...args: unknown[]) => mockRunUpdateSplitGroupAction(...args),
}));

jest.mock('@/lib/partnerNotificationService', () => ({
  notifyPartner: (...args: unknown[]) => mockNotifyPartner(...args),
}));

jest.mock('@/components/expense/ExpenseEditModal', () => ({
  __esModule: true,
  default: (props: Parameters<typeof mockExpenseEditModal>[0]) => mockExpenseEditModal(props),
}));

jest.mock('@/components/expense/ExpenseSplitModal', () => ({
  __esModule: true,
  default: (props: Parameters<typeof mockExpenseSplitModal>[0]) => mockExpenseSplitModal(props),
}));

import ExpenseDetail from '@/components/expense/ExpenseDetail';

const expense = (id: string, merchant: string, overrides: Partial<Expense> = {}): Expense => ({
  id,
  aggregateVersion: 7,
  date: '2026-07-22',
  time: '12:30',
  merchant,
  amount: 10_000,
  category: 'food',
  ...overrides,
});

const firstExpense = expense('expense-1', '첫째 상점');
const secondExpense = expense('expense-2', '둘째 상점');

const defaultProps = {
  date: '2026-07-22',
  expenses: [firstExpense, secondExpense],
  transactionType: 'expense' as const,
};

const getExpenseRow = (merchant: string): HTMLElement => {
  const row = screen.getByText(merchant).closest('[data-testid="expense-item"]');
  if (!(row instanceof HTMLElement)) {
    throw new Error(`${merchant} 지출 행을 찾지 못했습니다.`);
  }
  return row;
};

const touchPoint = (clientX: number, clientY: number) => ({ clientX, clientY });

const mockExpenseRowRect = (
  row: HTMLElement,
  rect: Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>
) => {
  const container = row.parentElement;
  if (!(container instanceof HTMLElement)) {
    throw new Error('지출 행 컨테이너를 찾지 못했습니다.');
  }

  jest.spyOn(container, 'getBoundingClientRect').mockReturnValue({
    ...rect,
    x: rect.left,
    y: rect.top,
    width: rect.right - rect.left,
    height: rect.bottom - rect.top,
    toJSON: () => ({}),
  });
};

test('날짜별 지출은 선택일의 건수와 합계를 함께 갱신하고, 집계 전이나 수입 화면에 지출 합계를 남기지 않는다', () => {
  const { rerender } = render(<ExpenseDetail {...defaultProps} dayTotal={20_000} />);
  expect(screen.getByText('2건')).toBeVisible();
  expect(screen.getByLabelText('하루 지출 합계')).toHaveTextContent('20,000원');

  rerender(<ExpenseDetail {...defaultProps} expenses={[]} dayTotal={0} />);
  expect(screen.getByText('0건')).toBeVisible();
  expect(screen.getByLabelText('하루 지출 합계')).toHaveTextContent('0원');
  expect(screen.getByText('지출 내역이 없습니다')).toBeVisible();

  rerender(<ExpenseDetail {...defaultProps} expenses={[]} />);
  expect(screen.queryByLabelText('하루 지출 합계')).not.toBeInTheDocument();
  expect(screen.queryByText('0건')).not.toBeInTheDocument();

  rerender(<ExpenseDetail {...defaultProps} transactionType="income" dayTotal={20_000} />);
  expect(screen.queryByLabelText('하루 지출 합계')).not.toBeInTheDocument();
  expect(screen.queryByText('2건')).not.toBeInTheDocument();
});

describe('ExpenseDetail 모달 소유권 계약', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockShowAlert.mockResolvedValue(undefined);
    document.body.style.overflow = '';
  });

  test('행 수와 무관하게 닫힌 모달을 만들지 않고 선택된 항목의 모달 하나만 연다', () => {
    render(<ExpenseDetail {...defaultProps} />);

    expect(mockExpenseEditModal).not.toHaveBeenCalled();
    expect(mockExpenseSplitModal).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('둘째 상점'));

    expect(screen.getAllByTestId('expense-edit-modal')).toHaveLength(1);
    expect(screen.getByTestId('expense-edit-modal')).toHaveAttribute(
      'data-expense-id',
      secondExpense.id
    );

    fireEvent.click(screen.getByText('첫째 상점'));

    expect(screen.getAllByTestId('expense-edit-modal')).toHaveLength(1);
    expect(screen.getByTestId('expense-edit-modal')).toHaveAttribute(
      'data-expense-id',
      firstExpense.id
    );
  });

  test('Quick Edit 대상이 목록에 나타나면 그 항목 하나를 자동으로 열고 처리 완료를 한 번 알린다', async () => {
    const onAutoEditHandled = jest.fn();
    const { rerender } = render(
      <ExpenseDetail
        {...defaultProps}
        autoEditExpenseId={secondExpense.id}
        onAutoEditHandled={onAutoEditHandled}
      />
    );

    expect(await screen.findByTestId('expense-edit-modal')).toHaveAttribute(
      'data-expense-id',
      secondExpense.id
    );
    expect(onAutoEditHandled).toHaveBeenCalledTimes(1);

    rerender(
      <ExpenseDetail
        {...defaultProps}
        expenses={[...defaultProps.expenses]}
        autoEditExpenseId={secondExpense.id}
        onAutoEditHandled={onAutoEditHandled}
      />
    );

    expect(onAutoEditHandled).toHaveBeenCalledTimes(1);
  });

  test('선택 항목의 수정·삭제·알림·되돌리기 계약을 그대로 전달한다', async () => {
    const onExpenseUpdate = jest.fn();
    const onDelete = jest.fn();
    const onUnmergeExpense = jest.fn();

    render(
      <ExpenseDetail
        {...defaultProps}
        onExpenseUpdate={onExpenseUpdate}
        onDelete={onDelete}
        onUnmergeExpense={onUnmergeExpense}
      />
    );

    fireEvent.click(screen.getByText('둘째 상점'));
    fireEvent.click(screen.getByRole('button', { name: '편집 저장' }));
    fireEvent.click(screen.getByRole('button', { name: '편집 삭제' }));
    fireEvent.click(screen.getByRole('button', { name: '합치기 되돌리기' }));
    fireEvent.click(screen.getByRole('button', { name: '알림 보내기' }));

    expect(onExpenseUpdate).toHaveBeenCalledWith(secondExpense.id, { memo: '수정됨' }, secondExpense.aggregateVersion, false);
    expect(onDelete).toHaveBeenCalledWith(secondExpense.id, secondExpense.aggregateVersion);
    expect(onUnmergeExpense).toHaveBeenCalledWith(secondExpense);
    await waitFor(() => {
      expect(mockNotifyPartner).toHaveBeenCalledWith(
        secondExpense.id,
        secondExpense.aggregateVersion
      );
    });
  });

  test('일반 분리는 편집 모달을 닫고 같은 원본의 분리 모달 하나로 전환한다', () => {
    const onSplitExpense = jest.fn();

    render(
      <ExpenseDetail
        {...defaultProps}
        onSplitExpense={onSplitExpense}
      />
    );

    fireEvent.click(screen.getByText('둘째 상점'));
    fireEvent.click(screen.getByRole('button', { name: '항목 분리' }));

    expect(screen.queryByTestId('expense-edit-modal')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('expense-split-modal')).toHaveLength(1);
    expect(screen.getByTestId('expense-split-modal')).toHaveAttribute(
      'data-expense-id',
      secondExpense.id
    );

    fireEvent.click(screen.getByRole('button', { name: '분리 저장' }));

    expect(onSplitExpense).toHaveBeenCalledWith(secondExpense, [
      { merchant: '분리 1', amount: 4_000, category: 'food' },
      { merchant: '분리 2', amount: 6_000, category: 'food' },
    ]);
  });

  test('월 분할 생성·취소·재구성은 선택된 원본을 월 분할 유스케이스에 전달한다', () => {
    const onDelete = jest.fn();
    const splitExpense = expense('split-expense', '분할 상점', {
      splitGroupId: 'split-group',
      splitIndex: 1,
      splitTotal: 3,
    });
    const { rerender } = render(
      <ExpenseDetail
        {...defaultProps}
        expenses={[firstExpense]}
        onDelete={onDelete}
      />
    );

    fireEvent.click(screen.getByText('첫째 상점'));
    fireEvent.click(screen.getByRole('button', { name: '월 분할' }));

    expect(mockRunSplitMonthsAction).toHaveBeenCalledWith({
      expense: firstExpense,
      months: 3,
      alertFn: expect.any(Function),
    });

    rerender(
      <ExpenseDetail
        {...defaultProps}
        expenses={[splitExpense]}
        onDelete={onDelete}
      />
    );
    fireEvent.click(screen.getByText('분할 상점'));
    fireEvent.click(screen.getByRole('button', { name: '월 분할 취소' }));
    fireEvent.click(screen.getByRole('button', { name: '월 분할 재구성' }));

    expect(mockRunCancelSplitGroupAction).toHaveBeenCalledWith({
      expense: splitExpense,
      alertFn: expect.any(Function),
    });
    expect(mockRunUpdateSplitGroupAction).toHaveBeenCalledWith({
      expense: splitExpense,
      newMonths: 4,
      alertFn: expect.any(Function),
    });
  });

  test('행 간 합치기는 기존 대상·원본 순서를 유지한다', async () => {
    const onMergeExpenses = jest.fn().mockResolvedValue(undefined);
    render(
      <ExpenseDetail
        {...defaultProps}
        onMergeExpenses={onMergeExpenses}
      />
    );

    fireEvent.drop(screen.getByText('둘째 상점'), {
      dataTransfer: {
        getData: () => firstExpense.id,
      },
    });

    await waitFor(() => {
      expect(onMergeExpenses).toHaveBeenCalledWith(secondExpense, firstExpense);
    });
  });

  test('합치기 진행 중 중복 drop을 막고 실패를 AppDialog로 안내한다', async () => {
    let rejectMerge: (reason?: unknown) => void = () => undefined;
    const onMergeExpenses = jest.fn(() => new Promise<void>((_resolve, reject) => {
      rejectMerge = reject;
    }));
    render(
      <ExpenseDetail
        {...defaultProps}
        onMergeExpenses={onMergeExpenses}
      />
    );
    const target = screen.getByText('둘째 상점');
    const drop = () => fireEvent.drop(target, {
      dataTransfer: { getData: () => firstExpense.id },
    });

    drop();
    drop();

    expect(onMergeExpenses).toHaveBeenCalledTimes(1);
    expect(screen.getByText('지출을 합치는 중입니다')).toBeInTheDocument();

    await act(async () => {
      rejectMerge(new Error('VERSION_MISMATCH'));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mockShowAlert).toHaveBeenCalledWith(
        expect.stringContaining('VERSION_MISMATCH'),
        '합치기 실패'
      );
    });
    expect(screen.queryByText('지출을 합치는 중입니다')).not.toBeInTheDocument();
  });

  test('Android touchcancel은 drag 상태와 body scroll 잠금을 즉시 해제한다', () => {
    jest.useFakeTimers();
    try {
      render(
        <ExpenseDetail
          {...defaultProps}
          onMergeExpenses={jest.fn().mockResolvedValue(undefined)}
        />
      );
      const row = getExpenseRow('첫째 상점');

      fireEvent.touchStart(row, {
        touches: [touchPoint(10, 10)],
      });
      act(() => {
        jest.advanceTimersByTime(500);
      });

      expect(document.body.style.overflow).toBe('hidden');
      fireEvent.touchCancel(row);
      expect(document.body.style.overflow).toBe('');
      expect(row).toHaveAttribute('draggable', 'true');
      expect(screen.queryByText('다른 항목 위에 놓으면 합쳐집니다'))
        .not.toBeInTheDocument();
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test('touchstart 즉시 native drag를 끄고 dragstart 기본 동작을 막는다', () => {
    jest.useFakeTimers();
    try {
      render(
        <ExpenseDetail
          {...defaultProps}
          onMergeExpenses={jest.fn().mockResolvedValue(undefined)}
        />
      );
      const row = getExpenseRow('첫째 상점');

      fireEvent.touchStart(row, {
        touches: [touchPoint(10, 10)],
      });

      expect(row).toHaveAttribute('draggable', 'false');

      const dataTransfer = {
        setData: jest.fn(),
        effectAllowed: 'none',
      };
      const dragStartEvent = createEvent.dragStart(row, { dataTransfer });
      fireEvent(row, dragStartEvent);

      expect(dragStartEvent.defaultPrevented).toBe(true);
      expect(dataTransfer.setData).not.toHaveBeenCalled();

      fireEvent.touchEnd(row);
      expect(row).toHaveAttribute('draggable', 'true');
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test('12px 미세 이동은 롱프레스를 유지하고 500ms 경계의 touchend도 ref 상태로 합친다', async () => {
    jest.useFakeTimers();
    try {
      const onMergeExpenses = jest.fn().mockResolvedValue(undefined);
      render(
        <ExpenseDetail
          {...defaultProps}
          onMergeExpenses={onMergeExpenses}
        />
      );
      const sourceRow = getExpenseRow('첫째 상점');
      const targetRow = getExpenseRow('둘째 상점');
      mockExpenseRowRect(targetRow, {
        left: 0,
        top: 100,
        right: 200,
        bottom: 200,
      });

      fireEvent.touchStart(sourceRow, {
        touches: [touchPoint(10, 10)],
      });
      fireEvent.touchMove(sourceRow, {
        touches: [touchPoint(22, 10)],
      });

      act(() => {
        jest.advanceTimersByTime(499);
      });
      expect(screen.queryByText('다른 항목 위에 놓으면 합쳐집니다'))
        .not.toBeInTheDocument();

      await act(async () => {
        jest.advanceTimersByTime(1);
        fireEvent.touchMove(sourceRow, {
          touches: [touchPoint(50, 150)],
        });
        fireEvent.touchEnd(sourceRow);
        await Promise.resolve();
      });

      expect(onMergeExpenses).toHaveBeenCalledWith(secondExpense, firstExpense);
      expect(sourceRow).toHaveAttribute('draggable', 'true');
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test('두 번째 손가락이 다른 행에 닿으면 지출을 합치지 않고 스크롤을 돌려준다', () => {
    jest.useFakeTimers();
    try {
      const onMergeExpenses = jest.fn();
      render(<ExpenseDetail {...defaultProps} onMergeExpenses={onMergeExpenses} />);
      const source = getExpenseRow('첫째 상점');
      const target = getExpenseRow('둘째 상점');
      const overflow = document.body.style.overflow;
      mockExpenseRowRect(target, { left: 0, top: 100, right: 200, bottom: 200 });
      fireEvent.touchStart(source, { touches: [touchPoint(10, 10)] });
      act(() => jest.advanceTimersByTime(500));
      fireEvent.touchMove(source, { touches: [touchPoint(50, 150)] });
      fireEvent.touchStart(target, { touches: [touchPoint(50, 150), touchPoint(80, 160)] });
      expect(document.body.style.overflow).toBe(overflow);
      fireEvent.touchEnd(source);
      expect(onMergeExpenses).not.toHaveBeenCalled();
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test('롱프레스 전에 16px 임계값을 넘으면 합치기 모드를 시작하지 않는다', () => {
    jest.useFakeTimers();
    try {
      const onMergeExpenses = jest.fn().mockResolvedValue(undefined);
      render(
        <ExpenseDetail
          {...defaultProps}
          onMergeExpenses={onMergeExpenses}
        />
      );
      const row = getExpenseRow('첫째 상점');

      fireEvent.touchStart(row, {
        touches: [touchPoint(10, 10)],
      });
      fireEvent.touchMove(row, {
        touches: [touchPoint(27, 10)],
      });
      act(() => {
        jest.advanceTimersByTime(500);
      });

      expect(screen.queryByText('다른 항목 위에 놓으면 합쳐집니다'))
        .not.toBeInTheDocument();
      expect(document.body.style.overflow).toBe('');
      expect(onMergeExpenses).not.toHaveBeenCalled();

      fireEvent.touchEnd(row);
      expect(row).toHaveAttribute('draggable', 'true');
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test('롱프레스 뒤 합성 click 한 번만 막고 다음 일반 click은 편집을 연다', () => {
    jest.useFakeTimers();
    try {
      render(
        <ExpenseDetail
          {...defaultProps}
          onMergeExpenses={jest.fn().mockResolvedValue(undefined)}
        />
      );
      const row = getExpenseRow('첫째 상점');

      fireEvent.touchStart(row, {
        touches: [touchPoint(10, 10)],
      });
      act(() => {
        jest.advanceTimersByTime(500);
      });
      fireEvent.touchEnd(row);

      fireEvent.click(row);
      expect(screen.queryByTestId('expense-edit-modal')).not.toBeInTheDocument();

      fireEvent.click(row);
      expect(screen.getByTestId('expense-edit-modal')).toHaveAttribute(
        'data-expense-id',
        firstExpense.id
      );
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });
});

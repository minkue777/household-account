import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { useState, type ComponentProps } from 'react';

import type { Expense } from '@/types/expense';

const mockShowAlert = jest.fn().mockResolvedValue(undefined);

jest.mock('@/contexts/CategoryContext', () => ({
  useCategoryContext: () => ({
    activeCategories: [
      { key: 'food', label: '식비', color: '#ef4444' },
      { key: 'living', label: '생활', color: '#3b82f6' },
    ],
    isLoading: false,
    getCategoryLabel: (category: string) => category,
  }),
}));

jest.mock('@/contexts/AppDialogContext', () => ({
  useAppDialog: () => ({ showAlert: mockShowAlert }),
}));

import ExpenseEditModal from '@/components/expense/ExpenseEditModal';
import { useExpenseEditor } from '@/components/expense/hooks/useExpenseEditor';

const expense: Expense = {
  id: 'expense-1',
  aggregateVersion: 3,
  date: '2026-07-27',
  time: '12:30',
  merchant: '테스트 가맹점',
  amount: 10_000,
  category: 'food',
  transactionType: 'expense',
};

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

function selectRememberedCategory(): void {
  fireEvent.click(screen.getByRole('button', { name: '생활' }));
  fireEvent.click(screen.getByRole('checkbox'));
}

function EditorHarness({
  onClosed = jest.fn(),
  ...props
}: Omit<ComponentProps<typeof ExpenseEditModal>, 'isOpen' | 'onClose'> & { onClosed?: () => void }) {
  const [isOpen, setIsOpen] = useState(true);
  return isOpen ? <ExpenseEditModal {...props} isOpen onClose={() => {
    onClosed();
    setIsOpen(false);
  }} /> : <button onClick={() => setIsOpen(true)}>다시 열기</button>;
}

function SelectionHarness({ source }: { source: Expense }) {
  const editor = useExpenseEditor();
  return <>
    <button onClick={() => editor.selectExpense(source)}>거래 선택</button>
    {editor.expense && <ExpenseEditModal
      key={editor.editorKey}
      expense={editor.expense}
      isOpen
      onClose={() => editor.selectExpense(null)}
      onSave={jest.fn()}
      allowRememberMerchant
      transactionType="expense"
    />}
  </>;
}

describe('ExpenseEditModal 저장 pipeline 계약', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockShowAlert.mockResolvedValue(undefined);
  });

  test.each(['income', 'expense'] as const)('%s 수정에서 잘못된 금액과 빈 날짜를 막고 수정한 금액으로 저장한다', async transactionType => {
    const onSave = jest.fn();
    render(<EditorHarness expense={{ ...expense, transactionType, memo: '교통비' }} onSave={onSave} transactionType={transactionType} />);
    const amount = screen.getByLabelText('금액');
    const date = screen.getByLabelText('날짜');
    const save = screen.getByRole('button', { name: '저장' });
    for (const value of ['1.2', '1e4', '9007199254740992']) {
      fireEvent.change(amount, { target: { value } });
      expect(save).toBeDisabled();
    }
    fireEvent.change(amount, { target: { value: '15200' } });
    fireEvent.change(date, { target: { value: '' } });
    expect(save).toBeDisabled();
    fireEvent.change(date, { target: { value: expense.date } });
    await act(async () => { fireEvent.click(save); });
    expect(onSave).toHaveBeenCalledWith({ amount: 15200 }, false);
  });

  test('금액이나 메모를 수정하면 저장 전까지 서버 원본과 다른 미리보기와 월별 분할을 막는다', async () => {
    const onSave = jest.fn();
    const onSplitMonths = jest.fn();
    render(<EditorHarness expense={expense} onSave={onSave} onSplitMonths={onSplitMonths} transactionType="expense" />);
    fireEvent.click(screen.getByRole('button', { name: '월별 분할' }));
    expect(screen.getByText('월 5,000원')).toBeVisible();
    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '12000' } });
    expect(screen.queryByText('월 6,000원')).toBeNull();
    expect(screen.queryByRole('button', { name: '분할 적용' })).toBeNull();
    expect(screen.getByText(/먼저 저장/)).toBeVisible();
    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '10000' } });
    expect(screen.getByRole('button', { name: '분할 적용' })).toBeEnabled();
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '영수증 확인' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '저장' })); });
    expect(onSave).toHaveBeenCalledWith({ memo: '영수증 확인' }, false);
    expect(onSplitMonths).not.toHaveBeenCalled();
  });

  test('분할 개월 수정에서 소수·지수·음수 값을 임의로 2개월로 바꾸지 않는다', () => {
    const onUpdateSplitGroup = jest.fn();
    render(<EditorHarness expense={{ ...expense, splitGroupId: 'group', splitIndex: 1, splitTotal: 3 }}
      onUpdateSplitGroup={onUpdateSplitGroup} onSave={jest.fn()} transactionType="expense" />);
    fireEvent.click(screen.getByRole('button', { name: '개월 수 변경' }));
    const memo = screen.getByPlaceholderText('메모를 입력하세요');
    fireEvent.change(memo, { target: { value: '수정 중' } });
    expect(screen.getByRole('button', { name: '변경' })).toBeDisabled();
    fireEvent.change(memo, { target: { value: '' } });
    const input = screen.getByLabelText('변경할 분할 개월 수');
    const change = screen.getByRole('button', { name: '변경' });
    for (const value of ['1.5', '1e2', '-3', '1', '']) {
      fireEvent.change(input, { target: { value } });
      expect(change).toBeDisabled();
    }
    fireEvent.change(input, { target: { value: '4' } });
    expect(change).toBeEnabled();
    fireEvent.click(change);
    fireEvent.click(within(screen.getByRole('dialog', { name: '분할 개월 수 변경' })).getByRole('button', { name: '변경' }));
    expect(onUpdateSplitGroup).toHaveBeenCalledWith(4);
  });

  test.each([
    { type: 'expense', title: '지출 삭제', field: '가맹점명', name: '테스트 가맹점' },
    { type: 'income', title: '수입 삭제', field: '항목', name: '교통비 정산' },
  ] as const)('$title 확인은 수정 중인 값 대신 저장된 항목을 명시하고 취소하면 초안을 유지한다', ({ type, title, field, name }) => {
    const onDelete = jest.fn();
    render(<EditorHarness
      expense={{ ...expense, transactionType: type, memo: '교통비 정산' }}
      transactionType={type}
      onSave={jest.fn()}
      onDelete={onDelete}
    />);
    fireEvent.change(screen.getByLabelText(field), { target: { value: '변경 중' } });
    fireEvent.change(screen.getByLabelText('금액'), { target: { value: '32000' } });
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    const prompt = screen.getByRole('dialog', { name: title });
    expect(prompt).toHaveTextContent(name);
    expect(prompt).toHaveTextContent('10,000원');
    expect(prompt).not.toHaveTextContent('변경 중');
    fireEvent.click(within(prompt).getByRole('button', { name: '취소' }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByLabelText(field)).toHaveValue('변경 중');
    expect(screen.getByLabelText('금액')).toHaveValue(32000);
  });

  test('목록 갱신은 편집 초안을 보존하고 같은 거래를 다시 선택하면 새 원본으로 초기화한다', () => {
    const view = render(<SelectionHarness source={expense} />);
    fireEvent.click(screen.getByRole('button', { name: '거래 선택' }));
    selectRememberedCategory();
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '미저장 초안' } });
    view.rerender(<SelectionHarness source={{ ...expense, aggregateVersion: 4, memo: '최신 원본' }} />);
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('미저장 초안');
    expect(screen.getByRole('checkbox')).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '거래 선택' }));
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('최신 원본');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    const selected = screen.getByRole('button', { name: '식비', pressed: true });
    expect(selected).toBeVisible();
    expect(selected.querySelector('[aria-hidden="true"]')).toHaveStyle({ backgroundColor: '#F8794D' });
  });

  test('[MER-005] 카테고리와 기억 선택을 한 번 전달하고 서버 응답 전에 편집 화면을 숨긴다', async () => {
    const transactionSave = deferred();
    const onSave = jest.fn(() => transactionSave.promise);
    const onClose = jest.fn();

    render(
      <EditorHarness
        expense={expense}
        onClosed={onClose}
        onSave={onSave}
        allowRememberMerchant
        transactionType="expense"
      />
    );
    selectRememberedCategory();

    const saveButton = screen.getByRole('button', { name: '저장' });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({ category: 'living' }, true);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '저장 중...' })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('메모를 입력하세요')).not.toBeInTheDocument();

    await act(async () => {
      transactionSave.resolve();
      await transactionSave.promise;
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();
  });

  test('메모만 저장해도 서버 응답 전에 편집 화면을 숨기고 성공 후 부모 선택을 정리한다', async () => {
    const transactionSave = deferred();
    const onSave = jest.fn(() => transactionSave.promise);
    const onClose = jest.fn();
    render(<EditorHarness expense={expense} onClosed={onClose} onSave={onSave} transactionType="expense" />);
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '즉시 반영할 메모' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));

    expect(onSave).toHaveBeenCalledWith({ memo: '즉시 반영할 메모' }, false);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      transactionSave.resolve();
      await transactionSave.promise;
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockShowAlert).not.toHaveBeenCalled();
  });

  test('거래 저장 실패 시 초안과 기억 선택을 보존하고 같은 입력으로 다시 저장할 수 있다', async () => {
    const transactionSave = deferred();
    const alertAcknowledged = deferred();
    mockShowAlert.mockReturnValueOnce(alertAcknowledged.promise);
    const onSave = jest.fn().mockImplementationOnce(() => transactionSave.promise).mockResolvedValue(undefined);
    const onClose = jest.fn();

    render(
      <EditorHarness
        expense={expense}
        onClosed={onClose}
        onSave={onSave}
        allowRememberMerchant
        transactionType="expense"
      />
    );
    selectRememberedCategory();
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '남겨야 하는 메모' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();

    await act(async () => {
      transactionSave.reject(new Error('VERSION_MISMATCH'));
      await transactionSave.promise.catch(() => undefined);
    });

    await waitFor(() => {
      expect(mockShowAlert).toHaveBeenCalledWith(
        expect.stringContaining('VERSION_MISMATCH'),
        '지출 수정 실패'
      );
    });
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();
    await act(async () => {
      alertAcknowledged.resolve();
      await alertAcknowledged.promise;
    });
    expect(screen.getByRole('dialog', { name: '지출 수정' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('남겨야 하는 메모');
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.getByRole('button', { name: '저장' })).toBeEnabled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onSave).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls).toEqual([
      [{ category: 'living', memo: '남겨야 하는 메모' }, true],
      [{ category: 'living', memo: '남겨야 하는 메모' }, true],
    ]);
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();
  });

  test('저장 중 원장 갱신과 실패 원복이 입력을 지우지 않으며 다시 열면 최신 원본을 사용한다', async () => {
    const transactionSave = deferred();
    const onSave = jest.fn(() => transactionSave.promise);
    const { rerender } = render(<EditorHarness expense={expense} onSave={onSave} transactionType="expense" />);
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '작성 중 메모' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    const updatedExpense = { ...expense, memo: '다른 기기의 메모', aggregateVersion: 4 };
    rerender(<EditorHarness expense={updatedExpense} onSave={onSave} transactionType="expense" />);
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();
    await act(async () => {
      transactionSave.reject(new Error('VERSION_MISMATCH'));
      await transactionSave.promise.catch(() => undefined);
    });
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('작성 중 메모');
    fireEvent.click(screen.getByRole('button', { name: '닫기' }));
    fireEvent.click(screen.getByRole('button', { name: '다시 열기' }));
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('다른 기기의 메모');
  });

  test.each(['성공', '실패'])('다른 편집창을 연 뒤 이전 저장의 늦은 %s 응답은 새 초안을 닫거나 오류창을 띄우지 않는다', async (outcome) => {
    const transactionSave = deferred();
    const onClose = jest.fn();
    const onSave = jest.fn(() => transactionSave.promise);
    const view = render(<EditorHarness key="first-editor" expense={expense} onClosed={onClose} onSave={onSave} transactionType="expense" />);
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '저장할 메모' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();
    view.rerender(<EditorHarness key="second-editor" expense={{ ...expense, id: 'expense-2' }} onClosed={onClose} onSave={onSave} transactionType="expense" />);
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '새 편집창의 초안' } });
    await act(async () => {
      if (outcome === '성공') transactionSave.resolve();
      else transactionSave.reject(new Error('OLD_SAVE_REJECTED'));
      await transactionSave.promise.catch(() => undefined);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(mockShowAlert).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '지출 수정' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('새 편집창의 초안');
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  test('[MER-005] 기억을 선택하지 않으면 단일 거래 수정만 요청한다', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined);
    render(<ExpenseEditModal expense={expense} isOpen onClose={jest.fn()} onSave={onSave} allowRememberMerchant transactionType="expense" />);
    fireEvent.click(screen.getByRole('button', { name: '생활' }));
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ category: 'living' }, false));
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  test.each(['expense', 'income'] as const)('[T-LED-008] %s 삭제 확인 즉시 창을 숨기고 중복 제출 없이 성공 후 선택을 정리한다', async (transactionType) => {
    const deletion = deferred();
    const onDelete = jest.fn(() => deletion.promise);
    const onClose = jest.fn();
    render(<EditorHarness expense={{ ...expense, transactionType }} onClosed={onClose} onSave={jest.fn()} onDelete={onDelete} transactionType={transactionType} />);
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    expect(onDelete).not.toHaveBeenCalled();
    const deleteButtons = screen.getAllByRole('button', { name: '삭제' });
    const confirmButton = deleteButtons[deleteButtons.length - 1];
    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      deletion.resolve();
      await deletion.promise;
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockShowAlert).not.toHaveBeenCalled();
  });

  test('[T-LED-008] 삭제는 즉시 숨기되 실패 안내 확인 후 초안과 기억 선택을 복원하고 다시 시도할 수 있다', async () => {
    const deletion = deferred();
    const alertAcknowledged = deferred();
    mockShowAlert.mockReturnValueOnce(alertAcknowledged.promise);
    const onDelete = jest.fn().mockImplementationOnce(() => deletion.promise).mockResolvedValue(undefined);
    const onClose = jest.fn();

    render(
      <EditorHarness
        expense={expense}
        onClosed={onClose}
        onSave={jest.fn()}
        onDelete={onDelete}
        allowRememberMerchant
        transactionType="expense"
      />
    );

    selectRememberedCategory();
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '삭제 전 초안' } });
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    const deleteButtons = screen.getAllByRole('button', { name: '삭제' });
    fireEvent.click(deleteButtons[deleteButtons.length - 1]);

    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await act(async () => {
      deletion.reject(new Error('DELETE_REJECTED'));
      await deletion.promise.catch(() => undefined);
    });

    await waitFor(() => {
      expect(mockShowAlert).toHaveBeenCalledWith(
        expect.stringContaining('DELETE_REJECTED'),
        '지출 삭제 실패'
      );
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await act(async () => {
      alertAcknowledged.resolve();
      await alertAcknowledged.promise;
    });
    expect(screen.getByRole('dialog', { name: '지출 수정' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('삭제 전 초안');
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.getByRole('button', { name: '생활', pressed: true })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    const retryButtons = screen.getAllByRole('button', { name: '삭제' });
    fireEvent.click(retryButtons[retryButtons.length - 1]);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onDelete).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();
  });

  test.each(['성공', '실패'])('[T-LED-008] 다른 편집창을 연 뒤 이전 삭제의 늦은 %s 응답은 새 초안에 간섭하지 않는다', async (outcome) => {
    const deletion = deferred();
    const onDelete = jest.fn(() => deletion.promise);
    const onClose = jest.fn();
    const view = render(<EditorHarness key="first-editor" expense={expense} onClosed={onClose} onSave={jest.fn()} onDelete={onDelete} transactionType="expense" />);
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    const deleteButtons = screen.getAllByRole('button', { name: '삭제' });
    fireEvent.click(deleteButtons[deleteButtons.length - 1]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    view.rerender(<EditorHarness key="second-editor" expense={{ ...expense, id: 'expense-2' }} onClosed={onClose} onSave={jest.fn()} transactionType="expense" />);
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '새 편집창의 초안' } });
    await act(async () => {
      if (outcome === '성공') deletion.resolve();
      else deletion.reject(new Error('OLD_DELETE_REJECTED'));
      await deletion.promise.catch(() => undefined);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(mockShowAlert).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('새 편집창의 초안');
  });

  test('가구원 알림 전송도 즉시 닫되 원격 실패를 AppDialog로 알린다', async () => {
    const notification = deferred();
    const onNotifyPartner = jest.fn(() => notification.promise);
    const onClose = jest.fn();

    render(
      <ExpenseEditModal
        expense={expense}
        isOpen
        onClose={onClose}
        onSave={jest.fn()}
        onNotifyPartner={onNotifyPartner}
        transactionType="expense"
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '알림 보내기' }));

    expect(onNotifyPartner).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      notification.reject(new Error('NOTIFICATION_REJECTED'));
      await notification.promise.catch(() => undefined);
    });

    await waitFor(() => {
      expect(mockShowAlert).toHaveBeenCalledWith(
        expect.stringContaining('NOTIFICATION_REJECTED'),
        '알림 전송 실패'
      );
    });
  });

  test('항목 분할 복원 중 연속 입력을 막고 세션 만료로 실패하면 초안을 열어 둔 채 재시도를 허용한다', async () => {
    const pending = deferred();
    const restore = jest.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(undefined);
    const onClosed = jest.fn();
    render(<EditorHarness transactionType="expense" expense={{ ...expense, derivedFromTransactionId: 'original' }}
      onSave={jest.fn()} onRestoreItemSplit={restore} onClosed={onClosed} />);
    const memo = screen.getByPlaceholderText('메모를 입력하세요');
    fireEvent.change(memo, { target: { value: '수정 중인 메모' } });
    const button = screen.getByRole('button', { name: '항목 분할 되돌리기' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(restore).toHaveBeenCalledTimes(1);
    await act(async () => pending.reject(new Error('인증된 가구 세션이 필요합니다.')));
    expect(mockShowAlert).toHaveBeenCalledWith(expect.stringContaining('항목 분할을 되돌리지 못했습니다.'));
    expect(onClosed).not.toHaveBeenCalled();
    expect(memo).toHaveValue('수정 중인 메모');

    fireEvent.click(button);
    await screen.findByRole('button', { name: '다시 열기' });
    expect(restore).toHaveBeenCalledTimes(2);
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  test('월 분할 취소는 원격 명령을 기다리지 않고 모달부터 즉시 닫는다', async () => {
    const cancellation = deferred();
    const onCancelSplitGroup = jest.fn(() => cancellation.promise);
    const onClose = jest.fn();
    const splitExpense: Expense = {
      ...expense,
      id: 'split-expense-1',
      merchant: '테스트 (1/2)',
      splitGroupId: 'split-group-1',
      splitIndex: 1,
      splitTotal: 2,
    };

    render(
      <ExpenseEditModal
        expense={splitExpense}
        isOpen
        onClose={onClose}
        onSave={jest.fn()}
        onCancelSplitGroup={onCancelSplitGroup}
        transactionType="expense"
      />
    );

    const cancelButton = screen.getByRole('button', { name: '분할 취소' });
    fireEvent.click(cancelButton);
    fireEvent.click(cancelButton);

    expect(onCancelSplitGroup).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(
      onCancelSplitGroup.mock.invocationCallOrder[0]
    );

    await act(async () => {
      cancellation.resolve();
      await cancellation.promise;
    });
  });
});

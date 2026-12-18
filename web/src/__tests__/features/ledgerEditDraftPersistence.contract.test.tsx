import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Expense } from '@/types/expense';
import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';

const mockAddManualExpense = jest.fn();
const mockSplitExpense = jest.fn();
const mockUpdateExpense = jest.fn();
const mockDeleteExpense = jest.fn();
const mockShowAlert = jest.fn().mockResolvedValue(undefined);
let mockExpenses: Expense[] = [];
let mockYearlyExpenses: Expense[] = [];
let mockHouseholdKey = 'household-1';
let mockCurrencyType = 'gyeonggi';

jest.mock('@/lib/expenseService', () => ({
  addManualExpense: (...args: unknown[]) => mockAddManualExpense(...args),
  splitExpense: (...args: unknown[]) => mockSplitExpense(...args),
  updateExpense: (...args: unknown[]) => mockUpdateExpense(...args),
  deleteExpense: (...args: unknown[]) => mockDeleteExpense(...args),
}));
jest.mock('@/contexts/AppDialogContext', () => ({
  useAppDialog: () => ({ showAlert: mockShowAlert }),
}));
jest.mock('@/contexts/HouseholdContext', () => ({
  useHousehold: () => ({ householdKey: mockHouseholdKey, isSessionVerified: true }),
}));
jest.mock('@/contexts/CategoryContext', () => ({
  useCategoryContext: () => ({
    isLoading: false, serverSnapshotReady: true, readError: null,
    activeCategories: [{ key: 'food', label: '식비', color: '#ef4444' }],
    getCategoryLabel: () => '식비', getCategoryColor: () => '#ef4444',
  }),
}));
jest.mock('@/contexts/LedgerReadModelContext', () => ({
  useLedgerReadModel: () => ({
    expenses: mockExpenses, isLoading: false, serverSnapshotReady: true, readError: null,
    displayedHousehold: null, setDisplayedHousehold: jest.fn(),
    yearSummary: { expenses: mockYearlyExpenses, total: null, error: null },
    localCurrencyBalance: { currencyType: mockCurrencyType, balance: 972_229, updatedAt: null },
    localCurrencySettled: true, localCurrencyReady: true,
    readRefreshKey: 'read-1', prefetchAdjacentPeriods: jest.fn(),
  }),
}));
jest.mock('@/features/home-preferences/homePreferences', () => ({
  useHomePreferences: () => ({ configuration: { leftCard: 'localCurrencyBalance', rightCard: 'monthlySpent' }, ready: true, error: false }),
}));
jest.mock('@/features/ledger/useLedgerHomeReadiness', () => ({ useLedgerHomeReadiness: jest.fn() }));
jest.mock('@/features/ledger/useLedgerEditLink', () => ({ useLedgerEditLink: jest.fn() }));

// Keep the real LedgerPage, summary cards, currency details and edit form.
jest.mock('@/components/Calendar', () => ({
  __esModule: true,
  default: ({ onDateClick }: { onDateClick: (date: string) => void }) => <>
    <button onClick={() => onDateClick('2026-09-17')}>17일</button>
    <button onClick={() => onDateClick('2026-09-18')}>18일</button>
  </>,
}));
jest.mock('@/components/CategorySummary', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/HomeHeader', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/CategoryDetailModal', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/expense/IncomeSummaryModal', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/search/SearchModal', () => ({ __esModule: true, default: () => null }));

import LedgerPage from '@/components/home/LedgerPage';

const original: Expense = {
  id: 'expense-1', aggregateVersion: 7, date: '2026-09-17', time: '12:30',
  merchant: '하나뿐인 거래', amount: 10_000, category: 'food', transactionType: 'expense',
};

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function openEditor() {
  const view = render(<LedgerPage transactionType="expense" />);
  fireEvent.click(screen.getByRole('button', { name: '17일' }));
  fireEvent.click(await screen.findByText(original.merchant));
  return view;
}

describe('홈 원장 편집의 낙관적 목록 변경과 초안 수명', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExpenses = [original];
    mockYearlyExpenses = [];
    mockHouseholdKey = 'household-1';
    mockCurrencyType = 'gyeonggi';
    mockShowAlert.mockResolvedValue(undefined);
  });

  test('수정 모듈 준비 중 세션이 바뀌면 이전 초안을 새 세션으로 전송하지 않는다', async () => {
    const scope = { sessionGeneration: 1, principalUid: 'user', memberId: 'member', householdId: mockHouseholdKey };
    setClientSessionScope(scope);
    try {
      await openEditor();
      fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '기존 가구의 초안' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '저장' }));
        setClientSessionScope({ ...scope, sessionGeneration: 2 });
      });
      expect(mockUpdateExpense).not.toHaveBeenCalled();
    } finally {
      clearClientSessionScope();
    }
  });

  test('[PWA-008] 수정 거절은 기존 초안을 돌려주고 앱 갱신 안내에 다시 시도 알림을 덧붙이지 않는다', async () => {
    mockUpdateExpense.mockRejectedValueOnce({ code: 'UPDATE_REQUIRED' });
    await openEditor();
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '수정 중' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByDisplayValue('수정 중')).toBeVisible();
    expect(mockShowAlert).not.toHaveBeenCalled();
    expect(mockUpdateExpense).toHaveBeenCalledTimes(1);
  });

  test.each([true, false])('[PWA-008] 추가 거절은 새 지출을 덮지 않고 같은 세션에서만 복원된다 (세션 교체 %s)', async changed => {
    const scope = { sessionGeneration: 1, principalUid: 'user', memberId: 'member', householdId: mockHouseholdKey };
    setClientSessionScope(scope);
    try {
      const save = deferred();
      mockAddManualExpense.mockImplementationOnce(() => save.promise);
      const view = render(<LedgerPage transactionType="expense" />);
      fireEvent.click(screen.getByRole('button', { name: '17일' }));
      const open = async () => fireEvent.click(await screen.findByRole('button', { name: '지출 추가' }));
      await open();
      fireEvent.change(await screen.findByLabelText('가맹점명'), { target: { value: '이전 가게' } });
      fireEvent.change(screen.getByLabelText('금액'), { target: { value: '10000' } });
      fireEvent.click(screen.getByRole('button', { name: '추가' }));
      await waitFor(() => expect(mockAddManualExpense).toHaveBeenCalledTimes(1));
      if (changed) {
        setClientSessionScope({ ...scope, sessionGeneration: 2 });
        view.rerender(<LedgerPage transactionType="expense" />);
      }
      await open();
      fireEvent.change(await screen.findByLabelText('가맹점명'), { target: { value: '새 가게' } });
      await act(async () => { save.reject({ code: 'UPDATE_REQUIRED' }); });
      expect(screen.getByLabelText('가맹점명')).toHaveValue('새 가게');
      fireEvent.click(screen.getByRole('button', { name: '취소' }));
      if (changed) {
        expect(screen.queryByText('작성하던 입력 다시 열기')).not.toBeInTheDocument();
      } else {
        fireEvent.click(screen.getByText('작성하던 입력 다시 열기'));
        expect(await screen.findByLabelText('가맹점명')).toHaveValue('이전 가게');
      }
      expect(mockAddManualExpense).toHaveBeenCalledTimes(1);
    } finally {
      clearClientSessionScope();
    }
  });

  test('[PWA-008] 항목 분리 거절 시 금액과 메모를 그대로 다시 열 수 있다', async () => {
    mockSplitExpense.mockRejectedValueOnce({ code: 'UPDATE_REQUIRED' });
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: '분리' }));
    fireEvent.change(screen.getByLabelText('항목 1 금액'), { target: { value: '3400' } });
    fireEvent.change(screen.getAllByPlaceholderText('메모 입력')[1], { target: { value: '두 번째 항목' } });
    fireEvent.click(screen.getByRole('button', { name: '나누기' }));
    expect(screen.queryByText('지출 내역 분리')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByText('작성하던 입력 다시 열기'));
    expect(await screen.findByLabelText('항목 1 금액')).toHaveValue('3400');
    expect(screen.getByLabelText('항목 2 금액')).toHaveValue('6600');
    expect(screen.getAllByPlaceholderText('메모 입력')[1]).toHaveValue('두 번째 항목');
    expect(mockSplitExpense).toHaveBeenCalledTimes(1);
    expect(mockShowAlert).not.toHaveBeenCalled();
  });

  test('선택 날짜는 최신 순으로 표시하고 다른 날짜와 연간 내역의 태그도 편집에 제안한다', async () => {
    mockExpenses = [
      original,
      { ...original, id: 'late', merchant: '늦은 거래', time: '20:05' },
      { ...original, id: 'other', merchant: '다른 날', date: '2026-09-18', tags: ['여행'] },
    ];
    mockYearlyExpenses = [{ ...original, id: 'annual', date: '2026-08-20', tags: ['여행', '가족'] }];
    const view = render(<LedgerPage transactionType="expense" />);
    fireEvent.click(screen.getByRole('button', { name: '17일' }));
    expect((await screen.findAllByText(/거래$/)).map(item => item.textContent))
      .toEqual(['늦은 거래', original.merchant]);
    expect(screen.queryByText('다른 날')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText(original.merchant));
    expect(screen.getAllByRole('button', { name: /^#/ }).map(item => item.textContent))
      .toEqual(['#여행', '#가족']);
    mockYearlyExpenses = [];
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(screen.queryByRole('button', { name: '#가족' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '#여행' })).toBeInTheDocument();
  });

  test('[T-LED-004][LED-010][DEC-057] 열린 지역화폐 상세에는 선택한 유형의 최신 거래만 표시한다', async () => {
    const selected = Array.from({ length: 41 }, (_, index): Expense => ({
      ...original, id: `gyeonggi-${index + 1}`, merchant: `경기 가맹점 ${index + 1}`,
      amount: 1_000 + index, cardType: 'captured', localCurrencyType: 'gyeonggi',
    }));
    const other = { ...original, id: 'daejeon-1', merchant: '대전 결제', localCurrencyType: 'daejeon' };
    const legacy = { ...original, id: 'legacy-local-currency', merchant: '유형 미상', cardType: 'local_currency' };
    mockExpenses = [...selected, other, legacy];
    const view = render(<LedgerPage transactionType="expense" />);
    fireEvent.click(screen.getByText('지역화폐 잔액'));
    expect(await screen.findAllByText(/^경기 가맹점 /)).toHaveLength(41);
    expect(screen.queryByText('대전 결제')).not.toBeInTheDocument();
    expect(screen.queryByText('유형 미상')).not.toBeInTheDocument();

    mockCurrencyType = 'daejeon';
    mockExpenses = [{ ...selected[0], merchant: '정정된 결제', amount: 321 }, other, legacy];
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(screen.getByText('정정된 결제')).toBeInTheDocument();
    expect(screen.queryByText(/^경기 가맹점 /)).not.toBeInTheDocument();
    expect(screen.queryByText('대전 결제')).not.toBeInTheDocument();
    expect(screen.queryByText('유형 미상')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '닫기' }));
    fireEvent.click(screen.getByText('지역화폐 잔액'));
    expect(await screen.findByText('대전 결제')).toBeInTheDocument();
    expect(screen.queryByText('정정된 결제')).not.toBeInTheDocument();
  });

  test('저장 즉시 편집창을 숨기고 선택 날짜가 비어도 실패 후 날짜·메모 초안을 복원한다', async () => {
    const save = deferred();
    mockUpdateExpense.mockImplementationOnce(() => save.promise).mockResolvedValue(undefined);
    const view = await openEditor();
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '보존할 메모' } });
    const dateInput = screen.getByRole('dialog').querySelector('input[type="date"]')!;
    fireEvent.change(dateInput, { target: { value: '2026-09-18' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => expect(mockUpdateExpense).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();

    mockExpenses = [{ ...original, date: '2026-09-18', memo: '보존할 메모' }];
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(screen.getByText('지출 내역이 없습니다')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();

    mockExpenses = [original];
    view.rerender(<LedgerPage transactionType="expense" />);
    await act(async () => {
      save.reject(new Error('SAVE_REJECTED'));
      await save.promise.catch(() => undefined);
    });
    expect(mockShowAlert).toHaveBeenCalledWith(expect.stringContaining('SAVE_REJECTED'), '지출 수정 실패');
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('보존할 메모');
    expect(screen.getByRole('dialog').querySelector('input[type="date"]')).toHaveValue('2026-09-18');
    expect(mockUpdateExpense).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument());
    expect(mockUpdateExpense.mock.calls).toEqual([
      [original.id, { memo: '보존할 메모', date: '2026-09-18' }, 7, false],
      [original.id, { memo: '보존할 메모', date: '2026-09-18' }, 7, false],
    ]);
  });

  test('[T-LED-008] 마지막 거래의 낙관적 삭제는 편집창을 숨기고 삭제 실패 후 초안과 버전을 보존한다', async () => {
    const deletion = deferred();
    mockDeleteExpense.mockImplementationOnce(() => deletion.promise).mockResolvedValue(undefined);
    const view = await openEditor();
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '삭제 전에 작성한 메모' } });
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    let deleteButtons = screen.getAllByRole('button', { name: '삭제' });
    fireEvent.click(deleteButtons[deleteButtons.length - 1]);
    await waitFor(() => expect(mockDeleteExpense).toHaveBeenCalledWith(original.id, 7));

    mockExpenses = [];
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(screen.getByText('지출 내역이 없습니다')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();

    mockExpenses = [original];
    view.rerender(<LedgerPage transactionType="expense" />);
    await act(async () => {
      deletion.reject(new Error('DELETE_REJECTED'));
      await deletion.promise.catch(() => undefined);
    });
    expect(mockShowAlert).toHaveBeenCalledWith(expect.stringContaining('DELETE_REJECTED'), '지출 삭제 실패');
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('삭제 전에 작성한 메모');
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    deleteButtons = screen.getAllByRole('button', { name: '삭제' });
    fireEvent.click(deleteButtons[deleteButtons.length - 1]);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument());
    expect(mockDeleteExpense.mock.calls).toEqual([[original.id, 7], [original.id, 7]]);
  });

  test('같은 달의 다른 날짜를 고르면 상세 제목과 추가 버튼을 유지하고 거래와 합계를 함께 바꾼다', async () => {
    mockExpenses = [original, { ...original, id: 'another', date: '2026-09-18', merchant: '다음 날 거래', amount: 7_300 }];
    render(<LedgerPage transactionType="expense" />);
    fireEvent.click(screen.getByRole('button', { name: '17일' }));
    const title = await screen.findByRole('heading', { name: '9월 17일 (목)' });
    const add = screen.getByRole('button', { name: '지출 추가' });
    const total = screen.getByLabelText('하루 지출 합계');
    expect(total).toHaveTextContent('10,000원');

    fireEvent.click(screen.getByRole('button', { name: '18일' }));
    expect(screen.getByRole('heading', { name: '9월 18일 (금)' })).toBe(title);
    expect(screen.getByRole('button', { name: '지출 추가' })).toBe(add);
    expect(total).toHaveTextContent('7,300원');
    expect(screen.getByText('다음 날 거래')).toBeVisible();
    expect(screen.queryByText(original.merchant)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '18일' }));
    expect(title).not.toBeInTheDocument();
    expect(screen.queryByText('다음 날 거래')).not.toBeInTheDocument();
  });

  test('사용자가 다른 날짜로 이동하면 기존 선택 거래와 편집창을 남기지 않는다', async () => {
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: '18일' }));
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();
    expect(await screen.findByText('지출 내역이 없습니다')).toBeInTheDocument();
  });

  test('가구가 바뀌면 같은 날짜와 거래 ID가 있어도 이전 가구의 편집 초안을 폐기한다', async () => {
    const view = await openEditor();
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '이전 가구 초안' } });
    mockHouseholdKey = 'household-2';
    mockExpenses = [{ ...original, merchant: '새 가구의 거래' }];
    view.rerender(<LedgerPage transactionType="expense" />);
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();
    expect(await screen.findByText('새 가구의 거래')).toBeInTheDocument();
  });

  test.each(['성공', '실패'])('저장 중 같은 거래를 다시 편집하면 이전 저장의 %s 응답과 목록 갱신이 새 초안을 닫거나 지우지 않는다', async (outcome) => {
    const save = deferred();
    mockUpdateExpense.mockImplementationOnce(() => save.promise);
    const view = await openEditor();
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '첫 저장 메모' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();

    mockExpenses = [{ ...original, memo: '첫 저장 메모' }];
    view.rerender(<LedgerPage transactionType="expense" />);
    fireEvent.click(screen.getByText(original.merchant));
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('첫 저장 메모');
    expect(screen.getByRole('button', { name: '저장' })).toBeEnabled();
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '다시 연 창의 새 초안' } });

    mockExpenses = outcome === '성공'
      ? [{ ...original, aggregateVersion: 8, memo: '첫 저장 메모' }]
      : [original];
    view.rerender(<LedgerPage transactionType="expense" />);
    await act(async () => {
      if (outcome === '성공') save.resolve();
      else save.reject(new Error('PREVIOUS_SAVE_REJECTED'));
      await save.promise.catch(() => undefined);
    });

    expect(screen.getByRole('dialog', { name: '지출 수정' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('다시 연 창의 새 초안');
    expect(screen.getByRole('button', { name: '저장' })).toBeEnabled();
    expect(mockUpdateExpense).toHaveBeenCalledTimes(1);
    expect(mockShowAlert).not.toHaveBeenCalled();
  });

  test.each(['날짜 이동', '가구 전환', '다른 거래 선택', '페이지 종료'])('저장 중 %s 이후 늦은 실패는 이전 초안이나 오류창을 다시 열지 않는다', async (transition) => {
    const save = deferred();
    mockUpdateExpense.mockImplementationOnce(() => save.promise);
    const view = await openEditor();
    fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '이전 거래 초안' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();

    if (transition === '날짜 이동') {
      fireEvent.click(screen.getByRole('button', { name: '18일' }));
      await screen.findByText('지출 내역이 없습니다');
    } else if (transition === '가구 전환') {
      mockHouseholdKey = 'household-2';
      mockExpenses = [{ ...original, merchant: '새 가구의 거래' }];
      view.rerender(<LedgerPage transactionType="expense" />);
      await screen.findByText('새 가구의 거래');
    } else if (transition === '다른 거래 선택') {
      mockExpenses = [original, { ...original, id: 'expense-2', merchant: '새로 선택한 거래' }];
      view.rerender(<LedgerPage transactionType="expense" />);
      fireEvent.click(screen.getByText('새로 선택한 거래'));
      fireEvent.change(screen.getByPlaceholderText('메모를 입력하세요'), { target: { value: '새 거래 초안' } });
    } else {
      view.unmount();
    }

    await act(async () => {
      save.reject(new Error('LATE_SAVE_REJECTED'));
      await save.promise.catch(() => undefined);
    });

    expect(mockShowAlert).not.toHaveBeenCalled();
    expect(mockUpdateExpense).toHaveBeenCalledTimes(1);
    if (transition === '다른 거래 선택') {
      expect(screen.getByPlaceholderText('메모를 입력하세요')).toHaveValue('새 거래 초안');
    } else {
      expect(screen.queryByRole('dialog', { name: '지출 수정' })).not.toBeInTheDocument();
    }
  });
});

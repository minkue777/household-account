import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import CategorySettings from '@/components/settings/CategorySettings';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { useCategoryContext } from '@/contexts/CategoryContext';
import { useHousehold } from '@/contexts/HouseholdContext';
import type { CategoryDocument } from '@/types/category';

jest.mock('@/contexts/AppDialogContext', () => ({
  useAppDialog: jest.fn(),
}));

jest.mock('@/contexts/CategoryContext', () => ({
  useCategoryContext: jest.fn(),
}));

jest.mock('@/contexts/HouseholdContext', () => ({
  useHousehold: jest.fn(),
}));

const mockedUseAppDialog = jest.mocked(useAppDialog);
const mockedUseCategoryContext = jest.mocked(useCategoryContext);
const mockedUseHousehold = jest.mocked(useHousehold);

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function category(overrides: Partial<CategoryDocument> = {}): CategoryDocument {
  return {
    id: 'category-1',
    key: 'food',
    label: '식비',
    color: '#4ADE80',
    budget: null,
    order: 0,
    isDefault: true,
    isActive: true,
    householdId: 'house-1',
    ...overrides,
  };
}

function pointer(target: HTMLElement, type: string, clientY: number) {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientY });
  Object.defineProperties(event, {
    pointerId: { value: 1 },
    pointerType: { value: 'touch' },
    isPrimary: { value: true },
  });
  fireEvent(target, event);
}

describe('CategorySettings mutation feedback contract', () => {
  const showAlert = jest.fn().mockResolvedValue(undefined);
  const addCategory = jest.fn();
  const reorderCategories = jest.fn();
  const setDefaultCategory = jest.fn();
  const showCategories = (...categories: CategoryDocument[]) => mockedUseCategoryContext.mockReturnValue({
    ...mockedUseCategoryContext(), categories, activeCategories: categories,
  });
  const badge = (name: string) => getComputedStyle(screen.getByRole('img', { name })).backgroundColor;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedUseAppDialog.mockReturnValue({
      showAlert,
      showConfirm: jest.fn(),
      showPrompt: jest.fn(),
    });
    mockedUseHousehold.mockReturnValue({
      household: {
        id: 'house-1',
        defaultCategoryKey: 'food',
      },
    } as unknown as ReturnType<typeof useHousehold>);
    mockedUseCategoryContext.mockReturnValue({
      catalogVersion: 7,
      defaultCategoryKey: 'food',
      setDefaultCategory,
      categories: [category()],
      activeCategories: [category()],
      isLoading: false,
      serverSnapshotReady: true,
      readError: null,
      retryCategoryRead: jest.fn(),
      addCategory,
      updateCategory: jest.fn(),
      deleteCategory: jest.fn(),
      setBudget: jest.fn(),
      reorderCategories,
      getCategoryLabel: jest.fn(),
      getCategoryColor: jest.fn(),
      getCategoryBudget: jest.fn(),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('식비와 외식을 따로 쓰면 비상금까지 이름표로 구분하고 직접 바꾼 색은 유지한다', () => {
    const food = category({ label: '식비', color: '#FBBF24' });
    const dining = category({ id: 'category-2', key: 'dining', label: '외식/배달', color: '#CBAA91', order: 1 });
    const emergency = category({ id: 'category-3', key: 'emergency', label: '비상금', color: '#F87171', order: 2 });
    showCategories(food, dining, emergency);
    const view = render(<CategorySettings />);
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    expect(badge('식비')).toBe('rgb(164, 5, 0)');
    expect(badge('외식/배달')).toBe('rgb(92, 8, 54)');
    expect(badge('비상금')).toBe('rgb(87, 87, 0)');
    showCategories(food, dining, { ...emergency, color: '#60A5FA' });
    view.rerender(<CategorySettings />);
    expect(badge('비상금')).toBe('rgb(0, 110, 255)');
    showCategories(food, { ...dining, color: '#60A5FA' }, emergency);
    view.rerender(<CategorySettings />);
    expect(badge('식비')).toBe('rgb(177, 107, 0)');
    expect(badge('외식/배달')).toBe('rgb(0, 110, 255)');
    expect(badge('비상금')).toBe('rgb(247, 0, 39)');
    showCategories({ ...food, label: '외식/배달/베이커리' });
    view.rerender(<CategorySettings />);
    expect(badge('외식/배달/베이커리')).toBe('rgb(177, 107, 0)');
  });

  test('보라색 간식과 남색 여행을 함께 쓸 때만 이름표를 자수정과 네이비로 구분한다', () => {
    const snack = category({ label: '간식/커피', color: '#A78BFA' });
    const travel = category({ id: 'category-2', key: 'travel', label: '여행', color: '#818CF8', order: 1 });
    showCategories(snack, travel);
    const view = render(<CategorySettings />);
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    expect(badge('간식/커피')).toBe('rgb(97, 0, 220)');
    expect(badge('여행')).toBe('rgb(68, 75, 130)');
    showCategories(snack, { ...travel, color: '#60A5FA' });
    view.rerender(<CategorySettings />);
    expect(badge('간식/커피')).toBe('rgb(182, 0, 255)');
    expect(badge('여행')).toBe('rgb(0, 110, 255)');
    showCategories({ ...snack, color: '#4ADE80' }, travel);
    view.rerender(<CategorySettings />);
    expect(badge('간식/커피')).toBe('rgb(0, 144, 0)');
    expect(badge('여행')).toBe('rgb(0, 110, 255)');
  });

  test('간식을 자수정에서 보라로 직접 바꿔도 여행의 기존 네이비를 유지한다', async () => {
    const snack = category({ label: '간식/커피', color: '#A78BFA' });
    const travel = category({ id: 'category-2', key: 'travel', label: '여행', color: '#818CF8', order: 1 });
    const updateCategory = jest.fn().mockResolvedValue(8);
    mockedUseCategoryContext.mockReturnValue({ ...mockedUseCategoryContext(), updateCategory });
    showCategories(snack, travel);
    const view = render(<CategorySettings />);
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    fireEvent.click(screen.getByRole('button', { name: '간식/커피 수정' }));
    const picker = screen.getByRole('button', { name: '카테고리 색상 선택' });
    fireEvent.click(picker);
    expect(screen.getByRole('button', { name: '자수정', pressed: true })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '보라' }));
    expect(picker).toHaveFocus();
    expect(badge('간식/커피')).toBe('rgb(182, 0, 255)');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '저장' })); });
    expect(updateCategory).toHaveBeenCalledTimes(1);
    expect(updateCategory.mock.calls[0][1].color).toBe('#6033BA');
    showCategories({ ...snack, color: updateCategory.mock.calls[0][1].color }, travel);
    view.rerender(<CategorySettings />);
    expect(badge('여행')).toBe('rgb(68, 75, 130)');
    expect(badge('간식/커피')).toBe('rgb(182, 0, 255)');
  });

  test.each([
    ['파랑', '#2563EB', '하늘', 'rgb(0, 110, 255)'],
    ['베이지', '#CBAA91', '노랑', 'rgb(177, 107, 0)'],
    ['살구', '#FDBA74', '노랑', 'rgb(177, 107, 0)'],
    ['연두', '#BEF264', '초록', 'rgb(0, 144, 0)'],
    ['밝은 청록', '#67E8F9', '청록', 'rgb(0, 136, 150)'],
    ['숲', '#004D0B', '올리브', 'rgb(87, 87, 0)'],
    ['사용자색', '#abcdef', '회보라', 'rgb(148, 105, 185)'],
  ])('이전 %s에 가장 가까운 색을 선택한 상태로 표시한다', (name, color, nearest, expected) => {
    showCategories(category({ label: '기존 항목', color }));
    render(<CategorySettings />);
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    expect(badge('기존 항목')).toBe(expected);
    fireEvent.click(screen.getByRole('button', { name: '기존 항목 수정' }));
    fireEvent.click(screen.getByRole('button', { name: '카테고리 색상 선택' }));
    const selected = screen.getByRole('button', { name: nearest, pressed: true });
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    expect(getComputedStyle(selected).backgroundColor).toBe(expected);
    fireEvent.click(screen.getByRole('button', { name: '초록' }));
    fireEvent.click(screen.getByRole('button', { name: '카테고리 색상 선택' }));
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  });

  test('짝이 없는 기존 연남색을 하늘색으로 표시하고 이름만 수정하면 저장된 색을 유지한다', async () => {
    const travel = category({ label: '여행', color: '#818CF8' });
    const updateCategory = jest.fn().mockResolvedValue(8);
    mockedUseCategoryContext.mockReturnValue({
      ...mockedUseCategoryContext(),
      categories: [travel], activeCategories: [travel], updateCategory,
    });
    render(<CategorySettings />);
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    const handle = screen.getByRole('button', { name: '여행 순서 이동' });
    const badgeColor = getComputedStyle(within(handle).getByRole('img', { name: '여행' })).backgroundColor;
    expect(badgeColor).toBe('rgb(0, 110, 255)');
    fireEvent.click(screen.getByRole('button', { name: '여행 수정' }));
    fireEvent.click(screen.getByRole('button', { name: '카테고리 색상 선택' }));
    const selected = screen.getByRole('button', { name: '하늘', pressed: true });
    expect(getComputedStyle(selected).backgroundColor).toBe(badgeColor);
    expect(getComputedStyle(selected.querySelector('span[aria-hidden]')!).backgroundColor).toBe('rgb(55, 139, 255)');
    fireEvent.click(screen.getByRole('button', { name: '색상 선택 닫기' }));
    fireEvent.change(screen.getByDisplayValue('여행'), { target: { value: '여행비' } });
    const preview = screen.getByRole('button', { name: '카테고리 색상 선택' });
    expect(within(preview).getByRole('img', { name: '여행비' })).toHaveTextContent('여행');
    expect(getComputedStyle(within(preview).getByRole('img', { name: '여행비' })).backgroundColor).toBe(badgeColor);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '저장' })); });
    expect(updateCategory).toHaveBeenCalledWith(travel.id, { label: '여행비', color: '#818CF8', budget: null }, 1);
  });

  test('기타 편집에서 회색 이름표와 선택 표시가 일치하고 다른 색을 고르면 즉시 바뀐다', () => {
    showCategories(category({ id: 'etc', key: 'etc', label: '기타', color: '#9CA3AF' }));
    render(<CategorySettings />);
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    expect(badge('기타')).toBe('rgb(123, 115, 137)');
    click('기타 수정');
    click('카테고리 색상 선택');
    const gray = screen.getByRole('button', { name: '회색', pressed: true });
    expect(gray).toHaveAttribute('aria-description', '사용 중');
    expect(gray).toHaveStyle({ backgroundColor: '#7B7389' });
    expect(gray.querySelector('span[aria-hidden]')).toHaveStyle({ backgroundColor: '#9CA3AF' });
    click('네이비');
    click('카테고리 색상 선택');
    expect(screen.getByRole('button', { name: '회색', pressed: false })).not.toHaveAttribute('aria-description');
    expect(screen.getByRole('button', { name: '네이비', pressed: true })).toHaveAttribute('aria-description', '사용 중');
  });

  test('사용 중인 색은 편집 즉시 옮기고 다른 카테고리와 공유한 색은 마지막 사용이 끝날 때 지운다', () => {
    const food = category();
    const other = category({ id: 'other', key: 'other', label: '기타', color: '#00883F' });
    showCategories(food, other);
    const view = render(<CategorySettings />);
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    const used = () => within(screen.getByRole('dialog', { name: '카테고리 색상' })).getAllByRole('button')
      .filter(button => button.getAttribute('aria-description') === '사용 중')
      .map(button => button.getAttribute('aria-label'));
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    click('식비 수정');
    click('카테고리 색상 선택');
    expect(used()).toEqual(['초록']);
    click('짙은 청록');
    click('카테고리 색상 선택');
    expect(used()).toEqual(['초록', '짙은 청록']);
    expect(screen.getByRole('button', { name: '짙은 청록', pressed: true })).toBeVisible();

    showCategories(food);
    view.rerender(<CategorySettings />);
    expect(used()).toEqual(['짙은 청록']);
    click('색상 선택 닫기');
    click('취소');
    click('새 카테고리 추가');
    click('카테고리 색상 선택');
    expect(used()).toEqual(['초록']);
  });

  test('편집 도중 카테고리 조회가 실패해도 초안을 유지하고 재시도와 취소를 허용한다', () => {
    const state = mockedUseCategoryContext();
    const view = render(<CategorySettings />);
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    fireEvent.click(screen.getByRole('button', { name: '식비 수정' }));
    fireEvent.change(screen.getByLabelText('월 예산'), { target: { value: '20000' } });
    mockedUseCategoryContext.mockReturnValue({ ...state, serverSnapshotReady: false, readError: new Error('denied') });
    view.rerender(<CategorySettings />);
    expect(screen.getByRole('button', { name: '저장' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(state.retryCategoryRead).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('월 예산')).toHaveValue(20000);
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    expect(screen.queryByLabelText('월 예산')).toBeNull();
    expect(state.updateCategory).not.toHaveBeenCalled();
  });

  test('월 예산에서 잘못된 숫자를 일부만 저장하지 않고 0원은 그대로 전달한다', async () => {
    const { updateCategory } = mockedUseCategoryContext();
    render(<CategorySettings />);
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    fireEvent.click(screen.getByRole('button', { name: '식비 수정' }));
    const input = screen.getByLabelText('월 예산');
    const save = screen.getByRole('button', { name: '저장' });
    for (const value of ['-1', '1e4', '1.5', '9007199254740992']) {
      fireEvent.change(input, { target: { value } });
      expect(save).toBeDisabled();
      expect(screen.getByRole('alert')).toHaveTextContent('월 예산');
    }
    fireEvent.change(input, { target: { value: '0' } });
    await act(async () => { fireEvent.click(save); });
    expect(updateCategory).toHaveBeenCalledWith('category-1', expect.objectContaining({ budget: 0 }), 1);
  });

  test('추가 명령 중에는 추가 버튼을 비활성화하고 중복 제출을 막으며 실패를 안내한다', async () => {
    const command = deferred<number>();
    addCategory.mockReturnValue(command.promise);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();

    render(<CategorySettings />);

    await act(async () => {
      await user.click(screen.getByRole('button', { name: /카테고리/ }));
    });
    await act(async () => {
      await user.click(screen.getByRole('button', { name: '새 카테고리 추가' }));
    });
    await act(async () => {
      await user.type(screen.getByPlaceholderText('카테고리명'), '교통비');
    });

    const submit = screen.getByRole('button', { name: '추가' });
    await act(async () => {
      await user.click(submit);
    });

    expect(addCategory).toHaveBeenCalledTimes(1);
    expect(addCategory).toHaveBeenCalledWith('교통비', '#4ADE80', null);
    expect(submit).toBeDisabled();

    await act(async () => {
      await user.click(submit);
    });
    expect(addCategory).toHaveBeenCalledTimes(1);

    await act(async () => {
      command.reject(new Error('CATEGORY_CREATE_FAILED'));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalled();
      expect(submit).toBeEnabled();
    });
    expect(screen.getByDisplayValue('교통비')).toBeInTheDocument();
  });

  test('[T-CAT-007][CAT-002] 터치 이동을 한 번 저장하고 저장 중 중복 이동을 막으며 실패를 안내한다', async () => {
    const firstCategory = category();
    const secondCategory = category({
      id: 'category-2',
      key: 'transport',
      label: '교통비',
      order: 1,
      isDefault: false,
    });
    const command = deferred<number>();
    reorderCategories.mockReturnValue(command.promise);
    mockedUseCategoryContext.mockReturnValue({
      catalogVersion: 7,
      defaultCategoryKey: 'food',
      setDefaultCategory,
      categories: [firstCategory, secondCategory],
      activeCategories: [firstCategory, secondCategory],
      isLoading: false,
      serverSnapshotReady: true,
      readError: null,
      retryCategoryRead: jest.fn(),
      addCategory,
      updateCategory: jest.fn(),
      deleteCategory: jest.fn(),
      setBudget: jest.fn(),
      reorderCategories,
      getCategoryLabel: jest.fn(),
      getCategoryColor: jest.fn(),
      getCategoryBudget: jest.fn(),
    });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();

    render(<CategorySettings />);
    await act(async () => {
      await user.click(screen.getByRole('button', { name: /카테고리/ }));
    });

    const first = screen.getByRole('button', { name: '식비 순서 이동' });
    const second = screen.getByRole('button', { name: '교통비 순서 이동' });
    first.setPointerCapture = jest.fn();
    const firstRow = first.closest('[data-category-id]') as HTMLElement;
    const secondRow = second.closest('[data-category-id]') as HTMLElement;
    jest.spyOn(firstRow, 'getBoundingClientRect').mockReturnValue({ top: 100, height: 80 } as DOMRect);
    jest.spyOn(secondRow, 'getBoundingClientRect').mockReturnValue({ top: 180, height: 80 } as DOMRect);

    pointer(first, 'pointerdown', 140);
    pointer(first, 'pointermove', 220);
    expect(firstRow).toHaveStyle({ transform: 'translateY(80px)' });
    expect(reorderCategories).not.toHaveBeenCalled();
    pointer(first, 'pointerup', 220);

    expect(reorderCategories).toHaveBeenCalledTimes(1);
    expect(reorderCategories).toHaveBeenCalledWith([secondCategory, firstCategory], 7);
    expect(first).toBeDisabled();
    expect(second).toBeDisabled();

    pointer(second, 'pointerdown', 220);
    pointer(second, 'pointermove', 140);
    pointer(second, 'pointerup', 140);
    expect(reorderCategories).toHaveBeenCalledTimes(1);

    await act(async () => {
      command.reject(new Error('CATEGORY_REORDER_FAILED'));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalled();
      expect(first).toBeEnabled();
      expect(second).toBeEnabled();
    });

    consoleError.mockRestore();
  });

  test('[T-CAT-007][CAT-002] 취소한 터치는 저장하지 않고, 저장 성공 뒤 최신 버전을 받은 다음 연속 이동한다', async () => {
    const firstCategory = category();
    const secondCategory = category({ id: 'category-2', key: 'transport', label: '교통비', order: 1 });
    const context = mockedUseCategoryContext();
    mockedUseCategoryContext.mockReturnValue({
      ...context,
      catalogVersion: 7,
      defaultCategoryKey: 'food',
      setDefaultCategory,
      categories: [firstCategory, secondCategory],
      activeCategories: [firstCategory, secondCategory],
    });
    reorderCategories.mockResolvedValue(8);
    const { rerender } = render(<CategorySettings />);
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    const first = screen.getByRole('button', { name: '식비 순서 이동' });
    const second = screen.getByRole('button', { name: '교통비 순서 이동' });
    first.setPointerCapture = jest.fn();
    jest.spyOn(first.closest('[data-category-id]')!, 'getBoundingClientRect')
      .mockReturnValue({ top: 100, height: 80 } as DOMRect);
    jest.spyOn(second.closest('[data-category-id]')!, 'getBoundingClientRect')
      .mockReturnValue({ top: 180, height: 80 } as DOMRect);
    pointer(first, 'pointerdown', 140);
    pointer(first, 'pointermove', 220);
    pointer(first, 'pointercancel', 220);
    pointer(first, 'pointerup', 220);
    expect(reorderCategories).not.toHaveBeenCalled();

    await act(async () => { fireEvent.keyDown(first, { key: 'ArrowDown' }); });
    expect(reorderCategories).toHaveBeenCalledWith([secondCategory, firstCategory], 7);
    // callable 응답이 먼저 도착해도 버전 7로 다시 저장하지 않습니다.
    expect(first).toBeDisabled();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(reorderCategories).toHaveBeenCalledTimes(1);

    mockedUseCategoryContext.mockReturnValue({
      ...context,
      catalogVersion: 8,
      categories: [secondCategory, firstCategory],
      activeCategories: [secondCategory, firstCategory],
    });
    rerender(<CategorySettings />);
    expect(first).toBeEnabled();
    await act(async () => { fireEvent.keyDown(first, { key: 'ArrowUp' }); });
    expect(reorderCategories).toHaveBeenLastCalledWith([firstCategory, secondCategory], 8);
    expect(reorderCategories).toHaveBeenCalledTimes(2);
  });

  test('재진입 때 실제 기본 카테고리를 구독하고 같은 기본값 선택으로 대기 상태에 빠지지 않는다', () => {
    mockedUseHousehold.mockReturnValue({
      household: { id: 'house-1', defaultCategoryKey: 'old-category' },
    } as unknown as ReturnType<typeof useHousehold>);
    render(<CategorySettings />);
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    expect(screen.getByText('기본', { exact: true })).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('기본 카테고리로 설정'));
    expect(setDefaultCategory).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '식비 순서 이동' })).toBeEnabled();
  });

  test('삭제 완료 버전까지 기다리며 준비 단계나 다른 변경의 버전으로 편집을 먼저 열지 않는다', async () => {
    const context = mockedUseCategoryContext();
    const target = category({ isDefault: false, aggregateVersion: 3 });
    const deleteCategory = jest.fn().mockResolvedValue(12);
    const state = { ...context, categories: [target], activeCategories: [target], deleteCategory };
    mockedUseCategoryContext.mockReturnValue(state);
    const { rerender } = render(<CategorySettings />);
    fireEvent.click(screen.getByRole('button', { name: /카테고리/ }));
    fireEvent.click(screen.getByRole('button', { name: '식비 삭제' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '삭제' })); });
    expect(deleteCategory).toHaveBeenCalledWith('category-1', 3);
    const add = screen.getByRole('button', { name: '새 카테고리 추가' });
    expect(add).toBeDisabled();
    mockedUseCategoryContext.mockReturnValue({ ...state, catalogVersion: 11 });
    rerender(<CategorySettings />);
    expect(add).toBeDisabled();
    mockedUseCategoryContext.mockReturnValue({ ...state, catalogVersion: 12, categories: [], activeCategories: [] });
    rerender(<CategorySettings />);
    expect(add).toBeEnabled();
  });
});

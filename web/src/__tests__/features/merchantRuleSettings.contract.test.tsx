import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { MerchantRule } from '@/types/merchant';
const mockUpdate = jest.fn();
const mockAdd = jest.fn();
const mockDelete = jest.fn();
let mockHousehold = 'house';
let mockReceive: (rules: MerchantRule[]) => void;
let mockFailure: () => void;
const mockRules: MerchantRule[] = [
  { id: 'a', householdId: 'house', merchantKeyword: 'A', matchType: 'contains', priority: 30, mapping: { merchant: '치환 이름', memo: '치환 메모', category: 'food' }, version: 1 },
  { id: 'b', householdId: 'house', merchantKeyword: 'B', matchType: 'contains', priority: 20, mapping: {} },
  { id: 'inactive', householdId: 'house', merchantKeyword: 'C', matchType: 'contains', priority: 10, mapping: {}, isActive: false },
];
jest.mock('@/lib/merchantRuleService', () => ({
  subscribeToRules: (household: string, callback: (rules: MerchantRule[]) => void, onError: () => void) => {
    mockReceive = callback;
    mockFailure = onError;
    callback(household === 'house' ? mockRules : []);
    return jest.fn();
  },
  updateMerchantRuleV2: (...args: unknown[]) => mockUpdate(...args),
  addMerchantRuleV2: (...args: unknown[]) => mockAdd(...args),
  deleteMerchantRule: (...args: unknown[]) => mockDelete(...args),
  MATCH_TYPE_LABELS: jest.requireActual('@/types/merchant').MATCH_TYPE_LABELS,
}));
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => ({ householdKey: mockHousehold }) }));
jest.mock('@/contexts/CategoryContext', () => ({ useCategoryContext: () => ({ activeCategories: [{ key: 'food', label: '식비', color: '#000000' }], getCategoryLabel: (id: string) => id, getCategoryColor: () => '#000000' }) }));
import MerchantRuleSettings from '@/components/settings/MerchantRuleSettings';

describe('[MER-003][MER-004] 가맹점 규칙 설정', () => {
  beforeEach(() => {
    mockHousehold = 'house';
    mockAdd.mockReset();
    mockDelete.mockReset();
    mockUpdate.mockReset().mockResolvedValue(undefined);
  });
  test('[MER-003] 기존 가맹점·메모 치환을 지우면 명시적인 빈 값으로 제출한다', async () => {
    render(<MerchantRuleSettings />);
    fireEvent.click(screen.getByRole('button', { name: /가맹점 규칙/ }));
    fireEvent.click(screen.getByRole('button', { name: 'A 규칙 수정' }));
    fireEvent.change(screen.getByPlaceholderText('비워두면 원본 가맹점명 유지'), { target: { value: '' } });
    fireEvent.change(screen.getByPlaceholderText('자동으로 추가될 메모'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('a', {
      merchantKeyword: 'A', matchType: 'contains', mapping: { merchant: '', memo: '', category: 'food' },
    }, 1));
  });
  test('목록에는 수정·삭제만 제공하고 순서 변경 동작은 제공하지 않는다', () => {
    render(<MerchantRuleSettings />);
    fireEvent.click(screen.getByRole('button', { name: /가맹점 규칙/ }));
    expect(screen.queryByRole('button', { name: /우선순위|순서 변경/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /규칙 수정$/ })).toHaveLength(3);
    expect(screen.getAllByRole('button', { name: /규칙 삭제$/ })).toHaveLength(3);
  });
  test('중복 생성과 전송 실패 후에도 같은 초안으로 재시도한다', async () => {
    mockAdd.mockResolvedValueOnce('').mockRejectedValueOnce(new Error('연결 실패')).mockResolvedValueOnce('created');
    render(<MerchantRuleSettings />);
    fireEvent.click(screen.getByRole('button', { name: /가맹점 규칙/ }));
    fireEvent.click(screen.getByRole('button', { name: '새 규칙 추가' }));
    const form = within(screen.getByRole('dialog', { name: '새 규칙 추가' }));
    expect(form.getByRole('button', { name: '추가' })).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText('예: 스타벅스, 효성에프엠에스'), { target: { value: '커피' } });
    expect(form.getByRole('button', { name: '포함', pressed: true })).toBeVisible();
    fireEvent.click(form.getByRole('button', { name: '일치' }));
    expect(form.getByRole('button', { name: '추가' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '식비' }));
    fireEvent.click(screen.getByRole('button', { name: '추가' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('이미 등록된 규칙입니다.');
    expect(screen.getByDisplayValue('커피')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '추가' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('연결 실패'));
    expect(screen.getByDisplayValue('커피')).toBeInTheDocument();
    expect(form.getByRole('button', { name: '일치', pressed: true }).closest('[data-pwa-draft-value]'))
      .toHaveAttribute('data-pwa-draft-value', 'exact');
    expect(form.getByRole('button', { name: '식비', pressed: true }).closest('[data-pwa-draft-value]'))
      .toHaveAttribute('data-pwa-draft-value', 'food');
    fireEvent.click(screen.getByRole('button', { name: '추가' }));
    await waitFor(() => expect(screen.queryByDisplayValue('커피')).not.toBeInTheDocument());
    expect(mockAdd).toHaveBeenCalledTimes(3);
    expect(mockAdd).toHaveBeenLastCalledWith('house', {
      merchantKeyword: '커피', matchType: 'exact', mapping: { merchant: '', category: 'food', memo: '' },
    });
  });

  test('저장 중에는 중복 전송과 닫기를 막고 실패 후 Esc로 취소하면 초안과 오류를 지운다', async () => {
    let fail!: (reason: Error) => void;
    mockUpdate.mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    render(<MerchantRuleSettings />);
    fireEvent.click(screen.getByRole('button', { name: /가맹점 규칙/ }));
    fireEvent.click(screen.getByRole('button', { name: 'A 규칙 수정' }));
    const dialog = screen.getByRole('dialog', { name: '규칙 편집' });
    const form = within(dialog);
    const memo = form.getByDisplayValue('치환 메모');
    fireEvent.change(memo, { target: { value: '임시 메모' } });
    const save = form.getByRole('button', { name: '저장' });
    fireEvent.click(save);
    for (const button of [save, form.getByRole('button', { name: '닫기' }), form.getByRole('button', { name: '취소' })]) {
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.click(dialog.parentElement!);
    expect(dialog).toBeVisible();
    expect(mockUpdate).toHaveBeenCalledTimes(1);

    await act(async () => fail(new Error('저장 실패')));
    expect(form.getByRole('alert')).toHaveTextContent('저장 실패');
    fireEvent.keyDown(memo, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'A 규칙 수정' }));
    expect(screen.getByDisplayValue('치환 메모')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('삭제 실패는 확인창에 남고 재시도도 처음 선택한 version을 사용한다', async () => {
    mockDelete.mockRejectedValueOnce(new Error('VERSION_MISMATCH')).mockResolvedValueOnce(undefined);
    render(<MerchantRuleSettings />);
    fireEvent.click(screen.getByRole('button', { name: /가맹점 규칙/ }));
    fireEvent.click(screen.getByRole('button', { name: 'A 규칙 삭제' }));
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('VERSION_MISMATCH');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mockDelete.mock.calls).toEqual([['a', 1], ['a', 1]]);
  });

  test('편집 중 다른 기기의 수정이 도착하면 기존 버전으로 충돌을 감지하고 재편집할 때 최신값을 쓴다', async () => {
    mockUpdate.mockRejectedValueOnce(new Error('VERSION_MISMATCH'));
    render(<MerchantRuleSettings />);
    fireEvent.click(screen.getByRole('button', { name: /가맹점 규칙/ }));
    fireEvent.click(screen.getByRole('button', { name: 'A 규칙 수정' }));
    fireEvent.change(screen.getByDisplayValue('치환 메모'), { target: { value: '내 메모' } });
    act(() => mockReceive([{ ...mockRules[0], version: 2, mapping: { category: 'food', memo: '다른 기기의 메모' } }]));
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('VERSION_MISMATCH');
    expect(screen.getByDisplayValue('내 메모')).toBeInTheDocument();
    expect(mockUpdate).toHaveBeenCalledWith('a', expect.objectContaining({
      mapping: { merchant: '치환 이름', memo: '내 메모', category: 'food' },
    }), 1);

    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    fireEvent.click(screen.getByRole('button', { name: 'A 규칙 수정' }));
    fireEvent.change(screen.getByDisplayValue('다른 기기의 메모'), { target: { value: '확인 후 수정' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => expect(screen.queryByDisplayValue('확인 후 수정')).not.toBeInTheDocument());
    expect(mockUpdate).toHaveBeenLastCalledWith('a', expect.objectContaining({
      mapping: { merchant: '', memo: '확인 후 수정', category: 'food' },
    }), 2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('구독이 끊겨도 이전 목록과 편집 중인 초안을 보존하고 다시 구독한다', () => {
    render(<MerchantRuleSettings />);
    fireEvent.click(screen.getByRole('button', { name: /가맹점 규칙/ }));
    fireEvent.click(screen.getByRole('button', { name: 'A 규칙 수정' }));
    fireEvent.change(screen.getByDisplayValue('치환 이름'), { target: { value: '가맹점 초안' } });
    act(() => mockFailure());
    expect(screen.getByRole('alert')).toHaveTextContent('규칙을 불러오지 못했습니다.');
    expect(screen.getByRole('button', { name: 'B 규칙 수정' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    act(() => mockReceive([{ ...mockRules[1], merchantKeyword: '카페' }, mockRules[0]]));
    expect(screen.getByRole('button', { name: '카페 규칙 수정' })).toBeInTheDocument();
    expect(screen.getByDisplayValue('가맹점 초안')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  test.each(['성공', '실패'])('이전 가구 저장이 뒤늦게 %s해도 새 가구의 초안과 오류 상태를 바꾸지 않는다', async outcome => {
    let finish!: () => void;
    mockUpdate.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
      finish = () => outcome === '성공' ? resolve() : reject(new Error('이전 가구 오류'));
    }));
    const { rerender } = render(<MerchantRuleSettings />);
    fireEvent.click(screen.getByRole('button', { name: /가맹점 규칙/ }));
    fireEvent.click(screen.getByRole('button', { name: 'A 규칙 수정' }));
    const save = screen.getByRole('button', { name: '저장' });
    fireEvent.click(save);
    expect(save).toBeDisabled();
    expect(mockUpdate).toHaveBeenCalledTimes(1);

    mockHousehold = 'new-house';
    rerender(<MerchantRuleSettings />);
    fireEvent.click(screen.getByRole('button', { name: /가맹점 규칙/ }));
    expect(screen.queryByDisplayValue('치환 메모')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'A 규칙 수정' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '새 규칙 추가' }));
    fireEvent.change(screen.getByPlaceholderText('예: 스타벅스, 효성에프엠에스'), { target: { value: '새 가구 초안' } });
    await act(async () => finish());
    expect(screen.getByDisplayValue('새 가구 초안')).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

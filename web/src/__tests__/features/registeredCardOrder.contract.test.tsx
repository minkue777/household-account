import { act, fireEvent, render, screen } from '@testing-library/react';
import CardSettings from '@/components/settings/CardSettings';

const mockSaveOrder = jest.fn();
let mockPublishCards: (cards: unknown[]) => void;
let mockReadError: () => void;
const mockCards = ['삼성', '국민'].map((label, index) => ({
  id: 'card-' + index, cardLabel: label, cardLastFour: '1234', orderIndex: index, collectionVersion: 7,
}));
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => ({}) }));
jest.mock('@/lib/registeredCardService', () => ({
  subscribeToRegisteredCards: (_scope: unknown, next: (cards: unknown[]) => void, fail: () => void) => {
    mockPublishCards = next;
    mockReadError = fail;
    next(mockCards);
    return jest.fn();
  },
  updateRegisteredCardOrder: (...args: unknown[]) => mockSaveOrder(...args),
}));

beforeEach(() => { mockSaveOrder.mockReset().mockResolvedValue(undefined); });

describe('순서 변경 미리보기와 서버 목록', () => {
  const original = document.elementFromPoint;
  const order = () => screen.getAllByRole('button', { name: /1234.*수정/ });
  function start() {
    const [first, second] = order();
    document.elementFromPoint = () => second;
    fireEvent.pointerDown(first);
    act(() => { jest.advanceTimersByTime(300); });
  }
  const dispatch = (event: string) => act(() => { window.dispatchEvent(new MouseEvent(event)); });
  beforeEach(() => {
    jest.useFakeTimers();
    render(<CardSettings householdId="house" ownerMemberId="member" ownerName="본인" />);
    fireEvent.click(screen.getByRole('button', { name: /본인님 카드/ }));
  });
  afterEach(() => {
    document.elementFromPoint = original;
    jest.useRealTimers();
  });

  it('길게 누른 뒤 제자리에서 놓거나 원래 순서로 돌아오거나 취소하면 저장하지 않는다', () => {
    const initial = order();
    start();
    dispatch('pointerup');
    start();
    dispatch('pointermove');
    expect(order()).toEqual([...initial].reverse());
    dispatch('pointermove');
    dispatch('pointerup');
    start();
    dispatch('pointermove');
    dispatch('pointercancel');
    expect(order()).toEqual(initial);
    expect(mockSaveOrder).not.toHaveBeenCalled();
  });

  it('순서가 없는 원본만 보정하고 미리보기 중 새 목록이 오면 예전 순서로 저장하지 않는다', () => {
    act(() => mockPublishCards(mockCards.map(card => ({ ...card, orderIndex: undefined }))));
    expect(mockSaveOrder).toHaveBeenCalledWith(['card-0', 'card-1'], 7);
    start();
    dispatch('pointermove');
    const original = mockCards.map(card => ({ ...card, collectionVersion: 8 }));
    act(() => mockPublishCards(original));
    dispatch('pointerup');
    expect(order()[0]).toHaveTextContent('삼성');
    expect(mockSaveOrder).toHaveBeenCalledTimes(1);
  });

  it('조회 실패 시 기존 목록을 유지하고 드래그 저장을 중지하며 다시 조회하면 정상화한다', () => {
    const previousListener = mockPublishCards;
    start();
    dispatch('pointermove');
    act(() => mockReadError());
    dispatch('pointerup');
    expect(mockSaveOrder).not.toHaveBeenCalled();
    expect(order()[0]).toHaveTextContent('삼성');
    expect(screen.getByRole('alert')).toHaveTextContent('카드 목록을 불러오지 못했습니다');
    fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(mockPublishCards).not.toBe(previousListener);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: '카드 등록' })).toBeEnabled();
  });

  it('저장 실패 시 화면 순서를 복구하며 카드 등록은 계속 허용한다', async () => {
    mockSaveOrder.mockRejectedValueOnce(new Error('순서 저장 실패'));
    const initial = order();
    start();
    dispatch('pointermove');
    await act(async () => { window.dispatchEvent(new MouseEvent('pointerup')); });
    expect(order()).toEqual(initial);
    expect(screen.getByRole('alert')).toHaveTextContent('순서 저장 실패');
    expect(screen.getByRole('button', { name: '카드 등록' })).toBeEnabled();
  });

  it('저장 응답 이후 원격 갱신을 기다리는 동안에도 새 드래그가 가능하며 수신한 버전만 사용한다', async () => {
    const initial = order();
    start();
    dispatch('pointermove');
    await act(async () => { window.dispatchEvent(new MouseEvent('pointerup')); });
    expect(order()).toEqual([...initial].reverse());
    start();
    dispatch('pointermove');
    dispatch('pointerup');
    expect(order()).toEqual(initial);
    expect(mockSaveOrder).toHaveBeenCalledTimes(2);
    expect(mockSaveOrder).toHaveBeenLastCalledWith(['card-0', 'card-1'], 7);
  });
});

it('카드를 옮긴 직후 놓아도 화면과 같은 순서를 드래그 시작 버전으로 한 번만 저장한다', () => {
  jest.useFakeTimers();
  const original = document.elementFromPoint;
  try {
    render(<CardSettings householdId="house" ownerMemberId="member" ownerName="본인" />);
    fireEvent.click(screen.getByRole('button', { name: /본인님 카드/ }));
    const first = screen.getByRole('button', { name: '삼성 (1234) 수정' });
    const second = screen.getByRole('button', { name: '국민 (1234) 수정' });
    document.elementFromPoint = () => second;
    fireEvent.pointerDown(first);
    act(() => { jest.advanceTimersByTime(300); });
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 100, clientY: 100 }));
      window.dispatchEvent(new MouseEvent('pointerup'));
    });
    expect(screen.getAllByRole('button', { name: /1234.*수정/ })).toEqual([second, first]);
    expect(mockSaveOrder).toHaveBeenCalledTimes(1);
    expect(mockSaveOrder).toHaveBeenCalledWith(['card-1', 'card-0'], 7);
  } finally {
    document.elementFromPoint = original;
    jest.useRealTimers();
  }
});

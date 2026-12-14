import { act, fireEvent, render, screen } from '@testing-library/react';
import CardSettings from '@/components/settings/CardSettings';

const mockSaveOrder = jest.fn();
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => ({}) }));
jest.mock('@/lib/registeredCardService', () => ({
  subscribeToRegisteredCards: (_scope: unknown, next: (cards: unknown[]) => void) => {
    next(['삼성', '국민'].map((label, index) => ({
      id: 'card-' + index, cardLabel: label, cardLastFour: '1234', orderIndex: index, collectionVersion: 7,
    })));
    return jest.fn();
  },
  updateRegisteredCardOrder: (...args: unknown[]) => mockSaveOrder(...args),
}));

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

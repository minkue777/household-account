import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockRoutePrefetch = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ prefetch: mockRoutePrefetch }),
}));

jest.mock('@/contexts/HouseholdContext', () => ({
  useHousehold: () => ({
    household: { name: '우리집' },
  }),
}));

import HomeHeader, { AssetsHeader } from '@/components/HomeHeader';

describe('HomeHeader asset navigation intent contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('지출과 수입은 영수증 곰돌이를 공유하고 자산은 기존 산타 곰돌이를 유지한다', () => {
    const { rerender } = render(<HomeHeader onSearchClick={jest.fn()} transactionType="expense" />);
    const mascot = () => screen.getByRole('img').getAttribute('src');
    expect(mascot()).toBe('/winter/receipt-bear.webp');
    rerender(<HomeHeader onSearchClick={jest.fn()} transactionType="income" />);
    expect(mascot()).toBe('/winter/receipt-bear.webp');
    rerender(<AssetsHeader />);
    expect(mascot()).toBe('/winter/winking-santa.webp');
  });

  it('초기 render에서는 준비하지 않고 pointer/focus 탐색 의도에서 route만 한 번 준비한다', () => {
    render(<HomeHeader onSearchClick={jest.fn()} transactionType="expense" />);
    const assetLink = screen.getByRole('link', { name: '자산으로 이동' });

    expect(mockRoutePrefetch).not.toHaveBeenCalled();
    fireEvent.pointerDown(assetLink);
    fireEvent.focus(assetLink);
    expect(mockRoutePrefetch).toHaveBeenCalledTimes(1);
    expect(mockRoutePrefetch).toHaveBeenCalledWith('/assets');
  });
});

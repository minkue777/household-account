import { act, fireEvent, render, screen } from '@testing-library/react';
import CardSettings from '@/components/settings/CardSettings';

let mockPathname = '/settings';
jest.mock('next/navigation', () => ({ usePathname: () => mockPathname }));
jest.mock('@/contexts/HouseholdContext', () => ({ useHousehold: () => ({}) }));
jest.mock('@/lib/registeredCardService', () => ({
  subscribeToRegisteredCards: (_scope: unknown, next: (cards: unknown[]) => void) => { next([]); return jest.fn(); },
}));
const settings = () => <CardSettings householdId="house" ownerMemberId="member" ownerName="본인" />;
const heading = () => screen.getByRole('button', { name: /^카드 등록 .+/ });
const option = () => screen.queryByRole('button', { name: /간편결제/ });
beforeEach(() => { mockPathname = '/settings'; localStorage.clear(); });

it('collapses when navigating away and returning while preserving the payment tab', () => {
  const view = render(settings());
  expect(option()).not.toBeInTheDocument();
  fireEvent.click(heading());
  fireEvent.click(screen.getByRole('button', { name: /간편결제/ }));
  expect(option()).toBeVisible();
  mockPathname = '/assets';
  view.rerender(settings());
  mockPathname = '/settings';
  view.rerender(settings());
  expect(option()).not.toBeInTheDocument();
  expect(heading()).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(heading());
  expect(option()).toHaveAttribute('aria-pressed', 'true');
});

it.each(['pagehide', 'pageshow'] as const)('collapses for %s without relying on component remount', eventName => {
  render(settings());
  fireEvent.click(heading());
  expect(option()).toBeVisible();
  act(() => window.dispatchEvent(new PageTransitionEvent(eventName, { persisted: true })));
  expect(option()).not.toBeInTheDocument();
  fireEvent.click(heading());
  expect(option()).toBeVisible();
});

it('keeps the current section open across same-page renders and ordinary app focus', () => {
  const view = render(settings());
  fireEvent.click(heading());
  view.rerender(settings());
  act(() => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
  });
  expect(option()).toBeVisible();
});

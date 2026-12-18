import { act, render, waitFor } from '@testing-library/react';
import { HouseholdProvider } from '@/contexts/HouseholdContext';
import { CategoryProvider } from '@/contexts/CategoryContext';
import { LedgerReadModelProvider } from '@/contexts/LedgerReadModelContext';
import { getClientSessionScope } from '@/composition/clientSessionScope';
import { deviceBindings } from '@/platform/privacy/deviceBinding';
import { writeSignedInMembershipCache } from '@/features/access-household/application/signedInMembershipCache';

const mockAuth = jest.fn();
const mockResolve = jest.fn();
const mockLoaded = jest.fn();
const mockRead = jest.fn();
const mockExpenseModule = jest.fn();
const mockSessionKey = jest.fn().mockResolvedValue({});

jest.mock('@/platform/privacy/deviceFields', () => ({ createSessionKey: mockSessionKey }));
jest.mock('@/platform/android-host/androidHostBridge', () => ({ isAndroidHostAvailable: () => true }));
jest.mock('@/lib/authService', () => ({ onAuthChange: mockAuth }));
jest.mock('@/features/access-household/application/householdCommands', () => ({
  householdCommands: { resolveSignedInUser: mockResolve },
}));
jest.mock('@/lib/expenseService', () => {
  mockLoaded('ledger');
  mockExpenseModule();
  return { subscribeToMonthlyTransactions: () => mockRead('ledger', getClientSessionScope()?.householdId) };
});
jest.mock('@/features/category-budget/application/categoryCatalog', () => {
  mockLoaded('categories');
  return { subscribeToCategoryCatalog: (id: string) => mockRead('categories', id) };
});
jest.mock('@/lib/balanceService', () => {
  mockLoaded('balance');
  return { subscribeToLocalCurrencyBalance: () => mockRead('balance', getClientSessionScope()?.householdId) };
});
jest.mock('@/platform/read-model/firestoreServerReadModel', () => {
  mockLoaded('lite');
  return { getDocFromServer: mockRead, getDocsFromServer: mockRead };
});

function membership(householdId: string) {
  return {
    kind: 'membership-found' as const,
    membership: { householdId, memberId: 'm', displayName: '가람', aggregateVersion: 1,
      status: 'active' as const, capabilities: ['household.read'] },
    household: { id: householdId, name: '가계부', createdAt: '2026-01-01T00:00:00Z',
      members: [{ id: 'm', name: '가람', aggregateVersion: 1 }] },
  };
}

it('재방문 시 로그인과 함께 코드와 키를 준비하고, 실패한 모듈도 확인된 새 가구에서 다시 불러온다', async () => {
  const home = <HouseholdProvider><CategoryProvider><LedgerReadModelProvider>
    <div />
  </LedgerReadModelProvider></CategoryProvider></HouseholdProvider>;
  const firstVisit = render(home);
  await waitFor(() => expect(mockAuth).toHaveBeenCalledTimes(1));
  expect(mockLoaded).not.toHaveBeenCalled();
  expect(mockSessionKey).not.toHaveBeenCalled();
  firstVisit.unmount();

  const previous = membership('old-house');
  writeSignedInMembershipCache('old-user', {
    ...previous, household: { ...previous.household, protectedHome: true, devicePilot: true },
  });
  mockExpenseModule.mockImplementationOnce(() => { throw new Error('chunk unavailable'); });
  let confirm!: (resolution: ReturnType<typeof membership>) => void;
  mockResolve.mockReturnValue(new Promise(resolve => { confirm = resolve; }));
  render(home);
  await waitFor(() => expect(mockLoaded).toHaveBeenCalledTimes(4));
  expect(mockLoaded.mock.calls.flat().sort()).toEqual(['balance', 'categories', 'ledger', 'lite']);
  expect(mockSessionKey).toHaveBeenCalledTimes(1);
  expect(mockRead).not.toHaveBeenCalled();
  expect(getClientSessionScope()).toBeUndefined();

  await act(async () => { mockAuth.mock.calls[1][0]({ uid: 'new-user' }); });
  expect(mockResolve).toHaveBeenCalledTimes(1);
  expect(mockRead).not.toHaveBeenCalled();
  expect(getClientSessionScope()).toBeUndefined();

  await act(async () => { confirm(membership('new-house')); });
  expect(deviceBindings.has(getClientSessionScope()!)).toBe(false);
  expect(mockExpenseModule).toHaveBeenCalledTimes(2);
  expect(mockRead).toHaveBeenCalledTimes(3);
  for (const source of ['ledger', 'categories', 'balance']) {
    expect(mockRead).toHaveBeenCalledWith(source, 'new-house');
  }
});

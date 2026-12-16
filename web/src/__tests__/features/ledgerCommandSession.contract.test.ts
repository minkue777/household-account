import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { notifyPartner } from '@/lib/partnerNotificationService';
import { deleteMerchantRule, updateMerchantRuleV2 } from '@/lib/merchantRuleService';

const mockExecute = jest.fn().mockResolvedValue({});
const mockNotify = jest.fn();
jest.mock('@/platform/read-model/firestoreReadModel', () => ({}));
jest.mock('@/composition/webCommandRuntime', () => ({ getHouseholdCommandClient: () => ({ execute: mockExecute }) }));
jest.mock('@/features/ledger/application/ledgerCommands', () => ({
  ledgerCommands: { requestNotification: (...args: unknown[]) => mockNotify(...args) },
}));

const initial = { householdId: 'first', principalUid: 'user', memberId: 'self', sessionGeneration: 1 };
const other = { ...initial, householdId: 'next', sessionGeneration: 2 };

beforeEach(() => { jest.clearAllMocks(); setClientSessionScope(initial); });
afterEach(clearClientSessionScope);

it('가맹점 규칙 변경과 삭제는 요청이 시작된 가구를 사용한다', async () => {
  const edit = updateMerchantRuleV2('rule', { isActive: true }, 3);
  const remove = deleteMerchantRule('old', 4);
  setClientSessionScope(other);
  await Promise.all([edit, remove]);
  expect(mockExecute).toHaveBeenCalledWith('payment-configuration.update-merchant-rule.v1',
    { ruleId: 'rule', expectedVersion: 3, changes: { isActive: true } }, { householdId: 'first' });
  expect(mockExecute).toHaveBeenCalledWith('payment-configuration.delete-merchant-rule.v1',
    { ruleId: 'old', expectedVersion: 4 }, { householdId: 'first' });
});

it('알림 전송 준비 중 가구가 바뀌면 폐기하고 현재 가구에서 새로 요청한 것만 보낸다', async () => {
  const previous = notifyPartner('expense', 2);
  setClientSessionScope(other);
  await previous;
  expect(mockNotify).not.toHaveBeenCalled();
  await notifyPartner('expense', 4);
  expect(mockNotify).toHaveBeenCalledWith('next', 'expense', 4);
});

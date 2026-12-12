import { expect, test } from '@playwright/test';
import { createEmulatorAccount, createHouseholdThroughUi, resetTestAccount, signInTestAccount } from './emulator';
import { adminAccess } from './notifications-helpers';
import { paymentCommand, records } from './payment-helpers';
import { addAssetUi, runScheduled, setEmulatorAdminClaims } from './portfolio-helpers';

test.beforeEach(resetTestAccount);

test('[ADM-003][REC-002][REC-003][AUTO-001][AUTO-003] 가구 삭제 중에는 정기 지출과 적금을 멈추고 복원 후 누락된 두 달을 한 번씩 반영한다', async ({ page, request }) => {
  const owner = await createHouseholdThroughUi(page);
  const { householdId } = owner;
  const { planId } = await paymentCommand(request, owner, 'recurring.create-plan.v1', { plan: {
    merchant: '말일 보험료', amount: 31_000, category: 'fixed', dayOfMonth: 31, memo: '자동납부',
  } });
  await page.goto('/assets');
  await expect(page.getByText('등록된 자산이 없습니다.', { exact: true })).toBeVisible();
  await addAssetUi(page, { name: '말일 적금', subType: '적금', balance: 100_000, amount: 20_000, day: 31 });
  await page.goto('about:blank');

  const adminEmail = 'lifecycle-admin@household.test';
  const admin = await createEmulatorAccount(request, adminEmail);
  await setEmulatorAdminClaims(admin.uid);
  const { idToken } = await signInTestAccount(request, adminEmail);
  const household = async () => (await records(request, 'households')).find(row => row.id === householdId)!;
  const read = (collection: string) => records(request, `households/${householdId}/${collection}`);
  async function readFinance() {
    const [assets, savings, recurring, ledger, contributions, payments, savingsReceipts, paymentReceipts] = await Promise.all([
      read('assets'), read('assetAutomationPlans'), read('recurringPlans'), read('ledgerTransactions'),
      read('assetAutomationExecutions'), read('recurringExecutions'),
      read('assetAutomationExecutionReceipts'), read('recurringExecutionReceipts'),
    ]);
    return { assets, savings, recurring, ledger, contributions, payments, savingsReceipts, paymentReceipts };
  }
  async function runDaily(date: string) {
    const scheduledFor = `${date}T00:00:00+09:00`;
    await runScheduled('recurringDaily', scheduledFor);
    await runScheduled('assetAutomationDaily', scheduledFor);
  }

  const initial = await readFinance();
  expect(initial).toMatchObject({
    assets: [{ name: '말일 적금', currentBalance: 100_000 }],
    recurring: [{ planId, active: true }],
    savings: [{ status: 'active' }],
    ledger: [], contributions: [], payments: [], savingsReceipts: [], paymentReceipts: [],
  });
  const assetId = initial.assets[0].id;
  const [year, month] = initial.recurring[0].firstApplicableMonth.split('-').map(Number);
  const date = (offset: number, day: number) => new Date(Date.UTC(year, month + offset, day)).toISOString().slice(0, 10);
  const dueDates = [date(0, 0), date(1, 0)];
  expect(initial.savings[0]).toMatchObject({ assetId, nextDueDate: dueDates[0] });

  await adminAccess(request, idToken, 'delete-household', {
    householdId, expectedVersion: (await household()).aggregateVersion, confirmed: true,
  });
  const deleted = await household();
  expect(deleted.lifecycleState).toBe('deleted');
  await runDaily(dueDates[1]);
  expect(await readFinance()).toEqual(initial);

  await adminAccess(request, idToken, 'restore-household', {
    householdId, expectedVersion: deleted.aggregateVersion, reason: '예약 처리 복원 확인',
  });
  expect((await household()).lifecycleState).toBe('active');
  // 복원 후 첫 실행은 다음 달 1일입니다. 당월 말일분까지 미리 반영하면 안 됩니다.
  const restoredDate = date(1, 1);
  await runDaily(restoredDate);
  const recovered = await readFinance();
  const lastMonth = dueDates[1].slice(0, 7);
  expect(recovered).toMatchObject({
    assets: [{ id: assetId, currentBalance: 140_000 }],
    savings: [{ assetId, lastAppliedMonth: lastMonth, nextDueDate: date(2, 0) }],
    recurring: [{ planId, processedThroughMonth: lastMonth }],
  });
  for (const rows of [recovered.ledger, recovered.payments, recovered.contributions, recovered.savingsReceipts, recovered.paymentReceipts]) {
    expect(rows).toHaveLength(2);
  }
  for (const [effectiveDate, resultingBalanceInWon] of [[dueDates[0], 120_000], [dueDates[1], 140_000]] as const) {
    const targetMonth = effectiveDate.slice(0, 7);
    const expense = recovered.ledger.find(row => row.recurringTargetMonth === targetMonth);
    expect(expense).toMatchObject({
      recurringPlanId: planId, accountingDate: effectiveDate, amountInWon: 31_000,
      merchant: '말일 보험료', creatorMemberId: owner.memberId, lifecycleState: 'active',
    });
    expect(recovered.payments).toContainEqual(expect.objectContaining({
      planId, targetMonth, effectiveDate, ledgerTransactionId: expense!.id, status: 'completed',
    }));
    expect(recovered.contributions).toContainEqual(expect.objectContaining({
      assetId, targetMonth, effectiveDate, balanceDeltaInWon: 20_000,
      resultingBalanceInWon, status: 'applied',
    }));
  }

  // 같은 실행의 재전송과 다음 날의 별도 실행 모두 이전 월을 다시 처리하지 않아야 합니다.
  await runDaily(restoredDate);
  await runDaily(date(1, 2));
  expect(await readFinance()).toEqual(recovered);
  await page.goto('/assets');
  await expect(page.locator(`[data-asset-id="${assetId}"]`)).toContainText('140,000');
});

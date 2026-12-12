import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { createHouseholdThroughUi, firestoreFields, resetTestAccount, writeFirestoreFixture } from './emulator';
import { addExpenseThroughUi, documentId } from './finance-helpers';
import { deliveriesFor, joinNotificationHousehold, redeliverOutbox, registerEndpoint, setPushDelivery, waitForOutbox } from './notifications-helpers';
import { issueShortcut, ledgerRecords, rawNotification, records, registerCard, shortcutMessage, submitRaw, submitShortcut, type PaymentActor } from './payment-helpers';

test.beforeEach(resetTestAccount);

async function linkFamilyCard(request: APIRequestContext, sender: PaymentActor) {
  const target = await joinNotificationHousehold(request, sender, 'card-holder');
  await registerCard(request, sender);
  await registerEndpoint(request, target, 'target-ios', 'ios-pwa');
  await writeFirestoreFixture(request,
    'households/' + sender.householdId + '/notificationRecipientPreferences/' + sender.memberId,
    firestoreFields({ householdId: sender.householdId, memberId: sender.memberId, androidCardRecipients: { '국민:1234': target.memberId } }));
  return target;
}

test('[PUSH-004][PUSH-008][IOS-011] 가족 카드의 Android 승인과 본인 단축어가 겹쳐도 지정한 멤버의 iPhone에만 한 번 전달한다', async ({ page, request }) => {
  const sender = await createHouseholdThroughUi(page);
  const target = await linkFamilyCard(request, sender);
  const bystander = await joinNotificationHousehold(request, sender, 'other-member');
  await registerEndpoint(request, sender, 'sender-ios', 'ios-pwa');
  await registerEndpoint(request, target, 'target-android');
  await registerEndpoint(request, bystander, 'bystander-ios', 'ios-pwa');
  await registerCard(request, target, '국민', '1234');
  const credential = await issueShortcut(request, target);

  const payment = { merchant: '가족서점', amount: 18300 };
  const raw = rawNotification({ ...payment, card: '1234', time: '00:01' });
  const saved = await submitRaw(request, sender, raw);
  expect(saved.transactionResult.kind).toBe('created');
  const id = saved.transactionResult.transactionId;
  const event = await waitForOutbox(request, id, 'TransactionRecorded');
  expect(event).toMatchObject({ notificationConsumerStatus: 'Completed',
    payload: { cardRecipientMemberId: target.memberId, creatorMemberId: sender.memberId } });

  const duplicate = await submitShortcut(request, credential.rawCredential, shortcutMessage(payment));
  expect(duplicate.status).toBe(200);
  expect(duplicate.body.transaction.kind).toBe('duplicate');
  expect(await submitRaw(request, sender, raw)).toEqual(saved);
  expect((await records(request, 'outboxEvents')).filter(row => row.eventType === 'TransactionRecorded')
    .map(row => row.eventId)).toEqual([event.eventId]);
  await redeliverOutbox(request, event);

  expect(await ledgerRecords(request)).toEqual([expect.objectContaining({ id, ...payment, creatorMemberId: sender.memberId })]);
  expect(await deliveriesFor(request, event)).toEqual([
    expect.objectContaining({ recipientMemberId: target.memberId, status: 'delivered', providerAttemptCount: 1 }),
  ]);
  expect((await records(request, 'e2eFcmTransport')).map(row => row.message)).toEqual([
    expect.objectContaining({ fid: 'target-ios', data: expect.objectContaining({ expenseId: id }) }),
  ]);
});

test('[PUSH-004][PUSH-014] 다른 카드와 수신 거부 중 결제는 저장만 하고 수신 재개 후 새 승인만 보낸다', async ({ page, request }) => {
  const sender = await createHouseholdThroughUi(page);
  const target = await linkFamilyCard(request, sender);
  const capture = async (card: string, amount: number) => {
    const result = await submitRaw(request, sender, rawNotification({ card, amount }));
    expect(result.transactionResult.kind).toBe('created');
    return waitForOutbox(request, result.transactionResult.transactionId, 'TransactionRecorded');
  };

  const other = await capture('1235', 3100);
  expect(other.notificationConsumerStatus).toBe('NoTarget');
  await setPushDelivery(request, target, 'disabled');
  const muted = await capture('1234', 3200);
  expect(muted.notificationConsumerStatus).toBe('NoTarget');
  expect(await records(request, 'e2eFcmTransport')).toHaveLength(0);
  await setPushDelivery(request, target, 'enabled');
  const resumed = await capture('1234', 3300);
  expect(resumed.notificationConsumerStatus).toBe('Completed');
  expect((await records(request, 'e2eFcmTransport')).map(row => [row.message.fid, row.message.data.expenseId]))
    .toEqual([['target-ios', resumed.payload.transactionId]]);
  expect((await ledgerRecords(request)).map(row => row.amountInWon).sort()).toEqual([3100, 3200, 3300]);
});

test('[ING-007][BAL-003][HOME-002] 은행 입출금의 거래 상대가 지역화폐여도 앱 잔액과 원장을 보존하고 다음 결제는 반영한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '경기지역화폐');
  const household = 'households/' + actor.householdId;
  await writeFirestoreFixture(request, household + '/homePreferences/home', firestoreFields({
    left: 'MONTHLY_EXPENSE', right: 'LOCAL_CURRENCY_BALANCE', selectedLocalCurrencyType: 'gyeonggi', aggregateVersion: 1,
  }));
  const date = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
  const payment = (time: string, title: string, text: string) => submitRaw(request, actor, {
    contractVersion: 'android-raw-notification.v1', observationId: randomUUID(), packageName: 'gov.gyeonggi.ggcard',
    notification: { postedAt: date + 'T' + time + ':00+09:00', title, text },
  });
  await payment('16:02', '결제 완료 3,500원', '테스트약국\r\n희망화성지역화폐 총 보유 잔액 550,020원');
  const before = await ledgerRecords(request);
  expect(before).toEqual([expect.objectContaining({ amountInWon: 3500, merchant: '테스트약국' })]);
  const balances = await records(request, household + '/localCurrencyBalances');
  expect(balances).toEqual([expect.objectContaining({ balanceInWon: 550020 })]);
  await page.reload();
  const balance = page.locator('.balance-card-glass').filter({ hasText: '지역화폐 잔액' });
  await expect(balance).toContainText('550,020');

  for (const text of ['<테스트은행>123-**-456 경기지역화폐　출금30,000 잔액812,340원',
    '경기지역화폐\n30,000원 출금\n잔액812,340원', '[테스트은행]\n입금 30,000원\n온통대전\n잔액812,340원']) {
    const observationId = randomUUID();
    const response = await submitRaw(request, actor, {
      contractVersion: 'android-raw-notification.v1', observationId, packageName: 'com.samsung.android.messaging',
      notification: { postedAt: date + 'T17:00:00+09:00', title: '테스트은행', text: '[Web발신]\n' + text },
    });
    expect(response).toEqual({ observationId, completion: 'terminal' });
  }
  expect(await ledgerRecords(request)).toEqual(before);
  expect(await records(request, household + '/localCurrencyBalances')).toEqual(balances);
  await expect(balance).toContainText('550,020');

  await payment('17:02', '결제 완료 2,000원', '테스트마트\r\n희망화성지역화폐 총 보유 잔액 548,020원');
  await expect(balance).toContainText('548,020');
  await expect(page.locator('.balance-card-glass').filter({ hasText: '월 지출' })).toContainText('5,500');
  await balance.click();
  const detail = page.locator('div.fixed').filter({ has: page.getByRole('heading', { name: '지역화폐 지출내역' }) });
  await expect(detail.getByText('테스트마트', { exact: true })).toBeVisible();
  await expect(detail.getByText('테스트약국', { exact: true })).toBeVisible();
});

test('[CAN-003][LED-006] 가맹점·날짜·금액이 같은 수동 지출과 카드 결제 중 카드 승인만 취소한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor);
  const payment = { merchant: '같은 식당', amount: 29000, date: new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10) };
  const manual = await addExpenseThroughUi(page, request, { ...payment, memo: '현금 결제', tags: ['보존'] });
  const before = await ledgerRecords(request);
  expect(before).toEqual([expect.objectContaining({ id: documentId(manual), memo: '현금 결제', tags: ['보존'] })]);
  const approved = await submitRaw(request, actor, rawNotification(payment));
  expect(approved.transactionResult.kind).toBe('created');
  const total = page.locator('.balance-card-glass').filter({ hasText: '월 지출' });
  await expect(total).toContainText('58,000');
  const cancellation = rawNotification({ ...payment, cancellation: true, time: '10:20' });
  const result = await submitRaw(request, actor, cancellation);
  expect(result.transactionResult).toEqual({ kind: 'cancelled', transactionIds: [approved.transactionResult.transactionId] });
  expect(await submitRaw(request, actor, cancellation)).toEqual(result);
  expect(await ledgerRecords(request)).toEqual(before);
  await page.reload();
  await expect(total).toContainText('29,000');
});

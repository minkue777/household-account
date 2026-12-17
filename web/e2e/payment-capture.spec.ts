import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { createHouseholdThroughUi, resetTestAccount, createEmulatorAccount, executeHouseholdCommand } from './emulator';
import { ledgerRecords, records, paymentCommand, rawNotification, registerCard, submitRaw, samsungMessage } from './payment-helpers';

test.beforeEach(resetTestAccount);

test('[T-PARSE-001][PARSE-TOSS-001][CARD-004][ING-SAVE-004][ING-008] 토스쇼핑 결제 완료는 본인 토스 등록 후 원금으로 한 번만 저장한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const raw = () => ({
    contractVersion: 'android-raw-notification.v1', observationId: randomUUID(),
    packageName: 'viva.republica.toss', notification: {
      postedAt: '2026-09-07T06:55:57.398Z', title: '11,512원 결제 완료',
      bigText: '토스뱅크 ・ 토스쇼핑\n결제한 돈 일부를 돌려받을 수 있어요.',
      text: '축약 표시', textLines: [],
    },
  });
  expect((await submitRaw(request, actor, raw())).transactionResult).toEqual({ kind: 'rejected', code: 'CARD_NOT_REGISTERED_FOR_ACTOR' });
  expect(await ledgerRecords(request)).toHaveLength(0);
  await registerCard(request, actor, '토스');
  const notification = raw();
  const first = await submitRaw(request, actor, notification);
  expect(first.transactionResult.kind).toBe('created');
  expect(first.transactionResult.quickEditSnapshot).toMatchObject({ merchant: '토스쇼핑', amountInWon: 11512, accountingDate: '2026-09-07', localTime: '15:55' });
  expect(await submitRaw(request, actor, notification)).toEqual(first);
  expect((await submitRaw(request, actor, raw())).transactionResult).toMatchObject({ kind: 'duplicate', existingTransactionId: first.transactionResult.transactionId });
  expect(await ledgerRecords(request)).toEqual([expect.objectContaining({
    id: first.transactionResult.transactionId, merchant: '토스쇼핑', originalMerchant: '토스쇼핑',
    amountInWon: 11512, accountingDate: '2026-09-07', localTime: '15:55', creatorMemberId: actor.memberId,
  })]);
  expect(await records(request, `households/${actor.householdId}/captureRecords`)).toEqual([expect.objectContaining({
    transactionId: first.transactionResult.transactionId, amountInWon: 11512, approvalAmountInWon: 11512,
    cardEvidence: expect.objectContaining({ companyLabel: '토스' }),
  })]);
  expect((await submitRaw(request, actor, { ...raw(), notification: { ...notification.notification, title: '11,512원 결제 실패' } })).transactionResult).toBeUndefined();
  expect(await ledgerRecords(request)).toHaveLength(1);
});

test('[T-PARSE-001][PARSE-DAEJEON-001][ING-SAVE-004][BAL-002] 대전 카드 상품명에 관계없이 실제 가맹점과 잔액을 저장하고 재전송을 중복 생성하지 않는다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '대전사랑카드', '1357');
  for (const [title, merchant] of [['온통대전 1Q체크카드', '테스트 카페'], ['온통대전 농협 체크카드', '테스트 약국']]) {
    const raw = {
      contractVersion: 'android-raw-notification.v1', observationId: randomUUID(),
      packageName: 'kr.co.nmcs.daejeonpay', notification: {
        postedAt: '2026-10-11T09:12:00+09:00', title,
        text: `${title}(1357) 승인 1,700원 캐시백적립 170원 10/11 09:11 ${merchant} 잔액42,913원`,
      },
    };
    const first = await submitRaw(request, actor, raw);
    expect(first.transactionResult.kind).toBe('created');
    expect(first.transactionResult.quickEditSnapshot).toMatchObject({ merchant, amountInWon: 1700 });
    expect(first.balanceResult.kind).toBe('recorded');
    const balances = await records(request, `households/${actor.householdId}/localCurrencyBalances`);
    expect(balances).toEqual([expect.objectContaining({ localCurrencyType: 'daejeon', balanceInWon: 42913 })]);
    expect(await submitRaw(request, actor, raw)).toEqual(first);
    expect(await records(request, `households/${actor.householdId}/localCurrencyBalances`)).toEqual(balances);
    const duplicate = await submitRaw(request, actor, { ...raw, observationId: randomUUID() });
    expect(duplicate.transactionResult).toMatchObject({ kind: 'duplicate', existingTransactionId: first.transactionResult.transactionId });
    expect((await ledgerRecords(request)).find(row => row.id === first.transactionResult.transactionId)).toMatchObject({
      merchant, originalMerchant: merchant, amountInWon: 1700, cardDisplay: '대전사랑카드(1357)',
      accountingDate: '2026-10-11', localTime: '09:11', creatorMemberId: actor.memberId,
    });
    expect((await records(request, `households/${actor.householdId}/captureRecords`)).find(row => row.transactionId === first.transactionResult.transactionId)).toMatchObject({
      originalMerchant: merchant, cardEvidence: { companyLabel: '대전사랑카드', lastFour: '1357' },
    });
  }
  expect(await ledgerRecords(request)).toHaveLength(2);
});

test('[T-PARSE-001][PARSE-KB-001][CARD-004][ING-SAVE-004] 국민 후불교통 합계는 본인 카드 확인 후 수신일에 한 번만 저장한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const raw = () => ({
    contractVersion: 'android-raw-notification.v1', observationId: 'kb-transit-' + randomUUID(),
    packageName: 'com.kbcard.cxh.appcard', notification: {
      postedAt: '2026-10-02T05:20:39Z', title: 'KB Pay',
      text: 'KB국민카드\n후불교통(신용)\n22건 30,550원\n10/14 결제예정 ',
    },
  });
  const rejected = await submitRaw(request, actor, raw());
  expect(rejected.transactionResult).toEqual({ kind: 'rejected', code: 'CARD_NOT_REGISTERED_FOR_ACTOR' });
  expect(await ledgerRecords(request)).toHaveLength(0);
  await registerCard(request, actor, '국민', '1234');
  const notification = raw();
  const first = await submitRaw(request, actor, notification);
  expect(first.transactionResult.kind).toBe('created');
  expect(first.transactionResult.quickEditSnapshot).toMatchObject({
    merchant: '후불교통(신용) 22건', amountInWon: 30550, accountingDate: '2026-10-02', localTime: '14:20',
  });
  expect(await submitRaw(request, actor, notification)).toEqual(first);
  const duplicate = await submitRaw(request, actor, raw());
  expect(duplicate.transactionResult).toMatchObject({ kind: 'duplicate', existingTransactionId: first.transactionResult.transactionId });
  expect(await ledgerRecords(request)).toEqual([expect.objectContaining({
    id: first.transactionResult.transactionId, amountInWon: 30550,
    merchant: '후불교통(신용) 22건', accountingDate: '2026-10-02', creatorMemberId: actor.memberId,
  })]);
});

test('[T-PARSE-001][PARSE-SAMSUNG-001][CARD-004][ING-SAVE-004] 삼성 후불교통 문자는 카드 끝번호를 확인하고 접수 월 합계를 서울 수신일에 한 번만 저장한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const raw = {
    contractVersion: 'android-raw-notification.v1', observationId: randomUUID(),
    packageName: 'com.samsung.android.messaging', notification: {
      postedAt: '2026-09-30T15:05:20Z', title: '\u2068삼성카드 승인안내\u2069',
      text: '[삼성카드]3210\r\n09월접수 후불교통\r\n(버스+지하철+통행료)\r\n합계 23,400원',
    },
  };
  await registerCard(request, actor, '삼성', '9876');
  const rejected = await submitRaw(request, actor, { ...raw, observationId: randomUUID() });
  expect(rejected.transactionResult).toEqual({ kind: 'rejected', code: 'CARD_NOT_REGISTERED_FOR_ACTOR' });
  expect(await ledgerRecords(request)).toHaveLength(0);

  await registerCard(request, actor, '삼성', '3210');
  const first = await submitRaw(request, actor, raw);
  expect(first.transactionResult.kind).toBe('created');
  const { transactionId } = first.transactionResult;
  const expense = { merchant: '9월접수 후불교통', amountInWon: 23400, accountingDate: '2026-10-01', localTime: '00:05' };
  expect(first.transactionResult.quickEditSnapshot).toMatchObject(expense);
  expect(await submitRaw(request, actor, raw)).toEqual(first);
  const duplicate = await submitRaw(request, actor, { ...raw, observationId: randomUUID() });
  expect(duplicate.transactionResult).toMatchObject({ kind: 'duplicate', existingTransactionId: transactionId });

  const ledger = await ledgerRecords(request);
  expect(ledger).toMatchObject([{ ...expense, id: transactionId, creatorMemberId: actor.memberId, cardDisplay: '삼성(3210)' }]);
  const captures = await records(request, `households/${actor.householdId}/captureRecords`);
  expect(captures).toMatchObject([{ transactionId, cardEvidence: { companyLabel: '삼성', lastFour: '3210' } }]);
  expect(JSON.stringify([ledger, captures])).not.toContain('(버스+지하철+통행료)');
  expect(await records(request, 'notification_debug_logs')).toHaveLength(0);
});

test('[T-PARSE-002][PARSE-KB-001][CAN-003][CAN-007] 국민 매출취소는 가맹점 완전 일치를 유지하고 분리 원결제를 취소한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '국민', '1234');
  const now = new Date(Date.now() + 9 * 3600_000);
  const date = now.toISOString().slice(0, 10);
  const approvalDate = new Date(now.getTime() - 8 * 86400_000).toISOString().slice(0, 10);
  const merchant = '예약서비스페이';
  const original = await submitRaw(request, actor, rawNotification({ merchant, amount: 120000, date: approvalDate }));
  const id = original.transactionResult.transactionId;
  const baseDraft = { merchant, amountInWon: 120000, categoryId: 'etc', memo: '분리 원본' };
  const split = await paymentCommand(request, actor, 'ledger.split-transaction.v1', {
    transactionId: id, expectedVersion: 1, operation: { kind: 'items', baseDraft,
      items: ['용돈A', '용돈B'].map(tag => ({ ...baseDraft, amountInWon: 60000, tags: [tag] })) },
  });
  expect(split.transactionIds).toHaveLength(2);
  const cancellation = (name: string) => ({
    contractVersion: 'android-raw-notification.v1', observationId: 'kb-sales-cancel-' + randomUUID(),
    packageName: 'com.kbcard.cxh.appcard', notification: {
      postedAt: `${date}T09:04:12+09:00`, title: '카드매출취소안내',
      text: `[KB국민카드] 1234 김*원님 ${name} ${approvalDate.slice(5).replace('-', '/')} 이용건 ${date.slice(5).replace('-', '/')} 전체취소(-120,000원)`,
    },
  });
  const before = await ledgerRecords(request);
  const mismatched = cancellation('예약서비스(구)-');
  const notFound = await submitRaw(request, actor, mismatched);
  expect(notFound.transactionResult).toEqual({ kind: 'notFound', resource: 'cancellationTarget' });
  expect(await submitRaw(request, actor, mismatched)).toEqual(notFound);
  expect(await ledgerRecords(request)).toEqual(before);

  const matched = cancellation(merchant);
  const cancelled = await submitRaw(request, actor, matched);
  expect(cancelled.transactionResult.kind).toBe('cancelled');
  expect(new Set(cancelled.transactionResult.transactionIds)).toEqual(new Set([id, ...split.transactionIds]));
  expect(await submitRaw(request, actor, matched)).toEqual(cancelled);
  expect(await ledgerRecords(request)).toHaveLength(0);
});

test('[T-PARSE-002][PARSE-GYEONGGI-001][CAN-003][CAN-007][ING-008][BAL-003] 경기지역화폐 취소는 두 원승인만 제거하고 최종 결제·최신 잔액·재전송을 보존한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '경기지역화폐');
  const date = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
  const raw = (amount: number, minute: string, balance: number, cancellation = false) => ({
    contractVersion: 'android-raw-notification.v1', observationId: 'gyeonggi-cancel-' + randomUUID(),
    packageName: 'gov.gyeonggi.ggcard', notification: { postedAt: `${date}T16:${minute}:00+09:00`,
      title: `결제 ${cancellation ? '취소' : '완료'} ${amount.toLocaleString('en-US')}원`,
      text: `테스트약국\r\n희망화성지역화폐 총 보유 잔액 ${balance.toLocaleString('en-US')}원` },
  });
  const first = await submitRaw(request, actor, raw(4000, '01', 96000));
  const second = await submitRaw(request, actor, raw(7000, '02', 89000));
  const actual = await submitRaw(request, actor, raw(3500, '05', 96500));
  expect(first.transactionResult.kind).toBe('created');
  expect(second.transactionResult.kind).toBe('created');
  expect(actual.transactionResult.kind).toBe('created');
  const balancePath = `households/${actor.householdId}/localCurrencyBalances`;
  const latestBalance = await records(request, balancePath);
  expect(latestBalance).toEqual([expect.objectContaining({ balanceInWon: 96500 })]);
  // 이미 더 최신 잔액을 받은 뒤 늦게 도착한 취소도 원장은 취소해야 합니다.
  for (const [amount, minute, original] of [[4000, '03', first], [7000, '04', second]] as const) {
    const cancellation = raw(amount, minute, 100000, true);
    const cancelled = await submitRaw(request, actor, cancellation);
    expect(cancelled.transactionResult).toEqual({ kind: 'cancelled', transactionIds: [original.transactionResult.transactionId] });
    expect(cancelled.balanceResult).toMatchObject({ kind: 'recorded', status: 'staleIgnored' });
    expect(await submitRaw(request, actor, cancellation)).toEqual(cancelled);
  }
  expect(await records(request, balancePath)).toEqual(latestBalance);
  expect(await ledgerRecords(request)).toEqual([
    expect.objectContaining({ id: actual.transactionResult.transactionId, amount: 3500, lifecycleState: 'active' }),
  ]);
  const provenance = await records(request, `households/${actor.householdId}/captureRecords`);
  expect(provenance.filter(row => row.observationType === 'cancellation')).toHaveLength(2);
  expect(provenance.filter(row => row.lifecycleState === 'deleted')).toHaveLength(2);
  await expect(page.locator('.balance-card-glass').filter({ hasText: '월 지출' })).toContainText('3,500');
});

test('[PARSE-CITYGAS-001][ING-SAVE-003] 실제 KakaoTalk 도시가스 청구는 카드 없이 고정비로 저장하고 납기일과 청구 월을 보존한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const notification = { contractVersion: 'android-raw-notification.v1', observationId: `citygas-${randomUUID()}`,
    packageName: 'com.kakao.talk', notification: { postedAt: '2026-04-02T08:30:00+09:00',
      title: '[2026년 3월 도시가스요금 청구서]',
      text: '도시가스요금 청구서\n납부하실 총 금액은 48,210원\n납부마감일은 2026년 4월 15일' } };
  const result = await submitRaw(request, actor, notification);
  expect(result.transactionResult.kind).toBe('created');
  expect((await ledgerRecords(request))[0]).toMatchObject({
    amount: 48210, category: 'fixed', merchant: '3월 도시가스요금', date: '2026-04-15', createdBy: actor.memberId,
  });
  expect(await records(request, 'registered_cards')).toHaveLength(0);
  const fallback = await submitRaw(request, actor, { ...notification, observationId: `citygas-${randomUUID()}`,
    notification: { postedAt: '2026-05-02T08:30:00+09:00', text: '도시가스요금 청구서\n납부하실 총 금액은 53,210원' } });
  expect(fallback.transactionResult.kind).toBe('created');
  expect((await ledgerRecords(request)).find(row => row.amount === 53210)).toMatchObject({
    category: 'fixed', merchant: '5월 도시가스요금', date: '2026-05-02',
  });
});

test('[SYS-004] 실제 Command 금액 검증은 0·음수·소수·unsafe integer를 저장 전 거부하고 정상 원 정수를 보존한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  for (const amountInWon of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(paymentCommand(request, actor, 'ledger.record-manual-transaction.v1', {
      transactionType: 'expense', merchant: '금액 검증', amountInWon, categoryId: 'etc', accountingDate: '2026-09-11', memo: '',
    })).rejects.toThrow('AMOUNT_MUST_BE_POSITIVE_INTEGER');
  }
  expect(await ledgerRecords(request)).toHaveLength(0);
  const created = await paymentCommand(request, actor, 'ledger.record-manual-transaction.v1', {
    transactionType: 'expense', merchant: '금액 검증', amountInWon: 1234, categoryId: 'etc', accountingDate: '2026-09-11', memo: '',
  });
  expect((await ledgerRecords(request)).find(row => row.id === created.transactionId)).toMatchObject({ amount: 1234 });
});

test('[T-ING-PROV-001][ING-001][ING-003][ING-006][ING-007][PARSE-KB-001][PARSE-NH-001][PARSE-NAVER-001][PARSE-TOSS-001][PARSE-KAKAO-001][PARSE-ONNURI-001][PARSE-PAYBOOC-001][PARSE-SAMSUNG-001][PARSE-LOTTE-001][PARSE-GYEONGGI-001][PARSE-DAEJEON-001][PARSE-SEJONG-001][PARSE-SMSBILL-001][PARSE-COMMON-001][ING-SAVE-002][ING-SAVE-006] 지원 공급자 원문은 실제 callable과 parser를 지나 금액·카드·서울 회계일·생성자를 보존한다', async ({ page, request }) => {
  test.setTimeout(240_000);
  const actor = await createHouseholdThroughUi(page);
  const golden = JSON.parse(readFileSync(resolve(process.cwd(), '../contracts/fixtures/payment-capture/android-provider-parser-golden.v1.json'), 'utf8'));
  const chosen = ['kb-approval', 'nh-approval', 'naver-approval-posted-time', 'toss-check-card-cashback', 'kakao-approval-posted-time',
    'onnuri-current-app-title-body-approval', 'paybooc-inline-approval', 'samsung-approval', 'lotte-installment-approval',
    'gyeonggi-payment-and-balance', 'daejeon-detail-payment-and-balance', 'sejong-payment-and-balance', 'sms-bill-approved', 'kakao-talk-current-text-priority'];
  const examples = chosen.map(id => golden.cases.find((entry: any) => entry.caseId === id));
  for (const label of Array.from(new Set<string>(examples.map(example => example.expected.payment.cardCompany)))) await registerCard(request, actor, label);
  for (const example of examples) await test.step(example.caseId, async () => {
    const observationId = `golden-${randomUUID()}`;
    const received = await submitRaw(request, actor, { contractVersion: 'android-raw-notification.v1', observationId,
      packageName: example.source.packageName, notification: example.raw });
    expect(received.transactionResult.kind).toBe('created');
    const saved = (await records(request, `households/${actor.householdId}/ledgerTransactions`)).find(row => row.id === received.transactionResult.transactionId)!;
    const expected = example.expected.payment;
    expect(saved).toMatchObject({ householdId: actor.householdId, creatorMemberId: actor.memberId, originChannel: 'android-notification', cardType: 'captured', suppressAutomaticNotification: true, notificationPolicy: 'android-quick-edit-only',
      amountInWon: expected.amountInWon, merchant: expected.merchant, accountingDate: expected.occurredLocalDate });
    const provenance = (await records(request, `households/${actor.householdId}/captureRecords`)).find(row => row.transactionId === saved.id)!;
    expect(provenance).toMatchObject({ transactionId: saved.id, captureLineageId: saved.captureLineageId,
      observationId, originalMerchant: expected.merchant, amountInWon: expected.amountInWon,
      creatorMemberId: actor.memberId, approvalDate: expected.occurredLocalDate, originChannel: 'android-notification',
      parser: { parserId: example.source.parserId, parserVersion: expect.any(String) },
      cardEvidence: { companyLabel: expected.cardCompany }, rawPayloadHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) });
    const claim = (await records(request, `households/${actor.householdId}/ledgerDedupKeys`)).find(row => row.transactionId === saved.id)!;
    expect(claim).toMatchObject({ captureLineageId: saved.captureLineageId, fingerprintHash: provenance.fingerprintHash, state: 'active' });
    expect(received.transactionResult.quickEditSnapshot).toMatchObject({ transactionId: saved.id, merchant: expected.merchant, amountInWon: expected.amountInWon });
    expect(JSON.stringify(saved)).not.toContain(JSON.stringify(example.raw));
  });
  expect((await ledgerRecords(request)).filter(row => row.lifecycleState === 'active')).toHaveLength(examples.length);
  expect(await records(request, 'e2eFcmTransport')).toHaveLength(0); // Android capture never sends an automatic push.
});

test('[ING-002][ING-005][ING-SAVE-001][CARD-004][SYS-003][SYS-007] 출처·인증·본인 카드 gate는 실제 HTTP와 서버 저장 전 경계에서 거부한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const raw = rawNotification();
  await expect(submitRaw(request, undefined, raw)).rejects.toThrow(/401|403|UNAUTHENTICATED/);
  const ignoredSource = await submitRaw(request, actor, { ...raw, packageName: 'com.unregistered.app' });
  expect(ignoredSource).toEqual({ observationId: raw.observationId, completion: 'terminal' });
  await expect(submitRaw(request, actor, { ...raw, parserId: 'kb-card-parser' })).rejects.toThrow('UNKNOWN_FIELD');
  const rejected = await submitRaw(request, actor, raw);
  expect(rejected.transactionResult.kind).toBe('rejected');
  expect(await ledgerRecords(request)).toHaveLength(0);
  await registerCard(request, actor);
  const other = await createEmulatorAccount(request, 'capture-other@household.test');
  const otherHouse = await executeHouseholdCommand<{ householdId: string; memberId: string }>(request, { idToken: other.idToken,
    command: 'access.create-household-with-self.v1', payload: { householdName: '다른 가구', memberName: '다른 사람' } });
  const otherResult = await submitRaw(request, { ...other, ...otherHouse }, rawNotification({ merchant: '본인 카드 없음' }));
  expect(otherResult.transactionResult.kind).toBe('rejected');
  expect(await ledgerRecords(request)).toHaveLength(0);
});

test('[ING-008][ING-009][BAL-001][BAL-002][BAL-003][BAL-005] 카드가 없어 거래가 거절돼도 세 지역 잔액은 독립 저장되고 같은 입력 재생은 version을 증가시키지 않는다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const golden = JSON.parse(readFileSync(resolve(process.cwd(), '../contracts/fixtures/payment-capture/android-provider-parser-golden.v1.json'), 'utf8'));
  for (const id of ['gyeonggi-payment-and-balance', 'daejeon-detail-payment-and-balance', 'sejong-balance-only']) {
    const example = golden.cases.find((entry: any) => entry.caseId === id);
    const raw = { contractVersion: 'android-raw-notification.v1', observationId: `balance-${randomUUID()}`, packageName: example.source.packageName, notification: example.raw };
    const first = await submitRaw(request, actor, raw);
    expect(first.balanceResult.kind).toBe('recorded');
    if (example.expected.payment) expect(first.transactionResult.kind).toBe('rejected');
    else expect(first.transactionResult).toBeUndefined();
    const repeat = await submitRaw(request, actor, raw);
    expect(repeat).toEqual(first);
  }
  const balances = await records(request, `households/${actor.householdId}/localCurrencyBalances`);
  expect(balances).toHaveLength(3);
  expect(balances.map(row => row.balanceInWon).sort((a, b) => a - b)).toEqual([32000, 44000, 83000]);
  expect(await ledgerRecords(request)).toHaveLength(0);
});

test('[T-CAN-004][ING-SAVE-004][ING-SAVE-005][ING-SAVE-007][CAN-001][CAN-003][CAN-005][CAN-007] 동시 승인은 한 건이고 메모·가맹점·규칙 변경 뒤 원승인 취소는 같은 lineage만 제거한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor);
  const raw = rawNotification({ merchant: '원본 카페' });
  const [left, right] = await Promise.all([submitRaw(request, actor, raw), submitRaw(request, actor, raw)]);
  expect(left.transactionResult.transactionId).toBe(right.transactionResult.transactionId);
  const id = left.transactionResult.transactionId;
  expect(await ledgerRecords(request)).toHaveLength(1);
  const provenance = await records(request, `households/${actor.householdId}/captureRecords`);
  await paymentCommand(request, actor, 'ledger.update-transaction.v1', { transactionId: id, expectedVersion: 1, patch: { merchant: '사용자 수정 카페', memo: '승인 증거 보존' } });
  await paymentCommand(request, actor, 'payment-configuration.create-merchant-rule.v1', { rule: {
    merchantKeyword: '원본 카페', matchType: 'exact', mapping: { merchant: '규칙 변경 카페', category: 'food' },
  } });
  expect(await records(request, `households/${actor.householdId}/captureRecords`)).toEqual(provenance);
  const cancel = await submitRaw(request, actor, rawNotification({ merchant: '원본 카페', cancellation: true }));
  expect(cancel.transactionResult).toMatchObject({ kind: 'cancelled', transactionIds: [id] });
  expect((await ledgerRecords(request)).filter(row => row.lifecycleState === 'active')).toHaveLength(0);
  const originalReplay = await submitRaw(request, actor, raw);
  expect(originalReplay.transactionResult.transactionId).toBe(id);
  expect((await ledgerRecords(request)).filter(row => row.lifecycleState === 'active')).toHaveLength(0);
  const noTarget = await submitRaw(request, actor, rawNotification({ merchant: '취소 대상 없음', amount: 9900, cancellation: true }));
  expect(noTarget.transactionResult.kind).toBe('notFound');
  const laterApproval = await submitRaw(request, actor, rawNotification({ merchant: '취소 대상 없음', amount: 9900 }));
  expect(laterApproval.transactionResult.kind).toBe('created');
});

test('[T-CAN-001][CAN-002][CAN-004][CAN-006][ING-SAVE-007][SPL-003] 지난달 원승인의 내림 월 분할을 취소하면 미래 월을 포함한 파생 전체만 원자 삭제한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor);
  const seoulNow = new Date(Date.now() + 9 * 3600_000);
  const past = new Date(Date.UTC(seoulNow.getUTCFullYear(), seoulNow.getUTCMonth(), 0)).toISOString().slice(0, 10);
  const captured = await submitRaw(request, actor, rawNotification({ merchant: '분할 원승인', amount: 10001, date: past }));
  const id = captured.transactionResult.transactionId;
  const split = await paymentCommand(request, actor, 'ledger.split-existing-transaction-monthly.v1', { transactionId: id, expectedVersion: 1, months: 3 });
  expect(split.transactionIds).toHaveLength(3);
  const children = (await ledgerRecords(request)).filter(row => row.lifecycleState === 'active');
  expect(children.map(row => row.amount)).toEqual([3333, 3333, 3333]);
  expect(children.some(row => row.date.slice(0, 7) > seoulNow.toISOString().slice(0, 7))).toBe(true);
  const unrelated = await submitRaw(request, actor, rawNotification({ merchant: '보존할 별도 카페', amount: 7777 }));
  expect(unrelated.transactionResult.kind).toBe('created');
  const cancelled = await submitRaw(request, actor, rawNotification({ merchant: '분할 원승인', amount: 10001, cancellation: true }));
  expect(cancelled.transactionResult.kind).toBe('cancelled');
  expect(new Set(cancelled.transactionResult.transactionIds)).toEqual(new Set([id, ...split.transactionIds]));
  expect((await ledgerRecords(request)).filter(row => row.lifecycleState === 'active')).toEqual([
    expect.objectContaining({ id: unrelated.transactionResult.transactionId, amount: 7777, merchant: '보존할 별도 카페' }),
  ]);
});

test('[T-PARSE-002][PARSE-SAMSUNG-001][CAN-003][CAN-007] 삼성 음수 취소 문자는 가승인만 제거하고 실제 주유 승인과 재전송 멱등성을 보존한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '삼성', '1234');
  const source = rawNotification();
  const notification = (amount: number, cancellation = false) => ({
    ...source, observationId: 'samsung-fuel-' + randomUUID(), packageName: 'com.samsung.android.messaging',
    notification: { postedAt: source.notification.postedAt, title: '\u2068삼성카드 승인안내\u2069', text: samsungMessage(amount, cancellation) },
  });
  const original = await submitRaw(request, actor, notification(100000));
  const actual = await submitRaw(request, actor, notification(93200));
  expect(original.transactionResult.kind).toBe('created');
  expect(actual.transactionResult.kind).toBe('created');
  expect((await ledgerRecords(request)).map(row => row.amount).sort()).toEqual([100000, 93200]);
  const cancellation = notification(-100000, true);
  const cancelled = await submitRaw(request, actor, cancellation);
  expect(cancelled.transactionResult).toEqual({ kind: 'cancelled', transactionIds: [original.transactionResult.transactionId] });
  const replay = await submitRaw(request, actor, cancellation);
  expect(replay.transactionResult).toEqual(cancelled.transactionResult);
  expect(await ledgerRecords(request)).toEqual([expect.objectContaining({ id: actual.transactionResult.transactionId, amount: 93200, lifecycleState: 'active' })]);
  await expect(page.locator('.balance-card-glass').filter({ hasText: '월 지출' })).toContainText('93,200');
});

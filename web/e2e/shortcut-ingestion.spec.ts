import { randomUUID } from 'node:crypto';
import { test, expect, type APIRequestContext } from '@playwright/test';
import { callEmulatorFunction, createHouseholdThroughUi, resetTestAccount, E2E_PROJECT_ID } from './emulator';
import { iphoneSafari27, issueShortcut, ledgerRecords, paymentCommand, rawNotification, records, registerCard, shortcutMessage, submitRaw, submitShortcut, samsungMessage, type PaymentActor } from './payment-helpers';

test.beforeEach(resetTestAccount);

const shortcutUrl = `http://127.0.0.1:5001/${E2E_PROJECT_ID}/asia-northeast3/addExpenseFromMessage`;

async function shortcutCredential(request: APIRequestContext, actor: PaymentActor) {
  const { result } = await callEmulatorFunction<{ result: { value: { credential: Record<string, unknown> } } }>(
    request, 'executeHouseholdQuery', {
      contractVersion: 'household-query.v1', queryId: randomUUID(), householdId: actor.householdId,
      query: 'shortcut.get-credential-status.v1', payload: {},
    }, actor.idToken);
  expect(result).toMatchObject({ kind: 'succeeded', value: { kind: 'found', credential: { masked: true } } });
  return result.value.credential;
}

test('[IOS-013][IOS-016] 자동 연결 코드는 한 번만 교환되고 발급된 키로 경기지역화폐 앱 결제를 등록한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '경기지역화폐');
  const prepared = await paymentCommand(request, actor, 'shortcut.prepare-connection.v1', {});
  expect(prepared.kind).toBe('prepared');
  const exchange = (code: string, extras = {}) => request.post(shortcutUrl, {
    headers: { authorization: `Bearer ${code}` },
    data: { contractVersion: 'shortcut-connection.v1', ...extras },
  });
  expect((await exchange(prepared.code, { message: '결제' })).status()).toBe(400);
  expect((await exchange(prepared.code, { householdId: '다른 가구' })).status()).toBe(400);
  const connected = await exchange(prepared.code);
  expect(connected.status()).toBe(200);
  expect(connected.headers()['cache-control']).toContain('no-store');
  expect(connected.headers()['content-type']).toContain('text/plain');
  const credential = await connected.text();
  expect(credential).toMatch(/^hca-shortcut\.v1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
  expect((await exchange(prepared.code)).status()).toBe(401);
  expect((await exchange(credential)).status()).toBe(400);
  expect(await shortcutCredential(request, actor)).toMatchObject({ credentialId: credential.split('.')[2], masked: true });
  expect(await shortcutCredential(request, actor)).not.toHaveProperty('lastUsedAt');
  const verified = await request.post(shortcutUrl, {
    headers: { authorization: `Bearer ${credential}` },
    data: { contractVersion: 'shortcut-payment.v1', message: '[가계부 연결 확인]' },
  });
  expect(verified.status()).toBe(204);
  expect(await shortcutCredential(request, actor)).toHaveProperty('lastUsedAt', expect.any(String));
  expect(await ledgerRecords(request)).toHaveLength(0);
  const message = '[카드알림]\n결제 완료 3,200원\n연결테스트카페\n희망화성지역화폐_민트 총 보유 잔액 95,058원';
  expect((await submitShortcut(request, credential, message)).status).toBe(200);
  expect(await ledgerRecords(request)).toEqual([expect.objectContaining({
    merchant: '연결테스트카페', amountInWon: 3200, creatorMemberId: actor.memberId,
    originChannel: 'ios-shortcut', localCurrencyType: 'gyeonggi',
  })]);
});

test('[T-IOS-COMPAT-001][IOS-002] Shortcut 객체 우선 키와 중첩 배열은 실제 HTTP에서 정규화되어 같은 parser·저장 경로로 이어진다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor);
  const credential = await issueShortcut(request, actor);
  const firstMessage = shortcutMessage({ merchant: '객체 입력 카페', amount: 5100 });
  const first = await submitShortcut(request, credential.rawCredential, { text: firstMessage, value: '무시할 보조 값' });
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ contractVersion: 'shortcut-payment-response.v1', transaction: { kind: 'created' }, notification: { state: expect.any(String) } });
  for (const retiredField of ['success', 'duplicate', 'notificationSent', 'targetOwner']) expect(first.body).not.toHaveProperty(retiredField);
  const lines = shortcutMessage({ merchant: '배열 입력 카페', amount: 6200 }).split('\n');
  const second = await submitShortcut(request, credential.rawCredential, [lines.slice(0, 2), null, lines.slice(2)]);
  expect(second.status).toBe(200);
  expect((await ledgerRecords(request)).map(row => [row.merchant, row.amount]).sort()).toEqual([
    ['객체 입력 카페', 5100], ['배열 입력 카페', 6200],
  ]);
  for (const value of [0, true, { unknown: '알 수 없는 객체' }]) {
    const response = await submitShortcut(request, credential.rawCredential, value);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  }
  expect(await ledgerRecords(request)).toHaveLength(2);
});

test('[IOS-001][IOS-003][IOS-004][IOS-006][IOS-007][IOS-009][IOS-011][IOS-014] 동시 승인과 재전송은 지출 한 건만 만들고 파싱에 실패한 문자만 진단에 남긴다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '국민', '1234');
  const credential = await issueShortcut(request, actor);
  const message = shortcutMessage();
  const key = `ios-e2e-${randomUUID()}`;
  const [first, concurrent] = await Promise.all([submitShortcut(request, credential.rawCredential, message, key), submitShortcut(request, credential.rawCredential, message, key)]);
  expect(first.status).toBe(200); expect(concurrent.status).toBe(200);
  expect(first.body.contractVersion).toBe('shortcut-payment-response.v1');
  const saved = await ledgerRecords(request);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ merchant: 'Shortcut 카페', amountInWon: 12300, creatorMemberId: actor.memberId, cardDisplay: '국민(1234)' });
  const duplicate = await submitShortcut(request, credential.rawCredential, message);
  expect(duplicate.status).toBe(200);
  expect(duplicate.body.transaction.kind).toBe('duplicate');
  expect(await ledgerRecords(request)).toHaveLength(1);
  expect(await records(request, 'notification_debug_logs')).toHaveLength(0);
  const rejected = '1234승인\n10,000원\n07/19 08:50 테스트 가맹점';
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await submitShortcut(request, credential.rawCredential, rejected)).toMatchObject({
      status: 422, body: { error: { code: 'CARD_COMPANY_REQUIRED' } },
    });
  }
  const diagnostics = await records(request, 'notification_debug_logs');
  expect(diagnostics).toEqual([expect.objectContaining({
    fullText: rejected, parserOutcome: 'rejected', parserRejectionCode: 'CARD_COMPANY_REQUIRED',
  })]);
  expect(JSON.stringify(diagnostics)).not.toContain(credential.rawCredential);
  expect(await ledgerRecords(request)).toHaveLength(1);
  expect(JSON.stringify(await records(request, 'outboxEvents'))).not.toContain(message.replaceAll('\n', '\\n'));
  expect(first.headers['cache-control']).toContain('no-store');
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`/expenses/${encodeURIComponent(saved[0].id)}/edit`);
  const editor = page.getByRole('dialog', { name: '지출 수정', exact: true });
  const detail = editor.getByText(/· 국민\(1234\)$/);
  await expect(detail).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  expect(await detail.evaluate(el => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight)),
    '모바일 지출 수정창에 결제 일시와 카드번호가 한 줄로 보여야 합니다.').toBe(true);
});

test('[IOS-014][IOS-016][IOS-015][PARSE-KB-001][ING-SAVE-004] iOS 카드 승인·취소와 Android 중복을 처리하고 KB Pay와 민감정보는 실패 진단에서 제외한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '국민', '1234');
  await registerCard(request, actor, '삼성', '1234');
  const { rawCredential } = await issueShortcut(request, actor);
  const send = (message: string) => submitShortcut(request, rawCredential, message);
  const { title, textLines, postedAt } = rawNotification({ time: '00:00', merchant: '가맹점가' }).notification;
  const kbBody = [title, ...textLines].join('\n');
  const kb = '[카드알림]\n' + kbBody;
  const chat = '[카드알림]\n테스트 대화방\n' + kbBody;
  const unauthorized = await request.post(shortcutUrl, { data: { contractVersion: 'shortcut-payment.v1', message: kb } });
  expect(unauthorized.status()).toBe(401);
  for (const [message, code, status] of [
    [`${kb}\n인증번호 954321`, 'UNSUPPORTED_MESSAGE', 'unsupported'],
    [kb.replace('1234', '5678'), 'CARD_NOT_REGISTERED_FOR_ACTOR', 'unregistered'],
    [chat.replace('1234', '5678'), 'CARD_NOT_REGISTERED_FOR_ACTOR', 'unregistered'],
    ['[카드알림]\nKB국민카드 혜택\n포인트 이벤트 안내', 'UNSUPPORTED_MESSAGE', 'unsupported'],
    ['[카드알림]\nKB Pay\n포인트 이벤트 안내', 'UNSUPPORTED_MESSAGE', 'unsupported'],
  ]) {
    expect(await send(message)).toMatchObject({ status: 422, body: { error: { code, retryable: false } } });
    expect((await shortcutCredential(request, actor)).cardNotificationStatus).toBe(status);
  }
  expect(await send('[KB Pay 사용 알림] 신용 3210 09/14 15:42 3,500원 테스트가게 승인')).toMatchObject({
    status: 422, body: { error: { code: 'UNSUPPORTED_MESSAGE', retryable: false } },
  });
  expect(await ledgerRecords(request)).toHaveLength(0);

  const approved = await send(kb);
  expect(approved).toMatchObject({ status: 200, body: { transaction: { kind: 'created' } } });
  expect((await shortcutCredential(request, actor)).cardNotificationStatus).toBe('recorded');
  const kbId = approved.body.transaction.transactionId;
  const duplicate = { kind: 'duplicate', existingTransactionId: kbId };
  expect(await send('[카드알림]\nKB Pay\n' + kbBody)).toMatchObject({ status: 200, body: { transaction: duplicate } });
  expect(await send(chat)).toMatchObject({ status: 200, body: { transaction: duplicate } });
  const android = await submitRaw(request, actor, {
    contractVersion: 'android-raw-notification.v1', observationId: randomUUID(), packageName: 'com.kakao.talk',
    notification: { postedAt, title: '테스트 대화방', text: kbBody },
  });
  expect(android.transactionResult).toMatchObject(duplicate);
  expect(await ledgerRecords(request)).toEqual([expect.objectContaining({
    id: kbId, creatorMemberId: actor.memberId, cardDisplay: '국민(1234)', merchant: '가맹점가',
    amountInWon: 12300, accountingDate: postedAt.slice(0, 10), localTime: '00:00',
  })]);
  expect(await send(kb.replace('승인', '취소'))).toMatchObject({
    status: 200, body: { transaction: { kind: 'cancelled', transactionIds: [kbId] } },
  });
  expect(await ledgerRecords(request)).toHaveLength(0);

  const sms = samsungMessage(93200).replace('00:01', '00:00');
  const samsung = await send(sms.replace('[Web발신]', '[카드알림]\n삼성카드 승인안내'));
  expect(samsung).toMatchObject({ status: 200, body: { transaction: { kind: 'created' } } });
  expect(await records(request, 'notification_debug_logs')).toEqual([expect.objectContaining({
    fullText: '[카드알림]\nKB국민카드 혜택\n포인트 이벤트 안내',
    parserOutcome: 'rejected', parserRejectionCode: 'UNSUPPORTED_MESSAGE',
  })]);
  const outbox = await records(request, 'outboxEvents');
  expect(outbox.filter(event => event.eventType === 'TransactionRecorded')).toHaveLength(2);
  expect(JSON.stringify(outbox)).not.toMatch(/\[카드알림\]|테스트 대화방|KB국민카드|인증번호 954321|포인트 이벤트 안내|삼성카드 승인안내|누적1,332,233원/);

  const id = samsung.body.transaction.transactionId;
  expect(await send(sms)).toMatchObject({ status: 200, body: { transaction: { kind: 'duplicate', existingTransactionId: id } } });
  expect(await ledgerRecords(request)).toEqual([expect.objectContaining({
    id, creatorMemberId: actor.memberId, cardDisplay: '삼성(1234)', merchant: '테스트 주유소', amountInWon: 93200,
  })]);
});

test('[IOS-016] 카카오톡으로 전달된 삼성카드 본문은 등록 카드의 거래만 만들고 문자·재전송과 중복되지 않는다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '삼성', '1234');
  const { rawCredential } = await issueShortcut(request, actor);
  const send = (message: string) => submitShortcut(request, rawCredential, message);
  const sms = samsungMessage(12340).replace('00:01', '00:00');
  const kakao = '[카드알림]\n테스트 대화방 💛\n' + sms;
  expect(await send(kakao.replace('1234', '9876'))).toMatchObject({
    status: 422, body: { error: { code: 'CARD_NOT_REGISTERED_FOR_ACTOR' } },
  });
  expect(await ledgerRecords(request)).toHaveLength(0);
  const created = await send(kakao);
  expect(created).toMatchObject({ status: 200, body: { transaction: { kind: 'created' } } });
  const id = created.body.transaction.transactionId;
  for (const message of [kakao, sms]) {
    expect(await send(message)).toMatchObject({
      status: 200, body: { transaction: { kind: 'duplicate', existingTransactionId: id } },
    });
  }
  expect(await ledgerRecords(request)).toEqual([expect.objectContaining({
    id, creatorMemberId: actor.memberId, cardDisplay: '삼성(1234)', merchant: '테스트 주유소', amountInWon: 12340,
  })]);
  expect(await send(kakao.replace('승인', '승인취소'))).toMatchObject({
    status: 200, body: { transaction: { kind: 'cancelled', transactionIds: [id] } },
  });
  expect(await ledgerRecords(request)).toHaveLength(0);
  expect(await records(request, 'notification_debug_logs')).toHaveLength(0);
  expect(JSON.stringify(await records(request, 'outboxEvents'))).not.toMatch(/테스트 대화방|\[Web발신\]|누적1,332,233원/);
});

test('[PARSE-LOTTE-001][PARSE-HANA-001][PARSE-KB-001][IOS-015][IOS-016][ING-SAVE-004] 카드 문자 변형은 Android와 단축어 사이에서 중복되지 않고 취소완료는 원거래만 취소한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const { rawCredential } = await issueShortcut(request, actor);
  const { postedAt } = rawNotification().notification;
  const date = postedAt.slice(0, 10);
  const day = date.slice(5).replace('-', '/');
  const iphone = (body: string) => submitShortcut(request, rawCredential, '[Web발신]\n' + body);
  const android = (text: string, title = '카드내역', prefix = '[Web발신]\n') => submitRaw(request, actor, {
    contractVersion: 'android-raw-notification.v1', observationId: randomUUID(),
    packageName: 'com.samsung.android.messaging', notification: { postedAt, title, text: prefix + text },
  });
  const hyundai = `현대 MY BUSINESS 승인\n김*은\n8,600원 일시불\n${day} 00:00\n가상 마트\n누적91,300원`;
  const lotte = `가상 문구점\n21,500원 승인\n김*은 롯데7812\n일시불 ${day} 00:00\n누적192,000원`;
  const samples = [
    ['롯데', '가상 문구점', 21500, lotte],
    ['현대', '가상 마트', 8600, hyundai],
    ['현대', '가상 제휴점', 7500, `현대 ZERO Edition3(할인형) 승인\n김*은\n7,500원 일시불\n${day} 00:00\n가상 제휴점\n누적98,800원`],
    ['하나', '가상 서점', 7300, `하나7*1*승인 김*은 7,300원 일시불 ${day} 00:00 가상 서점 누적92,400원`],
    ['국민', '가상 병원', 5200, `KB국민카드7812승인\n김*은님\n5,200원 일시불\n${day} 00:00\n가상 병원\n누적31,000원`],
    ['신한', '예시 문구', 6100, `신한카드(7812)승인 김*은 6,100원(일시불)${day} 00:00 예시 문구 누적107,200원`],
  ] as const;
  expect(await iphone(hyundai)).toMatchObject({ status: 422, body: { error: { code: 'CARD_NOT_REGISTERED_FOR_ACTOR' } } });
  for (const issuer of Array.from(new Set(samples.map(([issuer]) => issuer)))) await registerCard(request, actor, issuer, '7812');
  expect((await android(lotte.replace('7812', '8215'))).transactionResult).toEqual({ kind: 'rejected', code: 'CARD_NOT_REGISTERED_FOR_ACTOR' });
  const ids = [];
  for (const [issuer, merchant, amountInWon, body] of samples) {
    const { transactionResult } = issuer === '국민' ? await android(body, '010-0000-0000', '') : await android(body);
    expect(transactionResult).toMatchObject({ kind: 'created', quickEditSnapshot: { merchant, amountInWon, accountingDate: date } });
    ids.push(transactionResult.transactionId);
    expect(await iphone(body)).toMatchObject({
      status: 200, body: { transaction: { kind: 'duplicate', existingTransactionId: transactionResult.transactionId } },
    });
    if (issuer === '현대') {
      // 카드번호가 없는 본문도 같은 가구원의 유일한 등록 카드로 연결되어야 한다.
      expect(await submitShortcut(request, rawCredential, '[카드알림]\n테스트 대화방\n' + body)).toMatchObject({
        status: 200, body: { transaction: { kind: 'duplicate', existingTransactionId: transactionResult.transactionId } },
      });
    }
    if (issuer === '국민') {
      expect((await android(body, '1588-0000', '')).transactionResult).toMatchObject({
        kind: 'duplicate', existingTransactionId: transactionResult.transactionId,
      });
      expect(await submitShortcut(request, rawCredential, body)).toMatchObject({
        status: 200, body: { transaction: { kind: 'duplicate', existingTransactionId: transactionResult.transactionId } },
      });
    }
  }
  expect(await ledgerRecords(request)).toHaveLength(samples.length);
  const cancellation = `가상 문구점\n21,500원 취소완료\n김*은 롯데7*1*\n${day}`;
  expect(await iphone(cancellation)).toMatchObject({ status: 200, body: { transaction: { kind: 'cancelled', transactionIds: [ids[0]] } } });
  expect((await ledgerRecords(request)).map(row => row.id).sort()).toEqual(ids.slice(1).sort());
  expect(await records(request, 'notification_debug_logs')).toHaveLength(0);
  expect(JSON.stringify(await records(request, 'outboxEvents'))).not.toMatch(/김\*은|\[Web발신\]|누적192,000원/);
});

test('[PARSE-LOTTE-001][IOS-016][ING-SAVE-004] 롯데 법인·해외·건수형 자동이체는 등록 카드가 있어도 거래를 만들지 않는다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '롯데', '7812');
  const { rawCredential } = await issueShortcut(request, actor);
  const { postedAt } = rawNotification().notification;
  const day = postedAt.slice(5, 10).replace('-', '/');
  for (const text of [
    `가상 문구점\n21,500원 승인\n김*은 롯데법인7812\n일시불 ${day} 00:00\n누적192,000원`,
    `TEST.SHOP\nKRW 13,407 해외승인\n김*은 롯데7*1*\n일시불 ${day} 00:00\n누적205,407원`,
    `TEST.SHOP\nUSD 13.40 해외승인\n김*은 롯데7*1*\n일시불 ${day} 00:00\n누적205,407원`,
    `예시 통신 자동이체\n18,300원(1건) 승인\n김*은 롯데7*1*\n${day}`,
  ]) {
    const observationId = randomUUID();
    expect(await submitRaw(request, actor, {
      contractVersion: 'android-raw-notification.v1', observationId,
      packageName: 'com.samsung.android.messaging', notification: { postedAt, title: '롯데카드', text },
    })).toEqual({ completion: 'terminal', observationId });
    expect(await submitShortcut(request, rawCredential, '[카드알림]\n롯데카드\n' + text)).toMatchObject({
      status: 422, body: { error: { code: 'UNSUPPORTED_MESSAGE' } },
    });
  }
  expect(await ledgerRecords(request)).toEqual([]);
});

test('[PARSE-HANA-001][CAN-003][ING-SAVE-004] 하나Pay의 할인취소액은 지출이 아니며 제목의 전액 취소만 원거래를 제거한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '하나', '3419');
  const { postedAt } = rawNotification().notification;
  const day = postedAt.slice(5, 10).replace('-', '.');
  const send = (title: string, text: string) => submitRaw(request, actor, {
    contractVersion: 'android-raw-notification.v1', observationId: randomUUID(),
    packageName: 'com.hanaskcard.paycla', notification: { postedAt, title, text },
  });
  const card = `신용(일시불,3*1*) / ${day} 00:00`;
  const created = await send('(결제) 18,200원', `예시 마트 / ${card} / 누적이용금액 479,200원`);
  expect(created.transactionResult).toMatchObject({ kind: 'created', quickEditSnapshot: { merchant: '예시 마트', amountInWon: 18200 } });
  const body = `할인취소 -1,300원 / ${card} / 예시 마트`;
  expect((await send('(결제취소) 18,200원', body)).transactionResult).toBeUndefined();
  expect(await ledgerRecords(request)).toHaveLength(1);
  expect((await send('(결제취소) -18,200원', body)).transactionResult).toMatchObject({
    kind: 'cancelled', transactionIds: [created.transactionResult.transactionId],
  });
  expect(await ledgerRecords(request)).toHaveLength(0);
});

test('[PARSE-COMMON-001][IOS-016][ING-SAVE-004] 입출금·납부 예정·발급사 없는 월렛 알림은 등록 카드가 있어도 원장과 진단에 남기지 않는다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const { rawCredential } = await issueShortcut(request, actor);
  for (const company of ['삼성', '롯데', '국민']) await registerCard(request, actor, company, '7213');
  const { postedAt } = rawNotification().notification;
  const day = postedAt.slice(5, 10).replace('-', '/');
  const bank = `[Web발신]\n[KB]${day} 00:00\n987654**321\n테스트마트\n출금\n17,300\n잔액240,000`;
  const due = '[Web발신]\n[롯데카드]12/28출금예정77,400원';
  for (const [packageName, title, text] of [
    ['com.samsung.android.messaging', '1588-0000', bank],
    ['com.samsung.android.messaging', '롯데카드', due],
    ['com.kakaobank.channel', '출금 7,600원', '보통통장(7213) → 테스트마트'],
    ['com.samsung.android.spay', '₩8,500 결제 완료', '테스트마트'],
  ]) {
    expect(await submitRaw(request, actor, { contractVersion: 'android-raw-notification.v1',
      observationId: randomUUID(), packageName, notification: { postedAt, title, text },
    })).toEqual({ completion: 'terminal', observationId: expect.any(String) });
  }
  for (const message of [bank, '[카드알림]\n롯데카드\n' + due]) {
    const key = randomUUID();
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await request.post(shortcutUrl, {
        headers: { authorization: `Bearer ${rawCredential}`, 'idempotency-key': key },
        data: { contractVersion: 'shortcut-payment.v1', message },
      });
      expect(response.status()).toBe(204);
      expect(await response.text()).toBe('');
    }
  }
  expect(await ledgerRecords(request)).toEqual([]);
  expect(await records(request, 'notification_debug_logs')).toEqual([]);
  expect((await records(request, 'outboxEvents')).filter(event => event.eventType === 'TransactionRecorded')).toEqual([]);
});

test('[PARSE-HANA-001][IOS-003][IOS-016][ING-SAVE-004] 하나카드 누적형과 승인형은 앱·문자·카톡을 통틀어 본인 일시불 한 건만 등록한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '하나', '4278');
  const { rawCredential } = await issueShortcut(request, actor);
  const { postedAt } = rawNotification().notification;
  const date = postedAt.slice(0, 10);
  const text = `하나(4*7*) 김*준님\n일시불 12,340원\n${date.slice(5).replace('-', '/')} 00:00\n누적 89,000원\n예시 백화점`;
  const approved = text.replace('누적 89,000원', '승인');
  const android = (packageName: string, title: string, text: string) => submitRaw(request, actor, {
    contractVersion: 'android-raw-notification.v1', observationId: randomUUID(), packageName,
    notification: { postedAt, title, text },
  });
  const iphone = (message: string) => submitShortcut(request, rawCredential, message);
  const unmatched = text.replace('4*7*', '4*8*');
  expect(await iphone('[Web발신]\n' + unmatched)).toMatchObject({
    status: 422, body: { error: { code: 'CARD_NOT_REGISTERED_FOR_ACTOR' } },
  });
  expect((await android('com.hanaskcard.paycla', '하나Pay', unmatched)).transactionResult).toEqual({
    kind: 'rejected', code: 'CARD_NOT_REGISTERED_FOR_ACTOR',
  });
  expect(await ledgerRecords(request)).toHaveLength(0);

  const first = await android('com.hanaskcard.paycla', '하나Pay', text);
  expect(first.transactionResult.kind).toBe('created');
  const id = first.transactionResult.transactionId;
  const duplicate = { kind: 'duplicate', existingTransactionId: id };
  expect((await android('com.kakao.talk', '테스트 대화방', approved)).transactionResult).toMatchObject(duplicate);
  expect((await android('com.android.mms', '문자', '[Web발신]\n' + text)).transactionResult).toMatchObject(duplicate);
  for (const message of ['[Web발신]\n' + text, '[카드알림]\n하나Pay\n' + approved, '[카드알림]\n테스트 대화방\n' + text]) {
    expect(await iphone(message)).toMatchObject({ status: 200, body: { transaction: duplicate } });
  }
  expect(await ledgerRecords(request)).toEqual([expect.objectContaining({
    id, creatorMemberId: actor.memberId, cardDisplay: '하나(4278)', merchant: '예시 백화점',
    amountInWon: 12340, accountingDate: date, localTime: '00:00',
  })]);
  expect(await records(request, 'notification_debug_logs')).toHaveLength(0);
});

test('[PARSE-GYEONGGI-001][IOS-016][ING-SAVE-005][CAN-003][BAL-003] 경기지역화폐 승인 한 건을 두 기기의 앱·문자·카톡이 공유하고 취소 후 재전송에도 잔액을 저장하지 않는다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '경기지역화폐');
  const { rawCredential } = await issueShortcut(request, actor);
  const balances = () => records(request, `households/${actor.householdId}/localCurrencyBalances`);
  const title = '결제 완료 3,500원';
  const wallet = '희망화성지역화폐 총 보유 잔액 96,500원';
  const text = `테스트약국\n${wallet}`;
  const approval = `[카드알림]\n${title}\n${text}`;
  const approvalKey = randomUUID();
  const sentMinute = Math.floor(Date.now() / 60_000);
  const created = await submitShortcut(request, rawCredential, approval, approvalKey);
  const responseMinute = Math.floor(Date.now() / 60_000);
  expect(created).toMatchObject({ status: 200, body: { transaction: { kind: 'created' } } });
  const id = created.body.transaction.transactionId;
  const saved = await ledgerRecords(request);
  expect(saved).toEqual([expect.objectContaining({
    id, creatorMemberId: actor.memberId, cardDisplay: '경기지역화폐', localCurrencyType: 'gyeonggi',
    merchant: '테스트약국', amountInWon: 3500, originChannel: 'ios-shortcut',
  })]);
  expect(await balances()).toEqual([]);

  // 시각이 없는 첫 앱 알림의 서울 수신 분을 다른 경로에도 고정해 분 경계를 넘겨도 같은 거래로 보낸다.
  const { accountingDate, localTime } = saved[0];
  const postedAt = `${accountingDate}T${localTime}:00+09:00`;
  expect(Date.parse(postedAt) / 60_000).toBeGreaterThanOrEqual(sentMinute);
  expect(Date.parse(postedAt) / 60_000).toBeLessThanOrEqual(responseMinute);
  const body = `${title}\n테스트약국\n${accountingDate.slice(5).replace('-', '/')} ${localTime}\n${wallet}`;
  const duplicate = { kind: 'duplicate', existingTransactionId: id };
  for (const message of [`[Web발신]\n${body}`, `[카드알림]\n테스트 대화방\n${body}`]) {
    expect(await submitShortcut(request, rawCredential, message)).toMatchObject({ status: 200, body: { transaction: duplicate } });
  }
  for (const [packageName, notification] of [
    ['gov.gyeonggi.ggcard', { title, text }],
    ['com.android.mms', { title: '문자', text: `[Web발신]\n${body}` }],
    ['com.kakao.talk', { title: '테스트 대화방', text: body }],
  ] as const) {
    const result = await submitRaw(request, actor, {
      contractVersion: 'android-raw-notification.v1', observationId: randomUUID(), packageName,
      notification: { ...notification, postedAt },
    });
    expect(result).toMatchObject({ transactionResult: duplicate });
    expect(result).not.toHaveProperty('balanceResult');
  }
  expect(await ledgerRecords(request)).toEqual(saved);
  const cancellation = '[카드알림]\n결제 취소 3,500원\n테스트약국\n희망화성지역화폐 총 보유 잔액 100,000원';
  const cancelKey = randomUUID();
  const cancelled = await submitShortcut(request, rawCredential, cancellation, cancelKey);
  expect(cancelled).toMatchObject({ status: 200, body: { transaction: { kind: 'cancelled', transactionIds: [id] } } });
  const latest = await balances();
  expect(latest).toEqual([]);
  expect((await submitShortcut(request, rawCredential, cancellation, cancelKey)).body.transaction).toEqual(cancelled.body.transaction);
  expect((await submitShortcut(request, rawCredential, approval, approvalKey)).body.transaction).toEqual(created.body.transaction);
  expect(await ledgerRecords(request)).toHaveLength(0);
  expect(await balances()).toEqual(latest);
  expect(await records(request, 'notification_debug_logs')).toHaveLength(0);
});

test('[PARSE-GYEONGGI-001][IOS-016][IOS-014] 경기지역화폐 행사 금액이 함께 온 단축어 알림은 재전송해도 결제 한 건만 저장한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '경기지역화폐');
  const { rawCredential } = await issueShortcut(request, actor);
  const message = '[카드알림]\n결제 완료 3,500원\n테스트약국\n코리요 그랜드 페스티벌  3,500원\n희망화성지역화폐_민트 총 보유 잔액 96,500원';
  const key = randomUUID();
  const created = await submitShortcut(request, rawCredential, message, key);
  expect(created).toMatchObject({ status: 200, body: { transaction: { kind: 'created' } } });
  expect(await submitShortcut(request, rawCredential, message, key)).toMatchObject({
    status: 200, body: { transaction: created.body.transaction },
  });
  const saved = await ledgerRecords(request);
  expect(saved).toEqual([expect.objectContaining({
    id: created.body.transaction.transactionId, creatorMemberId: actor.memberId, originChannel: 'ios-shortcut',
    cardDisplay: '경기지역화폐', localCurrencyType: 'gyeonggi', merchant: '테스트약국', amountInWon: 3500,
  })]);
  expect(await records(request, 'notification_debug_logs')).toHaveLength(0);
  expect(await records(request, `households/${actor.householdId}/localCurrencyBalances`)).toHaveLength(0);
  const receipts = await records(request, 'shortcutHttpReceipts');
  const outbox = await records(request, 'outboxEvents');
  expect(JSON.stringify([saved, receipts, outbox])).not.toMatch(/\[카드알림\]|코리요 그랜드 페스티벌|총 보유 잔액|96,500원/);
});

test('[PARSE-GYEONGGI-001][IOS-016][ING-009][BAL-005] 단축어는 미등록 카드의 지출을 거절하고 잔액 단독 메시지와 은행 출금은 저장하지 않는다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const { rawCredential } = await issueShortcut(request, actor);
  const balances = () => records(request, `households/${actor.householdId}/localCurrencyBalances`);
  const unregistered = '[카드알림]\n결제 완료 3,500원\n테스트약국\n희망화성지역화폐 총 보유 잔액 96,500원';
  expect(await submitShortcut(request, rawCredential, unregistered)).toMatchObject({
    status: 422, body: { error: { code: 'CARD_NOT_REGISTERED_FOR_ACTOR' } },
  });
  expect(await ledgerRecords(request)).toHaveLength(0);
  expect(await balances()).toEqual([]);
  const balanceOnly = await request.post(shortcutUrl, {
    headers: { authorization: `Bearer ${rawCredential}`, 'idempotency-key': randomUUID() },
    data: { contractVersion: 'shortcut-payment.v1', message: '[카드알림]\n경기지역화폐\n희망화성지역화폐 총 보유 잔액 88,000원' },
  });
  expect(balanceOnly.status()).toBe(204);
  expect(await balanceOnly.text()).toBe('');
  const latest = await balances();
  expect(latest).toEqual([]);
  await registerCard(request, actor, '경기지역화폐');
  for (const prefix of ['[Web발신]', '[카드알림]\n테스트은행']) {
    expect(await submitShortcut(request, rawCredential, `${prefix}\n경기지역화폐\n30,000원 출금\n잔액 812,340원`)).toMatchObject({
      status: 422, body: { error: { code: 'UNSUPPORTED_MESSAGE' } },
    });
  }
  expect(await balances()).toEqual(latest);
  expect(await ledgerRecords(request)).toHaveLength(0);
});

test('[IOS-001][IOS-010][IOS-012][IOS-017][SYS-007] Shortcut HTTP는 인증된 연결 확인에 204로 응답하고 잘못된 요청은 거래 생성 없이 거부한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  const credential = await issueShortcut(request, actor);
  const probe = { contractVersion: 'shortcut-payment.v1', message: '[가계부 연결 확인]' };
  const unauthorized = await request.post(shortcutUrl, { data: probe });
  expect(unauthorized.status()).toBe(401);
  expect(await unauthorized.json()).toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
  const connected = await request.post(shortcutUrl, { data: probe, headers: { authorization: `Bearer ${credential.rawCredential}` } });
  expect(connected.status()).toBe(204);
  expect(await connected.text()).toBe('');
  expect(await shortcutCredential(request, actor)).not.toHaveProperty('cardNotificationStatus');
  expect(await ledgerRecords(request)).toHaveLength(0);
  expect(await records(request, 'notification_debug_logs')).toHaveLength(0);
  expect((await request.get(shortcutUrl)).status()).toBe(405);
  expect((await request.fetch(shortcutUrl, { method: 'OPTIONS' })).status()).toBe(204);
  expect((await request.post(shortcutUrl, { data: 'plain body', headers: { 'content-type': 'text/plain' } })).status()).toBe(415);
  expect((await submitShortcut(request, 'invalid-credential', shortcutMessage())).status).toBeGreaterThanOrEqual(400);
  const forged = await request.post(shortcutUrl, { headers: { authorization: `Bearer ${credential.rawCredential}` },
    data: { contractVersion: 'shortcut-payment.v1', message: shortcutMessage(), householdId: 'forged', owner: 'other' } });
  expect(forged.status()).toBeGreaterThanOrEqual(400);
  const unsupported = await submitShortcut(request, credential.rawCredential, '카드사 없는 10,000원 지출');
  expect(unsupported.status).toBeGreaterThanOrEqual(400);
  expect(await ledgerRecords(request)).toHaveLength(0);
});

test.describe('iPhone 설정', () => {
test.use({ userAgent: iphoneSafari27 });
test('[IOS-013] 최초 발급한 키는 설정에 다시 노출하지 않고 재발급하면 이전 키를 즉시 거절한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor);
  await page.goto('/settings');
  // demo 프로젝트에서는 공용 단축어에 배포용 연결 정보를 복사하거나 키를 교체할 수 없다.
  const issue = page.getByRole('button', { name: '키 발급 및 설치', exact: true });
  const reissue = page.getByRole('button', { name: '재발급', exact: true });
  await expect(issue).toBeDisabled();
  await expect(page.getByText('iOS 27부터 지원합니다.')).toBeVisible();
  await expect(page.getByRole('radio', { name: /단축어/ })).toHaveCount(0);
  await expect(page.getByText(/실제 Firebase 프로젝트에서만/)).toHaveCount(0);

  // 발급 상태는 실제 에뮬레이터 명령으로 변경하고 화면 재진입과 키 교체 효력을 함께 확인한다.
  const { rawCredential: first, credentialId, credentialVersion } = await issueShortcut(request, actor);
  await page.reload();
  await expect(reissue).toBeDisabled();
  await expect(page.getByText('연결 확인 대기')).toHaveCount(0);
  await expect(page.locator('code')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '직접 보기' })).toHaveCount(0);
  expect(await shortcutCredential(request, actor)).not.toHaveProperty('rawCredential');

  const result = await paymentCommand(request, actor, 'shortcut.reissue-credential.v1', {
    currentCredentialId: credentialId, expectedVersion: credentialVersion,
  });
  expect(result).toMatchObject({ kind: 'issued', rawCredential: expect.any(String) });
  const replacement = result.rawCredential;
  expect(replacement).not.toBe(first);
  await page.reload();
  await expect(reissue).toBeDisabled();
  await expect(page.locator('code')).toHaveCount(0);
  await expect(page.getByRole('link', { name: '설치 화면 열기' })).toHaveCount(0);
  expect(await shortcutCredential(request, actor)).toMatchObject({ credentialId: result.credentialId, masked: true });
  expect((await submitShortcut(request, first, shortcutMessage())).status).toBeGreaterThanOrEqual(400);
  expect((await submitShortcut(request, replacement, shortcutMessage())).status).toBe(200);
});
});

test('[IOS-003][IOS-015][CAN-003][CAN-007] Shortcut 승인취소는 공통 lineage를 제거하고 후속 다른 금액의 승인은 새 거래로 보존한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor);
  const credential = await issueShortcut(request, actor);
  expect((await submitShortcut(request, credential.rawCredential, shortcutMessage({ amount: 140000 }))).status).toBe(200);
  const cancelled = await submitShortcut(request, credential.rawCredential, shortcutMessage({ amount: 140000, cancellation: true }));
  expect(cancelled.status).toBe(200);
  expect(cancelled.body.transaction.kind).toBe('cancelled');
  expect((await submitShortcut(request, credential.rawCredential, shortcutMessage({ amount: 78000 }))).status).toBe(200);
  expect((await ledgerRecords(request)).filter(row => row.lifecycleState === 'active').map(row => row.amount)).toEqual([78000]);
});

test('[T-PARSE-004][IOS-015][CAN-003][CAN-007] 삼성 음수 취소 Shortcut은 가승인만 제거하고 실제 주유 승인과 재전송 멱등성을 보존한다', async ({ page, request }) => {
  const actor = await createHouseholdThroughUi(page);
  await registerCard(request, actor, '삼성', '1234');
  const credential = await issueShortcut(request, actor);
  const original = await submitShortcut(request, credential.rawCredential, samsungMessage(100000));
  const actual = await submitShortcut(request, credential.rawCredential, samsungMessage(93200));
  expect(original.status).toBe(200);
  expect(actual.status).toBe(200);
  expect((await ledgerRecords(request)).map(row => row.amount).sort()).toEqual([100000, 93200]);
  const key = 'samsung-fuel-' + randomUUID();
  const cancelled = await submitShortcut(request, credential.rawCredential, samsungMessage(-100000, true), key);
  expect(cancelled.status).toBe(200);
  expect(cancelled.body.transaction.kind).toBe('cancelled');
  const replay = await submitShortcut(request, credential.rawCredential, samsungMessage(-100000, true), key);
  expect(replay.status).toBe(200);
  expect(replay.body.transaction).toEqual(cancelled.body.transaction);
  expect(await ledgerRecords(request)).toEqual([expect.objectContaining({ amount: 93200, lifecycleState: 'active' })]);
  await expect(page.locator('.balance-card-glass').filter({ hasText: '월 지출' })).toContainText('93,200');
});

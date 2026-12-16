import type * as firestore from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { createAndroidProviderParser, createAndroidRawNotificationSubmissionApplication } from "../../../src/contexts/payment-capture/android-payment-ingestion/public";
import { createCaptureSubmissionApplication } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication";
import { createCaptureBranchSubmissionApplication } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/captureBranchSubmissionApplication";
import { createCaptureTransactionGatewayApplication } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/captureTransactionGatewayApplication";
import { FirebaseCaptureLedgerPersistence } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence";
import { FirebaseShortcutCaptureIntakeAdapter, Sha256ShortcutHttpHashAdapter } from "../../../src/adapters/firebase/payment-capture/firebaseShortcutHttpInfrastructure";
import { createShortcutCardMessageParser } from "../../../src/contexts/payment-capture/shortcut-ingestion/public";
import { FirebaseCaptureConfigurationQuery } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureConfigurationQuery";
import type { CaptureConfigurationQueryResult } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/ports/out/captureConfigurationQueryPort";
import { FirebaseCaptureSubmissionReceiptStore, Sha256CapturePayloadFingerprint } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureSubmissionReceiptStore";
import { InMemoryFirestore } from "../../support/in-memory-firestore";
import { categoryCatalogDocument } from "../../support/category-catalog-document";
import { readContractJson } from "../../support/contract-json";
import type { AndroidRawNotificationInput } from "../../../src/contexts/payment-capture/android-payment-ingestion/public";
import { Sha256AndroidRawNotificationHasher } from "../../../src/adapters/crypto/payment-capture/sha256AndroidRawNotificationHasher";
import type { PaymentExchangeRatePort } from "../../../src/contexts/payment-capture/android-payment-ingestion/application/ports/out/paymentExchangeRatePort";

const actor = { principalId: "uid", householdId: "house", actingMemberId: "member", capabilities: ["paymentCapture:submit" as const] };
function setup(exchangeRates?: PaymentExchangeRatePort) {
  const memory = new InMemoryFirestore();
  const database = memory as unknown as firestore.Firestore;
  const balance = vi.fn(async (_actor: unknown, _observation: unknown) => ({ kind: "success" as const, status: "created" as const, balanceId: "balance", balanceVersion: 1 }));
  const configuration = { load: vi.fn(async (_input: { householdId: string; actingMemberId: string }): Promise<CaptureConfigurationQueryResult> => ({ kind: "available" as const, value: {
      cards: [
        { cardId: "l", ownerMemberId: "member", companyLabel: "롯데", lastFour: "7812", lifecycleState: "active" as const },
        { cardId: "t", ownerMemberId: "member", companyLabel: "토스", lifecycleState: "active" as const },
        { cardId: "g", ownerMemberId: "member", companyLabel: "경기지역화폐", lifecycleState: "active" as const },
        { cardId: "d", ownerMemberId: "member", companyLabel: "대전사랑카드", lastFour: "1357", lifecycleState: "active" as const },
        { cardId: "s", ownerMemberId: "member", companyLabel: "세종지역화폐", lifecycleState: "active" as const },
      ], merchantRules: [{ ruleId: "bill", keyword: "도시가스", matchType: "contains" as const, priority: 1, active: true, mapping: { memo: "", categoryId: "fixed" } }], activeCategoryIds: new Set(["etc", "fixed"]), defaultCategoryId: "etc",
    } })) };
  const gateway = createCaptureTransactionGatewayApplication({
    configuration,
    ledger: new FirebaseCaptureLedgerPersistence(database),
  });
  const submissions = createCaptureSubmissionApplication({
    branches: createCaptureBranchSubmissionApplication({ receipts: new FirebaseCaptureSubmissionReceiptStore(database), payloads: new Sha256CapturePayloadFingerprint(), transactions: gateway, balances: { recordBalanceObservation: balance } }),
  });
  const parser = createAndroidProviderParser();
  const raw = createAndroidRawNotificationSubmissionApplication({ parser, submissions, exchangeRates, payloads: new Sha256AndroidRawNotificationHasher(), clock: { now: () => "2026-09-06T00:00:00.000Z" } });
  const shortcutParser = createShortcutCardMessageParser();
  const intake = new FirebaseShortcutCaptureIntakeAdapter(submissions, exchangeRates);
  const shortcut = (message: string, requestedAt: string, commandId: string, actingMemberId = actor.actingMemberId) => {
    const parsed = shortcutParser.parse({ message, receivedAt: requestedAt, zoneId: "Asia/Seoul" });
    if (parsed.kind === "Rejected") throw new Error(parsed.code);
    if (parsed.kind === "Classified") throw new Error("분류 전용 알림은 결제 접수에 전달할 수 없습니다.");
    return intake.submit({
      commandId, credentialId: "test-credential", payloadHash: new Sha256ShortcutHttpHashAdapter().hash(message), requestedAt, parsed,
      actor: { principalUid: actor.principalId, householdId: actor.householdId, actingMemberId, capabilities: ["paymentCapture:submit"] },
    });
  };
  return { memory, balance, configuration, parser, shortcut, submit: (notification: AndroidRawNotificationInput["notification"], packageName = "com.samsung.android.messaging", observationId = "observation.flow") => raw.submit({ actor, input: { contractVersion: "android-raw-notification.v1", observationId, packageName, notification } }) };
}

describe("raw parser부터 실제 Capture receipt와 Firebase Ledger까지", () => {
  it("[PARSE-LOTTE-001][IOS-016] 해외 승인 원금과 최초 환산액을 문자·단축어 재수신에도 유지한다", async () => {
    const getRateInWon = vi.fn<PaymentExchangeRatePort["getRateInWon"]>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ rateInWon: 1350, rateDate: "2026-09-04", provider: "frankfurter-ecb" })
      .mockResolvedValue({ rateInWon: 1390, rateDate: "2026-09-04", provider: "frankfurter-ecb" });
    const subject = setup({ getRateInWon });
    const postedAt = "2026-09-06T14:03:08+09:00";
    const body = "[Web발신]\nTEST.SHOP\nUSD 11.13 해외승인\n김*은 롯데7*1*\n일시불 09/06 14:03\n누적920,400원";
    const shortcut = () => subject.shortcut("[카드알림]\n롯데카드\n" + body, postedAt, "ios.lotte.usd");
    const ledger = () => subject.memory.documentsInCollection("households/house/ledgerTransactions");
    expect(await shortcut()).toEqual({ kind: "retryable-failure" });
    expect(ledger()).toHaveLength(0);
    expect(await shortcut()).toMatchObject({ kind: "created" });
    expect(getRateInWon).toHaveBeenCalledWith("USD", "2026-09-06");
    expect(await subject.submit({ title: "롯데카드", text: body, postedAt })).toMatchObject({
      value: { transactionResult: { kind: "duplicate" } },
    });
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0].value).toMatchObject({
      amountInWon: 15026, merchant: "TEST.SHOP", accountingDate: "2026-09-06",
      foreignPayment: { currency: "USD", amount: 11.13, rateInWon: 1350, rateDate: "2026-09-04" },
    });
  });

  it.each([
    "<테스트은행>123-**-456 경기지역화폐　출금30,000 잔액812,340원",
    "[테스트은행]\n입금 30,000원\n온통대전\n잔액812,340원",
    "경기지역화폐 출금30,000 잔액812,340원",
    "경기지역화폐\n출금 30,000원\n잔액812,340원",
    "경기지역화폐\n30,000원 출금\n잔액812,340원",
    "온통대전\n이체 30,000원\n잔액812,340원",
    "[테스트은행]\n받는 분 경기지역화폐\n이체 30,000원\n잔액812,340원",
  ])("[ING-007][T-ING-BAL-001] 은행 입출금 문자의 거래 상대가 지역화폐여도 잔액과 지출을 쓰지 않는다 (%s)", async text => {
    const subject = setup();
    for (const packageName of ["com.samsung.android.messaging", "com.kakao.talk"]) {
      const result = await subject.submit({ title: "테스트은행", text: "[Web발신]\n" + text, postedAt: "2026-09-06T09:10:00+09:00" }, packageName);
      expect(result).toEqual({ kind: "success", value: { observationId: "observation.flow", completion: "terminal" } });
    }
    expect(subject.balance).not.toHaveBeenCalled();
    expect(subject.memory.documentsInCollection("households/house/ledgerTransactions")).toHaveLength(0);
  });

  const yen = (amount = 16_248, cancel = false) => ({ postedAt: cancel ? '2026-10-31T10:34:38+09:00' : '2026-10-30T10:34:38+09:00',
    title: '토스뱅크', text: `${amount.toLocaleString('en-US')} JPY 결제${cancel ? ' 취소' : ''}\n토스뱅크 체크카드 | Ralph Lauren\n잔액 92,752 JPY` });

  it('[PARSE-TOSS-001] 엔화 원금과 환율 근거를 보존하며 환율 변경 후 재전송·중복·취소는 원금으로 판정한다', async () => {
    const getRateInWon = vi.fn(async () => ({ rateInWon: 8.5, rateDate: '2026-10-30', provider: 'frankfurter-ecb' as const }));
    const subject = setup({ getRateInWon });
    const approved = await subject.submit(yen(), 'viva.republica.toss', 'observation.yen.approval');
    expect(approved).toMatchObject({ kind:'success', value:{ transactionResult:{kind:'created',quickEditSnapshot:{amountInWon:138_108}} } });
    const before = subject.memory.documentsInCollection('households/house/ledgerTransactions');
    expect(before).toHaveLength(1);
    expect(before[0].value).toMatchObject({amountInWon:138_108, amount:138_108, foreignPayment:{currency:'JPY',amount:16_248,rateInWon:8.5,rateDate:'2026-10-30',provider:'frankfurter-ecb'}});
    expect(getRateInWon).toHaveBeenCalledWith('JPY', '2026-10-30');
    expect(subject.balance).not.toHaveBeenCalled();
    getRateInWon.mockResolvedValue({rateInWon:9,rateDate:'2026-10-30',provider:'frankfurter-ecb'});
    expect(await subject.submit(yen(), 'viva.republica.toss', 'observation.yen.approval')).toEqual(approved);
    expect(await subject.submit(yen(), 'viva.republica.toss', 'observation.yen.duplicate')).toMatchObject({value:{transactionResult:{kind:'duplicate'}}});
    expect(subject.memory.documentsInCollection('households/house/ledgerTransactions')).toEqual(before);
    expect(await subject.submit(yen(16_247,true), 'viva.republica.toss', 'observation.yen.partial')).toMatchObject({value:{transactionResult:{kind:'notFound'}}});
    expect(subject.memory.documentsInCollection('households/house/ledgerTransactions')).toEqual(before);
    const cancelled = await subject.submit(yen(16_248,true), 'viva.republica.toss', 'observation.yen.cancel');
    expect(cancelled).toMatchObject({value:{transactionResult:{kind:'cancelled'}}});
    expect(subject.memory.documentsInCollection('households/house/ledgerTransactions')).toHaveLength(0);
    expect(await subject.submit(yen(16_248,true), 'viva.republica.toss', 'observation.yen.cancel')).toEqual(cancelled);
  });

  it("[PARSE-TOSS-001][IOS-006] 단축어는 미래 환율을 거절하고 앱과 같은 엔화 원금으로 중복과 취소를 판정한다", async () => {
    const getRateInWon = vi.fn<PaymentExchangeRatePort["getRateInWon"]>()
      .mockResolvedValueOnce({ rateInWon: 9, rateDate: "2026-10-31", provider: "frankfurter-ecb" })
      .mockResolvedValueOnce({ rateInWon: 8.5, rateDate: "2026-10-30", provider: "frankfurter-ecb" })
      .mockResolvedValue({ rateInWon: 9, rateDate: "2026-10-30", provider: "frankfurter-ecb" });
    const subject = setup({ getRateInWon });
    const shortcut = (id: string, notification = yen()) =>
      subject.shortcut(`[카드알림]\n${notification.title}\n${notification.text}`, notification.postedAt, id);
    expect(await shortcut("ios.yen")).toEqual({ kind: "retryable-failure" });
    const ledger = () => subject.memory.documentsInCollection("households/house/ledgerTransactions");
    expect(ledger()).toHaveLength(0);
    const created = await shortcut("ios.yen");
    expect(created).toMatchObject({ kind: "created" });
    expect(await shortcut("ios.yen")).toEqual(created);
    expect(await subject.submit(yen(), "viva.republica.toss")).toMatchObject({ value: { transactionResult: { kind: "duplicate" } } });
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0].value).toMatchObject({ amountInWon: 138_108, foreignPayment: { currency: "JPY", amount: 16_248, rateInWon: 8.5 } });
    expect(await shortcut("ios.yen.cancel", yen(16_248, true))).toMatchObject({ kind: "cancelled" });
    expect(ledger()).toHaveLength(0);
  });

  it('[PARSE-TOSS-001] 환율 장애 시 원화로 오등록하거나 terminal 처리하지 않고 같은 원문을 재시도한다', async () => {
    const getRateInWon = vi.fn<PaymentExchangeRatePort['getRateInWon']>().mockResolvedValue(undefined);
    const subject = setup({getRateInWon});
    expect(await subject.submit(yen(),'viva.republica.toss')).toMatchObject({value:{completion:'partial-retryable',transactionResult:{kind:'retryableFailure',code:'EXCHANGE_RATE_UNAVAILABLE'}}});
    expect(subject.memory.documentsInCollection('households/house/ledgerTransactions')).toHaveLength(0);
    getRateInWon.mockResolvedValue({rateInWon:8.5,rateDate:'2026-10-30',provider:'frankfurter-ecb'});
    expect(await subject.submit(yen(),'viva.republica.toss')).toMatchObject({value:{completion:'terminal',transactionResult:{kind:'created'}}});
  });

  it('[PARSE-TOSS-001] 엔화 잔액·잘못된 금액·다른 통화를 결제액으로 사용하지 않는다', async () => {
    const getRateInWon = vi.fn<PaymentExchangeRatePort['getRateInWon']>();
    const subject = setup({getRateInWon});
    for (const text of ['잔액 92,752 JPY\n토스뱅크 체크카드 | 매장', '0 JPY 결제\n토스뱅크 체크카드 | 매장', '1,23 JPY 결제\n토스뱅크 체크카드 | 매장', '100 USD 결제\n토스뱅크 체크카드 | 매장']) {
      await subject.submit({...yen(),text},'viva.republica.toss');
    }
    expect(getRateInWon).not.toHaveBeenCalled();
    expect(subject.memory.documentsInCollection('households/house/ledgerTransactions')).toHaveLength(0);
  });
  const toss = (amount: number, cancel = false, cashback = 500): AndroidRawNotificationInput["notification"] => ({
    postedAt: cancel ? "2026-09-06T13:10:00+09:00" : "2026-09-05T13:10:00+09:00",
    title: "토스",
    textLines: ["토스뱅크 체크카드 | 테스트 가맹점", `${amount.toLocaleString("en-US")}원 결제${cancel ? " 취소" : ""}`, `${cashback}원 캐시백`],
  });

  it("[PARSE-TOSS-001][CAN-003][T-CAN-002] 캐시백을 차감하지 않은 결제금액을 저장하고 총액 취소만 연결하며 재전송은 반복 삭제하지 않는다", async () => {
    const subject = setup();
    const approved = await subject.submit(toss(10_000), "viva.republica.toss", "observation.toss.approval");
    expect(approved).toMatchObject({ kind: "success", value: { transactionResult: { kind: "created", quickEditSnapshot: { amountInWon: 10_000 } } } });
    const records = subject.memory.documentsInCollection("households/house/captureRecords");
    expect(records).toHaveLength(1);
    expect(records[0].value).toMatchObject({ amountInWon: 10_000, approvalAmountInWon: 10_000 });
    const ledgerBefore = subject.memory.documentsInCollection("households/house/ledgerTransactions");
    expect(ledgerBefore[0].value).toMatchObject({ amountInWon: 10_000, amount: 10_000 });
    expect(subject.memory.documentsInCollection("expenses")).toHaveLength(0);
    expect(await subject.submit(toss(10_000), "viva.republica.toss", "observation.toss.approval")).toEqual(approved);

    expect(await subject.submit(toss(9_500, true), "viva.republica.toss", "observation.toss.wrong-cancel")).toMatchObject({ kind: "success", value: { transactionResult: { kind: "notFound" } } });
    expect(subject.memory.documentsInCollection("households/house/ledgerTransactions")).toEqual(ledgerBefore);
    const cancelled = await subject.submit(toss(10_000, true), "viva.republica.toss", "observation.toss.cancel");
    expect(cancelled).toMatchObject({ kind: "success", value: { transactionResult: { kind: "cancelled", transactionIds: [records[0].value.transactionId] } } });
    expect(subject.memory.documentsInCollection("households/house/ledgerTransactions")).toHaveLength(0);
    expect(subject.memory.documentsInCollection("expenses")).toHaveLength(0);
    expect(subject.memory.documentsInCollection("households/house/captureRecords")[0].value).not.toHaveProperty("approvalAmountInWon");
    const outboxBefore = subject.memory.documentsInCollection("outboxEvents");
    expect(await subject.submit(toss(10_000, true), "viva.republica.toss", "observation.toss.cancel")).toEqual(cancelled);
    expect(subject.memory.documentsInCollection("outboxEvents")).toEqual(outboxBefore);
  });

  it("[PARSE-TOSS-001][ING-008] 금액 계산에서 무시한 캐시백도 같은 관찰 ID의 원문이 바뀌면 거부한다", async () => {
    const subject = setup();
    const original = await subject.submit(toss(10_000), "viva.republica.toss");
    // 캐시백만 바뀌어도 원문 identity는 다릅니다.
    expect(await subject.submit(toss(10_000, false, 1_500), "viva.republica.toss")).toMatchObject({ kind: "conflict", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" });
    expect(await subject.submit(toss(10_000), "viva.republica.toss")).toEqual(original);
    expect(subject.memory.documentsInCollection("households/house/ledgerTransactions")).toHaveLength(1);
  });

  it.each([1_000, 1_500])("[PARSE-TOSS-001] 캐시백 %s원이 결제금액 이상이어도 결제금액을 기록한다", async (cashback) => {
    const subject = setup();
    expect(await subject.submit(toss(1_000, false, cashback), "viva.republica.toss"))
      .toMatchObject({ kind: "success", value: { transactionResult: { kind: "created", quickEditSnapshot: { amountInWon: 1_000 } } } });
    expect(subject.memory.documentsInCollection("households/house/ledgerTransactions")[0].value.amountInWon).toBe(1_000);
  });

  it("[PARSE-TOSS-001][ING-008][CAN-003] 배포 전 차감된 승인의 재전송은 최초 결과를 보존하고 총액으로 취소한다", async () => {
    const subject = setup();
    const parse = subject.parser.parse.bind(subject.parser);
    // 배포 전 파서 출력만 재현하고 receipt·원장 저장과 재전송은 실제 경로를 사용합니다.
    vi.spyOn(subject.parser, "parse").mockImplementationOnce(input => {
      const result = parse(input);
      if (result.kind !== "Parsed" || !result.payment) throw new Error("Toss approval required");
      return { ...result, payment: { ...result.payment, amountInWon: 9_500 } };
    });
    const first = await subject.submit(toss(10_000), "viva.republica.toss");
    expect(first).toMatchObject({ kind: "success", value: { transactionResult: { kind: "created", quickEditSnapshot: { amountInWon: 9_500 } } } });
    const before = subject.memory.documentsInCollection("households/house/ledgerTransactions");
    expect(await subject.submit(toss(10_000), "viva.republica.toss")).toEqual(first);
    expect(subject.memory.documentsInCollection("households/house/ledgerTransactions")).toEqual(before);
    expect(await subject.submit(toss(10_000, true), "viva.republica.toss", "observation.old-toss.cancel"))
      .toMatchObject({ kind: "success", value: { transactionResult: { kind: "cancelled" } } });
    expect(subject.memory.documentsInCollection("households/house/ledgerTransactions")).toHaveLength(0);
  });

  const fixture = readContractJson<{ cases: { caseId: string; raw: AndroidRawNotificationInput["notification"] }[] }>("fixtures/payment-capture/android-provider-parser-golden.v1.json");
  it.each([
    ["gyeonggi", "결제 완료 3,500원\n테스트약국\n희망화성지역화폐 총 보유 잔액 96,500원", 3500, 96500],
    ["daejeon", "온통대전 체크카드(1357) 승인 6,000원 07/19 18:30 테스트서점 잔액 44,000원", 6000, 44000],
    ["sejong", "결제 완료 8,000원\n테스트식당\n여민전 총 보유 잔액 32,000원", 8000, 32000],
  ] as const)("[ING-009][T-ING-BAL-001] %s 문자와 카톡에서 거래를 한 번만 만들고 잔액은 알림별로 한 번씩 반영한다", async (currency, text, amount, balance) => {
    const subject = setup();
    const notification = { postedAt: "2026-07-19T18:30:20+09:00", title: "알림", text };
    const sms = await subject.submit(notification, "com.android.mms", "observation.sms");
    expect(sms).toMatchObject({ kind: "success", value: { transactionResult: { kind: "created" }, balanceResult: { kind: "recorded" } } });
    const kakao = await subject.submit(notification, "com.kakao.talk", "observation.kakao");
    expect(kakao).toMatchObject({ kind: "success", value: { transactionResult: { kind: "duplicate" }, balanceResult: { kind: "recorded" } } });
    expect(await subject.submit(notification, "com.kakao.talk", "observation.kakao")).toEqual(kakao);
    const ledger = subject.memory.documentsInCollection("households/house/ledgerTransactions");
    expect(ledger).toHaveLength(1);
    expect(ledger[0].value).toMatchObject({ amountInWon: amount, localCurrencyType: currency });
    expect(subject.balance).toHaveBeenCalledTimes(2);
    for (const [scope, observation] of subject.balance.mock.calls) {
      expect(scope).toMatchObject({ householdId: "house" });
      expect(observation).toMatchObject({ localCurrencyType: currency, balanceInWon: balance });
    }
  });

  it("[IOS-006][ING-SAVE-005][BAL-005] 단축어와 앱에서 같은 분의 결제는 중복이며 다른 회원의 카드는 등록에 쓰지 않는다", async () => {
    const subject = setup();
    const title = "결제 완료 3,500원";
    const text = (balance: string) => `테스트약국\n희망화성지역화폐 총 보유 잔액 ${balance}원`;
    const first = await subject.submit({ title, text: text("96,500"), postedAt: "2026-09-06T12:00:23+09:00" }, "gov.gyeonggi.ggcard");
    expect(first).toMatchObject({ value: { transactionResult: { kind: "created" } } });
    const message = (balance: string) => `[카드알림]\n경기지역화폐\n${title}\n${text(balance)}`;
    expect(await subject.shortcut(message("96,500"), "2026-09-06T12:00:25+09:00", "ios.same")).toMatchObject({ kind: "duplicate" });
    expect(await subject.shortcut(message("93,000"), "2026-09-06T12:01:25+09:00", "ios.next")).toMatchObject({ kind: "created" });
    expect(await subject.shortcut(message("89,500"), "2026-09-06T12:02:25+09:00", "ios.other", "other")).toMatchObject({
      kind: "rejected", code: "CARD_NOT_REGISTERED_FOR_ACTOR",
    });
    expect(subject.memory.documentsInCollection("households/house/ledgerTransactions")).toHaveLength(2);
    expect(subject.balance).toHaveBeenLastCalledWith(expect.objectContaining({ householdId: "house" }),
      expect.objectContaining({ observationId: "ios.other:balance", localCurrencyType: "gyeonggi", balanceInWon: 89500 }));
  });

  it("[ING-008] Ledger commit 응답 유실 뒤 카드 퇴역과 규칙 변경에도 최초 결과와 QuickEdit snapshot을 재생한다", async () => {
    const subject = setup();
    const cardPath = "households/house/registeredCards/g";
    const rulePath = "households/house/merchantRules/g";
    subject.memory.seed(cardPath, { ownerMemberId: "member", companyLabel: "경기지역화폐", lifecycleState: "active" });
    subject.memory.seed(rulePath, { keyword: "카페", matchType: "contains", priority: 1, active: true, mapping: { merchant: "최초 표시명", categoryId: "etc" } });
    subject.memory.seed("households/house/categoryCatalog/current", categoryCatalogDocument("house", [{ categoryId: "etc" }], { defaultCategoryId: "etc" }));
    const query = new FirebaseCaptureConfigurationQuery(subject.memory as unknown as firestore.Firestore);
    subject.configuration.load.mockImplementation(input => query.load(input));
    const notification = fixture.cases.find((item) => item.caseId === "gyeonggi-payment-and-balance")!.raw;
    const first = await subject.submit(notification);
    expect(first).toMatchObject({ kind: "success", value: { completion: "terminal", transactionResult: { kind: "created", quickEditSnapshot: expect.any(Object) } } });
    const callsBeforeLoss = subject.configuration.load.mock.calls.length;
    subject.memory.seed(cardPath, { ownerMemberId: "member", companyLabel: "경기지역화폐", lifecycleState: "retired" });
    subject.memory.seed(rulePath, { keyword: "카페", matchType: "contains", priority: 1, active: true, mapping: { merchant: "변경된 표시명", categoryId: "etc" } });
    const documentsBefore = subject.memory.documentsInCollection("households/house/ledgerTransactions");
    // The Android caller did not receive first; it resends the same journal input.
    expect(await subject.submit(notification)).toEqual(first);
    expect(subject.configuration.load).toHaveBeenCalledTimes(callsBeforeLoss);
    expect(subject.memory.documentsInCollection("households/house/ledgerTransactions")).toEqual(documentsBefore);
    expect(subject.balance).toHaveBeenCalledTimes(1);
    expect(subject.memory.documentsInCollection("outboxEvents")).toHaveLength(1);
  });
  it.each(["gyeonggi-payment-and-balance", "daejeon-detail-payment-and-balance"])("[ING-006][ING-009][T-ING-BAL-001] SMS %s는 거래와 잔액을 각각 저장하며 재전달이 side effect를 반복하지 않는다", async (caseId) => {
    const subject = setup();
    const notification = fixture.cases.find((item) => item.caseId === caseId)!.raw;
    const first = await subject.submit(notification);
    expect(first).toMatchObject({ kind: "success", value: { completion: "terminal", transactionResult: { kind: "created" }, balanceResult: { kind: "recorded" } } });
    expect(await subject.submit(notification)).toEqual(first);
    expect(subject.memory.documentsInCollection("households/house/ledgerTransactions")).toHaveLength(1);
    expect(subject.balance).toHaveBeenCalledTimes(1);
    expect(subject.balance.mock.calls[0][1]).toMatchObject({ balanceInWon: caseId.startsWith("gyeonggi") ? 83000 : 44000 });
  });
  it.each([true, false])("[PARSE-CITYGAS-001][MER-003][T-CITYGAS-001] 청구 제목 %s는 빈 mapping을 지나 최종 memo로 보존된다", async (hasTitle) => {
    const subject = setup();
    const result = await subject.submit({ postedAt: "2026-04-02T08:30:00+09:00", title: hasTitle ? "[2026년 3월 도시가스요금 청구서]" : "도시가스", bigText: "도시가스요금 청구서\n납부하실 총 금액은 48,210원\n납부마감일은 2026년 4월 15일" }, "com.kakao.talk");
    const memo = hasTitle ? "2026년 3월 도시가스요금 청구서" : "";
    expect(result).toMatchObject({ kind: "success", value: { transactionResult: { kind: "created", quickEditSnapshot: { memo, categoryId: "fixed" } } } });
    expect(subject.memory.documentsInCollection("households/house/ledgerTransactions")[0].value).toMatchObject({ memo, accountingDate: "2026-04-15" });
  });
});

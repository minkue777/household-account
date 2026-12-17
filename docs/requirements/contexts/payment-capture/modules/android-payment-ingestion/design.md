# Android 결제 알림 수집 모듈 상세 설계

토스 JPY 원문은 parser에서 통화·원금·수신 날짜를 반환하고 raw submission이 고정된 외부 환율 Port를 호출해 원화 내부 Capture 입력으로 변환한다. 외부 I/O는 Firestore transaction 밖에서 실행한다. 신뢰된 서버 메타데이터만 내부 command에 전달하며 공개 raw 입력은 그대로 유지한다. [엔화 처리 계약](../../../../../operations/toss-yen-payment-2026-11-02.md)에 환율 실패·원금 비교·저장 검증을 정의한다.

2026-10-05: Capture receipt의 transaction/balance 결과는 분기 상태 전이 때 전체 필드로 교체합니다. 재귀 병합으로 이전 retryable code가 terminal 성공에 남아서는 안 되며, 최초 terminal 결과·동시성·TTL 보존은 실제 Firestore 검사로 확인합니다.

> 설계 대상: [`ING-*`, `PARSE-*`, `ING-SAVE-*`, `CAN-*` 요구사항](requirements.md#5-요구사항) 38개  
> 상위 Context: [Payment Capture](../../requirements.md)  
> 공통 형식: [모듈 상세 설계 규약](../../../../governance/module-design-standard.md)  
> 종단 흐름: [Android 승인](../../../../system/flows.md#3-android-승인-알림), [Android 취소](../../../../system/flows.md#4-android-취소-알림)  
> 목표 아키텍처: [목표 Clean Architecture 설계](../../../../../architecture/target-clean-architecture.md#82-androidshortcut-결제-승인)

## 1. 설계 목적과 추적성

이 설계는 Android OS 알림을 잃지 않고 해석하되, 서버만 카드·가맹점 설정, 영속 중복, 거래 생성·취소를 최종 판정하도록 경계를 고정합니다. 기능 모듈 하나가 두 런타임에 걸쳐 있으므로 다음 두 부분을 명시적으로 분리합니다.

```text
Android Edge
  OS 알림 → package allowlist / 다목적 앱 admission
  → KakaoTalk MessagingStyle 현재 메시지별 분리 / 과거 메시지 제외
  → AndroidRawNotification.v1 → Keystore 암호화 write-ahead journal
  → Functions direct submit
  → 실패·partial-retryable만 journal 유지 / WorkManager

Functions Raw Inbound + Payment Intake
  ActorContext → 서버 Source Registry → 공급자 parser → 내부 CaptureEnvelope.v1
  → receipt → Configuration → fingerprint/cancellation Policy
  → Ledger/Local Currency 공개 Port → typed Capture result + quickEditSnapshot
```

목표 운영 경로에서 Functions가 Android 금융 알림 원문을 해석하는 단일 parser 정본입니다. Android에는 공급자별 정규식이나 parser ID/version을 두지 않고 OS 알림 접근, 등록 package allowlist, 개인정보 최소화를 위한 admission과 오프라인 전달만 남깁니다. Functions는 파싱한 원문의 해시와 최소 provenance만 내부 `CaptureEnvelope.v1`에 전달합니다. 파싱에 실패한 원문은 §9.2의 별도 진단 경로에서만 저장할 수 있습니다. Android는 Payment Configuration, Ledger, Local Currency 저장소를 직접 읽거나 쓰지 않습니다. 이 책임 분리가 [DEC-066](../../../../governance/decisions.md#dec-066)의 목표 SSOT입니다.

11절은 이 모듈이 소유한 38개 요구사항 ID를 모두 포함하며 Canonical `T-*`에 연결합니다.

## 2. 모듈 경계와 책임

### 2.1 Android Edge 책임

- Android 알림 필드에서 결정적인 `AndroidRawNotification.v1`을 만듭니다.
- 등록된 금융 앱은 제목·본문 중 하나라도 있으면 원문을 전송합니다. 토스 걸음 수 알림은 서버에서 제외합니다. 미등록 앱과 인증번호·비밀번호·보안 코드·OTP 등 민감한 문구가 있는 알림은 전송하지 않습니다.
- 문자와 카카오톡은 본문에 `1,200원`이나 `1200 원`처럼 정수 금액 뒤에 공백이 없거나 한 칸인 원화 표기가 있어야 합니다. 제목은 금액 판단에 쓰지 않습니다. 광고·개인 대화도 이 조건을 충족하면 전송되므로 서버가 거래와 진단 저장 대상을 구분합니다.
- 카카오톡 `MessagingStyle`은 현재 메시지를 각각 독립 raw 후보로 분리하고 과거 메시지는 제외합니다. 이 분리는 채팅 transport 경계만 다루며 거래 필드를 해석하지 않습니다.
- admission은 거래 필드를 해석하거나 parser를 선택하지 않습니다.
- 프로세스 수명 30초 중복 cache를 소유하되 이를 영속 거래 중복으로 사용하지 않습니다.
- 안정 observation ID와 원문 envelope를 원격 호출 직전 암호화 journal에 먼저 기록하고 정상 경로를 즉시 제출합니다. 정상 terminal은 Worker 없이 journal을 제거하며, 네트워크·일시 서버 실패와 부분 retryable만 entry를 남겨 재전송합니다.
- 새 거래의 서버 확정 응답에 포함된 최소 `quickEditSnapshot`을 암호화 표시 FIFO로 전달해 QuickEdit 앞의 중복 Query를 제거합니다.
- 확정 서버 결과가 온 뒤에만 Queue 확정과 QuickEdit 후속 효과를 실행합니다.
- [DEC-002](../../../../governance/decisions.md#dec-002)의 원문 수집을 제거 가능한 `DiagnosticSink` 뒤에 둡니다.

### 2.2 Functions Payment Intake 책임

- 인증 자격을 서버 `ActorContext`로 바꾸고 가구 범위와 [DEC-005](../../../../governance/decisions.md#dec-005) source Policy를 검증합니다.
- 서버 Source Registry의 package 정확 일치로 source·parser를 선택하고 TypeScript parser로 승인·취소·잔액 후보를 만듭니다. `com.kakao.talk`은 `sourceType=kakao-talk-financial-message`, `parserId=kakao-talk-financial-message-parser`인 단일 복합 금융 source 하나로만 선택합니다. 클라이언트 source/parser 주장은 받지 않습니다.
- 파싱한 원문에서 결정적인 hash를 만들고 원문을 제외한 내부 `CaptureEnvelope.v1`으로 정규화합니다.
- `CaptureSubmissionReceipt`로 transport 멱등성과 payload 충돌을 판정하고 거래·잔액 branch의 stage와 typed result를 독립 보존합니다.
- Payment Configuration의 공개 Port로 카드·가맹점 mapping을 한 번만 판정합니다.
- [DEC-003](../../../../governance/decisions.md#dec-003)의 versioned fingerprint를 한 번만 계산합니다.
- Ledger의 공개 Port로 거래 생성, 후보 조회, 원자 취소를 요청합니다.
- 지역화폐 잔액 관찰을 거래 결과와 분리해 Local Currency Port로 보냅니다. balance-only와 거래 거부+잔액 성공을 정상 조합으로 지원합니다.
- 취소 candidate facts에 `CancellationMatchPolicy`를 적용해 금액·정규 가맹점·카드 완전 일치 후보만 남기고, 없으면 원장 변경 없이 `NotFound`로 종료합니다.

### 2.3 소유하지 않는 책임

- Ledger가 Transaction, fingerprint claim, 분할 그룹 취소의 Canonical Writer입니다.
- Payment Configuration이 카드와 가맹점 Policy를 소유합니다.
- Local Currency가 잔액 Aggregate를 소유합니다.
- Android Host가 알림 접근·오버레이 권한과 QuickEdit UI를 소유합니다.
- Notifications가 [DEC-013](../../../../governance/decisions.md#dec-013)의 채널별 수신 대상과 FCM 전달을 소유합니다. Intake는 creator를 `ActorContext.actingMemberId`에서 필수로 도출하고 업무 source 및 `originChannel=android-notification`과 함께 Ledger에 전달할 뿐 수신자를 선택하지 않습니다.

## 3. 공개 계약

공통 envelope, `ActorContext`, Result union은 [상세 설계 규약](../../../../governance/module-design-standard.md#3-공통-application-계약)을 참조하며 여기서 복제하지 않습니다.

### 3.1 Android→Functions 원문 계약

```kotlin
data class RawNotificationEnvelopeV1(
    val contractVersion: String = "android-raw-notification.v1",
    val observationId: String,
    val packageName: String,
    val notification: RawNotificationContentV1,
)
```

wire에는 `householdId`, `createdBy`, `sourceType`, `parserId`, `paymentKind`, 금액·가맹점·카드·잔액 후보가 없습니다. Android factory가 제목 → text lines → bigText → text 순으로 parser 우선 입력을 보존하면서 총 65,536자로 제한하고, callable Adapter도 같은 strict schema·개별 길이·총 길이 제한을 다시 검증한 뒤 인증 Membership으로 Actor를 만듭니다. Functions envelope builder가 `textLines.join("\n")` → `bigText` → `text` 순으로 본문을 선택하고 제목을 첫 줄에 둡니다. 모두 비면 `Ignored(EMPTY_NOTIFICATION)`으로 terminal 종료합니다. 카카오톡이 표준 `MessagingStyle`을 제공하면 Android Adapter는 `messages`의 현재 항목마다 별도 envelope와 observation ID를 만들고 `historicMessages`는 복사하지 않습니다. 구조화 메시지가 없으면 현재 `text`를 누적 `bigText`·`textLines`보다 우선하고, `[보낸이] [오전|오후 h:mm]` 경계가 있는 대화 본문은 메시지별 후보로 나눕니다. 따라서 여러 승인이 한 OS 알림에 함께 표시돼도 기존 단일 payment wire를 확장하지 않고 메시지별 Queue·멱등·QuickEdit 수명을 유지합니다.

경기지역화폐의 독립 행 `결제 취소 N원`은 양의 정수 취소 observation으로 생성하고 잔액은 별도 분기로 유지합니다. 취소 신청·실패·손상 금액은 본문의 원 결제 금액을 승인으로 재해석하지 않습니다. 원 승인 완전 일치·유일 계보·재전송 멱등성은 기존 취소 정책을 사용합니다. [2026-10-01 설계·복구·검증](../../../../../operations/gyeonggi-cancellation-2026-10-01.md)을 참조합니다.

삼성 취소의 `-100,000원`은 취소 헤더를 먼저 확인한 뒤 단일 음수 부호를 제거하고 양의 정수 원금으로 검증합니다. 승인 헤더의 음수·0·상한 초과·잘못된 부호는 제외하며 누적액으로 대체하지 않습니다. SMS·카카오톡도 같은 삼성 parser를 재사용합니다. 공개 envelope와 fingerprint, 기존 원승인 완전 일치 취소 정책은 유지합니다. [2026-09-23 상세 변경·검증](../../../../../operations/samsung-negative-cancellation-2026-09-23.md)을 참조합니다.

### 3.2 서버 내부 `CaptureEnvelope.v1`

```ts
interface CaptureEnvelopeV1 {
  contractVersion: 'capture-envelope.v1';
  observationId: string;
  originChannel: 'android-notification' | 'ios-shortcut';
  sourceEvidence:
    | {
        kind: 'android-registered-package';
        sourceType: string;
        packageName: string;
        registryVersion: string;
      }
    | {
        kind: 'ios-shortcut-credential';
        sourceType: 'ios-shortcut';
        credentialIdHash: string;
      };
  observedAt: string;
  parser: { parserId: string; parserVersion: string };
  rawPayloadHash: string;
  paymentObservation?: {
    branchId: string;
    observationType: 'approval' | 'cancellation';
    amountInWon: number;
    occurredLocalDate?: string;
    occurredLocalTime?: string;
    zoneId: 'Asia/Seoul';
    merchantEvidence: { rawCandidate: string };
    cardEvidence?: { companyLabel: string; maskedToken?: string };
    localCurrencyType?: string;
    dueDate?: string;
  };
  balanceObservation?: {
    branchId: string;
    currencyType: string;
    balanceInWon: number;
    observedAt: string;
  };
}
```

거래·잔액 branch 중 하나 이상이 있어야 합니다. Functions가 `observationId`로 결정적인 `branchId`를 만들고 retry에서 바꾸지 않습니다. 지역화폐 parser가 payment branch의 유형을 검증한 경우에만 `localCurrencyType`을 전달합니다. `rawCandidate`는 서버 parser가 추출한 가맹점 후보이지 전체 알림 원문이 아닙니다. 제목, 전체 본문, `textLines`는 내부 DTO 이후 receipt, Ledger, Domain Event, Outbox, 일반 로그에 포함하지 않습니다. `rawPayloadHash`는 Functions가 strict raw DTO의 canonical JSON으로 계산합니다.

### 3.3 공개 Input Port

토스 승인 parser의 `approvalAmountInWon`은 공개 envelope 밖의 서버 내부 `CaptureSubmissionCommand` → branch context → 승인 저장 Port로 전달합니다. [DEC-076](../../../../governance/decisions.md#dec-076)에 따라 신규 토스 승인은 캐시백을 해석·차감하지 않고 `captureRecords.amountInWon`, `approvalAmountInWon`, 원장·QuickEdit에 결제금액을 사용합니다. 과거 순액 기록의 총액 증거와 취소 호환은 유지하며 기존 거래를 다시 계산하지 않습니다. 기존 wire와 중복 fingerprint를 유지하며 원문 hash에 결박된 이 파생 필드는 기존 receipt identity를 바꾸지 않습니다.

`금액원 결제 완료` 제목과 바로 다음 `토스뱅크 ・ 가맹점` 줄은 한 묶음으로 읽어 같은 승인 저장 경로로 전달합니다. 결제수단은 토스로, 발생일·시각은 수신 시각으로 해석하고 본인의 등록 카드 검증을 그대로 거칩니다. 실패·예정·입출금·금액 없는 취소는 새 완료 양식으로 인정하지 않습니다. 삼성월렛이나 다른 결제수단을 토스로 추정하지 않습니다. `T-PARSE-001·002`의 표시 필드별 계약 검사와 실제 callable E2E에서 미등록 거부·원장/Capture/QuickEdit·동일 및 새 observation 재전송을 검증합니다.

| 이름·종류 | 호출자 | 입력 | 결과 | 권한 | 일관성·멱등성 |
|---|---|---|---|---|---|
| `AdmitRawNotification` Android Policy | Notification Listener Adapter | package·title·fullText 또는 분리된 현재 메시지 | forward 또는 ignore | OS listener capability | 등록 앱·민감정보·문자와 카카오톡 본문의 원화 금액 확인, 과거 메시지 제외, 거래 해석 금지 |
| `SubmitRawNotification` Android Use Case | Notification Listener Adapter | `AndroidRawNotification.v1` | terminal·partial-retryable·transport failure | Android authenticated session | 암호화 write-ahead journal commit 뒤 즉시 호출; 정상 경로는 Worker 미예약; observation ID 고정 |
| `QueueRawNotification` Android Command | direct submission coordinator | `AndroidRawNotification.v1`과 terminal branch marker | `Queued(queueEntryId)`·`AlreadyQueued`·local failure | Android authenticated session | 모든 원격 호출 전 journal commit; 실패·partial만 entry 유지; `observationId` 유일 |
| `SubmitQueuedObservation` Android Use Case | WorkManager | queue entry | confirmed·duplicate·rejected·needs-review·retryable | 유효 API credential | 최초 key를 모든 retry에서 재사용; Queue가 비었으면 Worker를 예약하지 않음 |
| `SubmitAndroidRawNotification` Server Command | Android direct/Queue delivery | raw envelope | `CaptureSubmissionResult` | `paymentCapture:submit`와 같은 가구 Actor | Auth·App Check 뒤 서버 source/parser 선택; parser 무결과도 terminal; created에 표시 snapshot 포함 |
| `SubmitCaptureEnvelopeV1` Server Command | 서버 raw Application·Shortcut Adapter·전환 전 APK Queue | 내부/레거시 envelope + 선택 payment/balance branch + 서버 내부 선택 `paymentKind=card|bill` | `CaptureSubmissionResult` | 같은 가구 Actor | `paymentKind`는 공개 wire에서 받지 않음; receipt claim·branch별 downstream stable key·결과 재생 |

### 3.4 Capture 결과

```ts
interface CaptureSubmissionResult {
  observationId: string;
  transactionResult?: TransactionBranchResult;
  balanceResult?: BalanceBranchResult;
  completion: 'terminal' | 'partial-retryable';
}

type TransactionBranchResult =
  | {
      kind: 'created';
      transactionId: string;
      editable: true;
      captureLineageId: string;
      aggregateVersion: number;
      quickEditSnapshot: {
        transactionId: string;
        merchant: string;
        amountInWon: number;
        accountingDate: string;
        localTime: string;
        categoryId: string;
        categories?: readonly { categoryId: string; name: string; color: string }[];
        memo: string;
        aggregateVersion: number;
      };
    }
  | {
      kind: 'duplicate';
      existingTransactionId: string;
      editable: boolean;
      followUp:
        | { kind: 'outboxQueued'; eventType: 'CaptureDuplicateObserved.v1'; eventId: string }
        | { kind: 'notRequested' };
    }
  | { kind: 'cancelled'; transactionIds: string[]; groupId?: string }
  | { kind: 'ignored'; code: string }
  | { kind: 'rejected'; code: string }
  | { kind: 'needsConfirmation'; candidates: CancellationCandidateView[] }
  | { kind: 'notFound'; resource: 'cancellationTarget' }
  | { kind: 'retryableFailure'; code: string; retryAfter?: string };

type BalanceBranchResult =
  | { kind: 'recorded'; balanceId: string; status: 'created' | 'updated' | 'staleIgnored' }
  | { kind: 'rejected'; code: string }
  | { kind: 'retryableFailure'; code: string; retryAfter?: string };
```

존재하는 branch 결과만 포함합니다. 거래 branch가 거부되고 잔액 branch가 성공하거나, 거래가 성공하고 잔액만 retryable인 결과도 유효합니다. `completion=terminal`은 존재하는 모든 branch가 terminal일 때만 사용하고 일부만 retryable이면 `partial-retryable`입니다. 같은 `(householdId, rootIdempotencyKey)`와 같은 canonical payload hash는 branch별 저장 결과를 그대로 재생합니다. 같은 key의 다른 hash는 `Conflict(IDEMPOTENCY_PAYLOAD_MISMATCH)`이며 설정·Ledger·잔액 Port를 호출하지 않습니다.

## 4. Domain 모델과 불변식

### 4.1 Source·Parser Domain

Functions의 `SourceSelector`는 서버 `PaymentSourceRegistry`에서 package를 조회합니다. 활성 항목이 정확히 하나면 서버가 소유한 source와 전용 parser 하나를 반환하고, 없거나 중복이면 본문을 검사하지 않고 `UnsupportedPackage`로 terminal 종료합니다. 등록 package의 parser가 실패해도 다른 source parser로 fallback하지 않습니다. Android allowlist는 전송 gate일 뿐 sourceType·parser metadata의 권위가 아닙니다.

`com.kakao.talk`도 이 단일 항목 불변식을 예외로 만들지 않습니다. Registry에는 `sourceType=kakao-talk-financial-message`, `parserId=kakao-talk-financial-message-parser`인 항목 하나만 두고, 카드용·도시가스용 항목을 같은 package에 중복 등록하지 않습니다. 이 단일 복합 parsing 경계는 전용 parser의 완전한 카드 승인·취소 결과를 먼저 판정하고, 카드 결과가 없을 때에만 같은 source가 허용한 도시가스 고지서 정책을 적용합니다. 둘 다 아니거나 일반 대화이면 다른 공급자 parser로 넘기지 않고 stable ignored 결과를 반환합니다.

복합 sourceType은 transport와 parser 선택의 증거이고 downstream 업무 종류를 대신하지 않습니다. Raw Application이 parser 결과로 서버 내부 `paymentKind=card|bill`을 정하고 Capture transaction branch까지 전달합니다. 카드 결과는 card evidence를 포함해 일반 승인·취소와 owner-scoped 카드 확인으로 보내고, 도시가스 고지서인 `bill` 결과만 card evidence 없는 경로와 fixed category·due-date 정책으로 보냅니다. 따라서 `sourceType=kakao-talk-financial-message`라는 사실만으로 카드 확인을 생략하거나 모든 입력을 도시가스로 취급하지 않으며, Android·Shortcut 공개 wire의 `paymentKind` 주장은 받지 않습니다.

`AllowedPaymentSourcePolicy`는 [DEC-005](../../../../governance/decisions.md#dec-005)에 따라 서버가 받은 package만으로 `Allowed(source, parserId)` 또는 `Denied(UnsupportedPackage)`를 반환합니다. content evidence는 package 허용을 우회할 수 없고 클라이언트가 Registry version·source·parser를 보낼 수 없습니다. 내부 observation에는 서버가 확정한 `sourceEvidence.kind=android-registered-package`, 원래 package와 Registry version을 보존합니다. Shortcut은 서버가 검증한 credential의 비가역 식별 hash를 가진 `ios-shortcut-credential` evidence를 사용합니다.

각 Functions `PaymentParser`는 순수 함수이며 `parserId`, `parserVersion`, 지원 source, `parse(envelope, Clock)`를 가집니다. 유효한 `envelope.postedAt`을 `Asia/Seoul`로 변환한 값을 모든 수신 날짜·시간·연도 추론의 기준으로 사용하고, 게시 시각이 없거나 유효하지 않을 때만 주입 `Clock`을 사용합니다. process 전역 timezone·현재 시각 직접 접근은 금지합니다. 등록 source의 parser 실패는 다른 source로 fallback하지 않고 `Ignored(stableReasonCode)`로 종료하며 receipt·Canonical 변경은 만들지 않습니다.

연도 없는 월·일·시·분은 parser별 휴리스틱으로 결정하지 않고 DEC-029의 `PaymentOccurrenceYearPolicyV1`을 사용합니다. Policy는 위에서 확정한 서울 기준 수신 시각을 입력받고 수신 연도의 후보가 수신 시각보다 미래면 전년으로 내립니다. 윤년처럼 후보가 유효하지 않으면 유효하면서 미래가 아닌 가장 가까운 과거 연도까지 탐색합니다. 같은 날짜의 미래 시각에도 허용 오차를 두지 않으며 불가능한 날짜·시각은 `INVALID_DATE` 또는 `INVALID_TIME`입니다. Kotlin과 TypeScript 구현은 `T-PARSE-003` JSON fixture로 계약을 공유합니다.

Android는 등록된 출처를 확인한 뒤 단축어와 같은 [결제 판정 함수](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/paymentNotification.ts)를 호출합니다. 하나Pay(`com.hanaskcard.paycla`)는 `hana-card-parser` v1.0.0을 사용합니다. 앱 패키지가 없는 경로도 결제 제목과 네 항목으로 구성된 하나Pay 본문을 함께 검증합니다. 문자·카카오톡에서 하나카드 괄호형 번호 헤더가 보이면 일반 SMS 후보 순회 전에 같은 [전용 파서](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/cards/hanaCard.ts)로 한 건 전체를 검증합니다. 카드번호와 명의자, 일시불 금액, 거래 일시, 상태, 가맹점의 다섯 행이 필요합니다. 네 번째 행의 `누적 …원`은 거래액에서 제외합니다. 두 번째 행이 `일시불취소`이면 누적액이 있어도 해당 취소 원금을 사용합니다. 형식이 맞지 않으면 앞 행을 잘라 재시도하지 않습니다.

문자, 카카오톡 메시지, iPhone 단축어는 [공통 결제 파서](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/paymentMessageParser.ts)의 공급자 목록을 사용합니다. Android 전용 앱은 같은 목록에서 등록된 패키지에 대응하는 파서만 호출합니다. 일반 카드 문자와 NH 납부 확인은 개별 공급자 검사 뒤에 실행합니다. 도시가스 고지서의 카드 없는 등록은 Android 카카오톡의 출처와 고지서 형식이 확인된 경우에만 허용합니다.

지역화폐는 발신 서비스명이나 지갑명이 있는 총 보유 잔액을 확인합니다. 경기 시군별 명칭과 대전사랑카드·온통대전·여민전을 구분합니다. 지역이 섞인 본문, 은행 입금·출금·이체, 불완전한 결제 문구는 지출과 잔액 모두 거부합니다. 거래 시각이 없는 지원 형식은 Android 게시 시각 또는 단축어 최초 접수 시각을 사용합니다. 같은 거래라도 이 시각의 분이 다르면 중복으로 판단하지 않습니다.

KB 매출취소는 기존 승인·취소 형식 앞에서 완전한 `[KB국민카드] 번호 명의자님 가맹점 이용일 이용건 취소일 전체취소(-금액원)` 본문을 확인합니다. 전체취소가 명시된 이 형식에서만 음수 표시를 양의 정수 원금으로 해석하고 0·상한 초과·잘못된 부호/구분자는 제외합니다. 이용일과 취소일은 기존 연도 정책으로 검증하되 observation에는 취소일을 사용합니다. 본문에 시각이 없으므로 서울 수신 시각을 결합하고 `timeSource`를 기록합니다. 가맹점의 `(구)-` 등 표기를 보존하며 별칭 변환·부분 일치·카드/금액만으로 연결하지 않습니다. `T-PARSE-002`는 실제 raw 제출의 취소 observation과 Emulator에서 가맹점 불일치 시 `NotFound`·원장 보존, 완전 일치 시 분리 lineage 취소·재전송을 검사합니다.

KB 후불교통은 `KB국민카드`, `후불교통(신용|체크)`, 양의 건수와 합계, `MM/DD 결제예정`이 모두 있는 독립 형식만 승인 observation으로 해석합니다. 결제예정일은 달력 유효성만 확인하며, 이용 월이 없으므로 지출 날짜와 시각은 서울 수신 시각을 사용합니다. `후불교통(신용) 22건`처럼 항목명에 종류·건수를 남기고 카드 증거에는 `국민`만 전달합니다. 번호 없는 본인 카드 판정과 가맹점 규칙·분류·멱등성은 기존 경로를 사용합니다. 일반 카드대금 결제예정 안내까지 범위를 넓히지 않습니다. `T-PARSE-001`은 앱 2종·SMS 3종의 raw 제출과 실제 callable에서 본인 카드 없음 거절·등록 후 단일 지출·동일 observation 재전송·새 observation 중복 억제를 검사합니다.

삼성카드 후불교통은 Android와 아이폰 단축어에서 같은 규칙을 사용합니다. `[삼성카드]`와 끝 네 자리, `M월접수 후불교통`, `(버스+지하철+통행료)`, 양수인 `합계`가 순서대로 있는 네 줄을 확인합니다. 접수 월은 1~12만 허용합니다. 개별 승차일이 없으므로 서울 수신 시각을 사용하고, 항목명에는 `9월접수 후불교통`처럼 접수 월을 남깁니다. 기존 본인 카드 확인과 중복 검사를 거쳐 합계 한 건만 기록합니다.

KakaoTalk Adapter는 `MessagingStyle.messages`의 현재 메시지를 표시 순서대로 독립 후보로 만들고 `historicMessages`는 후보에 넣지 않습니다. 후보별 admission·30초 claim·observation ID·암호화 Queue entry를 따로 만들기 때문에 `A` 알림이 `A+B`로 갱신돼도 A의 중복 여부와 새 B의 처리가 분리됩니다. 구조화 메시지가 없는 fallback은 기존 raw 필드 계약을 사용하되, 여러 거래의 필드를 서로 빌려 하나의 결과를 합성하지 않습니다.

CityGas parser의 최소 성공 조건은 도시가스 청구 문구와 총액입니다. 청구 제목은 선택이며 없으면 서울 수신 월과 빈 memo를 사용합니다. 납부마감일은 accounting date 후보이고 없거나 유효하지 않을 때 서울 수신일로 fallback합니다. 현재 구현은 마감일 문구가 없을 때만 fallback하고 형식은 맞지만 유효하지 않은 날짜에서 전체 parse가 실패하므로 `T-CITYGAS-001`로 교정합니다.

대전 상세 승인은 상품명 앞부분을 캡처하지 않고 `체크카드(번호) 승인 금액 [캐시백적립 금액] 월/일 시:분 가맹점 잔액` 구조를 읽습니다. `1Q체크카드`와 `농협 체크카드` 모두 같은 경로를 사용합니다. 상세 형식이 아니면 기존 줄 단위 fallback을 사용하되 서비스명·카드명 헤더는 가맹점 후보에서 제외하고, 가맹점이 없을 때 기존 `알수없음` 결과를 유지합니다. 실패한 상세 정규식을 fallback에서 다시 실행하지 않습니다. 금액·카드 증거·시간·잔액과 권한·분류·멱등성 저장 경계는 유지합니다. `T-PARSE-001`은 표시 필드와 줄바꿈별 공개 parser 및 실제 callable의 원장·Capture·QuickEdit·잔액·재전송을 검증합니다.

### 4.2 30초 process 중복

`RecentNotificationCache` key는 versioned hash `(packageName, candidateParseText)`입니다. 최초 처리 시각부터 30,000ms 이하 재입력은 중복이고 30,001ms부터 다시 처리합니다. 카카오톡은 분리된 현재 메시지 하나가 candidate 단위이므로 누적 알림 전체가 아니라 메시지별로 claim합니다. cache는 process 재시작 때 사라지며 서버 fingerprint나 Queue idempotency를 대체하지 않습니다.

### 4.3 Payment Intake Policy

- `MerchantNormalizationPolicyV1`은 Unicode NFC, 앞뒤 공백 제거, 연속 공백 축약, locale-neutral 소문자화를 적용합니다.
- `PaymentFingerprintPolicyV1`은 `householdId`, `occurredLocalDate`, `occurredLocalTime`, `amountInWon`, `normalizedMerchant`를 version과 함께 hash합니다. 카드, source, parser는 포함하지 않습니다.
- 카드·가맹점 결과는 Payment Configuration의 공개 결과를 그대로 사용합니다. Intake에 복사한 matching 함수는 금지합니다.
- 도시가스 고지서 외 승인은 `ActorContext.actingMemberId`를 필수 owner 범위로 전달한 `ResolveCard`가 `Eligible`이어야 합니다. 본인 카드가 하나 이상 일치하면 충분하고 타 멤버 카드는 조회하지 않습니다. 본인 카드가 여러 건 일치해도 승인하되 canonical card를 임의 선택하지 않습니다. 카카오톡 복합 parser의 카드 결과에도 같은 정책을 적용하고, 명시적으로 분류된 도시가스 고지서만 카드 match 없이 진행할 수 있습니다.
- 가맹점 mapping이 있으면 merchant/category/memo의 `replace` 항목만 반영합니다. 규칙이 없으면 도시가스는 parser의 fixed category를 유지하고 그 외는 Category Catalog의 기본 참조를 사용합니다.
- `AccountingDatePolicy`는 [DEC-007](../../../../governance/decisions.md#dec-007)에 따라 도시가스의 파싱된 due date를 accounting date로 선택합니다. due date가 없을 때만 observed date를 fallback으로 사용하며, 원래 observed timestamp는 추적 정보로 별도 보존합니다.

### 4.4 취소 Policy

`CancellationMatchPolicy` 입력은 취소 observation과 Ledger의 사실 전용 후보입니다. 후보에는 transaction/group ID, 저장 날짜·시각, 금액, 원 가맹점, 카드 증거, split count, group total과 불변 captureLineageId·capture provenance가 들어갑니다. 편집 가능한 현재 가맹점·금액을 원 승인 증거로 덮어쓰지 않습니다.

- 검색 범위는 파싱된 취소일부터 30일 전까지이며 날짜 파싱 실패 시 당일 범위입니다.
- 금액·정규 가맹점·카드가 모두 일치하는 후보만 취소할 수 있습니다.
- 과거 캐시백 차감 기록을 포함한 토스 승인의 취소 금액은 불변 `approvalAmountInWon`과 대조합니다. 필드가 없던 과거 기록은 기존 `amountInWon`으로만 비교하며 캐시백을 추정하지 않습니다. 총액이 유효한 정수가 아니거나 순액보다 작으면 후보에서 제외합니다.
- 월 분할 그룹은 합계로 원승인을 추정하지 않습니다. [DEC-071](../../../../governance/decisions.md#dec-071)에 따라 불변 승인 금액과 완전 일치하는 유일 계보를 선택합니다. 10,001원 승인을 5,000원씩 두 달로 나누어도 원승인 10,001원 취소로 원본·미래 월분까지 함께 삭제합니다. 원승인 증거가 없는 구형 그룹은 합계 차이가 0원이더라도 `NotFound`입니다.
- 금액·카드가 같아도 정규 가맹점이 다르면 후보에서 제외합니다. 완전 일치 후보가 없으면 [DEC-012](../../../../governance/decisions.md#dec-012)에 따라 확인 후보를 만들거나 Ledger를 호출하지 않고 `NotFound`입니다.
- 완전 일치 후보가 둘 이상이면 저장 순서로 선택하지 않고 `NeedsConfirmation`입니다.
- 완전 일치 후보가 없으면 DEC-031에 따라 `NotFound`로 끝내고 대기 취소·tombstone·미래 승인 억제 key·재조정 job을 만들지 않습니다. 이후 승인 observation은 이전 취소와 연결하지 않고 일반 승인 경로로 처리합니다.
- 일반·월 분할 후보 조회는 같은 30일 범위를 사용합니다. 현재 Android의 직접 일치 없는 split fallback이 취소 당일만 seed로 조회하는 동작은 Legacy Adapter 결함으로만 특성화합니다.
- capture lineage에 수정·항목 분할·월 분할·합치기 파생 거래가 연결되어 있어도 [DEC-041](../../../../governance/decisions.md#dec-041)의 `CancellationLineagePolicy`는 완전 일치하는 유일한 lineage를 자동 취소 대상으로 확정합니다. `NeedsConfirmation`은 완전 일치 lineage 후보가 여러 개일 때만 반환합니다.

### 4.5 Capture provenance·lineage

승인 Intake는 observationId, sourceType, parser ID/version, 원 amount, 정규화 전 merchant candidate, 최소 card evidence, occurredAt을 `CaptureProvenanceV1`으로 만들어 `RecordCapturedTransaction`에 전달합니다. Ledger가 반환한 `captureLineageId`는 QuickEdit 수정과 모든 분할·합치기 파생 거래가 유지해야 하는 내부 참조입니다.

- provenance는 append-only 내부 snapshot이며 일반 거래 수정 Command의 patch 대상이 아닙니다.
- 토스 신규 승인은 결제금액 그대로 저장하고 과거 순지출과 원승인 총액은 별도 증거로 유지하며 수정·분할·합치기 후에도 원 총액으로 취소합니다. 취소 완료 때는 총액을 포함한 결제 상세 증거를 제거하고 기존 최소 tombstone만 남깁니다.
- 전체 알림 원문, title, textLines, 가구 key, 전체 카드 번호는 포함하지 않습니다.
- capture fingerprint와 provenance는 목적이 다릅니다. fingerprint는 중복 claim용 hash이고 provenance는 취소 후보 사실 복원용 최소 증거입니다.
- 파생 거래 취소는 provenance와 lineage가 모두 완전해야 하며 `CancellationLineagePolicy`가 대상 lineage를 확정합니다. 불완전 legacy lineage는 추정 삭제하지 않고 typed failure입니다.
- 기존 migration의 `legacy:<문서 ID>`와 분할 그룹 번호는 원승인 증거가 아닙니다. 구형 기록 복구는 원본 자료로 승인·그룹의 연결을 확인한 별도 migration에서 수행하며, 자동 취소 경로는 복구나 근삿값 선택을 수행하지 않습니다.

## 5. Application Use Case 상세

### 5.1 알림 parse·Queue

1. Android는 등록된 앱의 알림에서 빈 입력과 민감정보를 제외합니다. 문자와 카카오톡은 현재 메시지 본문별로 원화 금액이 있는지 확인합니다. 거래 판정은 서버에서 수행합니다.
2. Android가 동일 package·후보 본문의 30초 cache를 메시지별로 claim하고 후보마다 observation ID를 생성합니다. 한 OS 알림에서 현재 메시지 세 개가 수용되면 서로 독립된 raw observation 세 개가 됩니다.
3. 후보의 제목, `text`, `bigText`, `textLines`, 게시 시각을 계약 한도 내에서 `AndroidRawNotification.v1`으로 복사합니다. 총 65,536자를 넘으면 parser가 먼저 소비하는 제목·text lines·bigText·text 순으로 보존하며, 기기에서는 승인·취소·금액·가맹점·카드·잔액을 파싱하지 않습니다.
4. Android가 raw DTO를 암호화 write-ahead journal에 원자 저장한 뒤 callable을 즉시 호출합니다. journal commit 실패는 서버 submit을 시작하지 않습니다. Functions callable은 매 요청의 Firebase Auth·App Check와 strict raw schema를 검증하고, 서버 Source Registry의 package로 parser를 선택합니다.
5. 선택 parser가 거래·잔액 후보를 만든 뒤 Functions가 원문 hash와 내부 `CaptureEnvelope.v1`을 구성합니다. 카카오톡은 `kakao-talk-financial-message-parser`로 등록된 단일 복합 parsing 경계가 결제·취소·지역화폐 잔액 또는 도시가스 고지서로 엄격히 분류하고 일반 대화에는 무결과를 반환합니다. parser 무결과는 Canonical 변경 없는 `completion=terminal`입니다.
6. terminal 응답의 QuickEdit follow-up은 expected SessionScope를 재검증해 암호화 표시 FIFO에 먼저 enqueue하고, 성공한 뒤 capture journal entry를 ack/delete합니다. 그 다음에만 Activity 표시를 시작합니다. 직접 호출이 throw되거나 `completion=partial-retryable` 또는 follow-up enqueue가 실패하면 entry를 남기고 `APPEND_OR_REPLACE` unique WorkManager를 예약합니다.
7. Android `DiagnosticSink`는 결제 submit·QuickEdit이 먼저 끝나도록 5초 뒤 별도 best-effort 경계에서 원문을 보냅니다. 수신 당시의 Firebase UID, 가구, 구성원, 세션 세대가 전송 직전과 다르면 원문을 보내지 않습니다. 서버도 Native 토큰의 가구·구성원과 활성 멤버십을 대조합니다. 진단 실패는 Queue·submit 결과와 분리합니다.

### 5.2 독립 branch submit

Android 결제는 원문과 전환 전 입력 모두 인증한 UID·가구·멤버와 소속 문서의 생성 시각·버전으로 구분한 가입 이력을 서버 내부에서만 사용합니다. 수동 지출과 같은 `household.write` 검사를 통과한 가구원에게만 서버가 `paymentCapture:submit`을 부여합니다. 가입 이력과 쓰기 권한을 각각 대조하므로 소속 버전이 유지된 채 권한만 축소되어도 저장과 재생을 거절합니다. 권한 필드가 누락된 구형 소속에만 표준 권한을 적용합니다. 진단 전송은 기존 소속 검사를 유지합니다. 클라이언트 입력, 본인 카드 판정, 중복 판정, 멱등 키와 입력 해시는 바꾸지 않습니다.

승인·취소 트랜잭션은 첫 문서 묶음에서 소속과 원장 완료 기록을 함께 읽습니다. 전역 소속 문서가 없는 경우에만 같은 트랜잭션에서 사용자별 가구 목록과 가구·소속·멤버 원본을 대조합니다. 거래를 포함한 복합 입력과 취소는 최상위 처리 기록의 생성·재생·완료 시에도 동일하게 확인합니다. 저장한 소속 표시가 없는 구형 기록도 재가입 시점보다 앞서면 반환하지 않습니다. 그 사이 제거된 요청은 `permission-denied`로 종료합니다. 이미 시작한 처리 기록이 남더라도 완료로 바꾸지 않으며 앞서 확정된 원장 변경을 되돌리지 않습니다. 단축어 자격과 지역화폐 잔액 저장은 각자의 기존 정책을 유지합니다.

1. callable Adapter가 raw schema·Firebase Auth·App Check를 검증하고 매 호출 `PrincipalMembershipClaim` 한 문서의 현재 권위로 `ActorContext`를 생성합니다. Native token의 가구·멤버 힌트가 있으면 이 결과와 일치해야 하며, 과거 token이나 메모리 cache로 권위 조회를 생략하지 않습니다. 전역 claim이 없는 전환 데이터만 view·legacy canonical 검증으로 fallback합니다.
2. Raw Application이 source·parser를 서버에서 확정해 내부 envelope를 만든 뒤 Intake가 household 일치, source Policy, parser metadata와 최소 한 branch 존재를 검증합니다.
3. 단일 Android 승인 branch는 `rootIdempotencyKey`를 Ledger downstream key로 사용하고 Ledger의 원자 receipt가 같은 payload를 재생하며 다른 payload를 `Conflict`로 반환합니다. balance가 함께 있거나 취소·Shortcut인 envelope만 canonical payload hash로 root receipt를 claim하고 존재 branch별 stable downstream key와 `pending` stage를 기록합니다.
4. transaction branch가 있으면 금액·날짜·시간을 검증하고 `ResolveCard(ownerMemberId=ActorContext.actingMemberId)`, `ResolveMerchantMapping`, 필요 시 기본 Category Query를 호출해 거래 초안을 만듭니다. parser가 도시가스 고지서로 분류하지 않은 입력에서 본인 카드가 하나도 일치하지 않으면 transaction branch만 `rejected(CARD_NOT_REGISTERED_FOR_ACTOR)`로 완료합니다. 카카오톡 카드 결과도 이 검증을 우회하지 않으며, 도시가스 고지서 결과만 fixed category·due-date 경로를 사용합니다.
5. 승인 transaction branch는 Fingerprint V1, `CaptureProvenanceV1`, 안정적인 downstream command key를 계산하고 creatorMemberId와 함께 Ledger `RecordCapturedTransaction`을 호출합니다. Ledger는 fingerprint claim, Transaction, lineage, receipt, Outbox를 자기 transaction에서 원자 commit합니다.
6. balance branch가 있으면 transaction branch 결과와 무관하게 Local Currency `RecordBalanceObservation`을 branch key로 호출합니다. balance-only이면 Payment Configuration과 Ledger를 호출하지 않습니다.
7. 한 branch가 terminal이고 다른 branch가 retryable이면 실행 마지막에 terminal 결과를 receipt에 보존하고 미완료 branch만 같은 key로 재시도합니다. 최종 root 저장 전 process가 중단되면 같은 downstream key로 branch를 다시 호출할 수 있지만 Ledger·Local Currency가 결과를 멱등 재생하므로 두 번째 업무 변경을 만들지 않습니다.
8. `ios-shortcut`의 Duplicate처럼 호환 알림 요구가 있는 경우 Payment Intake가 `CaptureDuplicateObserved.v1`을 transaction branch 완료와 같은 Unit of Work의 Outbox에 한 번 기록합니다. Android Duplicate는 기본 `notRequested`이며 채널 Adapter가 FCM을 직접 호출하지 않습니다.
9. root receipt가 필요한 복합·취소·Shortcut 경로는 존재 branch 처리 뒤 이번 실행에서 한 번만 저장합니다. 모두 terminal이면 `completed`, 하나라도 retryable이면 `partial-retryable`입니다. 단일 Android 승인은 이 중복 저장 없이 Ledger transaction 결과를 바로 반환합니다.
10. Android는 terminal transaction result가 `created`이고 편집 가능한 ID·version·`quickEditSnapshot`이 있을 때만 QuickEdit을 엽니다. 새 응답은 snapshot을 암호화 표시 FIFO에 저장해 별도 Ledger Query 없이 Activity를 열고, 전환 전 ID-only entry만 Query fallback을 사용합니다. balance-only·거래 거부·parser 무결과에서는 열지 않습니다. `completion=terminal`이면 follow-up durable enqueue 뒤 capture journal entry를 삭제하고, `partial-retryable`이면 같은 원문과 observation ID를 재전송합니다.
    - 선택 필드 `categories`는 승인 응답 시 가구원 권한으로 조회한 정렬된 활성 카테고리입니다. 완료 기록과 영속 FIFO에는 넣지 않습니다. 승인 응답을 받은 프로세스에서 60초 이내에 세션·거래·수신 ID가 일치하는 창을 열 때 한 번 전달합니다. 세션 전환·거래 종료 시 폐기합니다. 목록 누락·만료·프로세스 재시작 시 가구 목록을 다시 조회합니다.

외부 FCM 전송은 이 Use Case에 없습니다. Android는 로컬 QuickEdit을 실행합니다. Notifications는 확정 Event에 지정 카드 수신자가 있으면 해당 멤버의 활성 iPhone PWA에 편집 알림을 전달합니다.

### 5.3 취소 submit

1. 승인과 같은 인증·source·receipt 검증을 수행합니다.
2. Payment Configuration mapping을 적용한 뒤 Ledger `FindCancellationCandidates`에 일반·분할 공통 30일 날짜 범위와 최소 facts·capture lineage 조건을 보냅니다.
3. `CancellationMatchPolicy`가 원 capture provenance 기준 금액·정규 가맹점·카드 완전 일치 여부와 후보의 유일성·파생 여부를 판정합니다.
4. 완전 일치 후보가 없으면 `NotFound`, 둘 이상이면 `NeedsConfirmation`으로 receipt를 완료하며 Ledger 쓰기 Port는 호출하지 않습니다.
5. 유일한 완전 일치 후보의 captureLineageId, stable cancellation key와 expected lineage version을 Ledger `CancelCapturedLineage`에 전달합니다. 수정·분할·합치기 파생 여부는 사용자 확인 조건이 아닙니다.
6. Ledger가 대상 lineage의 원본·모든 파생 지출 삭제, 공유 merge의 다른 lineage 복원, 최소 canceled tombstone·receipt와 Outbox를 원자 commit한 뒤 `Cancelled`를 반환합니다.
7. commit 결과를 receipt에 기록한 후 Android 완료 상태를 갱신합니다. 일부 삭제를 성공으로 표현하지 않습니다.

### 5.4 retry 관찰 결과

Queue root 상태는 `queued → submitting → completed | partial-retryable | rejected | needs-review`이며 거래·잔액 branch는 각각 `pending → submitting → terminal | retryable` stage를 가집니다. retryable branch만 같은 key로 `queued`에 돌아가고 terminal branch result는 재생합니다. 인증 만료는 `awaiting-auth`와 영구 `rejected`를 구분합니다. `ignored`, `rejected`, `needsConfirmation`, balance-only 결과도 receipt로 재생합니다.

## 6. Port 설계

### 6.1 Android Output Port

| Port | 책임 | 실패 의미 |
|---|---|---|
| `ObservationQueuePort` | 원격 호출 전 `AndroidRawNotification.v1` write-ahead 저장, lease, 서버 completion·후속 효과 상태 전이 | 저장 실패는 submit 미실행; 같은 ID 중복은 `AlreadyQueued`; terminal follow-up enqueue 뒤 삭제·partial retry 유지 |
| `PaymentCaptureApiPort` | versioned schema로 서버 submit | HTTP/인증/contract/retryable을 구분 |
| `DiagnosticSink` | 원문 필드·게시 시각을 인증된 callable로 전달하고 서버가 활성 출처·가구원·민감정보를 확인해 파서 무결과만 기록 | ING-005의 전송 범위 유지, 클라이언트의 사용자·출처 지정 금지, 진단 실패가 결제 처리 결과에 영향을 주지 않음 |
| `Clock`, `IdGenerator` | 30초 cache와 observation ID | parser 시간·원문 hash는 서버 소유 |
| `QuickEditResultPort` | 확정된 편집 가능 ID와 최소 표시 snapshot 전달 | 서버 commit 후에만 호출; 새 snapshot은 재조회 없이 표시, ID-only legacy는 Query fallback |

### 6.2 Server Intake Output Port

| Port | 책임 | 계약 경계 |
|---|---|---|
| `CaptureReceiptRepository` | root key claim, payload hash 충돌, 거래·잔액 branch별 단계·typed result 재생 | household tenant prefix, branch compare-and-set version |
| `PaymentConfigurationPort` | `ResolveCard`, `ResolveMerchantMapping` | 공개 DTO만 사용; Repository import 금지 |
| `CategoryReferencePort` | 기본 category와 mapping 참조 확인 | missing과 provider failure 구분 |
| `LedgerCapturePort` | `RecordCapturedTransaction`, `FindCancellationCandidates`, `CancelCapturedLineage` | fingerprint·취소 대상 의미는 Capture, claim·lineage 삭제/복원 원자성은 Ledger |
| `LocalCurrencyPort` | `RecordBalanceObservation` | 거래와 독립 typed result |
| `CaptureUnitOfWork` | receipt 자체 claim·상태 변경 | Ledger transaction handle을 받거나 노출하지 않음 |
| `ObservabilityPort` | trace, parser/source version, receipt stage, latency | 원문·전체 token·카드 번호 금지 |

## 7. 저장·트랜잭션·동시성

### 7.1 Android 로컬 상태

- 30초 cache는 메모리 전용입니다.
- 최초 전달은 후보 한 개도 `enqueueBatchAndFlush` → `enqueueAll` → `flush`를 사용합니다. WorkManager 재시도도 같은 `flush`를 호출하며 응답 해석·후속 효과·journal 확정을 별도로 구현하지 않습니다.
- 전달 mutex는 중복 flush를 직렬화하고 저장 mutex는 journal 읽기·교체만 보호합니다. HTTP 대기 중에도 신규 journal 기록과 로그아웃 purge가 진행됩니다. 제출 직전과 응답 확정 직후 원래 scope·만료·entry 존재를 확인하여 이전 세션의 늦은 응답이 자료나 QuickEdit을 되살리지 않습니다. coroutine 취소는 호출자에게 전달하고 원래 journal은 재시도할 수 있게 남깁니다.
- 모든 원격 호출은 process 종료 중 유실을 막기 위해 로컬 Observation journal에 먼저 씁니다. 정상 online terminal 경로는 QuickEdit FIFO enqueue 뒤 journal을 즉시 지우고 WorkManager를 예약하지 않습니다.
- Queue key는 설치 범위 무작위 `observationId`이며 같은 entry의 모든 retry에서 바꾸지 않습니다.
- journal payload는 `AndroidRawNotification.v1`과 terminal branch marker이며 전체를 Android Keystore의 non-exportable AES-256-GCM 키로 암호화합니다. 백그라운드 WorkManager 실행을 위해 사용자 인증 요구 조건을 붙이지 않습니다.
- 서버 follow-up은 같은 expected SessionScope에서 QuickEdit FIFO에 내구화된 뒤에만 journal을 ack합니다. 두 저장소는 한 transaction이 아니므로 이 순서를 지키고 transaction ID dedup으로 재실행 중복을 흡수합니다.
- 실패·partial entry의 unique WorkManager는 `APPEND_OR_REPLACE`로 후속 flush를 잃지 않게 직렬화하고, Queue가 비어 있으면 예약하지 않습니다.
- WorkManager가 중복 실행돼도 한 entry를 같은 observation ID로 전송합니다. 거래가 먼저 생성되고 잔액이 retryable이면 로컬 terminal branch marker가 QuickEdit 중복을 막고 서버 receipt가 거래 branch 재실행을 막습니다.
- `expiresAt = queuedAt + 72시간`이며 WorkManager는 만료 entry를 삭제합니다. 서버 `completion=terminal`이면 parser 무결과를 포함해 즉시 삭제하고 `partial-retryable`이면 만료 전까지 유지합니다.
- 전환 전 APK가 저장한 `CaptureEnvelope.v1`은 같은 암호화 Store에서 contractVersion으로 구분해 레거시 callable로 전송합니다. Queue를 초기화하거나 raw 계약으로 재해석하지 않습니다.
- 로그아웃·멤버 변경·가구 변경은 Queue 전체 삭제를 먼저 완료한 뒤 session을 전환합니다. entry를 새 Actor에 재연결하지 않습니다.
- Keystore 키 손실·무효화, GCM 인증 실패, schema 손상은 entry를 전송하지 않고 삭제하는 terminal local failure입니다. 관측 로그에는 entry ID hash와 오류 code만 남기고 payload를 기록하지 않습니다.

### 7.2 Server receipt

목표 `captureSubmissionReceipts/{observationKey}`의 논리 key는 `(householdId, rootIdempotencyKey)` hash입니다. 문서는 payload hash, observation ID, schema/parser version, root state와 거래·잔액 branch별 downstream command key·stage·typed result·version·timestamps를 보존하며 원문은 저장하지 않습니다.

root 상태는 최초 claim 뒤 `completed | partial-retryable` 또는 terminal `ignored/rejected/needs-review`로 진행합니다. transaction·balance branch는 논리적으로 `absent | pending → terminal | retryable`이지만 정상 한 실행에서 중간 `processing`과 branch별 상태를 root 문서에 매번 직렬 저장하지 않습니다. 존재 branch를 처리한 뒤 결과 전체를 마지막에 한 번 compare-and-set 저장합니다.

독립된 거래·잔액 branch는 claim 확인 뒤 함께 시작하고 양쪽 결과를 모은 후 최종 저장합니다. Port 예외도 해당 branch의 재시도 가능한 결과로 보존해 sibling의 commit을 막지 않습니다. 동시 최종 저장은 이미 terminal인 branch 결과를 덮지 않고, 병합된 실제 저장 결과를 caller에게 반환합니다. 양쪽 partial 결과가 합쳐 모두 terminal이 되면 root를 completed로 확정하며 completed replay에서는 TTL과 저장 시각을 갱신하지 않습니다.

Capture receipt와 Ledger Transaction·Local Currency Balance는 서로 다른 Context의 문서이므로 하나의 Infrastructure transaction으로 결합하지 않습니다. 대신 branch별 stable downstream key와 각 Context receipt로 중단 지점을 복구합니다. root 최종 저장 전 중단에서는 이미 성공한 branch가 다시 호출될 수 있으나 각 Context receipt가 동일 결과를 재생하며, 최종 `partial-retryable` receipt가 저장된 뒤에는 terminal branch를 건너뜁니다.

### 7.3 소규모 운영 저지연 Adapter

- `submitAndroidRawNotification`, `executeHouseholdCommand`, `executeHouseholdQuery`는 현재 소규모·비용 우선 운영에서 `minInstances=0`을 사용합니다. 단계별 latency 계측과 hot-path 단순화 뒤에도 cold start가 목표 지연을 지배한다고 확인될 때에만 특정 Function의 warm instance를 재검토합니다. Firebase Auth·Membership은 모든 공용 Command·Query에서 유지하고 App Check는 Native 결제 수집·세션 교환에서 유지합니다.
- 2026-09-11에 결제 설정 snapshot의 1분 TTL과 Membership의 5분 TTL·Native JWT 직접 승인 경로를 제거했습니다. 실제 E2E에서 카드 수정 직후 이전 끝번호가 사용되고, 관리자 Member 제거 직후 같은 JWT의 새 수집이 저장되는 문제가 각각 재현됐기 때문입니다. 권위 Membership은 매 요청 조회하며 완료된 설정 결과도 process에 보관하지 않습니다.
- 결제 설정은 매 요청 가구별 `runtimeProjections/payment-capture-configuration-v1` 한 문서로 카드·가맹점 규칙·활성 카테고리를 읽습니다. 동시에 진행 중인 동일 가구·멤버 조회만 한 Promise로 합치며 완료된 결과는 process에 보관하지 않습니다. projection 자체가 없을 때만 원본 collection을 동일 transaction에서 조합해 다시 저장합니다.
- Registered Card·Merchant Rule·Category Catalog 변경 Writer는 자신의 변경 transaction 안에서 위 projection을 삭제합니다. 재생성 transaction도 projection을 먼저 읽으므로 변경과 재생성이 경합하면 Firestore가 재시도하여 변경 뒤 오래된 projection이 복원되는 경쟁 조건을 막습니다.
- Android와 Functions의 capture latency 로그는 원 observation ID를 저장하지 않고 동일한 SHA-256 앞 16자리 `correlationId`만 공유합니다. Android는 알림 수신부터 Quick Edit 표시까지, Functions는 Membership·receipt·configuration·persistence 단계를 각각 기록합니다.
- 모든 raw 요청은 인증된 UID의 현재 권위 저장소를 읽습니다. Native token의 발급 당시 household/member 힌트가 현재 권위와 다르면 거절하여 오래된 알림을 다른 가구로 재해석하지 않습니다.
- 관리자 제거 transaction이 claim/view 해제를 완료하면, 이후 시작한 수집은 같은 JWT·같은 warm instance에서도 거절합니다. 복구 transaction이 같은 ID의 active claim을 복원하면 다음 수집부터 다시 허용합니다. 이전의 최대 5분 회수 지연은 더 이상 현재 정책이 아닙니다.
- 현재 두 가구와 향후 소수 가구를 기준으로 별도 Redis, 분산 invalidation, 요청 fan-out Queue를 대화형 경로에 두지 않습니다. 외부 Provider와 Scheduler의 page·rate limit은 이 결정과 무관하게 유지합니다.

### 7.4 Canonical Writer와 migration

- Android의 `expenses`, `merchant_rules`, `registered_cards`, `balances` 직접 접근을 제거합니다.
- Ledger만 Transaction/fingerprint claim을, Configuration만 카드·규칙을, Local Currency만 잔액을 씁니다.
- 기존 Android 직접 writer를 Facade 뒤에 둔 채 server shadow decision을 비교하고, 금액·ID·fingerprint 결과가 일치한 뒤 server writer로 전환합니다.
- `notification_debug_logs`는 V2로 이관하지 않고 DEC-002 종료 조건에서 Writer, Rules, index, collection을 함께 제거합니다.

## 8. Event·Projection·외부 연동

- Ledger가 `TransactionRecorded.v1` 또는 `CapturedLineageCancelled.v1`을 Canonical 변경과 같은 transaction의 Outbox에 기록합니다. Capture는 거래 저장·취소 Event를 중복 발행하지 않습니다.
- Payment Intake는 IOS-009 호환 duplicate 알림이 필요한 경우에만 `CaptureDuplicateObserved.v1`을 Capture receipt와 같은 Unit of Work에서 발행하는 유일 producer입니다. Event에는 기존 transaction ID와 안정적인 recipient evidence만 포함하고 새 거래가 생성됐다고 표현하지 않습니다.
- Notifications는 Ledger Event를 소비하고 [DEC-013](../../../../governance/decisions.md#dec-013)의 `TransactionCreatedNotificationPolicy`로 Android 자동 등록 중 지정 카드만 매핑된 수신자의 활성 iOS PWA로 보내고 나머지는 `NoTarget`으로 판정합니다. Android/Intake는 FCM endpoint를 조회하지 않습니다.
- Local Currency 결과와 거래 결과는 한 response에서 별도 필드이며 한쪽 실패가 다른 쪽 성공을 되돌리지 않습니다.
- Diagnostic 원문은 Event, Projection, Capture receipt, Outbox로 전달하지 않습니다.
- parser fixture는 개인정보를 제거한 단일 파일이며 운영 Functions TypeScript parser가 직접 소비합니다. Android에는 같은 parser 구현이나 정규표현식 snapshot을 두지 않습니다.

## 9. 오류·보안·관측성

### 9.1 안정 오류 code

| 경계 | code 예시 | 처리 |
|---|---|---|
| Android admission/Queue | `EMPTY_NOTIFICATION`, local encryption/decryption failure | 빈 입력은 Queue하지 않고 로컬 Queue 장애는 Canonical 성공으로 표현하지 않음 |
| Functions raw decoder/parser | `UNKNOWN_FIELD`, `NOTIFICATION_TOO_LARGE`, `UNSUPPORTED_SOURCE`, `PARSE_FAILED`, `INVALID_AMOUNT`, `INVALID_DATE`, `INVALID_TIME` | 계약 오류는 callable 거부, 미지원·parse 무결과는 terminal; 다른 parser fallback 없음 |
| Source Policy | `SOURCE_DENIED`, `SOURCE_APPROVAL_REQUIRED` | `Rejected` 또는 `NeedsConfirmation` |
| 인증·tenant | `AUTH_REQUIRED`, `HOUSEHOLD_FORBIDDEN`, `ACTOR_MISMATCH` | downstream 호출 없음 |
| receipt | `IDEMPOTENCY_PAYLOAD_MISMATCH`, `RECEIPT_BUSY` | `Conflict` 또는 retryable |
| Configuration | `CARD_NOT_REGISTERED_FOR_ACTOR`, `CATEGORY_REFERENCE_INVALID` | 저장 없음; 다른 멤버 카드 존재 여부는 응답에 노출하지 않음 |
| Ledger·balance | 제공 Port의 duplicate/not found/conflict/retryable code | typed 결과 유지 |
| cancellation | `CANCELLATION_AMBIGUOUS`, `CANCELLATION_TARGET_NOT_FOUND` | 확인 후보 또는 not found |

### 9.2 개인정보와 진단

[보안 정책](../../../../cross-cutting/security-privacy.md#5-임시-알림-원문-정책)과 [DEC-047](../../../../governance/decisions.md#dec-047)에 따라 기존 전송 조건, 인증된 가구원, 활성 출처와 민감정보 차단 조건을 확인합니다. 같은 서버 파서가 결제·취소·외화 결제·잔액·도시가스 청구 중 하나라도 읽으면 진단 문서를 만들지 않습니다. 카드 매칭이나 원장 저장 결과는 확인하지 않습니다. KB Pay 알림·광고·단순 금액 대화·걸음 수 알림은 제외하고, 결제 후보로 확인된 원문에서 파서가 아무 결과도 내지 못할 때만 ING-005의 원문 필드와 가구원 범위를 저장합니다. 진단은 결제 처리 5초 뒤 별도로 전송하며 일반 로그에 원문을 남기지 않습니다.

관측 항목은 observation ID hash, command/correlation ID, source type, parser ID/version, queue age·attempt, 거래·잔액 branch별 receipt stage, fingerprint version, lineage 존재 여부, typed result code, downstream latency입니다. `created`, `duplicate`, `ignored`, `rejected`, `needs-review`, `retryable`, balance-only와 branch 부분 실패를 별도 metric으로 집계합니다.

## 10. 목표 패키지 구조

```text
android/feature/payment-capture-delivery/                    # 목표
  application/
    admit-raw-notification.kt
    queue-raw-notification.kt
    submit-queued-notification.kt
  ports/
    observation-queue-port.kt
    payment-capture-api-port.kt
    diagnostic-sink.kt
  adapters/
    notification/
    api/
    workmanager/
    diagnostics/

functions/src/contexts/payment-capture/android-payment-ingestion/
  domain/
    model/default-payment-source-registry.ts
    parsers/                                                 # 공급자별 parser 정본
    policies/payment-fingerprint-policy.ts
    policies/cancellation-lineage-policy.ts
    policies/merchant-normalization-policy.ts
    policies/cancellation-match-policy.ts
    policies/allowed-payment-source-policy.ts
  application/
    android-raw-notification-submission-application.ts
    commands/submit-capture-envelope-v1.ts                   # 내부 공통 Intake
    ports/in/
    ports/out/
  adapters/out/firestore/capture-receipt-repository.ts
  public.ts

contracts/schemas/commands/payment-capture/                  # 목표
contracts/fixtures/payment-notifications/                    # 비식별 golden fixture
```

Android `NotificationListenerService`와 WorkManager는 얇은 Adapter입니다. Functions HTTP/callable handler는 schema·transport 변환만 하고 업무 계산은 Intake Application에 두며 `public.ts`만 외부 import를 허용합니다.

Android 프로세스 시작 Adapter는 Firebase 기본 Provider가 수행한 초기화를 반복하지 않습니다. FID delivery gate, 암호화 캡처 큐 확인, Quick Edit pending·command outbox 복구는 IO scope에서 수행하고 첫 WebView 표시와 직렬화하지 않습니다. `onCreate` 직후 첫 `onResume`은 같은 권한·WebView 초기화를 반복하지 않으며, WebView load와 캡처 재시도 예약은 Activity instance당 한 번만 수행합니다. 이는 Intake·FIFO·72시간 내구성 계약을 바꾸지 않고 실행 스레드와 시작 순서만 조정합니다.

## 11. 테스트 설계

parser golden fixture에는 정상 승인, 지원 취소, 빈 필드, 0원·음수, 연말·연초, 마스킹 변형을 포함합니다. Functions parser conformance suite가 fixture를 직접 읽어 parser 선택, 승인·취소, 금액, 가맹점, 카드 라벨·토큰, 발생 일시, 지역화폐 잔액을 검증합니다. 별도 raw submission 계약은 client source/parser 주입 거부, 등록 package의 서버 parser 선택, parser 무결과 terminal, 업무 데이터에 원문 미저장, 지역화폐 독립 branch와 도시가스를 검증합니다. 카카오톡 계약은 단일 Registry 항목과 확정 source/parser 명칭, 일반 대화 거부, 카드·고지서 downstream 구분을 함께 검증합니다. Android 테스트는 raw DTO, package/admission, `MessagingStyle` 현재 메시지별 분리·과거 메시지 제외, Queue 72시간·세션·레거시 계약 라우팅과 QuickEdit 단일 후속 효과를 검증합니다.

| 요구사항 ID | 테스트 수준 | 테스트 대상 | 핵심 fixture/경계값 | 관찰 결과 | Canonical 테스트 ID |
|---|---|---|---|---|---|
| [ING-001](requirements.md#51-수집출처-선택중복-처리) | Android Unit + Functions Application | raw DTO·envelope builder·KakaoTalk 메시지 추출 | text·bigText·textLines·title·모두 빈 값, `MessagingStyle` 현재 3개·과거 메시지 | Android 필드 손실 없음, 카카오 현재 메시지는 envelope 3개·과거 메시지는 0개, 서버 textLines 우선·빈 입력 terminal | `T-ING-001` |
| [ING-002](requirements.md#51-수집출처-선택중복-처리) | Functions Application/Wire | Source Registry와 strict decoder | 등록 KB package+KB 본문, 등록 KB package+토스 본문, 미등록 package+KB 본문, `com.kakao.talk` 단일 항목, client parser/source 필드 | 서버 registry만 source/parser 확정; 카카오톡은 `kakao-talk-financial-message`/`kakao-talk-financial-message-parser` 한 쌍, 중복 항목·fallback·client spoof 없음 | `T-ING-003` |
| [ING-003](requirements.md#51-수집출처-선택중복-처리) | Application | parse 분기 | 승인·취소·실패·거래 없음 | 승인/취소 Port만 호출, 실패 시 Canonical 변경 없음 | `T-PARSE-001`, `T-PARSE-002` |
| [ING-004](requirements.md#51-수집출처-선택중복-처리) | Domain Unit | recent cache | 29,999·30,000·30,001ms, process restart, 카카오 알림 `A → A+B` 갱신 | 앞 둘 중복, 마지막·재시작 후 재처리, A는 후보 중복·B는 새 후보 수용 | `T-ING-002` |
| [ING-005](requirements.md#51-수집출처-선택중복-처리) | Adapter Integration, Security | DiagnosticSink | 인증 누락, 지연 중 계정 전환, 등록·미등록 출처, 민감정보, 파싱 성공·무결과, 쓰기 실패, 비관리자, 장기 경과 | 허용된 파서 무결과만 저장, 업무 결과 불변, 비관리자 접근 거부, TTL 없음, 별도 Secret 비수집 | `T-DIAG-001` |
| [ING-006](requirements.md#51-수집출처-선택중복-처리) | Android Admission + Server Parser Unit | 다목적 앱 전송 gate·SMS 후보·KakaoTalk 현재 메시지 분리 | 제목·본문의 원화 금액, 일반 대화·광고·민감정보, 카카오 현재·과거 메시지 | 제목만 금액·본문 금액 누락·과거 메시지·민감정보 미전송, 현재 메시지별 독립 전송, 광고·단순 금액 대화는 거래 제외 | `T-PARSE-001`, `T-PARSE-002` |
| [ING-007](requirements.md#51-수집출처-선택중복-처리) | Parser Unit | 실제 SMS parser | 하나카드 형식, 여러 parser와 청구가 동시에 맞는 후보, 세종 후보 | 하나카드는 전용 검사만, 나머지는 명시 순서의 첫 성공 하나, 청구는 마지막, 세종 지갑명과 다른 지역 표기의 충돌 검사 | `T-SMS-ORDER-001` |
| [ING-008](requirements.md#51-수집출처-선택중복-처리) | Android Integration, Security, Clock | write-ahead journal·direct delivery·WorkManager·contract router | online terminal, 원격 호출 중 process 종료, transport failure·재시작, 71:59:59·72:00:00, partial retry, follow-up enqueue 실패, parser 무결과 terminal, legacy entry, logout·키 무효화 | 원격 호출 전 ciphertext journal, terminal은 QuickEdit FIFO durable enqueue 뒤 journal 제거·Worker 없음, 실패는 같은 observation 재시도, QuickEdit 중복 없음, terminal·만료·session 전환 삭제, legacy 유실 없음 | `T-QUEUE-001`, `T-ING-BAL-001` |
| [ING-009](requirements.md#51-수집출처-선택중복-처리) | Application, Context Contract | 독립 branch coordinator·receipt | balance-only, 카드 거부+잔액, 거래 성공+잔액 실패, 거래 실패+잔액 성공 | 결과·stage·key 독립, 성공 branch rollback·재호출 없음 | `T-ING-BAL-001` |
| [PARSE-KB-001](requirements.md#52-지원-입력-형식) | Parser Golden | KB parser | 승인·취소·요약형·게시시각 없음, 줄바꿈 없는 inline `MM/DD HH:mm` 본문과 후행 `누적`, `KB국민체크(1164)` 문자 분리형과 `가맹점 사용` | 명의자 무시, inline 가맹점 추출·후행 누적 제거, 사용 접미사 제거, 금액·일시·국민 token 추출 | `T-PARSE-001`, `T-PARSE-002` |
| [PARSE-NH-001](requirements.md#52-지원-입력-형식) | Parser Golden | NH parser | 승인·승인취소·M/D·농협 token, 문자 앱의 `[Web발신]`·마스킹 헤더·별도 명의자/일시/가맹점·총누적 | 금액·일시·가맹점·카드·취소 구분, 명의자 행은 creator 결정에서 제외 | `T-PARSE-001`, `T-PARSE-002` |
| [PARSE-NAVER-001](requirements.md#52-지원-입력-형식) | Parser Golden | Naver parser | 승인 문장·게시시각·clock fallback | 승인 후보와 결정 시각 | `T-PARSE-001` |
| [PARSE-TOSS-001](requirements.md#52-지원-입력-형식) | Parser Golden, Firebase Integration | Toss parser·원장·취소 | 승인·취소·가승인·캐시백이 총액 초과, 수정·분할 후 취소 | 캐시백 무시·결제금액 표시·원승인 총액 보존, 과거 receipt 재생·총액 취소 연결, 가승인 제외 | `T-PARSE-001`, `T-PARSE-002`, `T-CAN-LINEAGE-001` |
| [PARSE-KAKAO-001](requirements.md#52-지원-입력-형식) | Parser Golden | KakaoPay parser | 완료 제목·가맹점·금액·시각 없음 | 게시시각 또는 clock으로 승인 | `T-PARSE-001` |
| [PARSE-ONNURI-001](requirements.md#52-지원-입력-형식) | Parser Golden | Onnuri parser | 상품권 결제·시각 없음 | 승인과 시각 fallback | `T-PARSE-001` |
| [PARSE-PAYBOOC-001](requirements.md#52-지원-입력-형식) | Parser Golden | Paybooc parser | 인라인·분리·취소·0원·빈 merchant | 유효 양수 승인/취소와 카드 정규화 | `T-PARSE-001`, `T-PARSE-002` |
| [PARSE-SAMSUNG-001](requirements.md#52-지원-입력-형식) | Parser Golden | Samsung parser·KakaoTalk composite parser | 승인·취소·MM/DD HH:mm·번호, 보낸이/카카오 수신 시각 접두사, 후행 누적 | 카드 본문 금액·시각·가맹점·번호 사용, 카카오 접두사·누적액 제외 | `T-PARSE-001`, `T-PARSE-002` |
| [PARSE-HANA-001](requirements.md#52-지원-입력-형식) | 계약, E2E | 하나Pay·문자·카카오톡·iPhone 단축어 | 누적·승인·취소, 마스킹, 본인 미등록, 중복 수신 | 일시불 거래액과 본문 일시 사용, 미등록 거부, 같은 거래 한 건, 성공 원문 미저장 | `T-PARSE-001`, `T-PARSE-002` |
| [PARSE-LOTTE-001](requirements.md#52-지원-입력-형식) | Parser Golden | Lotte parser | 승인·취소·일시불·할부, 가맹점 우선 문자·`롯데5*5*`·쉼표 없는 일시불 날짜 | 메타데이터·가맹점·카드·취소 구분, 누적액 제외 | `T-PARSE-001`, `T-PARSE-002` |
| [PARSE-GYEONGGI-001](requirements.md#52-지원-입력-형식) | Parser Golden, Application | 경기 parser | 지출+잔액, 잔액만 | local_currency 승인과 독립 balance result | `T-PARSE-001` |
| [PARSE-DAEJEON-001](requirements.md#52-지원-입력-형식) | Parser Golden, Application | 대전 parser | 상세·fallback·잔액 | 카드·가맹점·잔액 evidence | `T-PARSE-001` |
| [PARSE-SEJONG-001](requirements.md#52-지원-입력-형식) | Parser Golden, Application | 세종 parser | 결제 완료·보유 잔액 | 승인과 독립 balance observation | `T-PARSE-001` |
| [PARSE-CITYGAS-001](requirements.md#52-지원-입력-형식) | Parser Golden, Policy | KakaoTalk composite·도시가스 parser | 제목 있음/없음, 마감일 정상/없음/유효하지 않음, 총액 없음, 카드 승인과 일반 대화 | 고지서만 bill로 분류해 월·memo fallback과 observed/due date 보존·카드 예외/fixed 적용, 카드 승인은 일반 카드 downstream, 일반 대화·총액 없음 실패 | `T-CITYGAS-001`, `T-PARSE-001` |
| [PARSE-SMSBILL-001](requirements.md#52-지원-입력-형식) | Parser Golden | NH 문자 청구 parser | 정상 납부·유사 비결제 문장 | 정상 납부만 승인 | `T-PARSE-001` |
| [PARSE-COMMON-001](requirements.md#52-지원-입력-형식) | Parser Contract, Clock | 모든 parser 시간 Adapter | 서울/타 timezone, postedAt 있음·없음, 지연 재처리, 연말·연초 | 서울 postedAt 우선·주입 Clock fallback, 기기 timezone·실행 시각 무관 | `T-PARSE-TIME-001`, `T-PARSE-003` |
| [ING-SAVE-001](requirements.md#53-승인-저장) | Application, Security | submit authorization | 가구 없음·타 가구·유효 Actor | 저장 없음과 구분된 오류 | `T-ING-AUTH-001` |
| [ING-SAVE-002](requirements.md#53-승인-저장) | Application Contract | merchant/default category 조정 | mapping 있음·없음·도시가스·invalid category | mapping 우선, 도시가스 fixed, 그 외 default | `T-MER-ENRICH-001` |
| [ING-SAVE-003](requirements.md#53-승인-저장) | Application Contract | owner-scoped card resolve 소비 | 도시가스 고지서, 카카오톡 카드 승인, 본인 0·1·여러 건, 타 멤버 동일 카드, wildcard, 라벨 호환 | parser가 분류한 고지서만 카드 예외; 카카오톡 카드 결과를 포함한 나머지는 본인 `Eligible`일 때만 Ledger 호출, 타 멤버 상태 무관 | `T-CARD-001`, `T-CITYGAS-001` |
| [ING-SAVE-004](requirements.md#53-승인-저장) | Contract | 정규 카드 번호 반영 | 양쪽 token 있음·없음·wildcard·본인 최상위 후보 여러 건 | canonical evidence가 유일할 때 거래 표시에는 등록 카드의 끝 네 자리를 반영하고 원 마스킹 증거는 provenance에 유지한다. 확정할 수 없으면 `2*6*` 같은 네 자리 mask를 축약하지 않는다. | `T-CARD-001` |
| [ING-SAVE-005](requirements.md#53-승인-저장) | Domain, Emulator | fingerprint·Ledger 경합 | 같은 tuple 다른 카드/source, 동시 2회 | 카드/source 무관 거래 한 건 | `T-DUP-001` |
| [ING-SAVE-006](requirements.md#53-승인-저장) | Application, Client, Context Contract | creator 원자 저장·result 후속 효과 | creator 있음·없음, Created·editable Duplicate·Rejected·network 실패, Ledger Event 소비 | creator 없으면 Ledger write 없음, 거래와 creator가 함께 확정된 편집 ID에서만 QuickEdit, 지정 카드만 매핑된 수신자에게 iOS PWA 자동 푸시 | `T-ING-FOLLOWUP-001`, `T-ING-PROV-001` |
| [ING-SAVE-007](requirements.md#53-승인-저장) | Contract, Application, Emulator | CaptureProvenanceV1·Ledger lineage | 생성 후 편집·항목/월 분할·합치기, retry | 최초 원 증거·creator 원자 저장, 모든 파생에 같은 lineage, 편집 후에도 자동 수집 `source`·`cardType` 보존, 원문 비저장 | `T-ING-PROV-001`, `T-CAPTURE-LINEAGE-001` |
| [CAN-001](requirements.md#54-취소) | Application | immutable provenance와 candidate query | 가구 없음, mapping 있음·없음·승인 후 변경 | 가구 없으면 중단, 현재 mapping과 무관한 정규 원 가맹점 evidence로 조회(DEC-041) | `T-CAN-004` |
| [CAN-002](requirements.md#54-취소) | Domain, Application | 취소 검색 범위 | 일반·월 분할, 당일 seed 없음, 30일/31일 경계, 날짜 parse 실패 | 모든 후보 유형 30일 포함 검색, 실패 시 당일만 | `T-CAN-003` |
| [CAN-003](requirements.md#54-취소) | Domain Unit, Application | CancellationMatchPolicy | 유일한 완전 일치, merchant 불일치만 존재, 취소 선도착 후 승인, 완전 일치 동률 | 유일한 완전 일치만 취소 가능, 없음은 무변경 `NotFound`·보류 없음, 후속 승인은 정상 생성, 동률은 `NeedsConfirmation` | `T-CAN-002` |
| [CAN-004](requirements.md#54-취소) | Application, Emulator | `CancelCapturedLineage` 조정 | 일반 거래·월 분할·수정·합치기 lineage | 대상 lineage 전체 삭제와 다른 lineage 보존 결과 | `T-CAN-001` |
| [CAN-005](requirements.md#54-취소) | Emulator Integration | Ledger 원자 취소 | 중간 실패·stale version·callback retry | 전부 취소 또는 전부 유지, 성공 후만 완료 | `T-CAN-001` |
| [CAN-006](requirements.md#54-취소) | Firebase Adapter, Emulator | 원승인 증거와 전체 분할 계보 | 10,001원 승인→5,000원×2, 증거 없는 구형 그룹에 10,000·10,001·10,002원 취소 | 연결 그룹은 원본·미래 월분 모두 삭제, 증거 없는 그룹은 합계 차이와 무관하게 보존·NotFound, replay 무변경 | `T-CAN-006` |
| [CAN-007](requirements.md#54-취소) | Domain Unit, Application | CancellationLineagePolicy | 단일 미변경, 수정·분할, 다른 승인과 합치기, 불완전 legacy, 후보 없음·완전 일치 동률, commit 실패 | 현재 표시값이 아닌 provenance로 유일 lineage를 자동 취소하고 다른 lineage 복원, 불완전 lineage typed failure, 없음은 NotFound, 동률만 NeedsConfirmation, 실패는 전체 rollback | `T-CAN-LINEAGE-001` |

추가 Context contract test는 같은 idempotency key의 동일·상이 payload, receipt 완료 전 중단, Android·Shortcut 교차 채널 동시 fingerprint, balance 부분 실패, source Policy 교체 전후, transaction callback 2회 실행에서 외부 side effect 0회를 검증합니다.

모든 연도 없는 날짜를 다루는 Functions `PARSE-*` parser는 Shortcut과 동일한 `T-PARSE-003` fixture를 추가로 소비합니다. 1월의 `12/31`, 12월의 `01/01`, 같은 날짜의 미래 시·분, 윤년 `02/29`, 불가능한 월·일을 하나의 TypeScript 정책으로 검증합니다.

## 12. 미결정 사항과 구현 순서

다음은 Policy·Port로 격리했으며 구현 활성화 전 Human in the loop가 필요합니다.

- 수정·분할·합치기 파생 거래 자동 취소 범위는 [DEC-041](../../../../governance/decisions.md#dec-041)로 확정되었습니다. `CancellationLineagePolicy`는 유일한 완전 일치 lineage를 자동 선택하고 실제 전체 삭제·다른 lineage 복원은 Ledger에 위임합니다.
- 서버 terminal receipt는 [DEC-046](../../../../governance/decisions.md#dec-046)에 따라 30일 보존하고 업무 중복 방지 claim·tombstone은 Aggregate 수명주기를 따릅니다. 임시 진단 문서의 보존과 삭제는 [DEC-047](../../../../governance/decisions.md#dec-047)을 따릅니다. Android 로컬 Queue는 DEC-032, 취소 선도착은 DEC-031, 연도 추론은 DEC-029, timezone은 DEC-023으로 확정되었습니다.

DEC-066 전환은 (1) Functions raw 계약·서버 parser·내부 Capture 변환, (2) 새 raw callable 배포, (3) Android raw DTO·암호화 Queue·contract router, (4) Kotlin parser 운영 호출과 중복 구현 제거, (5) 새 APK 배포, (6) 전환 전 Queue가 소진되고 지원 최소 버전이 올라간 뒤 레거시 callable 제거 검토, (7) DEC-002 진단 Adapter 제거 순입니다.

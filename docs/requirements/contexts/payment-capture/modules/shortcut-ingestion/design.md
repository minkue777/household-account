# iOS Shortcut 지출 입력 모듈 상세 설계

> 설계 대상: [`IOS-001~017`](requirements.md#5-요구사항) 17개<br>
> 상위 Context: [Payment Capture](../../requirements.md)  
> 공통 형식: [모듈 상세 설계 규약](../../../../governance/module-design-standard.md)  
> 종단 흐름: [iOS Shortcut](../../../../system/flows.md#5-ios-shortcut)  
> 목표 아키텍처: [목표 Clean Architecture 설계](../../../../../architecture/target-clean-architecture.md#82-androidshortcut-결제-승인)
> 운영 구성: [Shortcut 런타임 구성](runtime-configuration.md)

## 1. 설계 목적과 추적성

이 문서는 Shortcut HTTP 입력의 transport 한도·인증·정규화·message parser·owner 증거·versioned 응답을 구현 가능한 계약으로 고정합니다. Shortcut Adapter는 입력 채널만 해석하고, 카드·가맹점 설정과 [DEC-003](../../../../governance/decisions.md#dec-003) 영속 중복은 공통 Payment Intake에 위임합니다. CORS는 인증과 분리하며 정적 공유 token을 목표 신뢰 경계로 유지하지 않습니다.

```text
HTTP request
  → Shortcut transport/schema/credential
  → shortcut-connection.v1이면 일회용 코드 교환 후 전송용 키를 한 번 반환하고 종료
  → 정규화한 message가 [가계부 연결 확인]이면 인증·한도 검증 후 HTTP 204로 종료
  → [카드알림] 표지와 제목 분리 → Android와 공통인 결제·안내 판정
  → 잔액 안내처럼 거래가 없는 분류 결과는 HTTP 204로 종료
  → 승인·취소만 CaptureEnvelope.v1으로 변환
  → Payment Intake 공개 Port
  → 거래 결과와 알림 결과를 구분해 응답
```

문자와 앱 알림은 Android와 같은 본문 파서로 해석합니다. 거래가 확인된 경우에만 `CaptureEnvelope.v1`을 만듭니다. 공급자를 확인하는 데 필요한 지갑 표기와 거래 금액을 구분하며 잔액은 저장하지 않습니다. Android 패키지명이나 게시 시각을 만들어 넣지 않습니다.

## 2. 모듈 경계와 책임

### 2.1 소유 책임

- POST·OPTIONS·허용 origin, versioned JSON schema, 유한 body/field/rate/quota와 scoped credential 검증
- Shortcut의 문자열·숫자·불리언·배열·객체 값 정규화
- 카드 승인·취소 message에서 observation 종류, 카드 라벨, 금액, 일시, 가맹점, 카드 token 추출
- 현재 owner 우선순위를 재현하는 `LegacyShortcutOwnerPolicy`와 DEC-028 전환 Adapter
- HTTP 요청·응답 DTO와 transport status mapper
- 동일 논리 HTTP retry에 안정적인 idempotency key 생성·전달
- 신규·중복 거래 결과와 알림 접수·전달 결과를 별도 필드로 관측
- 로그인한 가구원의 단축어 자동 연결, 기존 공용본의 키 발급·복사, 상태 조회와 폐기
- IOS-014가 허용한 앱 알림·문자의 파싱 실패 원문과 정규화 결과를 `notification_debug_logs`에 저장하는 임시 Diagnostic Adapter

### 2.2 위임 책임

- Payment Intake가 ActorContext, source 검증, Configuration resolve, fingerprint, receipt를 소유합니다.
- Payment Configuration이 인증된 현재 멤버 범위에서 등록 카드 일치 여부와 정규 카드 evidence를 판정합니다.
- Ledger가 Transaction과 fingerprint claim을 원자 저장합니다.
- 공통 Capture cancellation 경로가 취소 후보 조회·완전 일치·유일성 판정 뒤 Ledger의 lineage 원자 취소 Port를 호출합니다. Shortcut은 별도 취소 정책이나 직접 삭제를 구현하지 않습니다.
- Notifications가 멤버별 복수 활성 endpoint, 대상 계산, FCM endpoint별 단일 전송 시도·404+UNREGISTERED inactive 처리를 소유합니다.
- Access가 가구 존재·멤버십과 안정적인 memberId를 판정합니다.

Shortcut Adapter가 `expenses`, `registered_cards`, `fcmTokens` 물리 경로를 읽거나 쓰는 것은 목표 구조에서 금지합니다.

## 3. 공개 계약

### 3.1 HTTP wire contract

```ts
interface ShortcutConnectionRequestV1 {
  contractVersion: 'shortcut-connection.v1';
}

interface ShortcutRequestV1 {
  contractVersion: 'shortcut-payment.v1';
  message: unknown;
}

interface ShortcutResponseV1 {
  contractVersion: 'shortcut-payment-response.v1';
  commandId: string;
  transaction:
    | { kind: 'created'; transactionId: string }
    | { kind: 'duplicate'; existingTransactionId: string }
    | { kind: 'cancelled'; transactionIds: readonly string[] }
    | { kind: 'rejected'; code: string }
    | { kind: 'needsConfirmation'; candidates: unknown[] };
  notification: {
    state: 'queued' | 'delivered' | 'no-target' | 'failed' | 'unknown-provider-outcome' | 'permanent-failure' | 'not-requested';
    targetMemberId?: string;
    deliveryId?: string;
  };
}

interface ShortcutErrorResponseV1 {
  contractVersion: 'shortcut-payment-response.v1';
  error: {
    code: string;
    retryable: boolean;
  };
}

interface ShortcutIngressLimitsV1 {
  maxBodyBytes: number;
  maxMessageChars: number;
  maxIdempotencyKeyChars: number;
  rate: { maxRequests: number; windowSeconds: number };
  costQuota: { maxUnits: number; windowSeconds: number };
}

interface ShortcutCredentialClaimsV1 {
  credentialId: string;
  subjectUid: string;
  memberId: string;
  householdId: string;
  capabilities: readonly ['paymentCapture:submit'];
  issuedAt: string;
  keyVersion: string;
}

interface ShortcutCredentialRecordV1 extends ShortcutCredentialClaimsV1 {
  credentialVersion: number;
  secretHash: string;
  status: 'active' | 'revoked';
  lastUsedAt?: string;
  cardNotificationAt?: string;
  cardNotificationStatus?: 'recorded' | 'unregistered' | 'unsupported' | 'review';
  revokedAt?: string;
  replacedByCredentialId?: string;
}
```

결제 요청·응답 계약의 기준은 [요청 JSON Schema](../../../../../../contracts/schemas/payment-capture/shortcut-payment-request.v1.schema.json), [응답 JSON Schema](../../../../../../contracts/schemas/payment-capture/shortcut-payment-response.v1.schema.json), [비식별 golden fixture](../../../../../../contracts/fixtures/payment-capture/shortcut-payment-wire.v1.json)입니다. TypeScript 예시는 의미 설명용이며 필드 추가·삭제·version 변경은 schema와 producer/consumer 계약 테스트를 먼저 변경합니다.

`addExpenseFromMessage`는 JSON POST를 받아 `contractVersion`으로 `shortcut-connection.v1`(일회용 코드 교환)과 `shortcut-payment.v1`(결제·기존 연결 확인)을 구분합니다. OPTIONS는 허용 origin의 preflight 응답만 만들고 Application을 호출하지 않습니다. `ShortcutIngressLimitsV1`의 모든 값은 양의 유한 배포 config여야 하며 누락·0·무한이면 route 시작을 거부합니다. streaming body는 maxBodyBytes를 넘기기 전에 중단하고 field와 `Idempotency-Key`도 정규화·파싱 전에 길이를 제한합니다.

결제 요청은 `Authorization: Bearer <shortcutCredential>`을 사용합니다. [DEC-033](../../../../governance/decisions.md#dec-033)에 따라 credential claim은 credential ID, principal/member, household, `paymentCapture:submit` capability, 발급 시각과 key version을 가지며 정기 자동 만료는 두지 않습니다. 서버는 활성 상태와 현재 Membership을 매 요청 확인하고 원문 credential을 저장·로그하지 않습니다. CORS allowlist와 preflight 성공은 credential·Membership 검증을 대신하지 않습니다. `Idempotency-Key` header를 권장하고, 없으면 `credentialId + normalizedMessage`의 versioned hash를 Adapter가 생성합니다.

request body에는 householdId·createdBy·memberName·deviceOwner·owner를 넣지 않습니다. 서버는 검증한 claim의 memberId와 householdId로 ActorContext를 만들며, 호환 Adapter가 레거시 alias를 읽더라도 신원·가구 선택이나 권한 상승에 사용하지 않습니다. Membership 상실·가구 논리 삭제·명시적 폐기·재발급으로 교체된 키는 즉시 거부합니다.

### 3.1.1 설치와 자동 연결

설정의 가구원 초대 아래에 `iPhone 결제 자동 등록`과 `iOS 27부터 지원합니다.`를 표시합니다. 버전을 자동 판별해 차단하지 않습니다. [설치 링크 구성](runtime-configuration.md)에 따라 다음 두 경로 중 하나를 보여줍니다.

**프로젝트별 자동 연결**

1. `단축어 설치`는 서버 주소가 고정된 새 iCloud 공유본을 엽니다. 사용자는 `가계부 결제 자동등록` 이름으로 추가하거나 같은 이름의 단축어를 대치하고 앱 알림 자동화를 켭니다. 설치 질문은 없습니다.
2. 가계부에서 `자동 연결`을 누르면 로그인한 가구원의 `shortcut.prepare-connection.v1` 명령으로 5분간 한 번 쓸 수 있는 코드를 준비합니다. 처음에는 `{}`를 보냅니다. 활성 키가 있으면 `다시 연결` 확인 후 `{currentCredentialId, expectedVersion}`을 보냅니다. 이때 기존 키는 계속 유효합니다.
3. 웹은 `shortcuts://run-shortcut`으로 설치된 단축어에 코드만 전달합니다. 전환이 막힌 경우 `단축어 열기`로 유효한 코드를 다시 전달할 수 있습니다. 같은 명령을 재전송한 결과는 `alreadyPrepared`이며 코드가 포함되지 않습니다.
4. 단축어에서 사용자가 확인하면 서버에 `Authorization: Bearer <일회용 코드>`와 `{"contractVersion":"shortcut-connection.v1"}`을 POST합니다. 서버는 교환에 성공했을 때만 HTTP 200의 `text/plain` 응답으로 결제 전송용 키를 한 번 반환합니다. 결제 영수증·파서·원문 진단·거래·푸시 경로는 실행하지 않습니다.
5. 단축어는 전용 저장소에 키를 저장한 뒤 다시 읽어 `[가계부 연결 확인]` 요청을 보냅니다. 이 값은 iCloud로 동기화될 수 있습니다. 웹은 클립보드를 사용하지 않으며 결제 전송용 키를 받지 않습니다. 복귀 시 활성 키 ID가 바뀌고 새 키로 인증한 기록이 있을 때만 연결 완료를 표시합니다. 앱 알림 자동화가 켜져 있는지는 iPhone에서 따로 확인합니다.
6. 교환 전 취소되거나 코드가 만료되면 새로 준비합니다. 교환 성공 후 응답을 잃거나 단축어 저장에 실패하면 가계부에서 다시 연결합니다. 이전 키로 복귀하거나 원문을 다시 조회할 수 없습니다.

**기존 공용본**

자동 연결 링크가 없거나 기존 링크와 같을 때는 `키 발급 및 설치`로 `projectId|shortcutCredential` 한 줄을 복사해 설치 질문에 붙여 넣습니다. 복사에 실패하면 발급 직후에만 다시 복사할 수 있습니다. 재발급은 현재 키 ID와 버전이 일치할 때 기존 키를 즉시 폐기합니다. 같은 요청을 재전송하면 `AlreadyIssued`와 키 ID·버전만 반환합니다. 기존 문자 자동화도 유효한 키로 계속 전송할 수 있습니다.

두 방식 모두 사용자·가구·`paymentCapture:submit` 범위로만 전송할 수 있습니다. PWA 로그아웃으로 키를 폐기하지 않습니다. 아래 결제 응답에는 메시지·키 원문이나 내부 파서 스택을 포함하지 않습니다. `shortcut-payment-response.v1`에서 `transaction`과 `notification`을 구분합니다. `queued`는 실제 전달 성공을 보장하지 않습니다.

### 3.2 공개 Input Port

| 이름·종류 | 호출자 | 입력 | 결과 | 권한 | 일관성·멱등성 |
|---|---|---|---|---|---|
| `shortcut.prepare-connection.v1` 명령 | 웹 설정 | `{}` 또는 현재 키 ID·버전 | `prepared`와 코드·만료 시각 또는 `alreadyPrepared` | 로그인한 활성 가구원 본인 | 새 준비는 이전 대기 건을 교체하고 명령 재전송에는 코드를 주지 않음 |
| `shortcut-connection.v1` 교환 | iPhone 단축어 | 일회용 코드 | HTTP 200 `text/plain` 전송용 키 | 가구와 가구원 자격 재확인 | 코드 소비와 키 교체를 한 트랜잭션으로 처리 |
| `IssueShortcutCredential` Command | Web 설정 | 현재 SessionScope | 최초 `Issued(원문, credentialId, credentialVersion, 설치 URL)` 또는 재전송 `AlreadyIssued(credentialId, credentialVersion)` | Google 인증+활성 Membership의 자기 member | 활성 자격이 있으면 `AlreadyIssued`, 없으면 새 hash·원문 없는 receipt를 한 transaction으로 처리; 같은 key 재전송은 receipt 메타데이터만 재생 |
| `GetShortcutCredentialStatus` Query | Web 설정 | 현재 SessionScope | credentialId, credentialVersion, masked status, issuedAt, lastUsedAt, 선택적 cardNotificationAt·cardNotificationStatus | 같은 자기 member | 원문 반환 없음 |
| `RevokeShortcutCredential` Command | Web 설정 | credentialId, expectedVersion | `Revoked`·`AlreadyRevoked`·`NotFound` | 같은 자기 member | compare-and-set, 원문 불필요 |
| `ProcessShortcutRequestV1` Application | HTTP Adapter | 정규화된 message, 인증 정보, 요청 시각·멱등 키 | `ShortcutProcessResult` | scoped credential와 같은 가구 | 연결 확인은 204로 종료하고 동일 요청 키에 완료 결과 재생 |
| `ParseShortcutMessage` Domain Service | Application | 정규화된 message, `Clock`, `ZoneId` | 승인·취소, 외화 결제, 거래 없는 안내 또는 거부 사유 | 내부 | 순수 결정 함수 |
| `VerifyActorOwnedCard` Policy | Payment Intake | `ActorContext.actingMemberId`, card evidence | `Eligible`·`Ineligible`과 선택 canonical card evidence | 내부 | 타 멤버 카드는 조회하지 않으며 여러 본인 카드 일치도 거래를 거부하지 않음 |

HTTP Adapter는 결제 결과와 오류를 `shortcut-payment-response.v1`으로 반환합니다. 연결 확인이나 거래 없는 안내, 기기 키 가구의 `device-saved` 접수는 본문 없이 HTTP 204로 응답합니다. 잔액 안내는 `classified`로 종결하고 재전송 시 같은 결과를 반환합니다. 결제, 편집 알림, 진단 원문, 잔액 값은 남기지 않습니다. 이전 `balance-recorded` 응답도 204로 재생하며 잔액을 갱신하지 않습니다.

### 3.3 정규화 규칙

`normalizeShortcutValue(unknown)`은 다음 순서입니다.

1. string은 `trim`합니다.
2. number·boolean은 locale 비의존 `String(value)`로 변환합니다.
3. array는 각 원소를 재귀 정규화하고 빈 값을 제거해 줄바꿈으로 합칩니다.
4. object는 `string`, `text`, `value`, `plainText`, `PlainText` 순으로 첫 비어 있지 않은 string을 사용합니다.
5. 알려진 key가 없으면 안정적인 JSON 직렬화 결과를 사용하고 순환 참조·직렬화 실패는 빈 값입니다.
6. null·undefined는 빈 값입니다.

## 4. Domain 모델과 불변식

이 모듈은 영속 Aggregate가 없는 Inbound Adapter/Application 모듈입니다. Domain은 순수 parser 값과 Policy로 한정합니다.

### 4.1 `ShortcutCardMessageParserV1`

**앱 알림 (`IOS-016`)**

- 자동 연결용 공유본에는 문자 트리거나 문자 필터가 없습니다. 경기지역화폐 등 선택한 앱의 제목이나 본문이 있으면 전송합니다. 카카오톡만 본문에 `1,200원` 또는 `1200 원` 같은 원화 금액이 있어야 하며 제목만으로는 보내지 않습니다. 모든 앱에서 인증번호·비밀번호·보안 코드·OTP 등을 제외합니다. 금액이 포함된 대화나 광고도 전송될 수 있습니다.
- [단축어 입력 처리](../../../../../../functions/src/contexts/payment-capture/shortcut-ingestion/domain/policies/shortcutNotification.ts)는 첫 줄의 `[카드알림]` 표지를 제거하고 제목과 전체 원문, 최초 접수 시각을 전달합니다. 표지가 잘못 붙으면 거부합니다.
- 앱·문자·카카오톡은 [공통 결제 파서](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/paymentNotification.ts)에서 해석합니다. 단축어는 카드번호·시각·제목 형식을 다시 검사하지 않습니다. 공통 판정 결과를 승인·취소, 외화 결제, 금융 안내 또는 거부 응답으로 변환합니다.
- 경기지역화폐는 서비스명이나 지갑 표기를 확인한 뒤 `결제 완료 N원` 또는 `결제 취소 N원`과 본문의 가맹점을 읽습니다. 대전사랑카드와 여민전도 지원합니다. 보유 잔액을 거래 금액으로 사용하지 않으며 은행 입출금과 이체는 제외합니다.
- 거래 시각이 없는 지역화폐·간편결제 형식에는 최초 접수 시각을 사용합니다. 다른 기기에서도 같은 가구·분·금액·정규화 가맹점으로 관측하면 중복으로 처리합니다. 토스 엔화 결제는 Android와 같은 환산 및 원금 보존 규칙을 따릅니다.
- 공용 단축어의 앱 알림에는 앱 식별자가 없습니다. 삼성·하나카드 거래는 제목이 비어 있어도 제목 줄을 따로 분리하고, Android와 같은 카카오톡 메시지 구분 규칙으로 본문 한 건을 확인합니다. 대화방 이름, 대화 시각과 `[Web발신]`은 거래 근거로 쓰지 않습니다. 등록 카드의 실제 승인·취소와 같은 형식으로 전달한 메시지도 처리될 수 있습니다.
- 하나카드 앱 알림과 문자는 [같은 서버 파서](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/cards/hanaCard.ts)로 처리합니다. 괄호형 번호와 명의자, 일시불 금액, `MM/DD HH:mm`, 상태, 가맹점 다섯 행을 검증합니다. 거래액과 취소 여부는 [공통 하나카드 규칙](../android-payment-ingestion/requirements.md#추가-카드-알림-판정)을 따릅니다.
- 인증번호·광고·거절·누적액만 있는 알림과 한 건으로 확정할 수 없는 거래는 등록하지 않습니다. 일반 결제예정은 안내로 분류하며 국민카드 후불교통 이용 합계는 기존 공통 규칙을 따릅니다. 삼성의 음수 취소는 양수 원금으로 처리합니다.
- 미지원 형식은 `UNSUPPORTED_MESSAGE`(422)로 거부하고 설정에서 `unsupported` 상태와 지출 내역 확인 방법을 안내합니다. 진단 원문은 파서 개선에만 사용하며 새 파서를 추가해도 이전 알림을 소급 처리하지 않습니다. 기존 필터를 통과하는 새 형식은 서버 파서를 추가하면 이후 요청부터 같은 키와 v1 계약으로 처리할 수 있습니다.

**문자 (`IOS-003`)**

- 비어 있지 않은 첫 줄이 문자 전송 표지 `[Web발신]`이면 결제 본문에 포함하지 않습니다. 발신자 표기를 제외한 뒤에도 완전한 거래가 확인되어야 합니다.
- `([0-9,]+)원` 금액과 선택 일시불·할부·체크 표기를 읽고 양의 안전 정수 원 단위로 검증합니다. 삼성 취소 헤더의 표준 layout에 한해 금액 숫자 앞 단일 `-`를 제거해 같은 양수 검증에 전달합니다. 음수 승인은 취소나 양수 승인으로 바꾸지 않으며 0·-0·범위 초과·잘못된 부호는 거절합니다.
- parser는 카드 헤더의 동작 표지를 먼저 읽어 `approval`과 `cancellation`을 명시적으로 구분하며, 취소를 음수 승인이나 신규 지출로 바꾸지 않습니다.
- 입력 행은 CRLF·LF·CR과 iOS의 U+2028·U+2029를 같은 줄 경계로 정규화하고 BOM·zero-width 표시 문자를 제거합니다. 기본 형식은 `M/D HH:mm merchant`를 읽으며 실제 달력 날짜, `00..23` 시, `00..59` 분과 비어 있지 않은 merchant를 검증합니다. NH 카드 문자 형식은 `NH카드{마스킹번호}승인`과 `NH카드{마스킹번호}승인취소` 뒤의 선택적인 명의자 한 행과 금액 행, `M/D HH:mm`·가맹점 분리 행을 허용합니다. `승인취소`는 cancellation으로 분류하고 누적액이 아니라 취소 금액·발생 일시·가맹점·농협 카드 token을 evidence로 보존합니다. 롯데는 가맹점 우선·`금액 승인`·`명의자 롯데5*5*`·쉼표 없는 일시불 날짜 형식뿐 아니라 `[롯데카드]`·`명의자 07월 이용`·`교통카드 3건 3,200원 승인` 월 합계를 별도 layout으로 정규화합니다. 월 합계는 이용 월 마지막 날과 수신 시각으로 기록하고 가맹점에 건수를 남깁니다. KB는 `KB국민체크(1164)`·명의자·일시·금액·`가맹점 사용` 형식을 별도 layout으로 정규화합니다. 후행 누적액은 거래 금액이나 가맹점으로 사용하지 않으며 명의자 행은 Actor·creator 근거가 아닙니다. 바우처 이용·잔액 안내는 승인·취소로 해석하지 않습니다.
- 지원 헤더는 삼성·신한·국민·현대·롯데·하나·우리·BC·NH와 선택 숫자 token이며, NH의 `NH카드`·`NH농협카드` 문자 표기도 포함합니다. BC→비씨, NH 계열→농협으로 정규화합니다.
- 헤더가 없을 때 삼성으로 간주하는 현재 동작은 `LegacyShortcutCardMessageParserV1`에서만 characterization 합니다. 목표 parser는 DEC-030에 따라 카드사 헤더 누락을 `CARD_COMPANY_REQUIRED`, 미지원 헤더를 `UNSUPPORTED_CARD_COMPANY`로 거부하며 등록 카드·owner·FCM 정보로 카드사를 추정하지 않습니다.
- 연도 없는 월이 `currentMonth + 1`보다 크면 전년으로 추론하는 현재 동작은 `LegacyShortcutYearPolicy`로만 특성화합니다. 목표 parser는 DEC-029의 공통 `PaymentOccurrenceYearPolicyV1`에 월·일·시·분, `Clock`, `Asia/Seoul`을 전달하고 수신 LocalDateTime보다 미래가 아닌 가장 가까운 유효 연도를 받습니다. 같은 날짜라도 원문 시각이 수신 시각보다 뒤면 전년으로 내리며 미래 허용 오차는 없습니다.
- 카드 token은 `＊`, `*`를 `x`로 바꾸고 숫자·x만 남긴 마지막 네 자리입니다.

### 4.2 본인 소유 등록 카드 Policy

현재 동작을 보존하는 `LegacyShortcutOwnerPolicy`의 우선순위는 다음과 같습니다.

1. 요청 owner가 같은 가구의 현재 FCM owner로 확인되면 요청 owner
2. 카드 라벨·wildcard token이 맞는 첫 등록 카드 owner
3. 해당 카드사의 owner가 정확히 한 명이면 그 owner
4. 비어 있지 않은 요청 owner
5. `null`

FCM endpoint와 요청 owner는 멤버 신원의 원본이 아니며 Firestore 저장 순서도 소유자를 결정할 수 없습니다. 목표 `VerifyActorOwnedCard`는 [DEC-028](../../../../governance/decisions.md#dec-028)에 따라 `ActorContext.actingMemberId`를 필수 owner 범위로 `ResolveCard`에 전달합니다. Configuration은 이 멤버의 카드만 조회하고 다음 결과를 반환합니다.

- `Eligible(canonicalCardEvidence?)`: 본인 카드가 하나 이상 일치합니다. 하나의 카드를 입력 증거로 확정할 수 있을 때만 canonical evidence를 제공합니다.
- `Ineligible(CARD_NOT_REGISTERED_FOR_ACTOR)`: 본인 카드가 일치하지 않습니다. 타 멤버 카드의 존재 여부는 조회하거나 결과에 노출하지 않습니다.
- `Failure`: Repository·계약 장애이며 불일치로 축약하지 않습니다.

문자에 카드 번호가 없을 때 본인의 같은 카드사 카드가 한 장이면 그 카드를 canonical evidence로 확정합니다. 여러 장이면 `Eligible`이지만 특정 카드 하나를 저장 순서로 선택하지 않고 parser의 카드사 증거만 유지합니다. 번호가 있는 알림에서 본인 카드가 여러 개 일치하는 경우도 같은 원칙을 적용합니다. 레거시 owner alias는 호환 요청을 읽는 용도일 뿐 `actingMemberId`나 카드 조회 범위를 변경하지 않습니다. 전환 전에는 `LegacyShortcutOwnerPolicy` 결과와 새 결과를 shadow 비교하되 실제 목표 Writer에는 새 Policy만 사용합니다.

### 4.3 영속 중복

Shortcut parser와 HTTP Adapter는 영속 중복 query를 하지 않습니다. 공통 Intake가 가구·현지 날짜·시간·금액·정규 가맹점의 [DEC-003 fingerprint](../../../../../architecture/target-clean-architecture.md#102-결제-fingerprint)를 계산하고 Ledger가 claim과 거래 생성을 원자 commit합니다. 카드와 source는 fingerprint에 포함하지 않습니다.

## 5. Application Use Case 상세

`shortcut-connection.v1` 교환은 결제 처리기 앞에서 분기합니다. Origin이 없는 단축어의 JSON POST만 허용합니다. 본문은 512바이트 이내이고 `contractVersion` 외 필드는 허용하지 않습니다. IP별 제한과 코드 검증을 거친 뒤 교환 결과만 반환합니다. 아래 절차는 `shortcut-payment.v1`에 적용합니다.

### 5.1 `ProcessShortcutRequestV1`

1. HTTP Adapter가 OPTIONS를 처리하고 POST 외 method는 Application을 호출하지 않고 405로 종료합니다.
2. 허용 origin을 preflight/응답 header 정책으로 평가하되 이를 인증 결과로 사용하지 않습니다. JSON content type, streaming body byte 상한과 contract version을 검증합니다.
3. `message`와 `Idempotency-Key`의 길이를 검사하고 정규화합니다. 빈 메시지는 거부합니다. IP별 호출 한도를 적용합니다.
4. credential의 활성 상태·폐기·버전·권한과 현재 가구·Membership을 확인하고 인증된 사용자와 가구로 `ActorContext`를 만듭니다.
5. credential별 호출 한도와 비용 quota를 적용하고 초과하면 429로 종료합니다.
6. 정규화한 `message`가 `[가계부 연결 확인]`과 일치하면 결제 receipt, 파싱, Intake, 원문 진단 없이 HTTP 204를 반환합니다. 기존 공용본에서는 발급 직후 연결 정보를 다시 복사할 수 있는 동안에만 앱 복귀 시 자격을 조회합니다. 사용되거나 교체·폐기된 키는 다시 복사할 수 없도록 합니다.
7. 파서는 승인·취소 정보와 지역화폐 잔액 안내를 구분합니다. 단순 안내는 파싱 실패로 분류하지 않습니다. 토스 엔화 결제는 Android와 같은 환산 규칙으로 결제일 이전 또는 당일의 환율을 적용합니다. 최초 등록한 원화 금액과 엔화 원금, 적용 환율을 보존합니다. 파서가 거부하면 IOS-014에 따라 진단 저장을 시도합니다. 원문은 Domain DTO·receipt·Event·일반 로그·HTTP 응답에 넣지 않습니다.
8. Shortcut Adapter는 body 값으로 owner를 결정하지 않고 카드와 비교하거나 최종 owner를 선택하지 않습니다. 호환 진단이 필요하면 Facade가 비식별 parity metric만 남기고 alias 원문을 Application에 전달하지 않습니다.
9. 공통 `CaptureEnvelope.v1`에 observation ID, `originChannel=ios-shortcut`, `sourceEvidence.kind=ios-shortcut-credential`과 credentialId의 비가역 hash, parser ID/version을 넣습니다. `paymentObservation`에는 승인·취소와 검증된 `localCurrencyType`을 담습니다. 구버전 복합 요청의 거래 ID와 지문을 대조할 때만 원문의 잔액 표기를 일시적으로 사용합니다.
10. 같은 command envelope로 `SubmitCaptureEnvelopeV1`을 한 번 호출합니다. Payment Intake는 `ActorContext.actingMemberId` 범위로 Configuration의 `ResolveCard`를 호출하며 Shortcut Adapter는 Configuration/Ledger를 따로 호출하지 않습니다.
11. 본인 등록 카드가 하나도 일치하지 않으면 거래·알림을 만들지 않습니다. 하나 이상 일치하면 `creatorMemberId=ActorContext.actingMemberId`로 고정합니다. 본인 카드 여러 건 일치는 승인 생성이나 취소 제출의 거부 사유가 아닙니다. 기기 키 가구는 확인된 승인을 바로 기록합니다. 기존 내역 대조가 필요한 취소 등 즉시 확정할 수 없는 거래만 접수 영수증에 암호화해 보관하고 기기 연결 후 처리합니다. 재시도가 필요한 일시 장애는 HTTP 503으로 응답합니다.
12. approval observation은 기존 생성·DEC-003 중복 경로에서 `Created`와 `Duplicate`를 분리합니다.
13. cancellation observation은 `CaptureTransactionGateway`가 공통 `CaptureLedgerPersistencePort.cancel`에 위임합니다. 이 Port 뒤에서 DEC-012 완전 일치와 후보 유일성, DEC-031 `NotFound`, DEC-041 lineage 전체 원자 취소를 적용하며 Shortcut Adapter는 원장 조회·삭제 또는 후속 실승인 금액을 근거로 한 가승인 추정 취소를 하지 않습니다.
14. 신규 승인 거래 알림은 Ledger Outbox Event가 Notifications로 전달하며 creator 본인의 활성 iPhone endpoint만 대상으로 편집 링크를 만듭니다. HTTP response는 `queued`와 실제 `delivered`를 구분합니다.
15. 중복 승인 거래의 호환 알림은 Payment Intake가 receipt와 함께 한 번 기록한 `CaptureDuplicateObserved.v1`의 `followUp` 결과를 응답에 매핑합니다. Shortcut Adapter가 Notifications나 FCM을 직접 호출하지 않습니다.

### 5.2 입력 검증과 typed error

| 검증 | 실패 code | HTTP mapping |
|---|---|---|
| POST 외 method | `METHOD_NOT_ALLOWED` | 405 |
| JSON 이외 content type | `UNSUPPORTED_MEDIA_TYPE` | 415 |
| 지원하지 않는 contract version | `UNSUPPORTED_CONTRACT_VERSION` | 400 |
| streaming body byte 상한 초과 | `PAYLOAD_TOO_LARGE` | 413 |
| message·레거시 alias·idempotency key 길이 상한 초과 | `FIELD_TOO_LONG` | 400 |
| IP·credential rate/cost quota 초과 | `RATE_LIMITED`, `QUOTA_EXCEEDED` | 429 + 선택 Retry-After |
| credential 없음·서명 불일치 | `AUTH_REQUIRED` | 401 |
| credential 폐기·key version 불일치 | `CREDENTIAL_REVOKED`, `CREDENTIAL_KEY_VERSION_INVALID` | 401 |
| 타 가구·capability 없음 | `HOUSEHOLD_FORBIDDEN` | 403 |
| message 필수값·wire schema 불일치 | `REQUIRED_FIELD`, `INVALID_CONTRACT` | 400 |
| 0·음수·NaN·overflow 금액 | `INVALID_AMOUNT` | 422 |
| 실제 달력 날짜·시간 아님 | `INVALID_DATE`, `INVALID_TIME` | 422 |
| parser 불일치 | `UNSUPPORTED_MESSAGE` | 422 |
| 문자 카드사 헤더 누락·미지원 | `CARD_COMPANY_REQUIRED`, `UNSUPPORTED_CARD_COMPANY` | 422 |
| 달력상 불가능한 월·일 | `INVALID_DATE` | 422 |
| 본인 소유 등록 카드 불일치 | `CARD_NOT_REGISTERED_FOR_ACTOR` | 422 |
| 같은 idempotency key의 다른 payload | `IDEMPOTENCY_PAYLOAD_MISMATCH` | 409 |
| 거래 저장 또는 환율 조회 일시 장애 | `PAYMENT_INTAKE_TEMPORARILY_UNAVAILABLE` | 503, 재시도 가능 |

### 5.2.1 앱 알림·문자 파싱 실패 원문 진단

[DEC-002](../../../../governance/decisions.md#dec-002)와 [DEC-047](../../../../governance/decisions.md#dec-047)에 따라 자격과 현재 가구원을 검증한 뒤 `[카드알림]` 앱 알림 또는 문자 파서가 거부 사유를 반환한 경우에만 진단을 시도합니다. KB Pay 알림, 민감정보가 감지된 입력, 연결 확인, 인증·인가 실패, 파싱 전 요청 형식 오류는 제외합니다. 파서가 성공하면 카드 미등록·중복·후속 처리 장애로 지출이 생성되지 않아도 진단을 호출하지 않습니다.

`notification_debug_logs` 문서는 다음 최소 schema를 가집니다.

| 필드 | 의미 |
|---|---|
| `source` | 고정값 `ios-shortcut` |
| `fullText` | parser에 전달되기 전 요청의 exact raw message. 개행·제로폭 문자·비표준 공백을 정규화하지 않고 보존 |
| `normalizedText` | 같은 요청에 `ShortcutValueNormalizer`와 parser 입력 정규화를 적용한 결과 |
| `householdId`, `memberId` | 인증으로 확정된 Actor scope. 요청 body alias를 사용하지 않음 |
| `payloadHash` | parser payload의 결정적 비가역 hash |
| `credentialIdHash` | 원문 credential이 아닌 안정적인 비가역 credential 식별 hash |
| `parserOutcome` | 고정값 `rejected` |
| `parserRejectionCode` | 파서의 거부 사유 코드 |
| `collectedAt`, `requestedAt` | 서버 수집 시각과 요청 기준 시각 |

저장은 `ShortcutMessageDiagnosticPort`를 통한 best-effort 작업입니다. 파서가 거부하면 완료 기록 저장과 병렬로 진단을 시작합니다. [요청 처리기](../../../../../../functions/src/contexts/payment-capture/shortcut-ingestion/application/shortcutHttpRequestProcessorApplication.ts)는 진단 완료와 무관하게 업무 결과를 확정합니다. 진단 시작부터 최대 500ms만 기다리며 서버 요청 수신 후 30초의 HTTP 시간 한도에서 응답용 1초를 남깁니다. 이미 대기 한도가 지났다면 진단이 HTTP 응답을 붙잡지 않습니다. 이 제한은 진단에만 적용하며 거래 저장과 완료 기록은 계속 기다립니다. 응답 후 진단 저장이 이어지거나 성공한다고 가정하지 않습니다.

진단 실패·지연은 HTTP status나 typed 결과를 바꾸지 않고 거래 재시도나 추가 알림을 일으키지 않습니다. [시간 경계 검사](../../../../../../functions/test/adapters/payment-capture/shortcut-retry-receipt-production.test.ts)와 [HTTP·Firestore 통합 검사](../../../../../../functions/test/integration/firebase/capture-financial-flow.integration.test.ts)는 승인·거부와 재전송의 결과, 완료 기록, 원장 및 이벤트 수를 확인합니다.

같은 자격으로 같은 원문을 다시 보내면 한 문서에 병합합니다. 문서 ID는 `ios-shortcut-parser-rejection`, `credentialIdHash`, `rawMessageHash`를 NUL로 구분해 SHA-256으로 계산합니다. Cloud Logging에는 결과 code와 비민감 correlation만 남기고 `fullText`·`normalizedText`·Actor 원문을 기록하지 않습니다. 문서는 관리자·진단 역할만 읽을 수 있습니다. 재전송으로 같은 문서가 갱신되면 기존 검토 결과로 삭제하지 않습니다.

### 5.3 신규·중복 알림 결과

거래 결과와 알림 결과는 독립 필드입니다. 신규 `Created`는 Ledger의 `TransactionRecorded.v1`이 commit되었으면 `queued`, Notifications 전달 완료를 조회했을 때만 `delivered`입니다. `Duplicate`는 공통 Capture 결과의 `followUp.outboxQueued(CaptureDuplicateObserved.v1, eventId)`를 `queued`로 매핑하며, 대상 없음·일시·영구 실패 같은 후속 상태는 Notifications의 `GetDeliveryStatus` 결과로만 갱신합니다. [DEC-013](../../../../governance/decisions.md#dec-013)의 iPhone 생성자 수신 정책은 Notifications의 `TransactionCreatedNotificationPolicy`가 소유하고 Shortcut은 endpoint를 계산하지 않습니다.

Shortcut 응답 조정기는 `Created`이면 `producer=household-finance.ledger`인 `TransactionRecorded.v1`, `Duplicate`이면 `producer=payment-capture.intake`인 `CaptureDuplicateObserved.v1`의 **이미 원자 commit된 source event receipt**만 소비합니다. event 종류·transaction ID·creator가 거래 결과와 일치할 때 typed 응답 receipt를 멱등 기록하며, Shortcut Ingestion이 이 단계에서 Transaction이나 Outbox Event를 다시 생성하는 것은 금지합니다. source event가 아직 없거나 상관관계가 다르면 대체 Event를 합성하지 않고 소비를 보류·거부합니다.

### 5.4 현행 HTTP 응답과 폐기된 호환 설계

현행 공개 응답의 단일 원본은 [`shortcut-payment-response.v1` Schema](../../../../../../contracts/schemas/payment-capture/shortcut-payment-response.v1.schema.json)와 실제 [`shortcutHttpInboundHandler`](../../../../../../functions/src/contexts/payment-capture/shortcut-ingestion/adapters/in/http/shortcutHttpInboundHandler.ts)입니다. 거래의 `Created`·`Duplicate` 결과와 `notification` 상태를 분리하고 최상위 `success`·`duplicate`·`notificationSent`·`targetOwner`는 반환하지 않습니다. `T-IOS-COMPAT-001`은 실제 HTTP 생성·중복 요청을 통해 이 버전과 응답 구조를 검증합니다.

폐기된 호환 설계: 이전 문서는 `ProcessShortcutRequestV2` 결과를 `LegacyShortcutResponseMapper`가 구형 필드로 바꾸고 실제 `delivered`만 `notificationSent=true`로 표현하는 한시적 창을 계획했습니다. 그러나 이 mapper는 현재 배포 bootstrap/HTTP 실행 경로에 연결되지 않았고 활성 legacy client 호환 창도 없습니다. 과거 계획의 출처를 보존할 뿐 현재 동작이나 검증 완료로 계산하지 않습니다. 그 독립 모델만 호출하던 계약 테스트는 제거하며, 이를 통과시키려고 새 legacy 응답 기능을 만들지 않습니다.

## 6. Port 설계

| Output Port | 책임 | fixture·실패 |
|---|---|---|
| `ShortcutCredentialPort` | credential 서명·활성 상태·폐기·key version·uid/member/가구/capability scope 검증 | valid, revoked, wrong signature/key/member/household/capability |
| `ShortcutIngressLimitPort` | 환경별 양의 유한 body/field/key/rate/quota config | missing, zero, infinity, boundary |
| `ShortcutRateLimitPort`, `ShortcutQuotaPort` | coarse IP와 credential별 호출·비용 window claim | allowed, exhausted, parallel boundary |
| `MembershipQueryPort` | 가구 존재·상태·Actor/member 관계 | active, deleted, purging, missing, forbidden |
| `PaymentIntakePort` | approval·cancellation `SubmitCaptureEnvelopeV1` 호출 | Created, Duplicate, Cancelled, cancellation NotFound·NeedsConfirmation, Conflict, retryable, contract drift |
| `LegacyOwnerEvidencePort` | 전환 중 FCM owner·이름 기반 증거를 읽는 호환 Adapter | 목표 전환 후 제거; 신원 권위로 사용 금지 |
| `NotificationDeliveryStatusPort` | Capture/Ledger가 반환한 Event ID의 후속 전달 상태 조회 | no-target, queued, delivered, partial, failed, unknown, permanent; 알림 생성 명령은 제공하지 않음 |
| `Clock`, `IdGenerator`, `HashingPort` | 연도, command/observation ID, legacy idempotency hash | timezone·연말 fixture |
| `ObservabilityPort` | credential ID hash, parser version, result code | message·credential·token 원문 금지 |
| `ShortcutMessageDiagnosticPort` | IOS-014의 허용된 파싱 실패만 §5.2.1에 따라 `notification_debug_logs`에 저장 | 파싱 성공 시 호출하지 않으며 저장 오류·시간 초과가 HTTP·업무 결과를 변경하지 않음 |

Application은 Firebase Admin, Express Request/Response, FCM SDK를 import하지 않습니다.

## 7. 저장·트랜잭션·동시성

Shortcut 모듈 자체에는 Canonical 영속 Aggregate가 없습니다. 요청의 멱등성은 Payment Intake의 `CaptureSubmissionReceipt`, 거래와 중복 claim은 Ledger가 저장합니다.

- 같은 idempotency key·payload hash는 저장된 typed 결과와 같은 downstream key를 재생합니다.
- `shortcutConnections`는 가구별 본인 문서에 코드의 HMAC과 만료 시각, 사용자·가구 및 준비 당시 키 ID·버전을 저장합니다. 동일 사용자가 다시 준비하면 이전 코드는 무효입니다. 서버는 `codeHash` 조회 결과가 정확히 한 건인지, 경로와 소유자가 맞는지, 5분 이내인지, 가구와 멤버십이 활성인지, 키 ID와 버전이 그대로인지 확인합니다.
- 교환 트랜잭션은 기존 활성 키 폐기, 새 키의 해시와 권한 저장, 활성 키 포인터 갱신, 대기 문서 삭제를 함께 확정합니다. 동시 교환은 한 건만 성공하며 만료 여부는 TTL 삭제 시점과 별개로 검사합니다.
- 기존 공용본의 credential 발급 receipt는 `Issued`의 credentialId·credentialVersion·결과 code만 저장합니다. 같은 발급 key 재전송은 `AlreadyIssued`로 매핑하고 원문을 재생하거나 새 자격을 만들지 않습니다. 사용자가 새 key로 재발급할 때만 새 hash 저장과 기존 활성 credential 폐기를 한 transaction으로 수행합니다.
- 앱 알림의 HTTP receipt를 마칠 때 같은 트랜잭션에서 활성 키의 최신 수신 시각(`cardNotificationAt`)과 `cardNotificationStatus`를 갱신합니다. 생성·중복·취소와 기기 키 가구의 `device-saved` 접수는 `recorded`, 본인 카드 불일치는 `unregistered`, 미지원 형식은 `unsupported`, 취소 대상 확인이나 재시도가 필요하면 `review`입니다. 잔액 전용 등 `classified` 결과, 이전 요청의 늦은 완료, 문자와 연결 확인은 최신 알림 상태를 덮어쓰지 않습니다.
- `notification_debug_logs`의 파싱 실패 진단 문서는 업무 transaction·멱등 receipt와 분리합니다. 보존과 삭제는 DEC-002·047을 따릅니다.
- 같은 key의 다른 payload는 parse 이후라도 Ledger와 Notifications를 호출하지 않습니다.
- 같은 DEC-003 tuple의 Android·Shortcut 동시 요청은 Ledger fingerprint claim 경합으로 거래 한 건이 됩니다.
- 알림 요청은 transaction 안에서 FCM을 호출하지 않습니다. duplicate 호환 Event ID와 Outbox append는 Payment Intake가 `captureReceiptId:duplicate-notification:targetMemberId`에서 결정적으로 만들고 receipt Unit of Work에 포함합니다.
- Legacy Adapter만 기존 `expenses` DTO의 `source=ios-shortcut`, 빈 memo, 기본 category, 필수 creatorMemberId를 legacy `createdBy`에도 매핑합니다. Canonical 거래에는 parser evidence로 만든 완성 `cardDisplay`(예: `삼성(1876)`)를 저장하고, 기존 Web Read Model과 함께 운영하는 동안에는 같은 완성 표시 문자열을 legacy `cardLastFour`에도 기록합니다. 이 필드는 호환 표시 슬롯이지 숫자 네 자리 Domain 사실이 아닙니다. 1876의 레거시 `cardType`도 Adapter에서만 기록하며 목표 V2 Domain은 공개하지 않습니다.
- HTTP 응답은 공개 v1 Schema를 그대로 유지합니다. 별도의 legacy Facade/response mapper를 운영하는 호환 창은 없습니다.

## 8. Event·Projection·외부 연동

- approval `Created`의 거래 알림은 Ledger의 `TransactionRecorded.v1` Outbox를 Notifications Inbox가 소비하며 creator 본인의 iPhone endpoint에만 편집 링크를 보냅니다.
- cancellation은 공통 Capture·Ledger 경로가 `CapturedLineageCancelled.v1`을 원자 commit하며 Shortcut은 별도 취소 Event를 중복 발행하지 않습니다.
- `CaptureDuplicateObserved.v1`의 유일 producer는 Payment Capture Intake입니다. Notifications는 이를 새 거래 Event로 해석하지 않고 duplicate template intent로 변환하며, 같은 receipt 재시도는 같은 Event·delivery key로 한 번만 전송됩니다.
- HTTP 응답은 알림 delivery를 기다리느라 거래 성공을 실패로 바꾸지 않습니다. `GetDeliveryStatus`가 필요한 경우 `deliveryId`를 반환합니다.
- Shortcut message 원문은 Event, Outbox, receipt, 알림 payload, 일반 로그에 포함하지 않습니다. 유일한 예외는 IOS-014의 앱 알림·문자 파싱 실패 진단을 위한 관리자 전용 임시 `notification_debug_logs`입니다.
- 같은 비식별 거래를 Android와 단축어의 앱 알림·문자·카카오톡으로 전달하여 거래 유형, 금액, 일시, 가맹점, 카드 근거와 중복 처리를 비교합니다.

## 9. 오류·보안·관측성

[보안 경계](../../../../cross-cutting/security-privacy.md)에 따라 다음을 적용합니다.

- 결제 전송용 키는 사용자·가구·권한 단위로 발급하며 정기 만료되지 않습니다. 원문은 최초 발급 또는 교환 성공 시 한 번만 제공하고 코드·로그·영수증에 남기지 않습니다. 일회용 연결 코드는 5분 뒤 만료됩니다.
- credential의 household/member claim과 서버가 조회한 현재 Membership·ActorContext가 일치해야 합니다. 목표 request body에는 비교할 householdId가 없으며 레거시 alias가 있더라도 무시합니다.
- CORS는 배포 환경 allowlist이며 `*`를 사용하지 않습니다. CORS 허용은 인증 결과가 아니고 OPTIONS는 업무 Application을 호출하지 않습니다.
- POST JSON/version만 허용하고 body·field·idempotency key를 읽기·파싱 전에 유한하게 제한하며 IP·credential rate limit과 비용 quota를 둡니다.
- ingress limit이 누락·0·무한이면 fail-open하지 않고 route 배포/시작을 실패시킵니다.
- owner는 요청 문자열만으로 확정하지 않고 Access·Configuration evidence를 사용합니다.
- 파싱 실패 응답에 원문을 echo하지 않습니다.
- Admin SDK가 Rules를 우회하므로 모든 Application 경로에서 Membership을 검증합니다.
- HTTP 인증 진단은 Authorization 원문·credential ID를 기록하지 않고 `missing`, `malformed`, `credential-format-valid` 형태와 최종 HTTP status·typed error code만 구조화 로그로 남깁니다.
- Shortcut은 관리자 전용 `notification_debug_logs`에 IOS-014의 파싱 실패 원문과 정규화 결과만 저장합니다. 민감정보가 감지된 입력과 키 원문은 수집하지 않습니다.

관측 필드는 command ID, credential subject hash, household hash, parser/version, normalized input kind, transaction result, notification state, delivery attempt count, latency입니다. 인증 실패, schema 실패, parser 실패, duplicate, notification no-target/failed/unknown/permanent를 별도 metric으로 둡니다.

## 10. 목표 패키지 구조

```text
functions/src/contexts/payment-capture/shortcut-adapter/      # 목표
  domain/
    shortcut-value-normalizer.ts
    shortcut-card-message-parser.ts
    shortcut-year-policy.ts
  application/
    process-shortcut-request-v1.ts
    ports/in/
    ports/out/
  adapters/in/http/
    shortcut-request-v1-handler.ts
  adapters/out/credential/
  public.ts

contracts/
  schemas/commands/shortcut-payment-v1.json                  # 목표
  schemas/read-models/shortcut-payment-response-v1.json
  fixtures/shortcut-payment-messages/
```

공통 Payment Intake 구현은 `functions/src/contexts/payment-capture/intake/`에 있고 Shortcut은 연도 정책과 카드사 알림 파서를 각 모듈의 `public.ts`에서 가져옵니다. DEC-028의 `VerifyActorOwnedCard` 조정은 Intake Application에 배치하고 실제 카드 매칭은 Payment Configuration 공개 Port에 위임합니다. Shortcut Adapter가 Configuration Port를 별도로 소비하거나 parser를 Intake·Android에 복사하지 않습니다.

## 11. 테스트 설계

### 현행 설치 책임과 검증 경계

[설정 화면](../../../../../../web/src/components/settings/ShortcutSettings.tsx)은 [웹의 설치 링크 선택](../../../../../../web/src/features/payment-capture/application/shortcutCredentials.ts)에 따라 자동 연결과 기존 설치 방식을 구분합니다. [서버 명령](../../../../../../functions/src/bootstrap/commands/shortcutCredentialHouseholdCommandHandlers.ts)은 연결 준비 또는 기존 발급을 처리하고 [단축어 HTTP 함수](../../../../../../functions/src/bootstrap/firebaseShortcutHttp.ts)는 코드 교환과 결제 요청을 분리합니다.

웹 테스트는 설치 링크 선택, 단축어 실행 URL, 복귀 시 상태 확인과 기존 복사 경로를 검증합니다. [단축어 E2E](../../../../../../web/e2e/shortcut-ingestion.spec.ts)의 HTTP 요청으로 실제 iCloud 공유본이나 iPhone 자동화까지 검증할 수 없습니다. 기기에서 설치 질문 유무, 앱 선택, 자동화 권한, 단축어 저장 후 재실행과 실제 알림 수신을 별도로 확인합니다.

| 요구사항 ID | 테스트 수준 | 테스트 대상 | 핵심 fixture/경계값 | 관찰 결과 | Canonical 테스트 ID |
|---|---|---|---|---|---|
| [IOS-001](requirements.md#5-요구사항) | Contract, Application | HTTP method·필수값·parse 분기 | POST/OPTIONS/GET, 빈 message, body의 legacy household/owner alias, 비지원 message | 입력·인증·parse 오류가 구분되고 body alias는 Actor를 바꾸지 않으며 저장 없음 | `T-IOS-002`, `T-IOS-003`, `T-IOS-SEC-002` |
| [IOS-002](requirements.md#5-요구사항) | Domain Unit | value normalizer | string·number·boolean·nested array·known/unknown object·순환 객체 | 규칙별 결정 문자열 또는 빈 값 | `T-IOS-004` |
| [IOS-003](requirements.md#5-요구사항) | Parser Golden | message parser | 지원 라벨·금액·M/D HH:mm·merchant, NH카드 마스킹 `승인`·`승인취소` 헤더·별도 명의자·일시·가맹점 행·총누적, 헤더 누락·미지원 | 승인·cancellation evidence snapshot과 원 금액·가맹점·농협 token; NH 명의자는 creator로 사용하지 않음; 목표 parser는 누락·미지원 거부, legacy만 삼성 fallback | `T-PARSE-004`, `T-IOS-CANCEL-001` |
| [IOS-004](requirements.md#5-요구사항) | Domain, Contract | year Policy | 1월 clock+12월 message, 경계 current+1/current+2 | legacy/합의 Policy의 명시 결과 | `T-PARSE-003` |
| [IOS-005](requirements.md#5-요구사항) | Domain, Application | owner Policy 전환 | 레거시 요청 owner 유효/무효, 타 멤버 wildcard 일치 | 레거시 결과는 특성화만 하고 목표 Writer는 Actor 범위만 사용 | `T-IOS-OWNER-LEGACY-001` |
| [IOS-006](requirements.md#5-요구사항) | Domain, Context Contract | DEC-003 fingerprint | 같은 tuple 다른 카드/source·실제 동시 입력 | 후속 거래 `Duplicate`, 거래 한 건 | `T-DUP-001` |
| [IOS-007](requirements.md#5-요구사항) | Application, Legacy Mapper | 거래 초안·호환 저장 | 본인 카드 0·1·여러 건, 타 멤버 동일 카드, 1876/번호 없음 | 본인 카드 1건 이상이면 Actor creator로 저장, 타 멤버 상태 무관, 임의 카드 선택 없음 | `T-CARD-001` |
| [IOS-008](requirements.md#5-요구사항) | Context Contract, Integration, E2E | 공개 typed v1 응답과 Ledger Outbox 알림 | Created, creator의 iOS·Android·desktop endpoint 혼재, 다중 active iPhone, FCM 성공·지연·실패 | Payment Capture는 creator+capability만 발행하고 Notifications가 creator의 active iPhone만 선택, 다른 가구원 제외, 거래와 delivery 상태 분리 | `T-IOS-NOTIFY-001`, `T-IOS-COMPAT-001` |
| [IOS-009](requirements.md#5-요구사항) | Application, Integration, E2E | duplicate Notification Intent와 실제 HTTP typed v1 응답 | 실제 승인·중복 요청, target 0·1, delivery 성공·failed·unknown·permanent, 요청 재실행 | 새 거래 없음, event·delivery 멱등, 공개 응답 버전 고정·transaction/notification 분리·최상위 legacy 4개 필드 없음 | `T-IOS-NOTIFY-002`, `T-IOS-COMPAT-001` |
| [IOS-010](requirements.md#5-요구사항) | Contract, Security, Emulator | 인증·가구·금액·달력 검증 | 무인증·타 가구·0·NaN·overflow·2/30·24:00·임의 owner | 권한/field 오류와 모든 저장소 변경 없음 | `T-IOS-002`, `T-IOS-SEC-001` |
| [IOS-011](requirements.md#5-요구사항) | Emulator, Concurrency | Intake receipt·Ledger claim | 동일 요청 동시 2회, callback retry, receipt 완료 전 중단 | 거래 한 건·같은 결과 재생·알림 멱등 | `T-IOS-001` |
| [IOS-012](requirements.md#5-요구사항) | Contract, Security I | HTTP Adapter·Ingress limit | POST/GET/OPTIONS, JSON/기타, version, byte/field/key 경계, CORS-only, rate/quota 병렬 경합 | 허용 POST만 Application 한 번, 나머지는 안정 status/code와 downstream 0회 | `T-IOS-003`, `T-IOS-SEC-002` |
| [IOS-013](requirements.md#5-요구사항) | Contract, Security, UI | 자동 연결과 기존 키 발급 | 준비·중단·만료·코드 교체·명령 재전송·동시 교환·사용자 자격 상실, 기존 설치·재발급 | 준비 시 기존 키 유지, 교환 성공 한 건만 코드 소비·이전 키 폐기·새 키 원문 단회 응답, 결제 처리 없음, 링크 미설정 시 기존 복사와 문자 호환 | `T-IOS-SEC-002`, `T-IOS-INSTALL-001`, `T-IOS-CANCEL-001` |
| [IOS-014](requirements.md#5-요구사항) | Application, Adapter Integration, Security E2E | `ShortcutMessageDiagnosticPort`와 관리자 전용 저장소 | 앱 알림·문자의 파싱 성공·거부 및 재전송, 민감정보, 인증·입력 오류, CRLF·제로폭·비표준 공백, 저장 시간 초과·오류 | 허용된 파서 거부만 자격·원문별 한 문서에 원문과 정규화 결과·거부 사유 보존, 일반 로그·응답 원문 없음, 저장 실패 전후 HTTP 결과와 후속 호출 동일 | `T-IOS-DIAG-001` |
| [IOS-015](requirements.md#5-요구사항) | Context Contract, Application, Emulator | Shortcut cancellation 분기와 공통 Capture cancellation Port | NH 140,000원 승인·같은 금액 승인취소·78,000원 후속 승인, 원거래 없음, 완전 일치 복수, 수정·분할 lineage | 취소는 승인 생성 Port를 호출하지 않고 공통 cancellation Port만 한 번 호출; 140,000원 lineage만 원자 취소, 78,000원은 별도 승인, 없음은 무변경 NotFound, 복수는 NeedsConfirmation, 파생 lineage 전체 취소 | `T-IOS-CANCEL-001`, `T-CAN-001`, `T-CAN-002` |
| [IOS-016](requirements.md#5-요구사항) | Parser Golden, E2E | 카드 앱 알림과 공통 Intake | 다섯 카드사 승인·취소, 하나카드 누적액과 일시불 금액, 인증번호·광고·묶음 알림, 미등록 카드, 같은 삼성 결제 문자 | 카드 증거와 일시 일치, 거부 시 거래 없음, 동일 결제 한 건, IOS-014에 따라 허용된 파싱 실패만 진단, 최신 결과 조회 | `T-PARSE-004`, `T-IOS-CANCEL-001`, `T-IOS-DIAG-001` |
| [IOS-017](requirements.md#5-요구사항) | HTTP, E2E | 기존 키로 연결 확인 | 인증 누락, 유효한 키 | 누락 시 401, 성공 시 본문 없는 204, 거래·원문 진단·카드 앱 알림 상태 변경 없음 | `T-IOS-SEC-002`, `T-IOS-INSTALL-001`, `T-IOS-DIAG-001` |

공통 contract suite는 같은 key의 동일·상이 payload, method/content type/version/body/field/key/rate/quota 경계, CORS와 credential 독립성, Created/Duplicate/Cancelled와 `Rejected(CANCELLATION_TARGET_NOT_FOUND)` response schema, 응답·Event·일반 로그의 원문 비노출, Android와 Shortcut이 만든 approval·cancellation `CaptureEnvelope.v1`의 producer/consumer 호환을 검증합니다. IOS-014의 관리자 전용 파싱 실패 진단 저장은 이 비노출 규칙의 유일한 명시적 예외로 별도 suite에서 허용 분기와 best-effort 격리를 검증합니다. Cross-cutting 전체 보안 행렬은 [`T-SEC-002`](../../../../cross-cutting/security-privacy.md#7-보안-테스트-행렬)가 소유하고 이 모듈은 `T-IOS-SEC-001`, `T-IOS-SEC-002`, `T-IOS-DIAG-001`에서 Shortcut 입력 경계를 검증합니다.

## 12. 확정 정책과 구현 순서

다중 FID endpoint는 [DEC-020](../../../../governance/decisions.md#dec-020), 카드사 헤더는 [DEC-030](../../../../governance/decisions.md#dec-030), Shortcut credential 발급·반자동 설치·폐기는 [DEC-033](../../../../governance/decisions.md#dec-033)으로 확정되었습니다.

구현 순서는 (1) value normalizer·승인/취소 parser·owner·연도 legacy characterization, (2) NH `승인취소` golden fixture와 DEC-029 공통 연도 Policy fixture 연결, (3) HTTP wrapper에서 순수 handler와 OPTIONS를 분리하고 유한 ingress limit을 먼저 적용, (4) DEC-033 scoped credential 발급·검증·폐기 Application과 승인·취소 개인 자동화 안내를 포함한 반자동 설치 UI·공유 Shortcut·보안 목표 test, (5) IOS-014의 앱 알림·문자 파싱 실패 진단과 업무 결과 분리 검증, (6) approval·cancellation `CaptureEnvelope.v1` 변환·공통 Intake Fake, (7) 실제 Intake 연결과 DEC-003 경합 및 공통 cancellation Port test, (8) transaction/notification 분리 response, (9) duplicate 알림 멱등화, (10) 공개 v1 응답 검증과 직접 Firestore·FCM 접근 제거 순입니다. Legacy Response Mapper 추가 계획은 §5.4에 기록한 대로 폐기되었습니다.

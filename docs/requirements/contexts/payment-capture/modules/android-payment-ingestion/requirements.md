# Android 결제 알림 수집 모듈 요구사항

> 상위 Bounded Context: [Payment Capture](../../requirements.md)  
> 아키텍처 역할: Android Raw Inbound Adapter + Functions Server Parser / Application  
> 상세 설계: [모듈 상세 설계](design.md)  
> 상태와 테스트 수준 표기는 [공통 문서 규칙](../../../../governance/conventions.md)을 따릅니다.

## 1. 독립 모듈 책임

이 모듈은 Android 시스템 알림을 서버 권위의 결제 입력으로 변환하는 단일 유스케이스 경계를 소유합니다. Android는 등록 패키지 확인, 다목적 앱의 최소 전송 admission, 원문 envelope 생성·암호화 Queue만 담당합니다. Functions가 서버 Source Registry로 출처·parser를 선택하고 공급자별 파싱, 승인 저장 결정, 취소 대상 탐색을 수행하며 UI, Firestore SDK, FCM 전송 방식과 분리되어야 합니다.

핵심 출력은 선택적인 승인·취소 후보와 선택적인 지역화폐 잔액 후보입니다. 한 알림에 두 후보가 함께 있거나 잔액만 있어도 각각 독립 branch로 제출하며, 실제 거래와 잔액 변경은 거래 원장·지역화폐 모듈의 공개 포트를 통해 요청합니다. 파서 개선용 원문 수집은 운영 Domain 규칙이 아니라 교체·제거 가능한 Diagnostic Adapter입니다.

## 2. 포함·제외 범위

포함 범위:

- Android 알림 필드에서 `AndroidRawNotification.v1` 생성과 72시간 암호화 Queue 전송
- Android의 등록 패키지 allowlist와 문자·카카오톡 원문 최소화 admission
- Functions Source Registry가 등록 package에 연결한 전용 parser 선택
- Functions의 카드·간편결제·지역화폐·청구 공급자별 승인/취소 파싱
- 30초 메모리 중복과 영속 거래 중복 판정
- 가맹점 규칙, 기본 카테고리, 등록 카드 일치 결과를 조합한 승인 저장 결정
- 취소 원거래 탐색과 일반 거래·월 분할 그룹 취소 명령 생성
- 저장 성공이 확인된 뒤 QuickEdit 및 완료 event에 결과 전달
- 원문 알림 envelope와 observation ID를 암호화 로컬 Queue에 보관하고 같은 idempotency key로 서버 전송 재시도
- 자동 등록 원본의 불변 capture provenance와 이후 분할·합치기까지 이어지는 lineage 계약 생성
- 파서 개선 기간에 한정된 진단 원문 Adapter 호출

제외 범위:

- 거래 원장의 일반 CRUD·분할 계산 자체
- 가맹점 규칙과 등록 카드의 생성·수정 정책
- 지역화폐 잔액 aggregate의 소유권과 Web 표시
- QuickEdit UI와 오버레이 권한
- FCM 대상 계산과 전송
- `notification_debug_logs`를 영구 업무 데이터나 Domain entity로 승격하는 작업

## 3. 소유 데이터

| 데이터 | 이 모듈의 권한 | 비고 |
|---|---|---|
| 서버 Source Registry와 공급자별 TypeScript parser | 소유 | Functions 코드와 골든 fixture가 함께 변경되어야 합니다. Android에는 parser ID·version을 복제하지 않습니다. |
| 30초 알림 중복 cache | 소유 | 프로세스 수명 안의 일시 상태입니다. |
| 파싱 결과 DTO | 소유 | 선택적인 승인·취소 후보와 잔액 후보, 금액, 일시, 가맹점, 카드, parser 메타데이터를 표현합니다. |
| Capture provenance·lineage 입력 계약 | 소유 | 원 알림에서 추출한 불변 결제 증거와 observation ID를 Ledger 공개 Port에 전달합니다. 파생 거래 자체는 Ledger가 소유합니다. |
| `expenses` | 비소유 Writer | 거래 원장 포트를 통해서만 생성·조회·삭제합니다. |
| `merchant_rules` | 읽기 의존 | 가맹점 규칙 모듈의 매칭 계약을 사용합니다. |
| `registered_cards` | 읽기 의존 | 등록 카드 모듈의 소유자·wildcard 매칭 계약을 사용합니다. |
| `households`, `categories` | 읽기 의존 | 가구 범위와 기본 카테고리만 조회합니다. |
| `notification_debug_logs` | 임시 Diagnostic Adapter | [DEC-002](../../../../governance/decisions.md#dec-002)에 따라 Domain 밖에 격리하고 파서 안정화 후 제거합니다. |

## 4. 공개 계약·의존 모듈

Android→Functions 공개 입력 계약은 observation ID, 알림 패키지명, 게시 시각, 제목, `text`, `bigText`, `textLines`만 담은 `AndroidRawNotification.v1`입니다. `householdId`, `createdBy`, `sourceType`, `parserId`, 카드·거래 후보를 클라이언트 입력으로 받지 않습니다. Functions가 인증 Membership과 서버 Registry를 사용해 내부 `CaptureEnvelope.v1`을 만든 뒤, 공개 출력 계약에서 거래 branch와 잔액 branch의 생성·중복·무시·거부·재시도 결과를 각각 구분합니다. 새 거래의 `created` 결과에는 서버가 실제 저장한 ID·가맹점·금액·회계일·시각·카테고리·memo·aggregateVersion의 `quickEditSnapshot`을 함께 반환합니다.

의존 모듈:

- 거래 원장: 지출 생성, 중복 조회, 취소 후보 조회, 일반 거래·월 분할 그룹의 원자적 삭제
- 가맹점 규칙: 활성 규칙 선택과 가맹점·카테고리·메모 mapping
- 등록 카드: 현재 멤버 소유 카드와 카드사·마스킹 번호 일치
- 가구·카테고리: 가구 키와 기본 카테고리 조회
- Android Host: 알림 접근 권한과 알림 전달
- QuickEdit: 저장 성공 결과만 소비
- 지역화폐 잔액: 거래 branch와 독립된 `RecordBalanceObservation` 결과 제공
- 진단 Adapter: 임시 원문 보관이며 Domain 출력이나 저장 성공 여부에 영향을 주지 않음

### 4.1 출처 패키지 계약

현재 구현은 Android에서 package allowlist를 먼저 확인한 뒤 원문을 서버에 전송하고, Functions가 같은 package의 활성 Registry 항목 하나로 parser를 확정합니다. 일반 빌드는 미등록 package의 본문을 읽지 않으며, 등록 package의 전용 parser가 실패해도 다른 source parser로 fallback하지 않습니다.

등록된 금융 앱은 제목이나 본문이 있으면 원문을 전달합니다. 문자·카카오톡은 제목을 제외한 본문에 `1,200원` 또는 `1200 원`처럼 정수 금액과 `원`이 붙거나 한 칸 떨어져 있어야 합니다. 승인 문구·카드번호·거래 시각은 전송 조건이 아닙니다. 금액이 있는 광고나 개인 대화도 전송될 수 있습니다. 모든 출처에서 인증번호·비밀번호·보안 코드·OTP 등 민감한 문구는 전송 전에 제외합니다.

| 출처 | 등록 패키지 | Android 전송 admission |
|---|---|---|
| KB | com.kbcard.cxh.appcard, com.kbcard.kbkookmincard | 전용 앱이므로 원문 후보 전달 |
| NH | nh.smart.nhallonepay | 전용 앱이므로 원문 후보 전달 |
| 네이버페이 | com.naverfin.payapp | 전용 앱이므로 원문 후보 전달 |
| 토스 | viva.republica.toss | 원문 전달 후 서버에서 걸음 수 알림 제외 |
| 카카오페이 | com.kakaopay.app | 전용 앱이므로 원문 후보 전달 |
| 디지털 온누리 | com.komsco.kpay | 전용 앱이므로 원문 후보 전달 |
| Paybooc/ISP | kvp.jjy.MispAndroid320 | 전용 앱이므로 원문 후보 전달 |
| 하나Pay | com.hanaskcard.paycla | 원문 전달 후 서버에서 `hana-card-parser` v1.0.0 실행 |
| 삼성 | com.samsung.android.spay, kr.co.samsungcard.mpocket | 전용 앱이므로 원문 후보 전달 |
| 롯데 | com.lcacApp | 전용 앱이므로 원문 후보 전달 |
| 경기지역화폐 | com.mobiletoong.gpay, com.coocon.chakwallet, gov.gyeonggi.ggcard | 전용 앱이므로 원문 후보 전달 |
| 대전사랑카드 | kr.co.nmcs.daejeonpay | 전용 앱이므로 원문 후보 전달 |
| 세종 여민전 | gov.sejong.yeominpay | 전용 앱이므로 원문 후보 전달 |
| 카카오톡 금융 메시지 | com.kakao.talk | `MessagingStyle`의 현재 메시지를 각각 분리해 원화 금액이 있는 본문만 전달한다. 과거 메시지는 제외한다. |
| SMS | com.google.android.apps.messaging, com.samsung.android.messaging, com.android.mms | 본문에 원화 금액이 있는 후보만 전달 |

서버는 거래 증거를 따로 확인합니다. 광고·단순 금액 대화는 지출로 등록하지 않으며, 결제 후보로 확인된 파싱 실패만 진단에 저장합니다. 진단용 빌드도 미등록 앱 원문을 서버에 보내지 않습니다.

`com.kakao.talk`은 Source Registry에서 `sourceType=kakao-talk-financial-message`, `parserId=kakao-talk-financial-message-parser`인 활성 항목 하나에만 대응한다. 이 단일 복합 parsing 경계는 package 선택 뒤 엄격한 카드 승인·취소 parser 결과와 같은 source의 도시가스 고지서 정책을 구분하며, 같은 package에 카드용·고지서용 parser를 따로 등록하거나 다른 source parser로 fallback하지 않는다. 서버 Raw Application이 정한 `paymentKind=card|bill`은 공개 Android wire에 받지 않으며, 카드 결과는 등록 카드 확인과 일반 승인·취소 흐름을 거치고 도시가스 고지서인 `bill` 결과만 카드 확인 예외·fixed category·납부마감일 회계일 정책을 사용한다.

[DEC-005](../../../../governance/decisions.md#dec-005)에 따른 목표 계약에서는 Source Registry에 등록된 package만 입력을 통과한다. Registry는 package마다 source와 전용 parser를 명시하며, source 선택에 본문 패턴을 package 검증의 대체 조건으로 사용하지 않는다. 미등록 package는 서버 원문 저장·지출 생성·취소·잔액 갱신 대상에서 제외한다.

## 5. 요구사항

### 5.1 수집·출처 선택·중복 처리

| ID | 상태 | 요구사항 | 경계·예외 | 근거 | 테스트 |
|---|---|---|---|---|---|
| ING-001 | 현재 명세 | Android는 알림의 제목, 기본 본문, 확장 본문, text lines와 게시 시각을 `AndroidRawNotification.v1`으로 복사한다. Functions parser는 text lines, bigText, text 순으로 본문을 선택한다. | wire 총 본문은 65,536자로 제한하고 parser 우선순위가 높은 제목·text lines·bigText·text 순으로 보존한다. 최종 문자열이 비면 서버가 terminal ignored로 종료한다. | [Android raw envelope](../../../../../../android/app/src/main/java/com/household/account/paymentcapture/RawNotificationEnvelopeV1.kt), [서버 envelope builder](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/policies/buildNotificationEnvelope.ts) | U, I |
| ING-002 | 현재 명세 | Source Registry에 등록된 package의 알림만 수용하고 Functions가 그 package에 매핑된 전용 parser만 실행한다. | 클라이언트는 parser·source를 지정할 수 없다. 미등록 package는 지원 본문이어도 무시하고 parser 실패 뒤 다른 source로 fallback하지 않는다. | [Android package allowlist](../../../../../../android/app/src/main/java/com/household/account/paymentcapture/PaymentSourceRegistry.kt), [서버 Source Registry](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/model/defaultPaymentSourceRegistry.ts), [DEC-005](../../../../governance/decisions.md#dec-005), [DEC-066](../../../../governance/decisions.md#dec-066) | U, I |
| ING-003 | 현재 명세 | Functions parser가 승인 결과를 만들면 등록 흐름, 취소 결과를 만들면 취소 흐름을 실행한다. | parser 실패 또는 거래 없음이면 Canonical 저장 없이 terminal로 응답한다. | [서버 원문 제출 Application](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/application/androidRawNotificationSubmissionApplication.ts) | U, I |
| ING-004 | 특성화 | 동일 패키지·후보 본문 hash를 30초 동안 메모리 중복으로 보고 재처리를 막는다. | 30,000ms까지 중복이고 30,001ms부터 다시 처리한다. 프로세스 재시작 시 기록이 사라진다. 카카오톡은 분리한 현재 메시지별로 claim하여 알림이 누적 갱신돼도 이미 본 메시지가 새 메시지의 처리를 막지 않는다. | 같은 근거 | U |
| ING-005 | 현재 명세 | 인증된 가구원이 보낸 활성 출처의 결제 후보 중 서버 파서가 결제·취소·외화 결제·잔액·도시가스 청구를 하나도 읽지 못한 경우에만 `notification_debug_logs`에 package·source·title·text·bigText·textLines·fullText·시각을 저장한다. | 민감정보 감지, 미등록 출처, 파싱 성공은 제외한다. 카드 미등록·중복·후속 처리 장애는 파싱 실패에 포함하지 않는다. 결제 처리 5초 뒤 인증 계정·가구·구성원·세션 세대가 그대로일 때만 별도로 전송한다. 진단 실패는 업무 결과에 영향을 주지 않는다. 접근·보존·제거는 DEC-047을 따른다. | [알림 수집 Service](../../../../../../android/app/src/main/java/com/household/account/service/CardNotificationListenerService.kt), [NotificationDebugLogRepository](../../../../../../android/app/src/main/java/com/household/account/data/NotificationDebugLogRepository.kt), [DEC-002](../../../../governance/decisions.md#dec-002), [DEC-047](../../../../governance/decisions.md#dec-047), [DEC-068](../../../../governance/decisions.md#dec-068) | I, 보안 E2E |
| ING-006 | 현재 명세 | Google 메시지·Samsung 메시지·Android MMS와 카카오톡은 본문에 정수 원화 금액이 있는 메시지만 보낸다. 카카오톡은 현재 메시지를 독립 후보로 분리하고 과거 메시지는 제외한다. | 제목에만 금액이 있거나 민감정보가 있는 알림은 보내지 않는다. 거래 여부와 카드사·금액·가맹점은 서버에서 판정한다. | [알림 수집 Service](../../../../../../android/app/src/main/java/com/household/account/service/CardNotificationListenerService.kt), [Android 원문 후보 분리](../../../../../../android/app/src/main/java/com/household/account/paymentcapture/RawNotificationCandidateFactory.kt), [Android admission](../../../../../../android/app/src/main/java/com/household/account/paymentcapture/RawNotificationForwardingPolicy.kt), [카카오톡 복합 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/kakaoTalkFinancialMessageProviderParser.ts), [서버 SMS parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/paymentMessageParser.ts) | U, I |
| ING-007 | 현재 명세 | Android와 단축어는 같은 서버 진입점에서 판정한다. 문자·카카오톡의 한 메시지와 앱 식별자가 없는 단축어 입력은 공통 공급자 목록으로 해석한다. 하나카드 괄호형 번호는 다섯 행 전체만 검증한다. 나머지는 KB → NH → 네이버페이 → 토스 → 카카오페이 → 온누리 → Paybooc → 삼성 → 롯데 → 경기 → 대전 → 세종 → 일반 카드 문자 → NH 납부 순으로 첫 성공을 사용한다. | 지역화폐는 서비스명 또는 지갑 표기를 확인한다. 은행 입출금·이체, 지역 혼합, 불완전한 거래는 지출과 잔액 모두 제외한다. 전용 앱은 등록 패키지에 대응하는 공급자만 실행한다. | [공통 결제 파서](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/paymentMessageParser.ts) | U, I, E2E |
| ING-008 | 현재 명세 | Android는 `AndroidRawNotification.v1`과 observation ID를 원격 호출 직전 Android Keystore 키 기반 AES-256-GCM write-ahead journal에 먼저 저장하고 Functions에 즉시 제출한다. 정상 온라인 경로는 WorkManager를 예약하지 않으며 네트워크·일시 서버 오류 또는 `partial-retryable`일 때만 entry를 남기고 같은 idempotency key로 재시도한다. | terminal 응답은 서버의 QuickEdit follow-up을 표시 FIFO에 먼저 내구화한 뒤 journal entry를 삭제한다. 실패 entry의 최대 보존은 `queuedAt`부터 72시간이다. 로그아웃·멤버·가구 변경, 만료, 키 무효화·복호화 실패 시 삭제한다. 부분 retryable이면 entry와 terminal branch 표식을 유지하고 이미 생성된 거래의 QuickEdit 후속 효과는 반복하지 않는다. 전환 전 `CaptureEnvelope.v1` entry도 기존 callable로 전달해 유실하지 않는다. | [Android delivery](../../../../../../android/app/src/main/java/com/household/account/paymentcapture/AndroidCaptureDelivery.kt), [Android Queue](../../../../../../android/app/src/main/java/com/household/account/paymentcapture/CaptureDeliveryQueue.kt), [DEC-032](../../../../governance/decisions.md#dec-032), [DEC-066](../../../../governance/decisions.md#dec-066), [DEC-068](../../../../governance/decisions.md#dec-068) | U, I, 보안 E2E |
| ING-009 | 목표 명세 | 한 알림에서 거래 후보와 잔액 후보를 독립 branch로 만들고 서버 receipt에 각 branch의 상태·결과·downstream key를 따로 보존한다. | balance-only는 Payment Configuration·Ledger를 호출하지 않는다. 카드 미등록·거래 parse 실패·Ledger 실패가 유효한 잔액 제출을 막지 않고, 잔액 실패도 이미 확정된 거래를 되돌리거나 실패로 바꾸지 않는다. 지역화폐 payment branch에는 parser가 검증한 localCurrencyType만 전달하고 홈 선택값으로 추정하지 않는다. | [알림 수집 Service](../../../../../../android/app/src/main/java/com/household/account/service/CardNotificationListenerService.kt), [지역화폐 잔액 요구사항](../../../household-finance/modules/local-currency/requirements.md#5-요구사항), [DEC-057](../../../../governance/decisions.md#dec-057) | U, I, C |

### 5.2 지원 입력 형식

| ID | 상태 | 출처 | 현재 지원 동작 | 근거 | 테스트 |
|---|---|---|---|---|---|
| PARSE-KB-001 | 현재 명세 | KB국민카드 | 승인·취소, MM/DD HH:mm 형식과 금액·일시 요약 형식, 국민(번호), 가맹점 추출. 명의자가 별도 행인 `KB국민카드` 승인 문자는 결제액과 누적액을 구분한다. 문자 앱의 `KB국민체크(1164)`·별도 명의자·일시·금액·`가맹점 사용` 행도 승인으로 처리하고 가맹점의 `사용` 접미사는 제거한다. 요약형 시간은 게시 시각, 없으면 00:00. `[KB국민카드] 번호 명의자님 가맹점 MM/DD 이용건 MM/DD 전체취소(-금액원)`은 양수 원금의 취소로 해석한다. 이용일과 취소일을 검증하고 취소일에 서울 수신 시각(게시 시각 우선, 없으면 Clock)을 결합하며 가맹점 원문을 보존한다. 부분취소·취소예정·잘못된 금액/날짜는 거래를 만들지 않는다. `KB국민카드 / 후불교통(신용 또는 체크) / 건수·합계 / MM/DD 결제예정`은 수신일에 합계 한 건을 만들고 항목명에 교통 종류·건수를 보존한다. 이용 월·카드번호를 추정하지 않고 결제예정일을 지출 날짜로 쓰지 않으며, 일반 카드대금·광고는 제외한다 | [서버 카드 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/cardProviderParsers.ts) | U |
| PARSE-NH-001 | 현재 명세 | NH Pay·문자 앱 | 승인·승인취소, 금액·M/D HH:mm·가맹점·농협 카드 토큰을 추출한다. 문자 앱의 `[Web발신]`, `NH카드4*3*승인`, 별도 명의자·금액·일시·가맹점 행과 `총누적` 형식을 지원한다. | [서버 카드 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/cardProviderParsers.ts) | U |
| PARSE-NAVER-001 | 현재 명세 | 네이버페이 | 가맹점에서 금액을 `결제했습니다`·`결제했어요`·`결제되었습니다`·`결제되었어요`·`결제됐어요`라고 알리는 승인 문장을 처리한다. Android가 제목·본문 앞에 붙인 Unicode 방향 제어 문자는 의미 없는 표시 문자로 제거하고 게시 시각, 없으면 현재 시각을 거래 시각으로 사용한다. | [서버 wallet parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/walletProviderParsers.ts) | U |
| PARSE-TOSS-001 | 현재 명세 | 토스 | 승인·취소, 체크카드·페이스페이 형식과 `금액원 결제 완료` + `토스뱅크 ・ 가맹점` 형식, 가승인 제외. 완료 형식은 수신일·시각과 본인 토스 등록을 사용하며 실패·예정·출금·금액 없는 취소를 승인으로 추정하지 않는다. 승인·취소 모두 알림의 결제금액을 사용하고 캐시백은 차감하거나 별도 거래로 만들지 않는다. 원장·QuickEdit와 원승인 증거에 결제금액을 저장한다. `금액 JPY 결제`와 `결제 취소`는 외화 원금·환율 근거를 보존하고 원화로 환산한다. 환율 실패는 재시도하며 외화 중복·취소는 통화와 원금으로 비교한다 | [서버 wallet parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/walletProviderParsers.ts), [DEC-070](../../../../governance/decisions.md#dec-070), [DEC-076](../../../../governance/decisions.md#dec-076), [엔화 처리](../../../../../operations/toss-yen-payment-2026-11-02.md) | U, I |
| PARSE-KAKAO-001 | 현재 명세 | 카카오페이 | 결제 완료 제목과 본문의 가맹점·금액을 승인으로 처리하고 게시 시각, 없으면 현재 시각 사용 | [서버 wallet parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/walletProviderParsers.ts) | U |
| PARSE-ONNURI-001 | 현재 명세 | 디지털 온누리 | `[디지털온누리상품권]` 접두 형식과 `결제되었어요` 제목·본문 분리 형식의 상품권 결제 문장에서 사용자 호칭을 제외한 가맹점·금액을 승인으로 처리하고 게시 시각, 없으면 현재 시각 사용 | [서버 wallet parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/walletProviderParsers.ts) | U |
| PARSE-PAYBOOC-001 | 현재 명세 | Paybooc/ISP | 인라인·분리형 승인과 매출취소, 양수 금액·비어 있지 않은 가맹점, 카드 라벨·마스킹 번호 정규화 | [서버 카드 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/cardProviderParsers.ts) | U |
| PARSE-SAMSUNG-001 | 현재 명세 | 삼성카드 | 승인·취소, 금액, MM/DD HH:mm, 가맹점, 삼성 카드 번호를 추출한다. 취소 헤더의 양수·음수 금액은 양의 원금으로 정규화하고 음수 승인·0·상한 초과·잘못된 부호는 제외한다. 카카오톡 금융 메시지는 보낸이·카카오 수신 시각 접두사를 거래 증거에서 제외하고 카드 본문의 발생 시각을 사용하며, `누적` 행을 거래 금액으로 사용하지 않는다. 카드 끝 네 자리와 접수 월이 있는 버스·지하철·통행료 후불교통 합계는 서울 수신일에 한 건으로 처리한다. 항목명에 접수 월을 남긴다. | [서버 카드 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/cards/samsungCard.ts) | U, E2E |
| PARSE-HANA-001 | 현재 명세 | 하나카드 | 하나Pay·문자·카카오톡과 iPhone 단축어에서 `하나(4*7*) 김*준님`, `일시불 12,340원`, `MM/DD HH:mm`, 상태, 가맹점의 다섯 행을 확인한다. `승인` 또는 `누적 89,000원`은 승인, `취소`·`승인취소`는 취소로 처리한다. 한 줄 승인 문자도 명의자·일시불·일시·가맹점·누적액을 모두 검증한 뒤 일시불 금액만 사용한다. 일시불취소 행과 누적액이 함께 오면 일시불취소 금액만 취소한다. 하나Pay의 결제 제목과 슬래시로 구분된 본문 네 항목을 함께 확인하고, 결제취소는 음수 원금의 절댓값으로 처리한다. 할인취소액과 누적액은 거래액에서 제외한다. 번호가 모두 가려졌거나 거래 근거가 부족하면 거부한다. | [하나카드 파서](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/cards/hanaCard.ts) | U, E2E |
| PARSE-LOTTE-001 | 현재 명세 | 롯데카드 | 승인·취소, 금액, 카드 토큰, 일시불·할부 메타데이터와 가맹점 추출. 문자 앱의 가맹점 우선 행, `금액 승인`, `명의자 롯데5*5*`, 쉼표가 없는 `일시불 MM/DD HH:mm`, 후행 누적 형식을 지원한다. `금액 취소완료`에 월일만 있으면 수신일 기준으로 연도를 구하고 시각은 12시로 고정해 재전송을 대조한다. 법인카드, 해외 승인(KRW·USD), `(1건) 승인` 자동이체는 자동 등록하지 않는다. 승인취소는 취소로만 보낸다. `[롯데카드]`·`명의자 07월 이용`·`교통카드 3건 3,200원 승인` 월 합계는 해당 이용 월 마지막 날과 게시 시각으로 승인 한 건을 만들며, 누적액은 결제액으로 사용하지 않는다. | [서버 카드 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/cardProviderParsers.ts) | U |
| PARSE-GYEONGGI-001 | 현재 명세 | 경기지역화폐 | 결제 지출·명시적 `결제 취소 N원`과 잔액을 별도로 추출하고 local_currency로 분류. 취소는 양의 정수 원금·원 가맹점·서울 거래 시각을 기존 취소 경계로 전달하며 신청·실패·손상 금액은 승인으로 fallback하지 않는다 | [서버 지역화폐 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/localCurrencyProviderParsers.ts) | U, I |
| PARSE-DAEJEON-001 | 현재 명세 | 대전사랑카드 | 상세·fallback 승인 형식, 카드 번호, 가맹점, 잔액 추출. `1Q체크카드`·`농협 체크카드`처럼 상품명과 공백이 달라도 동일한 승인 본문을 해석하며 카드명 제목을 가맹점으로 사용하지 않는다. | [서버 지역화폐 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/localCurrencyProviderParsers.ts) | U, I |
| PARSE-SEJONG-001 | 현재 명세 | 세종 여민전 | 결제 완료와 보유 잔액을 각각 추출하고 local_currency로 분류 | [서버 지역화폐 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/localCurrencyProviderParsers.ts) | U, I |
| PARSE-CITYGAS-001 | 현재 명세 | KakaoTalk 도시가스 청구 | `kakao-talk-financial-message-parser`로 등록된 복합 parsing 경계가 도시가스 고지서로 엄격히 분류한 입력에 도시가스 청구 문구와 총액이 있으면 fixed·bill 지출을 만든다. 제목이 일치하면 청구 월을 사용하고, 제목이 없으면 알림 수신 월로 가맹점명을 만든다. 유효한 납부마감일은 지출 날짜이고 없거나 유효하지 않으면 알림 수신일을 사용한다. | [서버 도시가스 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/policies/parseCityGasBill.ts), [DEC-007](../../../../governance/decisions.md#dec-007) | U |
| PARSE-SMSBILL-001 | 현재 명세 | NH 문자 청구 | 월별 관리비 등 카드 정상 납부 완료 메시지를 승인 지출로 만든다. | [서버 SMS parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/paymentMessageParser.ts) | U |
| PARSE-COMMON-001 | 현재 명세 | 모든 Android server parser 공통 계약 | `NotificationEnvelope.postedAt`을 `Asia/Seoul`로 변환해 수신 시각·날짜 추론 기준으로 사용하고, 유효한 게시 시각이 없을 때만 주입 `Clock`을 사용한다. Functions process timezone과 처리 실행 시각을 직접 읽지 않는다. TypeScript parser 하나가 비식별 원문 fixture의 정본 구현이며 Android Kotlin parser 복사본은 두지 않는다. | [서버 parser support](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/providerParsingSupport.ts), [공통 parser fixture](../../../../../../contracts/fixtures/payment-capture/android-provider-parser-golden.v1.json), [DEC-023](../../../../governance/decisions.md#dec-023), [DEC-029](../../../../governance/decisions.md#dec-029), [DEC-066](../../../../governance/decisions.md#dec-066) | U, C |

각 parser의 골든 샘플, 승인·취소 여부, 날짜 추론, 카드 정규화는 비식별 Fixture로 관리하고 Functions TypeScript parser에 직접 적용합니다. Android는 같은 정규표현식을 복제하지 않습니다. 모든 연도 없는 날짜는 PARSE-COMMON-001과 DEC-029의 `PaymentOccurrenceYearPolicyV1`으로 서울 수신 시각보다 미래가 아닌 가장 가까운 유효 연도를 선택합니다.

#### 추가 카드 알림 판정

- 현대카드 상품명 승인 문자는 `현대 [상품명] 승인` 또는 `현대카드 [상품명] 승인`으로 시작합니다. 상품명 목록을 따로 두지 않습니다. 본문에 가린 명의자, 일시불 금액, 일시, 가맹점, 누적액이 차례로 있어야 합니다. 카드 신청·발급·한도 변경은 제외합니다. 상품명의 숫자는 카드번호로 쓰지 않으며, 본인이 등록한 현대카드가 여러 장이면 특정 카드를 임의로 고르지 않습니다.
- 신한카드 알림톡은 본문의 카드번호, 승인, 가린 이름, 일시불 금액, 일시, 가맹점과 누적액을 확인합니다. 카카오톡 제목을 카드 근거로 쓰지 않습니다. 문자 발신번호와 웹 발신 표시 유무는 등록 조건에 포함하지 않습니다. 같은 거래를 다른 번호에서 다시 받으면 중복으로 처리합니다.
- 하나Pay는 제목의 승인액 또는 음수 취소액과 본문의 카드번호·일시·가맹점·누적액 또는 할인취소액을 함께 검증합니다. 할인취소액과 누적액은 거래액에서 제외합니다. Android 전용 앱의 패키지 검사는 수신 단계에서 유지합니다. 토스 엔화와 롯데 문자는 승인과 취소가 섞이면 거절합니다.
- 원승인과 취소의 카드 ID를 모두 알면 ID로 대조합니다. 번호로 대조할 때는 가려진 자리까지 일치해야 합니다. 숫자 일부만 남은 과거 기록은 그 숫자만으로 취소하지 않습니다.

#### 원장에 반영하지 않는 알림

은행 입출금은 방향·금액·상대방을 읽어 이체, 수입, 지출로 분류합니다. 카드대금·대출·통신요금·세금은 결제 예정일과 금액을 구분합니다. 삼성월렛에 금액과 가맹점만 있으면 카드사를 추정하지 않습니다. 이 분류는 메모리에서 끝나며 잔액, 예약, 지출, 진단 원문을 저장하지 않습니다. 기존 지역화폐 잔액과 도시가스 청구서 처리 정책은 유지합니다.

서버는 이 분류를 위해 카카오뱅크·케이뱅크·신한은행 앱을 식별합니다. 이들 앱에서 결제 파서를 실행하거나 원문을 보존하지 않습니다. Android 기기의 수집 대상은 그대로입니다.

[KR Ledger Kit의 공개 예시](https://github.com/redchupa/kr_ledger_kit/blob/main/tests/fixtures/notifications.json) 79건을 패키지·제목·본문·게시 시각으로 대조했습니다. 카드 승인 17건과 취소 2건을 기존 등록·중복·취소 검증으로 전달합니다. 이 중 발신번호만 다른 국민카드 승인 두 건은 같은 본문이므로 하나로 처리합니다. 은행 18건, 납부 예정 17건, 삼성월렛 2건과 일반 안내·제외 21건은 거래를 만들지 않습니다. KB Pay 결제 정보 부족과 기한 없는 가스요금 안내 2건은 미지원 진단 대상입니다. 회귀 검사는 별도로 작성한 가상 거래를 사용하며, 가맹점 분류에는 각 가구의 규칙을 유지합니다.

### 5.3 승인 저장

| ID | 상태 | 요구사항 | 경계·예외 | 근거 | 테스트 |
|---|---|---|---|---|---|
| ING-SAVE-001 | 현재 명세 | Android 원문과 전환 전 입력 모두 승인·취소 저장 또는 기존 결과 반환 시점까지 동일한 인증 UID·가구·멤버의 소속과 `household.write` 권한이 유효해야 한다. 구형 권한 필드 누락에만 표준 가구원 권한을 적용한다. | 먼저 제거되거나 같은 멤버로 재가입한 경우와 명시적 읽기 전용·빈 권한·잘못된 권한은 거절한다. 새 거래·삭제·완료 기록·거래 이벤트를 만들지 않고 기존 성공 결과도 반환하지 않는다. 먼저 확정된 거래는 보존하고 동일 소속의 기기 재시도는 기존 결과를 반환한다. | [소속 확인](../../../../../../functions/src/adapters/firebase/payment-capture/firebaseCaptureMembershipResolver.ts), [원장 저장](../../../../../../functions/src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence.ts), [경합 검증](../../../../../../functions/test/integration/firebase/firebase-ledger-membership.integration.test.ts) | U, I |
| ING-SAVE-002 | 현재 명세 | 활성 가맹점 규칙을 가장 먼저 적용한다. 규칙이 없고 도시가스 청구이면 parser의 fixed를 유지하며, 그 밖의 결제는 가구 기본 카테고리를 사용한다. | 도시가스도 규칙과 일치하면 카테고리·가맹점·메모가 치환된다. | [알림 수집 Service](../../../../../../android/app/src/main/java/com/household/account/service/CardNotificationListenerService.kt), [가맹점 규칙 선택 정책](../../../../../../functions/src/contexts/payment-capture/configuration/domain/policies/merchantRuleSelection.ts), [CategoryRepository](../../../../../../android/app/src/main/java/com/household/account/data/CategoryRepository.kt) | U, I, C |
| ING-SAVE-003 | 목표 명세 | 도시가스 고지서 외 결제는 인증된 현재 멤버의 등록 카드가 하나 이상 일치할 때만 저장한다. | 타 멤버 카드는 후보에서 제외한다. 본인 카드 여러 건 일치는 허용하며 임의 카드 선택 없이 parser 증거를 유지한다. 마스킹 wildcard와 여민전·세종 라벨 호환을 지원한다. 카카오톡 복합 source도 parser가 분류한 카드 결과에는 이 검증을 적용하고 도시가스 고지서 결과에만 예외를 적용한다. | [본인 카드 판정 정책](../../../../../../functions/src/contexts/payment-capture/configuration/domain/policies/ownCardResolution.ts), [DEC-028](../../../../governance/decisions.md#dec-028) | U, I |
| ING-SAVE-004 | 현재 명세 | wildcard 매칭으로 본인 등록 카드 하나가 확정되면 거래 표시에는 등록 카드의 정규 끝 네 자리를 반영하고 원 알림의 마스킹 증거는 불변 provenance로 별도 보존한다. | 양쪽에 비교 가능한 토큰이 있고 canonical evidence가 유일할 때만 정규 번호를 사용한다. 특정 카드를 확정할 수 없으면 parser의 네 자리 마스킹 모양(예: `2*6*`)을 그대로 표시하며 별표를 제거해 두 자리처럼 축약하지 않는다. | [본인 카드 판정 정책](../../../../../../functions/src/contexts/payment-capture/configuration/domain/policies/ownCardResolution.ts), [Capture→Ledger Gateway](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/application/captureTransactionGatewayApplication.ts) | U, I |
| ING-SAVE-005 | 현재 명세 | 영속 중복 기준은 가구·날짜 범위 안의 transactionType·시간·금액·정규화 가맹점이며, 모두 같으면 후속 거래를 저장하지 않는다. | 카드는 의도적으로 기준에 포함하지 않는다. 같은 가맹점·금액·분의 실제 중복 결제는 없다고 보고 parser 오동작으로 생긴 중복을 차단하는 정책이다. | [Capture provenance 정책](../../../../../../functions/src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence.ts) | U, I |
| ING-SAVE-006 | 목표 명세 | Android 자동 등록 지출은 검증된 현재 멤버를 `creatorMemberId`로 Ledger 저장 Command에 포함하고, 저장 성공 후 해당 Android 기기에서 QuickEdit만 실행한다. | 생성자가 없으면 거래 자체를 저장하지 않는다. creator는 Ledger transaction에서 거래와 함께 확정하며 클라이언트 후속 효과로 나중에 연결하지 않는다. 지정 카드의 아이폰 알림은 서버가 확정한 Outbox로 처리하며, 저장 실패·미확정 결과에서는 QuickEdit과 완료 broadcast를 실행하지 않는다. | [CardNotificationListenerService](../../../../../../android/app/src/main/java/com/household/account/service/CardNotificationListenerService.kt), [DEC-013](../../../../governance/decisions.md#dec-013) | U, I, UI |
| ING-SAVE-007 | 목표 명세 | 승인 observation은 observationId·source/parser version·원 금액·원 가맹점 증거·카드 증거·발생 시각을 불변 capture provenance로 만들고 Ledger 거래의 안정적인 captureLineageId와 연결한다. | QuickEdit 수정과 항목·월 분할·합치기가 표시 필드를 바꿔도 provenance와 자동 수집 분류(`source`, `cardType`)를 수동 입력으로 덮어쓰거나 버리지 않는다. 원문 전체는 provenance에 포함하지 않고 내부 취소·감사 Port에서만 사용한다. 구조 변경 원본은 취소 전까지 `superseded`로 보존한다. | [QuickEdit](../../../../../../android/app/src/main/java/com/household/account/QuickEditActivity.kt), [Capture provenance 정책](../../../../../../functions/src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence.ts), [DEC-041](../../../../governance/decisions.md#dec-041) | U, I, C |

### 5.4 취소

| ID | 상태 | 요구사항 | 경계·예외 | 근거 | 테스트 |
|---|---|---|---|---|---|
| CAN-001 | 현재 명세 | 취소 알림의 정규화된 원 가맹점 증거와 승인 시 보존한 immutable provenance로 같은 가구의 원거래를 찾는다. | 가구 키가 없으면 취소하지 않는다. 현재 표시명이나 승인 이후 변경된 가맹점 mapping은 취소 식별에 사용하지 않는다(DEC-041, CAN-007). | Android 알림 Service와 [취소 일치 정책](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/policies/capturedApprovalCancellation.ts) | U, I |
| CAN-002 | 결함 | 목표 취소 후보 검색은 일반 거래와 월 분할 그룹 모두 취소일에서 최대 30일 전까지 같은 날짜 범위를 사용한다. | 현재 일반 거래는 30일을 검색하지만 직접 일치가 없는 분할 그룹 fallback은 취소 당일 문서만 seed로 조회한다. 날짜 파싱 실패 시 목표도 당일 범위만 사용한다. | [취소 검색 기간 정책](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/policies/capturedApprovalCancellation.ts) | U, I |
| CAN-003 | 목표 명세 | 원승인 금액·정규화된 가맹점·카드가 모두 일치하는 원거래만 취소 후보로 허용한다. 토스의 과거 캐시백 차감 승인도 별도 보존한 승인 총액으로 대조한다. 신규 승인은 캐시백을 차감하지 않는다. | 총액 없는 과거 기록은 기존 승인 증거의 금액만 사용하며 캐시백·분할 합계로 원승인을 추정하지 않는다(CAN-006). 완전 일치 원거래가 없으면 무변경 `NotFound`이며 대기 취소·tombstone·미래 승인 억제를 만들지 않는다. 이후 승인은 일반 입력으로 등록한다. 완전 일치 후보가 여러 건이면 임의 선택하지 않는다. | 같은 근거와 [DEC-012](../../../../governance/decisions.md#dec-012), [DEC-031](../../../../governance/decisions.md#dec-031), [DEC-070](../../../../governance/decisions.md#dec-070), [DEC-076](../../../../governance/decisions.md#dec-076), [DEC-071](../../../../governance/decisions.md#dec-071) | U, I |
| CAN-004 | 현재 명세 | 원거래가 월 분할 그룹이면 그룹 전체를, 일반 거래이면 해당 문서만 삭제한다. | 그룹 삭제의 원자성은 CAN-005에서 다룬다. | 같은 근거 | U, I |
| CAN-005 | 결함 | 취소 대상 전체 삭제는 원자적으로 성공하거나 전부 실패해야 한다. | 현재 순차 삭제와 예외 은폐는 보존하지 않는다. | 같은 근거 | I |
| CAN-006 | 현재 명세 | 월 분할의 합계 내림 오차와 관계없이 보존한 원승인 금액으로 취소 대상을 식별하고 연결된 원본·모든 파생 기록을 취소한다. 분할 합계와 취소액이 비슷하다는 이유로 후보를 만들지 않는다. | 승인 증거·연결이 없는 구형 그룹은 `NotFound`로 보존한다. 원본 자료로 연결을 확인할 수 있을 때만 명시적 migration으로 복구한다. DEC-001의 분할 내림 자체는 유지하며 구형 그룹 번호나 migration의 legacy ID만으로 승인 증거를 대체하지 않는다. | [취소 일치 정책](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/policies/capturedApprovalCancellation.ts), [DEC-071](../../../../governance/decisions.md#dec-071) | U, I |
| CAN-007 | 목표 명세 | 취소 후보는 현재 편집값이 아니라 ING-SAVE-007의 capture provenance와 captureLineageId로 원 승인을 식별하고, 완전 일치하는 유일한 lineage이면 사용자 확인 없이 원본·수정·분할·합치기 파생 지출 전체 삭제를 요청한다. | 다른 승인 lineage와 합쳐진 파생 거래는 제거하되 다른 원본은 같은 UoW에서 복원한다. 원본·파생·복원·receipt 변경은 전부 성공하거나 전부 실패하며, 완료 뒤 사용자 원복은 제공하지 않는다. 원거래 없음은 무변경이고 후보가 여러 개면 `NeedsConfirmation`이다. | [DEC-041](../../../../governance/decisions.md#dec-041) | U, I |

## 6. 현재 흐름

### 6.1 Android 승인 흐름

1. Android는 등록 package와 다목적 앱 admission을 통과한 알림의 raw DTO와 안정 observation ID를 만든다. 카카오톡 `MessagingStyle` 알림은 현재 메시지마다 독립 후보·observation을 만들고 과거 메시지는 수집하지 않으며, 본문에 원화 금액이 없는 대화는 raw DTO 생성 전에 제외한다.
2. 후보별 30초 process-local 중복을 통과하면 raw DTO를 암호화 write-ahead journal에 먼저 기록하고 raw callable을 바로 호출한다. 정상 경로에서는 WorkManager를 예약하지 않으며 진단 원문 전송은 결제 경로와 경쟁하지 않도록 5초 뒤 best-effort로 시작한다.
3. Functions는 매 호출의 Firebase Auth·App Check를 검증하고 UID의 권위 `PrincipalMembershipClaim` 한 문서로 현재 householdId·creatorMemberId를 정한다. Native token의 가구·멤버 claim은 발급 당시의 신원 힌트이며 현재 권위 결과와 다르면 수집을 거절한다. 메모리 Membership TTL이나 token claim만으로 권한을 승인하지 않는다. 전역 claim이 없는 전환 데이터만 기존 view·canonical 검증 경로를 사용한다.
4. 서버 Source Registry의 package 전용 parser가 거래·잔액 후보를 만들고, Payment Configuration과 Ledger·Local Currency 공개 Port가 각 branch를 처리한다. `com.kakao.talk`은 `kakao-talk-financial-message`/`kakao-talk-financial-message-parser` 한 쌍으로만 선택되며, parser가 분류한 카드 결과와 도시가스 고지서 결과를 서로 다른 downstream 정책으로 보낸다.
5. 일반 Android 승인 하나는 Ledger의 원자 멱등 receipt를 그대로 사용해 중복 root receipt를 만들지 않는다. 잔액을 함께 가진 복합 입력·취소는 root receipt와 하위 branch 고정 key로 중단 재시도를 복구한다. 거래가 있는 요청은 각 저장·재생 트랜잭션에서 현재 소속을 대조한다. 권한 상실은 `permission-denied`로 반환한다.
6. 새 거래 성공 응답은 `quickEditSnapshot`을 포함한다. Android는 expected SessionScope가 그대로인지 확인하고 이를 암호화 QuickEdit 표시 FIFO에 내구화한 뒤 capture journal entry를 ack/delete하고, 별도 거래 Query 없이 Activity를 연다.
7. 직접 호출이 실패하거나 일부 branch가 retryable이면 raw DTO와 terminal branch 표식을 journal에 남기고 `APPEND_OR_REPLACE` unique WorkManager로 최대 72시간 재시도한다. terminal direct 응답은 journal을 제거하고 Worker를 만들지 않는다.
8. Android 자동 등록은 creatorMemberId를 보존하고, 저장 성공이 확인된 경우에만 QuickEdit을 실행한다. 서버는 지정 카드 결제만 매핑된 수신자의 활성 iOS PWA로 자동 알림을 보낸다.

연결 요구사항: ING-001~009, PARSE-*, MER-001~006, CARD-004, ING-SAVE-001~007, QE-001, BAL-005.

### 6.2 Android·Shortcut 공통 취소 흐름

1. 검증된 Actor와 parser의 취소 증거를 공통 Capture Gateway로 전달합니다.
2. `capturedApprovalCancellation`의 동일한 서울 날짜 30일 범위를 후보 조회와 대조에 사용합니다. 원승인 총액·원 가맹점·카드 증거를 대조하며 현재 편집 표시값으로 원거래를 추정하지 않습니다.
3. 유일한 capture lineage에 대해 Ledger의 실제 `captureLineageCancellationGraph` 정책으로 원본·분할·합치기 파생 및 복원 대상을 계산합니다.
4. `FirebaseCaptureLedgerPersistence` transaction이 대상 변경·중복 claim·receipt를 함께 확정합니다. 원거래 없음이나 복수 후보는 typed 결과이며 순차 삭제 경로는 없습니다.

## 7. 전환 이전 결함 기록

아래는 전환 이전 구현의 역사이며 현재 미해결 목록이 아닙니다. 현재 경로는 6절과 요구사항 표의 구현 링크를 따릅니다. 사용하지 않는 TS Android Queue/취소 대체 Application은 제거했으며 실제 Kotlin Queue와 공통 Capture를 수정해야 합니다.

- Android는 `submitNotificationDiagnostic`에 원문 필드와 게시 시각만 보냅니다. 서버는 Firebase Auth의 활성 소속과 출처를 확인하고 실제 결제와 같은 파서로 ING-005의 저장 여부를 결정합니다. `fullText`는 본문 선택 규칙으로 재구성합니다. Rules는 시스템 관리자 읽기만 허용하고 클라이언트의 직접 쓰기를 거부합니다.
- Android debug 빌드에만 `-PnotificationDiagnostics=true`를 적용할 수 있습니다. 사용자가 시작하면 Android에서 전달한 모든 앱의 패키지·시각·판정·비식별 결제 형식을 기기 메모리 DB에 기록합니다. 진단은 10분 뒤 또는 직접 종료하면 삭제되며 원문 전송 범위와 서버 저장 기준은 바뀌지 않습니다.
- `package in knownPackages || Parser.matches(text)` 조건 때문에 본문만 맞는 미등록 package도 승인 입력이 될 수 있습니다. Source Registry를 선행 gate로 사용하지 않는 현재 출처 선택은 DEC-005와 다른 결함입니다.
- 공급자 parser가 연도 없는 날짜에 현재 연도를 고정하는 연말·연초 오류와 Android·Shortcut 정책 불일치는 DEC-029 공통 Policy로 교정해야 합니다.
- 여러 parser가 기기 기본 timezone과 처리 시점의 `now`를 사용하여 같은 게시 시각도 기기·재처리 시점에 따라 다른 날짜가 될 수 있습니다.
- 토스 캐시백 승인과 취소가 서로 다른 금액 기준을 사용합니다.
- 저장·삭제 실패에도 완료 broadcast 또는 성공 UI가 발생할 수 있고 일부 Android Repository가 예외를 숨깁니다.
- 현재 취소 fallback은 가맹점이 다른 같은 금액·카드 거래를 삭제할 수 있어 DEC-012를 위반하는 결함입니다.
- 월 분할 그룹 취소가 순차 삭제라 부분 성공할 수 있습니다.
- 직접 일치가 없는 월 분할 그룹 fallback은 취소 당일만 조회하여 30일 검색 명세와 다릅니다.
- QuickEdit 수정·항목 분할이 취소 판정에 필요한 원 금액·가맹점·카드 lineage를 보존하지 않습니다.
- Android 자동 등록 문서에 안정적인 생성자 식별자가 없어 거래 생성 푸시 흐름이 시작되지 않습니다.

## 8. 관련 제품 결정

| 결정 | 상태 | 이 모듈에 미치는 영향 |
|---|---|---|
| [DEC-001](../../../../governance/decisions.md#dec-001), [DEC-071](../../../../governance/decisions.md#dec-071) | 확정 | 월 분할 내림은 유지하며 취소 대상은 분할 합계 대신 원승인 증거로 식별합니다. 증거 없는 구형 기록은 명시적 복구 전 보존합니다. |
| [DEC-002](../../../../governance/decisions.md#dec-002) | 확정 | `notification_debug_logs`는 임시 Diagnostic Adapter이며 파서 안정화 후 제거합니다. |
| [DEC-003](../../../../governance/decisions.md#dec-003) | 확정 | 같은 가구·날짜·시간·금액·가맹점이면 카드가 달라도 후속 거래를 버립니다. |
| [DEC-005](../../../../governance/decisions.md#dec-005) | 확정 | Source Registry에 등록된 package만 수용하고 매핑된 전용 parser만 실행합니다. |
| [DEC-007](../../../../governance/decisions.md#dec-007) | 확정 | 도시가스 지출의 회계일은 납부마감일이며, 파싱 실패 시에만 알림 수신일을 사용합니다. |
| [DEC-012](../../../../governance/decisions.md#dec-012) | 확정 | 금액·정규 가맹점·카드가 모두 일치하는 원거래만 취소하며, 없으면 아무 데이터도 변경하지 않습니다. |
| [DEC-013](../../../../governance/decisions.md#dec-013) | 확정 | 현재 멤버를 생성자로 기록하고 Android에서 QuickEdit을 실행합니다. 지정 카드의 iOS PWA 알림은 서버 Outbox를 거칩니다. |
| [DEC-028](../../../../governance/decisions.md#dec-028) | 확정 | 현재 멤버의 등록 카드만 조회하고 하나 이상 일치하면 저장합니다. 타 멤버 카드의 일치 여부는 무시하고 본인 카드 여러 건 일치도 허용합니다. |
| [DEC-029](../../../../governance/decisions.md#dec-029) | 확정 | 연도 없는 결제 시각은 서울 수신 시각보다 미래가 아닌 가장 가까운 연도로 추론하며 Shortcut과 같은 Policy·fixture를 사용합니다. |
| [DEC-031](../../../../governance/decisions.md#dec-031) | 확정 | 원거래 없는 취소는 무변경 종료하고 보류·억제 기록을 만들지 않으며 이후 승인은 일반 입력으로 등록합니다. |
| [DEC-032](../../../../governance/decisions.md#dec-032) | 확정 | raw notification observation을 Keystore 키 기반 AES-256-GCM으로 암호화해 최대 72시간 Queue에 보관하고 terminal·로그아웃·가구 변경·만료 시 삭제합니다. |
| [DEC-041](../../../../governance/decisions.md#dec-041) | 확정 | 완전 일치하는 유일한 capture lineage는 원본·모든 파생 지출을 자동 원자 삭제하고 다른 결제 lineage는 보존합니다. |
| [DEC-047](../../../../governance/decisions.md#dec-047) | 확정 | 파싱 실패 진단 문서는 TTL 없이 보존하며 파서 진단 기능 제거 시 Writer·Rules·index·컬렉션을 함께 제거합니다. |
| [DEC-066](../../../../governance/decisions.md#dec-066) | 확정 | Android는 원문 전달만 담당하고 Functions의 Source Registry·TypeScript parser를 단일 정본으로 사용합니다. |
| [DEC-068](../../../../governance/decisions.md#dec-068) | 확정 | 소규모 운영의 정상 결제는 direct submit·warm instance·짧은 bounded cache·응답 snapshot으로 직렬 왕복을 줄이고, Auth·App Check·가구 격리·중복 방지·실패 Queue는 유지합니다. |

## 9. 모듈 테스트 시나리오

| 테스트 ID | 종류 | Given / When / Then | 연결 요구사항 |
|---|---|---|---|
| T-CAN-001 | 목표 | 월 분할 그룹 / 원금 취소 / 그룹 전체가 한 트랜잭션으로 삭제 | CAN-004, CAN-005 |
| T-CAN-002 | 목표 | 승인보다 취소 알림이 먼저 도착하고 원거래 없음 / 취소 처리 후 승인 처리 / 취소는 `NotFound`·무변경·후속 작업 없음, 이후 승인은 정상 등록 | CAN-003, ING-SAVE-005, DEC-031 |
| T-CAN-004 | 현재 명세 | actor 가구 없음, 가맹점 규칙 있음·없음·승인 후 변경 / 취소 후보 조회 준비 / actor 없으면 조회·변경 없음, 규칙 변경과 무관하게 정규 원 가맹점과 immutable 승인 증거로 같은 가구를 조회 | CAN-001, CAN-007, DEC-041 |
| T-CAN-006 | 현재 명세 | 원승인 10,001원을 5,000원씩 2개월로 분할한 연결 그룹 및 승인 증거 없는 구형 그룹 / 원승인 총액 취소 / 연결 그룹은 미래 월분을 포함한 원본·모든 파생 삭제, 증거 없는 그룹은 합계 차이 0·1·2원 모두 NotFound·원장 무변경·재전송 부작용 없음 | CAN-006, DEC-001, DEC-071 |
| T-DUP-001 | 특성화 | 같은 가구·날짜·분·금액·정규 가맹점의 다른 카드·Android/Shortcut source와 날짜·분·금액·가맹점 중 하나씩 다른 쌍 / 승인 두 건 / 완전 동일 tuple의 두 번째만 중복으로 버리고 한 요소라도 다르면 별도 거래 생성 | ING-SAVE-005, IOS-006, DEC-003 |
| T-ING-001 | 현재 명세 | text·bigText·textLines와 제목, 65,536자 초과 / Android raw DTO 생성 후 서버 envelope 구성 / 계약 한도 안에서 전달되고 초과 시 parser 우선순위 순으로 보존되며 서버에서 textLines 우선·제목이 첫 줄 | ING-001 |
| T-ING-002 | 특성화 | 같은 package·후보 본문을 29,999ms·30,000ms·30,001ms 간격으로 입력하고 카카오 알림을 `A → A+B`로 누적 갱신 / 처리 / 앞 둘 중복, 마지막 재처리, 갱신에서 A는 중복이고 새 B는 별도 observation으로 처리 | ING-004 |
| T-ING-003 | 현재 명세 | 등록 KB package+KB 본문, 등록 KB package+토스 본문, 미등록 package+KB 본문, `com.kakao.talk`의 단일 Registry 항목, client parser/source 주입 / 서버 출처 판별·parse / KB fallback 없음, 미등록 parser 미실행, 카카오톡은 `kakao-talk-financial-message`와 `kakao-talk-financial-message-parser`만 선택, spoof 필드 계약 거부 | ING-002, DEC-005, DEC-066 |
| T-QUEUE-001 | 현재 명세 | 온라인 terminal·원격 호출 중 process 종료·offline·앱 재시작·72시간 경계·partial 결과·follow-up enqueue 실패·레거시 entry·로그아웃·키 무효화 / write-ahead journal·direct submit·WorkManager 처리 / 항상 원격 호출 전 암호문 journal 존재, 온라인 terminal은 FIFO enqueue 뒤 journal 제거·Worker 없음, 실패는 같은 observation 재시도, partial 유지, QuickEdit 중복 없음, 레거시 callable 호환 | ING-008, DEC-032, DEC-066, DEC-068 |
| T-DIAG-001 | 목표 | 인증 누락·전송 전 계정 전환·미등록 출처·민감정보·파싱 성공과 무결과·카드 미등록·중복·저장 실패·장기 경과 / 진단 수집·조회 / 허용된 파서 무결과의 원문만 보존, 비관리자 접근 거부, 별도 Secret 비수집, 업무 결과 불변 | ING-005, DEC-047 |
| T-ING-BAL-001 | 목표 | balance-only, 카드 미등록+유효 잔액, 거래 성공+잔액 일시 실패, 거래 실패+잔액 성공, retry / submit / branch별 stable key·result 재생, 성공 branch 재호출·거짓 rollback 없음 | ING-008, ING-009 |
| T-PARSE-001 | 현재 명세 | 각 공급자 승인 골든 원문, Google·Samsung·MMS 후보, 카카오톡 일반 대화·현재 메시지 3개·과거 메시지·보낸이/수신 시각 접두사·후행 누적 / Android 분리·Functions parse·승인 분기 / 금액 없는 대화·과거 메시지 미전송, 금액만 있는 대화는 서버에서 거래 제외, 현재 메시지별 독립 observation, 카드 본문 시각·거래액 사용, 공개 정규화 결과와 내부 Capture 입력 일치, 승인 Port만 선택 | ING-003, ING-006, PARSE-KB-001, PARSE-NH-001, PARSE-NAVER-001, PARSE-TOSS-001, PARSE-KAKAO-001, PARSE-ONNURI-001, PARSE-PAYBOOC-001, PARSE-SAMSUNG-001, PARSE-HANA-001, PARSE-LOTTE-001, PARSE-GYEONGGI-001, PARSE-DAEJEON-001, PARSE-SEJONG-001, PARSE-CITYGAS-001, PARSE-SMSBILL-001 |
| T-PARSE-002 | 현재 명세 | 각 지원 취소 원문, 경기지역화폐 취소·잔액 독립성, 삼성 양수·음수 취소 및 잘못된 음수 승인·0·상한 초과·부호, Google·Samsung·MMS·카카오톡 현재 메시지 후보 / Functions parse·취소 분기 / 카카오톡 복합 parser를 포함해 취소와 원 금액·카드·가맹점 추출, 취소 Port만 선택 | ING-003, ING-006, PARSE-KB-001, PARSE-NH-001, PARSE-TOSS-001, PARSE-PAYBOOC-001, PARSE-SAMSUNG-001, PARSE-HANA-001, PARSE-LOTTE-001, PARSE-GYEONGGI-001 |
| T-PARSE-TIME-001 | 목표 | 기기 timezone이 서울과 다름, 게시 시각 있음·없음, 지연 재처리, 연말·연초 / 모든 parser 실행 / 서울 postedAt 또는 주입 Clock 기준의 동일 결과 | PARSE-COMMON-001, DEC-023, DEC-029 |
| T-SMS-ORDER-001 | 특성화 | 하나카드 전용 형식, 둘 이상의 parser가 동시에 성공 가능한 SMS 후보와 세종·청구 후보 / parse / 하나카드 형식은 전용 파서로만 확인, 그 외에는 명시 순서의 첫 성공, 청구는 마지막, 여민전도 발신 근거가 있을 때만 결제와 잔액을 함께 반환 | ING-007 |
| T-CITYGAS-001 | 목표 | 카카오톡 복합 parser에 제목·마감일 모두 있음, 제목 없음, 마감일 없음, 형식은 맞지만 유효하지 않은 마감일 / parse·downstream 분기 / 도시가스 고지서로 분류하고 카드 검증 없이 fixed·due-date 정책 적용, 청구 월·memo 또는 수신 월·빈 memo, 유효 마감일 또는 수신일 fallback | PARSE-CITYGAS-001, ING-SAVE-003 |
| T-ING-AUTH-001 | 현재 명세 | actor·가구·멤버·제출 capability 없음, 타 가구 actor, 유효 actor / Android 승인 제출 / 식별·인가 실패는 typed 거부와 변경 없음, 유효 actor만 creator를 포함해 거래 생성 | ING-SAVE-001 |
| T-ING-FOLLOWUP-001 | 현재 명세 | creator 있음·없음, Created+`quickEditSnapshot`, 구버전 ID-only Queue, 편집 가능한/불가능한 Duplicate·Rejected·retryable failure, receipt 확정·미확정 / Android 후속 처리 / creator 필수, 새 Created는 별도 Query 없이 snapshot으로 QuickEdit, 구버전만 Query fallback, 확정 편집 ID에서만 QuickEdit, 지정 카드만 매핑된 iOS PWA 자동 알림 | ING-SAVE-006, QE-001, DEC-013, DEC-068 |
| T-ING-PROV-001 | 목표 | 승인 observation과 검증된 creator / 최초 거래 저장 / observation·source/parser version·원 금액·가맹점·카드·시각·hash를 불변 provenance와 lineage로 거래·dedup claim과 원자 저장하고 전체 원문은 저장하지 않음 | ING-SAVE-006, ING-SAVE-007, DEC-041 |
| T-CAPTURE-LINEAGE-001 | 목표 | 자동 승인 후 가맹점·금액 수정, 항목·월 분할, 다른 승인과 합치기 / 구조 변경 / 원 provenance를 덮어쓰지 않고 모든 파생이 원 lineage 집합을 보존하며 구조 변경 원본은 superseded로 유지 | ING-SAVE-007, DEC-041 |
| T-CAN-LINEAGE-001 | 목표 | 미변경·수정·분할·다른 승인과 합쳐진 lineage, 신규 토스 결제금액과 과거 캐시백 차감 승인, 불완전 legacy, 후보 0·1·복수, commit 실패 / 취소 / 토스 10,000원 승인·500원 캐시백은 10,000원으로 저장·표시하고 수정·분할 뒤에도 총액 10,000원 취소만 연결한다. 유일 대상의 원본·파생 삭제와 다른 lineage 복원·receipt·dedup tombstone을 원자 확정하고 0건은 NotFound, 복수는 NeedsConfirmation, legacy 불완전은 typed 실패 | PARSE-TOSS-001, CAN-003, CAN-005, CAN-007, DEC-041, DEC-070 |
| T-CAN-003 | 목표 | 취소 1~30일 전 월 분할 그룹이며 취소 당일 seed 없음 / 후보 검색 / 그룹을 범위 안에서 발견하고 31일 전은 제외 | CAN-002 |

추가로 Diagnostic Adapter는 Domain 테스트에서 fake로 대체하고, 원문 저장 실패가 승인·취소 결과를 바꾸지 않는지 검증합니다. 공급자별 비식별 원문과 전체 공개 ParseResult의 단일 fixture는 [`android-provider-parser-golden.v1.json`](../../../../../../contracts/fixtures/payment-capture/android-provider-parser-golden.v1.json)이며 정상 승인, 지원 취소, 빈 필드, 0원·음수, 연말·연초, 마스킹 카드 변형을 포함합니다. 운영 Functions TypeScript parser가 이 파일을 직접 소비하며 Android Kotlin parser 복사본은 두지 않습니다. parser 선택 테스트는 성공 parser ID 목록 같은 합성 입력으로 fixture를 대체할 수 없습니다.

등록 카드 매칭의 공유 시나리오 T-CARD-001은 [결제 설정 모듈 테스트 시나리오](../payment-configuration/requirements.md#8-모듈-테스트-시나리오)가 소유합니다. 이 모듈은 해당 계약 fixture를 소비합니다.

연도 추론의 공유 시나리오 T-PARSE-003은 [Shortcut 모듈 테스트 시나리오](../shortcut-ingestion/requirements.md#9-모듈-테스트-시나리오)가 소유합니다. Android 원문을 처리하는 Functions parser도 같은 `FixedClock` JSON fixture를 소비합니다.

## 10. 코드 근거

- [알림 수집 Service](../../../../../../android/app/src/main/java/com/household/account/service/CardNotificationListenerService.kt)
- [Android raw Envelope](../../../../../../android/app/src/main/java/com/household/account/paymentcapture/RawNotificationEnvelopeV1.kt)
- [Android 원문 후보 분리](../../../../../../android/app/src/main/java/com/household/account/paymentcapture/RawNotificationCandidateFactory.kt)
- [Android 전송 admission](../../../../../../android/app/src/main/java/com/household/account/paymentcapture/RawNotificationForwardingPolicy.kt)
- [서버 원문 제출 Application](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/application/androidRawNotificationSubmissionApplication.ts)
- [Capture 제출 Application](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/application/captureSubmissionApplication.ts)
- [진단 로그 Repository](../../../../../../android/app/src/main/java/com/household/account/data/NotificationDebugLogRepository.kt)
- [진단 Callable](../../../../../../functions/src/bootstrap/firebaseNotificationDiagnostic.ts)
- [진단 Firestore Adapter](../../../../../../functions/src/adapters/firebase/payment-capture/firebaseDiagnosticDocumentStore.ts)
- [본인 카드 판정 정책](../../../../../../functions/src/contexts/payment-capture/configuration/domain/policies/ownCardResolution.ts)
- [가맹점 규칙 선택 정책](../../../../../../functions/src/contexts/payment-capture/configuration/domain/policies/merchantRuleSelection.ts)
- [카테고리 Repository](../../../../../../android/app/src/main/java/com/household/account/data/CategoryRepository.kt)
- [서버 parser catalog](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/androidProviderParserCatalog.ts)
- [서버 카드 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/cardProviderParsers.ts)
- [서버 wallet parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/walletProviderParsers.ts)
- [서버 지역화폐 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/localCurrencyProviderParsers.ts)
- [서버 SMS parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/paymentMessageParser.ts)
- [카카오톡 복합 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/kakaoTalkFinancialMessageProviderParser.ts)
- [서버 도시가스 parser](../../../../../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/policies/parseCityGasBill.ts)

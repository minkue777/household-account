# iOS Shortcut 지출 입력 모듈 요구사항

> 상위 Bounded Context: [Payment Capture](../../requirements.md)  
> 아키텍처 역할: HTTP Inbound Adapter / Application  
> 상세 설계: [모듈 상세 설계](design.md)  
> 상태와 테스트 수준 표기는 [공통 문서 규칙](../../../../governance/conventions.md)을 따릅니다.

## 1. 독립 모듈 책임

이 모듈은 iOS Shortcut HTTP 요청을 검증·정규화하고 카드 승인·취소 메시지를 결제 observation 명령으로 변환합니다. 입력 채널의 인증, 카드 메시지 파싱, 거래 소유자 결정, 승인 중복 방지, 응답 계약을 소유하며 거래 생성·취소와 알림 전송 구현은 각각 공통 Capture·거래 원장·알림 모듈의 포트에 위임합니다.

## 2. 포함·제외 범위

포함 범위:

- Shortcut HTTP 요청 method·인증·필수 필드 검증
- 단축어 자동 연결용 일회용 코드와 가구원별 결제 전송용 키 발급·교체
- 다양한 JSON 값 형태의 문자열 정규화
- 승인·취소 종류와 카드 라벨·금액·일시·가맹점·카드 번호 파싱
- scoped credential에서 Actor·가구를 결정하고 현재 멤버의 등록 카드 증거를 검증
- 의도적으로 넓은 거래 중복 정책 적용
- 신규·중복 경로별 HTTP 응답 작성과 알림 요청 결과 관측

제외 범위:

- 일반 Web·Android 거래 입력
- 거래 aggregate와 카테고리 정책의 소유권
- 등록 카드 및 FCM FID endpoint의 수명주기
- 실제 FCM 대상 계산·전송·실패 토큰 정리
- HTTP 플랫폼 wrapper와 Firebase Admin 초기화

## 3. 소유 데이터

| 데이터 | 이 모듈의 권한 | 비고 |
|---|---|---|
| Shortcut 요청·응답 DTO | 소유 | 검증 오류, 중복, 저장, 알림 시도 결과를 구분합니다. |
| Shortcut 카드 parser 규칙 | 소유 | 지원 카드 라벨과 레거시 카드 정규화를 포함합니다. |
| Shortcut credential record | 소유 | 키 원문은 저장하지 않습니다. 키 hash·식별자·권한 범위·수명주기 정보와 해당 키로 수신한 최신 카드 앱 알림의 시각·처리 상태만 둡니다. |
| `households/{householdId}/shortcutConnections/{subjectHash}` | 소유 | 본인별로 코드의 HMAC, 가구·사용자, 기존 자격 ID와 버전, 만료 시각을 보관합니다. 유효기간은 5분이며 새 코드가 이전 코드를 대체합니다. |
| `notification_debug_logs`의 Shortcut 진단 문서 | 제한된 임시 Writer | IOS-014에 따라 인증된 앱 알림·문자 중 파서가 거부한 원문만 저장합니다. 관리자·진단 역할만 읽으며 DEC-002·047에 따라 진단 기능과 함께 제거합니다. |
| `expenses` | 비소유 Writer | 거래 원장 모듈의 멱등 생성 포트를 사용합니다. |
| `households` | 읽기 의존 | 존재 여부와 기본 카테고리를 조회합니다. |
| `registered_cards` | 읽기 의존 | 현재 구현이 직접 읽습니다. 목표 구조에서는 Shortcut이 물리 컬렉션을 읽지 않고 Payment Configuration에 인증된 현재 멤버 범위의 카드 eligibility를 요청합니다. |
| `fcmTokens` | legacy 읽기 의존 | 현재 구현의 owner 후보 확인과 알림 모듈 호출에 사용하지만 목표 구조에서는 제거합니다. FID는 생성자 신원이나 카드 소유권의 근거가 아니며 Shortcut은 Notifications 공개 Port만 호출합니다. |

## 4. 공개 계약·의존 모듈

설정에서 `shortcut.prepare-connection.v1` 명령으로 일회용 코드를 받습니다. 단축어는 `addExpenseFromMessage`에 `shortcut-connection.v1` 요청으로 이 코드를 보내고 전송용 키를 한 번 받습니다. 이 요청은 결제 처리와 분리됩니다. [설치 및 요청 형식](runtime-configuration.md)을 따릅니다.

기존 문자 자동화·카드 앱 알림·연결 확인은 같은 POST 요청과 Shortcut 전용 `Authorization` 키를 사용합니다. 본문은 `contractVersion: "shortcut-payment.v1"`과 `message` 두 필드입니다. householdId와 creatorMemberId는 credential claim과 현재 Membership으로 결정합니다. 결제 응답은 `shortcut-payment-response.v1`에서 거래 결과와 알림 상태를 분리합니다. 연결 확인에 성공하면 본문 없이 HTTP 204를 반환합니다.

의존 모듈:

- [가구·접근](../../../access-household/modules/household-access/requirements.md): 가구 존재와 호출자 멤버십 검증
- [Payment Capture](../../requirements.md): 승인 observation은 공통 생성 경로로, 취소 observation은 공통 cancellation Port로 분기
- [거래 원장](../../../household-finance/modules/ledger/requirements.md): 중복에 안전한 지출 생성과 확정된 capture lineage의 원자 취소
- [결제 설정](../payment-configuration/requirements.md): 인증된 현재 멤버 범위의 등록 카드 일치 여부 조회
- [푸시 알림](../../../notifications/modules/notifications/requirements.md): owner 대상 알림 명령과 전달 결과
- Clock·ID 생성기·Transaction boundary: 동시 요청 멱등성과 날짜 추론 테스트를 위해 주입

## 5. 요구사항

| ID | 상태 | 요구사항 | 경계·예외 | 근거 | 테스트 |
|---|---|---|---|---|---|
| IOS-001 | 호환·목표 | Shortcut 결제 요청은 POST `application/json` body의 contractVersion·message만 받고 householdId·owner는 credential claim과 현재 Membership에서 결정한다. | 필수값·credential 불일치·파싱 실패는 구분된 typed 오류다. 구형 household·owner alias는 명시적 호환 창의 HTTP Facade에서만 소비·폐기하며 Actor·가구·Domain Command를 바꾸지 않는다. | [Shortcut HTTP Adapter](../../../../../../functions/src/bootstrap/firebaseShortcutHttp.ts) | U, C, I |
| IOS-002 | 현재 명세 | 문자열·숫자·불리언·배열·객체로 들어오는 Shortcut 값을 정규화한다. | 객체는 알려진 우선 키를 사용한다. | 같은 근거 | U |
| IOS-003 | 목표 명세 | 선두의 문자 전송 표지 `[Web발신]`은 결제 정보가 아니므로 제거한 뒤 지원 카드사 승인·취소 헤더와 금액, MM/DD HH:mm, 가맹점을 추출하며 카드사 증거를 필수로 검증한다. NH 문자는 `NH카드{마스킹번호}승인`과 `NH카드{마스킹번호}승인취소`, 선택적인 별도 명의자 행, 금액 행, 별도 일시·가맹점 행과 후행 `총누적`을 지원하고 `승인취소`를 cancellation observation으로 분류한다. 롯데의 가맹점 우선·`명의자 롯데5*5*`·쉼표 없는 일시불 형식과 `[롯데카드]`·`명의자 07월 이용`·`교통카드 3건 3,200원 승인` 월 합계 형식, KB의 `KB국민체크(1164)`·별도 명의자·일시·금액·`가맹점 사용` 형식도 지원한다. 하나카드의 괄호형 번호와 명의자, 일시불 금액, 거래 일시, 상태, 가맹점 다섯 행은 Android와 같은 [하나카드 파서](../android-payment-ingestion/requirements.md#52-지원-입력-형식)로 처리한다. 일시불 행이 `일시불취소`이거나 상태가 `취소`·`승인취소`이면 취소로 처리한다. 일반 일시불의 `누적 …원` 또는 `승인`은 승인이다. CR·LF뿐 아니라 iOS Unicode 줄 구분자를 같은 행 경계로 정규화한다. | NH 취소에서도 누적액이 아닌 취소 금액·발생 일시·가맹점·카드 증거를 보존한다. 롯데 교통카드 월 합계는 명시된 이용 월의 마지막 날과 문자 수신 시각으로 한 건을 만들고 가맹점에 건수를 보존한다. 바우처 이용·잔액 안내는 결제 승인·취소가 아니므로 거부한다. 표지를 제거한 본문에서 지원 카드사 증거를 찾지 못하면 `CARD_COMPANY_REQUIRED` 또는 `UNSUPPORTED_CARD_COMPANY`로 거부하고 거래·알림을 만들지 않는다. 명의자 행은 생성자 판단에 사용하지 않고 생성자는 credential의 현재 가구원 ID로만 결정한다. 후행 누적액은 거래 금액으로 사용하지 않으며 삼성 fallback은 레거시 특성화에만 남긴다. | 같은 근거와 [DEC-030](../../../../governance/decisions.md#dec-030) | U |
| IOS-004 | 목표 명세 | 연도 없는 결제 시각은 서울 수신 시각보다 미래가 아닌 가장 가까운 연도로 추론한다. | 수신 연도의 월·일·시·분 후보가 미래면 전년으로 내리고, 윤년처럼 유효하지 않으면 유효한 가장 가까운 과거 연도를 사용한다. 미래 허용 오차는 두지 않으며 Android와 같은 versioned Policy·fixture를 사용한다. | 같은 근거와 [DEC-029](../../../../governance/decisions.md#dec-029) | U, C |
| IOS-005 | 특성화 | 현재 구현은 요청값이 같은 가구의 FCM owner이면 즉시 채택하고, 아니면 카드 라벨·wildcard 번호가 맞는 첫 등록 카드 owner, 해당 카드사의 유일 owner, 비어 있지 않은 요청 owner, null 순으로 결정한다. | Firestore 반환 순서와 타 멤버 카드에 결과가 의존하는 레거시 동작이며 목표 정책으로 유지하지 않는다. DEC-028 전환 전 회귀 비교에만 사용한다. | 같은 근거와 [DEC-028](../../../../governance/decisions.md#dec-028) | U, I |
| IOS-006 | 현재 명세 | 같은 가구·날짜·시간·금액·가맹점 거래가 이미 있으면 중복으로 판정해 새 문서를 만들지 않는다. | 카드·source는 의도적으로 기준에 포함하지 않는다. 같은 조건의 실제 재결제보다 parser 중복 오동작을 차단하는 것을 우선한다. | 같은 근거 | U, I |
| IOS-007 | 목표 명세 | 신규 승인은 인증된 현재 멤버의 등록 카드가 하나 이상 일치할 때만 expense, 가구 기본 카테고리, 빈 memo, `ios-shortcut` source, 현재 멤버의 필수 `creatorMemberId`와 파싱된 카드 증거를 저장한다. Canonical `cardDisplay`에는 카드사와 번호를 조합한 완성 표시값을 둔다. | 타 멤버 카드는 조회 후보에서 제외한다. 문자에 번호가 없으면 본인이 소유한 같은 카드사 카드가 한 장일 때 그 카드를 확정하고, 여러 장이면 생성은 허용하되 하나를 임의 선택하지 않는다. 본인 카드가 일치하지 않으면 거래·알림을 만들지 않는다. Legacy Projection은 기존 Web 호환 기간에 완성 `cardDisplay`를 `cardLastFour` 표시 슬롯에도 기록하며, 번호 1876의 별도 cardType 규칙은 레거시 특성화이다. | 같은 근거와 [DEC-013](../../../../governance/decisions.md#dec-013), [DEC-028](../../../../governance/decisions.md#dec-028) | U, I |
| IOS-008 | 목표 명세 | 신규 승인을 Ledger와 함께 확정한 `TransactionRecorded.v1` Outbox event는 생성자 멤버와 `ios-pwa-push` capability만 지정하고, Notifications가 생성자 본인의 모든 활성 iPhone PWA endpoint에 편집 링크 푸시를 비동기로 보낸다. | Payment Capture는 물리 endpoint를 선택하거나 FCM을 직접 호출하지 않는다. QuickEdit을 사용할 수 없는 iPhone의 편집 진입을 대체하며 다른 가구원·Android·desktop endpoint에는 자동 전송하지 않는다. HTTP 거래 성공은 푸시 성공을 보장하지 않는다. | [Shortcut HTTP Adapter](../../../../../../functions/src/bootstrap/firebaseShortcutHttp.ts), [Notification Outbox consumer](../../../../../../functions/src/bootstrap/firebaseNotificationOutbox.ts), [DEC-013](../../../../governance/decisions.md#dec-013) | I, E2E |
| IOS-009 | 현재 명세 | 중복이면 새 거래 없이 기존 거래를 가리키는 `CaptureDuplicateObserved.v1` Outbox event를 한 번 만들고, HTTP는 공개 `shortcut-payment-response.v1`의 `transaction`과 `notification`을 분리해 응답한다. | 현재 활성 legacy HTTP 호환 창은 없다. 응답 최상위에 `success`·`duplicate`·`notificationSent`·`targetOwner`를 추가하지 않으며 HTTP 거래 성공을 실제 푸시 전달 성공으로 표현하지 않는다. 과거 V2→legacy mapper 계획은 폐기된 호환 설계로만 보존한다. | [Shortcut HTTP Adapter](../../../../../../functions/src/bootstrap/firebaseShortcutHttp.ts), [공개 응답 Schema](../../../../../../contracts/schemas/payment-capture/shortcut-payment-response.v1.schema.json), [폐기된 호환 설계](design.md#54-현행-http-응답과-폐기된-호환-설계) | U, I, E2E |
| IOS-010 | 결함 | Shortcut은 credential claim이 가리키는 존재하는 가구와 권한 있는 호출자, 양의 정수 금액, 실제 달력 날짜, 유효한 시간을 검증해야 한다. | 현재 레거시 body의 존재하지 않는 householdId, 일부 0·NaN 가능 입력, 비정상 날짜·시간, 임의 owner를 충분히 막지 못한다. 목표 body에는 householdId·owner가 없고 서버 claim과 Membership만 신뢰한다. | 같은 근거 | U, C, I |
| IOS-011 | 결함 | IOS-006의 중복 방지는 동시 요청에도 원자적·멱등이어야 한다. | 현재 query 후 add가 트랜잭션이 아니어서 같은 요청이 동시에 도착하면 둘 다 저장될 수 있다. 넓은 중복 기준 자체는 의도한 정책이다. | 같은 근거 | U, I |
| IOS-012 | 결함 | Shortcut HTTP ingress는 POST `application/json`과 지원 contract version만 허용하고 body·field·idempotency key에 유한 상한을 두며 credential·IP별 rate limit과 비용 quota를 Application 호출 전에 적용해야 한다. | OPTIONS는 preflight만 처리하고 거래 Application을 호출하지 않는다. CORS allowlist는 인증이 아니므로 허용 origin이어도 credential·Membership 검증을 생략하지 않는다. 한도 값은 양의 유한 배포 config이며 초과 요청은 저장·파싱·알림 없이 413·429 또는 안정 검증 오류로 끝낸다. | [Shortcut HTTP Adapter](../../../../../../functions/src/bootstrap/firebaseShortcutHttp.ts) | C, I, 보안 E2E |
| IOS-013 | 목표 명세 | 로그인한 활성 가구원만 본인·가구·`paymentCapture:submit` 범위로 단축어를 연결한다. 가구원 초대 아래에 iOS 27부터 지원한다고 안내한다. 프로젝트별 새 공유본이 설정되면 단축어를 추가하고 자동화를 켠 다음 가계부에서 자동 연결 또는 다시 연결을 누른다. 단축어에서 확인하면 일회용 코드를 결제 전송용 키로 교환하고 단축어 전용 저장소에 보관한다. | 웹은 장기 키를 받거나 클립보드를 쓰지 않는다. 명령 재전송 시 `alreadyPrepared`만 반환한다. 준비만으로는 기존 키를 폐기하지 않는다. 유효한 코드 교환 시점에 기존 키 폐기·새 키 발급·코드 소비를 원자 처리한다. 가구원 자격 상실·가구 삭제·기존 자격 변경·만료·코드 재사용 시 교환을 거부한다. 서버는 코드와 키 원문을 보존하지 않는다. 결제 전송용 키는 정기 만료되지 않으며 PWA 로그아웃만으로 폐기되지 않는다. 새 링크가 없거나 기존 공용 링크와 같으면 발급·재발급·복사 방식을 유지한다. | [연결 명령](../../../../../../functions/src/bootstrap/commands/shortcutCredentialHouseholdCommandHandlers.ts), [교환 처리](../../../../../../functions/src/bootstrap/firebaseShortcutHttp.ts), [런타임 구성](runtime-configuration.md) | C, UI, 보안 E2E |
| IOS-014 | 임시 진단 | Shortcut 자격과 현재 Membership을 검증한 뒤 파서가 거부한 앱 알림·문자만 `notification_debug_logs`에 저장한다. 원문, 정규화한 메시지, 인증된 가구·구성원, payload·credential 식별 해시, 거부 사유와 수집 시각을 남긴다. | KB Pay 알림, 민감정보 감지, 연결 확인, 인증·인가·입력 검증 실패, 파싱 성공은 제외한다. 카드 미등록·중복·후속 처리 장애는 파싱 실패에 포함하지 않는다. 같은 자격으로 다시 보낸 동일 원문은 한 문서로 합친다. 원문을 일반 로그·Event·receipt·Outbox·응답에 넣지 않는다. 진단 실패는 HTTP 결과·거래·알림이나 재시도에 영향을 주지 않는다. | [DEC-002](../../../../governance/decisions.md#dec-002), [DEC-047](../../../../governance/decisions.md#dec-047) | U, I, 보안 E2E |
| IOS-015 | 목표 명세 | parser가 cancellation observation을 만들면 Shortcut은 신규 지출 생성이나 승인 중복 경로를 직접 호출하지 않고 `CaptureEnvelope.v1`을 공통 Payment Intake에 한 번 제출해 공통 Capture cancellation Port로 위임한다. | 인증된 현재 멤버의 카드 증거를 검증한 뒤 DEC-012의 금액·정규 가맹점·카드 완전 일치와 후보 유일성, DEC-031의 원거래 부재 무변경, DEC-041의 capture lineage 전체 원자 취소 정책을 Android와 그대로 공유한다. 완전 일치 없음은 `NotFound`, 복수는 `NeedsConfirmation`이며 Shortcut이 후속 실승인 금액만 보고 앞선 가승인을 추정 삭제하거나 별도 취소 정책을 만들지 않는다. | [Android 취소 설계](../android-payment-ingestion/design.md#53-취소-submit), [DEC-012](../../../../governance/decisions.md#dec-012), [DEC-031](../../../../governance/decisions.md#dec-031), [DEC-041](../../../../governance/decisions.md#dec-041) | U, C, I |
| IOS-016 | 현재 명세 | 자동 연결용 단축어는 문자 수신 조건이나 문자 필터 없이 경기지역화폐 등 선택한 앱의 알림만 처리한다. 모든 앱에서 인증번호·비밀번호·보안 코드·OTP를 제외한다. 카카오톡만 본문에 `1,200원` 또는 `1200 원` 같은 금액이 있어야 한다. 개인 대화와 광고도 이 조건에 맞으면 전송될 수 있다. 다른 앱은 제목이나 본문이 있으면 전송한다. 기존 공용본의 문자 전송과 서버 처리는 유지한다. 앱 알림은 제목·본문을 첫 줄 `[카드알림]` 뒤에 줄바꿈으로 이어 기존 `shortcut-payment.v1`의 `message`로 전송한다. 서버는 Android와 같은 카드·간편결제·지역화폐 파서와 본인 카드 검증·중복 방지·취소 정책을 사용한다. 경기지역화폐의 승인·명시적 취소는 반영한다. 경기·대전·세종의 잔액은 지출 처리 결과와 무관하게 저장하지 않는다. | 앱 이름으로 카드사를 추정하지 않는다. 카카오톡으로 전달된 삼성·하나카드 승인·취소는 대화방 제목과 무관하게 본문만으로 거래가 확인되어야 한다. 카드번호와 거래 시각의 필수 여부는 공통 파서의 거래 형식별 규칙을 따른다. 인증번호·광고·상태가 상충하는 알림과 한 건으로 구분할 수 없는 거래는 거부한다. 파서가 거부한 앱 알림에는 문자와 같은 IOS-014 진단 기준을 적용한다. 설정에는 자동화 설정 방법을 그림으로 안내하고, 마지막 수신 시각과 처리 상태는 표시하지 않는다. 미지원 알림은 지출로 등록하거나 소급 처리하지 않는다. 잔액 안내만 있으면 `classified`로 분류해 HTTP 204로 응답한다. 원문과 잔액 값을 저장하지 않고 마지막 결제 알림 상태도 바꾸지 않는다. | [알림 파서](../../../../../../functions/src/contexts/payment-capture/shortcut-ingestion/domain/policies/shortcutNotification.ts), [자동화 안내](../../../../../../web/src/components/settings/ShortcutAutomationGuide.tsx) | U, C, E2E |
| IOS-017 | 현재 명세 | 정규화한 `message`가 정확히 `[가계부 연결 확인]`이면 기존 인증·권한·호출 한도 검증 후 본문 없는 HTTP 204를 반환한다. | 결제 파싱·거래·알림·원문 진단 없이 종료하고 카드 앱 알림 상태를 바꾸지 않는다. 기존 단축어 요청과 호환되도록 서버 응답은 유지하며 설정 화면은 연결 확인 링크와 결과를 제공하지 않는다. | [요청 처리기](../../../../../../functions/src/contexts/payment-capture/shortcut-ingestion/application/shortcutHttpRequestProcessorApplication.ts), [설정](../../../../../../web/src/components/settings/ShortcutSettings.tsx) | C, E2E |

문자와 앱 알림은 [공통 카드 파서](../android-payment-ingestion/requirements.md#추가-카드-알림-판정)를 사용합니다. 발신번호와 웹 발신 표시 유무는 등록 조건에 포함하지 않습니다. 단축어는 표지와 제목을 구분한 뒤 공통 결과를 그대로 사용합니다. 국민카드 한 줄·여러 줄 거래와 요약형, 상품명에 관계없이 같은 형식으로 온 현대카드 일시불 승인, 롯데카드의 날짜만 있는 취소완료, 하나Pay 승인·취소를 문자와 앱 알림에서 같은 기준으로 처리합니다. 하나Pay는 결제 제목과 고유한 본문 형식이 모두 필요합니다.

입출금·납부 예정 등 [거래에서 제외하는 알림](../android-payment-ingestion/requirements.md#원장에-반영하지-않는-알림)을 식별하면 HTTP 204로 응답합니다. 동일한 요청은 같은 응답을 반환합니다. 원문과 분류 결과는 저장하지 않으며 마지막 결제 처리 상태도 바꾸지 않습니다.

## 6. 현재 흐름

`shortcut-connection.v1` 요청은 일회용 코드를 교환하고 종료합니다. 결제 파서·거래·푸시·진단·결제 영수증을 만들거나 호출하지 않습니다. 이미 연결된 단축어의 `shortcut-payment.v1` 요청은 아래 순서로 처리합니다.

1. `firebaseShortcutHttp`가 POST/JSON/version·크기·CORS·IP/credential 제한을 적용합니다. `ShortcutHttpRequestProcessor`는 scoped credential과 현재 Membership으로 Actor를 확정합니다.
2. 정규화한 입력이 연결 확인이면 204로 종료합니다. `[카드알림]`으로 시작하면 앱 알림 파서로, 그 외에는 문자 파서로 전달합니다. 두 파서는 같은 서울 연도 정책을 적용하고 결제 HTTP receipt는 최초 수신 시각과 완료 결과를 보존합니다.
3. 파서가 거부하면 `IOS-014`에 따라 민감정보가 감지되지 않은 원문만 별도로 저장합니다. 파싱에 성공한 입력은 공통 Capture Intake에 전달합니다. 본인 카드·가맹점 규칙·중복·취소 정책과 원자 Ledger 저장은 Android와 공유합니다.
4. 원장 저장/중복 관찰 Outbox를 통해 비동기 알림을 요청하고, HTTP는 transaction과 notification 상태를 분리한 공개 응답을 반환합니다. HTTP 함수는 직접 푸시를 보내지 않습니다.
5. 진단 저장은 HTTP 응답 시간을 남긴 범위에서만 기다립니다. 진단이 지연되거나 실패해도 같은 키로 재전송하면 저장한 처리 결과를 반환하고 거래와 알림을 추가하지 않습니다.

IOS-005 owner 추정은 과거 특성화이며 현재 실행 경로가 아닙니다. 별도 ShortcutPaymentRecording/OutboxResponse/NotificationOutcome Application은 제거했습니다. HTTP 단위 테스트의 Intake는 전달 인자·호출 수·응답 변환만 검증하는 stub이며 실제 저장/Outbox 검증은 공통 Capture adapter/E2E가 담당합니다.

## 7. 전환 이전 결함 기록

아래는 이전 구현의 역사이며 현재 미해결 목록이 아닙니다. 현재 실행 경로는 6절을 기준으로 합니다.

- 공개 HTTP 함수가 코드에 고정된 정적 공유 토큰으로만 보호되고 응답에 민감한 원문을 포함합니다.
- 호출자 멤버십, 가구 존재, 양의 정수 금액, 실제 달력 날짜·시간, 요청 owner 권한 검증이 충분하지 않습니다.
- 중복 조회와 지출 추가가 한 원자적 경계에 없어 동시 요청이 같은 거래를 둘 이상 만들 수 있습니다.
- 카드사 헤더가 없으면 삼성으로 간주하는 현재 동작은 DEC-030에 따라 목표 parser에서 제거해야 합니다.
- 레거시 owner 판정은 Firestore 반환 순서와 타 멤버 카드에 결과가 의존하며, DEC-028 목표 정책으로 제거해야 합니다.
- 현재 Android와 Shortcut의 연도 추론 정책이 다르므로 DEC-029의 공통 Policy로 교체해야 합니다.
- 현재 iPhone 개인용 자동화와 Shortcut parser가 승인 문자만 대상으로 해 `NH카드{마스킹번호}승인취소`가 공통 Capture 취소 경로에 도달하지 않습니다.
- 신규 거래는 trigger, 중복 거래는 HTTP 함수가 직접 푸시를 보내 전달 보장과 응답 의미가 서로 다릅니다.
- HTTP 저장 성공은 비동기 푸시 성공을 보장하지 않지만 현재 관측·재시도 계약이 명확하지 않습니다.
- 공개 함수가 wildcard CORS와 정적 token에 의존하며 method·content type·version·body·field·호출량의 공통 유한 경계가 없습니다. (`IOS-012`, `IOS-013`)

## 8. 관련 제품 결정

| 결정 | 상태 | 이 모듈에 미치는 영향 |
|---|---|---|
| [DEC-003](../../../../governance/decisions.md#dec-003) | 확정 | 같은 가구·날짜·시간·금액·가맹점 거래를 카드·source와 무관하게 중복으로 버립니다. 동시 요청에도 이 정책을 원자적으로 보장해야 합니다. |
| [DEC-012](../../../../governance/decisions.md#dec-012) | 확정 | Shortcut 취소도 금액·정규 가맹점·카드가 모두 일치하는 유일한 원거래만 공통 Capture 취소 경로로 처리합니다. |
| [DEC-020](../../../../governance/decisions.md#dec-020) | 확정 | 생성자 본인의 모든 활성 iPhone 홈 화면 PWA endpoint로 전달합니다. Android endpoint에는 보내지 않으며 endpoint 유무를 생성자 신원의 근거로 사용하지 않습니다. |
| [DEC-013](../../../../governance/decisions.md#dec-013) | 확정 | creatorMemberId는 필수이며 신규 지출 편집 푸시는 생성자 본인의 iPhone endpoint에만 보냅니다. |
| [DEC-023](../../../../governance/decisions.md#dec-023) | 확정 | 현재 날짜·연말·회계일의 timezone은 Asia/Seoul로 고정하며 기기·서버 기본 timezone을 사용하지 않습니다. |
| [DEC-028](../../../../governance/decisions.md#dec-028) | 확정 | 인증된 현재 멤버의 카드만 조회하고 하나 이상 일치하면 등록합니다. 다른 가구원의 같은 카드사·wildcard 일치는 무시하며, 본인 카드가 여러 개 일치해도 거래 생성은 허용합니다. |
| [DEC-029](../../../../governance/decisions.md#dec-029) | 확정 | 연도 없는 월·일·시·분은 서울 수신 시각보다 미래가 아닌 가장 가까운 연도로 선택하며 Android와 같은 Policy·fixture를 사용합니다. |
| [DEC-030](../../../../governance/decisions.md#dec-030) | 확정 | 카드사 헤더 누락·미지원 입력은 추정하지 않고 거부하며 거래·알림을 만들지 않습니다. |
| [DEC-033](../../../../governance/decisions.md#dec-033) | 확정 | 문자·카드 앱 알림·연결 확인은 같은 `shortcut-payment.v1`을 사용합니다. 전송용 키는 사용자·가구 범위로 제한되며 폐기할 수 있습니다. 가구와 작성자는 인증 정보로 결정합니다. 기존 공용본의 붙여넣기 방식은 호환 경로로 유지합니다. 자동 연결용 공유본은 IOS-013의 일회용 코드 교환을 사용합니다. |
| [DEC-031](../../../../governance/decisions.md#dec-031) | 확정 | Shortcut 취소도 완전 일치 원거래가 없으면 무변경 종료하고 이후 승인을 억제하지 않습니다. |
| [DEC-041](../../../../governance/decisions.md#dec-041) | 확정 | 완전 일치하는 유일한 Shortcut 취소는 공통 Capture·Ledger 경로에서 같은 capture lineage의 원본·파생 거래를 원자 취소합니다. |
| [DEC-002](../../../../governance/decisions.md#dec-002), [DEC-047](../../../../governance/decisions.md#dec-047) | 확정 | IOS-014가 허용한 진단 원문에 검토 후 삭제와 가구별 만료 기준을 적용합니다. |

연도 추론 정책은 DEC-029로 확정되었습니다.

## 9. 모듈 테스트 시나리오

| 테스트 ID | 종류 | Given / When / Then | 연결 요구사항 |
|---|---|---|---|
| T-IOS-001 | 목표 | 동일 Shortcut 요청 두 개를 동시에 실행 / 저장 / 지출 한 건 | IOS-011 |
| T-IOS-002 | 목표 | 존재하지 않는 가구·비정상 금액·날짜·시간·본인 카드 불일치·지원하지 않는 message / HTTP 요청 / parse·검증 오류이며 저장·알림 없음 | IOS-001, IOS-010, IOS-007, DEC-028 |
| T-IOS-003 | 목표 | GET·OPTIONS·잘못된 content type/version·body/field/key 경계·rate/quota 초과 / Shortcut HTTP / OPTIONS 외 허용 POST만 Application 한 번, 나머지는 저장·파싱·알림 없이 405·415·413·429 또는 검증 오류 | IOS-001, IOS-012 |
| T-IOS-004 | 특성화 | 문자열·숫자·불리언·중첩 배열·known/unknown 객체·순환 객체 / Shortcut value 정규화 / 우선 key의 안정 문자열 또는 명시적 빈 값 | IOS-002 |
| T-IOS-OWNER-LEGACY-001 | 특성화 | 같은 가구 FCM owner, 저장 순서상 첫 일치 등록 카드, 카드사의 유일 owner, 요청 owner, 타 가구·복수 owner / legacy owner 판정 / 명시 우선순위 결과를 재현하되 목표 Writer 권한 근거로 사용하지 않음 | IOS-005, DEC-028 |
| T-IOS-NOTIFY-001 | 현재·목표 | 신규 Created, 생성자의 iOS·Android·desktop endpoint와 타 멤버 iOS endpoint, 전달 성공·지연·실패 / 편집 알림 / 생성자 활성 iPhone PWA만 대상이며 거래와 delivery 상태를 분리하고 실패해도 거래를 롤백하지 않음 | IOS-008, DEC-013, DEC-020 |
| T-IOS-NOTIFY-002 | 현재·목표 | Duplicate, 생성자 endpoint 0·1, 전달 성공·failed·unknown·permanent와 같은 요청 재실행 / 중복 알림 / 새 거래 없이 기존 거래용 event·대상·결과를 구분하고 동일 요청은 event·delivery 하나 | IOS-009, DEC-020 |
| T-PARSE-003 | 목표 | 1월 수신 `12/31`, 같은 날의 몇 분 뒤 시각, 12월 수신 `01/01`, 윤년 `02/29`, 불가능한 날짜·시각 / Android·Shortcut parse / 미래 후보는 전년, 가장 가까운 유효 과거 연도, 불가능한 값은 오류 | SYS-005, IOS-004, DEC-029 |
| T-PARSE-004 | 목표 | 카드 앱 알림 한 건·복수 건, 정상 승인 헤더, 하나카드 5행의 누적·승인·취소, NH `승인취소` 헤더, 삼성 양수·음수 취소와 음수 승인·0·상한 초과·잘못된 부호, 헤더 누락·미지원 헤더 / Shortcut parse / 승인은 approval, NH 승인취소와 삼성·하나 취소는 양의 원금을 가진 cancellation observation을 만들고 누락·미지원은 typed 오류이며 거래·알림 없음 | IOS-003, IOS-010, IOS-015, IOS-016, DEC-030 |
| T-IOS-SEC-001 | 목표 | 무인증 RegisterEndpoint·rename·Shortcut·dividend save / 호출 / 모두 권한 오류와 변경 없음 | ADM-002, IOS-010, PUSH-009 |
| T-IOS-SEC-002 | 목표 | CORS 허용 origin이지만 credential 없음·폐기·교체된 이전 키·Membership 상실·타 capability·body의 위조 household/owner, 동일 발급 idempotency key 재전송, 무인증 연결 확인 / Shortcut 호출·발급 / claim의 현재 Actor·가구만 사용하거나 Membership·Application·저장소 호출 전 권한 오류이며, 발급 재전송은 새 자격·원문 없이 `AlreadyIssued` 메타데이터만 반환 | IOS-001, IOS-012, IOS-013, IOS-017, DEC-033 |
| T-IOS-INSTALL-001 | 목표 | 새 공유 링크의 유무와 기존 링크 일치 여부에 따른 화면을 확인한다. 자동 연결·다시 연결에서 설치 중단, 동일 명령 재전송, 만료, 새 코드 준비, 동시 교환, 가구원 자격 상실을 검증한다. 준비 시 기존 키는 유효하고 교환 시 한 건만 성공하며 이전 키는 폐기된다. 웹·서버 로그·영수증에 장기 키가 남지 않는다. iPhone에서 경기지역화폐 선택, 앱 알림만 실행, 카카오톡 본문 금액 및 인증번호 필터를 확인한다. 기존 공용본의 발급·복사·재발급·문자 전송과 연결 확인 204도 유지한다. | IOS-013, IOS-016, IOS-017, DEC-033 |
| T-IOS-COMPAT-001 | 현재 계약 E2E | 실제 인증된 Shortcut 승인·중복 요청 / 공개 HTTP 응답 / `shortcut-payment-response.v1`이며 `transaction`과 `notification`이 분리되고 최상위 `success`·`duplicate`·`notificationSent`·`targetOwner`가 없음; 거래 생성·중복 결과와 비동기 알림 상태를 혼동하지 않음 | IOS-008, IOS-009 |
| T-IOS-DIAG-001 | 임시 진단 | 앱 알림·문자의 파싱 성공·거부와 재전송, 카드 미등록·중복, 연결 확인, 잔액 전용 안내와 결제·잔액 복합 입력, 인증·입력 오류, 민감정보, 진단 저장 장애 / Shortcut 호출 / 허용된 파서 거부만 자격·원문별 한 문서에 원문·정규화 결과와 거부 사유를 저장한다. 잔액 안내는 204로 종료하고, 복합 입력은 결제만 처리한다. 두 경우 모두 원문과 잔액 값을 남기지 않는다. 진단 장애에도 HTTP 결과와 후속 호출 수가 같다. | IOS-014, IOS-016, IOS-017, DEC-002, DEC-047 |
| T-IOS-CANCEL-001 | 목표 | 같은 카드·가맹점의 140,000원 승인, 같은 금액의 NH 승인취소, 후속 78,000원 승인과 원거래 없음·완전 일치 복수 / iPhone 자동화·Shortcut·공통 Intake / 개인 자동화가 승인·취소 원문을 모두 전달하고 명시적 140,000원 취소만 공통 cancellation Port에서 해당 lineage를 취소하며 78,000원 승인은 별도 생성, 없음은 무변경, 복수는 확인 필요 | IOS-003, IOS-013, IOS-015, DEC-012, DEC-031, DEC-041 |

추가 계약 테스트에서는 입력 값의 문자열·숫자·불리언·배열·객체 행렬, method/content type/version/body/field/idempotency key/rate/quota 경계, CORS와 인증의 독립성, 승인·취소 카드사 헤더 누락, 본인 카드 0·1·여러 건 일치, 타 멤버의 동일 카드사 등록, 신규·중복 알림 실패를 각각 분리해 검증합니다. iPhone 개인용 자동화 계약은 승인과 취소 조건이 모두 같은 Shortcut을 호출하는지 검증합니다. 임시 진단 계약은 앱 알림·문자 원문에 CRLF·제로폭 문자·비표준 공백을 넣어 exact raw와 normalized 값이 서로 보존되는지, 수집 허용·금지 분기와 best-effort 실패 격리를 별도로 검증합니다. 문자와 카드 앱 알림의 비식별 사례는 각각 [`shortcut-parser-golden.v1.json`](../../../../../../contracts/fixtures/payment-capture/shortcut-parser-golden.v1.json)과 [`android-provider-parser-golden.v1.json`](../../../../../../contracts/fixtures/payment-capture/android-provider-parser-golden.v1.json)을 사용합니다. 카드 매칭은 결제 설정의 `T-CARD-001` fixture를 Android와 함께 소비합니다.

## 10. 코드 근거

- [Shortcut 지출 HTTP 함수와 parser](../../../../../../functions/src/bootstrap/firebaseShortcutHttp.ts)
- [카드사 알림 파서 계약](../../../../../../functions/test/contexts/payment-capture/shortcut-ingestion/shortcut-card-notification.contract.test.ts), [문자·앱 알림·연결 확인 E2E](../../../../../../web/e2e/shortcut-ingestion.spec.ts)
- [거래 생성 알림 Outbox consumer](../../../../../../functions/src/bootstrap/firebaseNotificationOutbox.ts)
- [Functions 진입점](../../../../../../functions/src/index.ts)

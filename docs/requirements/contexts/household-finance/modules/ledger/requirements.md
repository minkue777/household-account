# 거래 원장 모듈 요구사항

> 상위 Bounded Context: [Household Finance](../../requirements.md)  
> 아키텍처 역할: Core Domain / Application  
> 상세 설계: [모듈 상세 설계](design.md)  
> 상태와 테스트 수준의 의미는 [공통 규약](../../../../governance/conventions.md)을 따릅니다.  
> 이 문서는 `LED-*`, `SPL-*`, `MRG-*`, `SEA-*` 요구사항의 단일 소유 문서입니다.

## 1. 독립 모듈 책임

LED-001의 시작 화면 부제는 Web/PWA·Android 모두 `가계부 · 자산관리`를 표시합니다. 첫 실제 화면이 표시되면 같은 문서 안에서 지출·수입·자산·설정·통계 이동이나 뒤로가기로 시작 그림을 다시 표시하지 않습니다. 같은 가구로 돌아올 때 이미 확인한 홈 카드 설정과 구독 중인 연간 합계를 바로 사용합니다. 로그인이나 다른 화면을 먼저 거쳐도 가구별 첫 원장은 필수 조회를 모두 마친 뒤 표시하며, 인증 해제·가구 변경 시 이전 가구의 표시 상태를 폐기합니다.

Android 앱과 iPhone 홈 화면 앱은 설정에서 뒤로가기, 배포 버전 변경, 내부 이동 실패, 알림 열기 등으로 같은 창에서 문서를 다시 열어도 시작 그림과 최소 3초 대기를 반복하지 않습니다. 앱을 새로 실행하거나 Android에서 직접 새로고침하면 기존 시작 화면을 유지합니다. 인증·가구 확인·원장 준비와 오류 처리는 어느 경우에도 생략하지 않습니다.

LED-001은 PWA와 Android에서 같은 웹 시작 화면을 사용합니다. iPhone 홈 화면 앱과 Android v2.1.11 이상은 첫 문서 탐색부터 3초를 계산해 HTML 수신과 웹 초기화 시간도 포함합니다. v2.0.31~2.1.10은 [기존 APK 시작 화면 인계](../../../../../operations/startup-native-handoff-2026-10-15.md)에 따라 앱에서 먼저 그림을 표시한 시간도 포함합니다. 인증에서 원장 준비로 바뀔 때는 시작 화면을 유지합니다. 홈 데이터 준비와 오류 표시 조건은 공통으로 적용합니다.

거래 원장 모듈은 가구의 지출·수입 원장과 그 수명주기를 소유합니다. 거래 생성·조회·수정·삭제, 검색, 항목 분할, 월 분할, 합치기·해제를 하나의 원장 경계에서 처리합니다.

이 모듈이 보장할 핵심 불변식은 다음과 같습니다.

- 거래는 하나의 가구와 하나의 거래 유형에 속합니다.
- 정상 거래 금액은 원 단위 양의 정수입니다.
- 토스 엔화 자동 수집은 서버에서 원금·통화·등록 환율·고시일을 `foreignPayment`로 보존합니다. 개별 내역·수정·QuickEdit·월·카테고리·예산 합계는 모두 최초 등록 시 확정한 원화 `amountInWon`만 표시·사용합니다. 화면에 엔화 원금이나 환율을 표시하지 않으며 조회 시 재환산하지 않습니다. 원화 금액을 편집해도 서버의 외화 원금 증거는 변경하지 않습니다.
- 항목 분할은 합계 보존, 월 분할은 [DEC-001](../../../../governance/decisions.md#dec-001)의 내림 정책을 적용합니다.
- 원본을 교체하는 다중 문서 작업은 전체 성공 또는 전체 실패여야 합니다.
- 거래 생성 경로가 Web·Android·Functions 중 어디인지와 무관하게 동일한 원장 계약을 사용합니다.
- 검색과 집계는 거래를 변경하지 않는 조회 모델입니다.

## 2. 포함·제외 범위

### 포함

- 지출·수입의 등록·조회·수정·삭제
- 월·일·카테고리별 원장 조회와 합계
- 지출의 여행·행사 등 목적 태그 입력·표시·재사용
- 가맹점·메모·카드 정보·지출 태그 검색
- 한 거래의 항목 분할과 월 단위 분할
- 월 분할 그룹 조회·재구성·취소
- 여러 지출의 합치기와 합치기 해제
- 명시적 가구원 알림 요청 시각·요청자 메타데이터 기록
- 자동 수집·정기지출 등 외부 모듈이 사용할 거래 생성 계약

### 제외

- 금융 알림과 iOS 메시지 파싱
- 가맹점 자동 분류 규칙과 카드 식별 규칙
- 카테고리 정의·예산 정책
- 정기지출 일정과 자동 생성 시점 결정
- 푸시 대상 계산과 전송
- 자산·잔액·배당 원장
- 기존 메모의 자동 태그 변환, 별도 태그 마스터·전역 태그 관리, 태그 일괄 수정·이름 변경·전용 통계, 수입 태그 UI

Android 네이티브 QuickEdit의 태그 입력·표시·전달은 [Android Host `QE-013`](../../../../supporting-platform/modules/android-host/requirements.md)이 소유하며 이 모듈의 `LED-011`·`LED-012` 태그 검증·저장·분할 보존 계약을 그대로 소비합니다.

## 3. 소유 데이터

| 데이터 | 소유 범위 | 비고 |
|---|---|---|
| `households/{householdId}/ledgerTransactions/{transactionId}` | 지출·수입 본문, 날짜·시각, 금액, 가맹점, 메모, 지출 목적 태그 `tags`, 카테고리 참조, 카드 표시 정보 | Web·Functions가 읽고 쓰는 단일 원본입니다. 기존 `expenses`는 이관 대조·복구 자료로 보존하며 일상 조회·이중 쓰기에서 제외합니다. |
| 분할 메타데이터 | 월 분할 그룹 ID·순번·전체 개월 수 | 같은 원장 트랜잭션 안에서만 생성·변경합니다. |
| 합치기 복원 데이터 | 원본 거래와 `mergedFrom`의 원본별 가맹점·금액·카테고리·메모·태그 | 태그는 원본별 값으로 복원합니다. 날짜·시간·거래 유형·카드 정보는 합친 거래의 공통 값을 사용합니다. |
| 명시적 가구원 알림 요청 | `requestedAt`, `requesterMemberId` | 실제 수신자·전달은 알림 모듈이 담당합니다. legacy `notifyPartnerAt/By`는 전환 Mapper에서만 읽습니다. |
| 생성 출처·주체 | 업무 `source`, `originChannel`, `creatorMemberId`, 거래 유형 | 필수 공통 계약으로 관리하며 legacy `createdBy`는 Mapper에서만 읽습니다. `source`와 입력 채널을 한 문자열로 겸용하지 않습니다. |

카테고리 이름·예산, 카드 등록 정보, 가맹점 규칙은 참조할 뿐 소유하지 않습니다.

태그는 거래에 저장하는 선택 문자열 배열이며 별도 태그 ID나 마스터 문서를 만들지 않습니다. 추천은 현재 가구에서 이미 로드한 월 원장과, 연 합계 표시로 로드한 경우의 연 원장 및 열린 검색 화면의 결과에 있는 태그를 재사용합니다. 추천을 위해 전체 기간 원장을 추가 조회하지 않으며 다른 월·연의 모든 태그가 항상 추천되는 것은 아닙니다.

## 4. 공개 계약·의존 모듈

### 외부에 제공하는 계약

| 계약 | 입력 | 결과 |
|---|---|---|
| `RecordManualTransaction` | 수동 지출·수입 draft와 인증된 ActorContext | 생성된 거래와 version |
| `RecordCapturedTransaction` | 검증된 capture draft, fingerprint와 provenance | 생성된 거래 또는 기존 중복 거래 |
| `RecordRecurringTransactionParticipant` | 정기 거래 posting intent와 plan/month key | Finance UoW가 commit할 검증된 변경 의도 |
| `Update` | 거래 ID, 변경 가능한 필드, expected version | 갱신된 거래 |
| `Delete` | 거래 ID, expected version | 삭제 결과 |
| `SubscribeLedger` | 가구 ID, 거래 유형, 기간 | 날짜 내림차순 거래 스트림 |
| `SearchLedger` | 가구 ID, 거래 유형, 검색어, 기간·cursor | 최신 날짜순 page와 검색 전체·월별 건수 및 합계 |
| `Split` | 항목·월 분할·재구성·collapse operation | 원자적으로 교체된 항목 또는 월 분할 그룹 |
| `Merge` | 대상 ID, 원본 ID 집합과 expected versions | 합계 거래와 복원 스냅샷 |
| `Unmerge` | 합친 거래 ID와 expected version | 정책에 따른 원본 거래 집합 |
| `CancelCapturedLineage` | 취소 key와 capture lineage ID·version | 대상 lineage의 원본·파생 삭제와 다른 lineage 복원 결과 |
| `FindCancellationCandidates` | 기간·금액·선택 원장 사실·cursor | 정책 판단을 포함하지 않은 원장 후보 page |
| `RequestHouseholdNotification` | 거래 ID, 요청 멤버, 시각 | 알림 요청 메타데이터가 기록된 거래 |

### 의존 모듈·포트

- [가구·접근 모듈](../../../access-household/modules/household-access/requirements.md): 가구 범위와 안정적인 생성자 멤버 ID를 제공합니다.
- [카테고리·예산 모듈](../categories-budget/requirements.md): 유효 카테고리 참조와 기본 카테고리를 제공합니다.
- [알림 모듈](../../../notifications/modules/notifications/requirements.md): 거래 생성·알림 요청 이벤트를 소비합니다.
- [Android 결제 수집 모듈](../../../payment-capture/modules/android-payment-ingestion/requirements.md)과 [Shortcut 입력 모듈](../../../payment-capture/modules/shortcut-ingestion/requirements.md): `RecordCapturedTransaction`과 취소 lineage 계약을 사용합니다.
- [정기 거래 모듈](../recurring-transactions/requirements.md): 결정적 plan/month key로 `RecordRecurringTransactionParticipant`를 사용합니다.
- Clock·ID 생성기·원장 Repository: 테스트 가능한 Port로 주입합니다.

다른 모듈은 `expenses`를 직접 쓰지 않고 원장 Application API를 사용합니다.

## 5. 요구사항

### 등록·조회·수정·삭제

LED-001의 시작 화면은 현재 확인된 가구명을 우선 표시합니다. 인증 복원 중(`resolving`)에는 기존 `signedInMembershipCache`에 저장된 마지막 확인 가구명을 표시용으로만 재사용하며 인증이나 원장 조회의 근거로 사용하지 않습니다. 다른 UID 또는 로그아웃 상태가 확정되면 이전 cache를 제거하고, 관리자 조회 대상이 선택되어 있으면 일반 가구 cache 이름을 숨깁니다. 일반 사용자 화면에서 표시할 가구명이 없거나 확정 로그아웃·cache 누락·손상·저장소 접근 거부 등으로 이전 가구명을 사용할 수 없으면 앱 이름 `모두의 가계부`를 표시합니다. 권한을 확인하지 못한 cache로 인증 scope를 복원하지 않습니다. 서버 HTML에는 개인 가구명 대신 앱 이름을 포함하며 HTML의 동기 스크립트가 기기의 기존 cache에서 표시할 이름을 읽어 그림과 같은 첫 화면부터 표시합니다. 표시할 cache 이름이 있을 때 HTML 전송·파싱이 이름 초기화 직전에서 멈추더라도 그림만 먼저 표시되지 않아야 합니다. JS 청크·hydration·인증 응답을 기다리지 않고, 문자열은 HTML로 해석하지 않습니다. 별도 이름 저장소·조회·Bridge를 추가하지 않고, 전체 홈 데이터 준비와 최소 3초 대기 조건을 유지합니다.

| ID | 상태 | 사전조건 / 행동 / 결과 | 경계·예외 | 근거 | 테스트 |
|---|---|---|---|---|---|
| LED-001 | 현재 명세·목표 보완 | 선택 월과 거래 유형별로 일반 조회 가능한 거래를 날짜·시각·ID 결정 순서로 제공한다. 브라우저 Web·PWA·Android WebView는 모두 같은 공개 Firestore Read Contract를 실시간 구독하고 생성·수정·삭제 Command는 낙관적 Projection으로 즉시 화면에 반영한 뒤 Canonical 결과와 snapshot으로 수렴한다. 같은 가구·연도·월의 지출과 수입은 app shell이 소유한 하나의 실시간 원본 구독으로 받고 거래 유형별 화면은 그 메모리 원본에서 파생한다. 연간 수입 합계는 가구·수입 유형·날짜 범위로 구독하며, 연간 지출은 유형이 없는 과거 거래도 포함한다. 앱 첫 가계부 화면은 월 원장 localStorage snapshot과 Firestore의 최초 cache snapshot을 표시하지 않고 서버 snapshot부터 같은 정렬 정책으로 제공한다. 첫 가계부 화면은 월 원장·카테고리·저장된 홈 카드 설정과, 현재 설정에 필요한 연간 합계의 서버 결과가 모두 준비된 뒤 헤더·카드·달력을 함께 표시한다. 조회는 기존 병렬 경로를 유지하고 인증 확인부터 필수 데이터 준비까지 승인한 로고·문구의 공통 브랜드 로딩 화면과 접근성 로딩 안내를 유지하며, 중간 빈 화면이나 다른 로딩 안내를 거치지 않는다. 관리자 화면과 관리자 조회로 연 가계부는 브랜드 시안과 최소시간을 생략하고 간단한 로딩 상태만 표시한다. 일반 사용자는 문서당 3초의 최소 대기와 인증·조회를 동시에 진행한다. iPhone 홈 화면 앱과 Android v2.1.11 이상은 첫 문서 탐색부터 3초를 계산한다. 데이터 준비 이후 별도 대기를 더하지 않는다. 최초 홈 paint 계측은 최소 대기가 끝나 실제 홈을 표시한 뒤 수행하며 오류는 즉시 보여준다. 세 결과가 모두 준비된 뒤에는 선택 월의 앞뒤 한 달을 일회성 조회해 세션 메모리에 보관하고 월 이동 시 즉시 표시한다. | 조회는 SessionScope의 householdId와 날짜 범위를 사용해 `householdId + accountingDate` 복합 index로 제한하고 Firestore Rules가 active Membership을 권위 검증한다. 물리 구독 키에는 transactionType·내부 route를 넣지 않으므로 같은 월의 지출↔수입 전환과 홈·자산·통계·설정 route 이동은 구독 해제·재조회·loading 복귀를 일으키지 않는다. 실시간 listener는 선택 월 하나만 유지하며, 월 이동 시 이전 listener를 종료하고 새 선택 월 listener를 열어 메모리 힌트를 최신 서버 snapshot으로 교체한다. 이동 후 이미 보관한 안쪽 월은 다시 사전 조회하지 않고 새 바깥쪽 한 달만 일회성으로 보충한다. 인접 월 힌트는 영속하지 않고 SessionScope 종료 시 폐기한다. `permission-denied`로 listener가 종료돼도 마지막 in-memory 원본은 유지하고 Session 권위 결과가 같은 scope이면 epoch로 재연결하며, 다른 scope가 확정될 때만 원본을 폐기한다. 최초 server snapshot 전에는 빈 결과를 정상 데이터로 확정하지 않는다. 월 합계는 원장, 잔여 예산은 원장과 카테고리로 계산하되 최초 화면은 모든 필수 결과를 기다린다. 0원·빈 원장 데이터 없음·홈 설정 문서 없음은 정상 결과이며 최초 조회 실패는 오류와 재시도를 표시한다. 인증 후 첫 홈 데이터 대기는 가구별 20초로 제한하며 일부 결과 수신으로 제한을 다시 시작하지 않는다. 20초 동안 전체 준비가 끝나지 않으면 같은 오류·재시도를 표시하고 준비된 홈으로 계측하지 않는다. 재시도는 새 문서에서 조회를 다시 시작하며, 재시도 전 늦은 정상 응답으로 모든 준비가 끝나도 같은 화면에서 복구한다. 개별 초기 조회에는 짧은 시간 제한을 두지 않는다. 한번 표시한 같은 가구는 월 이동·재조회 중 전체 로딩으로 되돌리지 않고 가구 전환·인증 해제 시 최초 준비 조건을 다시 적용한다. 미준비 값을 0이나 과거값으로 확정하지 않는다. typed rejection·version conflict이면 해당 낙관적 변경만 rollback하며 별도 기간 Query·focus 재조회·30초 polling을 사용하지 않는다. transactionType 누락 문서는 지출, lifecycleState 누락 문서는 active로 호환하고 `superseded`, `deleted` 또는 legacy `deletedAt`이 있는 문서는 목록·검색·합계에서 제외한다. | [expenseService](../../../../../../web/src/lib/expenseService.ts), [Ledger Optimistic Projection](../../../../../../web/src/features/ledger/application/ledgerOptimisticProjection.ts), [DEC-065](../../../../governance/decisions.md#dec-065), [DEC-068](../../../../governance/decisions.md#dec-068) | U, Contract, I, E2E |
| LED-002 | 현재 명세 | 수동 지출은 가맹점, 양의 정수 금액, 카테고리, 날짜를 입력해 생성한다. | 가맹점 공백은 거부한다. | [expenseForm](../../../../../../web/src/lib/utils/expenseForm.ts), [AddExpenseModal](../../../../../../web/src/components/expense/AddExpenseModal.tsx) | U, UI, E2E |
| LED-003 | 현재 명세 | 수입은 양의 금액과 필수 항목명으로 생성한다. | 저장 시 가맹점은 수입, 카테고리는 etc, 항목명은 memo에 둔다. | [AddExpenseModal](../../../../../../web/src/components/expense/AddExpenseModal.tsx), [ledgerDisplay](../../../../../../web/src/lib/utils/ledgerDisplay.ts) | U, UI, E2E |
| LED-004 | 현재 명세 | 지출·수입 추가 화면은 `선택한 날짜 · 현재 한국 시각(HH:mm) · 수동`을 표시한다. 단건 수동 거래는 등록 시각을 HH:mm, 카드 유형을 manual, 카드 표시를 `수동`으로 저장한다. 상세 화면에는 저장된 시각과 `수동`을 표시한다. | 작성 중 분이 바뀌거나 앱에 돌아오면 시각을 갱신하되 선택한 날짜는 유지한다. Canonical `cardDisplay`를 우선 읽으며 기존 `cardLastFour`가 없는 수동 거래도 빈칸으로 표시하지 않는다. 신규 월 분할 경로에는 저장 시각 규칙이 적용되지 않는다. | [거래 추가 화면](../../../../../../web/src/components/expense/AddExpenseModal.tsx), [수동 거래 Domain](../../../../../../functions/src/contexts/household-finance/ledger/application/commands/basicLedgerService.ts), [Web Read Adapter](../../../../../../web/src/lib/expenseService.ts) | U, I, E2E |
| LED-005 | 현재 명세·목표 보완 | active 거래의 금액, 메모, 카테고리, 가맹점, 날짜를 수정할 수 있다. 일반 사용자의 삭제는 본문·출처·lineage를 보존한 채 `deleted` 상태와 `deletedAt`으로 전환하는 논리 삭제이며 즉시 일반 조회·검색·집계에서 제외한다. Web 수정·삭제는 서버 응답 전 편집창을 숨기고 목록에 낙관적으로 반영하며, 실패 시 항목과 해당 편집 초안을 복구한다. | 다른 편집·날짜·가구·페이지로 이동한 뒤 이전 응답은 새 화면에 간섭하지 않는다. 금액은 0보다 커야 하고 expectedVersion을 필수로 검증한다. deleted 거래는 일반 Update·Delete·Split 대상에서 NotFound로 취급하며 일반 사용자 복구 UI/API와 자동 hard purge를 제공하지 않는다. 실수 삭제 복구와 영구 삭제는 명시적 요청을 받은 운영자/Agent 전용 작업으로만 수행한다. 결제 취소에 의한 lineage 삭제는 DEC-041의 별도 정책을 따른다. | [expenseForm](../../../../../../web/src/lib/utils/expenseForm.ts), [expenseService](../../../../../../web/src/lib/expenseService.ts), [DEC-055](../../../../governance/decisions.md#dec-055), [DEC-065](../../../../governance/decisions.md#dec-065) | U, I, E2E |
| LED-006 | 현재 명세 | 선택 날짜 목록과 월·연 합계를 제공한다. 지출 화면에서 선택일의 건수·금액과 월별 카테고리 합계를 구분하고, 날짜별 배지와 월별 목록에 같은 카테고리 색을 쓴다. | 선택일 합계는 달력과 같은 원장 집계를 사용한다. 연 합계는 필요한 화면에서만 구독한다. | [LedgerPage](../../../../../../web/src/components/home/LedgerPage.tsx), [ExpenseDetail](../../../../../../web/src/components/expense/ExpenseDetail.tsx), [CategorySummary](../../../../../../web/src/components/CategorySummary.tsx) | U, I, E2E |
| LED-007 | 목표 명세 | 지출에서 `알림 보내기`를 요청하면 요청 시각과 인증된 requesterMemberId를 기록한다. | 수입에서는 이 기능을 제공하지 않는다. 실제 수신자는 Notifications가 단일 partner 없이 요청자를 제외한 활성 가구원 전체로 계산한다. | [ExpenseItem](../../../../../../web/src/components/expense/ExpenseItem.tsx), [partnerNotificationService](../../../../../../web/src/lib/partnerNotificationService.ts), [DEC-013](../../../../governance/decisions.md#dec-013), [DEC-022](../../../../governance/decisions.md#dec-022) | U, I, E2E |
| LED-008 | 결함 | 원본을 교체하거나 여러 문서를 변경하는 split·reconfigure·collapse·merge·unmerge·capture lineage cancel은 서버 Application의 단일 Unit of Work에서 대상 전체를 다시 읽고 expected version map을 검증한 뒤 전부 commit하거나 전부 rollback한다. | 중간 실패·누락·타 가구 ID·한 문서 version 불일치가 있으면 write 0건과 typed `NotFound`·`Forbidden`·`Conflict`를 반환한다. 일반 Update와 구조 변경이 경합해도 서버 transaction에서 먼저 version 검증·commit한 하나만 성공하고 stale 요청은 자동 병합·덮어쓰기하지 않는다. 취소 시 다른 lineage 복원도 같은 UoW에 포함한다. Merge·Unmerge와 merge lineage 취소는 이 계약을 구현했으며, 남은 split·reconfigure·collapse 경로의 client 계획·순차 쓰기를 계속 제거해야 한다. | [expenseService](../../../../../../web/src/lib/expenseService.ts), [monthlySplitActions](../../../../../../web/src/lib/utils/monthlySplitActions.ts), [DEC-041](../../../../governance/decisions.md#dec-041), [DEC-055](../../../../governance/decisions.md#dec-055) | Application, Emulator, E2E |
| LED-009 | 결함 | split·merge·unmerge 등 구조 변경은 원본 거래를 일반 조회·집계에서 제외되는 `superseded` 상태로 보존하고, 업무 `source`, `originChannel`, `creatorMemberId`, 카드 증거와 immutable capture lineage를 유지하며 dedup claim을 다시 열거나 복제하지 않는다. | 사용자가 명시적으로 변경한 금액·날짜·표시 필드만 바꾼다. Merge는 기존 target/source를 수정·삭제하지 않고 새 ID의 aggregate를 만들며 두 원본을 `superseded`로 보존한다. lineage는 일반 수정 API로 변경할 수 없고 원복은 보존된 같은 ID 원본을 재활성화한다. 결제 취소가 확정되면 DEC-041에 따라 대상 lineage의 superseded 원본과 모든 파생 지출은 삭제한다. 재병합은 DEC-056에 따라 merge ancestry만 최종 non-merge leaf까지 평탄화하고 중간 merge node는 감사 이력으로 보존한다. | [expenseService](../../../../../../web/src/lib/expenseService.ts), [monthlySplitActions](../../../../../../web/src/lib/utils/monthlySplitActions.ts), [DEC-013](../../../../governance/decisions.md#dec-013), [DEC-041](../../../../governance/decisions.md#dec-041), [DEC-056](../../../../governance/decisions.md#dec-056) | U, Application, Emulator |
| LED-010 | 목표 명세 | 지역화폐 결제 거래는 검증된 capture의 `localCurrencyType`을 immutable metadata로 저장하고, 일반 원장에서 다른 거래와 함께 조회한다. | 유형 누락·`legacy-unknown` 거래도 원장에 보존한다. 분할은 유형을 보존하고 서로 다른 유형 또는 typed/untyped 거래의 merge는 전체 Conflict다. | [DEC-057](../../../../governance/decisions.md#dec-057), [expenseService](../../../../../../web/src/lib/expenseService.ts) | U, Contract, I, UI |
| LED-011 | 현재 명세 | 지출 추가·수정에서 선택 태그를 직접 입력하거나 기존 추천에서 고르고, 선택한 태그를 개별 제거할 수 있다. 메모 아래에 태그 입력을 두고 선택 태그·목록·검색 결과를 배경·테두리·안쪽 여백 없는 파란색 `#태그` 텍스트로 표시한다. 목록·검색 결과에서는 메모 뒤에 태그를 같은 줄로 이어 표시하고, 공간이 부족한 태그만 다음 줄로 넘긴다. 긴 메모는 한 줄 말줄임을 유지한다. 메모가 없으면 태그만 표시한다. Enter 또는 추가 버튼으로 태그를 확정하며 지출 저장 시 아직 입력 중인 태그도 함께 반영한다. 태그만 바꿔도 저장하고 마지막 태그 제거는 `tags: []`로 전달한다. | 앞뒤 공백과 선행 `#`를 제거한 뒤 빈 값·동일 문자열 중복을 제거하며 최초 순서·철자·내부 공백을 유지한다. 신규 입력·명시적 태그 변경은 정규화 후 최대 10개, 각 30 Unicode code point이며 잘못된 형식·길이·개수는 `TAGS_INVALID`·`TAG_TOO_LONG`·`TOO_MANY_TAGS`로 무변경 거부한다. 한글 IME 조합 Enter는 확정하지 않는다. 수입 추가·수정에는 태그 UI와 태그 전송을 제공하지 않는다. 태그 없는 기존 거래를 허용하고 Update의 태그 생략은 보존, 명시적 빈 배열만 제거로 해석한다. 저장된 문자열 태그는 현재 입력 한도를 초과해도 조회·다른 필드 수정에서 잘라내거나 비우지 않는다. 추천 범위는 3절의 이미 로드된 원장·검색 결과로 한정하고 메모는 자동 변환하지 않는다. | [ExpenseTagInput](../../../../../../web/src/components/expense/ExpenseTagInput.tsx), [태그 저장 폼](../../../../../../web/src/components/expense/ExpenseEditModal.tsx), [태그 Domain Policy](../../../../../../functions/src/contexts/household-finance/ledger/domain/policies/expenseTags.ts), [태그 Read Mapper](../../../../../../web/src/features/ledger/application/ledgerExpenseMapping.ts) | U, C, I, UI, E2E; T-LED-011 |
| LED-012 | 현재 명세 | 항목 분할과 기존·신규 월 분할은 원본 또는 입력 draft의 태그를 파생 거래에 보존한다. 항목 draft에서 태그를 생략하면 원본을 상속하고 명시한 배열은 해당 항목에 적용한다. 월 분할 재구성은 보존 원본의 태그를 새 그룹에 적용하고 항목·월 분할 되돌리기는 같은 원본 ID와 원본 태그를 복원한다. 합치기는 현재 선택한 거래들의 태그를 중복 없이 합치되 각 leaf 원본의 태그도 보존하며, 합치기 해제는 각 원본의 태그를 복원한다. | 태그 합집합이 신규 입력의 개수·길이 제한을 넘으면 잘라 저장하지 않고 전체 합치기를 typed failure로 거부한다. 구조 변경의 version·원자성 계약을 따르며 실패는 원본과 태그를 변경하지 않는다. 합친 거래에서 나중에 수정한 태그를 해제 시 원본 전체에 덮어쓰지 않는다. 태그 보존은 기존 금액·날짜·카드·lineage 정책을 변경하지 않으며 월 분할 내림 금액은 DEC-001, 합치기 해제 공통 표시 필드는 DEC-010을 따른다. | [항목 분할·복원](../../../../../../functions/src/contexts/household-finance/ledger/application/commands/itemSplitRestorationService.ts), [월 분할 수명주기](../../../../../../functions/src/contexts/household-finance/ledger/application/commands/monthlySplitLifecycleService.ts), [합치기·해제](../../../../../../functions/src/contexts/household-finance/ledger/application/commands/transformationLineageService.ts), [Web 낙관적 합치기](../../../../../../web/src/lib/expenseService.ts) | U, C, I, E2E; T-LED-012 |

`LED-001`·`LED-005`의 즉시 표시 정책은 같은 앱에서 암호화 outbox와 WorkManager에 접수한 Native QuickEdit UPDATE에도 적용합니다. 인증된 동일 scope의 표시 힌트를 일반 Ledger 낙관적 Projection에 합성하고 실제 Canonical 결과로 확정하며 실패한 mutation만 복구합니다. 최신 version·다른 수정은 보존하고 retryable 중에는 pending을 유지합니다. source에서 사라진 거래를 Native pending·완료 결과로 다시 만들지 않으며 첫 목록 이전 pending은 실제 source 도착까지 보류합니다. 서버 성공 전 업무 완료를 알리지 않으며 상세 입력·세션·재시작·구 APK 호환은 [Android Host `QE-002`·`QE-012`·`T-QE-009`](../../../../supporting-platform/modules/android-host/requirements.md)가 소유합니다.

### 항목 분할·월 분할·합치기

| ID | 상태 | 요구사항 | 경계·예외 | 근거 | 테스트 |
|---|---|---|---|---|---|
| SPL-001 | 현재 명세 | 하나의 지출을 둘 이상의 항목으로 분할하고 원본은 `superseded` 상태로 보존한다. | 모든 항목의 금액은 양수이고 합계는 원금과 같아야 한다. Web 금액 입력은 항목 수와 관계없이 마지막 항목을 원금의 잔액으로 자동 조정하고, 마지막 항목을 직접 수정하면 바로 앞 항목을 조정한다. 나머지 항목 금액은 유지하며 삭제 후에도 남은 마지막 항목을 조정한다. 잔액은 0 미만으로 만들지 않고 합계 초과·0원 항목은 기존 저장 검증으로 거부한다. 입력창 표시값과 저장 금액은 항상 일치한다. 가맹점·카테고리는 항목별로 달라도 되며 명시적으로 바꾸지 않은 생성 출처·카드·capture lineage는 `LED-009`에 따라 보존한다. 원복은 파생 항목을 제거하고 같은 원본 ID를 재활성화한다. 저장소는 가구 전체 원장을 조회·재저장하지 않고 원본과 해당 원본의 파생 항목만 선택 조회하여 원자 변경한다. Web은 원본 삭제만 먼저 낙관적으로 표시하지 않고, 서버 트랜잭션의 실시간 snapshot에서 원본과 파생 항목을 한 번에 교체하여 중간 빈 목록을 노출하지 않는다. | [ExpenseSplitModal](../../../../../../web/src/components/expense/ExpenseSplitModal.tsx), [expenseService](../../../../../../web/src/lib/expenseService.ts), [항목 분할 Service](../../../../../../functions/src/contexts/household-finance/ledger/application/commands/itemSplitRestorationService.ts), [Firebase 항목 분할 Store](../../../../../../functions/src/adapters/firebase/ledger/firebaseItemSplitStore.ts), [DEC-041](../../../../governance/decisions.md#dec-041) | U, I, E2E |
| SPL-002 | 현재 명세 | 월 분할은 2개월 이상을 입력받아 원 거래일부터 월 단위 거래를 만들고 가맹점에 순번/전체를 표시한다. | 29~31일은 대상 월 말일로 보정한다. 기존 지출을 월 분할할 때도 Web은 원본을 먼저 숨기지 않고 서버의 원자 snapshot에서 선택 월의 파생 항목으로 직접 교체한다. | [splitMonths](../../../../../../web/src/lib/utils/splitMonths.ts), [expenseService](../../../../../../web/src/lib/expenseService.ts), [월 분할 Domain Policy](../../../../../../functions/src/contexts/household-finance/ledger/domain/policies/monthlySplit.ts) | U, I, E2E |
| SPL-003 | 현재 명세 | 월 분할 항목은 그룹 ID, 순번, 전체 개월 수로 연결하고 원본 거래는 `superseded`로 보존해 그룹 전체를 같은 원본으로 원복할 수 있다. | immutable capture lineage와 source·origin·creator·카드 증거는 `LED-009`에 따라 보존한다. 취소·재구성 시 클라이언트는 화면에 보이는 파생 항목 전체의 version만 보내며, 숨겨진 원본 version은 서버 트랜잭션이 검증한다. 그룹 항목이 누락되거나 중복되면 전체를 거부한다. 저장소는 지정된 그룹과 그 원본만 선택 조회하며 가구 전체 원장을 읽지 않는다. Web 편집 모달은 취소 클릭 즉시 닫고 명령은 백그라운드에서 계속한다. 원장 read model은 각 파생 항목의 `splitOriginalId`를 읽으며, 복구 원본과 그 원본을 가리키는 과도기 파생 항목이 같은 emission에 있으면 원본만 방출한다. 원본이 아직 없으면 파생 항목을 유지해 빈 화면도 만들지 않는다. | [월 분할 Service](../../../../../../functions/src/contexts/household-finance/ledger/application/commands/monthlySplitLifecycleService.ts), [Firebase 월 분할 Store](../../../../../../functions/src/adapters/firebase/ledger/firebaseMonthlySplitLifecycleStore.ts), [Ledger Optimistic Projection](../../../../../../web/src/features/ledger/application/ledgerOptimisticProjection.ts), [ExpenseEditModal](../../../../../../web/src/components/expense/ExpenseEditModal.tsx), [DEC-041](../../../../governance/decisions.md#dec-041) | U, I, E2E |
| SPL-004 | 현재 명세 | 월 분할 그룹의 개월 수를 변경하면 기존 그룹을 새 그룹으로 재구성한다. | UI와 서비스 경계가 모두 2개월 이상을 검증하고, 저장소는 전체 원장을 조회·재저장하지 않고 원본·기존 파생·새 파생 중 변경된 문서만 한 트랜잭션으로 교체한다. | [월 분할 Service](../../../../../../functions/src/contexts/household-finance/ledger/application/commands/monthlySplitLifecycleService.ts), [Firebase 월 분할 Store](../../../../../../functions/src/adapters/firebase/ledger/firebaseMonthlySplitLifecycleStore.ts) | U, I |
| SPL-005 | 현재 명세 | 월 분할의 각 항목 금액은 원금을 개월 수로 나눈 값을 내림해 동일하게 저장한다. | 나머지 0~개월 수-1원은 의미 없는 오차로 보고 의도적으로 반영하지 않으므로 분할 합계가 원금보다 작을 수 있다. DEC-001에서 현 로직 유지를 확정했다. | [monthlySplitActions](../../../../../../web/src/lib/utils/monthlySplitActions.ts), [expenseService](../../../../../../web/src/lib/expenseService.ts) | U, I |
| SPL-006 | 현재 명세 | 신규 거래를 바로 월 분할해도 사용자가 입력한 memo, 수동 카드 메타데이터와 createdBy를 보존하고 SPL-005·DEC-001의 내림 분할·나머지 버림 규칙을 적용해야 한다. | 신규 수동 draft 전체를 한 Split Unit of Work에 전달하며 memo·카드 메타데이터·생성자를 보존한다. 저장과 성공 결과 재조회 시 LED-008의 활성 쓰기 자격을 확인한다. 권한 상실이나 중간 실패 시 원본과 파생 거래, 성공 기록, 이벤트를 새로 남기지 않는다. | [LedgerPage](../../../../../../web/src/components/home/LedgerPage.tsx), [월 분할 저장소](../../../../../../functions/src/adapters/firebase/ledger/firebaseMonthlySplitLifecycleStore.ts), [자격 경합 검사](../../../../../../functions/test/integration/firebase/firebase-ledger-membership.integration.test.ts) | U, I, E2E |
| MRG-001 | 현재 명세 | 같은 목록의 서로 다른 지출을 대상 거래로 합치고 대상의 표시 정보를 유지하며 금액을 합산하되 모든 원본은 `superseded`로 보존한다. | 서버는 `commandId`로 새 merged transaction ID를 결정해 성공 응답으로 반환한다. Web은 이전 target을 수정하지 않고 target/source 제거 overlay와 반환 ID의 생성 overlay를 한 작업으로 투영하며, 이 ID와 version으로 `A+B=M` 직후 `M+C=N`을 수행할 수 있어야 한다. 진행 중 중복 합치기는 차단하고 typed 실패는 해당 overlay 전체를 rollback한 뒤 앱 대화상자로 알린다. 모바일 합치기는 500ms 사용자 정의 롱프레스를 사용하고 활성화 전 직선거리 16px 이내의 미세 이동은 허용하되 이를 초과하면 취소한다. 터치가 시작된 동안 브라우저 기본 HTML drag·context menu가 합치기 제스처를 선점하지 못하게 하고, 활성화 즉시 스크롤을 잠근다. `touchcancel`은 명령 없이 모든 제스처 상태를 해제하며 롱프레스 뒤 합성 click은 한 번만 소비한다. 데스크톱 HTML drag는 그대로 지원한다. 서버는 원본별 표시 정보와 immutable capture lineage를 보관하고 version map을 검증하며, DEC-056에 따라 leaf 원본까지 평탄화한다. 겹치는 leaf·순환·불완전 snapshot은 write 0건으로 거부한다. 한 lineage가 취소되면 현재 active인 공유 merge 결과만 복원 근거로 사용해 파생 거래를 제거하고 취소되지 않은 leaf를 복원하며, deleted·superseded 과거 merge를 근거로 일반 삭제 거래를 되살리지 않는다. 취소 대상 lineage의 활성 영향 graph에 속하지 않는 합치기와 과거 감사 이력은 snapshot 완전성 검사 대상이 아니며, 관련 없는 불완전 legacy 합치기가 취소를 막아서는 안 된다. 대상 활성 graph 안에서 복원에 필요한 snapshot이 불완전할 때만 `RESTORATION_SNAPSHOT_INCOMPLETE`로 write 0건을 보장한다. | [ExpenseItem](../../../../../../web/src/components/expense/ExpenseItem.tsx), [useDragAndDrop](../../../../../../web/src/components/expense/hooks/useDragAndDrop.ts), [expenseService](../../../../../../web/src/lib/expenseService.ts), [DEC-041](../../../../governance/decisions.md#dec-041), [DEC-056](../../../../governance/decisions.md#dec-056) | U, I, UI, E2E |
| MRG-002 | 현재 명세 | 합친 거래를 원본 목록으로 되돌릴 때 보존된 원본 ID를 재활성화하고 가맹점·금액·카테고리·메모는 원본별 값으로, 날짜·시각·거래 유형·표시 카드 정보는 합친 거래의 값을 공통 적용하되 immutable capture lineage는 원본별로 보존한다. | 신규 merged 거래는 평탄한 `mergeLeafIds`, 원본 snapshot과 lineage를 보존한다. 원본의 개별 표시 날짜·시각·카드 snapshot은 복원하지 않는 의도된 정책이지만 숨은 capture evidence까지 덮어쓰지 않는다. 원본 ID·lineage가 없는 구형 `mergedFrom` 문서는 값을 추정해 복원하지 않고 `RESTORATION_SNAPSHOT_INCOMPLETE`로 무변경 처리한다. | [expenseService](../../../../../../web/src/lib/expenseService.ts), [DEC-010](../../../../governance/decisions.md#dec-010), [DEC-041](../../../../governance/decisions.md#dec-041) | I, UI, E2E |

### 검색

| ID | 상태 | 요구사항 | 경계·예외 | 근거 | 테스트 |
|---|---|---|---|---|---|
| SEA-001 | 현재 명세 | 같은 가구·거래 유형에서 가맹점, 메모, 카드 정보와 지출 태그로 검색하고 최신 날짜순으로 반환한다. 메인 검색 화면은 기간 입력 없이 전체 기간을 검색한다. | 빈 검색어는 빈 결과를 반환한다. 조회 실패는 결과 없음으로 표시하지 않고 일반 오류 안내만 표시하며 별도 재시도 버튼이나 내부 오류 코드를 노출하지 않는다. 거래 수정 후 같은 검색어의 재조회 실패는 기존 결과를 유지하지만 검색어를 바꾸면 이전 결과를 제거한다. | [expenseService](../../../../../../web/src/lib/expenseService.ts), [SearchContent](../../../../../../web/src/components/search/SearchContent.tsx) | U, I, E2E |
| SEA-002 | 현재 명세 | 지원하는 모든 카드사·결제수단에 대해 거래 생성 당시 보존한 표준 라벨·카드 유형·마지막 네 자리 증거를 검색 대상으로 포함한다. 카드사명·별칭·끝 네 자리 단독 검색, `카드사(4자리)` 형식과 x·별표 마스킹 검색을 지원한다. | 특정 카드사를 하드코딩하지 않는다. `국민카드(2972)`는 카드사와 네 자리가 모두 일치해야 하고, `삼성카드(3***)`는 카드사와 번호 패턴이 모두 일치해야 한다. 이후 카드 설정의 끝 번호 수정·퇴역은 과거 거래의 검색 증거를 바꾸지 않는다. | [expenseService](../../../../../../web/src/lib/expenseService.ts), [DEC-059](../../../../governance/decisions.md#dec-059) | U |
| SEA-003 | 현재 명세 | 검색 화면은 `Actor session generation + householdId + transactionType + normalized query + request revision`이 현재 값과 일치하는 최신 응답만 표시한다. 결과는 전체 기간을 포함하고 펼친 월의 모든 거래를 바로 표시한다. | 검색어·유형 변경, 닫기, logout·가구 변경 뒤 도착한 응답은 폐기한다. mutation 후에는 Command 성공을 기다린 뒤 같은 검색 세션에 한해 재조회하며 기존 목록·펼친 월·스크롤을 유지한다. 해당 월의 결과가 사라지면 최근 월로 이동하지 않고 접는다. | [SearchContent](../../../../../../web/src/components/search/SearchContent.tsx), [expenseService](../../../../../../web/src/lib/expenseService.ts) | U, C, UI, E2E |
| SEA-004 | 현재 명세·목표 보완 | 검색 결과의 전체 건수·금액과 월별 건수·금액을 같은 전체 결과에서 계산한다. 펼친 월은 건수와 실제 거래 목록이 일치하며 더보기 조작을 요구하지 않는다. | 서버 원천은 문서 ID cursor로 요청당 5,000건씩 끝까지 읽고 전체 완료 후 공개한다. 10,000건 이상도 검색 가능하다. 원천 실패·반복 cursor·source window 변경은 부분 결과나 합계를 성공으로 표시하지 않는다. | [SearchResultList](../../../../../../web/src/components/search/SearchResultList.tsx) | U, C, I, UI |
| SEA-005 | 현재 명세 | 홈에서 돋보기를 누르면 로딩 문구 없이 입력창이 바로 열리고 검색 기능이 준비되거나 다시 로드되는 동안에도 입력한 검색어를 유지한다. 검색어를 입력하면 UI가 임의의 고정 debounce 시간을 추가하지 않고 즉시 현재 검색 계약을 실행한다. | 검색 모달을 명시적으로 열었을 때 해당 window의 서버 원본을 준비하고 입력은 같은 진행 중 조회 또는 완료 원본을 공유한다. 수입 검색은 수입만, 지출 검색은 유형이 없는 과거 지출을 포함해 전체 기간을 준비한다. 유형을 바꾸면 새로 조회한다. 월 펼침은 추가 서버 조회 없이 메모리의 해당 월만 그린다. 홈 진입이나 닫힌 모달은 검색 원본을 조회하지 않는다. 닫기·세션 전환과 Command 성공 후에는 기존 window를 폐기한다. 사전 준비 실패는 실제 검색 때 일반 오류로 알리며 숨은 재시도를 추가하지 않는다. | [SearchModal](../../../../../../web/src/components/search/SearchModal.tsx), [SearchContent](../../../../../../web/src/components/search/SearchContent.tsx) | U, UI |
| SEA-006 | 현재 명세 | 기존 지출 검색의 일반 검색어는 태그 이름의 부분 일치도 포함한다. `#태그이름`은 앞뒤 공백·선행 `#`를 정리하고 대소문자를 구분하지 않는 태그 이름 부분 일치로 검색한다. 지출 목록의 태그 텍스트을 누르면 해당 `#태그이름`으로 기존 검색을 열고, 같은 가구의 전체 기간에서 일치한 지출의 건수·금액과 월별 합계를 표시한다. | `#`만 입력하면 빈 결과이며 `#2026`·`#부산`·`#여행`은 `2026부산여행` 태그와 일치한다. 같은 문구가 메모·가맹점·카드에만 있는 거래는 `#` 검색에 포함하지 않는다. 태그 텍스트 선택은 거래 편집을 함께 열지 않는다. 태그 추가·삭제는 기존 검색 Projection과 성공 후 재조회에 반영하고 실패하면 원래 태그와 결과로 복구한다. 태그 하나가 여러 번 입력됐더라도 거래 금액은 한 번만 합산한다. 기존 카드 검색·거래 유형·상태·가구 격리와 SEA-003·SEA-004의 최신 응답·전체 결과 계약을 유지한다. | [검색 matcher](../../../../../../web/src/lib/expenseService.ts), [태그 텍스트](../../../../../../web/src/components/expense/ExpenseTags.tsx), [검색 연결](../../../../../../web/src/components/home/LedgerPage.tsx), [검색 합계](../../../../../../web/src/components/search/SearchResultList.tsx) | U, C, UI, E2E; T-SEA-004 |

검색어 정규화·카드 검색 조건·태그 부분 일치 조건은 검색 요청마다 한 번 준비하고, 전체 원천 필터와 낙관적 결과 필터에서 재사용합니다. 고정 카드사 별칭은 한 번 구축한 조회표를 사용합니다. 거래별 검색 필드는 캐시하지 않으며 매번 현재 메모·가맹점·카드 증거·태그를 읽으므로 저장 후 최신성 및 기존 마스킹·별칭 일치 규칙은 유지됩니다.

## 6. 호환 제약과 유지할 검증

- 수동 지출·수입, 거래 수정·분류 변경·삭제, 명시적 알림 요청과 거래 변환은 저장과 기존 성공 결과 반환 시점에도 같은 UID·가구·가구원의 활성 쓰기 자격이 필요합니다. 거래 변환에는 항목 분할·복원, 신규·기존 월 분할·취소·재구성, 합치기·해제가 포함됩니다. 제거가 먼저 확정되면 원본과 파생 거래를 변경하지 않으며 원장 성공 기록과 후속 이벤트를 남기지 않습니다. 저장이 먼저 확정되면 거래는 유지하며 제거 전 권한으로 결과를 다시 받을 수 없습니다. 관리자 복구 뒤에는 새 자격으로 새 요청을 보냅니다. 권한 필드가 없는 구형 소속만 일반 가구원 기본 권한을 적용하고 명시적인 빈 배열·읽기 전용은 쓰기를 허용하지 않습니다. (`LED-008`, [DEC-038](../../../../governance/decisions.md#dec-038), [DEC-039](../../../../governance/decisions.md#dec-039))
- 수동 입력의 등록자, 분할·합치기의 원본 계보와 분할 시 메모·카드·태그 보존을 검증합니다. 서버는 원장 변경과 이력, 이벤트를 함께 기록하며 일부 항목만 저장하지 않습니다. (`LED-008`, `LED-009`, `SPL-006`)
- [정기지출](../recurring-transactions/requirements.md) 한 건을 수정할 때 생성 출처, 카드 구분·표시, 계획 ID와 처리 월은 유지합니다. 메모만 고치면 태그도 보존하고 빈 배열을 명시하면 태그만 제거합니다. 원래 계획과 다른 월의 거래는 바꾸지 않습니다. (`LED-005`, `LED-009`, `LED-011`, `REC-002`)
- 조회 실패를 빈 목록이나 0원으로 처리하지 않고, 편집·삭제 실패 시 초안과 오류 표시를 확인합니다.
- 지역화폐의 유형과 무관하게 날짜별 원장에서 조회하고 편집합니다. (`LED-010`)

DEC-001의 의도적인 월 분할 나머지 미반영은 결함이 아닙니다.

## 7. 관련 DEC 링크

- [DEC-001: 월 분할 내림·나머지 미반영 정책](../../../../governance/decisions.md#dec-001) — `SPL-005`에 확정 반영되었습니다.
- [DEC-010: 합치기 해제 시 원본 복원 범위](../../../../governance/decisions.md#dec-010) — 원본별 표시 필드와 합친 거래의 공통 날짜·시각·카드 적용을 확정합니다.
- [DEC-013: 거래 생성자와 채널별 알림 정책](../../../../governance/decisions.md#dec-013) — 모든 거래의 필수 `creatorMemberId`·`source`·`originChannel`을 보존하고 수신자 선택은 Notifications에 위임합니다.
- [DEC-022: 단일 partner 개념 제거](../../../../governance/decisions.md#dec-022) — Ledger는 requester 사실만 저장하고 partner·수신자 목록을 저장하지 않습니다.
- [DEC-041: 결제 취소 시 원본과 모든 파생 지출 자동 삭제](../../../../governance/decisions.md#dec-041) — 구조 변경 원본은 취소 전까지 superseded로 보존하고 완전 일치 취소 시 대상 lineage 전체를 원자 삭제하며 다른 lineage는 복원합니다.
- [DEC-056: 재병합 merge 계보 평탄화](../../../../governance/decisions.md#dec-056) — merge ancestry는 non-merge leaf 원본까지 펼치고 중간 merge node는 감사 이력으로만 보존합니다.
- [DEC-057: 선택 지역화폐 상세 범위](../../../../governance/decisions.md#dec-057) — 홈 카드가 선택한 한 유형만 상세 조회하고 별도 전환 UI와 legacy 임의 귀속을 두지 않습니다.
- [DEC-065: 일반 거래 논리 삭제와 운영 정리](../../../../governance/decisions.md#dec-065) — 일반 삭제는 복구 가능한 `deleted` 전이이며 정상 조회에서 즉시 제외하고, 자동 영구 삭제와 일반 사용자 복구를 두지 않습니다.
- [DEC-075: 지출 목적 태그와 기존 검색 통합](../../../../governance/decisions.md#dec-075) — 지출 태그의 입력·호환·구조 변경 보존과 일반 부분 검색·`#` 태그 부분 일치를 `LED-011`, `LED-012`, `SEA-006`에 반영합니다.

## 8. 모듈 테스트 시나리오

| 테스트 ID | 종류 | Given / When / Then | 연결 요구사항 |
|---|---|---|---|
| T-LED-001 | 호환·현재 명세 | transactionType 없는 기존 문서, 월·양끝 포함 기간, 최초 Firestore cache/server snapshot, 같은 시각 여러 ID, active 외 상태, NoData·원천 실패 / 지출 조회 / cache snapshot은 방출하지 않고 첫 server snapshot부터 legacy 지출을 포함해 날짜·시각·ID 결정적 내림차순을 지키며 실패를 빈 결과로 축약하지 않음 | LED-001, SYS-002 |
| T-LED-002 | 목표 | split·reconfigure·collapse·merge·unmerge·capture cancel의 권한 없음·타 가구·대상 누락·version 불일치·UoW 실패와 같은 target의 Update·Split 경합 / 실행 / typed Forbidden·NotFound·Conflict·RetryableFailure, 본문·claim·receipt·Event write 0건, 먼저 commit한 하나만 성공 | LED-005, LED-008, DEC-055 |
| T-LED-003 | 목표 | captured 거래의 item/monthly split·merge·unmerge, 월 분할 원본·그룹 취소, 같은 capture 재수집·원복·취소 replay / 구조 변경·취소 / 원본 ID와 증거는 superseded 보존·같은 ID 원복, 취소 시 대상 lineage 원본·파생 전체 삭제·다른 lineage 복원·claim cancelled·dedup tombstone과 Event 한 건 유지 | LED-009, SPL-003, DEC-041 |
| T-LED-004 | 목표 | 검증된 지역화폐 capture type 있음·없음, 수동 type 위조, 일반 필드 수정·type 변경/제거, 경기·대전·legacy 거래와 typed/untyped merge / 생성·수정·상세 조회·구조 변경 / 검증 type만 생성, immutable 유지, 모든 유형의 거래 표시, split 보존, 모호한 merge와 type 변경 write 0건 | LED-010, LED-009, DEC-057 |
| T-LED-005 | 목표 | 정상 수동 지출과 공백 가맹점·0/음수/소수 금액·비활성 카테고리 / 생성 / 정상 입력만 한 거래와 Event를 만들고 잘못된 입력은 write 0건 | LED-002, SYS-004 |
| T-LED-006 | 목표 | 정상·빈 수입 항목명과 양의·잘못된 금액 / 수입 생성 / 정상 입력은 merchant=수입·category=etc·memo=항목명으로 정규화하고 잘못된 입력은 write 0건 | LED-003, SYS-004 |
| T-LED-007 | 목표 | 회계일과 다른 FixedClock 시각, 인증된 Actor / 수동 거래 생성 / localTime=현재 HH:mm, manual 카드 metadata와 creatorMemberId를 서버에서 저장 | LED-004, SYS-005 |
| T-LED-008 | 목표 | 모든 허용 필드 정상 patch와 active 거래 delete, 대상 없음·타 가구·0원·stale version·이미 deleted·저장 실패 / Update·Delete / 정상 삭제는 본문·provenance를 유지한 deleted 상태·deletedAt·version·Event를 확정하고 즉시 목록·검색·집계에서 사라진다. Web 수정·삭제는 보류 중 편집창 숨김·중복 제출 차단, 실패 원복·오류 확인 후 초안 복구, 이전 편집의 늦은 응답 무간섭을 검증하며, 나머지는 NotFound·Conflict·ValidationError·RetryableFailure와 write 0건 | LED-001, LED-005, SYS-007, DEC-065 |
| T-LED-009 | 목표 | 여러 날짜·월·연·카테고리의 active/inactive 거래와 원천 실패 / 합계 조회 / 선택 범위 목록·월·연·카테고리 합계가 일치하고 실패를 0원 성공으로 축약하지 않음 | LED-006 |
| T-LED-010 | 목표 | expense·income, 인증 requester와 creator 동일·상이, 중복 key / 알림 요청 / expense에 requester·시각과 Event를 한 번 기록하고 income은 거부하며 실제 대상·전달 결과는 저장 성공과 분리 | LED-007, DEC-013, DEC-022 |
| T-LED-011 | 현재 명세·호환 | 태그 생략·빈 배열·공백·선행 해시·중복·잘못된 형식·10/11개·30/31자·기존 초과 태그, 추천 후보·한글 조합 입력·수입 / 지출 추가·태그만 수정·다른 필드만 수정·태그 제거·수입 폼 / 정규화한 태그와 미확정 입력 저장, 입력 한도 오류는 무변경, 기존 값과 생략 응답은 보존·명시한 빈 배열은 제거, 추천 재사용과 IME 안전성 유지, 수입 태그 UI·전송 없음 | LED-011 |
| T-LED-012 | 현재 명세 | 태그 있는 원본·태그 생략/명시 항목 draft, 서로 겹치는 태그의 여러 거래, 합집합 한도 초과·서버 거부 / 항목·월 분할과 재구성·복원·합치기·해제 / 파생은 원본 태그 상속 또는 명시 draft 적용, 합친 거래는 중복 없는 합집합, 복원 거래는 각 원본 태그 유지, 한도 초과와 실패는 원본·태그 무변경 및 Web 낙관적 변경 rollback | LED-012 |
| T-SPL-001 | 특성화 | 10,000원과 3개월 / 월 분할 / 각 3,333원이고 합계 9,999원으로 나머지 1원 미반영 | SPL-002, SPL-005, DEC-001 |
| T-SPL-002 | 특성화 | 1월 31일 거래 / 3개월 분할 / 2월 말일, 3월 31일로 보정 | SPL-002 |
| T-SPL-003 | 목표 | 항목 1개·0원·합계 불일치, 정상 항목별 표시값, 저장 실패, 성공 뒤 원복 / 항목 분할·복원 / 잘못된 입력과 실패는 원본·claim 유지, 성공은 원본 superseded·파생 active와 불변 증거 보존, Web 목록은 원본과 파생 사이에 빈 상태를 방출하지 않으며 원복은 파생 제거·같은 원본 ID와 전체 필드 재활성화 | SPL-001, LED-008, LED-009, SYS-007 |
| T-SPL-004 | 목표 | 원본과 월 분할 그룹, 한 항목 version 경합, captured 월 그룹 취소, 처리 지연 중인 Web 편집 모달, 원본과 stale 파생이 함께 들어온 read emission / collapse·lineage cancel·UI 전환 / collapse는 파생 제거·같은 원본 ID 재활성화, 취소는 원본·그룹 전체 삭제와 claim cancelled, 경합 시 그룹 전체 유지, Web 모달은 취소 클릭 즉시 닫히며 read model은 원본이 있으면 stale 파생을 제거하고 원본이 없으면 파생을 유지함 | SPL-003, LED-008, LED-009, DEC-041 |
| T-SPL-005 | 목표 | 월 분할 그룹의 1개월·새 유효 개월 수·전체 원본/파생 필드와 stale version / 재구성 / 1개월 거부, 기존 그룹 superseded·원본 superseded 유지, 새 active 그룹은 날짜·순번 외 source·origin·creator·카드·lineage·지역화폐 type 보존, stale이면 전체 유지 | SPL-004, LED-008, LED-009, LED-010 |
| T-SPL-006 | 목표 | memo·manual 카드·creator가 있는 신규 수동 지출과 UoW 중간 실패 / 즉시 월 분할 / 모든 항목이 입력 metadata와 내림 금액을 유지하고 실패 시 아무 항목도 생성하지 않음 | SPL-006, SPL-005, SYS-007 |
| T-MRG-001 | 현재 명세 | 대상·source 전체 표시/capture 필드와 version map, 서버 반환 merged ID, `A+B=M` 직후 `M+C`, 관련 없는 대량 거래, leaf overlap·cycle·불완전 snapshot·UoW 실패 / 합치기 / 대상·leaf ID만 선택 조회하고 새 ID·version 반환, 대상 표시·금액 합산, leaf별 전체 복원 snapshot과 lineage 평탄 보존, 반환 ID로 연속 합치기 성공, graph/contract/UoW 오류는 전체 rollback | MRG-001, LED-008, LED-009, DEC-056 |
| T-MRG-002 | 현재 명세 | 날짜·시각·카드가 다른 leaf 전체 필드와 정상·ID/lineage 없는 legacy snapshot / 합치기 해제 / 같은 leaf ID, 원본별 merchant·amount·category·memo·capture evidence와 합친 거래의 공통 날짜·시각·유형·표시 카드 적용, 불완전 legacy는 ContractFailure·무변경 | MRG-002, LED-009, DEC-010, DEC-056 |
| T-MRG-003 | 현재 명세 | Web pending merge, 연속 drop, 서버 성공·Conflict·RetryableFailure, 모바일 500ms 경계·12px/17px 이동·native dragstart·touchcancel·합성 click / optimistic projection·상호작용 / old target/source 대신 새 merged ID 한 건만 표시, pending 중 중복 호출 차단, 실패 시 세 overlay 전체 rollback과 AppDialog 안내, 12px 이동 후 합치기 성공·17px 이동 취소, native drag 차단, touchcancel 시 명령 없이 drag·scroll 상태 정리, 합성 click 한 번만 억제 | MRG-001, MRG-002 |
| T-SEA-001 | 현재 명세 | 대소문자·공백이 다른 가맹점, 메모, 설정 기반 모든 카드사 별칭·유형·끝 네 자리·정확/별표/x 마스킹, 빈 query, 기간 양끝, 타 가구·유형·상태 / 검색 / 같은 범위 일치만 날짜·시각·ID 최신순, 빈 query는 NoData, 카드사+번호 조건은 모두 일치 | SEA-001, SEA-002 |
| T-SEA-002 | 현재 명세 | 50건 이상 여러 월, 느린 A→빠른 B, modal close·logout, 검색 결과 mutation 실패·성공 / 조회·월 펼침·수정 / 모든 월의 전체 거래를 바로 표시하고 최신 revision만 반영, Command 성공 뒤 재조회에도 펼친 월·스크롤 유지, 이전 검색에서 시작한 저장의 늦은 완료는 새 검색을 덮지 않음 | SEA-003 |
| T-SEA-003 | 현재 명세·목표 | `삼성카드(3***)`에 여러 월의 일치·불일치 거래, 10,000건 이상 원천과 중간 페이지 실패 / 검색 / 카드사·번호가 모두 일치한 전체 건수·금액과 월별 합계를 표시하고 불완전 조회의 부분 합계를 공개하지 않음 | SEA-002, SEA-004 |
| T-SEA-004 | 현재 명세 | 월을 가로지르는 같은 여행 태그·비슷한 태그·태그와 같은 메모·중복 태그, 빈 `#`, 대소문자·앞뒤 공백, 태그 수정 성공·실패 / 일반 부분 검색·`#` 태그 부분 일치·목록 태그 텍스트 선택·태그 제거 뒤 새로고침 / 일반 검색은 태그를 포함하고 `#` 검색은 이름에 검색어를 포함하는 태그의 지출만 한 번씩 합산, 태그 텍스트은 편집 없이 검색을 열며 전체·월별 건수와 금액이 일치, 저장 성공은 결과 갱신·실패는 복구 | SEA-001, SEA-004, SEA-006 |
| T-PERF-SEARCH-001 | 목표 | 검색 모달과 입력 가능한 검색어 / 검색어 입력 / 300ms 같은 고정 timer 없이 즉시 최신 request revision의 검색을 시작하고 이전 결과는 표시하지 않음 | SEA-003, SEA-005 |

## 9. 코드 근거

### Web

- [거래 서비스](../../../../../../web/src/lib/expenseService.ts)
- [거래 폼 규칙](../../../../../../web/src/lib/utils/expenseForm.ts)
- [거래 표시 규칙](../../../../../../web/src/lib/utils/ledgerDisplay.ts)
- [태그 정규화](../../../../../../web/src/lib/utils/expenseTags.ts)
- [태그 입력과 추천](../../../../../../web/src/components/expense/ExpenseTagInput.tsx)
- [태그 텍스트 표시와 검색 선택](../../../../../../web/src/components/expense/ExpenseTags.tsx)
- [월 분할 동작](../../../../../../web/src/lib/utils/monthlySplitActions.ts)
- [월 분할 Domain Policy](../../../../../../functions/src/contexts/household-finance/ledger/domain/policies/monthlySplit.ts)
- [월 분할 계산](../../../../../../web/src/lib/utils/splitMonths.ts)
- [원장 화면](../../../../../../web/src/components/home/LedgerPage.tsx)
- [거래 추가 화면](../../../../../../web/src/components/expense/AddExpenseModal.tsx)
- [항목 분할 화면](../../../../../../web/src/components/expense/ExpenseSplitModal.tsx)
- [합치기 상호작용](../../../../../../web/src/components/expense/hooks/useDragAndDrop.ts)
- [레거시 알림 요청 서비스](../../../../../../web/src/lib/partnerNotificationService.ts)

### Android·Functions

- [Android 원장 Command Client](../../../../../../android/app/src/main/java/com/household/account/ledger/HouseholdCommandClient.kt)
- [Functions 원장 Command 입력](../../../../../../functions/src/bootstrap/commands/ledgerHouseholdCommandHandlers.ts)
- [Functions 태그 검증·기존 값 읽기 정책](../../../../../../functions/src/contexts/household-finance/ledger/domain/policies/expenseTags.ts)
- [Functions 알림 Outbox consumer](../../../../../../functions/src/bootstrap/firebaseNotificationOutbox.ts)

### 태그 요구사항의 검증 관찰 지점

- `T-LED-011`: [태그 Policy 검사](../../../../../../functions/test/unit/expense-tags.test.ts)는 정규화·입력 한도·기존 초과 값 읽기와 Update 생략/빈 배열 결과를 관찰합니다. [폼 계약](../../../../../../web/src/__tests__/features/expenseTagsForm.contract.test.tsx)은 추천·IME·입력 중 저장·수입 UI 제외를, [Read/Command 매핑 계약](../../../../../../web/src/__tests__/features/ledgerTagsMapping.contract.test.ts)은 이전 응답 호환과 명시적 제거를 관찰합니다. [Firebase 원장 Command Adapter 검사](../../../../../../functions/test/integration/firebase/firebase-finance-command-adapters.integration.test.ts)의 태그 저장·재조회 시나리오는 저장값과 입력 거부 시 무변경, 한도 초과 기존 태그의 메모 수정 후 보존을 직접 확인합니다.
- `T-LED-012`: [Firebase 원장 Command Adapter 검사](../../../../../../functions/test/integration/firebase/firebase-finance-command-adapters.integration.test.ts)의 항목 분할, 월 분할·재구성·해제, 합치기·해제, 한도 초과 합치기 시나리오는 최종 원본·파생 거래의 태그와 typed 결과를 직접 확인합니다. [Web 낙관적 저장 계약](../../../../../../web/src/__tests__/features/ledgerExpenseServiceOptimistic.contract.test.ts)은 합집합·복원 snapshot 및 서버 거부 시 rollback을 관찰합니다. [구조 변경 E2E](../../../../../../web/e2e/finance-structure.spec.ts)는 실제 태그 입력부터 항목·월 분할·재구성·원복과 연속 합치기·원본별 해제의 정상 경로를 확인합니다. 일반 월 분할·계보 계약 suite의 통과만으로 태그 보존 검증을 대체하지 않습니다.
- `T-SEA-004`: [검색 가시성 계약](../../../../../../web/src/__tests__/features/ledgerSearchVisibility.contract.test.ts)은 부분·전체 일치와 여러 월의 태그 결과를, [여행 태그 E2E](../../../../../../web/e2e/finance-tags.spec.ts)는 저장·추천 재사용·태그 텍스트 검색·합계·태그 제거 후 새로고침 결과를 관찰합니다. 테스트 실행 여부와 성공 결과는 해당 검증 실행 기록에서 별도로 확인하며 문서 등록 자체를 통과로 세지 않습니다.

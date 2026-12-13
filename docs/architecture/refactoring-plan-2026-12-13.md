# 모두의 가계부 구조 리팩토링 실행 계획

**2026년 12월 13일 · 구현 및 검증 결과**

12월 12일 제안(`63f47a53`) 이후 52개 커밋을 반영한 `8f917ae6` 기준입니다. 첫 구조 검토 결과에 문서 대조로 찾은 7개 항목을 추가했습니다. 재현은 모두 로컬 합성 데이터로 진행했습니다. 운영 발생 여부와 영향 건수는 확인되지 않았습니다.

수동 지출 저장 권한과 적금·대출 재개는 각각 별도 커밋으로 검증하고 배포했습니다. 현재 두 가구 규모에서는 [기능 중심 모듈러 모놀리스](target-clean-architecture.md)와 Firebase 배포 단위를 유지합니다. 서비스 분할, Rust 전환, 새 DB·Redis·전역 상태 도구 도입과 일괄 파일 이동은 보류합니다.

## 반영 범위

| 대상 | 적용 결과와 확인 방법 |
|---|---|
| 1A · 원장 | 저장·재조회 시 쓰기 권한과 최초 소속을 확인합니다. [제거·복원 경합](../../functions/test/integration/firebase/firebase-ledger-membership.integration.test.ts)에서 수동 거래와 분할·합치기, Android 승인·취소를 검증합니다. 구형 권한 필드 누락과 명시적 제한을 구분합니다. |
| 1B · 3E · 자동 처리 | [일정 검사](../../functions/test/integration/firebase/firebase-asset-automation-schedule.integration.test.ts)에서 개별 중지 기간 제외, 미처리분 보존, 재개 당일과 반복 실행, 손상된 계획 격리를 확인합니다. 가구 삭제·복원 정책은 유지합니다. |
| 2 · 3F · 3H · 세션 | [인증 초기화](../../web/src/__tests__/features/access-household/sessionInitialization.contract.test.tsx)와 [전송 재시도](../../web/src/__tests__/platform/callableSessionBoundary.contract.test.ts)에서 새 로그인과 토큰 갱신을 구분합니다. 가구 확정 전에도 이전 로그인 작업은 재전송하지 않습니다. 카테고리 조회를 명령에서 분리하고 시세 갱신은 같은 세션에서만 합칩니다. |
| 3A · 4 · 자산 | 기존 구독에서 [활성 계좌의 예상 배당](../../web/e2e/portfolio-reporting.spec.ts)만 반영합니다. 수량 정책과 확정액을 보존합니다. 주식과 코인의 구독 시작·해제를 한 곳에 모으고 오류는 따로 전달합니다. |
| 3B · 3D · 3G · 알림과 거래 | 등록 식별자가 일치할 때만 전송·무효화하고 오래된 정리 작업에서 새 등록을 보존합니다. 단축어는 완료 기록을 우선하고 진단 대기는 최대 500ms입니다. 정기 지출 부분 수정 시 출처·계획·월·태그를 보존합니다. |
| 3C · 앱 갱신 | [실제 서비스 워커 교체](../../web/e2e/pwa-authenticated.spec.ts)에서 태그를 보호하고 [버전 거절](../../web/e2e/command-update-required.spec.ts) 시 새 입력을 덮지 않고 초안을 다시 엽니다. 상환방식, 원상 복귀와 갱신 재승인은 [화면 검사](../../web/src/__tests__/platform/pwaRuntimeUpdate.test.tsx)로 확인합니다. 복구 초안은 현재 화면과 세션 안에서만 보관합니다. |

운영 문서를 읽기 전용으로 대조한 결과 활성 실물 금 5건 모두 수량이 있었습니다. 메모 추정과 기존 수량 보정은 하지 않았습니다. 운영 만료 설정 17개에도 `notificationMemberCleanupReceipts`는 없습니다. 오래된 이벤트 재처리를 검증하고 자동 삭제 추가는 보류했습니다. 실기기 인증·실제 푸시 도달과 운영 성능은 로컬 검사로 확인할 수 없습니다.

로컬 Firestore 에뮬레이터에서 5회 예열 후 30회 측정한 중앙값은 수동 등록 79.7 → 79.0ms, 같은 요청의 결과 재조회 28.0 → 44.7ms, Android 승인 62.4 → 62.2ms, 취소 212.6 → 232.6ms였습니다. 신규 수동 등록은 기존 일괄 읽기에 자격 문서 한 건을 더합니다. 재조회와 취소에서도 자격 검사를 유지합니다.

아래 재현 수치와 문서 대조 결과는 변경 전 기준입니다.

## 목표 구조와 작업 경계

[기존 전환 전략](clean-architecture-refactoring-strategy.md)을 다음 흐름에 적용합니다. 화면은 입력·표시와 구독 수명을 관리하고, 기능 모듈은 조회 결과 해석과 업무 규칙을 맡습니다. 공통 통신 코드는 세션의 유효 여부를 확인하고 서버는 저장을 확정합니다.

| 흐름 | 의존 방향과 유지할 동작 |
|---|---|
| 홈과 특수 조회 | 화면 → 기능별 조회 → Firestore 규칙·구독을 유지합니다. 현재 월 원장은 구독 하나를 공유하고 초기 조회와 실시간 결과를 조정하며 인접 월은 각각 한 번만 미리 읽습니다. 관리자 등 별도 권한 확인이 필요한 조회는 Functions Query를 거칩니다. |
| 지출·예산 변경 | 사용자 동작 → 기능 명령 → 세션 검증 → Functions → 저장 트랜잭션 순입니다. 권한·버전을 확인하고 변경 내용, 중복 방지 기록과 필요한 후속 이벤트를 함께 확정합니다. |
| 로그인과 복구 | 기기·브라우저 인증 → 공통 응답 해석 → 최신 로그인 시도 확인 → 가구 세션 활성화 순입니다. 로그인과 가구 확정 전 요청에는 활성 가구를 요구하지 않습니다. |
| Android 결제 수집 | 기기 대기열 → 최초 수집 주체 확인 → 결제 처리 → 원장·후속 알림 순입니다. 화면 종료 후에도 미전송 건은 보존하고 재전송 시 같은 결제는 한 번만 등록합니다. |

로그인 시도, 활성 가구 세션, 푸시 등록, 자동 처리 계획은 각각 다른 시점에 바뀝니다. 각각의 식별 기준을 따로 유지합니다. 수정에 앞서 각 항목의 재현 순서를 회귀 검사에 고정합니다.

## 1단계 · P0 저장 권한과 잔액

### 1A. 가구원 제거와 수동 지출 저장 순서

- **재현** — Firestore 에뮬레이터에서 [명령 라우터](../../functions/src/bootstrap/commands/householdCommandRouter.ts)의 자격 확인 직후 [가구원 제거](../../functions/src/adapters/firebase/access/firebaseMemberLifecycleUnitOfWork.ts)를 확정해도 진행 중이던 지출 1건이 저장됐습니다. 제거 후 새 요청은 거절됐고 정상 멤버의 같은 요청 2회는 1건만 저장됐습니다.
- **변경** — [원장 저장소](../../functions/src/adapters/firebase/ledger/firebaseLedgerCommandRepository.ts)의 트랜잭션에서 기존 접근 정책으로 UID·가구·멤버·활성 상태를 다시 확인합니다. 재시도와 기존 성공 결과 반환에도 적용합니다. 전역 자격 문서가 없는 구형 가구는 기존 가구·멤버 문서로 확인합니다. 트랜잭션 밖의 사전 검사도 남긴다면 추가 읽기와 지연을 측정합니다.
- **합격** — 제거가 먼저 확정되면 신규 거래·성공 기록·이벤트가 각각 0건입니다. 지출이 먼저 확정되면 1건을 유지하고 자격 상실 후 결과 재조회는 거부합니다. 재가입 뒤 과거 자격 재사용도 막습니다. 수정·삭제·자동 결제는 각각 같은 순서를 검증한 뒤 확대합니다.
- **권한 해석** — 읽기 권한만 부여한 합성 일반 멤버도 1건을 저장했습니다. [DEC-038](../requirements/governance/decisions.md#dec-038)·[DEC-039](../requirements/governance/decisions.md#dec-039)에 따라 구형 필드 누락과 명시적 제한을 구분하고 `household.write` 판정을 대조합니다. 새 역할을 만들거나 관리자 조회 세션으로 간주하지 않습니다.

### 1B. 적금 납입·대출 상환 재개

1월 18일에 10만 원을 처리하고 1월 22일에 월 금액과 납입·상환일을 0으로 저장해 자동 처리를 중지했습니다. 4월 2일 재개하고 18일 같은 예약 작업을 두 번 실행했습니다. 대출은 연 3.8% 원금균등입니다. 아래 금액 단위는 만 원이며 **관찰값 → 기대값**입니다.

| 재개 설정 | 4월 2일 적금 / 대출 | 4월 18일 적금 / 대출 | 확인한 원인 |
|---|---|---|---|
| 월 10만 원 유지 | 130 → 110 / 70 → 90 | 140 → 120 / 60 → 80 | 마지막 처리 다음 달인 2월로 돌아가 중지한 2·3월까지 누락으로 처리했습니다. |
| 월 9만 원 변경 | 110 / 90 유지 | 110 → 119 / 90 → 81 | 2월부터 두 달만 검사해 4월을 찾지 못하고 자산만 변경됐습니다. 기존 10만 원 계획은 중지 상태였습니다. |

- [계획 계산](../../functions/src/contexts/portfolio/automation/domain/policies/assetAutomationConfiguration.ts)에서 금액이 같아도 중지·재개를 각각 변경 이력으로 남깁니다. 중지 전 도래한 미처리 월은 당시 조건으로 복구하고 중지 기간은 건너뜁니다. 재개일 기준 첫 유효 납입일을 정합니다. [저장 처리](../../functions/src/adapters/firebase/portfolio/firebasePortfolioRuntimeMutationWriter.ts)는 활성 계획 생성에 실패하면 자산 변경도 함께 거부합니다.
- [개별 계획 중지·자산 삭제](../requirements/governance/decisions.md#dec-052)와 **[가구 전체의 논리 삭제](../requirements/contexts/portfolio/modules/asset-automation/requirements.md)**를 구분합니다. 가구 삭제 중에는 멈추고 복원 후 누락분을 오래된 월부터 한 번씩 반영합니다. 확정 이력은 재계산하지 않으며 근거 없는 과거 중지 기간도 추정하지 않습니다.
- 위 4개 조합에 약정일 전·당일·이후 재개, 월말 보정, 중지 전 연체, 같은 명령 재전송과 예약 작업 재실행을 더합니다. 월별 실행 키와 실제 잔액이 모두 일치해야 합니다.

## 2단계 · P0 작업을 시작한 사용자와 로그인 복구

1. **카테고리 작업의 시작점을 고정합니다.** [CategoryContext](../../web/src/contexts/CategoryContext.tsx)에서 지연 로딩 직전 [활성 세션](../../web/src/composition/clientSessionScope.ts)을 확보합니다. 화면의 가구와 대조하고 UID·가구·멤버·접근 모드·세대가 유지되는지 확인합니다. 첫 대기 중 가구를 A에서 B로 바꾸자 수정·보관·정렬·예산 지정 요청에 B의 ID가 붙었습니다. 같은 가구에서 사용자만 바꿔도 보충 조회가 새 사용자로 이어졌습니다. 추가·기본 지정은 차단됐습니다. 전송은 대역으로 확인했고 예산 지정은 Provider를 직접 호출했습니다. 다른 가구에 실제로 저장됐는지는 미확인입니다.
2. **인증 재시도와 결과 반영에 같은 검사를 적용합니다.** [명령 전송](../../web/src/platform/functions-api/householdCommandClient.ts) 후 [Android 인증 복구](../../web/src/platform/functions-api/firebaseCallableRecovery.ts) 중 세션을 바꾼 합성 SDK 실험 6건에서 원래 가구·명령 ID로 두 번째 호출이 발생했습니다. 최초 전송 직전, 복구 전후와 이벤트 발행·재전송 직전에 세션을 확인하고 복구된 UID도 대조합니다. 세션 전환 뒤 이전 작업의 최초 전송·재전송·보충 읽기·화면 변경은 각각 0회여야 합니다. 이전 응답·오류·정리 코드가 새 요청에 영향을 주지 않아야 합니다. 같은 세션의 토큰 갱신만 같은 키로 1회 재시도하고 같은 사용자의 실제 재로그인은 분리합니다. 공유 복구 함수를 쓰는 조회도 확인합니다.
3. **가구 초기화부터 고칩니다.** [HouseholdContext](../../web/src/contexts/HouseholdContext.tsx)에서 B가 준비된 뒤 A의 `pending`·`failed` 응답이나 현재 사용자의 백그라운드 재시도 오류가 화면을 대기에 남겼습니다. `features/access-household`에서 각 대기 후와 상태 변경·요청 전 최신 로그인 시도, 가구 확정 후에는 세션까지 확인합니다. 이전 시도의 영향은 0건이어야 합니다. 일시 오류는 재시도 가능한 상태로 마치고 검증된 조회 화면을 보존하되 미인증 편집은 차단합니다.
4. **초기화가 안정되면 Android 응답을 맞춥니다.** [기기 연결부](../../web/src/platform/android-host/androidHostBridge.ts)와 [인증 서비스](../../web/src/lib/authService.ts)에서 축약하던 [로그인 응답](../../functions/src/adapters/firebase/access/firebaseSignedInUserResolver.ts)을 가구 기능에서 한 번 해석합니다. Android에서 각각 0으로 바뀐 카테고리·홈 설정 버전은 같은 입력의 웹·캐시처럼 7과 8로 유지돼야 합니다. 지역화폐 종류·초기화 상태를 보존하고 실패 시 1회 재시도합니다. 이전 계정 연결이 꺼져 있으면 로컬 후보가 있어도 확인 화면이 열리지 않아야 합니다. 토큰 전용 구버전, UID 불일치 거절, 캐시 만료, 관리자 별도 세션, Android 복귀와 iPhone PWA 첫 화면·로그아웃 전 알림 해제를 유지합니다.

## 3단계 · P1 독립적으로 수정할 기능

| 순서와 대상 | 로컬 관찰과 변경할 책임 | 합격 조건 |
|---|---|---|
| 3A. [예상 배당](../../web/src/components/assets/AssetDividendChart.tsx) | 2주와 3주 계좌 중 후자를 삭제해도 주당 100원인 미래 공시가 500원으로 남았습니다. [통계의 기존 구독](../../web/src/app/assets/stats/page.tsx)에서 활성 계좌 ID만 예상 수량에 적용합니다. | 삭제·복원 시 500 → 200 → 500원입니다. 목록 로딩과 활성 0개를 구분하고 같은 유형·금액의 계좌 교체도 감지합니다. **[기준일 수량 산정 정책](../requirements/contexts/portfolio/modules/dividends/requirements.md), 보유 이력, 확정·지급액은 유지합니다.** |
| 3B. [푸시 재등록](../../functions/src/contexts/notifications/domain/policies/endpointRegistrationPolicy.ts) | 같은 사용자·설치 ID(FID)로 해제 후 재등록하면 등록·연결 버전이 1부터 다시 시작해 이전 전송의 `404 UNREGISTERED`가 새 등록을 껐습니다. 새 등록마다 달라지는 식별자를 전송 예약에 보존합니다. | [전송과 실패 처리](../../functions/src/contexts/notifications/application/deliveryAssuranceApplication.ts) 직전에 각각 대조합니다. 오래된 실패와 식별 근거가 없는 구형 예약은 새 등록에 영향이 없고 현재 등록의 실제 404만 처리합니다. 일반 갱신·사용자 변경도 확인합니다. 과거 iPhone 미수신의 원인은 미확인입니다. |
| 3C. [PWA 초안](../../web/src/platform/pwa/PwaRuntimeUpdate.tsx) | 기존 태그 추가·제거, 대출 상환방식 선택만 바꾸면 갱신 요청 전후 6건 모두 확인 없이 새로고침을 요청했습니다. [태그 배열](../../web/src/components/expense/ExpenseTagInput.tsx)과 [상환방식](../../web/src/components/assets/AssetFormFields.tsx)의 실제 값을 기존 변경 감지기에 연결합니다. | 되돌리면 정상 갱신하고 폐기 취소·교체 중 추가 입력은 보호합니다. 저장 완료 또는 명시적 재승인 후 한 번만 갱신합니다. 브라우저에서 실제 서비스 워커를 교체해 재검증합니다. |
| 3D. [단축어 결제](../../functions/src/contexts/payment-capture/shortcut-ingestion/application/shortcutHttpRequestProcessorApplication.ts) | 진단 저장만 지연해도 승인·거부 모두 응답이 대기했습니다. 승인 결제 1회 후 완료 기록 0건, 거부는 완료 기록 1건이었습니다. 업무 완료 기록을 우선하고 진단 대기는 HTTP 시간 한도 안에서 제한합니다. | 정상·진단 오류·지연 모두 응답과 완료 기록이 일치하고 같은 키 재전송에도 결제는 한 번만 반영됩니다. 함수 종료 후 작업 지속을 전제하지 않습니다. 실제 클라우드 시간 초과는 미확인입니다. |
| 3E. [예약 계획 격리](../../functions/src/adapters/firebase/portfolio/firebaseAssetAutomationRuntimeStore.ts) | 빈 실행일 한 건 때문에 [예약 작업](../../functions/src/contexts/portfolio/automation/application/assetAutomationScheduledApplication.ts)이 다른 가구까지 0건으로 종료했습니다. 빈 조회와 변환 실패를 구분하고 상태·버전을 다시 확인해 해당 건만 `needsAttention`으로 격리합니다. | 잘못된 날짜를 재개 위치로 쓰지 않습니다. 첫 건·중간·연속 오류·동시 수정·재실행에도 정상 적금은 100만 → 110만 원으로 1회 처리합니다. UI에서 해당 손상 문서가 생기는지는 미확인입니다. |
| 3F. [시세 갱신](../../web/src/features/portfolio/application/marketRefresh.ts) | 같은 가구의 재로그인·사용자 교체·관리자 전환에서 앞선 실패를 공유했습니다. `features/portfolio`에서 활성 세션과 진행 중인 요청을 묶고 완료 시 자기 요청만 지웁니다. | 같은 세션만 합치고 다른 세션은 독립 실행합니다. [서버의 가구별 중복 방지](../../functions/src/contexts/portfolio/core/application/portfolioMarketRefreshApplication.ts)는 유지합니다. 이 현상이 자산 손상이나 운영 지연을 일으켰는지는 미확인입니다. |
| 3G. [정기 거래 수정](../../functions/src/adapters/firebase/ledger/ledgerDocumentMapping.ts) | 메모 수정 후 `source`·계획 ID는 남고 버전은 2가 됐지만 `cardType`이 `recurring`에서 `manual`로 바뀌었습니다. [원장 모델](../../functions/src/contexts/household-finance/ledger/domain/model/ledgerTransaction.ts)에서 두 필드 의미를 정하고 판독·저장 왕복 시 출처를 보존합니다. | 생성·부분 수정, 태그 누락·빈 배열을 구분해 다시 읽습니다. 수동·정기 변환은 유지하고 [자동 결제](../../functions/src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence.ts)는 의미가 같은 금액·날짜·시각·카테고리 쌍만 공유합니다. 원문·결제 연결·취소·최초 외화 환산액·알림 정책은 그대로 둡니다. 화면 오표시는 미확인입니다. |
| 3H. [카테고리 의존 방향](../../web/src/features/category-budget/application/categoryCommands.ts) | `categoryService → categoryCommands → categoryService` 순환을 없앱니다. `features/category-budget`에 조회·판독을 분리하고 화면은 기능 명령을, 명령은 필요한 읽기 함수만 호출합니다. | 지연 로딩 포함 순환 0개, 표준 응답 보충 조회 0회, 구형 성공 응답에 버전이 누락된 경우만 동일 세션 1회, 전환 시 0회, 잘못된 버전은 오류입니다. 읽기 전용 경로에 쓰기 모듈이 따라오지 않아야 합니다. |

## 4단계 · P2 근거가 있을 때만 정리할 부분

- **구형 실물 금** — 1돈 1,000원인 합성 시세에서 정규 수량 2는 2,000원으로 갱신됐지만 메모만 있는 `3돈`·`3 돈`·`3.5돈`은 조회·갱신·실패가 모두 0건이었습니다. 구형 문서가 남았는지 먼저 확인합니다. 필요할 때만 [서버 판독기](../../functions/src/adapters/firebase/portfolio/firebasePortfolioRuntimeMappers.ts)에서 수량 필드가 없고 단위가 명확한 메모를 해석합니다. 웹·서버 공통으로 세 메모의 기대액은 각각 3,000원·3,000원·3,500원입니다. 명시적 0, 모호한 메모, g 단위 금현물·ETF는 제외하며 [신규 수량 필수 조건](../operations/physical-gold-creation-2026-11-29.md)을 유지합니다.
- **자산 구독과 기능별 이동** — 주식·코인은 등록·해제와 이전 콜백 무시만 공유합니다. 두 번째 구독 생성 실패 시 첫 구독을 정리하고, 구독 중 한쪽 오류는 다른 쪽에 전파하지 않습니다. 매핑·정렬·오류 표시, 자산별 순차 저장·버전 충돌 복구·확정 전 표시·당일 캐시를 보존합니다. 기능 호출부 전환 후 단순 전달 함수와 역참조만 제거합니다. 구독·조회 수가 늘거나 빠른 연속 수정이 유실되면 이동을 중단합니다.

## 변경과 함께 정리할 문서와 운영 기준

[문서 소유 규칙](../requirements/README.md)에 따라 해당 기능의 요구사항·설계와 검사를 함께 갱신합니다. 아래 대조 항목 중 관리자 시세 예외, 임시 원문 범위, 미제공 화면과 명세 연결을 정정했습니다.

| 항목 | 대조 결과와 조치 |
|---|---|
| 관리자 조회 | 상위 설계의 전면 금지 문구에 [ADM-004](../requirements/contexts/access-household/modules/household-access/requirements.md)와 [서버](../../functions/src/bootstrap/commands/portfolioHouseholdCommandHandlers.ts)의 예외를 반영합니다. 검증된 시스템 관리자에게 활성 가구 시세 갱신만 허용하고 일반 편집·알림 등록은 거부합니다. |
| 단축어 원문 | [개인정보 문서](../requirements/cross-cutting/security-privacy.md)의 거부 건 한정 문구를 [IOS-014](../requirements/contexts/payment-capture/modules/shortcut-ingestion/requirements.md)와 맞춥니다. 인증·가구원 검증 후 파서 성공·거부 모두 임시 진단 대상입니다. 인증 실패·파싱 전 형식 오류는 제외합니다. Android 결제 원문과 기기 메모리 진단의 보존 기준도 따로 적습니다. 수집 범위 변경은 별도 결정입니다. |
| 완료 기록 만료 | [DEC-027](../requirements/governance/decisions.md#dec-027)의 일반 완료 기록 30일 기준과 [만료 설정](../../firestore.indexes.json)을 대조합니다. `notificationMemberCleanupReceipts`는 [만료일을 기록](../../functions/src/adapters/firebase/notifications/firebaseNotificationMemberCleanupStore.ts)하지만 저장소 설정 17개에 없습니다. 운영 설정을 읽기 전용으로 확인하고 오래된 이벤트 재처리를 검증한 뒤 결정합니다. 임시 원문에는 적용하지 않습니다. |
| 구버전 거절 | 합성 v0 명령은 `UNSUPPORTED_CONTRACT_VERSION`으로 거부되고 업무 실행 0회였습니다. [DEC-051](../requirements/governance/decisions.md#dec-051)에 따라 지원 종료 버전은 `UPDATE_REQUIRED`와 입력 보존·갱신 안내를 검증합니다. 알 수 없는 형식도 쓰기를 차단합니다. |
| 독립 설치 | [REL-002](../requirements/supporting-platform/modules/delivery-assurance/requirements.md)의 기존 운영 대상과 [개인 설치](../../README.md)의 소유자 프로젝트를 각각 검증합니다. 인증·푸시·시세 변경 시 [설치 도구](../../tools/independent/source.mjs)로 생성한 사본도 확인하고 반복 치환되는 설정만 분리합니다. |
| 미제공 화면 | [DEC-061](../requirements/governance/decisions.md#dec-061)과 [후속 운영 기록](../operations/requirements-performance-review-2026-09-07.md)·[홈 설정 검사](../../web/e2e/home-preferences.spec.ts)·[통계 설계](../requirements/supporting-platform/modules/reporting/design.md)를 연결합니다. 조회·저장 호환은 유지하고 보류된 홈 설정 화면과 명의자 필터는 되살리지 않습니다. |
| 명세 추적 | [HOLD-005·FUND-001](../requirements/contexts/portfolio/modules/holdings-market-data/requirements.md)을 [상세 설계](../requirements/contexts/portfolio/modules/holdings-market-data/design.md)의 계좌 재진입·이전 계좌의 늦은 배당 응답·펀드 1,000좌 단위 검사에 연결합니다. ID 누락만으로 검사 부재를 판단하지 않습니다. |

## 검증과 되돌림

1. **수정 전** — 아래 관찰을 기대 결과 기준의 회귀 검사로 바꿉니다. 대기 순서와 날짜를 고정하되 실제 라우터·저장소·화면을 통과시킵니다. 운영 데이터는 보정하지 않습니다.
2. **변경마다** — 단위 검사, Firestore 에뮬레이터 통합 검사, 사용자 흐름 E2E와 [기존 CI](../../.github/workflows/quality-gates.yml)를 적용합니다. 인증 변경은 실제 Android 로그인·복귀와 iPhone PWA를 확인할 때까지 호환 경로를 남깁니다. 단계별 조회 수·지연·중복 저장·구독 수를 기존과 비교합니다.
3. **회귀 시** — 동작 변경과 파일 이동을 별도 커밋으로 나눕니다. 정상 사용자 거부·중복 저장·세션 간 영향·입력 손실이 생기면 확대를 중단합니다. 독립 변경만 직전 호환 버전으로 되돌립니다. 권한 검사나 중복 방지를 잃는 경우 해당 쓰기를 차단한 채 수정합니다. 신규 계획 이력을 구버전이 해석하지 못하면 해당 계획 실행을 보류하고 호환 판독부터 복구합니다. 원장·실행 이력·기기 대기열은 지우지 않습니다.

### 두 차례 검토에서 확보한 근거

- **구조 검토** — 웹 246개·Functions 471개 런타임 TS/TSX의 정적 순환 0개, 지연 로딩 포함 웹 순환 1개였습니다. 기존 관련 검사 웹 159건·서버 89건은 통과했습니다. 별도 인증·초기화 검사 14건 중 7건이 기대와 달랐습니다. 카테고리·인증 재전송·시세 22건, 에뮬레이터 저장 순서 4건과 메모리 정기 거래 1건은 현재 동작을 관찰한 결과입니다.
- **문서 대조** — 당시 Git에 등록된 `docs` 254개와 루트 README에서 상대 링크 3,918개의 대상 경로를 확인하고 결정 76건과 주요 경로를 대조했습니다. 20개 설계 범위의 요구사항 248개와 문서상 시나리오 235개를 확인했습니다. 실행 가능한 E2E 선언에 244개가 연결되며 [4개 예외](../testing/e2e-exceptions.json)가 있습니다. 관련 집계·독립 설치 검사 16건은 통과했고 별도 PWA 검사 22건 중 6건과 예상 배당 검사 1건은 기대와 달랐습니다.
- **한계** — 요구사항 연결 수는 실행 통과율을 의미하지 않습니다. 두 검토에서 전체 CI, 실기기, 실제 푸시, 운영 프로젝트와 외부 금융 API는 확인하지 않았습니다. 기존 검사 통과나 관찰 결과의 일치만으로 해결을 선언하지 않습니다.

# Firebase 전체 기능 성능 점검표

2026-12-16 기준 · 기준 커밋 `4f51695e`

## 범위와 판정 기준

- [함수 진입점](../../functions/src/index.ts)과 [결제](../../functions-payment-capture/index.js)·[세션](../../functions-access-session/index.js) 코드베이스의 함수 17개, [명령](../../contracts/fixtures/system/household-command-manifest.v1.json) 56개, [조회](../../contracts/fixtures/system/household-query-manifest.v1.json) 7개, [관리자 작업](../../functions/src/bootstrap/admin/adminAccess.ts) 13개를 아래 48개 기능으로 나눴습니다. 각 이름은 한 번씩 기재했습니다.
- [서버 Firebase 어댑터](../../functions/src/adapters/firebase) 96개 파일의 17개 영역을 대조했습니다. `access`, `admin`, `categories`, `commands`, `dividends`, `home-preferences`, `ledger`, `local-currency`, `migration`, `notifications`, `operations`, `outbox`, `payment-capture`, `payment-configuration`, `portfolio`, `recurring`, `shared`.
- 각 항목은 입력과 접근 권한, 조회 범위와 횟수, 중복 쓰기, 동시 실행, 실패·재시도, 저장 결과를 확인합니다. 체크는 코드 경로 검토를 뜻합니다. 검증 근거에는 해당 소스 또는 테스트를 찾을 검색어를 적었습니다. 실제 실행 범위는 아래에 구분합니다.
- 문서 일괄 조회는 요청 횟수, 필드 선택은 전송량, 불필요한 조회 제거는 읽는 문서 수를 줄입니다. 각 수치는 정해진 입력에서 확인한 값이며 운영 요금이나 사용자 체감 시간의 실측치로 환산하지 않았습니다.
- 결과·정합성·복구 동작을 보존하며 중복 호출이나 연산을 제거할 수 있으면 수정하고 01번부터 다시 확인합니다. 매번 필요한 최신 권한·중복 방지·저장 시점의 검증과 구형 데이터 보호를 위해 필요한 조회는 남깁니다.

## 검토 결과

1. 01~48 전체에서 결제·명령 인증, 가구·관리자, 원장 연결, 정기지출, 종목·배당·시세, 예약 감시와 웹 구독의 중복을 줄였습니다.
2. 01~48을 다시 확인하고 카테고리 별칭과 처리 이력, Android 진단, 알림 복구·정리, 배당 관측, 예약 장애 종료, 이관 재개 처리를 추가 수정했습니다.
3. 01~48을 다시 확인하고 처음 지역화폐를 선택하는 조건, 관리자 미해결 장애와 목록 조회, 구형 단축어 영수증, 알림 정리 페이지를 수정했습니다. 카드 동시 수정은 두 요청이 같은 버전을 본 뒤 실제 충돌과 재시도를 확인하도록 검사를 보강했습니다.
4. 01~48을 다시 확인하고 가구와 계정 연결 처리, 월별 분할 원본, 복구 대상의 원 이벤트, 여러 가구가 공유하는 배당 공시 관측, 최근 실행 감시의 조회를 줄였습니다.
5. 01~48을 다시 확인하고 가구·가입·구형 연결, 지역화폐 선택, 카드 등록, 삭제 자산 복원, 이관의 문서 읽기를 묶거나 독립 조회를 병렬 처리했습니다.
6. 01~48을 다시 확인했습니다. 구형 보유 종목 이관은 유효한 대상의 경로만 모아 존재 여부를 확인합니다. 알림 복구와 영구 정리에서 소유자·상태 확인에 필요한 필드만 가져오고, 삭제 순서를 확인할 때는 경로만 조회합니다.
7. 01~48을 다시 확인하고 배당 계산의 부모 자산, 관리자 장애 상태, 48시간 이전의 예약 실행, 알림 전송과 완료 처리의 조회 필드를 줄였습니다. 테스트에서는 문서 경로와 조회 옵션을 구별하고 둘 다 검증했습니다.
8. 01~48을 재검토해 예약 실행이 누락·지연으로 바뀐 직후 장애 기록 저장이 실패하면 다음 검사가 놓칠 수 있음을 확인했습니다. 실행·요약·장애를 한 번에 확정하고 확정 후에만 경고를 기록합니다.
9. 01~48 재검토와 저장 실패 후 재시도 검증에서 감시 결과에 저장 시각과 만료 정보가 더해지는 차이를 발견했습니다. 영수증은 유지하고 최초 응답에 포함된 필드만 반환합니다.
10. 01~48에서 예약 감시의 동시 실행을 대조했습니다. 같은 실행의 두 번째 결과가 최초 영수증과 요약·만료 시각을 덮지 못하도록 생성 전용으로 저장하고, 이미 존재할 때만 최초 결과를 다시 조회합니다.
11. 01번 인증부터 48번 배포까지 전체를 다시 확인했습니다. 서버, 웹·Android 연동, 저장 경계와 실패·재시도 처리를 교차 검토한 결과, 위 기준에 해당하는 새 개선점이나 회귀가 0건이어서 반복 점검을 마쳤습니다.

## 조회량을 확인한 사례

|입력과 확인 위치|기존|변경 후|
|---|---:|---:|
|취소할 원본 1건, 파생 32건, 다음 단계 1건의 연결 탐색 쿼리|140회|20회|
|새 예약 장애 1건의 실행 전환과 장애 생성, 감시 영수증 제외|트랜잭션 2회·문서 읽기 5건|트랜잭션 1회·문서 읽기 3건|
|실물금만 있는 계좌의 종목 조회|2회|0회|
|카탈로그 최신 파일 메타데이터 조회|2회|1회|
|지출·수입 탭 사이 이동 중 같은 인접 월 요청|4회|2회|
|자산 통계 목록만 재시도할 때 다시 읽는 부가 자료 종류|4종|0종|
|알림 정리 100건 페이지당 반환 문서 상한, 소유 확인 단계 제외|707건|101건|

원장 연결 탐색은 [Firestore의 쿼리 제한](https://firebase.google.com/docs/firestore/query-data/queries#query_limitations)에 맞춰 단일 필드의 후보를 최대 30개씩 나눕니다. 경계에 걸친 병합, 중복 후보와 무관한 거래의 보존을 검사합니다.

## 실행한 검증

|대상|통과한 검사와 범위|
|---|---|
|Functions|단위·계약 등 2,550건, 타입 검사와 빌드, 런타임 경계 위반 0건|
|Firebase 에뮬레이터|Firestore·Storage 통합 33개 파일 264건을 실행했습니다. 후속 변경이 닿는 6개 파일 41건, 최종 예약 감시 파일 6건을 다시 검증했습니다. 기존 검사에 저장 실패 2건과 동시 저장 1건이 추가되어 서로 다른 통합 검사는 267건입니다.|
|서버 호출 및 규칙|실제 호출 경로 3건, Firestore 규칙 15건, Storage 규칙 3건을 각각 별도 실행했습니다. 위 통합 검사와 합해 일반 테스트에서 제외되는 288건입니다.|
|웹|단위·컴포넌트 155개 파일 1,475건, 브라우저 주요 경로 11건, 운영용 빌드|
|Android|단위 210건, 서명한 배포용 빌드|

- 기능별로 단계가 끝날 때 해당 검사를 실행했습니다. 같은 검사를 반복한 횟수는 합산하지 않았습니다. 전체 원격 CI와 실제 기기 결과는 별도입니다.
- [예약 감시 통합 검사](../../functions/test/integration/firebase/firebase-scheduled-job-status-summary.integration.test.ts)는 장애 문서에 쓰는 시점에만 실패를 주입합니다. 실행과 요약이 유지되고 재시도 시 장애가 한 번 생성되며, 늦게 도착한 빈 결과가 첫 결과를 덮지 않는지 확인합니다.
- 운영 가구에 테스트 거래를 쓰거나 실제 알림을 발송하지 않았습니다. 과거 누락 기록을 소급해 만들지 않았습니다. 운영 지연 시간과 비용 변화는 실제 이용 기록이 쌓인 후 같은 조건에서 비교할 수 있습니다.

## 기능별 체크리스트

### 01. 인증과 웹뷰

- [x] `createWebViewSessionToken`
- [x] `access.resolve-signed-in-user.v1`
- [x] `access.claim-legacy-membership.v1`

가입 계정·구형 연결은 가구, 연결, 회원을 묶어 확인. 본인 인증, 소속 세대와 삭제 상태는 재검사.

검증 근거 · firebase-household-command-membership, google-onboarding

### 02. 방문 기록

- [x] `access.record-app-visit.v1`

같은 기동의 재시도 키와 서버 시각을 유지. 숨김 시간을 포함한 표본은 성능 집계에서 제외.

검증 근거 · member-access, admin-dashboard

### 03. 가입·초대·초기화

- [x] `access.create-household-with-self.v1`
- [x] `access.retry-household-initialization.v1`
- [x] `access.join-household-as-self.v1`
- [x] `access.create-invitation.v1`

가입 시 초대에서 가구를 확인한 뒤 계정과 필요한 문서만 일괄 확인. 만료·권한·중복 가입, 초기화 재개를 보존.

검증 근거 · google-onboarding-invitation

### 04. 가구원과 자산 명의

- [x] `access.rename-self.v1`
- [x] `access.create-asset-owner-profile.v1`
- [x] `access.rename-asset-owner-profile.v1`
- [x] `access.archive-asset-owner-profile.v1`
- [x] `access.list-asset-owner-profiles.v1`

이름 중복·실제 소유자·비활성 상태를 확인. 이전 명의가 남은 자산의 표시 보존.

검증 근거 · member-rename, asset-owner-profile

### 05. 명령·조회 공통

- [x] `executeHouseholdCommand`
- [x] `executeHouseholdQuery`

기존 소속 확인을 묶고 영수증 재생 시 요청 해시와 권한을 확인. 외부 조회 한도와 요청 세대를 유지.

검증 근거 · command-membership, external-query-quota

### 06. 홈 카드와 지역화폐

- [x] `home.update-summary-preferences.v1`
- [x] `home.select-local-currency.v1`

기본 카드와 선택 잔액을 구분. 실제 잔액 저장 때만 초기 선택을 판정. 구형 잔액과 현재 유형이 이미 다르면 추가 읽기 없이 자동 선택을 보류.

검증 근거 · home-preference, local-currency

### 07. 지출·수입·퀵에딧

- [x] `ledger.record-manual-transaction.v1`
- [x] `ledger.update-transaction.v1`
- [x] `ledger.delete-transaction.v1`
- [x] `ledger.change-transaction-category.v1`
- [x] `ledger.get-transaction.v1`

거래 ID로 조회. 수정·삭제와 규칙 반영은 버전, 소속, 저장 영수증, 이벤트를 함께 확정.

검증 근거 · finance-command-adapters, ledger

### 08. 품목 분리와 복원

- [x] `ledger.split-transaction.v1`
- [x] `ledger.restore-item-split.v1`

원본·파생 ID와 승인 지문을 묶어 대조. 복원 전에 취소 및 변환 버전을 다시 확인.

검증 근거 · transformation-lineage, finance-commands

### 09. 월별 분할과 재설정

- [x] `ledger.record-manual-monthly-split.v1`
- [x] `ledger.split-existing-transaction-monthly.v1`
- [x] `ledger.cancel-monthly-split.v1`
- [x] `ledger.reconfigure-monthly-split.v1`

지정 그룹과 그 원본을 묶어 확인하고 마지막 달 잔액, 기존 월 기록, 재처리 영수증을 확인.

검증 근거 · monthly-split, finance-bounded

### 10. 거래 병합과 원복

- [x] `ledger.merge-transactions.v1`
- [x] `ledger.unmerge-transaction.v1`

직접 참조와 배열 검색을 묶음 처리. 한 거래가 두 묶음에 걸쳐도 한 번만 반영. 구형 지문 포함.

검증 근거 · mergeLineage, finance-command-adapters

### 11. 카테고리·예산·순서

- [x] `category.create.v1`
- [x] `category.update.v1`
- [x] `category.set-budget.v1`
- [x] `category.reorder.v1`
- [x] `category.set-default.v1`

같은 문서에서 구형 별칭까지 해석. 일반 변경은 보관 이력을 읽지 않음. 저장 직전 버전 재검사.

검증 근거 · category-capture-projection-invalidation

### 12. 카테고리 보관

- [x] `category.archive.v1`

대상·대체 카테고리와 진행 이력을 검증하고 가맹점 및 정기지출 재연결. 완료 재실행 보호.

검증 근거 · categoryCatalog, payment-configuration-atomic

### 13. 정기지출 설정

- [x] `recurring.create-plan.v1`
- [x] `recurring.update-plan.v1`
- [x] `recurring.delete-plan.v1`

해당 계획과 구형 문서, 명령 결과를 함께 조회. 최초 작성자와 삭제 표시, 버전을 유지.

검증 근거 · recurring-plan-management

### 14. 정기지출 실행

- [x] `recurringDaily`

신구 계획을 ID순 병합 후 현재 페이지의 구형 계획만 일괄 대조. 삭제된 계획과 가구는 제외. 빈 페이지 커서 유지.

검증 근거 · recurring-creator-runtime, recurring-plan-management

### 15. 가맹점 규칙

- [x] `payment-configuration.create-merchant-rule.v1`
- [x] `payment-configuration.update-merchant-rule.v1`
- [x] `payment-configuration.delete-merchant-rule.v1`
- [x] `payment-configuration.reorder-merchant-rules.v1`

중복 키와 우선순위를 같은 저장 단위로 확인. 변경된 규칙만 갱신하고 결제 설정 캐시 무효화.

검증 근거 · payment-configuration-atomic

### 16. 결제 수단

- [x] `payment-configuration.register-card.v1`
- [x] `payment-configuration.update-card.v1`
- [x] `payment-configuration.delete-card.v1`
- [x] `payment-configuration.reorder-cards.v1`

단건 편집은 카드와 점유 키를 함께 읽고 순서 변경은 목록 버전까지 확인. 삭제 시 점유 키 해제. 등록 시 영수증과 목록 버전을 일괄 확인.

검증 근거 · payment-configuration-atomic

### 17. 단축어 연결

- [x] `shortcut.issue-credential.v1`
- [x] `shortcut.reissue-credential.v1`
- [x] `shortcut.revoke-credential.v1`
- [x] `shortcut.get-credential-status.v1`

발급 영수증과 사용자별 키 포인터를 묶어 조회. 교체·폐기된 키와 탈퇴한 회원 차단.

검증 근거 · shortcut-ingress, shortcut-credential

### 18. iPhone 수신

- [x] `addExpenseFromMessage`

분·일 한도를 한 번에 조회. 소속 확인과 중복 방지, 실패 응답 유지.

검증 근거 · shortcut-ingress-read-budget, shortcut-ingestion

### 19. Android 수신

- [x] `submitAndroidRawNotification`
- [x] `submitCaptureEnvelope`

같은 관측 ID의 전송과 재시도를 구분. 기기 세션 경계 및 서버의 파싱·중복 확인 유지.

검증 근거 · capture-delivery, payment-capture

### 20. 승인·취소·환산

- [x] 승인·취소·환산 관련 내부 처리

원 승인액과 외화 원액 조건 유지. 연결된 분리·병합 거래를 단계별로 탐색하고 가구가 다른 원본 차단.

검증 근거 · capture-ledger-cancellation-safety

### 21. 진단 원문

- [x] `submitNotificationDiagnostic`

동일 원문으로 생성이 확인된 일반 알림·문자의 진단 재전송 생략. 카톡·잘림·거절·실패·미인식은 보존.

검증 근거 · CaptureDeliveryQueueTest, notification-diagnostic

### 22. 기기와 푸시 등록

- [x] `notifications.register-endpoint.v1`
- [x] `notifications.remove-endpoint.v1`

등록 ID, 갱신·로그아웃 해제, 회원 상태 및 다른 계정 전환 확인.

검증 근거 · FidLogoutDetachment, pwaFidEndpointLifecycle

### 23. 알림 요청과 전송

- [x] `ledger.request-notification.v1`
- [x] `consumeNotificationOutbox`

회원·수신 환경 일괄 확인. 알림 대상 선별 시 탈퇴 시각, 전송 직전 회원 상태와 설정, 완료 직전 알림과 이벤트 연결 ID를 대조. 알림 의도와 단말별 전송 기록을 분리하고 재처리 시 중복 발송 방지.

검증 근거 · notification-outbox-production-flow

### 24. 미완료 전송 복구

- [x] `reconcileNotificationDeliveries`

복구할 마지막 기기 뒤에 같은 알림의 전체 기기 상태 확인. 최근 시도 중인 단말을 존중하고 발송 재시도와 분리. 구형 알림은 누락된 가구의 원 이벤트만 일괄 대조. 복구 후보는 식별자와 시각만 가져오고 최종 상태는 트랜잭션에서 재확인.

검증 근거 · notification-outbox-production-flow

### 25. 자산·보유 종목

- [x] `portfolio.create-asset.v1`
- [x] `portfolio.update-asset.v1`
- [x] `portfolio.reorder-assets.v1`
- [x] `portfolio.delete-asset.v1`
- [x] `portfolio.add-position.v1`
- [x] `portfolio.update-position.v1`
- [x] `portfolio.delete-position.v1`

등록 순서 명시 시 대상 문서 확인. 생략 시 정렬을 위해 전체 확인. 변하지 않은 객체 직렬화 생략.

검증 근거 · portfolio-runtime-store

### 26. 시세와 환율

- [x] `portfolio.refresh-market-values.v1`
- [x] `portfolio.get-instrument-quote.v1`

실물금 단독 시 종목 조회 생략. 사전 조회에서 명의 제외, 저장 시 재확인. 계좌별로 보유량을 모아 합산.

검증 근거 · portfolio-market-refresh-concurrency

### 27. 공급자 장애와 한도

- [x] 공급자 장애와 한도 관련 내부 처리

상태와 최근 정상값 참조 동시 조회. 오류가 나면 참조 가격만 읽음. 버전 충돌·환율 기준일·재시도 제한 유지.

검증 근거 · provider-health, external-query-quota

### 28. 적금·대출 정기 처리

- [x] `assetAutomationDaily`

월별 처리 순서·실행 잠금과 잔액 증거 유지. 가구 삭제 중 정지, 복원 후 누락분 확인.

검증 근거 · asset-automation, scheduled-runtime

### 29. 일별 평가

- [x] `assetValuationDaily`

직전 자료 1건 조회와 병렬 처리. 평가 누락·중복 실행·복구 흔적을 확인.

검증 근거 · asset-snapshot, asset-valuation

### 30. 종목 목록과 검색

- [x] `instrumentCatalogDaily`
- [x] `portfolio.search-instruments.v1`

Storage 최신 메타데이터 1회. 최근 발행일 기준 조회로 보존 대상 선별. 세대·해시·크기·권한 오류 검증.

검증 근거 · instrument-catalog-retention, instrument-catalog-storage

### 31. 배당 조회

- [x] `portfolio.get-dividend-projection.v1`
- [x] `portfolio.get-dividend-projections.v1`

부모 자산 중복 제거 후 활성 상태와 삭제 시각만 일괄 확인. 마지막 페이지 추가 조회 제한. 이관 증거 필터 및 연간 집계 필드만 전송.

검증 근거 · dividend-active-asset, migrated-position-history

### 32. 배당 수집과 정정

- [x] `dividendHourly`

재확인 페이지 재사용. 공급자 기록은 최초 생성만 인정하고 다른 오류 전파. 같은 실행 페이지에서 저장된 동일 공시·종목의 관측만 공유하고 각 가구의 배당을 개별 판정. 정정·취소 시 버전과 지급 근거 확인.

검증 근거 · dividend-existing-event-recheck, dividend-schedule

### 33. 관리자와 성능 로그

- [x] `executeAdminAccess`
- [x] `get-dashboard`
- [x] `get-dashboard-overview`
- [x] `get-function-latency`

가구별 회원 요청을 두 병렬 조회로 통합. 상위 경로를 대조하고 유효한 Android 기기만 집계. 성능 조회 진행 중 요청 공유. 미해결 장애의 실행 문서는 중복을 제거해 상태만 한 번에 대조.

검증 근거 · admin-dashboard-read-concurrency, adminCreationCopy

### 34. 가구 관리와 복구

- [x] `list-households`
- [x] `create-household`
- [x] `get-legacy-share-key`
- [x] `delete-household`
- [x] `restore-household`

관리 권한, 구형 키 접근, 논리 삭제 시각, 복구 절차를 보존. 최초 생성 후 중복 조회 확인.

검증 근거 · firebase-admin-access, household-lifecycle

### 35. 회원 관리

- [x] `list-household-members`
- [x] `remove-household-member`
- [x] `restore-household-member`

계정 연결과 회원 상태 동시 갱신. 목록에서 사용하는 필드만 전송. 연결된 계정의 점유 기록을 일괄 확인. 제거·복구 뒤 이전 세대의 명령을 차단.

검증 근거 · member-removal-restoration

### 36. 삭제 자산 관리

- [x] `list-deleted-assets`
- [x] `restore-deleted-asset`

삭제 대상의 소속·버전과 복구 기록을 확인하고 목록에 필요한 필드만 전송. 보유 내역 및 평가 데이터 보존. 복원 시 중복 자동화 계획은 두 건까지만 확인하고 충돌로 중단.

검증 근거 · admin-access, portfolio-runtime-store

### 37. 영구 정리와 알림 소유권

- [x] 영구 정리와 알림 소유권 관련 내부 처리

계정 점유 기록 및 페이지별 소유 근거를 일괄 조회. 구형 알림은 원 이벤트를 우선하고 없으면 알림 의도로 가구를 확인. 근거가 없으면 중단. 다른 가구 보호 및 중단 지점 유지. 문서 ID는 서버에서 정렬된 순서를 그대로 사용하고 다음 한 건까지 필요한 만큼만 조회. 소유자가 빠진 성공 영수증이 있을 때만 가구를 조회하고 같은 거래는 한 페이지에서 한 번만 대조. 소유 확인에 원문과 금액은 불필요하므로 식별자와 처리 결과 종류만 요청. 하위 문서는 경로만 탐색.

검증 근거 · household-purge, notification-outbox-production-flow

### 38. 비용 감시

- [x] `billingCostRefresh`

결제 비용 조회 범위와 실패 시 최근 정상 상태 유지. 저장된 요약과 관리자 요청 경로 구분.

검증 근거 · billing-cost, admin-access

### 39. 예약 실행과 장애 감시

- [x] `scheduledJobMonitor`

실행·요약과 오래된 미해결 실행을 묶어 조회. 최근 48시간과 그 이전의 미해결 건 모두 감시에 필요한 필드만 전송. 복구 완료는 기존 열린 장애만 조회. 임대와 최신 성공 확인 유지. 상태 전환·요약·장애 생성은 한 트랜잭션에 저장하고 재시도 시 최초 결과만 반환. 이미 복구한 장애는 다시 열지 않음. 같은 감시 ID의 동시 저장은 최초 확정 결과를 반환.

검증 근거 · scheduled-job-incident-recovery, scheduled-job-status

### 40. 구형 자료 이관

- [x] 구형 자료 이관 관련 내부 처리

원본·대상을 한 번에 읽어 각각의 해시 및 진행 지점 확인. 초기 조사에서 카테고리 설정은 존재 여부만, 홈 설정은 사용 대상만 조회. 주식·코인의 중복 대상은 400개 경로씩 묶어 존재 여부만 확인하고, 원본 순서대로 충돌·오류를 판정. 영수증만 있고 진행되지 않은 페이지는 충돌로 중단. 정상 재개 보존.

검증 근거 · runtime-migration-page-receipt, firebase-runtime-migration

### 41. 웹 초기화와 첫 화면

- [x] 웹 초기화와 첫 화면 관련 내부 처리

모바일 초기 서버 읽기와 실시간 전환 순서, 인증 교체 시 이전 요청 격리, 설정 구독 공유 확인.

검증 근거 · authBootstrap, homeStartupReadDiagnostics

### 42. 월 원장과 연간 합계

- [x] 월 원장과 연간 합계 관련 내부 처리

같은 해 월 이동 시 연간 구독 유지. 같은 가구의 지출·수입 탭 간 진행 중인 인접 월 읽기 공유.

검증 근거 · homeReadModelComposition

### 43. 검색·통계·설정

- [x] 검색·통계·설정 관련 내부 처리

검색 자료 공유, 지출 유형이 없는 구형 거래와 수입 구분, 전체 페이지가 도착한 뒤 통계 표시. 단축어 복귀 시 새 수신 확인 유지.

검증 근거 · ledgerSearchVisibility, expenseStatisticsCache, ShortcutSettings

### 44. 자산 화면과 통계

- [x] 자산 화면과 통계 관련 내부 처리

정상 구독 유지. 목록 재시도 시 전체 이력·주식·배당 스냅샷·이벤트 재조회 생략. 실패 구독은 복구.

검증 근거 · assetStatsSessionRead, assetOwnerPageLifecycle

### 45. 기기 인증·캐시·수신

- [x] 기기 인증·캐시·수신 관련 내부 처리

Android WebView와 PWA 세션 경계, 빠른 수정의 최신 카테고리, 수신 대기열, 기기 토큰 해제와 종목 캐시 무결성 확인.

검증 근거 · SessionMirror, QuickEdit, pwaWorkerNotification

### 46. Firestore·Storage 권한

- [x] Firestore·Storage 권한 관련 내부 처리

본인·활성 가구·관리자 읽기 경계와 클라이언트 쓰기 거절 확인. 공개 종목 목록 외 Storage 접근 거절.

검증 근거 · test:firestore-rules, test:storage-rules

### 47. 색인과 만료 정책

- [x] 색인과 만료 정책 관련 내부 처리

필터·정렬 조합과 컬렉션 그룹 색인을 대조. 진단 및 큰 값의 색인 제외, 만료 정책과 영수증 재생 기간 유지.

검증 근거 · firestore-ttl, indexes

### 48. 배포와 운영 확인

- [x] 배포와 운영 확인 관련 내부 처리

세 코드베이스의 진입점, 배포 해시, 버전 표식과 기본 응답 검증. 원격 검사와 사용자 기기 검증을 구별.

검증 근거 · deployment-provenance-runtime, delivery-assurance

## 저장소 대조표

- [Firestore 규칙](../../firestore.rules)의 match 37곳과 [Storage 규칙](../../storage.rules)의 종목 목록 및 기본 차단 범위를 확인했습니다.
- [색인 정의](../../firestore.indexes.json)의 복합 색인 23개는 `captureRecords`, `asset_history`, `categories`, `expenses`, `assetAutomationPlans`, `positions`, `positionHistory`, `stock_holdings`, `crypto_holdings`, `notificationDeliveries`, `shortcutNotificationInboxes`, `ledgerTransactions`에 있습니다.
- 필드 설정 38개 중 만료 정책 17개의 대상은 `externalQueryQuotas`, `shortcutIngressCounters`, `shortcutHttpReceipts`, `receipts`, `recurringCommandReceipts`, `captureSubmissionReceipts`, `instrumentCatalogReceipts`, `notificationEndpoints`, `notificationInboxes`, `notificationIntents`, `notificationDeliveries`, `shortcutNotificationInboxes`, `outboxEvents`, `scheduledJobRuns`, `scheduledJobResults`, `scheduledJobMonitorReceipts`, `scheduledJobIncidents`입니다.
- 나머지 필드별 색인 설정은 `notification_debug_logs`, `householdMembershipViews`, `receipts`, `positions`, `recurringPlans`, `positionHistory`, `shortcutCredentials`, `categoryCatalog`, `assetSnapshots`, `dividend_snapshots`에 있습니다.

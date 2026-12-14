# 대형 파일 책임 분리 검토

기준 커밋은 `c76c3284`입니다. Git 추적 파일 중 TS·JS 계열, Kotlin, CSS, Python, Rules, PowerShell, 셸 파일의 빈 줄과 주석을 포함한 물리적 줄 수를 집계했습니다. 테스트·픽스처·검증 경로와 `.spec.`·`.test.` 파일은 제품 코드와 따로 집계했습니다. 500줄은 검토 순서를 정하는 기준입니다.

서로 독립적으로 바뀌는 규칙, 외부 입출력, 화면 조작을 분리했습니다. 같은 권한·세션 확인과 저장 결과를 공유하는 처리는 한 곳에서 순서를 결정합니다. [기존 구조 계획](refactoring-plan-2026-12-13.md)의 배포 단위와 공개 호출 방식은 유지했습니다.

| 실행 코드 | 조사 파일 수 | 500줄 이상 전 → 후 | 750줄 이상 전 → 후 | 1,000줄 이상 전 → 후 |
|---|---:|---:|---:|---:|
| 웹 | 257 | 12 → 7 | 5 → 1 | 3 → 0 |
| 서버 | 474 | 20 → 15 | 1 → 0 | 0 → 0 |
| Android | 75 | 1 → 1 | 0 → 0 | 0 → 0 |

## 분리한 11개 파일

줄 수는 원래 파일의 변화입니다. 옮긴 코드와 기존 가구 조회 모델을 합치면 변경 대상 실행 코드는 웹 6,176 → 6,067줄, 서버 3,230 → 3,093줄입니다.

| 원래 파일 | 전 → 후 | 분리한 책임과 유지한 경계 |
|---|---:|---|
| [assetService.ts](../../web/src/lib/assetService.ts) | 1,443 → 386 | [문서 변환·구독·버전 판정·수정 충돌·저장 응답·보유 종목](../../web/src/lib/assets/)을 분리했습니다. 같은 자산의 명령은 계속 순서대로 저장하며 세션 변경 후 도착한 응답을 버립니다. |
| [HouseholdContext.tsx](../../web/src/contexts/HouseholdContext.tsx) | 1,131 → 768 | [인증 감지·권한 복구·PWA 등록·가구원 관리](../../web/src/contexts/household/)를 분리하고 가구 생성과 가입의 상태 전환을 통합했습니다. 세션 교체, 읽기 전용 전환과 쓰기 재허용은 한 곳에서 관리합니다. |
| [AdminOperationsOverview.tsx](../../web/src/components/admin/AdminOperationsOverview.tsx) | 1,028 → 377 | 접속·비용·처리 시간 패널을 분리했습니다. 업무별 표시 이름과 정렬 순서를 한 목록에서 결정합니다. |
| [expenseService.ts](../../web/src/lib/expenseService.ts) | 967 → 391 | 조회·구독, 검색 결과 관리, 검색어 판정을 분리했습니다. 쓰기와 실패 복구는 같은 명령 경로에 둡니다. |
| [winter.css](../../web/src/components/winter.css) | 839 → 5 | 화면 공통, 통계, 달력, 모달, 효과 규칙을 기존 순서로 합칩니다. 빌드 결과에 브라우저가 별도로 가져올 CSS import가 남지 않는지 확인했습니다. |
| [CardSettings.tsx](../../web/src/components/settings/CardSettings.tsx) | 695 → 479 | 목록 구독과 드래그 순서 저장을 등록·편집 폼에서 분리했습니다. 마지막 이동 직후 놓으면 이전 순서를 전송하던 경우를 재현해 고쳤습니다. |
| [firebaseCaptureLedgerPersistence.ts](../../functions/src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence.ts) | 840 → 101 | 식별자 생성과 승인·취소 처리를 분리했습니다. 권한 검증과 중복 판정, 원장·완료 기록은 한 트랜잭션입니다. |
| [ledgerHouseholdCommandHandlers.ts](../../functions/src/bootstrap/commands/ledgerHouseholdCommandHandlers.ts) | 730 → 215 | 공통 입력 검증과 항목 분할·월별 분할·병합 명령을 분리했습니다. 명령 등록 순서와 재요청 처리 방식을 유지합니다. |
| [cardProviderParsers.ts](../../functions/src/contexts/payment-capture/android-payment-ingestion/domain/parsers/cardProviderParsers.ts) | 581 → 36 | KB·NH·페이북·삼성·롯데의 정규식과 해석을 각 파서에 모았습니다. 앱 식별자와 판정 순서는 한 곳에서 확인할 수 있습니다. |
| [firebaseScheduledJobStores.ts](../../functions/src/adapters/firebase/operations/firebaseScheduledJobStores.ts) | 566 → 286 | 실행 결과 기록과 누락·지연 감시를 분리했습니다. 실행권 검사와 완료·장애 해제 처리는 같은 트랜잭션에서 수행합니다. |
| [firebaseInstrumentCatalog.ts](../../functions/src/adapters/firebase/portfolio/firebaseInstrumentCatalog.ts) | 513 → 303 | [외부 종목 목록 수집·해석](../../functions/src/adapters/http/instrumentCatalogSources.ts)을 저장소의 버전 관리·보존 정책과 분리했습니다. |

## 유지한 파일과 재검토 조건

| 대상 | 판단 |
|---|---|
| ExpenseEditModal, AssetAddModal, StockHoldingList | 편집 초안, 유효성 검사, 제출 실패 후 복구가 같은 입력 상태를 공유합니다. 지출과 빠른 수정이 함께 쓰는 UI는 기존 공통 경로를 유지합니다. 별도 폼에서도 같은 저장 규칙을 요구하면 그 규칙부터 공유합니다. |
| assets/stats/page, admin/page, LedgerPage | 화면 진입·이탈과 구독 갱신의 순서를 소유합니다. 자산 이력 기간 계산이 다른 화면에 필요해지면 계산 함수를 우선 옮깁니다. |
| QuickEditActivity | 알림 큐·전송과 별개로 편집창의 Android 생명주기와 입력을 연결합니다. 태그 표시가 독립적으로 바뀔 때 표시 부분만 분리합니다. |
| householdPurgeProcessApplication, assetLifecycleApplication, deliveryAssuranceApplication | 삭제·복구·전송의 재개 지점과 종료 판정이 연결됩니다. 재시도 경계를 나누면 이미 끝난 작업을 중복 처리할 위험이 있습니다. |
| firebaseRuntimeMigrationPersistence, financeRuntimeMigrationCollector, paymentConfigurationRuntimeMigrationCollector | 이관 계획과 재개 검증, 기존 데이터 형식별 변환이 이미 나뉘어 있습니다. 새 형식 추가 시 변환만 분리합니다. |
| firebasePaymentConfigurationAtomicStore, paymentConfigurationRuntimeApplication, firebaseTransformationLineageStore, transformationLineageService | 충돌 확인과 버전·원본 관계 보존이 핵심입니다. 수정·복원 시 읽기와 쓰기의 순서를 함께 확인할 수 있게 유지합니다. |
| firebaseDividendEventRuntimeRepository, firebaseAssetAutomationRuntimeStore | 배당 공시 전이와 연간 합계, 자동 처리 대상과 진행 기록이 각각 연결됩니다. 독립적인 조회 정책이 늘어날 때 읽기부터 분리합니다. |
| firebasePortfolioMarketData, firebaseAdminDashboardReader, accessHouseholdCommandHandlers | 공급자별 시세 해석, 관리자 집계, 가구 접근 명령이 다음 후보입니다. 공통 시간 제한과 대체 시세 선택, 읽기 비용, 권한 적용을 유지하는 조건으로 개별 변경 때 분리합니다. |

## 테스트 분리와 검증

- [자산 동기화](../../web/src/__tests__/features/portfolioAssetStartupSync.contract.test.ts)는 초기 구독·편집 충돌·저장 순서·확정 응답으로 나눴습니다. 1,463줄에서 기존 파일은 400줄, 공통 자료를 포함한 전체는 1,507줄입니다. 기존 39개 사례의 제목과 검증 본문을 대조했습니다.
- [금융 통합 검사](../../functions/test/integration/firebase/firebase-finance-command-adapters.integration.test.ts)는 에뮬레이터 초기화와 26개 사례의 등록을 유지하고 검증 본문을 기능별로 옮겼습니다. 기존 파일은 1,610 → 125줄, 공통 자료 포함 전체는 1,718줄입니다.
- 1,000줄을 넘는 MainActivityInstrumentationTest, portfolio-runtime-store, shortcut-http-inbound는 기기 생명주기와 공용 저장소·HTTP 계약별 환경 설정을 공유합니다. 이번에는 기존 실행 경로를 유지했습니다.
- [카드 순서 회귀 검사](../../web/src/__tests__/features/registeredCardOrder.contract.test.tsx)는 이동과 놓기를 한 번에 발생시켜 화면 순서, 전송 순서, 전송 횟수와 버전을 확인합니다. [가구원 조회 검사](../../web/src/__tests__/features/homeServerFirstRead.contract.test.ts)는 늦게 도착한 이름과 누락된 본인을 다룹니다.
- 인증과 가구 조회 경로를 분리한 뒤에도 해당 파일 수정 시 Android 에뮬레이터 검사가 실행되도록 [CI 범위](../../tools/ci/android-instrumentation-scope.mjs)에 반영했습니다.

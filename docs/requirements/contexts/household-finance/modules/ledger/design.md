# 거래 원장 모듈 상세 설계

외화 자동 수집은 원화 `amountInWon`과 선택 `foreignPayment` 증거를 서버에 함께 저장한다. 일반 수정은 서버에서 증거를 보존하며 클라이언트 명령으로 증거를 바꾸지 않는다. Web 조회·수정 응답 Mapper는 원화 금액만 화면 모델로 전달하고 개별 내역과 합계도 원화만 표시한다. 엔화 표시 전용 컴포넌트·클라이언트 증거 Mapper는 두지 않는다. [환율·실패·변환 계약](../../../../../operations/toss-yen-payment-2026-11-02.md)을 따른다.

> 2026-09-17 실행 경로 정리: Command는 [실제 handler](../../../../../../functions/src/bootstrap/commands/ledgerHouseholdCommandHandlers.ts)가 조립하는 Basic Ledger·Item Split·Monthly Split Lifecycle·Transformation Lineage Service가 담당합니다. 검색은 [Web 원장 서비스](../../../../../../web/src/lib/expenseService.ts)의 bounded snapshot과 페이지/요약 계산을 사용합니다. 이 실행 경로와 중복되던 미사용 Service·검색 Query는 제거했습니다. 정기 거래의 원장 posting 계약은 [Ledger 공개 계약](../../../../../../functions/src/contexts/household-finance/ledger/public.ts)이 제공하며 Finance UoW가 commit합니다.

> 상태: Proposed — 테스트 구현 기준  
> 소유 요구사항: [거래 원장 모듈 요구사항](requirements.md)  
> 상위 Context: [Household Finance](../../requirements.md)  
> 공통 상세 설계 규약: [모듈 상세 설계 규약](../../../../governance/module-design-standard.md)  
> 목표 아키텍처: [목표 Clean Architecture 설계](../../../../../architecture/target-clean-architecture.md)

## 1. 설계 목적과 추적성

LED-001의 관리자 접근은 [브랜드 생략 계약](../../../../../operations/admin-startup-display-2026-10-15.md)을 따릅니다. 기존 관리자 조회 선택과 /admin 경로를 표시용으로만 읽어 최초 HTML부터 그림·가구명·부제·점을 숨기고 3초 대기를 생략합니다. 인증·전체 홈 준비·실패 경계와 일반 사용자 시작 화면은 유지합니다.

이 설계는 `LED-001~012`, `SPL-001~006`, `MRG-001~002`, `SEA-001~006`를 하나의 Canonical Ledger Writer와 테스트 가능한 공개 계약으로 옮깁니다. 정책의 단일 원본은 [요구사항](requirements.md#5-요구사항)과 Accepted [DEC-001](../../../../governance/decisions.md#dec-001)·[DEC-010](../../../../governance/decisions.md#dec-010)·[DEC-056](../../../../governance/decisions.md#dec-056)·[DEC-057](../../../../governance/decisions.md#dec-057)·[DEC-059](../../../../governance/decisions.md#dec-059)·[DEC-065](../../../../governance/decisions.md#dec-065)입니다. 태그 입력·저장, 변환 보존, 검색의 설계는 각각 `LED-011`, `LED-012`, `SEA-006`에 연결하며 Canonical 테스트 ID의 소유권은 요구사항 문서에 둡니다.

핵심 목표는 다음과 같습니다.

- Web·Android·Functions가 `expenses`를 직접 쓰지 않고 목적별 Ledger Input Port를 사용합니다.
- 거래, fingerprint claim, receipt, Outbox의 원자성 경계를 명시합니다.
- item split, monthly split, merge, unmerge, cancel의 전체 성공·전체 실패를 보장합니다.
- 구조 변경 전후에도 source·origin·creator·카드 증거와 capture dedup lineage를 불변으로 보존합니다.
- 조회 실패를 빈 목록이나 0원으로 축약하지 않습니다.
- Payment Capture는 fingerprint 의미를 소유하고 Ledger는 전달받은 claim의 유일성을 강제합니다.
- Budget·Notifications·Reporting은 Ledger Event를 소비하며 Canonical 원장을 수정하지 않습니다.

관련 설계 근거는 [데이터 소유권](../../../../cross-cutting/data-ownership.md), [수동 거래·결제·취소 흐름](../../../../system/flows.md), [보안 경계](../../../../cross-cutting/security-privacy.md), [테스트 전략](../../../../governance/test-strategy.md)을 따릅니다.

태그의 거래 내 저장·입력 한도·변환 보존·기존 검색 확장은 [DEC-075](../../../../governance/decisions.md#dec-075)를 따릅니다.

2026-09-23의 Android 네이티브 QuickEdit 확장은 같은 태그 정책과 일반 Ledger Update·Split 계약을 소비합니다. 입력 화면·snapshot·Intent·암호화 표시 FIFO·command outbox의 필드 전달은 [Android Host QE-013 상세 설계](../../../../supporting-platform/modules/android-host/design.md#34-quickedit-태그-계약--qe-013)가 소유합니다. 태그를 변경하지 않은 QuickEdit은 Update patch와 Split baseDraft에서 tags를 생략해 기존값을 유지하며, 명시한 빈 배열만 전체 제거로 처리합니다.

## 2. 모듈 경계와 책임

### 2.1 소유 책임

| 책임 | 설명 |
|---|---|
| Canonical Transaction | 지출·수입의 본문, 회계일·현지 시각, 금액, 표시 정보, categoryId, 지출의 optional tags, 업무 source, originChannel, creatorMemberId |
| Group operation | item split, monthly split/reconfigure/cancel, merge/unmerge의 원자 계획과 실행 |
| Capture lineage·claim | Payment Capture가 계산해 전달한 fingerprint를 immutable lineage에 원자 연결하고 split·merge 뒤에도 dedup을 유지 |
| Ledger Query | 기간·유형 목록, 날짜·월·연·카테고리 합계, 검색, 취소 후보의 원장 사실 |
| Explicit notification request | 지출의 요청 시각·요청자 기록과 `HouseholdNotificationRequested.v1` 생산 |
| Ledger purge participant | Finance Context purge Workflow에 Ledger 소유 page 삭제 계획 제공 |

### 2.2 소유하지 않는 책임

- category 활성·기본값·삭제 정책은 [Category/Budget](../categories-budget/requirements.md)이 소유합니다.
- 카드·가맹점 mapping과 fingerprint 정규화 의미는 Payment Capture가 소유합니다.
- 취소의 금액·정규 가맹점·카드 완전 일치와 후보 유일성 판정은 Payment Capture의 `CancellationMatchPolicy`가 소유합니다.
- recurring 일정·대상 월·checkpoint는 [Recurring](../recurring-transactions/requirements.md)이 소유합니다.
- 자동 알림과 명시적 가구원 알림의 수신자 정책은 Notifications가 소유합니다.
- 통계·홈 UI Projection은 Read Side가 소유합니다.

같은 Context의 정기 월 처리만 `ProcessRecurringMonthWorkflow`가 Recurring과 Ledger의 변경 의도를 한 Finance Unit of Work로 commit합니다. Ledger가 Recurring Repository를 import하거나 먼저 commit하지 않습니다.

## 3. 공개 계약

공통 `CommandEnvelope`, `ActorContext`, Result union은 [공통 Application 계약](../../../../governance/module-design-standard.md#3-공통-application-계약)을 참조합니다. 모든 외부 쓰기 DTO는 `contractVersion`을 가지며 transport가 ActorContext를 서버에서 생성합니다.

### 3.1 공개 Input Port

| 이름·종류 | 호출자 | 입력 DTO | 결과 | 권한 | 일관성 | 멱등성 |
|---|---|---|---|---|---|---|
| `RecordManualTransaction` Command v1 | Web | manual expense/income draft | `Success<TransactionRecorded>`, `ValidationError`, `Forbidden`, `Conflict` | `ledger.write` | Transaction·receipt·Outbox 한 UoW | envelope key |
| `RecordCapturedTransaction` Command v1 | Payment Capture | captured draft, fingerprintHash/version, transportKey | `Success<TransactionRecorded>`, `Duplicate(existingId)`, `Conflict`, `Forbidden` | `ledger.capture.record` | fingerprint claim·Transaction·receipt·Outbox 한 UoW | envelope key + fingerprint |
| `RecordRecurringTransaction` Context participant (`RecordRecurringTransactionParticipant`) | `ProcessRecurringMonthWorkflow` | recurring posting intent, deterministic plan/month key | commit 전 `PreparedPosting` 또는 typed validation error | `ledger.recurring.record` | Workflow가 소유한 Finance UoW에 참여 | `planId:YYYY-MM` |
| `Update` Command v1 | Web·QuickEdit | transactionId, patch, expectedVersion | `Success<TransactionView>`, `ValidationError`, `NotFound`, `Conflict`, `Forbidden` | `ledger.write` | Transaction·receipt·Outbox 한 UoW | envelope key + version |
| `Delete` Command v1 | Web | transactionId, expectedVersion | `Success<LogicallyDeleted>`, `NotFound`, `Conflict`, `Forbidden` | `ledger.write` | Transaction의 deleted 전이·receipt·Outbox 한 UoW | envelope key + version |
| `Split` Command v1 | Web·QuickEdit | item/monthly/reconfigure operation | `Success<SplitResult>`, `ValidationError`, `NotFound`, `Conflict`, `Forbidden` | `ledger.write` | 원본·새 그룹·receipt·Outbox 한 UoW | operation key + group versions |
| `Merge` Command v1 | Web | targetId, sourceIds, expectedVersions | `Success<MergedResult { transactionId, transaction.aggregateVersion }>`, `ValidationError`, `NotFound`, `Conflict` | `ledger.write` | 대상·원본 snapshot·receipt·Outbox 한 UoW | operation key + 모든 version |
| `Unmerge` Command v1 | Web | mergedTransactionId, expectedVersion | `Success<UnmergedResult>`, `NeedsConfirmation`, `NotFound`, `Conflict` | `ledger.write` | 합친 거래·복원 집합·receipt·Outbox 한 UoW | operation key + version |
| `CancelCapturedLineage` Command v1 | Payment Capture | cancellationKey, captureLineageId, expectedLineageVersion | `Success<CancelledLineageResult>`, `NotFound`, `Conflict`, `ValidationError` | `ledger.cancel` | 대상 lineage 원본·파생 삭제, 다른 lineage 복원, receipt·Outbox 한 UoW | cancellation key |
| `RequestHouseholdNotification` Command v1 | Web·QuickEdit | transactionId, expectedVersion | `Success<NotificationRequestRecorded>`, `ValidationError`, `NotFound`, `AlreadyProcessed` | `ledger.notify.request` | Transaction metadata·receipt·Outbox 한 UoW | envelope key |
| `FindCancellationCandidates` Query | Payment Capture | date range, amount, optional stored fact filters, cursor | `Success<CancellationCandidatePage>`, `NoData`, `Forbidden`, `RetryableFailure` | `ledger.cancel.read` | 읽기 전용 | 해당 없음 |
| `SearchLedger` Query | Web | transactionType, normalized query, 기간, opaque cursor, `limit≤configuredMax` | `Success<LedgerSearchResult>`, `NoData`, `Forbidden`, `RetryableFailure` | `ledger.read` | 읽기 전용 | 해당 없음 |
| `SubscribeMonthlyLedgerSource` Read Contract | Web | date range | 지출·수입을 함께 포함한 `LedgerReadPage` stream 또는 명시적 오류 상태 | 같은 가구 `ledger.read` | 공개 read schema + Rules | 해당 없음 |
| `GetLedgerSummary` Query | Web·Reporting | 기간, grouping | `Success<LedgerSummary>`, `NoData`, `RetryableFailure` | `ledger.read` | Canonical query 또는 소유 Projection | 해당 없음 |

`RecordRecurringTransaction`은 transport endpoint가 아니며 `public.ts`의 Context Workflow용 제한 계약입니다. 이를 제공하는 Port 이름은 `RecordRecurringTransactionParticipant`입니다. participant는 commit하지 않고 검증 결과와 persistence-neutral 변경 의도만 반환합니다.

현재 실행 경계에서 Update는 `basicLedgerService`, 항목 Split/복원은 `itemSplitRestorationService`, 월 Split은 `monthlySplitLifecycleService`가 담당합니다. `transformationLineageService`는 Merge/Unmerge와 지정 계보 취소 복구만 담당하며, 시험용으로 중복했던 Update/Split 구현은 두지 않습니다. 같은 version의 Update/Split 경합은 실제 Firebase SDK에서 두 저장 순서와 패자 원장·receipt·outbox 무변경을 검증합니다. 현재 기간 조회·검색·합계는 Web 공개 read model과 Reporting 소비자에서 제공하므로 호출자 없는 서버 기간 Query와 basic summary를 제거했습니다. 위의 목표 공개 Query 계약은 유지합니다. 범위·검증은 [계약별 정비 기록](../../../../../verification/contract-simplicity-2026-10-05/finance.md)을 참조합니다.

일반 사용자용 공개 Port에는 deleted 거래의 조회·복구·물리 삭제를 두지 않습니다. 실수 삭제 복구는 감사 사유와 transactionId, expectedVersion을 요구하는 운영자 전용 `RestoreDeletedTransaction`으로 같은 ID를 active로 되돌리고, 영구 정리는 사용자가 대상을 명시해 요청한 뒤 운영자/Agent 전용 `PurgeDeletedTransaction`으로만 수행합니다. 두 작업은 일반 Web capability나 목록 UI에 노출하지 않으며, capture lineage·dedup claim이 연결된 거래는 DEC-041의 재등록 방지 자료까지 포함한 소유 경계 계획 없이는 단일 문서만 지우지 않습니다.

### 3.2 Command DTO

| DTO | 필수 필드 | 서버 규칙 |
|---|---|---|
| `ManualExpenseDraft` | merchant, amountInWon, categoryId, accountingDate; optional memo, tags | merchant trim 후 비어 있지 않고 amount는 양의 정수; localTime은 Clock, card 표시는 manual; tags는 3.2.1의 입력 정책 적용 |
| `ManualIncomeDraft` | itemName, amountInWon, accountingDate | itemName 필수; Domain Mapper가 merchant=수입, category=etc, memo=itemName으로 정규화 |
| `CapturedTransactionDraft` | amount, merchant, categoryId, occurred local date/time/zone, source evidence, originChannel, optional card display, optional localCurrencyType | creatorMemberId·source capability·originChannel·지역화폐 type은 호출자 임의 payload가 아니라 검증된 Capture 결과에서 받음; non-local에는 type 금지 |
| `RecurringPostingIntent` | planId, targetMonth, merchant, amount, categoryId, effectiveDate, memo, creatorMemberId | source는 recurring, originChannel은 scheduler로 고정하며 일반 외부 Command에서 선택 불가 |
| `TransactionPatch` | 변경 필드 집합 | amount, memo, tags, categoryId, merchant, accountingDate만 허용; tags 생략은 보존, 명시한 빈 배열은 제거; server fields와 capture claim 변경 금지 |
| `SplitOperation` | kind와 kind별 payload | `items`, `monthly-existing`, `monthly-new-manual`, `reconfigure-monthly`, `collapse-monthly`의 discriminated union. QuickEdit item split은 현재 form base draft·items·expectedVersion을 한 payload로 전달 |
| `MergePayload` | targetId, 중복 없는 sourceIds, version map | 같은 household·expense 유형만 허용 |

`monthly-new-manual`은 수동 입력 draft 전체를 받아 `SPL-006`의 memo, manual card metadata, creatorMemberId를 보존합니다. 기존 거래의 split·merge 입력은 일반 DTO가 provenance를 다시 보내게 하지 않고 서버가 읽은 `TransactionOriginSnapshot`과 `CaptureLineageRef`를 사용합니다. 임시 원본을 먼저 commit했다가 삭제하지 않고 한 Split UoW에서 바로 그룹을 만듭니다.

QuickEdit `items` operation은 DEC-055에 따라 분할을 누른 시점의 merchant, amountInWon, categoryId, memo를 `baseDraft`로 받고 item별 허용 표시값과 expectedVersion을 함께 받습니다. 서버는 baseDraft에 없는 카드·source·originChannel·creatorMemberId·capture lineage를 원본에서 읽어 보존합니다. 선행 Update 없이 한 Split UoW로 처리하며, 원본 version 불일치에서는 `Conflict(VERSION_MISMATCH)`와 현재 version·lifecycle state를 반환하고 write하지 않습니다. `superseded`·`deleted` 원본은 새 expectedVersion으로도 일반 Update·Split하지 못합니다.

#### 3.2.1 태그 값과 호환 계약 — LED-011

지출의 태그는 별도 Tag Aggregate나 memo 인코딩을 만들지 않고 거래에 `tags?: string[]`로 둡니다. 등록·수정 UI는 지출에만 제공하며 기존 memo 문자열은 그대로 유지합니다. `2026부산여행`이 적힌 과거 memo를 자동 태그로 전환하거나 `#`를 붙여 재저장하지 않습니다.

| 경계 | 계약 |
|---|---|
| 신규 draft의 tags 생략 | 태그 없는 신규 지출로 처리합니다. 서버 신규 지출 결과와 문서는 `tags: []`를 가질 수 있습니다. |
| 기존 patch·baseDraft의 tags 생략 | 현재 거래 또는 분할 원본의 태그를 보존합니다. JSON에 없는 필드를 빈 배열로 채워 보내지 않습니다. |
| 명시한 `tags: []` | 해당 draft·patch의 태그를 모두 제거합니다. 태그 하나 제거는 남길 배열 전체를 보냅니다. |
| 입력 형식 | `null`, 배열 아닌 값, 문자열 아닌 원소가 하나라도 있는 배열은 `TAGS_INVALID`입니다. 쉼표 문자열을 서버에서 배열로 나누지 않습니다. |
| 입력 정규화 | 각 문자열을 `trim → 선두의 연속 # 제거 → trim`한 뒤 빈 문자열을 버리고, 정규화된 문자열의 정확한 동등성으로 중복을 제거합니다. 최초 등장 순서를 유지하며 대소문자·내부 공백·Unicode 표기는 바꾸지 않습니다. |
| 입력 한도 | 정규화 뒤 태그별 Unicode code point 수가 30 이하여야 하고, 중복 제거 뒤 최대 10개입니다. UTF-16 code unit 수나 grapheme 수가 아닙니다. 길이 초과는 `TAG_TOO_LONG`, 개수 초과는 `TOO_MANY_TAGS`이며 잘라 저장하지 않습니다. |
| 기존 저장값 읽기 | 생략은 태그 없음으로 읽습니다. 서버 읽기 Mapper의 `readExpenseTags`는 저장된 문자열 원소를 정규화하되 새 입력의 10개·30자 제한을 적용하지 않습니다. 한도 초과 기존 값 때문에 전체 배열을 `[]`로 바꾸거나 태그와 무관한 수정에서 지우지 않습니다. |

새 입력 검증은 [태그 Domain 정책](../../../../../../functions/src/contexts/household-finance/ledger/domain/policies/expenseTags.ts)의 `validateExpenseTags`, 기존 값 복원은 같은 모듈의 `readExpenseTags`가 담당합니다. 형식이 잘못된 기존 배열의 서버 읽기에서는 문자열 원소만 보존하며, 새 쓰기 요청에는 같은 관대한 읽기 규칙으로 검증을 우회하지 않습니다. 생략한 patch는 기존 값 전체를 유지하고 명시한 새 배열에만 입력 한도를 적용합니다.

현재 [태그 입력 UI](../../../../../../web/src/components/expense/ExpenseTagInput.tsx)의 HTML `maxLength={30}`은 UTF-16 code unit 기준이므로 서버의 30 code point 계약과 계산 단위가 다릅니다. 일반 한글 30자는 입력할 수 있으나 emoji 등은 UI에서 더 일찍 제한될 수 있습니다. 이는 현재 UI 구현 차이이며 이 문서 정비에서 서버 한도나 runtime을 변경하지 않습니다.

폼은 메모 아래 `태그` 입력을 두고 입력 안내는 메모와 같은 형식의 `태그를 입력하세요`로 표시합니다. 선택값을 배경·테두리·안쪽 여백 없는 파란색 `#태그` 텍스트와 개별 제거 버튼으로 표시합니다. 목록·검색 결과는 메모와 태그를 같은 flex 행에 두고 태그 사이에는 텍스트 간격만 둡니다. 태그 wrapper는 `display: contents`로 별도 줄을 만들지 않으며, 공간이 부족한 태그만 자연스럽게 다음 줄로 넘깁니다. 메모는 기존 한 줄 말줄임을 유지하고 메모가 없으면 태그만 표시합니다. 검색 결과의 날짜·메모 뒤에도 같은 방식으로 태그를 이어 표시합니다. 기존 태그 추천도 같은 텍스트 형태를 사용합니다. 최대 개수에 도달했을 때만 입력 제한 안내를 표시합니다. Enter·추가 버튼·기존 태그 추천 클릭으로 확정하며 IME 조합 중 Enter는 소비하지 않습니다. 저장 시 미확정 입력도 정규화한 배열에 합칩니다. 추천은 [요구사항의 읽기 범위](requirements.md#3-소유-데이터) 안에서 이미 받은 태그 중 선택하지 않은 값과 입력 부분 일치로 최대 5개를 제시하며 추천만을 위한 서버 조회는 하지 않습니다. 목록·검색 결과 태그 텍스트는 같은 이름을 표시합니다.

#### 3.2.2 실제 v1 명령 payload와 응답 — LED-011·LED-012

[공통 wire schema](../../../../../../contracts/schemas/system/household-command.v1.schema.json)는 envelope와 `payload`가 object라는 조건을 검증합니다. 개별 명령의 `tags` 형식·길이·개수까지 검증하는 JSON Schema는 아닙니다. [Web 명령 DTO](../../../../../../web/src/platform/functions-api/householdCommandContract.ts)는 호출자 타입 계약이고, 런타임 의미 검증의 권위는 [Ledger handler](../../../../../../functions/src/bootstrap/commands/ledgerHouseholdCommandHandlers.ts)와 Domain 정책입니다. 태그 추가는 기존 명령 v1의 선택 필드 확장이며 공통 envelope version을 바꾸지 않습니다.

요청은 기존 `executeHouseholdCommand` callable에 다음 envelope로 전달합니다. 아래 표의 다른 명령도 `command`와 `payload`만 해당 값으로 바꾸고 논리 요청마다 새 ID를 사용합니다.

```json
{
  "contractVersion": "household-command.v1",
  "commandId": "expense-trip-1",
  "idempotencyKey": "expense-trip-1",
  "householdId": "household-1",
  "command": "ledger.record-manual-transaction.v1",
  "payload": {
    "transactionType": "expense",
    "merchant": "부산 숙소",
    "amountInWon": 120000,
    "categoryId": "travel",
    "accountingDate": "2026-09-18",
    "memo": "2박 숙박",
    "tags": ["2026부산여행"]
  }
}
```

`travel`은 해당 가구의 활성 카테고리 ID라는 fixture 전제입니다. 예제의 ID·version은 서버가 반환한 실제 값으로 치환합니다.

| 명령 | payload 예시 | 성공 value와 태그 반영 |
|---|---|---|
| `ledger.update-transaction.v1` | `{"transactionId":"tx-1","expectedVersion":1,"patch":{"tags":["2026부산여행","가족"]}}` | `LedgerTransactionCommandResult`에 정규화된 tags와 증가한 aggregateVersion. `patch: {"memo":"숙박"}`는 tags 보존, `patch: {"tags":[]}`는 제거입니다. |
| `ledger.record-manual-monthly-split.v1` | `{"transactionType":"expense","merchant":"부산 숙소","amountInWon":120000,"categoryId":"travel","accountingDate":"2026-09-18","memo":"2박 숙박","tags":["2026부산여행"],"months":2}` | `{transactionIds, splitGroupId}`. 원본 snapshot과 모든 파생 문서에 같은 tags를 저장하고 read stream으로 관찰합니다. |
| `ledger.split-existing-transaction-monthly.v1` | `{"transactionId":"tx-1","expectedVersion":1,"months":2}` | `{transactionIds, splitGroupId}`. 현재 원본 tags를 서버에서 읽어 상속하므로 tags를 재전송하지 않습니다. |
| `ledger.split-transaction.v1` | `{"transactionId":"tx-1","expectedVersion":1,"items":[{"merchant":"식사","amountInWon":8000,"categoryId":"food"},{"merchant":"간식","amountInWon":4000,"categoryId":"food","tags":[]}]}` | `{transactionIds}`. 원금 12,000원 fixture에서 첫 항목은 원본 tags를 상속하고 두 번째 항목은 비웁니다. item에 명시한 비어 있지 않은 tags는 해당 항목 값을 대체합니다. |

항목 분할 handler가 지원하는 `operation: {kind: "items", baseDraft, items}` 형식에서도 `baseDraft.tags?: string[]`, `items[].tags?: string[]`를 같은 의미로 해석합니다. 예를 들어 `baseDraft: {merchant: "부산 식당", amountInWon: 12000, categoryId: "food", memo: "점심", tags: ["2026부산여행"]}`이면 tags를 생략한 item은 이 정규화된 baseDraft 태그를 상속합니다. `baseDraft.tags` 생략은 저장 원본 유지, `[]`는 원본 snapshot의 태그 제거이며 원복은 해당 snapshot을 복원합니다. 이 operation 형식은 handler/QuickEdit 경계이고 현재 Web 타입 DTO의 최상위 `items` 형식과 구분합니다.

수동 생성과 일반 수정의 성공값은 `{contractVersion: "household-command-response.v1", commandId, result: {kind: "succeeded", value: LedgerTransactionCommandResult}}`에 담깁니다. receipt replay는 기존 response 규약을 따르며 `already-processed`도 성공값으로 해석합니다. `LedgerTransactionCommandResult.tags`와 Web `Expense.tags`는 이전 응답·문서를 읽도록 선택 필드로 유지합니다. [read/command Mapper](../../../../../../web/src/features/ledger/application/ledgerExpenseMapping.ts)가 문서와 응답의 배열을 같은 Expense 값으로 옮기며 목록·검색·낙관적 Projection에서 사용합니다. 이전 서버의 응답에 tags가 없다는 이유로 저장된 태그를 지웠다고 판단하지 않습니다.

### 3.3 Read Model

편집 초안의 초기화는 부모의 `useExpenseEditor.editorKey`가 만드는 새 인스턴스에 맡깁니다. 목록 갱신 때 폼을 다시 초기화하지 않으며, 같은 거래를 재선택할 때에도 최신 원본으로 새 초안을 만듭니다. 저장·삭제는 모달 안의 공통 `runMutation`으로 pending 숨김·성공 종료·실패 안내 후 복구를 처리합니다. 알림과 분할은 종료 시점이 다르므로 이 흐름에 합치지 않습니다.

Web 일반 수정과 삭제는 Command를 시작하면서 같은 pending 상태로 편집창을 즉시 숨겨 원장의 낙관적 변경을 바로 표시합니다. 삭제는 사용자 확인 뒤에만 시작하며, 마지막 거래를 지워 해당 날짜가 비어도 편집창을 서버 응답까지 노출하지 않습니다. 서버 응답을 기다리는 동안 해당 편집 인스턴스에 초안을 보관하고 중복 제출을 막습니다. 성공하면 인스턴스를 정리하고, 실패하면 서비스가 해당 변경을 원복한 뒤 오류 안내를 확인할 때 같은 초안을 다시 표시합니다. 다른 거래를 열거나 날짜·가구·페이지를 전환해 편집 인스턴스를 벗어나면 이전 수정·삭제 응답이 오류창을 띄우거나 창을 다시 열거나 새 편집창을 닫지 않습니다. 통계의 카테고리 내역 목록은 수정·삭제 요청 시 닫으며, 서버 확정으로 통계 캐시가 갱신됩니다.

`TransactionView`에는 transactionId, transactionType, amountInWon, accountingDate, localTime, zoneId, merchant, memo, optional tags, categoryId, cardDisplay, source, originChannel, creatorMemberId, optional localCurrencyType, split/merge 표시 metadata, aggregateVersion을 포함합니다. tags는 정규화된 문자열 배열이며 `#`는 UI 표시·검색 접두사입니다. capture fingerprint hash·lineage 내부 ID와 receipt는 노출하지 않습니다. 이 일반 Read Model은 active 거래만 만들며 deleted·superseded 거래를 사용자에게 반환하지 않습니다.

`LedgerSearchResult`는 결정적으로 정렬된 현재 `items` page, opaque `nextCursor`, 동일 검색 범위 전체를 기준으로 한 `summary`, `sourceCheckpoint`를 반환합니다. `summary`는 `totalCount`, `totalAmountInWon`, `monthly[{yearMonth, count, amountInWon}]`를 가지며 현재 page의 부분 합계가 아닙니다. 빈 결과는 `NoData`이고 성공 summary의 0원과 구분합니다.

검색창을 열면 입력과 동시에 전체 기간의 거래를 준비합니다. 검색어는 기기에서만 처리합니다. 평문 가구는 Firestore Lite로 읽습니다. 보호 가구의 가구원은 `ledger.get-search-page.v1`에 거래 유형과 다음 페이지를 읽을 때 필요한 문서 ID를 보냅니다. 서버가 매번 가구원 권한을 확인하고 홈과 같은 표시용 필드만 반환합니다. 일반 보호 가구는 서버가 복호화하며, 첫 요청에서 평문 가구로 확인한 경우에만 기존 조회를 사용합니다.

파일럿 시작 전에 가입한 가구원은 전환 준비 전까지 로그인 후 첫 화면이 표시되면 기기를 자동으로 연결합니다. 이후에는 연결된 기기에서 5분짜리 일회용 초대 코드를 발급합니다. 기존 가구원은 가입 상태를 유지하고, 처음 가입하는 사람은 발급자가 승인한 뒤 가입합니다. 두 경우 모두 발급 기기가 수신 기기의 공개키로 가구 키를 암호화해 전달합니다. 저장 전과 저장 후에 현재 가구의 카테고리를 열어 검증합니다. [기기 연결 및 전환 절차](../../../../../operations/device-privacy-pilot.md)를 따릅니다.

기기에 가구 키를 등록한 회원은 검색과 지출 통계에 `deviceFormat=compact-local-v1`을 사용합니다. 서버는 권한과 원본의 변경 여부를 검사하며 기존 암호문을 전달합니다. 필드 키와 월별 사본 키는 기기에서 파생합니다. 서버의 가구 키 접근을 중단한 가구에서는 키가 없는 앱의 조회를 거절합니다.

전환한 가구의 원장 명령은 기존 인증·분류·취소·분리·병합·동시성·명령 영수증을 유지합니다. 요청 중 필요한 저장 필드를 기기에서 열어 서버가 계산하고 기기가 저장할 필드를 원래 경로와 이름에 맞춰 암호화합니다. 일회성 응답은 회원·가구·세션·메시지에 묶습니다. 지연이나 인증 실패 시 다른 가구 키나 KMS로 재시도하지 않습니다.

전환 때 활성 계정 한 명을 지정한 경우에만 그 계정의 조회·편집·결제 수신은 기존 KMS 경로를 유지합니다. 발신 계정은 인증된 가구·로그인 UID·회원 ID로 구분합니다. 예외는 해당 요청이 끝나면 만료되며 다른 회원이나 가구 전체의 예약 작업, 기존 수신함 재처리에 적용하지 않습니다. 서버는 예외 요청에서 같은 가구 키를 열 수 있습니다.

새 형식을 지원하는 등록 기기의 첫 정산 때 해당 가구의 분류 정보를 준비합니다. 카테고리 ID·이름·색·상태·순서·버전과 가맹점 규칙(자동 메모 포함)을 가구 안에서 평문으로 읽습니다. 예산을 포함한 원본과 실제 거래의 가맹점·금액·메모는 암호화합니다. 카테고리 변경은 예산 없는 목록과 원본을 같은 버전으로 저장합니다.

서버는 수신 시 발신 권한과 중복을 검사합니다. 기존 거래를 열지 않고 분류할 수 있는 승인은 가구 공개키로 필드를 암호화해 원장에 기록합니다. 일반 승인의 재전송은 원장 영수증으로 판정하며 기기 수신함에 복사하지 않습니다. 지역화폐 결제에서는 수단과 거래 유형을 보존합니다. 잔액은 기록하지 않습니다.

취소나 분류 미확정 등 즉시 처리하지 못한 부분만 기존 결제 접수 영수증에 봉인합니다. 등록 기기가 연결되면 이전 수신함에 남은 건부터 발신자와 처리자의 권한을 다시 확인해 처리하고 완료한 본문을 지웁니다. 가구를 떠난 발신자의 건은 보류합니다. 상세 알림은 승인 직후 발송하고, 중단된 경우 기존 알림 이벤트에서 미발송 여부와 거래·회원 상태를 확인합니다. 알림 재시도에 결제 재접수는 필요하지 않습니다.

Android 2.1.9부터 바로 편집 설정과 표시 권한이 있으면 기기는 요청별 난수를 만들어 보냅니다. 새 승인을 확정한 뒤 서버가 발신자에게만 HTTPS 응답으로 편집할 값과 카테고리를 전달합니다. 60초 안에 같은 요청을 다시 보내도 한 번만 등록됩니다. 이때 웹용 편집 대상을 만들지 않습니다. 이전 앱에서 발신한 거래는 같은 가입 기간에 한해 기존 웹 편집 절차를 따릅니다. [알림과 기기 연동](../../../../../operations/device-privacy-pilot.md)을 참고하세요.

기기 복호화 대상 가구의 기존 세션은 검색과 지출 통계(`ledger.get-range-page.v1`)에서 세션 공개키와 `deviceFormat=compact-v1`을 함께 보냅니다. 서버는 매 페이지마다 대상 여부와 권한을 확인합니다. 공개 표시 정보와 필드 위치를 담은 헤더, 필드마다 파생한 32바이트 키와 원본 IV·암호문·인증 태그를 한 묶음으로 봉인합니다. 기기가 `gzipHeader=true`를 보낸 경우에만 4KiB 이상 헤더를 압축해 더 작아지면 사용합니다. 가구·세션 키·거래 유형·범위·커서·검사 건수·월별 해시와 재사용 목록을 인증하고, 기기가 400건씩 원본 거래를 검증하며 복호화합니다. 평문 응답은 거절합니다.

기기 복호화 가구는 지출 통계의 첫 조회에 `overview=true`를 보냅니다. 원래 페이지 경계와 전체 표시 해시를 유지하고, 새로 보내는 비공개 필드는 금액과 카테고리로 한정합니다. 마지막 페이지까지 검증한 뒤 합계·추이·비중·월별 건수를 표시합니다. 전체 사본이 없는 달이 있으면 이어서 상세를 조회합니다. 부분 필드로는 편집하거나 완전한 월 사본을 만들 수 없습니다. 같은 회원의 토큰 갱신 중 이미 수신하던 상세는 기기 사본만 채울 수 있습니다. 이전 조회의 결과는 새 화면에 직접 반영하지 않습니다.

검색과 통계는 `monthCache=true`와 조회할 달의 `knownMonths`를 보냅니다. 서버는 매 페이지마다 권한을 확인하고 월별 거래를 ID 순으로 정렬해 ID·공개 표시 필드·전체 표시 암호문의 SHA-256을 비교합니다. 일치하는 달만 전송을 생략합니다. 사라진 달은 제외하고, 페이지 경계나 조회 기간이 달라져 내용이 바뀐 달은 다시 받습니다. 두 옵션과 응답의 월 해시·재사용 목록도 봉인에 포함합니다.

서버는 기존 가구 키에서 계정·회원·가구·거래 유형·월·해시별 사본 키를 파생해 현재 기기 공개키로 봉인합니다. 추가 KMS 호출은 없습니다. 기기는 완전한 월 사본을 AES-GCM으로 다시 암호화해 최대 120개월, 합계 8MB까지 저장합니다. IndexedDB에는 소유자 해시와 월 식별 정보·해시·IV·암호문만 남습니다. 재실행 시 새 세션으로 다시 확인한 달만 엽니다. 로그아웃·계정 전환 시 지우고 소유자가 다르면 폐기합니다. 로컬 복원 실패 시에만 해당 요청을 사본 없이 한 번 다시 보냅니다. 권한·세션 오류 때는 재사용하지 않습니다.

월 지출 40건 이상인 기기는 홈 표시가 끝난 뒤 유휴 시점에 지출 사본이 없는 경우 기본 통계 기간을 한 번 준비합니다. 데이터 절약 중이거나 저장소를 사용할 수 없으면 생략합니다. 준비 중 검색을 열면 같은 전송을 기다린 후 검색 범위 전체를 다시 검증합니다. 검색어는 전송하지 않습니다.

회원이 연 검색창의 첫 결과와 지출 통계 조회마다 표시가 끝나면 `ledger.report-read-timing.v1`으로 경과 시간을 한 번 전송합니다. 검색창에서 입력 없이 닫으면 보내지 않습니다. 오류와 조회 도중 닫은 경우를 구분하고, 세션이 바뀌거나 관리자가 대리 열람할 때는 보내지 않습니다. 전송 실패는 로그인 복구나 업무 재시도를 일으키지 않습니다. 성능 로그에는 검색어·거래·날짜·금액·가구 및 사용자 식별자를 기록하지 않습니다.

검색은 문서 ID 순으로 최대 5,000건씩 읽습니다. 기기 공개키만 보내는 구버전에는 기존 1,000건 응답을 유지합니다. 보호 가구는 키를 포함한 응답이 8MB를 넘기 전에 페이지를 나눕니다. 재사용 여부에 따라 페이지 경계가 바뀌지 않습니다. 표시할 거래가 없는 페이지도 마지막으로 검사한 문서 다음부터 이어 읽습니다. 모든 페이지를 받은 뒤 최신순으로 정렬하고 같은 결과에서 전체·월별 합계와 펼친 월의 목록을 표시합니다. 중간 실패나 커서 반복 시 부분 합계를 표시하지 않습니다.

열린 검색창에서만 조회 중인 요청과 완료된 검색 원본을 공유합니다. 홈에서 통계 기간을 준비해도 검색창을 열기 전에는 전체 기간 검색 요청을 보내지 않습니다. 검색어 변경으로 추가 조회하지 않습니다. 창을 닫거나 세션을 전환하면 이전 검색 응답을 폐기하고 다음 페이지를 요청하지 않습니다. 수정 성공 후 원본을 다시 읽을 때 펼친 월과 스크롤을 유지하며 실패 시 기존 결과와 오류를 표시합니다. 위 LedgerSearchResult는 목표 서버 계약이며 현재 Web의 표시 페이지 계약으로 사용하지 않습니다.

Web `LedgerSearchController`는 서버 Query와 별개로 `actorSessionGeneration`, householdId, transactionType, normalized query, 증가하는 request revision을 함께 보관합니다. Adapter 응답이 현재 identity와 다르면 결과와 cursor를 폐기합니다. modal close·logout·가구 변경은 이전 revision을 무효화하고 가능한 요청을 취소합니다.

목록 정렬은 `accountingDate DESC, localTime DESC, transactionId DESC`로 결정하고 cursor는 opaque입니다. 날짜 합계와 검색은 householdId·transactionType 범위를 항상 포함합니다. transactionType이 없는 legacy 문서는 읽기 Mapper에서 expense로 해석합니다.

`CancellationCandidateFact`는 captureLineageId, 원 승인 date/time/amount/merchant/card evidence, 현재 transaction refs와 lineageVersion만 반환합니다. 완전 일치 여부, 정규화 결과, 취소 가능 여부는 포함하지 않습니다.

## 4. Domain 모델과 불변식

### 4.1 모델

| 모델 | 핵심 값 | 불변식 |
|---|---|---|
| `Transaction` Aggregate | householdId, type, MoneyWon, accounting date/time, merchant, categoryId, optional tags, source, originChannel, creatorMemberId, optional localCurrencyType, originLineageRefs, lifecycleState, version | 정상 금액은 양의 원 단위 정수, tags는 입력 검증과 기존값 보존을 분리, household/type·localCurrencyType과 provenance 불변, active만 일반 조회·집계, 구조 변경 원본은 superseded, 일반 삭제 원본은 deleted로 보존, server metadata 임의 수정 금지 |
| `MonthlySplitGroup` Aggregate | groupId, original snapshot, immutable origin lineage refs, installment list, version | 개월 수 2 이상, 날짜 월말 보정, 모든 installment 동일 내림 금액, 그룹 전체 원자 변경 |
| `ItemSplitPlan` Domain result | source snapshot, item drafts | 항목 2개 이상, 각 양수, 합계가 원금과 정확히 동일 |
| `MergedTransaction` Aggregate | target common fields, 평탄한 leaf source snapshot, 중간 merge history ref, immutable origin lineage snapshot, merge version | leaf ID 유일, merge ancestry 중첩 없음, 합계 정확, DEC-010 복원 표시 필드와 숨은 capture lineage 보존 |
| `CaptureLineage` Aggregate | lineageId, rootTransactionId, source, originChannel, creatorMemberId, immutable card/capture evidence, active·superseded transaction refs, version | 구조 변경으로 사라지지 않으며 일반 거래 patch로 수정할 수 없음; 취소 완료 뒤에는 최소 canceled tombstone으로 전환 |
| `CaptureDedupClaim` | fingerprintVersion/hash, lineageId | 하나의 hash는 하나의 immutable lineage에만 연결되고 거래 split·merge·수정 후에도 유지 |
| `HouseholdNotificationRequest` | transactionId, requestedAt, requesterMemberId | expense에서만 허용, 같은 논리 요청은 한 번 |

`MoneyWon`, 날짜·시간·ID는 [Shared Kernel](../../../../../architecture/target-clean-architecture.md#123-shared-kernel-허용-범위)의 공통 의미를 사용합니다.

### 4.2 정책과 계산

| Policy | 결정 |
|---|---|
| `ItemSplitPolicy` | 항목 수·양수·원금 합계 보존 |
| `ExpenseTagsPolicy` | 선택 배열의 형식·정규화·신규 입력 한도와 기존 저장값 읽기를 분리; 누락 patch 보존·명시한 빈 배열 제거 |
| `MonthlySplitPolicy` | `floor(originalAmount / months)`을 모든 달에 동일 저장하고 나머지를 반영하지 않음 |
| `MonthlySplitDatePolicy` | 원 거래 일자를 유지하되 없는 29~31일은 대상 월 말일 |
| `MergePolicy` | 대상 거래의 공통 필드를 유지하고 금액 합산, 원본별 가맹점·금액·카테고리·메모 보존 |
| `NestedMergePolicy` | DEC-056에 따라 merge 입력을 non-merge leaf까지 재귀 평탄화하고 중간 node는 history ref로만 보존; split 파생 거래는 leaf로 유지; 중복 leaf·순환·불완전 snapshot은 전체 거부 |
| `LocalCurrencyTransactionPolicy` | 검증된 capture type만 저장; 상세는 단일 required type; split은 type 보존; merge 입력의 type 집합이 정확히 하나가 아니면 전체 거부 |
| `UnmergeRestorationPolicy` | 원본별 표시 필드를 복원하고 합친 거래의 날짜·시각·거래 유형·카드 정보를 공통 적용 |
| `TransformationLineagePolicy` | 서버가 읽은 원본 lineage를 새 거래·그룹 snapshot에 연결하고 fingerprint claim을 복제·해제하지 않음 |
| `CapturedLineageCancellationPolicy` | DEC-041의 대상 lineage 원본·모든 파생 삭제와 공유 merge에서 다른 lineage 원본 복원 계획을 계산 |
| `LedgerSearchPolicy` | 일반 검색은 가맹점·메모·태그 부분 일치와 기존 카드 별칭/마스킹 일치의 OR; 선두 # 검색은 정규화된 태그 이름의 부분 일치 |
| `LedgerSearchSummaryPolicy` | 동일 검색 범위 전체의 건수·금액과 월별 건수·금액을 계산하고 page 부분 합계와 분리 |
| `HouseholdNotificationEligibility` | 명시적 요청은 expense에서만 허용 |
| `LedgerGroupWriteLimitPolicy` | Adapter 쓰기 한도 안에서 가능한 최대 그룹 크기 검증 |

DEC-001은 Accepted이므로 `MonthlySplitPolicy`에 고정합니다. DEC-010도 Accepted이므로 `UnmergeRestorationPolicy`는 표시 모델에서 원본별 merchant·amount·categoryId·memo와 합친 거래의 공통 date·time·transactionType·cardType·cardLastFour를 조합합니다. 이 표시 복원 정책은 immutable origin/capture card evidence를 덮어쓰지 않습니다. legacy `mergedFrom`에 필수 원본 필드가 없으면 추정하지 않고 `ContractFailure(MERGE_SNAPSHOT_INCOMPLETE)`를 반환합니다.

DEC-013의 알림 수신자는 Ledger가 확정하지 않습니다. Ledger는 모든 신규 거래의 검증된 source, originChannel, creatorMemberId를 필수 보존하고 확정 거래 Event를 발행합니다. 명시적 `RequestHouseholdNotification`은 인증된 requesterMemberId를 담은 별도 요청 Event를 생산하며, Notifications가 요청자 외 가구원을 계산합니다.

## 5. Application Use Case 상세

### 5.1 RecordManualTransaction

1. Actor의 household 일치와 `ledger.write` capability를 확인합니다.
2. wire schema와 idempotency payload hash를 검증합니다.
3. expense/income draft를 Domain 입력으로 정규화합니다.
4. Category 공개 Port로 categoryId의 활성·사용 가능 상태를 조회합니다.
5. Clock과 ActorContext에서 manual 시간·creatorMemberId를 채우고 originChannel을 web으로 고정합니다.
6. Transaction을 생성하고 receipt, `TransactionRecorded.v1`과 한 transaction으로 commit합니다.
7. 성공 후 외부 알림·Projection을 동기 실행하지 않습니다.
8. 재시도는 최초 Transaction ID와 typed result를 재생합니다.

`LED-011`의 지출 draft는 tags 정규화·검증을 Canonical commit 전에 수행합니다. 태그 실패에서는 거래와 Ledger Event를 만들지 않습니다. 수입 폼·자동 수집·정기 거래에 별도 태그 입력을 추가하는 작업은 이 지출 UI 변경의 범위에 포함하지 않습니다.

### 5.2 RecordCapturedTransaction

1. Payment Capture용 capability와 household를 검증합니다.
2. captured draft와 fingerprint version/hash의 contract를 검증하되 fingerprint 의미를 다시 계산하지 않습니다.
3. category reference와 amount/date/time 불변식을 확인합니다.
4. 신규 capture의 immutable `CaptureLineage`, fingerprint claim, Transaction, receipt와 Outbox를 같은 transaction으로 commit합니다. claim은 transactionId가 아니라 lineageId를 가리킵니다.
5. claim이 이미 있으면 lineage의 현재 transaction refs를 읽어 `Duplicate(existingId 또는 group refs)`를 반환합니다.
6. 같은 idempotency key의 다른 payload는 Conflict이고, 같은 fingerprint의 다른 채널은 Duplicate입니다.
7. transaction callback 안에서 QuickEdit, FCM, broadcast를 실행하지 않습니다.

### 5.3 Update·Delete

1. Actor, 대상 household, expectedVersion을 검증합니다.
2. 대상이 active가 아니면 일반 사용자에게 `NotFound`를 반환하며 deleted·superseded 상태를 수정하거나 재삭제하지 않습니다.
3. Update patch의 허용 필드만 정규화하고 category 변경 시 Category Reference를 다시 확인합니다.
4. capture claim, source, creator, receipt metadata는 일반 Update로 바꾸지 않습니다.
5. Delete는 Transaction 본문과 provenance를 물리 제거하지 않고 lifecycleState=`deleted`, deletedAt, aggregateVersion을 기록합니다.
6. Canonical 변경 또는 deleted 전이와 receipt, Changed/Deleted Event를 한 UoW로 commit합니다.
7. version 경합은 `Conflict(currentVersion)`이며 일부 patch를 적용하지 않습니다.
8. deleted 거래에는 TTL을 설정하지 않습니다. 일반 사용자는 복구할 수 없고 별도 요청을 받은 운영자/Agent만 감사 사유를 남겨 같은 ID 복구 또는 종속 자료를 포함한 영구 정리를 수행합니다.

`LED-011`의 tags-only patch도 같은 version·receipt·UoW를 사용합니다. tags를 생략한 메모·카테고리·금액 수정은 저장값을 복사하고, 명시한 tags만 정규화·검증한 뒤 교체합니다. 태그는 provenance나 서버 권한 필드가 아니며 UI 검증 성공을 서버 검증의 대체로 신뢰하지 않습니다.

같은 앱에서 접수한 Native QuickEdit UPDATE도 일반 Web 수정과 같은 `ledgerOptimisticProjection.beginUpdate` → `commitUpdate(canonical)` / `rollback` 경로를 사용합니다. [Android Host feedback 계약](../../../../supporting-platform/modules/android-host/design.md#35-quickedit-update의-같은-앱-즉시-표시)에서 검증된 로컬 접수 patch를 받아 표시하며 서버 Command를 Web에서 다시 호출하지 않습니다. commandId별 mutation은 멱등이고 retryable은 pending 유지, terminal 실패는 해당 overlay만 복구합니다. 실제 Canonical 성공 결과를 적용하되 Native expectedVersion 조건으로 더 최신 server version과 다른 mutation을 보호합니다. source에서 이미 삭제된 거래를 pending·완료 Canonical로 재삽입하지 않습니다. 첫 목록 이전 pending은 실제 source publish까지 보류하고 먼저 도착한 완료는 ack한 뒤 server-first 조회로 수렴합니다. 삭제·분할·타 기기 변경은 기존 서버 수렴 경로를 유지합니다. 추적성은 `LED-001`·`LED-005`, `T-QE-009`입니다.

### 5.4 Split

1. kind별 payload와 write-limit policy를 먼저 검증합니다.
2. existing source/group의 모든 문서와 aggregateVersion을 읽습니다.
3. item split은 정확 합계, monthly split은 DEC-001과 날짜 보정을 계산합니다.
4. `TransformationLineagePolicy`가 원본의 source, originChannel, creatorMemberId, card evidence와 capture lineage refs를 서버 snapshot에서 읽어 모든 새 항목과 group snapshot에 보존합니다. fingerprint claim은 새로 만들거나 삭제하지 않고 lineage의 current transaction refs만 같은 UoW에서 교체합니다.
5. 원본에 localCurrencyType이 있으면 모든 item/monthly 파생 거래와 group snapshot에 같은 값을 보존합니다.
6. `monthly-new-manual`은 manual draft의 memo, card metadata, creator를 모든 필요한 snapshot에 보존합니다.
7. `collapse-monthly`은 `SPL-003`에 따라 보존된 원본 snapshot을 같은 ID로 재활성화하고 파생 항목을 제거합니다. 원본의 금액·날짜·표시값을 복원하며 파생 금액 합계나 첫 항목 값으로 원본을 다시 만들지 않습니다. DEC-001의 내림·나머지 미반영은 분할 파생 금액의 규칙이고 원본 snapshot 복원과 구분합니다.
8. UoW가 분할 시 원본의 superseded 전이와 새 항목 생성, 재구성 시 기존 파생의 교체, 복원 시 원본의 active 전이와 파생 제거를 lineage ref·receipt·Event 집합과 원자적으로 반영합니다.
9. 한 쓰기라도 실패하면 원본·lineage와 모든 새 항목이 이전 상태를 유지합니다.
10. retry는 동일 groupId·transactionIds와 결과를 재생합니다.
11. Web read projection은 item split과 기존 지출 monthly split에서 원본의 optimistic delete를 먼저 만들지 않습니다. 명령 처리 중에는 기존 원본을 유지하고, 동일 Firestore transaction에서 도착한 권위 snapshot으로 `원본 -> 파생 항목`을 직접 교체하여 선택 날짜 목록이 잠시 비는 상태를 방지합니다.
12. 월 분할 취소 UI는 네트워크 Command보다 편집 모달 종료를 먼저 확정합니다. Command는 닫힌 뒤 백그라운드에서 계속합니다. 각 파생 read model은 `splitOriginalId`를 유지하며, Projection은 복구 원본과 그 원본을 가리키는 stale 파생이 같은 emission에 들어오면 파생을 제거한 결과만 방출합니다. 복구 원본이 아직 없는 emission에서는 파생을 유지하므로 목록이 비지 않고, 모달 종료도 snapshot 도착까지 지연하지 않습니다.

웹은 분리할 항목마다 번호와 현재 금액을 제목에 표시합니다. 입력란은 지출 수정과 같은 순서로 가맹점명, 금액, 카테고리, 메모를 배치합니다. 마지막 항목의 금액은 `max(0, 원금 - 나머지 항목 합계)`로 계산합니다. 마지막 항목을 직접 입력하면 바로 앞 항목만 조정합니다. 삭제 후에는 번호를 다시 매기고 남은 마지막 항목에 잔액을 배정합니다. 제목, 입력창, 저장 요청은 같은 금액을 사용하고 편집 중 빈 입력 표시만 별도로 관리합니다. 각 금액이 양수이고 합계가 원금과 일치하는지 저장 전과 서버에서 검증합니다.

`LED-012`의 태그 전이는 다음과 같습니다. 항목 분할은 검증된 baseDraft의 태그가 있으면 원본 snapshot에 반영하고, 각 item의 tags 생략은 그 snapshot의 배열 복사, 명시한 배열은 해당 item의 교체로 처리합니다. 항목 분할 복원은 보존된 원본 snapshot 태그를 되살립니다. 기존·신규 월 분할은 원본 태그를 모든 파생에 복사하며 재구성도 원본 snapshot 태그를 새 파생에 복사합니다. 월 분할 해제는 원본 태그를 복원합니다. 파생에서 나중에 수정한 태그를 자동 합산하여 원본 태그를 바꾸지 않습니다.

### 5.5 Merge·Unmerge

1. 같은 household의 서로 다른 expense와 모든 version을 확인합니다. 저장소는 먼저 target/source ID만 읽고, 각 입력의 `mergeLeafIds`에서 아직 읽지 않은 leaf ID만 추가로 읽으며 가구 전체 canonical·legacy 컬렉션을 스캔하지 않습니다.
2. `NestedMergePolicy`가 각 merge 입력의 서버 저장 ancestry를 non-merge leaf snapshot까지 평탄화하여 중간 merge history ref와 모든 immutable lineage ref를 반환합니다. item/monthly split 파생 거래는 merge가 아니므로 그 자리에서 leaf입니다.
3. 두 입력 graph에 같은 leaf ID가 있거나 cycle·누락·불완전 legacy snapshot이 있으면 `Conflict(MERGE_LEAF_OVERLAP)` 또는 typed contract failure로 끝내고 쓰지 않습니다.
4. `LocalCurrencyTransactionPolicy`가 모든 leaf·active 입력의 localCurrencyType 집합을 검사합니다. 서로 다른 type 또는 typed/untyped 혼합이면 `Conflict(LOCAL_CURRENCY_TYPE_MISMATCH)`로 쓰지 않습니다.
5. `MergePolicy`가 이번 active 입력의 현재 금액 합계와 target 공통 필드, 평탄한 leaf 복원 snapshot을 만들고 operation key로 새 merged aggregate ID를 결정합니다.
6. UoW는 commit transaction 안에서 동일한 선택 집합과 새 ID의 부재, 모든 expected version을 다시 확인합니다. 대상·원본과 중간 merge node의 `superseded` 전이, 새 합친 거래, lineage current refs, receipt와 Event를 원자 commit하고 새 ID·version을 반환합니다.
7. Unmerge는 merged ID와 그 `mergeLeafIds`만 선택 조회하여 평탄한 leaf만 `UnmergeRestorationPolicy`에 전달합니다. 중간 merge node는 복원하지 않습니다.
8. 확정 계획은 합친 거래를 제거하고 같은 leaf ID를 재활성화합니다. merchant·amount·category·memo와 숨은 provenance는 leaf 값을 유지하고, accountingDate·localTime·transactionType·cardType·cardDisplay은 DEC-010에 따라 merged 거래의 공통 값을 적용한 뒤 한 UoW로 commit합니다.

`LED-012`에서 합친 거래의 tags는 이번 active target/source 입력 순서의 배열을 이어 정규화·중복 제거한 합집합입니다. 각 원본 leaf의 tags는 복원 자료에 그대로 남으며 합친 배열로 덮어쓰지 않습니다. 합집합이 10개를 넘으면 `TOO_MANY_TAGS`로 원장 변경·Ledger Event write 0건, 원본 태그·version·lifecycle 유지입니다. 길이 초과 기존 태그가 합집합에 포함되면 `TAG_TOO_LONG`으로 같은 무변경 거절을 적용하며 어느 경우도 잘라내지 않습니다. Unmerge는 각 leaf의 원래 태그를 복원하고 merged 태그를 공통 필드처럼 각 원본에 덮지 않습니다. 연속 merge도 leaf별 복원 자료를 유지합니다.

실제 `ledger.merge-transactions.v1`은 `{targetTransactionId, sourceTransactionId, expectedVersions}`를 받아 `{transactionId, transaction}`을 반환하며 `transaction.tags`는 위 합집합입니다. `ledger.unmerge-transaction.v1`은 `{transactionId, expectedVersion}`를 받아 `{transactionIds}`를 반환하고 원본별 태그는 이어지는 read stream에서 확인합니다. 태그 없는 leaf의 표시용 `mergedFrom` snapshot에는 tags를 생략할 수 있으며 권위 있는 복원 원본과 legacy 표시 snapshot을 혼동하지 않습니다.

### 5.6 FindCancellationCandidates·CancelCapturedLineage

1. Query는 household, 기간, 원 승인 amount를 필수 범위로 사용해 capture lineage의 불변 원장 사실만 반환합니다.
2. Payment Capture가 완전 일치·후보 유일성 정책을 적용한 뒤 확정 captureLineageId와 version을 `CancelCapturedLineage`에 보냅니다.
3. Ledger는 대상 lineage의 current transaction ref를 seed로 superseded 원본, active 거래, item/monthly split과 현재 active 공유 merge로 이어지는 영향 graph만 선택 조회하고 version map을 검증합니다. 대상 graph에 속하지 않는 거래·합치기와 deleted·superseded 과거 merge 감사 이력은 읽기·복원·snapshot 완전성 precondition에서 제외합니다. 영향 graph 안의 active 공유 merge를 복원하는 데 필요한 leaf ID·lineage snapshot이 불완전할 때만 `RESTORATION_SNAPSHOT_INCOMPLETE`를 반환하고 write는 0건이어야 합니다.
4. 파생 merge가 다른 lineage도 포함하면 해당 파생 거래를 제거하고 취소되지 않은 원본을 유효한 active 거래로 복원하는 계획을 `CapturedLineageCancellationPolicy`로 계산합니다.
5. 대상 lineage의 모든 Transaction·group/merge snapshot과 capture evidence는 삭제하고 fingerprint claim과 lineage는 같은 승인 재수집을 막는 최소 canceled tombstone으로 전환합니다. tombstone은 lineageId·fingerprint hash/version·canceledAt·receipt reference만 가지며 금액·가맹점·카드·메모를 저장하지 않습니다. cancellation receipt와 Outbox에도 금융 표시 원문을 복제하지 않습니다.
6. 삭제·복원·tombstone·receipt·Outbox를 한 UoW로 commit하며, 완료 뒤 해당 lineage의 사용자 원복 Command는 `NotFound`입니다.
7. 일부 삭제·복원 성공을 Success로 반환하지 않습니다. version 불일치나 transaction 한도 초과는 write 0건의 typed 실패입니다.

### 5.7 Query·알림 요청

- `SubscribeMonthlyLedgerSource`와 `SearchLedger`는 빈 결과 `NoData`와 Repository failure를 구분합니다.
- 모든 일반 Ledger 목록·검색·합계 Query는 active 상태만 대상으로 합니다. lifecycleState가 없는 legacy 문서는 active로 호환하지만 `deleted`, `superseded` 또는 legacy `deletedAt`이 있는 문서는 Adapter 단계에서라도 반드시 제외합니다.
- `SearchLedger`는 household·transactionType·기간을 저장소 query에 포함하고 opaque cursor와 page limit을 강제합니다. 반환 summary는 동일 `sourceCheckpoint`의 전체 검색 범위를 기준으로 계산하며, 집계 완료 전 source window가 바뀌거나 안전 한도를 넘으면 부분 합계를 반환하지 않습니다. Web Controller는 현재 request identity와 다른 늦은 응답을 view·cache·cursor에 쓰지 않습니다.
- 카드 검색은 등록 카드의 현재 표시 설정을 다시 조회해 과거 거래를 재분류하지 않고, Ledger 거래에 보존된 표준 카드사 라벨·끝 번호 capture evidence를 사용합니다. 지원하는 모든 카드사·결제수단에 같은 규칙을 적용하며 카드사명·끝 네 자리 단독 검색과 `국민카드(2972)` 같은 정확 형식, `삼성카드(3***)` 같은 wildcard 형식은 각각 카드사 별칭과 번호 조건을 모두 만족해야 합니다.
- `ListLocalCurrencyTransactions`는 비어 있지 않은 단일 `localCurrencyType`을 필수로 받고 `all` 같은 sentinel을 허용하지 않습니다. household·type·active 상태·기간을 저장소 query에 포함하며 type 누락·`legacy-unknown` 거래는 반환하지 않습니다.
- Home Adapter는 사용자가 클릭한 카드의 `selectedLocalCurrencyType`을 route input으로 복사합니다. 상세 화면은 이 값을 자체 필터 UI로 바꾸지 않으며 일반 Ledger 목록은 별도 Query로 모든 거래를 계속 제공합니다.

현재 Web은 클릭 당시의 유형만 보관하고 같은 가구의 월 원장이 바뀔 때마다 해당 유형의 지출과 합계를 다시 계산합니다. 홈 설정에서 다른 유형을 선택해도 이미 열린 상세의 유형은 유지됩니다. 위의 상세 전용 서버 Query와 색인은 목표 설계이며 Web에서는 현재 구독 중인 월 원장을 재사용합니다.
- 합계는 성공적으로 읽은 거래만 계산하며 실패를 0으로 반환하지 않습니다.
- `RequestHouseholdNotification`은 expense, requester membership, version을 검증하고 metadata와 `HouseholdNotificationRequested.v1`을 commit합니다.
- 푸시 전달 실패는 이 Command를 rollback하지 않고 Notifications delivery 상태로 관찰합니다.

#### 태그 검색 — SEA-006

태그 검색은 3.3의 현재 Web 검색 원본·matcher·결과 목록을 확장합니다. 새 서버 `SearchLedger` endpoint나 태그 전용 Firestore Query를 만들지 않습니다. [현재 matcher](../../../../../../web/src/lib/expenseService.ts)는 query와 비교 대상을 trim·소문자로 정규화합니다. 일반 `부산` 검색은 기존 가맹점·memo·카드 조건에 태그 부분 일치를 OR로 추가합니다. `#2026`·`#부산`처럼 선두에 `#`를 입력하면 연속된 `#`를 제거한 검색어가 태그 이름에 포함될 때 반환합니다. `#2026부산여행`은 `2026부산여행`과 `2026부산여행준비` 모두에 일치하며 같은 문구가 memo·가맹점·카드에만 있는 거래는 포함하지 않습니다. 빈 query와 `#`만 있는 query는 일치하지 않습니다. 저장 시 대소문자를 유지하는 규칙과 검색 비교의 소문자 정규화를 구분합니다.

지출 목록 태그 텍스트 클릭은 `#태그이름`을 기존 검색창 초기 query로 전달합니다. 같은 household·지출 유형·active 가시성의 완료된 전체 검색 결과를 기존 합계 계산에 전달하므로 한 거래에 일치 태그가 여러 개 있어도 거래는 한 번만 세며 전체·월별 건수와 금액이 일치합니다. 예를 들어 같은 태그의 120,000원과 28,000원은 2건·148,000원이고 두 번째 거래의 태그를 지운 뒤 Command 성공·원천 갱신을 거치면 1건·120,000원입니다. 기존 모달 종료·logout·가구 전환의 revision 폐기와 원천 조회 실패 처리는 그대로 적용합니다.

## 6. Port 설계

### 6.1 Output Port

| Port | 책임 | Conformance 핵심 |
|---|---|---|
| `LedgerRepository` | 단건·그룹·기간·검색 후보 조회와 persistence mapping | tenant 강제, legacy transactionType=expense, 오류/NoData 구분 |
| `ItemSplitStore` | 항목 분할 원본·직접 파생 항목의 선택 조회와 원자 교체 | split은 원본 ID 한 건, restore는 원본 ID와 `derivedFromTransactionId` 일치 항목만 읽고 같은 선택 집합의 version을 commit 안에서 재검증한다. |
| `MonthlySplitLifecycleStore` | 월 분할 원본·그룹의 선택 조회와 원자 교체 | 신규·기존 분할은 원본 한 건 이하, 취소·재구성은 `splitGroupId` 일치 항목과 그 원본만 읽고 전체 원장과 무관한 거래는 조회·재저장하지 않는다. |
| `TransformationLineageStore` | Merge·Unmerge·lineage cancel의 선택 조회와 원자 commit | Merge·Unmerge는 명시된 transaction/capture-lineage/merge-leaf ID만 조회하고 가구별 canonical 단일 조회와 commit 안의 동일 선택 집합·새 aggregate ID 재검증을 적용한다. Cancellation도 대상 captureLineageId의 current transaction ref에서 도달 가능한 활성 영향 graph만 선택 조회하고 commit 안에서 같은 graph를 재검증한다. 이 graph의 active 공유 merge에 ID·lineage snapshot이 부족하면 무변경 거부하되, graph 밖의 관련 없는 거래와 deleted·superseded 과거 `mergedFrom` 감사 이력은 취소 precondition으로 사용하지 않는다. |
| `LedgerUnitOfWork` | Transaction, claim, receipt, Outbox 원자 commit | callback 2회, create 경합, rollback |
| `CategoryReferencePort` | categoryId 활성·사용 가능 상태 확인 | NotFound/Inactive/RetryableFailure 구분 |
| `Clock` / `IdGenerator` | manual time, ID, occurredAt | 고정·순차 fixture |
| `OutboxAppendPort` | immutable Ledger Event append | producer/type/version 검증 |
| `LedgerReadContractPort` | 공개 read schema와 cursor query | 결정 정렬, Rules, index |
| `LedgerSearchRequestPort` | Web Query cancellation·request revision | A/B 역전, close·logout 뒤 완료 |
| `ObservabilityPort` | command/group/claim trace와 metric | 금액·메모·카드 전체값 로그 금지 |
| `PurgeParticipantPort` | Ledger 소유 데이터의 결정적 page 삭제 의도 | 같은 checkpoint 재호출 안전 |

`LedgerRepository`와 Firestore transaction handle은 `public.ts`에 export하지 않습니다. Payment Capture와 Recurring은 공개 Application Port만 사용합니다.

### 6.2 Context-private participant

`RecordRecurringTransactionParticipant`와 `PrepareLedgerPurgePage`는 Household Finance Workflow 전용입니다. 다음만 반환합니다.

- 검증된 변경 의도
- 필요한 precondition/version
- 생성할 Event draft
- typed validation/conflict 결과

participant가 직접 commit하거나 Infrastructure transaction 객체를 노출하지 않습니다.

Recurring 쪽 `ProcessRecurringPlanParticipant`, Ledger 쪽 `RecordRecurringTransactionParticipant`, `ProcessRecurringMonthReceipt`, `TransactionRecorded.v1`과 `RecurringPlanProcessed.v1`의 이름은 `ProcessRecurringMonthWorkflow` 계약 전체에서 동일하게 사용합니다.

## 7. 저장·트랜잭션·동시성

### 7.1 논리 저장 모델

`source`는 생성 경로로 수동·정기 또는 실제 자동 수집 출처를 보존합니다. `cardType`은 표시할 카드 구분으로 `manual`, `recurring`, `captured`를 사용합니다. 정기지출의 부분 수정은 `recurringPlanId`·`recurringTargetMonth`와 두 구분을 유지합니다. 클라이언트의 수정 필드로 받지 않습니다. [생성·수정·재조회 검사](../../../../../../functions/test/integration/firebase/firebase-finance-command-adapters.integration.test.ts)는 메모와 태그를 고친 뒤 응답·조회·저장 문서를 대조합니다. 기존 합치기 해제 시 공통 카드 정보를 사용하는 DEC-010과 구형 문서에서 `source=recurring`을 우선 표시하는 REC-002를 유지합니다.

[공통 저장 매핑](../../../../../../functions/src/adapters/firebase/ledger/ledgerDocumentMapping.ts)은 자동 결제와 금액·회계일·시각·카테고리의 신구 필드 쌍만 공유합니다. [자동 수집 경로](../../../../../../functions/src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence.ts)는 가맹점 원문, 결제 연결 정보, 최초 외화 환산액, 취소 및 알림 정책을 계속 관리합니다.

| 데이터 | 목표 key | 비고 |
|---|---|---|
| Transaction | `households/{householdId}/ledgerTransactions/{transactionId}` | schemaVersion, lifecycleState(active/superseded/deleted), deletedAt?, optional localCurrencyType, aggregateVersion, server timestamps; merged 거래는 평탄한 `mergeLeafIds`, `intermediateMergeHistoryIds`와 원본 표시 snapshot을 보존; deleted에는 자동 TTL 없음 |
| Capture lineage | `households/{householdId}/ledgerCaptureLineages/{lineageId}` | immutable origin/capture evidence, active·superseded transaction refs, aggregateVersion; 취소 뒤 최소 tombstone |
| Capture claim | `households/{householdId}/ledgerDedupKeys/{fingerprintHash}` | fingerprintVersion, lineageId, claimedAt, canceledAt?; 취소 뒤에도 재생성 차단 |
| Command receipt | context별 receipt 경로 | payloadHash, typed result, expiresAt |
| Outbox | 공통 `OutboxAppendPort` | 물리 경로를 모듈이 알지 않음 |

Monthly split은 각 파생 Transaction에 groupId, installmentIndex, installmentCount, groupVersion을 저장하고 원본 Transaction은 superseded로 보존합니다. Merge도 모든 원본을 superseded로 보존하고 파생 거래에 immutable lineage refs를 연결합니다. DEC-010의 원복 표시 정책은 보존된 원본을 같은 ID로 재활성화할 때 적용하며 외부 Read Model에는 active 표시 정보만 노출합니다.

tags는 같은 Canonical Transaction 문서의 선택 문자열 배열이며 별도 태그 collection·전역 사전·색상 metadata를 저장하지 않습니다. 기본 CRUD, item split, monthly split, transformation 저장소 Mapper 모두 읽기와 쓰기에 배열을 포함합니다. 기존 문서의 필드 생략을 허용하므로 필수 backfill·memo migration·새 schema version은 필요하지 않습니다. 검색은 기존 전체 원천을 메모리에서 필터하므로 태그용 index도 추가하지 않습니다. 태그를 모르는 기존 클라이언트의 누락 patch는 보존되지만 새 태그 입력 UI는 태그를 처리하는 서버가 먼저 준비되어야 합니다.


### 7.2 transaction 행렬

| 작업 | 같은 transaction의 변경 |
|---|---|
| Manual create | Transaction + receipt + `TransactionRecorded.v1` |
| Captured create | Capture lineage + fingerprint claim + Transaction + receipt + Event |
| Update/Delete | Transaction version 변경 또는 deleted 전이 + receipt + Changed/Deleted Event |
| Split/Reconfigure | 원본 superseded 전이·기존 그룹 전체 + 새 그룹 전체 + lineage refs + receipt + Event 집합 |
| Merge/Unmerge | 모든 원본 superseded/active 전이·파생 거래 + lineage refs + receipt + Event 집합 |
| Captured lineage cancel | 대상 lineage 원본·파생 전체 삭제 + 공유 merge의 다른 원본 복원 + canceled lineage/claim tombstone + receipt + Event 집합 |
| Explicit notify | Transaction request metadata + receipt + `HouseholdNotificationRequested.v1` |

Firestore write limit을 넘을 가능성이 있으면 transaction 시작 전에 `ValidationError(GROUP_TOO_LARGE)`를 반환합니다. 정확한 최대값은 Infrastructure limit을 반영한 `LedgerGroupWriteLimitPolicy` 설정으로 테스트하며 Domain에 Firebase 숫자를 넣지 않습니다.

### 7.3 동시성

- 수동 등록·수정·분류 변경·삭제·알림 요청은 라우터가 먼저 쓰기 권한을 확인합니다. [원장 저장소](../../../../../../functions/src/adapters/firebase/ledger/firebaseLedgerCommandRepository.ts)는 저장 트랜잭션을 시도할 때마다 원장·완료 기록과 함께 UID 전역 claim을 읽습니다. [동일한 접근 정책](../../../../../../functions/src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure.ts)으로 가구·멤버·활성 상태와 `household.write`를 대조합니다. claim이 없는 구형 가구는 같은 트랜잭션에서 가구와 UID별 Membership을 읽습니다.
- 항목 분할·복원, 신규·기존 월 분할·취소·재구성, 합치기·해제는 [거래 변환 완료 기록](../../../../../../functions/src/adapters/firebase/ledger/firebaseLedgerTransformationReceipts.ts)을 원본과 파생 거래를 확정하는 트랜잭션에서 자격과 함께 읽습니다. 분할은 변경 대상 거래도 한 번에 읽습니다. 라우터는 멱등 키로, 변환 저장소는 기존 기능별 경로에서 가구 및 명령 ID로 이전 결과를 찾습니다. 두 경로 모두 현재 자격과 완료 당시 자격이 일치해야 성공 결과를 돌려줍니다.
- 자격 세대를 저장하기 전의 완료 기록은 기존 경로와 키로 조회합니다. 현재 전역 claim의 생성 시각보다 이전에 만들어진 기록은 제거·복구 전의 결과일 수 있어 반환하지 않습니다.
- 소속 문서의 생성 시각·경로·가구·멤버·버전을 해시한 값으로 제거·복구 전후의 자격을 구분합니다. 새 완료 기록에 이 값을 남기고, 원장과 공통 라우터 양쪽의 기존 성공 반환도 트랜잭션에서 현재 자격과 대조합니다. 명령 ID와 멱등 키가 다른 경우도 포함합니다. [제거·복구 경합 검사](../../../../../../functions/test/integration/firebase/firebase-ledger-membership.integration.test.ts)와 [저장 콜백 재시도 검사](../../../../../../functions/test/adapters/firebase/ledger-mutation-read-efficiency.test.ts)에서 성공 건수, 원본 보존과 후속 이벤트를 확인합니다.
- 모든 수정 작업은 aggregateVersion 또는 version map precondition을 사용합니다.
- fingerprint claim은 create-only 경합으로 한 CaptureLineage만 허용하며, 구조 변경은 같은 lineage의 current transaction refs만 version 조건으로 바꿉니다.
- group 작업 중 한 문서라도 version이 달라지면 전체 Conflict입니다.
- 구조 변경은 관련 Transaction, group metadata, capture lineage의 version map을 모두 precondition으로 사용합니다.
- capture lineage 취소는 대상 graph와 공유 merge의 모든 lineage version을 precondition으로 사용하며 한계 초과 시 실행 전에 거부합니다.
- callback 재실행에도 ID, receipt, Event ID는 사전 생성된 결정값을 사용합니다.
- 외부 side effect는 commit 뒤 Outbox Dispatcher가 수행합니다.

### 7.4 단일 원본 전환과 기존 자료 보존

Web의 월 구독·검색·지출 통계 및 모든 서버 거래 생성·수정·분할·합치기·취소는 `households/{householdId}/ledgerTransactions`만 사용합니다. 날짜 Query는 `accountingDate` 필드와 해당 index를 사용합니다. 기존 `expenses`와 병합 조회하거나 함께 쓰지 않습니다. receipt·capture lineage·claim·Outbox의 원자성은 유지합니다.

전환 전에 운영 도구가 양쪽 거래 금액·날짜·유형·카테고리·메모·버전과 분할/합치기 이력을 대조하고 누락된 호환 메타데이터만 보강합니다. 삭제·superseded 원본 및 이전 구성원의 생성자 ID는 감사 이력이므로 유지합니다. 존재하는 canonical 업무 값을 임의로 덮거나 이전 원본을 삭제하지 않습니다.

Canonical `cardDisplay`는 `삼성(1876)` 또는 `수동`처럼 완성된 표시 문자열입니다. 이전 `cardLastFour`가 전체 표시 문자열이었던 경우에도 끝 번호를 담는 canonical 필드를 덮지 않습니다. `transactionType` 누락은 expense로, lifecycleState 누락은 active로 읽는 문서 내 호환은 유지하지만 다른 저장소로 fallback하지 않습니다. `deleted`·`superseded`·`deletedAt` 문서는 일반 목록·검색·합계에서 제외합니다.

구형 PWA는 갱신하고 Android는 새 APK를 설치한 뒤 사용을 재개해야 합니다. 운영 순서와 검증 증거는 [저장소 통합 기록](../../../../../operations/storage-consolidation-2026-09-18.md)에 기록합니다.

## 8. Event·Projection·외부 연동

### 8.1 생산 Event

| Event | 최소 payload | 소비자 |
|---|---|---|
| `TransactionRecorded.v1` | transactionId, type, amount, accountingDate, categoryId, source, originChannel, creatorMemberId, aggregateVersion | Budget, Notifications, Reporting |
| `TransactionChanged.v1` | transactionId, 변경 전·후 projection fact, aggregateVersion | Budget, Reporting |
| `TransactionDeleted.v1` | transactionId, 마지막 projection fact, aggregateVersion | Budget, Reporting |
| `CapturedLineageCancelled.v1` | canceled lineage opaque ID, 삭제 transaction projection facts, 복원 transaction projection facts | Budget, Reporting |
| `HouseholdNotificationRequested.v1` | transactionId, requesterMemberId, requestedAt | Notifications |

Event payload는 projection 조정에 필요한 최소 금액·날짜·category 사실만 포함하고 memo·카드 전체값 같은 불필요한 개인정보를 제외합니다. group operation은 동일 correlationId 아래 각 확정 Transaction Event를 기록합니다.

태그 변경도 기존 Recorded/Changed 및 구조 변경 Event·receipt 경계를 사용하며 태그 전용 Event를 만들지 않습니다. 검색·태그 텍스트 표시는 Canonical read model을 소비하므로 Event payload·capture claim·취소 tombstone에 태그 문자열을 복제할 필요가 없습니다. 기존 소비자의 필수 필드와 Event version은 유지합니다.

### 8.2 조회와 Projection

웹은 HTML에서 화면 비율에 맞는 배경 한 장과 곰돌이 그림을 미리 요청한다. 지출·수입 홈에서는 `StartupHandoff`가 시작 화면 한 개를 유지하고 인증과 원장 조회는 각각 대기 여부만 알린다. 두 단계가 교대할 때 그림·제목을 다시 만들거나 애니메이션을 재시작하지 않는다. Android가 첫 문서에 전달한 유효한 표시 경과 시간과 문서 경과 시간을 합쳐 3초 중 남은 시간만 기다린다. Android 경과 시간 신호가 없으면 웹 기준으로 3초를 적용한다. iPhone 홈 화면 앱은 문서 탐색 시작부터 지난 시간(`performance.now()`)을 3초에서 뺀다. 이미 3초가 지났으면 데이터가 준비되는 즉시 홈을 표시한다. `StartupHandoff`는 다음 프레임에서 대기가 끝난 것을 확인해 시작 화면을 내린다. 새 경과 시간 신호나 [기존 APK의 지원 신호](../../../../../operations/startup-native-handoff-2026-10-15.md)가 있고 브리지가 연결됐을 때만 `startup.content-ready`를 한 번 돌려준다. 인증에서 원장 로딩으로 바뀌거나 로그인 코드를 기다리는 중에는 완료를 알리지 않는다.

첫 홈은 상단 밤하늘 그림 아래에 같은 높이와 색의 그라데이션을 깐다. 그림을 늦게 받거나 받지 못해도 흰 제목 뒤가 밝아지지 않으며, 그림 수신 때문에 홈 표시를 늦추지 않는다.

Android WebView와 iPhone 홈 화면 앱은 첫 HTML과 React가 같은 기준으로 내부 이동을 판별한다. 같은 출처의 화면 이동과 뒤로가기·앞으로가기는 시작 그림과 점, 최소 대기를 생략한다. Android에서 앱이 첫 실행 신호를 보냈거나 직접 새로고침한 경우에는 기존 시작 화면을 유지한다. iPhone 홈 화면 앱은 새로고침에도 최소 대기를 생략한다. 알림으로 기존 창을 이동해 출처가 없을 때는 같은 창에 저장한 직전 `pagehide`와 새 문서 탐색 시작 시각의 차이가 10초 미만인 경우에만 이어서 연다. 화면 읽기 안내는 유지하고 1.2초 이상 기다리면 상태 문구를 표시한다. 이 판정으로 인증이나 조회 범위를 복원하지 않는다.

- 브라우저 Web·PWA·Android WebView의 월·연 원장 목록은 Ledger가 소유한 같은 공개 Firestore Read Contract를 실시간 구독합니다. 검증된 SessionScope의 `householdId`와 시작일·종료일을 `householdId + date` 복합 index에 전달하고, 거래 유형과 lifecycle 가시성은 같은 Read Adapter가 적용합니다.
- 월 원장의 물리 구독과 낙관적 Projection scope는 app shell이 소유한 `{sessionGeneration, householdId, year, month}` 하나입니다. 이 원본은 지출과 수입을 함께 보관하고 각 화면은 `transactionType`으로 메모리 파생합니다. 같은 월에서 지출과 수입을 전환하거나 홈·자산·통계·설정 등 내부 route를 이동할 때 listener를 해제하거나 원본을 비우거나 서버 snapshot을 다시 기다리지 않습니다. 연도·월·가구·SessionScope가 바뀌거나 로그아웃할 때 기존 구독을 종료합니다. `permission-denied`로 listener가 종료되면 원본은 유지하고 Session 권위 해석이 같은 scope를 반환할 때 read epoch로 다시 열며, first visit·다른 scope가 확정될 때만 원본과 Projection을 폐기합니다.
- 앱 첫 가계부 화면은 월 원장 localStorage snapshot을 읽거나 쓰지 않습니다. Firestore listener는 metadata 변경을 포함해 구독하고 최초 `fromCache=true` 결과를 건너뛴 뒤 서버 snapshot부터 `accountingDate DESC, localTime DESC, transactionId DESC` 정렬 Policy로 표시합니다.
- `StartupScreen`은 공통 겨울 그림·가구명·부제를 분리하여 두 가구 모두 같은 Web/PWA·APK를 사용합니다. 이름은 `HouseholdContext.household.name`을 우선하고, context 이름이 없으며 `sessionState === 'resolving'`일 때만 기존 `signedInMembershipCache`의 마지막 확인 가구명을 사용합니다. `useSyncExternalStore`는 이름 문자열만 snapshot으로 반환하며 같은 문서의 cache 저장·삭제 알림과 다른 문서의 `storage` 이벤트를 구독합니다. 서버 HTML의 제목에는 앱 이름 `모두의 가계부`를 표시합니다. 현재 가구명이나 복원 중 허용된 cache 이름이 있으면 이를 우선하고, 사용할 이름이 없으면 앱 이름을 유지합니다. iOS의 공용 시작 이미지는 곰과 앱 이름, 부제, 점을 함께 담습니다. 새 시작 이미지 주소 `brand-v3`와 기존 `santa`·`sled`·`night`·`brand`·`brand-v2` 주소는 같은 크기의 제목이 포함된 JPEG를 제공합니다. 지원되는 세로 화면의 iPhone에서 인증된 본인 가구의 첫 홈이 표시되면, 기기에서 제목만 가구명으로 바꾼 이미지를 만들어 다음 실행용으로 제안합니다. 가구명 그림을 디코딩하고 크기를 확인한 뒤 해당 규격의 시작 이미지 주소를 교체합니다. 같은 화면에 공용 그림과 가구명 그림을 동시에 지정하지 않습니다. 준비 중이거나 실패하면 공용 주소를 유지합니다. 로그아웃·관리자 조회·가구 변경 시 작업을 중단하고 공용 주소를 복원합니다. 가구명이나 개인화 그림을 서버에 보내거나 웹 저장소에 따로 기록하지 않습니다. iOS가 이미 저장한 시작 이미지의 갱신과 개인화 이미지 선택은 기기에서 결정합니다. 설치 앱의 테마와 시작 배경은 밤하늘색으로 맞추고, 첫 표시 모드를 정하는 동안에도 같은 색을 유지합니다. 지원하는 세로 iPhone은 같은 화면 크기에서 홈이 열린 뒤 확인한 상단 여백을 다음 실행에 사용합니다. 로딩 중 창 하단이 움직여도 그림과 글자는 이 위치에 고정하며, 저장된 여백이 없을 때만 기기와 창의 높이 차이를 사용합니다. iOS 세로 화면은 실제 창 상단에 같은 좌표의 밤하늘을 고정해 WebKit이 상태 표시줄 색을 판단할 때 사용하도록 합니다. 홈에는 이 배경을 남기지 않습니다. 시작 이미지와 같은 기기 규격의 CSS 미디어 쿼리가 실제 화면 크기를 다시 평가하므로 첫 스크립트가 읽은 임시 창 크기에 의존하지 않습니다. 긴 가구명은 한 줄로 줄여 그림이 움직이지 않게 합니다. 첫 HTML에서 관리자·앱 내부 이동 여부를 먼저 판별합니다. 설치한 iPhone 앱이 새로 시작할 때는 같은 밤하늘 배경을 유지하고 가구명에는 기기 글꼴을 사용합니다. 지원하는 세로 iPhone은 Safari와 같은 Pretendard 굵기 580으로 그린 부제를 시작 이미지에 담고 웹 로딩이 끝날 때까지 같은 위치에 표시합니다. 설치 앱의 첫 홈에서는 외부 스타일을 기다리는 동안에도 첫 HTML의 그림과 가구명을 표시합니다. 화면 읽기와 이미지 로드 실패에 대비해 실제 부제 문구도 유지합니다. 버전이 붙은 공용 시작 이미지만 7일간 캐시할 수 있습니다. `StartupScreen`은 제목·부제·곰 그림 자리를 모두 준비하고 `pending` 동안 함께 숨깁니다. 첫 동기 스크립트가 표시할 가구명을 읽습니다. 지원되는 세로 iPhone의 설치 앱은 HTML이 나뉘어 도착해도 공용 시작 이미지의 제목 구간에 해당 가구명을 표시합니다. 이름이 없으면 공용 이미지의 앱 이름을 유지합니다. 제목과 그림 자리가 준비되면 같은 이름을 `textContent`로 옮기고 임시 속성을 제거합니다. `brand`에서는 곰 미리보기와 두 줄, 하단 점을 함께 표시합니다. 설치형 iOS 화면에서는 곰에 별도 색상 필터를 적용하지 않습니다. CSS `order`로 그림 → 이름 → 부제 순서를 유지하고 원본 `Image`가 로드되면 같은 자리의 미리보기를 제거합니다. 초기 스크립트와 hydration은 동일한 표시용 reader를 사용하며 저장 형식·active Membership·일치하는 가구 ID와 이름만 확인합니다. 인증 scope 복원은 기존 전체 decoder와 UID 검증을 그대로 사용합니다. 제목의 로컬 텍스트 차이와 해당 script의 서버·클라이언트 minifier별 함수 직렬화 차이만 `suppressHydrationWarning`으로 제외하고 나머지 hydration 오류는 허용하지 않습니다. 스크립트는 서버 HTML 파싱 때 실행하고 클라이언트 재표시·갱신은 기존 store가 담당합니다. CSP는 최종 HTML에 직렬화된 스크립트의 정확한 hash를 계속 사용합니다. 다른 UID·확정 signed-out에서는 이전 cache를 지우며 관리자 조회 선택이 있으면 일반 가구 cache 이름을 숨깁니다. 일반 사용자의 첫 방문·확정 로그아웃·오류·cache 누락·손상·저장소 접근 거부에서는 이전 가구명을 표시하지 않고 앱 이름을 사용합니다. 이름 hint로 SessionScope를 만들거나 인증·금융 조회를 시작하지 않으며 별도 이름 cache·조회·Bridge를 추가하지 않습니다. 실제 production build 회귀는 이름 스크립트 직전에 임시 외부 blocking script를 삽입하여 파서를 멈추고 JS 청크를 보류합니다. 그림의 선행 표시와 인증·Firestore 요청이 없음을 확인한 뒤 blocking script가 실행 즉시 자신을 제거하고 청크를 해제하여 첫 그림 frame의 이름·정상 hydration·기존 홈 표시를 검증합니다. 별도 진단에서 수행한 실제 HTML 분할 전송과 이 파서 중단 회귀를 구분합니다.
- 시작 화면은 겨울 밤 배경에 그림과 가구명, 부제를 배치하고 점 세 개를 하단 안전 영역 위에 둡니다. iPhone 홈 화면 앱은 눈·별똥별·마을 불빛 효과 없이 점까지 정지한 그림을 유지합니다. 그 외 환경에서 움직임이 허용되면 3초 동안 눈이 내리고 점은 1초 주기로 움직입니다. 최소 표시시간은 인증·조회와 동시에 흐릅니다.
- 지출·수입 홈의 필수 데이터가 먼저 준비되면 남은 시간에 홈의 곰돌이·달력 종·등불 이미지를 미리 요청합니다. 로그인 화면이 필요한 것으로 확인되면 해당 화면 코드만 미리 불러옵니다. 이 준비 작업은 추가 가계부 조회를 만들지 않으며 완료 여부를 화면 표시 조건으로 사용하지 않습니다.
- 앱 첫 가계부 route는 `LedgerPage`에서 월 원장·카테고리·홈 카드 설정의 서버 수신과 선택된 연간 합계를 모두 기다린 뒤 헤더·카드·달력을 함께 표시합니다. 기존 병렬 조회와 월 원장 수신 뒤 연간 구독은 유지하며 새 직렬 요청은 만들지 않습니다. `useHomePreferences.ready`는 같은 가구 문서의 서버 결과를 받았는지 나타내며 문서 없음도 정상 결과입니다. `HouseholdGuard`와 `LedgerPage`는 같은 `AppLoadingScreen`을 사용해 인증 확인부터 필수 데이터 준비까지 승인한 로고·문구의 동일한 브랜드 로딩 화면을 유지합니다. 이미지는 서버 HTML부터 우선 로드하고 화면 안에 비율을 유지해 배치하며, 접근성 안내를 보존합니다. 이미지 로드 완료를 데이터 준비 조건에 추가하지 않습니다. 첫 화면의 최소 대기와 인증·조회를 병렬로 진행하고, 실제 홈은 데이터 준비와 최소 대기가 모두 끝나면 표시·계측합니다. 느린 조회 뒤 추가 대기를 붙이지 않으며 인증·조회 실패는 최소시간과 무관하게 즉시 표시합니다. 같은 문서의 재조회·내부 이동에서 최소시간을 다시 시작하지 않습니다. 두 구간 사이에 빈 화면이나 다른 안내 화면을 만들지 않습니다. 0원·빈 원장 NoData도 준비 완료이고 실패는 전체 오류·재시도를 표시합니다. LedgerPage는 인증된 가구의 첫 데이터 대기에만 20초 timer 하나를 둡니다. 일부 원본 수신으로 timer를 다시 시작하지 않으며 가구 전환·인증 해제·화면 준비·unmount에서 정리합니다. 초과하면 기존 오류·새로고침 재시도를 표시하고 성공 paint는 기록하지 않습니다. 조회 자체를 취소하지 않으므로 이후 전체 준비가 끝나면 같은 화면에서 정상 홈으로 복구합니다. 한번 표시한 가구의 후속 갱신에는 이 timer를 적용하지 않습니다. 표시 완료한 가구 ID만 컴포넌트 상태로 기억해 같은 가구의 후속 월 이동·재조회에서는 화면을 유지하고 가구 전환·인증 해제에서 초기화합니다. `useLedgerHomeReadiness`의 paint 계측은 실제 화면이 표시된 경우에만 예약합니다. 아직 준비되지 않은 값을 0이나 과거값으로 확정하지 않습니다.
- 위 세 데이터가 모두 준비된 뒤 idle 시점에는 선택 월의 이전·다음 월 원장을 `getDocsFromServer` 일회성 조회로 받아 `{SessionScope, year, month}` 메모리에만 보관합니다. 인접 월에는 listener를 열지 않습니다. 월 이동 시 보관한 서버 결과를 즉시 base로 표시하고 기존 월 listener를 종료한 뒤 새 선택 월 listener 하나를 열어 최신 snapshot으로 교체합니다. 예를 들어 7월에서 8월로 이동하면 이미 보관한 7월은 다시 사전 조회하지 않고 9월만 보충합니다. 사전 조회 실패는 선택 월 조회를 실패시키지 않으며 가구·SessionScope 변경과 로그아웃에서 모든 인접 월 힌트를 폐기합니다.
- Android QuickEdit나 다른 Activity에서 WebView로 복귀하면 인증 token 갱신 주기와 별개인 Ledger 전용 읽기 epoch를 즉시 증가시켜 현재 월 원장·연 원장 listener만 다시 엽니다. 자산·카테고리·통계 등 다른 Context의 조회는 이 복귀 이벤트 때문에 다시 실행하지 않습니다. 같은 가구·같은 조회 범위에서 재연결하는 동안에는 마지막 서버 snapshot과 `ready` 상태를 유지하고, 새 listener의 `fromCache=true` 결과로 화면을 비우지 않으며 다음 서버 snapshot에서 원자적으로 교체합니다. 재연결에 실패해도 기존 원장은 유지하되 최신 상태 확인에 실패했다는 저하 상태를 숨기지 않습니다.
- 생성·수정·삭제 Command를 보내는 순간 client의 Ledger 낙관적 Projection에 변경을 반영합니다. Merge는 기존 target을 update하지 않고 target/source delete overlay와 operation key로 결정한 새 merged ID의 create overlay를 함께 적용합니다. 서버의 Canonical Command 결과와 이어지는 실시간 snapshot으로 확정·수렴하며, 응답 ID 불일치·typed rejection·version conflict이면 해당 구조 변경의 overlay 전체를 rollback하고 `AppDialogProvider`로 안내합니다. 성공 뒤 기간 목록을 별도 조회하거나 focus·visible 이벤트 및 30초 polling으로 재조회하지 않습니다.
- Ledger 낙관적 Projection은 `householdId` scope별로 격리합니다. 월·연간·통계·검색처럼 같은 가구에서 동시에 열린 모든 구독은 같은 mutation을 관찰하되, 다른 가구의 pending·committed overlay는 절대 합성하지 않습니다.
- 로그아웃·가구 전환으로 `SessionScope`를 해제할 때 모든 Ledger base와 pending·committed overlay를 폐기합니다. 이전 session의 늦은 Command 응답은 폐기된 mutation ID에만 귀속되며 새 session Projection에 다시 주입하지 않습니다.
- 날짜·검색어 등 query 경계를 이동하는 수정은 원래 query에서 즉시 제거하고 새 query에 즉시 추가합니다. 원래 범위와 목적 범위의 실시간 snapshot이 각각 새 version 또는 범위 이탈을 확인할 때까지 Canonical overlay를 유지합니다.
- Update·Category 성공 응답에 없는 카드 출처, local currency 표시, split group, merge 복원 snapshot 같은 Read Model 필드는 직전 projected entity에서 보존합니다. 서버가 반환한 수정 필드와 version을 우선 적용하고, 전체 실시간 snapshot을 받은 뒤 그 snapshot으로 수렴합니다.
- 검색 refresh는 요청 revision을 사용하여 keyword·scope 변경 전의 늦은 응답을 폐기합니다. 검색 화면도 서비스가 확정한 Canonical overlay를 사용하며 client에서 version이나 성공 결과를 추측해 base snapshot으로 기록하지 않습니다.
- Budget와 Reporting은 Event 소비 Projection이며 Ledger Repository를 import하지 않습니다.
- Read Contract는 schemaVersion, index, 결정 정렬, Membership Rules를 명시합니다.
- `TransactionDeleted.v1`을 반영한 Projection과 직접 조회 Adapter 모두 deleted 거래를 제거하며, 다음 조회에서 Canonical active 집합으로 수렴합니다.
- 공유 실시간 listener 오류는 무한 loading으로 남기지 않고 client의 failed 상태로 전달합니다. 이미 성공한 snapshot이 있으면 일시 실패로 기존 화면을 지우지 않습니다. `permission-denied`는 일반 transient 오류로 축약하지 않고 Session Application의 cache 무효화·권위 재해석 경계로 전달하되, 같은 scope 여부가 확정될 때까지 마지막 in-memory 원장은 유지합니다.

### 8.3 외부 연동

FCM·Android broadcast·QuickEdit·HTTP Provider는 Ledger transaction에서 호출하지 않습니다. Payment Capture와 Recurring의 동기 호출은 공개 Port이며, Notifications와 Read Side는 Outbox Event를 at-least-once로 소비합니다.

## 9. 오류·보안·관측성

### 9.1 안정 오류 코드

| 분류 | 코드 예 |
|---|---|
| 입력 | `AMOUNT_NOT_POSITIVE_INTEGER`, `MERCHANT_REQUIRED`, `INCOME_ITEM_REQUIRED`, `MONTHS_BELOW_TWO` |
| 태그 | `TAGS_INVALID`(배열·원소 형식), `TAG_TOO_LONG`(정규화 후 태그별 30 code points 초과), `TOO_MANY_TAGS`(중복 제거 후 10개 초과) |
| 참조 | `CATEGORY_NOT_FOUND`, `CATEGORY_INACTIVE`, `TRANSACTION_NOT_FOUND` |
| 그룹 | `SPLIT_SUM_MISMATCH`, `GROUP_TOO_LARGE`, `LINEAGE_TOO_LARGE`, `GROUP_VERSION_MISMATCH`, `MERGE_LEAF_OVERLAP`, `MERGE_ANCESTRY_CYCLE`, `LINEAGE_VERSION_MISMATCH` |
| 정책 | `MERGE_EXPENSE_ONLY`, `RESTORATION_SNAPSHOT_INCOMPLETE` |
| 충돌 | `VERSION_MISMATCH`, `IDEMPOTENCY_PAYLOAD_MISMATCH` |
| 계약 | `UNSUPPORTED_CONTRACT_VERSION`, `UNSUPPORTED_FINGERPRINT_VERSION` |

Duplicate는 실패 문자열이 아니라 existingTransactionId를 가진 typed Result입니다.

태그 검증 오류는 도메인 내부의 validation/contract failure를 handler가 `HouseholdCommandRejection(code, false)`로 변환합니다. Router 내부 Result는 `COMMAND_FAILED`와 `details.domainCode`이지만 [callable response Mapper](../../../../../../functions/src/bootstrap/firebaseHouseholdCommand.ts)는 이 domainCode를 실제 wire `result.error.code`로 내보냅니다. 예를 들어 최종 응답은 아래와 같으며 HTTP/callable의 `invalid-argument` 예외로 해석하지 않습니다. Web Command Client는 이 rejected 결과를 같은 code·retryable을 가진 `HouseholdCommandError`로 전달합니다.

```json
{
  "contractVersion": "household-command-response.v1",
  "commandId": "expense-trip-1",
  "result": {
    "kind": "rejected",
    "error": {"code": "TOO_MANY_TAGS", "retryable": false}
  }
}
```

태그 입력 오류는 수정 없는 자동 재시도 대상이 아닙니다. 무변경 거절의 `write 0건`은 Canonical 원장·Ledger Event·업무 claim에 적용하며 Router가 구조 명령의 거절 결과를 멱등성 receipt에 기록하는 것까지 금지한다는 의미가 아닙니다. 인증·tenant·version·동일 key의 다른 payload·저장 장애의 기존 오류 코드는 태그 입력 오류로 치환하지 않습니다.

### 9.2 보안

- 모든 Command와 민감 Query는 Actor household와 capability를 서버에서 검증합니다.
- Canonical write, fingerprint claim, receipt, outbox는 client direct write를 거부합니다.
- Read Contract는 같은 household Membership에 필요한 필드와 query만 허용합니다.
- creatorMemberId는 Actor 또는 검증된 SystemActor에서만 설정합니다.
- 다른 가구의 transactionId/groupId를 사용하면 NotFound로 정보 노출을 최소화합니다.
- 로그에 memo, 전체 카드 정보, merchant 원문을 기본 기록하지 않습니다.
- tags에도 행사·여행 등 사적 내용이 들어갈 수 있으므로 일반 로그·trace에 태그 문자열을 추가하지 않습니다. 태그 필드가 있는 명령도 로그인·현재 household Membership·write 권한과 expectedVersion을 기존과 동일하게 검증하며 별도 client direct write 권한을 열지 않습니다.

### 9.3 관측성

commandId, correlationId, operation kind, transaction/group ID, aggregateVersion, result code, transaction retry 횟수, Event 수를 구조화 기록합니다. 금액은 운영 metric에 필요할 때만 권한 있는 집계로 처리하고 개별 금융 내용을 일반 로그에 남기지 않습니다. Outbox delivery와 거래 commit 상태는 별도 trace span입니다.

## 10. 목표 패키지 구조

아직 없는 경로는 `목표`입니다.

```text
functions/src/contexts/household-finance/ledger/
  domain/
    transaction/
    splitting/
    merging/
    policies/
  application/
    commands/
    queries/
    participants/
    ports/in/
    ports/out/
  adapters/
    out/firestore/
    out/legacy-firestore/
  public.ts

functions/src/contexts/household-finance/workflows/
  process-recurring-month/

web/src/features/ledger/
  application/
  adapters/functions-api/
  adapters/firestore-read-model/
  presentation/
  public.ts
```

Domain은 Firebase·React를 import하지 않습니다. 다른 기능은 `ledger/public.ts`만 import하며 collection name과 Mapper를 알지 않습니다.

## 11. 테스트 설계

### 11.1 계층별 suite

- Domain Unit: 양의 정수, income normalization, DEC-001, 월말 날짜, item 합계, merge snapshot, 검색 alias.
- Application: 권한, category Port 실패, receipt replay/conflict, group rollback, typed Result/Event.
- Contract: manual/captured/recurring DTO 분리, Result와 Event version fixture.
- Repository Conformance: legacy Mapper와 V2 Adapter의 query·version·NoData 의미.
- Emulator: fingerprint 동시 경합, group transaction 실패, callback 2회, Rules·Outbox 원자성.
- Client: 입력 안내, 구독 failed 상태, 성공 commit 후 UI event.
- E2E: 수동 지출/수입, split/merge/cancel, 같은 가구 격리.

### 11.2 요구사항 추적 표

| 요구사항 ID | 테스트 수준 | 테스트 대상 | 핵심 fixture/경계값 | 관찰 결과 | Canonical 테스트 ID |
|---|---|---|---|---|---|
| LED-001 | Contract·Repository·Client | SubscribeMonthlyLedgerSource | transactionType·lifecycleState 누락, deletedAt legacy, 월·기간 양끝, superseded/deleted, 동일 시각 여러 ID, 내부 route·월·scope 전환, NoData·transient/permission-denied listener 실패 | legacy는 expense·active로 호환하되 deletedAt은 제외, route 이동 중 같은 구독 유지, 월·scope 종료에서만 교체·해제, 권한 해석 중 원본 유지·같은 scope epoch 재연결, 날짜·시각·ID 결정 정렬 | T-LED-001 |
| LED-002 | Domain·Application | RecordManualTransaction expense | 공백 merchant, 0/음수/소수, 유효 category | 검증 오류 또는 한 거래·Event | T-LED-005 |
| LED-003 | Domain·Application | RecordManualTransaction income | 빈 itemName, 양의 금액 | merchant/category/memo 정규화 | T-LED-006 |
| LED-004 | Application·Repository | manual metadata | FixedClock, 회계일과 현재 시각 차이 | HH:mm·manual metadata·서버 creator 저장 | T-LED-007 |
| LED-005 | Domain·Emulator·Client·UI | Update/Delete | 허용 필드 전체 patch·active delete, 보류 중 마지막 항목 삭제·중복 제출, 대상 없음·타 가구·0원, stale version, 이미 deleted, 저장 실패·화면 이동 뒤 늦은 성공/실패 | 수정·삭제 편집창과 목록 즉시 반영, 실패 시 원복·오류 확인 후 초안 복구, 이전 응답의 새 편집 간섭 0건; delete는 본문·provenance를 보존한 deleted 전이·deletedAt·version·Event, 실패는 typed 결과와 write 0건 | T-LED-008 |
| LED-006 | Query·Client | GetLedgerSummary | 선택일, 월·연, category, Repository 실패 | 목록·합계 정확, 실패를 0으로 축약하지 않음 | T-LED-009 |
| LED-007 | Application·Outbox | RequestHouseholdNotification | expense/income, requester와 creator 동일·상이, 가구원 1·2·3명, 중복 key, delivery 실패 | expense metadata·Event 한 번, requester 외 전원, 전달 상태 분리 | T-LED-010 |
| LED-008 | Application·Emulator·E2E | 모든 group replacement UoW | 여섯 구조 operation의 권한 없음·타 가구·누락·stale version·commit 실패, 같은 거래 Update·Split 경합 | typed Forbidden·NotFound·Conflict·RetryableFailure와 본문·claim·receipt·Event write 0건, 먼저 commit한 하나만 성공 | T-LED-002 |
| LED-009 | Domain·Application·Emulator | TransformationLineagePolicy·CapturedLineageCancellationPolicy·CaptureDedupClaim | captured item/monthly split·reconfigure·merge/unmerge, duplicate 재수집, 월 그룹 취소·replay, legacy 불완전 lineage | 원본 superseded·전체 증거·같은 ID 원복, 취소 시 대상 전체 삭제·다른 lineage 복원·claim cancelled·tombstone/Event 한 건, 불완전 legacy typed failure | T-LED-003 |
| LED-010 | Domain·Contract·Repository·UI | LocalCurrencyTransactionPolicy·ListLocalCurrencyTransactions | 검증 capture type 있음·없음, 수동 위조, update 변경/제거, 경기·대전·legacy-unknown, single type route, split·merge | 검증 type만 생성·immutable, 선택 type만 상세 표시, legacy 일반 원장 보존, split type 유지, 모호한 merge Conflict | T-LED-004 |
| LED-011 | Domain·Contract·Emulator·UI·E2E | 태그 Policy·manual/update handler·read/command Mapper·지출 폼 | 생략/빈 배열, 공백/#/중복, null·비문자열, 10/11개, 30/31 code points, 기존 한도 초과, 이전 응답, IME·미확정 입력·추천 | 입력 정규화와 typed rejection, 누락 patch·기존 값 보존, 명시적 제거, 실제 저장·재조회, 기존 버전·tenant·멱등성 경계 유지 | T-LED-011 |
| LED-012 | Emulator·Client·E2E | item/monthly split·reconfigure·restore·merge/unmerge 저장소와 낙관적 Projection | 태그 상속/명시/빈 배열, 서로 겹치는 태그, baseDraft 변경, 연속 합치기, 합집합 10개 초과·서버 거절 | 파생 보존·원본별 복원, 합집합 중복 제거, 거절 시 원장·태그 무변경, 낙관적 변경 rollback | T-LED-012 |
| SPL-001 | Domain·Emulator | item Split·restore | 1개, 0원 항목, 합계 불일치, 항목별 표시값, 두 번째 write 실패, 성공 후 원복 | 실패는 원본·claim 유지; 성공은 원본 superseded·파생 active와 증거 보존; 원복은 파생 제거·같은 원본 전체 필드 재활성화 | T-SPL-003 |
| SPL-002 | Domain Unit | monthly Split date/sequence | 2개월, 1월 31일, 윤년 2월 | 2개 이상·월말 보정·순번 표시 | T-SPL-001, T-SPL-002 |
| SPL-003 | Application·Emulator | Split collapse-monthly·captured cancel | group ID·index·count, 파생 항목 version map, 숨겨진 원본, 원본·항목 전체 metadata, 한 문서 version 경합, lineage 취소·replay | 클라이언트는 보이는 파생 version만 전송하고 서버가 원본 version·그룹 완전성을 검증; collapse는 같은 원본 복원, 취소는 원본·그룹 삭제와 claim cancelled, 경합은 그룹 전체 유지 | T-SPL-004, T-LED-003 |
| SPL-004 | Domain·Emulator | reconfigure monthly | 1개월, 새 개월 수, 원본·기존 파생의 전체 필드·상태, 기존 group 경합, 무관 거래 260건 | 기존 항목과 원본 superseded, 새 active group의 증거 보존, 변경 문서만 한 트랜잭션으로 원자 재구성 | T-SPL-005 |
| SPL-005 | Domain Unit | MonthlySplitPolicy | 10,000원/3개월, 나머지 0·1·n-1 | 각 3,333원, 1원 의도적 미반영 | T-SPL-001 |
| SPL-006 | Application·Emulator | monthly-new-manual | memo, creator, manual card metadata, 중간 실패 | 입력 metadata 유지와 한 UoW | T-SPL-006 |
| MRG-001 | Domain·Adapter·Emulator | Merge·NestedMergePolicy·TransformationLineageStore·handler | 대상·leaf 전체 snapshot, 서버 반환 ID, `A+B=M` 직후 `M+C`, unrelated 대량 거래, 겹치는 leaf, cycle, 불완전 graph, version map, UoW 실패·lineage 취소 | 선택 ID만 조회, 새 merged ID·version 반환, 대상 표시·합산, leaf 전체 복원 snapshot·평탄 lineage·중간 history; graph/contract/UoW 오류 rollback; 반환 ID로 연속 merge; 취소 시 비대상 leaf 복원 | T-MRG-001 |
| MRG-002 | Domain·Application·Emulator | 실제 runtime Unmerge·UnmergeRestorationPolicy | 날짜·시각·유형·카드가 다른 leaf 전체 필드, 정상/ID·lineage 없는 legacy snapshot | 같은 leaf ID·원본별 표시/capture 필드와 merged 공통 date·time·type·card type·display card 적용 또는 ContractFailure·무변경 | T-MRG-002 |
| MRG-001·002 | Client·UI | Web optimistic projection·drag/touch coordinator | pending merge, snapshot 전 연속 merge, 성공·Conflict·RetryableFailure, 500ms 경계, 활성화 전 12px/17px 이동, native dragstart, touchcancel, 합성 click | 새 ID 한 건으로 즉시 치환, 중복 drop 차단, 실패 overlay 전체 rollback·AppDialog, 16px 이내 미세 이동 허용·초과 취소, 터치 중 native drag 차단, 활성화 즉시 scroll lock, touchcancel 무명령 정리, 합성 click 한 번만 억제 | T-MRG-003 |
| SEA-001 | Domain·Query | SearchLedger | merchant 대소문자·공백, memo, 카드 증거 변형, 빈 query, 기간 양끝, 타 가구/type/state, 정렬 동률 | 빈 query NoData, 같은 범위 일치만 날짜·시각·ID 최신순 | T-SEA-001 |
| SEA-002 | Domain Unit | LedgerSearchPolicy | 설정 기반 모든 카드사 alias·유형, 끝 4자리, 카드사+정확 번호, x/별표 마스킹 | 특정 카드사 하드코딩 없이 복합 조건 모두 일치 | T-SEA-001 |
| SEA-003 | Query Contract·Client | SearchLedger·LedgerSearchController | cursor/limit 두 page·scope 변경, A slow→B fast, close, logout·가구 변경, mutation 실패·성공 | bounded page 중복·누락 없음, cursor scope 고정, obsolete 응답 폐기, 성공 mutation 뒤 새 revision 재조회 | T-SEA-002 |
| SEA-004 | Domain·Query Contract | LedgerSearchSummaryPolicy·SearchLedger | 여러 월·여러 page, 일치·불일치 카드, source window 변경·조회 한도 | 전체 검색 범위의 총·월별 건수와 금액, 부분 합계 성공 금지 | T-SEA-003 |
| SEA-005 | Client·UI | 기존 Web 검색 원본 준비·matcher | 모달 열기, 입력, 같은 window 재사용, 닫기·session 전환 | 고정 debounce 없이 최신 입력 처리, 원본 공유, 닫힌 모달의 새 조회 없음 | T-PERF-SEARCH-001 |
| SEA-006 | Contract·Client·UI·E2E | 태그 matcher·목록 태그 텍스트·SearchModal·SearchResultList | 일반 부분 query, #앞부분·중간·끝부분·전체 이름, #만 입력, 대소문자, 비슷한 태그·동일 memo, 여러 월, 저장·제거 후 갱신 | 태그 이름에 검색어를 포함하는 거래만 반환, 여러 태그가 일치해도 거래 한 번 합산, 전체·월별 건수/금액 일치, 기존 검색·세션 격리 유지 | T-SEA-004 |

Ledger 요구사항의 Canonical 테스트 ID는 모두 위 추적 표와 계약 테스트 파일에 연결합니다. `describe.skip` 상태는 테스트 본문이 준비됐지만 목표 Input Port 구현과 연결되지 않았음을 뜻하며 통과로 간주하지 않습니다.

태그 테스트의 실제 연결은 [요구사항 코드 근거](requirements.md#9-코드-근거)를 사용합니다. `T-LED-011`은 [서버 Policy 검사](../../../../../../functions/test/unit/expense-tags.test.ts), [폼 계약](../../../../../../web/src/__tests__/features/expenseTagsForm.contract.test.tsx), [read/command 매핑 계약](../../../../../../web/src/__tests__/features/ledgerTagsMapping.contract.test.ts)과 [Firebase Adapter 통합](../../../../../../functions/test/integration/firebase/firebase-finance-command-adapters.integration.test.ts)의 저장·재조회/거절 fixture로 검증합니다. `T-LED-012`는 같은 Firebase 통합의 태그 변환 4개 시나리오, [Web 낙관적 저장 계약](../../../../../../web/src/__tests__/features/ledgerExpenseServiceOptimistic.contract.test.ts), [실제 구조 변경 E2E](../../../../../../web/e2e/finance-structure.spec.ts)의 항목 분할 원복·기존 월 분할 재구성/취소·신규 월 분할·연속 합치기/해제의 태그 assertion으로 검증합니다. 일반 split/lineage suite의 통과만으로 태그 보존 검증을 대체하지 않습니다.

## 12. 미결정 사항과 구현 순서

### 12.1 확정된 제품 정책

도시가스 회계일은 [DEC-007](../../../../governance/decisions.md#dec-007)로 확정되어 납부마감일을 accountingDate로 수용하고 observed timestamp는 별도 추적 정보로 유지합니다. 재병합은 [DEC-056](../../../../governance/decisions.md#dec-056)에 따라 merge ancestry를 non-merge leaf까지 평탄화합니다. Ledger에 남은 별도 Human in the loop 항목은 없습니다.

### 12.2 구현 순서

1. 기존 계산과 legacy transactionType에 Characterization test를 고정합니다.
2. `RecordManualTransaction` 한 Vertical Slice에 Domain, Application, Legacy Repository, receipt, Outbox를 연결합니다.
3. Web direct write를 Facade 뒤에서 새 Command로 전환합니다.
4. Update/Delete와 공개 Read Contract를 전환합니다.
5. `T-LED-002`로 Split/Merge/Cancel 서버 UoW와 version 경합을 활성화합니다.
6. Payment Capture fingerprint claim을 `CaptureLineage`로 전환하고 migration과 `T-LED-003`을 활성화합니다.
7. 검색 매칭·전체 요약과 request revision의 `T-SEA-001~003`을 활성화합니다.
8. `ProcessRecurringMonthWorkflow` participant를 추가합니다.
9. Budget·Notifications·Reporting consumer 전환 후 V2 backfill/shadow read를 수행합니다.
10. Android/Web/기존 Functions의 `expenses` 직접 Writer를 Rules와 CI로 제거합니다.

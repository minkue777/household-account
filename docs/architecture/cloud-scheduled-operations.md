# Cloud 예약 작업과 운영 검증 기준

2026-12-21 기준 · 서울 시간(`Asia/Seoul`) · [예약 정의](../../contracts/fixtures/operations/scheduled-job-definitions.v1.json) · [외부 연동·운영 상세 설계](../requirements/supporting-platform/modules/external-operations/design.md)

## 1. Cloud Scheduler 예약 3개

| 예약 함수 | 실행 주기 | 역할 |
|---|---|---|
| `dispatchBusinessSchedule` | `0,55 0,6,12,18,19,23 * * *` | 해당 시각에 실행할 업무만 각각의 Cloud Tasks 큐에 등록 |
| `scheduledJobMonitor` | 매시간 정각 | 누락·정체·복구 감시, 당일 미시작 업무 재전달, 자산 마감 사전 예약 |
| `reconcileNotificationDeliveries` | 5분마다 | 중단된 알림 전송 복구 |

[공통 예약](../../functions/src/operations/scheduling/businessSchedule.ts)은 하루 12번 호출됩니다. 예를 들어 06:00에는 종목과 비용 집계를 각각 등록하고 06:55에는 등록할 일이 없어 종료합니다. 독립 감시와 알림 복구는 공통 예약을 거치지 않습니다.

### 1.1 예약 작업 권한

[Firebase CLI가 첫 배포 때 큐를 생성합니다](https://firebase.google.com/docs/functions/task-functions). 설치·갱신 후 기본 Compute Engine 서비스 계정에 다음 권한이 있는지 확인합니다. 부족한 권한은 해당 리소스에만 부여하고 업무 함수는 비공개로 유지합니다.

| 대상 | 권한 | 용도 |
|---|---|---|
| 업무별 Cloud Tasks 큐 | [`cloudtasks.tasks.create`](https://docs.cloud.google.com/tasks/docs/access-control) | 공통 예약과 감시 함수에서 작업 등록 |
| 작업 인증에 지정한 서비스 계정 | [`iam.serviceAccounts.actAs`](https://docs.cloud.google.com/tasks/docs/reference/rest/v2/OidcToken) | 등록할 작업에 인증 계정 지정 |
| 업무 함수별 Cloud Run 서비스 | [`run.routes.invoke`](https://docs.cloud.google.com/run/docs/reference/iam/roles) | 큐에서 해당 계정으로 비공개 함수 호출 |

## 2. 업무별 실행 시각

서울 리전(`asia-northeast3`)의 업무별 큐 6개가 각각 비공개 Firebase 함수(`onTaskDispatched`)를 호출합니다. 자정에 함께 시작하는 정기지출·자산 자동화·비용 집계도 독립적으로 처리합니다.

| 서울 시각 | 업무 | 작업 이름 | 큐에서 호출하는 함수 |
|---|---|---|---|
| 매일 00:00 | 정기지출 | `recurring-daily` | `runRecurringDaily` |
| 매일 00:00 | 적금 납입·대출 상환 | `asset-automation-daily` | `runAssetAutomationDaily` |
| 매일 06:00 | 종목 목록 갱신 | `instrument-catalog-daily` | `runInstrumentCatalogDaily` |
| 평일 19:00 | 배당 공시 조회·정산 | `dividend-hourly` | `runDividendHourly` |
| 매일 23:55 | 자산 평가·마감 | `asset-valuation-daily` | `runAssetValuationDaily` |
| 매일 00·06·12·18시 | 비용 집계 | `billing-cost-refresh` | `runBillingCostRefresh` |

업무 날짜와 실행 키는 최초 예약 시각(`scheduledFor`)을 서울 시간으로 변환해 결정합니다. 23:55에 시작한 평가가 자정을 넘어 끝나도 마감일은 그대로입니다.

## 3. 공통 실행 아키텍처

```text
Cloud Scheduler → dispatchBusinessSchedule → 업무별 Cloud Tasks 큐
  → 비공개 업무 함수 → RunScheduledJob(jobName, executionKey, checkpoint)
    → 기능별 처리와 결과 저장
    → JobRun 상태, heartbeat, checkpoint 갱신
```

공통 예약과 감시 함수는 다음 작업을 수행하지 않습니다.

- Firestore 업무 컬렉션을 직접 조회하거나 수정
- due 날짜·금액·배당 상태·시세 Provider를 직접 결정
- 자산 Snapshot이나 연간 배당 Projection을 직접 작성
- 내부 실패를 `null`·빈 배열·고정값으로 바꿔 성공 반환
- 여러 가구나 전체 page를 하나의 Firestore transaction으로 처리

### 3.1 occurrence와 실행 키

| job | occurrence execution key | child 멱등 키 또는 checkpoint |
|---|---|---|
| 정기지출 | `recurring-daily:{asOfDate}` | `planId:YYYY-MM`, 결정 cursor |
| 자산 자동화 | `asset-automation-daily:{asOfDate}` | `householdId:assetId:operation:YYYY-MM`, `nextDueDate` cursor |
| 종목 카탈로그 | `instrument-catalog:{asOfDate}:{schemaVersion}` | immutable snapshot generation·checksum |
| 배당 | `dividend-hourly:{scheduledHour}` | `DISCOVERY`와 `LIFECYCLE_SWEEP`별 cursor, canonical `eventId` |
| 자산 평가 | `asset-valuation-daily:{asOfDate}` | `runId:assetId:quoteBatchId`, 자산 cursor, 날짜·scope별 Snapshot ID |
| 비용 집계 | `billing-cost-refresh:{scheduledHour}` | `billing-cost:current` |
| 감시 | `scheduled-job-monitor:{scheduledMinute}` | `jobName:scheduledFor` occurrence key |

같은 occurrence가 중복 전달되어도 `jobName + executionKey`는 JobRun 하나로 수렴합니다. lease 소유자만 heartbeat와 checkpoint를 갱신하며, lease가 만료된 뒤에만 다른 worker가 takeover합니다. 완료 target receipt가 있으면 Provider 호출이나 업무 반영을 반복하지 않습니다.

### 3.2 공통 완료 판정

| 상태 | 판정 |
|---|---|
| `COMPLETE` | 모든 target이 성공·이미 처리됨·의도적 skip 중 하나이고 남은 cursor가 없음 |
| `PARTIAL_FAILURE` | 성공 target은 commit됐지만 실패 또는 미처리 target과 재시도 key가 남아 있음 |
| `FAILED` | 시작·page 조회·checkpoint 등 job 자체가 실패해 정상 처리 범위를 확정할 수 없음 |
| `MISSING` | grace가 지났는데 해당 occurrence의 JobRun이 없음 |
| `OVERDUE` | JobRun은 시작했지만 heartbeat timeout 또는 deadline을 넘김 |

공통 예약의 성공은 큐 등록까지 보장합니다. 업무 완료 여부는 JobRun에서 별도로 확인합니다. `PARTIAL_FAILURE`·`FAILED`는 실패 범위와 재시도 가능 여부를 기록하고 해당 큐에 실패로 반환합니다.

### 3.3 전달 실패와 실행 실패

- Provider의 retryable HTTP 실패는 같은 target 실행 안에서 정해진 횟수만 재시도합니다. 시세 갱신은 최초 시도 포함 총 3회입니다.
- page 중단·lease 만료·일부 target 실패는 같은 occurrence execution key와 checkpoint를 사용하는 `ResumeJob`으로 이어갑니다. 별도의 `retry-daily` cron을 만들지 않습니다.
- 공통 예약은 큐 등록에 실패했을 때만 재시도합니다. 같은 실행의 작업 ID가 이미 큐에 있으면 등록된 것으로 처리합니다.
- 업무 함수가 실패하면 해당 큐에서 최초 시도 포함 최대 3회 실행합니다. 비용 집계는 1회만 시도합니다.
- 서울 날짜가 바뀐 이전 회차는 새로 시작하지 않습니다. 비용 집계는 같은 날이라도 6시간이 지나면 건너뛰어 최신 결과를 보호합니다.
- 다음 날 정기지출·자산 자동화 occurrence도 여전히 due인 누락 월을 찾으므로 최종 복구 안전망이 됩니다. 이미 성공한 월은 execution claim 때문에 다시 반영되지 않습니다.
- 감시 함수는 실행 기록이 없는 경우에만 아래 4.6의 기준에 따라 큐로 재전달합니다. 이미 시작한 업무의 복구는 각 업무가 담당합니다.

## 4. job별 상세 동작

### 4.1 `recurring-daily` — 매일 00:00

근거: [정기 거래 요구사항 REC-002·REC-003](../requirements/contexts/household-finance/modules/recurring-transactions/requirements.md), [상세 설계](../requirements/contexts/household-finance/modules/recurring-transactions/design.md)

1. Adapter는 `asOfDate`, `Asia/Seoul`, runId, cursor만 `ProcessDueRecurringPlans`에 전달합니다.
2. Recurring Application이 활성 Plan page를 읽고 `firstApplicableMonth` 이후 실행일이 도래했지만 execution이 없는 월을 오래된 순서로 계산합니다.
3. 각 `planId + YYYY-MM`을 독립 `ProcessRecurringMonthWorkflow`로 처리합니다.
4. Recurring execution/checkpoint, Ledger Transaction, receipt, Outbox를 하나의 Household Finance UoW로 commit합니다.
5. 짧은 달의 29~31일은 말일로 보정합니다.
6. 특정 월이 실패하면 성공한 월은 유지하고 실패 월부터 같은 키로 재시도합니다. 제품상 소급 기간 상한은 없습니다.
7. 브라우저 접속과 `LedgerPage` 생명주기는 입력이 아닙니다.

정기지출로 생성된 거래는 일반 자동 푸시를 보내지 않지만, 사용자의 명시적 `알림 보내기`는 별도 흐름으로 처리합니다.

### 4.2 `asset-automation-daily` — 매일 00:00

근거: [자산 자동화 요구사항 AUTO-003](../requirements/contexts/portfolio/modules/asset-automation/requirements.md), [상세 설계](../requirements/contexts/portfolio/modules/asset-automation/design.md)

1. Adapter는 `asOfDate`, runId, cursor만 `ProcessDueAssetAutomation`에 전달합니다.
2. Application은 `(active 또는 recovering-before-stop) AND nextDueDate <= asOfDate`인 Plan만 결정적 순서로 page 조회합니다.
3. Plan별로 가장 오래된 due 월부터 당시 effective revision을 적용합니다.
4. 적금은 납입액을 더하고, 대출은 확정된 원리금 정책으로 원금을 줄입니다. 대출 잔액은 0 아래로 내려가지 않습니다.
5. execution claim, Asset 변경, Plan의 다음 due date, receipt, Outbox를 하나의 Portfolio Automation UoW로 commit합니다.
6. 성공했을 때만 `nextDueDate`를 전진시킵니다. 18·19일 실패 후 20일 성공처럼 다음 일일 실행에서 계속 복구합니다.
7. 잘못된 Plan은 0원 성공으로 가장하지 않고 `needsAttention`으로 격리합니다.
8. 과거 execution과 Plan revision은 자동 재계산·삭제하지 않습니다.

이 job은 정기지출 job과 같은 시각에 실행되지만 데이터 소유권과 UoW가 다르므로 실행 순서 의존성이 없습니다.

페이지 커서는
`nextDueDate + canonical document path`를 versioned opaque 값으로 보존하고,
함수 제한 시간은 `scheduledFunctionTimeoutSeconds`로 계산합니다.
기존 데이터는 배포 전에 legacy 자동화 설정과 last month를 canonical
Plan/Revision으로 backfill하고 reconciliation해야 합니다. 일일 job 자체는 due
Plan만 조회하며 legacy Asset 전체 scan을 backfill 수단으로 사용하지 않습니다.

### 4.3 `instrument-catalog-daily` — 매일 06:00

근거: [시장 데이터 요구사항 MARKET-005](../requirements/contexts/portfolio/modules/holdings-market-data/requirements.md), [상세 설계](../requirements/contexts/portfolio/modules/holdings-market-data/design.md)

1. 국내·미국 주식·ETF·ETN catalog source를 호출해 `InstrumentRefV1`로 정규화합니다.
2. 중복 market/code, 필수 필드, 허용 상품 종류, source별 최소 개수와 checksum을 검증합니다.
3. 전부 유효할 때만 `market-catalog/v1/snapshots/{asOfDate}/{catalogVersion}.json.gz`를 immutable 객체로 올립니다.
4. 업로드 객체를 다시 검증한 뒤 `latest.json` manifest를 generation precondition으로 교체합니다.
5. manifest 교체 성공 뒤에만 서로 다른 최근 **성공일 3개**의 일별 snapshot을 남기고 과거 객체를 정리합니다. 같은 날짜 재실행은 보존 개수를 늘리지 않습니다.
6. 실패·빈 성공·부분 업로드는 현재 `latest`를 바꾸지 않습니다.
7. Web 기기는 snapshot을 IndexedDB와 메모리에 cache하고 최대 5분 간격으로 manifest generation을 확인합니다. 이는 Scheduler job이 아니라 조회 최적화입니다.
8. 기기 cache가 있으면 원격 확인을 기다리지 않고 검색하며 Storage 갱신 실패에도 마지막 성공본을 사용합니다. 최초 기기 cold cache에서 Storage를 읽지 못한 경우만 명시적 실패입니다.
9. `stocks.json`은 fallback으로 사용하지 않으며 목표 전환 완료 후 reader와 파일을 함께 제거합니다.

### 4.4 `dividend-hourly` — 평일 19:00

근거: [배당 요구사항 DIV-003~006·JOB-DIV-001~002](../requirements/contexts/portfolio/modules/dividends/requirements.md), [상세 설계](../requirements/contexts/portfolio/modules/dividends/design.md)

서울 시각 기준 월요일부터 금요일까지 `0 19 * * 1-5`로 실행합니다. 각 실행은 `scheduledFor`를 포함한 별도 runId를 사용하고 두 단계의 진행 상황을 각각 기록합니다. 금요일 19시 이후와 주말에 나온 공시는 월요일 19시에 수집합니다.

기기 키 가구는 예약 작업에서 공개 공시를 저장하고 정산 신호를 보냅니다. 연결된 기기가 정정·취소를 포함한 대기 공시를 모두 반영한 뒤 수량 확정과 지급을 진행합니다. 기준일 당일 19시 전에는 수량을 확정하지 않습니다. 미확정 건이 남아도 다음 묶음으로 진행하며 연간 합계 쓰기에 실패하면 다음 정산에서 복구합니다.

#### Phase A — `DISCOVERY`

1. Holdings 공개 Query가 `market=KRX && instrumentType=ETF`로 명시한 active instrument만 결정적 page로 읽습니다.
2. 코드 모양, 종목명 또는 `holdingType=stock`으로 ETF를 추정하지 않습니다.
3. KIND Adapter가 배당 보고서로 제한한 최근 1년 검색을 occurrence당 한 번 공유하고, 접수번호·문서번호·상세 URL별 응답을 그 실행 안에서만 재사용합니다. 외부 HTTP는 단일 큐로 순차 실행하고 검색 세션 쿠키는 메모리에서만 후속 요청에 전달합니다. 검색이 선언한 전체 건수와 실제 수신 행 수가 다르면 contract failure로 처리하며, 성공·NoData·retryable·contract failure를 구분합니다. 실패 결과에는 실제 HTTP status와 `search|viewer|contents|detail` 단계만 남기고 URL·header·원문·쿠키는 기록하지 않습니다.
4. 검색 접수번호가 달라도 KIND viewer의 document number가 같으면 동일 공시로 정규화하고, `source + sourceDisclosureId(document number)` 기반 canonical `eventId`로 upsert합니다. 정정 가능한 기준일·지급일·금액을 ID에 넣지 않습니다.
5. 같은 미지급 공시의 정정은 동일 Event의 현재 값만 교체하며 이전 값을 별도 보관하지 않습니다.

#### Phase B — `LIFECYCLE_SWEEP`

1. discovery 결과나 현재 보유 목록과 독립적으로 저장된 전체 `announced|fixed` Event를 page 조회합니다.
2. `announced`가 기준일에 도달하면 보존된 Position history에서 정확한 기준일을 우선하고, 없으면 날짜 차이가 가장 작은 snapshot을 선택하며 동률이면 이전 날짜를 사용합니다.
3. snapshot이 없거나 조회에 실패하면 수량 0으로 바꾸지 않고 Event를 `announced`에 남깁니다.
4. `fixed`는 현재 Holding·Asset이 사라졌거나 Provider가 실패해도 저장된 지급일이 되면 `paid`로 전이합니다.
5. 지급 전 명시적 취소만 Event와 Projection에서 제거합니다. NoData·Provider 실패는 삭제 근거가 아니며 `paid`는 이후 정정·취소에도 불변입니다.
6. Event 변경은 Outbox로 전달하고 `AnnualDividendProjector`만 연간 Projection을 갱신합니다.

두 phase 중 하나 또는 일부 instrument/Event가 실패해도 다른 성공을 rollback하지 않습니다. 실패 child와 cursor만 재시도하며 전체 1년·전체 가구를 한 transaction으로 묶지 않습니다.

Provider Health는 instrument 응답마다 바꾸지 않습니다. target receipt를 occurrence 전체로 finalize해 일부 실패는 `degraded`·무경보로 남기고, 모든 KIND target이 실패한 occurrence가 3회 연속일 때만 `outage`와 이메일 경보를 엽니다. 다음 정상 또는 부분 성공 occurrence는 같은 alert를 해제합니다.

### 4.5 `asset-valuation-daily` — 매일 23:55

근거: [시장 데이터 요구사항 JOB-AST-001~003](../requirements/contexts/portfolio/modules/holdings-market-data/requirements.md), [상세 설계](../requirements/contexts/portfolio/modules/holdings-market-data/design.md)

1. 전체 active 가구의 active Asset을 조회합니다. legacy `isActive` 누락과 `true`는 active, `false`는 deleted로 동일하게 해석합니다.
2. 국내·미국 주식·ETF·ETN, 지원 펀드, KRW 코인, 실물 금의 Quote target을 결정적으로 정렬해 최대 50개씩 page 처리합니다. 전체 target 수에는 제품 상한을 두지 않습니다.
3. 한 run에서 Provider 호출은 최대 5개만 병렬 실행하고, 요청당 timeout은 10초, retryable 실패는 총 3회까지만 시도합니다.
4. 시장별 Adapter를 사용합니다. 국내는 Naver, 미국은 Nasdaq와 Frankfurter v2 USD/KRW, 코인은 Upbit, 지원 펀드는 전용 NAV Adapter, 금은 실물 금 Provider를 사용합니다.
5. 실패 target의 가격을 0이나 고정값으로 만들지 않고 마지막 성공 Quote와 원래 `observedAt`을 기간 제한 없이 유지합니다. 환율도 Frankfurter v2 마지막 성공값을 유지하며 보조 환율 Provider는 호출하지 않습니다.
6. 자산별 평가 commit은 독립 UoW이며 성공·NoData·retryable·permanent 결과를 집계합니다.
7. 모든 page가 terminal 상태가 된 뒤에만 `AssetSnapshotProjectorInput`으로 해당 `asOfDate`의 Snapshot을 요청합니다.
8. Snapshot은 총자산·금융자산·소유자·유형 scope를 결정적으로 upsert합니다. 현재와 직전 scope의 합집합을 사용해 사라진 scope와 자산이 없는 가구도 0원으로 기록합니다.
9. 같은 날짜 재실행은 같은 Snapshot ID로 수렴하고 최초 `createdAt`을 보존합니다.
10. 일반 가구는 일부 시세 조회에 실패해도 마지막 성공 시세를 반영한 원장으로 마감합니다. 같은 가구의 시세 갱신이 진행 중이면 완료 전에 마감하지 않고 재시도합니다.

기기 키 가구는 해당 날짜의 시세와 보유 상태를 대조할 해시를 저장하고 접속 시 합계를 확정합니다. 시세 수집 전후의 보유 상태가 다르거나 당일 시세가 빠지면 사유와 수집한 시세를 보존합니다. 누락된 시세를 다른 날의 값으로 채우지 않습니다. [접속 정산과 마감](../operations/device-privacy-pilot.md#정산과-마감)

개별 자산 수동 갱신과 자산 메인 페이지 진입 시 가구 전체 갱신은 같은 평가 Workflow를 재사용하지만 Cloud 예약 작업 수에는 포함하지 않습니다.

자산 마감 함수는 `runAssetValuationDaily`입니다.
tracked run의 첫 phase는 active 가구별 동일 refresh Workflow를 호출하고, 모든 가구 cursor가
terminal이 된 뒤 두 번째 phase에서 Canonical Portfolio를 다시 읽어 Snapshot을 투영합니다.
Provider retry를 모두 소진한 target은 마지막 성공값 유지로 terminal 처리하되 Provider Health와
구조화 로그에는 실패 run을 남깁니다.

### 4.5.1 `billing-cost-refresh` — 6시간마다

근거: [외부 운영 요구사항 EXT-004](../requirements/supporting-platform/modules/external-operations/requirements.md), [Cloud Billing 상세 설계](../requirements/supporting-platform/modules/external-operations/design.md#331-cloud-billing-비용-집계)

1. tracked job이 `Asia/Seoul` 기준 00:00, 06:00, 12:00, 18:00에 `RefreshBillingCostSummary`를 호출합니다.
2. 환경 변수로 지정한 Google Cloud Standard Billing Export table을 Application Default Credentials로 읽고 `project.id`를 현재 프로젝트로 제한합니다.
3. 이번 달 전체와 오늘을 제외한 최근 7개 완료일의 `cost + credits` 순비용을 일자·서비스별로 집계하며 최신 `export_time`을 원본 갱신 시각으로 보존합니다.
4. 월말 추정액은 `이번 달 누적액 + 최근 7개 완료일 일평균 × 남은 온전한 날짜 수`이며 자료가 없는 완료일은 0원으로 계산하고 누적액보다 작게 표시하지 않습니다.
5. 성공 시 `operations/runtime/billingCostSnapshots/current` 한 문서를 교체합니다. Admin은 BigQuery를 직접 호출하지 않고 이 최신 성공 Snapshot만 읽습니다.
6. 조회·계산·저장이 실패하면 JobRun을 실패로 남기고 기존 성공 Snapshot을 유지합니다. Snapshot에는 Export 갱신 시각과 계산 시각을 함께 보존하고 Admin에는 마지막 계산 시각을 표시합니다.

### 4.6 `scheduled-job-monitor` — 매시간 정각

근거: [외부 운영 요구사항 JOB-ERR-002](../requirements/supporting-platform/modules/external-operations/requirements.md), [예약 누락·정체 상세 설계](../requirements/supporting-platform/modules/external-operations/design.md#55-예약-누락정체-감지)

1. versioned `ScheduledJobDefinition`에서 job별 cron, timezone, grace, deadline, heartbeat interval을 읽습니다.
2. grace 이후에도 JobRun이 없으면 결정적 occurrence key로 `MISSING`을 기록하고 한 번만 경보합니다.
3. 실행 중 heartbeat timeout 또는 deadline을 넘으면 `OVERDUE`를 기록합니다.
4. 만료 lease의 run은 재개 후보로 표시하지만 monitor가 업무 handler나 업무 Repository를 직접 호출하지 않습니다.
5. 이후 정상 완료되면 같은 alert identity에 `recoveredAt`을 기록하고 복구 알림을 보냅니다.
6. monitor 자체가 2회 연속 실행되지 않아 2시간 10분 동안 heartbeat가 없으면 Cloud Monitoring의 별도 absence metric/alarm으로 감지합니다. 정각 실행과 경보 평가가 겹치는 오탐을 피하기 위해 10분 여유를 둡니다.

**누락 복구**는 최근 48시간을 감시하되 업무별로 서울 기준 당일의 가장 최근 예약이 `MISSING`일 때만 큐에 재전달합니다. 복구용 작업 ID를 따로 쓰고 원래 업무 실행 키는 유지합니다. 이미 시작한 작업이나 더 오래된 회차는 재전달하지 않습니다.

**자산 마감**은 다음 날 시세가 섞이지 않도록 누락 재전달에서 제외합니다. 대신 23:00 감시가 당일 23:55 실행을 미리 큐에 넣습니다. 23:55 공통 예약도 같은 작업 ID를 사용하므로 한 경로에서 등록에 실패해도 다른 경로로 등록할 수 있습니다.

## 5. 외부 Provider와 장애 경보

| job | Provider | 실패 시 업무값 | 경보 기준 |
|---|---|---|---|
| 종목 카탈로그 | 국내·미국 catalog source | 기존 `latest` 유지 | contract·invalid·설정 실패 즉시, retryable은 운영 Health 정책 |
| 배당 | KIND | 기존 Event 유지, lifecycle은 가능한 범위에서 계속 | 일부 target 실패는 degraded·무경보, 모든 target 실패 occurrence 3회 연속 시 경보 |
| 자산 평가 | Naver, Nasdaq, Frankfurter v2, Upbit, 펀드 NAV, 실물 금 | 각 Provider의 마지막 성공 관측 유지 | contract·invalid·인증·설정 첫 실패, 추적 대상 retryable·예상 밖 NoData는 예약 run 3회 연속 실패 |
| 비용 집계 | BigQuery Standard Billing Export | 마지막 성공 비용 Snapshot 유지 | 조회·계산·저장 실패를 tracked JobRun 실패로 기록 |

각 HTTP 시도는 `provider`, `operation`, execution key hash, target hash, result kind, stable error code, attempt, latency, 실제 HTTP status, 비민감 요청 단계, observedAt만 구조화 로그로 남깁니다. API key, URL·header, 응답 원문, 가구 ID 원문, 사용자 이름, 보유수량은 기록하지 않습니다.

Provider별 최종 실행 결과는 `operations/runtime/providerHealth/{provider_operation}`에 저장합니다. 한 job 내부 HTTP 재시도 3회는 연속 실패 run 3회가 아니라 같은 execution key의 실패 1회로 계산합니다. 다음 성공과 `expectedData=false`인 정상 NoData는 연속 실패 수를 0으로 만들고 같은 Cloud Monitoring alert를 resolve합니다. `expectedData=true`의 예상 밖 NoData만 실패 run으로 계산합니다. 이메일 주소는 코드나 Firestore가 아니라 배포된 notification channel resource에만 둡니다.

## 6. 예약 작업이 아닌 동작

다음은 Cloud에서 실행될 수 있어도 cron job으로 만들지 않습니다.

| 동작 | 실행 방식 |
|---|---|
| Android·Shortcut 결제 등록 | 인증된 HTTP/Callable Command |
| 새 거래·명시적 알림 전송 | Transactional Outbox/Event consumer |
| FCM endpoint 비활성화 | 전송 결과 Event 또는 로그아웃 Command |
| AssetSnapshot 실제 저장 | 23:55 평가 완료 뒤 Projector 호출 |
| 연간 배당 Projection 갱신 | Dividend Event Outbox consumer |
| 자산 페이지 진입 전체 갱신 | 사용자 Command, 30초 single-flight |
| 종목 검색의 5분 manifest 확인 | Web 기기 IndexedDB·메모리 read model |
| 완료 JobRun·receipt 30일 정리 | Firestore TTL 인프라 |
| 가구·자산 영구 purge | 사용자에게 제공하지 않는 명시적 관리자/에이전트 Command |

특히 가구·자산·거래의 영구 삭제를 주기적으로 수행하는 cleanup job은 두지 않습니다. 사용자가 요청한 복구 가능 논리 삭제와 “영구 삭제는 나중에 관리자 에이전트가 명시적으로 수행” 정책을 지킵니다.

## 7. 배포본 기준 운영 상태 스냅샷 — 2026-07-19

Firebase CLI로 실제 배포 상태와 최근 Cloud Logging을 읽기 전용 조회했습니다.

> 이 절과 다음 간극 표는 **2026-07-19 당시 배포본의 역사적 기준선**입니다. 2026-07-21 로컬 소스에는 아래 목표 예약 함수와 공통 JobRun·ProviderHealth가 구현되어 있지만, 아직 운영 배포·backfill·외부 설정 검증을 수행했다는 뜻은 아닙니다. 최신 소스 전환 상태는 [서버 권위형 런타임 전환 상태](runtime-migration-status.md)를 따릅니다.

| 항목 | 현재 확인 결과 |
|---|---|
| Firebase 프로젝트 | `PROJECT_ID` |
| 예약 함수 | `dailyAssetSnapshot`, `dailyDividendSnapshot` 두 개만 배포됨 |
| 런타임 | 두 함수 모두 Cloud Functions 1세대, Node.js 22, `asia-northeast3`, timeout 60초 |
| 자산 예약 | 소스 cron `55 23 * * *`, `Asia/Seoul`; 최근 23:55 실행 로그 존재 |
| 배당 예약 | 소스 cron `0 17 * * *`, `Asia/Seoul`; 당일 17:00 실행 로그 존재 |
| 정기지출 00:00 | 예약 함수 없음; 현재 `LedgerPage` 방문 시 Web에서 처리 |
| 자산 자동화 00:00 | 예약 함수 없음; 현재 자산 화면 방문 시 Web에서 처리 |
| 종목 카탈로그 06:00 | 예약 함수 없음; 현재 검색 Route가 `stocks.json`을 직접 import |
| 예약 누락·정체 monitor | 없음 |
| JobRun·heartbeat·lease·checkpoint | 없음 |
| ProviderHealth·Cloud Monitoring 이메일 경보 | 목표 계약 미구현 |

최근 로그의 함수 실행은 `ok`로 끝났지만 이것만으로 업무 완료를 증명할 수는 없습니다. 현재 두 함수는 대상별·최상위 예외를 잡고 `null`을 반환하므로 내부 실패가 있어도 Cloud Functions 실행 상태가 성공이 될 수 있습니다.

### 7.1 종목 카탈로그 운영 전환 — 2026-07-22

`instrumentCatalogDaily`를 Cloud Functions 2세대에 배포하고 `Asia/Seoul` 기준 매일 06:00 실행하도록 연결했습니다. 배포 직후 수동 실행으로 Cloud Storage의 `market-catalog/v1/latest.json`과 일일 압축 snapshot 생성을 확인했으며, 최초 snapshot은 국내 4,408개와 미국 13,021개, 총 17,429개 종목을 포함합니다. 2026-07-23부터 Web은 이 snapshot을 IndexedDB와 메모리에 동기화해 로컬 검색하며 `stocks.json` fallback은 사용하지 않습니다. Storage CORS는 공개 읽기 전용 catalog에 대해 `GET`·`HEAD`만 허용합니다.

## 8. 2026-07-19 배포본과 목표 사이의 핵심 간극

| 영역 | 현재 코드 | 목표 교정 |
|---|---|---|
| Scheduler 경계 | 함수 안에서 Provider 호출·업무 계산·Firestore write를 모두 수행 | 얇은 Adapter → Operations runner → 기능 Input Port |
| 실패 표현 | catch 뒤 `return null`, Provider 실패는 `null` | typed result, `PARTIAL_FAILURE/FAILED`, 실패 child·retry key |
| 대량 처리 | 전체 컬렉션 조회와 순차 loop, checkpoint 없음 | 결정 cursor page, heartbeat, lease, 중단 후 재개 |
| 정기지출 | 화면 방문 시 당월만 처리 | 매일 00:00, 생성 이후 모든 due 누락 월 복구 |
| 자산 자동화 | 자산 화면 방문 시 처리 | 매일 00:00 due index, 성공 뒤에만 다음 due 전진 |
| 종목 카탈로그 | `stocks.json` 정적 import | 06:00 Storage snapshot·원자 manifest·성공본 3개 |
| 자산 Provider | 모든 stockCode를 Naver로 조회하고 지원 펀드만 별도 처리 | 명시적 market/type routing과 모든 지원 자산 처리 |
| 활성 자산 | `isActive == true` query가 누락 필드를 제외 | 누락·true는 active, false는 deleted인 공통 Mapper |
| 자산 Snapshot | 함수가 `asset_history`를 직접 작성하고 현재 owner만 생성 | 모든 page terminal 뒤 Projector가 현재·직전 scope 합집합 upsert |
| 배당 discovery | 영숫자 stock과 기본 `holdingType=stock`을 ETF처럼 조회 | 명시적인 KRX ETF만 KIND 조회 |
| 배당 ID | 기준일·지급일·금액을 문서 ID에 포함 | 안정적인 공급자 공시 ID 사용, 미지급 정정은 같은 Event 교체 |
| 배당 lifecycle | 현재 Holding과 당일 discovery 결과에 묶임 | canonical nonterminal Event 독립 sweep |
| 배당 수량 | 기준일 당일 현재 수량만 capture | 정확한 snapshot, 없으면 최근접·동률 이전 날짜 복구 |
| Projection | 예약 함수가 snapshot을 merge | Event consumer 단일 Writer가 canonical map 전체 재계산 |
| 관측 | 문자열 로그와 Cloud process 성공 여부 | JobRun·target·Health·Missing/Overdue·장애/복구 경보 |

## 9. 통합 예약으로 전환

1. [공통 예약과 기존 정의의 일주일치 실행 시각·실행 키](../../functions/test/operations/scheduling/business-schedule.test.ts)가 일치하는지 확인합니다.
2. 새 업무 함수와 큐 6개, 공통 예약, 독립 감시를 배포하고 권한과 재시도 설정을 확인합니다.
3. 새 경로를 확인한 뒤 기존 업무별 예약 6개를 제거합니다. 감시와 알림 복구 예약은 유지합니다. 전환 중 두 경로가 겹쳐도 같은 업무 실행 키와 완료 기록을 사용합니다.

## 10. 필수 테스트와 배포 검증

### 10.1 자동 테스트

| 범위 | Canonical 테스트 |
|---|---|
| 정기지출 00:00·7/8월 누락·중복 실행 | `T-REC-005`, `T-REC-006` |
| 자산 자동화 실패 후 다음 날 복구·nextDueDate | AUTO-003 상세 시나리오 |
| 카탈로그 원자 publish·성공본 3개·cache | `T-MARKET-002` |
| 전체 시세 Provider·100개 초과·부분 실패·Snapshot | `T-JOB-AST-001`, `T-MARKET-001`, `T-MARKET-003` |
| 배당 최근접 수량·KRX ETF 한정·독립 sweep | `T-DIV-001`, `T-DIV-002`, `T-DIV-003` |
| job 부분 실패·중복 execution key | `T-JOB-001` |
| Missing·Overdue·lease takeover·checkpoint 재개 | `T-JOB-002` |
| 외부 HTTP timeout·retry·allowlist | `T-EXT-003` |
| Billing Export 순비용·7일 평균 월말 추정·단일 성공 Snapshot | `T-EXT-005` |

### 10.2 Emulator 통합 검증

- 같은 occurrence를 동시에 두 번 호출해 JobRun과 업무 결과가 하나인지 확인
- page commit 직후 process를 강제 종료하고 다음 worker가 다음 cursor부터 이어가는지 확인
- heartbeat를 멈춰 `OVERDUE`, 함수 호출 자체를 막아 `MISSING`이 되는지 확인
- 한 Provider만 timeout시켜 성공 target은 유지되고 실패 target만 재시도되는지 확인
- 23:55 job을 자정 이후 완료시켜도 전날 `asOfDate` Snapshot에 수렴하는지 확인
- Projector Event를 중복·역순 전달해 중복은 no-op, gap은 rebuild 요청인지 확인
- 로그·JobRun·Health 문서에 가구 ID 원문, 보유수량, 응답 원문, credential이 없는지 확인
- Billing Export 조회·Snapshot 저장을 각각 실패시켜 Admin이 마지막 성공 비용 요약을 계속 읽는지 확인

### 10.3 배포 후 운영 검증

1. 예약 3개의 주기·시간대·활성 상태와 업무 큐 6개의 대상·권한·재시도 설정을 확인합니다. 아래 장애 주입 검증은 격리된 테스트 환경에서 진행합니다.
2. 각 job을 비업무 fixture 또는 안전한 dry-run 대상으로 수동 실행해 JobRun이 생성되는지 확인합니다.
3. 같은 execution key 재실행에서 완료 target과 업무 데이터가 중복되지 않는지 확인합니다.
4. 의도적으로 한 Provider를 실패시켜 `PARTIAL_FAILURE`, Health 증가, 재시도 범위를 확인합니다.
5. contract failure 1회와 retryable failure 3회로 장애 이메일이 열리고, 다음 성공에서 복구 이메일이 오는지 확인합니다.
6. 한 occurrence를 비활성화해 monitor가 `MISSING`을 감지하고, 재활성화 뒤 resolve하는지 확인합니다.
7. 06:00 publish 실패에서도 이전 catalog `latest`가 검색되는지 확인합니다.
8. 한 시간의 discovery 결과가 비어 있어도 기존 fixed Event만 있는 fixture에서 lifecycle sweep과 지급일 전이가 진행되는지 확인합니다.
9. 23:55 일부 Quote 실패에서도 마지막 성공값으로 당일 Snapshot이 한 번만 만들어지는지 확인합니다.
10. Billing Export의 원본 갱신 시각이 지연된 fixture에서도 Snapshot이 원본 갱신 시각과 계산 시각을 각각 보존하고 Admin이 마지막 계산 시각을 표시하는지 확인합니다.

## 11. 배포 전 남은 운영 설정

제품 정책상 예약 시각과 업무 결과는 모두 확정되어 있습니다. 최초 배포 SLO는
[`scheduled-job-definitions.v1`](../../contracts/fixtures/operations/scheduled-job-definitions.v1.json)에 버전으로 고정합니다.

| job | start grace | deadline | heartbeat timeout | lease | page × 최대 page |
|---|---:|---:|---:|---:|---:|
| recurring-daily | 5분 | 8분 | 3분 | 5분 | 100 × 100 |
| asset-automation-daily | 5분 | 8분 | 3분 | 5분 | 100 × 100 |
| instrument-catalog-daily | 5분 | 8분 | 5분 | 5분 | 1,000 × 10 |
| dividend-hourly | 5분 | 8분 | 5분 | 5분 | 50 × 200 |
| asset-valuation-daily | 5분 | 8분 | 5분 | 5분 | 50 × 1,000 |
| billing-cost-refresh | 5분 | 2분 | 1분 30초 | 3분 | 1 × 1 |
| scheduled-job-monitor | 2분 | 4분 | 2분 | 5분 | 200 × 20 |

업무 함수와 큐 요청에는 각 업무 제한 시간에 결과 저장용 30초를 더합니다. 비용 집계는 150초, 나머지 업무는 510초입니다. 제한 시간을 넘긴 업무는 저장한 체크포인트부터 재개합니다. Cloud Monitoring 알림 주소는 알림 채널에서만 관리합니다.

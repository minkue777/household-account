# PWA 런타임 모듈 상세 설계

> 요구사항: [PWA 런타임 모듈 요구사항](requirements.md)  
> 상위 지도: [지원·읽기·플랫폼 영역](../../requirements.md)  
> 공통 형식: [모듈 상세 설계 규약](../../../governance/module-design-standard.md)  
> 목표 아키텍처: [목표 Clean Architecture 설계](../../../../architecture/target-clean-architecture.md)

## 1. 설계 목적과 추적성

이 설계는 `PWA-001~008`을 하나의 root-scope service worker 수명주기로 구현하는 기준이다. cache worker와 FCM worker를 별도로 경쟁 등록하지 않고, production artifact 하나가 설치·cache·background push·notification click을 함께 제공한다. 인증·가구·금융 응답은 cache 대상에서 제외하고 세션 전환 시 파생 상태를 폐기한다. 업무 payload와 알림 대상 정책은 [Notifications 모듈](../../../contexts/notifications/modules/notifications/design.md)이 소유한다.

## 2. 모듈 경계와 책임

| 소유 | 비소유 |
|---|---|
| manifest와 install metadata | Web 업무 화면 |
| worker build·등록·scope·version | FCM FID와 수신자 |
| 정적/runtime cache 수명주기 | 거래·자산 원본 데이터 |
| session cache purge와 Web 보안 header 정책 | 인증·Membership 판정 |
| Firebase worker 설정 생성·SDK 호환성 검사 | Firebase project 설정 값의 업무 의미 |
| worker update와 client 호환성 | Android WebView lifecycle |
| background push 표시·click routing Adapter | notification payload의 업무 의미 |

PWA에는 업무 Entity를 만들지 않는다. build plugin, Browser API와 Firebase Messaging을 Port/Adapter로 격리한다.

## 3. 공개 계약

### 3.1 Client 입력 계약

| 이름·종류 | 호출자 | 입력 | 결과 | 일관성 |
|---|---|---|---|---|
| `InitializePwaRuntime` Command | Web composition | environment, worker URL, expected version | `DisabledInDevelopment`, `Ready`, `UpdateAvailable`, `Failed` | 브라우저 등록 하나 |
| `PurgePwaSession` Command | 인증 composition | 이전 `sessionGeneration`, logout 또는 사용자·가구 change reason, change일 때만 `nextGeneration` | `Purged`, `FailedAndIsolated` | 다음 query·endpoint 등록 전에 완료 또는 격리 |
| `GetPwaCapability` Query | Web UI | registration·display mode snapshot | 설치·offline·push capability | 읽기 전용 |
| `HandleWorkerMessage` Event Handler | active client | versioned worker message | client refresh/update state | process-local |

production은 scope `/`에 통합 `sw.js` 하나만 등록한다. 기존 `/sw.js`와 `/firebase-messaging-sw.js`가 root scope를 경쟁하던 배포에서 초기화하더라도 후자는 폐기하고 한 registration이 fetch·push·notification click과 Firebase Messaging handoff를 담당한다. development에서는 새 worker를 등록하지 않으며, 로컬 테스트가 명시적으로 요청한 경우에만 이전 registration 정리를 수행한다.

### 3.2 Worker 계약

```ts
type WorkerMessageV1 =
  | { type: 'UPDATE_AVAILABLE'; workerVersion: string; cacheVersion: string }
  | { type: 'ACTIVATE_WAITING_WORKER'; workerVersion: string }
  | { type: 'WORKER_ACTIVATED'; workerVersion: string; cacheVersion: string }
  | { type: 'REFRESH_REQUIRED'; reason: 'CACHE_SCHEMA_CHANGED' | 'UPDATE_REQUIRED' }
  | { type: 'PURGE_SESSION_CACHE'; sessionGeneration: string }
  | { type: 'SESSION_CACHE_PURGED'; sessionGeneration: string }
  | { type: 'NOTIFICATION_CLICKED'; destination: string };
```

- `install`: 앱 코드, CSS, 시작 화면 전용 글꼴 등 버전별 필수 파일을 원자적으로 준비한다. Pretendard 분할 글꼴은 설치 목록에서 제외하고 CSS `unicode-range`가 선택한 파일만 아래 공개 정적 파일 캐시 규칙으로 처리한다. 설치 후에는 waiting 상태에서 client의 안전한 활성화 요청 또는 모든 구 client 종료를 기다린다. install 자체에서는 `skipWaiting()`하지 않는다.
- `activate`: 새 버전 cache 준비가 확인된 뒤 현재 version 밖의 이 모듈 cache를 삭제하고 `clientsClaim()`한다.
- `fetch`: build hash 정적 asset은 현재 version precache에서 제공하고 공개 비민감 아이콘·폰트·이미지의 `GET` 성공 응답만 명시적 allowlist로 최대 7일 runtime cache한다. navigation HTML, `Set-Cookie`가 있거나 `Cache-Control: private|no-store`인 응답, `/api/**`, 인증 header·cookie가 있거나 가구·거래·자산·통계 데이터를 포함한 응답, 비 GET method와 임의 cross-origin 응답은 network-only로 처리한다. 정적 allowlist 밖 요청에는 fetch route를 등록하지 않아 브라우저 기본 네트워크 경로를 사용한다. catch-all NetworkOnly의 respondWith·waitUntil은 오래 열린 요청을 구 active worker에 묶어 skipWaiting 이후에도 새 worker 활성화를 막을 수 있으므로 사용하지 않는다. 기존 요청을 취소하거나 완료를 기다려야만 갱신할 수 있게 만들지 않는다. cache key에 UID·memberId·householdId·token을 넣지 않는다.
- `push`: Notifications v1 payload를 검증한 뒤 표시한다.
- `notificationclick`: 구조화 payload를 검증한 뒤 same-origin 홈의 단일 `edit` query를 URLSearchParams로 생성한다. 기존 창을 focus하고 MessageChannel로 요청한다. 현재 controller에서 보낸 요청만 root receiver가 Next router로 수락하며 1초 내 수락이 없으면 navigate, 창이 없거나 사라지면 openWindow를 사용한다. 기존 `/expenses/:id/edit`의 307은 구 링크 호환용으로 유지한다. dot·percent·이중 encoding·역슬래시 traversal은 decode 깊이와 무관하게 거부한다.

Firebase `register(messaging, { serviceWorkerRegistration, vapidKey })`에는 이미 등록된 root worker registration을 전달한다. Web과 worker의 Firebase public config는 같은 typed build source에서 생성하며 worker 파일에 설정 값을 hardcode하거나 compat SDK·deprecated `getToken`을 남기지 않는다. build는 생성된 실제 `/sw.js` artifact와 app SDK·worker Messaging SDK의 지원 matrix를 검사하고 맞지 않으면 배포 artifact 생성을 실패시킨다. 로그인한 iPhone 홈 화면 standalone PWA에서만 `onRegistered`로 받은 FID를 Notifications의 `RegisterEndpoint`로 전달한다. 로그아웃은 같은 설치의 `RemoveEndpoint`와 이전 session purge가 모두 성공해야 완료되며, 어느 하나라도 실패하면 이전 session을 격리하고 새 endpoint 등록을 차단한다. 다른 멤버 로그인은 두 정리가 성공한 뒤 현재 FID를 새 등록으로 전달한다. 별도 endpoint 멤버 전환 API는 호출하지 않는다. 인증되지 않은 iPhone, 홈 화면 밖 browser mode와 데스크톱에서는 messaging 권한 요청·등록을 시작하지 않으며 `firebase-messaging-sw.js`를 별도 root registration으로 만들지 않는다.

알림 권한을 요청하기 전과 응답을 받은 직후에 사용자 UID, 가구, 멤버, 세션 세대, 접근 모드를 비교한다. 요청 도중 계정이나 가구가 바뀌면 이전 응답으로 등록하지 않는다. 관리자 조회 전용 세션에서는 권한 요청도 시작하지 않는다.

## 4. 플랫폼 상태와 불변식

| 상태·Policy | 불변식 |
|---|---|
| `WorkerIdentity` | origin+scope마다 active registration은 하나다. |
| `CacheVersion` | worker build와 호환되는 schema version을 포함한다. |
| `CachePolicy` | navigation HTML, 인증·금융·API 응답과 임의 cross-origin 응답을 cache하지 않는다. build-versioned precache와 공개 아이콘·폰트·이미지의 최대 7일 runtime cache만 허용한다. |
| `SessionIsolationPolicy` | logout·인증 사용자 변경·household 변경은 이전 generation의 in-memory 응답·진행 중 요청·구독 namespace를 다음 query·endpoint 등록 전에 폐기한다. logout 성공 뒤에는 현재 generation이 없고, 사용자·가구 변경 성공만 명시된 새 generation을 연다. 공개 runtime cache는 actor와 무관하므로 generation에 귀속하지 않는다. generation에 귀속된 Cache Storage 항목은 원칙상 0건이어야 하며 발견되면 보안 계약 위반으로 삭제한다. |
| `FirebaseWorkerCompatibility` | Web config와 worker config는 같은 build 입력의 산출물이고 SDK 조합은 검증된 matrix 안에 있다. |
| `UpdatePolicy` | 새 worker는 waiting 상태로 설치한다. 사용자 승인 후 진행 상태를 표시하고 정확한 후보의 실제 controller 전환 뒤 한 번만 reload한다. 대기 중 새 입력은 적용 재승인 전까지 보존하며 시간 제한 강제 reload나 같은 활성화 요청의 반복 전송은 하지 않는다. |
| `NotificationNavigationPolicy` | 검증된 identifier로 same-origin 홈의 단일 edit query를 만들며 payload URL과 traversal 표현을 신뢰하지 않는다. |
| `WebResponseSecurityPolicy` | production 응답에 최소 권한 CSP·`frame-ancestors 'none'`·nosniff·안전한 Referrer·Permissions header를 적용하고 HTTPS hosting에서 1년 이상의 HSTS를 적용한다. wildcard framing·unsafe script/connect·`unsafe-url`·`max-age=0`은 build 실패다. |

## 5. Application Use Case 상세

### 5.1 `InitializePwaRuntime`

1. `BuildEnvironmentPort`에서 production 여부를 읽는다.
2. development면 `DisabledInDevelopment`를 반환한다.
3. 현재 root-scope registration을 조회한다.
4. 기존 `/sw.js`와 `/firebase-messaging-sw.js` 충돌 fixture를 포함해 예상 script URL과 다른 root registration을 telemetry에 기록하고 통합 worker 하나로 교체한다.
5. registration을 Firebase Messaging FID Adapter에 전달한다.
6. active worker와 version handshake 후 `Ready` 또는 `UpdateAvailable`을 반환한다. registration 실패는 기능 없는 `Ready`로 숨기지 않고 `Failed`다.

### 5.2 Worker install·activate

1. install fixture 목록을 원자적으로 precache한다. 필수 asset 하나라도 실패하면 후보 cache 전체를 폐기하고 성공 install이나 부분 cache로 처리하지 않는다.
2. 설치가 끝나면 열린 client에 `UPDATE_AVAILABLE`을 알리고 waiting 상태를 유지한다. 기존 active worker가 현재 화면과 background push를 계속 담당한다.
3. client는 미저장 입력이 없거나 사용자가 명시적 폐기를 승인한 경우 정확한 waiting version에 `ACTIVATE_WAITING_WORKER`를 한 번 보낸다. 최초 확인 취소는 입력과 현재 worker를 보존한다. 전송한 뒤에는 진행 상태를 표시하고 중복 활성화 요청을 차단한다.
4. worker는 요청이 화면이 관찰한 정확한 waiting version과 자신 모두에 일치할 때만 `skipWaiting()`하고, 모든 구 client가 종료된 경우에는 브라우저의 정상 lifecycle로 활성화된다.
5. activate에서 새 cache가 준비된 뒤 구 version cache를 정리하고 열린 client에 version을 broadcast한다.
6. 갱신을 선택한 client는 실제 controller가 승인한 후보인지 확인한다. 승인 이후 새 입력이 없으면 한 번만 reload한다. 새 입력이 생겼으면 현재 값을 유지하고 적용을 다시 승인받는다. 취소하면 화면에 남고, 재승인 시 이미 활성화된 후보에 메시지를 다시 보내지 않고 reload한다. 다른 후보의 전환과 중복 이벤트는 reload 근거가 아니다.
7. `postMessage` 실패나 후보의 `redundant` 전환은 진행 상태를 해제하고 현재 registration의 후보를 다시 확인한다. 지연 자체는 실패가 아니므로 시간 제한으로 후보를 버리거나 강제 reload하지 않는다. 같은 후보에 재전송해도 Chromium의 미완료 `skipWaiting()`은 활성화 준비를 다시 실행하지 않으므로 주기적 재시도를 추가하지 않는다.
8. 인증된 요청 중 지원이 종료된 `household-command.v0`만 서버가 `UPDATE_REQUIRED`로 거절한다. 누락되거나 알려지지 않은 버전은 `UNSUPPORTED_CONTRACT_VERSION`으로 거절한다. 두 경우 모두 처리 기록을 선점하거나 업무를 실행하지 않는다. 현재 `household-command.v1`과 응답 형식은 유지한다.
9. 명령 클라이언트는 `UPDATE_REQUIRED`를 받으면 전송을 멈추고 갱신 안내를 표시한다. 사용자가 입력을 따로 보관하고 폐기를 승인할 때까지 자동으로 새로고침하지 않는다. 먼저 닫히는 수동 지출·수입 추가 창과 지출 항목 분리 창은 거절된 입력을 같은 세션의 가계부 화면 메모리에 보관한다. 분리할 원본 거래의 버전과 항목별 금액·메모도 유지한다. 사용자가 ‘작성하던 입력 다시 열기’를 선택해야 복구하며 다른 창이나 새 입력을 덮어쓰지 않는다. 초안은 저장소에 기록하거나 버전을 바꿔 다시 전송하지 않는다.

버튼으로 바꾸는 카테고리, 자산 유형, 지출 태그 목록, 대출 상환 방식은 `[data-pwa-draft-value]`에 실제 선택값을 둔다. 클릭 직전 값과 현재 값을 비교해 입력 폐기 확인이 필요한지 판단한다. 원래 선택으로 되돌리면 해당 변경만으로는 확인하지 않는다.

기존 worker가 종료되는 순간 정적 요청이 도착하면 Chromium이 기존 worker를 다시 실행하고 기본 idle 종료를 기다릴 수 있다. Web API는 이 내부 종료 시간을 강제로 재설정하지 않는다. 이 설계는 진행·실패 상태와 입력 보존을 고치며 브라우저 지연 자체를 즉시 제거한다고 보장하지 않는다. 재현 근거와 검증 범위는 [작업 기록](../../../../operations/pwa-activation-race-2026-10-14.md)을 따른다.

### 5.3 Push·click

1. versioned payload의 `version`, `notificationId`, `title`, `body`, `route.kind`, `route.identifier` 존재·타입·빈 값과 허용 route kind를 검증한다.
2. 알 수 없는 version·필수 필드 누락·타입 오류·허용하지 않은 route는 표시하지 않고 contract metric을 남긴다.
3. 표시 가능한 최소 payload만 Notification API에 전달한다.
4. payload의 route kind와 identifier를 검증하고 URLSearchParams로 same-origin 홈의 단일 edit query를 만든다. dot·percent·이중 encoding·역슬래시 traversal은 거부한다.
5. 일치하는 기존 client가 있으면 focus 후 지출 열기 요청을 보내고 수락 시 재로딩하지 않는다. 수락이 없으면 1초 뒤 navigate하고, 창이 없거나 사라졌으면 새 창을 연다. focus 거절 자체는 기존 앱으로의 전달을 막지 않는다.

### 5.4 세션 purge·응답 보안

1. logout·인증 사용자 변경·household 변경이 시작되면 client는 이전 `sessionGeneration`으로 `PurgePwaSession`을 호출한다. logout은 `nextGeneration`을 받지 않고, 사용자·가구 변경만 새 generation을 입력한다.
2. client는 해당 generation에 속한 in-memory 응답·진행 중 요청·구독 namespace를 결정적으로 폐기한다. worker는 Cache Storage에서 generation 귀속 항목이 0건인지 검사하고, 발견하면 보안 계약 위반으로 기록한 뒤 삭제한다. 공개 정적 runtime cache는 actor와 무관하므로 유지한다.
3. purge 실패 시 다음 Actor의 query와 endpoint 등록을 시작하지 않고 이전 namespace를 격리한 `FailedAndIsolated` 상태를 반환한다. logout 성공은 current generation을 `undefined`로 끝내며, 사용자·가구 변경 성공만 새 generation의 read gate를 연다.
4. iPhone endpoint가 있으면 `RemoveEndpoint` 성공 뒤 session purge를 완료하고 나서만 logout을 성공으로 반환한다. 삭제 또는 purge 실패 뒤 `RegisterEndpoint` 호출은 0건이다.
5. Next response Adapter는 build에서 생성한 `WebResponseSecurityPolicy`를 문서와 API 응답에 적용한다. CSP nonce/hash가 필요하면 동일 request scope에서 생성하고 설정 문자열을 화면 코드에 복제하지 않는다. header validator는 directive의 실제 허용 범위와 HSTS `max-age`를 검사한다.

## 6. Port 설계

| Port | Adapter | 테스트 대역 |
|---|---|---|
| `ServiceWorkerContainerPort` | Browser `navigator.serviceWorker` | registration lifecycle Fake |
| `WorkerCachePort` | Cache Storage | in-memory cache Fake |
| `ClientRegistryPort` | Worker Clients API | focus/open Spy |
| `NotificationDisplayPort` | ServiceWorkerRegistration | notification Spy |
| `MessagingRegistrationPort` | Firebase Messaging | registration capture Stub |
| `FirebaseWorkerConfigPort` | typed build-time config generator | Web/worker config equality fixture |
| `BuildEnvironmentPort` | Next build config | prod/dev fixture |
| `WebSecurityHeaderPort` | Next headers/middleware·hosting config | response header Spy |
| `PwaTelemetryPort` | Web observability | redacting Spy |

## 7. 저장·트랜잭션·동시성

- cache 이름은 `household-static-<cacheVersion>`과 `household-public-runtime-v1`처럼 소유자와 version을 포함해 결정적으로 만든다.
- install 중 필수 asset이 하나라도 실패한 후보 cache는 entry 일부를 포함해 전부 폐기하고 active allowlist에 넣지 않는다.
- activate 정리는 active build version을 제외한 이 모듈 소유 precache에만 적용한다. 공개 runtime cache는 entry별 저장 시각을 기준으로 7일이 지난 항목만 제거한다.
- 두 탭이 동시에 초기화해도 동일 script/scope registration을 재사용한다.
- worker update와 FCM FID 재등록은 별도 작업이며 registration handoff만 동기화한다.
- cache key에 사용자 UID·householdId 같은 개인정보를 평문으로 넣지 않는다. 세션 격리는 불투명 `sessionGeneration` namespace로 수행한다.
- logout은 `RemoveEndpoint`와 session purge가 모두 성공하기 전까지 완료되지 않는다. 두 단계 중 하나라도 실패하면 새 Actor의 query와 endpoint 등록을 시작하지 않으며, retry로 두 단계가 모두 성공한 뒤에만 재개한다.
- IndexedDB나 Cache Storage를 Canonical 금융 저장소 또는 offline command queue로 사용하지 않는다.
- navigation HTML과 `/api/**`, 인증·가구·금융 응답은 offline fallback으로 이전 성공 응답을 돌려주지 않고 네트워크 실패를 그대로 반환한다.

## 8. Event·Projection·외부 연동

- worker/client message는 배포 내부 versioned contract이며 Outbox Event가 아니다.
- Notifications payload의 producer schema를 소비하되 수신자 계산을 복제하지 않는다.
- offline fetch 전략은 공개 Read Contract의 cache 허용 metadata를 소비한다.
- worker version, cache version, notification payload version을 독립 필드로 관측한다.

## 9. 오류·보안·관측성

- 등록·install·activate·push 계약 실패를 서로 다른 code로 기록한다.
- push payload의 임의 외부 URL, `javascript:` URL, dot·percent·이중 encoding·역슬래시 path traversal과 허용된 홈 목적지를 벗어난 route를 거부한다.
- 인증 응답, 가구 key, 거래 상세가 runtime cache에 들어가는지 보안 E2E로 검사한다.
- CSP violation, 누락·불완전 보안 header, endpoint 삭제·session purge 실패와 Firebase config/version mismatch를 서로 다른 code로 기록한다.
- metric: active registration 수, worker version mismatch, install failure, stale cache count, push contract failure, click routing failure.
- production 초기화 실패를 단순 console log 뒤 성공으로 처리하지 않는다.

## 10. 목표 패키지 구조

```text
web/src/platform/pwa/
  application/initializePwaRuntime.ts
  application/purgePwaSession.ts
  ports/serviceWorkerContainer.ts
  policy/cachePolicy.ts
  policy/sessionIsolationPolicy.ts
  policy/notificationNavigationPolicy.ts
  policy/webResponseSecurityPolicy.ts
  adapters/browserServiceWorker.ts
  adapters/firebaseWorkerConfig.ts
web/src/platform/pwa/worker/
  sw.ts
  cacheHandlers.ts
  messagingHandlers.ts
  clientMessaging.ts
web/public/manifest.json
```

`next.config`는 worker build 연결만 담당하고 lifecycle 정책을 계산하지 않는다.

## 11. 테스트 설계

| 요구사항 ID | 수준 | 테스트 대상 | 핵심 fixture·경계값 | 관찰 결과 | Canonical 테스트 ID |
|---|---|---|---|---|---|
| PWA-001 | I, E2E | 초기화·manifest | prod/dev, standalone, portrait | prod 한 registration·설치 가능, dev 비활성 | `T-PWA-INSTALL-001` |
| PWA-002 | Contract·실제 browser E2E | 통합 worker install/activate Adapter | 열린 구 client, 미저장 form, 새 worker | 새 worker는 waiting하고 현재 입력·controller를 보존하며 명시적 활성화 뒤 전환 | `T-PWA-006` |
| PWA-003 | production E2E | 통합 worker·endpoint cleanup barrier | 기존 두 root script, fetch, background push, click, Messaging handoff, 삭제·purge 성공/실패, 비인증·browser·desktop | root registration 하나, 별도 Firebase worker 0건, 삭제와 purge 뒤에만 재등록 | T-PWA-001 |
| PWA-004 | 보안 I, production E2E | CachePolicy·PurgePwaSession | method, Set-Cookie, private/no-store, 개인정보 query, 인증·금융 응답, logout, 사용자·가구 변경, 진행 request·subscription, purge 실패 | 민감 응답·PII cache key 0건, logout generation 없음, 이전 state 제거 또는 query·endpoint 격리 | T-PWA-002 |
| PWA-005 | Contract, production build | Firebase worker config generator·실제 artifact | Web/worker config drift, 지원·미지원 SDK 조합, compat·deprecated API·설정 hardcode | 통합 `/sw.js`와 단일 산출 config, drift·미지원·hardcode 조합은 build 실패 | T-PWA-003 |
| PWA-006 | Unit, 보안 E2E | NotificationNavigationPolicy | `/`, `?`, `#`, Unicode, dot·percent·이중 encoding·역슬래시 traversal, 잘못된 template, 외부·javascript URL | 검증된 단일 edit query만 전달, 수락한 기존 앱 reload 0회, 무응답·구버전·cold 복귀 | T-PWA-004 |
| PWA-007 | Contract, 보안 E2E | WebResponseSecurityPolicy | document/API, wildcard framing, unsafe script/connect, unsafe referrer, HSTS 0 | directive 의미가 최소 권한인 header만 적용하고 불완전 정책은 build 실패 | T-PWA-005 |
| PWA-008 | Unit, Integration, production E2E | WorkerVersionHandshake·ActivationPolicy·CachePolicy | 정확한 waiting version, 최초 확인 취소, 대기 중 새 입력, 정적 요청 경합, 전송 실패·후보 폐기, 다른 후보·중복 controllerchange, 부분 precache 실패, 7일 경계, 열린 비정적 GET | 진행 상태와 입력 보존, 새 입력은 적용 재승인, 실제 승인 후보로 한 번만 전환, 전송 실패·폐기 복구, 무효 재전송·강제 reload 없음, 기존 cache·비정적 요청 계약 유지 | T-PWA-006 |

추가 필수 시나리오:

- 두 탭 동시 초기화에도 root registration 한 개
- 기존 `sw.js`와 `firebase-messaging-sw.js` root 충돌 fixture를 통합한 뒤 Firebase Messaging이 동일 registration을 사용하는 contract test
- 알 수 없는 payload version과 외부 destination 차단
- 로그아웃 뒤 offline 재방문과 다른 사용자의 로그인에서 이전 가구 응답 부재
- offline 재방문과 cache version 변경 후 구 client 동작
- 생성 production artifact를 대상으로 한 Playwright + service-worker E2E
- 정상 갱신의 15초 활성화 기준은 유지하되 새로고침 후 로그인 화면과 폰트 준비를 먼저 확인한다.
- 정적 요청 경합은 별도 실제 Chromium 검사에서 worker 디버거를 연결하지 않고 재현한다. 45초 안에 브라우저가 실제 후보를 자연 활성화하고 문서를 보존하는지 검사한다. 이 경합 검사는 정상 갱신의 15초 기준을 대체하지 않는다.
- 실제 로그인·Emulator E2E는 기존 worker의 정적 HTTP 응답을 보류해 UI 진행·새 입력 보존·재승인 후 한 번 reload를 검사한다. worker와 메시지·시간을 대체하지 않는다.
- [실제 서비스 워커 교체 검사](../../../../../web/e2e/pwa-authenticated.spec.ts)는 지출 태그만 제거한 경우에도 새로고침을 보류하고 저장 뒤 적용할 수 있는지 확인한다. [갱신 UI 테스트](../../../../../web/src/__tests__/platform/pwaRuntimeUpdate.test.tsx)는 태그 추가·삭제, 상환 방식 변경과 선택 복원, 활성화 도중 명령 거절을 검사한다.
- [지원 종료 명령 검사](../../../../../web/e2e/command-update-required.spec.ts)는 실제 지출 요청의 버전만 v0으로 바꿔 에뮬레이터에 보낸다. 서버 거절과 거래 미생성, 갱신 안내, 두 번째 입력 보존과 첫 번째 입력 복원을 확인한다.

## 12. 확정 정책과 구현 순서

[DEC-051](../../../governance/decisions.md#dec-051)에 따라 새 worker는 waiting 상태로 설치하고, 미저장 입력이 없는 사용자의 갱신 선택 또는 모든 client 종료 뒤 재실행 때 활성화합니다. navigation HTML, 금융·인증·API 응답과 임의 cross-origin 응답은 cache하지 않으며 build hash 정적 asset과 공개 비민감 아이콘·폰트·이미지만 최대 7일 보존합니다.

worker 구현은 제품 결정이 아닙니다. 목표 구조는 하나의 root entry가 cache와 Firebase Messaging 수명주기를 조정하고, Workbox를 사용하더라도 generated worker를 별도 등록하지 않는 Composition Root로 고정합니다.

구현 순서:

1. 현재 production artifact에서 두 root worker 충돌을 재현하고 통합 뒤 root registration 하나·별도 Firebase worker 0건을 검증하는 `T-PWA-001`을 먼저 작성한다.
2. Firebase config generator와 SDK compatibility build test `T-PWA-003`을 추가한다.
3. 단일 worker entry와 Firebase registration handoff를 구현한다.
4. 민감 응답 deny-by-default CachePolicy, session purge와 안전한 click builder를 추가한다.
5. production 보안 header와 versioned cache·client handshake를 적용한다.
6. worker/client version handshake와 `T-PWA-006`을 활성화한다.
7. `T-PWA-001~006` 통과 뒤 별도 messaging worker 등록 코드와 worker 내부 설정 복사본을 제거한다.

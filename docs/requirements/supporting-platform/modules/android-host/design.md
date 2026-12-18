# Android Host·WebView·QuickEdit 모듈 상세 설계

AND-003은 첫 프레임에 네트워크나 WebView 초기화 없이 시작 그림을 표시한다. 웹의 원본을 APK에 함께 넣고 이후 배포된 그림은 검증해 다음 실행부터 사용한다.

AND-014의 구간별 계측은 [Android 시작 상세 계측 설계](../../../../operations/android-startup-diagnostics-2026-10-04.md)를 따릅니다. Native Activity clock의 두 준비 mark와 Web navigation clock의 기존 진단을 각각의 범위로 검증하며 서로 차감하지 않습니다. 기존 bridge·방문 명령·total 로그를 확장하고 최신 자료 표시 조건 및 플랫폼별 조회 경로를 유지합니다.

> 요구사항: [Android Host·WebView·QuickEdit 모듈 요구사항](requirements.md)  
> 상위 지도: [지원·읽기·플랫폼 영역](../../requirements.md)  
> 공통 형식: [모듈 상세 설계 규약](../../../governance/module-design-standard.md)  
> 목표 아키텍처: [목표 Clean Architecture 설계](../../../../architecture/target-clean-architecture.md)

## 1. 설계 목적과 추적성

이 설계는 `AND-*`, `QE-*` 요구사항을 Android UI shell과 얇은 Client Adapter로 구현하기 위한 기준이다. Android Host는 거래 규칙을 판정하거나 Firestore에 직접 쓰지 않는다. OS 권한, WebView, origin 제한, local mirror와 QuickEdit 화면을 소유하고 모든 거래 변경은 Ledger 공개 Command로 위임한다.

공통 `Result`, 인증·tenant 원칙과 테스트 형식은 [상세 설계 규약](../../../governance/module-design-standard.md)을 따른다. Bridge와 QuickEdit의 wire DTO는 `contracts/` schema에서 Kotlin 타입을 생성한다.

## 2. 모듈 경계와 책임

| 내부 구성요소 | 책임 | 소유하지 않는 것 |
|---|---|---|
| Host Gate | OS 권한 상태를 capability로 변환하고 표시 화면 결정 | 결제 알림 출처 허용 정책 |
| Web Shell | 시작 URL, navigation, 뒤로가기, lifecycle | Web 업무 화면과 PWA worker |
| Secure Bridge | 허용 origin의 Web과 Native 기능 연결 | 가구 인증·인가의 최종 판정 |
| Native Auth Adapter | Credential Manager·Firebase Auth로 Google Principal 획득, Firebase custom token으로 WebView 로그인 연결 | embedded WebView OAuth·Membership 판정 |
| Session Mirror | Web session을 Android 입력 기능에 전달하는 비권위 cache | Household·Member 원본 |
| QuickEdit | 저장 완료 거래의 편집 UI와 Command 호출 | 거래 분할·삭제의 서버 불변식 |
| Host Notification Adapter | foreground 알림 표시와 QuickEdit 진입 | 수신자 계산·FCM 전송 |

모듈 밖에서는 Activity, SharedPreferences 또는 WebView 구현을 import하지 않는다. Android `:app`의 Composition Root가 각 Port 구현을 조립한다.

## 3. 공개 계약

### 3.1 Host 입력 계약

| 이름·종류 | 호출자 | 입력 | 결과 | 권한·일관성 |
|---|---|---|---|---|
| `EvaluateHostAccess` Query | `MainActivity.onCreate/onResume` | OS capability snapshot, QuickEdit 설정 | `ShowPermissionGuide` 또는 `ShowWebShell` | 로컬 조회; 쓰기 없음 |
| `InitializeWebShell` Command | Activity | environment, saved navigation state | `WebShellReady(startUrl, bridgeState)` | 허용 URL 정책 검증 후 한 번만 load |
| `HandleBackNavigation` Command | Activity | 현재 화면, `canGoBack` | `NavigateWebHistory` 또는 `DelegateToActivity` | 로컬 상태 전이 |
| `SynchronizeSessionMirror` Command | 허용 origin Web page의 `session.refresh` | Native 인증 세션으로 권위 조회한 Membership 결과 | scope 또는 typed 거부 | caller의 가구·멤버 ID를 신뢰하지 않고 단일 local-store commit |
| `RequestNotificationDisplayPermission` Command | Host 안내 UI | API level, 현재 표시 capability, 사용자 action | `Granted`·`Denied`·`NotRequired` | API 33+에서만 OS dialog; 앱 진입 gate와 분리 |
| `BeginGoogleSignIn` Command | Android 로그인 화면 | Credential Manager 결과 | `Authenticated(principalRef)`·`Cancelled`·typed 실패 | Native Firebase Auth; Google credential 비노출 |
| `ExchangeWebViewSession` Command | 허용 origin top-level WebView의 `auth.sign-in` | Native Firebase Auth UID로 `createWebViewSessionToken` 호출 | `webview-session-token.v1`의 Web용 custom token·principalUid·Membership 해석 결과 또는 typed 거부 | Native App Check·Auth 검증, 동일 UID 확인; 자체 handle·5분 TTL·소비 저장소 없음(DEC-073) |
| `OpenQuickEdit` Command | 결제 수집 Client Adapter | 저장된 transaction ID와 표시 snapshot | `Opened`, `Queued` 또는 `Suppressed(reason)` | QuickEdit capability 판정 뒤 session 범위 FIFO에 멱등 등록 |

[DEC-004](../../../governance/decisions.md#dec-004)에 따라 Host Gate는 최초 진입과 resume 시 알림 접근·overlay capability를 모두 요구한다. 두 권한이 준비된 뒤 Web Shell을 표시한다. API 33+ 알림 표시 권한은 편의 capability일 뿐 이 gate에 포함하지 않는다. `OpenQuickEdit`은 이 OS capability와 별도로 사용자 QuickEdit 설정을 확인하며, 설정이 꺼져 있으면 `Suppressed(UserDisabled)`를 반환한다.

Android 11 이상에서는 MainActivity 시작 테마에만 투명 속성을 둔다. 홈에서 실행할 때는 미리보기 비활성화만으로 시스템 시작 창이 생략되지 않기 때문이다. `onCreate`에서 기본 테마를 적용하고 `setTranslucent(false)`를 호출해 실제 앱 창은 첫 프레임부터 불투명하게 표시한다. Android 8~10은 시작 미리보기를 비활성화한다. 시스템에서 시작 창을 강제하는 경우에 대비해 남색과 산타 아이콘을 유지한다. 런처의 창 확대 동작은 시스템에 맡긴다.

필수 권한이 있으면 새 실행 첫 프레임에서 `StartupLayout`에 화면 크기별 배경과 그림, 검증된 세션의 가구명 또는 앱 이름, 부제와 점을 함께 표시한다. 이후 WebView를 생성한다. 권한이 없으면 안내를 먼저 표시한다.

웹 빌드는 `startup-{night,tablet,wide,illustration}.webp` 원본과 SHA-256 목록을 같은 출처의 `/launch/artwork-v1/`와 `/launch/artwork-v1.json`에 게시한다. 앱은 탐색을 시작한 후 별도 스레드에서만 이 고정 경로를 조회한다. 크기·해시·정적 WebP 디코딩 검사를 통과한 네 장을 앱 전용 파일로 원자 교체한다. 새 그림은 다음 실행부터 사용하고, 실패 시 직전 정상본 또는 내장 그림을 사용한다. 원본이 내장본으로 돌아오면 캐시를 해제한다. 시스템 시작 아이콘과 네이티브 배치는 APK에 포함된다.

첫 신뢰 문서에만 `__HOUSEHOLD_STARTUP_ELAPSED_MS__`로 첫 그림 표시부터 탐색 직전까지 걸린 시간을 전달한다. 브리지가 있는 웹은 여기에 `performance.now()`를 더해 최소 3초에서 뺀다. `data-startup-handoff="elapsed-v1"`이 있는 시작 화면을 준비된 본문이 대체하면 `startup.content-ready`를 한 번 보낸다. 앱은 해당 WebView가 그릴 준비를 마치면 터치와 접근성을 즉시 본문으로 넘긴다. 그 위의 시작 그림만 150ms 동안 흐려지며 사라진다. 시스템 애니메이션이 꺼져 있거나 권한 안내·문서 오류·렌더러 종료로 중단되면 즉시 걷는다. 구 문서·관리자 조회는 자체 준비 신호를 기다리지 않으며, 신호가 유실돼도 마지막 문서 표시 확인으로부터 25초 뒤에는 문서를 드러낸다. 이 시간은 웹의 20초 오류 경계보다 길다. 화면 재생성·렌더러 복구에는 시작 그림을 다시 올리지 않는다.

v2.0.12 등 기존 APK와의 [호환 계약](../../../../operations/startup-native-handoff-2026-10-15.md)을 위해 웹은 `household-native-startup=content-ready-v1` 메타데이터와 기존 `__HOUSEHOLD_NATIVE_STARTUP__` 신호에 대한 인계를 유지한다. 경과 시간 없이 기존 신호만 받은 웹은 3초를 자체 계산한다. 두 신호가 없는 PWA 및 v2.0.23~30에서는 웹만 시작 화면을 표시한다.

첫 실행 그림과 함께 표시하는 가구명은 암호화된 `SessionMirror`에서 읽는다. 로그인이나 세션 갱신 시 서버가 활성 멤버를 확인했지만 구형 `members` 배열이 없어 응답의 `household`가 생략된 경우, 확인된 가구 문서의 `name`만 서버에서 읽어 보완한다. 문서 조회가 실패하거나 1.5초를 넘기면 이름 없이 세션을 저장한다. 가구 식별자가 불일치하는 응답은 사용하지 않는다. 같은 가구·멤버의 이름 갱신은 세션 세대를 바꾸지 않는다. 다른 가구로 전환하거나 로그아웃하면 기존 큐와 세션 정리 규칙을 적용한다.

Web 제목의 표시와 cache·권한 경계는 [LED-001 시작 화면 설계](../../../contexts/household-finance/modules/ledger/design.md#82-조회와-projection)를 따른다. 서버 HTML에는 개인 가구명 대신 앱 이름 `모두의 가계부`를 넣고 제목 → 동기 스크립트 → 그림의 파싱 순서로 기기의 허용된 기존 이름을 그림과 같은 첫 화면부터 표시한다. 사용할 이름이 없거나 관리자 조회·확정 로그아웃·손상·저장소 접근 거부이면 이전 가구명 없이 앱 이름을 표시한다. JS 청크·hydration·인증 응답을 기다리지 않으며 HTML 분할 전송에서도 그림만 선행하지 않아야 한다. 표시용 이름이 인증·원장 조회·최소 표시시간을 변경하지 않는지는 LED-001의 실제 production build·임시 blocking script를 통한 파서 중단·Auth 응답 보류 검사로 확인한다.

AND-015의 네이티브 업데이트는 Android 앱이 빌드 시 지정한 공개 저장소에서만 조회합니다. 새 APK를 다운로드해 크기와 SHA-256, 패키지명과 서명 일치, 공개 버전명과 설치본보다 높은 버전 코드를 확인합니다. 여기까지 실패하면 네이티브 설치 창을 띄우지 않습니다. 검증이 끝나면 설치가 완료될 때까지 메인 화면에서 업데이트를 미룰 수 없습니다. 설치를 허용한 기기에서 앱을 새로 열고 아직 입력하지 않았다면 자동 설치를 시도합니다. 사용 중에는 설치 버튼을 표시합니다. 권한 거절이나 설치 취소·실패 시 같은 창에서 다시 시도할 수 있습니다.

웹 빌드의 `NEXT_PUBLIC_ANDROID_UPDATE_REPOSITORY`에 해당 앱의 공개 저장소(`OWNER/REPO`)를 지정한 경우에만 별도로 최소 버전을 적용합니다. 공통 레이아웃에서 Android 브리지의 `app.get-version`을 확인한 후 인증과 가구 조회를 시작합니다. 2.1.0 미만이면 2.1.0 APK를 여는 같은 창 링크만 제공하고, 버전 확인 실패 시 재확인을 제공합니다. 두 화면 모두 `startup.content-ready` 인계를 유지합니다. 링크를 눌러도 해제하지 않습니다. 브리지가 없는 웹·PWA와 저장소를 지정하지 않은 개인 설치는 제외합니다. 기존 문서는 새 웹이 로드될 때부터 적용하며 별도 네이티브 알림 수집·퀵에딧은 제어하지 않습니다. 지원 기준을 바꾸기 전까지 대상 릴리스 자산을 유지합니다.

### 3.2 JavaScript Bridge v1

Bridge는 임의의 다수 메서드 대신 하나의 versioned message 계약으로 수렴시킨다.

```kotlin
data class BridgeRequestV1(
    val requestId: String,
    val operation: BridgeOperationV1,
    val payloadJson: String?
)

sealed interface BridgeResultV1 {
    data class Success(val requestId: String, val payloadJson: String?) : BridgeResultV1
    data class Rejected(val requestId: String, val code: String) : BridgeResultV1
    data class Failure(val requestId: String, val code: String) : BridgeResultV1
}
```

지원 operation:

- `auth.sign-in`: Native 로그인과 서버 custom token 발급을 거쳐 Web 로그인 정보 반환
- `auth.sign-out`: Native 인증·mirror·endpoint 정리
- `session.refresh`: Native가 서버에서 권위 조회한 Membership으로 mirror 동기화
- `quick-edit.get-overlay-enabled`, `quick-edit.set-overlay-enabled`: 현재 mirror와 일치하는 scope의 표시 설정 조회·변경
- `quick-edit.get-update-feedback`, `quick-edit.ack-update-feedback`: 현재 Principal·가구·멤버가 접수한 UPDATE의 로컬 표시 힌트 조회·완료 결과 ack
- `app.get-version`, `performance.get-app-launch-duration`

Bridge 호출은 현재 top-level document의 실제 origin이 `AllowedWebOriginPolicy`에 포함될 때만 처리한다. origin 변경, redirect, subframe, 불명확한 origin은 `Rejected(ORIGIN_NOT_ALLOWED)`다. 가구 키는 호환 입력으로만 받고 인증 증명으로 사용하지 않는다.

Bridge 작업은 Activity lifecycle에 연결된 WebView별 coroutine scope에 속하며 응답 직전에 취소 여부와 현재 WebView 일치를 확인한다. Activity 종료 또는 renderer 교체 때 해당 scope를 취소한다. 인증 Adapter가 취소를 실패 결과로 변환하더라도 해제된 WebView에 응답하지 않는다.

Google 로그인 UI는 embedded WebView에서 실행하지 않습니다. 실제 `NativeAuthCoordinator`가 Credential Manager와 Firebase Auth를 사용합니다. `createWebViewSessionToken` callable은 Native App Check와 Firebase Auth를 검증하고, 인증 UID의 Membership을 권위 해석한 뒤 Web·Native용 custom token을 발급합니다. caller가 보낸 householdId·memberId·status와 사용자별 view projection은 Membership 증거로 신뢰하지 않습니다. canonical Membership·Member의 존재, active 상태와 Principal/가구/멤버 일치를 확인하며 여러 active view나 불일치는 typed invariant 오류로 거부합니다. 최초 방문자는 가구 생성·참여로 안내할 수 있도록 가구 권한 claim 없이 로그인합니다.

[DEC-073](../../../governance/decisions.md#dec-073)에 따라 응답 계약은 `webview-session-token.v1`을 유지합니다. 서버는 `customToken`, `nativeCustomToken`, `principalUid`, `signedInUserResolution`을 함께 반환합니다. Native는 현재 인증 UID와 응답 UID를 확인하고 Native용 토큰으로 세션을 갱신합니다. Web bridge는 Web용 `customToken`과 UID·해석 결과만 전달하며 Web은 `signInWithCustomToken`으로 로그인한 UID가 응답 UID와 일치할 때만 resolution을 최초 SessionScope에 사용합니다. 결과가 없는 실제 구버전 응답만 기존 Membership Command로 fallback하며 현재 서버의 resolution 실패나 어느 한쪽 토큰 발급 실패를 부분 성공으로 바꾸지 않습니다. 별도 exchange handle·Membership receipt 저장소와 최대 5분·1회 소비 보장은 두지 않습니다. 토큰 검증·만료는 [Firebase SDK 계약](https://firebase.google.com/docs/auth/admin/create-custom-tokens)을 따르며 로그인 후 세션 유지 시간과 구분합니다.

DEC-068에 따라 정상 영속 Web Auth를 우선 재사용합니다. Web Auth가 없거나 갱신 실패·5초 무응답일 때 Native 교환을 요청하고 매 시작마다 prewarm 교환을 수행하지 않습니다. Native callable의 `UNAUTHENTICATED`는 Native Auth를 한 번 재인증한 뒤 재시도합니다. local Membership·Household metadata는 표시용 cache이며 실제 read/write는 Rules·Functions가 검증합니다. Google credential·Firebase ID/refresh token·legacy householdKey를 범용 Bridge 메서드로 반환하지 않습니다.

### 3.3 QuickEdit Client 계약

웹 지출 추가·수정·분리와 Android 퀵에딧·분리는 [공통 팔레트](../../../../../web/src/shared/expense-ui/categoryPalette.json)에서 색점, 이전 색상 조합 보정, 선택 테두리와 배경을 읽습니다. 카테고리는 전체 이름으로 표시하고 선택과 저장에는 ID를 사용합니다. 태그 입력은 [공통 한도](../../../../../web/src/shared/expense-ui/limits.json)를 사용합니다. Android는 빌드 때 두 파일을 APK에 포함하므로 설치한 앱의 표시는 업데이트 후 바뀝니다. 양쪽 테스트는 [같은 입력과 기대 결과](../../../../../web/src/__tests__/fixtures/expense-ui/)를 사용합니다.

```kotlin
data class QuickEditSnapshotV1(
    val transactionId: String,
    val merchant: String,
    val amountInWon: Long,
    val categoryId: String?,
    val memo: String?,
    val tags: List<String> = emptyList(),
    val aggregateVersion: Long?
)
```

QuickEdit Controller가 소비하는 서버 Port:

| Client Port | 서버 제공 계약 | 성공 후 UI 결과 |
|---|---|---|
| `UpdateTransactionClient` | Ledger `UpdateTransaction` | command outbox가 비동기로 호출하고 정규 성공 때 entry 완료 |
| `DeleteTransactionClient` | Ledger `DeleteTransaction` | command outbox가 비동기로 호출하고 정규 성공 때 entry 완료 |
| `SplitTransactionClient` | Ledger `SplitTransaction` | command outbox가 비동기로 호출하고 정규 성공 때 entry 완료 |
| `RequestHouseholdNotificationClient` | Ledger의 명시적 알림 요청 Command | command outbox가 비동기로 호출; 로컬 미저장 편집은 포함하지 않음 |
| `ListActiveCategoriesClient` | Category `ListActiveCategories` | 선택 목록 표시 |

모든 쓰기는 인증 token, `householdId`, `idempotencyKey`, 예상 `aggregateVersion`을 포함한다. Activity의 즉시 종료는 Keystore outbox commit과 WorkManager 영속 예약으로 구성된 로컬 접수 결과이며 업무 성공이 아니다. 성공 Toast와 업무 완료 event는 `Success` 또는 동일 요청의 `AlreadyProcessed`를 받은 뒤에만 발생한다.

### 3.4 QuickEdit 태그 계약 — QE-013

태그의 업무 규칙은 [Ledger LED-011·LED-012](../../../contexts/household-finance/modules/ledger/design.md#321-태그-값과-호환-계약--led-011)이 소유합니다. QuickEdit은 `tags?: string[]`를 기존 v1 snapshot·일반 Ledger Command의 선택 필드로 전달합니다. 별도 태그 저장소, QuickEdit 전용 서버 명령 또는 새로운 envelope version을 만들지 않습니다.

Activity 원본은 하나의 `LedgerTransactionSnapshot`이며 수정·분할 순간 `QuickEditDraft`와 비교하여 변경 필드만 보냅니다. expectedVersion은 이 원본의 버전입니다. 기존 Intent extra의 기록·복원은 `QuickEditSnapshotIntent`에서 함께 관리하며 extra 이름·구버전 태그 누락·기본 버전 호환을 유지합니다. 편집 중 입력은 화면 상태에 남고, 분할은 분할 버튼을 누른 순간의 초안 전체를 고정합니다.

| 경계 | 계약 |
|---|---|
| 서버 표시 snapshot → Android DTO → Intent → 화면 | 제공된 태그를 같은 순서로 초기 표시합니다. 필드가 없는 구버전 응답·Intent는 태그 없는 표시로 호환하며 태그를 가져오기 위한 추가 Query를 만들지 않습니다. 서버 응답에 필드가 있지만 null·비배열·비문자열 원소이면 계약 실패로 처리하며 정상 빈 배열로 바꾸지 않습니다. |
| 표시 FIFO JSON | tags가 있으면 암호화 snapshot과 함께 round-trip하고 구버전 필드 누락도 읽습니다. 태그 확장 때문에 기존 entry를 폐기하거나 큐의 순서를 바꾸지 않습니다. |
| 입력·정규화 | 앞뒤 공백·선행 `#`·빈 태그·동일 문자열 중복을 제거하고 최초 순서·철자·내부 공백을 보존합니다. 신규/변경된 배열만 최대 10개·각 30 Unicode code point를 검증하며 IME 조합 중 Enter는 확정으로 소비하지 않습니다. |
| 일반 Update | 변경된 배열만 `patch.tags`에 넣습니다. 태그만 변경한 요청도 제출하며 `[]`는 전체 제거, 생략은 현재 서버 태그 보존입니다. 다른 필드만 수정할 때 기존 초과값을 잘라내거나 재검증해 거부하지 않습니다. |
| 항목 Split | 분할을 여는 순간 입력 중인 태그까지 포함한 전체 form을 immutable baseDraft로 고정합니다. 변경된 태그를 `operation.baseDraft.tags`에 넣고 각 항목의 생략된 tags는 이를 상속합니다. 변경 없는 tags는 생략해 원본을 보존하고 `[]`만 명시적 제거입니다. 태그 정규화·한도 실패는 원본과 파생 전체 무변경입니다. |
| command outbox JSON·재시도 | tags 값과 필드 존재 여부를 고정 envelope 그대로 암호화하고 decode·재시작·재전송에서도 보존합니다. 같은 commandId·idempotencyKey·expectedVersion 및 기존 72시간·실패 알림 정책을 유지합니다. |

화면은 메모 아래 `태그` 레이블과 `태그를 입력하세요` 안내를 사용합니다. 선택한 태그는 배경·테두리·안쪽 여백 없는 파란색 `#태그` 텍스트와 개별 제거 조작으로 표시하고, 단일 태그 입력과 추가 조작으로 확정합니다. 내부 공백·쉼표·선행 이외 위치의 `#`는 태그 이름의 일부로 유지하며 구분자로 나누지 않습니다. 태그 값에 `#`를 붙이는 표시는 UI 표현이며 메모에 태그 문자열을 합쳐 저장하지 않습니다. 태그 검증 실패는 outbox 접수 전에 표시하여 사용자가 같은 초안을 수정할 수 있게 합니다. 서버는 UI 검증과 별개로 기존 Ledger Domain 정책을 최종 적용합니다.

입력·전달·실제 서버 저장의 검증 경계와 실행 결과는 [작업 기록](../../../../operations/quick-edit-tags-2026-09-23.md)에 연결합니다.

### 3.5 QuickEdit UPDATE의 같은 앱 즉시 표시

`QE-002`·`QE-012`의 Native UPDATE는 trusted bridge를 통해 일반 Web 수정의 [Ledger 낙관적 Projection](../../../../../web/src/features/ledger/application/ledgerOptimisticProjection.ts)을 소비합니다. Native는 서버 쓰기를 계속 소유하고 Web은 같은 Command를 재제출하지 않습니다. pending 전달은 로컬 접수 뒤의 표시 힌트이며 서버 성공 Toast·업무 완료 event를 허용하는 예외가 아닙니다.

| 계약 | 필드·결과 |
|---|---|
| `quick-edit.get-update-feedback` 입력 | `principalUid`, `householdId`, `memberId` |
| `quick-edit-update-feedback.v1` 응답 | 최상위 `contractVersion`, `principalUid`, `householdId`, `memberId`, `nativeSessionGeneration`, `updates`; 별도 scope object 없음 |
| `updates[]` | `commandId`, `transactionId`, `expectedVersion`, 기존 Update `patch`, `state: pending / succeeded / failed`, 선택적 `transaction` |
| `quick-edit.ack-update-feedback` 입력 | 세 identity와 응답의 `nativeSessionGeneration`, 적용한 완료 `commandIds` |
| `household-account:quick-edit-updates-changed` | payload 없는 snapshot pull 신호. 거래·태그·인증값이나 성공 판정을 event에 담지 않음 |

각 bridge operation은 기존 top-level origin·현재 WebView 검증과 Native Auth/SessionMirror의 세 identity 일치를 확인합니다. Web은 응답 identity와 현재 세션을 다시 확인합니다. Native generation은 Native 내부 snapshot/ack에만 사용하고, Web generation은 비동기 pull 시작/완료의 현재 세션 확인에만 사용합니다. 두 generation 값을 같은 식별자로 비교하지 않습니다.

처리 순서는 다음과 같습니다.

1. 암호화 outbox commit과 WorkManager 영속 예약이 완료된 UPDATE만 pending 힌트가 됩니다. 접수 실패는 현재 QuickEdit을 유지합니다. DELETE·SPLIT·알림 요청은 이 feedback 배열에 넣지 않습니다.
2. 초기 Web 연결·Activity resume·변경 event에서 snapshot을 pull하고 인증 복구의 `remoteReadEpoch` 변경 때 같은 identity에서도 재연결합니다. 같은 `commandId`는 같은 Web mutation에 한 번 연결하여 기존 `beginUpdate`를 사용합니다. API 미지원 `UNKNOWN_OPERATION`이면 기존 원장 구독을 유지합니다.
3. `pending`은 서버 확정 전 표시이며 retryable 중에는 유지합니다. `succeeded`는 서버가 반환한 실제 Canonical 거래로 `commitUpdate`하고, `failed`는 해당 mutation만 `rollback`합니다. Canonical을 patch로 만들어 성공으로 가정하지 않습니다.
4. 공통 Projection은 Native `expectedVersion` 조건으로 최신 원장 version을 보호합니다. source에 이미 없는 거래는 pending·완료 Canonical로 재삽입하지 않습니다. 첫 목록 전 pending은 source publish까지 보류하고 완료가 먼저 오면 ack한 뒤 server-first 조회로 수렴합니다. session 전환의 늦은 응답과 ack는 새 projection·Native feedback에 영향을 주지 않으며 Web scope 객체의 수명도 검사합니다. Web의 다른 mutation도 함께 지우지 않습니다.
5. 완료 결과를 Web에 적용한 뒤 ack합니다. 성공·실패 feedback은 프로세스 메모리에서 최대 256개·72시간 동안만 전달 대기하고 ack/session 종료 또는 상한 도달 시 정리합니다. 이 상한은 서버 원장과 pending의 수명을 바꾸지 않습니다. 같은 거래의 Native DELETE·SPLIT 성공은 이전 UPDATE 완료 힌트도 제거합니다. ack는 outbox command·실패 알림의 완료 신호가 아닙니다.

기존 성공 outbox 즉시 삭제, FIFO, 15분 재예약, retryable의 72시간 상한과 terminal 실패 알림 수명은 유지합니다. process 재시작은 영속 pending을 복구 예약 성공 또는 실제 Worker 전송 시작 뒤 힌트로 공개하고 이미 성공한 항목은 기존 server-first 원장 초기 조회에 맡깁니다. 완료 Canonical을 새 영속 저장소에 복제하지 않습니다. 상세 수용 조건과 실제 실행·미실행 검증은 [작업 기록](../../../../operations/quick-edit-immediate-feedback-2026-09-28.md)에서 구분합니다.

## 4. 플랫폼 상태와 불변식

업무 Aggregate를 만들지 않고 다음 플랫폼 상태와 Policy를 둔다.

| 모델·Policy | 불변식 |
|---|---|
| `HostCapabilitySnapshot` | 알림 접근, overlay, 알림 표시 권한을 각각 판정한다. component 비교는 정확한 `ComponentName`으로 한다. |
| `WebShellState` | 각 WebView에서 시작 URL을 중복 load하지 않는다. 권한 안내 화면에서는 Web history를 소비하지 않는다. `onDestroy`에서 메시지 listener 제거·로딩 중지·View 분리·WebView 해제를 수행하여 이전 문서의 연결을 남기지 않는다. `onPause/onStop`에서는 정상 문서를 유지하며 Activity 재생성은 저장된 navigation을 새 WebView에 복원한다. renderer 종료 시 손상된 WebView 참조와 bridge 작업을 해제하고 새 WebView에 마지막 허용 URL을 복원한다. 배경 종료는 다음 전경 복귀 때 자동 복구한다. |
| `AllowedWebOriginPolicy` | scheme, host, 유효 port가 모두 일치해야 한다. path 문자열 prefix로 origin을 판정하지 않는다. |
| `SessionMirror` | schemaVersion·sessionGeneration·householdId·memberId·sourceVersion·updatedAt을 Android Keystore 기반 암호화 저장소의 한 snapshot으로 저장한다. sessionGeneration은 actor scope를 교체할 때마다 새 값으로 발급하고 household/member와 함께 원자 교체한다. 일부 갱신과 표시 이름 key를 허용하지 않으며 key는 export·backup하지 않는다. |
| `SessionTransitionJournal` | Queue purge 시작 전 이전·목표 generation만 보호 저장하고 mirror commit 뒤 제거한다. purge 뒤 commit 전 중단 흔적은 재시작 시 mirror를 비워 어떤 Actor의 수집도 시작하지 않는 fail-closed 상태로 복구한다. |
| `QuickEditPreferenceKey` | `(householdId, memberId)`의 안정 ID만 사용한다. 표시 이름 변경은 key를 바꾸지 않으며 legacy 이름 key는 한 번만 이관한다. |
| `SensitiveStoragePolicy` | 인증·mirror·legacy key·WebView 민감 저장소·Queue는 backup/device transfer denylist가 아니라 기본 거부 대상이고, 비민감 설정만 allowlist한다. SessionMirror와 Queue는 Keystore-backed encryption을 사용한다. |
| `QuickEditForm` | transaction ID가 있어야 Command 가능하고 금액은 양의 원 단위 정수다. memo의 빈 문자열과 명시한 빈 tags 배열은 삭제 값이다. tags의 생략과 빈 배열은 구분하며 입력 규칙은 Ledger LED-011을 재사용한다. |
| `SplitDraft` | 최소 2항목, 각 항목 양수, 합계 원금 일치. 2항목일 때만 반대 금액 자동 조정한다. |
| `QuickEditQueueEntry` | `(sessionGeneration, householdId, memberId, transactionId, sequence, enqueuedAt)`과 선택적인 `quickEditSnapshot`을 Keystore 기반 암호화 저장소에 보존한다. snapshot은 서버가 같은 created 결과에서 확정한 거래 ID·가맹점·금액·회계일·시각·카테고리·memo·선택적 tags·aggregateVersion만 가진다. 같은 session·transaction ID는 중복될 수 없고 sequence는 단조 증가한다. |
| `QuickEditCommandOutboxEntry` | 일반 Ledger Command의 session scope·transaction ID·생성 시 고정한 commandId·idempotencyKey·versioned payload·접수 시각·delivery 상태를 별도 Keystore 암호화 저장소에 원자 보존한다. QuickEdit 전용 업무 모델을 만들지 않으며 retryable 결과에서 envelope를 재생성하지 않는다. |
| `QuickEditPresentationPolicy` | 한 번에 가장 오래된 유효 항목 하나만 표시한다. 현재 항목을 후속 거래가 덮어쓰지 않으며 command outbox commit·WorkManager 영속 예약 성공 또는 명시 닫기 뒤에만 다음 항목으로 진행한다. outbox 쓰기·예약 실패에서는 진행하지 않는다. 표시 FIFO는 시간 TTL로 버리지 않고 stale 판정 또는 session purge 전까지 보존한다. |
| `QuickEditCommandDeliveryPolicy` | outbox commit부터 WorkManager 영속 예약·접수 판정까지를 session purge와 같은 짧은 lifecycle 임계 구역에 두고 로컬 접수 경계로 삼는다. 서버 왕복은 이 임계 구역 밖에서 수행하여 느린 응답이 다음 QuickEdit 접수를 막지 않는다. retryable 결과는 같은 envelope로 접수 후 정확히 72시간 전까지 FIFO 재시도하고 앞 명령을 뒤 명령이 추월하지 않는다. Success·AlreadyProcessed는 즉시 삭제한다. Conflict·영구 거부·계약 실패·만료는 Command 자동 재시도 없이 실패 알림 전까지만 `needs-attention`으로 암호화 보존하고, 권한·앱·채널 차단 시 알림 Worker 재시도를 유지하며 전달 성공 뒤 payload를 삭제한다. 복호화·versioned codec 손상은 payload를 fail-closed 삭제하고 비민감 손상 플래그를 별도 보존한다. 다른 SessionScope entry는 전송하지 않는다. |
| `SplitDraftSourcePolicy` | 분할 버튼을 누른 순간 현재 `QuickEditForm` 전체를 immutable draft로 고정한다. 저장 snapshot으로 되돌리거나 선행 Update를 호출하지 않는다. provenance는 포함하지 않는다. |
| `SensitiveOverlayPolicy` | DEC-045에 따라 `FLAG_SECURE`·최근 앱 마스킹은 사용하지 않고 캡처를 허용하되 keyguard 우회·외부 Activity 진입·앱 로그 민감값 기록을 금지한다. |

Client 검증은 즉시 피드백용이다. Ledger가 같은 불변식과 원자성을 서버에서 최종 검증한다.

## 5. Application Use Case 상세

### 5.1 `EvaluateHostAccess`

1. `PermissionStatePort`에서 정확한 OS capability를 읽는다.
2. `QuickEditPreferencePort`와 `OverlayPermissionPolicy`로 필요한 capability를 계산한다.
3. 누락 capability와 해당 설정 화면 action을 반환한다.
4. Web Shell 진입 가능 여부와 Android 13+ 알림 표시 capability를 별도로 표현한다.
5. `onResume`마다 재평가하되 설정 화면을 자동으로 다시 열지 않는다.

### 5.2 `InitializeWebShell`

1. `StartUrlPolicy`가 build environment에 맞는 HTTPS URL을 반환한다.
2. WebView에 JavaScript·DOM storage와 최소 보안 설정을 적용한다.
3. `SecureBridgeAdapter`를 등록하고 navigation마다 origin capability를 재계산한다.
4. 저장된 URL이 없을 때만 시작 URL을 load한다.
5. 허용하지 않은 navigation에서는 Bridge를 비활성화하고 보안 event를 기록한다.
6. Web application은 Firestore realtime 구독을 사용한다. Android WebView와 iPhone 홈 화면 PWA는 memory cache를 사용해 IndexedDB cache-only 고착과 이전 실행의 primary lease·초기 저장소 작업 대기를 피한다. 일반 브라우저는 multiple-tab IndexedDB `persistentLocalCache`를 유지한다. 모바일 Firestore의 실행 간 resume token은 보존하지 않아 재전송이 늘 수 있지만, 별도 Firebase Auth 영속 저장소와 세션 metadata 복원은 유지한다. iPhone PWA에만 `experimentalForceLongPolling=true`를 설정하여 WebKit이 열린 stream의 완료 신호를 보류하는 문제를 피한다. 서버가 데이터를 보낸 뒤 응답을 닫고 다음 응답을 기다리는 SDK 전송 방식이며, 앱의 주기별 전체 재조회는 아니다. 그 외 환경의 기본 전송·Firebase Auth 저장소·자산 및 종목 검색 cache 정책은 유지한다. 같은 UID bootstrap cache의 Household metadata는 즉시 표시하고 가구 문서 `getDocFromServer` refresh는 비차단으로 실행합니다. 현재 월 원장·카테고리·지역화폐 listener는 `includeMetadataChanges=true`로 구독한 뒤 최초 `fromCache=true` snapshot을 무시하여 서버 snapshot부터 표시합니다.
7. WebView Firebase Auth는 local persistence를 사용하고 마지막 검증 Membership 연결과 Household 표시 metadata를 Firebase UID와 함께 localStorage의 versioned cache 한 record로 보존합니다. 앱 재실행 때 Auth UID가 같으면 이를 원자 복원해 반복적인 Membership callable과 Native session exchange를 줄이고 업무 구독을 바로 시작합니다. 현재 월 원장·카테고리·지역화폐 payload나 capability 판정은 저장하지 않습니다.
8. cache hit이면 app shell의 월 원장·카테고리·지역화폐 읽기를 즉시 시작하고 Household one-doc refresh를 병렬 실행합니다. 첫 홈은 아래 Lite 선행 조회 뒤 listener로 전환하며 이후 재연결은 listener를 즉시 시작합니다. metadata 정규화 결과가 실제로 다를 때만 UI·cache를 교체합니다. cache miss와 Rules `permission-denied`만 `ResolveSignedInUser` 권위 해석을 실행하며 시간·idle·background 주기로 Membership을 재해석하지 않습니다. `onIdTokenChanged`, Web focus·pageshow·online, 15분 안전 확인은 Firebase credential과 종료 listener의 복구 신호일 뿐 Membership 해석 주기가 아닙니다. Android Activity resume event는 인증 갱신의 15분 제한과 별개인 Ledger 전용 읽기 epoch를 증가시켜 현재 월·연 원장과 지역화폐 listener만 다시 열며, 자산·카테고리·통계 read model에는 전파하지 않습니다. 같은 scope의 재연결은 이미 표시한 서버 snapshot을 지우지 않지만 실패한 최신 상태 확인을 정상 상태처럼 숨기지 않습니다. 강제 refresh가 실패·5초 무응답일 때 Native→Web custom-token 교환으로 복구하고, Native callable이 `UNAUTHENTICATED`이면 Native Auth를 한 번만 재인증합니다. Web Auth가 없는 최초 설치·명시적 로그아웃 뒤 로그인에서도 Native→Web 교환을 요청합니다. Command module은 첫 화면의 정적 import 선행 조건에서 제외하고 Web App Check 초기화는 수행하지 않으며 Native App Check는 Application 시작 때 설치합니다. Native SessionMirror 동기화는 명시적인 session 결과를 mirror에 전달하는 절차이며 주기 Membership 해석을 시작하지 않습니다.
9. Native→Web 인증 교환에는 60초, fallback Membership 복원과 최초 가계부 Read Contract에는 각각 20초 deadline을 적용한다. cache 없이 deadline을 넘기면 loading을 유지하지 않고 안정적인 오류 code와 재시도 action을 반환한다. cache 화면이 이미 열렸다면 일시적인 Native 교환 실패만 UI 차단으로 승격하지 않는다.
10. 같은 로그인 세대의 월 원장·자산 query snapshot은 낙관적 변경 합성과 route 재진입을 위한 메모리 projection에만 남긴다. 앱 첫 실행의 월 원장 base는 항상 서버 snapshot으로 시작하고, 자산 query는 권위 인증이 확인된 뒤 idle callback에서 미리 시작한다. 세션 전환은 retained projection 전체를 초기화한다. 숨겨진 모달·차트·검색 컴포넌트는 실제 열릴 때 동적 로드한다.
11. AND-012에 따라 navigation HTML은 Service Worker가 캐시하지 않는다. 새 Service Worker controller가 활성화되면 현재 runtime을 한 번 갱신한다. 정적 asset 캐시와 Firebase Auth 로그인 저장소는 이 정책과 별개이다.
12. 운영 RootLayout의 head에서 `securetoken.googleapis.com`과 `firestore.googleapis.com`에만 preconnect를 선언한다. Emulator 빌드에서는 생략하고 CSP의 기존 허용 origin을 확장하지 않는다. 검색 입력창과 닫기 버튼은 홈 코드에 포함한다. 검색창을 열면 SearchContent를 별도로 요청하고, 준비 중에는 홈에 로딩 문구를 추가하지 않는다. 검색어는 입력창에서 관리하여 코드 재시도에도 유지한다. LedgerPage는 월 카테고리·지역화폐 상세를 함께 가져온다. 추가·수입 요약은 첫 사용 시, 날짜별 내역은 첫 전체 홈 paint 후 또는 먼저 날짜를 선택할 때 별도 chunk를 요청한다. 비동기 경계 안의 로딩/실패가 홈 전체를 가리지 않도록 영역별 상태와 재시도를 제공한다. 기존 projection·낙관적 변경·구독·세션 격리·ready/paint 조건은 변경하지 않는다. 검증은 production 산출물과 실제 WebKit의 초기 지연 chunk 미요청, 오프라인 첫 상세 열기, 기존 추가·검색·편집 흐름으로 수행한다. 초기 JS 크기와 개발 PC의 Emulator 시간은 실제 iPhone 개선 시간과 구분한다.
13. 지연 로드된 추가 창의 폼 초기화는 layout effect에서 화면 표시 전에 완료하여 첫 입력과 passive 초기화가 경합하지 않게 한다. 기본 카테고리·날짜·수입 항목 규칙은 유지하며, 편집 초안 회귀 검사는 실제 컴포넌트 로드 완료 이후 기존 성공·실패·세션 전환 assertion을 수행한다.
12. `onRenderProcessGone`은 처리 완료를 반환하여 renderer 종료가 앱 전체 종료로 이어지지 않게 한다. 손상된 WebView에는 메시지·로딩 중지·상태 저장을 요청하지 않고 참조 해제·View 분리·destroy만 수행한다. 전경에서는 마지막으로 확인한 허용 URL을 새 WebView로 자동 복구하고 배경에서는 `onResume`까지 생성을 미룬다. 첫 복구는 즉시 수행하고 반복 종료는 재생성 간격만 최소 1초로 제한한다. 별도 안내 화면이나 재시도 버튼을 추가하지 않는다. 로그인 쿠키·Web Auth 저장소·캐시는 삭제하지 않으며 renderer 메모리의 미저장 입력까지 복구된다고 보장하지 않는다. 정상 초기화의 권한 요청·캡처 재전송 예약은 Activity당 한 번만 실행한다.

Android WebView와 iPhone PWA의 첫 홈은 `initialHomeRead.ts`에서 현재 월 원장·카테고리·홈 설정·지역화폐 잔액의 Lite 조회를 병렬 수행합니다. 원본별 timer와 시간 초과에 따른 결과 폐기는 두지 않습니다. 정상 응답을 기존 mapper/projection에 적용한 다음 해당 realtime 구독을 시작하여 선행 watch 응답의 역전을 피합니다. 실제 조회·해석 실패에만 기존 구독을 시작하며 두 번째 Lite 요청을 만들지 않습니다. 취소·scope 교체는 callback을 무효화합니다. `homePreferencesReadModel.ts`는 카드와 잔액 선택에 같은 설정 조회·구독을 공유하고 마지막 observer 해제 때 종료합니다. Lite 뒤 첫 watch cache로 준비된 값을 덮지 않습니다. 기존 InitialReadStarted/Completed/Received/Failed/Fallback 계측은 유지하고 Fallback은 실제 실패 때만 기록합니다. 전체 첫 홈의 20초 무응답 처리는 LedgerPage가 소유하며 데이터 조회를 취소하지 않으므로 늦은 정상 응답도 같은 화면을 복구할 수 있습니다. [초기 조회 제한 정비](../../../../operations/home-initial-read-deadline-2026-10-14.md)를 따릅니다.

단발 bulk 조회인 전체 기간 검색과 자산 이력 통계는 `firestoreServerReadModel.ts`의 Firestore Lite를 사용합니다. 같은 FirebaseApp의 Auth와 Firestore Rules를 공유하되 REST 조회가 realtime SDK의 IndexedDB 쓰기를 기다리지 않도록 분리합니다. 일반 브라우저의 persistent listener, 모바일 memory listener, iPhone PWA long-polling과 각 기능의 session/cache 무효화 정책은 바꾸지 않습니다. Full/Lite Query·DocumentReference·cursor는 서로 섞지 않으며, 화면 mapping에는 각 경계가 반환한 `id`와 `data()`만 사용합니다.

### 5.3 `SynchronizeSessionMirror`

Web Shell 준비에서는 Native 인증 객체를 미리 만들지 않습니다. Bridge의 `auth.sign-in`, `auth.sign-out`, `session.refresh`가 처음 필요할 때만 `NativeAuthCoordinator`를 생성하며 앱 버전·시작 시간 조회는 인증 SDK 초기화를 요구하지 않습니다. WebView 시작 뒤 캡처 재전송 예약을 위한 SessionMirror 조건 확인도 기존 process IO coroutine에서 한 snapshot으로 읽습니다. 세션 존재·멤버 이름 조건과 Queue 확인·WorkManager 예약 순서는 유지하며 Activity 종료 때문에 이 복구 작업을 취소하지 않습니다.

1. Bridge Adapter가 main-frame origin과 contract version을 검증한다.
2. `NativeAuthCoordinator.refreshMembership`이 같은 Native 인증 세션의 bootstrap 결과 또는 서버 권위 조회 결과를 `NativeMembershipResolver`로 전달한다. caller payload의 householdId·memberId·status는 Membership 증거로 사용하지 않으며 별도 receipt 서명·만료·소비 프로토콜은 없다.
3. 현재 snapshot과 권위 결과의 householdId/memberId가 다르면 `SessionTransitionPort`로 이전 actor Queue 삭제를 먼저 요청한다.
4. Queue 삭제 실패 시 `Rejected(SESSION_TRANSITION_BLOCKED)`로 끝내고 현재 mirror를 유지한다.
5. `SessionMirrorStore`가 schemaVersion·householdId·memberId 전체를 한 commit으로 교체한다. 부분 setter는 공개하지 않는다.
6. 결제 수집 기능에는 한 번에 읽은 ID snapshot만 제공하고 권한 여부를 의미하지 않는다.
7. 로그아웃은 인증 세션이 남아 있을 때 `FcmService` component 비활성화와 기존 알림 취소를 가장 먼저 시도한 뒤 로컬 억제 상태 저장, endpoint 삭제와 Firebase Messaging unregister를 각각 유한 시간 best-effort로 수행한다. component·preference·원격 삭제·unregister 중 하나의 실패가 나머지 시도나 로그아웃을 막지 않는다. 이후 Queue 삭제와 mirror·legacy identity·Native/Web 인증 제거를 반드시 완료하며, 남은 endpoint binding은 다음 로그인 등록의 원자 교체 안전장치로 수렴시킨다.
8. 재시작 시 완료되지 않은 transition journal이 있으면 mirror를 비우고 이전·목표 Actor 모두 비활성화한 뒤 재인증을 요구한다.

### 5.4 알림 표시 capability

1. `PermissionStatePort`는 알림 접근, overlay, `POST_NOTIFICATIONS`를 서로 다른 capability로 반환한다.
2. [DEC-072](../../../governance/decisions.md#dec-072)에 따라 API 32 이하는 요청하지 않는다. API 33 이상은 필수 알림 접근·overlay 권한을 확보한 뒤 가계부 최초 진입 시 표시 권한이 없고 이전 요청 이력도 없는 경우에만 한 번 자동 요청한다. `android_permission_prompts.postNotificationsRequested`를 dialog 실행 전에 저장하며 Activity 재생성·재실행 시에도 이 이력을 유지한다.
3. 거부 결과는 저장하되 Web Shell, 결제 알림 Listener, QuickEdit, FID 등록 capability를 거짓으로 비활성화하지 않는다.
4. 이미 요청했거나 거부한 경우 dialog를 반복 실행하지 않는다. 이후 허용·거부 변경은 사용자가 Android 시스템 설정에서 수행하며 앱 내 푸시 설정·토글·설정 이동 메뉴는 추가하지 않는다. 기존 ‘결제 후 바로 편집’ 토글은 편집창 자동 표시만 제어한다.
5. 로컬 session이 없으면 Application 시작 시 `FcmService` component를 비활성화합니다. 이는 foreground callback뿐 아니라 notification payload의 OS background 자동 표시도 차단합니다.
6. 로그인 등록은 억제 또는 다른 binding 흔적이 있으면 stale Firebase Messaging registration을 먼저 unregister하고 component를 활성화한 뒤 새 등록을 시작합니다. unregister·component enable·등록 실패는 component를 다시 비활성화합니다.
7. foreground 수신은 현재 SessionMirror와 서버 등록이 확인된 `(householdId, memberId, registrationVersion)`이 정확히 일치하고 로그아웃 억제 상태가 아닐 때만 표시합니다.

### 5.5 QuickEdit 변경·삭제·알림 요청

1. 누락 transaction ID면 Command를 보내지 않고 `InvalidInput` 상태로 종료한다.
2. 표시 snapshot과 입력값을 비교해 실제 변경 필드만 Command payload에 넣는다. 빈 memo와 명시한 빈 tags 배열은 삭제 값으로 포함하고 변경이 없으면 표시 head만 완료한다. 태그만 변경해도 Update 대상이며 변경 없는 tags는 생략한다. 저장 시 입력 중인 태그를 합친 뒤 LED-011 한도를 검증하며 오류면 화면과 초안을 유지한다.
3. 현재 Actor는 인증 세션 Adapter에서 얻고, 일반 Ledger use case의 고정 commandId·idempotencyKey envelope를 별도 Keystore command outbox에 원자 commit한다.
4. outbox commit 뒤 unique WorkManager 요청의 영속 예약 완료를 확인한다. 둘 중 하나라도 실패하면 기존 화면을 유지한다. 저장 실패는 다시 시도하도록 안내하고, 예약만 실패하면 기기에 저장한 요청이 나중에 전송될 수 있음을 알린다. 둘 다 성공하면 업무 성공 Toast 없이 Activity와 표시 head를 완료한다.
5. process 내 전송과 WorkManager가 저장된 동일 envelope로 서버 Command를 호출한다. retryable 결과는 접수 후 정확히 72시간 전까지 재시도한다. process 시작 복구는 `KEEP`으로 기존 work를 재사용하고 network backoff를 우회하는 중복 flush를 만들지 않는다.
6. `Success`·`AlreadyProcessed`는 entry를 즉시 삭제한다. `Conflict`, 영구 거부, 계약 실패, 만료는 자동 payload 변경·재전송 없이 민감값 없는 로컬 실패 알림 전까지만 `needs-attention`으로 보존하고, 알림 전달 성공 뒤 payload를 삭제한다.

같은 앱의 UPDATE 목록 반영은 3.5절의 feedback으로 기존 Web Projection과 연결합니다. Native outbox 접수·재시도·삭제 수명을 바꾸거나 응답 전 업무 성공을 보고하지 않으며, 완료 Canonical 전달 대기만 별도 프로세스 메모리가 소유합니다.

### 5.6 QuickEdit 분할

1. 사용자가 분할을 누른 순간 `SplitDraftSourcePolicy`가 현재 form의 가맹점·금액·카테고리·memo·tags와 현재 `aggregateVersion`을 immutable base draft로 고정한다.
2. `SplitDraftPolicy`가 현재 form 금액을 기준으로 2개 초기 금액을 몫과 나머지로 만들고 각 항목의 표시 필드를 base draft에서 초기화한다. 태그는 baseDraft에서 상속하며 현재 입력 태그를 생략하거나 저장 전 snapshot으로 되돌리지 않는다. tags를 변경하지 않았으면 baseDraft에서 생략해 서버 원본을 유지하고 명시한 빈 배열만 제거로 전달한다.
3. 두 항목 중 하나 변경 시 반대 항목을 `max(0, baseDraft.amount-input)`으로 갱신한다.
4. 세 항목 이상에서는 자동 조정하지 않고 새 항목을 미배분 잔액으로 시작한다.
5. 최소 개수·양수·base draft 합계 조건을 만족해야 제출을 활성화한다. 카드·출처·creator·capture lineage는 payload에 포함하지 않는다.
6. base draft, 항목 목록, expectedVersion을 단일 `SplitTransaction` envelope로 command outbox에 commit한다. 선행 Update, 원본 선삭제와 순차 생성은 금지한다.
7. `Conflict(VERSION_MISMATCH)`면 암호화 outbox의 immutable draft를 실패 알림 전달 전까지만 `needs-attention`으로 보존하고 같은 payload를 자동 재시도하지 않는다. 민감값 없는 알림 전달 성공 뒤 payload를 삭제한다. 사용자는 최신 거래를 다시 열어 active 상태를 확인한 뒤 새 draft를 만들며, `superseded`·`deleted` 원본에는 재제출하지 않는다.

### 5.7 `OpenQuickEdit`·FIFO 조정

1. 결제 수집의 서버 저장 성공 event에서 QuickEdit 설정·overlay capability와 현재 `SessionMirror`를 확인한다. 저장 실패 거래는 대기열에 넣지 않는다.
2. `QuickEditPendingQueuePort.enqueueIfAbsent`가 session scope와 transaction ID 중복을 제거하고 원자적으로 고유 sequence를 발급한다. 새 서버 응답이면 최소 `quickEditSnapshot`도 같은 암호화 entry에 저장하고, 같은 ID의 기존 entry가 ID-only이면 snapshot을 보강한다.
3. `QuickEditPresentationRegistry`에서 실제 Activity 소유권과 시작 여부를 확인한다. 표시 중이거나 실행·재생성 후 10초 이내인 lease는 유지하고, 창이 사라졌거나 숨은 경우에는 표시 mutex 안에서 해당 lease만 풀고 가장 낮은 sequence를 다시 선택한다. 같은 head의 살아 있는 숨은 Activity만 `REORDER_TO_FRONT`로 재사용하여 미저장 입력을 유지한다. 다음 거래를 띄울 때 이전 거래 Activity를 재사용하면 안 된다.
4. entry에 `quickEditSnapshot`이 있으면 현재 SessionScope 일치만 확인하고 즉시 Activity를 연다. snapshot이 없는 구버전 ID-only entry만 `LedgerTransactionQueryClient`로 최신 snapshot과 편집 가능 상태를 읽으며, 삭제됨·접근 불가·편집 불가 항목은 해당 head만 `Skipped`로 완료하고 다음 항목을 평가한다. 새 snapshot 이후의 동시 변경은 후속 Ledger Command의 expectedVersion이 최종 검증한다.
5. 저장·삭제·분할·알림 Ledger Command envelope의 command outbox commit과 WorkManager 영속 예약이 모두 성공하면 head를 완료하고 Activity를 닫은 뒤 다음 항목을 연다. 명시적 닫기도 head를 완료한다.
6. outbox 쓰기·예약 실패에서는 head와 Activity를 유지한다. outbox 접수 뒤의 네트워크·서버 일시 실패는 표시 FIFO와 분리해 Worker가 FIFO 재시도하고, terminal·만료 결과는 실패 알림 전까지만 outbox의 `needs-attention`으로 보존한 뒤 알림 성공 시 삭제한다. 알림 실패는 Worker retry를 유지하고 저장소 손상은 비민감 진단만 남긴다.
7. process 재시작뿐 아니라 Activity만 제거된 뒤의 새 결제·앱 재진입에서도 가장 오래된 미완료 항목을 복구한다. `onCreate/onStart/onDestroy`와 약한 owner 참조를 연결하고, 이전 Activity 종료 callback은 새 소유권을 지우지 않는다. 10초 동안 시작되지 않은 실행 요청은 그 request ID의 lease만 해제하고 15분 후 WorkManager 복구를 예약한다. 새 결제·앱 재진입은 그 예약을 기다리지 않는다. 실제 표시가 확인된 요청이나 이전 세션·이전 request timeout은 현재 lease를 해제하지 않는다. FIFO JSON·외부 callable 계약은 유지한다.
8. 로그아웃·가구·멤버 전환은 이전 scope의 표시 FIFO와 command outbox 삭제가 모두 성공한 뒤에만 새 SessionMirror를 commit한다. 새 session에서 이전 transaction ID나 Command를 복구하지 않는다.

## 6. Port 설계

| Port | 방향 | Adapter | 테스트 대역 |
|---|---|---|---|
| `PermissionStatePort` | out | Android Settings/NotificationManager | 조합 가능한 Fake |
| `NotificationPermissionRequester` | out | Android runtime permission contract | API level·허용·거부 Fake |
| `SystemSettingsNavigator` | out | Android Intent | action Spy |
| `StartUrlPolicy` | 내부 Policy | BuildConfig-backed policy | 고정 environment |
| `WebViewPort` | out | Android WebView | navigation Fake |
| `AllowedWebOriginPolicy` | 내부 Policy | allowlist config | table fixture |
| `AndroidWebReadCachePolicy` | 내부 Policy | Web Firestore 초기화·cache-first read 설정 | Android bridge·일반 브라우저, cache hit·miss, 서버 deadline table fixture |
| `SessionMirrorStore` | out | 보호된 local storage | in-memory conformance Fake |
| `SessionTransitionPort` | out | session 범위 Payment·QuickEdit Queue purge coordinator | Queue별 성공·실패 Spy |
| `NativeGoogleAuthPort` | out | Credential Manager + Firebase Auth | 인증 성공·취소·실패 Fake |
| `WebViewSessionExchangePort` | out | Native 인증을 사용하는 Firebase custom token 발급 callable | 실제 발급 함수의 UID·Membership·실패 응답 검증, Web SDK 경계 대역 |
| `QuickEditPreferencePort` | out | local preferences | Fake |
| `QuickEditPendingQueuePort` | out | Keystore-backed encrypted local queue; optional server-confirmed display snapshot | ordering·dedup·snapshot codec·ID-only 호환·crash conformance Fake |
| `QuickEditCommandOutboxPort` | out | 별도 Keystore-backed encrypted command outbox | commit 실패·동일 envelope FIFO 재시도·terminal 알림 전 보존과 알림 후 삭제 Fake |
| `QuickEditActivityCoordinator` | out | Android Activity launcher·active lease | 단일 활성 Spy |
| `LedgerCommandClient` | out | generated Functions API client | typed result Stub |
| `LedgerTransactionQueryClient` | out | ID-only legacy QuickEdit entry의 generated Ledger Query client | current snapshot·stale Stub; 새 snapshot entry에서 호출 0회 검증 |
| `CategoryQueryClient` | out | generated Query client | category fixture |
| `HostEventSink` | out | lifecycle/Activity result | Spy |
| `SecurityTelemetryPort` | out | redacting logger/metrics | redaction Spy |
| `BackupPolicyVerifier` | build/security conformance | Manifest·data extraction rules 검사 | backup fixture |

## 7. 저장·트랜잭션·동시성

- Host 설정과 session mirror는 서로 다른 namespace로 저장한다. mirror에는 schema version과 updatedAt을 둔다.
- session mirror 변경은 원자적 local-store edit으로 적용한다. Membership 갱신 도중 household/member가 서로 다른 세대가 되면 안 된다.
- 선택적 `householdName`도 같은 암호화 snapshot에 포함한다. 구형 누락값은 호환하고 이름만 갱신할 때 generation과 현재 actor의 Queue를 유지한다. 새 scope의 이름을 이전 scope에서 이어받지 않으며 mirror 삭제 시 함께 제거한다.
- actor 전환과 로그아웃은 `SessionTransitionPort`의 이전 actor Queue 삭제가 성공한 뒤 진행한다. 삭제 실패 시 이전 mirror를 유지하고 새 actor observation을 수집하지 않는다.
- Payment Capture 전송 Queue와 QuickEdit FIFO는 책임과 schema가 다른 저장소로 분리한다. 같은 Keystore crypto 기반 구현은 재사용할 수 있지만 한 Queue의 완료·삭제가 다른 Queue 항목을 변경하면 안 된다.
- QuickEdit FIFO의 enqueue, 중복 확인, sequence 발급과 head 완료는 각각 원자적으로 처리한다. active entry는 하나뿐이며 process 재시작 뒤에도 가장 낮은 미완료 sequence가 head다.
- 로그아웃하면 householdId·memberId와 legacy householdKey·partnerName을 같은 clear operation으로 제거한다. QuickEdit 같은 기기 설정은 인증 mirror와 분리하여 유지하되 `(householdId, memberId)`로 식별하고 표시 이름을 key로 사용하지 않는다.
- 기존 Web localStorage의 householdKey·currentMemberId·currentMemberName은 Google 로그인 전에 메모리의 `LegacySessionCandidate`로 먼저 포착한다. householdKey와 currentMemberId가 모두 있는 Web 후보만 사용하고 Native SharedPreferences는 신원 복구 근거로 쓰지 않는다. 전환 성공 전에는 지우지 않고, 성공 뒤에는 Native·Web의 legacy 로그인 값을 함께 제거한다.
- backup과 device transfer는 기본 거부한다. Manifest의 `allowBackup`, Android 12+ `dataExtractionRules`, 구형 `fullBackupContent`를 함께 검증하고, 인증·SessionMirror·legacy identity·WebView cookies/storage·Keystore Queue ciphertext/metadata는 어떤 복원 경로에도 포함하지 않는다. 비민감 QuickEdit preference만 명시적 allowlist 후보입니다.
- QuickEdit은 Domain 컬렉션을 직접 쓰지 않는다. 서버 Ledger transaction이 version, receipt, canonical write, outbox를 함께 commit한다.
- UI 재생성·네트워크 재시도에도 같은 사용자 제출은 같은 idempotency key를 유지한다. 새 편집은 새 key를 사용한다.
- `SavedStateHandle`에는 민감 원문을 넣지 않고 transaction ID와 최소 표시 상태만 저장한다.

## 8. Event·Projection·외부 연동

- 결제 수집 성공은 `OpenQuickEdit(transactionId, snapshot)`이라는 프로세스 내부 Client event로 전달한다. 영속 Integration Event가 아니다.
- 위 Client event는 QuickEdit FIFO에 멱등 등록하기 위한 신호일 뿐 거래 생성의 receipt나 재시도 근거가 아니다. 새 event의 snapshot은 FIFO에 암호화 보존해 복구 시 재사용하고, snapshot이 없는 전환 전 entry만 Ledger에서 다시 읽는다.
- QuickEdit 거래 변경은 Ledger가 발행한 `TransactionChanged.v1` 등을 통해 다른 모듈에 전달된다. Android Host는 Outbox를 쓰지 않는다.
- `HouseholdNotificationRequested.v1`의 유일 producer는 Ledger이고 Notifications는 이를 소비한다. Host는 Ledger Command만 호출하며 Event를 직접 만들지 않는다.
- foreground FCM은 Notifications의 versioned payload를 Android Adapter가 표시한다. 알 수 없는 version은 `ContractFailure` telemetry 후 버린다.

## 9. 오류·보안·관측성

- Bridge API는 허용 origin, top-level frame, contract version을 모두 검증한다.
- 가구 key·householdId 원문, member 이름, FCM FID·registration token, 인증 token, 알림 원문, 거래 memo·tags를 일반 로그·crash breadcrumb·analytics에 기록하지 않는다. 식별자는 목적별 salt의 correlation용 비가역 hash만 허용하고 redaction test를 통과해야 한다.
- `SensitiveOverlayPolicy`는 DEC-024에 따라 QuickEdit 조건 충족 시 화면 켜기와 잠금 화면 위 편집 정보 표시를 허용한다. keyguard 해제 API는 금지하고 Activity non-exported·유효 거래 ID·현재 session 조건을 함께 강제한다.
- WebView의 파일 접근, cleartext traffic, 임의 popup과 외부 scheme은 기본 차단하고 명시적 navigation policy만 허용한다.
- 관측 event: `host_gate_evaluated`, `bridge_rejected`, `mirror_sync_failed`, `quick_edit_command_failed`; 오류 code와 app/contract version만 기록한다.
- 서버 `Unauthenticated/Forbidden`을 로컬 성공으로 바꾸지 않으며 session 재연결 상태를 표시한다.

## 10. 목표 패키지 구조

```text
android/app/src/main/java/com/household/account/
  feature/web-shell/
    application/HostController.kt
    ports/PermissionStatePort.kt
    adapters/webview/SecureWebViewAdapter.kt
    adapters/bridge/SecureBridgeAdapter.kt
  feature/google-auth/
    application/NativeGoogleSignInController.kt
    ports/NativeGoogleAuthPort.kt
    ports/WebViewSessionExchangePort.kt
    adapters/firebase/FirebaseGoogleAuthAdapter.kt
  feature/quick-edit/
    application/QuickEditController.kt
    application/QuickEditQueueCoordinator.kt
    model/QuickEditForm.kt
    model/QuickEditQueueEntry.kt
    model/QuickEditCommandOutboxEntry.kt
    ports/QuickEditPendingQueuePort.kt
    ports/QuickEditCommandOutboxPort.kt
    policy/SplitDraftPolicy.kt
    adapters/ui/QuickEditActivity.kt
  core/auth-session/
    SessionMirrorStore.kt
    LegacySessionCandidate.kt
  core/contracts/generated/
  composition/AppContainer.kt
```

Activity는 화면 event를 Input Port에 전달하고 상태를 render만 한다. `LedgerCommandClient` 구현과 local store 구현은 Composition Root에서 주입한다.

## 11. 테스트 설계

| 요구사항 ID | 수준 | 테스트 대상 | 핵심 fixture·경계값 | 관찰 결과 | Canonical 테스트 ID |
|---|---|---|---|---|---|
| AND-001 | UI, E2E | Host Gate | 권한 조합, QuickEdit on/off | 올바른 guide 또는 Web Shell | `T-ANDROID-HOST-001` |
| AND-002 | U, UI | Permission Adapter | 유사 문자열 component와 정확한 component | 오탐 없이 상태·설정 action 반환 | `T-ANDROID-HOST-001` |
| AND-003 | UI, Build Conformance | Web Shell·EnvironmentConfig | fresh/saved URL, prod/dev build, URL-origin 설정 불일치 | 같은 versioned 설정의 허용 HTTPS URL만 1회 load, 오설정 빌드 실패 | `T-WEBVIEW-002` |
| AND-004 | U, UI | Back Controller | guide, canGoBack true/false | history 또는 Activity 위임 | `T-WEBVIEW-003` |
| AND-005 | U, C, 보안 UI, E2E | Native Google Auth·서버 Membership 조회·Firebase custom token·Legacy Candidate | 동일 UID 발급, 최초 방문 권한 부재, 조회·한쪽 발급 실패, Web UID 불일치, 영속 세션 재사용·실패 복구·로그아웃; 실제 계정 선택·취소는 기기 검증 대상 | 서버가 검증한 동일 Principal session, Google credential 비노출, 기존 householdId·memberId 유지, mirror 원자 sync·clear; 테스트용 handle 모델은 구현 증거에서 제외 | T-HH-001, T-HH-002, T-WEBVIEW-001, T-WEBVIEW-004 |
| AND-006 | 보안 UI, E2E | Secure Bridge | 허용 origin, redirect, subframe, 유사 host | 민감 operation 차단 | T-WEBVIEW-001 |
| AND-007 | U, UI | Version Presenter | 정상 versionName, package 조회 실패 | 계약 문자열 또는 unknown | `T-ANDROID-VERSION-001` |
| AND-008 | U, 보안 E2E | Redacting logger | 가구·멤버·FID·token·원문·memo가 포함된 성공/실패 | 원문 0건, 허용된 hash·오류 code만 기록 | T-ANDROID-LOG-001 |
| AND-009 | Build Conformance, 보안 E2E | BackupPolicyVerifier | cloud backup·device transfer·새 설치 restore | actor·credential·legacy·WebView 민감 상태·Queue 복원 없음 | T-ANDROID-BACKUP-001 |
| AND-010 | UI, E2E | Permission Adapter | API 32/33+, 허용·거부·미요청·기존 요청·Activity 재생성 | 33+의 최초 가계부 진입에서 미허용·미요청일 때만 요청, 이력 이후 재요청 없음, 거부와 앱 진입·수집·QuickEdit·FID 독립 | T-ANDROID-NOTIFICATION-PERMISSION-001 |
| AND-011 | U, I, 보안 E2E | KeystoreSessionMirrorStore·SessionTransitionPort·PreferencePort | actor 변경, Queue purge 실패, purge 뒤 process 중단, 이름 변경, legacy preference 반복 이관, key export·backup 시도 | 암호화 원자 snapshot, 중단 복구는 fail-closed, 실패 시 이전 actor 유지, stable memberId 설정 1회 이관·유지, key 비복원 | T-SESSION-MIRROR-001 |
| AND-013 | U, I, 보안 E2E | FCM component gate·FID detach/registration controller | component·preference·remote remove·unregister 실패/timeout, 로그아웃·process 재시작·같은/다른 멤버 재로그인 | component 차단·알림 취소 선행, 나머지 정리 독립 시도와 로그아웃 완료, 세션 없는 시작 차단, stale unregister 뒤 등록, 현재 확인 binding만 표시 | T-ANDROID-FCM-LOGOUT-001, T-PUSH-010 |
| AND-014 | U, UI, 성능 E2E | Activity launch monotonic clock·trusted Bridge·Web first-home-complete mark·clientStartup log | 신규 Activity, 같은 Activity WebView reload, 원장·카테고리·지역화폐·연간 합계의 도착 순서·실패, 구 APK, 2분 경계 | Activity/Navigation 시작부터 최신 홈 데이터 성공 paint까지 플랫폼별 한 번 측정하고 일반 Web·세션 교환·실패 초기화를 제외하며 계측 실패가 화면을 막지 않음 | T-ANDROID-STARTUP-001, T-ADM-004 |
| AND-015 | U, I, UI | 정식 APK 확인과 설치 | 검증 실패, 첫 설치 동의, 권한 거절, 시스템 설치 취소·실패, 앱 재실행 | 검증된 새 버전만 필수로 설치하며, 안내를 닫아 건너뛸 수 없고 거절·취소·실패 후 재시도할 수 있습니다. | T-ANDROID-UPDATE-001 |
| QE-001 | U, UI | OpenQuickEdit | 저장 성공/실패, preference, overlay | 조건 충족 때만 open | `T-QE-006` |
| QE-002 | U, I | Edit Controller | 양수 금액, 빈 memo, server failure | typed payload와 성공 후 반영 | T-QE-002 |
| QE-003 | U, I, UI | Household Notification Request | 인증 Actor 있음/없음, client requester·시각 위조, creator와 requester 동일·상이, 다른 가구원 0·1·여러 명, 미저장 입력 | requester·시각은 인증 세션·서버 clock에서만 만들고 requester 외 전원 대상, 거짓 성공·미저장 form 반영 없음 | T-QE-002 |
| QE-004 | I, UI | Delete Controller | 확인 snapshot, 실패, conflict | 성공 전 종료·Toast 없음 | T-QE-002 |
| QE-005 | U, UI | SplitDraft Policy | 2개/3개, 0·불일치 합계 | 유효 제출만 활성화 | T-QE-001 |
| QE-006 | I, Emulator | Ledger Client 계약 | callback 재실행, 첫 파생 write 뒤 중간 실패, 같은 idempotency key replay | active 원본·파생 0건 또는 superseded 원본·전체 파생만 존재하고 완료 효과 중복 없음 | T-QE-002 |
| QE-007 | U, UI | SplitDraft Policy | 2항목 변경, 3항목 변경·삭제 | 요구된 자동 조정만 수행 | T-QE-001 |
| QE-008 | UI, E2E | Intent Mapper·Sensitive Overlay | 누락 ID/필드, 잠금 상태, QuickEdit on/off, 외부 Intent | ID 없음 Command 차단, 설정 on일 때만 잠금 위 표시·화면 켜기, keyguard 유지·외부 진입 차단 | `T-QE-005` |
| QE-009 | U, UI, E2E | QuickEditPresentationPolicy·PendingQueue·ActivityCoordinator | A 표시 중 B·C 도착, 같은 ID 중복, 같은 시각 sequence, 새 snapshot·ID-only legacy, process 재시작, A outbox 접수·접수 실패·닫기, stale version·다른 session | A 유지, 접수 성공 뒤 중복 없는 A→B→C, 새 snapshot은 Query 0회·legacy만 fallback, stale Command Conflict, outbox 쓰기 실패 시 A 유지, 이전 session 미표시 | T-QE-003 |
| QE-010 | U, UI, I | SplitDraftSourcePolicy·Split Controller | 미저장 전체 form, 현재 금액 기준 항목, 제출 직전 다른 actor의 Update·Split, active 대상 사용자 재확인 | 한 immutable draft를 단일 Command로 접수, provenance 비노출, stale 요청 write 0건·실패 알림 전까지만 needs-attention 보존, active만 최신 version의 새 draft로 명시 재제출 | T-QE-004 |
| QE-011 | 보안 UI, E2E | SensitiveOverlayPolicy | 잠금·최근 앱·screen capture·외부 Intent·log sink | Window에 `FLAG_SECURE` 없음, 별도 최근 앱 마스킹 없음, 캡처 허용, keyguard·export·앱 로그 보호 유지 | T-QE-005 |
| QE-012 | U, UI, I, E2E | 일반 Ledger Command Client·QuickEditCommandOutbox·versioned codec·WorkManager | commit·예약 성공/실패, commit 뒤 예약 전 session purge 경합, 느린 서버 왕복 중 다음 접수, process 종료·startup Worker, retryable→success, 앞 retryable·뒤 명령, conflict·영구 거부·계약 실패·정확히 72시간 만료, 알림 성공·권한/채널 차단, 암호문·codec 손상 | commit·예약·Accepted 판정 사이 purge 진입 불가, 서버 왕복은 다음 로컬 접수를 차단하지 않음, 성공 뒤 Activity 종료, 고정 key FIFO 재시도, Success 즉시 삭제, terminal·만료는 알림 전까지만 needs-attention 보존 후 알림 성공 시 payload 삭제, 손상 비민감 신호, Worker 자기 증식·actor 교차 전송 없음 | T-QE-007 |
| QE-013 | U, C, UI, I, E2E | 실제 QuickEdit 입력·Update patch·Split draft·snapshot/FIFO/outbox codec·Ledger command | 기존 태그, 필드 누락, 태그만 변경·전체 제거, 미확정 입력, IME, 10/11개·30/31 code point, 기존 초과값, 재로딩·재전송·stale version | 초기 표시, 규칙에 맞는 입력과 실제 저장, 태그만 변경해도 제출, 생략 보존·빈 배열 제거, immutable 분할 태그 상속, codec 손실·중복 전송 없음, 잘못된 입력·충돌 무변경 | T-QE-008, T-LED-011, T-LED-012 |
| QE-002·QE-012, LED-001·LED-005 | U, C, UI, I, E2E | Native 접수·bridge feedback·기존 Ledger 낙관적 Projection | 예약 성공/실패, pending·retryable·성공·terminal, 중복 pull/ack, 최신 version·다른 mutation, identity/session 전환, restart·resume·구 APK | 접수한 UPDATE만 즉시 표시, 실제 Canonical 확정·해당 overlay 복구, 서버/로컬 세대 보호, pending 내구성·완료 메모리 수명, UNKNOWN_OPERATION 기존 구독 유지 | T-QE-009 |

추가 공통 suite:

- 생성 Kotlin DTO와 TypeScript schema의 양방향 JSON contract test
- `SessionMirrorStore` Fake/실제 Adapter conformance test
- Native Firebase Principal과 WebView에서 복원한 Principal이 일치하는지 검증하는 session exchange contract test
- 기존 localStorage 후보를 포착한 뒤 Google UID를 같은 householdId·memberId에 연결하고, 성공 후에만 legacy 값을 제거하는 Android-Web E2E
- household/member 전환 직전 Queue purge와 mirror commit 사이에 process를 중단해도 혼합 identity가 관찰되지 않는 crash-recovery test
- Android backup/restore 설정의 Manifest merge 결과와 실제 복원 제외 경로를 함께 확인하는 build·device conformance test
- redacting logger의 모든 sink(logcat, crash breadcrumb, analytics)에 같은 민감값 fixture를 적용하는 contract test
- Activity 재생성과 같은 idempotency key 재사용 test
- 가구 A session으로 가구 B transaction을 변경할 때 `Forbidden`을 표시하는 E2E

## 12. 확정 사항과 구현 순서

Human in the loop 항목은 한 목록에서 관리합니다.

QuickEdit 표시 순서와 미저장 form 분할 원천은 각각 DEC-054·DEC-055로 확정되었습니다. Android Host에 남은 별도 Human in the loop 항목은 없습니다.

WebView URL·허용 origin은 동일한 versioned 빌드 설정에서 읽고, SessionMirror는 Android Keystore 기반으로 암호화합니다. 둘은 제품 결과를 바꾸지 않는 보안·배포 설계이므로 별도 결정을 기다리지 않습니다.

구현 순서:

1. 기존 Activity/Bridge/QuickEdit Characterization test를 먼저 고정한다.
2. Port와 Controller를 추출하고 기존 구현을 Legacy Adapter로 연결한다.
3. origin 제한과 로그 redaction을 우선 교정한다.
4. Firestore 직접 Repository를 generated Ledger/Category client로 교체한다.
5. QuickEdit 분할을 서버 원자 Command로 전환한 뒤 legacy writer를 제거한다.

### 날짜별 내역 코드 준비와 재사용 (AND-012 / T-WEBVIEW-004)

월 카테고리·지역화폐 상세는 `LedgerPage`에서 정적으로 가져옵니다. 선택 상태를 각각의 요약 컴포넌트에서 관리해 상세를 열고 닫는 동안 달력을 다시 그리지 않습니다. 선택한 뒤에만 월 원장에서 해당 카테고리나 지역화폐 유형을 추려 표시합니다. [WebKit 검사](../../../../../web/e2e/ios-startup.spec.ts)에서 첫 홈을 표시한 뒤 오프라인으로 전환해 두 상세의 첫 탭과 로딩 문구 삽입 여부를 확인합니다.

`deferHomeContent`는 기능별로 진행 중인 요청과 준비된 코드를 공유합니다. 지출·수입 추가와 월·연 수입 내역은 처음 열 때 코드를 요청하고 완료 즉시 최신 입력값으로 표시합니다. 대기 중 창을 닫아도 완료 시 다시 열지 않습니다. 같은 기능을 다시 열 때는 준비된 코드를 동기적으로 사용하며 날짜·가구별 입력 상태는 기존 key로 초기화합니다. [첫 상세 열기 검사](../../../../../web/e2e/ledger-return.spec.ts)는 클릭 뒤 타이머를 멈춘 상태에서도 도착한 내역이 표시되는지 검증합니다.

`LedgerPage`는 첫 전체 홈 paint 이후 idle 시점(1초 deadline)에 날짜별 내역만 사전 준비하고 unmount 시 예약을 취소합니다. paint 전 fallback은 지정하지 않으며 다른 닫힌 모달을 미리 열거나 데이터를 추가 조회하지 않습니다. 사전 준비 실패는 실제 첫 사용에서 새 요청을 허용하고, 실제 사용 중 실패는 기존 오류·재시도 UI를 유지합니다. 상세 원인과 계약·검증은 [작업 기록](../../../../operations/date-detail-preload-2026-10-04.md)에 추적합니다.

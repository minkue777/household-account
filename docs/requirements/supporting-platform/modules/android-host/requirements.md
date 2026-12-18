# Android Host·WebView·QuickEdit 모듈 요구사항

AND-003은 필수 권한을 받은 뒤 별도의 작은 아이콘이나 단색 대기 화면을 거치지 않고 첫 앱 화면에 밤하늘·산타 그림·가구명 또는 앱 이름이 한 번에 보이도록 합니다. 기기의 기본 앱 열기 동작은 유지합니다. 캐시가 비어도 시작 그림을 표시할 수 있어야 하며 이후 그림은 웹 배포 후 앱에서 검증해 다음 실행부터 자동 반영합니다.

AND-014 / T-ANDROID-STARTUP-001의 Android 첫 홈 계측은 기존 Native 총시간과 Web navigation 기준 상세 시각을 분리합니다. WebView 설정 완료·최초 navigation 요청, 로그인·서버 조회·화면 준비 및 paint와 bridge 왕복을 선택 진단으로 기록하며 구 APK/Web을 지원합니다. 진단 실패는 접속과 화면에 영향을 주지 않습니다. 초기 계측 배포 뒤 Android 첫 홈에도 아래 Lite 최초 조회 전환 계약을 적용합니다. 계약·검증 추적성은 [Android 시작 상세 계측](../../../../operations/android-startup-diagnostics-2026-10-04.md)을 따릅니다.

> 상위 Bounded Context: 없음 — [지원·읽기·플랫폼 영역](../../requirements.md)  
> 아키텍처 역할: Android Delivery / Platform Shell  
> 상세 설계: [모듈 상세 설계](design.md)  
> 상태와 테스트 수준 표기는 [공통 문서 규칙](../../../governance/conventions.md)을 따릅니다.

## 1. 독립 모듈 책임

이 모듈은 Android 앱 프로세스의 UI shell을 소유합니다. OS 권한 안내, WebView 수명주기, 허용된 Web origin과 Native 기능 사이의 bridge, 자동 등록 직후의 QuickEdit 화면을 담당합니다. 금융 알림 해석, 거래 업무 규칙, FCM 대상 계산은 별도 모듈에 둡니다.

## 2. 포함·제외 범위

포함 범위:

- 알림 접근·오버레이 권한 상태 확인과 시스템 설정 이동, 알림 표시 권한의 최초 진입 요청
- WebView 초기화, 고정/환경별 시작 URL, navigation과 뒤로가기, renderer 종료 후 사용자 조작 없는 화면 복구
- Android Credential Manager 기반 Google 로그인과 WebView의 제한된 인증 세션 교환
- 허용 origin에 한정된 JavaScript bridge
- Web localStorage와 Native host 설정의 동기화
- 전환용 가구 키·현재 멤버, QuickEdit 설정·앱 버전의 Native API
- 저장된 지출을 편집·삭제·분할하고 다른 가구원에게 명시적 알림을 요청하는 QuickEdit UI

제외 범위:

- 시스템 알림의 공급자 선택과 결제 parser
- 거래 생성·분할·삭제의 업무 규칙과 원자성 구현
- 카테고리·가구·멤버 aggregate 소유권
- FCM FID registry, 대상 계산, 서버 전송
- PWA cache·messaging worker 수명주기

## 3. 소유 데이터

| 데이터 | 이 모듈의 권한 | 비고 |
|---|---|---|
| Android host 설정 | 소유 | 시작 URL 환경, QuickEdit 활성화, UI 권한 상태를 포함합니다. |
| Native 가구·멤버 mirror | 비권위 cache | Web의 권위 상태를 Android 입력 모듈에 전달하기 위한 local mirror입니다. |
| 앱 버전·WebView navigation 상태 | 소유 | Host UI에 한정됩니다. |
| `expenses` | 비소유 Writer | QuickEdit은 거래 원장 명령 포트만 사용합니다. |
| `categories` | 비소유 Reader | 활성 카테고리 조회 포트를 사용합니다. |

현재 `SharedPreferences`의 가구 키는 권위 있는 인증 정보로 사용하면 안 되며, 민감 데이터의 저장 보호와 삭제 범위는 별도 보안 계약으로 다룹니다.

## 4. 공개 계약·의존 모듈

JavaScript bridge는 Native 인증 결과를 서버의 custom-token 교환과 UID 확인으로 Web에 전달하고, 권위 Membership 해석 결과를 SessionMirror에 동기화합니다. 별도 Membership receipt 발급·서명·소비 절차는 사용하지 않습니다. QuickEdit 설정과 앱 버전 API도 같은 versioned bridge에서 제공하며 민감 호출은 정확한 허용 origin과 main frame에서만 수용합니다. legacy localStorage 후보는 전환 전용 입력이고 범용 identity 설정 API가 아닙니다.

QuickEdit의 입력은 저장 완료된 거래 ID와 표시용 snapshot입니다. 저장·삭제·분할·가구원 알림 요청은 client 검증 뒤 암호화 command outbox에 접수하며, 로컬 접수와 서버 업무 성공을 별도 결과로 다룹니다. 서버 성공이 확인되기 전 업무 완료 event나 성공 Toast를 내보내면 안 됩니다.

의존 모듈:

- [Android 결제 알림 수집](../../../contexts/payment-capture/modules/android-payment-ingestion/requirements.md): 저장 성공한 거래 ID와 표시 snapshot 제공
- [거래 원장](../../../contexts/household-finance/modules/ledger/requirements.md): 편집·삭제·원자적 분할·가구원 알림 요청 명령
- [카테고리·예산](../../../contexts/household-finance/modules/categories-budget/requirements.md): 활성 카테고리 조회
- [가구·접근](../../../contexts/access-household/modules/household-access/requirements.md): Web의 가구·멤버 선택 상태
- [푸시 알림](../../../contexts/notifications/modules/notifications/requirements.md): Android FID 등록 callback과 foreground 표시
- [PWA](../pwa/requirements.md): WebView에서 제공하는 Web application

## 5. 요구사항

### 5.1 권한과 WebView

AND-003·AND-006은 첫 그림에서 준비된 본문으로 바로 전환합니다. 웹 시작 화면만 사용하는 v2.0.23~30과 [기존 APK 시작 화면 인계 계약](../../../../operations/startup-native-handoff-2026-10-15.md)을 모두 지원합니다. 로그인·가입·오류 화면을 가리지 않으며 같은 문서의 탭 전환이나 뒤로 가기에서 시작 화면을 반복하지 않습니다.

| ID | 상태 | 요구사항 | 경계·예외 | 근거 | 테스트 |
|---|---|---|---|---|---|
| AND-001 | 현재 명세 | 앱 생성·resume 시 알림 접근과 다른 앱 위 표시 권한을 검사하고 둘 다 있을 때 WebView를 표시한다. | 최초 권한 화면에서 두 권한을 필수로 받는 것은 의도한 정책이다. 진입 후 QuickEdit 표시 여부는 별도 설정으로 끌 수 있다. | [MainActivity](../../../../../android/app/src/main/java/com/household/account/MainActivity.kt), [DEC-004](../../../governance/decisions.md#dec-004) | UI, E2E |
| AND-002 | 현재 명세 | 권한 버튼은 해당 시스템 설정을 열고 허용된 권한을 체크 상태로 표시한다. | 알림 접근을 문자열 contains로 확인하는 것은 결함이다. | 같은 근거 | UI |
| AND-003 | 결함 | WebView 시작 URL과 허용 origin은 같은 versioned 환경 설정에서 읽고, 현재 빌드 환경에 허용된 HTTPS URL을 최초 한 번만 load한다. | 저장된 navigation이 있으면 중복 load하지 않는다. 현재 production URL 하드코딩과 별도 origin 목록은 환경 오접속을 막지 못하므로 목표 동작이 아니다. URL·origin 값은 배포 설정이며 제품 정책 결정 대상이 아니다. | 같은 근거와 [REL-002](../delivery-assurance/requirements.md#5-요구사항) | UI, Build Conformance |
| AND-004 | 현재 명세 | WebView 뒤로가기가 가능하면 history로 이동하고 아니면 Activity 기본 동작을 사용한다. | 권한 화면에서는 WebView 뒤로가기를 쓰지 않는다. | 같은 근거 | UI |
| AND-005 | 현재 명세 | Android 앱은 Credential Manager와 Firebase Auth Native SDK로 Google 로그인하고, Web Auth가 없는 최초 설치·로그아웃 뒤 로그인에서 서버의 Firebase custom token을 직접 전달하여 같은 UID로 WebView에 로그인한다. 서버는 `webview-session-token.v1` 응답에 Web·Native용 토큰과 `principalUid`, `signedInUserResolution`을 함께 반환하고 각 클라이언트는 인증 UID 일치 후 해석 결과를 사용한다. 최초 방문자는 가구 권한 claim 없이 생성·참여로 안내한다. 최초 교환에 성공한 WebView는 Firebase Auth local persistence와 마지막으로 검증된 UID·Membership·Household 표시 metadata를 함께 보존한다. 다음 앱 실행에 Web Auth UID와 cache UID가 같으면 scope와 가구 metadata를 즉시 복원하고 원장·카테고리·지역화폐 구독을 시작한다. cache miss와 Rules `permission-denied`만 Membership 권위 해석을 실행하며 시간·idle 기반 주기 해석은 하지 않는다. Native callable이 `UNAUTHENTICATED`를 반환하면 같은 만료 세션을 반복하지 않고 Native Auth를 한 번 재인증한 뒤 custom-token 교환을 다시 수행한다. | 자체 5분·1회용 exchange handle·Membership receipt는 두지 않으며 토큰 검증·만료는 Firebase SDK 계약을 따른다. Native용 토큰은 Web bridge로 전달하지 않는다. Membership 조회·토큰 발급 실패를 부분 성공으로 숨기지 않는다. local bootstrap은 표시 연결 정보일 뿐 권한 증거가 아니며 Firestore Rules와 Functions가 실제 read/write를 검증한다. 가구 metadata 한 문서 서버 refresh는 비차단이고 실제 차이만 반영한다. 원장·카테고리·지역화폐는 서버 snapshot부터 표시한다. `permission-denied`는 Membership 복구 coordinator 하나로 보내고 Native token 복구와 병렬 실행하지 않는다. 권위 결과가 같은 scope면 listener를 다시 열고, UID·가구·멤버가 달라지거나 first visit이면 그때 이전 SessionScope와 화면을 폐기한다. 로그아웃은 Native/Web 인증과 bootstrap cache를 제거한다. | [AndroidHostBridge](../../../../../android/app/src/main/java/com/household/account/webhost/AndroidHostBridge.kt), [Web Auth Adapter](../../../../../web/src/lib/authService.ts), [Membership cache](../../../../../web/src/features/access-household/application/signedInMembershipCache.ts), [HouseholdContext](../../../../../web/src/contexts/HouseholdContext.tsx), [HouseholdPreferences](../../../../../android/app/src/main/java/com/household/account/util/HouseholdPreferences.kt), [Firebase Android Google 로그인](https://firebase.google.com/docs/auth/android/google-signin), [DEC-021](../../../governance/decisions.md#dec-021), [DEC-022](../../../governance/decisions.md#dec-022), [DEC-068](../../../governance/decisions.md#dec-068), [DEC-073](../../../governance/decisions.md#dec-073) | U, C, 보안 UI, E2E |
| AND-006 | 현재 명세 | JavaScript bridge는 허용된 origin에서만 노출되어야 한다. | 허용 origin의 top-level 문서에만 versioned bridge를 노출한다. 외부 main-frame navigation은 외부 브라우저로 넘기고 subframe 요청은 거부한다. | [MainActivity](../../../../../android/app/src/main/java/com/household/account/MainActivity.kt) | 보안 UI, E2E |
| AND-007 | 현재 명세 | 앱 버전은 현재 앱 버전 뒤에 versionName을 붙여 표시하고 실패 시 알 수 없음을 사용한다. | 표시 문자열은 Web과 계약으로 관리한다. | [AndroidHostBridge](../../../../../android/app/src/main/java/com/household/account/webhost/AndroidHostBridge.kt) | UI |
| AND-008 | 목표 명세 | Android 일반 로그·crash breadcrumb·analytics에는 가구 key·householdId 원문, 멤버 이름, FID·registration token, 인증 token, 알림 원문, 거래 memo를 기록하지 않는다. | 상관관계가 필요하면 목적별 salt를 사용한 비가역 hash와 안정 오류 code만 기록한다. Bridge와 FCM callback에 가구 key·token 원문 로그를 두지 않는다. DEC-068 결제 지연 계측은 observationId의 SHA-256 앞 16자리만 사용하고 원문을 기록하지 않는다. | [AndroidHostBridge](../../../../../android/app/src/main/java/com/household/account/webhost/AndroidHostBridge.kt), [FcmService](../../../../../android/app/src/main/java/com/household/account/service/FcmService.kt), [FID endpoint manager](../../../../../android/app/src/main/java/com/household/account/util/FidEndpointManager.kt) | U, 보안 E2E |
| AND-009 | 목표 명세 | 인증 상태, SessionMirror, legacy 가구 key, WebView의 민감 저장소, 암호화 결제 Queue와 그 metadata는 Android cloud backup·기기 간 이전에서 기본 거부한다. | 비민감 QuickEdit 표시 설정처럼 복원 가치가 확인된 항목만 명시적 allowlist로 허용한다. `allowBackup=false`와 구형 backup·Android 12+ device transfer 제외 규칙을 함께 유지한다. | [Android Manifest](../../../../../android/app/src/main/AndroidManifest.xml), [HouseholdPreferences](../../../../../android/app/src/main/java/com/household/account/util/HouseholdPreferences.kt), [DEC-032](../../../governance/decisions.md#dec-032) | 보안 E2E |
| AND-010 | 현재 명세 | Android 13(API 33) 이상에서는 필수 권한이 준비되어 가계부에 최초 진입할 때 `POST_NOTIFICATIONS` 권한을 한 번 자동 요청한다. 이미 허용됐거나 이전 요청 이력이 있으면 다시 요청하지 않는다. | 거부해도 WebView 진입, 알림 접근 기반 결제 수집, QuickEdit, FID endpoint 등록을 막지 않는다. API 32 이하는 요청하지 않는다. 앱 내 푸시 설정 UI를 추가하지 않으며 이후 허용·거부 변경은 Android 시스템 설정에서 수행한다. | [Android Manifest](../../../../../android/app/src/main/AndroidManifest.xml), [MainActivity](../../../../../android/app/src/main/java/com/household/account/MainActivity.kt), [PUSH-001·007](../../../contexts/notifications/modules/notifications/requirements.md#5-요구사항), [DEC-072](../../../governance/decisions.md#dec-072) | UI, E2E |
| AND-011 | 목표 명세 | SessionMirror는 schemaVersion·householdId·안정적인 memberId를 Android Keystore 기반 암호화 저장소의 한 snapshot으로 원자 교체·삭제하고 QuickEdit 기기 설정도 표시 이름이 아닌 householdId·memberId로 식별한다. | actor가 바뀌면 기존 actor의 암호화 Queue 삭제가 성공한 뒤 mirror를 교체한다. purge 뒤 commit 전 process 중단은 재시작 시 mirror를 비워 fail-closed로 복구한다. legacy 표시 이름 설정은 stable ID key로 한 번만 이관한다. 이름 변경은 같은 설정을 유지하며, household와 member가 서로 다른 세대인 중간 상태를 관찰할 수 없어야 한다. 암호화 key는 export·backup하지 않는다. | [MainActivity](../../../../../android/app/src/main/java/com/household/account/MainActivity.kt), [HouseholdPreferences](../../../../../android/app/src/main/java/com/household/account/util/HouseholdPreferences.kt), [ING-008](../../../contexts/payment-capture/modules/android-payment-ingestion/requirements.md#51-수집출처-선택중복-처리), [DEC-032](../../../governance/decisions.md#dec-032) | U, I, 보안 E2E |
| AND-012 | 현재 명세 | Android WebView와 iPhone 홈 화면 PWA의 Firestore는 실행 중 memory cache를 사용하여 이전 실행의 IndexedDB primary lease와 저장소 초기화 대기를 피한다. 일반 브라우저는 multiple-tab IndexedDB `persistentLocalCache`를 유지한다. iPhone PWA는 WebKit의 열린 응답 stream 완료 신호 지연을 피하도록 `experimentalForceLongPolling=true`를 유지한다. Firebase Auth의 별도 영속 로그인 저장소는 유지하며, 모바일 Firestore의 실행 간 resume token은 보존하지 않는다. SDK 전송 timeout과 주기 조회는 바꾸지 않는다. Android WebView와 iPhone 첫 홈은 아래 최초 서버 조회 전환 계약을 적용한다. Android 첫 가계부 화면은 같은 UID의 bootstrap cache에서 가구 metadata를 즉시 복원하고 `getDocFromServer` one-doc refresh를 비차단으로 실행한다. app shell의 월 원장·카테고리·지역화폐 listener는 최초 `fromCache=true` snapshot을 무시하고 서버 snapshot부터 표시하며 내부 route 이동에서 유지한다. 월 원장은 연·월 또는 SessionScope 변경에서, 지역화폐는 SessionScope 변경에서만 교체한다. `onIdTokenChanged`·Activity resume·focus·online·15분 안전 확인은 Firebase credential과 종료 listener를 복구할 수 있지만 Membership 권위 해석은 cache miss·`permission-denied`에만 실행한다. Native 인증 refresh가 실패하거나 5초 동안 끝나지 않으면 Native 로그인 세션으로 자동 교환한다. navigation HTML은 Service Worker가 cache하지 않고 새 Service Worker controller가 활성화되면 현재 runtime을 한 번 갱신한다. | 원장·카테고리·지역화폐의 localStorage 표시 snapshot은 저장하거나 읽지 않는다. Household metadata refresh의 transient 실패는 업무 구독을 취소하지 않고 실제 차이만 UI에 반영한다. `permission-denied`는 bootstrap cache와 오류 listener를 지우고 권위 해석으로 전달하되 마지막 in-memory 화면은 유지한다. 같은 scope이면 read epoch로 listener를 다시 열고 first visit·다른 scope가 확인될 때만 이전 scope·화면·나머지 구독을 폐기한다. 다른 첫 서버 read 실패는 과거 금융 화면을 정상값으로 보여주지 않는다. 자산 route 재진입 snapshot과 종목 검색 cache는 별도 정책으로 유지한다. Command 모듈, 자산 warm-up과 숨겨진 모달·차트·검색 UI는 첫 paint의 정적 bundle 선행 조건으로 만들지 않는다. Web App Check 런타임은 사용하지 않고 Native App Check는 Application에서 설치한다. | [Web Auth Adapter](../../../../../web/src/lib/authService.ts), [Firestore 초기화](../../../../../web/src/lib/firebase.ts), [원장 서버 우선 구독](../../../../../web/src/lib/expenseService.ts), [카테고리 서버 우선 구독](../../../../../web/src/features/category-budget/application/categoryCatalog.ts), [지역화폐 서버 우선 구독](../../../../../web/src/lib/balanceService.ts), [가구 서버 조회](../../../../../web/src/lib/householdService.ts), [AppProviders](../../../../../web/src/components/AppProviders.tsx), [HouseholdContext](../../../../../web/src/contexts/HouseholdContext.tsx), [DEC-051](../../../governance/decisions.md#dec-051), [DEC-068](../../../governance/decisions.md#dec-068) | U, WebView E2E |
| AND-013 | 목표 명세 | Android 로그아웃은 네트워크보다 먼저 `FcmService` component를 비활성화하고 이미 표시된 앱 알림을 취소한 뒤, 로컬 억제 상태 저장·서버 endpoint 삭제·Firebase Messaging unregister를 유한 시간 best-effort로 수행한다. | component 차단이나 preference 저장이 실패해도 나머지 정리를 시도하고, 원격 삭제·unregister 실패 또는 timeout은 로그아웃을 막지 않는다. 로컬 session 없이 process가 시작되면 component를 차단하며, 재로그인은 stale unregister가 필요하면 이를 먼저 수행하고 component 활성화·등록을 시작한다. 서버가 현재 household/member binding을 확인하기 전 foreground payload는 표시하지 않고 등록 실패는 다시 component를 차단한다. | [FID endpoint manager](../../../../../android/app/src/main/java/com/household/account/util/FidEndpointManager.kt), [FCM component gate](../../../../../android/app/src/main/java/com/household/account/notifications/FcmServiceComponentGate.kt), [FCM 수신](../../../../../android/app/src/main/java/com/household/account/service/FcmService.kt), [DEC-020](../../../governance/decisions.md#dec-020) | U, I, 보안 E2E |
| AND-014 | 현재 명세 | Android 앱 첫 화면 성능은 `MainActivity` 인스턴스 생성 시점의 `SystemClock.elapsedRealtime()`부터 Web의 월 원장·카테고리·지역화폐와 현재 설정이 노출하는 연간 합계가 최신 서버 결과로 성공하고 실제 paint된 시점까지 측정한다. | WebView navigation만 재거나 custom-token 교환 시간을 앱 실행으로 대체하지 않는다. 같은 Activity에서 WebView를 reload해도 Native 시작 시간은 한 번만 소비하며, 2분 초과·구 APK bridge·조회 실패는 성공 표본으로 기록하지 않는다. 계측 요청과 로그 실패는 화면 표시·접속 기능을 실패시키지 않고 사용자·가구·거래 식별자를 기록하지 않는다. | [MainActivity](../../../../../android/app/src/main/java/com/household/account/MainActivity.kt), [AppLaunchDurationClock](../../../../../android/app/src/main/java/com/household/account/startup/AppLaunchDurationClock.kt), [AndroidHostBridge](../../../../../android/app/src/main/java/com/household/account/webhost/AndroidHostBridge.kt), [Web startup performance](../../../../../web/src/platform/performance/webStartupPerformance.ts) | U, UI, E2E |
| AND-015 | 현재 명세 | 공개 업데이트 저장소를 지정한 Android 배포본은 최신 정식 APK를 비동기로 확인합니다. 더 높은 버전의 APK가 크기·SHA-256·패키지·서명 검증을 통과하면 설치를 마쳐야 가계부 메인 화면을 계속 사용할 수 있습니다. 웹에 업데이트 저장소가 지정된 경우 Android 앱 2.1.0 미만은 모든 페이지에서 설치 전까지 진입을 차단합니다. | 앱별 설치 동의와 기기 정책을 따릅니다. 미루기 없이 권한 거절·설치 취소·실패 시 다시 시도할 수 있습니다. 네이티브 조회·다운로드·검증 실패는 지원 버전의 가계부 사용을 막지 않습니다. 웹에서 설치 버전 확인 실패 시 재확인합니다. | [앱 업데이트](../../../../../android/app/src/main/java/com/household/account/update/AppUpdater.kt), [웹 최소 버전](../../../../../web/src/components/AndroidUpdateScreen.tsx) | U, I, E2E, T-ANDROID-UPDATE-001 |

AND-012의 realtime SDK와 영속 저장소 정책은 유지합니다. 전체 기간 검색·자산 이력 통계의 단발 서버 조회는 별도의 읽기 전용 Firestore Lite 경계를 사용하여 IndexedDB 반영을 기다리지 않습니다. 두 SDK는 같은 FirebaseApp의 Auth를 공유하고 같은 Firestore Rules로 제한되며, 검색 window·통계 cache와 session generation 검증은 각 기능이 계속 소유합니다. 이 경계는 listener·로컬 쓰기·오프라인 결과를 제공하지 않습니다.

AND-012의 Android WebView와 iPhone 첫 홈은 월 원장·카테고리·홈 설정·지역화폐 잔액을 Lite로 병렬 조회하고 각 정상 응답을 적용한 뒤 realtime 구독으로 전환한다. 원본별 시간 제한은 두지 않으며 느린 정상 응답도 사용한다. 실제 조회·해석 실패에만 기존 구독으로 복귀한다. 취소·이전 세션의 응답과 첫 watch cache는 표시하지 않는다. 홈 카드와 잔액 선택은 동일한 설정 원본을 공유한다. 초기 조회는 문서 실행당 각 원본 한 번이며 이후 월 이동·재연결에는 반복하지 않는다. 기존 낙관적 수정·삭제와 최초 서버 자료 기준을 유지한다. 전체 첫 홈 데이터 대기의 20초 오류·재시도 경계는 LED-001이 소유한다. [초기 조회 제한 정비](../../../../operations/home-initial-read-deadline-2026-10-14.md)를 따른다.

AND-012의 첫 화면 준비에서는 운영 HTML이 인증 토큰 서버와 Firestore 서버의 연결을 미리 준비할 수 있습니다. 힌트에 사용자·가구·token·query를 넣지 않고 Emulator 빌드에는 운영 연결 힌트를 포함하지 않습니다. 첫 홈에서 검색 입력창은 돋보기를 누르는 즉시 중간 로딩 문구 없이 열립니다. 검색 결과와 편집 코드는 검색창을 열 때 동적으로 불러오며 준비 중이나 코드 재시도 시에도 검색어를 유지합니다. 닫힌 검색창은 데이터를 조회하지 않으며 추가·수입 요약 모달은 실제 사용 시 동적으로 불러옵니다. 자주 사용하는 날짜별 내역 코드는 첫 전체 홈 paint 이후 idle 시점에 미리 준비합니다. 완료 모듈과 진행 중 요청은 기능별로 재사용하되 날짜·가구별 편집 상태는 기존 key로 초기화하여 재진입 로딩 깜빡임을 제거합니다. 사전 준비 실패는 첫 사용에서 재시도하며 준비 예약은 unmount 시 취소합니다. 로딩 중에도 기존 홈은 유지하며 완료 후 기존 추가·검색·편집·수입 동작과 최신 서버 snapshot 기준을 보존합니다. 코드 로드 실패는 오류와 재시도 경로를 제공하며 접속 완료 계측이나 성공 기준을 앞당기지 않습니다.

AND-012의 월 카테고리별 지출과 지역화폐 상세는 홈에 표시한 월 원장으로 첫 탭에 바로 엽니다. 홈을 연 뒤 연결이 끊겨도 추가 코드 다운로드·서버 조회·로딩 표시 없이 사용할 수 있어야 합니다. 닫힌 상세는 렌더링하지 않으며, 연 상태에서는 원장 변경을 반영하고 가구가 바뀌면 닫습니다.

AND-003의 첫 화면은 LED-001과 같은 원본을 사용하며, 화면에 맞게 그림의 비율을 유지하고 동작 줄이기 설정을 따릅니다. 정상 시작 시 네이티브와 웹을 합쳐 최소 3초를 한 번만 적용합니다. 권한 안내 시간은 포함하지 않습니다. 애니메이션 완료나 그림 갱신을 기다리지 않으며 갱신 실패 시 마지막 정상 그림을 보존합니다. 실패·계측은 LED-001과 AND-014를 따릅니다.

웹은 확인한 현재 가구명과 인증 복원 중에만 허용한 기존 캐시 이름을 사용합니다. Android 첫 그림에서는 마지막으로 인증한 해당 가구의 로컬 세션 이름을 사용하며, 첫 프레임을 그릴 때 네트워크를 기다리지 않습니다. 표시할 이름이 없으면 `모두의 가계부`를 표시합니다. 관리자 조회의 웹 화면은 브랜드 표시와 최소 대기를 생략합니다. `SessionMirror`의 `householdName` 호환성과 같은 범위의 이름 갱신, 가구 전환·로그아웃 시 큐 정리와 세션 교체·삭제 규칙은 유지합니다. 이름이 인증이나 데이터 조회 범위를 결정하지 않습니다.

### 5.2 QuickEdit

| ID | 상태 | 요구사항 | 경계·예외 | 근거 | 테스트 |
|---|---|---|---|---|---|
| QE-001 | 현재 명세 | 자동 지출 저장 후 사용자별 설정이 켜져 있고 오버레이 권한이 있으면 QuickEdit을 연다. | 기본 설정은 true이다. | [알림 수집 Service](../../../../../android/app/src/main/java/com/household/account/service/CardNotificationListenerService.kt), [HouseholdPreferences](../../../../../android/app/src/main/java/com/household/account/util/HouseholdPreferences.kt) | UI, E2E |
| QE-002 | 현재 명세 | QuickEdit은 지출 ID와 표시 필드를 받아 가맹점, 양의 정수 금액, 카테고리, 메모, 태그를 편집하고 원본과 실제로 다른 필드만 Update patch에 포함한다. 같은 앱의 Web 원장은 outbox commit·WorkManager 영속 예약이 완료된 UPDATE를 일반 수정과 같은 Ledger 낙관적 Projection으로 서버 응답 전에 표시한다. | 빈 memo는 기존 memo를 지우는 명시적 변경이다. 변경 필드가 없으면 서버 Command를 만들지 않는다. 접수한 patch는 로컬 표시 힌트이며 업무 성공이 아니다. 성공은 실제 Canonical 결과로 확정하고 retryable은 pending 유지, 영구 실패는 해당 overlay만 복구한다. 더 최신 서버 version·다른 수정·다른 session을 과거 결과로 덮어쓰지 않는다. 삭제·분할·타 기기 변경과 구 APK의 기존 구독은 유지한다. | [QuickEditActivity](../../../../../android/app/src/main/java/com/household/account/QuickEditActivity.kt), [Ledger Projection](../../../../../web/src/features/ledger/application/ledgerOptimisticProjection.ts), [즉시 표시 계약](design.md#35-quickedit-update의-같은-앱-즉시-표시) | U, C, UI, I, E2E; T-QE-009 |
| QE-003 | 목표 명세 | 인증된 현재 멤버가 `알림 보내기`를 실행하면 해당 지출에 요청 시각과 안정적인 requesterMemberId를 기록한다. | 현재 편집 중인 미저장 값은 저장하지 않는다. 요청자가 없으면 실패로 처리하며, Notifications는 단일 partner 없이 요청자를 제외한 활성 가구원 모두에게 알린다. | 같은 근거와 [DEC-013](../../../governance/decisions.md#dec-013), [DEC-022](../../../governance/decisions.md#dec-022) | U, UI, I |
| QE-004 | 현재 명세 | 삭제는 원 가맹점·금액 확인 후 문서를 삭제한다. | 실패를 성공 Toast로 표시하면 안 된다. | 같은 근거 | UI, I |
| QE-005 | 현재 명세 | 나누기는 최소 두 양수 항목이며 합계가 원금과 같을 때만 확정한다. | 첫 두 항목은 몫과 나머지로 초기화한다. | 같은 근거 | U, UI |
| QE-006 | 결함 | QuickEdit 분할은 원본을 같은 ID의 `superseded` 상태로 보존하고 모든 파생 거래를 생성하는 한 원자적 변경이어야 하며 원본의 카드·유형·분할 메타데이터 보존 정책을 따라야 한다. | 원본을 물리 삭제하지 않는다. 현재 원본 선삭제·순차 생성·필드 유실은 목표 동작이 아니며, 중간 실패에서는 원본 active 상태와 파생 0건 또는 완료된 전체 분할 중 하나만 관찰되어야 한다. | [QuickEdit](../../../../../android/app/src/main/java/com/household/account/QuickEditActivity.kt), [원장 Command Client](../../../../../android/app/src/main/java/com/household/account/ledger/HouseholdCommandClient.kt) | I |
| QE-007 | 특성화 | 두 분할 항목 중 하나의 금액을 바꾸면 다른 하나를 max(0, 원금-입력값)으로 자동 조정한다. | 세 항목 이상에서는 자동 조정하지 않고, 새 항목은 현재 미배분 잔액으로 시작하며 두 항목 아래로 삭제할 수 없다. | [QuickEdit](../../../../../android/app/src/main/java/com/household/account/QuickEditActivity.kt) | U, UI |
| QE-008 | 현재 명세 | QuickEdit Intent의 누락값은 빈 문자열·금액 0·카테고리 etc이며 ID가 없으면 저장·삭제·분할 작업을 끝낸다. QuickEdit 조건이 충족되면 화면을 켜고 잠금 화면 위에 가맹점·금액·카테고리·메모·태그 편집 화면을 표시한다. | 팝업은 외부 터치로 닫히지 않는다. keyguard를 해제·우회하지 않고 Activity는 외부에 export하지 않으며 QuickEdit 설정이 꺼져 있으면 잠금 화면 표시도 실행하지 않는다. | 같은 근거와 [DEC-024](../../../governance/decisions.md#dec-024) | UI, E2E |
| QE-009 | 현재 명세 | 여러 자동 등록 거래가 연속 도착하면 QuickEdit은 현재 거래 하나만 유지하고 후속 거래를 저장 완료 순서의 내구성 있는 FIFO로 보존하며, 현재 거래가 명시적으로 닫히거나 command outbox commit과 WorkManager 영속 예약이 완료된 뒤 다음 거래를 표시한다. | 거래 저장, 표시 FIFO, command outbox는 독립적이다. 표시 FIFO는 session scope·거래 ID·고유 sequence와 서버가 방금 확정한 선택적 `quickEditSnapshot`을 Keystore 기반으로 암호화 저장한다. 새 snapshot entry는 두 번째 Ledger Query 없이 표시하고, snapshot이 없는 구버전 entry만 최신 거래 Query를 사용한다. Capture 재전송 Queue의 72시간 TTL을 표시 FIFO에는 적용하지 않으며 동시 변경은 Command의 expectedVersion으로 거부한다. 로그아웃·가구·멤버 전환 시 이전 scope의 두 QuickEdit 저장소를 제거한다. | 같은 근거와 [DEC-054](../../../governance/decisions.md#dec-054), [DEC-067](../../../governance/decisions.md#dec-067), [DEC-068](../../../governance/decisions.md#dec-068) | U, UI, E2E |
| QE-010 | 목표 명세 | QuickEdit의 미저장 편집 상태에서 분할을 누르면 현재 화면의 가맹점·금액·카테고리·memo·tags 전체를 immutable 분할 초안으로 고정하고 한 번의 원자적 Split Command로 제출한다. | 분할 합계는 현재 form 금액을 기준으로 한다. 카드·출처·creator·capture lineage는 client form에서 받지 않고 서버 원본에서 보존한다. 다른 변경으로 expectedVersion이 달라졌으면 전체 Conflict로 거부하고 암호화 outbox 초안을 실패 알림 전달 전까지 `needs-attention`으로 유지하며 자동 덮어쓰기·자동 병합하지 않는다. 알림 전달 뒤 payload를 삭제하고, 최신 대상이 active면 사용자가 최신값을 확인해 새 version으로 다시 작성한다. 이미 분할·병합·삭제된 원본에는 재제출하지 않는다. | 같은 근거와 [DEC-055](../../../governance/decisions.md#dec-055), [DEC-067](../../../governance/decisions.md#dec-067) | U, UI, I |
| QE-011 | 현재 명세 | QuickEdit에는 `FLAG_SECURE`나 별도 최근 앱 마스킹을 적용하지 않아 스크린샷·화면 녹화·시스템 미리보기를 허용한다. | 캡처 허용과 별개로 keyguard 우회·외부 export를 금지하고 QuickEdit 민감값을 앱 로그에 남기지 않는다. | 같은 근거와 [DEC-024](../../../governance/decisions.md#dec-024), [DEC-045](../../../governance/decisions.md#dec-045) | 보안 UI, E2E |
| QE-012 | 목표 명세 | QuickEdit은 별도 업무 규칙을 소유하지 않는 Android 입력·전달 Adapter이며, 일반 Ledger의 저장·삭제·분할·가구원 알림 요청 Command를 그대로 사용한다. versioned payload와 고정 `commandId`·`idempotencyKey`를 Keystore 암호화 outbox에 commit하고 WorkManager 영속 예약까지 완료한 뒤 Activity를 닫아 비동기 전달한다. commit부터 예약·접수 판정까지는 session purge와 하나의 짧은 임계 구역이며 서버 왕복은 그 밖에서 수행한다. | 서버 성공 전 성공 Toast·업무 완료 event는 없다. 느린 서버 응답이 다음 QuickEdit 로컬 접수를 막으면 안 된다. retryable 결과는 같은 envelope로 접수 시각부터 정확히 72시간 전까지 FIFO 재시도한다. 충돌·영구 거부·계약 실패·재시도 만료는 Command를 자동 재시도하지 않고 실패 알림 전달 전까지만 `needs-attention`으로 보존한다. 알림 차단·실패는 완료로 보지 않고 재시도하며 성공 뒤 payload를 삭제한다. 암호문·key·codec 손상은 payload를 fail-closed 삭제하되 비민감 손상 플래그와 실패 알림을 남긴다. outbox commit 또는 WorkManager 예약 실패는 화면을 유지한다. | [QuickEdit command outbox](../../../../../android/app/src/main/java/com/household/account/quickedit/QuickEditCommandOutbox.kt), [delivery lifecycle](../../../../../android/app/src/main/java/com/household/account/quickedit/QuickEditCommandDeliveryLifecycle.kt), [versioned codec](../../../../../android/app/src/main/java/com/household/account/quickedit/QuickEditCommandOutboxJsonCodec.kt), [DEC-067](../../../governance/decisions.md#dec-067) | U, UI, I, E2E |
| QE-013 | 현재 명세 | Android QuickEdit은 메모 아래 `태그` 입력과 `태그를 입력하세요` 안내를 제공하고 기존 태그를 초기 표시하여 추가·수정·제거할 수 있다. 태그만 바꿔도 일반 Ledger Update를 제출하며 마지막 태그 제거는 명시한 `tags: []`로 전달한다. 저장·분할 시 입력 중인 태그도 현재 초안에 반영한다. | `LED-011`의 공백·선행 해시 제거, 최초 순서·철자·내부 공백 유지, 동일 문자열 중복 제거와 신규 입력 최대 10개·각 30 Unicode code point 계약을 사용한다. 변경 없는 기존 초과 값은 잘라내거나 다시 검증해 다른 필드 수정을 막지 않는다. 구버전 snapshot·Intent·queue의 태그 생략은 빈 표시로 호환하며 변경 없는 저장·분할에서 생략을 빈 배열 삭제로 바꾸지 않는다. 입력 오류는 초안과 화면을 유지하고 command outbox에 넣지 않는다. 태그를 추천하기 위한 별도 서버 조회와 수입 태그 입력은 추가하지 않는다. | [QuickEditActivity](../../../../../android/app/src/main/java/com/household/account/QuickEditActivity.kt), [Ledger 태그 계약](../../../contexts/household-finance/modules/ledger/design.md#321-태그-값과-호환-계약--led-011), [DEC-075](../../../governance/decisions.md#dec-075) | U, C, UI, I, E2E; T-QE-008 |

### QE-009 표시 수명과 복구 계약

- 화면 종료·최근 앱 제거 이후에도 앱 프로세스가 살아 있으면, 다음 결제 또는 앱 재진입에서 실제 창이 없는 표시 lease를 해제하고 기존 FIFO head부터 복구한다. 명시적으로 닫지 않은 거래를 완료 처리하거나 삭제하지 않는다.
- 아직 살아 있는 숨은 편집창은 같은 Activity를 앞으로 가져와 미저장 입력을 유지한다. 표시 중인 창과 화면 회전 재생성 중에는 중복 창을 만들지 않는다.
- 실행 요청 이후 10초 동안 Activity 시작이 확인되지 않으면 해당 요청의 lease만 풀고 15분 후 복구를 예약한다. 새 결제·앱 재진입은 이 예약을 기다리지 않고 재시도할 수 있다. 늦은 이전 요청·Activity callback이 다음 거래 또는 다른 세션의 lease를 해제하면 안 된다.
- 외부 서버 계약과 암호화 FIFO 저장 형식은 유지한다. 추적성: `T-QE-003`, [표시 수명 회귀 기록](../../../../operations/quick-edit-lifecycle-2026-09-20.md).

### QE-002·QE-012 로컬 UPDATE 표시 힌트

- `quick-edit.get-update-feedback`·`quick-edit.ack-update-feedback`은 현재 Principal·가구·멤버를 Native Auth·SessionMirror와 대조하는 trusted bridge 계약입니다. 초기 연결·resume·무데이터 `household-account:quick-edit-updates-changed` event에서 snapshot을 pull하고 기존 `beginUpdate`·`commitUpdate`·`rollback`을 사용합니다. event는 서버 성공 전 업무 완료를 알리지 않습니다.
- 성공 outbox 항목은 기존처럼 즉시 삭제하고 Canonical 완료 결과만 프로세스 메모리에 최대 256개·72시간 동안 보존하며 Web ack·session 종료 때 정리합니다. 같은 거래의 후행 Native DELETE·SPLIT 성공도 이전 UPDATE 완료 힌트를 제거합니다. 이 정리는 표시 힌트에만 적용합니다. ack는 pending 영속 payload·재시도·실패 알림을 완료 처리하지 않습니다. 기존 FIFO·15분 재예약·72시간 재시도 상한은 유지합니다.
- 프로세스 재시작 시 암호화 outbox의 pending은 복구 예약 성공 또는 실제 Worker 전송 시작 뒤 공개하고 이미 성공한 건은 기존 server-first 원장 초기 조회로 수렴합니다. 새 영속 원장 cache를 만들지 않습니다. Native generation은 Native snapshot/ack 세대, Web generation은 Web 비동기 응답 세대로 각각 검증하며 둘을 직접 비교하지 않습니다.
- Web은 Native expectedVersion보다 더 최신인 서버값을 보존하고 source 목록에서 이미 사라진 거래를 pending·완료 Canonical로 재삽입하지 않습니다. 첫 목록 전 pending은 publish까지 보류하며 완료가 먼저 오면 ack 뒤 server-first 조회로 수렴합니다. 인증 복구의 remoteReadEpoch 변경 때 재연결하고 비동기 응답은 Web scope 객체 수명까지 확인합니다.
- `UNKNOWN_OPERATION`을 반환하는 기존 APK는 feedback 미지원으로 처리하고 기존 로그인·원장 구독을 유지합니다. 추적성: `T-QE-009`, [작업 기록](../../../../operations/quick-edit-immediate-feedback-2026-09-28.md).

`T-QE-009`의 실제 Native→Web 연결 검사는 [QuickEditWebFeedbackFirebaseE2ETest](../../../../../android/app/src/androidTest/java/com/household/account/e2e/QuickEditWebFeedbackFirebaseE2ETest.kt)에서 실제 SDK 요청을 서버 전달 전에 보류하여 목록의 메모·태그 pending과 서버 원본 미변경을 함께 확인합니다. 해제 후 실제 성공 Canonical·Web ack, 별도 인증 명령이 version을 선점한 실제 충돌 뒤 terminal feedback·최신 원장 복구까지 검사합니다. [기존 Native E2E runner](../../../../../tools/e2e/native-firebase.mjs)의 기본 `run`에 포함하며 `quick-edit-feedback`은 같은 검사의 단독 재현 경로입니다. MainActivity의 무데이터 event·복귀·재생성·origin/identity 계측과 별도로 실제 연결 결과를 기록하며, 실행 연결과 통과 여부를 구분하는 근거는 [Native 추적성](../../../../testing/native-real-code-coverage.json)입니다.

## 7. 전환 이전 결함 기록

아래는 이전 구현의 역사이며 현재 미해결 목록이 아닙니다. 현재 Native Auth/SessionMirror/암호화 outbox와 일반 Ledger Command 경로는 5절의 구현 링크를 기준으로 합니다.

- 알림 접근 허용 여부를 component name의 문자열 `contains`로 판정합니다.
- WebView 시작 URL이 production 주소로 고정되어 환경별 배포·테스트 계약이 없습니다.
- JavaScript bridge가 navigation 이후 origin을 제한하지 않아 다른 origin에서도 가구 키 등 민감 API에 접근할 수 있습니다.
- Native 로그에 가구 키·멤버명·FCM registration token이 기록되고, `SharedPreferences` 가구 키가 암호화되지 않습니다. 목표 구조에서는 FID도 같은 민감 전달 주소 정책을 적용합니다.
- Manifest의 `allowBackup=true`에 민감 저장소 제외 규칙이 없어 legacy identity·WebView 상태·향후 Queue가 백업 또는 기기 이전에 포함될 수 있습니다.
- 가구 키 삭제가 멤버 mirror와 legacy partnerName을 함께 정리하지 않아 오래된 identity가 남습니다.
- household key와 member name을 별도 Bridge 호출로 저장하고 QuickEdit 설정을 표시 이름으로 식별하여, 세션 전환 중 혼합 identity와 이름 변경 후 설정 초기화가 발생할 수 있습니다.
- QuickEdit에서 빈 memo로 기존 memo를 지울 수 없고, 멤버가 없어도 알림 요청 성공을 표시할 수 있습니다.
- QuickEdit 분할이 원본을 먼저 삭제하고 새 문서를 순차 생성하며 카드·유형·분할 metadata를 잃습니다.
- Android 13 이상에서 시스템 알림 표시를 위한 런타임 권한 요청이 없습니다.

## 8. 관련 제품 결정

| 결정 | 상태 | 이 모듈에 미치는 영향 |
|---|---|---|
| [DEC-004](../../../governance/decisions.md#dec-004) | 확정 | 최초 진입에는 오버레이 권한이 필요하며, 진입 후 QuickEdit 자동 표시는 별도 설정으로 끌 수 있습니다. |
| [DEC-013](../../../governance/decisions.md#dec-013) | 확정 | 수집 기기는 QuickEdit을 표시하고 서버는 지정 카드의 아이폰 수신자에게 편집 알림을 보냅니다. QuickEdit의 `알림 보내기`는 별도 명시 요청으로 요청자 외 모든 가구원에게 전달합니다. |
| [DEC-019](../../../governance/decisions.md#dec-019) | 확정 | Android FID callback을 Notifications 등록 Adapter로 전달하고 registration token API를 제거합니다. |
| [DEC-020](../../../governance/decisions.md#dec-020) | 확정 | 로그인 후 설치 endpoint를 등록하고 로그아웃 때 해당 endpoint를 삭제합니다. Android는 원격 정리 전에 FCM 수신 component를 차단하며 정리 실패가 로그아웃을 막지 않습니다. 멤버별 다중 endpoint fan-out은 Notifications가 소유합니다. |
| [DEC-021](../../../governance/decisions.md#dec-021) | 확정 | Google UID의 자기 Membership만 사용하고 기존 localStorage key/member는 최초 계정 연결 뒤 폐기합니다. Android 로그인은 WebView OAuth가 아니라 Native Credential Manager Adapter가 담당합니다. |
| [DEC-022](../../../governance/decisions.md#dec-022) | 확정 | partnerName·partnerMemberId를 목표 Native session과 Bridge에서 제거하며 알림 대상을 Android가 저장하지 않습니다. |
| [DEC-024](../../../governance/decisions.md#dec-024) | 확정 | QuickEdit 조건 충족 시 화면을 켜고 잠금 화면 위에 거래 편집 정보를 표시하되 keyguard는 해제하지 않습니다. |
| [DEC-045](../../../governance/decisions.md#dec-045) | 확정 | QuickEdit 화면 캡처는 차단하지 않고 keyguard·외부 진입·앱 로그 보호만 유지합니다. |
| [DEC-054](../../../governance/decisions.md#dec-054) | 확정 | 연속 QuickEdit은 현재 편집을 보호하고 후속 거래를 내구성 있는 FIFO로 보존하여 하나씩 표시합니다. |
| [DEC-055](../../../governance/decisions.md#dec-055) | 확정 | 미저장 QuickEdit form 전체를 분할 초안으로 사용하고 다른 변경과 경합하면 stale Command 전체를 거부합니다. |
| [DEC-067](../../../governance/decisions.md#dec-067) | 확정 | QuickEdit은 일반 Ledger Command의 Android Adapter로서 암호화 outbox commit과 WorkManager 예약 뒤 화면에서 분리하고, 같은 멱등 key로 최대 3일 FIFO 전달하며 실패 알림 성공 전까지 terminal payload를 보존합니다. |
| [DEC-068](../../../governance/decisions.md#dec-068) | 확정 | 소규모 운영에서는 첫 가계부 화면을 서버 우선으로 단순화하고 서버 `quickEditSnapshot` 직접 표시로 QuickEdit의 중복 대기를 제거합니다. WebView 공용 Command·Query는 Auth·Membership·가구 격리·멱등성을 유지하고, Native 결제 수집·세션 교환에는 App Check를 추가 유지합니다. |
| [DEC-073](../../../governance/decisions.md#dec-073) | 확정 | Firebase custom token 직접 전달과 영속 Web Auth 재사용을 유지합니다. 별도 5분·1회용 교환권 보장은 제거하고 실제 서버 발급·Web 로그인 경로를 테스트합니다. |

WebView URL·허용 origin은 배포 환경별 versioned 설정으로 고정하고 SessionMirror는 Android Keystore 기반으로 암호화하므로 별도 제품 결정을 요구하지 않습니다. 화면 캡처는 DEC-045, 연속 QuickEdit 표시는 DEC-054, 미저장 form 분할 원천은 DEC-055로 확정했습니다.

## 9. 모듈 테스트 시나리오

| 테스트 ID | 종류 | Given / When / Then | 연결 요구사항 |
|---|---|---|---|
| T-QE-001 | 특성화 | 2항목과 3항목 분할 / 한 금액 변경 / 2항목만 반대 금액 자동 조정 | QE-005, QE-007 |
| T-QE-002 | 목표 | 인증 Actor 부재·client requester 위조, 분할 중간 실패·동일 idempotency key 재실행 / QuickEdit 작업·서버 처리 / 서버 성공 전 Toast·업무 완료 event가 없고 requester·시각은 인증 Actor·서버 clock에서만 생성되며 부분 분할·중복 완료 효과 없음 | QE-002~006, SYS-007 |
| T-QE-003 | 현재 명세 | 열린 QuickEdit A 중 B·C 연속 도착, 같은 ID 재전달, 새 snapshot·구버전 ID-only entry, process 재시작, A outbox commit·예약 성공/실패·명시 닫기, stale version, session 전환 / FIFO 표시 조정 / A 유지, 접수 성공 직후 중복 없이 A→B→C, 새 entry는 Query 0회·구버전만 Query fallback, stale Command는 Conflict, outbox 쓰기·예약 실패 시 A 유지, 다른 session 거래 미표시 | QE-009, QE-012, DEC-054, DEC-067, DEC-068 |
| T-QE-004 | 목표 | 가맹점·금액·카테고리·memo·tags를 미저장 수정한 뒤 분할, 제출 직전 다른 사용자의 수정·분할 / 원자 Split 제출 / 현재 form과 payload 일치, provenance 서버 보존, 먼저 commit한 한 요청만 성공하고 stale 요청은 write 0건·로컬 초안 유지 | QE-010, QE-006, DEC-055 |
| T-QE-005 | 현재 명세 | 잠금 화면·스크린샷·화면 녹화·최근 앱·외부 Intent·로그 sink / QuickEdit 표시 / 화면 캡처와 시스템 미리보기는 허용하되 keyguard 우회·외부 진입·앱 로그 민감값 기록은 없음 | QE-008, QE-011, DEC-024, DEC-045 |
| T-QE-006 | 현재 명세 | 저장 성공·실패, 설정 기본/on/off, overlay 권한 있음·없음, 다른 QuickEdit 표시 중 / 자동 등록 후 열기 / 확정된 편집 가능 거래만 즉시 열거나 FIFO 대기하고 그 밖에는 화면·대기열 변경 없음 | QE-001 |
| T-QE-007 | 목표 | outbox commit·WorkManager 영속 예약 성공·실패, commit 뒤 예약 전 session purge 경합, 느린 서버 전송 중 다음 접수, process 종료·startup Worker, retryable→success, 앞 retryable과 뒤 명령, conflict·영구 거부·계약 실패, 정확히 72시간 만료, 실패 알림 성공·권한/채널 차단, 암호문·codec 손상 / 일반 Ledger Command의 Android 전달 / commit·예약·Accepted 사이 purge 진입 없음, 서버 왕복 중 다음 로컬 접수 성공, 성공 뒤 화면 종료, 같은 commandId·idempotencyKey FIFO 재시도, terminal·만료는 알림 전까지만 확인 필요 보존하고 알림 성공 뒤 payload 삭제, 손상은 비민감 실패 신호, 다른 actor 전송·Worker 자기 증식 없음 | QE-012, AND-009, AND-011, DEC-067 |
| T-ANDROID-HOST-001 | 현재 명세 | 정확한·유사 listener component, overlay 권한, QuickEdit on/off / 앱 생성·resume gate / 두 필수 권한일 때만 Web Shell, 누락 권한별 정확한 시스템 설정 action | AND-001, AND-002 |
| T-QE-008 | 현재 명세·호환 | 기존 태그·태그 없는 구버전 snapshot, 공백·선행 해시·중복·내부 공백, 10/11개·30/31 code point, 한글 조합 입력, 기존 초과 태그 / 실제 QuickEdit 입력·태그만 저장·전체 제거·미저장 분할·FIFO 및 outbox 재로딩 / 태그 초기 표시와 정규화 저장, 생략 보존·명시 빈 배열 제거, 미확정 입력 반영, 변경 없는 초과 값 보존, 잘못된 입력은 무제출, 새 snapshot은 추가 Query 없음, 같은 고정 envelope와 분할 원본·파생에 태그 유지 | QE-013, QE-002, QE-009, QE-010, QE-012, LED-011, LED-012 |
| T-QE-009 | 현재 명세·계약 | UPDATE 접수·예약 실패/성공, 같은 command 반복 pull, 서버 성공·retryable·충돌·영구 거절, 최신 snapshot·동시 수정, identity/generation 전환, 초기 연결·resume·무데이터 event, process 재시작·구 APK / Native feedback → 기존 Web Ledger Projection / 접수 완료한 patch 즉시 표시, Canonical 확정·해당 overlay만 rollback, 최신 version 보존, pending 유지, session 간 무간섭, 성공 outbox 즉시 삭제와 완료 메모리 ack, persisted pending 복구·server-first 수렴, UNKNOWN_OPERATION은 기존 구독 유지 | QE-002, QE-012, AND-005, AND-006, AND-011, LED-001, LED-005 |
| T-WEBVIEW-001 | 현재 명세·기기 검증 보완 | Native 인증의 Firebase custom token 발급, 최초 방문·조회·발급 실패, UID 불일치와 허용하지 않은 origin·redirect·subframe·유사 host / 로그인·bridge 접근 / 동일 UID 로그인과 권한 분리, 부분 성공 금지, Google credential·ID/refresh token 비노출, 외부 origin·subframe 차단 | AND-005, AND-006 |
| T-WEBVIEW-002 | 목표·기기 회귀 | fresh·저장 navigation, production/development 환경, HTTP URL·origin 불일치, 전경 renderer crash·배경 종료·연속 종료 / Web Shell 초기화·복구 / 허용 HTTPS URL만 WebView당 한 번 load하고 오설정 빌드 거부, renderer 종료 시 같은 Activity를 유지하며 마지막 허용 URL·bridge·쿠키를 새 WebView에서 자동 복구, 배경은 전경 복귀까지 생성을 미루며 추가 버튼 없음 | AND-003, AND-005, AND-006 |
| T-WEBVIEW-003 | 현재 명세 | 권한 guide, Web Shell history 있음·없음 / 뒤로가기 / Web history 또는 Activity 기본 동작으로 위임 | AND-004 |
| T-WEBVIEW-004 | 현재 명세 | Android 재실행의 영속 Web Auth·Membership+Household metadata cache hit/miss, Web Auth `null`, 같은/다른 UID token, Native 교환 성공·실패·무응답·`UNAUTHENTICATED`, Household refresh 동일·변경·실패, Firestore 최초 cache/server snapshot, transient/permission-denied listener 오류, 원장↔자산 재진입·월 변경 / 세션과 화면 복원 / 같은 UID hit은 가구 metadata 즉시 표시와 업무 구독을 시작하고 miss·권한 거부만 Membership을 권위 해석한다. Household 실제 차이만 반영하고 원장·카테고리·지역화폐는 서버 snapshot부터 표시하며 내부 route에서 구독을 유지한다. 권한·UID 불일치는 scope를 폐기하고 Android Firestore는 memory cache에서 서버로 수렴한다. | AND-005, AND-012, DEC-068 |
| T-ANDROID-VERSION-001 | 현재 명세 | 정상 versionName·값 부재·package 조회 실패 / 버전 표시 / 계약 문자열 또는 알 수 없음 | AND-007 |
| T-ANDROID-LOG-001 | 목표 | 가구·멤버·FID·token·알림·memo가 포함된 성공·실패 흐름 / log sink 관찰 / 원문 없음, 허용된 hash·오류 code만 존재 | AND-008 |
| T-ANDROID-BACKUP-001 | 목표 | 로그인·legacy 전환·Queue 적재 뒤 cloud backup과 device transfer 복원 / 새 설치 시작 / actor·credential·legacy key·Queue·WebView 민감 상태가 복원되지 않음 | AND-009 |
| T-ANDROID-WIRE-001 | 목표·계약 | Bridge·QuickEdit TypeScript DTO와 generated Kotlin codec, unknown version·비정수 금액 / JSON decode·reencode / nullable 필드와 versioned 의미를 손실 없이 왕복하고 알 수 없는 schema를 추정하지 않음 | AND-005, AND-006, QE-002 |
| T-ANDROID-NOTIFICATION-PERMISSION-001 | 목표 | API 32·33 이상에서 표시 권한 허용·거부·기존 요청 이력 / 가계부 최초 진입·Activity 재생성 / API 33 이상에서 미허용·미요청일 때만 한 번 요청하고 거부해도 WebView·수집·QuickEdit·FID 등록 유지, 재생성 때 자동 재요청하지 않음 | AND-010, DEC-072 |
| T-SESSION-MIRROR-001 | 목표 | 가구·멤버 전환, Queue 삭제 실패·성공, 멤버 이름 변경 / mirror 동기화 / 혼합 snapshot 없음, 삭제 실패 시 이전 actor 유지, 이름 변경 뒤 QuickEdit 설정 유지 | AND-011 |
| T-ANDROID-FCM-LOGOUT-001 | 목표·동시성·보안 | 활성 FID에서 로그아웃, component·preference·원격 삭제·unregister 각각의 실패와 timeout, process 재시작·재로그인 / FCM detach·등록 / component 차단이 네트워크보다 먼저이며 모든 정리 시도가 독립적으로 실행되고 로그아웃은 완료, 세션 없는 시작은 차단 유지, stale unregister 뒤 등록과 현재 binding 확인에서만 표시 허용 | AND-005, AND-013, PUSH-003, PUSH-007 |
| T-ANDROID-STARTUP-001 | 현재·성능·멱등 | Activity 신규 생성, 같은 Activity WebView reload, 월 원장·카테고리·지역화폐·연간 합계의 서로 다른 도착 순서와 실패, 구 APK bridge, 2분 경계 / 앱 시작→첫 화면 전체 표시 측정 / 최신 서버 데이터가 모두 성공해 실제 paint된 신규 Activity에서만 PII 없는 Android 표본을 한 번 기록하고 계측 실패는 사용자 화면을 막지 않음 | AND-014, ADM-005 |
| T-ANDROID-UPDATE-001 | 보안·호환성 | 정식 버전과 설치 버전의 숫자 비교, 다른 저장소·손상된 파일·다른 서명·역행하는 버전 코드 거부, 검증 후 필수 업데이트, 권한 거절·설치 취소·실패 후 재시도, 설치 동의 후 새 실행 시 자동 설치, 기존 데이터 유지, 웹 최소 버전 미달 시 시작 화면 인계와 직접 진입 차단, 최신 앱·브라우저·개인 설치 유지 | AND-015 |

추가 UI·instrumentation 검증 대상은 권한 조합별 첫 화면, Native Google 로그인 성공·취소·실패, Firebase custom token으로 같은 UID 로그인·불일치 거부, legacy localStorage 전환, QuickEdit 비활성 사용자의 오버레이 권한 부재, bridge 허용 origin과 navigation 이후 차단, WebView 뒤로가기, 빈 memo 삭제, 누락 Intent, 잠금 화면 정책입니다. 실제 서버 발급 함수·Web authService 검증과 Credential Manager·Native SDK·WebView의 기기 전체 왕복 검증은 구분하며, 미실행 항목은 [감사 보고서](../../../../verification/full-audit-remediation.md#gap-and-005)에 기록합니다.

## 10. 코드 근거

- [MainActivity와 권한·WebView](../../../../../android/app/src/main/java/com/household/account/MainActivity.kt)
- [WebView host bridge](../../../../../android/app/src/main/java/com/household/account/webhost/AndroidHostBridge.kt)
- [Native 저장소](../../../../../android/app/src/main/java/com/household/account/util/HouseholdPreferences.kt)
- [QuickEdit](../../../../../android/app/src/main/java/com/household/account/QuickEditActivity.kt)
- [원장 Command Client](../../../../../android/app/src/main/java/com/household/account/ledger/HouseholdCommandClient.kt)
- [알림 수집 Service](../../../../../android/app/src/main/java/com/household/account/service/CardNotificationListenerService.kt)
- [FCM 수신](../../../../../android/app/src/main/java/com/household/account/service/FcmService.kt)
- [Android Manifest](../../../../../android/app/src/main/AndroidManifest.xml)

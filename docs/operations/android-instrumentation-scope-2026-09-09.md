# Android 에뮬레이터 검증 범위

사용자 요청에 따라 Web 표시만 바뀐 경우 Android 에뮬레이터 검증을 의무로 요구하지 않는다.

- `android/**`, `contracts/**`, `web/src/platform/android-host/**`, APK에 포함되는 `web/src/shared/expense-ui/**`와 시작 배경 3종, Android bridge·인증·Firebase 연결 파일은 자동 실행 대상이다. 경로 판정은 [실행 스크립트](../../tools/ci/android-instrumentation-scope.mjs) 한 곳에서 관리한다.
- Web에만 쓰는 글자·색상·레이아웃·카테고리 UI 변경은 에뮬레이터 대상에서 제외한다. 관련 Web 테스트·빌드·모바일 브라우저 검증은 유지한다.
- `android-instrumentation` job은 먼저 변경 범위를 확인한다. 관련 변경이 없으면 이를 summary에 기록하고 성공 종료하며, SDK 준비·APK 빌드·에뮬레이터 부팅·계측 테스트를 실행하지 않는다. 이 성공은 계측 테스트를 실행해 통과했다는 뜻이 아니다.
- 관련 변경이 있으면 기본 계측 테스트 전체를 실행한다. 비교 범위를 확인하지 못한 경우도 성공으로 처리하지 않는다. 다른 네 job과 Firebase 배포 wrapper의 정확한 HEAD 확인은 유지한다.
- 여러 커밋을 함께 push하면 전체 push 범위를 비교하고, PR은 공통 조상을 기준으로 비교한다. 삭제·이름 변경된 Android 경로도 검사한다.
- Android 에뮬레이터 실행 환경 자체를 확인해야 하는 경우 GitHub Actions 수동 실행은 전체 검증을 수행한다. 일반 Web 표시 수정에 수동 실행을 추가로 요구하지 않는다.

2026-09-09의 글자 복원 커밋 `3c4f064`에서 첫 Android job은 약 5분이 걸렸으나 실제 18개 테스트 실행은 약 45초였다. 첫 실패는 Pixel Launcher 응답 없음 창이 화면 포커스를 가린 상태였고, 두 번째 실행에서도 Launcher ANR과 테스트 프로세스 종료가 발생했다. 이번 변경은 실행 대상 정책을 수정하며, 기존 실패를 통과로 바꾸거나 테스트 assertion을 제거하지 않는다.

GitHub의 [단계별 조건 실행](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idstepsif)을 사용한다.

## 에뮬레이터 부팅과 검사 결과

[CI 49186955097](https://github.com/minkue777/household-account/actions/runs/49186955097/job/151312786064)에서 회전 후 테스트용 보조 화면이 먼저 닫혔다. 앱 작업 자체를 배경으로 보낸 뒤 정지 상태와 같은 작업의 복귀, 시작 문서를 확인한다. 퀵에딧은 누르는 도중 동일한 목록이 도착해도 손을 뗄 때 선택되는지 별도로 검증한다.

GitHub Actions에서 앱과 계측 테스트 의존성은 Google Maven에 이어 [Maven Central의 Google 미러](../../android/settings.gradle.kts)를 먼저 조회하고, 미러에 없으면 Maven Central을 조회한다. [CI 49276610511](https://github.com/minkue777/household-account/actions/runs/49276610511/job/151608304483)에서 Android 테스트 실행 도구의 JAR 두 개를 Maven Central에서 받다가 HTTP 429가 발생했다. 메타데이터를 찾은 저장소에서 JAR도 받으므로 미러를 우선한다. 플러그인은 기존대로 Maven Central, Google 미러 순서로 조회한다. [이전 POM 조회 실패](https://github.com/minkue777/household-account/actions/runs/49184324474/job/151304302591)의 원인은 미확정이다. 로컬 빌드의 저장소와 의존성 버전은 유지한다.

[CI 49180599741](https://github.com/minkue777/household-account/actions/runs/49180599741/job/151292287857)에서는 설치와 부팅에 성공했지만 최초 브리지 응답 확인 중 Activity가 교체되고 JavaScript 응답이 시간 초과됐다. 재생성 원인과 콜백 누락의 인과관계는 미확정이다. 최초 문서와 허용하지 않은 출처의 문서는 현재 WebView에서 대상 URL의 `onPageFinished`를 확인한 뒤 같은 UI 스레드 작업에서 조회를 시작한다. 기존 3초 응답·5초 조건 대기와 실제 터치·뒤로 가기·입력 보존·출처 검증은 유지한다.

[CI 49179038814](https://github.com/minkue777/household-account/actions/runs/49179038814/job/151287281899)에서는 Playwright 의존성 설치 중 Microsoft 패키지 저장소가 HTTP 403을 반환해 에뮬레이터가 시작되지 않았다. Web·Web E2E·Android 계측은 [공통 설치 스크립트](../../tools/ci/install-playwright.sh)에서 브라우저 설치 동안만 Ubuntu 기본 저장소를 사용한다. 설치에 실패해도 임시 설정을 제거하고 실패를 그대로 전달한다.

[CI 49056355513](https://github.com/minkue777/household-account/actions/runs/49056355513/job/150897270928)에서 Android 14가 2,560MB로 부팅한 뒤 HOME 포커스 조회 중 `fork failed: Out of memory`가 발생했다. 앱 검사 시작 전에 중단되어 결과 파일 업로드도 실패했다. 당시 메모리 소비 주체는 확인되지 않았다.

에뮬레이터 RAM을 4,096MB로 지정하고 부팅 직후 게스트의 `/proc/meminfo`를 CI 로그에 남긴다. 이전 성능 수치와 비교할 때 RAM 차이를 고려한다. HOME 포커스 확인, 기본 계측, Native E2E, 성능 측정과 필수 결과 파일 검사는 모두 유지한다.

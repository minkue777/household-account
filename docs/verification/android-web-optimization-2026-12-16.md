# Android 네이티브 앱과 웹 전수 점검

2026-12-16 기준 · 시작 커밋 `739d6ed9`

## 점검 기준

- 매 회차 A01부터 A15, W01부터 W33까지 모두 확인합니다. 발견한 문제는 모아서 수정하고 다음 회차에 전체를 다시 봅니다. 전체에서 새로 확인되는 개선과 회귀가 모두 0건이면 중단합니다.
- 처리 시간·중복 호출·반복 계산·메모리·입력 응답성과 함께 로그인 전환, 앱 복귀, 저장 결과, 실패와 재시도를 봅니다. 실제 이득을 설명할 수 없거나 저장 안전성·사용성을 해치는 변경은 제외합니다.
- Android 실행 Kotlin 76개와 웹 실행 TypeScript·CSS·서비스 워커 285개를 대표 기능에 한 번씩 배정했습니다. 공통 코드는 관련 화면에서 함께 대조합니다. 설정과 공용 JSON도 아래 경로에 포함합니다. Android 리소스와 웹 정적 이미지는 참조·로딩 경로 기준으로 봅니다. 자동 생성 산출물과 외부 의존성은 제외합니다.
- 점검은 코드와 호출 경로 확인을 의미합니다. 실제 검사를 실행한 범위는 따로 기록합니다.

## 기능별 점검표

|번호|기능|확인 항목|조치·판단|파일 수|
|---|---|---|---|---:|
|A01|앱 기동과 화면 수명|프로세스 초기화·화면 복원·중복 초기화|프로세스 진입과 화면 복원 경로를 구분했습니다. 에뮬레이터 주소를 디버그 빌드로 한정했습니다.|11|
|A02|시작 화면|첫 프레임·이미지 캐시·준비 신호|기존 시작 그림 4개의 무결성은 모두 확인하고 확인된 해시를 갱신 판단에 재사용합니다.|3|
|A03|웹뷰·앱 연결|허용 출처·뒤로가기·화면 복귀|웹뷰의 소속 변경·복귀 신호와 이전 버전의 브리지 호출을 대조했습니다.|3|
|A04|로그인과 가구 전환|세션 구분·탈퇴·오프라인 상태|소속 확인 중 로그아웃하면 늦은 응답을 폐기합니다. ID·이름이 같은 정상 세션은 다시 암호화해 저장하지 않습니다.|6|
|A05|서버 호출|인증 갱신·오류 전파·재시도 키|인증 만료 시 재인증 조건과 재시도 식별자를 확인했습니다. 서버 명령 계약은 유지합니다.|4|
|A06|푸시 기기 등록|토큰 갱신·로그아웃 해제·중복 등록|같은 세션의 중복 등록을 합치고 로그아웃 후 도착한 응답과 더 낮은 등록 버전을 무시합니다.|5|
|A07|알림 수집|본문·그룹 알림·전송 후보·잘림|수신 당시 세션을 고정했습니다. 카카오톡 누적 본문의 자정 경계 중복을 줄이고 첫 유효 본문에서 탐색을 멈춥니다.|9|
|A08|결제 대기열|중복 관측·순서·전송 확인 후 삭제|전송 직전의 중복 복호화를 줄이고 응답 후 최신 대기열과 대조합니다. 전송이 확인되지 않은 항목은 유지합니다.|4|
|A09|결제 전송과 복구|일괄 전송·백그라운드 복구·부분 실패|재시도 상태에 변화가 없으면 저장을 생략합니다. 전송 직전 계정과 가구가 같은지 다시 확인합니다.|6|
|A10|진단과 관측|원문 보존 조건·로그 중복·시각|지출과 진단의 전송 조건·순서·실패 기록을 대조했습니다. 원문 저장 범위는 유지합니다.|4|
|A11|빠른 편집 화면|일시정지·중복 표시·팝업 복구|프로세스 복구와 대기열 선두 확인을 한 번에 처리합니다. 표시 중인 창은 다시 열지 않습니다.|7|
|A12|빠른 편집 입력|분할 계산·태그·목록 변경 시 선택|금액 공란·허용 범위 초과와 공백 가맹점은 분리 전에 차단합니다.|5|
|A13|빠른 편집 저장|명령 대기·동일 키 재전송·웹 반영|재시작 시 미전송·실패 명령을 함께 읽고 재시도 키와 웹 반영 순서를 유지합니다.|9|
|A14|로컬 암호화 저장|메인 스레드 접근·원자성·복호화 실패 시 처리|중복 쓰기와 화면 스레드의 저장 작업을 줄였습니다. 키 무효화·복호화 실패 시 해당 암호문과 키를 정리하는 기존 복구 정책은 유지합니다.|1|
|A15|앱 업데이트|버전 비교·파일 검증·재시도·설치 결과|버전 판정·서명 검증·설치 결과 복구를 대조했습니다. 공개 최신 버전은 변경하지 않습니다.|5|
|W01|초기 화면과 공통 구성|첫 렌더·준비 신호·중복 기동|앱 첫 화면 준비와 로그인 전환 시 늦게 실행되는 작업이 올바른 사용자에게 귀속되는지 확인했습니다.|12|
|W02|겨울 테마와 공통 스타일|화면 크기·애니메이션·비활성 시 처리|애니메이션과 공통 스타일의 적용 범위·화면 크기별 표시를 대조했습니다. 시각 디자인은 유지합니다.|13|
|W03|로그인·가입·초대|인증 복구·진입 경로·중복 제출|로그인 복귀와 초대 승인 시 중복 제출 방지·오류 처리를 확인했습니다.|7|
|W04|가구와 세션|구독 해제·이전 응답 격리·권한|알림 해제 실패 시 로그아웃 실패를 안내하고 중복 실행을 막습니다. 세션 전환 시 이전 구독을 격리합니다.|19|
|W05|웹뷰·Android 호환|앱 버전·브리지 수명·빠른 편집 동기화|기존 브리지·업데이트 진입·빠른 편집 결과의 버전 조건을 대조했습니다.|7|
|W06|서비스 워커 갱신|갱신 재시도·중복 이벤트·이전 자원|닫힌 입력 요소를 붙잡지 않고 이미 시작된 설치도 감지합니다. 버전 확인이 무응답이면 수동 재확인을 제공합니다.|8|
|W07|알림·기기 등록|토큰·권한·로그아웃·알림 이동|등록 응답이 뒤바뀌어도 마지막 기기 연결을 유지합니다. 로그아웃 시에는 이전 요청까지 정리합니다.|9|
|W08|성능과 방문 기록|보이지 않는 시간·중복·관측 해제|지연 로드된 방문 기록이 다른 세션에 연결되지 않게 했습니다. 숨김 시간은 기존 기준을 따릅니다.|4|
|W09|명령·조회와 인증 회복|타임아웃·명령 키·재인증·오류|같은 세션에서 동시에 인증이 만료되면 한 번만 복구합니다. 각 명령은 원래 식별자로 별도 재시도합니다.|23|
|W10|실시간 읽기와 변경 선반영|구독 중복·저장 실패 복구·세션 분리|동시 삭제·추가 시 단건 결과가 섞이지 않게 하고 이전 구독을 격리했습니다. 조회용 전체 복제·정렬을 줄였습니다.|6|
|W11|공통 입력·대화상자|포커스·스크롤·입력 보존·긴 누름|입력 커서와 천 단위 구분을 유지하면서 잘못 붙여넣은 금액을 다른 숫자로 바꾸지 않습니다. 복귀 이벤트의 구독과 해제를 한곳에서 관리합니다.|9|
|W12|관리자 가구·계정 조회|가구 선택·데이터 분리·요청 중복|가구명 한글 조합 중 제출과 작업 연타를 막습니다. 생성 대기 중 입력한 다음 가구명과 직접 복사한 키를 보존합니다.|5|
|W13|관리자 운영 현황|장애·비용·지연 표시 및 갱신|기본 정보와 지연 통계의 독립 갱신·장애 중 갱신 주기·중복 요청 차단을 확인했습니다.|4|
|W14|지출·수입 탭|월 전환·미리 읽기·표시 순서|첫 정상 수신 후 연결이 끊기면 같은 기간의 내역과 합계를 유지하고 오류를 표시합니다.|8|
|W15|달력과 일자별 목록|날짜 그룹·목록 정렬·선택·월 경계|1천 원 미만 금액 표시를 확인하고 날짜별 정렬·선택과 월 이동 시 계산 범위를 검토했습니다.|9|
|W16|홈 카드와 지역화폐|잔액 선택·기본값·예산 합계|홈 카드 기본값·잔액 구분과 예산 계산 기준을 대조했습니다.|6|
|W17|카테고리와 예산|색상과 월별 합계·분류·예산 초과|잘못된 예산 입력을 거부합니다. 조회 실패 시 편집을 취소하거나 다시 읽을 수 있습니다.|19|
|W18|지출·수입 작성과 수정|제출 잠금·연동 규칙·금액·저장 실패|지출·수입의 양의 정수와 필수 날짜를 확인하고 지연 로드 뒤 세션이 바뀌면 명령을 보내지 않습니다.|12|
|W19|거래 분리·병합·태그|합계·키·드래그·중복 태그|항목 금액·분할 개월 입력을 검증합니다. 저장 전 수정값과 원본 금액이 다른 채로 분할되지 않도록 안내합니다.|9|
|W20|원장 조회와 동기화|이전 월 응답·낙관적 변경·실패 복구|전체 목록 전에 일부 캐시나 새로 입력 중인 거래만으로 합계를 표시하지 않습니다. 한 거래가 바뀔 때 월·연간 전체 색인을 복제하지 않습니다.|9|
|W21|검색|키워드·필터·월별 표시·취소|키워드가 바뀌면 늦게 끝난 이전 검색은 전체 원장 필터링과 화면 반영을 생략합니다.|5|
|W22|설정과 초대|영역 열기·동시 저장·초대 만료|가구 전환, 만료된 초대 코드 복사, 빠른 편집 설정의 초기 조회와 변경 요청 경합을 처리합니다.|8|
|W23|카드와 가맹점 규칙|카드 표시와 순서·규칙 편집|카드 정렬 취소·무변경 시 저장하지 않습니다. 구독 중 하나가 끊기면 마지막 목록을 유지하고 다시 읽게 합니다.|10|
|W24|정기지출과 단축어|반복 입력·비활성 상태·연결 정보|단축어 확인 요청과 예약 작업을 정리합니다. 연결이 복구되면 실패 안내를 지우고 기존 수동 확인 결과와 구분합니다.|9|
|W25|지출·수입 통계|기간별 조회·비용 합계·캐시 무효화|복귀 시 날짜와 기간을 확인하고 같은 기간의 조회가 진행 중이면 중복 요청을 피합니다.|7|
|W26|공통 차트|그리기·반응형 크기·효과 해제|차트 생성·해제, 빈 구간·범례 선택과 크기 갱신 경로를 확인했습니다.|5|
|W27|자산 보유 현황과 요약|보유자별 합계·수익률·통화|명의 필터를 목록과 공유하고 자산 유형별 반복 탐색을 한 번의 집계로 바꿨습니다.|10|
|W28|자산 편집과 명의|추가·수정·삭제·복구·명의|명의별 재정렬 시 다른 명의 자리를 유지합니다. 이름 입력 중 한글 조합을 보호하고 점 하나만 적은 대출금리가 0%로 저장되지 않게 합니다.|9|
|W29|종목 검색과 목록 저장|진행 중 조회·캐시·검증·장애 복구|검증된 카탈로그는 기기 저장을 기다리지 않고 검색합니다. 종목 변경 시 수량·평단을 비우고 시세 조회 중에는 추가를 막습니다.|8|
|W30|주식·코인·금 보유량|수량·금액·환율·검색·수정|기존 소수 보유량을 편집할 때 단위를 보존합니다. 금 수량 수정 시 최신 시세를 대조하며 코인 평단 삭제는 0으로 전송합니다.|9|
|W31|자산 조회와 시세 갱신|공유 구독·갱신 잠금·이전 응답|종목만 다시 조회할 수 있게 했습니다. 데이터가 같은 서버 확인 이벤트는 변환과 정렬을 생략하고 확인 신호를 처리합니다.|10|
|W32|자산 통계와 이력|일별·월별 평가·집계 범위·재시도|복귀 시 통계 기간을 다시 계산하고 계좌 선택과 편집 상태를 유지합니다.|7|
|W33|배당|연간·월별 기록·예상·정정 표시|배당 조회 실패와 배당이 없는 상태를 구분합니다. 기존 데이터 보존·재시도·복귀 중복 방지를 확인했습니다.|4|

## 회차별 결과

1. 전체 48항목에서 세션 전환과 앱 복귀, 대기열, 관리자·원장·자산 조회, 금액·일자 입력과 순서 저장을 확인했습니다. 중복 조회와 저장을 줄이고 다른 사용자에게 이전 응답이 반영되는 경로를 차단했습니다.
2. 전체 48항목의 담당 영역을 교차해 다시 검토했습니다. 이전 구독이 새 구독을 지우는 문제, 삭제·등록 동시 처리, 분할 전 미저장 입력, 자정 전후 카카오톡 누적 알림, 앱 복구, 자산의 확인 신호만 바뀐 경우를 보완했습니다.
3. 전체 48항목에서 재시작·연결 장애·입력 중 화면 전환과 반복 비용을 확인했습니다. 동일한 Android 소속 정보 저장과 원장 인덱스 복제를 없애고, 같은 달의 정상 원장 유지와 단축어 연결 오류 안내를 고쳤습니다. 한글 조합 중 가구 생성과 계좌 입력·종목 검색도 다시 점검했습니다.
4. **A01부터 A15, W01부터 W33까지 모두 재점검한 결과, 재현하거나 코드에서 근거를 확인할 수 있는 새 개선점과 회귀는 0건이었습니다.** 이 회차에서 코드 변경은 없었습니다. 점검표의 로컬 암호화 저장 설명은 실제 복구 동작에 맞춰 정정했습니다. 이 결과는 확인하지 않은 기기와 네트워크 조건까지 보장하지 않습니다.

## 확인한 변화

- Android 결제 대기열에서 N건이 모두 정상 전송될 때 전체 복호화가 2N+2회에서 N+2회로 줄었습니다. 10건이면 22회에서 12회입니다. 실패와 재시도는 별도 경로입니다.
- 이미 검증된 시작 그림 4개의 해시를 재사용합니다. 이전과 같은 그림 묶음을 갱신할 때 두 번째 해시 계산을 생략합니다. 동일한 정상 세션을 재확인하면 암호화 저장은 1회에서 0회로 줄었습니다.
- 웹 자산·주식·코인 구독에서 내용이 같은 캐시와 서버 확인이 차례로 오면 변환·정렬은 두 번에서 한 번으로 줄었습니다. 서버 확인과 화면 준비 신호는 유지합니다. 읽기 과금 감소는 검증하지 않았습니다.
- 웹 단건 조회 함수 `OptimisticEntityProjection.current`를 로컬 Node 24.12에서 비교했습니다. 5,000건 중 500건이 별도 월 목록에 최신 버전으로 있는 상태에서 100건을 조회했습니다. 워밍업 후 순서를 바꿔 5회 측정한 중앙값은 시작 커밋 8.97ms, 수정 후 1.95ms였습니다. 매번 ID와 버전을 검증했습니다. 네트워크와 화면 렌더링은 제외했습니다.

## 검증 범위

- Android 단위 검사 36개 묶음 224건이 통과했습니다. 실패·오류·건너뜀은 각각 0건입니다. 기기 검사용 APK와 서명된 출시용 APK를 빌드하고 기존 서명과 버전을 확인했습니다. 테스트 주소를 지정했을 때도 출시용 설정에 테스트 주소가 들어가지 않는지 대조했습니다.
- 웹 단위·계약 검사 157개 묶음 1,558건과 운영용 빌드를 통과했습니다. 빌드 검증에서는 정적 HTML 12개, 콘텐츠 보안 정책 해시 32개, 루트 서비스 워커 1개를 확인했습니다.
- 수정 과정에서 로컬 에뮬레이터와 Chromium으로 19건과 11건을 각각 실행해 전부 통과했습니다. 실물 금, 수동 보유 항목, 로그아웃은 두 번씩 확인해 서로 다른 시나리오는 27개입니다. 원장·수입·분할·삭제 복구·검색·카드 재정렬·배당·서비스 워커 갱신·단축어 연결 안내를 포함합니다.
- 실제 사용자 기기의 지연 시간과 운영 푸시 수신은 측정하지 않았습니다. 서버 및 운영 데이터는 변경하지 않았습니다. Android 2.1.4는 비공개 초안용이며 앱의 최소 버전과 공개 최신 버전을 바꾸지 않습니다.

## GitHub 검사 후속 확인

- [앱·웹 변경 검사](https://github.com/minkue777/household-account/actions/runs/49798949306)에서 퀵에딧 복구 검사 이름이 바뀌었지만 T-QE-003이 이전 이름을 참조해 서버 검사와 웹 E2E 사전 검사가 실패했습니다. 참조를 정정한 뒤 로컬에서 요구사항 검사 12건과 웹 E2E 사전 검사 52건이 통과했습니다.
- [직전 검사](https://github.com/minkue777/household-account/actions/runs/49792495506)에서 국내·미국 종목 검색 시나리오가 실패했습니다. 테스트가 저장소 최초 게시 전 상태를 예전 조회 방식으로 재현하고 있었습니다. 현재 조회 방식인 `getMetadata()`의 404 응답을 재현한 뒤 기존 성공 조건과 캐시 복구를 포함한 Chromium 시나리오 1건이 통과했습니다.
- 앱·웹 변경의 Android 14 기기 검사 66건 중 시작 화면 검사 1건이 실패했습니다. 로그인하지 않은 상태에서 가구 정보가 저장되기를 기대한 것이 원인입니다. 기존 가구명 변경·전환·삭제와 웹 제목 검증은 Firebase 에뮬레이터에 로그인한 뒤 실행하도록 옮겼습니다. 기본 기기 검사에는 로그아웃 상태에서 응답을 거절하고 가구 정보를 저장하지 않는지 확인하는 검사를 추가했습니다. 로컬 Android 15 에뮬레이터에서 두 검사가 각각 지정한 환경에서 실행되고 통과했습니다.
- 후속 수정은 검증 코드와 요구사항 연결에 한정했습니다. 위 4회차에서 점검한 제품 코드는 그대로입니다.

## 기능별 파일 목록

<details>
<summary>A01 · 앱 기동과 화면 수명 (11)</summary>

- [`android/app/src/main/java/com/household/account/HouseholdAccountApplication.kt`](../../android/app/src/main/java/com/household/account/HouseholdAccountApplication.kt)
- [`android/app/src/main/java/com/household/account/MainActivity.kt`](../../android/app/src/main/java/com/household/account/MainActivity.kt)
- [`android/app/src/main/java/com/household/account/startup/ActivityStartupGates.kt`](../../android/app/src/main/java/com/household/account/startup/ActivityStartupGates.kt)
- [`android/app/src/main/java/com/household/account/startup/AppLaunchDurationClock.kt`](../../android/app/src/main/java/com/household/account/startup/AppLaunchDurationClock.kt)
- [`android/app/src/main/java/com/household/account/startup/ApplicationStartupTasks.kt`](../../android/app/src/main/java/com/household/account/startup/ApplicationStartupTasks.kt)
- [`android/app/src/main/AndroidManifest.xml`](../../android/app/src/main/AndroidManifest.xml)
- [`android/app/build.gradle.kts`](../../android/app/build.gradle.kts)
- [`android/build.gradle.kts`](../../android/build.gradle.kts)
- [`android/settings.gradle.kts`](../../android/settings.gradle.kts)
- [`android/gradle.properties`](../../android/gradle.properties)
- [`android/app/proguard-rules.pro`](../../android/app/proguard-rules.pro)

</details>

<details>
<summary>A02 · 시작 화면 (3)</summary>

- [`android/app/src/main/java/com/household/account/startup/StartupArtworkCache.kt`](https://github.com/minkue777/household-account/blob/4d5111b0bfde945ac270aab0e388826ced499ea3/android/app/src/main/java/com/household/account/startup/StartupArtworkCache.kt)
- [`android/app/src/main/java/com/household/account/startup/StartupLayout.kt`](https://github.com/minkue777/household-account/blob/4d5111b0bfde945ac270aab0e388826ced499ea3/android/app/src/main/java/com/household/account/startup/StartupLayout.kt)
- [`android/app/src/main/java/com/household/account/startup/StartupPresentation.kt`](https://github.com/minkue777/household-account/blob/4d5111b0bfde945ac270aab0e388826ced499ea3/android/app/src/main/java/com/household/account/startup/StartupPresentation.kt)

</details>

<details>
<summary>A03 · 웹뷰·앱 연결 (3)</summary>

- [`android/app/src/main/java/com/household/account/webhost/AndroidHostBridge.kt`](../../android/app/src/main/java/com/household/account/webhost/AndroidHostBridge.kt)
- [`android/app/src/main/java/com/household/account/webhost/NotificationListenerAccess.kt`](../../android/app/src/main/java/com/household/account/webhost/NotificationListenerAccess.kt)
- [`android/app/src/main/java/com/household/account/webhost/TrustedWebOrigin.kt`](../../android/app/src/main/java/com/household/account/webhost/TrustedWebOrigin.kt)

</details>

<details>
<summary>A04 · 로그인과 가구 전환 (6)</summary>

- [`android/app/src/main/java/com/household/account/session/NativeSession.kt`](../../android/app/src/main/java/com/household/account/session/NativeSession.kt)
- [`android/app/src/main/java/com/household/account/auth/NativeAuthCoordinator.kt`](../../android/app/src/main/java/com/household/account/auth/NativeAuthCoordinator.kt)
- [`android/app/src/main/java/com/household/account/session/AndroidSessionMirrorStore.kt`](../../android/app/src/main/java/com/household/account/session/AndroidSessionMirrorStore.kt)
- [`android/app/src/main/java/com/household/account/session/NativeMembershipResolver.kt`](../../android/app/src/main/java/com/household/account/session/NativeMembershipResolver.kt)
- [`android/app/src/main/java/com/household/account/session/SessionMirror.kt`](../../android/app/src/main/java/com/household/account/session/SessionMirror.kt)
- [`android/app/src/main/java/com/household/account/util/HouseholdPreferences.kt`](../../android/app/src/main/java/com/household/account/util/HouseholdPreferences.kt)

</details>

<details>
<summary>A05 · 서버 호출 (4)</summary>

- [`android/app/src/main/java/com/household/account/ledger/HouseholdCommandClient.kt`](../../android/app/src/main/java/com/household/account/ledger/HouseholdCommandClient.kt)
- [`android/app/src/main/java/com/household/account/ledger/HouseholdQueryClient.kt`](../../android/app/src/main/java/com/household/account/ledger/HouseholdQueryClient.kt)
- [`android/app/src/main/java/com/household/account/server/AuthenticatedCallableGateway.kt`](../../android/app/src/main/java/com/household/account/server/AuthenticatedCallableGateway.kt)
- [`android/app/src/main/java/com/household/account/server/FirebaseAuthenticatedCallableGateway.kt`](../../android/app/src/main/java/com/household/account/server/FirebaseAuthenticatedCallableGateway.kt)

</details>

<details>
<summary>A06 · 푸시 기기 등록 (5)</summary>

- [`android/app/src/main/java/com/household/account/notifications/FcmServiceComponentGate.kt`](../../android/app/src/main/java/com/household/account/notifications/FcmServiceComponentGate.kt)
- [`android/app/src/main/java/com/household/account/notifications/FidEndpointCommandPayloads.kt`](../../android/app/src/main/java/com/household/account/notifications/FidEndpointCommandPayloads.kt)
- [`android/app/src/main/java/com/household/account/notifications/FidLogoutDetachment.kt`](../../android/app/src/main/java/com/household/account/notifications/FidLogoutDetachment.kt)
- [`android/app/src/main/java/com/household/account/service/FcmService.kt`](../../android/app/src/main/java/com/household/account/service/FcmService.kt)
- [`android/app/src/main/java/com/household/account/util/FidEndpointManager.kt`](../../android/app/src/main/java/com/household/account/util/FidEndpointManager.kt)

</details>

<details>
<summary>A07 · 알림 수집 (9)</summary>

- [`android/app/src/main/java/com/household/account/paymentcapture/PaymentSourceRegistry.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/PaymentSourceRegistry.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/RawNotificationCandidateFactory.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/RawNotificationCandidateFactory.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/RawNotificationEnvelopeV1.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/RawNotificationEnvelopeV1.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/RawNotificationForwardingPolicy.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/RawNotificationForwardingPolicy.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/RawNotificationGroupSummaryPolicy.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/RawNotificationGroupSummaryPolicy.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/RawNotificationObservationId.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/RawNotificationObservationId.kt)
- [`android/app/src/main/java/com/household/account/service/CardNotificationListenerService.kt`](../../android/app/src/main/java/com/household/account/service/CardNotificationListenerService.kt)
- [`android/app/src/main/java/com/household/account/service/NotificationMessageExtractor.kt`](../../android/app/src/main/java/com/household/account/service/NotificationMessageExtractor.kt)
- [`android/app/src/main/java/com/household/account/service/PaymentNotificationFormat.kt`](../../android/app/src/main/java/com/household/account/service/PaymentNotificationFormat.kt)

</details>

<details>
<summary>A08 · 결제 대기열 (4)</summary>

- [`android/app/src/main/java/com/household/account/paymentcapture/AndroidKeystoreCaptureQueueStore.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/AndroidKeystoreCaptureQueueStore.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/CaptureDeliveryEnvelope.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/CaptureDeliveryEnvelope.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/CaptureDeliveryQueue.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/CaptureDeliveryQueue.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/CaptureEnvelopeV1.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/CaptureEnvelopeV1.kt)

</details>

<details>
<summary>A09 · 결제 전송과 복구 (6)</summary>

- [`android/app/src/main/java/com/household/account/paymentcapture/AndroidCaptureDelivery.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/AndroidCaptureDelivery.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/CaptureBatchDelivery.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/CaptureBatchDelivery.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/CaptureDeliveryFailure.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/CaptureDeliveryFailure.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/CaptureDeliveryWorker.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/CaptureDeliveryWorker.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/CaptureRetryWorkScheduler.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/CaptureRetryWorkScheduler.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/CaptureSubmissionClient.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/CaptureSubmissionClient.kt)

</details>

<details>
<summary>A10 · 진단과 관측 (4)</summary>

- [`android/app/src/main/java/com/household/account/data/NotificationDebugLogRepository.kt`](../../android/app/src/main/java/com/household/account/data/NotificationDebugLogRepository.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/AndroidCaptureLatencyTelemetry.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/AndroidCaptureLatencyTelemetry.kt)
- [`android/app/src/main/java/com/household/account/paymentcapture/CaptureLatencyRecorder.kt`](../../android/app/src/main/java/com/household/account/paymentcapture/CaptureLatencyRecorder.kt)
- [`android/app/src/main/java/com/household/account/service/NotificationDiagnostics.kt`](../../android/app/src/main/java/com/household/account/service/NotificationDiagnostics.kt)

</details>

<details>
<summary>A11 · 빠른 편집 화면 (7)</summary>

- [`android/app/src/main/java/com/household/account/QuickEditActivity.kt`](../../android/app/src/main/java/com/household/account/QuickEditActivity.kt)
- [`android/app/src/main/java/com/household/account/quickedit/AndroidKeystoreQuickEditQueueStore.kt`](../../android/app/src/main/java/com/household/account/quickedit/AndroidKeystoreQuickEditQueueStore.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditCoordinator.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditCoordinator.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditPendingQueue.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditPendingQueue.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditPresentationRegistry.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditPresentationRegistry.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditRecovery.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditRecovery.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditSnapshotIntent.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditSnapshotIntent.kt)

</details>

<details>
<summary>A12 · 빠른 편집 입력 (5)</summary>

- [`android/app/src/main/java/com/household/account/data/CategoryRepository.kt`](../../android/app/src/main/java/com/household/account/data/CategoryRepository.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditCategories.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditCategories.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditSplitDialog.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditSplitDialog.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditSplitDraft.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditSplitDraft.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditTags.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditTags.kt)

</details>

<details>
<summary>A13 · 빠른 편집 저장 (9)</summary>

- [`android/app/src/main/java/com/household/account/quickedit/AndroidKeystoreQuickEditCommandOutboxStore.kt`](../../android/app/src/main/java/com/household/account/quickedit/AndroidKeystoreQuickEditCommandOutboxStore.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditCommandDelivery.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditCommandDelivery.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditCommandDeliveryLifecycle.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditCommandDeliveryLifecycle.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditCommandOutbox.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditCommandOutbox.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditCommandOutboxJsonCodec.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditCommandOutboxJsonCodec.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditOperationId.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditOperationId.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditUpdateFeedback.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditUpdateFeedback.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditUpdateFeedbackBridge.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditUpdateFeedbackBridge.kt)
- [`android/app/src/main/java/com/household/account/quickedit/QuickEditUpdatePatch.kt`](../../android/app/src/main/java/com/household/account/quickedit/QuickEditUpdatePatch.kt)

</details>

<details>
<summary>A14 · 로컬 암호화 저장 (1)</summary>

- [`android/app/src/main/java/com/household/account/security/AndroidKeystoreEncryptedStore.kt`](../../android/app/src/main/java/com/household/account/security/AndroidKeystoreEncryptedStore.kt)

</details>

<details>
<summary>A15 · 앱 업데이트 (5)</summary>

- [`android/app/src/main/java/com/household/account/update/AppRelease.kt`](../../android/app/src/main/java/com/household/account/update/AppRelease.kt)
- [`android/app/src/main/java/com/household/account/update/AppUpdater.kt`](../../android/app/src/main/java/com/household/account/update/AppUpdater.kt)
- [`android/app/src/main/java/com/household/account/update/InstallResultReceiver.kt`](../../android/app/src/main/java/com/household/account/update/InstallResultReceiver.kt)
- [`android/app/src/main/java/com/household/account/update/ReleaseDownload.kt`](../../android/app/src/main/java/com/household/account/update/ReleaseDownload.kt)
- [`android/app/src/main/java/com/household/account/update/RequiredUpdateDialog.kt`](../../android/app/src/main/java/com/household/account/update/RequiredUpdateDialog.kt)

</details>

<details>
<summary>W01 · 초기 화면과 공통 구성 (12)</summary>

- [`web/src/app/layout.tsx`](../../web/src/app/layout.tsx)
- [`web/src/components/AppLoadingScreen.tsx`](../../web/src/components/AppLoadingScreen.tsx)
- [`web/src/components/AppProviders.tsx`](../../web/src/components/AppProviders.tsx)
- [`web/src/components/StartupScreen.tsx`](../../web/src/components/StartupScreen.tsx)
- [`web/src/contexts/StartupDisplayContext.tsx`](../../web/src/contexts/StartupDisplayContext.tsx)
- [`web/src/contexts/StartupHandoff.tsx`](../../web/src/contexts/StartupHandoff.tsx)
- [`web/src/features/access-household/application/startupDisplayMode.ts`](../../web/src/features/access-household/application/startupDisplayMode.ts)
- [`web/src/features/access-household/application/startupHouseholdName.ts`](../../web/src/features/access-household/application/startupHouseholdName.ts)
- [`web/next.config.js`](../../web/next.config.js)
- [`web/vercel.json`](../../web/vercel.json)
- [`web/tsconfig.json`](../../web/tsconfig.json)
- [`web/package.json`](../../web/package.json)

</details>

<details>
<summary>W02 · 겨울 테마와 공통 스타일 (13)</summary>

- [`web/src/app/globals.css`](../../web/src/app/globals.css)
- [`web/src/components/CalendarLights.tsx`](../../web/src/components/CalendarLights.tsx)
- [`web/src/components/WinterPageHeader.tsx`](../../web/src/components/WinterPageHeader.tsx)
- [`web/src/components/assets/asset-form.css`](../../web/src/components/assets/asset-form.css)
- [`web/src/components/winter.css`](../../web/src/components/winter.css)
- [`web/src/components/winter/calendar.css`](../../web/src/components/winter/calendar.css)
- [`web/src/components/winter/dialogs.css`](../../web/src/components/winter/dialogs.css)
- [`web/src/components/winter/effects.css`](../../web/src/components/winter/effects.css)
- [`web/src/components/winter/page.css`](../../web/src/components/winter/page.css)
- [`web/src/components/winter/reports.css`](../../web/src/components/winter/reports.css)
- [`web/src/contexts/ThemeContext.tsx`](../../web/src/contexts/ThemeContext.tsx)
- [`web/postcss.config.js`](../../web/postcss.config.js)
- [`web/tailwind.config.ts`](../../web/tailwind.config.ts)

</details>

<details>
<summary>W03 · 로그인·가입·초대 (7)</summary>

- [`web/src/app/guest/page.tsx`](../../web/src/app/guest/page.tsx)
- [`web/src/app/join/page.tsx`](../../web/src/app/join/page.tsx)
- [`web/src/components/HouseholdAccessPanel.tsx`](../../web/src/components/HouseholdAccessPanel.tsx)
- [`web/src/components/HouseholdGuard.tsx`](../../web/src/components/HouseholdGuard.tsx)
- [`web/src/components/HouseholdLogin.tsx`](../../web/src/components/HouseholdLogin.tsx)
- [`web/src/contexts/household/observeHouseholdAuth.ts`](../../web/src/contexts/household/observeHouseholdAuth.ts)
- [`web/src/lib/authService.ts`](../../web/src/lib/authService.ts)

</details>

<details>
<summary>W04 · 가구와 세션 (19)</summary>

- [`web/src/composition/clientSessionResetRegistry.ts`](../../web/src/composition/clientSessionResetRegistry.ts)
- [`web/src/composition/clientSessionScope.ts`](../../web/src/composition/clientSessionScope.ts)
- [`web/src/contexts/HouseholdContext.tsx`](../../web/src/contexts/HouseholdContext.tsx)
- [`web/src/contexts/household/observeMembershipRecovery.ts`](../../web/src/contexts/household/observeMembershipRecovery.ts)
- [`web/src/contexts/household/pwaEndpointRegistration.ts`](../../web/src/contexts/household/pwaEndpointRegistration.ts)
- [`web/src/contexts/household/useHouseholdProfile.ts`](../../web/src/contexts/household/useHouseholdProfile.ts)
- [`web/src/features/access-household/application/adminHouseholdViewSelection.ts`](../../web/src/features/access-household/application/adminHouseholdViewSelection.ts)
- [`web/src/features/access-household/application/adminHouseholds.ts`](../../web/src/features/access-household/application/adminHouseholds.ts)
- [`web/src/features/access-household/application/householdCommands.ts`](../../web/src/features/access-household/application/householdCommands.ts)
- [`web/src/features/access-household/application/householdInitialization.ts`](../../web/src/features/access-household/application/householdInitialization.ts)
- [`web/src/features/access-household/application/householdReadModel.ts`](../../web/src/features/access-household/application/householdReadModel.ts)
- [`web/src/features/access-household/application/legacySessionCandidate.ts`](../../web/src/features/access-household/application/legacySessionCandidate.ts)
- [`web/src/features/access-household/application/membershipResolutionRecovery.ts`](../../web/src/features/access-household/application/membershipResolutionRecovery.ts)
- [`web/src/features/access-household/application/signedInMembershipCache.ts`](../../web/src/features/access-household/application/signedInMembershipCache.ts)
- [`web/src/features/access-household/application/signedInUserResolution.ts`](../../web/src/features/access-household/application/signedInUserResolution.ts)
- [`web/src/lib/householdService.ts`](../../web/src/lib/householdService.ts)
- [`web/src/lib/storage/householdStorage.ts`](../../web/src/lib/storage/householdStorage.ts)
- [`web/src/lib/storage/memberStorage.ts`](../../web/src/lib/storage/memberStorage.ts)
- [`web/src/types/household.ts`](../../web/src/types/household.ts)

</details>

<details>
<summary>W05 · 웹뷰·Android 호환 (7)</summary>

- [`web/src/components/AndroidUpdateScreen.tsx`](../../web/src/components/AndroidUpdateScreen.tsx)
- [`web/src/composition/androidQuickEditUpdates.ts`](../../web/src/composition/androidQuickEditUpdates.ts)
- [`web/src/lib/bridges/androidBridge.ts`](../../web/src/lib/bridges/androidBridge.ts)
- [`web/src/lib/utils/platform.ts`](../../web/src/lib/utils/platform.ts)
- [`web/src/platform/android-host/androidHostBridge.ts`](../../web/src/platform/android-host/androidHostBridge.ts)
- [`web/src/platform/android-host/androidLifecycleEvents.ts`](../../web/src/platform/android-host/androidLifecycleEvents.ts)
- [`web/src/platform/android-host/quickEditUpdateFeedback.ts`](../../web/src/platform/android-host/quickEditUpdateFeedback.ts)

</details>

<details>
<summary>W06 · 서비스 워커 갱신 (8)</summary>

- [`web/src/platform/pwa/PwaRuntimeUpdate.tsx`](../../web/src/platform/pwa/PwaRuntimeUpdate.tsx)
- [`web/src/platform/pwa/browserServiceWorker.ts`](../../web/src/platform/pwa/browserServiceWorker.ts)
- [`web/src/platform/pwa/sessionCache.ts`](../../web/src/platform/pwa/sessionCache.ts)
- [`web/public/manifest.json`](../../web/public/manifest.json)
- [`web/scripts/finalize-production-artifact.cjs`](../../web/scripts/finalize-production-artifact.cjs)
- [`web/scripts/productionSecurityPolicy.cjs`](../../web/scripts/productionSecurityPolicy.cjs)
- [`web/scripts/project-config.cjs`](../../web/scripts/project-config.cjs)
- [`web/scripts/vercel-ignore.cjs`](../../web/scripts/vercel-ignore.cjs)

</details>

<details>
<summary>W07 · 알림·기기 등록 (9)</summary>

- [`web/src/components/NotificationSettings.tsx`](../../web/src/components/NotificationSettings.tsx)
- [`web/src/features/notifications/application/notificationCommands.ts`](../../web/src/features/notifications/application/notificationCommands.ts)
- [`web/src/lib/partnerNotificationService.ts`](../../web/src/lib/partnerNotificationService.ts)
- [`web/src/lib/pushNotificationService.ts`](../../web/src/lib/pushNotificationService.ts)
- [`web/src/platform/pwa/PwaNotificationNavigation.tsx`](../../web/src/platform/pwa/PwaNotificationNavigation.tsx)
- [`web/src/platform/pwa/fidEndpointLifecycle.ts`](../../web/src/platform/pwa/fidEndpointLifecycle.ts)
- [`web/src/platform/pwa/notificationPayload.ts`](../../web/src/platform/pwa/notificationPayload.ts)
- [`web/src/platform/pwa/pwaEndpointRegistrationDiagnostic.ts`](../../web/src/platform/pwa/pwaEndpointRegistrationDiagnostic.ts)
- [`web/worker/index.js`](../../web/worker/index.js)

</details>

<details>
<summary>W08 · 성능과 방문 기록 (4)</summary>

- [`web/src/platform/performance/clientStartupDiagnostics.ts`](../../web/src/platform/performance/clientStartupDiagnostics.ts)
- [`web/src/platform/performance/clientStartupObservation.ts`](../../web/src/platform/performance/clientStartupObservation.ts)
- [`web/src/platform/performance/webStartupPerformance.ts`](../../web/src/platform/performance/webStartupPerformance.ts)
- [`web/src/platform/usage/memberAccessTelemetry.ts`](../../web/src/platform/usage/memberAccessTelemetry.ts)

</details>

<details>
<summary>W09 · 명령·조회와 인증 회복 (23)</summary>

- [`web/src/composition/webCommandRuntime.ts`](../../web/src/composition/webCommandRuntime.ts)
- [`web/src/composition/webQueryRuntime.ts`](../../web/src/composition/webQueryRuntime.ts)
- [`web/src/lib/firebase.ts`](../../web/src/lib/firebase.ts)
- [`web/src/lib/firebaseApp.ts`](../../web/src/lib/firebaseApp.ts)
- [`web/src/platform/firebase/firebaseEmulatorConfig.ts`](../../web/src/platform/firebase/firebaseEmulatorConfig.ts)
- [`web/src/platform/firebase/firebasePublicConfig.ts`](../../web/src/platform/firebase/firebasePublicConfig.ts)
- [`web/src/platform/functions-api/accessContractTypes.ts`](../../web/src/platform/functions-api/accessContractTypes.ts)
- [`web/src/platform/functions-api/adminAccessClient.ts`](../../web/src/platform/functions-api/adminAccessClient.ts)
- [`web/src/platform/functions-api/adminAccessContract.ts`](../../web/src/platform/functions-api/adminAccessContract.ts)
- [`web/src/platform/functions-api/clientStartupDiagnosticsContract.ts`](../../web/src/platform/functions-api/clientStartupDiagnosticsContract.ts)
- [`web/src/platform/functions-api/commandUpdateRequired.ts`](../../web/src/platform/functions-api/commandUpdateRequired.ts)
- [`web/src/platform/functions-api/fidSafeFirebaseFunctions.ts`](../../web/src/platform/functions-api/fidSafeFirebaseFunctions.ts)
- [`web/src/platform/functions-api/firebaseCallableAdminAccessTransport.ts`](../../web/src/platform/functions-api/firebaseCallableAdminAccessTransport.ts)
- [`web/src/platform/functions-api/firebaseCallableCommandTransport.ts`](../../web/src/platform/functions-api/firebaseCallableCommandTransport.ts)
- [`web/src/platform/functions-api/firebaseCallableQueryTransport.ts`](../../web/src/platform/functions-api/firebaseCallableQueryTransport.ts)
- [`web/src/platform/functions-api/firebaseCallableRecovery.ts`](../../web/src/platform/functions-api/firebaseCallableRecovery.ts)
- [`web/src/platform/functions-api/householdCommandClient.ts`](../../web/src/platform/functions-api/householdCommandClient.ts)
- [`web/src/platform/functions-api/householdCommandContract.ts`](../../web/src/platform/functions-api/householdCommandContract.ts)
- [`web/src/platform/functions-api/householdQueryClient.ts`](../../web/src/platform/functions-api/householdQueryClient.ts)
- [`web/src/platform/functions-api/householdQueryContract.ts`](../../web/src/platform/functions-api/householdQueryContract.ts)
- [`web/src/platform/functions-api/index.ts`](../../web/src/platform/functions-api/index.ts)
- [`web/src/platform/functions-api/portfolioCommandResult.ts`](../../web/src/platform/functions-api/portfolioCommandResult.ts)
- [`web/src/platform/network/operationDeadline.ts`](../../web/src/platform/network/operationDeadline.ts)

</details>

<details>
<summary>W10 · 실시간 읽기와 변경 선반영 (6)</summary>

- [`web/src/composition/resetClientOptimisticProjections.ts`](../../web/src/composition/resetClientOptimisticProjections.ts)
- [`web/src/platform/read-model/firestoreReadModel.ts`](../../web/src/platform/read-model/firestoreReadModel.ts)
- [`web/src/platform/read-model/firestoreServerReadModel.ts`](../../web/src/platform/read-model/firestoreServerReadModel.ts)
- [`web/src/platform/read-model/initialHomeRead.ts`](../../web/src/platform/read-model/initialHomeRead.ts)
- [`web/src/platform/read-model/optimisticEntityProjection.ts`](../../web/src/platform/read-model/optimisticEntityProjection.ts)
- [`web/src/platform/read-model/retiredHomeReadSnapshotCleanup.ts`](../../web/src/platform/read-model/retiredHomeReadSnapshotCleanup.ts)

</details>

<details>
<summary>W11 · 공통 입력·대화상자 (9)</summary>

- [`web/src/platform/interaction/subscribeVisibleResume.ts`](../../web/src/platform/interaction/subscribeVisibleResume.ts)
- [`web/src/components/common/AmountInput.tsx`](../../web/src/components/common/AmountInput.tsx)
- [`web/src/components/common/ConfirmDialog.tsx`](../../web/src/components/common/ConfirmDialog.tsx)
- [`web/src/components/common/FormattedIntegerInput.tsx`](../../web/src/components/common/FormattedIntegerInput.tsx)
- [`web/src/components/common/ModalOverlay.tsx`](../../web/src/components/common/ModalOverlay.tsx)
- [`web/src/components/common/Portal.tsx`](../../web/src/components/common/Portal.tsx)
- [`web/src/contexts/AppDialogContext.tsx`](../../web/src/contexts/AppDialogContext.tsx)
- [`web/src/lib/utils/decimalInput.ts`](../../web/src/lib/utils/decimalInput.ts)
- [`web/src/platform/interaction/longPressGesture.ts`](../../web/src/platform/interaction/longPressGesture.ts)

</details>

<details>
<summary>W12 · 관리자 가구·계정 조회 (5)</summary>

- [`web/src/app/admin/page.tsx`](../../web/src/app/admin/page.tsx)
- [`web/src/components/admin/AdminAccessPanels.tsx`](../../web/src/components/admin/AdminAccessPanels.tsx)
- [`web/src/components/admin/AdminAndroidAppVersions.tsx`](../../web/src/components/admin/AdminAndroidAppVersions.tsx)
- [`web/src/components/admin/AdminHouseholdList.tsx`](../../web/src/components/admin/AdminHouseholdList.tsx)
- [`web/src/components/admin/AdminHouseholdOperations.tsx`](../../web/src/components/admin/AdminHouseholdOperations.tsx)

</details>

<details>
<summary>W13 · 관리자 운영 현황 (4)</summary>

- [`web/src/components/admin/AdminBillingCostPanel.tsx`](../../web/src/components/admin/AdminBillingCostPanel.tsx)
- [`web/src/components/admin/AdminFunctionLatencyPanel.tsx`](../../web/src/components/admin/AdminFunctionLatencyPanel.tsx)
- [`web/src/components/admin/AdminOperationsOverview.tsx`](../../web/src/components/admin/AdminOperationsOverview.tsx)
- [`web/src/components/admin/AdminOperationsPanel.tsx`](../../web/src/components/admin/AdminOperationsPanel.tsx)

</details>

<details>
<summary>W14 · 지출·수입 탭 (8)</summary>

- [`web/src/app/income/page.tsx`](../../web/src/app/income/page.tsx)
- [`web/src/app/page.tsx`](../../web/src/app/page.tsx)
- [`web/src/components/HomeHeader.tsx`](../../web/src/components/HomeHeader.tsx)
- [`web/src/components/home/LedgerPage.tsx`](../../web/src/components/home/LedgerPage.tsx)
- [`web/src/components/home/deferredHomeContent.tsx`](../../web/src/components/home/deferredHomeContent.tsx)
- [`web/src/contexts/LedgerReadModelContext.tsx`](../../web/src/contexts/LedgerReadModelContext.tsx)
- [`web/src/features/ledger/useLedgerHomeReadiness.ts`](../../web/src/features/ledger/useLedgerHomeReadiness.ts)
- [`web/src/features/ledger/useLedgerYearSummary.ts`](../../web/src/features/ledger/useLedgerYearSummary.ts)

</details>

<details>
<summary>W15 · 달력과 일자별 목록 (9)</summary>

- [`web/src/components/Calendar.tsx`](../../web/src/components/Calendar.tsx)
- [`web/src/components/MonthlyTransactionList.tsx`](../../web/src/components/MonthlyTransactionList.tsx)
- [`web/src/components/expense/ExpenseCategoryBadge.tsx`](../../web/src/components/expense/ExpenseCategoryBadge.tsx)
- [`web/src/components/expense/ExpenseDetail.tsx`](../../web/src/components/expense/ExpenseDetail.tsx)
- [`web/src/components/expense/ExpenseItem.tsx`](../../web/src/components/expense/ExpenseItem.tsx)
- [`web/src/features/ledger/domain/ledgerDays.ts`](../../web/src/features/ledger/domain/ledgerDays.ts)
- [`web/src/features/ledger/domain/ledgerTransactionOrder.ts`](../../web/src/features/ledger/domain/ledgerTransactionOrder.ts)
- [`web/src/lib/utils/date.ts`](../../web/src/lib/utils/date.ts)
- [`web/src/lib/utils/ledgerDisplay.ts`](../../web/src/lib/utils/ledgerDisplay.ts)

</details>

<details>
<summary>W16 · 홈 카드와 지역화폐 (6)</summary>

- [`web/src/components/BalanceCards.tsx`](../../web/src/components/BalanceCards.tsx)
- `web/src/components/LocalCurrencyModal.tsx` (당시 경로)
- [`web/src/features/home-preferences/application/homeSummaryConfig.ts`](../../web/src/features/home-preferences/application/homeSummaryConfig.ts)
- [`web/src/features/home-preferences/homePreferences.ts`](../../web/src/features/home-preferences/homePreferences.ts)
- `web/src/lib/balanceService.ts` (당시 경로)
- [`web/src/platform/read-model/homePreferencesReadModel.ts`](../../web/src/platform/read-model/homePreferencesReadModel.ts)

</details>

<details>
<summary>W17 · 카테고리와 예산 (19)</summary>

- [`web/src/components/CategoryBudgetBar.tsx`](../../web/src/components/CategoryBudgetBar.tsx)
- [`web/src/components/CategoryDetailModal.tsx`](../../web/src/components/CategoryDetailModal.tsx)
- [`web/src/components/CategorySummary.tsx`](../../web/src/components/CategorySummary.tsx)
- [`web/src/components/common/CategoryBadge.tsx`](../../web/src/components/common/CategoryBadge.tsx)
- [`web/src/components/common/CategorySelector.tsx`](../../web/src/components/common/CategorySelector.tsx)
- [`web/src/components/common/ColorPicker.tsx`](../../web/src/components/common/ColorPicker.tsx)
- [`web/src/components/settings/CategorySettings.tsx`](../../web/src/components/settings/CategorySettings.tsx)
- [`web/src/components/settings/useCategoryReorder.ts`](../../web/src/components/settings/useCategoryReorder.ts)
- [`web/src/components/stats/CategoryExpenseModal.tsx`](../../web/src/components/stats/CategoryExpenseModal.tsx)
- [`web/src/contexts/CategoryContext.tsx`](../../web/src/contexts/CategoryContext.tsx)
- [`web/src/features/category-budget/application/categoryCatalog.ts`](../../web/src/features/category-budget/application/categoryCatalog.ts)
- [`web/src/features/category-budget/application/categoryCommands.ts`](../../web/src/features/category-budget/application/categoryCommands.ts)
- [`web/src/features/category-budget/categoryColorDistance.ts`](../../web/src/features/category-budget/categoryColorDistance.ts)
- [`web/src/features/category-budget/categoryPalette.ts`](../../web/src/features/category-budget/categoryPalette.ts)
- [`web/src/features/category-budget/monthlyBudget.ts`](../../web/src/features/category-budget/monthlyBudget.ts)
- [`web/src/lib/categoryCompatibility.ts`](../../web/src/lib/categoryCompatibility.ts)
- [`web/src/types/category.ts`](../../web/src/types/category.ts)
- [`web/src/shared/expense-ui/categoryPalette.json`](../../web/src/shared/expense-ui/categoryPalette.json)
- [`web/src/shared/expense-ui/limits.json`](../../web/src/shared/expense-ui/limits.json)

</details>

<details>
<summary>W18 · 지출·수입 작성과 수정 (12)</summary>

- [`web/src/app/expenses/[expenseId]/edit/route.ts`](../../web/src/app/expenses/[expenseId]/edit/route.ts)
- [`web/src/components/expense/AddExpenseModal.tsx`](../../web/src/components/expense/AddExpenseModal.tsx)
- [`web/src/components/expense/ExpenseActionButtons.tsx`](../../web/src/components/expense/ExpenseActionButtons.tsx)
- [`web/src/components/expense/ExpenseDialog.tsx`](../../web/src/components/expense/ExpenseDialog.tsx)
- [`web/src/components/expense/ExpenseEditModal.tsx`](../../web/src/components/expense/ExpenseEditModal.tsx)
- [`web/src/components/expense/ExpenseFormFields.tsx`](../../web/src/components/expense/ExpenseFormFields.tsx)
- [`web/src/components/expense/IncomeSummaryModal.tsx`](../../web/src/components/expense/IncomeSummaryModal.tsx)
- [`web/src/components/expense/hooks/useExpenseEditor.ts`](../../web/src/components/expense/hooks/useExpenseEditor.ts)
- [`web/src/components/expense/index.ts`](../../web/src/components/expense/index.ts)
- [`web/src/features/ledger/useLedgerEditLink.ts`](../../web/src/features/ledger/useLedgerEditLink.ts)
- [`web/src/lib/utils/expenseForm.ts`](../../web/src/lib/utils/expenseForm.ts)
- [`web/src/lib/utils/useExpenseFormState.ts`](../../web/src/lib/utils/useExpenseFormState.ts)

</details>

<details>
<summary>W19 · 거래 분리·병합·태그 (9)</summary>

- [`web/src/components/expense/ExpenseSplitModal.tsx`](../../web/src/components/expense/ExpenseSplitModal.tsx)
- [`web/src/components/expense/ExpenseTagInput.tsx`](../../web/src/components/expense/ExpenseTagInput.tsx)
- [`web/src/components/expense/ExpenseTags.tsx`](../../web/src/components/expense/ExpenseTags.tsx)
- [`web/src/components/expense/MonthlySplitAmountControl.tsx`](../../web/src/components/expense/MonthlySplitAmountControl.tsx)
- [`web/src/components/expense/hooks/useDragAndDrop.ts`](../../web/src/components/expense/hooks/useDragAndDrop.ts)
- [`web/src/lib/utils/expenseTags.ts`](../../web/src/lib/utils/expenseTags.ts)
- [`web/src/lib/utils/monthlySplitActions.ts`](../../web/src/lib/utils/monthlySplitActions.ts)
- [`web/src/lib/utils/splitMonths.ts`](../../web/src/lib/utils/splitMonths.ts)
- [`web/src/lib/utils/useMonthlySplitInput.ts`](../../web/src/lib/utils/useMonthlySplitInput.ts)

</details>

<details>
<summary>W20 · 원장 조회와 동기화 (9)</summary>

- [`web/src/composition/ledgerMutationRuntimePreload.ts`](../../web/src/composition/ledgerMutationRuntimePreload.ts)
- [`web/src/features/ledger/application/ledgerCommands.ts`](../../web/src/features/ledger/application/ledgerCommands.ts)
- [`web/src/features/ledger/application/ledgerExpenseMapping.ts`](../../web/src/features/ledger/application/ledgerExpenseMapping.ts)
- [`web/src/features/ledger/application/ledgerExpenseReads.ts`](../../web/src/features/ledger/application/ledgerExpenseReads.ts)
- [`web/src/features/ledger/application/ledgerOptimisticProjection.ts`](../../web/src/features/ledger/application/ledgerOptimisticProjection.ts)
- [`web/src/features/ledger/application/ledgerReadVisibility.ts`](../../web/src/features/ledger/application/ledgerReadVisibility.ts)
- [`web/src/features/ledger/application/quickEditLedgerFeedback.ts`](../../web/src/features/ledger/application/quickEditLedgerFeedback.ts)
- [`web/src/lib/expenseService.ts`](../../web/src/lib/expenseService.ts)
- [`web/src/types/expense.ts`](../../web/src/types/expense.ts)

</details>

<details>
<summary>W21 · 검색 (5)</summary>

- [`web/src/components/search/SearchContent.tsx`](../../web/src/components/search/SearchContent.tsx)
- [`web/src/components/search/SearchModal.tsx`](../../web/src/components/search/SearchModal.tsx)
- [`web/src/components/search/SearchResultList.tsx`](../../web/src/components/search/SearchResultList.tsx)
- [`web/src/features/ledger/application/ledgerExpenseSearch.ts`](../../web/src/features/ledger/application/ledgerExpenseSearch.ts)
- [`web/src/features/ledger/domain/expenseSearchMatcher.ts`](../../web/src/features/ledger/domain/expenseSearchMatcher.ts)

</details>

<details>
<summary>W22 · 설정과 초대 (8)</summary>

- [`web/src/app/settings/page.tsx`](../../web/src/app/settings/page.tsx)
- [`web/src/components/settings/InvitationSettings.tsx`](../../web/src/components/settings/InvitationSettings.tsx)
- [`web/src/components/settings/QuickEditOverlaySettings.tsx`](../../web/src/components/settings/QuickEditOverlaySettings.tsx)
- [`web/src/components/settings/SettingsEditorDialog.tsx`](../../web/src/components/settings/SettingsEditorDialog.tsx)
- [`web/src/components/settings/SettingsSectionButton.tsx`](../../web/src/components/settings/SettingsSectionButton.tsx)
- [`web/src/components/settings/index.ts`](../../web/src/components/settings/index.ts)
- [`web/src/components/settings/useSettingsMutation.ts`](../../web/src/components/settings/useSettingsMutation.ts)
- [`web/src/components/settings/useSettingsSectionExpansion.ts`](../../web/src/components/settings/useSettingsSectionExpansion.ts)

</details>

<details>
<summary>W23 · 카드와 가맹점 규칙 (10)</summary>

- [`web/src/components/settings/CardSettings.tsx`](../../web/src/components/settings/CardSettings.tsx)
- [`web/src/components/settings/MerchantRuleEditor.tsx`](../../web/src/components/settings/MerchantRuleEditor.tsx)
- [`web/src/components/settings/MerchantRuleSettings.tsx`](../../web/src/components/settings/MerchantRuleSettings.tsx)
- [`web/src/components/settings/PaymentCardFace.tsx`](../../web/src/components/settings/PaymentCardFace.tsx)
- [`web/src/components/settings/useRegisteredCardList.ts`](../../web/src/components/settings/useRegisteredCardList.ts)
- [`web/src/features/payment-configuration/application/paymentConfigurationCommands.ts`](../../web/src/features/payment-configuration/application/paymentConfigurationCommands.ts)
- [`web/src/lib/merchantRuleService.ts`](../../web/src/lib/merchantRuleService.ts)
- [`web/src/lib/registeredCardService.ts`](../../web/src/lib/registeredCardService.ts)
- [`web/src/types/merchant.ts`](../../web/src/types/merchant.ts)
- [`web/src/types/registeredCard.ts`](../../web/src/types/registeredCard.ts)

</details>

<details>
<summary>W24 · 정기지출과 단축어 (9)</summary>

- [`web/src/components/settings/RecurringExpenseEditor.tsx`](../../web/src/components/settings/RecurringExpenseEditor.tsx)
- [`web/src/components/settings/RecurringExpenseSettings.tsx`](../../web/src/components/settings/RecurringExpenseSettings.tsx)
- [`web/src/components/settings/ShortcutAutomationGuide.tsx`](../../web/src/components/settings/ShortcutAutomationGuide.tsx)
- [`web/src/components/settings/ShortcutSettings.tsx`](../../web/src/components/settings/ShortcutSettings.tsx)
- [`web/src/features/payment-capture/application/shortcutCredentials.ts`](../../web/src/features/payment-capture/application/shortcutCredentials.ts)
- [`web/src/features/recurring/application/recurringCommands.ts`](../../web/src/features/recurring/application/recurringCommands.ts)
- [`web/src/lib/recurringExpenseService.ts`](../../web/src/lib/recurringExpenseService.ts)
- [`web/src/types/recurring.ts`](../../web/src/types/recurring.ts)
- [`web/src/features/payment-capture/application/sharedShortcut.json`](../../web/src/features/payment-capture/application/sharedShortcut.json)

</details>

<details>
<summary>W25 · 지출·수입 통계 (7)</summary>

- [`web/src/app/stats/page.tsx`](../../web/src/app/stats/page.tsx)
- [`web/src/components/stats/PeriodSelector.tsx`](../../web/src/components/stats/PeriodSelector.tsx)
- [`web/src/features/reporting/statisticsPeriod.ts`](../../web/src/features/reporting/statisticsPeriod.ts)
- [`web/src/platform/reporting/expenseStatisticsCache.ts`](../../web/src/platform/reporting/expenseStatisticsCache.ts)
- [`web/src/platform/reporting/expenseStatisticsInvalidation.ts`](../../web/src/platform/reporting/expenseStatisticsInvalidation.ts)
- [`web/src/platform/reporting/expenseStatisticsReadModel.ts`](../../web/src/platform/reporting/expenseStatisticsReadModel.ts)
- [`web/src/platform/reporting/readStatisticsPages.ts`](../../web/src/platform/reporting/readStatisticsPages.ts)

</details>

<details>
<summary>W26 · 공통 차트 (5)</summary>

- [`web/src/components/DonutChart.tsx`](../../web/src/components/DonutChart.tsx)
- [`web/src/components/MonthlyTrendChart.tsx`](../../web/src/components/MonthlyTrendChart.tsx)
- [`web/src/components/assets/assetTrendChart.ts`](../../web/src/components/assets/assetTrendChart.ts)
- [`web/src/components/common/trendChart.ts`](../../web/src/components/common/trendChart.ts)
- [`web/src/components/common/useChartMotion.ts`](../../web/src/components/common/useChartMotion.ts)

</details>

<details>
<summary>W27 · 자산 보유 현황과 요약 (10)</summary>

- [`web/src/app/assets/page.tsx`](../../web/src/app/assets/page.tsx)
- [`web/src/components/assets/AssetCard.tsx`](../../web/src/components/assets/AssetCard.tsx)
- [`web/src/components/assets/AssetList.tsx`](../../web/src/components/assets/AssetList.tsx)
- [`web/src/components/assets/AssetSummaryCard.tsx`](../../web/src/components/assets/AssetSummaryCard.tsx)
- [`web/src/components/assets/assetDisplay.ts`](../../web/src/components/assets/assetDisplay.ts)
- [`web/src/components/assets/assetIcons.tsx`](../../web/src/components/assets/assetIcons.tsx)
- [`web/src/lib/assets/assetMath.ts`](../../web/src/lib/assets/assetMath.ts)
- [`web/src/lib/assets/holdingValuation.ts`](../../web/src/lib/assets/holdingValuation.ts)
- [`web/src/lib/assets/memberOptions.ts`](../../web/src/lib/assets/memberOptions.ts)
- [`web/src/types/asset.ts`](../../web/src/types/asset.ts)

</details>

<details>
<summary>W28 · 자산 편집과 명의 (9)</summary>

- [`web/src/components/assets/AssetAddModal.tsx`](../../web/src/components/assets/AssetAddModal.tsx)
- [`web/src/components/assets/AssetEditModal.tsx`](../../web/src/components/assets/AssetEditModal.tsx)
- [`web/src/components/assets/AssetFormFields.tsx`](../../web/src/components/assets/AssetFormFields.tsx)
- [`web/src/components/assets/AssetHistoryModal.tsx`](../../web/src/components/assets/AssetHistoryModal.tsx)
- [`web/src/components/assets/AssetOwnerProfileModal.tsx`](../../web/src/components/assets/AssetOwnerProfileModal.tsx)
- [`web/src/features/access-household/application/assetOwnerProfiles.ts`](../../web/src/features/access-household/application/assetOwnerProfiles.ts)
- [`web/src/features/access-household/domain/assetOwnerProfile.ts`](../../web/src/features/access-household/domain/assetOwnerProfile.ts)
- [`web/src/lib/assets/portfolioEdit.ts`](../../web/src/lib/assets/portfolioEdit.ts)
- [`web/src/platform/read-model/firestoreAssetOwnerProfileReadModel.ts`](../../web/src/platform/read-model/firestoreAssetOwnerProfileReadModel.ts)

</details>

<details>
<summary>W29 · 종목 검색과 목록 저장 (8)</summary>

- [`web/src/components/assets/HoldingSearchForm.tsx`](../../web/src/components/assets/HoldingSearchForm.tsx)
- [`web/src/composition/stockInstrumentCatalogRuntime.ts`](../../web/src/composition/stockInstrumentCatalogRuntime.ts)
- [`web/src/features/portfolio/instrument-catalog/application/localStockInstrumentCatalog.ts`](../../web/src/features/portfolio/instrument-catalog/application/localStockInstrumentCatalog.ts)
- [`web/src/features/portfolio/instrument-catalog/application/stockInstrumentCatalogPorts.ts`](../../web/src/features/portfolio/instrument-catalog/application/stockInstrumentCatalogPorts.ts)
- [`web/src/features/portfolio/instrument-catalog/domain/stockInstrumentCatalog.ts`](../../web/src/features/portfolio/instrument-catalog/domain/stockInstrumentCatalog.ts)
- [`web/src/lib/utils/useInstrumentSearch.ts`](../../web/src/lib/utils/useInstrumentSearch.ts)
- [`web/src/platform/instrument-catalog/firebaseStorageStockInstrumentCatalogRemote.ts`](../../web/src/platform/instrument-catalog/firebaseStorageStockInstrumentCatalogRemote.ts)
- [`web/src/platform/instrument-catalog/indexedDbStockInstrumentCatalogCache.ts`](../../web/src/platform/instrument-catalog/indexedDbStockInstrumentCatalogCache.ts)

</details>

<details>
<summary>W30 · 주식·코인·금 보유량 (9)</summary>

- [`web/src/components/assets/CryptoHoldingList.tsx`](../../web/src/components/assets/CryptoHoldingList.tsx)
- [`web/src/components/assets/HoldingItem.tsx`](../../web/src/components/assets/HoldingItem.tsx)
- [`web/src/components/assets/ManualHoldingForm.tsx`](../../web/src/components/assets/ManualHoldingForm.tsx)
- [`web/src/components/assets/StockHoldingList.tsx`](../../web/src/components/assets/StockHoldingList.tsx)
- [`web/src/lib/assets/holdingMutations.ts`](../../web/src/lib/assets/holdingMutations.ts)
- [`web/src/lib/utils/useCryptoHoldingManager.ts`](../../web/src/lib/utils/useCryptoHoldingManager.ts)
- [`web/src/lib/utils/useGoldHolding.ts`](../../web/src/lib/utils/useGoldHolding.ts)
- [`web/src/lib/utils/useHouseholdHoldingSnapshots.ts`](../../web/src/lib/utils/useHouseholdHoldingSnapshots.ts)
- [`web/src/lib/utils/useStockHoldingManager.ts`](../../web/src/lib/utils/useStockHoldingManager.ts)

</details>

<details>
<summary>W31 · 자산 조회와 시세 갱신 (10)</summary>

- [`web/src/features/portfolio/application/marketRefresh.ts`](../../web/src/features/portfolio/application/marketRefresh.ts)
- [`web/src/features/portfolio/application/portfolioCommands.ts`](../../web/src/features/portfolio/application/portfolioCommands.ts)
- [`web/src/features/portfolio/application/portfolioOptimisticProjection.ts`](../../web/src/features/portfolio/application/portfolioOptimisticProjection.ts)
- [`web/src/features/portfolio/application/portfolioQueries.ts`](../../web/src/features/portfolio/application/portfolioQueries.ts)
- [`web/src/features/portfolio/application/portfolioReadSnapshot.ts`](../../web/src/features/portfolio/application/portfolioReadSnapshot.ts)
- [`web/src/lib/assetService.ts`](../../web/src/lib/assetService.ts)
- [`web/src/lib/assets/portfolioAuthority.ts`](../../web/src/lib/assets/portfolioAuthority.ts)
- [`web/src/lib/assets/portfolioConfirmation.ts`](../../web/src/lib/assets/portfolioConfirmation.ts)
- [`web/src/lib/assets/portfolioDocuments.ts`](../../web/src/lib/assets/portfolioDocuments.ts)
- [`web/src/lib/assets/portfolioSubscriptions.ts`](../../web/src/lib/assets/portfolioSubscriptions.ts)

</details>

<details>
<summary>W32 · 자산 통계와 이력 (7)</summary>

- [`web/src/app/assets/stats/page.tsx`](../../web/src/app/assets/stats/page.tsx)
- [`web/src/components/assets/AssetProfitChart.tsx`](../../web/src/components/assets/AssetProfitChart.tsx)
- [`web/src/features/portfolio/application/dailyAssetChangeSummary.ts`](../../web/src/features/portfolio/application/dailyAssetChangeSummary.ts)
- [`web/src/features/reporting/assetBalanceHistory.ts`](../../web/src/features/reporting/assetBalanceHistory.ts)
- [`web/src/platform/read-model/assetDailyChangeReadModel.ts`](../../web/src/platform/read-model/assetDailyChangeReadModel.ts)
- [`web/src/platform/reporting/assetStatisticsQueryCache.ts`](../../web/src/platform/reporting/assetStatisticsQueryCache.ts)
- [`web/src/platform/reporting/assetStatisticsReadModel.ts`](../../web/src/platform/reporting/assetStatisticsReadModel.ts)

</details>

<details>
<summary>W33 · 배당 (4)</summary>

- [`web/src/app/api/dividend/save/route.ts`](../../web/src/app/api/dividend/save/route.ts)
- [`web/src/components/assets/AssetDividendChart.tsx`](../../web/src/components/assets/AssetDividendChart.tsx)
- [`web/src/platform/reporting/assetDividendReadModel.ts`](../../web/src/platform/reporting/assetDividendReadModel.ts)
- [`web/src/platform/reporting/dividendRecords.ts`](../../web/src/platform/reporting/dividendRecords.ts)

</details>

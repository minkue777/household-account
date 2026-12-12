# 모두의 가계부 개인 설치판

압축을 풀고 **start.html**을 먼저 여세요. 프로젝트 ID를 입력하면 본인 프로젝트의 설정 화면으로 가는 링크가 표시됩니다. 이 안내 페이지는 입력값을 저장하거나 자동 전송하지 않습니다.

## 처음 설치

1. 본인의 PC에 [Node.js 22와 npm](https://nodejs.org/en/download), [Git](https://git-scm.com/downloads), [Google Cloud CLI](https://cloud.google.com/sdk/docs/install)를 설치합니다. Git은 설치 파일 검증에만 사용합니다. 원격 저장소, GitHub, Vercel 계정이 필요 없습니다.
2. 개인 Google 계정으로 [Firebase 콘솔](https://console.firebase.google.com/)에서 조직에 속하지 않는 전용 프로젝트를 새로 만듭니다. 기존 서비스가 있는 프로젝트에는 설치하지 마세요. 웹 앱은 설치 도구에서 만듭니다.
3. [서버 배포에 필요한 Blaze 요금제](https://firebase.google.com/docs/functions/get-started?hl=ko)를 연결합니다. 예약 작업과 저장소 등 사용량에 따라 비용이 발생할 수 있습니다. [예산 알림](https://cloud.google.com/billing/docs/how-to/budgets)을 권장합니다. 알림은 지출 한도를 강제하지 않습니다.
4. [Google 로그인](https://firebase.google.com/docs/auth/web/google-signin?hl=ko)을 사용 설정하고 Authentication의 승인된 도메인에 프로젝트ID.web.app이 있는지 확인합니다. 기본 Firestore 데이터베이스 (default)를 Native 모드로 만들고 기본 Storage 버킷을 만듭니다. 한국에서는 서울 지역을 권장합니다. 두 서비스 모두 프로덕션 모드를 선택합니다.
5. Windows에서는 install.cmd를 실행합니다. macOS 또는 Linux에서는 이 폴더에서 `gcloud auth application-default login` 후 `npm start`를 실행합니다. 계정 선택창에서 프로젝트 소유자를 선택합니다. Google 인증 파일을 설치 폴더에 복사하거나 서비스 계정 키를 내려받을 필요가 없습니다.
6. 프로젝트 이름이나 숫자 번호 대신 **프로젝트 ID**를 입력합니다. 웹 푸시를 원하면 Firebase 프로젝트 설정의 클라우드 메시징에서 웹 푸시 공개 키를 입력합니다. 생략하려면 Enter를 누릅니다. 계정과 새 주소를 확인하고 같은 ID를 다시 입력해야 배포를 시작합니다.
7. 설치가 끝나면 표시된 https://프로젝트ID.web.app 에서 본인 Google 계정으로 로그인한 뒤 **가계부 만들기**를 선택합니다. 아이폰은 Safari에서 이 주소를 열고 홈 화면에 추가합니다. 가족은 가계부 설정의 가구원 초대로 추가합니다.

## 데이터와 권한

- 가계부의 웹, 로그인, 데이터베이스, 파일, 서버, 운영 로그와 알림 채널은 본인의 프로젝트에 만들어집니다. 기존 가계부 내역이나 관리자 권한을 복사하지 않습니다. 처음에는 새 가계부로 시작합니다.
- 설치 도구는 프로젝트 소유자, 조직 소속 여부, 프로젝트에 직접 부여한 권한을 검사합니다. [프로젝트 권한](https://firebase.google.com/docs/projects/iam/overview?hl=ko)과 서비스 계정 키·위임, 결제 계정, 앱의 초대 대상을 직접 관리하세요. 권한 검사는 모든 위임이나 이후 변경을 차단하지 않습니다.
- 프로젝트 권한, 관리용 계정, 로그인 인증 파일, 서명 키, 설치 후 폴더를 다른 사람에게 보내지 마세요. 공유 PC에서 설치하지 마세요. 필요하면 설치 후 `gcloud auth application-default revoke`로 [로컬 인증](https://cloud.google.com/docs/authentication/set-up-adc-local-dev-environment?hl=ko)을 해제하세요.
- 이 방식은 서버와 운영 권한을 분리합니다. 종단간 암호화 기능은 없습니다. 웹 주소 자체는 공개되며 가구 데이터 접근은 로그인과 가구 권한으로 제한됩니다. 시세·환율 등 외부 조회 기능은 해당 제공자에게 조회를 요청합니다. 기존 서비스의 주소나 APK를 사용하면 기존 서버에 접속하므로 주의하세요.

## 업데이트와 문제 해결

- 업데이트는 본인이 검토하고 선택한 새 설치본으로만 진행합니다. 새 폴더에 압축을 풀고 기존 **my-project.json**을 복사한 뒤 같은 ID로 설치합니다. 웹 앱과 비밀 키를 재사용하고 서버, 규칙, 색인, 웹을 갱신합니다. 가계부 데이터 삭제나 자동 이관 작업은 없습니다. 설치 중 서버 단계만 성공할 수도 있으므로 완료 메시지까지 확인합니다.
- 중간에 실패하면 오류를 해결한 후 같은 폴더에서 다시 실행합니다. 로그인 계정이 다르다면 `gcloud auth application-default login`으로 전환합니다. Google에서 API 사용 설정을 요청하면 오류에 나온 API와 프로젝트 ID를 확인하고 해당 프로젝트에만 사용 설정합니다. 이메일 인증 요청은 본인의 Cloud Monitoring에서 처리합니다.
- `npm run check`는 테스트 설정으로 웹과 서버를 빌드하고 배포 대상을 검증합니다. 패키지 다운로드를 위해 인터넷이 필요합니다. Google 로그인과 배포는 실행하지 않습니다.

## 선택 기능

- **Android 자동 등록**은 별도 앱이 필요합니다. 설치 후 출력된 패키지 이름(com.household.account.p 뒤에 본인 프로젝트 번호)을 Firebase에서 Android 앱으로 등록합니다. 본인 서명 키의 SHA-1과 SHA-256, Google 로그인과 [App Check의 Play Integrity](https://firebase.google.com/docs/app-check/android/play-integrity-provider?hl=ko)를 설정합니다. APK 배포 방식과 맞는 무결성 정책을 사용하세요. 본인 프로젝트에서 새로 받은 google-services.json을 setup.mjs 옆에 두고 `npm run android`를 실행합니다. 출력된 android 폴더를 Android Studio에서 열어 본인 키로 서명해 빌드합니다. 서명 키는 안전하게 보관하고 업데이트에도 같은 키를 사용합니다. 이 명령은 서버를 배포하지 않습니다.
- **아이폰 웹 푸시**는 공개 키를 설정한 경우에 사용할 수 있습니다. **아이폰 단축어**는 본인의 addExpenseFromMessage 함수 주소를 사용하는 단축어를 별도로 만든 후 my-project.json의 shortcut에 본인의 iCloud 공유 URL을 넣고 다시 배포합니다. 기존 서비스 단축어를 연결하지 마세요.
- **펀드 기준가 중계**는 초기 설정에서 꺼져 있습니다. 필요한 경우 본인의 중계 서버를 준비하고 Secret Manager에서 FUND_NAV_RELAY의 새 버전에 url과 token을 담은 JSON을 저장한 뒤 다시 배포합니다. 토큰은 설치 설정에 넣지 마세요.

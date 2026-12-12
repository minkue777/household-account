# 모두의 가계부

이 저장소를 복제한 사람의 Google 계정에 개인용 가계부를 설치합니다. 웹, Google 로그인, 데이터베이스, 파일, 서버, 로그를 본인 Firebase 프로젝트에 둡니다. 저장소 관리자를 프로젝트에 초대할 필요가 없습니다.

## 에이전트에게 그대로 보낼 문장

> 루트 README.md의 개인 설치 절차대로 환경을 준비해 주세요. 로컬 검사를 먼저 하고, 제 Firebase 프로젝트에 설치하고 싶습니다. 제가 직접 할 로그인과 콘솔 설정만 안내해 주세요. 배포 전에는 대상 계정과 프로젝트를 보여 주세요.

복제하지 않았다면 다음 두 줄부터 실행합니다. Windows PowerShell과 macOS·Linux 터미널에서 같은 명령을 사용합니다.

```sh
git clone https://github.com/minkue777/household-account.git
cd household-account
```

## 에이전트 실행 절차

저장소 루트에서 시작합니다. 이 문서만으로 진행할 수 있습니다. **환경 준비만 요청받았으면 1단계까지** 실행합니다. 실제 설치·갱신을 요청받았으면 2~4단계까지 진행합니다. Android 앱은 요청이 있을 때만 준비합니다.

이 저장소에는 원래 서비스의 설정도 있습니다. 개인 설치에는 아래 전용 명령만 사용하세요. 루트의 `.firebaserc`, `.env`, Android 설정을 수정하거나 원래 앱을 실행하지 마세요. `firebase use`, 직접 `firebase deploy`, 원본 저장소로의 커밋·푸시, Vercel 연결은 필요 없습니다. 인증 파일, 토큰, 서명 키를 채팅이나 Git에 넣지 마세요.

### 1. 로컬 환경 준비

```sh
git status --short --branch
git rev-parse HEAD
node --version
npm --version
npm --prefix tools/independent run check
```

- [Git](https://git-scm.com/downloads)과 [Node.js 22 이상 및 npm](https://nodejs.org/en/download)이 필요합니다. 없으면 해당 PC의 패키지 관리자로 준비하세요. Windows에서 PowerShell이 npm 스크립트를 차단하면 `npm.cmd`로 실행합니다.
- 추적 중인 파일에 로컬 수정이 있으면 보존하고 깨끗한 복제본에서 진행합니다. 설치 도구는 현재 커밋의 앱 소스를 임시 폴더로 분리합니다. 저장소에 미리 `npm install`을 하거나 ZIP을 만들 필요가 없습니다.
- `check`가 인터넷에서 잠금 파일 기준으로 의존성을 설치하고 가상 프로젝트로 웹, 서버 세 묶음, 보안 정책, 배포 파일을 검사합니다. Google 로그인이나 실제 프로젝트는 필요 없습니다. 종료 코드 0과 **로컬 검증 완료**를 확인하고 커밋과 출력된 독립 작업 폴더를 알려 주세요. 빌드 결과는 그 폴더의 `site/web/out`에 있습니다. 실제 계정으로 사용할 서비스는 4단계에서 생성됩니다.

### 2. 개인 프로젝트 연결

새로 설치할 때만 아래 항목을 준비합니다. 이미 설치한 사람은 **기존 프로젝트 ID**를 사용하세요. 저장소에 들어 있는 프로젝트 ID를 기본값으로 쓰지 마세요.

1. 소유자가 [Firebase 콘솔](https://console.firebase.google.com/)에서 개인 Google 계정으로 조직에 속하지 않은 새 프로젝트를 만듭니다. 다른 사람에게 프로젝트 권한을 주지 않습니다. 웹 앱은 도구가 등록하므로 비워 둡니다.
2. 소유자가 직접 결제 계정을 연결하고 [Blaze 요금제](https://firebase.google.com/docs/functions/get-started?hl=ko)를 선택합니다. 서버·예약 작업·저장소 사용량에 따라 요금이 발생할 수 있습니다. [예산 알림](https://cloud.google.com/billing/docs/how-to/budgets)을 권장합니다.
3. Authentication에서 [Google 로그인](https://firebase.google.com/docs/auth/web/google-signin?hl=ko)을 켜고 지원 이메일을 지정합니다. 승인된 도메인에 `PROJECT_ID.web.app`이 있는지 확인합니다.
4. Firestore Database는 Standard, Native 모드의 `(default)`로 만들고 Storage 기본 버킷을 만듭니다. 두 서비스 모두 프로덕션 모드를 선택합니다. 한국에서는 서울 리전을 권장합니다.
5. [Google Cloud CLI](https://cloud.google.com/sdk/docs/install)를 준비합니다. 소유자가 본인 PC에서 아래 명령으로 [Google 계정 인증](https://cloud.google.com/docs/authentication/set-up-adc-local-dev-environment?hl=ko)을 합니다. 이미 올바른 인증이 있다면 그대로 사용합니다.

```sh
gcloud auth application-default login
```

이후 명령의 `PROJECT_ID`는 소유자가 알려준 **문자열 프로젝트 ID**로 바꿉니다. 표시 이름이나 숫자 프로젝트 번호와 구분하세요. 비밀번호나 서비스 계정 키는 받지 않습니다.

### 3. 대상 확인

```sh
npm --prefix tools/independent run plan -- PROJECT_ID
```

`plan`은 원격 설정을 바꾸지 않습니다. 소유자, 프로젝트 권한, 결제, Firestore, Google 로그인, 승인 도메인, 등록된 앱을 확인합니다. 처음에는 다른 앱이나 최상위 컬렉션이 있으면 중단합니다. 출력된 소유자, 프로젝트 ID, 새 설치 또는 갱신 여부, 전용 주소, 비용 가능성을 사용자에게 알려 주세요.

- 소유자가 다르거나, 타인 권한이 감지되거나, 설치 대상이 다르면 배포하지 마세요. [프로젝트 IAM](https://console.cloud.google.com/iam-admin/iam)과 선택한 계정을 확인합니다. 기존 권한이나 데이터를 자동으로 삭제하지 마세요.
- API가 꺼져 있으면 오류에 표시된 API만 대상 프로젝트에서 사용 설정한 후 다시 확인합니다. 인증이 만료되면 소유자가 2단계의 로그인만 갱신합니다.
- 원래 서비스의 환경 변수, 에뮬레이터, 별도 서비스 계정이 감지되면 깨끗한 터미널에서 다시 실행합니다. 검사 실패를 우회하지 마세요.

### 4. 본인 프로젝트에 설치 또는 갱신

소유자가 실제 배포를 요청한 대상과 3단계 결과가 일치할 때만 실행합니다. 두 곳에 같은 ID를 넣습니다.

```sh
npm --prefix tools/independent run deploy -- PROJECT_ID --confirm PROJECT_ID
```

- 웹 푸시 사용 시 Firebase 프로젝트 설정 → 클라우드 메시징에서 발급한 웹 푸시 **공개 키**를 `--vapid PUBLIC_KEY`로 뒤에 붙입니다. 생략하면 기존 값을 유지하며 최초 설치에서는 웹 푸시가 꺼집니다.
- 도구가 본인 웹 앱, 비밀 키, 알림 채널, 서버, 데이터베이스 규칙·색인과 정적 웹을 설정합니다. 몇 분 걸릴 수 있습니다. Firebase CLI가 추가 선택을 요청할 때를 위해 대화형 터미널에서 실행합니다. 삭제나 강제 배포 옵션을 임의로 적용하지 마세요.
- 종료 코드 0, **설치 완료**, `https://PROJECT_ID.web.app`을 확인합니다. 도구가 서버 기본 응답과 웹 첫 화면·설정·서비스 워커 배포 파일을 확인합니다. 실패 시 어느 단계까지 반영됐는지 확인하고 같은 프로젝트로 재개합니다.
- 소유자가 본인 주소에서 Google 로그인 후 처음에는 **가계부 만들기**를 선택합니다. 아이폰에서는 Safari로 열고 홈 화면에 추가합니다. 가족은 앱 안에서 초대합니다. 실제 로그인과 데이터 저장은 직접 확인한 경우에만 완료로 보고합니다.

## 새 버전 적용

원본 저장소에 새 코드가 올라와도 개인용 서비스는 현재 버전으로 유지됩니다. 사용자가 업데이트를 요청하면 로컬 변경을 확인하고 다음을 실행합니다.

```sh
git status --short --branch
git pull --ff-only
npm --prefix tools/independent run check
npm --prefix tools/independent run plan -- PROJECT_ID
```

3단계에서 **기존 개인 설치 갱신**인지 확인한 뒤 4단계를 실행합니다. 이미 쓰던 서비스인데 새 설치로 표시되면 중단합니다. 개인 설정은 사용자 홈의 `.household-account/PROJECT_ID/my-project.json`에 저장되어 같은 PC에서 재사용됩니다. 이전 ZIP 방식에서 옮길 때는 기존 `my-project.json`을 이 위치로 복사합니다. 새 폴더에 저장소를 복제해도 같은 설정을 사용합니다.

## 선택 사항

- **Android 결제 알림 자동 등록**에는 본인 전용 앱이 필요합니다. 출력된 패키지 이름 `com.household.account.p프로젝트번호`로 Firebase Android 앱을 등록하고 본인 서명 키의 SHA-1·SHA-256, Google 로그인, [App Check와 Play Integrity](https://firebase.google.com/docs/app-check/android/play-integrity-provider?hl=ko)를 설정합니다. 새로 내려받은 `google-services.json`을 위의 개인 설정 폴더에 둡니다. `npm --prefix tools/independent run android -- PROJECT_ID`를 실행하고 출력된 폴더를 Android Studio에서 열어 본인 키로 서명합니다. 이 명령은 서버를 배포하지 않습니다.
- **아이폰 단축어와 펀드 기준가 중계**는 초기 설치에서 꺼져 있습니다. 필요하면 본인 단축어의 iCloud 공유 주소를 개인 설정의 `shortcut`에 넣고, 펀드 중계는 본인의 Secret Manager에서 `FUND_NAV_RELAY`에 본인 서버의 `url`과 `token`을 담은 JSON으로 설정한 후 다시 배포합니다.

이 방식은 계정·프로젝트 단위로 운영 권한을 분리합니다. 종단간 암호화 기능은 없습니다. 프로젝트와 서비스 계정에 부여한 권한, 설치할 코드, 가구원 초대는 소유자가 관리하세요.

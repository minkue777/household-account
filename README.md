# 모두의 가계부

본인 Google 계정에 가계부를 설치합니다. 웹, 로그인, 데이터베이스, 서버와 로그는 본인 Firebase 프로젝트에서 관리합니다. 저장소 관리자에게 권한을 줄 필요가 없습니다.

**에이전트에게 보낼 문장**

> https://github.com/minkue777/household-account 를 복제하고 루트 README.md대로 내 Firebase에 가계부를 설치해 주세요. 직접 로그인하거나 결제 계정을 연결해야 할 때만 알려 주세요.

## 에이전트 실행 순서

아래 명령은 저장소 루트 기준입니다. [Git](https://git-scm.com/downloads)과 [Node.js 22 이상 및 npm](https://nodejs.org/en/download)을 먼저 확인하고 없으면 설치하세요. Windows에서 npm 실행이 차단되면 `npm.cmd`를 사용하세요.

```sh
git clone https://github.com/minkue777/household-account.git
cd household-account
npm --prefix tools/independent start
```

이미 복제했다면 마지막 줄만 실행하세요. 이 명령이 별도 폴더에 의존성을 설치하고 가상 프로젝트로 웹·서버 빌드와 배포 설정을 검증합니다. **환경 준비만 요청받았다면 ‘로컬 검증 완료’와 작업 폴더를 알려 주고 여기서 마칩니다.** 실제 설치를 요청받았고 프로젝트 ID가 있으면 아래 대상 확인부터 바로 진행해도 됩니다. 배포할 때 빌드 검증이 다시 실행됩니다.

### 개인 Firebase에 설치

1. 본인 전용 프로젝트가 없으면 [Firebase 콘솔](https://console.firebase.google.com/)에서 조직에 속하지 않은 새 프로젝트를 준비합니다. 소유자가 직접 [Blaze 요금제](https://firebase.google.com/docs/functions/get-started?hl=ko)를 연결합니다. 사용량에 따라 요금이 발생할 수 있습니다. 웹 앱은 설치 도구가 등록합니다.
2. Authentication에서 [Google 로그인](https://firebase.google.com/docs/auth/web/google-signin?hl=ko)과 지원 이메일을 설정하고 승인 도메인에 `PROJECT_ID.web.app`이 있는지 확인합니다. 기본 Firestore 데이터베이스는 Standard · Native · `(default)`로 만들고 Storage 기본 버킷도 만듭니다. 둘 다 프로덕션 모드를 선택합니다.
3. [Google Cloud CLI](https://cloud.google.com/sdk/docs/install)를 준비합니다. 인증이 필요하면 소유자가 본인 PC에서 `gcloud auth application-default login`을 실행합니다. 인증 파일이나 토큰은 전달받지 않습니다.
4. 아래 `PROJECT_ID`를 소유자가 지정한 문자열 ID로 바꿔 실행합니다. 원래 저장소의 프로젝트 ID를 가져오지 마세요.

```sh
npm --prefix tools/independent start -- PROJECT_ID
```

이 명령은 원격 설정을 변경하지 않습니다. 소유자·프로젝트·신규 설치 또는 갱신 여부를 확인하세요. **실제 배포를 요청받은 대상과 일치하면 출력된 배포 명령을 그대로 실행합니다.** 웹 푸시가 필요하면 명령 끝에 `--vapid 공개키`를 추가합니다. Firebase CLI가 선택을 요청할 수 있으므로 대화형 터미널을 사용하세요.

종료 코드 0과 ‘설치 완료’를 확인하고 전용 주소 `https://PROJECT_ID.web.app`을 전달합니다. 소유자가 Google 로그인 후 처음 한 번만 ‘가계부 만들기’를 누릅니다. 서버 응답과 웹 파일 검증 결과를 실제 로그인 성공과 구분하세요.

### 업데이트와 Android

- **업데이트** 요청 시 로컬 수정이 없는지 확인하고 `git pull --ff-only` 후 위 4단계부터 실행합니다. ‘기존 개인 설치 갱신’이 표시되어야 합니다. 설정은 사용자 홈의 `.household-account/PROJECT_ID/`에서 자동 재사용합니다.
- **Android 자동 등록** 요청 시 출력된 패키지 이름으로 Firebase Android 앱을 등록합니다. 본인 서명 키의 SHA-1·SHA-256, Google 로그인과 [App Check](https://firebase.google.com/docs/app-check/android/play-integrity-provider?hl=ko)를 설정합니다. 새 `google-services.json`을 위 개인 설정 폴더에 저장한 뒤 `npm --prefix tools/independent run android -- PROJECT_ID`를 실행합니다. 출력된 폴더를 Android Studio에서 열어 본인 키로 서명합니다.
- 아이폰은 전용 주소를 Safari 홈 화면에 추가합니다. 아이폰 단축어와 펀드 기준가 중계는 기본적으로 꺼져 있습니다.

### 설치가 멈추면

- 계정·권한·앱이 일치하지 않으면 [프로젝트 권한](https://console.cloud.google.com/iam-admin/iam)과 ID를 확인하세요. 기존 데이터·권한을 삭제하지 마세요. API 사용 설정이 필요하면 해당 프로젝트에서 오류에 나온 API만 설정하고 대상 확인을 다시 실행합니다.
- 저장소의 운영 설정은 그대로 둡니다. 루트에서 직접 Firebase 배포, 기존 APK 사용, 강제 배포, 원본 저장소 푸시는 하지 않습니다. 로컬 수정이 있으면 보존하고 깨끗한 복제본을 사용합니다.
- 개인 프로젝트의 운영 권한은 소유자가 관리합니다. 종단간 암호화 기능은 없습니다.

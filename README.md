# 모두의 가계부

**직접 기능을 추가하고 관리하려면 [내 GitHub 계정에 포크 만들기](https://github.com/minkue777/household-account/fork)부터 시작하세요.** 코드는 내 포크에서 관리하고 웹, 로그인, 데이터베이스, 서버와 로그는 내 Firebase 프로젝트에 둡니다. 원본 저장소 관리자에게 Firebase 권한을 줄 필요가 없습니다.

[공개 저장소의 포크도 공개됩니다](https://docs.github.com/ko/pull-requests/reference/forks). 결제 알림 원문·스크린샷·개인 키·서명 파일은 커밋하지 마세요.

**에이전트에게 보낼 문장**

> https://github.com/minkue777/household-account 를 제 GitHub 계정에 포크하고, 이미 포크가 있으면 그걸 사용해 주세요. 제 포크를 복제하고 루트 README.md의 개인 설치 절차대로 제 Firebase에 배포해 주세요. 제가 직접 해야 하는 로그인이나 결제 계정 연결이 필요하면 알려 주세요. 끝나면 제 포크 주소, 프로젝트 ID, 가계부 접속 주소를 알려 주세요.

설치 후에는 [카드 결제 자동 등록](#카드-결제-자동-등록), [내 기능 개발과 재배포](#내-기능-개발과-재배포), [원본 업데이트 가져오기](#원본-업데이트-가져오기)를 참고하세요.

## 에이전트 실행 순서

[Git](https://git-scm.com/downloads)과 [Node.js 22 이상 및 npm](https://nodejs.org/en/download)을 확인하고 없으면 설치하세요. Windows에서 npm 실행이 차단되면 `npm.cmd`를 사용하세요.

설치만 하려면 `git clone https://github.com/minkue777/household-account.git`으로 원본을 복제하고 `cd household-account`를 실행한 뒤 [설치 준비](#설치-준비)로 건너뛰세요.

### 내 포크 준비

[포크 만들기](https://github.com/minkue777/household-account/fork)에서 본인 계정을 소유자로 선택하세요. 이미 만든 포크가 있으면 그대로 사용하세요. 아래 `YOUR_GITHUB_ID`를 본인 GitHub 아이디로 바꾸세요. 포크 이름을 변경했다면 실제 주소와 폴더 이름을 사용하세요.

**처음 복제할 때**

```sh
git clone https://github.com/YOUR_GITHUB_ID/household-account.git
cd household-account
git remote add upstream https://github.com/minkue777/household-account.git
git remote -v
```

**이미 작업 폴더가 있을 때**

먼저 `git remote -v`로 확인하세요. **`origin`은 내 포크, `upstream`은 원본**입니다. 내 포크만 연결되어 있다면 위의 `git remote add upstream` 한 줄만 실행하세요. 아래 명령은 `origin`이 원본이고 `upstream`이 없을 때만 실행하세요.

```sh
git remote rename origin upstream
git remote add origin https://github.com/YOUR_GITHUB_ID/household-account.git
git fetch origin
git branch --set-upstream-to=origin/main main
git remote -v
```

### 설치 준비

**개인 설치와 배포에는 [tools/independent](tools/independent)를 사용하세요.** 포크 직후의 앱 설정과 배포 지침은 여전히 원본 운영 환경을 가리킵니다. 설치 도구가 별도 폴더에서 본인 프로젝트 설정을 적용하므로 원본 설정을 직접 수정할 필요가 없습니다. 아래 명령은 저장소 루트에서 실행합니다.

```sh
npm --prefix tools/independent start
```

이 명령은 별도 폴더에 의존성을 설치하고 가상 프로젝트로 웹·서버 빌드와 배포 설정을 검증합니다. **환경 준비만 요청받았다면 ‘로컬 검증 완료’와 작업 폴더를 알려 주고 여기서 마칩니다.** 실제 설치를 요청받았고 프로젝트 ID가 있으면 아래 대상 확인부터 진행해도 됩니다.

### 개인 Firebase에 설치

1. [Firebase 콘솔](https://console.firebase.google.com/)에서 조직에 속하지 않고 본인만 소유한 전용 프로젝트를 준비합니다. 첫 설치에는 등록된 앱과 Firestore 컬렉션이 없어야 합니다. 웹 앱은 설치 도구가 만들고 Android 앱은 웹 설치 후 등록합니다. 소유자가 직접 [Blaze 요금제](https://firebase.google.com/docs/functions/get-started?hl=ko)를 연결합니다. 사용량에 따라 요금이 발생할 수 있습니다.
2. Authentication에서 [Google 로그인](https://firebase.google.com/docs/auth/web/google-signin?hl=ko)과 지원 이메일을 설정하고 승인 도메인에 `PROJECT_ID.web.app`이 있는지 확인합니다. 기본 Firestore 데이터베이스는 Standard · Native · `(default)`로 만들고 Storage 기본 버킷도 만듭니다. 둘 다 프로덕션 모드를 선택합니다.
3. [Google Cloud CLI](https://cloud.google.com/sdk/docs/install)를 준비합니다. 인증이 필요하면 소유자가 본인 PC에서 `gcloud auth application-default login`을 실행합니다. 인증 파일이나 토큰은 전달받지 않습니다.
4. 다음 단계부터 `PROJECT_ID`에는 Firebase 프로젝트 설정에 표시되는 **내 프로젝트 ID**를 사용합니다. 프로젝트 이름이나 숫자로 된 프로젝트 번호와 구분하세요.

### 배포 대상 확인과 설치

```sh
npm --prefix tools/independent start -- PROJECT_ID
```

이 명령은 원격 설정을 변경하지 않습니다. 소유자, 접속 주소, `새 개인 설치` 또는 `기존 개인 설치 갱신` 표시를 확인하세요. 배포 요청과 대상이 일치하면 출력된 명령을 대화형 터미널에서 실행하세요. 웹 푸시가 필요하면 명령 끝에 `--vapid 공개키`를 추가합니다.

```sh
npm --prefix tools/independent run deploy -- PROJECT_ID --confirm PROJECT_ID
```

종료 코드 0과 ‘설치 완료’를 확인하고 전용 주소 `https://PROJECT_ID.web.app`을 전달합니다. 소유자가 Google 로그인 후 처음 한 번만 ‘가계부 만들기’를 누릅니다. 아이폰은 이 주소를 Safari에서 열어 홈 화면에 추가하세요. 서버 응답과 웹 파일 검증 결과를 실제 로그인 성공과 구분하세요.

사용자 홈의 `.household-account/PROJECT_ID/`에 개인 설정이 저장됩니다. 같은 PC에서 재배포할 때 자동으로 재사용합니다. 이 폴더와 Android 서명 키는 저장소 밖에 백업하세요. 펀드 기준가 중계는 기본적으로 꺼져 있습니다.

## 내 기능 개발과 재배포

> 제 포크에 [원하는 기능]을 추가해 주세요. 관련 테스트를 작성하고 검증한 뒤 제 포크에만 커밋을 올려 주세요. README의 개인 배포 절차로 기존 Firebase 프로젝트를 갱신하고 반영된 커밋과 접속 주소를 알려 주세요.

1. **내 포크를 복제한 폴더에서 개발하세요.** 설치 도구가 출력하는 임시 폴더는 실행할 때마다 새로 생성됩니다. 작업 전 `git remote -v`와 `git status`를 확인하세요. 로컬 변경이 없으면 `git switch main`, `git pull --ff-only origin main` 순으로 내 포크의 최신 코드를 받습니다.
2. **변경한 기능을 테스트하고 새 파일까지 커밋하세요.** 설치 도구는 현재 로컬 커밋(`HEAD`)에서 [배포 대상 파일](tools/independent/source.mjs)을 가져옵니다. 추적 중인 파일에 미커밋 변경이 있으면 중단되고, 커밋하지 않은 새 파일은 빠집니다. 새 경로나 확장자를 추가했다면 배포 대상에 포함되는지도 확인하세요.
3. **로컬 검증 후 내 포크에 저장하세요.** 배포할 커밋이 `main`에 있는 상태에서 아래 명령을 순서대로 실행합니다. 검증에 실패하면 원인을 수정하고 다시 커밋하세요.

   ```sh
   npm --prefix tools/independent start
   git push origin main
   ```

4. **개인 Firebase를 갱신하세요.** 포크에 푸시해도 가계부는 자동으로 바뀌지 않습니다. [배포 대상 확인과 설치](#배포-대상-확인과-설치)를 같은 프로젝트 ID로 반복하세요. `기존 개인 설치 갱신`을 확인하고 배포한 뒤 전용 주소에서 변경한 기능을 확인합니다. Android 코드도 바뀌었다면 [개인 APK](#android-앱-설치와-갱신)를 다시 빌드하세요.

### 원본 업데이트 가져오기

원본 변경은 원하는 시점에 [내 포크로 병합](https://docs.github.com/ko/pull-requests/how-tos/work-with-forks/syncing-a-fork)할 수 있습니다. 먼저 내 변경을 커밋하고 `main`에서 내 포크를 최신 상태로 맞춘 뒤 원본의 변경 목록을 확인하세요.

```sh
git fetch upstream
git log --oneline HEAD..upstream/main
git diff --stat HEAD...upstream/main
```

변경을 검토한 뒤 `git merge upstream/main`을 실행합니다. 충돌이 나면 내 기능과 파서를 보존해 해결하고 관련 테스트를 다시 실행하세요. [내 기능 개발과 재배포](#내-기능-개발과-재배포)의 검증·푸시·배포 순서로 마무리합니다.

## 카드 결제 자동 등록

Android에서는 [본인 프로젝트용 앱](#android-앱-설치와-갱신)을 설치하고 로그인하세요. 카드사 앱에서 결제 알림을 켜고 가계부 앱의 **알림 접근 권한**과 **다른 앱 위에 표시**를 허용하세요. 아이폰은 [단축어 연결](#아이폰-단축어-연결)을 먼저 확인하세요.

**이미 지원되는 알림이면 바로 카드를 등록하세요.** 처음 쓰는 카드라 지원 여부를 모르거나 결제해도 지출이 안 뜨면 아래 순서로 진행하세요.

1. **결제 알림을 펼쳐 캡처하세요.** 알림을 보낸 앱 이름, 제목, 본문 전체와 줄바꿈이 보이게 해 주세요. 이름·전체 카드번호·잔액·인증번호와 다른 알림은 가리세요. 카드 식별에 필요한 끝 4자리만 남기면 됩니다.
2. **스크린샷과 아래 문장을 에이전트에게 보내세요.** 파서는 알림에서 가맹점과 금액 등을 읽어 내는 코드입니다.

   > 이 결제 알림을 가계부에 자동 등록하고 싶어요. 현재 파서가 카드, 가맹점, 금액, 결제 시각을 제대로 읽는지 확인해 주세요. 지원하지 않는 형식이면 스크린샷에 맞춰 파서를 추가하고 테스트한 뒤 제 Firebase에 배포해 주세요. 앱 업데이트가 필요하면 함께 준비하고, 설정에서 어떤 카드를 선택해야 하는지 알려 주세요.

3. **카드를 등록하세요.** 알림을 받는 휴대폰에서 로그인한 본인 계정으로 **설정 → 카드 등록 → 신용/체크카드·지역화폐·간편결제 중 해당 탭 → 카드 등록**을 누르세요. 안내받은 카드사나 결제 수단을 선택하고 **저장**하세요. 카드번호 끝 4자리는 선택 사항입니다. 이미 같은 카드를 등록했다면 다시 추가할 필요가 없습니다.
4. **다음 결제부터 확인하세요.** 파서 적용과 카드 등록이 끝난 뒤 새로 도착한 결제 알림부터 지출 목록에 가맹점과 금액이 맞게 뜨는지 확인하세요. 스크린샷에 담긴 과거 결제는 자동으로 소급 등록되지 않습니다.

**에이전트 작업 시** 알림 앱과 본문 형식을 각각 확인하세요. 새로운 앱이면 Android와 서버의 허용 목록을 함께 확인하고, Android 코드가 바뀌면 전용 APK도 다시 빌드해 설치를 안내하세요. 테스트에는 개인정보를 가상 값으로 바꾼 예시만 사용하세요. 수정한 코드는 [내 포크에서 검증하고 재배포](#내-기능-개발과-재배포)하세요. 원본 저장소에 푸시하거나 스크린샷을 커밋하지 마세요.

### 아이폰 단축어 연결

개인 Firebase에 설치해도 같은 [가계부 결제 자동등록](https://www.icloud.com/shortcuts/c3022bb4b7574c3483946f3c5a144732) 단축어를 씁니다. 가계부에서 복사한 연결 정보를 한 번 붙여 넣으면 서버 주소와 인증 헤더가 자동으로 설정됩니다. **연결 정보와 설치를 마친 개인 단축어는 공유하지 마세요.**

1. iOS 27 아이폰에서 본인 카드를 등록하고 가계부 **설정 → iPhone 결제 자동 등록 → 공용 단축어 → 키 발급 및 설치**를 누르세요. 단축어 설치 질문에 복사된 한 줄을 그대로 한 번 붙여 넣으세요. 설치 화면이 안 뜨면 **연결 정보 복사 → 설치 화면 열기**를 누르세요.
2. 가계부로 돌아와 **카드사 앱 알림 연결 · iOS 27 → 지출 없이 연결 확인**을 누르세요. 본인 프로젝트의 서버 연결을 허용하고 돌아오면 인증 결과를 확인할 수 있습니다.
3. 단축어에서 ‘알림’과 ‘메시지’를 확인하세요. 공유본에는 카드 앱 10개와 토스·네이버페이·카카오페이가 들어 있습니다. 아이폰에서 선택이 빠진 앱이 있으면 추가하세요. 문자는 기본값인 **‘원’ 포함**을 그대로 쓰면 됩니다. 같은 결제를 보내는 이전 자동화는 끄고 사용할 항목을 ‘즉시 실행’으로 켜세요.
4. 다음 결제 후 설정에서 마지막 앱 알림 수신 시각과 처리 결과를 확인하세요. 현재 KB Pay·삼성카드·NH Pay·롯데카드의 일부 승인·취소 형식을 지원합니다. 미지원 형식은 위의 가린 캡처로 파서 추가를 요청하세요. 이전 결제는 소급 등록되지 않습니다.

단축어는 인증번호·비밀번호 등 일부 문구를 걸러내지만 광고 알림이나 ‘원’이 포함된 개인 문자도 본인 서버로 보낼 수 있습니다. 서버는 앱 알림 원문을 저장하지 않습니다. 인증 후 파서가 처리한 문자는 등록에 실패해도 본인 Firebase에 진단용으로 원문을 저장합니다.

이미 **가계부 문자등록**을 쓰는 분은 **기존 단축어**를 선택해 연결을 확인하세요. 계속 사용하려면 재발급할 필요가 없습니다. 재발급하면 이전 키는 즉시 만료됩니다. 설치 방식별 차이는 [단축어 서버 설정](docs/requirements/contexts/payment-capture/modules/shortcut-ingestion/runtime-configuration.md)을 참고하세요.

### Android 알림이 처리되지 않을 때

기본 앱은 지원하는 출처의 결제 후보를 서버에서 분석합니다. 결제·취소·잔액·도시가스 청구를 읽으면 카드 등록 여부와 관계없이 본인 Firebase의 `notification_debug_logs`에 원문을 저장합니다. 파싱에 실패하거나 인증번호 등 민감한 내용이 감지되면 저장하지 않습니다. 전송 장애나 로그아웃으로 기록이 누락될 수도 있습니다.

1. 에이전트에게 **내 개인 프로젝트용 Android 폴더에서 알림 진단 빌드를 만들어 주세요**라고 요청하세요. 해당 폴더에서 `./gradlew :app:assembleDebug -PnotificationDiagnostics=true`를 실행합니다. Windows에서는 `.\gradlew.bat :app:assembleDebug -PnotificationDiagnostics=true`를 사용하세요. 서버 응답을 확인하려면 해당 서명으로 로그인과 App Check가 동작해야 합니다. 기존 앱과 서명이 다르면 덮어쓰지 말고 테스트 기기를 사용하세요.
2. 앱에서 **알림 진단 → 진단 시작**을 누른 뒤 새 알림을 받으세요. **알림 진단 중 → 보기 / 종료**에서 안드로이드가 전달한 모든 앱의 패키지명, 시각, 처리 결과와 숫자·상호 등을 가린 결제 형식을 확인할 수 있습니다. 화면에는 최근 100건이 표시됩니다. 서버 응답은 결제 처리 후 약 5초 이상 걸릴 수 있습니다.
3. **등록된 파서 없음**이면 앱 패키지명과 가린 스크린샷을, **저장 제외**이면 표시된 사유 코드도 에이전트에게 보내세요. **파싱 성공**인데 지출이 없다면 카드 등록과 가구 연결을 먼저 확인하세요.

진단 기록은 기기 메모리의 임시 DB에만 남습니다. **종료하고 삭제**를 누르거나 10분이 지나거나 앱 프로세스가 종료되면 사라집니다. 진단 중에도 정상 결제 처리는 계속됩니다. 일반 배포용 APK에서는 이 기능이 꺼져 있습니다.

### Android 앱 설치와 갱신

1. 웹 설치를 마치면 출력되는 패키지 이름으로 Firebase Android 앱을 등록합니다. 본인 서명 키의 SHA-1·SHA-256, Google 로그인과 [App Check](https://firebase.google.com/docs/app-check/android/play-integrity-provider?hl=ko)를 설정합니다.
2. `google-services.json`을 사용자 홈의 `.household-account/PROJECT_ID/`에 저장합니다.
3. 최초 빌드와 업데이트 때마다 복제한 저장소 루트에서 `npm --prefix tools/independent run android -- PROJECT_ID`를 실행합니다. 출력된 Android 폴더를 Android Studio에서 열어 본인 키로 서명합니다. 업데이트에는 처음 사용한 서명 키를 계속 사용하세요.

## 설치가 멈추면

- 계정·권한·앱이 일치하지 않으면 [프로젝트 권한](https://console.cloud.google.com/iam-admin/iam)과 ID를 확인하세요. 기존 데이터·권한을 삭제하지 마세요. API 사용 설정이 필요하면 해당 프로젝트에서 오류에 나온 API만 설정하고 대상 확인을 다시 실행합니다.
- 저장소의 운영 설정은 그대로 둡니다. 루트에서 직접 Firebase 배포, 기존 APK 사용, 강제 배포, 원본 저장소 푸시는 하지 않습니다. 로컬 수정이 있으면 보존하고 깨끗한 복제본을 사용합니다.
- 개인 프로젝트의 운영 권한은 소유자가 관리합니다. 종단간 암호화 기능은 없습니다.

# 모두의 가계부 설치

[개인 Firebase 설치](#설치-시작) · [Vercel 자동 배포](#vercel-자동-배포) · [아이폰 단축어](README.md#아이폰-단축어-연결) · [Android 앱](#android-앱-설치와-갱신) · [재배포](#내-프로젝트-설정) · [앱 사용법](README.md)

**이미 가계부 주소가 있으면** [카드 결제 자동 등록](#카드-결제-자동-등록)부터 진행하세요. 새 Firebase 프로젝트는 필요 없습니다.

## 설치 시작

**에이전트**는 설치·검증·배포를 맡습니다. **소유자**는 Google 로그인, 결제 계정 연결, 기기 권한 설정을 맡습니다.

1. Git, Node.js 22 이상, npm을 확인합니다. 기능을 수정할 경우 [개인 포크](https://github.com/minkue777/household-account/fork)를 복제하고 `origin`이 본인 포크인지 확인합니다. 설치만 할 경우 원본을 복제해도 됩니다.
2. 복제한 저장소 루트에서 실행합니다. 추적 파일에 미커밋 변경이 있으면 보존하고 깨끗한 복제본을 사용합니다.

```sh
git remote -v
git status --short
npm --prefix tools/independent start
```

[설치 도구](tools/independent/setup.mjs)는 현재 커밋으로 별도 폴더에서 웹과 서버를 빌드합니다. **환경 준비만 요청받았다면 `로컬 검증 완료`에서 마칩니다.**

## 개인 Firebase에 설치

### 소유자가 준비할 항목

[Firebase 콘솔](https://console.firebase.google.com/)에서 조직에 속하지 않고 본인만 관리하는 전용 프로젝트를 준비합니다. 처음 설치할 때는 **앱과 컬렉션을 미리 만들지 마세요.** 웹 앱은 설치 도구가 등록합니다.

1. **프로젝트 설정 → 일반**에서 프로젝트 ID를 확인합니다. 아래 명령과 주소의 `PROJECT_ID`를 이 값으로 바꿉니다.
2. **사용량 및 결제**에서 [Blaze 요금제](https://firebase.google.com/docs/projects/billing/firebase-pricing-plans?hl=ko)에 결제 계정을 연결합니다. 사용량에 따라 과금됩니다. [예산 알림](https://firebase.google.com/docs/projects/billing/avoid-surprise-bills?hl=ko)을 설정해도 과금은 계속됩니다.
3. **Authentication**에서 Google 로그인을 켜고 지원 이메일을 저장합니다. 설정 → 승인된 도메인에 `PROJECT_ID.web.app`이 없으면 추가합니다.
4. **Firestore Database**에서 Standard · Native · `(default)` 데이터베이스를 만듭니다.
5. **Storage**에서 기본 버킷을 만듭니다. 설치 도구가 확인하지 않으므로 콘솔에서 생성 여부를 확인합니다.

두 저장소 모두 **프로덕션 모드**로 시작합니다. 국내 사용자는 서울(`asia-northeast3`)을 권장합니다. 보안 규칙은 배포할 때 자동으로 적용됩니다.

### 배포 대상 확인과 설치

[Google Cloud CLI](https://cloud.google.com/sdk/docs/install)에서 소유자 계정으로 인증한 뒤 대상을 조회합니다.

```sh
gcloud auth application-default login
npm --prefix tools/independent start -- PROJECT_ID
```

출력된 소유자 이메일, 전용 주소(`https://PROJECT_ID.web.app`), 설치 유형(신규 또는 갱신)을 대조합니다. 일치하지 않으면 중단하고 기존 앱과 데이터를 보존합니다.

**배포 요청이 있고 대상이 맞을 때만** 실행합니다. 웹 푸시를 쓰려면 명령 끝에 `--vapid 공개키`를 붙입니다. 공개키는 프로젝트 설정 → Cloud Messaging → 웹 푸시 인증서에서 확인합니다.

```sh
npm --prefix tools/independent run deploy -- PROJECT_ID --confirm PROJECT_ID
```

### 설치 확인

- **에이전트**는 종료 코드 0과 `설치 완료`를 확인하고 배포한 커밋과 전용 주소를 전달합니다. 콘솔에서 게시된 [Firestore 규칙](firestore.rules)·[Storage 규칙](storage.rules)과 [색인](firestore.indexes.json) 상태를 확인합니다.
- **소유자**는 전용 주소에서 Google로 로그인합니다. **새 가계부 만들기**를 눌러 가계부 이름과 내 이름을 입력하고, 새로고침 후 같은 가계부가 열리는지 확인합니다. [초대받은 경우](README.md#초대-코드로-참여)에는 코드를 입력합니다.

<p align="center">
  <img src="docs/guide/welcome.png" width="310" alt="첫 로그인 후 새 가계부 만들기와 초대 코드 입력하기 선택 화면">
  <img src="docs/guide/create.png" width="310" alt="가계부 이름과 내 이름을 입력하고 가계부 만들기를 누르는 화면">
</p>

## Vercel 자동 배포

**선택 사항입니다.** [개인 Firebase 설치](#개인-firebase에-설치) 후 개인 포크의 웹 변경을 자동 배포할 때 사용합니다. 기본 주소 `PROJECT_ID.web.app`과 Vercel 주소는 같은 Firebase에 연결됩니다.

설치한 저장소 루트에서 아래 명령으로 `config/project.local.json`의 공개 웹 설정만 한 줄로 추출합니다. 설정 파일 전체나 서비스 계정 키는 올리지 않습니다.

```sh
node -e "const {web,vapidPublicKey}=require('./web/scripts/project-config.cjs').webProject({}); console.log(JSON.stringify({projectId:web.projectId,web,vapidPublicKey}))"
```

1. [Vercel 새 프로젝트](https://vercel.com/new)에서 GitHub를 연결하고 **본인 포크**를 선택해 **Import**합니다.
2. [빌드 설정](https://vercel.com/docs/builds/configure-a-build)에서 **Root Directory**를 `web`, **Framework Preset**을 `Next.js`, **Build Command**를 `npm run build`로 지정합니다.
3. [Environment Variables](https://vercel.com/docs/environment-variables)에 `HOUSEHOLD_WEB_CONFIG`를 추가합니다. 값에 출력된 JSON 한 줄을 붙여넣고 **Production**에 적용한 뒤 **Deploy**를 누릅니다. 이 변수는 로컬 설치 터미널에 설정하지 않습니다.
4. Firebase 콘솔의 **Authentication → 설정 → 승인된 도메인**에 고정 운영 도메인(예시 `my-ledger.vercel.app`)을 추가합니다. 기존 `web.app` 주소와 `authDomain`은 유지합니다.
5. Vercel 운영 주소에서 같은 Google 계정으로 로그인해 기존 가계부가 열리는지 확인합니다. [Settings → Environments → Production](https://vercel.com/docs/git#production-branch)에서 배포 브랜치가 `main`인지 확인합니다.

이후 `main`에 웹 변경을 푸시하면 **Vercel 주소만 자동 갱신**됩니다. 문서만 바뀌면 빌드를 건너뛸 수 있습니다. 환경변수를 바꾸면 **Redeploy**로 반영합니다. 기존 Android 앱이 쓰는 Firebase Hosting과 서버·보안 규칙·색인은 [별도로 재배포](#내-프로젝트-설정)합니다.

## 카드 결제 자동 등록

결제할 사람의 계정으로 로그인한 뒤 [첫 화면](README.md#첫-화면)의 **설정 → 카드 등록**에서 카드사와 끝 4자리를 저장합니다. 카드사 앱의 결제 알림도 켭니다.

<p align="center">
  <img src="docs/guide/menu.png" width="305" alt="첫 화면 오른쪽 위의 설정 버튼 위치">
  <img src="docs/guide/card.png" width="305" alt="국민카드를 선택하고 끝 4자리 1234를 입력한 예시">
</p>

아이폰은 [단축어 등록과 연결 확인](README.md#아이폰-단축어-연결)을 참고하세요.

### Android 앱 설치와 갱신

1. 웹 설치 후 출력된 패키지명으로 Firebase에 Android 앱을 등록합니다. 서명 키의 SHA-1·SHA-256, Google 로그인과 [App Check](https://firebase.google.com/docs/app-check/android/play-integrity-provider?hl=ko)를 설정합니다.
2. Firebase에서 받은 파일을 `config/google-services.json`에 저장하고 아래 명령을 실행합니다.

```sh
npm --prefix tools/independent run android -- PROJECT_ID
```

출력된 폴더를 Android Studio에서 열어 본인 키로 APK에 서명합니다. 설치 후 **알림 접근 권한 설정 → 다른 앱 위에 표시 권한 설정 → 권한 확인**을 진행합니다.

<p align="center">
  <img src="docs/guide/android-permissions.png" width="260" alt="Android에서 결제 알림 감지와 빠른 편집에 필요한 두 권한을 설정하는 화면">
</p>

<details>
<summary>Android 앱 갱신과 자동 업데이트</summary>

- 기존 패키지명과 서명 키를 유지하고 `versionCode`와 `versionName`을 올립니다.
- 자동 업데이트를 사용하려면 포크의 `android/`에서 빌드합니다. `android/local.properties`에 본인의 공개 저장소를 `householdUpdateRepository=OWNER/REPO`로 지정합니다.
- 테스트 APK는 **GitHub Release 초안**으로만 전달합니다. 앱이 `releases/latest`를 확인해 업데이트를 강제하므로, Android 배포를 명시적으로 요청받은 경우에만 검증한 초안을 최신 버전으로 공개합니다. 태그는 `vX.Y.Z`, 파일명은 `household-account-vX.Y.Z.apk`입니다.

</details>

### 알림이 등록되지 않을 때

- 본인 카드와 알림 권한을 확인합니다.
- 미지원 형식은 개인정보를 가린 알림 화면을 바탕으로 파서를 수정합니다. 가맹점·금액·시각을 테스트하고 [재배포](#내-프로젝트-설정)합니다.
- **새 결제**가 지출에 한 번만 등록되는지 확인합니다. 과거 알림은 소급 등록되지 않습니다.

## 내 프로젝트 설정

- `config/project.local.json`은 웹 배포 때 생성됩니다.
- `config/google-services.json`은 Android 앱을 만들 때만 필요합니다.
- `~/.household-account/PROJECT_ID/my-project.json`은 설치 기록입니다.

설정 파일과 서명 키를 저장소 밖에 백업합니다. 개인 키, 연결 정보, 실제 결제 알림은 커밋하지 않습니다.

**재배포**할 때는 변경 사항을 테스트하고 개인 포크에 커밋·푸시합니다. 푸시만으로 개인 Firebase는 갱신되지 않습니다. 같은 프로젝트 ID로 [대상 확인과 설치](#배포-대상-확인과-설치)를 반복합니다.

# 모두의 가계부

**직접 기능을 추가하고 관리하려면 [내 GitHub 계정에 포크 만들기](https://github.com/minkue777/household-account/fork)부터 시작하세요.** 코드는 내 포크에서 관리하고 웹, 로그인, 데이터베이스, 서버와 로그는 내 Firebase 프로젝트에 둡니다. 원본 저장소 관리자에게 Firebase 권한을 줄 필요가 없습니다.

> **실제로 설치하려면 가계부용 Firebase 프로젝트에 [Blaze 요금제](#blaze-요금제와-예산-알림)가 필요합니다.** 평소 쓰는 Google 계정으로 시작할 수 있습니다. 프로젝트에 결제 계정을 연결하면 사용량에 따라 비용이 발생합니다. [내 PC에서 빌드만 확인](#설치-준비)할 때는 Firebase 가입이나 결제 정보가 필요 없습니다.

[공개 저장소의 포크도 공개됩니다](https://docs.github.com/ko/pull-requests/reference/forks). 결제 알림 원문·스크린샷·개인 키·서명 파일은 커밋하지 마세요.

**에이전트에게 보낼 문장**

> https://github.com/minkue777/household-account 를 제 GitHub 계정에 포크하고, 이미 포크가 있으면 그걸 사용해 주세요. 제 포크를 복제하고 루트 README.md에 따라 먼저 로컬 검증을 해 주세요. Blaze 결제 연결과 예산 알림, Firebase 콘솔 설정, 로그인을 제가 직접 할 수 있게 순서대로 안내해 주세요. 제 프로젝트 ID와 소유자를 확인한 뒤 개인 설치 도구로 배포해 주세요. 끝나면 제 포크 주소, 가계부 접속 주소, 설정 파일 위치와 보안 규칙 확인 방법을 알려 주세요.

처음 설치한다면 [소유자가 준비할 항목](#소유자가-처음-한-번-할-일)과 [배포 후 보안 규칙 확인](#배포-후-보안-규칙-확인)을 참고하세요. 이미 테스트 모드를 선택했다면 [설정이 예상과 다를 때](#설정이-예상과-다를-때)를 확인하세요.

설치 후에는 [내 프로젝트 설정](#내-프로젝트-설정), [카드 결제 자동 등록](#카드-결제-자동-등록), [내 기능 개발과 재배포](#내-기능-개발과-재배포), [원본 업데이트 가져오기](#원본-업데이트-가져오기)를 참고하세요.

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

**개인 설치와 배포에는 [tools/independent](tools/independent)를 사용하세요.** 새로 복제하면 `config/`에는 [예시 파일](config/project.example.json)만 있습니다. 그대로 두세요. 실제 배포 때 도구가 내 프로젝트 설정을 가져옵니다. 소스에서 프로젝트 ID를 찾아 바꾸거나 원본 개발자의 설정 파일을 복사할 필요가 없습니다. 아래 명령은 저장소 루트에서 실행합니다.

```sh
npm --prefix tools/independent start
```

이 명령은 별도 폴더에 의존성을 설치하고 가상 프로젝트로 웹·서버 빌드와 배포 설정을 검증합니다. **환경 준비만 요청받았다면 ‘로컬 검증 완료’와 작업 폴더를 알려 주고 여기서 마칩니다.** 실제 설치를 요청받았고 프로젝트 ID가 있으면 아래 대상 확인부터 진행해도 됩니다.

### 개인 Firebase에 설치

**처음에는 Firestore와 Storage를 각각 만들고 두 곳 모두 ‘프로덕션 모드로 시작’을 선택하세요.** 규칙 편집기에 코드를 붙여 넣을 필요가 없습니다. 설치 도구가 [실제 배포](#배포-대상-확인과-설치) 때 내 프로젝트에 가계부용 규칙을 게시합니다. 이미 설치했다면 새로 만들지 말고 [같은 프로젝트를 갱신](#내-기능-개발과-재배포)하세요.

| 단계 | 누가 하나요? | 완료 기준 |
| --- | --- | --- |
| 프로젝트 준비 | 소유자 | 가계부 프로젝트에 Blaze 적용, Google 로그인과 승인 도메인 설정 |
| 데이터 저장소 준비 | 소유자 | 빈 Firestore `(default)`와 Storage 기본 버킷을 생성하고 초기 접근 제한 확인 |
| 대상 확인 | 에이전트 | 소유자·접속 주소·신규 설치 또는 갱신 여부 확인. 이 단계에서는 규칙이 바뀌지 않음 |
| 실제 설치 | 에이전트 | 웹 앱 등록, Firestore 규칙·색인과 Storage 규칙 적용, 서버와 웹 배포 |
| 첫 사용 | 소유자 | [게시된 규칙 확인](#배포-후-보안-규칙-확인) 후 전용 주소에서 로그인하고 가계부 생성 |

#### 프로덕션 모드란

Firebase가 **가계부를 배포하기 전까지 사용할 첫 보안 규칙**을 정하는 선택입니다. 보안 규칙은 앱에서 어떤 데이터를 읽거나 바꿀 수 있는지 정합니다. 이 선택은 결제 요금제나 앱 공개 여부와 별개입니다. 나중에 규칙을 게시하면 새 규칙이 적용되므로 모드를 바꾸려고 데이터베이스를 다시 만들 필요가 없습니다.

| 선택 | Firestore · 지출과 자산 등을 저장하는 데이터베이스 | Storage · 파일을 저장하는 공간 |
| --- | --- | --- |
| 프로덕션 모드 또는 잠금 모드 | 웹·모바일 앱에서 직접 읽고 쓰는 요청을 모두 거부합니다. | 비로그인 접근을 제한합니다. 초기 규칙에 따라 로그인한 사용자는 파일을 읽고 쓸 수 있습니다. |
| 테스트 모드 | 규칙이 열려 있는 동안 로그인하지 않은 사람도 데이터를 읽거나 덮어쓸 수 있습니다. | 규칙이 열려 있는 동안 외부에서 파일을 읽거나 쓸 수 있습니다. |

콘솔의 선택지 이름이 다르면 화면에 표시된 초기 규칙을 확인하세요. `if false`는 해당 요청을 거부하고, `request.auth != null`은 로그인을 요구합니다. **로그인만 확인하는 규칙으로는 어느 가구의 구성원인지 구분할 수 없습니다.** 기한이 붙은 테스트 규칙도 만료 전에는 접근이 열릴 수 있습니다. [Firebase의 초기 규칙 설명](https://firebase.google.com/docs/rules/basics)과 [Firestore 모드별 차이](https://firebase.google.com/docs/firestore/quickstart)를 참고하세요.

#### 소유자가 처음 한 번 할 일

**가계부 전용 프로젝트를 준비하세요.** [Firebase 콘솔](https://console.firebase.google.com/)에서 본인 Google 계정으로 프로젝트를 만듭니다. 회사나 학교 조직·폴더에 속하지 않고 본인만 관리하는 프로젝트를 사용하세요. 첫 설치에는 등록된 앱과 Firestore 컬렉션이 없어야 합니다. 콘솔에서 웹 앱을 미리 추가하지 마세요. 설치 도구가 웹 앱을 등록하며 Android 앱은 웹 설치 후에 등록합니다.

**프로젝트 ID를 확인하세요.** 프로젝트 설정 → 일반에서 **프로젝트 ID**를 복사합니다. 아래 명령과 주소의 `PROJECT_ID` 자리에만 이 값을 넣으세요. 표시 이름이나 숫자로 된 프로젝트 번호와 구분하세요.

##### Blaze 요금제와 예산 알림

**Blaze는 Firebase 프로젝트별로 적용되는 종량제 요금제입니다.** 별도 Google 계정을 만들 필요는 없습니다. 이 가계부는 [Cloud Functions에 서버를 배포](https://firebase.google.com/docs/functions/get-started?hl=ko)하고 [Cloud Storage 기본 버킷](https://firebase.google.com/docs/storage/faqs-storage-changes-announced-sept-2024?hl=ko)을 사용하므로 무료 Spark 요금제로는 설치를 마칠 수 없습니다. Firestore와 Storage의 ‘프로덕션 모드’는 접근 권한을 정하는 별도 설정입니다.

1. [Firebase 콘솔](https://console.firebase.google.com/)에서 가계부 프로젝트를 열고 **프로젝트 설정 → 사용량 및 결제**에서 현재 요금제를 확인하세요. 이미 Blaze라면 결제 계정을 새로 만들 필요가 없습니다.
2. Spark라면 **업그레이드 → Blaze**를 선택합니다. 본인의 Google Cloud 결제 계정을 선택하거나 새로 만들고, 연결할 프로젝트 ID를 확인한 뒤 완료하세요. [결제 계정을 연결하면 해당 프로젝트에 Blaze가 적용됩니다.](https://firebase.google.com/docs/projects/billing/firebase-pricing-plans?hl=ko) 결제 수단은 Google 화면에서 직접 입력하세요. 설치 도구는 요금제를 변경하지 않습니다.
3. **월 예산 알림 설정을 권장합니다.** 사용량 및 결제 → 세부정보 및 설정 → 예산 및 알림에서 기존 예산을 확인하거나 새 예산을 만드세요. 대상은 해당 가계부 프로젝트로 한정하고 월 예산과 이메일 알림 기준을 정하세요. [예산 알림](https://firebase.google.com/docs/projects/billing/avoid-surprise-bills?hl=ko)은 늦게 도착할 수 있으며 예산에 도달해도 서비스와 과금은 계속됩니다.

**앱을 열지 않는 날에도 비용이 생길 수 있습니다.** 예를 들어 [기본 서버](functions/src/index.ts)는 정기 지출 처리, 자산 평가 등 예약 작업 8개를 등록합니다. [Cloud Scheduler 요금표](https://cloud.google.com/scheduler/pricing?hl=ko) 기준으로 같은 결제 계정에 다른 예약 작업이 없고 8개를 31일 유지하면, 무료 3개를 뺀 5개의 비용은 **약 0.50달러(미화)**입니다. 이 예시는 예약 작업 비용만 계산한 값입니다. 함수 실행, 데이터베이스, 파일 보관과 전송 등은 각 서비스의 요금과 무료 사용량에 따라 달라집니다.

##### Google 로그인과 저장소 준비

**위치 선택 전에 확인하세요.** 주로 한국에서 사용한다면 가계부 서버와 같은 **서울(`asia-northeast3`)**을 권장합니다. [Firestore 위치](https://firebase.google.com/docs/firestore/locations?hl=ko)와 [Storage 위치](https://firebase.google.com/docs/storage/locations?hl=ko)는 각각 생성 후 변경할 수 없습니다. 이미 다른 위치를 선택했다면 위치만을 이유로 데이터를 삭제하지 마세요.

1. **Google 로그인을 켜세요.** Authentication → 로그인 방법에서 [Google](https://firebase.google.com/docs/auth/web/google-signin?hl=ko)을 선택하고 사용 설정, 지원 이메일 선택, 저장을 마칩니다. Authentication → 설정 → 승인된 도메인에서 `PROJECT_ID.web.app`을 확인하세요. 없으면 `https://`나 경로 없이 도메인만 추가합니다.
2. **Firestore를 만드세요.** Firestore Database → 데이터베이스 만들기에서 **Standard**를 선택합니다. 데이터베이스 ID는 **`(default)`**, 모드를 묻는 경우 **Native**를 선택하세요. 위치를 확인한 다음 보안 규칙에서 **프로덕션 모드로 시작**을 선택하고 생성합니다. ‘컬렉션 시작’ 화면이 나오면 그대로 두세요. 테스트 문서나 가구를 직접 만들지 마세요.
3. **Storage를 따로 만드세요.** Storage → 시작하기에서 파일을 보관할 **기본 버킷**의 위치를 확인하고 보안 규칙에서 **프로덕션 모드로 시작**을 선택합니다. 생성 후 파일 탭에서 버킷 이름을 확인하세요. 새 기본 버킷은 `PROJECT_ID.firebasestorage.app` 형식이며 설치 도구는 기존 `PROJECT_ID.appspot.com` 형식도 지원합니다. 빈 상태로 두세요. [기본 버킷 만들기](https://firebase.google.com/docs/storage/android/start)
4. **소유자 계정으로 배포를 인증하세요.** 본인 PC에 [Google Cloud CLI](https://cloud.google.com/sdk/docs/install)를 설치하고 인증이 필요하면 `gcloud auth application-default login`을 실행하세요. 브라우저에서 위 프로젝트를 소유한 계정을 선택합니다. 인증 파일, 토큰, 개인 키를 채팅이나 GitHub에 올리지 마세요.

### 배포 대상 확인과 설치

**먼저 대상을 확인합니다.** 저장소 루트에서 실행하세요.

```sh
npm --prefix tools/independent start -- PROJECT_ID
```

프로젝트 ID를 지정하면 이 단계부터 **결제 계정 연결이 활성 상태인지** 검사합니다. 원격 설정을 변경하거나 `config/project.local.json`을 생성하지 않습니다. 출력된 소유자 이메일과 `https://PROJECT_ID.web.app`이 내 것인지, 처음이라면 `새 개인 설치`, 재배포라면 `기존 개인 설치 갱신`으로 표시되는지 확인하세요. 기본 Firestore, Google 로그인과 승인 도메인도 검사합니다. **Storage 기본 버킷 생성 여부와 두 서비스에 게시된 규칙 내용은 따로 확인해야 합니다.**

**이제 실제로 배포합니다.** 대상이 맞으면 출력된 명령을 실행하세요. 두 곳에 같은 프로젝트 ID를 입력합니다.

```sh
npm --prefix tools/independent run deploy -- PROJECT_ID --confirm PROJECT_ID
```

**웹 푸시도 쓰려면** 위 명령을 실행할 때 끝에 `--vapid 공개키`를 추가하세요. Firebase 콘솔 → 프로젝트 설정 → Cloud Messaging → 웹 푸시 인증서에서 기존 **공개키**를 복사하세요. 키가 없다면 [키 쌍 생성](https://firebase.google.com/docs/cloud-messaging/web/get-started?hl=ko)을 누르세요. 비공개 키는 입력하지 마세요. 같은 폴더에서 다시 배포할 때는 저장된 공개키를 재사용합니다.

**처음 설치할 때와 갱신할 때 모두** [개인 설치 도구](tools/independent/setup.mjs)가 현재 로컬 커밋에서 아래 파일을 가져와 [Firebase 배포 설정](firebase.json)에 따라 적용합니다. 포크 생성, GitHub 푸시, 로컬 검증, 대상 확인만으로는 적용되지 않습니다.

| 파일 | 적용 결과 |
| --- | --- |
| [firestore.rules](firestore.rules) | 지출·자산 등 가구 자료의 직접 조회는 활성 가구의 활성 구성원이나 해당 프로젝트의 시스템 관리자에게 허용합니다. 본인 전용 문서와 서버 전용 기록에는 별도 제한이 있습니다. 앱의 직접 쓰기는 차단하고 정상적인 지출 등록·수정은 서버가 처리합니다. |
| [storage.rules](storage.rules) | 종목 검색에 쓰는 `market-catalog/v1/` 아래의 파일만 공개 읽기를 허용합니다. 앱에서 다른 파일을 읽거나 어떤 경로에든 직접 쓰는 요청은 거부합니다. 이 공개 경로에 개인 파일을 올리지 마세요. |
| [firestore.indexes.json](firestore.indexes.json) | 여러 조건으로 자료를 조회하고 정렬할 때 필요한 색인을 구성합니다. 색인은 조회 권한을 부여하지 않습니다. |

**콘솔에서만 고친 규칙은 다음 배포 때 저장소의 규칙으로 덮어씁니다.** 유지할 변경은 내 포크의 해당 파일에 반영하고 검증·커밋한 뒤 배포하세요. [Firebase 규칙 배포 안내](https://firebase.google.com/docs/rules/manage-deploy)

에이전트는 종료 코드 0과 ‘설치 완료’를 확인하고 전용 주소 `https://PROJECT_ID.web.app`을 전달합니다. 기본 검증은 로그인하지 않은 조회 요청에 대한 서버의 거부 응답과 배포 버전, 웹 파일 일치 여부 등을 확인합니다. 실제 사용자 로그인과 게시된 규칙 원문 대조는 아래에서 확인합니다.

### 내 프로젝트 설정

**기본 설치에서는 직접 수정할 코드가 없습니다.** `run deploy`가 내 Firebase 웹 앱을 등록하거나 기존 앱을 찾아 설정을 저장한 뒤 빌드를 시작합니다. 파일이 생긴 뒤에도 배포가 실패할 수 있으므로 마지막에 **‘설치 완료’와 전용 주소**를 확인하세요.

| 설정 위치 | 무엇을 넣나요? | 누가 준비하나요? |
| --- | --- | --- |
| `config/project.local.json` | 프로젝트 ID, Firebase 웹 앱 설정, 웹 주소, Android 패키지 이름, 웹 푸시 공개키 | 개인 배포 도구가 복제한 폴더에 생성합니다. [설정 예시](config/project.example.json)에서 항목을 확인할 수 있습니다. |
| `config/google-services.json` | 본인 프로젝트에서 다운로드한 Android 설정 | Android를 쓰는 경우에만 [직접 등록](#android-앱-설치와-갱신)하세요. |
| `~/.household-account/PROJECT_ID/my-project.json` | 재배포와 Android 준비에 쓰는 설치 설정 | 도구가 사용자 홈에 보관합니다. Windows에서는 `%USERPROFILE%\.household-account\PROJECT_ID\` 폴더입니다. |
| Firebase Secret Manager | 단축어 인증에 쓰는 서버 비밀값, 펀드 중계 설정 | 최초 설치 때 필요한 항목을 준비합니다. 펀드 중계는 기본 비활성화입니다. |

- **웹을 개발할 때** 설치 후 `npm --prefix web ci`와 `npm --prefix web run dev`를 실행합니다. 개발 서버도 설정된 내 Firebase를 사용하므로 실제 가계부 데이터가 바뀔 수 있습니다. 테스트용 데이터는 Firebase 에뮬레이터에서만 작성하세요. 환경 설정이 없으면 일반 웹 실행과 운영 배포는 중단됩니다.
- **iPhone에서는** 공용 단축어를 그대로 사용합니다. 내 가계부에서 복사한 연결 정보를 설치할 때 한 번 붙여 넣으면 됩니다. 서버 주소와 인증 헤더를 직접 편집하지 마세요. 이 단축어와 서버는 서울 리전(`asia-northeast3`)을 사용합니다.
- **다른 PC에서 이어갈 때** 같은 포크를 복제한 뒤 `config/`의 개인 설정 파일과 사용자 홈의 `~/.household-account/PROJECT_ID/` 폴더를 함께 복원하세요. 백업이 없으면 같은 프로젝트 ID로 [대상 확인과 갱신](#배포-대상-확인과-설치)을 진행하세요. 웹 푸시는 기존 공개키를 다시 지정하고, Android는 기존 앱의 `google-services.json`을 다시 받으세요. 별도 프로젝트를 운영하려면 복제 폴더도 따로 사용하세요.
- **기존 설치에서 업데이트할 때** 먼저 로컬 설정과 서명 키를 저장소 밖에 백업하세요. 예전 개인 설치 기록은 같은 ID로 배포할 때 다시 사용합니다. 기존 운영자가 직접 빌드했다면 업데이트 전에 [운영 설정 이전](docs/operations/firebase-release-runbook.md#운영-설정-이전)을 따르세요.

위 두 로컬 설정 파일은 Git에서 제외됩니다. 포크에 강제로 추가하지 마세요. 서비스 계정, 로그인 토큰, 단축어 인증 키, APK 서명 키를 이 JSON 파일에 넣지 마세요. 빌드한 앱에는 연결을 위해 Firebase의 공개 웹 설정이 포함됩니다. 데이터 접근은 인증과 보안 규칙으로 제한합니다.

### 배포 후 보안 규칙 확인

1. [Firebase 콘솔](https://console.firebase.google.com/) 상단에서 배포에 사용한 **프로젝트 ID**를 다시 확인하세요. 다음 단계는 조회만 하면 됩니다. 규칙을 편집하거나 ‘게시’를 다시 누를 필요가 없습니다.
2. **Firestore Database → `(default)` → 규칙**에서 현재 게시된 버전을 [firestore.rules](firestore.rules)와 대조하세요. `activeMembership`, `canReadHousehold`, `ledgerTransactions`가 보이는지 확인합니다. 초기 차단 규칙 한 줄이나 기한이 있는 테스트 규칙만 남아 있다면 배포 결과를 확인하세요.
3. **Storage → 기본 버킷 → 규칙**에서 [storage.rules](storage.rules)와 대조하세요. `market-catalog/v1/`의 읽기 허용과 나머지 경로의 읽기·쓰기 차단을 함께 확인합니다. 마지막 줄의 차단 규칙만 보고 모든 경로가 비공개라고 판단하지 마세요.
4. **Firestore Database → 색인**에서 [복합 색인 상태](https://firebase.google.com/docs/firestore/query-data/indexing)를 확인하세요. 생성 중이면 완료까지 몇 분이 걸릴 수 있습니다.
5. **전용 주소에서 첫 로그인을 확인하세요.** 소유자가 Google 로그인 후 처음 한 번만 ‘가계부 만들기’를 누릅니다. 새로고침 후 같은 가구가 열리는지 확인하세요. 기존 사용자는 원래 가구를 확인합니다. 아이폰은 이 주소를 Safari에서 열어 홈 화면에 추가하세요.

<details>
<summary>선택 사항 · 실제 지출을 만들지 않고 규칙을 시험하는 방법</summary>

Firestore 규칙 탭에서 [규칙 테스트 도구(Rules Playground)](https://firebase.google.com/docs/rules/simulator)를 엽니다. 편집 중인 내용이 없는 상태에서 아래 예시는 가상의 사용자 ID와 문서 경로로 실행하세요. 경로 입력란에 이미 데이터베이스 경로가 보이면 그 뒤에 문서 경로만 입력합니다.

| 요청 | 로그인 설정 | 문서 경로 | 예상 결과 |
| --- | --- | --- | --- |
| 단일 문서 읽기(`get`) | 인증 끔 | `users/demo-user` | 거부 |
| 단일 문서 읽기(`get`) | 인증 켬, UID `demo-user` | `users/demo-user` | 허용 |
| 단일 문서 읽기(`get`) | 인증 켬, UID `demo-user` | `users/another-user` | 거부 |
| 문서 생성(`create`) | 인증 켬, UID `demo-user` | `users/demo-user` | 거부 |

시뮬레이션은 규칙의 허용 여부를 보여 줍니다. 문서를 실제로 만들거나 사용자 계정을 등록할 필요가 없습니다. 이 예시는 본인 문서 접근만 확인하므로 실제 로그인과 가구 권한 확인도 진행하세요.

</details>

**원본 개발자가 내 가계부를 볼 수 있나요?** 포크해도 원본 개발자에게 내 Firebase 프로젝트 권한이 생기지 않습니다. 가구원은 앱에서 초대하고 Firebase 프로젝트 관리 권한은 공유하지 마세요. [서버와 Google Cloud 권한](https://firebase.google.com/docs/firestore/security/get-started)은 앱 보안 규칙과 별개입니다. 프로젝트 소유자 등 데이터 접근 권한이 있는 사람은 콘솔에서 데이터를 볼 수 있습니다.

### 설정이 예상과 다를 때

| 상황 | 확인하고 조치할 내용 |
| --- | --- |
| `Firebase Console에서 Blaze 요금제를 설정하세요.`가 뜹니다. | 명령에 넣은 프로젝트 ID와 콘솔에 열린 프로젝트 ID를 대조하세요. 해당 프로젝트의 [Blaze와 결제 계정 연결](#blaze-요금제와-예산-알림)을 확인한 뒤 `npm --prefix tools/independent start -- PROJECT_ID`로 다시 검사하세요. |
| 외부 인증 파일이나 웹 환경 변수가 있다는 메시지가 뜹니다. | `HOUSEHOLD_WEB_CONFIG`, `GOOGLE_APPLICATION_CREDENTIALS`, `NEXT_PUBLIC_*` 또는 에뮬레이터 설정을 물려받지 않은 터미널을 사용하세요. 개인 배포에는 소유자의 `gcloud auth application-default login` 인증을 사용합니다. |
| 실수로 테스트 모드를 선택했습니다. | 실제 자료를 넣기 전에 두 서비스의 규칙 탭을 각각 확인하세요. 빈 전용 프로젝트라면 위 절차로 가계부 규칙을 바로 배포하고 게시 결과를 확인하세요. 당장 배포할 수 없다면 아래의 임시 차단 방법을 사용하세요. |
| 테스트 모드에서 이미 실사용 자료를 넣었습니다. | 추가 입력을 멈추고 현재 게시된 규칙과 공개 범위를 확인하세요. 해당 앱에 맞는 검증된 규칙으로 공개 접근을 닫고, 열려 있던 기간의 접근 기록과 데이터 변경 여부를 확인하세요. 규칙을 바꿔도 과거의 접근이나 변경이 취소되지는 않습니다. |
| 대상 확인은 성공했는데 규칙이 그대로입니다. | `start`는 확인만 합니다. 같은 프로젝트 ID로 `run deploy`가 완료됐는지 확인하세요. |
| 처음 설치하다 중단됐는데 ‘기존 개인 설치 갱신’이 뜹니다. | 웹 앱 등록까지 성공하면 이렇게 표시될 수 있습니다. 프로젝트 ID, 소유자, 저장된 설정과 첫 오류를 확인하고 원인을 해결한 뒤 같은 대상으로 다시 진행하세요. 일부 단계가 이미 적용됐을 수 있습니다. |
| 다른 앱이나 기존 데이터가 있다고 나옵니다. | 기존 앱·컬렉션·파일을 지우지 마세요. 첫 설치에는 비어 있는 전용 프로젝트를 준비하세요. 이미 운영 중인 프로젝트라면 소유자와 기존 설치 설정부터 확인하세요. |
| 배포 직후 권한 오류가 납니다. | 프로젝트 ID, 게시된 규칙, 로그인 계정과 가구 가입 상태를 확인하세요. [Firestore 규칙 전파](https://firebase.google.com/docs/firestore/security/get-started)는 새 요청에 최대 1분, 기존 실시간 연결에 최대 10분이 걸릴 수 있습니다. 잠시 후 앱을 다시 열어 확인하고 계속 실패하면 오류가 난 서비스와 요청 경로를 확인하세요. 테스트 모드로 열지 마세요. |

<details>
<summary>예외 상황 · 빈 프로젝트에서 테스트 규칙을 당장 닫아야 할 때만</summary>

이미 사용하는 앱이나 데이터가 있으면 아래 규칙을 일괄 적용하지 마세요. 기존 사용자의 접근도 중단됩니다. **처음 만든 빈 전용 프로젝트에서 실제 배포가 지연될 때만** 테스트 모드로 만든 서비스의 규칙 탭을 열고 해당 서비스용 규칙을 게시하세요. 두 서비스의 규칙은 별개입니다.

**Firestore Database → 규칙**에 사용하는 임시 차단 규칙입니다.

```text
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read, write: if false;
    }
  }
}
```

**Storage → 규칙**에 사용하는 임시 차단 규칙입니다.

```text
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /{path=**} {
      allow read, write: if false;
    }
  }
}
```

임시 차단 규칙을 저장소에 커밋하지 마세요. 준비가 끝나면 [개인 배포](#배포-대상-확인과-설치)를 진행해 가계부 규칙으로 교체하고 [게시 상태](#배포-후-보안-규칙-확인)를 확인하세요.

</details>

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

개인 Firebase에 설치해도 같은 [가계부 결제 자동등록](https://www.icloud.com/shortcuts/522229343a564c02b97a837149c583d6) 단축어를 씁니다. 가계부에서 복사한 연결 정보를 한 번 붙여 넣으면 서버 주소와 인증 헤더가 자동으로 설정됩니다. **연결 정보와 설치를 마친 개인 단축어는 공유하지 마세요.**

1. iOS 27 아이폰에서 본인 카드를 등록하고 가계부 **설정 → iPhone 결제 자동 등록 → 공용 단축어 → 키 발급 및 설치**를 누르세요. 단축어 설치 질문에 복사된 한 줄을 그대로 한 번 붙여 넣으세요. 설치 화면이 안 뜨면 **연결 정보 복사 → 설치 화면 열기**를 누르세요.
2. 가계부로 돌아와 **카드사 앱 알림 연결 · iOS 27 → 지출 없이 연결 확인**을 누르세요. 본인 프로젝트의 서버 연결을 허용하고 돌아오면 인증 결과를 확인할 수 있습니다.
3. 단축어에서 ‘알림’과 ‘메시지’를 확인하세요. 공유본에는 카드 앱 10개와 토스·네이버페이·카카오페이가 들어 있습니다. 아이폰에서 선택이 빠진 앱이 있으면 추가하세요. 문자는 기본값인 **‘원’ 포함**을 그대로 쓰면 됩니다. 같은 결제를 보내는 이전 자동화는 끄고 사용할 항목을 ‘즉시 실행’으로 켜세요.
4. 다음 결제 후 설정에서 마지막 앱 알림 수신 시각과 처리 결과를 확인하세요. 현재 KB Pay·삼성카드·NH Pay·롯데카드의 일부 승인·취소 형식을 지원합니다. 미지원 형식은 위의 가린 캡처로 파서 추가를 요청하세요. 이전 결제는 소급 등록되지 않습니다.

단축어는 인증번호·비밀번호 등 일부 문구를 걸러내지만 광고 알림이나 ‘원’이 포함된 개인 문자도 본인 서버로 보낼 수 있습니다. 서버는 인증과 민감정보 검사를 통과한 앱 알림·문자 중 파서가 읽지 못한 원문만 본인 Firebase의 `notification_debug_logs`에 진단용으로 저장합니다. 파싱에 성공하면 카드 미등록이나 중복으로 지출이 등록되지 않아도 원문을 저장하지 않습니다.

이미 **가계부 문자등록**을 쓰는 분은 **기존 단축어**를 선택해 연결을 확인하세요. 계속 사용하려면 재발급할 필요가 없습니다. 재발급하면 이전 키는 즉시 만료됩니다. 설치 방식별 차이는 [단축어 서버 설정](docs/requirements/contexts/payment-capture/modules/shortcut-ingestion/runtime-configuration.md)을 참고하세요.

### Android 알림이 처리되지 않을 때

기본 앱은 지원하는 출처의 알림만 서버로 보냅니다. 서버가 결제·취소·잔액·도시가스 청구를 하나도 읽지 못한 경우에만 본인 Firebase의 `notification_debug_logs`에 원문을 저장합니다. 인증번호 등 민감한 내용이 감지되거나 파싱에 성공하면 카드 등록 여부와 관계없이 원문을 저장하지 않습니다. 전송 장애나 로그아웃으로 기록이 누락될 수도 있습니다.

1. 에이전트에게 **내 개인 프로젝트용 Android 폴더에서 알림 진단 빌드를 만들어 주세요**라고 요청하세요. 해당 폴더에서 `./gradlew :app:assembleDebug -PnotificationDiagnostics=true`를 실행합니다. Windows에서는 `.\gradlew.bat :app:assembleDebug -PnotificationDiagnostics=true`를 사용하세요. 서버 응답을 확인하려면 해당 서명으로 로그인과 App Check가 동작해야 합니다. 기존 앱과 서명이 다르면 덮어쓰지 말고 테스트 기기를 사용하세요.
2. 앱에서 **알림 진단 → 진단 시작**을 누른 뒤 새 알림을 받으세요. **알림 진단 중 → 보기 / 종료**에서 안드로이드가 전달한 모든 앱의 패키지명, 시각, 처리 결과와 숫자·상호 등을 가린 결제 형식을 확인할 수 있습니다. 화면에는 최근 100건이 표시됩니다. 서버 응답은 결제 처리 후 약 5초 이상 걸릴 수 있습니다.
3. **등록된 파서 없음**이면 앱 패키지명과 가린 스크린샷을, **저장 제외**이면 표시된 사유 코드도 에이전트에게 보내세요. **파싱 성공**인데 지출이 없다면 카드 등록과 가구 연결을 먼저 확인하세요.

이 디버그 빌드에서 보는 진단 기록은 기기 메모리의 임시 DB에만 남습니다. **종료하고 삭제**를 누르거나 10분이 지나거나 앱 프로세스가 종료되면 사라집니다. 진단 중에도 정상 결제 처리는 계속됩니다. 일반 배포용 APK에서는 이 기능이 꺼져 있습니다.

### Android 앱 설치와 갱신

1. 웹 설치를 마치면 출력되는 패키지 이름으로 Firebase Android 앱을 등록합니다. 본인 서명 키의 SHA-1·SHA-256, Google 로그인과 [App Check](https://firebase.google.com/docs/app-check/android/play-integrity-provider?hl=ko)를 설정합니다.
2. 다운로드한 파일을 복제한 저장소의 `config/google-services.json`으로 저장합니다. 예전 설치에서 사용자 홈의 `.household-account/PROJECT_ID/google-services.json`에 보관한 파일도 개인 설치 도구가 읽습니다. 직접 개발할 때는 `config/`로 복사하세요.
3. 최초 빌드와 업데이트 때마다 복제한 저장소 루트에서 `npm --prefix tools/independent run android -- PROJECT_ID`를 실행합니다. 출력된 Android 폴더를 Android Studio에서 열어 본인 키로 서명합니다. 개발 중에는 두 설정 파일을 준비한 뒤 포크의 `android/`를 직접 열어도 됩니다. 업데이트에는 처음 사용한 서명 키와 패키지 이름을 계속 사용하세요.

#### GitHub에서 Android 앱 자동 업데이트 받기

가계부를 여는 기기마다 이 기능이 포함된 서명 APK를 처음 한 번 직접 설치하세요. 기존 앱 위에 설치하면 됩니다. 앱을 삭제하면 기기에 저장된 설정이 사라질 수 있습니다.

1. 본인의 **공개** GitHub 저장소를 사용하세요. 다른 사람의 저장소나 토큰을 지정하지 마세요. 빌드할 Android 폴더의 `local.properties`에 기존 SDK 설정을 유지하고 아래 한 줄을 추가합니다. `OWNER/REPO`를 본인 GitHub 계정과 저장소 이름으로 바꾸세요. 이 파일은 커밋하지 않습니다. 개인 설치 도구가 새 폴더를 만들면 새 폴더에도 설정해야 합니다.

   ```properties
   householdUpdateRepository=OWNER/REPO
   ```

2. 최초 배포와 이후 업데이트 모두 같은 패키지명·서명 키·저장소를 사용합니다. `android/app/build.gradle.kts`의 `versionCode`와 숫자 세 부분으로 된 `versionName`을 모두 올리고 서명된 release APK를 만드세요. 명령줄에서는 빌드할 때마다 `-PhouseholdUpdateRepository=OWNER/REPO`로 지정해도 됩니다. 설정이 없거나 debug 빌드이면 업데이트를 조회하지 않습니다.
3. [GitHub Releases](https://docs.github.com/ko/repositories/releasing-projects-on-github/managing-releases-in-a-repository)에 정식 릴리스를 만들고 **최신 릴리스**로 공개합니다. 예를 들어 버전이 `2.0.36`이면 태그는 `v2.0.36`, 첨부할 파일은 `household-account-v2.0.36.apk`입니다. APK만 첨부하고 서명 키와 설정 파일은 공개하지 마세요. 이전 파일을 교체하지 않고 매번 새 버전을 올리면 됩니다.
4. `https://api.github.com/repos/OWNER/REPO/releases/latest`에서 새 태그와 APK의 `digest`가 보이는지 확인합니다. 앱은 이 주소에서 자동으로 비교하므로 별도의 버전 파일이나 Firebase 설정이 필요 없습니다.

**v2.0.39를 설치한 뒤부터** 앱을 열면 새 정식 버전을 백그라운드에서 확인합니다. 새 APK의 다운로드와 검증이 끝나면 업데이트를 마쳐야 가계부 메인 화면을 계속 쓸 수 있습니다. 조회·다운로드·검증이 실패하면 기존 앱을 계속 사용할 수 있습니다.

처음에는 앱의 안내에 따라 Android 설정에서 **이 출처 허용**을 켜고 돌아오세요. 권한을 거절하거나 설치를 취소했거나 설치에 실패했다면 업데이트 창에서 다시 시도하세요. 권한을 허용한 기기에서는 이후 앱을 새로 열 때 자동 설치를 시도합니다. 기기에 따라 설치 확인이나 Play 프로텍트 검사가 표시될 수 있습니다. 설치 후 앱이 닫히면 다시 열어 주세요.

v2.0.37·v2.0.38에는 기존 안내 방식이 적용됩니다. 안내를 닫아 같은 버전이 하루 동안 보이지 않으면 GitHub의 최신 정식 APK를 받아 기존 앱 위에 설치할 수 있습니다.

## 설치가 멈추면

- 계정·권한·앱이 일치하지 않으면 [프로젝트 권한](https://console.cloud.google.com/iam-admin/iam)과 ID를 확인하세요. 기존 데이터·권한을 삭제하지 마세요. API 사용 설정이 필요하면 해당 프로젝트에서 오류에 나온 API만 설정하고 대상 확인을 다시 실행합니다.
- 개인 프로젝트에는 [개인 설치 도구](#배포-대상-확인과-설치)와 [내 프로젝트용 APK](#android-앱-설치와-갱신)를 사용하세요. 원본 저장소의 공개 APK는 원본 서비스에 연결됩니다. 로컬 수정이 있으면 보존하고, 내 포크에 커밋한 뒤 배포하세요.
- 개인 프로젝트의 운영 권한은 소유자가 관리합니다. 종단간 암호화 기능은 없습니다.

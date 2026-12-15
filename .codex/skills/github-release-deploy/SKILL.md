---
name: github-release-deploy
description: Household-account의 Android APK를 서명해 요청자에게 GitHub Release 초안 링크로 전달합니다. 사용자가 Android 배포를 명시하면 검증한 버전을 공개합니다.
---

# GitHub Release Deploy

## 기본 원칙

- 앱이 `releases/latest`를 확인해 업데이트를 강제한다. 새 APK는 기본적으로 `--draft`로 올린다. APK 생성·테스트·링크 요청이나 CI 후속 확인만으로는 공개하지 않는다. 공개 시험판도 다른 사람이 볼 수 있으므로 초안을 사용한다.
- 사용자가 검증한 초안의 정식 배포를 요청하면 해당 초안의 버전·커밋·서명·해시를 확인한 후 6단계로 진행한다. 같은 파일을 다시 빌드하거나 버전을 올리지 않는다.
- 한국어 존댓말로 진행하고, git commit 메시지는 한국어로 작성한다.
- PowerShell 환경에서는 `&&` 체인을 쓰지 말고 명령을 나누거나 PowerShell 조건문을 사용한다.
- 배포 전 `git status --short`를 확인한다. 사용자 변경으로 보이는 미커밋 변경은 임의로 되돌리지 않는다.
- 사용자가 버전을 지정하지 않으면 `android/app/build.gradle.kts`의 `versionName` patch를 1 올리고 `versionCode`도 1 올린다.
- GitHub Release 태그는 `v<versionName>`, APK 파일명은 `household-account-v<versionName>.apk`로 맞춘다.
- 릴리즈 APK는 `android/keystore.properties`가 있을 때만 서명된다. 파일이 없으면 배포를 중단하고 사용자에게 보고한다.

## 배포 절차

1. 현재 상태 확인
   - `git status --short`
   - `git remote -v`
   - `android/app/build.gradle.kts`에서 `versionCode`, `versionName`, signing config 확인
   - 가능하면 `gh release list --limit 5`로 최근 태그를 확인한다.

2. 버전 갱신
   - `android/app/build.gradle.kts`의 `versionCode`와 `versionName`만 수정한다.
   - 예: `versionCode = 6`, `versionName = "1.2.4"` -> `versionCode = 7`, `versionName = "1.2.5"`
   - 버전 변경은 `apply_patch`로 최소 수정한다.

3. 검증과 빌드
   - 웹 변경이 포함되어 있거나 전체 검증이 필요한 경우: `npm --prefix web run build`
   - Android release APK 빌드: `.\gradlew.bat :app:assembleRelease`를 `android` 디렉터리에서 실행
   - release APK 경로: `android/app/build/outputs/apk/release/app-release.apk`

4. 커밋과 푸시
   - 버전 변경 또는 배포에 포함할 변경을 스테이징한다.
   - 커밋 메시지 예: `릴리즈 v1.2.5 준비`
   - `git push`로 원격 `main`에 올린다.

5. 초안 생성과 개인 전달
   - 현재 최신 버전과 대상 태그의 초안·공개 여부를 확인한다. 기존 파일은 덮어쓰지 않는다. 새 버전은 서명과 버전 정보를 검증하고 푸시한 40자리 커밋 SHA를 지정한다.
   - 아래 예시는 저장소 루트에서 실행한다. 업로드 때 APK 파일 이름을 지정할 수 있도록 별도 임시 폴더에 복사한다.
   ```powershell
   $version = "1.2.5"
   $sha = git rev-parse HEAD
   $tag = "v$version"
   $dir = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))
   $asset = Join-Path $dir.FullName "household-account-$tag.apk"
   Copy-Item -LiteralPath android\app\build\outputs\apk\release\app-release.apk -Destination $asset
   gh release create $tag $asset --draft --target $sha --title $tag --notes "Android APK $tag"
   gh release view $tag --json url,assets,tagName,targetCommitish,isDraft
   ```
   - 초안 상태와 기존 최신 버전 유지를 확인한다. 로그인한 상태로 내려받아 서명과 SHA-256을 원본과 비교한다. 요청자에게만 이 대화에서 초안의 실제 다운로드 링크와 저장소 쓰기 권한이 있는 계정으로 로그인해야 한다는 점을 안내한다. 토큰이나 임시 서명 URL은 공유하지 않는다.
   - Android 앱 배포를 명시적으로 요청받지 않았다면 여기서 마친다.

6. 명시적 배포 요청이 있을 때만 공개
   - 사용자가 지정한 버전의 검증된 초안을 공개한다. 다른 버전이 이미 최신이면 의도하지 않은 다운그레이드가 없는지 확인한다.
   ```powershell
   gh release edit $tag --draft=false --latest
   ```
   - 앱이 조회하는 `releases/latest`의 버전과 태그의 커밋을 확인한다. 공개 APK를 로그인 없이 내려받아 서명과 SHA-256을 확인한다. 버전·커밋·검증 결과와 복사 가능한 공개 APK 주소를 전달한다.

## 실패 시 처리

- `android/keystore.properties`가 없으면 서명된 release APK가 아니므로 배포하지 않는다.
- 빌드·업로드·인증 실패 시 공개로 우회하지 않는다.
- `gh` 인증 실패 시 토큰 값을 출력하지 않는다.
- 푸시가 실패하면 Release 생성 전에 멈추고 원격 상태를 확인한다.

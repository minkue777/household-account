# 아이폰 자동 연결 단축어

## Mac에서 새 공유본 만들기

1. 압축을 풀고 `sign.command`를 실행합니다. 터미널에서는 압축을 푼 폴더에서 `zsh sign.command`를 실행합니다. Mac에 기본으로 설치된 [단축어 명령](https://support.apple.com/ko-kr/guide/shortcuts-mac/apd455c82f02/mac)으로 서명한 뒤 설치 창을 엽니다. Xcode는 필요 없습니다.
2. 이름을 **가계부 결제 자동등록**으로 유지하고 추가합니다. 기존 단축어를 보존하려면 별도 테스트 계정에서 확인하세요.
3. 개인 계정을 연결하기 전에 단축어 앱의 **공유 → iCloud 링크 복사**를 선택합니다. 공유용 원본에 개인 인증 정보를 입력하지 마세요.
4. 새 링크로 iOS 27 이상 iPhone에 설치합니다. 설치 질문 없이 앱 알림 조건 한 개만 표시되는지, 경기지역화폐와 서울Pay+가 선택됐는지 확인합니다. 앱 목록에서 빠졌으면 해당 앱을 직접 선택한 뒤 새로 공유하세요. 문자 수신 조건은 없습니다.

## 프로젝트에 반영

- 이 파일은 해당 프로젝트의 결제 전송 주소만 사용합니다. 서명 전 `dist` 안의 원본을 iPhone에 바로 설치할 수 없습니다.
- Firestore의 `shortcutConnections.codeHash` 컬렉션 그룹 색인과 `expiresAt` TTL을 적용합니다. 색인 준비 후 `executeHouseholdCommand`와 `addExpenseFromMessage`의 변경을 배포합니다.
- 웹의 `NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL`에 새 iCloud 링크를 넣고 빌드합니다. 기존 링크를 그대로 쓰거나 환경변수를 비우면 이전 설치 방식이 유지됩니다.
- 앱 알림 자동화를 켜고 가계부에서 **자동 연결**을 누릅니다. 직접 시작한 연결만 확인하세요. 저장 후 인증은 지출을 만들지 않습니다. 자동화가 켜져 있는지는 실제 앱 알림으로 확인합니다.
- [단축어 저장값](https://developer.apple.com/videos/play/wwdc2026/310/?time=418)은 iCloud로 동기화될 수 있습니다. 개인 계정을 연결한 사본을 배포하지 마세요.

## 다른 Firebase 프로젝트용으로 다시 만들기

Python 3.10 이상으로 저장소 루트에서 아래 명령을 실행합니다. 서버 주소는 만들 때 고정합니다.

```sh
python3 tools/ios-shortcut/build.py YOUR_FIREBASE_PROJECT_ID
cd tools/ios-shortcut
zsh sign.command
```

`template.json`은 기존 공유본에서 가져온 모양과 알림 앱 목록을 담고 있습니다. 경기지역화폐 식별자는 [코나카드의 앱 연결 정보](https://event.konacard.co.kr/.well-known/apple-app-site-association)를 참고했습니다. 실제 선택 상태를 iPhone에서 확인하세요.

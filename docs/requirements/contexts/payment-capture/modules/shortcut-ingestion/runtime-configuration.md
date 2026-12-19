# iOS 단축어 런타임 구성

이 문서는 [상세 설계](design.md)의 배포 구성과 영속 경계를 구체화합니다.

## 비밀과 설치 템플릿

- `SHORTCUT_CREDENTIAL_PEPPER`는 Firebase Secret으로 주입하며 32바이트 이상의 임의값이어야 합니다. 원문 자격 증명은 Firestore·명령 receipt·로그에 저장하지 않고 `HMAC-SHA-256` 결과만 `shortcutCredentials`에 저장합니다.
- 웹의 유일한 설치 링크는 프로젝트와 무관하게 [가계부 결제 자동등록](https://www.icloud.com/shortcuts/522229343a564c02b97a837149c583d6)입니다. 공개본과 설치 URL에는 개인 키가 없습니다. 설치 질문에 답한 개인 단축어는 공유하지 않습니다.
- 서버는 키 발급에 `SHORTCUT_INSTALL_URL`을 요구합니다. 운영 서버는 기존 [가계부 문자등록](https://www.icloud.com/shortcuts/6d8f2e82d1424763bb3b7cdada1b95da) 링크를 유지합니다. 독립 설치 도구는 저장된 프로젝트별 링크가 없으면 공용 링크를 사용합니다.
- `SHORTCUT_CREDENTIAL_KEY_VERSION`은 현재 hash key 운용 버전을 식별합니다.

배포 전 Secret은 다음과 같이 별도로 등록합니다. 값 자체는 저장소나 명령 기록에 남기지 않습니다.

```powershell
firebase functions:secrets:set SHORTCUT_CREDENTIAL_PEPPER
```

## 설치 질문에 붙여 넣는 값

웹은 최초 발급이나 명시적 재발급 때만 공용 단축어의 연결 정보를 복사합니다. 키 원문은 다시 조회할 수 없습니다.

- **공용 단축어**는 `<projectId>|<shortcutCredential>` 한 줄을 받습니다. 프로젝트 ID는 현재 가계부의 Firebase ID이며, 공개본은 `demo-`로 시작하는 ID를 제외합니다. 키는 `hca-shortcut.v1.<UUIDv4>.<43자 base64url>` 형식입니다. 단축어는 `https://asia-northeast3-<projectId>.cloudfunctions.net/addExpenseFromMessage`를 구성하고 키를 `Authorization: Bearer <shortcutCredential>` 헤더에만 넣습니다.
- **이미 설치한 단축어**는 기존 키로 계속 전송할 수 있습니다. 재발급하면 이전 키는 즉시 폐기되며 새 연결 정보는 공용 단축어에 등록해야 합니다.

두 방식 모두 `shortcut-payment.v1`과 `message`를 JSON으로 POST합니다. `[가계부 연결 확인]` 입력에 대한 HTTP 204는 서버 인증 성공을 확인합니다. 실제 iPhone의 앱 선택 유지, 자동화 권한과 결제 수신은 별도로 확인합니다.

현재 iCloud 공유본은 단축어 이름을 한글 자모 분리형(NFD)으로 저장합니다. 연결 확인 링크는 이름만 NFD로 맞추고 `[가계부 연결 확인]` 입력은 단축어의 조건과 같은 완성형(NFC)으로 유지합니다. 이름을 찾지 못하면 도움말에서 NFC로 다시 시도하고, 필요한 경우 기존 단축어의 이름만 `GagegomPay`로 바꿔 확인할 수 있습니다. 어떤 링크에도 프로젝트 ID와 인증 키를 포함하지 않습니다.

첫 텍스트가 `SETUP`인 채로 남으면 프로젝트 ID와 인증 키를 추출할 수 없어 결제와 연결 확인 모두 HTTP 요청 전에 끝납니다. 입력 없이 편집기의 재생 버튼만 눌러도 확인 요청이 전송되지 않습니다. 연결 정보를 복사한 직후와 확인 요청이 수신되지 않았을 때 첫 텍스트 교체 방법을 안내합니다. 기존 연결 정보가 있으면 그대로 사용하고, 없는 경우에만 재발급합니다.

## HTTP 경계

- `SHORTCUT_CORS_ORIGINS`는 쉼표로 구분한 HTTPS origin allowlist이며 `*`는 허용하지 않습니다. Origin이 없는 iOS Shortcut 요청은 Bearer 검증을 그대로 거치고, CORS 성공을 인증으로 취급하지 않습니다.
- body·message·idempotency key 상한은 `SHORTCUT_MAX_BODY_BYTES`, `SHORTCUT_MAX_MESSAGE_CHARS`, `SHORTCUT_MAX_IDEMPOTENCY_KEY_CHARS`로 조정합니다.
- IP/credential 분당 한도와 credential 일일 quota는 `SHORTCUT_IP_REQUESTS_PER_MINUTE`, `SHORTCUT_CREDENTIAL_REQUESTS_PER_MINUTE`, `SHORTCUT_CREDENTIAL_REQUESTS_PER_DAY`로 조정합니다.
- 수치가 누락되면 유한한 기본값을 사용하고 0·음수·무한대는 함수 시작 단계에서 거부합니다.

## 영속성과 호환 이름

- HTTP idempotency receipt와 rate counter는 각각 `shortcutHttpReceipts`, `shortcutIngressCounters`에 저장하며 `expiresAt` TTL로 정리합니다.
- credential 발급 receipt에는 credential ID·version만 저장하고 원문을 저장하지 않습니다.
- 외부 함수 이름 `addExpenseFromMessage`는 호환성을 위해 유지하지만 구현은 `firebaseShortcutHttp` composition root입니다.
- body의 `householdId`·`createdBy` 계열 필드는 호환 입력으로 읽더라도 Actor 결정에는 사용하지 않습니다.

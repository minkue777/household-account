# iOS 단축어 런타임 구성

이 문서는 [상세 설계](design.md)의 배포 구성과 영속 경계를 구체화합니다.

## 비밀과 설치 템플릿

- `SHORTCUT_CREDENTIAL_PEPPER`는 Firebase Secret으로 주입하며 32바이트 이상의 임의값이어야 합니다. 원문 자격 증명은 Firestore·명령 receipt·로그에 저장하지 않고 `HMAC-SHA-256` 결과만 `shortcutCredentials`에 저장합니다.
- 웹의 기본 설치 링크는 프로젝트와 무관하게 [가계부 결제 자동등록](https://www.icloud.com/shortcuts/c3022bb4b7574c3483946f3c5a144732)입니다. 공개본과 설치 URL에는 개인 키가 없습니다. 설치 질문에 답한 개인 단축어는 공유하지 않습니다.
- 서버는 키 발급에 `SHORTCUT_INSTALL_URL`을 요구합니다. 운영 서버는 기존 [가계부 문자등록](https://www.icloud.com/shortcuts/6d8f2e82d1424763bb3b7cdada1b95da) 링크를 유지합니다. 독립 설치 도구는 저장된 프로젝트별 링크가 없으면 공용 링크를 사용합니다.
- `SHORTCUT_CREDENTIAL_KEY_VERSION`은 현재 hash key 운용 버전을 식별합니다.

배포 전 Secret은 다음과 같이 별도로 등록합니다. 값 자체는 저장소나 명령 기록에 남기지 않습니다.

```powershell
firebase functions:secrets:set SHORTCUT_CREDENTIAL_PEPPER
```

## 설치 질문에 붙여 넣는 값

웹은 최초 발급이나 명시적 재발급 때만 다음 값을 복사할 수 있습니다. 키 원문은 다시 조회할 수 없습니다.

- **공용 단축어**는 `<projectId>|<shortcutCredential>` 한 줄을 받습니다. 프로젝트 ID는 현재 가계부의 Firebase ID이며, 공개본은 `demo-`로 시작하는 ID를 제외합니다. 키는 `hca-shortcut.v1.<UUIDv4>.<43자 base64url>` 형식입니다. 단축어는 `https://asia-northeast3-<projectId>.cloudfunctions.net/addExpenseFromMessage`를 구성하고 키를 `Authorization: Bearer <shortcutCredential>` 헤더에만 넣습니다.
- **기존 단축어**는 `Bearer <shortcutCredential>` 전체를 받습니다. 기존 설치를 유지하면 키를 재발급할 필요가 없습니다. 재발급하면 이전 키는 즉시 사용할 수 없습니다.

두 방식 모두 `shortcut-payment.v1`과 `message`를 JSON으로 POST합니다. `[가계부 연결 확인]` 입력에 대한 HTTP 204는 서버 인증 성공을 확인합니다. 실제 iPhone의 앱 선택 유지, 자동화 권한과 결제 수신은 별도로 확인합니다.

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

## 앱 알림 일회성 진단

- 기본값은 꺼짐입니다. 사용자 요청 시 서버 운영자가 해당 가구의 거절된 앱 알림 receipt와 활성 키를 확인한 뒤 `households/{householdId}/shortcutNotificationDiagnostics/{SHA256(credentialId)}` 문서를 생성합니다. 필드는 제목을 제외하고 공백과 보이지 않는 서식 문자를 제거한 8자 이상의 테스트 문구 `expectedText`와 생성 후 최대 2시간 이내인 Firestore Timestamp `expiresAt`입니다. 키 원문은 사용하지 않습니다.
- 같은 키로 지정한 문구가 포함된 알림을 다시 전송하면 민감 문구를 검사한 뒤 한 번만 `rawMessage`, `requestedAt`, `parserRejectionCode`를 기록합니다. 기존 처리 결과와 거래는 바뀌지 않습니다. 진단 전의 원문은 복구할 수 없습니다.
- 클라이언트 접근은 금지합니다. 확인 후 문서를 삭제하면 즉시 종료됩니다. 만료 후 추가 수집은 차단하며 Firestore TTL의 실제 삭제는 지연될 수 있습니다.

# iOS 단축어 런타임 구성

이 문서는 [상세 설계](design.md)의 배포 구성과 영속 경계를 구체화합니다.

## 비밀과 설치 템플릿

- `SHORTCUT_CREDENTIAL_PEPPER`는 Firebase Secret으로 주입하는 32바이트 이상의 임의값입니다. 서버는 일회용 코드와 결제 전송용 키의 원문을 Firestore·명령 영수증·로그에 남기지 않고 각각 `HMAC-SHA-256` 결과로 검증합니다.
- 웹 빌드 시 `NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL`에 **이 프로젝트의 서버 주소를 고정한 새 공유본**의 iCloud URL을 지정합니다. 형식은 `https://www.icloud.com/shortcuts/<32자리 16진수>`입니다. [공유본 제작 절차](../../../../../../tools/ios-shortcut/README.md)에 따라 연결 대상과 앱 선택을 확인한 뒤 설정하세요. 설치 링크에 코드나 키를 넣지 않습니다.
- 값이 비었거나 형식이 잘못됐거나 [기존 공용본](https://www.icloud.com/shortcuts/522229343a564c02b97a837149c583d6)과 같으면 웹은 기존 복사 방식만 제공합니다. `demo-` 프로젝트에서는 설치를 차단합니다.
- 서버의 `SHORTCUT_INSTALL_URL`은 기존 키 발급에 필요한 별도 설정입니다. 이 값을 바꿔도 웹의 자동 연결 화면이 켜지지 않습니다.
- `SHORTCUT_CREDENTIAL_KEY_VERSION`은 현재 hash key 운용 버전을 식별합니다.

배포 전 Secret은 다음과 같이 별도로 등록합니다. 값 자체는 저장소나 명령 기록에 남기지 않습니다.

```powershell
firebase functions:secrets:set SHORTCUT_CREDENTIAL_PEPPER
```

## 자동 연결용 공유본

1. 단축어 이름은 `가계부 결제 자동등록`으로 유지합니다. 설치 질문과 문자 수신 조건은 두지 않습니다. 앱 알림 목록에는 경기지역화폐를 포함합니다.
2. 로그인한 가구원이 자동 연결 또는 다시 연결을 누르면 웹이 `shortcut.prepare-connection.v1`을 호출합니다. 최초 요청은 `{}`, 다시 연결은 `{currentCredentialId, expectedVersion}`입니다. 응답은 `{kind: "prepared", code, expiresAt}`이며 같은 명령을 재전송하면 `{kind: "alreadyPrepared"}`만 받습니다.
3. 웹은 `shortcuts://run-shortcut`으로 설치된 단축어에 5분간 유효한 `hca-link.v1.<43자 base64url>` 코드만 전달합니다. 결제 전송용 키를 클립보드나 실행 URL에 넣지 않습니다.
4. 단축어에서 사용자가 확인하면 고정된 `https://asia-northeast3-<projectId>.cloudfunctions.net/addExpenseFromMessage`에 `Authorization: Bearer <일회용 코드>`와 JSON 본문 `{"contractVersion":"shortcut-connection.v1"}`을 POST합니다. 교환 성공 시 HTTP 200의 `text/plain` 본문으로 받은 결제 전송용 키를 단축어 전용 저장소에 저장합니다. 이 값은 같은 Apple 계정의 기기 간에 iCloud로 동기화될 수 있습니다.
5. 교환에 성공할 때만 기존 키를 폐기합니다. 단축어는 새 키를 저장소에서 다시 읽어 `[가계부 연결 확인]`을 전송합니다. 웹은 새 활성 키의 사용 기록을 확인합니다. 코드가 만료됐거나 교환 응답을 잃은 경우 가계부에서 새로 연결하세요. 서버는 키 원문을 다시 제공하지 않습니다.

## 기존 공용본과 결제 전송

기존 공용본은 최초 발급 또는 명시적 재발급 직후 복사된 `<projectId>|<shortcutCredential>` 한 줄을 설치 질문에 붙여 넣습니다. 첫 텍스트가 `SETUP`으로 남으면 전송할 수 없습니다. 기존 방식의 재발급은 즉시 이전 키를 폐기합니다. 이미 설치된 문자 자동화는 키가 유효한 동안 계속 동작합니다.

두 방식 모두 결제 요청에는 `Authorization: Bearer <shortcutCredential>`을 사용합니다. 키는 `hca-shortcut.v1.<UUIDv4>.<43자 base64url>` 형식입니다. 같은 함수로 `shortcut-payment.v1`과 `message`를 JSON으로 POST합니다. 기존 `[가계부 연결 확인]` 메시지의 HTTP 204는 전송용 키 인증 성공만 뜻합니다. 실제 알림 수신과 자동화 실행은 iPhone에서 확인합니다.

## HTTP 경계

- `SHORTCUT_CORS_ORIGINS`는 쉼표로 구분한 HTTPS origin allowlist이며 `*`는 허용하지 않습니다. Origin이 없는 iOS Shortcut 요청은 Bearer 검증을 그대로 거치고, CORS 성공을 인증으로 취급하지 않습니다.
- body·message·idempotency key 상한은 `SHORTCUT_MAX_BODY_BYTES`, `SHORTCUT_MAX_MESSAGE_CHARS`, `SHORTCUT_MAX_IDEMPOTENCY_KEY_CHARS`로 조정합니다.
- IP/credential 분당 한도와 credential 일일 quota는 `SHORTCUT_IP_REQUESTS_PER_MINUTE`, `SHORTCUT_CREDENTIAL_REQUESTS_PER_MINUTE`, `SHORTCUT_CREDENTIAL_REQUESTS_PER_DAY`로 조정합니다.
- 수치가 누락되면 유한한 기본값을 사용하고 0·음수·무한대는 함수 시작 단계에서 거부합니다.

## 영속성과 호환 이름

- `households/{householdId}/shortcutConnections/{subjectHash}`에 코드의 `codeHash`, 사용자·가구 정보, 기존 키 ID와 버전, 만료 시각을 저장합니다. 배포 시 `shortcutConnections` 컬렉션 그룹의 `codeHash` 조회 인덱스와 `expiresAt` TTL을 설정합니다. TTL로 문서를 지우기 전에도 만료된 코드는 거부합니다. 새 코드로 대기 건을 교체하면 이전 코드는 즉시 무효입니다.
- HTTP idempotency receipt와 rate counter는 각각 `shortcutHttpReceipts`, `shortcutIngressCounters`에 저장하며 `expiresAt` TTL로 정리합니다.
- credential 발급 receipt에는 credential ID·version만 저장하고 원문을 저장하지 않습니다.
- 외부 함수 이름 `addExpenseFromMessage`는 호환성을 위해 유지하지만 구현은 `firebaseShortcutHttp` composition root입니다.
- body의 `householdId`·`createdBy` 계열 필드는 호환 입력으로 읽더라도 Actor 결정에는 사용하지 않습니다.

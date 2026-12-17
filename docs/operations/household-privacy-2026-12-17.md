# 가구별 금융 정보 보호

## 적용 범위

가구별 설정은 서버에서 관리한다. 기존 가구는 해당 가구를 직접 이관할 때만 바뀐다. `operations/householdPrivacy`의 `version: 1, encryptNewHouseholds: true`는 설정 이후 Google 가입이나 관리자 생성으로 새로 생긴 가구에 적용한다. 초대 가입은 원래 가구 설정을 유지한다. 독립 설치에서 설정 문서가 없으면 기존 저장 방식으로 작동한다.

- Firestore에서 금액, 가맹점, 메모, 태그, 거래별 결제 수단, 예산, 잔액, 평가액, 수량, 평단가, 배당 총액과 해당 내용이 담긴 처리 결과 및 이관 사본을 보호한다. 구체적인 범위는 [필드 정책](../../functions/src/adapters/firebase/privacy/fieldPolicy.ts)을 따른다.
- 가구·구성원 식별자, 일부 날짜와 분류, 등록 카드, 증권 코드, 자동 처리 일정, 조회·중복 방지 식별자, 상태와 버전 등은 조회할 수 있다. 파서가 거절한 원문은 예외로 최초 서버 수신부터 72시간 동안 진단에 쓴다. 해당 가구의 `privacyExpiresAt`이 지나면 Rules에서 접근을 막으며 Firestore TTL이 비동기로 삭제한다. 일반 가구의 기존 보관 정책은 유지한다.
- 운영 서버는 실제 처리에 필요한 값을 복호화한다. 서버 권한을 가진 운영자가 의도적으로 조회하거나 서버 코드를 바꾸는 상황까지 막을 수는 없다. 사용 기기의 캐시, 잠금 화면의 알림과 사용자가 따로 저장한 사본에는 이 정책이 적용되지 않는다.
- 관리자는 보호 가구의 금융 내역, 개인별 상세 기록, 구 가입 키를 대리 조회할 수 없다. 본인이 활성 가구원이면 일반 가구원으로 접근한다. 가구 목록과 기본 운영 통계, 가구 삭제·복구는 유지한다.

## 키와 읽기·쓰기

서울 리전의 소프트웨어 대칭 키 `household-privacy/household-storage`에 배포된 함수 실행 계정별로 키 단위 암복호화 권한을 부여한다. 키 버전을 폐기하면 가구와 백업을 복구할 수 없으므로 기존 버전을 유지한다. 가구 문서에는 무작위 32바이트 키를 Cloud KMS로 감싼 결과와 `encryptionVersion: 1`만 추가한다. 서버는 복호화된 가구 키를 인스턴스당 최대 128개, 최대 5분 동안 메모리에만 둔다.

각 필드는 매번 새 salt와 IV로 HKDF-SHA256 및 AES-256-GCM을 사용한다. 가구·문서·필드가 다르거나 키 조회가 실패하면 처리하지 않는다. 웹은 Firestore의 원본 커서와 변경 구독을 유지하고 가구원 전용 `privacy.open-fields.v1`으로 한 번에 최대 100건을 연다. 웹 명령은 `readModelVersion`을 전달한다. 기존 Android 퀵에딧은 서버 조회 결과를 사용한다. 보호 가구의 취소는 원승인 검색 기간 내에서 금액·통화를 비교한다.

## 배포와 이관

1. [릴리스 절차](firebase-release-runbook.md)로 세 Functions, Rules, 인덱스를 배포하고 기본 smoke를 확인한다. 그 다음 지원 웹을 배포한다. 두 버전 모두 확인하기 전에는 보호 설정을 켜지 않는다.
2. Node 22에서 서버를 빌드하고 `HH_PROJECT`에 로컬 설정과 일치하는 프로젝트, `HH_TARGET_NAME`에 이관할 활성 가구의 정확한 이름을 넣는다. 운영 권한이 있는 계정만 실행한다. 일치하는 가구가 한 곳이어야 한다. 가구 키·백업에는 고유 ID를 사용한다.
3. 저장소 밖의 새 백업 파일을 정한다. `prepare`는 이관할 원본과 감싼 가구 키를 별도 암호화 파일로 저장하고 다시 열어 원본과 대조한다. 진단 원문은 백업하지 않는다. 이 파일은 이번 이관 범위의 복구 자료다. 가구원이나 인증 정보를 포함한 전체 프로젝트 백업으로 사용할 수 없다.

```powershell
node functions/scripts/household-privacy.mjs prepare $backup
node functions/scripts/household-privacy.mjs check-backup $backup
node functions/scripts/household-privacy.mjs apply $backup
node functions/scripts/household-privacy.mjs verify
node functions/scripts/household-privacy.mjs enable-new
```

4. `apply`는 가구의 키 등록 후 문서 버전을 대조하며 120건 단위로 바꾼다. 변환된 문서는 다시 열어 원본 값과 비교한다. 동시 수정은 덮어쓰지 않는다. 중단 시 키를 유지하고 같은 파일로 재개한다. 평문 변경이 남으면 새 파일로 남은 자료만 다시 준비한다. `verify`는 가구와 전역 컬렉션을 다시 확인한다. `enable-new`는 보호 대상 문서가 모두 변환된 경우에만 신규 가구 설정을 켠다.
5. 장애 시 신규 적용은 설정의 `encryptNewHouseholds`만 false로 바꿔 중지한다. 이미 이관한 가구의 키를 지우거나 보호 코드를 지원하지 않는 버전으로 복귀하지 않는다. `check-backup`은 운영 문서를 덮어쓰지 않고 백업을 메모리에서 복원해 검증한다. 복구할 때는 당시 버전 이후의 변경을 대조한 뒤 개별 문서만 보호된 저장 경로로 복원한다.
6. 별도 구형 운영 스크립트의 로컬 계획 파일과 내보내기 파일에는 복호화한 값이 포함될 수 있다. 접근을 제한하며 저장소에 추가하지 않는다.

## 검증

Firestore 에뮬레이터에서 `node --test functions/scripts/household-privacy.test.mjs`로 암호화 백업, 타 가구 거절, 동시 갱신, 재개를 확인한다. Functions 통합 검사에서는 결제, 취소, 정기 지출, 자산, 배당과 관리자 접근을 검증한다. 웹의 `household-privacy.spec.ts`는 신규 가입, 실제 변경·검색, 구버전 저장 차단 및 외부 접근 거절을 검증한다. 외부 키 서비스는 로컬 테스트에서만 대체한다.

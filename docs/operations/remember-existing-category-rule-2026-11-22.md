# 기존 가맹점 규칙의 카테고리 기억하기 수정

## 원인

지출 편집의 `rememberForNextTime`은 정상 전달됐지만 서버의 `rememberExistingTransactionMutation`이 같은 정규화 원 가맹점의 exact 규칙을 찾으면 `writes: false`와 `Updated`를 반환했습니다. 따라서 거래만 수정되고 규칙·version·수집 Projection은 이전 상태로 남았습니다. 기존 Adapter·E2E도 이 잘못된 동작을 기대하고 있었습니다.

## 계약과 변경

- `MER-005`·`T-MER-006`: 기억하기를 선택하면 기존 exact 규칙의 카테고리를 선택값으로 갱신하고 활성화합니다. 새 규칙을 중복 생성하지 않고 ID·키워드·가맹점명/메모 치환을 보존합니다. 쉼표로 묶인 exact 키워드는 한 규칙이므로 같은 카테고리를 공유합니다.
- 기존 `updateMerchantRuleMutation`을 사용해 version과 수집 Projection 무효화를 원래의 Firestore transaction 안에서 반영합니다. 지출·규칙 저장의 원자성, 지출 expectedVersion, 권한·멱등성은 유지합니다.
- 기억 미선택이면 규칙은 그대로 둡니다. 이미 활성·동일 카테고리이면 불필요한 규칙 쓰기를 생략합니다. exact가 없을 때 원 가맹점 exact를 만드는 동작과 다른 매칭 유형의 선택 정책은 유지합니다.
- 운영 지출·규칙을 일괄 보정하지 않습니다. 배포 후 사용자가 기억하기를 선택하는 저장부터 적용됩니다.

## 검증

- 수정 전 Adapter 회귀에서 활성·비활성 기존 exact 2건이 실패했습니다. 규칙 category가 `etc`, version이 7로 남아 있었습니다.
- 수정 후 Node 22에서 관련 Command·Adapter 47개 통과: 기존 exact/OR 갱신, 가맹점·메모 보존, 비활성 재사용, 중복 생성 방지, 멱등 재전송, 기억 미선택·동일값 무변경, commit 실패 전체 rollback.
- Functions TypeScript 검사와 architecture 43개 통과.
- 실제 Auth/Firestore/Functions Emulator·production Web·Chromium E2E에서 설정 규칙 생성 → 원문 수집 → 지출 수정·기억 선택 → 다음 원문의 새 카테고리, 설정 화면 반영, 기억 미선택 및 새 exact 생성을 확인했습니다. 첫 실행은 로컬 Node 24에서 통과했고 배포와 같은 Node 22에서도 통과했습니다(검사 24.0초).

로그: `%TEMP%/household-remember-rule-{before,unit-node22,types,prepare,e2e,e2e-node22}-20261122.log`.

## 배포 범위

Firebase 세 codebase가 대상입니다. 요청·응답 형식은 유지되며 Web·APK 실행 코드 변경은 없습니다. GitHub CLI 기존 인증은 401로 거부되어 재인증을 요청했습니다. 검증한 clean commit에서 기존 배포 wrapper·기본 smoke를 사용합니다.

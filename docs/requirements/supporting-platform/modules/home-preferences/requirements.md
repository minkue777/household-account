# 홈·환경설정 모듈 요구사항

> 상위 Bounded Context: 없음 — [지원·읽기·플랫폼 영역](../../requirements.md)  
> 아키텍처 역할: Read Composition / Preferences  
> 상세 설계: [모듈 상세 설계](design.md)  
> 상태와 테스트 표기 규칙은 [공통 요구사항 규약](../../../governance/conventions.md)을 따릅니다.  
> 이 문서는 `HOME-*`, `THEME-*` 요구사항의 단일 소유 문서입니다.

## 1. 책임

지출 홈에 가구별 카드 두 개를 표시하고 수입 홈에 월·연 수입을 표시합니다.

## 2. 범위

월 지출, 월 잔여 예산, 연 지출을 지원합니다. 사용자용 카드 구성 화면은 없습니다.

## 3. 소유 데이터

가구별 좌우 카드 유형과 버전을 관리합니다. 금액은 원장과 카테고리에서 계산합니다.

## 4. 공개 계약

활성 가구원의 변경 요청은 [홈 설정 설계](design.md)를 따릅니다.

## 5. 요구사항

| ID | 상태 | 요구사항 | 경계·예외 | 근거 | 테스트 |
|---|---|---|---|---|---|
| HOME-001 | 현재 명세 | 홈 요약은 가구 문서에 저장된 구성 또는 기본값에 따라 월 잔여 예산, 월 지출, 연 지출 중 두 항목을 표시한다. | 현재 저장된 구성을 읽지만 이를 변경하는 사용자 UI는 없다. 수입은 월·연 합계를 계산한다. | [BalanceCards](../../../../../web/src/components/BalanceCards.tsx), [household types](../../../../../web/src/types/household.ts) | U, UI |
| HOME-002 | 현재 명세 | 이전 잔액 카드가 어느 한쪽에 있으면 왼쪽 월 지출, 오른쪽 월 잔여 예산을 표시한다. | 예전 잔액 설정은 조회나 자동 저장을 유발하지 않는다. | [설계](design.md) | U, UI |
| HOME-003 | 결함 | 각 홈 카드 원천의 유효한 0원, `NoData`, 조회 failure를 보존하고 일부 원천이 실패해도 이를 0원·빈 성공으로 표시하지 않는다. | 홈 요약은 요청 시 Canonical Query 결과로 계산하며 별도 freshness 상태나 영속 Projection을 만들지 않는다. 실패한 카드와 정상 카드를 독립 표시하되 전체 조회의 partial 상태를 명시한다. | [BalanceCards](../../../../../web/src/components/BalanceCards.tsx), [expenseService](../../../../../web/src/lib/expenseService.ts), [DEC-048](../../../governance/decisions.md#dec-048) | U, C, UI |
| HOME-004 | 목표 명세 | 설정의 홈 카드 구성 화면에서 모든 활성 가구원이 왼쪽·오른쪽 카드를 월 잔여 예산·월 지출·연 지출 중 서로 다른 두 유형으로 선택해 가구 공통 설정으로 저장할 수 있다. | 기본값은 왼쪽 `X월 지출`·오른쪽 `X월 잔여 예산`이다. 같은 유형 두 개, 지원하지 않는 유형, stale version은 write 0건으로 거부한다. 기존에 저장된 중복 구성은 읽기 호환으로 그대로 표시하고 자동 보정하지 않지만, 다음 저장에서는 서로 다른 유형을 필수로 한다. | [BalanceCards](../../../../../web/src/components/BalanceCards.tsx), [household types](../../../../../web/src/types/household.ts), [DEC-061](../../../governance/decisions.md#dec-061) | U, I, UI |
| THEME-001 | 현재 명세 | default, warm, forest, ocean, mono 중 유효한 저장값을 복원하고 설정에는 테마 메뉴를 노출하지 않는다. | 잘못된 저장값은 무시한다. | [ThemeContext](../../../../../web/src/contexts/ThemeContext.tsx) | U, UI |

## 6. 모듈 결함

HOME-003의 일부 원천 실패 표시를 별도로 검증합니다.

## 7. 관련 결정

[DEC-061](../../../governance/decisions.md#dec-061)의 저장 충돌 정책을 따릅니다.

## 8. 모듈 테스트 시나리오

| ID | 상태 | 시나리오 | 연결 |
|---|---|---|---|
| T-HOME-001 | 목표 | 월 지출·예산의 0원과 조회 실패를 구분한다. | HOME-003 |
| T-HOME-002 | 목표 | 중복·권한 오류·버전 충돌은 쓰지 않고 정상 변경과 재시도는 한 번만 반영한다. | HOME-001, HOME-004 |
| T-HOME-003 | 현재 | 저장한 좌우 순서와 월·연 수입을 표시한다. | HOME-001, HOME-003 |
| T-HOME-004 | 현재 | 과거 잔액 카드 구성은 월 지출과 잔여 예산으로 표시한다. | HOME-002 |
| T-THEME-001 | 목표 | 5개 유효 값·unknown·storage 읽기/쓰기 실패·DOM 실패·SSR hydration / 테마 복원·변경 / deterministic default와 유효 테마만 적용하며 unknown은 다시 저장하지 않고 DOM 성공 뒤에만 저장 | THEME-001 |

## 9. 코드 근거

[홈 카드](../../../../../web/src/components/BalanceCards.tsx) · [홈 설정](../../../../../functions/src/platform/home-preferences/domain/homeSummary.ts)

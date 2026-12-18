import { resolveHomeSummaryConfig } from '@/features/home-preferences/application/homeSummaryConfig';
import { DEFAULT_HOME_SUMMARY_CONFIG } from '@/types/household';

describe('홈 요약 기본 카드 계약', () => {
  it.each([
    { leftCard: 'localCurrencyBalance', rightCard: 'monthlySpent' },
    { leftCard: 'monthlyRemainingBudget', rightCard: 'LOCAL_CURRENCY_BALANCE' },
  ])('[T-HOME-004][HOME-002] 이전 가구 설정에 잔액이 있으면 양쪽을 모두 기본값으로 복구한다 ($leftCard)', config => {
    expect(resolveHomeSummaryConfig(config)).toEqual(DEFAULT_HOME_SUMMARY_CONFIG);
  });

  it('저장된 설정이 없으면 X월 지출과 X월 잔여 예산을 표시한다', () => {
    expect(DEFAULT_HOME_SUMMARY_CONFIG).toEqual({
      leftCard: 'monthlySpent',
      rightCard: 'monthlyRemainingBudget',
    });
  });
});

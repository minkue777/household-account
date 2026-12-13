'use client';

import { useCallback, useState, useSyncExternalStore } from 'react';
import { getHomePreferencesSnapshot, subscribeToHomePreferencesDocument } from '@/platform/read-model/homePreferencesReadModel';
import { getClientSessionScope } from '@/composition/clientSessionScope';
import { useHousehold } from '@/contexts/HouseholdContext';
import { DEFAULT_HOME_SUMMARY_CONFIG, type HomeSummaryCardKey } from '@/types/household';

const canonical: Record<string, HomeSummaryCardKey> = {
  LOCAL_CURRENCY_BALANCE: 'localCurrencyBalance', MONTHLY_REMAINING_BUDGET: 'monthlyRemainingBudget',
  MONTHLY_EXPENSE: 'monthlySpent', YEARLY_EXPENSE: 'yearlySpent',
};
export function useHomePreferences() {
  const { household, householdKey, remoteReadEpoch = 0 } = useHousehold();
  const fallback = household?.homeSummaryConfig ?? DEFAULT_HOME_SUMMARY_CONFIG;
  const scope = getClientSessionScope();
  const [error, setError] = useState(false);
  const subscribe = useCallback((notify: () => void) => {
    if (!householdKey) return () => {};
    let active = true;
    setError(false);
    const unsubscribe = subscribeToHomePreferencesDocument(householdKey, value => {
      if (process.env.NEXT_PUBLIC_E2E_TEST_MODE === 'true') console.debug('home-preferences-read', JSON.stringify({
        stage: 'hook', active, version: Number.isSafeInteger(value?.aggregateVersion) ? value?.aggregateVersion : null,
      }));
      if (!active) return;
      setError(false);
      notify();
    }, () => { if (active) setError(true); });
    return () => { active = false; unsubscribe(); };
  }, [householdKey, remoteReadEpoch, scope]);
  const snapshot = useSyncExternalStore(subscribe, () => getHomePreferencesSnapshot(householdKey), () => undefined);
  const ready = snapshot !== undefined;
  const data = snapshot ?? {};
  const version = !ready ? undefined : Number.isSafeInteger(data.aggregateVersion) ? data.aggregateVersion : household?.homeSummaryConfigVersion ?? 0;
  if (process.env.NEXT_PUBLIC_E2E_TEST_MODE === 'true') console.debug('home-preferences-read', JSON.stringify({
    stage: 'render', ready, version,
  }));
  return {
    configuration: { leftCard: canonical[data.left] ?? fallback.leftCard, rightCard: canonical[data.right] ?? fallback.rightCard },
    version, ready, error,
    selectedType: typeof data.selectedLocalCurrencyType === 'string' ? data.selectedLocalCurrencyType : household?.selectedLocalCurrencyType,
  };
}

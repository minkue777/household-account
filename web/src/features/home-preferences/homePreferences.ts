'use client';

import { useCallback, useState, useSyncExternalStore } from 'react';
import { getHomePreferencesSnapshot, subscribeToHomePreferencesDocument } from '@/platform/read-model/homePreferencesReadModel';
import { getClientSessionScope } from '@/composition/clientSessionScope';
import { useHousehold } from '@/contexts/HouseholdContext';
import { resolveHomeSummaryConfig } from './application/homeSummaryConfig';

export function useHomePreferences() {
  const { household, householdKey, remoteReadEpoch = 0 } = useHousehold();
  const fallback = household?.homeSummaryConfig;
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
  const configuration = resolveHomeSummaryConfig(data, fallback);
  const version = !ready ? undefined : Number.isSafeInteger(data.aggregateVersion) ? data.aggregateVersion : household?.homeSummaryConfigVersion ?? 0;
  if (process.env.NEXT_PUBLIC_E2E_TEST_MODE === 'true') console.debug('home-preferences-read', JSON.stringify({
    stage: 'render', ready, version,
  }));
  return {
    configuration, version, ready, error,
  };
}

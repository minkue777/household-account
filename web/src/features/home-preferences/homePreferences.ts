'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { getHomePreferencesSnapshot, subscribeToHomePreferencesDocument } from '@/platform/read-model/homePreferencesReadModel';
import { subscribeAndroidBalance } from '@/platform/read-model/firestoreReadModel';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import type { TransactionType } from '@/types/expense';
import { useHousehold } from '@/contexts/HouseholdContext';
import { resolveHomeSummaryConfig } from './application/homeSummaryConfig';

function useAndroidBalance(viewer: ClientSessionScope | undefined, epoch: number) {
  const [balance, setBalance] = useState<{ viewer: ClientSessionScope; epoch: number; amount: number }>();
  useEffect(() => {
    setBalance(undefined);
    if (!viewer) return;
    return subscribeAndroidBalance(viewer, amount => {
      setBalance(amount === undefined ? undefined : { viewer, epoch, amount });
    });
  }, [viewer, epoch]);
  return balance && balance.viewer === viewer && balance.epoch === epoch ? balance.amount : undefined;
}

export function useHomePreferences(transactionType?: TransactionType) {
  const { household, householdKey, remoteReadEpoch = 0, isAuthenticated, isSessionVerified,
    currentMember, adminHouseholdView } = useHousehold();
  const fallback = household?.homeSummaryConfig;
  const scope = getClientSessionScope();
  const viewer = transactionType === 'expense' && household?.devicePilot && household.protectedHome
    && isAuthenticated && isSessionVerified && !adminHouseholdView
    && scope?.accessMode === 'member' && !isClientSessionWriteBlocked(scope)
    && scope.householdId === householdKey && scope.householdId === household.id
    && scope.memberId === currentMember?.id && scope.memberId === household.androidBalanceViewerId ? scope : undefined;
  const androidBalance = useAndroidBalance(viewer, remoteReadEpoch);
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
    configuration, version, ready, error, androidBalance,
  };
}

import { getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { isClientStartupInProgress, recordClientStartupTiming } from '@/platform/performance/clientStartupDiagnostics';
import { Platform } from '@/lib/utils/platform';
import { isAndroidHostAvailable } from '@/platform/android-host/androidHostBridge';
import type { ProtectedHomeMonth } from '@/platform/functions-api/householdQueryContract';
import { readProtectedHome } from './protectedHome';

type Source = 'ledger' | 'categories' | 'currencyPreferences' | 'currencyBalances';
const attempted = new Set<Source>();

/** Publish the server read before starting the watch, so an older watch cannot undo it. */
export function subscribeWithInitialHomeRead<T>(options: {
  source: Source;
  scope: Readonly<ClientSessionScope> | undefined;
  read: (home?: ProtectedHomeMonth) => Promise<T>;
  publish: (value: T) => void;
  listen: (initial?: T) => () => void;
}): () => void {
  const { source, scope } = options;
  const isAndroid = isAndroidHostAvailable();
  if (!scope || (!Platform.isIOSPWA() && !isAndroid) || !isClientStartupInProgress() || window.location.pathname !== '/' || attempted.has(source)) {
    return options.listen();
  }
  attempted.add(source);
  let active = true;
  let unsubscribe: (() => void) | undefined;
  const current = () => active && getClientSessionScope() === scope;
  const startLive = (initial?: T) => {
    if (current()) unsubscribe = options.listen(initial);
  };
  const fallback = () => {
    if (!current()) return;
    recordClientStartupTiming(`${source}InitialReadFallback`);
    startLive();
  };
  recordClientStartupTiming(`${source}InitialReadStarted`);
  // The SDK cannot abort this read. Cancellation permanently ignores its result.
  void Promise.resolve().then(() => {
    if (!current()) return;
    const home = source === 'currencyPreferences' ? undefined : readProtectedHome(scope);
    return home ? home.then(result => current() ? options.read(result) : undefined) : options.read();
  }).then(value => {
    if (!current() || value === undefined) return;
    recordClientStartupTiming(`${source}InitialReadCompleted`);
    try {
      recordClientStartupTiming(`${source}InitialReadReceived`);
      options.publish(value);
    } catch {
      fallback();
      return;
    }
    startLive(value);
  }, () => {
    if (!current()) return;
    recordClientStartupTiming(`${source}InitialReadFailed`);
    fallback();
  });
  return () => {
    active = false;
    unsubscribe?.();
  };
}

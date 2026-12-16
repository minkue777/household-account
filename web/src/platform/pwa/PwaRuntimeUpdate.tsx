'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppDialog } from '@/contexts/AppDialogContext';
import { isAndroidHostAvailable } from '@/platform/android-host/androidHostBridge';
import { COMMAND_UPDATE_REQUIRED_EVENT, COMMAND_UPDATE_REQUIRED_MESSAGE } from '@/platform/functions-api/commandUpdateRequired';
import { scheduleAfterWebFirstLedgerPaint } from '@/platform/performance/webStartupPerformance';
import { ensurePwaServiceWorker, reloadPwaWindow } from './browserServiceWorker';

type Editable = HTMLElement;
function valueOf(element: Editable): string {
  if (element instanceof HTMLInputElement) return `${element.value}\u0000${element.checked}`;
  if (element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement) return element.value;
  return element.dataset.pwaDraftValue ?? element.textContent ?? '';
}
function editable(target: EventTarget | null): target is Editable {
  return target instanceof HTMLInputElement || target instanceof HTMLSelectElement
    || target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable);
}

export function PwaRuntimeUpdate() {
  const { showConfirm, showAlert } = useAppDialog();
  const [waiting, setWaiting] = useState<{ worker: ServiceWorker; version: string }>();
  const [failed, setFailed] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'requesting' | 'ready'>('idle');
  const dirty = useRef(new WeakMap<Editable, string>());
  const requested = useRef<{ worker: ServiceWorker; approved: Map<Editable, string>; dispose: () => void }>();
  const registration = useRef<ServiceWorkerRegistration>();
  const retryCheck = useRef<() => void>();
  const confirming = useRef(false);
  const mounted = useRef(false);
  const reloaded = useRef(false);
  const updateRequired = useRef<Event>();

  useEffect(() => {
    const notify = (event: Event) => {
      updateRequired.current = event;
      void showAlert(COMMAND_UPDATE_REQUIRED_MESSAGE, '앱 갱신 필요');
      if (!isAndroidHostAvailable()) retryCheck.current?.();
    };
    window.addEventListener(COMMAND_UPDATE_REQUIRED_EVENT, notify);
    return () => window.removeEventListener(COMMAND_UPDATE_REQUIRED_EVENT, notify);
  }, [showAlert]);

  const currentInputs = useCallback(() => {
    const inputs = new Map<Editable, string>();
    // 닫은 모달의 입력과 DOM은 붙잡지 않고 실제 갱신 시점에 열린 입력만 대조합니다.
    const editableFields = 'input, select, textarea, [contenteditable], [data-pwa-draft-value]';
    document.querySelectorAll<Editable>(editableFields).forEach(element => {
      const initial = dirty.current.get(element);
      if (initial === undefined) return;
      const value = valueOf(element);
      if (element.dataset.pwaDraftValue === undefined || value !== initial) inputs.set(element, value);
    });
    return inputs;
  }, []);
  const failedActivation = () => {
    requested.current?.dispose();
    requested.current = undefined;
    setPhase('idle');
    setWaiting(undefined);
    setFailed(true);
  };
  const controllerChanged = useCallback(() => {
    const request = requested.current;
    if (!request || reloaded.current || navigator.serviceWorker.controller !== request.worker
      || request.worker.state !== 'activated') return;
    if (updateRequired.current || Array.from(currentInputs()).some(([element, value]) => request.approved.get(element) !== value)) {
      setPhase('ready');
      return;
    }
    reloaded.current = true;
    request.dispose();
    reloadPwaWindow();
  }, [currentInputs]);

  useEffect(() => {
    if (process.env.NODE_ENV === 'development' || !('serviceWorker' in navigator)) return;
    mounted.current = true;
    let cancelled = false;
    let lastCheck = 0;
    let installing: ServiceWorker | null = null;
    let stopDiscovery: (() => void) | undefined;
    const baselines = new WeakMap<Editable, string>();
    const remember = (event: Event) => {
      if (editable(event.target) && !baselines.has(event.target)) baselines.set(event.target, valueOf(event.target));
    };
    const changed = (event: Event) => {
      if (!editable(event.target)) return;
      const original = baselines.get(event.target);
      // A programmatically dispatched change without focus is conservatively dirty.
      if (original === undefined || original !== valueOf(event.target)) dirty.current.set(event.target, original ?? '');
      else dirty.current.delete(event.target);
    };
    // Button groups expose their actual draft value. Capture its baseline before React handles the click.
    const rememberSelection = (event: Event) => {
      const group = event.target instanceof Element && event.target.closest<HTMLElement>('[data-pwa-draft-value]');
      if (group && !dirty.current.has(group)) dirty.current.set(group, valueOf(group));
    };
    const discoverWaiting = () => {
      const worker = registration.current?.waiting;
      if (!worker || worker.state !== 'installed') return;
      stopDiscovery?.();
      const channel = new MessageChannel();
      const close = () => {
        window.clearTimeout(timeout);
        channel.port1.close();
        channel.port2.close();
        stopDiscovery = undefined;
      };
      const timeout = window.setTimeout(() => {
        close();
        if (!cancelled && registration.current?.waiting === worker && worker.state === 'installed') {
          setFailed(true);
        }
      }, 3_000);
      stopDiscovery = close;
      channel.port1.onmessage = event => {
        close();
        if (!cancelled && registration.current?.waiting === worker && worker.state === 'installed'
          && event.data?.type === 'UPDATE_AVAILABLE' && typeof event.data.workerVersion === 'string') {
          setWaiting({ worker, version: event.data.workerVersion });
        }
      };
      try { worker.postMessage({ type: 'GET_WORKER_VERSION' }, [channel.port2]); }
      catch { close(); if (!cancelled) setFailed(true); }
    };
    const updateFound = () => {
      const worker = registration.current?.installing ?? null;
      if (worker === installing) return;
      installing?.removeEventListener('statechange', discoverWaiting);
      installing = worker;
      installing?.addEventListener('statechange', discoverWaiting);
    };
    const check = () => {
      if (Date.now() - lastCheck < 15 * 60 * 1000) return;
      lastCheck = Date.now();
      setFailed(false);
      void ensurePwaServiceWorker().then(async value => {
        if (cancelled) return;
        if (registration.current !== value) {
          registration.current?.removeEventListener('updatefound', updateFound);
          registration.current = value;
          value.addEventListener('updatefound', updateFound);
        }
        // register가 끝나기 전에 updatefound가 발생한 설치도 놓치지 않습니다.
        updateFound();
        discoverWaiting();
        await value.update();
      }).catch(() => { if (!cancelled) setFailed(true); });
    };
    retryCheck.current = () => { lastCheck = 0; check(); };
    const cancelScheduled = scheduleAfterWebFirstLedgerPaint(() => {
      if (cancelled) return;
      if (isAndroidHostAvailable()) {
        void navigator.serviceWorker.getRegistrations().then(registrations => Promise.all(
          registrations.filter(value => [value.active, value.waiting, value.installing].some(worker =>
            worker && ['/sw.js', '/firebase-messaging-sw.js'].includes(new URL(worker.scriptURL).pathname)))
            .map(value => value.unregister())
        )).catch(() => {});
        return;
      }
      window.addEventListener('focus', check);
      window.addEventListener('pageshow', check);
      navigator.serviceWorker.addEventListener('controllerchange', controllerChanged);
      check();
    }, { delayAfterPaintMs: isAndroidHostAvailable() ? 2000 : 10000, idleTimeoutMs: 10000 });
    // Observe from mount, including edits before the delayed worker check.
    document.addEventListener('click', rememberSelection, true);
    document.addEventListener('focusin', remember, true);
    document.addEventListener('beforeinput', remember, true);
    document.addEventListener('input', changed, true);
    document.addEventListener('change', changed, true);
    return () => {
      cancelled = true;
      mounted.current = false;
      cancelScheduled();
      requested.current?.dispose();
      registration.current?.removeEventListener('updatefound', updateFound);
      registration.current = undefined;
      retryCheck.current = undefined;
      installing?.removeEventListener('statechange', discoverWaiting);
      stopDiscovery?.();
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
      navigator.serviceWorker.removeEventListener('controllerchange', controllerChanged);
      document.removeEventListener('click', rememberSelection, true);
      document.removeEventListener('focusin', remember, true);
      document.removeEventListener('beforeinput', remember, true);
      document.removeEventListener('input', changed, true);
      document.removeEventListener('change', changed, true);
    };
  }, [controllerChanged]);

  const activate = async () => {
    if (!waiting || confirming.current || reloaded.current || (requested.current && phase !== 'ready')) return;
    confirming.current = true;
    const previousRequest = requested.current;
    const worker = previousRequest?.worker ?? waiting.worker;
    const rejected = updateRequired.current;
    try {
      if ((rejected || currentInputs().size) && !await showConfirm({
        title: '작성 중인 입력이 있습니다', message: '저장하려면 취소해 주세요. 입력을 폐기하고 새 버전을 여시겠습니까?',
        confirmLabel: '입력 폐기 후 갱신', cancelLabel: '계속 작성', variant: 'danger',
      })) return;
      if (!mounted.current || updateRequired.current !== rejected) return;
      if (previousRequest) {
        if (requested.current !== previousRequest || navigator.serviceWorker.controller !== worker
          || worker.state !== 'activated') { failedActivation(); return; }
        updateRequired.current = undefined;
        previousRequest.approved = currentInputs();
        controllerChanged();
        return;
      }
      if (registration.current?.waiting !== worker && navigator.serviceWorker.controller !== worker) {
        failedActivation();
        return;
      }
      const stateChanged = () => {
        if (worker.state === 'redundant') failedActivation();
        else controllerChanged();
      };
      updateRequired.current = undefined;
      requested.current = { worker, approved: currentInputs(),
        dispose: () => worker.removeEventListener('statechange', stateChanged) };
      worker.addEventListener('statechange', stateChanged);
      setPhase('requesting');
      worker.postMessage({ type: 'ACTIVATE_WAITING_WORKER', workerVersion: waiting.version });
      stateChanged();
    } catch { if (mounted.current) failedActivation(); }
    finally { confirming.current = false; }
  };

  if (waiting) return <div role="status" className="fixed bottom-20 left-4 right-4 z-[80] rounded-xl bg-slate-900 p-4 text-sm text-white shadow-lg">
    {phase === 'ready' ? '새 버전을 적용할 수 있습니다.' : '새 버전이 준비되었습니다.'}
    <button type="button" onClick={() => void activate()} disabled={phase === 'requesting'} className="ml-3 underline disabled:no-underline">
      {phase === 'requesting' ? '갱신 중…' : phase === 'ready' ? '적용' : '갱신'}
    </button>
  </div>;
  if (failed) return <div role="status" className="px-4 py-2 text-sm text-amber-700">
    앱 업데이트를 확인하지 못했습니다. <button type="button" onClick={() => retryCheck.current?.()} className="underline">다시 확인</button>
  </div>;
  return null;
}

'use client';

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';

import ConfirmDialog from '@/components/common/ConfirmDialog';

interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'default' | 'danger';
}

interface PromptOptions extends ConfirmOptions {
  initialValue?: string;
  placeholder?: string;
}

interface AppDialogApi {
  showAlert(message: string, title?: string): Promise<void>;
  showConfirm(options: ConfirmOptions): Promise<boolean>;
  showPrompt(options: PromptOptions): Promise<string | null>;
}

type DialogRequest =
  | {
      id: number;
      kind: 'alert';
      title: string;
      message: string;
      confirmLabel: string;
      resolve(value: unknown): void;
    }
  | {
      id: number;
      kind: 'confirm';
      title: string;
      message: string;
      confirmLabel: string;
      cancelLabel: string;
      variant: 'default' | 'danger';
      resolve(value: unknown): void;
    }
  | {
      id: number;
      kind: 'prompt';
      title: string;
      message: string;
      confirmLabel: string;
      cancelLabel: string;
      variant: 'default' | 'danger';
      initialValue: string;
      placeholder?: string;
      resolve(value: unknown): void;
    };

type PendingDialogRequest =
  | Omit<Extract<DialogRequest, { kind: 'alert' }>, 'id' | 'resolve'>
  | Omit<Extract<DialogRequest, { kind: 'confirm' }>, 'id' | 'resolve'>
  | Omit<Extract<DialogRequest, { kind: 'prompt' }>, 'id' | 'resolve'>;

const fallbackApi: AppDialogApi = {
  showAlert: async () => undefined,
  showConfirm: async () => false,
  showPrompt: async () => null,
};

const AppDialogContext = createContext<AppDialogApi>(fallbackApi);

export function useAppDialog(): AppDialogApi {
  return useContext(AppDialogContext);
}

export function AppDialogProvider({ children }: { children: ReactNode }) {
  const nextId = useRef(1);
  const [requests, setRequests] = useState<DialogRequest[]>([]);
  const current = requests[0];

  const enqueue = useCallback(
    <T,>(request: PendingDialogRequest): Promise<T> =>
      new Promise<T>((resolve) => {
        setRequests((queued) => [
          ...queued,
          {
            ...request,
            id: nextId.current++,
            resolve: (value: unknown) => resolve(value as T),
          } as DialogRequest,
        ]);
      }),
    []
  );

  const api = useMemo<AppDialogApi>(
    () => ({
      showAlert: (message, title = '알림') =>
        enqueue<void>({
          kind: 'alert',
          title,
          message,
          confirmLabel: '확인',
        }),
      showConfirm: (options) =>
        enqueue<boolean>({
          kind: 'confirm',
          title: options.title,
          message: options.message,
          confirmLabel: options.confirmLabel ?? '확인',
          cancelLabel: options.cancelLabel ?? '취소',
          variant: options.variant ?? 'default',
        }),
      showPrompt: (options) =>
        enqueue<string | null>({
          kind: 'prompt',
          title: options.title,
          message: options.message,
          confirmLabel: options.confirmLabel ?? '확인',
          cancelLabel: options.cancelLabel ?? '취소',
          variant: options.variant ?? 'default',
          initialValue: options.initialValue ?? '',
          ...(options.placeholder === undefined
            ? {}
            : { placeholder: options.placeholder }),
        }),
    }),
    [enqueue]
  );

  const finish = useCallback(
    (value: unknown) => {
      if (!current) return;
      setRequests((queued) => queued.slice(1));
      current.resolve(value);
    },
    [current]
  );

  return (
    <AppDialogContext.Provider value={api}>
      {children}
      {current && <AppDialogSurface key={current.id} request={current} onFinish={finish} />}
    </AppDialogContext.Provider>
  );
}

function AppDialogSurface({
  request,
  onFinish,
}: {
  request: DialogRequest;
  onFinish(value: unknown): void;
}) {
  const [inputValue, setInputValue] = useState(
    request.kind === 'prompt' ? request.initialValue : ''
  );

  const isAlert = request.kind === 'alert';
  return (
    <ConfirmDialog
      isOpen
      title={request.title}
      message={request.message}
      confirmLabel={request.confirmLabel}
      {...(!isAlert && {
        variant: request.variant,
        cancelLabel: request.cancelLabel,
        onCancel: () => onFinish(request.kind === 'prompt' ? null : false),
      })}
      onConfirm={() => onFinish(request.kind === 'prompt' ? inputValue : isAlert ? undefined : true)}
    >
      {request.kind === 'prompt' && (
        <input
          autoFocus
          aria-label={request.title}
          value={inputValue}
          onChange={(event) => setInputValue(event.target.value)}
          placeholder={request.placeholder}
          className="mt-4 min-h-12 w-full rounded-xl border border-slate-300 px-3 py-2 text-slate-800 outline-none focus:border-emerald-700 focus:ring-2 focus:ring-emerald-100"
        />
      )}
    </ConfirmDialog>
  );
}

import type { Expense } from '@/types/expense';
import { getClientSessionScope, requireClientSessionScope } from '@/composition/clientSessionScope';
import { splitMonthsMinMessage } from '@/lib/utils/splitMonths';

type AsyncVoid = void | Promise<void>;
type AlertFn = (message: string) => void;

export const monthlySplitMessages = {
  invalidMonths: splitMonthsMinMessage,
  splitFailed: '분할 처리 중 오류가 발생했습니다.',
  cancelFailed: '분할 취소 중 오류가 발생했습니다.',
  updateFailed: '수정 중 오류가 발생했습니다.',
} as const;

interface SplitActionBaseOptions {
  expense: Expense;
  onSuccess?: () => AsyncVoid;
  alertFn: AlertFn;
}

interface RunSplitMonthsActionOptions extends SplitActionBaseOptions {
  months: number;
}

interface RunUpdateSplitGroupActionOptions extends SplitActionBaseOptions {
  newMonths: number;
}

async function submitSplit(
  submit: (service: typeof import('@/lib/expenseService')) => Promise<unknown>,
  onSuccess?: () => AsyncVoid
): Promise<void> {
  const scope = requireClientSessionScope();
  const service = await import('@/lib/expenseService');
  if (scope !== getClientSessionScope()) throw new Error('세션이 변경되었습니다.');
  await submit(service);
  if (scope === getClientSessionScope()) await onSuccess?.();
}

export function runRestoreItemSplitAction(expense: Expense, onSuccess?: () => AsyncVoid): Promise<void> {
  return submitSplit(service => service.restoreItemSplit(expense), onSuccess);
}

export async function runSplitMonthsAction(options: RunSplitMonthsActionOptions): Promise<void> {
  const { expense, months } = options;
  if (months < 2) return options.alertFn(monthlySplitMessages.invalidMonths);
  return submitSplit(service => service.splitExpenseMonthly(expense, months), options.onSuccess)
    .catch(() => options.alertFn(monthlySplitMessages.splitFailed));
}

export async function runCancelSplitGroupAction(options: SplitActionBaseOptions): Promise<void> {
  const { splitGroupId } = options.expense;
  if (!splitGroupId) return;
  return submitSplit(service => service.cancelSplitGroup(splitGroupId), options.onSuccess)
    .catch(() => options.alertFn(monthlySplitMessages.cancelFailed));
}

export async function runUpdateSplitGroupAction(options: RunUpdateSplitGroupActionOptions): Promise<void> {
  const { splitGroupId } = options.expense;
  if (!splitGroupId) return;
  return submitSplit(service => service.updateSplitGroup(splitGroupId, options.newMonths), options.onSuccess)
    .catch(() => options.alertFn(monthlySplitMessages.updateFailed));
}

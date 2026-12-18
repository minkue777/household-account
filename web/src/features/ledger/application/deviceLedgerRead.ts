import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { getHouseholdQueryClient } from '@/composition/webQueryRuntime';
import { checkDeviceSession } from '@/platform/functions-api/devicePrivacy';
import { requestRemoteSessionRecovery } from '@/platform/functions-api/firebaseCallableRecovery';
import type { DeviceLedgerPage } from '@/platform/functions-api/householdQueryContract';
import { deviceBindings, preparingDevice } from '@/platform/privacy/deviceBinding';
import { openDeviceFields } from '@/platform/privacy/deviceFields';
import { requestAuthoritativeMembershipResolution } from '@/features/access-household/application/membershipResolutionRecovery';
import type { Expense, TransactionType } from '@/types/expense';
import { mapExpenseReadData } from './ledgerExpenseMapping';
import { isVisibleLedgerReadDocument } from './ledgerReadVisibility';
import type { LedgerReadTiming } from '@/platform/performance/ledgerReadTiming';

type Range = { startDate: string; endDate: string };
const publicFields = new Set([
  'householdId', 'transactionType', 'aggregateVersion', 'accountingDate', 'date', 'derivedFromTransactionId',
  'splitGroup', 'splitOriginalId', 'splitGroupId', 'splitIndex', 'splitTotal', 'mergeLeafIds',
]);

/** 검색·지출 통계는 현재 페이지를 기기에서 여는 동안 다음 한 페이지만 받습니다. */
export async function readDeviceLedger(
  scope: ClientSessionScope, transactionType: TransactionType, assertCurrent: () => void, range?: Range,
  timing?: LedgerReadTiming,
): Promise<Expense[]> {
  if (timing) timing.source = 'device';
  await preparingDevice(scope);
  const device = deviceBindings.get(scope);
  if (!device) throw new Error('DEVICE_SESSION_CHANGED');
  const check = () => {
    assertCurrent();
    checkDeviceSession(scope);
    if (deviceBindings.get(scope) !== device) throw new Error('DEVICE_SESSION_CHANGED');
  };
  const client = getHouseholdQueryClient();
  const options = { householdId: scope.householdId };
  const payload = { transactionType, devicePublicKey: device.publicKey };
  const read = async (afterId?: string, afterDate?: string): Promise<DeviceLedgerPage> => {
    check();
    const start = performance.now();
    let encodedBytes = 0;
    try {
      const page = range
        ? await client.execute('ledger.get-range-page.v1', { ...payload, ...range, ...(afterId && { afterId, afterDate }) }, options)
        : await client.execute('ledger.get-search-page.v1', { ...payload, ...(afterId && { afterId }) }, options);
      check();
      if (page.kind !== 'device' || !Array.isArray(page.transactions) || !page.sealedKeys ||
          !Number.isSafeInteger(page.scanned) || page.scanned < page.transactions.length || page.scanned > 1000) {
        throw new Error('INVALID_LEDGER_PAGE');
      }
      // base64 본문 크기만 합산합니다. JSON 전체를 다시 직렬화하지 않습니다.
      if (timing) {
        encodedBytes = page.sealedKeys.ciphertext?.length ?? 0;
        for (const row of page.transactions) {
          for (const value of Object.values(row.fields)) encodedBytes += value.length;
        }
      }
      return page;
    } catch (error) {
      check();
      const code = (error as { code?: string })?.code;
      if (code === 'AUTH_REQUIRED' || code === 'functions/unauthenticated') requestRemoteSessionRecovery();
      if (code === 'FORBIDDEN' || code === 'HOUSEHOLD_FORBIDDEN' || code === 'functions/permission-denied') {
        requestAuthoritativeMembershipResolution();
      }
      throw error;
    } finally {
      timing?.page(start, encodedBytes);
    }
  };

  const seen = new Set<string>();
  const cursors = new Set<string>();
  const result: Expense[] = [];
  const start = range?.startDate ?? '0001-01-01';
  const end = range?.endDate ?? '9999-12-31';
  let scanned = 0;
  let firstDate = start;
  let page = await read();
  while (true) {
    check();
    const { transactions, sealedKeys, nextAfterId: id, nextAfterDate: date } = page;
    scanned += page.scanned;
    if (range && scanned >= 50_000) throw new Error('STATISTICS_PAGE_LIMIT_EXCEEDED');
    if (id !== null) {
      if (typeof id !== 'string' || !id || id.includes('/') || !page.scanned || cursors.has(id)
          || (range && (typeof date !== 'string' || date < firstDate || date > end))) throw new Error('INVALID_LEDGER_CURSOR');
      cursors.add(id);
    } else if (range && date !== null) throw new Error('INVALID_LEDGER_CURSOR');
    const items = transactions.map(({ id, data, fields }) => {
      if (typeof id !== 'string' || !id || id.includes('/') || seen.has(id) || data.householdId !== scope.householdId ||
          !isVisibleLedgerReadDocument(data) || (data.transactionType ?? 'expense') !== transactionType ||
          typeof data.accountingDate !== 'string' || data.accountingDate < firstDate || data.accountingDate > end ||
          Object.keys(data).some(name => !publicFields.has(name)) || Object.keys(fields).some(name => publicFields.has(name))) {
        throw new Error('INVALID_LEDGER_ROW');
      }
      seen.add(id);
      return { path: 'households/' + scope.householdId + '/ledgerTransactions/' + id, fields };
    });
    // 다음 요청을 먼저 시작하면 현재 페이지의 base64 변환도 전송과 겹칩니다.
    const decryptStart = performance.now();
    const [next, opened] = await Promise.all([
      id === null ? undefined : read(id, date ?? undefined),
      openDeviceFields(scope.householdId, device, items, sealedKeys).finally(() => timing?.decrypted(decryptStart)),
    ]);
    check();
    for (let index = 0; index < transactions.length; index++) {
      const row = transactions[index];
      const data = { ...row.data, ...opened.items[index] };
      if (!Number.isSafeInteger(range ? data.amountInWon : data.amountInWon ?? data.amount)) throw new Error('INVALID_LEDGER_ROW');
      if (data.mergedFrom != null) {
        if (!Array.isArray(data.mergedFrom)) throw new Error('INVALID_LEDGER_ROW');
        data.mergedFrom = data.mergedFrom.map(({ merchant, amount, category, memo, tags }) =>
          ({ merchant, amount, category, memo, tags }));
      }
      result.push(mapExpenseReadData(row.id, data));
    }
    if (!next) return result;
    if (range && date) firstDate = date;
    page = next;
  }
}

import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { getHouseholdQueryClient } from '@/composition/webQueryRuntime';
import { checkDeviceSession } from '@/platform/functions-api/devicePrivacy';
import { requestRemoteSessionRecovery } from '@/platform/functions-api/firebaseCallableRecovery';
import type { CompactLedgerPage } from '@/platform/functions-api/householdQueryContract';
import { deviceBindings, preparingDevice } from '@/platform/privacy/deviceBinding';
import { recoveryEnabled } from '@/platform/privacy/recoveryMarker';
import { openLedgerPacket } from '@/platform/privacy/deviceLedgerPacket';
import { deviceLedgerMonths } from './deviceLedgerMonths';
import { requestAuthoritativeMembershipResolution } from '@/features/access-household/application/membershipResolutionRecovery';
import type { Expense, TransactionType } from '@/types/expense';
import { mapExpenseReadData } from './ledgerExpenseMapping';
import { isVisibleLedgerReadDocument } from './ledgerReadVisibility';
import type { LedgerReadTiming } from '@/platform/performance/ledgerReadTiming';

type Range = { startDate: string; endDate: string };
const preparingDetails = new WeakMap<ClientSessionScope, { range?: Range; done: Promise<void> }>();
const started = new WeakSet<ClientSessionScope>();

/** 지출이 많은 기기의 첫 1년 사본만 준비합니다. 결과는 화면에 직접 전달하지 않습니다. */
export async function prepareDeviceLedgerYear(scope: ClientSessionScope) {
  const device = deviceBindings.get(scope);
  if (!device || started.has(scope)) return;
  const { startDate, endDate } = (await import('@/features/reporting/statisticsPeriod'))
    .resolveExpenseStatisticsPeriod('1year', '', '');
  const months = await deviceLedgerMonths(scope, device.key, 'expense', '0001-01-01', '9999-12-31');
  if (!months.canPersist || started.has(scope) || Object.keys(months.knownMonths).length) return;
  await readDeviceLedger(scope, 'expense', () => checkDeviceSession(scope), { startDate, endDate });
}
const publicFields = new Set([
  'householdId', 'transactionType', 'aggregateVersion', 'accountingDate', 'date', 'derivedFromTransactionId',
  'splitGroup', 'splitOriginalId', 'splitGroupId', 'splitIndex', 'splitTotal', 'mergeLeafIds',
]);

const privateFields = new Set([
  'localTime', 'time', 'merchant', 'amountInWon', 'amount', 'categoryId', 'category', 'cardType', 'cardDisplay',
  'cardLastFour', 'source', 'cardEvidence', 'localCurrencyType', 'memo', 'tags', 'mergedFrom',
]);

async function localLedgerKey(scope: ClientSessionScope) {
  if (!await recoveryEnabled(scope)) return;
  const { activeRecoveryKey } = await import('@/platform/privacy/recoverySession');
  const key = await activeRecoveryKey(scope);
  checkDeviceSession(scope);
  if (!key) throw new Error('RECOVERY_KEY_MISSING');
  return key;
}

/** 검색·지출 통계는 현재 페이지를 기기에서 여는 동안 다음 한 페이지만 받습니다. */
export async function readDeviceLedger(
  scope: ClientSessionScope, transactionType: TransactionType, assertCurrent: () => void, range?: Range,
  timing?: LedgerReadTiming, overview = false, onPartial?: () => void,
): Promise<Expense[]> {
  if (overview && (!range || transactionType !== 'expense')) throw new Error('INVALID_LEDGER_QUERY');
  if (transactionType === 'expense') started.add(scope);
  // 검색과 통계 상세 중 어느 쪽이 먼저 시작해도 겹치는 원장을 이중으로 받지 않습니다.
  // 이전 결과 자체를 사용하지 않고 새 요청에서 권한과 월별 해시를 다시 확인합니다.
  const fullExpense = !overview && transactionType === 'expense';
  while (fullExpense) {
    const pending = preparingDetails.get(scope);
    if (!pending || (pending.range && range &&
        (pending.range.startDate > range.endDate || pending.range.endDate < range.startDate))) break;
    await pending.done;
    assertCurrent();
    checkDeviceSession(scope);
  }
  // 캐시를 다시 받을 때도 첫 요청의 키와 형식을 유지합니다.
  const key = localLedgerKey(scope);
  const attempt = (skipCache: boolean) => key.then(localKey => readPages(
    scope, transactionType, assertCurrent, range, timing, overview, onPartial, skipCache, localKey,
  ));
  const result = attempt(false).catch(error => {
    // 로컬 사본의 인증/복원 실패에만 원본을 한 번 다시 요청합니다.
    if ((error as { code?: string })?.code !== 'DEVICE_LEDGER_CACHE_UNAVAILABLE') throw error;
    assertCurrent();
    return attempt(true);
  });
  if (fullExpense) {
    const done = result.then(() => {}, () => {});
    preparingDetails.set(scope, { range, done });
    void done.then(() => {
      if (preparingDetails.get(scope)?.done === done) preparingDetails.delete(scope);
    });
  }
  return result;
}

async function readPages(
  scope: ClientSessionScope, transactionType: TransactionType, assertCurrent: () => void, range: Range | undefined,
  timing: LedgerReadTiming | undefined, overview: boolean, onPartial: (() => void) | undefined, skipCache: boolean,
  localKey?: CryptoKey,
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
  const start = range?.startDate ?? '0001-01-01';
  const end = range?.endDate ?? '9999-12-31';
  check();
  const months = await deviceLedgerMonths(scope, device.key, transactionType, start, end, localKey);
  const payload = {
    transactionType, devicePublicKey: device.publicKey,
    deviceFormat: localKey ? 'compact-local-v1' as const : 'compact-v1' as const,
    ...(typeof DecompressionStream === 'function' && { gzipHeader: true as const }),
    monthCache: true as const,
    ...(overview && { overview: true as const }),
    knownMonths: skipCache ? {} : months.knownMonths,
  };
  const read = async (afterId?: string, afterDate?: string): Promise<{ page: CompactLedgerPage; purpose: string }> => {
    check();
    const start = performance.now();
    let encodedBytes = 0;
    try {
      const page = range
        ? await client.execute('ledger.get-range-page.v1', { ...payload, ...range, ...(afterId && { afterId, afterDate }) }, options)
        : await client.execute('ledger.get-search-page.v1', { ...payload, ...(afterId && { afterId }) }, options);
      check();
      if (page.kind !== 'compact' || !page.sealedRows || (localKey && page.sealedMonthKeys !== undefined) ||
          !Array.isArray(page.reusedMonths) ||
          !Number.isSafeInteger(page.scanned) || page.scanned < 0 || page.scanned > 5000 ||
          !page.months || typeof page.months !== 'object' || Array.isArray(page.months) ||
          Object.entries(page.months).some(([m, digest]) => !/^\d{4}-(0[1-9]|1[0-2])$/.test(m) ||
            typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))) {
        throw new Error('INVALID_LEDGER_PAGE');
      }
      if (skipCache && page.reusedMonths.length) throw new Error('INVALID_LEDGER_MONTH');
      encodedBytes = page.sealedRows.ciphertext.length + (page.sealedMonthKeys?.ciphertext.length ?? 0);
      const purpose = JSON.stringify(['ledger-' + payload.deviceFormat, transactionType, range?.startDate ?? null,
        range?.endDate ?? null, afterId ?? null, afterDate ?? null, page.scanned,
        page.nextAfterId, page.nextAfterDate ?? null, overview, true, Object.entries(page.months).sort(), [...page.reusedMonths].sort()]);
      return { page, purpose };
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
  let scanned = 0;
  let firstDate = start;
  let current = await read();
  while (true) {
    check();
    const { page, purpose } = current;
    const { nextAfterId: id, nextAfterDate: date } = page;
    scanned += page.scanned;
    if (range && scanned >= 50_000) throw new Error('STATISTICS_PAGE_LIMIT_EXCEEDED');
    if (id !== null) {
      if (typeof id !== 'string' || !id || id.includes('/') || !page.scanned || cursors.has(id)
          || (range && (typeof date !== 'string' || date < firstDate || date > end))) throw new Error('INVALID_LEDGER_CURSOR');
      cursors.add(id);
    } else if (range && date !== null) throw new Error('INVALID_LEDGER_CURSOR');
    const decryptStart = performance.now();
    const [next, [fresh, reused]] = await Promise.all([
      id === null ? undefined : read(id, date ?? undefined),
      Promise.all([
        openLedgerPacket(scope.householdId, device, purpose, page.sealedRows, localKey),
        months.read(page, purpose),
      ]).finally(() => timing?.decrypted(decryptStart)),
    ]);
    check();
    if (fresh.length + reused.length > page.scanned) throw new Error('INVALID_LEDGER_PAGE');
    const reusedMonths = new Set(page.reusedMonths);
    const received = new Set<string>();
    for (const rows of [fresh, reused]) for (const row of rows) {
      const { id, data: visible, values } = row;
      if (typeof id !== 'string' || !id || id.includes('/') || seen.has(id) || visible.householdId !== scope.householdId ||
          !isVisibleLedgerReadDocument(visible) || (visible.transactionType ?? 'expense') !== transactionType ||
          typeof visible.accountingDate !== 'string' || visible.accountingDate < firstDate || visible.accountingDate > end ||
          Object.keys(visible).some(name => !publicFields.has(name)) ||
          Object.keys(values).some(name => !privateFields.has(name))) throw new Error('INVALID_LEDGER_ROW');
      const month = visible.accountingDate.slice(0, 7);
      if (!Object.hasOwn(page.months, month) || reusedMonths.has(month) !== (rows === reused)) {
        throw new Error('INVALID_LEDGER_MONTH');
      }
      received.add(month);
      seen.add(id);
      const data = { ...visible, ...values };
      if (!Number.isSafeInteger(range ? data.amountInWon : data.amountInWon ?? data.amount)) throw new Error('INVALID_LEDGER_ROW');
      if (data.mergedFrom != null) {
        if (!Array.isArray(data.mergedFrom)) throw new Error('INVALID_LEDGER_ROW');
        data.mergedFrom = data.mergedFrom.map(({ merchant, amount, category, memo, tags }) =>
          ({ merchant, amount, category, memo, tags }));
      }
      result.push(mapExpenseReadData(row.id, data));
    }
    if (received.size !== Object.keys(page.months).length) throw new Error('INVALID_LEDGER_MONTH');
    // 캐시 저장에 실패해도 방금 검증한 원장의 결과를 버리지 않습니다.
    if (!overview) await months.remember(page, fresh, purpose).catch(() => {});
    else if (fresh.length) onPartial?.();
    check();
    if (!next) {
      // 바뀐 달과 재사용한 달을 합친 뒤 원래의 조회 순서를 복원합니다.
      if (Object.keys(months.knownMonths).length) result.sort((a, b) =>
        range && a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      return result;
    }
    if (range && date) firstDate = date;
    current = next;
  }
}

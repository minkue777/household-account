import { getClientSessionMarker, getClientSessionScope, type ClientSessionScope } from '@/composition/clientSessionScope';
import { MAX_BYTES, MAX_ITEMS, prepareHomeFieldRead, requestPrivateFields } from './privateFieldRequests';
import { deviceBindings, preparingDevice } from '@/platform/privacy/deviceBinding';
import type { HouseholdQueryPayloads } from '@/platform/functions-api/householdQueryContract';
import type { FirestoreError, SnapshotOptions } from './firestoreReadModel';

type Item = HouseholdQueryPayloads['privacy.open-fields.v1']['items'][number];
type LocalRead = Awaited<ReturnType<typeof prepareHomeFieldRead>>;
type TimestampClass = new (seconds: number, nanoseconds: number) => unknown;
type Fields = Record<string, unknown>;
type Opened = Map<string, { fields: Item['fields']; value: Fields }>;
export type InitialLedgerRows = ReadonlyArray<{ id: string; data: Record<string, unknown>; digest: string }>;
type Initial = { expiresAt: number } & ({ opened: Opened } | { rows: InitialLedgerRows });
const INITIAL_TTL_MS = 5_000;

// Lite와 실시간 SDK의 공통 읽기 API만 사용합니다.
interface ReadDocument {
  readonly ref: { path: string };
  data(options?: SnapshotOptions): unknown;
  get(field: string, options?: SnapshotOptions): unknown;
}
interface ReadQuery {
  readonly docs: ReadDocument[];
  docChanges?(options?: { includeMetadataChanges?: boolean }): Array<{ type: string; doc: ReadDocument }>;
}
type Snapshot = ReadDocument | ReadQuery;

function readError(code: FirestoreError['code']): FirestoreError {
  return Object.assign(new Error('가계부의 보호된 정보를 읽을 수 없습니다.'), { code });
}

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function restore(value: unknown, Timestamp: TimestampClass): unknown {
  if (Array.isArray(value)) return value.map(entry => restore(entry, Timestamp));
  if (!isRecord(value)) return value;
  const stamp = value.__privateTimestamp;
  if (Array.isArray(stamp) && stamp.length === 2 && stamp.every(Number.isInteger)) {
    return new Timestamp(stamp[0], stamp[1]);
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, restore(entry, Timestamp)]));
}

function assertPrivateDocumentScope(doc: ReadDocument) {
  const scope = getClientSessionScope();
  if (!scope || scope.accessMode === 'administrator-readonly') throw readError('permission-denied');
  const path = doc.ref.path;
  if (path.startsWith('households/' + scope.householdId + '/')) return;

  // 최상위 정기 지출·배당 문서는 경로에 가구 ID가 없어 문서의 소속을 확인합니다.
  if (/^(?:recurring_expenses|dividend_events|dividend_snapshots)\/[^/]+$/.test(path)
    && doc.get('householdId') === scope.householdId) {
    const owner = doc.get('privateHouseholdIdV1');
    if (owner === undefined || owner === scope.householdId) return;
  }
  throw readError('permission-denied');
}

async function openFields(items: Item[], opened: Opened, current: () => boolean, localRead?: LocalRead) {
  const scope = getClientSessionScope();
  if (!scope || scope.accessMode === 'administrator-readonly') throw readError('permission-denied');
  // 긴 검색에서 키 요청을 한 묶음씩 직렬로 대기하지 않습니다. 기존 호출당 제한은 그대로 적용합니다.
  if ((deviceBindings.has(scope) || preparingDevice(scope)) && items.length > MAX_ITEMS) {
    let next = 0;
    const readBatch = async () => {
      while (next < items.length) {
        if (!current()) throw new Error('SESSION_CHANGED');
        const start = next;
        next += MAX_ITEMS;
        await openFields(items.slice(start, next), opened, current, localRead);
      }
    };
    await Promise.all([readBatch(), readBatch(), readBatch()]);
    return;
  }

  const utf8 = new TextEncoder();
  let index = 0;
  while (index < items.length) {
    if (!current()) throw new Error('SESSION_CHANGED');
    const batch: Item[] = [];
    let size = 0;
    while (index < items.length && batch.length < MAX_ITEMS) {
      const bytes = utf8.encode(JSON.stringify(items[index])).length;
      if (size + bytes > MAX_BYTES) break;
      size += bytes;
      batch.push(items[index++]);
    }
    if (!batch.length) throw readError('data-loss');
    const request = localRead ? localRead(batch) : requestPrivateFields(scope, batch, size, current);
    const result = await request.catch(error => {
      if (!current()) throw new Error('SESSION_CHANGED');
      if (['FORBIDDEN', 'HOUSEHOLD_FORBIDDEN', 'functions/permission-denied'].includes(error?.code)) {
        throw readError('permission-denied');
      }
      if (error?.code === 'AUTH_REQUIRED' || error?.code === 'functions/unauthenticated') {
        throw readError('unauthenticated');
      }
      throw readError(error?.code === 'INVALID_PAYLOAD' ? 'data-loss' : 'unavailable');
    });
    if (!current()) throw new Error('SESSION_CHANGED');
    if (!Array.isArray(result?.items) || result.items.length !== batch.length) throw readError('data-loss');
    batch.forEach(({ path, fields }, i) => {
      const value = result.items[i];
      if (!isRecord(value) || Object.keys(value).length !== Object.keys(fields).length
        || Object.keys(fields).some(key => !Object.hasOwn(value, key))) throw readError('data-loss');
      opened.set(path, { fields, value });
    });
  }
}

// SDK 원본을 보존해 startAfter와 문서 참조, metadata는 저장된 값 그대로 사용합니다.
function withOpenedFields<S extends Snapshot>(snapshot: S, opened: Opened, previous: Opened, Timestamp: TimestampClass): S {
  const document = (doc: ReadDocument, entries = opened) => {
    const entry = entries.get(doc.ref.path);
    if (!entry) return doc;
    return Object.create(doc, {
      data: { value: (options?: SnapshotOptions) => {
        const { privateFieldsV1, ...data } = doc.data(options) as Fields;
        return { ...data, ...restore(entry.value, Timestamp) as Fields };
      } },
      get: { value: (key: string, options?: SnapshotOptions) => {
        if (typeof key !== 'string') return doc.get(key, options);
        const [field, ...rest] = key.split('.');
        if (field === 'privateFieldsV1') return undefined;
        if (!Object.hasOwn(entry.value, field)) return doc.get(key, options);
        const value = rest.reduce((v, k) => isRecord(v) && Object.hasOwn(v, k) ? v[k] : undefined, entry.value[field]);
        return restore(value, Timestamp);
      } },
    });
  };
  if (!('docs' in snapshot)) return document(snapshot);
  const changes = snapshot.docChanges?.bind(snapshot);
  return Object.create(snapshot, {
    docs: { get: () => snapshot.docs.map(doc => document(doc)) },
    forEach: { value: (callback: (doc: ReadDocument) => void, context?: unknown) => {
      snapshot.docs.forEach(doc => callback.call(context, document(doc)));
    } },
    ...(changes && { docChanges: { value: (options?: { includeMetadataChanges?: boolean }) =>
      changes(options).map(change => ({
        ...change, doc: document(change.doc, change.type === 'removed' ? previous : opened),
      })) } }),
  });
}

// 성공한 응답 자체를 식별자로 사용합니다. 다른 조회나 새 구독은 경로만으로 찾을 수 없습니다.
const initialResults = new WeakMap<ReadQuery, { marker: object; opened: Opened; expiresAt: number }>();
// 0은 이미 구독에 전달한 결과입니다. 미리 읽은 달은 구독 시점에 유효 시간을 연장하지 않습니다.
const ledgerDeadlines = new WeakMap<InitialLedgerRows, number>();
export function initialLedgerDeadline(rows: InitialLedgerRows) {
  const existing = ledgerDeadlines.get(rows);
  if (existing !== undefined) return existing;
  const expiresAt = Date.now() + INITIAL_TTL_MS;
  ledgerDeadlines.set(rows, expiresAt);
  return expiresAt;
}

function takeInitial(initial: ReadQuery | InitialLedgerRows | 'server-first' | undefined): Initial | undefined {
  if (!initial || initial === 'server-first') return;
  if ('docs' in initial) {
    const seed = initialResults.get(initial);
    initialResults.delete(initial);
    if (seed?.marker === getClientSessionMarker() && seed.expiresAt > Date.now()) return seed;
    return;
  }
  const expiresAt = initialLedgerDeadline(initial);
  ledgerDeadlines.set(initial, 0);
  if (initial.length && globalThis.crypto?.subtle && expiresAt > Date.now()) return { rows: initial, expiresAt };
}

async function openInitialLedger(
  items: Item[], opened: Opened, current: () => boolean, rows: InitialLedgerRows, expiresAt: number,
) {
  const scope = getClientSessionScope();
  if (!scope || scope.accessMode === 'administrator-readonly') throw readError('permission-denied');
  const byPath = new Map<string, InitialLedgerRows[number]>();
  for (const row of rows) {
    if (row.data.householdId !== scope.householdId || !row.id || row.id.includes('/')) continue;
    byPath.set('households/' + scope.householdId + '/ledgerTransactions/' + row.id, row);
  }
  const encoder = new TextEncoder();
  const matched = await Promise.all(items.map(async ({ path, fields }) => {
    const row = byPath.get(path);
    if (!row) return;
    const names = Object.keys(fields).sort();
    const bytes = encoder.encode(JSON.stringify(names.map(key => [key, fields[key]])));
    try {
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      const hex = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
      if (hex !== row.digest) return;
    } catch { return; } // WebCrypto 사용이 제한된 기기는 기존 서버 조회로 복구합니다.
    // 공개 필드는 구독에서 읽고, 최초 조회가 반환하지 않은 보호 필드는 복원하지 않습니다.
    return Object.fromEntries(names.filter(key => Object.hasOwn(row.data, key)).map(key => [key, row.data[key]]));
  }));
  if (!current()) throw new Error('SESSION_CHANGED');
  if (Date.now() >= expiresAt) return openFields(items, opened, current);
  const changed = items.filter(({ path, fields }, index) => {
    const value = matched[index];
    if (!value) return true;
    opened.set(path, { fields, value });
    return false;
  });
  if (changed.length) return openFields(changed, opened, current);

  // 모두 같아도 서버의 소속·회원 확인을 거칩니다. 응답은 권한 검증에만 씁니다.
  const { path, fields } = items[0];
  const key = Object.keys(matched[0]!)[0] ?? Object.keys(fields)[0];
  await openFields([{ path, fields: { [key]: fields[key] } }], new Map(), current);
}

/** 구독별로 직전 암호문과 결과만 보유합니다. 미변경 문서는 다시 요청하지 않습니다. */
function snapshotReader(Timestamp: TimestampClass, current: () => boolean, source?: 'lite-query') {
  let cache: Opened | undefined;
  return <S extends Snapshot>(snapshot: S, initial?: Initial, localRead?: LocalRead): S | Promise<S> => {
    if (!current()) throw new Error('SESSION_CHANGED');
    const previous: Opened = cache ?? new Map();
    const changes = cache && 'docs' in snapshot ? snapshot.docChanges?.() : undefined;
    if (changes?.length === 0) {
      return previous.size ? withOpenedFields(snapshot, previous, previous, Timestamp) : snapshot;
    }
    const opened: Opened = changes ? new Map(previous) : new Map();
    const items: Item[] = [];
    const member = getClientSessionScope();
    const device = member && (deviceBindings.has(member) || preparingDevice(member));
    const inspect = (doc: ReadDocument) => {
      // 기기에서는 평문 혼입 검사에 필요한 전체 문서에서 암호문도 함께 읽습니다.
      const data = device || !doc.get ? doc.data() as Fields | undefined : undefined;
      const fields = data ? data.privateFieldsV1 : doc.get?.('privateFieldsV1');
      if (device) {
        if (data && isRecord(fields) && Object.keys(fields).some(name => Object.hasOwn(data, name))) {
          throw readError('data-loss');
        }
        const path = doc.ref.path;
        const publicRule = data?.publicRuleVersion === 1 && member?.accessMode === 'member'
          && data.householdId === member.householdId && path.startsWith('households/' + member.householdId + '/merchantRules/')
          && path.split('/').length === 4 && typeof data.keyword === 'string';
        const financialDocument = /\/(ledgerTransactions|assets|positions|positionHistory|assetSnapshots|recurringPlans|merchantRules|categoryCatalog|categorySettings|dividendEvents|dividendAnnualViews)\/[^/]+$/.test(path)
          || /^(recurring_expenses|dividend_events|dividend_snapshots)\/[^/]+$/.test(path);
        if (data && financialDocument
            && ['merchant', 'amountInWon', 'amount', 'currentBalance', 'balance', 'quantity', 'averagePrice', 'total',
              'financial', 'byType', 'byOwnerRefKey',
              'categories', 'monthlyData', 'memo', 'merchantName', 'displayMerchantName', 'budget', 'budgetInWon',
              'budgets', 'eligibleQuantity', 'totalAmount', 'events']
              .some(name => Object.hasOwn(data, name))) throw readError('data-loss');
        if (data && financialDocument && !publicRule && Object.hasOwn(data, 'keyword')) throw readError('data-loss');
      }
      if (fields === undefined || (isRecord(fields) && !Object.keys(fields).length)) {
        if (opened.size) opened.delete(doc.ref.path);
        return;
      }
      if (!isRecord(fields) || Object.values(fields).some(field => typeof field !== 'string' || !field)) {
        throw readError('data-loss');
      }
      assertPrivateDocumentScope(doc);
      const path = doc.ref.path;
      const prior = previous.get(path) ?? (initial && 'opened' in initial ? initial.opened.get(path) : undefined);
      if (prior && Object.keys(prior.fields).length === Object.keys(fields).length
        && Object.keys(fields).every(key => prior.fields[key] === fields[key])) {
        opened.set(path, prior);
      } else {
        items.push({ path, fields: fields as Item['fields'] });
      }
    };
    if (changes) {
      for (const change of changes) {
        if (change.type === 'removed') opened.delete(change.doc.ref.path);
        else inspect(change.doc);
      }
    } else if ('docs' in snapshot) snapshot.docs.forEach(inspect);
    else inspect(snapshot);

    // Rules 외에 가구원·계정 연결도 다시 확인합니다. 모두 같아도 한 건은 서버에 요청합니다.
    if (initial && items.length === 0 && opened.size) {
      const [path, entry] = opened.entries().next().value!;
      items.push({ path, fields: entry.fields });
    }
    const finish = () => {
      if (!current()) throw new Error('SESSION_CHANGED');
      cache = opened;
      const result = opened.size || previous.size
        ? withOpenedFields(snapshot, opened, previous, Timestamp)
        : snapshot;
      if (source === 'lite-query' && 'docs' in result && opened.size > 1) {
        initialResults.set(result, { marker: getClientSessionMarker(), opened, expiresAt: Date.now() + INITIAL_TTL_MS });
      }
      return result;
    };
    if (!items.length) return finish();
    const request = !device && initial && 'rows' in initial
      ? openInitialLedger(items, opened, current, initial.rows, initial.expiresAt)
      : openFields(items, opened, current, localRead);
    return request.then(finish);
  };
}

export function readWithPrivateFields<A, S extends Snapshot>(
  read: (source: A) => Promise<S>, Timestamp: TimestampClass, kind?: 'lite-query',
) {
  return async (source: A, initialHome?: ClientSessionScope): Promise<S> => {
    const marker = getClientSessionMarker();
    const sameSession = () => marker === getClientSessionMarker();
    if (!initialHome) return snapshotReader(Timestamp, sameSession, kind)(await read(source));
    if (initialHome !== getClientSessionScope()) throw new Error('SESSION_CHANGED');
    // 원장과 카테고리는 서버 응답을 기다리는 동안 기기 조회를 준비합니다.
    const [snapshot, localRead] = await Promise.all([read(source), prepareHomeFieldRead(initialHome)]);
    // 같은 로그인에서도 최신 가구 정보가 기기 연결을 해제하면 준비한 키를 폐기합니다.
    const current = () => sameSession() &&
      (!localRead || deviceBindings.has(initialHome) || !!preparingDevice(initialHome));
    return snapshotReader(Timestamp, current, kind)(snapshot, undefined, localRead);
  };
}

export function listenWithPrivateFields<S extends Snapshot>(
  listen: (emit: (snapshot: S) => void, fail: (error: FirestoreError) => void) => () => void,
  Timestamp: TimestampClass,
  next: (snapshot: S) => void,
  onError: (error: FirestoreError) => void,
  initial?: ReadQuery | InitialLedgerRows | 'server-first',
) {
  const marker = getClientSessionMarker();
  let waitingForServer = initial !== undefined;
  let seed = takeInitial(initial);
  // 연결이 끊긴 상태로 대기해도 첫 조회의 결과를 계속 붙들지 않습니다.
  const expiry = seed && setTimeout(() => { seed = undefined; }, seed.expiresAt - Date.now());
  let active = true;
  const current = () => active && marker === getClientSessionMarker();
  const open = snapshotReader(Timestamp, current);
  let unsubscribe: (() => void) | undefined;
  function stop() {
    active = false;
    clearTimeout(expiry);
    seed = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
  }
  function fail(error: FirestoreError) {
    if (!current()) return;
    // 한 번이라도 변경을 놓치면 다음 docChanges로 복구할 수 없습니다.
    stop();
    onError(error);
  }
  let pending: Promise<void> | undefined;
  unsubscribe = listen(snapshot => {
    if (!current()) return;
    let first: Initial | undefined;
    if (waitingForServer) {
      const metadata = 'metadata' in snapshot && isRecord(snapshot.metadata) ? snapshot.metadata : undefined;
      if (metadata?.fromCache === true) return;
      if (metadata?.fromCache === false && !metadata.hasPendingWrites && seed && seed.expiresAt > Date.now()) {
        first = seed;
      }
      waitingForServer = false;
      seed = undefined;
      clearTimeout(expiry);
    }
    const deliver = () => {
      if (!current()) return;
      let result;
      try { result = open(snapshot, first); }
      catch (error) { return fail(error as FirestoreError); }
      if (result instanceof Promise) {
        return result.then(value => { if (current()) next(value); }, fail);
      }
      next(result);
    };
    // 평문은 동기로 발행하고, 복호화가 진행 중일 때만 순서를 기다립니다.
    const task = (pending ? pending.then(deliver) : deliver())?.catch(fail);
    if (task) {
      pending = task;
      void task.then(() => { if (pending === task) pending = undefined; });
    }
  }, fail);
  if (!active) stop();
  return stop;
}

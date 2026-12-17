import { getClientSessionMarker, getClientSessionScope } from '@/composition/clientSessionScope';
import { getHouseholdQueryClient } from '@/composition/webQueryRuntime';
import type { HouseholdQueryPayloads } from '@/platform/functions-api/householdQueryContract';
import type { FirestoreError, SnapshotOptions } from './firestoreReadModel';

type Item = HouseholdQueryPayloads['privacy.open-fields.v1']['items'][number];
type TimestampClass = new (seconds: number, nanoseconds: number) => unknown;
type Fields = Record<string, unknown>;
type Opened = Map<string, { fields: Item['fields']; value: Fields }>;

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

async function openFields(items: Item[], opened: Opened, current: () => boolean) {
  const scope = getClientSessionScope();
  const householdId = items[0].path.split('/')[1];
  if (!scope || scope.accessMode === 'administrator-readonly' || scope.householdId !== householdId
    || items.some(item => !item.path.startsWith('households/' + householdId + '/'))) {
    throw readError('permission-denied');
  }

  const utf8 = new TextEncoder();
  let index = 0;
  while (index < items.length) {
    if (!current()) throw new Error('SESSION_CHANGED');
    const batch: Item[] = [];
    let size = 0;
    while (index < items.length && batch.length < 100) {
      size += utf8.encode(JSON.stringify(items[index])).length;
      if (size > 8_000_000) break;
      batch.push(items[index++]);
    }
    if (!batch.length) throw readError('data-loss');
    const result = await getHouseholdQueryClient().execute(
      'privacy.open-fields.v1', { items: batch }, { householdId },
    ).catch(error => {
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

/** 구독별로 직전 암호문과 결과만 보유합니다. 미변경 문서는 다시 요청하지 않습니다. */
function snapshotReader(Timestamp: TimestampClass, current: () => boolean) {
  let cache: Opened | undefined;
  return <S extends Snapshot>(snapshot: S): S | Promise<S> => {
    if (!current()) throw new Error('SESSION_CHANGED');
    const previous: Opened = cache ?? new Map();
    const changes = cache && 'docs' in snapshot ? snapshot.docChanges?.() : undefined;
    if (changes?.length === 0) {
      return previous.size ? withOpenedFields(snapshot, previous, previous, Timestamp) : snapshot;
    }
    const opened: Opened = changes ? new Map(previous) : new Map();
    const items: Item[] = [];
    const inspect = (doc: ReadDocument) => {
      const fields = doc.get ? doc.get('privateFieldsV1') : (doc.data() as Fields | undefined)?.privateFieldsV1;
      if (fields === undefined || (isRecord(fields) && !Object.keys(fields).length)) {
        if (opened.size) opened.delete(doc.ref.path);
        return;
      }
      if (!isRecord(fields) || Object.values(fields).some(field => typeof field !== 'string' || !field)) {
        throw readError('data-loss');
      }
      const path = doc.ref.path;
      const prior = previous.get(path);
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

    const finish = () => {
      if (!current()) throw new Error('SESSION_CHANGED');
      cache = opened;
      return opened.size || previous.size
        ? withOpenedFields(snapshot, opened, previous, Timestamp)
        : snapshot;
    };
    return items.length ? openFields(items, opened, current).then(finish) : finish();
  };
}

export function readWithPrivateFields<A, S extends Snapshot>(
  read: (source: A) => Promise<S>, Timestamp: TimestampClass,
) {
  return async (source: A): Promise<S> => {
    const marker = getClientSessionMarker();
    const open = snapshotReader(Timestamp, () => marker === getClientSessionMarker());
    return open(await read(source));
  };
}

export function listenWithPrivateFields<S extends Snapshot>(
  listen: (emit: (snapshot: S) => void, fail: (error: FirestoreError) => void) => () => void,
  Timestamp: TimestampClass,
  next: (snapshot: S) => void,
  onError: (error: FirestoreError) => void,
) {
  const marker = getClientSessionMarker();
  let active = true;
  const current = () => active && marker === getClientSessionMarker();
  const open = snapshotReader(Timestamp, current);
  let unsubscribe: (() => void) | undefined;
  function stop() {
    active = false;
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
    const deliver = () => {
      if (!current()) return;
      let result;
      try { result = open(snapshot); }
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

/** @jest-environment node */
import { createHash } from 'node:crypto';
import * as sdk from 'firebase/firestore';
import * as lite from 'firebase/firestore/lite';
import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { prepareDevice, preparingDevice } from '@/platform/privacy/deviceBinding';
import { firebaseConfig } from '@/platform/firebase/firebasePublicConfig';
import * as live from '@/platform/read-model/firestoreReadModel';
import * as server from '@/platform/read-model/firestoreServerReadModel';
import { initialLedgerDeadline, type InitialLedgerRows } from '@/platform/read-model/privateFieldSnapshots';
import { getDividendEventsByYear, getDividendSnapshot } from '@/platform/reporting/dividendRecords';
import { subscribeToRecurringExpenses } from '@/lib/recurringExpenseService';
import { isClientStartupInProgress } from '@/platform/performance/clientStartupDiagnostics';

const mockExecute = jest.fn();
const mockReadLocalFields = jest.fn();
jest.mock('@/platform/privacy/recoverySession', () => ({
  readLocalFields: (...args: unknown[]) => mockReadLocalFields(...args),
}));
jest.mock('@/platform/performance/clientStartupDiagnostics', () => ({
  ...jest.requireActual('@/platform/performance/clientStartupDiagnostics'),
  isClientStartupInProgress: jest.fn(),
}));
jest.mock('@/composition/webQueryRuntime', () => ({
  getHouseholdQueryClient: () => ({ execute: mockExecute }),
}));
jest.mock('firebase/firestore', () => ({
  ...jest.requireActual('firebase/firestore'),
  getDocs: jest.fn(), getDocsFromServer: jest.fn(), getDoc: jest.fn(), getDocFromServer: jest.fn(),
  onSnapshot: jest.fn(),
}));

const member = { principalUid: 'user', memberId: 'member', householdId: 'home', sessionGeneration: 1 };
const prefix = 'households/home/ledgerTransactions';
const source = live.collection(live.db, prefix);
const stop = jest.fn();
const tick = () => new Promise(resolve => setImmediate(resolve));

function row(id: string, cipher?: string, amount = 500) {
  return storedRow(prefix, id, cipher
    ? { amount, privateFieldsV1: { merchant: cipher } } : { amount, merchant: '일반' });
}
function storedRow(collection: string, id: string, stored: Record<string, unknown>) {
  return {
    id, ref: { path: collection + '/' + id }, data: () => stored, exists: () => true,
    get: jest.fn((field: string) => stored[field]),
  };
}
type Row = ReturnType<typeof row>;
function event(docs: Row[], changes: Array<{ doc: Row; type: string }> = []) {
  return { docs, size: docs.length, docChanges: jest.fn(() => changes), metadata: { fromCache: false } };
}
function subscribe(kind: 'document' | 'query' = 'query', initial?: server.QuerySnapshot | InitialLedgerRows) {
  const next = jest.fn(), error = jest.fn();
  const unsubscribe = kind === 'query'
    ? live.onSnapshot(source, { includeMetadataChanges: true }, next, error, initial)
    : live.onDocumentSnapshot(live.doc(source, 'one'), {}, next, error);
  const [, , emit, fail] = (sdk.onSnapshot as jest.Mock).mock.calls.at(-1)!;
  return { next, error, emit, fail, unsubscribe };
}

function ledgerRows(docs: Row[]): InitialLedgerRows {
  return docs.map(doc => {
    const fields = doc.data().privateFieldsV1 as Record<string, string>;
    const pairs = Object.entries(fields).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1);
    return {
      id: doc.id,
      digest: createHash('sha256').update(JSON.stringify(pairs)).digest('hex'),
      data: { householdId: member.householdId, accountingDate: '2026-12-17', merchant: '초기-' + doc.id, amount: 1 },
    };
  });
}

function watchLedger(initial: InitialLedgerRows) {
  const watch = subscribe('query', initial);
  const delivered = new Promise<void>(resolve => {
    watch.next.mockImplementationOnce(() => resolve());
    watch.error.mockImplementationOnce(() => resolve());
  });
  return { ...watch, delivered };
}

async function readInitial(docs: Row[]) {
  const values = docs.map(doc => ({ document: {
    name: 'projects/' + firebaseConfig.projectId + '/databases/(default)/documents/' + doc.ref.path,
    fields: { privateFieldsV1: { mapValue: { fields: {
      merchant: { stringValue: (doc.data().privateFieldsV1 as { merchant: string }).merchant },
    } } } },
    createTime: '2026-12-01T00:00:00Z', updateTime: '2026-12-01T00:00:00Z',
  } }));
  jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(values)));
  return server.getDocsFromServer(server.collection(server.db, prefix));
}

beforeEach(() => {
  jest.mocked(isClientStartupInProgress).mockReturnValue(false);
  setClientSessionScope(member);
  jest.clearAllMocks();
  (sdk.onSnapshot as jest.Mock).mockReturnValue(stop);
  mockExecute.mockReset().mockImplementation(async (_, { items }) => ({
    items: items.map(({ fields }: { fields: Record<string, string> }) => ({ merchant: '가게-' + fields.merchant })),
  }));
});
afterEach(() => {
  clearClientSessionScope();
  jest.restoreAllMocks();
});

it('Lite 실제 SDK의 문서, 쿼리, cursor를 유지하며 중첩된 Timestamp를 복구한다', async () => {
  const path = prefix + '/one';
  const document = {
    name: 'projects/' + firebaseConfig.projectId + '/databases/(default)/documents/' + path,
    fields: {
      amount: { integerValue: '500' },
      privateFieldsV1: { mapValue: { fields: { details: { stringValue: 'cipher' } } } },
    },
    createTime: '2026-12-01T00:00:00Z', updateTime: '2026-12-01T00:00:00Z',
  };
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(JSON.stringify([{ document }]))).mockResolvedValueOnce(
      new Response(JSON.stringify([{ found: document, readTime: document.updateTime }])));
  mockExecute.mockResolvedValue({ items: [{ details: { records: [{ __privateTimestamp: [100, 200] }] } }] });
  const single = await server.getDocFromServer(server.doc(server.db, path));
  expect(single.exists()).toBe(true);
  expect(single.get('details.records')).toEqual([new lite.Timestamp(100, 200)]);
  const collection = server.collection(server.db, prefix);
  const result = await server.getDocsFromServer(collection);
  const [first] = result.docs;
  expect(first).toBeInstanceOf(lite.QueryDocumentSnapshot);
  expect(first.ref.path).toBe(path);
  expect(first.data()).toEqual({ amount: 500, details: { records: [new lite.Timestamp(100, 200)] } });
  expect(first.get('privateFieldsV1')).toBeUndefined();
  expect(result).not.toHaveProperty('docChanges');
  await server.getDocsFromServer(server.query(collection, server.startAfter(first)));
  expect(JSON.parse(String(fetch.mock.calls[2][1]?.body)).structuredQuery.startAt)
    .toEqual({ before: false, values: [{ referenceValue: document.name }] });
});

function encryptedRoot(path: string, data: Record<string, string>, field: string) {
  return { document: {
    name: 'projects/' + firebaseConfig.projectId + '/databases/(default)/documents/' + path,
    fields: {
      ...Object.fromEntries(Object.entries(data).map(([key, stringValue]) => [key, { stringValue }])),
      privateFieldsV1: { mapValue: { fields: { [field]: { stringValue: 'cipher' } } } },
    },
    createTime: '2026-01-01T00:00:00Z', updateTime: '2026-01-01T00:00:00Z',
  } };
}

it('Lite 배당 통계 조회는 소속 가구의 루트 연간 집계와 지급 내역을 원래 경로로 복호화한다', async () => {
  const annual = 'dividend_snapshots/home_2026', payment = 'dividend_events/dividend-event:v3:abc';
  const owner = { householdId: 'home', privateHouseholdIdV1: 'home' };
  jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(JSON.stringify([encryptedRoot(annual, owner, 'monthlyData')])))
    .mockResolvedValueOnce(new Response(JSON.stringify([
      encryptedRoot(payment, { householdId: 'home', paymentDate: '2026-01-15' }, 'totalAmount'),
    ])));
  mockExecute.mockResolvedValueOnce({ items: [{ monthlyData: [1200] }] })
    .mockResolvedValueOnce({ items: [{ totalAmount: 1200 }] });

  expect((await getDividendSnapshot(2026))?.monthlyData[0]).toBe(1200);
  expect(await getDividendEventsByYear(2026)).toMatchObject([{ householdId: 'home', totalAmount: 1200 }]);
  expect(mockExecute.mock.calls).toEqual([
    ['privacy.open-fields.v1', { items: [{ path: annual, fields: { monthlyData: 'cipher' } }] }, { householdId: 'home' }],
    ['privacy.open-fields.v1', { items: [{ path: payment, fields: { totalAmount: 'cipher' } }] }, { householdId: 'home' }],
  ]);
});

it('정기 지출 실시간 구독은 가구의 암호화된 목록을 원래 문서 경로로 열어 전달한다', async () => {
  const next = jest.fn(), error = jest.fn();
  const unsubscribe = subscribeToRecurringExpenses('home', next, error);
  const [, , emit] = (sdk.onSnapshot as jest.Mock).mock.calls.at(-1)!;
  const fields = { merchant: 'm', amount: 'a', category: 'c', memo: 'n' };
  const opened = { merchant: '보험료', amount: 51000, category: 'fixed', memo: '자동 납부' };
  const plan = storedRow('recurring_expenses', 'plan', {
    householdId: 'home', privateHouseholdIdV1: 'home', dayOfMonth: 15, privateFieldsV1: fields,
  });
  mockExecute.mockResolvedValueOnce({ items: [opened] });
  emit(event([plan]));
  await tick();
  expect(error).not.toHaveBeenCalled();
  expect(mockExecute).toHaveBeenCalledWith('privacy.open-fields.v1',
    { items: [{ path: 'recurring_expenses/plan', fields }] }, { householdId: 'home' });
  expect(next).toHaveBeenCalledWith([expect.objectContaining({ id: 'plan', dayOfMonth: 15, ...opened })]);
  unsubscribe();
});

it.each([
  ['다른 가구', 'recurring_expenses/other', { householdId: 'other' }],
  ['소속 누락', 'recurring_expenses/plan', { privateHouseholdIdV1: 'home' }],
  ['소유자 불일치', 'recurring_expenses/plan', { householdId: 'home', privateHouseholdIdV1: 'other' }],
  ['하위 경로', 'recurring_expenses/plan/details/b', { householdId: 'home' }],
  ['관리자 대리', 'recurring_expenses/plan', { householdId: 'home' }],
  ['다른 가구', 'dividend_events/other', { householdId: 'other' }],
  ['소속 누락', 'dividend_snapshots/home_2026', { privateHouseholdIdV1: 'home' }],
  ['소유자 불일치', 'dividend_events/other', { householdId: 'home', privateHouseholdIdV1: 'other' }],
  ['하위 경로', 'dividend_events/a/details/b', { householdId: 'home' }],
  ['다른 루트', 'expenses/a', { householdId: 'home' }],
  ['관리자 대리', 'dividend_events/a', { householdId: 'home' }],
] as const)('루트 문서가 %s인 경우 암호문을 전송하지 않는다', async (reason, path, owner) => {
  if (reason === '관리자 대리') setClientSessionScope({ ...member, accessMode: 'administrator-readonly' });
  const root = path.split('/')[0];
  const field = root === 'recurring_expenses' ? 'amount' : 'totalAmount';
  const docs = [encryptedRoot(path, owner, field)];
  if (reason === '다른 가구') docs.unshift(encryptedRoot(root + '/first', { householdId: 'home' }, field));
  jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(docs)));
  await expect(server.getDocsFromServer(server.doc(server.db, path).parent))
    .rejects.toMatchObject({ code: 'permission-denied' });
  expect(mockExecute).not.toHaveBeenCalled();
});

it('하나의 가구에서 100개씩 암호문만 전송하며 일반 문서와 원본 snapshot을 변경하지 않는다', async () => {
  const plain = row('plain');
  const encrypted = Array.from({ length: 101 }, (_, i) => row(String(i), 'e' + i));
  const snapshot = event([plain, ...encrypted]);
  (sdk.getDocs as jest.Mock).mockResolvedValue(snapshot);
  const result = await live.getDocs(source);
  expect(mockExecute).toHaveBeenCalledTimes(2);
  expect(mockExecute.mock.calls[0][1].items).toHaveLength(100);
  expect(mockExecute).toHaveBeenLastCalledWith('privacy.open-fields.v1', {
    items: [{ path: prefix + '/100', fields: { merchant: 'e100' } }],
  }, { householdId: 'home' });
  expect(result.docs[0]).toBe(plain);
  expect(result.size).toBe(102);
  expect(result.metadata).toBe(snapshot.metadata);
  expect(result.docs[1].ref).toBe(encrypted[0].ref);
  const names: string[] = [];
  result.forEach(function (this: string[], doc) { this.push(doc.data().merchant); }, names);
  expect(names).toEqual(['일반', ...encrypted.map((_, i) => '가게-e' + i)]);
  expect(encrypted[0].data()).toEqual({ amount: 500, privateFieldsV1: { merchant: 'e0' } });
});

it('Lite 직후 기기 캐시는 건너뛰고 첫 서버 응답의 동일 암호문은 한 건으로 권한을 재확인한다', async () => {
  const docs = Array.from({ length: 101 }, (_, i) => row(String(i), 'c' + i));
  const initial = await readInitial(docs);
  expect(mockExecute.mock.calls.map(([, payload]) => payload.items.length)).toEqual([100, 1]);
  mockExecute.mockClear();
  const { emit, next, unsubscribe } = subscribe('query', initial);
  emit({ ...event([row('0', 'stale')]), metadata: { fromCache: true } });
  expect(mockExecute).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
  const fresh = [...docs.slice(0, 100), row('100', 'c100', 900)];
  emit(event(fresh));
  expect(next).not.toHaveBeenCalled();
  await tick();
  expect(mockExecute).toHaveBeenCalledTimes(1);
  expect(mockExecute.mock.calls[0][1].items).toHaveLength(1);
  expect(next.mock.calls[0][0].docs[100].data()).toEqual({ merchant: '가게-c100', amount: 900 });
  unsubscribe();
});

it('월 원장 첫 서버 응답은 암호문 전체가 같은 경우 한 필드로 권한을 확인하고 공개 필드는 최신 값을 쓴다', async () => {
  const docs = Array.from({ length: 101 }, (_, i) => row(String(i), '암호-' + i, 900));
  for (const doc of docs) Object.assign(doc.data().privateFieldsV1!, { original: '원문', evidence: '근거' });
  const watch = watchLedger(ledgerRows(docs));
  watch.emit({ ...event(docs), metadata: { fromCache: true } });
  expect(watch.next).not.toHaveBeenCalled();
  expect(mockExecute).not.toHaveBeenCalled();
  watch.emit(event(docs));
  await watch.delivered;
  expect(watch.error).not.toHaveBeenCalled();
  expect(mockExecute).toHaveBeenCalledTimes(1);
  expect(mockExecute.mock.calls[0][1].items).toEqual([{ path: docs[0].ref.path, fields: { merchant: '암호-0' } }]);
  const opened = watch.next.mock.calls[0][0].docs;
  for (const i of [0, 100]) {
    expect(opened[i].data()).toEqual({ merchant: '초기-' + i, amount: 900 });
    expect(opened[i].get('original')).toBeUndefined();
    expect(opened[i].get('privateFieldsV1')).toBeUndefined();
  }
  watch.unsubscribe();
});

it('월 원장의 경로·소속·미표시 필드 암호문이 다르면 다시 열고 대기 중인 삭제도 순서대로 처리한다', async () => {
  const a = row('a', 'one'), b = row('b', 'two'), c = row('c', 'three'), d = row('d', 'four');
  Object.assign(b.data().privateFieldsV1!, { original: '이전' });
  const rows = ledgerRows([a, b, c, d]);
  rows[2].data.householdId = 'another';
  const moved = row('new', 'four');
  const changed = row('b', 'two');
  const watch = watchLedger(rows);
  watch.emit(event([a, changed, c, moved]));
  watch.emit(event([changed, c, moved], [{ type: 'removed', doc: a }]));
  await watch.delivered;
  await tick();
  expect(watch.error).not.toHaveBeenCalled();
  expect(mockExecute.mock.calls[0][1].items.map((item: { path: string }) => item.path))
    .toEqual([b.ref.path, c.ref.path, moved.ref.path]);
  expect(watch.next.mock.calls[0][0].docs.map((doc: Row) => doc.data().merchant))
    .toEqual(['초기-a', '가게-two', '가게-three', '가게-four']);
  expect(watch.next.mock.calls[1][0].docChanges()[0].doc.data().merchant).toBe('초기-a');
  watch.unsubscribe();
});

it('권한을 잃은 월 원장은 초기 값을 내보내지 않고 같은 결과로 재구독해도 전부 다시 확인한다', async () => {
  const docs = [row('a', 'one'), row('b', 'two')];
  const initial = ledgerRows(docs);
  const first = watchLedger(initial);
  mockExecute.mockRejectedValueOnce({ code: 'HOUSEHOLD_FORBIDDEN' });
  first.emit(event(docs));
  await first.delivered;
  expect(first.next).not.toHaveBeenCalled();
  expect(first.error).toHaveBeenCalledWith(expect.objectContaining({ code: 'permission-denied' }));
  const retry = watchLedger(initial);
  retry.emit(event(docs));
  await retry.delivered;
  expect(mockExecute.mock.calls.map(([, payload]) => payload.items.length)).toEqual([1, 2]);
  retry.unsubscribe();
});

it.each(['cancel', 'session'])('암호문 대조 중 %s이면 월 원장의 권한 요청과 응답을 버린다', async mode => {
  const docs = [row('a', 'one'), row('b', 'two')];
  const digest = jest.spyOn(crypto.subtle, 'digest');
  const watch = subscribe('query', ledgerRows(docs));
  watch.emit(event(docs));
  expect(digest).toHaveBeenCalledTimes(2);
  if (mode === 'cancel') watch.unsubscribe();
  else setClientSessionScope({ ...member, sessionGeneration: 2 });
  await Promise.all(digest.mock.results.map(result => result.value));
  await tick();
  expect(mockExecute).not.toHaveBeenCalled();
  expect(watch.next).not.toHaveBeenCalled();
  expect(watch.error).not.toHaveBeenCalled();
  watch.unsubscribe();
});

it('미리 읽은 지 4초 뒤 구독하고 최초 조회에서 5초가 지나면 모든 항목을 다시 연다', async () => {
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  try {
    const docs = [row('a', 'one'), row('b', 'two')];
    const rows = ledgerRows(docs);
    initialLedgerDeadline(rows);
    jest.advanceTimersByTime(4000);
    const watch = watchLedger(rows);
    jest.advanceTimersByTime(1001);
    watch.emit(event(docs));
    await watch.delivered;
    expect(mockExecute.mock.calls[0][1].items).toHaveLength(2);
    watch.unsubscribe();
  } finally { jest.useRealTimers(); }
});

it.each(['expired', 'no-crypto', 'pending-write'])('월 원장 초기 결과를 사용할 수 없는 %s이면 서버에서 다시 연다', async mode => {
  const docs = [row('a', 'one'), row('b', 'two')];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  if (mode === 'expired') jest.useFakeTimers();
  if (mode === 'no-crypto') Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
  try {
    const watch = watchLedger(ledgerRows(docs));
    if (mode === 'expired') jest.advanceTimersByTime(5_001);
    watch.emit({ ...event(docs), metadata: { fromCache: false, hasPendingWrites: mode === 'pending-write' } });
    await watch.delivered;
    expect(mockExecute.mock.calls[0][1].items).toHaveLength(2);
    expect(watch.next.mock.calls[0][0].docs[1].data().merchant).toBe('가게-two');
    watch.unsubscribe();
  } finally {
    if (mode === 'expired') jest.useRealTimers();
    if (mode === 'no-crypto') Object.defineProperty(globalThis, 'crypto', original);
  }
});

it('초기 조회가 성공한 문서 구독은 첫 서버 응답 전의 캐시를 복호화하지 않는다', async () => {
  const next = jest.fn();
  const stopWatch = live.onDocumentSnapshot(live.doc(source, 'one'), { includeMetadataChanges: true }, next, jest.fn(), true);
  const emit = (sdk.onSnapshot as jest.Mock).mock.calls[0][2];
  emit({ ...row('one', 'old'), metadata: { fromCache: true } });
  expect(mockExecute).not.toHaveBeenCalled();
  emit({ ...row('one', 'new'), metadata: { fromCache: false } });
  await tick();
  expect(mockExecute).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0][0].get('merchant')).toBe('가게-new');
  stopWatch();
});

it('첫 서버 응답에서 경로·암호문이 바뀐 행은 다시 열고, 이후에는 해당 구독의 변경분만 연다', async () => {
  const a = row('a', 'one'), b = row('b', 'two'), c = row('c', 'three');
  const initial = await readInitial([a, b, c]);
  const { emit, next, unsubscribe } = subscribe('query', initial);
  const updated = row('b', 'changed'), moved = row('new', 'three');
  emit(event([a, updated, moved]));
  emit(event([a, b, moved], [{ type: 'modified', doc: b }]));
  await tick();
  expect(mockExecute.mock.calls.map(([, payload]) => payload.items.map((item: { path: string }) => item.path)))
    .toEqual([[a.ref.path, b.ref.path, c.ref.path], [b.ref.path, moved.ref.path], [b.ref.path]]);
  expect(next.mock.calls[0][0].docs[1].data().merchant).toBe('가게-changed');
  expect(next.mock.calls[1][0].docs[1].data().merchant).toBe('가게-two');
  unsubscribe();
});

it('초기 조회와 다른 가구의 문서는 열거나 이전 결과와 합치지 않는다', async () => {
  const docs = [row('a', 'one'), row('b', 'two')];
  const initial = await readInitial(docs);
  const { emit, next, error, unsubscribe } = subscribe('query', initial);
  emit(event([docs[0], { ...docs[1], ref: { path: 'households/other/ledgerTransactions/b' } }]));
  await tick();
  expect(next).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledWith(expect.objectContaining({ code: 'permission-denied' }));
  expect(mockExecute).toHaveBeenCalledTimes(1);
  unsubscribe();
});

it.each(['member', 'logout', 'cancel', 'denied', 'retry', 'expired', 'late'])(
  'Lite 성공 뒤 %s 상태에서는 초기 평문으로 새 구독의 권한 검증을 건너뛰지 않는다', async mode => {
    const docs = [row('a', 'one'), row('b', 'two')];
    const initial = await readInitial(docs);
    if (mode === 'member') setClientSessionScope({ ...member, memberId: 'changed' });
    if (mode === 'logout') { clearClientSessionScope(); setClientSessionScope(member); }
    if (mode === 'expired' || mode === 'late') jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      if (mode === 'late') jest.advanceTimersByTime(5_001);
      let watch = subscribe('query', initial);
      if (mode === 'expired') jest.advanceTimersByTime(5_001);
      if (['cancel', 'denied', 'retry'].includes(mode)) {
        if (mode === 'denied') mockExecute.mockRejectedValueOnce({ code: 'HOUSEHOLD_FORBIDDEN' });
        watch.emit(event(docs));
        if (mode === 'cancel') watch.unsubscribe();
        await tick();
        if (mode === 'denied') expect(watch.error).toHaveBeenCalledWith(expect.objectContaining({ code: 'permission-denied' }));
        if (mode !== 'retry') expect(watch.next).not.toHaveBeenCalled();
        watch.unsubscribe();
        watch = subscribe('query', initial);
      }
      watch.emit(event(docs));
      await tick();
      expect(mockExecute.mock.calls.at(-1)![1].items).toHaveLength(2);
      expect(watch.next).toHaveBeenCalledTimes(1);
      watch.unsubscribe();
    } finally { jest.useRealTimers(); }
  });

it('홈에서만 첫 요청 중 도착한 목록을 묶고 응답을 원래 문서 순서로 나눈다', async () => {
  jest.mocked(isClientStartupInProgress).mockReturnValue(true);
  let release!: () => void;
  mockExecute.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ items: [{ merchant: '처음' }] });
  }));
  const first = subscribe(), second = subscribe(), third = subscribe(), cancelled = subscribe();
  first.emit(event([row('a', 'first')]));
  second.emit(event([row('b', 'second'), row('c', 'third')]));
  cancelled.emit(event([row('d', 'skip')]));
  third.emit(event([row('e', 'fourth')]));
  cancelled.unsubscribe();
  expect(mockExecute).toHaveBeenCalledTimes(1);
  release();
  await tick();
  expect(mockExecute.mock.calls.map(([, p]) => p.items.length)).toEqual([1, 3]);
  expect(first.next.mock.calls[0][0].docs[0].get('merchant')).toBe('처음');
  expect(second.next.mock.calls[0][0].docs.map((doc: Row) => doc.get('merchant')))
    .toEqual(['가게-second', '가게-third']);
  expect(third.next.mock.calls[0][0].docs[0].get('merchant')).toBe('가게-fourth');
  expect(cancelled.next).not.toHaveBeenCalled();
  first.unsubscribe(); second.unsubscribe(); third.unsubscribe();
});

it('이전 가구의 대기 중 요청과 응답은 폐기하고 새 세션은 즉시 시작한다', async () => {
  jest.mocked(isClientStartupInProgress).mockReturnValue(true);
  const first = subscribe(), waiting = subscribe();
  first.emit(event([row('1', 'first')]));
  waiting.emit(event([row('2', 'secret')]));
  setClientSessionScope({ ...member, sessionGeneration: 2 });
  const fresh = subscribe();
  fresh.emit(event([row('3', 'new')]));
  expect(mockExecute).toHaveBeenCalledTimes(2);
  await tick();
  expect(mockExecute.mock.calls.map(([, p]) => p.items[0].fields.merchant)).toEqual(['first', 'new']);
  expect(first.next).not.toHaveBeenCalled();
  expect(waiting.next).not.toHaveBeenCalled();
  expect(fresh.next).toHaveBeenCalledTimes(1);
  first.unsubscribe(); waiting.unsubscribe(); fresh.unsubscribe();
});

it('시작 요청을 합칠 때도 100건 한도와 응답 건수를 지킨다', async () => {
  jest.mocked(isClientStartupInProgress).mockReturnValue(true);
  const first = subscribe(), full = subscribe(), a = subscribe(), b = subscribe();
  mockExecute.mockImplementationOnce(async () => ({ items: [{ merchant: '첫째' }] }))
    .mockImplementationOnce(async () => ({ items: Array(100).fill({ merchant: '전체' }) }))
    .mockImplementationOnce(async () => ({ items: [{ merchant: '누락' }] }));
  first.emit(event([row('start', '1')]));
  full.emit(event(Array.from({ length: 100 }, (_, i) => row(String(i), 'x'))));
  a.emit(event([row('a', '2')]));
  b.emit(event([row('b', '3')]));
  await tick();
  expect(mockExecute.mock.calls.map(([, p]) => p.items.length)).toEqual([1, 100, 2]);
  expect(full.next.mock.calls[0][0].docs).toHaveLength(100);
  for (const listener of [a, b]) {
    expect(listener.next).not.toHaveBeenCalled();
    expect(listener.error.mock.calls[0][0].code).toBe('data-loss');
  }
  first.unsubscribe(); full.unsubscribe(); a.unsubscribe(); b.unsubscribe();
});

it('큰 문서는 100개보다 적어도 서버의 8MB 한도 안에서 나누어 요청한다', async () => {
  const docs = Array.from({ length: 9 }, (_, i) => row(String(i), 'x'.repeat(900_000)));
  (sdk.getDocs as jest.Mock).mockResolvedValue(event(docs));
  const result = await live.getDocs(source);
  expect(result.size).toBe(9);
  expect(mockExecute.mock.calls.map(([, payload]) => payload.items.length)).toEqual([8, 1]);
});

it('평문은 즉시 전달하고, 복호화 중에는 다음 변경과 삭제를 순서대로 전달한다', async () => {
  const { emit, next, unsubscribe } = subscribe();
  const plain = event([row('plain')]);
  emit(plain);
  expect(next.mock.calls[0][0]).toBe(plain);
  expect(mockExecute).not.toHaveBeenCalled();
  const a = row('a', 'one'), b = row('b', 'two'), changed = row('a', 'new');
  emit(event([a, b], [{ type: 'added', doc: a }, { type: 'added', doc: b }]));
  emit(event([changed, b], [{ type: 'modified', doc: changed }]));
  const metadata = event([changed, b]);
  emit(metadata);
  emit(event([b], [{ type: 'removed', doc: changed }]));
  await tick();
  expect(next).toHaveBeenCalledTimes(5);
  expect(next.mock.calls[1][0].docs[0].data().merchant).toBe('가게-one');
  expect(next.mock.calls[2][0].docChanges()[0].doc.data().merchant).toBe('가게-new');
  expect(next.mock.calls[3][0].docs[1].data().merchant).toBe('가게-two');
  expect(next.mock.calls[4][0].docChanges({ includeMetadataChanges: true })[0].doc.get('merchant')).toBe('가게-new');
  expect(mockExecute).toHaveBeenCalledTimes(2);
  expect(mockExecute.mock.calls[1][1]).toEqual({ items: [{ path: changed.ref.path, fields: { merchant: 'new' } }] });
  expect(b.get).toHaveBeenCalledTimes(1);
  unsubscribe();
  expect(stop).toHaveBeenCalledTimes(1);
});

it('단일 문서의 공개 필드 변경은 다시 복호화하지 않고 삭제 시 이전 평문을 비운다', async () => {
  const { emit, next, unsubscribe } = subscribe('document');
  emit(row('one', 'first'));
  emit(row('one', 'first', 900));
  emit({ ref: { path: prefix + '/one' }, get: () => undefined, data: () => undefined });
  emit(row('one', 'first'));
  await tick();
  expect(next.mock.calls[1][0].data()).toEqual({ amount: 900, merchant: '가게-first' });
  expect(next.mock.calls[2][0].data()).toBeUndefined();
  expect(mockExecute).toHaveBeenCalledTimes(2);
  unsubscribe();
});

it.each(['unsubscribe', 'switch', 'denied'])('처리 중 %s 이후에는 남은 요청과 결과를 폐기한다', async mode => {
  const { emit, fail, next, error, unsubscribe } = subscribe();
  emit(event(Array.from({ length: 101 }, (_, i) => row(String(i), 'cipher'))));
  emit(event([]));
  if (mode === 'unsubscribe') unsubscribe();
  if (mode === 'switch') setClientSessionScope({ ...member, principalUid: 'next' });
  if (mode === 'denied') fail({ code: 'permission-denied' });
  await tick();
  expect(mockExecute).toHaveBeenCalledTimes(1);
  expect(next).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledTimes(mode === 'denied' ? 1 : 0);
  unsubscribe();
  expect(stop).toHaveBeenCalledTimes(1);
});

it.each(['admin', 'other', 'missing'])('권한 없는 %s 세션은 암호문을 보내지 않는다', async mode => {
  if (mode === 'admin') setClientSessionScope({ ...member, accessMode: 'administrator-readonly' });
  if (mode === 'other') setClientSessionScope({ ...member, householdId: 'other' });
  if (mode === 'missing') clearClientSessionScope();
  (sdk.getDocFromServer as jest.Mock).mockResolvedValue(row('one', 'secret'));
  await expect(live.getDocFromServer(live.doc(source, 'one'))).rejects.toMatchObject({ code: 'permission-denied' });
  expect(mockExecute).not.toHaveBeenCalled();
});

it('카테고리 표시용 목록으로 기기 키를 검증하거나 다른 가구의 암호문을 대신 사용하지 않는다', async () => {
  const path = 'households/home/categoryCatalog';
  const display = { householdId: 'home', schemaVersion: 1, categoryOptions: [{ categoryId: 'food', name: '식비' }] };
  const encrypted = { ...display, privateFieldsV1: { categories: 'cipher' } };
  const read = (data: Record<string, unknown>) => {
    (sdk.getDocFromServer as jest.Mock).mockResolvedValue(storedRow(path, 'current', data));
    return live.readRecoveryChallenge('home');
  };
  await expect(read(encrypted)).resolves.toEqual({ path: path + '/current', fields: { categories: 'cipher' } });
  for (const invalid of [display, { ...encrypted, householdId: 'other' }, { ...encrypted, categories: [] }]) {
    await expect(read(invalid)).rejects.toThrow('RECOVERY_CHALLENGE_INVALID');
  }
});

it('개인 잔액 한 건만 기기에서 열고 평문·삭제·오류 또는 이전 세션의 응답은 표시하지 않는다', async () => {
  setClientSessionScope({ ...member, accessMode: 'member' });
  const scope = requireClientSessionScope();
  const publish = jest.fn();
  const unsubscribe = live.subscribeAndroidBalance(scope, publish);
  expect(sdk.onSnapshot).toHaveBeenCalledTimes(1);
  const [ref, , emit, fail] = (sdk.onSnapshot as jest.Mock).mock.calls[0];
  const path = 'households/home/localCurrencyBalances/android-member';
  expect(ref.path).toBe(path);
  const fields = { balanceInWon: 'encrypted' };
  const data = { householdId: 'home', updatedAt: sdk.Timestamp.now(), privateFieldsV1: fields };
  const event = (value: unknown, fromCache = false) => emit({ metadata: { fromCache }, data: () => value });
  await event(data, true);
  expect(publish).not.toHaveBeenCalled();
  for (const invalid of [undefined, { ...data, balanceInWon: 20 }, { ...data, privateFieldsV1: null },
    { ...data, householdId: 'other' }, { ...data, updatedAt: null }]) {
    await event(invalid);
    expect(publish).toHaveBeenLastCalledWith();
  }
  expect(mockReadLocalFields).not.toHaveBeenCalled();
  mockReadLocalFields.mockResolvedValueOnce({ items: [{ balanceInWon: 0 }] });
  await event(data);
  expect(mockReadLocalFields).toHaveBeenCalledWith(scope, [{ path, fields }]);
  expect(publish).toHaveBeenLastCalledWith(0);
  mockReadLocalFields.mockRejectedValueOnce(new Error('RECOVERY_KEY_MISSING'));
  await event(data);
  expect(publish).toHaveBeenLastCalledWith(undefined);
  mockReadLocalFields.mockResolvedValue({ items: [{ balanceInWon: 100 }] });
  publish.mockClear();
  const previous = event(data);
  await event(undefined);
  await previous;
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenLastCalledWith();
  fail(new Error('permission-denied'));
  expect(publish).toHaveBeenCalledTimes(2);
  unsubscribe();
  const stopAgain = live.subscribeAndroidBalance(scope, publish);
  const pending = (sdk.onSnapshot as jest.Mock).mock.calls[1][2]({ metadata: {}, data: () => data });
  setClientSessionScope({ ...member, accessMode: 'member', sessionGeneration: 2 });
  await pending;
  expect(publish).toHaveBeenCalledTimes(2);
  expect(mockExecute).not.toHaveBeenCalled();
  stopAgain();
});

it('회원 가구의 공개 규칙에서만 키워드를 읽고 금액·예산과 기존 규칙은 계속 보호한다', async () => {
  setClientSessionScope({ ...member, accessMode: 'member' });
  const scope = requireClientSessionScope();
  prepareDevice(scope, true);
  await preparingDevice(scope);
  const path = 'households/home/merchantRules';
  const rule = { householdId: 'home', publicRuleVersion: 1, keyword: '카페', mapping: { categoryId: 'coffee' } };
  const read = (collection: string, data: Record<string, unknown>) => {
    (sdk.getDocFromServer as jest.Mock).mockResolvedValue(storedRow(collection, 'rule', data));
    return live.getDocFromServer(live.doc(live.db, collection, 'rule'));
  };
  expect((await read(path, rule)).data()).toEqual(rule);
  for (const invalid of [
    { householdId: 'other' }, { publicRuleVersion: 2 }, { amount: 1000 }, { memo: '메모' },
    { budgetInWon: 5000 }, { privateFieldsV1: { keyword: 'encrypted' } },
  ]) {
    await expect(read(path, { ...rule, ...invalid })).rejects.toMatchObject({ code: 'data-loss' });
  }
  await expect(read('households/other/merchantRules', rule)).rejects.toMatchObject({ code: 'data-loss' });
  await expect(read(prefix, rule)).rejects.toMatchObject({ code: 'data-loss' });
  expect(mockExecute).not.toHaveBeenCalled();
}, 30000);

it('기기에서 읽을 때 가구 및 이전 경로의 금액·규칙이 평문으로 섞이면 렌더링하지 않는다', async () => {
  setClientSessionScope({ ...member, accessMode: 'member' });
  const scope = requireClientSessionScope();
  prepareDevice(scope, true);
  await preparingDevice(scope);
  for (const [path, field] of [
    ['households/home/merchantRules', 'keyword'],
    ['households/home/dividendEvents', 'totalAmount'],
    ['recurring_expenses', 'amount'],
    ['dividend_events', 'eligibleQuantity'],
    ['dividend_snapshots', 'events'],
  ]) {
    for (const other of [{}, { privateFieldsV1: { memo: 'encrypted' } }]) {
      const stored = storedRow(path, 'one', { householdId: 'home', [field]: 100, ...other });
      (sdk.getDocFromServer as jest.Mock).mockResolvedValue(stored);
      await expect(live.getDocFromServer(live.doc(live.db, path, 'one'))).rejects.toMatchObject({ code: 'data-loss' });
    }
  }
  expect(mockExecute).not.toHaveBeenCalled();
}, 30000);

it('단발 조회 중 사용자 변경 시 이전 결과를 전달하지 않는다', async () => {
  (sdk.getDoc as jest.Mock).mockResolvedValue(row('one', 'secret'));
  const pending = live.getDoc(live.doc(source, 'one'));
  await Promise.resolve();
  clearClientSessionScope();
  await expect(pending).rejects.toThrow('SESSION_CHANGED');
});

it.each([[], [{ wrong: 'field' }], [null]])('불완전한 응답 %j은 일반 필드와 섞지 않는다', async (...items) => {
  (sdk.getDocsFromServer as jest.Mock).mockResolvedValue(event([row('one', 'secret')]));
  mockExecute.mockResolvedValue({ items });
  await expect(live.getDocsFromServer(source)).rejects.toMatchObject({ code: 'data-loss' });
});

it.each([['FORBIDDEN', 'permission-denied'], ['HOUSEHOLD_FORBIDDEN', 'permission-denied'],
  ['AUTH_REQUIRED', 'unauthenticated'], ['PRIVATE_DATA_UNAVAILABLE', 'unavailable']])(
  '서버가 %s을 반환하면 후속 변경을 중단하고 오류를 한 번만 전달한다', async (code, expected) => {
    mockExecute.mockRejectedValue({ code });
    const { emit, next, error, unsubscribe } = subscribe();
    emit(event([row('one', 'secret')]));
    emit(event([]));
    await tick();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0].code).toBe(expected);
    expect(next).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

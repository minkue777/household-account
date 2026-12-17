/** @jest-environment node */
import * as sdk from 'firebase/firestore';
import * as lite from 'firebase/firestore/lite';
import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { firebaseConfig } from '@/platform/firebase/firebasePublicConfig';
import * as live from '@/platform/read-model/firestoreReadModel';
import * as server from '@/platform/read-model/firestoreServerReadModel';

const mockExecute = jest.fn();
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
  const stored: Record<string, unknown> = cipher
    ? { amount, privateFieldsV1: { merchant: cipher } } : { amount, merchant: '일반' };
  return {
    id, ref: { path: prefix + '/' + id }, data: () => stored, exists: () => true,
    get: jest.fn((field: string) => stored[field]),
  };
}
type Row = ReturnType<typeof row>;
function event(docs: Row[], changes: Array<{ doc: Row; type: string }> = []) {
  return { docs, size: docs.length, docChanges: jest.fn(() => changes), metadata: { fromCache: false } };
}
function subscribe(kind: 'document' | 'query' = 'query') {
  const next = jest.fn(), error = jest.fn();
  const unsubscribe = kind === 'query'
    ? live.onSnapshot(source, { includeMetadataChanges: true }, next, error)
    : live.onDocumentSnapshot(live.doc(source, 'one'), {}, next, error);
  const [, , emit, fail] = (sdk.onSnapshot as jest.Mock).mock.calls[0];
  return { next, error, emit, fail, unsubscribe };
}

beforeEach(() => {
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

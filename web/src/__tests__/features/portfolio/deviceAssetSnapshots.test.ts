/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { getDocs } from 'firebase/firestore';
import { getDocs as getLiteDocs } from 'firebase/firestore/lite';
import { clearClientSessionScope, requireClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
import { resetLoadedClientSessionState } from '@/composition/clientSessionResetRegistry';
import { deviceBindings } from '@/platform/privacy/deviceBinding';
import { createSessionKey, type SealedPayload } from '@/platform/privacy/deviceKeys';
import { isClientStartupInProgress } from '@/platform/performance/clientStartupDiagnostics';
import { readPreviousAssetDailySummary } from '@/platform/read-model/assetDailyChangeReadModel';
import { setHomeProtectionHint } from '@/platform/read-model/protectedHome';
import { peekAssetStatisticsHistory, readAssetStatisticsHistory } from '@/platform/reporting/assetStatisticsReadModel';

// Firestore 전송만 대체하고 실제 SDK 경계, 서버 필드 암호화, 웹 복호화와 차트 계산을 연결합니다.
function mockFirestore() {
  return {
    getFirestore: () => ({}), getDocs: jest.fn(), orderBy: jest.fn(), where: jest.fn(),
    documentId: jest.fn(), limit: jest.fn(), query: (path: string) => path,
    collection: (_db: unknown, ...path: string[]) => path.join('/'),
  };
}
const mockQuery = jest.fn();
jest.mock('firebase/firestore', () => mockFirestore());
jest.mock('firebase/firestore/lite', () => mockFirestore());
jest.mock('@/lib/firebaseApp', () => ({ app: {} }));
jest.mock('@/lib/firebase', () => ({ db: {} }));
jest.mock('@/platform/firebase/firebaseEmulatorConfig', () => ({ shouldConnectFirebaseEmulators: () => false }));
jest.mock('@/composition/webQueryRuntime', () => ({ getHouseholdQueryClient: () => ({ execute: mockQuery }) }));
jest.mock('@/platform/performance/clientStartupDiagnostics', () => ({ isClientStartupInProgress: jest.fn() }));
jest.mock('firebase-admin/firestore', () => ({ Timestamp: class {} }), { virtual: true });
jest.mock('../../../../../functions/src/observability/interactiveLatency', () => ({}));

type Item = { path: string; fields: Record<string, string> };
type Device = Awaited<ReturnType<typeof createSessionKey>>;
type PublicKey = { keyId: string; publicKey: import('node:crypto').KeyObject };
const { parseDevicePublicKey } = jest.requireActual<{
  parseDevicePublicKey(value: string): PublicKey;
}>('../../../../../functions/src/adapters/firebase/privacy/devicePilot');
const { sealField, sealFieldKeys } = jest.requireActual<{
  sealField(master: Buffer, id: string, path: string, field: string, value: unknown): string;
  sealFieldKeys(master: Buffer, id: string, recipient: PublicKey, items: Item[]): SealedPayload;
}>('../../../../../functions/src/adapters/firebase/privacy/fieldCipher');

const session = { householdId: 'home', principalUid: 'user', memberId: 'member', accessMode: 'member', sessionGeneration: 1 } as const;
const collection = 'households/home/assetSnapshots';
const end = '2026-12-31';
const master = randomBytes(32);
let device: Device;

function snapshot(localDate: string, stock: number, loan = 0, name = '이전 명의') {
  const path = collection + '/' + localDate;
  const amounts = {
    total: stock + loan, financial: stock, byType: { stock, loan },
    byOwnerRefKey: { 'profile:a': stock, household: loan },
  };
  const privateFieldsV1 = Object.fromEntries(Object.entries(amounts).map(([field, value]) =>
    [field, sealField(master, session.householdId, path, field, value)]));
  const data = { householdId: session.householdId, localDate, ownerDisplayNames: { 'profile:a': name, household: '가구' },
    privateFieldsV1 };
  return { id: localDate, ref: { path }, data: () => data };
}

beforeAll(async () => { device = await createSessionKey(); }, 30_000);
beforeEach(() => {
  resetLoadedClientSessionState();
  setClientSessionScope(session);
  const scope = requireClientSessionScope();
  deviceBindings.set(scope, device);
  setHomeProtectionHint(scope, true);
  jest.mocked(getDocs).mockReset();
  jest.mocked(getLiteDocs).mockReset();
  jest.mocked(isClientStartupInProgress).mockReturnValue(false);
  mockQuery.mockReset().mockImplementation(async (query: string, input: { devicePublicKey: string; items: Item[] }) => {
    if (query !== 'privacy.open-fields.v1' || input.devicePublicKey !== device.publicKey) throw new Error('UNEXPECTED_QUERY');
    return { sealedKeys: sealFieldKeys(master, session.householdId, parseDevicePublicKey(input.devicePublicKey), input.items) };
  });
});
afterEach(clearClientSessionScope);

it('첫 진입 중에도 245일치 키를 3회 직렬 대기하지 않고 첫 응답 전에 100+100+45건을 요청한다', async () => {
  jest.mocked(isClientStartupInProgress).mockReturnValue(true);
  let duplicateReads = 0;
  const days = Array.from({ length: 245 }, (_, i) => {
    const doc = snapshot(new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), i);
    return { ...doc, get(field: string) {
      if (field === 'privateFieldsV1') duplicateReads++;
      return Reflect.get(doc.data(), field);
    } };
  });
  (getLiteDocs as jest.Mock).mockResolvedValue({ docs: days });
  const serve = mockQuery.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  mockQuery.mockImplementation(async (...args) => {
    await gate;
    return serve(...args);
  });
  const read = readAssetStatisticsHistory(end);
  // 반환 시각에 좌우되지 않도록 첫 응답을 지연시킨 동안 시작된 요청 수로 비교합니다.
  await new Promise(resolve => setImmediate(resolve));
  const sizes = mockQuery.mock.calls.map(([, input]) => input.items.length);
  release();
  const totals = (await read).filter(row => row.assetId === 'TOTAL');
  expect(sizes).toEqual([100, 100, 45]);
  expect(mockQuery).toHaveBeenCalledTimes(3);
  expect(duplicateReads).toBe(0);
  expect(totals.map(row => row.balance)).toEqual(days.map((_, i) => i));
});

it('자산 화면은 전일 마감 한 건을, 통계는 미접속 기간의 같은 마감 기록을 묶어 기기에서 연다', async () => {
  const days = [snapshot('2026-02-28', 800, -700), snapshot('2026-03-01', 400, -600, '새 이름'),
    snapshot('2026-03-03', 0, 0, '새 이름')];
  (getDocs as jest.Mock).mockResolvedValue({ docs: [days[2]], empty: false });
  (getLiteDocs as jest.Mock).mockResolvedValue({ docs: days });
  expect(mockQuery).not.toHaveBeenCalled();
  await expect(readPreviousAssetDailySummary('home', '2026-03-04')).resolves.toEqual({
    localDate: '2026-03-03', total: 0, byOwnerRefKey: { household: 0, 'profile:a': 0 },
  });
  expect(getDocs).toHaveBeenCalledWith(collection);
  expect(getLiteDocs).not.toHaveBeenCalled();
  const [rows] = await Promise.all([readAssetStatisticsHistory(end), readAssetStatisticsHistory(end)]);
  expect(getLiteDocs).toHaveBeenCalledTimes(1);
  expect(getLiteDocs).toHaveBeenCalledWith(collection);
  expect(mockQuery.mock.calls.map(([, input]) => input.items.length)).toEqual([1, 3]);
  const values = (key: string) => rows.filter(row => row.assetId === key).map(row => [row.balance, row.changeAmount]);
  expect(values('TOTAL')).toEqual([[100, 0], [-200, -300], [0, 200]]);
  expect(values('FINANCIAL')).toEqual([[800, 0], [400, -400], [0, -400]]);
  expect(values('TYPE_loan')).toEqual([[-700, 0], [-600, 100], [0, 600]]);
  expect(values('OWNER_REF_profile:a')).toEqual([[800, 0], [400, -400], [0, -400]]);
  expect(rows.filter(row => row.ownerKey === 'profile:a').map(row => row.ownerDisplayName))
    .toEqual(['이전 명의', '새 이름', '새 이름']);
  expect(rows.some(row => row.date === '2026-03-02')).toBe(false);
});

it('100일을 넘는 기록은 문서당 호출 없이 묶어 읽고 마지막 묶음 실패 시 부분 차트를 남기지 않는다', async () => {
  const days = Array.from({ length: 103 }, (_, i) => snapshot(new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), i));
  (getLiteDocs as jest.Mock).mockResolvedValue({ docs: days });
  const amount = days[102].data().privateFieldsV1.total;
  days[102].data().privateFieldsV1.total = days[0].data().privateFieldsV1.total;
  await expect(readAssetStatisticsHistory(end)).rejects.toThrow();
  expect(peekAssetStatisticsHistory(end)).toBeUndefined();
  days[102].data().privateFieldsV1.total = amount;
  mockQuery.mockClear();
  const rows = await readAssetStatisticsHistory(end);
  expect(rows.filter(row => row.assetId === 'TOTAL')).toHaveLength(103);
  expect(mockQuery.mock.calls.map(([, input]) => input.items.length)).toEqual([100, 3]);
});

it.each(['total', 'financial', 'byType', 'byOwnerRefKey'])('마감의 %s만 평문이어도 기기에서 합치지 않는다', async field => {
  const entry = snapshot('2026-12-01', 700);
  delete entry.data().privateFieldsV1[field];
  Object.assign(entry.data(), { [field]: 1 });
  (getLiteDocs as jest.Mock).mockResolvedValue({ docs: [entry] });
  await expect(readAssetStatisticsHistory(end)).rejects.toMatchObject({ code: 'data-loss' });
  expect(mockQuery).not.toHaveBeenCalled();
});

it('응답이 도착하기 전에 계정이 바뀌면 이전 마감을 열지 않는다', async () => {
  (getLiteDocs as jest.Mock).mockImplementation(async () => {
    setClientSessionScope({ ...session, principalUid: 'other' });
    return { docs: [snapshot('2026-12-01', 700)] };
  });
  await expect(readAssetStatisticsHistory(end)).rejects.toThrow('STATISTICS_SESSION_CHANGED');
  expect(peekAssetStatisticsHistory(end)).toBeUndefined();
  expect(mockQuery).not.toHaveBeenCalled();
});

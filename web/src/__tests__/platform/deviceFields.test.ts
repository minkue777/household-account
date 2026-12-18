/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { openDeviceFields } from '@/platform/privacy/deviceFields';
import { createSessionKey, type SealedPayload } from '@/platform/privacy/deviceKeys';

// 웹 단독 CI에는 Admin SDK가 없으므로 동일한 시각 형식의 웹 SDK를 사용합니다.
jest.mock('firebase-admin/firestore', () => ({
  Timestamp: jest.requireActual('firebase/firestore/lite').Timestamp,
}), { virtual: true });
jest.mock('../../../../functions/src/observability/interactiveLatency', () => ({}));

type PublicKey = { keyId: string; publicKey: import('node:crypto').KeyObject };
type Fields = { path: string; fields: Record<string, string> };
const { sealField, sealFieldKeys } = jest.requireActual<{
  sealField(master: Buffer, id: string, path: string, name: string, value: unknown): string;
  sealFieldKeys(master: Buffer, id: string, device: PublicKey, items: Fields[]): SealedPayload;
}>('../../../../functions/src/adapters/firebase/privacy/fieldCipher');
const { parseDevicePublicKey, sealDevicePayload } = jest.requireActual<{
  parseDevicePublicKey(value: string): PublicKey;
  sealDevicePayload(device: PublicKey, id: string, purpose: string, value: unknown): SealedPayload;
}>('../../../../functions/src/adapters/firebase/privacy/devicePilot');

const householdId = 'alpha';
const master = randomBytes(32);
let device: Awaited<ReturnType<typeof createSessionKey>>;
let recipient: PublicKey;
beforeAll(async () => {
  device = await createSessionKey();
  recipient = parseDevicePublicKey(device.publicKey);
}, 30_000);

function item(path: string, data: Record<string, unknown>): Fields {
  return { path, fields: Object.fromEntries(Object.entries(data).map(([name, value]) =>
    [name, sealField(master, householdId, path, name, value)])) };
}
const first = item('households/alpha/ledgerTransactions/1', { amountInWon: 9100 });
const second = item('households/alpha/ledgerTransactions/2', { amountInWon: 3000 });
const keys = async (salts: Fields[]) => sealFieldKeys(master, householdId, recipient, salts);

it('동봉된 키로 1,000건을 순서대로 열며 일반 키 요청의 100건 제한과 페이지 무결성을 유지한다', async () => {
  const rows = Array.from({ length: 1000 }, (_, i) =>
    item('households/alpha/ledgerTransactions/' + i, { amountInWon: i + 1 }));
  const sealed = await keys(rows.map(({ path, fields }) => ({
    path, fields: { amountInWon: Buffer.from(fields.amountInWon, 'base64').subarray(0, 16).toString('base64') },
  })));
  const opened = await openDeviceFields(householdId, device, rows, sealed);
  expect(opened.items).toEqual(rows.map((_, i) => ({ amountInWon: i + 1 })));
  const fetch = jest.fn(keys);
  await expect(openDeviceFields(householdId, device, rows.slice(0, 101), fetch)).rejects.toThrow('DEVICE_FIELDS_INVALID');
  expect(fetch).not.toHaveBeenCalled();
  await expect(openDeviceFields(householdId, device, rows.slice(1), sealed)).rejects.toThrow('DEVICE_FIELDS_INVALID');
  await expect(openDeviceFields(householdId, device, [first], await keys([]))).rejects.toThrow('DEVICE_FIELDS_INVALID');
  await expect(openDeviceFields(householdId, device, [], await keys([]))).resolves.toEqual({ items: [] });
}, 30_000);

it('동봉된 키 페이지의 마지막 일부도 제자리에서 열고 마지막 인증 실패 시 앞 거래까지 반환하지 않는다', async () => {
  const rows = Array.from({ length: 513 }, (_, i) =>
    item('households/alpha/ledgerTransactions/' + i, { amountInWon: i + 1, merchant: '거래 ' + i }));
  const sealed = await keys(rows.map(({ path, fields }) => ({
    path, fields: Object.fromEntries(Object.entries(fields).map(([name, value]) =>
      [name, Buffer.from(value, 'base64').subarray(0, 16).toString('base64')])),
  })));
  const { items } = await openDeviceFields(householdId, device, rows, sealed);
  expect(items).toEqual(rows.map((_, i) => ({ amountInWon: i + 1, merchant: '거래 ' + i })));
  const last = rows[rows.length - 1].fields;
  const corrupted = Buffer.from(last.merchant, 'base64');
  corrupted[corrupted.length - 1] ^= 1;
  last.merchant = corrupted.toString('base64');
  await expect(openDeviceFields(householdId, device, rows, sealed)).rejects.toThrow(/^DEVICE_FIELDS_INVALID$/);
}, 30_000);

it('서버에 경로와 필드별 salt만 전달하고 가구·레거시 문서의 JSON과 시각을 요청 순서로 복원한다', async () => {
  const when = new Date('2026-12-18T00:00:00.125Z');
  const values = [
    first, item('households/alpha/assets/account/positions/gold', { quantity: 2.5, memo: '가계부 📘' }),
    item('recurring_expenses/plan', { tags: ['카페', false, null], updatedAt: when }),
  ];
  const fetchKeys = jest.fn(keys);
  const opened = await openDeviceFields(householdId, device, values, fetchKeys);
  expect(fetchKeys).toHaveBeenCalledTimes(1);
  expect(fetchKeys.mock.calls[0][0]).toEqual(values.map(({ path, fields }) => ({
    path, fields: Object.fromEntries(Object.entries(fields).map(([name, encrypted]) =>
      [name, Buffer.from(encrypted, 'base64').subarray(0, 16).toString('base64')])),
  })));
  expect(opened).toEqual({ items: [
    { amountInWon: 9100 }, { quantity: 2.5, memo: '가계부 📘' },
    { tags: ['카페', false, null], updatedAt: { __privateTimestamp: [Math.floor(when.getTime() / 1000), 125000000] } },
  ] });
});

it('가구가 다른 경로, 잘못된 필드와 짧거나 비표준인 암호문은 서버로 보내지 않는다', async () => {
  const fetchKeys = jest.fn(keys);
  for (const value of [
    { ...first, path: 'households/other/ledgerTransactions/1' },
    { ...first, path: 'households/alpha/ledgerTransactions/..' },
    { ...first, fields: {} }, { ...first, fields: { 'not.a.field': first.fields.amountInWon } },
    { ...first, fields: { memo: 'YWJj' } }, { ...first, fields: { memo: first.fields.amountInWon + '\n' } },
  ]) {
    await expect(openDeviceFields(householdId, device, [value], fetchKeys)).rejects.toThrow(/^DEVICE_FIELDS_INVALID$/);
  }
  expect(fetchKeys).not.toHaveBeenCalled();
});

it('필드 바꿔치기, 순서·키 세대·가구·용도 불일치, 손상된 키는 같은 오류로 전체 요청을 거부한다', async () => {
  const open = (fetch: Parameters<typeof openDeviceFields>[3]) =>
    openDeviceFields(householdId, device, [first, second], fetch);
  const responses: Parameters<typeof openDeviceFields>[3][] = [
    async () => undefined,
    async () => { throw new Error('sensitive network detail'); },
    async salts => keys(salts.reverse()),
    async salts => keys(salts.slice(0, 1)),
    async salts => ({ ...await keys(salts), keyId: '0'.repeat(64) }),
    async salts => sealFieldKeys(master, 'another', recipient, salts),
    async salts => sealDevicePayload(recipient, householdId, 'other-purpose', salts),
    async () => sealDevicePayload(recipient, householdId, 'field-keys', [{ amountInWon: 'bad' }, {}]),
  ];
  for (const response of responses) await expect(open(response)).rejects.toThrow(/^DEVICE_FIELDS_INVALID$/);
  const swapped = { ...first, fields: { memo: first.fields.amountInWon } };
  await expect(openDeviceFields(householdId, device, [swapped], keys)).rejects.toThrow(/^DEVICE_FIELDS_INVALID$/);
});

it('가족의 다른 세션은 동일한 원장 암호문을 자기 공개키로 새로 받은 응답으로만 연다', async () => {
  const next = await createSessionKey();
  await expect(openDeviceFields(householdId, next, [first], keys)).rejects.toThrow(/^DEVICE_FIELDS_INVALID$/);
  const nextRecipient = parseDevicePublicKey(next.publicKey);
  const opened = await openDeviceFields(householdId, next, [first],
    async salts => sealFieldKeys(master, householdId, nextRecipient, salts));
  expect(opened).toEqual({ items: [{ amountInWon: 9100 }] });
}, 30_000);

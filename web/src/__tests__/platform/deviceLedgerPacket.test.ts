/** @jest-environment node */
import { createCipheriv, randomBytes, type KeyObject } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createSessionKey, type SealedPayload } from '@/platform/privacy/deviceKeys';
import { openLedgerPacket } from '@/platform/privacy/deviceLedgerPacket';
import { importRecoveryKey } from '@/platform/privacy/householdRecovery';

jest.mock('firebase-admin/firestore', () => ({
  Timestamp: jest.requireActual('firebase/firestore/lite').Timestamp,
}), { virtual: true });
jest.mock('../../../../functions/src/observability/interactiveLatency', () => ({}));

// Functions의 암호화·필드 선택·직렬화까지 통과한 데이터를 웹에서 검증합니다.
type Recipient = { keyId: string; publicKey: KeyObject };
type Packet = { sealedRows: SealedPayload; months: Record<string, string>; reusedMonths: string[] };
const { parseDevicePublicKey, sealDeviceBytes } = jest.requireActual<{
  parseDevicePublicKey(value: string): Recipient;
  sealDeviceBytes(recipient: Recipient, household: string, purpose: string, bytes: Buffer): SealedPayload;
}>('../../../../functions/src/adapters/firebase/privacy/devicePilot');
const { sealField } = jest.requireActual<{
  sealField(key: Buffer, household: string, path: string, name: string, value: unknown): string;
}>('../../../../functions/src/adapters/firebase/privacy/fieldCipher');
const { deviceTransaction } = jest.requireActual<{
  deviceTransaction(household: string, path: string, stored: Record<string, unknown>): unknown;
}>('../../../../functions/src/adapters/firebase/privacy/ledgerDisplay');
const { CompactLedger } = jest.requireActual<{
  CompactLedger: new (gzipHeader?: boolean) => {
    append(id: string, path: string, display: unknown): boolean;
    seal(key: Buffer | 'local', household: string, recipient: Recipient, parts: unknown[], known: Record<string, string>,
      options?: { monthCache: { uid: string; memberId: string }; overview: boolean }): Packet;
  };
}>('../../../../functions/src/adapters/firebase/privacy/compactLedger');

const household = 'alpha';
const key = randomBytes(32);
let device: Awaited<ReturnType<typeof createSessionKey>>;
let recipient: Recipient;
beforeAll(async () => {
  device = await createSessionKey();
  recipient = parseDevicePublicKey(device.publicKey);
}, 30_000);

function append(ledger: InstanceType<typeof CompactLedger>, id: string, values: Record<string, unknown>,
  accountingDate = '2026-11-10', sourceId = id) {
  const path = 'households/alpha/ledgerTransactions/' + id;
  const source = 'households/alpha/ledgerTransactions/' + sourceId;
  const privateFieldsV1 = Object.fromEntries(Object.entries(values).map(([name, value]) =>
    [name, sealField(key, household, source, name, value)]));
  const data = { householdId: household, accountingDate, aggregateVersion: 2 };
  if (!ledger.append(id, path, deviceTransaction(household, path, { ...data, privateFieldsV1 }))) throw new Error();
  return { id, data, values };
}

function packet(ledger: InstanceType<typeof CompactLedger>, count: number, known = {}) {
  const parts = ['ledger-compact-v1', 'expense', null, null, null, null, count, null, null];
  const result = ledger.seal(key, household, recipient, parts, known);
  return { ...result, purpose: JSON.stringify([...parts, Object.entries(result.months).sort(), result.reusedMonths]) };
}

async function localKey(master: Buffer) {
  const code = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', code, iv);
  cipher.setAAD(Buffer.from(JSON.stringify(['household-recovery-v1', 'demo', household])));
  const bytes = Buffer.concat([iv, cipher.update(master), cipher.final(), cipher.getAuthTag()]);
  return importRecoveryKey({ projectId: 'demo', householdId: household, principalUid: 'u', memberId: 'm' },
    'gk1.' + bytes.toString('base64url'), code.toString('base64url'));
}

it('서버가 키 없이 봉인한 원장의 salt로 복호화하고 형식·키·가구·필드 바꿔치기를 거부한다', async () => {
  const local = await localKey(key);
  const ledger = new CompactLedger(true);
  const expected = Array.from({ length: 401 }, (_, i) =>
    append(ledger, '카페-' + i, { amountInWon: i + 500, merchant: '가게', memo: '점심', tags: ['식비'] }));
  function seal(count: number) {
    const parts = ['ledger-compact-local-v1', 'expense', null, null, null, null, count, null, null];
    const result = ledger.seal('local', household, recipient, parts, {}, {
      monthCache: { uid: 'u', memberId: 'm' }, overview: false,
    });
    expect(result).not.toHaveProperty('sealedMonthKeys');
    const purpose = JSON.stringify([...parts, false, true, Object.entries(result.months).sort(), result.reusedMonths]);
    return { purpose, sealed: result.sealedRows };
  }
  const { purpose, sealed } = seal(401);
  await expect(openLedgerPacket(household, device, purpose, sealed, local)).resolves.toEqual(expected);
  const invalid = /^DEVICE_LEDGER_PACKET_INVALID$/;
  await expect(openLedgerPacket(household, device, purpose, sealed)).rejects.toThrow(invalid);
  await expect(openLedgerPacket(household, device, purpose.replace('-local', ''), sealed, local)).rejects.toThrow(invalid);
  await expect(openLedgerPacket(household, device, purpose, sealed, await localKey(randomBytes(32)))).rejects.toThrow(invalid);
  await expect(openLedgerPacket('other', device, purpose, sealed, local)).rejects.toThrow(invalid);
  append(ledger, '교체', { amountInWon: 100 }, '2026-11-10', '카페-1');
  const moved = seal(402);
  await expect(openLedgerPacket(household, device, moved.purpose, moved.sealed, local)).rejects.toThrow(invalid);
}, 30_000);

it('다양한 표시 필드와 한글 ID를 원래 순서로 열고 서버가 검증한 달은 제외한다', async () => {
  const ledger = new CompactLedger();
  const a = append(ledger, '카페 ☕', { merchant: '카페', amountInWon: 2800, memo: null, tags: ['회의'] });
  const b = append(ledger, '가게', { amountInWon: 5700, mergedFrom: [{ merchant: '편의점', amount: 5000 }] }, '2026-12-11');
  const first = packet(ledger, 2);
  await expect(openLedgerPacket(household, device, first.purpose, first.sealedRows)).resolves.toEqual([a, b]);
  const next = packet(ledger, 2, { '2026-11': first.months['2026-11'] });
  await expect(openLedgerPacket(household, device, next.purpose, next.sealedRows)).resolves.toEqual([b]);
  const cached = packet(ledger, 2, first.months);
  await expect(openLedgerPacket(household, device, cached.purpose, cached.sealedRows)).resolves.toEqual([]);
  await expect(openLedgerPacket(household, device, first.purpose, cached.sealedRows)).rejects.toThrow('DEVICE_LEDGER_PACKET_INVALID');
});

it('서버가 헤더만 압축해도 모든 행의 한글 ID와 암호문 위치를 유지하고 작은 응답은 그대로 읽는다', async () => {
  const original = new CompactLedger();
  const compressed = new CompactLedger(true);
  const expected = Array.from({ length: 210 }, (_, i) => {
    const id = '카페-' + i;
    const values = { amountInWon: i + 1, merchant: '거래 ' + i };
    append(original, id, values);
    return append(compressed, id, values);
  });
  const full = packet(compressed, expected.length);
  expect(full.sealedRows.ciphertext.length).toBeLessThan(packet(original, expected.length).sealedRows.ciphertext.length);
  await expect(openLedgerPacket(household, device, full.purpose, full.sealedRows)).resolves.toEqual(expected);
  const small = packet(compressed, expected.length, full.months);
  await expect(openLedgerPacket(household, device, small.purpose, small.sealedRows)).resolves.toEqual([]);
});

it('gzip 헤더 해제 시 8MB까지 허용하고 1바이트 초과 또는 압축 손상 시 거절한다', async () => {
  function open(header: Buffer) {
    const body = Buffer.alloc(4 + header.length);
    header.copy(body, body.writeUInt32BE(header.length));
    return openLedgerPacket(household, device, 'fixture', sealDeviceBytes(recipient, household, 'fixture', body));
  }
  const empty = JSON.stringify({ names: [], rows: [] });
  const limit = empty.padEnd(8_000_000);
  await expect(open(gzipSync(limit))).resolves.toEqual([]);
  await expect(open(gzipSync(limit + ' '))).rejects.toThrow(/^DEVICE_LEDGER_PACKET_INVALID$/);
  await expect(open(gzipSync(empty).subarray(0, -4))).rejects.toThrow(/^DEVICE_LEDGER_PACKET_INVALID$/);
});

it('최대 5,000행을 빠짐없이 순서대로 열고 한도를 넘으면 거절한다', async () => {
  const ledger = new CompactLedger();
  const expected = Array.from({ length: 5000 }, (_, i) => append(ledger, String(i), { amountInWon: i + 1 }));
  const full = packet(ledger, 5000);
  await expect(openLedgerPacket(household, device, full.purpose, full.sealedRows)).resolves.toEqual(expected);
  append(ledger, 'extra', { amountInWon: 11 });
  const over = packet(ledger, 5001);
  await expect(openLedgerPacket(household, device, over.purpose, over.sealedRows)).rejects.toThrow('DEVICE_LEDGER_PACKET_INVALID');
}, 30_000);

it('가구, 세션 키, 목적, 암호문 검증에 실패하면 자료를 반환하지 않는다', async () => {
  const ledger = new CompactLedger();
  append(ledger, 'a', { amountInWon: 42 });
  const { purpose, sealedRows } = packet(ledger, 1);
  const altered = Buffer.from(sealedRows.ciphertext, 'base64');
  altered[altered.length - 1] ^= 1;
  const invalid = /^DEVICE_LEDGER_PACKET_INVALID$/;
  await expect(openLedgerPacket('beta', device, purpose, sealedRows)).rejects.toThrow(invalid);
  await expect(openLedgerPacket(household, { ...device, keyId: 'a'.repeat(64) }, purpose, sealedRows)).rejects.toThrow(invalid);
  await expect(openLedgerPacket(household, device, purpose + ' ', sealedRows)).rejects.toThrow(invalid);
  for (const ciphertext of [altered.toString('base64'), sealedRows.ciphertext + '\n', 'A'.repeat(8_000_004)]) {
    await expect(openLedgerPacket(household, device, purpose, { ...sealedRows, ciphertext })).rejects.toThrow(invalid);
  }
});

it('마지막 묶음의 경로가 다른 필드나 중복 거래 ID 때문에 실패해도 앞선 행을 부분 반환하지 않는다', async () => {
  const ledger = new CompactLedger();
  for (let i = 0; i < 400; i++) append(ledger, String(i), { amountInWon: i + 1 });
  append(ledger, '400', { amountInWon: 1 }, '2026-12-18', '0');
  const last = packet(ledger, 401);
  await expect(openLedgerPacket(household, device, last.purpose, last.sealedRows)).rejects.toThrow('DEVICE_LEDGER_PACKET_INVALID');
  const repeated = new CompactLedger();
  append(repeated, 'same', { amountInWon: 19 });
  append(repeated, 'same', { amountInWon: 20 });
  const duplicate = packet(repeated, 2);
  await expect(openLedgerPacket(household, device, duplicate.purpose, duplicate.sealedRows)).rejects.toThrow('DEVICE_LEDGER_PACKET_INVALID');
});

it('봉투 인증이 성공해도 잘못된 길이·경로·필드 사전·중복 필드를 거절한다', async () => {
  const row = ['a', {}, [[0, 29]]];
  const header = (rows: unknown[], names = ['amountInWon'], tail = 61) => {
    const payload = Buffer.from(JSON.stringify({ names, rows }));
    const bytes = Buffer.alloc(4 + payload.length + tail);
    payload.copy(bytes, bytes.writeUInt32BE(payload.length));
    return bytes;
  };
  for (const body of [
    Buffer.from([0, 0, 0, 200]), header([], [], 1), header([row], ['not.a.field']),
    header([row], ['memo', 'memo']), header([['../id', {}, [[0, 29]]]]),
    header([['a', {}, [[1, 29]]]]), header([['a', {}, [[0, 29], [0, 29]]]], ['memo', 'amountInWon'], 122),
    header([['a', { amountInWon: 5 }, [[0, 29]]]]), header([['a', {}, [[0, 28]]]]), header([row], ['memo'], 60),
  ]) {
    const sealed = sealDeviceBytes(recipient, household, 'fixture', body);
    await expect(openLedgerPacket(household, device, 'fixture', sealed)).rejects.toThrow(/^DEVICE_LEDGER_PACKET_INVALID$/);
  }
});

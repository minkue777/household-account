import { createDeviceFieldOpener, openDeviceRows, validDeviceFieldName } from './deviceFields';
import { openDeviceBytes, type SealedPayload } from './deviceKeys';

type Row = [id: string, data: Record<string, unknown>, fields: [nameIndex: number, cipherLength: number][]];
type Header = { names: string[]; rows: Row[] };

async function headerText(bytes: Uint8Array<ArrayBuffer>) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return decoder.decode(bytes);

  // 압축률이 높은 입력 전체가 한꺼번에 풀리지 않도록 입력도 작게 나눕니다.
  let offset = 0;
  const source = new ReadableStream<BufferSource>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset, offset + 4096));
      offset += 4096;
    },
  });
  const reader = source.pipeThrough(new DecompressionStream('gzip')).getReader();
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      try {
        // gzip에 적힌 해제 크기 대신 실제 출력 바이트를 기준으로 중단합니다.
        size += value.byteLength;
        if (size > 8_000_000) throw new Error();
        text += decoder.decode(value, { stream: true });
      } finally {
        value.fill(0);
      }
    }
  } finally {
    await reader.cancel();
  }
}

/** 길이와 필드 위치는 압축을 풀기 전 전송된 헤더 바이트 기준입니다. */
async function readHeader(bytes: Uint8Array<ArrayBuffer>, prefixSize: 16 | 32) {
  const end = 4 + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (end > bytes.length) throw new Error();
  const header: Header = JSON.parse(await headerText(bytes.subarray(4, end)));
  const { names, rows } = header;
  if (Object.keys(header).length !== 2 || !Array.isArray(names) || names.length > 128
    || !names.every(validDeviceFieldName) || new Set(names).size !== names.length
    || !Array.isArray(rows) || rows.length > 5000) throw new Error();

  const ids = new Set<string>();
  const encoder = new TextEncoder();
  const offsets = new Uint32Array(rows.length);
  let offset = end;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length !== 3) throw new Error();
    const [id, data, fields] = row;
    if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..' || /[\/\0]/.test(id)
      || encoder.encode(id).length > 1500 || ids.has(id) || !data || typeof data !== 'object' || Array.isArray(data)
      || !Array.isArray(fields) || fields.length === 0 || fields.length > names.length) throw new Error();
    ids.add(id);
    offsets[i] = offset;
    const seen = new Set<number>();
    for (const entry of fields) {
      if (!Array.isArray(entry) || entry.length !== 2) throw new Error();
      const [index, length] = entry;
      if (!Number.isInteger(index) || index < 0 || index >= names.length || seen.has(index)
        || Object.hasOwn(data, names[index]) || !Number.isSafeInteger(length) || length <= 28) throw new Error();
      seen.add(index);
      offset += prefixSize + length;
      if (offset > bytes.length) throw new Error();
    }
  }
  if (offset !== bytes.length) throw new Error();
  return { names, rows, offsets };
}

export async function openLedgerPacket(
  householdId: string, device: { key: CryptoKey; keyId: string }, purpose: string, sealed: SealedPayload,
  localKey?: CryptoKey,
): Promise<Array<{ id: string; data: Record<string, unknown>; values: Record<string, unknown> }>> {
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  try {
    if (!purpose.trim() || sealed.keyId !== device.keyId || sealed.ciphertext.length > 8_000_000
      || sealed.wrappedKey.length !== 512 || sealed.iv.length !== 16) throw new Error();
    // 새 형식은 원장의 salt(16), 기존 형식은 서버가 파생한 필드 키(32)를 전달합니다.
    const prefixSize = localKey ? 16 : 32;
    const openField = localKey
      ? (await import('./householdRecovery')).createLocalFieldOpener(localKey, householdId)
      : createDeviceFieldOpener(householdId, device);
    bytes = await openDeviceBytes(device.key, householdId, purpose, sealed);
    const body = bytes;
    const { names, rows, offsets } = await readHeader(body, prefixSize);
    return await openDeviceRows(rows, async ([id, data, fields], index) => {
      const path = 'households/' + householdId + '/ledgerTransactions/' + id;
      const values: Record<string, unknown> = {};
      let offset = offsets[index];
      for (const [nameIndex, length] of fields) {
        const name = names[nameIndex];
        const raw = body.subarray(offset, offset + prefixSize);
        offset += prefixSize;
        values[name] = await openField(path, name, raw, body.subarray(offset, offset + length));
        offset += length;
      }
      return { id, data, values };
    });
  } catch {
    throw new Error('DEVICE_LEDGER_PACKET_INVALID');
  } finally {
    bytes?.fill(0);
  }
}

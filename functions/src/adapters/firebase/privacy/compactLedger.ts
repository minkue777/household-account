import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { DocumentData } from "firebase-admin/firestore";
import { sealDeviceBytes, type DevicePilotKey } from "./devicePilot";
import { fieldContext } from "./fieldCipher";
import type { deviceTransaction } from "./ledgerDisplay";

type Display = ReturnType<typeof deviceTransaction>;
type MonthRow = [id: string, data: DocumentData, fields: Record<string, string>];

/** 캐시 적중 여부에 따라 페이지 경계가 바뀌지 않도록 항상 원본 전체 크기를 기준으로 자릅니다. */
export class CompactLedger {
  private readonly byMonth = new Map<string, MonthRow[]>();
  private readonly rows: Array<{ id: string; path: string; month: string; data: DocumentData; bytes: Display["bytes"] }> = [];
  private size = 1024; // 필드명 사전과 헤더 길이, GCM 태그

  constructor(private readonly gzipHeader = false) {}

  append(id: string, path: string, { data, fields, bytes }: Display, limit = 8_000_000 - 16_384) {
    const date = data.accountingDate;
    if (typeof date !== "string" || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(date)) {
      throw new Error("PRIVATE_DATE_INVALID");
    }
    const month = date.slice(0, 7);
    // 헤더 [필드 번호, 길이]와 구분자에 16바이트. 본문은 salt 16바이트 대신 파생키 32바이트입니다.
    let size = this.size + Buffer.byteLength(JSON.stringify([id, data, []])) + 1;
    for (const value of Object.values(bytes)) size += 16 + 32 + value.length - 16;
    const group = this.byMonth.get(month) ?? [];
    const months = this.byMonth.size + (group.length ? 0 : 1);
    if (4 * Math.ceil(size / 3) + months * 100 > limit) return false;
    this.size = size;
    group.push([id, data, fields]);
    this.byMonth.set(month, group);
    this.rows.push({ id, path, month, data, bytes });
    return true;
  }

  seal(key: Buffer, householdId: string, pilot: DevicePilotKey, purposeParts: readonly (string | number | null)[],
    knownMonths: Record<string, string>) {
    const months: Record<string, string> = {};
    const reused = new Set<string>();
    for (const [month, group] of this.byMonth) {
      // 검색은 ID 순, 통계는 날짜 순입니다. 같은 달 같은 표시 내용은 같은 해시가 됩니다.
      group.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      months[month] = createHash("sha256").update(JSON.stringify(group)).digest("hex");
      if (months[month] === knownMonths[month]) reused.add(month);
    }
    const reusedMonths = [...reused].sort();
    const purpose = JSON.stringify([...purposeParts, Object.entries(months).sort(), reusedMonths]);
    const changed = this.rows.filter(row => !reused.has(row.month));
    const names = new Map<string, number>();
    let length = 0;
    const rows = changed.map(({ id, data, bytes }) => [id, data, Object.entries(bytes).map(([name, field]) => {
      if (!names.has(name)) names.set(name, names.size);
      length += 32 + field.length - 16;
      return [names.get(name), field.length - 16];
    })]);
    let header: Buffer = Buffer.from(JSON.stringify({ names: [...names.keys()], rows }));
    // 키와 암호문을 붙이기 전에 반복되는 공개 필드와 길이 표만 압축합니다.
    if (this.gzipHeader && header.length >= 4_096) {
      const compressed = gzipSync(header, { level: 1 });
      if (compressed.length < header.length) header = compressed;
    }
    const body = Buffer.alloc(4 + header.length + length);
    try {
      let offset = body.writeUInt32BE(header.length);
      offset += header.copy(body, offset);
      for (const { path, bytes } of changed) {
        for (const [name, field] of Object.entries(bytes)) {
          // 원장의 본문은 열지 않고 원래 IV·암호문·인증 태그를 그대로 전달합니다.
          const { derived } = fieldContext(key, field.subarray(0, 16), householdId, path, name);
          try {
            offset += derived.copy(body, offset);
          } finally {
            derived.fill(0);
          }
          offset += field.copy(body, offset, 16);
        }
      }
      return { months, reusedMonths, sealedRows: sealDeviceBytes(pilot, householdId, purpose, body) };
    } finally {
      body.fill(0);
    }
  }
}

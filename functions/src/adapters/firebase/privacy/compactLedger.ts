import { createHash, hkdfSync } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { DocumentData } from "firebase-admin/firestore";
import { sealDeviceBytes, sealDevicePayload, type DevicePilotKey } from "./devicePilot";
import { fieldContext } from "./fieldCipher";
import { fieldPrefix } from "./deviceCaptureFields";
import type { deviceTransaction } from "./ledgerDisplay";

type Display = ReturnType<typeof deviceTransaction>;
type MonthRow = [id: string, data: DocumentData, fields: Record<string, string>];
type CacheMember = { uid: string; memberId: string };
export interface CompactOptions {
  overview?: boolean;
  monthCache?: CacheMember;
}

const overviewFields = new Set(["amountInWon", "categoryId", "category"]);

function sealMonthKeys(key: Buffer, householdId: string, pilot: DevicePilotKey, member: CacheMember,
  transactionType: string, purpose: string, months: Record<string, string>, reused: string[], overview: boolean) {
  // 이미 저장된 달은 모두 열어야 하므로 나머지는 최근 달부터 한도 내에서만 제공합니다.
  const selected = new Set(reused);
  if (!overview) for (const month of Object.keys(months).sort().reverse()) {
    if (selected.size >= 120) break;
    selected.add(month);
  }
  const keys: Record<string, string> = {};
  for (const month of selected) {
    const digest = months[month];
    const info = Buffer.from(JSON.stringify(["ledger-month-cache-key-v1", householdId,
      member.uid, member.memberId, transactionType, month, digest]));
    const derived = Buffer.from(hkdfSync("sha256", key, Buffer.from(digest, "hex"), info, 32));
    try {
      keys[month] = derived.toString("base64");
    } finally {
      derived.fill(0);
    }
  }
  return sealDevicePayload(pilot, householdId, "ledger-month-keys-v1:" + purpose, keys);
}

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
    // 두 전송 형식의 페이지 경계와 월별 해시를 맞추기 위해 큰 쪽인 파생키 32바이트 기준으로 계산합니다.
    let size = this.size + Buffer.byteLength(JSON.stringify([id, data, []])) + 1;
    for (const value of Object.values(bytes)) size += 16 + 32 + value.length - 16;
    const group = this.byMonth.get(month) ?? [];
    const months = this.byMonth.size + (group.length ? 0 : 1);
    // 캐시 옵션과 관계없이 월별 키 120개를 봉인한 응답 공간을 동일하게 확보합니다.
    if (4 * Math.ceil(size / 3) + months * 100 + 12_288 > limit) return false;
    this.size = size;
    group.push([id, data, fields]);
    this.byMonth.set(month, group);
    this.rows.push({ id, path, month, data, bytes });
    return true;
  }

  seal(key: Buffer | "local", householdId: string, pilot: DevicePilotKey, purposeParts: readonly (string | number | null)[],
    knownMonths: Record<string, string>, options: CompactOptions = {}) {
    const months: Record<string, string> = {};
    const reused = new Set<string>();
    for (const [month, group] of this.byMonth) {
      // 검색은 ID 순, 통계는 날짜 순입니다. 같은 달 같은 표시 내용은 같은 해시가 됩니다.
      group.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      months[month] = createHash("sha256").update(JSON.stringify(group)).digest("hex");
      if (months[month] === knownMonths[month]) reused.add(month);
    }
    const reusedMonths = [...reused].sort();
    const { overview = false, monthCache } = options;
    const flags = overview || monthCache ? [overview, !!monthCache] : [];
    const purpose = JSON.stringify([...purposeParts, ...flags, Object.entries(months).sort(), reusedMonths]);
    const changed = this.rows.filter(row => !reused.has(row.month));
    const names = new Map<string, number>();
    const contents: [string, string, Buffer][] = [];
    let length = 0;
    const rows = changed.map(({ id, path, data, bytes }) => {
      if (overview && !bytes.amountInWon) throw new Error("PRIVATE_AMOUNT_INVALID");
      const fields = [];
      for (const [name, field] of Object.entries(bytes)) {
        if (overview && !overviewFields.has(name)) continue;
        if (!names.has(name)) names.set(name, names.size);
        const prefixSize = key === "local" ? 16 : fieldPrefix(field).length;
        fields.push([names.get(name), field.length - prefixSize]);
        contents.push([path, name, field]);
        length += key === "local" ? field.length : 32 + field.length - prefixSize;
      }
      return [id, data, fields];
    });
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
      for (const [path, name, field] of contents) {
        if (key === "local") {
          // 기기에서 파생할 수 있도록 원본 salt·IV·암호문·인증 태그를 한 번에 복사합니다.
          offset += field.copy(body, offset);
          continue;
        }
        // 원장의 본문은 열지 않고 원래 IV·암호문·인증 태그를 그대로 전달합니다.
        const prefix = fieldPrefix(field);
        const { derived } = fieldContext(key, prefix, householdId, path, name);
        try {
          offset += derived.copy(body, offset);
        } finally {
          derived.fill(0);
        }
        offset += field.copy(body, offset, prefix.length);
      }
      const sealedRows = sealDeviceBytes(pilot, householdId, purpose, body);
      const sealedMonthKeys = key !== "local" && monthCache && sealMonthKeys(key, householdId, pilot, monthCache,
        String(purposeParts[1]), purpose, months, reusedMonths, overview);
      return { months, reusedMonths, sealedRows, ...(sealedMonthKeys ? { sealedMonthKeys } : {}) };
    } finally {
      body.fill(0);
    }
  }
}

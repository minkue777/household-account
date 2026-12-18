import { createDecipheriv, createHash, generateKeyPairSync, privateDecrypt, randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { FieldPath, type Firestore } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { sealField } from "../../../src/adapters/firebase/privacy/fieldCipher";
import { privateFieldsQuery } from "../../../src/bootstrap/queries/privateFieldsQuery";
import { homeMonthQuery } from "../../../src/bootstrap/queries/homeMonthQuery";
import { searchPageQuery } from "../../../src/bootstrap/queries/searchPageQuery";
import { assetStatisticsQuery } from "../../../src/bootstrap/queries/assetStatisticsQuery";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
const der = publicKey.export({ format: "der", type: "spki" });
const devicePublicKey = der.toString("base64");
const deviceKeyId = createHash("sha256").update(der).digest("hex");
const home = "households/alpha";
const membership = home + "/memberships/uid";
const path = home + "/ledgerTransactions/txn";
const pilot = { lifecycleState: "active", encryptionVersion: 1, encryptedHouseholdKey: "wrapped", devicePilot: true };

function setup() {
  const raw = new InMemoryFirestore();
  raw.seed(home, pilot);
  raw.seed(membership, { lifecycleState: "active", householdId: "alpha", memberId: "member" });
  raw.seed("operations/devicePrivacyPilot", { version: 1, householdId: "alpha" });
  const key = randomBytes(32);
  const unwrap = vi.fn(async () => key);
  const db = privacyFirestore(raw as unknown as Firestore, { unwrap, wrap: async () => "wrapped" });
  const handler = privateFieldsQuery(db);
  const query = (payload: Record<string, unknown>, read = true) => handler.execute({
    principalUid: "uid", actor: { principalUid: "uid", householdId: "alpha", actingMemberId: "member",
      capabilities: read ? ["household.read"] : [] },
    envelope: { contractVersion: "household-query.v1", queryId: "field-test",
      query: "privacy.open-fields.v1", householdId: "alpha", payload },
  });
  return { db, raw, key, query, unwrap };
}

function decryptBytes(key: Buffer, iv: Buffer, aad: string[], value: Buffer) {
  const aes = createDecipheriv("aes-256-gcm", key, iv);
  aes.setAAD(Buffer.from(JSON.stringify(aad)));
  aes.setAuthTag(value.subarray(-16));
  return Buffer.concat([aes.update(value.subarray(0, -16)), aes.final()]);
}

function decrypt(key: Buffer, iv: Buffer, aad: string[], value: Buffer) {
  return JSON.parse(decryptBytes(key, iv, aad, value).toString("utf8"));
}

function openKeys(sealed: Record<string, string>) {
  const aes = privateDecrypt({ key: privateKey, oaepHash: "sha256" }, Buffer.from(sealed.wrappedKey, "base64"));
  return decrypt(aes, Buffer.from(sealed.iv, "base64"), ["device-payload-v1", "alpha", "field-keys", deviceKeyId],
    Buffer.from(sealed.ciphertext, "base64")) as Record<string, string>[];
}

describe("기기에서 여는 구독 필드", () => {
  it("회원 문서가 활성 상태여도 로그인 주체의 조회 권한이 없으면 기존 API로도 복호화할 수 없다", async () => {
    const { db, unwrap } = setup();
    const queries = [
      [homeMonthQuery(db), { month: "2026-12" }],
      [searchPageQuery(db), { transactionType: "expense" }],
      [searchPageQuery(db, "range"), { transactionType: "all", startDate: "2026-12-01", endDate: "2026-12-31" }],
      [assetStatisticsQuery(db, "history"), { endDate: "2026-12-31" }],
      [assetStatisticsQuery(db, "dividends"), { year: 2026 }],
    ] as const;
    for (const [handler, payload] of queries) {
      await expect(handler.execute({
        principalUid: "uid", actor: { principalUid: "uid", householdId: "alpha", actingMemberId: "member", capabilities: [] },
        envelope: { contractVersion: "household-query.v1", queryId: "revoked",
          query: "private-read", householdId: "alpha", payload },
      })).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    }
    expect(unwrap).not.toHaveBeenCalled();
  });

  it("기기 등록 없이 임시 키로 여러 문서의 기존 암호문을 요청 순서대로 열고 다른 필드 키는 거부한다", async () => {
    const { key, query } = setup();
    const rows = [
      { path, values: { amountInWon: 7219, merchant: "테스트 상점" } },
      { path: "dividend_snapshots/example", values: { monthlyData: [500, 900] } },
    ];
    const encrypted = rows.map(row => Object.entries(row.values).map(([name, value]) => ({
      name, value, bytes: Buffer.from(sealField(key, "alpha", row.path, name, value), "base64"),
    })));
    const items = rows.map((row, i) => ({ path: row.path, fields: Object.fromEntries(
      encrypted[i].map(({ name, bytes }) => [name, bytes.subarray(0, 16).toString("base64")]),
    ) }));
    const response = await query({ devicePublicKey, items }) as { sealedKeys: Record<string, string> };
    expect(response).toEqual({ sealedKeys: { version: 1, keyId: deviceKeyId, wrappedKey: expect.any(String),
      iv: expect.any(String), ciphertext: expect.any(String) } });
    const maps = openKeys(response.sealedKeys);
    expect(maps).toHaveLength(rows.length);
    expect(JSON.stringify(maps)).not.toContain(key.toString("base64"));
    for (const [i, fields] of encrypted.entries()) {
      expect(Object.keys(maps[i]).sort()).toEqual(Object.keys(rows[i].values).sort());
      for (const { name, value, bytes } of fields) {
        const read = (encoded: string) => decrypt(Buffer.from(encoded, "base64"), bytes.subarray(16, 28),
          ["household-field-v1", "alpha", rows[i].path, name], bytes.subarray(28));
        expect(read(maps[i][name])).toEqual(value);
        expect(() => read(i === 0 ? maps[1].monthlyData : maps[0].merchant)).toThrow();
      }
    }
  });

  it("암호문 혼합·비표준 salt·공개 필드·다른 가구·서버 경로는 키 조회 전 거부한다", async () => {
    const { key, query, unwrap } = setup();
    const salt = Buffer.alloc(16).toString("base64");
    const item = { path, fields: { amountInWon: salt } };
    const full = sealField(key, "alpha", path, "amountInWon", 1000);
    for (const invalid of [
      { ...item, path: "households/beta/ledgerTransactions/other" },
      { ...item, path: home + "/captureRecords/row" },
      { ...item, path: home + "/assetAutomationPlans/plan" },
      { ...item, path: "shortcutReceipts/row" },
      { ...item, path: "outboxEvents/row" },
      { ...item, fields: {} }, { ...item, fields: { accountingDate: salt } },
      { ...item, fields: { "amount.nested": salt } }, { ...item, ciphertext: full },
      ...[full, 1, salt.slice(0, -2), salt.slice(0, 21) + "B==", Buffer.alloc(17).toString("base64")]
        .map(amountInWon => ({ path, fields: { amountInWon } })),
    ]) {
      await expect(query({ devicePublicKey, items: [item, invalid] })).rejects.toThrow("INVALID_PAYLOAD");
    }
    expect(unwrap).not.toHaveBeenCalled();
  });

  it("잘못된 임시 키와 구형 키 ID 요청을 KMS 조회나 일반 응답 없이 거부한다", async () => {
    const { query, unwrap } = setup();
    const items = [{ path, fields: { merchant: randomBytes(16).toString("base64") } }];
    const shortKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "der", type: "spki" });
    for (const bad of ["", null, false, "xx", devicePublicKey + " ", shortKey.toString("base64")]) {
      await expect(query({ devicePublicKey: bad, items })).rejects.toThrow("INVALID_PAYLOAD");
    }
    await expect(query({ deviceKeyId, items })).rejects.toThrow("INVALID_PAYLOAD");
    await expect(query({ deviceKeyId, devicePublicKey, items })).rejects.toThrow("INVALID_PAYLOAD");
    expect(unwrap).not.toHaveBeenCalled();
  });

  it("가구 키가 캐시되어도 매번 파일럿과 회원 권한을 확인한다", async () => {
    const { raw, query } = setup();
    const payload = { devicePublicKey, items: [{ path, fields: { merchant: randomBytes(16).toString("base64") } }] };
    await expect(query(payload)).resolves.toHaveProperty("sealedKeys");
    await expect(query(payload, false)).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    await expect(query({ items: payload.items }, false)).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    raw.seed(home, { ...pilot, devicePilot: false });
    await expect(query(payload)).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    raw.seed(home, pilot);
    raw.seed("operations/devicePrivacyPilot", { version: 1, householdId: "other" });
    await expect(query(payload)).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    raw.seed("operations/devicePrivacyPilot", { version: 1, householdId: "alpha" });
    raw.seed(membership, { lifecycleState: "active", householdId: "alpha", memberId: "member", capabilities: [] });
    await expect(query(payload)).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    await expect(query({ items: payload.items })).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    raw.remove(membership);
    await expect(query(payload)).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
  });
});

describe("기기에서 여는 원장 검색과 기간 조회", () => {
  const expense = { householdId: "alpha", accountingDate: "2026-12-01", transactionType: "expense" };
  const bounds = { startDate: "2026-12-01", endDate: "2026-12-31" };

  function ledger() {
    vi.spyOn(FieldPath, "documentId").mockReturnValue("__name__" as unknown as FieldPath);
    const fixture = setup();
    const request = (mode: "search" | "range", payload: Record<string, unknown>,
      principalUid = "uid", actingMemberId = "member") =>
      searchPageQuery(fixture.db, mode).execute({
        principalUid, actor: { principalUid, householdId: "alpha", actingMemberId,
          capabilities: ["household.read"] },
        envelope: { contractVersion: "household-query.v1", queryId: "ledger-device",
          query: "ledger.get-" + mode + "-page.v1", householdId: "alpha",
          payload: { transactionType: "expense", devicePublicKey, ...(mode === "range" ? bounds : {}), ...payload } },
      });
    const page = (mode: "search" | "range", payload: Record<string, unknown> = {}) =>
      request(mode, payload) as Promise<{
        transactions: Array<{ id: string; data: Record<string, unknown>; fields: Record<string, string> }>;
        sealedKeys: Record<string, string>; nextAfterId: string | null;
      }>;
    const compact = (mode: "search" | "range", payload: Record<string, unknown> = {}, uid?: string, memberId?: string) =>
      request(mode, { deviceFormat: "compact-v1", ...payload }, uid, memberId) as Promise<CompactPage>;
    return { ...fixture, page, compact };
  }

  type CompactPage = {
    scanned: number; nextAfterId: string | null; nextAfterDate?: string | null;
    months: Record<string, string>; reusedMonths: string[]; sealedRows: Record<string, string>;
    sealedMonthKeys?: Record<string, string>;
  };

  function compactPurpose(page: CompactPage, query: Record<string, unknown>) {
    const options = query.overview || query.monthCache ? [!!query.overview, !!query.monthCache] : [];
    const format = query.deviceFormat === "compact-local-v1" ? "ledger-compact-local-v1" : "ledger-compact-v1";
    return JSON.stringify([format, query.transactionType ?? "expense", query.startDate ?? null,
      query.endDate ?? null, query.afterId ?? null, query.afterDate ?? null, page.scanned, page.nextAfterId,
      page.nextAfterDate ?? null, ...options, Object.entries(page.months).sort(), [...page.reusedMonths].sort()]);
  }

  function readMonthKeys(page: CompactPage, query: Record<string, unknown>, recipient = privateKey) {
    const sealed = page.sealedMonthKeys!;
    const purpose = "ledger-month-keys-v1:" + compactPurpose(page, query);
    const key = privateDecrypt({ key: recipient, oaepHash: "sha256" }, Buffer.from(sealed.wrappedKey, "base64"));
    return decrypt(key, Buffer.from(sealed.iv, "base64"), ["device-payload-v1", "alpha", purpose, sealed.keyId],
      Buffer.from(sealed.ciphertext, "base64")) as Record<string, string>;
  }

  function readCompactBody(page: CompactPage, query: Record<string, unknown> = {}) {
    const sealed = page.sealedRows;
    const purpose = compactPurpose(page, query);
    const key = privateDecrypt({ key: privateKey, oaepHash: "sha256" }, Buffer.from(sealed.wrappedKey, "base64"));
    return decryptBytes(key, Buffer.from(sealed.iv, "base64"), ["device-payload-v1", "alpha", purpose, deviceKeyId],
      Buffer.from(sealed.ciphertext, "base64"));
  }

  function openCompact(page: CompactPage, query: Record<string, unknown> = {}) {
    const body = readCompactBody(page, query);
    let offset = 4 + body.readUInt32BE();
    const encoded = body.subarray(4, offset);
    const header: { names: string[]; rows: [string, Record<string, unknown>, [number, number][]][] } =
      JSON.parse((encoded.readUInt16BE() === 0x1f8b ? gunzipSync(encoded) : encoded).toString("utf8"));
    const opened = header.rows.map(([id, data, fields]) => {
      for (const [index, length] of fields) {
        const name = header.names[index];
        const derived = body.subarray(offset, offset + 32);
        const value = body.subarray(offset + 32, offset + 32 + length);
        data[name] = decrypt(derived, value.subarray(0, 12),
          ["household-field-v1", "alpha", home + "/ledgerTransactions/" + id, name], value.subarray(12));
        offset += 32 + length;
      }
      return { id, data };
    });
    expect(offset).toBe(body.length);
    return opened;
  }

  it("KMS에 연결하지 않고 검색·통계에 원본 암호문만 보내고 검증된 달은 재사용한다", async () => {
    const { raw, compact, key, unwrap } = ledger();
    const local = { deviceFormat: "compact-local-v1", monthCache: true };
    const summary = { ...local, ...bounds, overview: true };
    const amount = sealField(key, "alpha", path, "amountInWon", 3710);
    const merchant = sealField(key, "alpha", path, "merchant", "시험 가게");
    const hidden = sealField(key, "alpha", path, "rawText", "원문");
    raw.seed(path, { ...expense, privateFieldsV1: { merchant, amountInWon: amount, rawText: hidden } });
    unwrap.mockRejectedValue(new Error("KMS_OFFLINE"));
    const first = await compact("search", local);
    expect(first).not.toHaveProperty("sealedMonthKeys");
    expect(() => readCompactBody(first, { monthCache: true })).toThrow();
    const packet = readCompactBody(first, local);
    expect(packet.subarray(4 + packet.readUInt32BE())).toEqual(Buffer.concat([
      Buffer.from(merchant, "base64"), Buffer.from(amount, "base64"),
    ]));
    const overview = await compact("range", summary);
    expect(overview.months).toEqual(first.months);
    expect(overview).not.toHaveProperty("sealedMonthKeys");
    const body = readCompactBody(overview, summary);
    expect(body.subarray(4 + body.readUInt32BE())).toEqual(Buffer.from(amount, "base64"));
    const hit = await compact("range", { ...summary, knownMonths: first.months });
    expect(hit.reusedMonths).toEqual(["2026-12"]);
    expect(openCompact(hit, summary)).toEqual([]);
    expect(() => readCompactBody({ ...hit, reusedMonths: [] }, summary)).toThrow();
    expect(unwrap).not.toHaveBeenCalled();
    // 기존 형식의 월별 사본도 같은 원장과 대조하며 구버전의 응답 계약은 그대로 유지한다.
    unwrap.mockResolvedValue(key);
    const legacy = await compact("search", { monthCache: true, knownMonths: first.months });
    expect(legacy.reusedMonths).toEqual(["2026-12"]);
    expect(legacy).toHaveProperty("sealedMonthKeys");
    expect(unwrap).toHaveBeenCalledTimes(1);
  });

  it("로컬 키 조회도 매번 기기·가구·회원·암호문을 검사하고 실패 시 기존 키로 우회하지 않는다", async () => {
    const { raw, compact, unwrap } = ledger();
    const local = { deviceFormat: "compact-local-v1", monthCache: true };
    for (const bad of [{ monthCache: undefined }, { devicePublicKey: undefined }, { devicePublicKey: "bad" },
      { deviceFormat: "compact-local-v2" }, { knownMonths: { "2026-12": "bad" } }]) {
      await expect(compact("search", { ...local, ...bad })).rejects.toThrow("INVALID_PAYLOAD");
    }
    await expect(compact("search", local, "uid", "other")).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    raw.seed(path, { ...expense, amountInWon: 100 });
    await expect(compact("range", local)).rejects.toThrow("PRIVATE_DATA_UNAVAILABLE");
    raw.seed("operations/devicePrivacyPilot", { version: 1, householdId: "other" });
    await expect(compact("search", local)).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    raw.seed("operations/devicePrivacyPilot", { version: 1, householdId: "alpha" });
    raw.remove(membership);
    await expect(compact("range", local)).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    expect(unwrap).not.toHaveBeenCalled();
  });

  it("통계 요약은 금액과 카테고리만 보내되 전체 월의 메모가 달라져도 재사용을 중단한다", async () => {
    const { db, compact, key, unwrap } = ledger();
    const summary = { ...expense, amountInWon: 2300, categoryId: "food", category: "식비", aggregateVersion: 3 };
    const detail = { ...summary, merchant: "가게", tags: ["간식"], memo: "사용처", cardDisplay: "표시" };
    await db.doc(path).set(detail);
    const full = { monthCache: true };
    const partial = { ...bounds, overview: true };
    const both = { ...partial, monthCache: true };
    const month = "2026-12";
    const first = await compact("search", full);
    const keys = readMonthKeys(first, full);
    expect(Buffer.from(keys[month], "base64")).toHaveLength(32);
    expect(keys[month]).not.toBe(key.toString("base64"));
    expect(JSON.stringify(first)).not.toContain(keys[month]);
    expect(openCompact(first, full)).toEqual([{ id: "txn", data: detail }]);
    const overview = await compact("range", partial);
    expect(overview.months).toEqual(first.months);
    expect(overview).not.toHaveProperty("sealedMonthKeys");
    expect(openCompact(overview, partial)).toEqual([{ id: "txn", data: summary }]);
    expect(() => openCompact(overview, bounds)).toThrow();
    expect(() => openCompact(overview, both)).toThrow();
    const known = { ...both, knownMonths: first.months };
    const hit = await compact("range", known);
    expect(hit.reusedMonths).toEqual([month]);
    expect(openCompact(hit, both)).toEqual([]);
    expect(readMonthKeys(hit, both)).toEqual(keys);
    expect(() => readMonthKeys(hit, partial)).toThrow();
    expect(() => readMonthKeys({ ...hit, reusedMonths: [] }, both)).toThrow();
    await db.doc(path).update({ memo: "다른 메모" });
    const miss = await compact("range", known);
    expect(miss.months).not.toEqual(first.months);
    expect(miss.reusedMonths).toEqual([]);
    expect(readMonthKeys(miss, both)).toEqual({});
    expect(openCompact(miss, both)).toEqual([{ id: "txn", data: summary }]);
    expect(readMonthKeys(await compact("search", full), full)[month]).not.toBe(keys[month]);
    expect(unwrap).toHaveBeenCalledTimes(1);
  });

  it("세션이 바뀌면 같은 회원의 월 키만 새 기기 공개키로 보호하고 다른 UID나 회원에게 공유하지 않는다", async () => {
    const { db, compact, raw } = ledger();
    await db.doc(path).set({ ...expense, amountInWon: 15 });
    const query = { monthCache: true };
    const first = await compact("search", query);
    const original = readMonthKeys(first, query);
    const restart = generateKeyPairSync("rsa", { modulusLength: 3072 });
    const next = await compact("search", { ...query, knownMonths: first.months,
      devicePublicKey: restart.publicKey.export({ format: "der", type: "spki" }).toString("base64") });
    expect(readMonthKeys(next, query, restart.privateKey)).toEqual(original);
    expect(() => readMonthKeys(next, query)).toThrow();
    for (const [uid, memberId] of [["uid2", "member"], ["uid", "member2"]]) {
      raw.seed(home + "/memberships/" + uid, { lifecycleState: "active", householdId: "alpha", memberId });
      const other = await compact("search", query, uid, memberId);
      expect(other.months).toEqual(first.months);
      expect(readMonthKeys(other, query)).not.toEqual(original);
    }
    await expect(compact("search", { ...query, knownMonths: first.months })).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
  });

  it("120개 한도에서는 재사용한 달이 오래되어도 먼저 제공하고 수입 검색도 지원한다", async () => {
    const { db, compact } = ledger();
    const query = { monthCache: true, transactionType: "income" };
    for (let i = 1900; i <= 2020; i++) {
      await db.doc(path + i).set({ ...expense, accountingDate: i + "-01-01", transactionType: "income", amountInWon: i });
    }
    const first = await compact("search", query);
    const oldest = "1900-01";
    const keys = readMonthKeys(first, query);
    expect(Object.keys(keys)).toHaveLength(120);
    expect(keys).not.toHaveProperty(oldest);
    const second = await compact("search", { ...query, knownMonths: { [oldest]: first.months[oldest] } });
    expect(second.reusedMonths).toEqual([oldest]);
    expect(Object.keys(readMonthKeys(second, query))).toHaveLength(120);
    expect(readMonthKeys(second, query)).toHaveProperty(oldest);
    expect(openCompact(second, query)).toHaveLength(120);
  });

  it("기기 형식 밖의 옵션, 수입 통계와 검색 요약, 위조 소속 인수를 거절한다", async () => {
    const { page, compact, unwrap } = ledger();
    for (const option of ["overview", "monthCache"]) {
      await expect(page("range", { [option]: true })).rejects.toThrow("INVALID_PAYLOAD");
      await expect(compact("range", { [option]: true, transactionType: "income" })).rejects.toThrow("INVALID_PAYLOAD");
      for (const invalid of [false, 1, "true", { uid: "other", memberId: "member" }]) {
        await expect(compact("range", { [option]: invalid })).rejects.toThrow("INVALID_PAYLOAD");
      }
    }
    await expect(compact("search", { overview: true })).rejects.toThrow("INVALID_PAYLOAD");
    expect(unwrap).not.toHaveBeenCalled();
  });

  it("압축을 요청한 큰 헤더만 줄이며 원장 키·암호문과 월별 해시, 소형 헤더는 그대로 둔다", async () => {
    const { db, compact, page } = ledger();
    for (const gzipHeader of [null, 1, false, "true"]) {
      await expect(compact("search", { gzipHeader })).rejects.toThrow("INVALID_PAYLOAD");
    }
    await expect(page("range", { gzipHeader: true })).rejects.toThrow("INVALID_PAYLOAD");
    for (let i = 0; i < 80; i++) await db.doc(path + i).set({ ...expense, merchant: "상점", amountInWon: i + 1 });
    const plain = await compact("range");
    const packed = await compact("range", { gzipHeader: true });
    const before = readCompactBody(plain, bounds);
    const after = readCompactBody(packed, bounds);
    expect(after.readUInt16BE(4)).toBe(0x1f8b);
    expect(after.length).toBeLessThan(before.length);
    expect(gunzipSync(after.subarray(4, 4 + after.readUInt32BE())).equals(before.subarray(4, 4 + before.readUInt32BE()))).toBe(true);
    expect(after.subarray(4 + after.readUInt32BE()).equals(before.subarray(4 + before.readUInt32BE()))).toBe(true);
    expect(openCompact(packed, bounds)).toEqual(openCompact(plain, bounds));
    expect(packed.months).toEqual(plain.months);
    const small = await compact("search", { gzipHeader: true, knownMonths: plain.months });
    expect(readCompactBody(small).readUInt8(4)).toBe("{".charCodeAt(0));
    expect(openCompact(small)).toEqual([]);
  });

  it("기기의 표시용 필드와 원본을 작은 한 묶음으로 열고, 검색과 통계 순서가 달라도 같은 달을 재사용한다", async () => {
    const { db, raw, page, compact } = ledger();
    const entries = [];
    for (let i = 10; i < 30; i++) {
      const data = { ...expense, accountingDate: "2026-12-" + (40 - i), amountInWon: i,
        merchant: "가게" + i, memo: "한글 메모", tags: ["태그"], mergeLeafIds: ["원본"] };
      await db.doc(path + i).set({ ...data, rawText: "제외", captureId: "제외" });
      entries.push({ id: "txn" + i, data });
    }
    raw.seed(path + "removed", { ...expense, deletedAt: 123 });
    raw.seed(path + "superseded", { ...expense, lifecycleState: "superseded" });
    raw.seed(path + "foreign", { ...expense, householdId: "other" });
    raw.seed(path + "income", { ...expense, transactionType: "income" });
    const old = await page("search");
    const first = await compact("search");
    const digest = createHash("sha256").update(JSON.stringify(old.transactions.map(row =>
      [row.id, row.data, row.fields]))).digest("hex");
    expect(first).toMatchObject({ kind: "compact", scanned: 23, months: { "2026-12": digest }, reusedMonths: [] });
    expect(JSON.stringify(first).length).toBeLessThan(JSON.stringify(old).length);
    expect(openCompact(first)).toEqual(entries);
    expect(openCompact(await compact("range"), bounds)).toEqual([...entries].reverse());
    const reused = await compact("range", { knownMonths: first.months });
    expect(reused.reusedMonths).toEqual(["2026-12"]);
    expect(openCompact(reused, bounds)).toEqual([]);
    for (const tampered of [{ scanned: 0 }, { nextAfterId: "x" }, { nextAfterDate: "2026-12-05" },
      { months: {} }, { reusedMonths: [] }]) {
      expect(() => openCompact({ ...reused, ...tampered }, bounds)).toThrow();
    }
    expect(() => openCompact(reused)).toThrow();
    expect(() => openCompact(reused, { ...bounds, transactionType: "income" })).toThrow();
  });

  it("재사용 요청도 매번 조회하여 수정·추가·삭제된 달만 다시 보내고 모두 지운 달은 제거한다", async () => {
    const { db, raw, compact } = ledger();
    const other = { ...expense, accountingDate: "2026-11-30", amountInWon: 200 };
    await db.doc(path + "a").set(other);
    await db.doc(path + "b").set({ ...expense, amountInWon: 100 });
    let previous = await compact("search");
    for (const [action, amounts] of [
      [() => db.doc(path + "b").update({ amountInWon: 101 }), [101]],
      [() => db.doc(path + "c").set({ ...expense, amountInWon: 30 }), [101, 30]],
      [() => db.doc(path + "b").update({ lifecycleState: "deleted" }), [30]],
      [() => raw.remove(path + "c"), []],
    ] as const) {
      await action();
      const next = await compact("search", { knownMonths: previous.months });
      expect(next.reusedMonths).toEqual(["2026-11"]);
      expect(next.months["2026-12"]).not.toBe(previous.months["2026-12"]);
      expect(openCompact(next).map(row => row.data.amountInWon)).toEqual(amounts);
      previous = next;
    }
    expect(Object.keys(previous.months)).toEqual(["2026-11"]);
  });

  it("모드·가구·회원·공개키와 월 해시 형식을 확인하고 잘못된 요청에는 대체 응답을 보내지 않는다", async () => {
    const { compact, page, raw, unwrap } = ledger();
    const hash = "a".repeat(64);
    const knownMonths = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [String(1900 + i) + "-01", hash]));
    for (const payload of [{ deviceFormat: "unknown" }, { devicePublicKey: undefined }, { devicePublicKey: "bad" },
      { transactionType: "all" }, ...[null, [], "x", { "0000-01": hash }, { "2026-13": hash }, { "2026-12": "0" },
        { "2026-12": hash.toUpperCase() }, { ...knownMonths, "2026-12": hash }].map(knownMonths => ({ knownMonths }))]) {
      await expect(compact("range", payload)).rejects.toThrow("INVALID_PAYLOAD");
    }
    await expect(page("search", { knownMonths })).rejects.toThrow("INVALID_PAYLOAD");
    expect(unwrap).not.toHaveBeenCalled();
    await expect(compact("search", { knownMonths })).resolves.toMatchObject({ kind: "compact", scanned: 0 });
    raw.seed(path, { ...expense, amountInWon: 100 });
    await expect(compact("range", { knownMonths })).rejects.toThrow("PRIVATE_DATA_UNAVAILABLE");
    raw.seed(home, { ...pilot, devicePilot: false });
    await expect(compact("search", { knownMonths })).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    raw.seed(home, pilot);
    raw.remove(membership);
    await expect(compact("search", { knownMonths })).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
  });

  it("5천 건을 모두 건너뛰어도 기간 조회 커서와 다음 페이지를 인증한다", async () => {
    const { raw, db, compact } = ledger();
    for (let i = 0; i < 5000; i++) raw.seed(path + String(i).padStart(4, "0"), { ...expense, lifecycleState: "deleted" });
    await db.doc(path + "z").set({ ...expense, amountInWon: 42 });
    const first = await compact("range");
    expect(first).toMatchObject({ scanned: 5000, nextAfterId: "txn4999", nextAfterDate: bounds.startDate });
    expect(openCompact(first, bounds)).toEqual([]);
    const cursor = { afterId: first.nextAfterId, afterDate: first.nextAfterDate };
    const last = await compact("range", cursor);
    expect(openCompact(last, { ...bounds, ...cursor })).toEqual([{ id: "txnz", data: { ...expense, amountInWon: 42 } }]);
    expect(() => openCompact(last, bounds)).toThrow();
  });

  it("표시 필드 암호문과 그 순서의 키만 반환하며 검색과 기간 정렬이 달라도 기기에서 열린다", async () => {
    const { raw, db, page, key } = ledger();
    const splitGroup = { groupId: "g", index: 1, total: 2, originalId: "z" };
    for (const [id, date] of [["b", "2026-12-01"], ["a", "2026-12-02"]]) {
      await db.doc(path + id).set({ ...expense, accountingDate: date, merchant: "상점" + id, amountInWon: 300,
        captureId: "제외", rawText: "제외", splitGroup: { ...splitGroup, internal: "제외" } });
    }
    for (const [id, patch] of Object.entries({ income: { transactionType: "income" }, removed: { deletedAt: 123 },
      deleted: { lifecycleState: "deleted" }, merged: { lifecycleState: "superseded" }, foreign: { householdId: "other" } })) {
      raw.seed(path + id, { ...expense, ...patch });
    }
    for (const mode of ["search", "range"] as const) {
      const response = await page(mode);
      const ids = mode === "search" ? ["a", "b"] : ["b", "a"];
      const maps = openKeys(response.sealedKeys);
      expect(response).toMatchObject({ kind: "device", scanned: 6, nextAfterId: null });
      expect(maps).toHaveLength(2);
      expect(JSON.stringify(maps)).not.toContain(key.toString("base64"));
      for (const [i, id] of ids.entries()) {
        const stored = raw.document(path + id)!;
        const { merchant, amountInWon } = stored.privateFieldsV1 as Record<string, string>;
        expect(response.transactions[i]).toEqual({ id: "txn" + id, data: { ...expense, accountingDate: stored.accountingDate, splitGroup },
          fields: { merchant, amountInWon } });
        expect(Object.keys(maps[i]).sort()).toEqual(["amountInWon", "merchant"]);
        const value = Buffer.from(response.transactions[i].fields.merchant, "base64");
        expect(decrypt(Buffer.from(maps[i].merchant, "base64"), value.subarray(16, 28),
          ["household-field-v1", "alpha", path + id, "merchant"], value.subarray(28))).toBe("상점" + id);
      }
    }
  });

  it("제외된 1,000건 뒤에 빈 키 배열과 커서를 주며 다음 페이지에서도 회원·파일럿을 재확인한다", async () => {
    const { raw, db, page } = ledger();
    for (let i = 0; i < 1000; i++) raw.seed(path + i, { ...expense, lifecycleState: "deleted" });
    await db.doc(path + "z").set({ ...expense, amountInWon: 10 });
    const first = await page("range");
    expect(first).toMatchObject({ transactions: [], nextAfterId: "txn999", nextAfterDate: bounds.startDate, scanned: 1000 });
    expect(openKeys(first.sealedKeys)).toEqual([]);
    const cursor = { afterId: first.nextAfterId, afterDate: bounds.startDate };
    await expect(page("range", cursor)).resolves.toMatchObject({ transactions: [{ id: "txnz" }], scanned: 1, nextAfterId: null });
    raw.seed("operations/devicePrivacyPilot", { version: 1, householdId: "other" });
    await expect(page("range", cursor)).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    raw.seed("operations/devicePrivacyPilot", { version: 1, householdId: "alpha" });
    raw.remove(membership);
    await expect(page("range", cursor)).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
  });

  it("잘못된 공개키, 평문 가구, 평문 혼재, 잘못된 암호문에 일반 응답을 주지 않는다", async () => {
    const { raw, page, unwrap } = ledger();
    for (const invalid of [null, "", "xx", devicePublicKey + " "]) {
      await expect(page("search", { devicePublicKey: invalid })).rejects.toThrow("INVALID_PAYLOAD");
    }
    raw.seed(home, { lifecycleState: "active" });
    await expect(page("search")).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    expect(unwrap).not.toHaveBeenCalled();
    raw.seed(home, pilot);
    for (const patch of [{ merchant: "평문" }, { privateHouseholdIdV1: "other" }, { privateFieldsV1: { amount: "훼손" } }]) {
      raw.seed(path, { ...expense, ...patch });
      await expect(page("search")).rejects.toThrow("PRIVATE_DATA_UNAVAILABLE");
    }
  });

  it("봉인한 키까지 8MB 안에 들어오는 원장 문서 단위로 이어 읽는다", async () => {
    const { page, db, compact } = ledger();
    const memo = "가".repeat(180_000);
    for (let i = 10; i < 22; i++) await db.doc(path + i).set({ ...expense, amountInWon: i, memo });
    const first = await page("search");
    expect(first).toMatchObject({ nextAfterId: "txn20", scanned: 11 });
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(8_000_000);
    expect(openKeys(first.sealedKeys)).toHaveLength(11);
    const last = await page("search", { afterId: first.nextAfterId });
    expect(last).toMatchObject({ nextAfterId: null, scanned: 1, transactions: [{ id: "txn21" }] });
    expect(openKeys(last.sealedKeys)).toHaveLength(1);
    const firstPacked = await compact("search");
    expect(firstPacked).toMatchObject({ nextAfterId: "txn20", scanned: 11 });
    expect(Buffer.byteLength(JSON.stringify(firstPacked))).toBeLessThanOrEqual(8_000_000);
    const summary = await compact("range", { overview: true, monthCache: true });
    expect(summary).toMatchObject({ nextAfterId: firstPacked.nextAfterId, scanned: 11, months: firstPacked.months });
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(10_000);
    const samePage = await compact("search", { knownMonths: firstPacked.months });
    expect(samePage).toMatchObject({ nextAfterId: "txn20", scanned: 11, reusedMonths: ["2026-12"] });
    const cursor = { afterId: firstPacked.nextAfterId };
    const tail = await compact("search", { ...cursor, knownMonths: firstPacked.months });
    expect(tail).toMatchObject({ scanned: 1, nextAfterId: null, reusedMonths: [] });
    expect(openCompact(tail, cursor)).toEqual([{ id: "txn21", data: { ...expense, amountInWon: 21, memo } }]);
  });
});

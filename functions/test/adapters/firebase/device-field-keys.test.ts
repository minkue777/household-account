import { createDecipheriv, createHash, generateKeyPairSync, privateDecrypt, randomBytes } from "node:crypto";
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

function decrypt(key: Buffer, iv: Buffer, aad: string[], value: Buffer) {
  const aes = createDecipheriv("aes-256-gcm", key, iv);
  aes.setAAD(Buffer.from(JSON.stringify(aad)));
  aes.setAuthTag(value.subarray(-16));
  return JSON.parse(Buffer.concat([aes.update(value.subarray(0, -16)), aes.final()]).toString("utf8"));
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
    const page = (mode: "search" | "range", payload: Record<string, unknown> = {}) =>
      searchPageQuery(fixture.db, mode).execute({
        principalUid: "uid", actor: { principalUid: "uid", householdId: "alpha", actingMemberId: "member",
          capabilities: ["household.read"] },
        envelope: { contractVersion: "household-query.v1", queryId: "ledger-device",
          query: "ledger.get-" + mode + "-page.v1", householdId: "alpha",
          payload: { transactionType: "expense", devicePublicKey, ...(mode === "range" ? bounds : {}), ...payload } },
      }) as Promise<{
        transactions: Array<{ id: string; fields: Record<string, string> }>;
        sealedKeys: Record<string, string>; nextAfterId: string | null;
      }>;
    return { ...fixture, page };
  }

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
    const { page, db } = ledger();
    const memo = "가".repeat(180_000);
    for (let i = 10; i < 22; i++) await db.doc(path + i).set({ ...expense, amountInWon: i, memo });
    const first = await page("search");
    expect(first).toMatchObject({ nextAfterId: "txn20", scanned: 11 });
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(8_000_000);
    expect(openKeys(first.sealedKeys)).toHaveLength(11);
    const last = await page("search", { afterId: first.nextAfterId });
    expect(last).toMatchObject({ nextAfterId: null, scanned: 1, transactions: [{ id: "txn21" }] });
    expect(openKeys(last.sealedKeys)).toHaveLength(1);
  });
});

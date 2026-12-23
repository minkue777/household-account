import { randomBytes } from "node:crypto";
import { type Firestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { HouseholdKeys, type KeyService } from "../../../src/adapters/firebase/privacy/householdKeys";
import { createHouseholdCodec, privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { openField, sealField } from "../../../src/adapters/firebase/privacy/fieldCipher";
import { privateFieldsQuery } from "../../../src/bootstrap/queries/privateFieldsQuery";
import { InMemoryFirestore } from "../../support/in-memory-firestore";
import { startInteractiveLatencyInvocation, type InteractiveLatencyLogEntry } from "../../../src/observability/interactiveLatency";

const path = "households/alpha/ledgerTransactions/txn";
const active = { lifecycleState: "active", householdId: "alpha" };
const metadata = { encryptionVersion: 1, encryptedHouseholdKey: "wrapped" };
function setup() {
  const key = randomBytes(32);
  const raw = new InMemoryFirestore();
  raw.seed("households/alpha", { ...active, ...metadata });
  raw.seed("households/beta", { lifecycleState: "active", householdId: "beta" });
  const kms = { wrap: vi.fn<KeyService["wrap"]>(async () => "wrapped"), unwrap: vi.fn<KeyService["unwrap"]>(async () => key) };
  const sdk = raw as unknown as Firestore;
  const keys = new HouseholdKeys(sdk, kms);
  return { raw, sdk, keys, kms, key, codec: createHouseholdCodec(keys) };
}

describe("가구별 보호 저장", () => {
  it("결제 한 건에서 여러 필드를 처리해도 암복호화 시간만 요청별로 합산한다", async () => {
    const { codec } = setup();
    const entries: InteractiveLatencyLogEntry[] = [];
    let tick = 0;
    const trace = startInteractiveLatencyInvocation("addExpenseFromMessage", {
      clock: { now: () => ++tick }, sink: { write: entry => entries.push(entry) },
    });
    await trace.run(async () => {
      const data = await codec.encode(path, { merchant: "테스트 상호", amountInWon: 67891 }, "set");
      await codec.decode(path, data);
      await codec.decode(path, data);
    });
    trace.complete("succeeded");
    expect(entries.filter(e => e.stage === "privacy-field-open").map(e => e.elapsedMs)).toEqual([2]);
    expect(entries.filter(e => e.stage === "privacy-field-seal").map(e => e.elapsedMs)).toEqual([2]);
    expect(JSON.stringify(entries)).not.toMatch(/테스트 상호|:67891\b|merchant|amountInWon/);
  });

  it("실제로 키를 연 요청만 대기 시간을 한 번 기록하고 키나 가구를 로그에 남기지 않는다", async () => {
    const { keys } = setup();
    const entries: InteractiveLatencyLogEntry[] = [];
    for (const endpoint of ["submitAndroidRawNotification", "addExpenseFromMessage"] as const) {
      const trace = startInteractiveLatencyInvocation(endpoint, { sink: { write: entry => entries.push(entry) } });
      await trace.run(() => Promise.all([keys.get("alpha"), keys.get("alpha")]));
      trace.complete("succeeded");
    }
    expect(entries.map(entry => entry.stage)).toEqual(["privacy-key-open", "total", "total"]);
    expect(JSON.stringify(entries)).not.toMatch(/alpha|wrapped/);
  });

  it("부분 조회는 요청한 최상위 암호문만 열고 손상된 다른 필드를 반환하지 않는다", async () => {
    const { raw, sdk, key, kms } = setup();
    const db = privacyFirestore(sdk, kms);
    const doc = db.doc("dividend_snapshots/alpha_2026");
    raw.seed(doc.path, { householdId: "alpha", year: 2026, privateHouseholdIdV1: "alpha", privateFieldsV1: {
      events: sealField(key, "alpha", doc.path, "events", { first: { amount: 100, quantity: 2 } }),
      monthlyData: "damaged",
    } });
    expect((await doc.parent.select("householdId", "year").get()).docs[0].data())
      .toEqual({ householdId: "alpha", year: 2026 });
    expect(kms.unwrap).not.toHaveBeenCalled();
    const [selected] = await db.getAll(doc, { fieldMask: ["events.first.amount", "events.first.quantity"] });
    expect(selected.data()).toEqual({ events: { first: { amount: 100, quantity: 2 } } });
    expect((await doc.parent.select("events.first.amount").get()).docs[0].data())
      .toEqual({ events: { first: { amount: 100 } } });
    await expect(doc.parent.select("monthlyData").get()).rejects.toThrow();
    await expect(doc.get()).rejects.toThrow();
    raw.seed(doc.path, { privateHouseholdIdV1: "alpha", events: { first: { amount: 100 } } });
    await expect(doc.parent.select("events").get()).rejects.toThrow("PRIVATE_FIELD_CONFLICT");
    raw.seed(doc.path, { householdId: "beta", privateHouseholdIdV1: "alpha" });
    await expect(doc.parent.select("householdId").get()).rejects.toThrow("PRIVACY_HOUSEHOLD_MISMATCH");
  });

  it("같은 값도 매번 다르게 보호하며 다른 키, 가구, 경로, 필드, 변조된 값으로 열 수 없다", () => {
    const key = randomBytes(32);
    const box = sealField(key, "alpha", path, "amount", 12345);
    expect(sealField(key, "alpha", path, "amount", 12345)).not.toBe(box);
    expect(openField(key, "alpha", path, "amount", box)).toBe(12345);
    for (const action of [
      () => openField(key, "beta", path, "amount", box),
      () => openField(key, "alpha", path + "2", "amount", box),
      () => openField(key, "alpha", path, "budget", box),
      () => openField(randomBytes(32), "alpha", path, "amount", box),
      () => openField(key, "alpha", path, "amount", box.slice(0, -4) + "AAAA"),
    ]) expect(action).toThrow();
  });

  it("이관 중 평문 읽기, 기존 가구 쓰기, 보호 가구의 동시 읽기와 부분 변경을 구분한다", async () => {
    const { codec, kms } = setup();
    const data = { amountInWon: 12345, memo: "notes", tags: ["tag"], accountingDate: "2026-12-17",
      foreignPayment: { observed: new Timestamp(101, 2), array: [true, null, 0.5] } };
    expect(await codec.decode(path, data)).toEqual(data);
    expect(await codec.encode("households/beta/ledgerTransactions/x", data, "create")).toEqual(data);
    const [a, b] = await Promise.all([codec.encode(path, data, "create"), codec.encode(path, data, "set")]);
    expect(kms.unwrap).toHaveBeenCalledTimes(1);
    for (const row of [a, b]) {
      expect(row.accountingDate).toBe(data.accountingDate);
      expect(row).not.toHaveProperty("amountInWon");
      expect(row).not.toHaveProperty("memo");
      expect(await codec.decode(path, row)).toEqual(data);
      await expect(codec.decode(path, { ...row, memo: "wrong" })).rejects.toThrow("CONFLICT");
    }
    const patch = await codec.encode(path, { memo: "new" }, "update");
    expect(patch["privateFieldsV1.memo"]).toEqual(expect.any(String));
    expect(patch.memo.isEqual(FieldValue.delete())).toBe(true);
    await expect(codec.encode(path, { amount: FieldValue.increment(1) }, "update")).rejects.toThrow("UNSUPPORTED");
    await expect(codec.encode(path, { "foreignPayment.amount": 100 }, "update")).rejects.toThrow("NAME_INVALID");
  });

  it("신규 설정을 켜기 전과 후의 가구 생성 및 키 장애 시 평문 기록 거절을 검증한다", async () => {
    const { raw, codec, kms } = setup();
    expect(await codec.encode("households/new", {}, "create")).toEqual({});
    raw.seed("operations/householdPrivacy", { version: 1, encryptNewHouseholds: true });
    expect(await codec.encode("households/new", {}, "create")).toEqual(metadata);
    kms.wrap.mockRejectedValueOnce(new Error("offline"));
    await expect(codec.encode("households/new", {}, "create")).rejects.toThrow("offline");
    kms.unwrap.mockRejectedValueOnce(new Error("offline"));
    await expect(codec.encode(path, { amount: 1 }, "merge")).rejects.toThrow("offline");
    await expect(codec.encode(path, { amount: 1 }, "merge")).resolves.toHaveProperty("privateFieldsV1.amount");
    await expect(codec.encode("households/alpha", {}, "set")).rejects.toThrow("METADATA");
  });

  it("보호 가구만 파서 거절 원문에 만료 시각을 붙인다", async () => {
    const { codec } = setup();
    const log = { householdId: "alpha", parserOutcome: "rejected", text: "example" };
    const before = Date.now();
    const row = await codec.encode("notification_debug_logs/example", log, "set");
    expect(row.privacyExpiresAt.toMillis()).toBeGreaterThanOrEqual(before + 72 * 3600_000);
    expect(row.privacyExpiresAt.toMillis()).toBeLessThanOrEqual(Date.now() + 72 * 3600_000);
    expect(await codec.encode("notification_debug_logs/example", { ...log, householdId: "beta" }, "set"))
      .not.toHaveProperty("privacyExpiresAt");
    await expect(codec.encode("notification_debug_logs/example", { ...log, parserOutcome: "accepted" }, "set"))
      .rejects.toThrow("DIAGNOSTIC");
  });

  it("퀵에딧은 보호 가구의 카테고리 배열만 열고 일반 가구의 목록은 그대로 읽는다", async () => {
    const { raw, sdk, kms, codec } = setup();
    const catalog = "households/alpha/categoryCatalog/current";
    const categories = [{ categoryId: "Food-A", name: "식비", state: "active", color: "#123456",
      sortOrder: 1, budgetInWon: 100000 }];
    const data = { householdId: "alpha", schemaVersion: 1, defaultCategoryId: "Food-A", categories };
    const saved = await codec.encode(catalog, data, "set");
    expect(saved).not.toHaveProperty("categories");
    expect(saved).toMatchObject({ defaultCategoryId: "Food-A", privateFieldsV1: { categories: expect.any(String) } });
    raw.seed("households/alpha/memberships/uid", { ...active, memberId: "member" });
    const handler = privateFieldsQuery(privacyFirestore(sdk, kms));
    const actor = { principalUid: "uid", householdId: "alpha", actingMemberId: "member", capabilities: ["household.read"] };
    expect(await handler.execute({ principalUid: "uid", actor, envelope: {
      contractVersion: "household-query.v1", queryId: "android:catalog", query: "privacy.open-fields.v1",
      householdId: "alpha", payload: { items: [{ path: catalog, fields: saved.privateFieldsV1 }] },
    } })).toEqual({ items: [{ categories }] });
    const plain = { ...data, householdId: "beta" };
    expect(await codec.encode("households/beta/categoryCatalog/current", plain, "set")).toEqual(plain);
  });

  it("가구원은 정기 지출·배당 공시·연간 집계를 읽을 수 있고 경로와 소유 가구를 바꿀 수 없다", async () => {
    const { raw, sdk, kms, codec, key } = setup();
    raw.seed("households/alpha/memberships/uid", { ...active, memberId: "member" });
    const handler = privateFieldsQuery(privacyFirestore(sdk, kms));
    const actor = { principalUid: "uid", householdId: "alpha", actingMemberId: "member", capabilities: ["household.read"] };
    const request = (...items: { path: string; fields: Record<string, string> }[]) => ({
      principalUid: "uid", actor, envelope: {
        contractVersion: "household-query.v1" as const, queryId: "member-fields", query: "privacy.open-fields.v1",
        householdId: "alpha", payload: { items },
      },
    });
    const eventPath = "dividend_events/legacy-event";
    const annualPath = "dividend_snapshots/alpha_2026";
    const event = { eligibleQuantity: 11, totalAmount: 550 };
    const annual = { monthlyData: [550], events: { "legacy-event": event } };
    const item = async (path: string, data: Record<string, unknown>) => ({
      path, fields: (await codec.encode(path, { householdId: "alpha", ...data }, "set")).privateFieldsV1,
    });
    const notice = await item(eventPath, event);
    const summary = await item(annualPath, annual);
    await expect(handler.execute(request(notice, summary))).resolves.toEqual({ items: [event, annual] });
    const plan = { merchant: "정기 보험료", amount: 51000, category: "fixed", memo: "자동 납부" };
    const recurring = await item("recurring_expenses/plan", plan);
    await expect(handler.execute(request(recurring))).resolves.toEqual({ items: [plan] });
    const otherPlan = { path: recurring.path, fields: { amount: sealField(key, "beta", recurring.path, "amount", 51000) } };
    for (const invalid of [otherPlan, { ...recurring, path: "recurring_expenses/another" }]) {
      await expect(handler.execute(request(invalid))).rejects.toThrow("PRIVATE_DATA_UNAVAILABLE");
    }
    await expect(handler.execute(request({ ...recurring, path: "recurring_expenses/plan/nested/doc" })))
      .rejects.toThrow("INVALID_PAYLOAD");
    const balance = await item("households/alpha/localCurrencyBalances/android-member", { balanceInWon: 15000 });
    await expect(handler.execute(request(balance))).rejects.toThrow("INVALID_PAYLOAD");
    await expect(handler.execute({
      ...request(notice), actor: undefined, administrator: { principalRef: "uid", capabilities: ["admin.household-data.read"] },
    })).rejects.toThrow("FORBIDDEN");
    const other = { path: eventPath, fields: { totalAmount: sealField(key, "beta", eventPath, "totalAmount", 550) } };
    for (const invalid of [other, { ...notice, path: "dividend_events/other" }, { ...summary, path: "dividend_snapshots/alpha_2025" }]) {
      await expect(handler.execute(request(notice, invalid))).rejects.toThrow("PRIVATE_DATA_UNAVAILABLE");
    }
    for (const path of ["assets/account", "asset_snapshots/alpha_2026", "dividend_events/one/nested/two", "dividend_snapshots/"]) {
      const fields = { totalAmount: sealField(key, "alpha", path, "totalAmount", 550) };
      await expect(handler.execute(request({ path, fields }))).rejects.toThrow("INVALID_PAYLOAD");
    }
  });

  it("첫 조회에서 가구를 두 번 읽지 않고 키를 재사용해도 회원 상태는 항상 확인한다", async () => {
    const { raw, sdk, kms, key } = setup();
    const handler = privateFieldsQuery(privacyFirestore(sdk, kms));
    const actor = { principalUid: "uid", householdId: "alpha", actingMemberId: "member", capabilities: ["household.read"] };
    const fields = { amount: sealField(key, "alpha", path, "amount", 2000) };
    const request = () => handler.execute({ principalUid: "uid", actor, envelope: {
      contractVersion: "household-query.v1", queryId: "op", query: "privacy.open-fields.v1",
      householdId: "alpha", payload: { items: [{ path, fields }] },
    } });
    const memberPath = "households/alpha/memberships/uid";
    raw.seed(memberPath, { ...active, memberId: "member" });
    const reads = vi.spyOn(raw, "document");
    await expect(request()).resolves.toEqual({ items: [{ amount: 2000 }] });
    expect(reads.mock.calls.map(([doc]) => doc).sort()).toEqual(["households/alpha", memberPath]);
    expect(kms.unwrap).toHaveBeenCalledTimes(1);
    await expect(request()).resolves.toEqual({ items: [{ amount: 2000 }] });
    for (const patch of [{ memberId: "other" }, { principalUid: "other" }, { status: "removed" },
      { householdId: "beta" }, { lifecycleState: "removed" }]) {
      raw.seed(memberPath, { ...active, memberId: "member", ...patch });
      await expect(request()).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    }
    raw.seed(memberPath, { ...active, memberId: "member" });
    raw.seed("households/alpha", { ...metadata, ...active, deletedAt: 1 });
    await expect(request()).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
    expect(kms.unwrap).toHaveBeenCalledTimes(1);
  });

  it("탈퇴·관리자 대리·교차 가구·서버 전용 경로에는 복호화 응답을 주지 않는다", async () => {
    const { raw, sdk, kms, codec } = setup();
    const handler = privateFieldsQuery(privacyFirestore(sdk, kms));
    const fields = (await codec.encode(path, { amount: 2000 }, "set")).privateFieldsV1;
    const actor = { principalUid: "uid", householdId: "alpha", actingMemberId: "member", capabilities: ["household.read"] };
    const request = (doc = path) => ({ principalUid: "uid", actor, envelope: {
      contractVersion: "household-query.v1" as const, queryId: "op", query: "privacy.open-fields.v1",
      householdId: "alpha", payload: { items: [{ path: doc, fields }] },
    } });
    raw.seed("households/alpha/memberships/uid", { ...active, memberId: "member" });
    expect(await handler.execute(request())).toEqual({ items: [{ amount: 2000 }] });
    await expect(handler.execute({ ...request(), actor: undefined })).rejects.toThrow("FORBIDDEN");
    for (const other of ["households/beta/ledgerTransactions/x", "households/alpha/captureRecords/x",
      "households/alpha/ledgerTransactions/y", "operationsMigrationPlans/some/candidates/one"]) {
      await expect(handler.execute(request(other))).rejects.toThrow();
    }
    raw.seed("households/alpha/memberships/uid", { ...active, memberId: "member", lifecycleState: "removed" });
    await expect(handler.execute(request())).rejects.toThrow("HOUSEHOLD_FORBIDDEN");
  });
});

import { deleteApp, initializeApp } from "firebase-admin/app";
import {
  FieldPath, FieldValue, GeoPoint, getFirestore, Timestamp,
  type DocumentData, type Firestore,
} from "firebase-admin/firestore";
import { afterAll, describe, expect, it } from "vitest";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { protectedFirestore, type FirestoreCodec } from "../../../src/adapters/firebase/privacy/protectedFirestore";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

// 경로, 저장 모드와 비동기 처리 순서를 검증하기 위한 가역 테스트 대역입니다.
const codec: FirestoreCodec = {
  async encode(path, data, mode) {
    await Promise.resolve();
    if (data.name === "reject") throw new Error("ENCODE_FAILED");
    const result = { ...data };
    for (const key of ["name", "mapping"]) {
      if (!(key in data)) continue;
      const payload = data[key] instanceof FieldValue ? data[key] : JSON.stringify([path, data[key]]);
      if (mode === "merge" || mode === "update") result[key] = FieldValue.delete();
      else delete result[key];
      if (mode === "update") result[`privateFieldsV1.${key}`] = payload;
      else (result.privateFieldsV1 ??= {})[key] = payload;
    }
    return result;
  },
  async decode(path, { privateFieldsV1, ...data }) {
    await Promise.resolve();
    for (const [key, payload] of Object.entries<string>(privateFieldsV1 ?? {})) {
      const [boundPath, value] = JSON.parse(payload);
      if (boundPath !== path) throw new Error("DECODE_FAILED");
      data[key] = value;
    }
    return data;
  },
};

describe("Firestore 보호 경계", () => {
  it("가구별 참조, 트랜잭션 조회와 부분 조회가 평문과 보호된 문서를 함께 반환한다", async () => {
    const raw = new InMemoryFirestore();
    const db = protectedFirestore(raw as unknown as Firestore, codec);
    const rules = db.collection("households").doc("h").collection("rules");
    const ref = rules.doc("a");
    raw.seed(rules.doc("b").path, { name: "legacy", rank: 2 });
    await ref.create({ name: "first", rank: 1, mapping: { title: "one", extra: true } });
    expect(raw.document(ref.path)).not.toHaveProperty("name");
    expect(raw.document(ref.path)).not.toHaveProperty("mapping");
    const first = await db.runTransaction(async tx => {
      const group = db.collectionGroup("rules").select("name", "mapping.title").orderBy("rank").limit(2);
      const page = await tx.get(group);
      const names: string[] = [];
      page.forEach(doc => names.push(doc.get("name")));
      expect(names).toEqual(["first", "legacy"]);
      expect(page.docs[0].data()).toEqual({ name: "first", mapping: { title: "one" } });
      expect(page.docs[0].get("mapping.extra")).toBeUndefined();
      const [prior, missing] = await tx.getAll(ref, rules.doc("missing"), { fieldMask: ["mapping.title"] });
      expect(prior.get(new FieldPath("mapping", "title"))).toBe("one");
      expect(prior.get("name")).toBeUndefined();
      expect(missing.exists).toBe(false);
      expect(missing.data()).toBeUndefined();
      const previous = (await tx.get(ref)).get("name");
      const update = { name: "updated" };
      tx.set(page.docs[0].ref, update, { merge: true }).update(ref, { rank: 3 });
      update.name = "ignored";
      return previous;
    });
    expect(first).toBe("first");
    expect((await rules.select().get()).docs[0].data()).toEqual({});
    const [item] = await db.getAll(ref);
    expect(item.data()).toEqual({ name: "updated", rank: 3, mapping: { title: "one", extra: true } });
    await item.ref.parent.parent!.collection("rules").doc("a").update({ mapping: FieldValue.delete() });
    expect(raw.document(ref.path)?.privateFieldsV1).not.toHaveProperty("mapping");
    expect((await item.ref.get()).get("name")).toBe("updated");
  });

  it("복호화 실패, 쓰기 후 읽기, 암호화 실패를 트랜잭션 실패로 전파한다", async () => {
    const raw = new InMemoryFirestore();
    const db = protectedFirestore(raw as unknown as Firestore, codec);
    const ref = db.doc("rules/a");
    raw.seed("rules/b", { privateFieldsV1: { name: JSON.stringify(["rules/a", "wrong"]) } });
    await expect(db.collection("rules").get()).rejects.toThrow("DECODE_FAILED");
    await expect(db.runTransaction(async tx => {
      tx.create(ref, { name: "ok" });
      await tx.get(ref);
    })).rejects.toThrow(/reads/);
    await expect(db.runTransaction(async tx => {
      tx.create(ref, { name: "ok" }).set(db.doc("rules/b"), { name: "reject" });
    })).rejects.toThrow("ENCODE_FAILED");
    expect(raw.has(ref.path)).toBe(false);
  });
});

describe.runIf(Boolean(process.env.FIRESTORE_EMULATOR_HOST))("Firestore 보호 경계와 실제 Admin SDK", () => {
  const app = initializeApp({ projectId: "demo-protected-firestore" }, "protected-firestore");
  const raw = getFirestore(app);
  const db = protectedFirestore(raw, codec);
  afterAll(() => deleteApp(app));

  it("문서·쿼리 커서, 하위 컬렉션 목록과 SDK 타입을 보존한다", async () => {
    const household = db.collection("households").doc();
    const rules = household.collection("rules");
    const ref = rules.doc("a");
    const location = new GeoPoint(37, 128);
    await ref.create({ name: "one", rank: 1, location, updatedAt: FieldValue.serverTimestamp() });
    await rules.add({ name: "two", rank: 2, related: ref, expiresAt: Timestamp.fromMillis(1000) });
    const [listed] = await household.listCollections();
    const page = await listed.orderBy("rank").select("name", "rank").limit(1).get();
    expect(page.docChanges()[0].doc.data()).toEqual({ name: "one", rank: 1 });
    expect(page.docs[0].ref.firestore).toBe(db);
    const next = await rules.orderBy("rank").startAfter(page.docs[0]).get();
    expect(next.docs[0].get("name")).toBe("two");
    expect(next.docs[0].data().expiresAt.toMillis()).toBe(1000);
    expect((await next.docs[0].get("related").get()).get("name")).toBe("one");
    const current = await (await rules.listDocuments()).find(item => item.id === "a")!.get();
    expect(current.get("location").isEqual(location)).toBe(true);
    expect(current.get("updatedAt")).toBeInstanceOf(Timestamp);
    const outcome = await db.runTransaction(async tx => {
      const query = await tx.get(rules.where("rank", "==", 1).select("name"));
      expect(query.docs[0].data()).toEqual({ name: "one" });
      const [prior] = await tx.getAll(ref, { fieldMask: ["name"] });
      expect(prior.data()).toEqual({ name: "one" });
      tx.update(prior.ref, "name", "after", "rank", FieldValue.increment(1));
      return (await Promise.resolve("ok"));
    });
    expect(outcome).toBe("ok");
    expect((await raw.doc(ref.path).get()).get("name")).toBeUndefined();
    expect((await ref.get()).get("name")).toBe("after");
    expect((await ref.get()).get("rank")).toBe(2);
  });

  it("mergeFields는 기존 map을 교체하고 선택하지 않은 암호문을 보존한다", async () => {
    const ref = db.collection("rules").doc();
    await ref.set({ name: "original", mapping: { a: 1, b: 2 }, visible: { a: 1, b: 2 } });
    await expect(ref.set({ mapping: { a: 2 } }, { mergeFields: ["mapping.a"] }))
      .rejects.toThrow("PRIVATE_NESTED_MERGE_UNSUPPORTED");
    await ref.set({ visible: { a: 2 } }, { mergeFields: ["visible.a"] });
    expect((await ref.get()).data()).toEqual({ name: "original", mapping: { a: 1, b: 2 }, visible: { a: 2, b: 2 } });
    await ref.set({ name: "ignored", mapping: { a: 3 }, visible: { a: 3 } }, { mergeFields: ["mapping", "visible"] });
    expect((await ref.get()).data()).toEqual({ name: "original", mapping: { a: 3 }, visible: { a: 3 } });
    await ref.set({ name: FieldValue.delete() }, { merge: true });
    expect((await ref.get()).data()).toEqual({ mapping: { a: 3 }, visible: { a: 3 } });
    expect((await raw.doc(ref.path).get()).get("privateFieldsV1.name")).toBeUndefined();
  });

  it("가구 경로 밖의 암호화 문서도 마스크 조회·선택 병합·마지막 필드 삭제 후 복원된다", async () => {
    const database = privacyFirestore(raw, { wrap: async () => "wrapped", unwrap: async () => Buffer.alloc(32) });
    const household = raw.collection("households").doc();
    await household.set({ encryptionVersion: 1, encryptedHouseholdKey: "wrapped" });
    const ref = database.collection("expenses").doc();
    const owner = { householdId: household.id };
    await ref.set({ ...owner, amountInWon: 10, memo: "hidden" }, { mergeFields: ["householdId", "amountInWon"] });
    expect((await raw.doc(ref.path).get()).get("privateHouseholdIdV1")).toBe(household.id);
    const [masked] = await database.getAll(ref, { fieldMask: ["amountInWon"] });
    expect(masked.data()).toEqual({ amountInWon: 10 });
    await ref.update({ ...owner, amountInWon: FieldValue.delete() });
    expect((await raw.doc(ref.path).get()).get("privateFieldsV1")).toEqual({});
    expect((await ref.get()).data()).toEqual(owner);
    const [empty] = await database.getAll(ref, { fieldMask: ["amountInWon"] });
    expect(empty.data()).toEqual({});
    const legacy = database.collection("expenses").doc();
    await raw.doc(legacy.path).set({ ...owner, memo: "legacy" });
    await legacy.set({ ...owner, memo: FieldValue.delete() }, { merge: true });
    expect((await raw.doc(legacy.path).get()).data()).toEqual(owner);
    expect((await legacy.get()).data()).toEqual(owner);
  });

  it("batch는 실패 시 전부 취소하고 성공 시 삭제까지 순서대로 적용한다", async () => {
    const ref = db.collection("rules").doc();
    const other = db.collection("rules").doc();
    const failed = db.batch().create(ref, { name: "ok" }).set(other, { name: "reject" });
    await expect(failed.commit()).rejects.toThrow("ENCODE_FAILED");
    expect((await ref.get()).exists).toBe(false);
    const writes = await db.batch().create(ref, { name: "ok" }).delete(ref).set(other, { name: "kept" }).commit();
    expect(writes).toHaveLength(3);
    expect((await ref.get()).exists).toBe(false);
    expect((await other.get()).get("name")).toBe("kept");
  });

  it("BulkWriter.close는 비동기 제출을 기다리고 개별 암호화 실패를 분리한다", async () => {
    const writer = db.bulkWriter();
    const ref = db.collection("rules").doc();
    const other = db.collection("rules").doc();
    const writes = await Promise.allSettled([
      writer.set(ref, { name: "reject" }), writer.set(other, { name: "ok" }), writer.close(),
    ]);
    expect(writes.map(item => item.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect((await ref.get()).exists).toBe(false);
    const stored: DocumentData = (await raw.doc(other.path).get()).data()!;
    expect(stored).toHaveProperty("privateFieldsV1.name");
    expect(stored).not.toHaveProperty("name");
  });
});

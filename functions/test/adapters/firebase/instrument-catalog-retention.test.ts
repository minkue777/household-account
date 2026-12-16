import type { Firestore } from "firebase-admin/firestore";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FirebaseInstrumentCatalogStorage } from "../../../src/adapters/firebase/portfolio/firebaseInstrumentCatalog";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

function fixture(missingCode = 404) {
  const database = new InMemoryFirestore();
  const objects = new Map<string, Buffer>();
  const path = (day: string) => "market-catalog/v1/snapshots/2026-10-" + day + "/v1.json.gz";
  const file = (name: string) => ({
    name,
    exists: async () => [objects.has(name)],
    getMetadata: async () => {
      if (!objects.has(name)) throw Object.assign(new Error("storage"), { code: missingCode });
      return [{ generation: "1" }];
    },
    save: async (data: Buffer) => { objects.set(name, data); },
    download: async () => [objects.get(name)],
    delete: async () => { objects.delete(name); },
  });
  const bucket = {
    file,
    getFiles: async ({ prefix }: { prefix: string }) => [[...objects.keys()].filter(key => key.startsWith(prefix)).map(file)],
  };
  const storage = new FirebaseInstrumentCatalogStorage(database as unknown as Firestore,
    bucket as unknown as ConstructorParameters<typeof FirebaseInstrumentCatalogStorage>[1]);
  const publish = () => storage.commit({
    runId: "daily",
    draft: { asOfDate: "2026-10-04", items: [], domesticCount: 0, usCount: 0 },
    retainSuccessfulDays: 3,
  });
  return { database, objects, path, publish };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("[MARKET-005] 종목 목록 발행 보존", () => {
  it.each([1, 150])("같은 날 발행 %i건이어도 최근 세 날짜를 보존하고 당일 중복과 과거 영수증을 전부 읽지 않는다", async repeats => {
    const { database, objects, path, publish } = fixture();
    const receipts = "operations/runtime/instrumentCatalogReceipts";
    for (const day of ["01", "02", "03"]) {
      objects.set(path(day), Buffer.from(day));
      for (let n = 0; n < (day === "03" ? repeats : 1); n++) {
        database.seed(receipts + "/" + day + "-" + n, { result: { manifest: { asOfDate: "2026-10-" + day } } });
      }
    }
    const query = database.collection(receipts).orderBy("result.manifest.asOfDate");
    const reads = vi.spyOn(Object.getPrototypeOf(query) as typeof query, "get");
    await expect(publish()).resolves.toMatchObject({ kind: "committed" });
    const pages = await Promise.all(reads.mock.results.map(call => call.value));
    expect(pages.reduce((sum, page) => sum + page.size, 0)).toBe(repeats === 1 ? 3 : 4);
    expect(objects.has(path("01"))).toBe(false);
    for (const day of ["02", "03", "04"]) expect(objects.has(path(day))).toBe(true);
  });

  it("Storage 접근 오류는 최초 발행으로 취급하지 않고 최신 목록과 영수증을 쓰지 않는다", async () => {
    const { database, objects, publish } = fixture(403);
    await expect(publish()).rejects.toMatchObject({ code: 403 });
    expect(objects.has("market-catalog/v1/latest.json")).toBe(false);
    expect(database.paths("operations/runtime/instrumentCatalogReceipts/")).toEqual([]);
  });
});

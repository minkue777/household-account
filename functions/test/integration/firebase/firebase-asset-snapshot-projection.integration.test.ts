import { createDecipheriv, createHash, generateKeyPairSync, privateDecrypt, randomBytes } from "node:crypto";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FirebaseAssetSnapshotProjectionSource,
  FirebaseAssetSnapshotProjectionStore,
} from "../../../src/adapters/firebase/portfolio/firebaseAssetSnapshotProjection";
import { FirebasePortfolioRuntimeStore } from "../../../src/adapters/firebase/portfolio/firebasePortfolioRuntimeStore";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createAssetSnapshotProjectionApplication } from "../../../src/contexts/portfolio/core/application/assetSnapshotProjectionApplication";
import { createAssetValuationScheduledPages } from "../../../src/operations/scheduling/assetValuationScheduledPages";
import { runTrackedScheduledJob } from "../../../src/operations/scheduling/trackedScheduledJob";

const PROJECT_ID = "demo-household-account-asset-snapshot";
const HOUSEHOLD_ID = "household-snapshot-test";
const describeWithFirestoreEmulator = process.env.FIRESTORE_EMULATOR_HOST
  ? describe
  : describe.skip;

let app: App;
let database: Firestore;

async function clearEmulator(): Promise<void> {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (host === undefined) return;
  const response = await fetch(
    `http://${host}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  if (!response.ok) {
    throw new Error(`Firestore emulator clear failed: ${response.status}`);
  }
}

async function seedAsset(input: {
  readonly assetId: string;
  readonly type: "stock" | "loan";
  readonly balance: number;
  readonly ownerRef:
    | { readonly kind: "household" }
    | { readonly kind: "profile"; readonly profileId: string };
  readonly ownerDisplayName: string;
}, db: Firestore = database): Promise<void> {
  await db
    .collection("households")
    .doc(HOUSEHOLD_ID)
    .collection("assets")
    .doc(input.assetId)
    .set({
      householdId: HOUSEHOLD_ID,
      assetId: input.assetId,
      name: input.assetId,
      type: input.type,
      ownerRef: input.ownerRef,
      owner: input.ownerDisplayName,
      currency: "KRW",
      currentBalance: input.balance,
      memo: "",
      order: 0,
      lifecycleState: "active",
      aggregateVersion: 1,
      createdAt: "2026-07-20T00:00:00.000Z",
      updatedAt: "2026-07-20T00:00:00.000Z",
    });
}

describeWithFirestoreEmulator("Firebase AssetSnapshot projector", () => {
  beforeAll(() => {
    app = initializeApp({ projectId: PROJECT_ID }, PROJECT_ID);
    database = getFirestore(app);
  });

  beforeEach(async () => {
    await clearEmulator();
    await database.collection("households").doc(HOUSEHOLD_ID).set({
      lifecycleState: "active",
      aggregateVersion: 1,
    });
  });

  afterAll(async () => {
    if (app !== undefined) await deleteApp(app);
  });

  it("현재·직전 scope 합집합을 날짜별 snapshot 하나로 멱등 저장합니다", async () => {
    await database
      .collection("households")
      .doc(HOUSEHOLD_ID)
      .collection("assetOwnerProfiles")
      .doc("child")
      .set({
        householdId: HOUSEHOLD_ID,
        displayName: "아이",
        lifecycleState: "active",
      });
    await seedAsset({
      assetId: "asset-stock",
      type: "stock",
      balance: 100,
      ownerRef: { kind: "profile", profileId: "child" },
      ownerDisplayName: "아이",
    });
    await seedAsset({
      assetId: "asset-loan",
      type: "loan",
      balance: 30,
      ownerRef: { kind: "household" },
      ownerDisplayName: "가구",
    });
    await database
      .collection("households")
      .doc(HOUSEHOLD_ID)
      .collection("assetSnapshots")
      .doc("2026-07-20")
      .set({
        schemaVersion: 1,
        householdId: HOUSEHOLD_ID,
        localDate: "2026-07-20",
        total: 500,
        financial: 400,
        byType: { stock: 400, bond: 100 },
        byOwnerRefKey: { "profile:archived": 500 },
        ownerDisplayNames: { "profile:archived": "과거 명의자" },
      });

    const runtime = new FirebasePortfolioRuntimeStore(database);
    const subject = createAssetSnapshotProjectionApplication({
      source: new FirebaseAssetSnapshotProjectionSource(runtime),
      store: new FirebaseAssetSnapshotProjectionStore(database),
    });
    const command = {
      householdId: HOUSEHOLD_ID,
      localDate: "2026-07-21",
      sourceCheckpoint: "asset-valuation-daily:2026-07-21:household",
      calculatedAt: "2026-07-21T14:55:00.000Z",
    } as const;

    const first = await subject.project(command);
    const replay = await subject.project(command);

    expect(first.kind).toBe("projected");
    expect(replay.kind).toBe("replayed");
    const canonical = (
      await database
        .collection("households")
        .doc(HOUSEHOLD_ID)
        .collection("assetSnapshots")
        .doc("2026-07-21")
        .get()
    ).data();
    expect(canonical).toMatchObject({
      schemaVersion: 1,
      total: 70,
      financial: 100,
      byType: { stock: 100, loan: -30, bond: 0 },
      byOwnerRefKey: {
        household: -30,
        "profile:child": 100,
        "profile:archived": 0,
      },
      ownerDisplayNames: {
        household: "가구",
        "profile:child": "아이",
        "profile:archived": "과거 명의자",
      },
      freshness: "fresh",
    });
    expect((await database.collection('asset_history').get()).empty).toBe(true);
    expect((await database.collectionGroup("deviceAssetClosings").get()).empty).toBe(true);
  });

  it("파일럿의 마감 원본과 활성 계좌 암호문을 한 번에 확정하고 실패 시 함께 되돌립니다", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
    const spki = publicKey.export({ format: "der", type: "spki" });
    const keyId = createHash("sha256").update(spki).digest("hex");
    const key = randomBytes(32);
    const db = privacyFirestore(database, { wrap: async () => "test-key", unwrap: async () => key });
    const household = database.collection("households").doc(HOUSEHOLD_ID);
    const closings = household.collection("deviceAssetClosings");
    await database.doc("operations/devicePrivacyPilot").set({ version: 1, householdId: HOUSEHOLD_ID });
    await household.update({ householdId: HOUSEHOLD_ID, encryptionVersion: 1, encryptedHouseholdKey: "test-key", devicePilot: true });
    const common = { ownerRef: { kind: "household" } as const, ownerDisplayName: "가구" };
    await seedAsset({ ...common, assetId: "stock", type: "stock", balance: 100 }, db);
    await seedAsset({ ...common, assetId: "loan", type: "loan", balance: 30 }, db);
    const close = (date: string) => createAssetValuationScheduledPages({
      database: db, executionKey: `asset-valuation-daily:${date}`,
      scheduledFor: `${date}T14:55:00.000Z`, asOfDate: date,
    }).nextPage("asset-valuation:snapshot", undefined,
      targetIdHash => ({ targetIdHash, kind: "SUCCEEDED", receipt: "refreshed" }));

    await close("2026-07-20");
    expect((await closings.get()).empty).toBe(true);
    await household.update({ devicePilotKey: {
      keyId, publicKey: spki.toString("base64"), registeredAt: new Date("2026-07-21T14:54:59.000Z"),
    } });
    // 키 등록 전 마감의 지연 실행과 재실행은 기기 기록을 소급 생성하지 않습니다.
    expect((await close("2026-07-19"))?.targets[0].outcome.kind).toBe("SUCCEEDED");
    expect((await close("2026-07-20"))?.targets[0].outcome.kind).toBe("SKIPPED");
    const runs = await Promise.all([close("2026-07-21"), close("2026-07-21")]);
    expect(runs.map(run => run?.targets[0].outcome.kind).sort()).toEqual(["SKIPPED", "SUCCEEDED"]);
    const original = (await closings.doc("2026-07-21").get()).data();
    expect(original).toEqual({ localDate: "2026-07-21", keyId, sealed: expect.any(Object) });
    await db.doc(`${household.path}/assets/stock`).update({ currentBalance: 180, aggregateVersion: 2 });
    await db.doc(`${household.path}/assets/loan`).update({ lifecycleState: "deleted", aggregateVersion: 2 });
    await close("2026-07-22");

    const days = await closings.orderBy("localDate").get();
    expect(days.docs.map(doc => doc.id)).toEqual(["2026-07-21", "2026-07-22"]);
    for (const doc of days.docs) {
      const { sealed } = doc.data();
      const aes = privateDecrypt({ key: privateKey, oaepHash: "sha256" }, Buffer.from(sealed.wrappedKey, "base64"));
      const ciphertext = Buffer.from(sealed.ciphertext, "base64");
      const cipher = createDecipheriv("aes-256-gcm", aes, Buffer.from(sealed.iv, "base64"));
      cipher.setAAD(Buffer.from(JSON.stringify(["device-payload-v1", HOUSEHOLD_ID, `asset-closing:${doc.id}`, keyId])));
      cipher.setAuthTag(ciphertext.subarray(-16));
      const input = JSON.parse(Buffer.concat([cipher.update(ciphertext.subarray(0, -16)), cipher.final()]).toString());
      expect(input).toMatchObject({
        localDate: doc.id, calculatedAt: `${doc.id}T14:55:00.000Z`,
        ownerDisplayNames: { household: "가구" }, sourceCheckpoint: expect.any(String),
      });
      const stock = { assetId: "stock", type: "stock", ownerRef: common.ownerRef, lifecycleState: "active" };
      const first = doc.id === "2026-07-21";
      expect(input.assets).toHaveLength(first ? 2 : 1);
      expect(input.assets).toContainEqual({ ...stock, currentBalance: first ? 100 : 180, aggregateVersion: first ? 1 : 2 });
      if (first) expect(input.assets).toContainEqual({
        assetId: "loan", type: "loan", ownerRef: common.ownerRef, lifecycleState: "active", currentBalance: 30, aggregateVersion: 1,
      });
      const canonical = await db.doc(`${household.path}/assetSnapshots/${doc.id}`).get();
      expect(canonical.createTime?.isEqual(doc.createTime)).toBe(true);
      expect(canonical.get("total")).toBe(first ? 70 : 180);
      expect(canonical.get("sourceCheckpoint")).toBe(input.sourceCheckpoint);
    }
    const replay = await close("2026-07-21");
    expect(replay?.targets[0].outcome).toEqual({ kind: "SKIPPED", receipt: "SNAPSHOT_REPLAYED" });
    expect((await closings.doc("2026-07-21").get()).data()).toEqual(original);
    expect((await db.doc(`${household.path}/assetSnapshots/2026-07-21`).get()).get("total")).toBe(70);
    // 기기와 함께 확정하지 않은 기존 마감은 종전의 재계산 정책을 유지합니다.
    expect((await close("2026-07-20"))?.targets[0].outcome.kind).toBe("SUCCEEDED");
    expect((await db.doc(`${household.path}/assetSnapshots/2026-07-20`).get()).get("total")).toBe(180);
    expect((await closings.doc("2026-07-20").get()).exists).toBe(false);

    // 기기 마감의 create 충돌은 정식 마감도 중단하며 다음 실행에서 복구할 수 있습니다.
    await closings.doc("2026-07-23").create(original!);
    const result = await close("2026-07-23");
    expect(result?.targets[0].outcome).toEqual({ kind: "FAILED", code: "SNAPSHOT_REBUILD_RETRYABLE", retryable: true });
    expect((await db.doc(`${household.path}/assetSnapshots/2026-07-23`).get()).exists).toBe(false);
    expect((await closings.doc("2026-07-23").get()).data()).toEqual(original);
    await closings.doc("2026-07-23").delete();
    expect((await close("2026-07-23"))?.targets[0].outcome.kind).toBe("SUCCEEDED");
    expect((await db.doc(`${household.path}/assetSnapshots/2026-07-23`).get()).get("total")).toBe(180);
    expect((await closings.doc("2026-07-23").get()).get("localDate")).toBe("2026-07-23");

    await household.update({ "devicePilotKey.keyId": "0".repeat(64) });
    expect((await close("2026-07-24"))?.targets[0].outcome.kind).toBe("FAILED");
    expect((await db.doc(`${household.path}/assetSnapshots/2026-07-24`).get()).exists).toBe(false);
    expect((await closings.doc("2026-07-24").get()).exists).toBe(false);
    await database.doc("operations/devicePrivacyPilot").update({ householdId: "elsewhere" });
    expect((await close("2026-07-24"))?.targets[0].outcome.kind).toBe("SUCCEEDED");
    expect((await closings.doc("2026-07-24").get()).exists).toBe(false);
  }, 30_000);

  it('[T-AST-004][AST-008] 이력이 없는 첫 snapshot도 단일 문서로 저장하고 직전 날짜 조회를 중복하지 않습니다', async () => {
    const store = new FirebaseAssetSnapshotProjectionStore(database);
    const latestBefore = vi.spyOn(store, 'latestBefore');
    const subject = createAssetSnapshotProjectionApplication({ source: new FirebaseAssetSnapshotProjectionSource(new FirebasePortfolioRuntimeStore(database)), store });
    const result = await subject.project({ householdId: HOUSEHOLD_ID, localDate: '2026-07-21', sourceCheckpoint: 'first', calculatedAt: '2026-07-21T14:55:00.000Z' });
    expect(result.kind).toBe('projected');
    expect(latestBefore).toHaveBeenCalledTimes(1);
    expect((await database.collection('households').doc(HOUSEHOLD_ID).collection('assetSnapshots').get()).size).toBe(1);
    expect((await database.collection('asset_history').get()).empty).toBe(true);
  });

  it("tracked refresh phase 완료 뒤 snapshot phase로 전이해 JobRun을 terminal 완료합니다", async () => {
    const scheduledFor = new Date().toISOString();
    const result = await runTrackedScheduledJob({
      database,
      request: {
        jobName: "asset-valuation-daily",
        scheduledFor,
        workerId: "asset-valuation-emulator:invocation-1",
        pages: createAssetValuationScheduledPages(
          {
            database,
            executionKey: `asset-valuation-daily:${scheduledFor.slice(0, 10)}`,
            scheduledFor,
            asOfDate: scheduledFor.slice(0, 10),
          },
          {
            households: {
              async next(afterHouseholdId) {
                return afterHouseholdId === undefined
                  ? { householdId: HOUSEHOLD_ID, active: true }
                  : undefined;
              },
            },
            refresh: {
              async refreshMarketValues() {
                return {
                  kind: "success",
                  value: {
                    refreshedCount: 0,
                    targetCount: 0,
                    retainedLastSuccessCount: 0,
                  },
                };
              },
            },
            snapshots: {
              async project(input) {
                return {
                  kind: "projected",
                  snapshot: {
                    schemaVersion: 1,
                    householdId: input.householdId,
                    localDate: input.localDate,
                    total: 0,
                    financial: 0,
                    byType: {
                      savings: 0,
                      stock: 0,
                      crypto: 0,
                      property: 0,
                      gold: 0,
                      loan: 0,
                    },
                    byOwnerRefKey: {},
                    ownerDisplayNames: {},
                    sourceAssetVersions: {},
                    sourceCheckpoint: input.sourceCheckpoint,
                    calculatedAt: input.calculatedAt,
                  },
                };
              },
            },
          },
        ),
      },
    });

    expect(result).toMatchObject({
      jobName: "asset-valuation-daily",
      status: "COMPLETE",
      checkpoint: "asset-valuation:complete",
      totals: { target: 4, succeeded: 4, skipped: 0, failed: 0 },
    });
    const runs = await database
      .collection("operations")
      .doc("runtime")
      .collection("scheduledJobRuns")
      .get();
    expect(runs.docs[0].data()).toMatchObject({
      jobName: "asset-valuation-daily",
      status: "COMPLETE",
      checkpoint: "asset-valuation:complete",
    });
  });
});

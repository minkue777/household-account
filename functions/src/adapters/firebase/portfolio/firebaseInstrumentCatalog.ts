import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";

import type {
  CatalogPublicationStore,
  CatalogReadStore,
  InstrumentCatalogRunSource,
} from "../../../contexts/portfolio/holdings/application/ports/out/instrumentCatalogPorts";
import type {
  CatalogManifest,
  CatalogPublicationState,
  CatalogRunData,
  CatalogSnapshot,
  PublishCatalogResult,
} from "../../../contexts/portfolio/holdings/domain/model/instrumentCatalog";
import type { CatalogInstrument } from "../../../contexts/portfolio/holdings/domain/model/instrumentSearch";
import { loadDomesticCatalog, loadUsCatalog } from "../../http/instrumentCatalogSources";
import { firestoreTtlAfter } from "../shared/firestoreTtl";

type StorageBucket = ReturnType<ReturnType<typeof getStorage>["bucket"]>;

const CATALOG_VERSION = "v1";
const CATALOG_PREFIX = `market-catalog/${CATALOG_VERSION}`;
const LATEST_OBJECT = `${CATALOG_PREFIX}/latest.json`;
const RECEIPTS = "instrumentCatalogReceipts";

interface StoredCatalogBody {
  readonly schemaVersion: 1;
  readonly asOfDate: string;
  readonly catalogVersion: string;
  readonly itemCount: number;
  readonly items: readonly CatalogInstrument[];
}

async function currentManifestGeneration(
  bucket: StorageBucket,
): Promise<string | undefined> {
  try {
    const [metadata] = await bucket.file(LATEST_OBJECT).getMetadata();
    return String(metadata.generation);
  } catch (error) {
    if ((error as { code?: number } | null)?.code === 404) return undefined;
    throw error;
  }
}

export class RemoteInstrumentCatalogRunSource
  implements InstrumentCatalogRunSource
{
  constructor(private readonly bucket: StorageBucket) {}

  async load(_asOfDate: string): Promise<CatalogRunData> {
    const [domestic, us, manifestGeneration] = await Promise.allSettled([
      loadDomesticCatalog(),
      loadUsCatalog(),
      currentManifestGeneration(this.bucket),
    ]);
    if (manifestGeneration.status === "rejected") {
      return {
        domesticSource: { kind: "retryable-failure", code: "CATALOG_STORAGE_UNAVAILABLE" },
        usSource: { kind: "retryable-failure", code: "CATALOG_STORAGE_UNAVAILABLE" },
      };
    }
    return {
      domesticSource:
        domestic.status === "fulfilled"
          ? { kind: "success", items: domestic.value }
          : { kind: "retryable-failure", code: "DOMESTIC_CATALOG_UNAVAILABLE" },
      usSource:
        us.status === "fulfilled"
          ? { kind: "success", items: us.value }
          : { kind: "retryable-failure", code: "US_CATALOG_UNAVAILABLE" },
      ...(manifestGeneration.value === undefined
        ? {}
        : { expectedManifestGeneration: manifestGeneration.value }),
    };
  }
}

function checksum(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function parseManifest(buffer: Buffer): CatalogManifest {
  return JSON.parse(buffer.toString("utf8")) as CatalogManifest;
}

function snapshotPath(asOfDate: string): string {
  return `${CATALOG_PREFIX}/snapshots/${asOfDate}/${CATALOG_VERSION}.json.gz`;
}

export class FirebaseInstrumentCatalogStorage
  implements CatalogPublicationStore, CatalogReadStore
{
  constructor(
    private readonly database: firestore.Firestore,
    private readonly bucket: StorageBucket,
  ) {}

  async findReceipt(runId: string): Promise<PublishCatalogResult | undefined> {
    const snapshot = await this.database
      .collection("operations")
      .doc("runtime")
      .collection(RECEIPTS)
      .doc(documentId(runId))
      .get();
    return snapshot.exists
      ? (snapshot.data()?.result as PublishCatalogResult | undefined)
      : undefined;
  }

  async state(): Promise<CatalogPublicationState> {
    const manifestRead = await this.readManifest();
    if (manifestRead.kind === "unavailable") return { successfulSnapshots: [] };
    const snapshotRead = await this.readSnapshot(manifestRead.value);
    return {
      latest: manifestRead.value,
      successfulSnapshots:
        snapshotRead.kind === "available" ? [snapshotRead.value] : [],
    };
  }

  async commit(input: Parameters<CatalogPublicationStore["commit"]>[0]) {
    const objectPath = snapshotPath(input.draft.asOfDate);
    const body: StoredCatalogBody = {
      schemaVersion: 1,
      asOfDate: input.draft.asOfDate,
      catalogVersion: CATALOG_VERSION,
      itemCount: input.draft.items.length,
      items: input.draft.items,
    };
    const compressed = gzipSync(Buffer.from(JSON.stringify(body), "utf8"), {
      level: 9,
    });
    const sha256 = checksum(compressed);
    const snapshotFile = this.bucket.file(objectPath);
    const [snapshotExists] = await snapshotFile.exists();
    if (!snapshotExists) {
      await snapshotFile.save(compressed, {
        resumable: false,
        validation: "crc32c",
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: {
          contentType: "application/gzip",
          cacheControl: "public,max-age=31536000,immutable",
          metadata: { sha256 },
        },
      });
    } else {
      const [existing] = await snapshotFile.download();
      if (checksum(existing) !== sha256) {
        throw new Error("CATALOG_IMMUTABLE_SNAPSHOT_CONFLICT");
      }
    }
    const [snapshotMetadata] = await snapshotFile.getMetadata();
    const snapshotGeneration = String(snapshotMetadata.generation);
    const plannedManifest: CatalogManifest = {
      schemaVersion: 1,
      catalogVersion: CATALOG_VERSION,
      snapshotObject: objectPath,
      snapshotGeneration,
      asOfDate: input.draft.asOfDate,
      publishedAt: new Date().toISOString(),
      sha256,
      itemCount: body.itemCount,
      sources: [
        { provider: "domestic-catalog", asOfDate: input.draft.asOfDate, itemCount: input.draft.domesticCount },
        { provider: "us-catalog", asOfDate: input.draft.asOfDate, itemCount: input.draft.usCount },
      ],
      manifestGeneration: "pending",
    };
    const verified = await this.readSnapshot(plannedManifest);
    if (verified.kind !== "available" || verified.value.itemCount !== body.itemCount) {
      throw new Error("CATALOG_SNAPSHOT_VERIFICATION_FAILED");
    }
    const latest = this.bucket.file(LATEST_OBJECT);
    const currentGeneration = await currentManifestGeneration(this.bucket);
    if (currentGeneration !== input.expectedManifestGeneration) {
      return "generation-conflict" as const;
    }
    await latest.save(Buffer.from(JSON.stringify(plannedManifest), "utf8"), {
      resumable: false,
      validation: "crc32c",
      preconditionOpts: {
        ifGenerationMatch:
          input.expectedManifestGeneration === undefined
            ? 0
            : Number(input.expectedManifestGeneration),
      },
      metadata: {
        contentType: "application/json; charset=utf-8",
        cacheControl: "public,max-age=60,must-revalidate",
      },
    });
    const [manifestMetadata] = await latest.getMetadata();
    const manifest: CatalogManifest = {
      ...plannedManifest,
      manifestGeneration: String(manifestMetadata.generation),
    };
    const result: PublishCatalogResult = { kind: "published", manifest };
    await this.database
      .collection("operations")
      .doc("runtime")
      .collection(RECEIPTS)
      .doc(documentId(input.runId))
      .set({
        runId: input.runId,
        result,
        schemaVersion: 1,
        createdAt: FieldValue.serverTimestamp(),
        expiresAt: firestoreTtlAfter(new Date()),
      });
    await this.retainLatestSuccessfulDays(input.retainSuccessfulDays);
    return { kind: "committed", manifest } as const;
  }

  async readManifest() {
    try {
      const file = this.bucket.file(LATEST_OBJECT);
      const [[buffer], [metadata]] = await Promise.all([
        file.download(),
        file.getMetadata(),
      ]);
      return {
        kind: "available" as const,
        value: {
          ...parseManifest(buffer),
          manifestGeneration: String(metadata.generation),
        },
      };
    } catch (_error) {
      return { kind: "unavailable" as const };
    }
  }

  async readSnapshot(manifest: CatalogManifest) {
    try {
      const file = this.bucket.file(manifest.snapshotObject);
      const [[buffer], [metadata]] = await Promise.all([
        file.download(),
        file.getMetadata(),
      ]);
      if (
        String(metadata.generation) !== manifest.snapshotGeneration ||
        checksum(buffer) !== manifest.sha256
      ) {
        return { kind: "unavailable" as const };
      }
      const body = JSON.parse(
        gunzipSync(buffer).toString("utf8"),
      ) as StoredCatalogBody;
      const snapshot: CatalogSnapshot = {
        ...body,
        objectPath: manifest.snapshotObject,
        objectGeneration: manifest.snapshotGeneration,
        checksum: manifest.sha256,
      };
      return { kind: "available" as const, value: snapshot };
    } catch (_error) {
      return { kind: "unavailable" as const };
    }
  }

  private async retainLatestSuccessfulDays(days: number): Promise<void> {
    const [files] = await this.bucket.getFiles({
      prefix: `${CATALOG_PREFIX}/snapshots/`,
    });
    // Count committed publications, not failed/CAS-conflicted snapshot uploads.
    const dateField = "result.manifest.asOfDate";
    const receipts = this.database.collection("operations").doc("runtime")
      .collection(RECEIPTS).orderBy(dateField, "desc").select(dateField);
    const retained = new Set<string>();
    let cursor: unknown;
    while (retained.size < days) {
      const remaining = days - retained.size;
      const page = await (cursor === undefined ? receipts : receipts.startAfter(cursor)).limit(remaining).get();
      for (const receipt of page.docs) {
        const date = receipt.get(dateField);
        if (typeof date === "string") retained.add(date);
      }
      if (page.size < remaining) break;
      // 문서 경계 대신 마지막 날짜를 넘겨 같은 날의 재발행 영수증을 건너뜁니다.
      cursor = page.docs.at(-1)!.get(dateField);
    }
    const oldestRetained = [...retained].sort()[0];
    if (oldestRetained === undefined) return;
    const current = await this.readManifest();
    if (current.kind === "unavailable") return;
    retained.add(current.value.asOfDate);
    await Promise.all(
      files
        .filter(({ name }) => {
          const date = /\/snapshots\/(\d{4}-\d{2}-\d{2})\//u.exec(name)?.[1];
          return date !== undefined && date < oldestRetained && !retained.has(date);
        })
        .map((file) => file.delete({ ignoreNotFound: true })),
    );
  }
}

function documentId(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

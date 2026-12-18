import type * as firestore from "firebase-admin/firestore";
import { FieldPath, FieldValue, Timestamp } from "firebase-admin/firestore";

import type {
  AssetSnapshotProjectionView,
  PreviousAssetSnapshotView,
} from "../../../contexts/portfolio/core/public";
import type {
  AssetSnapshotProjectionStorePort,
  AssetSnapshotProjectionSourcePort,
  AssetSnapshotWrite,
} from "../../../contexts/portfolio/core/application/ports/out/assetSnapshotProjectionPorts";
import { mapAsset, mapOwnerProfiles } from "./firebasePortfolioRuntimeMappers";
import { activePortfolioHousehold } from "./firebasePortfolioRuntimeValues";
import { matchesDevicePilot } from "../privacy/devicePilot";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function stringMap(value: unknown): Readonly<Record<string, string>> {
  const source = record(value);
  if (source === undefined) return {};
  return Object.fromEntries(
    Object.entries(source).flatMap(([key, entry]) =>
      typeof entry === "string" ? [[key, entry] as const] : [],
    ),
  );
}

function numberMap(value: unknown): Readonly<Record<string, number>> {
  const source = record(value);
  if (source === undefined) return {};
  return Object.fromEntries(
    Object.entries(source).flatMap(([key, entry]) =>
      typeof entry === "number" && Number.isFinite(entry)
        ? [[key, entry] as const]
        : [],
    ),
  );
}

function ownerRefKey(ownerRef: { kind: "household" } | { kind: "profile"; profileId: string }): string {
  return ownerRef.kind === "household"
    ? "household"
    : `profile:${ownerRef.profileId}`;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stable(entry)}`)
    .join(",")}}`;
}

function previousSnapshot(
  snapshot: firestore.QueryDocumentSnapshot,
): PreviousAssetSnapshotView {
  const data = snapshot.data();
  return {
    localDate:
      typeof data.localDate === "string" ? data.localDate : snapshot.id,
    total: finite(data.total),
    financial: finite(data.financial),
    byType: numberMap(data.byType),
    byOwnerRefKey: numberMap(data.byOwnerRefKey),
    ownerDisplayNames: stringMap(data.ownerDisplayNames),
  };
}

function canonicalProjection(snapshot: AssetSnapshotProjectionView | firestore.DocumentData): AssetSnapshotProjectionView {
  return {
    schemaVersion: snapshot.schemaVersion,
    householdId: snapshot.householdId,
    localDate: snapshot.localDate,
    total: snapshot.total,
    financial: snapshot.financial,
    byType: snapshot.byType,
    byOwnerRefKey: snapshot.byOwnerRefKey,
    ownerDisplayNames: snapshot.ownerDisplayNames,
    sourceAssetVersions: snapshot.sourceAssetVersions,
    sourceCheckpoint: snapshot.sourceCheckpoint,
    calculatedAt: snapshot.calculatedAt,
  };
}

export class FirebaseAssetSnapshotProjectionSource
  implements AssetSnapshotProjectionSourcePort
{
  constructor(private readonly database: firestore.Firestore) {}

  async readCurrent(householdId: string) {
    const household = this.database.collection("households").doc(householdId);
    // 마감에는 이미 확정된 잔액만 필요합니다. 시세·수량·메모를 다시 열지 않습니다.
    const [accounts, profiles] = await this.database.runTransaction(transaction => Promise.all([
      transaction.get(household.collection("assets").select(
        "householdId", "type", "owner", "ownerRef", "currentBalance", "aggregateVersion", "lifecycleState",
      )),
      transaction.get(household.collection("assetOwnerProfiles").select("displayName", "lifecycleState")),
    ]), { readOnly: true });
    const ownerProfiles = mapOwnerProfiles(householdId, profiles.docs);
    const assets = accounts.docs.flatMap(doc => {
      const asset = mapAsset({ householdId, assetId: doc.id, canonical: doc.data(), ownerProfiles });
      return asset ? [asset] : [];
    });
    const ownerDisplayNames: Record<string, string> = {};
    for (const asset of assets) {
      if (asset.lifecycleState !== "active") continue;
      ownerDisplayNames[ownerRefKey(asset.ownerRef)] =
        asset.ownerRef.kind === "household" ? "가구" : asset.ownerDisplayName;
    }
    return {
      assets: assets.map((asset) => ({
        assetId: asset.assetId,
        type: asset.type,
        ownerRef: asset.ownerRef,
        currentBalance: asset.currentBalance,
        aggregateVersion: asset.aggregateVersion,
        lifecycleState: asset.lifecycleState,
      })),
      ownerDisplayNames,
    };
  }
}

export class FirebaseAssetSnapshotProjectionStore
  implements AssetSnapshotProjectionStorePort
{
  constructor(
    private readonly database: firestore.Firestore,
    private readonly closing?: firestore.DocumentReference,
  ) {}

  async latestBefore(input: {
    householdId: string;
    localDate: string;
  }): Promise<PreviousAssetSnapshotView | undefined> {
    const result = await this.database
      .collection("households")
      .doc(input.householdId)
      .collection("assetSnapshots")
      .where("localDate", "<", input.localDate)
      .orderBy("localDate", "desc")
      .limit(1)
      .get();
    return result.empty ? undefined : previousSnapshot(result.docs[0]);
  }

  async upsert(snapshot: AssetSnapshotProjectionView): Promise<AssetSnapshotWrite> {
    const { householdId, localDate, calculatedAt } = snapshot;
    const household = this.database.collection("households").doc(householdId);
    const canonical = household.collection("assetSnapshots").doc(localDate);
    const legacyClosing = household.collection("deviceAssetClosings").doc(localDate);
    return this.database.runTransaction(async transaction => {
      // 마감 기록과 참여 상태를 한 번에 확인합니다. 참여하지 않은 가구에는 설정 조회가 필요 없습니다.
      const { closing } = this;
      const [current, house, pending] = await transaction.getAll(canonical, household, ...(closing ? [closing] : []));
      if (!activePortfolioHousehold(house.data())) throw new Error("HOUSEHOLD_NOT_ACTIVE");
      const existing = current.data();
      if (closing) {
        if (closing.path !== household.path + "/deviceMarketClosings/" + localDate) throw new Error("DEVICE_MARKET_SCOPE_INVALID");
        if (pending.get("status") === "settled" && existing) return { kind: "replayed", snapshot: canonicalProjection(existing) };
        if (pending.get("status") !== "pending") throw new Error("DEVICE_MARKET_NOT_PENDING");
      }
      // 통계와 대기 해제를 함께 커밋합니다. 이미 확정된 통계는 덮어쓰지 않습니다.
      const replay = (stored: AssetSnapshotProjectionView): AssetSnapshotWrite => {
        if (closing) transaction.update(closing, { status: "settled" });
        return { kind: "replayed", snapshot: stored };
      };
      let finalized = false;
      if (existing) {
        const stored = canonicalProjection(existing);
        if (existing.finalized === true || stable(stored) === stable(snapshot)) {
          return replay(stored);
        }
        // 참여를 해제한 가구도 이전에 확정한 날의 마감을 덮어쓰지 않습니다.
        const [legacy] = await transaction.getAll(legacyClosing, { fieldMask: ["localDate"] });
        if (legacy.exists) return replay(stored);
      } else if (house.get("devicePilot") === true) {
        const [configuration, legacy] = await transaction.getAll(
          this.database.doc("operations/devicePrivacyPilot"), legacyClosing,
          { fieldMask: ["householdId", "version", "enabledAt", "localDate"] },
        );
        const enabledAt = configuration.get("enabledAt");
        finalized = matchesDevicePilot(householdId, configuration.data(), house.data()) &&
          enabledAt instanceof Timestamp && enabledAt.toMillis() <= Date.parse(calculatedAt);
        if (finalized && legacy.exists) throw new Error("ASSET_SNAPSHOT_MISSING");
      }

      transaction.set(canonical, {
        ...canonicalProjection(snapshot),
        ...(finalized ? { finalized: true } : {}),
        createdAt: existing?.createdAt ?? FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        freshness: "fresh",
      }, { merge: true });
      if (closing) transaction.update(closing, { status: "settled" });
      return { kind: "projected", snapshot };
    });
  }
}

export interface ActivePortfolioHouseholdPage {
  readonly householdId: string;
  readonly active: boolean;
}

/**
 * Scans one physical household document at a time. Missing lifecycleState is a
 * legacy active household; deleted/purging/purged households remain explicit
 * skipped targets so the scheduler checkpoint always advances.
 */
export class FirebaseActivePortfolioHouseholdReader {
  constructor(private readonly database: firestore.Firestore) {}

  async next(afterHouseholdId?: string): Promise<ActivePortfolioHouseholdPage | undefined> {
    let query = this.database
      .collection("households")
      .orderBy(FieldPath.documentId())
      .limit(1);
    if (afterHouseholdId !== undefined) query = query.startAfter(afterHouseholdId);
    const result = await query.get();
    if (result.empty) return undefined;
    const snapshot = result.docs[0];
    const data = snapshot.data();
    return {
      householdId: snapshot.id,
      active: activePortfolioHousehold(data),
    };
  }
}

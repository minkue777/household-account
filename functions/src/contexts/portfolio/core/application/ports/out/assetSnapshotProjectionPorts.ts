import type {
  AssetSnapshotProjectionResult,
  AssetSnapshotProjectionView,
  AssetSnapshotSourceView,
  PreviousAssetSnapshotView,
} from "../../../domain/model/assetSnapshotProjection";

export type AssetSnapshotWrite = Extract<AssetSnapshotProjectionResult, { snapshot: AssetSnapshotProjectionView }>;

export interface AssetSnapshotProjectionSourcePort {
  readCurrent(householdId: string): Promise<AssetSnapshotSourceView>;
}

export interface AssetSnapshotProjectionStorePort {
  latestBefore(input: {
    householdId: string;
    localDate: string;
  }): Promise<PreviousAssetSnapshotView | undefined>;

  upsert(
    snapshot: AssetSnapshotProjectionView,
    source: AssetSnapshotSourceView,
  ): Promise<AssetSnapshotWrite>;
}

export {
  queryAssetHistory,
  type AssetHistoryPoint,
  type AssetHistoryQuery,
  type AssetHistoryQueryResult,
} from "./application/queries/assetHistory";
export {
  calculatePortfolioTotalsPolicy as calculatePortfolioTotals,
  type PortfolioAssetFact,
  type PortfolioAssetLifecycleState,
  type PortfolioAssetType,
  type PortfolioOwnerRef,
  type PortfolioTotals,
  type PortfolioTotalsResult,
} from "./domain/policies/portfolioTotals";

export { createAssetSnapshotProjectionApplication } from "./application/assetSnapshotProjectionApplication";
export type { AssetSnapshotProjectionInputPort } from "./application/ports/in/assetSnapshotProjectionInputPort";
export type {
  AssetSnapshotProjectionResult,
  AssetSnapshotProjectionView,
  AssetSnapshotSourceView,
  PreviousAssetSnapshotView,
} from "./domain/model/assetSnapshotProjection";

export {
  normalizeCanonicalAssetSubType,
  normalizeLoanRepaymentMethod,
  type NormalizedAssetSubType,
} from "./domain/policies/legacyAssetNormalization";

export type {
  AssetCurrency,
  AssetOwnerRef,
  AssetType,
  CreateAssetCommand,
  CreateAssetValidationCode,
} from "./domain/model/assetCreation";

export type {
  ApplyPermanentAssetPurgePageCommand,
  AssetLifecycleActor,
  AssetLifecycleAuditRecord,
  AssetLifecycleCommandResult,
  AssetLifecycleEvent,
  AssetLifecycleInputPort,
  AssetLifecycleOperation,
  AssetLifecycleReceipt,
  AssetLifecycleView,
  AssetPurgeCompletionView,
  AssetPurgePageOutcome,
  AssetPurgeParticipant,
  AssetPurgeParticipantProgress,
  AssetPurgeProcessView,
  CanonicalAssetLifecycle,
  DeletedAssetListResult,
  DeleteAssetCommand,
  RequestPermanentAssetPurgeCommand,
  RestoreDeletedAssetCommand,
  VisibleAssetResult,
} from "./application/ports/in/assetLifecycleInputPort";

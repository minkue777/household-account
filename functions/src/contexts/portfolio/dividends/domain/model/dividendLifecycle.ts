export interface PositionSnapshot {
  assetId: string;
  instrumentCode: string;
  snapshotDate: string;
  quantity: number;
  observedAt: string;
  sourceVersion: string;
}

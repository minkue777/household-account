import type {
  LedgerTransformationResult,
  LedgerTransformationState,
} from "../../domain/model/transformationLineage";

export interface TransformationLineageSelection {
  readonly transactionIds?: readonly string[];
  readonly captureLineageIds?: readonly string[];
  readonly mergeLeafIds?: readonly string[];
}

export interface TransformationLineageStore {
  findReceipt(operationKey: string): Promise<LedgerTransformationResult | undefined>;
  load(selection: TransformationLineageSelection): Promise<LedgerTransformationState>;
  commit(input: {
    operationKey: string;
    expectedVersions: Readonly<Record<string, number>>;
    selection: TransformationLineageSelection;
    baseline: LedgerTransformationState;
    state: LedgerTransformationState;
    result: Extract<LedgerTransformationResult, { kind: "success" }>;
  }): Promise<
    | { kind: "success" }
    | { kind: "conflict"; code: "VERSION_MISMATCH" }
    | {
        kind: "contract-failure";
        code: "RESTORATION_SNAPSHOT_INCOMPLETE" | "HOUSEHOLD_FORBIDDEN";
      }
    | { kind: "retryable-failure"; code: "LEDGER_UOW_COMMIT_FAILED" }
  >;
}

export interface TransformationLineageClock {
  now(): string;
}

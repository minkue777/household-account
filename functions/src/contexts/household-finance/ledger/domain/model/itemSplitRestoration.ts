export interface ItemSplitTransaction {
  transactionId: string;
  householdId: string;
  lifecycleState: "active" | "superseded";
  merchant: string;
  amountInWon: number;
  categoryId: string;
  memo: string;
  tags?: string[];
  source: string;
  originChannel: string;
  creatorMemberId: string;
  cardEvidence: string;
  captureLineageId: string;
  localCurrencyType?: string;
  aggregateVersion: number;
  derivedFromTransactionId?: string;
}

export interface ItemSplitSnapshot {
  transactions: readonly ItemSplitTransaction[];
  dedupClaims: readonly {
    fingerprint: string;
    captureLineageId: string;
    state: "active" | "cancelled";
  }[];
}

export type ItemSplitResult =
  | { kind: "Split"; sourceId: string; derivedIds: readonly string[] }
  | { kind: "Restored"; transactionId: string }
  | {
      kind: "ValidationError";
      code:
        | "HOUSEHOLD_FORBIDDEN"
        | "ITEM_SPLIT_REQUIRES_AT_LEAST_TWO_ITEMS"
        | "ITEM_AMOUNT_NOT_POSITIVE_INTEGER"
        | "SPLIT_SUM_MISMATCH"
        | "TAGS_INVALID"
        | "TAG_TOO_LONG"
        | "TOO_MANY_TAGS";
    }
  | { kind: "Conflict"; code: "VERSION_MISMATCH" }
  | { kind: "RetryableFailure"; code: string };

export interface CaptureLineageCancellationNode {
  readonly transactionId: string;
  readonly lifecycleState: "active" | "superseded" | "deleted";
  readonly captureLineageIds: readonly string[];
  readonly parentTransactionIds: readonly string[];
  readonly mergeLeafIds: readonly string[];
  readonly legacyMergeSnapshotPresent?: boolean;
}

export interface CaptureLineageCancellationPlan {
  readonly affectedTransactionIds: readonly string[];
  readonly restorableLeafIds: readonly string[];
  readonly invalidGraph: boolean;
}

export function planCaptureLineageCancellation(input: {
  readonly captureLineageId: string;
  readonly transactions: readonly CaptureLineageCancellationNode[];
  readonly restoreSplitMergeLeaves?: boolean;
}): CaptureLineageCancellationPlan {
  const byId = new Map(
    input.transactions.map((transaction) => [
      transaction.transactionId,
      transaction,
    ]),
  );
  const affected = new Set(
    input.transactions
      .filter((transaction) =>
        transaction.captureLineageIds.includes(input.captureLineageId),
      )
      .map((transaction) => transaction.transactionId),
  );

  let changed = true;
  while (changed) {
    changed = false;
    for (const transaction of input.transactions) {
      if (affected.has(transaction.transactionId)) continue;
      if (
        [...transaction.parentTransactionIds, ...transaction.mergeLeafIds].some(
          (parentId) => affected.has(parentId),
        )
      ) {
        affected.add(transaction.transactionId);
        changed = true;
      }
    }
  }

  const sources = new Set(input.transactions.filter(transaction =>
    transaction.lifecycleState === "active" && affected.has(transaction.transactionId),
  ));
  const restorable = new Set<string>();
  let invalidGraph = false;
  for (const transaction of sources) {
    // 분리된 병합 원본은 superseded입니다. 활성 거래에서 역으로 닿는 경로만 따라가
    // 해제된 과거 병합이나 삭제된 항목을 복원 근거로 쓰지 않습니다.
    if (input.restoreSplitMergeLeaves) {
      for (const id of [...transaction.parentTransactionIds, ...transaction.mergeLeafIds]) {
        const parent = byId.get(id);
        if (parent?.lifecycleState === "superseded" && affected.has(id)) sources.add(parent);
      }
    }
    if (
      (transaction.legacyMergeSnapshotPresent === true &&
        transaction.mergeLeafIds.length === 0) ||
      new Set(transaction.mergeLeafIds).size !==
        transaction.mergeLeafIds.length ||
      transaction.mergeLeafIds.includes(transaction.transactionId)
    ) {
      invalidGraph = true;
    }
    for (const leafId of transaction.mergeLeafIds) {
      const leaf = byId.get(leafId);
      if (input.restoreSplitMergeLeaves && leaf?.lifecycleState === "deleted") continue;
      if (leaf !== undefined && leaf.mergeLeafIds.length > 0) {
        invalidGraph = true;
      }
      if (
        !affected.has(leafId) &&
        (leaf === undefined || leaf.mergeLeafIds.length === 0)
      ) {
        restorable.add(leafId);
      }
    }
  }

  return {
    affectedTransactionIds: [...affected],
    restorableLeafIds: [...restorable],
    invalidGraph,
  };
}

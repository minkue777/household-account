import { describe, expect, it } from "vitest";

import {
  planCaptureLineageCancellation,
  type CaptureLineageCancellationNode,
} from "../../../../src/contexts/household-finance/ledger/domain/policies/captureLineageCancellationGraph";

describe("capture lineage cancellation graph", () => {
  const splitAfterMerge: CaptureLineageCancellationNode[] = [
    { transactionId: "A", lifecycleState: "superseded", captureLineageIds: ["a"], parentTransactionIds: [], mergeLeafIds: [] },
    { transactionId: "B", lifecycleState: "superseded", captureLineageIds: ["b"], parentTransactionIds: [], mergeLeafIds: [] },
    { transactionId: "M", lifecycleState: "superseded", captureLineageIds: ["a"], parentTransactionIds: [], mergeLeafIds: ["A", "B"] },
    { transactionId: "item", lifecycleState: "superseded", captureLineageIds: ["a"], parentTransactionIds: ["M"], mergeLeafIds: [] },
    { transactionId: "month", lifecycleState: "active", captureLineageIds: ["a"], parentTransactionIds: ["item"], mergeLeafIds: [] },
  ];

  it("병합 결과를 항목 분리 후 월별로 다시 나눠도 활성 항목과 연결된 병합의 상대 원본만 복원한다", () => {
    const input = { captureLineageId: "b", transactions: [
      ...splitAfterMerge,
      { ...splitAfterMerge[2], transactionId: "old", mergeLeafIds: ["B", "past"] },
      { ...splitAfterMerge[0], transactionId: "past", captureLineageIds: ["past"] },
    ] };
    expect(planCaptureLineageCancellation(input).restorableLeafIds).toEqual([]);
    const plan = planCaptureLineageCancellation({ ...input, restoreSplitMergeLeaves: true });
    expect([...plan.affectedTransactionIds].sort()).toEqual(["B", "M", "item", "month", "old"]);
    expect(plan.restorableLeafIds).toEqual(["A"]);
    expect(plan.invalidGraph).toBe(false);
  });

  it("분리한 항목이 다른 승인과 재병합되면 두 단계의 비취소 원본을 한 번씩 복원한다", () => {
    const plan = planCaptureLineageCancellation({
      captureLineageId: "a",
      restoreSplitMergeLeaves: true,
      transactions: [
        ...splitAfterMerge.slice(0, 4),
        { ...splitAfterMerge[1], transactionId: "C", captureLineageIds: ["c"] },
        { ...splitAfterMerge[2], transactionId: "N", lifecycleState: "active", mergeLeafIds: ["item", "C"] },
      ],
    });
    expect([...plan.restorableLeafIds].sort()).toEqual(["B", "C"]);
    expect(plan.invalidGraph).toBe(false);
  });

  it.each(["A", "M", "item", "month"])("삭제된 %s를 통해 원거래를 되살리지 않는다", (removedId) => {
    const plan = planCaptureLineageCancellation({
      captureLineageId: "b",
      restoreSplitMergeLeaves: true,
      transactions: splitAfterMerge.map(node => node.transactionId === removedId
        ? { ...node, lifecycleState: "deleted" }
        : node),
    });
    expect(plan.restorableLeafIds).toEqual([]);
  });

  it.each(["superseded", "deleted"] as const)(
    "%s 과거 병합은 leaf의 복원 근거가 되지 않는다",
    (lifecycleState) => {
    const plan = planCaptureLineageCancellation({
      captureLineageId: "lineage-a",
      transactions: [
        {
          transactionId: "A",
          lifecycleState: "active",
          captureLineageIds: ["lineage-a"],
          parentTransactionIds: [],
          mergeLeafIds: [],
        },
        {
          transactionId: "B",
          lifecycleState: "deleted",
          captureLineageIds: ["lineage-b"],
          parentTransactionIds: [],
          mergeLeafIds: [],
        },
        {
          transactionId: "M",
          lifecycleState,
          captureLineageIds: ["lineage-a"],
          parentTransactionIds: [],
          mergeLeafIds: ["A", "B"],
        },
      ],
    });

    expect([...plan.affectedTransactionIds].sort()).toEqual(["A", "M"]);
    expect(plan.restorableLeafIds).toEqual([]);
    },
  );

  it("활성 병합 출력은 취소 lineage가 아닌 leaf를 복원 후보로 제공한다", () => {
    const plan = planCaptureLineageCancellation({
      captureLineageId: "lineage-a",
      transactions: [
        {
          transactionId: "A",
          lifecycleState: "superseded",
          captureLineageIds: ["lineage-a"],
          parentTransactionIds: [],
          mergeLeafIds: [],
        },
        {
          transactionId: "B",
          lifecycleState: "superseded",
          captureLineageIds: ["lineage-b"],
          parentTransactionIds: [],
          mergeLeafIds: [],
        },
        {
          transactionId: "M",
          lifecycleState: "active",
          captureLineageIds: ["lineage-a"],
          parentTransactionIds: [],
          mergeLeafIds: ["A", "B"],
        },
      ],
    });

    expect([...plan.affectedTransactionIds].sort()).toEqual(["A", "M"]);
    expect(plan.restorableLeafIds).toEqual(["B"]);
  });

  it("취소 lineage와 무관한 불완전한 활성 legacy 병합은 그래프를 무효화하지 않는다", () => {
    const plan = planCaptureLineageCancellation({
      captureLineageId: "lineage-a",
      transactions: [
        {
          transactionId: "A",
          lifecycleState: "active",
          captureLineageIds: ["lineage-a"],
          parentTransactionIds: [],
          mergeLeafIds: [],
        },
        {
          transactionId: "legacy-unrelated",
          lifecycleState: "active",
          captureLineageIds: ["lineage-unrelated"],
          parentTransactionIds: [],
          mergeLeafIds: [],
          legacyMergeSnapshotPresent: true,
        },
      ],
    });

    expect(plan.affectedTransactionIds).toEqual(["A"]);
    expect(plan.invalidGraph).toBe(false);
  });

  it.each([
    ["active", true],
    ["superseded", false],
  ] as const)(
    "취소 lineage의 %s 불완전 legacy 병합은 invalidGraph=%s로 판정한다",
    (lifecycleState, expectedInvalidGraph) => {
      const plan = planCaptureLineageCancellation({
        captureLineageId: "lineage-a",
        transactions: [
          {
            transactionId: "A",
            lifecycleState: "active",
            captureLineageIds: ["lineage-a"],
            parentTransactionIds: [],
            mergeLeafIds: [],
          },
          {
            transactionId: "legacy-relevant",
            lifecycleState,
            captureLineageIds: ["lineage-a"],
            parentTransactionIds: [],
            mergeLeafIds: [],
            legacyMergeSnapshotPresent: true,
          },
        ],
      });

      expect([...plan.affectedTransactionIds].sort()).toEqual([
        "A",
        "legacy-relevant",
      ]);
      expect(plan.invalidGraph).toBe(expectedInvalidGraph);
    },
  );
});

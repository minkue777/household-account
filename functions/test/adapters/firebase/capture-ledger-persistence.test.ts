import type * as firestore from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";

import { FirebaseCaptureLedgerPersistence } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence";
import type {
  CaptureApprovalPersistenceCommand,
  CaptureCancellationPersistenceCommand,
} from "../../../src/contexts/payment-capture/android-payment-ingestion/application/ports/out/captureLedgerPersistencePort";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

function approval(
  overrides: Partial<CaptureApprovalPersistenceCommand> = {},
): CaptureApprovalPersistenceCommand {
  return {
    householdId: "house-1",
    downstreamKey: "approval-1",
    branch: {
      observationId: "observation-approval-1",
      originChannel: "android-notification",
      creatorMemberId: "member-1",
      sourceType: "kb-card",
      parser: { parserId: "kb-card-parser", parserVersion: "2.0.0" },
      rawPayloadHash:
        "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      occurredAt: "2026-07-21T10:05:00+09:00",
      accountingDate: "2026-07-21",
      amountInWon: 12_000,
      originalMerchant: "가맹점 A",
      merchant: "가맹점 A",
      categoryId: "etc",
      memo: "",
      cardEvidence: { companyLabel: "국민", maskedToken: "1234" },
      canonicalCardId: "card-1",
    },
    ...overrides,
  };
}

function cancellation(): CaptureCancellationPersistenceCommand {
  return {
    householdId: "house-1",
    downstreamKey: "cancellation-1",
    branch: {
      observationId: "observation-cancellation-1",
      creatorMemberId: "member-1",
      sourceType: "kb-card",
      parser: { parserId: "kb-card-parser", parserVersion: "2.0.0" },
      rawPayloadHash:
        "sha256:2222222222222222222222222222222222222222222222222222222222222222",
      observedAt: "2026-07-22T09:00:00+09:00",
      cancellationDate: "2026-07-22",
      amountInWon: 12_000,
      merchant: "가맹점 A",
      cardEvidence: { companyLabel: "국민", maskedToken: "1234" },
      canonicalCardId: "card-1",
    },
  };
}

function lineageApproval(
  label: "A" | "B" | "C",
  amountInWon: number,
  minute: string,
): CaptureApprovalPersistenceCommand {
  const base = approval();
  return {
    ...base,
    downstreamKey: `approval-${label}`,
    branch: {
      ...base.branch,
      observationId: `observation-approval-${label}`,
      occurredAt: `2026-07-21T10:${minute}:00+09:00`,
      amountInWon,
      originalMerchant: `merchant-${label}`,
      merchant: `merchant-${label}`,
      categoryId: `category-${label}`,
      memo: `memo-${label}`,
      canonicalCardId: `card-${label}`,
    },
  };
}

function lineageCancellation(
  command: CaptureApprovalPersistenceCommand,
  label: string,
): CaptureCancellationPersistenceCommand {
  const base = cancellation();
  return {
    ...base,
    downstreamKey: `cancellation-${label}`,
    branch: {
      ...base.branch,
      observationId: `observation-cancellation-${label}`,
      amountInWon: command.branch.amountInWon,
      merchant: command.branch.merchant,
      cardEvidence: command.branch.cardEvidence,
      canonicalCardId: command.branch.canonicalCardId,
    },
  };
}

async function mergedCaptureFixture() {
  const memory = new InMemoryFirestore();
  const persistence = new FirebaseCaptureLedgerPersistence(
    memory as unknown as firestore.Firestore,
  );
  const commands = {
    A: lineageApproval("A", 10_000, "01"),
    B: lineageApproval("B", 20_000, "02"),
    C: lineageApproval("C", 30_000, "03"),
  };
  const recordedA = await persistence.recordApproval(commands.A);
  const recordedB = await persistence.recordApproval(commands.B);
  const recordedC = await persistence.recordApproval(commands.C);
  if (
    recordedA.kind !== "recorded" ||
    recordedB.kind !== "recorded" ||
    recordedC.kind !== "recorded"
  ) {
    throw new Error("CAPTURE_FIXTURE_RECORDING_FAILED");
  }
  const records = { A: recordedA, B: recordedB, C: recordedC };
  const originals = new Map<string, Record<string, unknown>>();
  for (const record of Object.values(records)) {
    const path = `households/house-1/ledgerTransactions/${record.transactionId}`;
    const stored = memory.document(path);
    if (stored === undefined) throw new Error("CAPTURE_FIXTURE_LEAF_MISSING");
    originals.set(record.transactionId, stored);
    memory.seed(path, {
      ...stored,
      lifecycleState: "superseded",
      aggregateVersion: 2,
    });
  }

  const mergedABId = "merged-AB";
  const mergedABCId = "merged-ABC";
  const target = originals.get(recordedA.transactionId);
  if (target === undefined) throw new Error("CAPTURE_FIXTURE_TARGET_MISSING");
  const mergedAB = {
    ...target,
    lifecycleState: "superseded",
    amountInWon: 30_000,
    amount: 30_000,
    aggregateVersion: 2,
    captureLineageId: recordedA.captureLineageId,
    mergeLeafIds: [recordedA.transactionId, recordedB.transactionId],
  };
  const mergedABC = {
    ...target,
    lifecycleState: "active",
    amountInWon: 60_000,
    amount: 60_000,
    aggregateVersion: 1,
    captureLineageId: recordedA.captureLineageId,
    mergeLeafIds: [
      recordedA.transactionId,
      recordedB.transactionId,
      recordedC.transactionId,
    ],
    intermediateMergeHistoryIds: [mergedABId],
  };
  memory.seed(
    `households/house-1/ledgerTransactions/${mergedABId}`,
    mergedAB,
  );
  memory.seed(
    `households/house-1/ledgerTransactions/${mergedABCId}`,
    mergedABC,
  );

  return {
    memory,
    persistence,
    commands,
    records,
    originals,
    mergedABId,
    mergedABCId,
  };
}

describe("Firebase Capture → Ledger transaction adapter", () => {
  it("승인·dedup claim·immutable evidence·canonical·Outbox·receipt를 한 번만 commit한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = new FirebaseCaptureLedgerPersistence(
      memory as unknown as firestore.Firestore,
    );

    const first = await persistence.recordApproval(approval());
    const replay = await persistence.recordApproval(approval());

    expect(first).toEqual(replay);
    expect(first).toMatchObject({
      kind: "recorded",
      editable: true,
      aggregateVersion: 1,
      quickEditSnapshot: {
        amountInWon: 12_000,
        accountingDate: "2026-07-21",
        localTime: "10:05",
        categoryId: "etc",
        memo: "",
        aggregateVersion: 1,
      },
    });
    if (first.kind !== "recorded") return;
    expect(
      memory.document(
        `households/house-1/ledgerTransactions/${first.transactionId}`,
      ),
    ).toMatchObject({
      householdId: "house-1",
      creatorMemberId: "member-1",
      createdBy: "member-1",
      captureLineageId: first.captureLineageId,
      suppressAutomaticNotification: true,
      notificationPolicy: "android-quick-edit-only",
      cardDisplay: "국민(1234)",
      aggregateVersion: 1,
    });
    expect(memory.document(`expenses/${first.transactionId}`)).toBeUndefined();
    expect(memory.paths("households/house-1/captureRecords/")).toHaveLength(1);
    expect(memory.paths("households/house-1/ledgerDedupKeys/")).toHaveLength(1);
    expect(memory.paths("outboxEvents/")).toHaveLength(1);
    expect(
      memory.paths("commandReceipts/payment-capture-ledger/receipts/"),
    ).toHaveLength(1);
  });

  it("같은 승인 fingerprint의 다른 branch key는 Duplicate이고 같은 key의 다른 payload는 mismatch다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = new FirebaseCaptureLedgerPersistence(
      memory as unknown as firestore.Firestore,
    );
    const created = await persistence.recordApproval(approval());
    if (created.kind !== "recorded") throw new Error("승인 생성이 필요합니다.");

    const duplicate = await persistence.recordApproval(
      approval({ downstreamKey: "approval-2" }),
    );
    expect(duplicate).toEqual({
      kind: "duplicate",
      existingTransactionId: created.transactionId,
      editable: true,
      followUp: { kind: "notRequested" },
    });

    const mismatch = await persistence.recordApproval({
      ...approval(),
      branch: { ...approval().branch, amountInWon: 12_001 },
    });
    expect(mismatch).toEqual({
      kind: "rejected",
      code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
    });
    expect(memory.paths("households/house-1/ledgerTransactions/")).toHaveLength(1);
    expect(memory.paths("outboxEvents/")).toHaveLength(1);
  });

  it("규칙과 카드 설정으로 파생된 값이 바뀌어도 같은 원문은 최초 승인·중복 receipt를 그대로 재생한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = new FirebaseCaptureLedgerPersistence(memory as unknown as firestore.Firestore);
    const command = approval();
    const first = await persistence.recordApproval(command);
    const duplicateCommand = { ...command, downstreamKey: "approval-duplicate" };
    const duplicate = await persistence.recordApproval(duplicateCommand);
    const before = memory.paths("").map(path => [path, memory.document(path)]);
    for (const [input, expected] of [[command, first], [duplicateCommand, duplicate]] as const) {
      expect(await persistence.recordApproval({ ...input, branch: { ...input.branch,
        merchant: "규칙 변경 가맹점", categoryId: "new-category", memo: "규칙 변경 메모",
        canonicalCardId: "new-card-id", resolvedCardEvidence: { companyLabel: "국민", lastFour: "5678" },
      } })).toEqual(expected);
    }
    expect(memory.paths("").map(path => [path, memory.document(path)])).toEqual(before);
  });

  it("같은 receipt key라도 원문 hash·원 가맹점·생성자·원 카드 증거가 다르면 무변경으로 거절한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = new FirebaseCaptureLedgerPersistence(memory as unknown as firestore.Firestore);
    const command = approval();
    await persistence.recordApproval(command);
    const before = memory.paths("").map(path => [path, memory.document(path)]);
    for (const changed of [
      { rawPayloadHash: `sha256:${"9".repeat(64)}` },
      { originalMerchant: "다른 원문 가맹점" },
      { creatorMemberId: "different-member" },
      { cardEvidence: { companyLabel: "국민", maskedToken: "9999" } },
    ]) {
      expect(await persistence.recordApproval({ ...command, branch: { ...command.branch, ...changed } }))
        .toEqual({ kind: "rejected", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" });
    }
    expect(memory.paths("").map(path => [path, memory.document(path)])).toEqual(before);
  });

  it("서버 검증 원문 identity는 parser와 설정의 새 해석에도 최초 결과를 재생하되 다른 원문·배우는 거부한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = new FirebaseCaptureLedgerPersistence(memory as unknown as firestore.Firestore);
    const base = approval();
    const command = { ...base, branch: { ...base.branch, verifiedRawPayloadHash: base.branch.rawPayloadHash } };
    const first = await persistence.recordApproval(command);
    const before = memory.paths("").map(path => [path, memory.document(path)]);
    expect(await persistence.recordApproval({ ...command, branch: { ...command.branch,
      parser: { parserId: "new-parser", parserVersion: "3.0.0" }, amountInWon: 12_100,
      merchant: "새 규칙", originalMerchant: "새 parser 해석", categoryId: "new-category", memo: "새 메모",
    } })).toEqual(first);
    for (const changed of [{ verifiedRawPayloadHash: `sha256:${"9".repeat(64)}` }, { creatorMemberId: "other-member" }]) {
      expect(await persistence.recordApproval({ ...command, branch: { ...command.branch, ...changed } }))
        .toEqual({ kind: "rejected", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" });
    }
    expect(memory.paths("").map(path => [path, memory.document(path)])).toEqual(before);
  });

  it("취소 receipt도 규칙으로 바뀐 표시 가맹점·카드 ID와 무관하게 확정 결과를 재생한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = new FirebaseCaptureLedgerPersistence(memory as unknown as firestore.Firestore);
    await persistence.recordApproval(approval());
    const command = cancellation();
    const input = { ...command, branch: { ...command.branch, originalMerchant: command.branch.merchant } };
    const first = await persistence.cancel(input);
    expect(first.kind).toBe("cancelled");
    const before = memory.paths("").map(path => [path, memory.document(path)]);
    expect(await persistence.cancel({ ...input, branch: { ...input.branch,
      merchant: "새 규칙 표시값", canonicalCardId: "new-card-id",
    } })).toEqual(first);
    expect(memory.paths("").map(path => [path, memory.document(path)])).toEqual(before);
  });

  it("배포 전 전체 command hash로 저장한 승인·취소 receipt는 같은 입력을 계속 재생한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = new FirebaseCaptureLedgerPersistence(memory as unknown as firestore.Firestore);
    const recorded = await persistence.recordApproval(approval());
    const cancelled = await persistence.cancel(cancellation());
    // Archived SHA-256 fingerprints of the pre-change approval()/cancellation() fixture wire.
    // Constants intentionally do not call or reconstruct the new fingerprint implementation.
    for (const path of memory.paths("commandReceipts/payment-capture-ledger/receipts/")) {
      const receipt = memory.document(path)!;
      memory.seed(path, { ...receipt, payloadFingerprint: receipt.downstreamKey === "approval-1"
        ? "sha256:2be7355e8925adae7fccc23d16ec5c1e3fc7306dbf1790374b29e1ede45594b8"
        : "sha256:106ef7c357e18b6a5f52fb64186c0045dc86e77da8426bc0ee0a45ff025ed2e1" });
    }
    const before = memory.paths("").map(path => [path, memory.document(path)]);
    expect(await persistence.recordApproval(approval())).toEqual(recorded);
    expect(await persistence.cancel(cancellation())).toEqual(cancelled);
    expect(await persistence.recordApproval({ ...approval(), branch: { ...approval().branch,
      verifiedRawPayloadHash: approval().branch.rawPayloadHash } })).toEqual(recorded);
    expect(await persistence.cancel({ ...cancellation(), branch: { ...cancellation().branch,
      verifiedRawPayloadHash: cancellation().branch.rawPayloadHash } })).toEqual(cancelled);
    expect(await persistence.recordApproval({ ...approval(), branch: { ...approval().branch,
      rawPayloadHash: `sha256:${"9".repeat(64)}`, verifiedRawPayloadHash: `sha256:${"9".repeat(64)}` } }))
      .toEqual({ kind: "rejected", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" });
    expect(memory.paths("").map(path => [path, memory.document(path)])).toEqual(before);
  });

  it("원 알림의 마스킹 증거는 보존하고 거래 표시에는 확정된 등록 카드 네 자리를 사용한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = new FirebaseCaptureLedgerPersistence(
      memory as unknown as firestore.Firestore,
    );
    const command = approval({
      downstreamKey: "approval-masked-card",
      branch: {
        ...approval().branch,
        cardEvidence: { companyLabel: "농협", maskedToken: "2*4*" },
        resolvedCardEvidence: {
          companyLabel: "농협",
          lastFour: "2546",
        },
        canonicalCardId: "nh-card-1",
      },
    });

    const result = await persistence.recordApproval(command);
    if (result.kind !== "recorded") throw new Error("승인 생성이 필요합니다.");

    expect(
      memory.document(
        `households/house-1/ledgerTransactions/${result.transactionId}`,
      ),
    ).toMatchObject({
      cardDisplay: "농협(2546)",
      canonicalCardId: "nh-card-1",
    });
    expect(
      memory.document("households/house-1/captureRecords/capture-record-" +
        result.captureLineageId.replace("capture-lineage-", "")),
    ).toMatchObject({
      cardEvidence: {
        companyLabel: "농협",
        lastFour: "24",
        maskedToken: "2*4*",
      },
      canonicalCardId: "nh-card-1",
    });
  });

  it("등록 카드 번호를 확정할 수 없으면 네 자리 마스킹 모양을 줄이지 않고 표시한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = new FirebaseCaptureLedgerPersistence(
      memory as unknown as firestore.Firestore,
    );

    const result = await persistence.recordApproval(
      approval({
        downstreamKey: "approval-unresolved-mask",
        branch: {
          ...approval().branch,
          cardEvidence: { companyLabel: "농협", maskedToken: "2*6*" },
          canonicalCardId: undefined,
        },
      }),
    );
    if (result.kind !== "recorded") throw new Error("승인 생성이 필요합니다.");

    expect(memory.document(`households/house-1/ledgerTransactions/${result.transactionId}`)).toMatchObject({
      cardDisplay: "농협(2*6*)",
    });
  });

  it("30일 내 유일 승인 취소는 원본·파생을 모두 논리 삭제하고 claim을 tombstone으로 전환한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = new FirebaseCaptureLedgerPersistence(
      memory as unknown as firestore.Firestore,
    );
    const created = await persistence.recordApproval(approval());
    if (created.kind !== "recorded") throw new Error("승인 생성이 필요합니다.");
    const derived = {
      householdId: "house-1",
      transactionType: "expense",
      lifecycleState: "active",
      merchant: "분할 지출",
      amountInWon: 6_000,
      categoryId: "etc",
      aggregateVersion: 2,
      derivedFromTransactionId: created.transactionId,
      captureLineageId: created.captureLineageId,
    };
    memory.seed("households/house-1/ledgerTransactions/derived-1", derived);
    memory.seed("expenses/derived-1", derived);

    const result = await persistence.cancel(cancellation());
    const replay = await persistence.cancel(cancellation());

    expect(result).toEqual(replay);
    expect(result).toEqual({
      kind: "cancelled",
      transactionIds: [created.transactionId, "derived-1"].sort(),
    });
    expect(
      memory.document(
        `households/house-1/ledgerTransactions/${created.transactionId}`,
      ),
    ).toBeUndefined();
    expect(
      memory.document("households/house-1/ledgerTransactions/derived-1"),
    ).toBeUndefined();
    expect(memory.document(`expenses/${created.transactionId}`)).toBeUndefined();
    expect(memory.document("expenses/derived-1")).toEqual(derived);
    expect(memory.transactionReads().some(({ path }) => path.startsWith("expenses"))).toBe(false);
    const claimPath = memory.paths("households/house-1/ledgerDedupKeys/")[0];
    expect(memory.document(claimPath)).toMatchObject({
      state: "cancelled",
      captureLineageId: created.captureLineageId,
      cancellationReceiptId: expect.any(String),
    });
    expect(memory.paths("outboxEvents/")).toHaveLength(3);
  });

  it.each([
    {
      label: "A" as const,
      restoredLabels: ["B", "C"] as const,
      deletesMergedAB: true,
    },
    {
      label: "B" as const,
      restoredLabels: ["A", "C"] as const,
      deletesMergedAB: true,
    },
    {
      label: "C" as const,
      restoredLabels: ["A", "B"] as const,
      deletesMergedAB: false,
    },
  ])(
    "평탄 병합에서 $label lineage 취소는 영향 병합만 삭제하고 비취소 leaf의 전체 projection을 복원한다",
    async ({ label, restoredLabels, deletesMergedAB }) => {
      const fixture = await mergedCaptureFixture();
      const cancelled = fixture.records[label];
      const expectedDeleted = [cancelled.transactionId, fixture.mergedABCId];
      if (deletesMergedAB) expectedDeleted.push(fixture.mergedABId);

      const result = await fixture.persistence.cancel(
        lineageCancellation(fixture.commands[label], label),
      );

      expect(result).toEqual({
        kind: "cancelled",
        transactionIds: expectedDeleted.sort((left, right) =>
          left.localeCompare(right, "en"),
        ),
      });
      expect(fixture.memory.transactionReads()).not.toContainEqual({
        kind: "document", path: "operations/devicePrivacyPilot",
      });
      for (const transactionId of expectedDeleted) {
        expect(
          fixture.memory.document(
            `households/house-1/ledgerTransactions/${transactionId}`,
          ),
        ).toBeUndefined();
        expect(
          fixture.memory.document(`expenses/${transactionId}`),
        ).toBeUndefined();
      }

      for (const restoredLabel of restoredLabels) {
        const record = fixture.records[restoredLabel];
        const original = fixture.originals.get(record.transactionId);
        if (original === undefined) throw new Error("RESTORED_FIXTURE_MISSING");
        const expectedProjection = {
          householdId: "house-1",
          transactionType: "expense",
          lifecycleState: "active",
          merchant: original.merchant,
          amountInWon: original.amountInWon,
          amount: original.amount,
          categoryId: original.categoryId,
          category: original.category,
          memo: original.memo,
          accountingDate: original.accountingDate,
          date: original.date,
          localTime: original.localTime,
          time: original.time,
          cardType: original.cardType,
          cardDisplay: original.cardDisplay,
          captureLineageId: record.captureLineageId,
          source: original.source,
          originChannel: original.originChannel,
          creatorMemberId: original.creatorMemberId,
          aggregateVersion: 3,
        };
        expect(
          fixture.memory.document(
            `households/house-1/ledgerTransactions/${record.transactionId}`,
          ),
        ).toMatchObject({ ...expectedProjection, schemaVersion: 2 });
        expect(
          fixture.memory.document(`expenses/${record.transactionId}`),
        ).toBeUndefined();
      }

      if (!deletesMergedAB) {
        expect(
          fixture.memory.document(
            `households/house-1/ledgerTransactions/${fixture.mergedABId}`,
          ),
        ).toMatchObject({ lifecycleState: "superseded", aggregateVersion: 2 });
        expect(
          fixture.memory.document(`expenses/${fixture.mergedABId}`),
        ).toBeUndefined();
      }
    },
  );

  it.each([
    ["항목 분리", "derivedFromTransactionId", "house-1", {}, "active"],
    ["월별 분할", "splitOriginalId", "house-1", {}, "active"],
    ["대상이 다른 가구", "derivedFromTransactionId", "house-2", {}, "superseded"],
    ["미참여 가구", "derivedFromTransactionId", "house-1", { devicePilot: false }, "superseded"],
    ["평문 가구", "splitOriginalId", "house-1", { encryptionVersion: undefined }, "superseded"],
    ["비활성 가구", "splitOriginalId", "house-1", { lifecycleState: "deleted" }, "superseded"],
  ] as const)("병합 후 %s에서 B 취소와 재전송은 대상 가구에서만 A·C 원본을 복원한다",
    async (_name, parentField, pilotId, override, expectedState) => {
      const { memory, persistence, commands, records, mergedABCId } = await mergedCaptureFixture();
      const ledger = "households/house-1/ledgerTransactions/";
      memory.seed("operations/devicePrivacyPilot", { version: 1, householdId: pilotId });
      memory.seed("households/house-1", { encryptionVersion: 1, devicePilot: true, lifecycleState: "active", ...override });
      memory.seed(ledger + mergedABCId, {
        ...memory.document(ledger + mergedABCId), lifecycleState: "superseded", aggregateVersion: 2,
      });
      for (const part of ["part-1", "part-2"]) {
        memory.seed(ledger + part, {
          householdId: "house-1", lifecycleState: "active", aggregateVersion: 1,
          captureLineageId: records.A.captureLineageId, amountInWon: 30_000, [parentField]: mergedABCId,
        });
      }

      const cancellation = lineageCancellation(commands.B, "B");
      const result = await persistence.cancel(cancellation);
      expect(result.kind).toBe("cancelled");
      for (const id of [records.B.transactionId, mergedABCId, "part-1", "part-2"]) {
        expect(memory.document(ledger + id)).toBeUndefined();
      }
      for (const label of ["A", "C"] as const) {
        expect(memory.document(ledger + records[label].transactionId)).toMatchObject({
          lifecycleState: expectedState, amountInWon: commands[label].branch.amountInWon,
          aggregateVersion: expectedState === "active" ? 3 : 2,
        });
      }

      const beforeReplay = memory.documentsInCollection("households/house-1/ledgerTransactions");
      const eventCount = memory.paths("outboxEvents/").length;
      memory.clearTransactionReads();
      expect(await persistence.cancel(cancellation)).toEqual(result);
      expect(memory.transactionReads()).not.toContainEqual({ kind: "document", path: "operations/devicePrivacyPilot" });
      expect(await persistence.recordApproval({ ...commands.B, downstreamKey: "resubmitted-B" }))
        .toMatchObject({ kind: "duplicate", editable: false });
      expect(memory.documentsInCollection("households/house-1/ledgerTransactions")).toEqual(beforeReplay);
      expect(memory.paths("outboxEvents/")).toHaveLength(eventCount);
    },
  );

  it("영향 병합의 비취소 leaf snapshot이 없으면 취소 전체를 typed 무변경으로 거절한다", async () => {
    const fixture = await mergedCaptureFixture();
    const missing = fixture.records.B.transactionId;
    fixture.memory.remove(
      `households/house-1/ledgerTransactions/${missing}`,
    );
    fixture.memory.remove(`expenses/${missing}`);
    const outboxCount = fixture.memory.paths("outboxEvents/").length;
    const receiptCount = fixture.memory.paths(
      "commandReceipts/payment-capture-ledger/receipts/",
    ).length;

    const result = await fixture.persistence.cancel(
      lineageCancellation(fixture.commands.A, "missing-leaf"),
    );

    expect(result).toEqual({
      kind: "rejected",
      code: "RESTORATION_SNAPSHOT_INCOMPLETE",
    });
    expect(
      fixture.memory.document(
        `households/house-1/ledgerTransactions/${fixture.records.A.transactionId}`,
      ),
    ).toMatchObject({ lifecycleState: "superseded", aggregateVersion: 2 });
    expect(
      fixture.memory.document(
        `households/house-1/ledgerTransactions/${fixture.mergedABId}`,
      ),
    ).toMatchObject({ lifecycleState: "superseded", aggregateVersion: 2 });
    expect(
      fixture.memory.document(
        `households/house-1/ledgerTransactions/${fixture.mergedABCId}`,
      ),
    ).toMatchObject({ lifecycleState: "active", aggregateVersion: 1 });
    expect(fixture.memory.paths("outboxEvents/")).toHaveLength(outboxCount);
    expect(
      fixture.memory.paths("commandReceipts/payment-capture-ledger/receipts/"),
    ).toHaveLength(receiptCount);
    const targetClaim = fixture.memory
      .paths("households/house-1/ledgerDedupKeys/")
      .map((path) => fixture.memory.document(path))
      .find(
        (claim) =>
          claim?.captureLineageId === fixture.records.A.captureLineageId,
      );
    expect(targetClaim).toMatchObject({ state: "active" });
  });

  it("원거래가 없는 취소는 NotFound receipt만 남기고 dedup tombstone을 만들지 않는다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = new FirebaseCaptureLedgerPersistence(
      memory as unknown as firestore.Firestore,
    );

    expect(await persistence.cancel(cancellation())).toEqual({
      kind: "notFound",
      resource: "cancellationTarget",
    });
    expect(memory.paths("households/house-1/ledgerDedupKeys/")).toEqual([]);
    expect(memory.paths("households/house-1/captureRecords/")).toEqual([]);
    expect(
      memory.paths("commandReceipts/payment-capture-ledger/receipts/"),
    ).toHaveLength(1);
  });
});

import type * as firestore from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";

import { FirebaseCaptureLedgerPersistence } from "../../../src/adapters/firebase/payment-capture/firebaseCaptureLedgerPersistence";
import type {
  CaptureApprovalPersistenceCommand,
  CaptureCancellationPersistenceCommand,
} from "../../../src/contexts/payment-capture/android-payment-ingestion/application/ports/out/captureLedgerPersistencePort";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

function approval(
  label = "A",
  amountInWon = 12_000,
): CaptureApprovalPersistenceCommand {
  return {
    householdId: "house-1",
    downstreamKey: `approval-${label}`,
    branch: {
      observationId: `observation-approval-${label}`,
      originChannel: "android-notification",
      creatorMemberId: "member-1",
      sourceType: "kb-card",
      parser: { parserId: "kb-card-parser", parserVersion: "2.0.0" },
      rawPayloadHash: `sha256:${label.toLowerCase().repeat(64).slice(0, 64)}`,
      occurredAt: `2026-07-21T10:${label === "A" ? "01" : "02"}:00+09:00`,
      accountingDate: "2026-07-21",
      amountInWon,
      originalMerchant: `merchant-${label}`,
      merchant: `merchant-${label}`,
      categoryId: "etc",
      memo: "",
      cardEvidence: { companyLabel: "KB", maskedToken: "1234" },
      canonicalCardId: `card-${label}`,
    },
  };
}

function cancellationFor(
  approved: CaptureApprovalPersistenceCommand,
  key: string,
): CaptureCancellationPersistenceCommand {
  return {
    householdId: approved.householdId,
    downstreamKey: `cancellation-${key}`,
    branch: {
      observationId: `observation-cancellation-${key}`,
      creatorMemberId: approved.branch.creatorMemberId,
      sourceType: approved.branch.sourceType,
      parser: approved.branch.parser,
      rawPayloadHash: `sha256:${"c".repeat(64)}`,
      observedAt: "2026-07-22T09:00:00+09:00",
      cancellationDate: "2026-07-22",
      amountInWon: approved.branch.amountInWon,
      merchant: approved.branch.merchant,
      cardEvidence: approved.branch.cardEvidence,
      canonicalCardId: approved.branch.canonicalCardId,
    },
  };
}

function subject(memory: InMemoryFirestore) {
  return new FirebaseCaptureLedgerPersistence(
    memory as unknown as firestore.Firestore,
  );
}

describe("Firebase capture cancellation safety", () => {
  it.each([
    ["3*2*", "**32", undefined, "notFound"],
    ["3*2*", "3x2X", undefined, "cancelled"],
    ["3*2*", "****", undefined, "notFound"],
    ["3*2*", "3*2*", "32", "notFound"],
    ["3124", "3124", "3124", "cancelled"],
  ] as const)("[CAN-003] 등록 카드 ID가 없으면 번호 위치를 보존해 대조한다 (%s → %s, 구형 lastFour %s)",
    async (approvedToken, cancelledToken, legacyLastFour, expected) => {
      const memory = new InMemoryFirestore();
      const persistence = subject(memory);
      const base = approval("A", 6_300);
      const approved = { ...base, branch: {
        ...base.branch, canonicalCardId: undefined, sourceType: "hana-card",
        parser: { parserId: "hana-card-parser", parserVersion: "1.0.0" },
        cardEvidence: { companyLabel: "하나", maskedToken: approvedToken },
      } };
      const recorded = await persistence.recordApproval(approved);
      if (recorded.kind !== "recorded") throw new Error("승인 누락");
      const captures = "households/house-1/captureRecords";
      const ledger = "households/house-1/ledgerTransactions";
      if (legacyLastFour !== undefined) {
        const record = memory.documentsInCollection(captures)[0];
        const cardEvidence = { companyLabel: "하나", lastFour: legacyLastFour };
        memory.seed(record.path, { ...record.value, cardEvidence });
      }
      const before = memory.documentsInCollection(ledger);
      const cancellation = cancellationFor(approved, "position");
      const result = await persistence.cancel({ ...cancellation, branch: {
        ...cancellation.branch, cardEvidence: { companyLabel: "하나", maskedToken: cancelledToken },
      } });
      if (expected === "cancelled") {
        expect(result).toEqual({ kind: "cancelled", transactionIds: [recorded.transactionId] });
        expect(memory.documentsInCollection(ledger)).toEqual([]);
      } else {
        expect(result).toEqual({ kind: "notFound", resource: "cancellationTarget" });
        expect(memory.documentsInCollection(ledger)).toEqual(before);
      }
    });

  it.each([
    ["기존 원화", false], ["캐시백", false], ["엔화", false],
    ["기존 원화", true], ["캐시백", true], ["엔화", true],
  ] as const)("[CAN-003] %s 취소는 30일 이내 승인 중 원금이 맞는 증빙만 읽는다 (암호화 %s)", async (type, encrypted) => {
    const memory = new InMemoryFirestore();
    if (encrypted) memory.seed("households/house-1", { encryptionVersion: 1 });
    const persistence = subject(memory);
    const base = approval("A", 9_500);
    const foreign = { currency: "JPY", amount: 1_000, rateDate: "2026-07-21", rateInWon: 9.5, provider: "frankfurter-ecb" } as const;
    const approved = { ...base, branch: {
      ...base.branch,
      ...(type === "캐시백" ? { approvalAmountInWon: 10_000 } : {}),
      ...(type === "엔화" ? { foreignPayment: foreign } : {}),
    } };
    const recorded = await persistence.recordApproval(approved);
    if (recorded.kind !== "recorded") throw new Error("승인 누락");
    const path = "households/house-1/captureRecords";
    const { path: approvalPath, value: original } = memory.documentsInCollection(path)[0];
    memory.seed(path + "/expired", { ...original, approvalDate: "2026-07-20", captureLineageId: "expired" });
    memory.seed(path + "/later", { ...original, approvalDate: "2026-08-21", captureLineageId: "later" });
    for (let i = 1; i <= 40; i++) {
      memory.seed(path + "/other-" + i, { ...original, amountInWon: i, approvalAmountInWon: i,
        foreignPayment: { ...foreign, amount: i }, captureLineageId: "other-" + i });
    }
    const reads: string[] = [];
    const run = memory.runTransaction.bind(memory);
    memory.runTransaction = operation => run(async tx => {
      const get = tx.get.bind(tx);
      tx.get = async target => {
        const result = await get(target);
        if ("docs" in result && "collectionPath" in target && target.collectionPath === path) {
          if (encrypted) {
            expect(result.docs.every(doc => doc.get("merchant") === undefined && doc.get("cardEvidence") === undefined)).toBe(true);
          }
          reads.push(...result.docs.map(doc => doc.ref.path));
        }
        return result;
      };
      return operation(tx);
    });
    const cancellation = cancellationFor(approved, "boundary");
    memory.clearTransactionReads();
    const result = await persistence.cancel({ ...cancellation, branch: {
      ...cancellation.branch, cancellationDate: "2026-08-20", observedAt: "2026-08-20T09:00:00+09:00",
      amountInWon: type === "캐시백" ? 10_000 : type === "엔화" ? 9_000 : 9_500,
      ...(type === "엔화" ? { foreignPayment: { ...foreign, rateInWon: 9, rateDate: "2026-08-20" } } : {}),
    } });
    expect(result).toEqual({ kind: "cancelled", transactionIds: [recorded.transactionId] });
    if (encrypted) {
      expect(reads).toHaveLength(41);
      const evidence = memory.transactionReads().filter(read => read.kind === "document" && read.path.startsWith(path + "/"));
      expect(evidence.map(read => read.path)).toEqual([approvalPath]);
    } else {
      expect(reads).toHaveLength(1);
    }
  });

  it.each([[0, false], [500, false], [0, true], [500, true]] as const)("[T-CAN-LINEAGE-001][CAN-003] 같은 카드·매장·승인금액의 두 건은 모두 보존한다 (캐시백 %i원, 암호화 %s)", async (cashback, encrypted) => {
    const memory = new InMemoryFirestore();
    if (encrypted) memory.seed("households/house-1", { encryptionVersion: 1 });
    const persistence = subject(memory);
    const first = approval("A");
    const second = approval("B");
    const earlier = await persistence.recordApproval({
      ...second,
      branch: {
        ...second.branch,
        ...(cashback ? { amountInWon: second.branch.amountInWon - cashback, approvalAmountInWon: second.branch.amountInWon } : {}),
        canonicalCardId: first.branch.canonicalCardId,
        merchant: first.branch.merchant,
        originalMerchant: first.branch.originalMerchant,
        accountingDate: "2026-07-16",
        occurredAt: "2026-07-16T10:01:00+09:00",
      },
    });
    const later = await persistence.recordApproval(first);
    if (earlier.kind !== "recorded" || later.kind !== "recorded") throw new Error("승인 두 건이 필요합니다.");
    const ledger = "households/house-1/ledgerTransactions";
    const before = memory.documentsInCollection(ledger);
    expect(before).toHaveLength(2);
    const cancellation = cancellationFor(first, "ambiguous");
    const result = await persistence.cancel(cancellation);
    if (result.kind !== "needsConfirmation") throw new Error(`두 건의 취소 후보를 확인해야 합니다. 결과 ${result.kind}`);
    expect(result.captureLineageIds).toHaveLength(2);
    expect(result.captureLineageIds).toEqual(expect.arrayContaining([earlier.captureLineageId, later.captureLineageId]));
    expect(await persistence.cancel(cancellation)).toEqual(result);
    expect(memory.documentsInCollection(ledger)).toEqual(before);
  });

  it("[T-CAN-004][CAN-001] 가구 간 승인·취소 키와 증거가 같아도 한 가구의 취소가 다른 가구에 영향을 주지 않는다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const first = approval();
    const second = { ...first, householdId: "house-2" };
    expect(await persistence.recordApproval(first)).toMatchObject({ kind: "recorded" });
    expect(await persistence.recordApproval(second)).toMatchObject({ kind: "recorded" });
    const otherLedger = "households/house-2/ledgerTransactions";
    const before = memory.documentsInCollection(otherLedger);
    expect(before).toHaveLength(1);
    expect(await persistence.cancel(cancellationFor(first, "same"))).toMatchObject({ kind: "cancelled" });
    expect(memory.documentsInCollection("households/house-1/ledgerTransactions")).toEqual([]);
    expect(memory.documentsInCollection(otherLedger)).toEqual(before);
    expect(await persistence.cancel(cancellationFor(second, "same"))).toMatchObject({ kind: "cancelled" });
    expect(memory.documentsInCollection(otherLedger)).toEqual([]);
  });

  it("[T-CAN-002][CAN-003] 승인보다 먼저 온 취소를 재전송해도 뒤늦게 도착한 승인을 삭제하지 않는다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const payment = approval();
    const early = cancellationFor(payment, "early");
    const missing = { kind: "notFound", resource: "cancellationTarget" };
    expect(await persistence.cancel(early)).toEqual(missing);
    expect(await persistence.recordApproval(payment)).toMatchObject({ kind: "recorded" });
    expect(await persistence.cancel(early)).toEqual(missing);
    expect(memory.documentsInCollection("households/house-1/ledgerTransactions")).toHaveLength(1);
    expect(await persistence.cancel(cancellationFor(payment, "new"))).toMatchObject({ kind: "cancelled" });
    expect(memory.documentsInCollection("households/house-1/ledgerTransactions")).toEqual([]);
  });

  it.each([
    { date: "2026-06-21", kind: "cancelled" },
    { date: "2026-06-20", kind: "notFound" },
    { date: "2026-07-21", kind: "cancelled" },
    { date: "2026-07-22", kind: "notFound" },
  ])("[CAN-002] 실제 조회와 취소 판정은 30일 범위 양 끝을 포함한다: $date → $kind", async ({ date, kind }) => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const source = approval();
    const command = { ...source, branch: { ...source.branch, accountingDate: date, occurredAt: `${date}T10:01:00+09:00` } };
    expect((await persistence.recordApproval(command)).kind).toBe("recorded");
    const cancellation = cancellationFor(command, date);
    const result = await persistence.cancel({ ...cancellation, branch: { ...cancellation.branch, cancellationDate: "2026-07-21", observedAt: "2026-07-21T12:00:00+09:00" } });
    expect(result.kind).toBe(kind);
    expect(memory.documentsInCollection("households/house-1/ledgerTransactions").map(({ value }) => value.lifecycleState)).toEqual(kind === "cancelled" ? [] : ["active"]);
  });

  it.each([10_000, 10_001, 10_002])("[T-CAN-006][CAN-006] 원승인 증거 없는 구형 5,000원×2 그룹은 %s원 취소가 와도 추정 삭제하지 않는다", async (amount) => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const command = approval("A", amount);
    for (const index of [1, 2]) {
      const old = { householdId: "house-1", date: index === 1 ? "2026-07-21" : "2026-08-21", time: "10:01", amount: 5_000, merchant: `merchant-A (${index}/2)`, cardLastFour: "KB(1234)", splitGroupId: "legacy-group", splitIndex: index, splitTotal: 2 };
      memory.seed(`expenses/legacy-part-${index}`, old);
      // 기존 migration은 원승인 증거 없이 식별용 legacy ID만 채울 수 있습니다.
      memory.seed(`households/house-1/ledgerTransactions/legacy-part-${index}`, { ...old, amountInWon: 5_000, captureLineageId: `legacy:legacy-part-${index}` });
    }
    const legacyBefore = memory.documentsInCollection("expenses");
    const canonicalBefore = memory.documentsInCollection("households/house-1/ledgerTransactions");
    const cancellation = cancellationFor(command, "legacy-split");
    const result = await persistence.cancel(cancellation);
    expect(result).toEqual({ kind: "notFound", resource: "cancellationTarget" });
    expect(await persistence.cancel(cancellation)).toEqual(result);
    expect(memory.documentsInCollection("expenses")).toEqual(legacyBefore);
    expect(memory.documentsInCollection("households/house-1/ledgerTransactions")).toEqual(canonicalBefore);
    expect(memory.paths("households/house-1/captureRecords/")).toEqual([]);
    expect(memory.paths("households/house-1/ledgerDedupKeys/")).toEqual([]);
    expect(memory.paths("outboxEvents/")).toEqual([]);
    expect(memory.paths("commandReceipts/payment-capture-ledger/receipts/")).toHaveLength(1);
  });

  it("[CAN-003][ING-008] 총액 필드가 없던 승인 receipt도 배포 후 재생하며 과거 캐시백 총액을 추정하지 않는다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const oldCommand = approval("A", 9_500);
    const first = await persistence.recordApproval(oldCommand);
    const newCommand = { ...oldCommand, branch: { ...oldCommand.branch, approvalAmountInWon: 10_000 } };
    const recordsBefore = memory.documentsInCollection("households/house-1/captureRecords");
    expect(first.kind).toBe("recorded");
    expect(await persistence.recordApproval(newCommand)).toEqual(first);
    expect(memory.documentsInCollection("households/house-1/captureRecords")).toEqual(recordsBefore);
    const cancellation = cancellationFor(oldCommand, "old-cashback");
    expect(await persistence.cancel({ ...cancellation, branch: { ...cancellation.branch, amountInWon: 10_000 } })).toEqual({ kind: "notFound", resource: "cancellationTarget" });
    expect(memory.documentsInCollection("households/house-1/ledgerTransactions")).toHaveLength(1);
  });

  it.each([null, "10000", 9_000])("[CAN-003] 잘못된 승인 총액 %s를 순액으로 대체해 취소하지 않는다", async (invalidAmount) => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const command = approval("A", 9_500);
    await persistence.recordApproval(command);
    const record = memory.documentsInCollection("households/house-1/captureRecords")[0];
    memory.seed(record.path, { ...record.value, approvalAmountInWon: invalidAmount });
    expect(await persistence.cancel(cancellationFor(command, "invalid-gross"))).toEqual({ kind: "notFound", resource: "cancellationTarget" });
    expect(memory.documentsInCollection("households/house-1/ledgerTransactions")).toHaveLength(1);
  });

  it("[CAN-001][CAN-002] 표시 가맹점 변경과 관계없이 원 증거로 취소하며 최소 tombstone만 남기고 replay는 원장 query를 하지 않는다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const initialApproval = approval();
    const approved = { ...initialApproval, branch: { ...initialApproval.branch, merchant: "old mapping" } };
    const created = await persistence.recordApproval(approved);
    if (created.kind !== "recorded") throw new Error("APPROVAL_REQUIRED");
    const initialCancellation = cancellationFor(approved, "mapped");
    const cancellation = { ...initialCancellation, branch: { ...initialCancellation.branch, merchant: "new mapping", originalMerchant: approved.branch.originalMerchant } };
    const result = await persistence.cancel(cancellation);
    expect(result.kind).toBe("cancelled");
    for (const { value } of memory.documentsInCollection("households/house-1/captureRecords")) {
      for (const field of ["amountInWon", "originalMerchant", "merchant", "cardEvidence", "rawPayloadHash", "parser", "creatorMemberId"]) expect(value).not.toHaveProperty(field);
    }
    memory.clearTransactionReads();
    expect(await persistence.cancel(cancellation)).toEqual(result);
    expect(memory.transactionReads().filter((read) => read.kind === "query")).toEqual([]);
  });
  it("capture record의 원거래가 유실되면 notFound receipt만 기록한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const command = approval();
    const created = await persistence.recordApproval(command);
    if (created.kind !== "recorded") throw new Error("APPROVAL_REQUIRED");
    memory.remove(
      `households/house-1/ledgerTransactions/${created.transactionId}`,
    );
    memory.remove(`expenses/${created.transactionId}`);
    const claimPath = memory.paths("households/house-1/ledgerDedupKeys/")[0];
    const capturePath = memory.paths("households/house-1/captureRecords/")[0];
    const claimBefore = memory.document(claimPath);
    const captureBefore = memory.document(capturePath);
    const outboxBefore = memory.paths("outboxEvents/");
    const receiptCountBefore = memory.paths(
      "commandReceipts/payment-capture-ledger/receipts/",
    ).length;

    const result = await persistence.cancel(cancellationFor(command, "missing"));

    expect(result).toEqual({
      kind: "notFound",
      resource: "cancellationTarget",
    });
    expect(memory.document(claimPath)).toEqual(claimBefore);
    expect(memory.document(capturePath)).toEqual(captureBefore);
    expect(memory.paths("outboxEvents/")).toEqual(outboxBefore);
    expect(
      memory.paths("commandReceipts/payment-capture-ledger/receipts/"),
    ).toHaveLength(receiptCountBefore + 1);
  });

  it("원거래가 선택된 capture lineage를 포함하지 않으면 notFound로 끝낸다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const command = approval();
    const created = await persistence.recordApproval(command);
    if (created.kind !== "recorded") throw new Error("APPROVAL_REQUIRED");
    for (const path of [
      `households/house-1/ledgerTransactions/${created.transactionId}`,
    ]) {
      const stored = memory.document(path);
      if (stored === undefined) throw new Error("TRANSACTION_REQUIRED");
      memory.seed(path, { ...stored, captureLineageId: "other-lineage" });
    }
    const outboxCount = memory.paths("outboxEvents/").length;

    const result = await persistence.cancel(
      cancellationFor(command, "wrong-lineage"),
    );

    expect(result).toEqual({
      kind: "notFound",
      resource: "cancellationTarget",
    });
    expect(memory.paths("outboxEvents/")).toHaveLength(outboxCount);
    const claim = memory.document(
      memory.paths("households/house-1/ledgerDedupKeys/")[0],
    );
    expect(claim).toMatchObject({ state: "active" });
  });

  it("legacy sourceFingerprint만 남은 원거래도 같은 lineage로 취소한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const command = approval();
    const created = await persistence.recordApproval(command);
    if (created.kind !== "recorded") throw new Error("APPROVAL_REQUIRED");
    for (const path of [
      `households/house-1/ledgerTransactions/${created.transactionId}`,
    ]) {
      const stored = memory.document(path);
      if (stored === undefined) throw new Error("TRANSACTION_REQUIRED");
      delete stored.captureLineageId;
      memory.seed(path, {
        ...stored,
        sourceFingerprint: created.captureLineageId,
      });
    }

    const result = await persistence.cancel(
      cancellationFor(command, "source-fingerprint"),
    );

    expect(result).toEqual({
      kind: "cancelled",
      transactionIds: [created.transactionId],
    });
  });

  it("[T-CAN-003][CAN-004] 무관한 active legacy merge는 승인 취소를 막지 않고 그대로 보존한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const command = approval();
    const created = await persistence.recordApproval(command);
    if (created.kind !== "recorded") throw new Error("APPROVAL_REQUIRED");
    const unrelatedId = "unrelated-incomplete-legacy-merge";
    const unrelatedMerge = {
      householdId: "house-1",
      lifecycleState: "active",
      aggregateVersion: 1,
      mergedFrom: [{ merchant: "legacy leaf", amount: 1_000 }],
    };
    memory.seed(
      `households/house-1/ledgerTransactions/${unrelatedId}`,
      unrelatedMerge,
    );
    memory.seed(`expenses/${unrelatedId}`, unrelatedMerge);

    const result = await persistence.cancel(
      cancellationFor(command, "unrelated-incomplete-legacy-merge"),
    );

    expect(result).toEqual({
      kind: "cancelled",
      transactionIds: [created.transactionId],
    });
    expect(
      memory.document(
        `households/house-1/ledgerTransactions/${unrelatedId}`,
      ),
    ).toEqual(unrelatedMerge);
    expect(memory.document(`expenses/${unrelatedId}`)).toEqual(unrelatedMerge);
  });

  it("대상 lineage에 연결된 active 병합의 복원 ID가 없으면 취소 전체를 막는다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const command = approval();
    const created = await persistence.recordApproval(command);
    if (created.kind !== "recorded") throw new Error("APPROVAL_REQUIRED");
    memory.seed("households/house-1/ledgerTransactions/incomplete-merge", {
      householdId: "house-1",
      lifecycleState: "active",
      captureLineageId: created.captureLineageId,
      mergedFrom: [{ merchant: "legacy leaf", amount: 1_000 }],
      mergeLeafIds: [],
    });
    const outboxCount = memory.paths("outboxEvents/").length;
    const receiptCount = memory.paths(
      "commandReceipts/payment-capture-ledger/receipts/",
    ).length;

    const result = await persistence.cancel(
      cancellationFor(command, "incomplete-merge"),
    );

    expect(result).toEqual({
      kind: "rejected",
      code: "RESTORATION_SNAPSHOT_INCOMPLETE",
    });
    expect(memory.paths("outboxEvents/")).toHaveLength(outboxCount);
    expect(
      memory.paths("commandReceipts/payment-capture-ledger/receipts/"),
    ).toHaveLength(receiptCount);
    expect(
      memory.document(
        `households/house-1/ledgerTransactions/${created.transactionId}`,
      ),
    ).toMatchObject({ lifecycleState: "active" });
  });

  it("[CAN-007] 32개 파생 거래의 경계를 넘어 연결된 항목을 한 번씩 취소하고 무관한 거래는 보존한다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const command = approval();
    const created = await persistence.recordApproval(command);
    if (created.kind !== "recorded") throw new Error("APPROVAL_REQUIRED");
    const base = "households/house-1/ledgerTransactions";
    const child = { householdId: "house-1", lifecycleState: "active", aggregateVersion: 1 };
    const ids = Array.from({ length: 32 }, (_, i) => `split-${String(i).padStart(2, "0")}`);
    for (const id of ids) {
      memory.seed(`${base}/${id}`, { ...child, derivedFromTransactionId: created.transactionId });
    }
    memory.seed(`${base}/last`, { ...child, splitOriginalId: "split-31" });
    memory.seed(`${base}/other`, { ...child, splitOriginalId: "unrelated" });
    memory.clearTransactionReads();
    const result = await persistence.cancel(cancellationFor(command, "wide-split"));
    expect(result).toEqual({
      kind: "cancelled",
      transactionIds: [created.transactionId, ...ids, "last"].sort((a, b) => a.localeCompare(b, "en")),
    });
    expect(memory.document(`${base}/other`)).toEqual({ ...child, splitOriginalId: "unrelated" });
    // 최초 연결, 원본, 파생 2묶음, 마지막 항목 각각 4개 필드를 조회합니다.
    expect(memory.transactionReads().filter(r => r.kind === "query" && r.path === base)).toHaveLength(20);
  });

  it("유효한 canonical 병합은 stale legacy projection 누락으로 차단하지 않는다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const command = approval();
    const created = await persistence.recordApproval(command);
    if (created.kind !== "recorded") throw new Error("APPROVAL_REQUIRED");
    const projectionId = "projection-merge";
    memory.seed(`expenses/${projectionId}`, {
      householdId: "house-1",
      lifecycleState: "active",
      mergedFrom: [{ merchant: "legacy leaf", amount: 1_000 }],
    });
    memory.seed(
      `households/house-1/ledgerTransactions/${projectionId}`,
      {
        householdId: "house-1",
        lifecycleState: "active",
        captureLineageId: "unrelated-lineage",
        mergedFrom: [{ merchant: "legacy leaf", amount: 1_000 }],
        mergeLeafIds: ["unrelated-leaf"],
      },
    );

    const result = await persistence.cancel(
      cancellationFor(command, "canonical-precedence"),
    );

    expect(result).toEqual({
      kind: "cancelled",
      transactionIds: [created.transactionId],
    });
  });

  it("삭제된 과거 병합은 이후 일반 삭제된 leaf를 복원하지 않는다", async () => {
    const memory = new InMemoryFirestore();
    const persistence = subject(memory);
    const commandA = approval("A", 10_000);
    const commandB = approval("B", 20_000);
    const recordedA = await persistence.recordApproval(commandA);
    const recordedB = await persistence.recordApproval(commandB);
    if (recordedA.kind !== "recorded" || recordedB.kind !== "recorded") {
      throw new Error("APPROVAL_REQUIRED");
    }
    for (const path of [
      `households/house-1/ledgerTransactions/${recordedA.transactionId}`,
    ]) {
      const stored = memory.document(path);
      if (stored === undefined) throw new Error("TRANSACTION_REQUIRED");
      memory.seed(path, {
        ...stored,
        lifecycleState: "active",
        aggregateVersion: 3,
      });
    }
    for (const path of [
      `households/house-1/ledgerTransactions/${recordedB.transactionId}`,
    ]) {
      const stored = memory.document(path);
      if (stored === undefined) throw new Error("TRANSACTION_REQUIRED");
      memory.seed(path, {
        ...stored,
        lifecycleState: "deleted",
        aggregateVersion: 4,
      });
    }
    const mergedId = "deleted-merge-AB";
    const mergedSource = memory.document(
      `households/house-1/ledgerTransactions/${recordedA.transactionId}`,
    );
    if (mergedSource === undefined) throw new Error("TRANSACTION_REQUIRED");
    memory.seed(`households/house-1/ledgerTransactions/${mergedId}`, {
      ...mergedSource,
      lifecycleState: "deleted",
      aggregateVersion: 2,
      mergeLeafIds: [recordedA.transactionId, recordedB.transactionId],
    });

    const result = await persistence.cancel(
      cancellationFor(commandA, "after-unmerge-manual-delete"),
    );

    expect(result).toEqual({
      kind: "cancelled",
      transactionIds: [recordedA.transactionId, mergedId].sort((left, right) =>
        left.localeCompare(right, "en"),
      ),
    });
    expect(
      memory.document(
        `households/house-1/ledgerTransactions/${recordedB.transactionId}`,
      ),
    ).toMatchObject({ lifecycleState: "deleted", aggregateVersion: 4 });
    expect(memory.document(`expenses/${recordedB.transactionId}`)).toBeUndefined();
  });
});

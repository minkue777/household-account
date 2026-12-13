import { createHash } from "node:crypto";
import { readExpenseTags } from "../../../contexts/household-finance/ledger/domain/policies/expenseTags";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import type { HouseholdCommandActor } from "../../../bootstrap/commands/householdCommand";
import type { MonthlySplitLifecycleStore } from "../../../contexts/household-finance/ledger/application/ports/monthlySplitLifecycleStore";
import type {
  SplitLifecycleResult,
  SplitTransaction,
} from "../../../contexts/household-finance/ledger/domain/model/monthlySplitLifecycle";
import { FirebaseHouseholdCommandMembershipAdapter } from "../commands/firebaseHouseholdCommandInfrastructure";
import { FirebaseTransactionalOutbox } from "../outbox/firebaseTransactionalOutbox";
import { firestoreTtlAfter } from "../shared/firestoreTtl";

const RECEIPT_CONTEXT = "household-finance-ledger-monthly-split";
const FORBIDDEN = { kind: "validation-error", code: "HOUSEHOLD_FORBIDDEN" } as const;

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function receiptExpiry(instant: string) {
  return firestoreTtlAfter(instant);
}

function mapTransaction(
  snapshot: firestore.QueryDocumentSnapshot | firestore.DocumentSnapshot,
): SplitTransaction | undefined {
  if (!snapshot.exists) return undefined;
  const data = snapshot.data();
  if (
    data === undefined ||
    typeof data.householdId !== "string" ||
    (typeof data.amountInWon !== "number" && typeof data.amount !== "number") ||
    data.lifecycleState === "deleted" || data.deletedAt !== undefined
  ) {
    return undefined;
  }
  const splitGroupValue = data.splitGroup;
  const splitGroup =
    typeof splitGroupValue === "object" && splitGroupValue !== null
      ? (splitGroupValue as SplitTransaction["splitGroup"])
      : typeof data.splitGroupId === "string"
        ? {
            groupId: data.splitGroupId,
            index: Number(data.splitIndex ?? 0),
            total: Number(data.splitTotal ?? 0),
            originalId: String(data.splitOriginalId ?? ""),
          }
        : undefined;
  const localCurrencyType =
    typeof data.localCurrencyType === "string" &&
    data.localCurrencyType.trim() !== ""
      ? data.localCurrencyType.trim()
      : undefined;
  return {
    transactionId: snapshot.id,
    householdId: data.householdId,
    transactionType: data.transactionType === "income" ? "income" : "expense",
    lifecycleState:
      data.lifecycleState === "superseded" ? "superseded" : "active",
    amountInWon: Number(data.amountInWon ?? data.amount),
    accountingDate: String(data.accountingDate ?? data.date ?? ""),
    merchant: String(data.merchant ?? ""),
    categoryId: String(data.categoryId ?? data.category ?? "etc"),
    memo: String(data.memo ?? ""),
    tags: readExpenseTags(data.tags),
    cardType: String(data.cardType ?? "manual"),
    cardDisplay: String(data.cardDisplay ?? data.cardLastFour ?? "수동"),
    ...(typeof (data.cardEvidence ?? data.cardDisplay ?? data.cardLastFour) === "string"
      ? { cardEvidence: String(data.cardEvidence ?? data.cardDisplay ?? data.cardLastFour) } : {}),
    ...(typeof (data.captureLineageId ?? data.sourceFingerprint) === "string"
      ? { captureLineageId: String(data.captureLineageId ?? data.sourceFingerprint) } : {}),
    ...(typeof (data.localTime ?? data.time) === "string" ? { localTime: String(data.localTime ?? data.time) } : {}),
    creatorMemberId: String(data.creatorMemberId ?? data.createdBy ?? ""),
    source: String(data.source ?? "manual"),
    originChannel: String(data.originChannel ?? "web"),
    ...(localCurrencyType === undefined ? {} : { localCurrencyType }),
    aggregateVersion: Number(data.aggregateVersion ?? 1),
    ...(splitGroup === undefined ? {} : { splitGroup }),
  };
}

function documentData(transaction: SplitTransaction, isNew: boolean) {
  return {
    householdId: transaction.householdId,
    transactionType: transaction.transactionType,
    lifecycleState: transaction.lifecycleState,
    amountInWon: transaction.amountInWon,
    amount: transaction.amountInWon,
    accountingDate: transaction.accountingDate,
    date: transaction.accountingDate,
    merchant: transaction.merchant,
    categoryId: transaction.categoryId,
    category: transaction.categoryId,
    memo: transaction.memo,
    tags: transaction.tags ?? [],
    cardType: transaction.cardType,
    cardDisplay: transaction.cardDisplay,
    ...(transaction.cardEvidence === undefined ? {} : { cardEvidence: transaction.cardEvidence }),
    ...(transaction.captureLineageId === undefined ? {} : { captureLineageId: transaction.captureLineageId }),
    ...(transaction.localTime === undefined ? {} : { localTime: transaction.localTime, time: transaction.localTime }),
    creatorMemberId: transaction.creatorMemberId,
    source: transaction.source,
    originChannel: transaction.originChannel,
    ...(transaction.localCurrencyType === undefined
      ? {}
      : { localCurrencyType: transaction.localCurrencyType }),
    aggregateVersion: transaction.aggregateVersion,
    ...(transaction.splitGroup === undefined
      ? {}
      : {
          splitGroup: transaction.splitGroup,
          splitGroupId: transaction.splitGroup.groupId,
          splitIndex: transaction.splitGroup.index,
          splitTotal: transaction.splitGroup.total,
          splitOriginalId: transaction.splitGroup.originalId,
        }),
    schemaVersion: 2,
    updatedAt: FieldValue.serverTimestamp(),
    ...(isNew ? { createdAt: FieldValue.serverTimestamp() } : {}),
  };
}

function mappedTransactions(
  documents: readonly firestore.DocumentSnapshot[],
): readonly SplitTransaction[] {
  return documents
      .map(mapTransaction)
      .filter((value): value is SplitTransaction => value !== undefined);
}

export class FirebaseMonthlySplitLifecycleStore
  implements MonthlySplitLifecycleStore
{
  private loadedVersions = new Map<string, number>();
  private loadedTransactions = new Map<string, SplitTransaction>();
  private readonly householdId: string;
  private readonly writeActor?: HouseholdCommandActor;

  constructor(
    private readonly database: firestore.Firestore,
    household: string | HouseholdCommandActor,
    private readonly occurredAt: string,
  ) {
    this.householdId = typeof household === "string" ? household : household.householdId;
    if (typeof household !== "string") this.writeActor = household;
  }

  private receipt(operationKey: string) {
    return this.database
      .collection("commandReceipts")
      .doc(RECEIPT_CONTEXT)
      .collection("receipts")
      .doc(hash(`${this.householdId}\u0000${operationKey}`));
  }

  private async authorizedReceipt(
    transaction: firestore.Transaction,
    reference: firestore.DocumentReference,
  ): Promise<firestore.DocumentSnapshot | undefined> {
    if (!this.writeActor) return transaction.get(reference);
    const memberships = new FirebaseHouseholdCommandMembershipAdapter(this.database);
    const [receipt, claim] = await transaction.getAll(reference, memberships.claimReference(this.writeActor.principalUid));
    return await memberships.canWrite(transaction, this.writeActor, claim, receipt) ? receipt : undefined;
  }

  async findReceipt(
    operationKey: string,
  ): Promise<SplitLifecycleResult | undefined> {
    const reference = this.receipt(operationKey);
    let snapshot = await reference.get();
    if (!snapshot.exists) return undefined;
    if (this.writeActor) {
      const verified = await this.database.runTransaction(
        transaction => this.authorizedReceipt(transaction, reference), { readOnly: true },
      );
      if (!verified) return FORBIDDEN;
      snapshot = verified;
    }
    return snapshot.data()?.result as SplitLifecycleResult | undefined;
  }

  async load(
    selection: Parameters<MonthlySplitLifecycleStore["load"]>[0],
  ): Promise<readonly SplitTransaction[]> {
    const householdReference = this.database
      .collection("households")
      .doc(this.householdId);
    let transactions: readonly SplitTransaction[];
    if (selection.kind === "empty") {
      transactions = [];
    } else if (selection.kind === "transaction") {
      const canonical = await householdReference
          .collection("ledgerTransactions")
          .doc(selection.transactionId)
          .get();
      transactions = mappedTransactions([canonical]);
    } else {
      const canonicalParts = await householdReference
          .collection("ledgerTransactions")
          .where("splitGroupId", "==", selection.groupId)
          .get();
      const parts = mappedTransactions(canonicalParts.docs)
        .filter((transaction) => transaction.householdId === this.householdId);
      const originalIds = [
        ...new Set(
          parts.flatMap((transaction) =>
            transaction.splitGroup === undefined
              ? []
              : [transaction.splitGroup.originalId],
          ),
        ),
      ];
      const originalSnapshots = await Promise.all(
        originalIds.map((transactionId) =>
          householdReference
            .collection("ledgerTransactions")
            .doc(transactionId)
            .get(),
        ),
      );
      transactions = [...new Map([...parts, ...mappedTransactions(originalSnapshots)]
        .map(value => [value.transactionId, value])).values()];
    }
    transactions = transactions
      .filter(
        (transaction): transaction is SplitTransaction =>
          transaction !== undefined && transaction.householdId === this.householdId,
      );
    this.loadedTransactions = new Map(
      transactions.map((transaction) => [transaction.transactionId, transaction]),
    );
    this.loadedVersions = new Map(
      transactions.map((transaction) => [
        transaction.transactionId,
        transaction.aggregateVersion,
      ]),
    );
    return transactions;
  }

  async replaceAtomically(
    input: Parameters<MonthlySplitLifecycleStore["replaceAtomically"]>[0],
  ) {
    const householdReference = this.database
      .collection("households")
      .doc(this.householdId);
    const next = new Map(
      input.transactions.map((value) => [value.transactionId, value]),
    );
    if (
      [...next.values()].some(
        (value) => value.householdId !== this.householdId,
      )
    ) {
      return {
        kind: "retryable-failure",
        code: "LEDGER_TENANT_SCOPE_MISMATCH",
      } as const;
    }

    const affectedIds = new Set<string>();
    for (const transactionId of this.loadedTransactions.keys()) {
      if (!next.has(transactionId)) affectedIds.add(transactionId);
    }
    for (const [transactionId, value] of next) {
      const previous = this.loadedTransactions.get(transactionId);
      if (
        previous === undefined ||
        previous.aggregateVersion !== value.aggregateVersion
      ) {
        affectedIds.add(transactionId);
      }
    }

    try {
      return await this.database.runTransaction(async (transaction) => {
        const receiptReference = this.receipt(input.operationKey);
        const receipt = await this.authorizedReceipt(transaction, receiptReference);
        if (!receipt) return FORBIDDEN;
        if (receipt.exists) return { kind: "success" } as const;

        const affected = [...affectedIds];
        const snapshots = await Promise.all(
          affected.map((transactionId) =>
            transaction.get(
              householdReference.collection("ledgerTransactions").doc(transactionId),
            ),
          ),
        );
        const currentAffected = new Map<string, SplitTransaction>();
        affected.forEach((transactionId, index) => {
          const current = mapTransaction(snapshots[index]);
          if (current !== undefined) currentAffected.set(transactionId, current);
        });

        for (const transactionId of affected) {
          const expectedVersion = this.loadedVersions.get(transactionId);
          const currentVersion = currentAffected.get(transactionId)?.aggregateVersion;
          if (currentVersion !== expectedVersion) {
            return {
              kind: "retryable-failure",
              code: "LEDGER_CONCURRENT_WRITE",
            } as const;
          }
        }

        for (const transactionId of affected) {
          const value = next.get(transactionId);
          const canonicalReference = householdReference
            .collection("ledgerTransactions")
            .doc(transactionId);
          if (value === undefined) {
            transaction.delete(canonicalReference);
            continue;
          }
          const isNew = !this.loadedTransactions.has(transactionId);
          transaction.set(
            canonicalReference,
            documentData(value, isNew),
            { merge: true },
          );
        }

        for (const transactionId of affected) {
          const value = next.get(transactionId);
          if (value === undefined || this.loadedTransactions.has(transactionId)) {
            continue;
          }
          const eventId = hash(
            `${this.householdId}\u0000${input.operationKey}\u0000${value.transactionId}`,
          );
          new FirebaseTransactionalOutbox(this.database).append(transaction, {
            eventId,
            eventType: "TransactionRecorded.v1",
            householdId: this.householdId,
            aggregateId: value.transactionId,
            aggregateVersion: value.aggregateVersion,
            occurredAt: this.occurredAt,
            correlationId: input.operationKey,
            causationId: input.operationKey,
            payload: {
              transactionId: value.transactionId,
              // A derived monthly row is not a new captured payment.
              originChannel: "system",
              creatorMemberId: value.creatorMemberId,
            },
          });
        }
        transaction.create(receiptReference, {
          householdId: this.householdId,
          ...(this.writeActor?.membershipGeneration ? { membershipGeneration: this.writeActor.membershipGeneration } : {}),
          operationKey: input.operationKey,
          result: input.result,
          status: "completed",
          terminalAt: this.occurredAt,
          expiresAt: receiptExpiry(this.occurredAt),
          schemaVersion: 1,
          createdAt: FieldValue.serverTimestamp(),
        });
        return { kind: "success" } as const;
      });
    } catch (_error) {
      return { kind: "retryable-failure", code: "LEDGER_COMMIT_FAILED" } as const;
    }
  }
}

import { createHash } from "node:crypto";
import { readExpenseTags } from "../../../contexts/household-finance/ledger/domain/policies/expenseTags";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import type { HouseholdCommandActor } from "../../../bootstrap/commands/householdCommand";

import type { ItemSplitStore } from "../../../contexts/household-finance/ledger/application/ports/itemSplitStore";
import type {
  ItemSplitResult,
  ItemSplitTransaction,
} from "../../../contexts/household-finance/ledger/domain/model/itemSplitRestoration";
import { FirebaseTransactionalOutbox } from "../outbox/firebaseTransactionalOutbox";
import { FirebaseLedgerTransformationReceipts } from "./firebaseLedgerTransformationReceipts";

const RECEIPT_CONTEXT = "household-finance-ledger-item-split";
const FORBIDDEN = { kind: "ValidationError", code: "HOUSEHOLD_FORBIDDEN" } as const;

interface TransactionMetadata {
  readonly transactionType: "expense" | "income";
  readonly accountingDate: string;
  readonly localTime: string;
  readonly cardType: string;
  readonly cardDisplay: string;
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function mapTransaction(
  snapshot: firestore.QueryDocumentSnapshot | firestore.DocumentSnapshot,
): ItemSplitTransaction | undefined {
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
  const localCurrencyType =
    typeof data.localCurrencyType === "string" &&
    data.localCurrencyType.trim() !== ""
      ? data.localCurrencyType.trim()
      : undefined;
  return {
    transactionId: snapshot.id,
    householdId: data.householdId,
    lifecycleState:
      data.lifecycleState === "superseded" ? "superseded" : "active",
    merchant: String(data.merchant ?? ""),
    amountInWon: Number(data.amountInWon ?? data.amount),
    categoryId: String(data.categoryId ?? data.category ?? ""),
    memo: String(data.memo ?? ""),
    tags: readExpenseTags(data.tags),
    source: String(data.source ?? "legacy"),
    originChannel: String(data.originChannel ?? "legacy"),
    creatorMemberId: String(data.creatorMemberId ?? data.createdBy ?? ""),
    cardEvidence: String(data.cardEvidence ?? data.cardDisplay ?? ""),
    captureLineageId: String(
      data.captureLineageId ?? data.sourceFingerprint ?? "",
    ),
    ...(localCurrencyType === undefined ? {} : { localCurrencyType }),
    aggregateVersion: Number(data.aggregateVersion ?? 1),
    ...(typeof data.derivedFromTransactionId === "string"
      ? { derivedFromTransactionId: data.derivedFromTransactionId }
      : {}),
  };
}

function metadata(
  snapshot: firestore.QueryDocumentSnapshot | firestore.DocumentSnapshot,
): TransactionMetadata | undefined {
  if (!snapshot.exists) return undefined;
  const data = snapshot.data();
  if (data === undefined) return undefined;
  return {
    transactionType: data.transactionType === "income" ? "income" : "expense",
    accountingDate: String(data.accountingDate ?? data.date ?? ""),
    localTime: String(data.localTime ?? data.time ?? ""),
    cardType: String(data.cardType ?? "captured"),
    cardDisplay: String(data.cardDisplay ?? ""),
  };
}

function mapped(
  documents: readonly firestore.DocumentSnapshot[],
): readonly ItemSplitTransaction[] {
  return documents
    .map(mapTransaction)
    .filter((value): value is ItemSplitTransaction => value !== undefined);
}

export class FirebaseItemSplitStore implements ItemSplitStore {
  private loadedVersions = new Map<string, number>();
  private loadedTransactions = new Map<string, ItemSplitTransaction>();
  private loadedMetadata = new Map<string, TransactionMetadata>();

  private readonly householdId: string;
  private readonly receipts: FirebaseLedgerTransformationReceipts;

  constructor(
    private readonly database: firestore.Firestore,
    actor: HouseholdCommandActor,
    private readonly occurredAt: string,
  ) {
    this.householdId = actor.householdId;
    this.receipts = new FirebaseLedgerTransformationReceipts(database, actor, RECEIPT_CONTEXT, occurredAt);
  }

  findReceipt(operationKey: string): Promise<ItemSplitResult | undefined> {
    return this.receipts.findResult<ItemSplitResult>(operationKey, FORBIDDEN);
  }

  async load(input: Parameters<ItemSplitStore["load"]>[0]) {
    const household = this.database
      .collection("households")
      .doc(this.householdId);
    const [
      canonicalSource,
      canonicalDerived,
    ] = await Promise.all([
      household.collection("ledgerTransactions").doc(input.sourceId).get(),
      input.includeDerived
        ? household
          .collection("ledgerTransactions")
          .where("derivedFromTransactionId", "==", input.sourceId)
          .get()
        : Promise.resolve(undefined),
    ]);
    const canonicalDocuments: firestore.DocumentSnapshot[] = [
      canonicalSource,
      ...(canonicalDerived?.docs ?? []),
    ];
    const transactions = mapped(canonicalDocuments)
      .filter((value) => value.householdId === this.householdId);
    this.loadedTransactions = new Map(
      transactions.map((value) => [value.transactionId, value]),
    );
    this.loadedVersions = new Map(
      transactions.map((value) => [value.transactionId, value.aggregateVersion]),
    );
    this.loadedMetadata = new Map();
    for (const document of canonicalDocuments) {
      const value = metadata(document);
      if (
        value !== undefined &&
        mapTransaction(document)?.householdId === this.householdId
      ) {
        this.loadedMetadata.set(document.id, value);
      }
    }
    return { transactions, dedupClaims: [] };
  }

  async replaceAtomically(input: Parameters<ItemSplitStore["replaceAtomically"]>[0]) {
    const household = this.database.collection("households").doc(this.householdId);
    const next = new Map(
      input.snapshot.transactions.map((value) => [value.transactionId, value]),
    );
    if (
      [...next.values()].some(
        (value) => value.householdId !== this.householdId,
      )
    ) {
      return {
        kind: "RetryableFailure",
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
      return await this.database.runTransaction(async (unitOfWork) => {
        const affected = [...affectedIds];
        const verified = await this.receipts.read(
          unitOfWork, input.operationKey,
          affected.map(id => household.collection("ledgerTransactions").doc(id)),
        );
        if (!verified) return FORBIDDEN;
        if (verified.receipt.exists) return { kind: "success" } as const;
        const currentSnapshots = verified.targets;
        const currentById = new Map<string, ItemSplitTransaction>();
        affected.forEach((transactionId, index) => {
          const current = mapTransaction(currentSnapshots[index]);
          if (current !== undefined) currentById.set(transactionId, current);
        });
        for (const transactionId of affected) {
          const expectedVersion = this.loadedVersions.get(transactionId);
          const currentVersion =
            currentById.get(transactionId)?.aggregateVersion;
          if (currentVersion !== expectedVersion) {
            return {
              kind: "RetryableFailure",
              code: "LEDGER_CONCURRENT_WRITE",
            } as const;
          }
        }

        const metadataFor = (value: ItemSplitTransaction) => {
          const sourceId = value.derivedFromTransactionId ?? value.transactionId;
          return (
            this.loadedMetadata.get(sourceId) ?? {
              transactionType: "expense" as const,
              accountingDate: "",
              localTime: "",
              cardType: "captured",
              cardDisplay: value.cardEvidence,
            }
          );
        };
        for (const transactionId of affected) {
          const value = next.get(transactionId);
          const canonicalReference = household
            .collection("ledgerTransactions")
            .doc(transactionId);
          if (value === undefined) {
            unitOfWork.delete(canonicalReference);
            continue;
          }
          const extra = metadataFor(value);
          const data = {
            householdId: value.householdId,
            transactionType: extra.transactionType,
            lifecycleState: value.lifecycleState,
            merchant: value.merchant,
            amountInWon: value.amountInWon,
            amount: value.amountInWon,
            categoryId: value.categoryId,
            category: value.categoryId,
            memo: value.memo,
            tags: value.tags ?? [],
            accountingDate: extra.accountingDate,
            date: extra.accountingDate,
            localTime: extra.localTime,
            time: extra.localTime,
            cardType: extra.cardType,
            cardDisplay: extra.cardDisplay,
            creatorMemberId: value.creatorMemberId,
            source: value.source,
            originChannel: value.originChannel,
            cardEvidence: value.cardEvidence,
            captureLineageId: value.captureLineageId,
            ...(value.localCurrencyType === undefined
              ? {}
              : { localCurrencyType: value.localCurrencyType }),
            aggregateVersion: value.aggregateVersion,
            ...(value.derivedFromTransactionId === undefined
              ? {}
              : { derivedFromTransactionId: value.derivedFromTransactionId }),
            schemaVersion: 2,
            updatedAt: FieldValue.serverTimestamp(),
            ...(this.loadedTransactions.has(value.transactionId)
              ? {}
              : { createdAt: FieldValue.serverTimestamp() }),
          };
          unitOfWork.set(
            canonicalReference,
            data,
            { merge: true },
          );
        }
        const outbox = new FirebaseTransactionalOutbox(this.database);
        for (const [transactionId, currentValue] of this.loadedTransactions) {
          if (!affectedIds.has(transactionId) || next.has(transactionId)) continue;
          outbox.append(unitOfWork, {
            eventId: hash(
              `${this.householdId}\u0000${input.operationKey}\u0000deleted\u0000${currentValue.transactionId}`,
            ),
            eventType: "TransactionDeleted.v1",
            householdId: this.householdId,
            aggregateId: currentValue.transactionId,
            aggregateVersion: currentValue.aggregateVersion,
            occurredAt: this.occurredAt,
            correlationId: input.operationKey,
            causationId: input.operationKey,
            payload: { transactionId: currentValue.transactionId },
          });
        }
        for (const transactionId of affected) {
          const value = next.get(transactionId);
          if (value === undefined) continue;
          const previous = this.loadedTransactions.get(transactionId);
          if (
            previous !== undefined &&
            previous.aggregateVersion === value.aggregateVersion
          ) {
            continue;
          }
          const eventType =
            previous === undefined
              ? ("TransactionRecorded.v1" as const)
              : ("TransactionChanged.v1" as const);
          outbox.append(unitOfWork, {
            eventId: hash(
              `${this.householdId}\u0000${input.operationKey}\u0000${eventType}\u0000${value.transactionId}`,
            ),
            eventType,
            householdId: this.householdId,
            aggregateId: value.transactionId,
            aggregateVersion: value.aggregateVersion,
            occurredAt: this.occurredAt,
            correlationId: input.operationKey,
            causationId: input.operationKey,
            payload: {
              transactionId: value.transactionId,
              ...(eventType === "TransactionRecorded.v1"
                ? { originChannel: "system", creatorMemberId: value.creatorMemberId }
                : {}),
            },
          });
        }
        this.receipts.complete(unitOfWork, input.operationKey, input.result);
        return { kind: "success" } as const;
      });
    } catch (_error) {
      return { kind: "RetryableFailure", code: "LEDGER_COMMIT_FAILED" } as const;
    }
  }
}

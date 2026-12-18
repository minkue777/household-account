import { readForeignPayment } from "../../../contexts/household-finance/ledger/public";
import { createHash } from "node:crypto";
import { readExpenseTags } from "../../../contexts/household-finance/ledger/domain/policies/expenseTags";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import type {
  LedgerCommandRepository,
  LedgerRepositoryReadResult,
} from "../../../contexts/household-finance/ledger/application/ports/basicLedgerRepository";
import type {
  LedgerCommandResult,
  LedgerTransactionView,
} from "../../../contexts/household-finance/ledger/domain/model/ledgerTransaction";
import { FirebaseTransactionalOutbox } from "../outbox/firebaseTransactionalOutbox";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";
import { firestoreTtlAfter } from "../shared/firestoreTtl";
import { ledgerTransactionDocument as transactionDocument } from "./ledgerDocumentMapping";
import { FirebaseHouseholdCommandMembershipAdapter } from "../commands/firebaseHouseholdCommandInfrastructure";
import type { HouseholdCommandActor } from "../../../bootstrap/commands/householdCommand";

const RECEIPT_CONTEXT = "household-finance-ledger";

export interface FirebaseLedgerCommitParticipant {
  prepare(unitOfWork: firestore.Transaction, input: {
    current: firestore.DocumentData;
    updated: LedgerTransactionView;
  }): Promise<(() => void) | { rejectionCode: string }>;
}

function receiptId(householdId: string, commandId: string): string {
  return createHash("sha256")
    .update(`${householdId}\u0000${commandId}`, "utf8")
    .digest("hex");
}

export function ledgerCommandEventId(householdId: string, commandId: string): string {
  return `${receiptId(householdId, commandId)}-ledger`;
}

export function manualLedgerTransactionId(commandId: string): string {
  const encoded = Buffer.from(commandId, "utf8").toString("base64url");
  // 구형 80자리 ID는 정확히 60바이트인 명령과 더 긴 명령의 접두사를 구별할 수 없습니다.
  if (encoded.length < 80) return `ledger-${encoded}`;
  return `ledger.v2-${createHash("sha256").update(commandId).digest("hex")}`;
}

function terminalExpiry(occurredAt: string) {
  return firestoreTtlAfter(occurredAt);
}

function text(data: FirebaseFirestore.DocumentData, ...fields: string[]): string {
  for (const field of fields) {
    const value = data[field];
    if (typeof value === "string") return value;
  }
  return "";
}

function numberValue(
  data: FirebaseFirestore.DocumentData,
  fallback: number,
  ...fields: string[]
): number {
  for (const field of fields) {
    const value = data[field];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return fallback;
}

function mapTransaction(
  snapshot: firestore.DocumentSnapshot,
): LedgerTransactionView | undefined {
  if (!snapshot.exists) return undefined;
  const data = snapshot.data();
  if (data === undefined) return undefined;
  const householdId = text(data, "householdId");
  if (householdId === "") return undefined;
  const transactionType = data.transactionType === "income" ? "income" : "expense";
  const lifecycleState =
    data.lifecycleState === "deleted" || data.deletedAt !== undefined
      ? "deleted"
      : data.lifecycleState === "superseded" ? "superseded" : "active";
  const source = text(data, "source");
  const cardType = data.cardType === "captured" || data.cardType === "recurring" || data.cardType === "manual"
    ? data.cardType
    : source === "recurring" ? "recurring" : "manual";
  const localCurrencyType = text(data, "localCurrencyType");
  const foreignPayment = readForeignPayment(data.foreignPayment);
  return {
    transactionId: snapshot.id,
    householdId,
    transactionType,
    merchant: text(data, "merchant") || (transactionType === "income" ? "수입" : ""),
    memo: text(data, "memo"),
    tags: readExpenseTags(data.tags),
    amountInWon: numberValue(data, 0, "amountInWon", "amount"),
    ...(foreignPayment === undefined ? {} : { foreignPayment }),
    categoryId: text(data, "categoryId", "category") || "etc",
    accountingDate: text(data, "accountingDate", "date"),
    localTime: text(data, "localTime", "time") || "00:00",
    cardDisplay: text(data, "cardDisplay") || (source === "recurring" || cardType === "recurring" ? "정기지출" : "수동"),
    cardType,
    ...(localCurrencyType === "" ? {} : { localCurrencyType }),
    source: source || cardType,
    ...(typeof data.recurringPlanId === "string" ? { recurringPlanId: data.recurringPlanId } : {}),
    ...(typeof data.recurringTargetMonth === "string" ? { recurringTargetMonth: data.recurringTargetMonth } : {}),
    creatorMemberId: text(data, "creatorMemberId", "createdBy"),
    lifecycleState,
    ...(typeof data.deletedAt === "string" ? { deletedAt: data.deletedAt } : {}),
    aggregateVersion: Math.max(1, numberValue(data, 1, "aggregateVersion")),
    ...(data.notificationRequest !== undefined
      ? {
          notificationRequest: data.notificationRequest as {
            requesterMemberId: string;
            requestedAt: string;
          },
        }
      : {}),
  };
}

export class FirebaseLedgerTransactionReader {
  constructor(
    protected readonly database: firestore.Firestore,
    protected readonly householdId: string,
  ) {}

  async findTransaction(
    transactionId: string,
  ): Promise<LedgerRepositoryReadResult<LedgerTransactionView | undefined>> {
    try {
      const canonicalSnapshot = await this.database
          .collection("households")
          .doc(this.householdId)
          .collection("ledgerTransactions")
          .doc(transactionId)
          .get();
      const transaction = mapTransaction(canonicalSnapshot);
      return {
        kind: "ready",
        value:
          transaction?.householdId === this.householdId ? transaction : undefined,
      };
    } catch (_error) {
      return { kind: "retryable-failure", code: "LEDGER_READ_UNAVAILABLE" };
    }
  }
}

export class FirebaseLedgerCommandRepository extends FirebaseLedgerTransactionReader
  implements LedgerCommandRepository
{
  private readonly memberships: FirebaseHouseholdCommandMembershipAdapter;

  constructor(
    database: firestore.Firestore,
    private readonly actor: HouseholdCommandActor,
    private readonly receiptPayloadHash: string,
    private readonly participant?: FirebaseLedgerCommitParticipant,
  ) {
    super(database, actor.householdId);
    this.memberships = new FirebaseHouseholdCommandMembershipAdapter(database);
  }

  private receiptReference(commandId: string) {
    return this.database.collection("commandReceipts").doc(RECEIPT_CONTEXT)
      .collection("receipts").doc(receiptId(this.householdId, commandId));
  }

  private receiptResult(snapshot: firestore.DocumentSnapshot): LedgerCommandResult | undefined {
    const receipt = snapshot.data();
    if (typeof receipt?.payloadHash === "string" && receipt.payloadHash !== this.receiptPayloadHash) {
      return { kind: "validation-error", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" };
    }
    return receipt?.result as LedgerCommandResult | undefined;
  }

  async findReceipt(commandId: string): Promise<LedgerCommandResult | undefined> {
    const reference = this.receiptReference(commandId);
    // 신규 명령은 commit에서만 권한을 다시 읽습니다. 완료 결과는 자격과 같은 시점에 확인합니다.
    if (!(await reference.get()).exists) return undefined;
    return this.database.runTransaction(async transaction => {
      const [receipt, claim] = await transaction.getAll(reference, this.memberships.claimReference(this.actor.principalUid));
      if (!await this.memberships.canWrite(transaction, this.actor, claim, receipt)) {
        return { kind: "validation-error", code: "HOUSEHOLD_FORBIDDEN" } as const;
      }
      return this.receiptResult(receipt);
    }, { readOnly: true });
  }

  async commit(input: Parameters<LedgerCommandRepository["commit"]>[0]) {
    if (
      input.householdId !== this.householdId ||
      input.transaction.householdId !== this.householdId
    ) {
      return { kind: "retryable-failure", code: "LEDGER_TENANT_SCOPE_MISMATCH" } as const;
    }
    const receiptReference = this.receiptReference(input.commandId);
    const canonicalTransactionReference = this.database
      .collection("households")
      .doc(this.householdId)
      .collection("ledgerTransactions")
      .doc(input.transaction.transactionId);
    const eventId = ledgerCommandEventId(this.householdId, input.commandId);

    try {
      return await this.database.runTransaction(async (unitOfWork) => {
        const [receiptSnapshot, canonicalSnapshot, claim] = await unitOfWork.getAll(
          receiptReference,
          canonicalTransactionReference,
          this.memberships.claimReference(this.actor.principalUid),
        );
        if (!await this.memberships.canWrite(unitOfWork, this.actor, claim, receiptSnapshot)) {
          return { kind: "validation-error", code: "HOUSEHOLD_FORBIDDEN" } as const;
        }
        if (receiptSnapshot.exists) {
          const replayedResult = this.receiptResult(receiptSnapshot);
          return {
            kind: "success",
            ...(replayedResult === undefined ? {} : { replayedResult }),
          } as const;
        }

        if (input.event.type === "TransactionRecorded.v1" && input.transaction.transactionId.startsWith("ledger.v2-")) {
          const oldId = `ledger-${Buffer.from(input.commandId, "utf8").toString("base64url").slice(0, 80)}`;
          const legacy = await unitOfWork.get(canonicalTransactionReference.parent.doc(oldId));
          if (legacy.exists) {
            // 구형 거래 ID에는 명령 전체가 없습니다. 최초 등록 이벤트가 다른 명령임을 증명할 때만 추가합니다.
            const origin = await unitOfWork.get(this.database.collection("outboxEvents")
              .where("householdId", "==", this.householdId)
              .where("aggregateId", "==", oldId)
              .where("eventType", "==", "TransactionRecorded").limit(1));
            const previous = origin.docs[0]?.data().causationId;
            if (typeof previous !== "string" || previous.length === 0 || previous === input.commandId) {
              return { kind: "success", replayedResult: { kind: "conflict", code: "LEGACY_TRANSACTION_ID_IN_USE" } } as const;
            }
          }
        }

        const current =
          mapTransaction(canonicalSnapshot);
        if (
          current !== undefined &&
          current.householdId !== this.householdId
        ) {
          return {
            kind: "retryable-failure",
            code: "LEDGER_TENANT_SCOPE_MISMATCH",
          } as const;
        }
        const expectedVersion = input.transaction.aggregateVersion - 1;
        if (
          (expectedVersion === 0 && current !== undefined) ||
          (expectedVersion > 0 && (current?.aggregateVersion !== expectedVersion || current.lifecycleState !== "active"))
        ) {
          return {
            kind: "retryable-failure",
            code: "LEDGER_CONCURRENT_WRITE",
          } as const;
        }

        const prepared = await this.participant?.prepare(unitOfWork, {
          current: canonicalSnapshot.data() ?? {},
          updated: input.transaction,
        });
        if (prepared !== undefined && typeof prepared !== "function") {
          return { kind: "success", replayedResult: { kind: "validation-error", code: prepared.rejectionCode } } as const;
        }
        prepared?.();
        unitOfWork.set(
          canonicalTransactionReference,
          transactionDocument(input.transaction, !canonicalSnapshot.exists),
          { merge: true },
        );
        new FirebaseTransactionalOutbox(this.database).append(unitOfWork, {
          eventId,
          eventType: input.event.type as
            | "TransactionRecorded.v1"
            | "TransactionChanged.v1"
            | "TransactionDeleted.v1"
            | "HouseholdNotificationRequested.v1",
          householdId: this.householdId,
          aggregateId: input.transaction.transactionId,
          aggregateVersion: input.transaction.aggregateVersion,
          occurredAt: input.occurredAt,
          correlationId: input.commandId,
          causationId: input.commandId,
          payload: {
            ...input.event,
            ...(input.event.type === "HouseholdNotificationRequested.v1" && isDeviceOnlyHousehold(this.householdId)
              ? { deviceDelivery: true } : {}),
          },
        });
        unitOfWork.create(receiptReference, {
          householdId: this.householdId,
          commandId: input.commandId,
          payloadHash: this.receiptPayloadHash,
          ...(this.actor.membershipGeneration ? { membershipGeneration: this.actor.membershipGeneration } : {}),
          result: input.result,
          status: "completed",
          terminalAt: input.occurredAt,
          completedAt: input.occurredAt,
          expiresAt: terminalExpiry(input.occurredAt),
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

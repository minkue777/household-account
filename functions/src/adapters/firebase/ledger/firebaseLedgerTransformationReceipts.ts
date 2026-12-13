import { createHash } from "node:crypto";
import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import type { HouseholdCommandActor } from "../../../bootstrap/commands/householdCommand";
import { FirebaseHouseholdCommandMembershipAdapter } from "../commands/firebaseHouseholdCommandInfrastructure";
import { firestoreTtlAfter } from "../shared/firestoreTtl";

/** 항목·월 분할과 합치기의 기존 키를 유지하고 저장·재조회 모두 같은 자격을 확인합니다. */
export class FirebaseLedgerTransformationReceipts {
  private readonly memberships: FirebaseHouseholdCommandMembershipAdapter;

  constructor(
    private readonly database: firestore.Firestore,
    private readonly actor: HouseholdCommandActor,
    private readonly context: string,
    private readonly occurredAt: string,
  ) {
    this.memberships = new FirebaseHouseholdCommandMembershipAdapter(database);
  }

  private reference(operationKey: string) {
    const id = createHash("sha256").update(`${this.actor.householdId}\u0000${operationKey}`, "utf8").digest("hex");
    return this.database.collection("commandReceipts").doc(this.context).collection("receipts").doc(id);
  }

  async read(
    transaction: firestore.Transaction,
    operationKey: string,
    references: readonly firestore.DocumentReference[] = [],
  ) {
    const [receipt, claim, ...targets] = await transaction.getAll(
      this.reference(operationKey), this.memberships.claimReference(this.actor.principalUid), ...references,
    );
    if (!await this.memberships.canWrite(transaction, this.actor, claim, receipt)) return undefined;
    return { receipt, targets };
  }

  async findResult<T>(operationKey: string, forbidden: T): Promise<T | undefined> {
    // 신규 명령은 저장 트랜잭션에서만 자격을 다시 읽습니다.
    if (!(await this.reference(operationKey).get()).exists) return undefined;
    const verified = await this.database.runTransaction(
      transaction => this.read(transaction, operationKey), { readOnly: true },
    );
    return verified ? verified.receipt.data()?.result as T | undefined : forbidden;
  }

  complete(transaction: firestore.Transaction, operationKey: string, result: unknown): void {
    transaction.create(this.reference(operationKey), {
      householdId: this.actor.householdId,
      ...(this.actor.membershipGeneration ? { membershipGeneration: this.actor.membershipGeneration } : {}),
      operationKey,
      result,
      status: "completed",
      terminalAt: this.occurredAt,
      expiresAt: firestoreTtlAfter(this.occurredAt),
      schemaVersion: 1,
      createdAt: FieldValue.serverTimestamp(),
    });
  }
}

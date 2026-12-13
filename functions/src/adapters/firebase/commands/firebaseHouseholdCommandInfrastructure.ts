import { createHash } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import type {
  HouseholdCommandHashPort,
  HouseholdCommandMembershipPort,
  HouseholdCommandReceiptClaim,
  HouseholdCommandReceiptPort,
  ResolveHouseholdActorResult,
} from "../../../bootstrap/commands/householdCommandPorts";
import type { HouseholdCommandActor, HouseholdCommandEnvelope, HouseholdCommandResult } from "../../../bootstrap/commands/householdCommand";
import { canonicalJson } from '../../../platform/shared-kernel/canonicalJson';
import { memberCapabilities, principalClaimId, sha256, stringField } from "../access/firebaseAccessPersistence";
import { firestoreTtlAfter } from "../shared/firestoreTtl";

const RECEIPT_CONTEXT = "household-command";
const HOUSEHOLD_COLLECTION = "households";
const PROCESSING_LEASE_MILLIS = 60_000;

function generation(snapshot: firestore.DocumentSnapshot) {
  // 복구 시 같은 UID와 멤버 ID로 claim을 다시 만들어도 이전 요청과 구별합니다.
  const created = snapshot.createTime;
  if (!created) return {};
  const data = snapshot.data();
  return { membershipGeneration: sha256(JSON.stringify([
    snapshot.ref.path, created.seconds, created.nanoseconds, data?.householdId, data?.memberId, data?.aggregateVersion,
  ])) };
}

export class Sha256HouseholdCommandHashAdapter
  implements HouseholdCommandHashPort
{
  hash(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex");
  }
}

export class FirebaseHouseholdCommandMembershipAdapter
  implements HouseholdCommandMembershipPort
{
  constructor(private readonly database: firestore.Firestore) {}

  claimReference(principalUid: string) {
    return this.database.collection("principalMembershipClaims").doc(principalClaimId(principalUid));
  }

  async resolveActor(input: {
    readonly principalUid: string;
    readonly householdId: string;
  }, unit?: { transaction: firestore.Transaction; claim: firestore.DocumentSnapshot }): Promise<ResolveHouseholdActorResult> {
    const claimSnapshot = unit?.claim ?? await this.claimReference(input.principalUid).get();
    if (claimSnapshot.exists) {
      const claim = claimSnapshot.data();
      const claimHouseholdId = stringField(claim, "householdId");
      const memberId = stringField(claim, "memberId");
      const lifecycleState = stringField(claim, "lifecycleState");
      if (
        claimHouseholdId !== input.householdId ||
        stringField(claim, "principalUid") !== input.principalUid ||
        memberId === undefined ||
        lifecycleState !== "active"
      ) {
        return { kind: "forbidden" };
      }
      if (
        (claim?.householdLifecycleState !== undefined && claim.householdLifecycleState !== "active") ||
        claim?.deletedAt !== undefined
      ) {
        return { kind: "household-not-active" };
      }
      return {
        kind: "active",
        actor: {
          principalUid: input.principalUid,
          householdId: input.householdId,
          actingMemberId: memberId,
          capabilities: memberCapabilities(claim),
          ...generation(claimSnapshot),
        },
      };
    }

    // 전역 claim이 없는 마이그레이션 이전 사용자만 canonical 문서를 확인합니다.
    const house = this.database.collection(HOUSEHOLD_COLLECTION).doc(input.householdId);
    const binding = house.collection("memberships").doc(input.principalUid);
    const [membershipSnapshot, householdSnapshot] = unit
      ? await unit.transaction.getAll(binding, house)
      : await Promise.all([binding.get(), house.get()]);
    if (!membershipSnapshot.exists || !householdSnapshot.exists) {
      return { kind: "forbidden" };
    }

    const membership = membershipSnapshot.data();
    const household = householdSnapshot.data();
    const membershipHouseholdId = stringField(membership, "householdId");
    const memberId = stringField(membership, "memberId");
    if (
      membershipHouseholdId !== input.householdId ||
      (membership?.principalUid !== undefined && membership.principalUid !== input.principalUid) ||
      memberId === undefined ||
      (membership?.lifecycleState !== undefined && membership.lifecycleState !== "active") ||
      (membership?.status !== undefined && membership.status !== "active")
    ) {
      return { kind: "forbidden" };
    }

    const lifecycle = stringField(household, "lifecycleState") ?? "active";
    if (lifecycle !== "active" || household?.deletedAt !== undefined) {
      return { kind: "household-not-active" };
    }

    return {
      kind: "active",
      actor: {
        principalUid: input.principalUid,
        householdId: input.householdId,
        actingMemberId: memberId,
        capabilities: memberCapabilities(membership),
        ...generation(membershipSnapshot),
      },
    };
  }

  async canWrite(
    transaction: firestore.Transaction,
    actor: HouseholdCommandActor,
    claim: firestore.DocumentSnapshot,
    receipt: firestore.DocumentSnapshot,
  ): Promise<boolean> {
    const current = await this.resolveActor(actor, { transaction, claim });
    const previous = receipt.data()?.membershipGeneration;
    // 세대 표식이 없는 구형 완료 기록도 재가입보다 앞서 만들어졌다면 반환하지 않습니다.
    if (previous === undefined && receipt.createTime && claim.createTime && receipt.createTime < claim.createTime) {
      return false;
    }
    return current.kind === "active" &&
      actor.capabilities.includes("household.write") &&
      current.actor.capabilities.includes("household.write") &&
      current.actor.actingMemberId === actor.actingMemberId &&
      (actor.membershipGeneration === undefined || actor.membershipGeneration === current.actor.membershipGeneration) &&
      (previous === undefined || previous === current.actor.membershipGeneration);
  }
}

interface StoredReceipt {
  readonly payloadHash?: unknown;
  readonly status?: unknown;
  readonly leaseExpiresAt?: unknown;
  readonly result?: unknown;
}

function millis(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

export class FirebaseHouseholdCommandReceiptAdapter
  implements HouseholdCommandReceiptPort
{
  constructor(private readonly database: firestore.Firestore) {}

  async claim(input: {
    readonly writeActor?: HouseholdCommandActor;
    readonly receiptId: string;
    readonly principalUid: string;
    readonly command: string;
    readonly payloadHash: string;
    readonly householdId?: string;
    readonly legacyEnvelope?: HouseholdCommandEnvelope;
    readonly requestedAt: string;
  }): Promise<HouseholdCommandReceiptClaim> {
    const reference = this.database
      .collection("commandReceipts")
      .doc(RECEIPT_CONTEXT)
      .collection("receipts")
      .doc(input.receiptId);
    const now = millis(input.requestedAt);
    return this.database.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      const current = snapshot.data() as StoredReceipt | undefined;
      if (current !== undefined) {
        if (input.writeActor) {
          const memberships = new FirebaseHouseholdCommandMembershipAdapter(this.database);
          const claim = await transaction.get(memberships.claimReference(input.principalUid));
          if (!await memberships.canWrite(transaction, input.writeActor, claim, snapshot)) {
            return { kind: "forbidden" } as const;
          }
        }
        if (current.payloadHash !== input.payloadHash) {
          const originalCommandId = (current.result as HouseholdCommandResult | undefined)?.commandId ?? input.legacyEnvelope?.commandId;
          const legacyHash = input.legacyEnvelope && originalCommandId
            ? createHash('sha256').update(canonicalJson({ ...input.legacyEnvelope, commandId: originalCommandId })).digest('hex') : undefined;
          if (current.payloadHash !== legacyHash) return { kind: "payload-mismatch" } as const;
          transaction.update(reference, { payloadHash: input.payloadHash, schemaVersion: 2,
            ...(input.householdId === undefined ? {} : { householdId: input.householdId }) });
        }
        if (current.status === "completed" && current.result !== undefined) {
          return {
            kind: "completed",
            result: current.result as HouseholdCommandResult,
          } as const;
        }
        const leaseExpiresAt =
          typeof current.leaseExpiresAt === "string"
            ? millis(current.leaseExpiresAt)
            : Number.POSITIVE_INFINITY;
        if (leaseExpiresAt > now) return { kind: "in-progress" } as const;
      }

      transaction.set(reference, {
        principalUid: input.principalUid,
        ...(input.writeActor?.membershipGeneration ? { membershipGeneration: input.writeActor.membershipGeneration } : {}),
        command: input.command,
        ...(input.householdId === undefined ? {} : { householdId: input.householdId }),
        payloadHash: input.payloadHash,
        status: "processing",
        requestedAt: input.requestedAt,
        leaseExpiresAt: new Date(now + PROCESSING_LEASE_MILLIS).toISOString(),
        schemaVersion: 1,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      return { kind: "claimed" } as const;
    });
  }

  async complete(input: {
    readonly receiptId: string;
    readonly payloadHash: string;
    readonly result: HouseholdCommandResult;
    readonly completedAt: string;
  }): Promise<void> {
    const reference = this.database
      .collection("commandReceipts")
      .doc(RECEIPT_CONTEXT)
      .collection("receipts")
      .doc(input.receiptId);
    await this.database.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      if (!snapshot.exists || snapshot.data()?.payloadHash !== input.payloadHash) {
        throw new Error("Household command receipt ownership changed");
      }
      transaction.update(reference, {
        status: "completed",
        result: input.result,
        terminalAt: input.completedAt,
        completedAt: input.completedAt,
        expiresAt: firestoreTtlAfter(input.completedAt),
        leaseExpiresAt: null,
        schemaVersion: 1,
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
  }

  async abandon(input: {
    readonly receiptId: string;
    readonly payloadHash: string;
  }): Promise<void> {
    const reference = this.database
      .collection("commandReceipts")
      .doc(RECEIPT_CONTEXT)
      .collection("receipts")
      .doc(input.receiptId);
    await this.database.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      if (
        snapshot.exists &&
        snapshot.data()?.payloadHash === input.payloadHash &&
        snapshot.data()?.status === "processing"
      ) {
        transaction.delete(reference);
      }
    });
  }
}

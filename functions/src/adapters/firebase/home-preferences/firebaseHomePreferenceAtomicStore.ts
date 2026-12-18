import { createHash } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import type {
  HomePreferenceAtomicResult,
  HomePreferenceAtomicStorePort,
  HomePreferenceCommandMetadata,
  HomePreferenceCommandState,
} from "../../../platform/home-preferences/application/ports/out/homePreferenceAtomicStorePort";
import {
  homeCards,
  type HomeCardType,
} from "../../../platform/home-preferences/domain/homeSummary";
import { FirebaseTransactionalOutbox } from "../outbox/firebaseTransactionalOutbox";
import { firestoreTtlAfter } from "../shared/firestoreTtl";

const RECEIPT_CONTEXT = "home-preferences";
const RETENTION_MILLIS = 30 * 24 * 60 * 60 * 1_000;

const CANONICAL_TO_WEB = Object.freeze({
  MONTHLY_REMAINING_BUDGET: "monthlyRemainingBudget",
  MONTHLY_EXPENSE: "monthlySpent",
  YEARLY_EXPENSE: "yearlySpent",
} as const satisfies Readonly<Record<HomeCardType, string>>);

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function number(
  data: FirebaseFirestore.DocumentData | undefined,
  fallback: number,
  ...fields: string[]
): number {
  for (const field of fields) {
    const value = data?.[field];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      return value;
    }
  }
  return fallback;
}

function currentState(input: {
  readonly householdId: string;
  readonly canonical: firestore.DocumentSnapshot;
  readonly household: firestore.DocumentSnapshot;
}): HomePreferenceCommandState {
  const canonical = input.canonical.data();
  const household = input.household.data();
  const legacyConfig =
    typeof household?.homeSummaryConfig === "object" &&
    household.homeSummaryConfig !== null &&
    !Array.isArray(household.homeSummaryConfig)
      ? (household.homeSummaryConfig as Record<string, unknown>)
      : {};
  return {
    householdId: input.householdId,
    ...homeCards(canonical?.left ?? legacyConfig.leftCard, canonical?.right ?? legacyConfig.rightCard),
    aggregateVersion: number(
      canonical,
      number(household, 0, "homeSummaryConfigVersion"),
      "aggregateVersion",
      "version",
    ),
  };
}

function receiptReference(
  database: firestore.Firestore,
  metadata: HomePreferenceCommandMetadata,
) {
  return database
    .collection("commandReceipts")
    .doc(RECEIPT_CONTEXT)
    .collection("receipts")
    .doc(hash(`${metadata.householdId}\u0000${metadata.idempotencyKey}`));
}

function expiry(occurredAt: string) {
  const parsed = Date.parse(occurredAt);
  return firestoreTtlAfter(
    new Date(Number.isFinite(parsed) ? parsed : Date.now()),
    RETENTION_MILLIS,
  );
}

export class FirebaseHomePreferenceAtomicStore
  implements HomePreferenceAtomicStorePort
{
  constructor(private readonly database: firestore.Firestore) {}

  async transact(
    metadata: HomePreferenceCommandMetadata,
    decide: Parameters<HomePreferenceAtomicStorePort["transact"]>[1],
  ): Promise<
    | HomePreferenceAtomicResult
    | { readonly kind: "rejected"; readonly code: string }
  > {
    const household = this.database.collection("households").doc(metadata.householdId);
    const preference = household.collection("homePreferences").doc("home");
    const receipt = receiptReference(this.database, metadata);

    try {
      return await this.database.runTransaction(async (transaction) => {
        const receiptSnapshot = await transaction.get(receipt);
        if (receiptSnapshot.exists) {
          if (receiptSnapshot.data()?.payloadFingerprint !== metadata.payloadFingerprint) {
            return { kind: "payload-mismatch" } as const;
          }
          return {
            kind: "replayed",
            value: (receiptSnapshot.data()?.result ?? {}) as Readonly<
              Record<string, never>
            >,
          } as const;
        }
        const [preferenceSnapshot, householdSnapshot] = await transaction.getAll(preference, household);
        if (!householdSnapshot.exists) {
          return { kind: "rejected", code: "HOUSEHOLD_NOT_FOUND" } as const;
        }

        const current = currentState({
          householdId: metadata.householdId,
          canonical: preferenceSnapshot,
          household: householdSnapshot,
        });
        const mutation = decide(current);
        if ("kind" in mutation) return mutation;

        if (mutation.writes) {
          transaction.set(
            preference,
            {
              householdId: metadata.householdId,
              left: mutation.state.left,
              right: mutation.state.right,
              aggregateVersion: mutation.state.aggregateVersion,
              schemaVersion: 2,
              updatedAt: FieldValue.serverTimestamp(),
              ...(!preferenceSnapshot.exists
                ? { createdAt: FieldValue.serverTimestamp() }
                : {}),
            },
            { merge: true },
          );
          transaction.set(
            household,
            {
              homeSummaryConfig: {
                leftCard: CANONICAL_TO_WEB[mutation.state.left],
                rightCard: CANONICAL_TO_WEB[mutation.state.right],
              },
              homeSummaryConfigVersion: mutation.state.aggregateVersion,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
          new FirebaseTransactionalOutbox(this.database).append(transaction, {
            eventId: `${hash(
              `${metadata.householdId}\u0000${metadata.idempotencyKey}`,
            )}-home-preference`,
            eventType: "HomeConfigurationChanged.v1",
            householdId: metadata.householdId,
            aggregateId: `home-preferences:${metadata.householdId}`,
            aggregateVersion: mutation.state.aggregateVersion,
            occurredAt: metadata.occurredAt,
            correlationId: metadata.commandId,
            causationId: metadata.commandId,
            payload: {
              changedField: "summary-cards",
              left: mutation.state.left,
              right: mutation.state.right,
            },
          });
        }
        transaction.create(receipt, {
          householdId: metadata.householdId,
          actorMemberId: metadata.actorMemberId,
          commandId: metadata.commandId,
          idempotencyKey: metadata.idempotencyKey,
          command: metadata.commandName,
          payloadFingerprint: metadata.payloadFingerprint,
          result: mutation.value,
          status: "completed",
          terminalAt: metadata.occurredAt,
          completedAt: metadata.occurredAt,
          expiresAt: expiry(metadata.occurredAt),
          schemaVersion: 1,
          createdAt: FieldValue.serverTimestamp(),
        });
        return { kind: "committed", value: mutation.value } as const;
      });
    } catch (_error) {
      return { kind: "commit-failed" };
    }
  }
}

import { createHash } from "node:crypto";

import type { FirebaseError } from "firebase-admin/app";
import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import type { Messaging } from "firebase-admin/messaging";

import type { MobileNotificationEndpoint } from "../../../contexts/notifications/domain/model/mobileNotificationEndpoint";
import type { NotificationProviderOutcome } from "../../../contexts/notifications/domain/model/deliveryAssurance";
import type {
  AssuredDeliveryTransaction,
  DeliveryAcceptanceTransaction,
  DeliveryAssuranceProviderPort,
  DeliveryAssuranceStore,
  DeliveryMembershipQueryPort,
  ExpenseNotificationPreview,
  StoredAssuredDelivery,
  StoredDeliveryAssuranceInbox,
  StoredDeliveryAssuranceIntent,
} from "../../../contexts/notifications/application/ports/outbound/deliveryAssurancePorts";
import type { NotificationTarget } from "../../../contexts/notifications/domain/model/notificationTarget";
import { mapFirebaseMobileEndpoint } from "./firebaseMobileEndpointRegistrationStore";
import {
  firestoreInstantAsIso,
  firestoreTtlMergeField,
} from "../shared/firestoreTtl";

const INBOXES = "notificationInboxes";
const INTENTS = "notificationIntents";
const DELIVERIES = "notificationDeliveries";
const ENDPOINTS = "notificationEndpoints";
const RECIPIENT_PREFERENCES = "notificationRecipientPreferences";

function pushDeliveryFrom(
  data: firestore.DocumentData | undefined,
): "enabled" | "disabled" {
  return data?.pushDelivery === "disabled" ? "disabled" : "enabled";
}

function registeredAfterRemoval(endpoint: MobileNotificationEndpoint, member: firestore.DocumentData | undefined): boolean {
  if (member?.removedAt === undefined) return true;
  const removedAt = firestoreInstantAsIso(member.removedAt);
  return removedAt !== undefined && Date.parse(endpoint.lastConfirmedAt) > Date.parse(removedAt);
}

function documentId(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function withoutUndefined<T extends Readonly<Record<string, unknown>>>(
  value: T,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, candidate]) => candidate !== undefined),
  );
}

function mapTtlDocument<T>(data: firestore.DocumentData): T {
  const expiresAt = firestoreInstantAsIso(data.expiresAt);
  const { expiresAt: _storedExpiresAt, ...fields } = data;
  return {
    ...fields,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  } as T;
}

function ttlDocument(value: Readonly<Record<string, unknown>>) {
  const { expiresAt, ...fields } = value;
  if (expiresAt !== undefined && typeof expiresAt !== "string") {
    throw new Error("NOTIFICATION_TTL_INVALID");
  }
  return {
    ...withoutUndefined(fields),
    ...firestoreTtlMergeField(expiresAt),
  };
}

function mapInbox(
  snapshot: firestore.DocumentSnapshot,
): StoredDeliveryAssuranceInbox | null {
  if (!snapshot.exists) return null;
  return mapTtlDocument<StoredDeliveryAssuranceInbox>(snapshot.data() ?? {});
}

function mapIntent(
  snapshot: firestore.DocumentSnapshot,
): StoredDeliveryAssuranceIntent | null {
  if (!snapshot.exists) return null;
  return mapTtlDocument<StoredDeliveryAssuranceIntent>(snapshot.data() ?? {});
}

function mapDelivery(
  snapshot: firestore.DocumentSnapshot,
): StoredAssuredDelivery | null {
  if (!snapshot.exists) return null;
  return mapTtlDocument<StoredAssuredDelivery>(snapshot.data() ?? {});
}

function endpointDocument(endpoint: MobileNotificationEndpoint) {
  const { expiresAt, ...fields } = endpoint;
  return {
    ...withoutUndefined(fields as unknown as Readonly<Record<string, unknown>>),
    ...firestoreTtlMergeField(expiresAt),
    schemaVersion: 1,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

export class FirebaseDeliveryMembershipQuery
  implements DeliveryMembershipQueryPort
{
  constructor(private readonly database: firestore.Firestore) {}

  async status(householdId: string, memberId: string) {
    try {
      const household = this.database.collection("households").doc(householdId);
      const [member, preference] = await this.database.getAll(
        household.collection("members").doc(memberId),
        household.collection(RECIPIENT_PREFERENCES).doc(memberId),
        { fieldMask: ["status", "lifecycleState", "pushDelivery"] },
      );
      if (!member.exists) return "removed" as const;
      const data = member.data();
      if (data?.lifecycleState === "removed" || data?.status === "removed") {
        return "removed" as const;
      }
      return pushDeliveryFrom(preference.data()) === "disabled"
        ? ("push-disabled" as const)
        : ("active" as const);
    } catch (_error) {
      return "unavailable" as const;
    }
  }
}

export class FirebaseDeliveryAssuranceStore implements DeliveryAssuranceStore {
  constructor(
    private readonly database: firestore.Firestore,
    private readonly capture?: { householdId: string; expenseId: string; merchantName: string; amountInWon: number },
  ) {}

  async readExpensePreview(householdId: string, expenseId: string, requireDevice = false): Promise<ExpenseNotificationPreview | null> {
    if (!householdId || !expenseId || householdId.includes("/") || expenseId.includes("/")) return null;
    const ref = this.database.collection("households").doc(householdId)
      .collection("ledgerTransactions").doc(expenseId);
    const capture = this.capture;
    if (capture && (capture.householdId !== householdId || capture.expenseId !== expenseId)) return null;
    const [expense] = await this.database.getAll(ref, {
      fieldMask: ["householdId", "transactionType", "lifecycleState", "deletedAt",
        ...(capture ? ["aggregateVersion"] : ["merchant", "amountInWon", "amount"])],
    }).catch(error => {
      if (requireDevice) throw error;
      return [];
    });
    const data = expense?.data();
    if (!data || data.householdId !== householdId || data.transactionType !== "expense" ||
        data.lifecycleState !== "active" || data.deletedAt !== undefined) return null;

    // 수신 직후에도 삭제·편집된 거래에는 예전 가맹점과 금액을 보내지 않습니다.
    if (capture && data.aggregateVersion !== 1) return null;
    const name = capture ? capture.merchantName : data.merchant;
    const merchant = typeof name === "string" ? name.replace(/\s+/g, " ").trim() : "";
    const amountInWon = capture ? capture.amountInWon : data.amountInWon ?? data.amount;
    if (!merchant || !Number.isSafeInteger(amountInWon) || amountInWon <= 0) return null;
    return { merchant, amountInWon };
  }

  async readInbox(eventId: string): Promise<StoredDeliveryAssuranceInbox | null> {
    return mapInbox(
      await this.database.collection(INBOXES).doc(documentId(eventId)).get(),
    );
  }

  runAcceptance<T>(
    eventId: string,
    operation: (transaction: DeliveryAcceptanceTransaction) => Promise<T>,
  ): Promise<T> {
    const inboxReference = this.database
      .collection(INBOXES)
      .doc(documentId(eventId));
    return this.database.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(inboxReference);
      let nextInbox: StoredDeliveryAssuranceInbox | undefined;
      let nextIntent: StoredDeliveryAssuranceIntent | undefined;
      let nextDeliveries: readonly StoredAssuredDelivery[] = [];
      const result = await operation({
        readInbox: async () => mapInbox(snapshot),
        saveInbox: async (record) => {
          nextInbox = record;
        },
        saveIntent: async (record) => {
          nextIntent = record;
        },
        saveDeliveries: async (records) => {
          nextDeliveries = records;
        },
      });
      if (nextIntent !== undefined) {
        transaction.set(
          this.database.collection(INTENTS).doc(documentId(nextIntent.intentId)),
          {
            ...ttlDocument(
              nextIntent as unknown as Readonly<Record<string, unknown>>,
            ),
            schemaVersion: 1,
            createdAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }
      for (const delivery of nextDeliveries) {
        transaction.set(
          this.database
            .collection(DELIVERIES)
            .doc(documentId(delivery.deliveryId)),
          {
            ...ttlDocument(
              delivery as unknown as Readonly<Record<string, unknown>>,
            ),
            schemaVersion: 1,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }
      if (nextInbox !== undefined) {
        transaction.set(
          inboxReference,
          {
            ...ttlDocument(
              nextInbox as unknown as Readonly<Record<string, unknown>>,
            ),
            schemaVersion: 1,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }
      return result;
    });
  }

  async listEndpoints(
    householdId: string,
    recipientMemberId?: string,
  ): Promise<readonly MobileNotificationEndpoint[]> {
    const devices = this.database.collection(ENDPOINTS).where("householdId", "==", householdId);
    const householdMembers = this.database.collection("households").doc(householdId).collection("members");
    if (recipientMemberId !== undefined && (!recipientMemberId || recipientMemberId.includes("/"))) {
      throw new Error("INVALID_NOTIFICATION_RECIPIENT");
    }
    const [snapshot, members] = await Promise.all([
      recipientMemberId === undefined ? devices.get() : devices.where("memberId", "==", recipientMemberId).get(),
      recipientMemberId === undefined
        ? householdMembers.select("removedAt").get().then(result => result.docs)
        : this.database.getAll(householdMembers.doc(recipientMemberId), { fieldMask: ["removedAt"] }),
    ]);
    const memberById = new Map(members.map((member) => [member.id, member.data()]));
    return snapshot.docs
      .map(mapFirebaseMobileEndpoint)
      .filter(
        (endpoint): endpoint is MobileNotificationEndpoint => endpoint !== null && registeredAfterRemoval(endpoint, memberById.get(endpoint.memberId)),
      );
  }

  runForDelivery<T>(
    deliveryId: string,
    operation: (transaction: AssuredDeliveryTransaction) => Promise<T>,
  ): Promise<T> {
    const deliveryReference = this.database
      .collection(DELIVERIES)
      .doc(documentId(deliveryId));
    return this.database.runTransaction(async (transaction) => {
      const deliverySnapshot = await transaction.get(deliveryReference);
      const initialDelivery = mapDelivery(deliverySnapshot);
      let nextDelivery: StoredAssuredDelivery | undefined;
      let nextEndpoint: MobileNotificationEndpoint | undefined;
      const result = await operation({
        readDelivery: async () => initialDelivery,
        saveDelivery: async (record) => {
          nextDelivery = record;
        },
        readEndpoint: async (endpointId) => {
          if (initialDelivery?.endpointId !== endpointId) return null;
          const endpoint = mapFirebaseMobileEndpoint(await transaction.get(this.database.collection(ENDPOINTS).doc(endpointId)));
          if (endpoint === null || endpoint.householdId !== initialDelivery.householdId ||
              endpoint.memberId !== initialDelivery.recipientMemberId) return null;
          const household = this.database.collection("households").doc(endpoint.householdId);
          const [member, preference] = await transaction.getAll(
            household.collection("members").doc(endpoint.memberId),
            household.collection(RECIPIENT_PREFERENCES).doc(endpoint.memberId),
              { fieldMask: ["status", "lifecycleState", "removedAt", "pushDelivery"] },
          );
          if (!member.exists || member.get("status") === "removed" || member.get("lifecycleState") === "removed" ||
              pushDeliveryFrom(preference.data()) === "disabled" || !registeredAfterRemoval(endpoint, member.data())) return null;
          return endpoint;
        },
        saveEndpoint: async (endpoint) => {
          nextEndpoint = endpoint;
        },
      });
      if (nextDelivery !== undefined) {
        transaction.set(
          deliveryReference,
          {
            ...ttlDocument(
              nextDelivery as unknown as Readonly<Record<string, unknown>>,
            ),
            schemaVersion: 1,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }
      if (nextEndpoint !== undefined) {
        transaction.set(
          this.database.collection(ENDPOINTS).doc(nextEndpoint.endpointId),
          endpointDocument(nextEndpoint),
          { merge: true },
        );
      }
      return result;
    });
  }

  async waitForTerminalDelivery(
    deliveryId: string,
  ): Promise<StoredAssuredDelivery> {
    const current = await this.readDelivery(deliveryId);
    if (
      current === null ||
      current.status === "queued" ||
      current.status === "sending"
    ) {
      throw new Error("NOTIFICATION_DELIVERY_IN_PROGRESS");
    }
    return current;
  }

  async readDelivery(deliveryId: string): Promise<StoredAssuredDelivery | null> {
    return mapDelivery(
      await this.database
        .collection(DELIVERIES)
        .doc(documentId(deliveryId))
        .get(),
    );
  }

  async readIntent(intentId: string): Promise<StoredDeliveryAssuranceIntent | null> {
    return mapIntent(
      await this.database.collection(INTENTS).doc(documentId(intentId)).get(),
    );
  }

  async listIntentDeliveries(
    intentId: string,
  ): Promise<readonly StoredAssuredDelivery[]> {
    const snapshot = await this.database
      .collection(DELIVERIES)
      .where("intentId", "==", intentId)
      .get();
    return snapshot.docs
      .map(mapDelivery)
      .filter((value): value is StoredAssuredDelivery => value !== null);
  }

  async listIntents(
    householdId: string,
  ): Promise<readonly StoredDeliveryAssuranceIntent[]> {
    const snapshot = await this.database
      .collection(INTENTS)
      .where("householdId", "==", householdId)
      .get();
    return snapshot.docs
      .map(mapIntent)
      .filter((value): value is StoredDeliveryAssuranceIntent => value !== null);
  }

  async completeIntent(input: {
    intentId: string;
    eventId: string;
    terminalAt: string;
    expiresAt: string;
  }): Promise<void> {
    const intentReference = this.database
      .collection(INTENTS)
      .doc(documentId(input.intentId));
    const inboxReference = this.database
      .collection(INBOXES)
      .doc(documentId(input.eventId));
    await this.database.runTransaction(async (transaction) => {
      const [intent, inbox] = await transaction.getAll(intentReference, inboxReference, {
        fieldMask: ["eventId", "intentId"],
      });
      if (!intent.exists || intent.data()?.eventId !== input.eventId) {
        throw new Error("NOTIFICATION_INTENT_NOT_FOUND");
      }
      if (!inbox.exists || inbox.data()?.intentId !== input.intentId) {
        throw new Error("NOTIFICATION_INBOX_NOT_FOUND");
      }
      const terminal = {
        status: "terminal",
        terminalAt: input.terminalAt,
        ...firestoreTtlMergeField(input.expiresAt),
        updatedAt: FieldValue.serverTimestamp(),
      };
      transaction.set(intentReference, terminal, { merge: true });
      transaction.set(inboxReference, terminal, { merge: true });
    });
  }
}

function providerError(error: unknown): NotificationProviderOutcome {
  const record =
    typeof error === "object" && error !== null
      ? (error as Partial<FirebaseError>)
      : {};
  const code = String(record.code ?? "").toUpperCase();
  const message = String(record.message ?? "").toUpperCase();
  const response = record.httpResponse;
  if (response?.status === 404) {
    // Admin SDK는 NOT_FOUND도 같은 installation-id-not-registered 코드로 변환합니다.
    const data = response.data as { error?: { details?: unknown } } | undefined;
    const details = data?.error?.details;
    const unregistered = Array.isArray(details) && details.some(detail =>
      detail?.["@type"] === "type.googleapis.com/google.firebase.fcm.v1.FcmError" &&
      detail.errorCode === "UNREGISTERED");
    return { kind: "http-error", httpStatus: 404, code: unregistered ? "UNREGISTERED" : "NOT_FOUND" };
  }
  if (code.includes("QUOTA") || code.includes("RATE-EXCEEDED")) {
    return { kind: "quota" };
  }
  if (code.includes("CREDENTIAL") || code.includes("AUTHENTICATION")) {
    return { kind: "credential-error" };
  }
  if (code.includes("TIMEOUT") || message.includes("TIMEOUT")) {
    return { kind: "timeout" };
  }
  if (typeof response?.status === "number") return { kind: "http-error", httpStatus: response.status, code };
  return { kind: "network-error" };
}

export class FirebaseFidDeliveryProvider
  implements DeliveryAssuranceProviderPort
{
  constructor(private readonly messaging: Messaging) {}

  async sendOne(input: {
    deliveryId: string;
    endpointId: string;
    fid: string;
    payload: NotificationTarget["payload"];
    preview?: ExpenseNotificationPreview;
  }) {
    try {
      const notificationData = {
        payloadVersion: input.payload.payloadVersion,
        type: input.payload.type,
        clickTarget: input.payload.clickTarget,
        expenseId: input.payload.expenseId,
        deliveryId: input.deliveryId,
        endpointId: input.endpointId,
      };
      const { preview } = input;
      await this.messaging.send({
        fid: input.fid,
        notification: preview ? {
          title: `${Array.from(preview.merchant).slice(0, 60).join("")} ${preview.amountInWon.toLocaleString("ko-KR")}원 결제`,
        } : {
          title: "가계부 알림",
          body: "새 지출 내역을 확인해 주세요.",
        },
        data: notificationData,
        webpush: {
          notification: {
            icon: "/icons/icon-192x192.png",
            badge: "/icons/icon-72x72.png",
            data: notificationData,
          },
          fcmOptions: {
            link: `/?edit=${encodeURIComponent(input.payload.expenseId)}`,
          },
        },
      });
      return { kind: "success" } as const;
    } catch (error) {
      return providerError(error);
    }
  }
}

export { providerError as classifyFirebaseMessagingError };

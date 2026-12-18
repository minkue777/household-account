import { createHash } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";
import { prepareFirstLocalCurrencySelection } from "../home-preferences/firebaseHomePreferenceAtomicStore";

import type {
  BalanceObservationReceipt,
  LocalCurrencyBalanceChangedEvent,
  LocalCurrencyBalanceStore,
  LocalCurrencyBalanceTransaction,
} from "../../../contexts/household-finance/local-currency/application/ports/outbound/localCurrencyBalanceStore";
import {
  SUPPORTED_LOCAL_CURRENCY_TYPES,
  type LegacyLocalCurrencyBalanceState,
  type LocalCurrencyBalanceState,
  type SupportedLocalCurrencyType,
} from "../../../contexts/household-finance/local-currency/domain/model/localCurrencyBalance";

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function balanceObservationReceiptId(householdId: string, observationId: string) {
  return hash(`${householdId}\u0000${observationId}`);
}

function instant(value: unknown): string | undefined {
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) return value;
  if (
    typeof value === "object" &&
    value !== null &&
    "toDate" in value &&
    typeof value.toDate === "function"
  ) {
    return (value.toDate() as Date).toISOString();
  }
  return undefined;
}

function balanceState(
  snapshot: firestore.DocumentSnapshot,
): LocalCurrencyBalanceState | null {
  if (!snapshot.exists) return null;
  const data = snapshot.data();
  if (
    data === undefined ||
    typeof data.householdId !== "string" ||
    typeof data.localCurrencyType !== "string" ||
    typeof data.balanceInWon !== "number" ||
    typeof data.observedAt !== "string"
  ) {
    return null;
  }
  const updatedAt = instant(data.updatedAt) ?? data.observedAt;
  return {
    balanceId:
      typeof data.balanceId === "string" ? data.balanceId : snapshot.id,
    householdId: data.householdId,
    localCurrencyType: data.localCurrencyType as SupportedLocalCurrencyType,
    ...(typeof data.displayName === "string"
      ? { displayName: data.displayName }
      : {}),
    balanceInWon: data.balanceInWon,
    observedAt: data.observedAt,
    updatedAt,
    balanceVersion:
      typeof data.balanceVersion === "number" ? data.balanceVersion : 1,
    schemaVersion: typeof data.schemaVersion === "number" ? data.schemaVersion : 2,
    lastObservationId:
      typeof data.lastObservationId === "string" ? data.lastObservationId : "legacy",
  };
}

function legacyState(
  snapshot: firestore.DocumentSnapshot,
): LegacyLocalCurrencyBalanceState | null {
  if (!snapshot.exists) return null;
  const data = snapshot.data();
  if (
    data === undefined ||
    typeof data.householdId !== "string" ||
    (typeof data.balanceInWon !== "number" && typeof data.balance !== "number")
  ) {
    return null;
  }
  const observedAt =
    instant(data.observedAt) ?? instant(data.updatedAt) ?? new Date(0).toISOString();
  return {
    balanceId:
      typeof data.balanceId === "string" ? data.balanceId : snapshot.id,
    householdId: data.householdId,
    balanceInWon: Number(data.balanceInWon ?? data.balance),
    observedAt,
    updatedAt: instant(data.updatedAt) ?? observedAt,
    balanceVersion:
      typeof data.balanceVersion === "number" ? data.balanceVersion : 1,
    schemaVersion: typeof data.schemaVersion === "number" ? data.schemaVersion : 1,
  };
}

export class FirebaseLocalCurrencyBalanceStore
  implements LocalCurrencyBalanceStore
{
  constructor(
    private readonly database: firestore.Firestore,
    private readonly checkAccess?: (transaction: firestore.Transaction) => Promise<unknown>,
  ) {}

  async runInHouseholdTransaction<T>(
    householdId: string,
    operation: (transaction: LocalCurrencyBalanceTransaction) => Promise<T>,
  ): Promise<T> {
    return this.database.runTransaction(async (unitOfWork) => {
      if (this.checkAccess) await this.checkAccess(unitOfWork);
      return operation(this.forTransaction(unitOfWork, householdId));
    });
  }

  forTransaction(
    unitOfWork: firestore.Transaction, householdId: string,
    prepared?: { readMillis?: number; selectHome?: () => void },
  ): LocalCurrencyBalanceTransaction {
    let readMillis = prepared?.readMillis;
    const household = this.database.collection("households").doc(householdId);
    return {
      readBalance: async (scope, localCurrencyType) => {
        if (scope !== householdId) return null;
        const current = await unitOfWork.get(household.collection("localCurrencyBalances").doc(localCurrencyType));
        readMillis = current.readTime?.toMillis();
        return balanceState(current);
      },
      readReceipt: async (scope, observationId) => {
        if (scope !== householdId) return null;
        const snapshot = await unitOfWork.get(
          household
            .collection("balanceObservationReceipts")
            .doc(balanceObservationReceiptId(householdId, observationId)),
        );
        return snapshot.exists
          ? (snapshot.data() as BalanceObservationReceipt)
          : null;
      },
      saveBalance: async (balance) => {
        // 승인과 함께 저장할 때는 미리 읽어 둔다. 일반 경로는 실제 저장할 때만 읽는다.
        const selectHome = prepared ? prepared.selectHome : await prepareFirstLocalCurrencySelection(
          this.database, unitOfWork, householdId, balance.localCurrencyType, balance.observedAt,
        );
        selectHome?.();
        const canonical = household
          .collection("localCurrencyBalances")
          .doc(balance.localCurrencyType);
        const legacy = this.database
          .collection("balances")
          .doc(hash(`${householdId}\u0000${balance.localCurrencyType}`));
        unitOfWork.set(
          canonical,
          {
            ...balance,
            ...(isDeviceOnlyHousehold(householdId) ? {
              // 읽기 이전의 관측임을 증명할 수 있으면 커밋 시각이 관측 시각의 상한입니다.
              observationBoundVersion: balance.displayName === undefined && readMillis !== undefined &&
                Date.parse(balance.observedAt) <= readMillis ? balance.balanceVersion : null,
            } : {}),
            updatedAtIso: balance.updatedAt,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
        unitOfWork.set(
          legacy,
          {
            householdId,
            type: "localCurrency",
            currencyType: balance.localCurrencyType,
            localCurrencyType: balance.localCurrencyType,
            balance: balance.balanceInWon,
            balanceInWon: balance.balanceInWon,
            observedAt: balance.observedAt,
            balanceVersion: balance.balanceVersion,
            schemaVersion: 1,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      },
      saveReceipt: async (receipt) => {
        unitOfWork.set(
          household
            .collection("balanceObservationReceipts")
            .doc(balanceObservationReceiptId(householdId, receipt.observationId)),
          {
            ...receipt,
            schemaVersion: 1,
            createdAt: FieldValue.serverTimestamp(),
          },
        );
      },
      appendChangedEvent: async (event: LocalCurrencyBalanceChangedEvent) => {
        const eventId = hash(
          `${event.householdId}\u0000${event.balanceId}\u0000${event.balanceVersion}`,
        );
        unitOfWork.create(this.database.collection("outboxEvents").doc(eventId), {
          eventId,
          eventType: "LocalCurrencyBalanceChanged",
          eventVersion: 1,
          producerContext: "household-finance.local-currency",
          householdId: event.householdId,
          aggregateId: event.balanceId,
          aggregateVersion: event.balanceVersion,
          occurredAt: event.occurredAt,
          correlationId: event.balanceId,
          causationId: event.balanceId,
          payload: {
            balanceId: event.balanceId,
            localCurrencyType: event.localCurrencyType,
            balanceVersion: event.balanceVersion,
          },
          status: "pending",
          schemaVersion: 1,
          createdAt: FieldValue.serverTimestamp(),
        });
      },
    };
  }

  async readBalance(
    householdId: string,
    localCurrencyType: SupportedLocalCurrencyType,
  ): Promise<LocalCurrencyBalanceState | null> {
    return balanceState(
      await this.database
        .collection("households")
        .doc(householdId)
        .collection("localCurrencyBalances")
        .doc(localCurrencyType)
        .get(),
    );
  }

  async readLegacyBalance(
    householdId: string,
  ): Promise<LegacyLocalCurrencyBalanceState | "duplicate" | null> {
    // 지원 유형별 호환 문서와 유형 미상 한 건, 중복 확인용 한 건까지만 읽습니다.
    const limit = SUPPORTED_LOCAL_CURRENCY_TYPES.length + 2;
    const snapshot = await this.database
      .collection("balances")
      .where("householdId", "==", householdId)
      .where("type", "==", "localCurrency")
      .limit(limit)
      .get();
    const unknown = snapshot.docs.filter(doc => {
      const { localCurrencyType, currencyType } = doc.data();
      return [localCurrencyType, currencyType].every(type =>
        type == null || type === "legacy-unknown" || (typeof type === "string" && type.trim() === ""));
    });
    if (unknown.length > 1 || snapshot.size === limit) {
      console.warn("DUPLICATE_LEGACY_BALANCE");
      return "duplicate";
    }
    return unknown.length ? legacyState(unknown[0]) : null;
  }
}

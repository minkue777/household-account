import { FieldValue } from "firebase-admin/firestore";
import type { LedgerTransactionView } from "../../../contexts/household-finance/ledger/domain/model/ledgerTransaction";
import type { RecurringLedgerPosting } from "../../../contexts/household-finance/ledger/public";

/** 새 원장 필드와 동일한 값을 사용하는 구형 필드를 함께 기록합니다. */
export function ledgerAmountAndScheduleFields(
  value: Pick<LedgerTransactionView, "amountInWon" | "accountingDate" | "localTime" | "categoryId">,
) {
  return {
    amountInWon: value.amountInWon, amount: value.amountInWon,
    accountingDate: value.accountingDate, date: value.accountingDate,
    localTime: value.localTime, time: value.localTime,
    categoryId: value.categoryId, category: value.categoryId,
  };
}

export function ledgerTransactionDocument(
  transaction: LedgerTransactionView,
  includeCreatedAt: boolean,
) {
  return {
    householdId: transaction.householdId,
    transactionType: transaction.transactionType,
    merchant: transaction.merchant,
    memo: transaction.memo,
    tags: transaction.tags ?? [],
    ...ledgerAmountAndScheduleFields(transaction),
    ...(transaction.foreignPayment === undefined ? {} : { foreignPayment: transaction.foreignPayment }),
    cardDisplay: transaction.cardDisplay,
    cardType: transaction.cardType,
    ...(transaction.localCurrencyType === undefined ? {} : { localCurrencyType: transaction.localCurrencyType }),
    creatorMemberId: transaction.creatorMemberId,
    lifecycleState: transaction.lifecycleState,
    ...(transaction.deletedAt === undefined ? {} : { deletedAt: transaction.deletedAt }),
    aggregateVersion: transaction.aggregateVersion,
    source: transaction.source ?? transaction.cardType,
    ...(transaction.recurringPlanId === undefined ? {} : { recurringPlanId: transaction.recurringPlanId }),
    ...(transaction.recurringTargetMonth === undefined ? {} : { recurringTargetMonth: transaction.recurringTargetMonth }),
    schemaVersion: 2,
    updatedAt: FieldValue.serverTimestamp(),
    ...(includeCreatedAt ? { createdAt: FieldValue.serverTimestamp() } : {}),
    ...(transaction.notificationRequest === undefined ? {} : { notificationRequest: transaction.notificationRequest }),
  };
}

export function recurringLedgerDocument(householdId: string, posting: RecurringLedgerPosting) {
  return {
    ...ledgerTransactionDocument({
      ...posting,
      householdId,
      localTime: "00:00",
      cardDisplay: "정기지출",
      cardType: "recurring",
      lifecycleState: "active",
      aggregateVersion: 1,
    }, true),
    originChannel: posting.originChannel,
    cardLastFour: "정기지출",
  };
}

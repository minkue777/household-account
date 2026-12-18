package com.household.account.quickedit

import com.household.account.ledger.LedgerTransactionQueryResult
import com.household.account.ledger.LedgerTransactionSnapshot
import com.household.account.paymentcapture.CaptureQuickEditSnapshot
import com.household.account.paymentcapture.CaptureSessionScope

internal enum class QuickEditRecovery { IDLE, RETRY }

internal suspend fun recoverQuickEditHead(
    queue: QuickEditPendingQueue,
    scope: CaptureSessionScope,
    loadTransaction: suspend (String) -> LedgerTransactionQueryResult,
    launch: suspend (LedgerTransactionSnapshot, String?) -> Boolean
): QuickEditRecovery {
    while (true) {
        val entry = queue.acquireHead(scope) ?: return QuickEditRecovery.IDLE
        val snapshot = entry.snapshot?.toLedgerSnapshot() ?: when (val result = loadTransaction(entry.transactionId)) {
            is LedgerTransactionQueryResult.Success -> result.value
            LedgerTransactionQueryResult.NotFound, LedgerTransactionQueryResult.Forbidden -> null
            is LedgerTransactionQueryResult.ContractFailure -> {
                queue.releaseLease(scope, entry.transactionId)
                return QuickEditRecovery.IDLE
            }
            is LedgerTransactionQueryResult.RetryableFailure -> {
                queue.releaseLease(scope, entry.transactionId)
                return QuickEditRecovery.RETRY
            }
        }
        if (snapshot == null || snapshot.lifecycleState != "active" || snapshot.transactionType != "expense") {
            queue.complete(scope, entry.transactionId)
            continue
        }
        if (launch(snapshot, entry.observationId)) return QuickEditRecovery.IDLE
        queue.releaseLease(scope, entry.transactionId)
        return QuickEditRecovery.RETRY
    }
}

internal fun CaptureQuickEditSnapshot.toLedgerSnapshot() = LedgerTransactionSnapshot(
    transactionId = transactionId,
    aggregateVersion = aggregateVersion,
    lifecycleState = "active",
    transactionType = "expense",
    amountInWon = amountInWon,
    accountingDate = accountingDate,
    localTime = localTime,
    merchant = merchant,
    categoryId = categoryId,
    memo = memo,
    tags = tags,
    requiresNativeQuickEdit = nativeQuickEdit != null
)

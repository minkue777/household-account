package com.household.account.paymentcapture

import com.household.account.data.CategoryData
import com.household.account.quickedit.NativeQuickEditToken
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

data class CaptureSessionScope(
    val householdId: String,
    val memberId: String,
    val sessionGeneration: Long
) {
    val isUsable: Boolean
        get() = householdId.isNotBlank() && memberId.isNotBlank() && sessionGeneration > 0L
}

enum class CaptureBranch { PAYMENT, BALANCE }

data class QueuedCapture(
    val scope: CaptureSessionScope,
    val envelope: CaptureDeliveryEnvelope,
    val queuedAtEpochMillis: Long,
    val terminalBranches: Set<CaptureBranch> = emptySet()
)

interface CaptureQueueStore {
    fun load(): List<QueuedCapture>
    fun hasEntries(): Boolean = load().isNotEmpty()
    fun replace(entries: List<QueuedCapture>)
    fun clear()
}

data class CaptureDeliveryFollowUp(
    val observationId: String,
    val transactionId: String,
    val aggregateVersion: Int,
    val quickEditSnapshot: CaptureQuickEditSnapshot? = null
)

data class CaptureQuickEditSnapshot(
    val transactionId: String,
    val merchant: String,
    val amountInWon: Int,
    val accountingDate: String,
    val localTime: String,
    val categoryId: String,
    val memo: String,
    val aggregateVersion: Int,
    val tags: List<String> = emptyList(),
    // 기기 전용 편집은 재시작 후에도 목록을 서버에서 다시 열 수 없어 함께 보존합니다.
    val categories: List<CategoryData> = emptyList(),
    val nativeQuickEdit: NativeQuickEditToken? = null
)

data class CaptureFlushOutcome(
    val followUps: List<CaptureDeliveryFollowUp>,
    val retainedCount: Int,
    val pendingWebEdits: Set<String> = emptySet()
)

internal sealed interface CaptureBatchEnqueueResult {
    data class Accepted(
        val persistedEnvelopes: List<CaptureDeliveryEnvelope>
    ) : CaptureBatchEnqueueResult

    data class PayloadConflict(
        val observationId: String
    ) : CaptureBatchEnqueueResult

    data object Rejected : CaptureBatchEnqueueResult
}

internal data class CaptureReceiptDecision(
    val followUps: List<CaptureDeliveryFollowUp>,
    val terminalBranches: Set<CaptureBranch>,
    val completed: Boolean
)

internal fun evaluateCaptureReceipt(
    envelope: CaptureDeliveryEnvelope,
    receipt: CaptureSubmissionReceipt,
    previouslyTerminal: Set<CaptureBranch> = emptySet()
): CaptureReceiptDecision {
    val terminal = previouslyTerminal.toMutableSet()
    val followUps = mutableListOf<CaptureDeliveryFollowUp>()
    receipt.transaction?.takeUnless { it.retryable }?.let { transaction ->
        val wasPending = CaptureBranch.PAYMENT !in terminal
        terminal += CaptureBranch.PAYMENT
        if (
            wasPending &&
            transaction.kind.equals("created", ignoreCase = true) &&
            !transaction.resourceId.isNullOrBlank()
        ) {
            followUps += CaptureDeliveryFollowUp(
                observationId = envelope.observationId,
                transactionId = transaction.resourceId,
                aggregateVersion = checkNotNull(transaction.aggregateVersion) {
                    "created transaction receipt must include aggregateVersion"
                },
                quickEditSnapshot = transaction.quickEditSnapshot
            )
        }
    }
    receipt.balance?.takeUnless { it.retryable }?.let {
        terminal += CaptureBranch.BALANCE
    }

    val completed = when (envelope) {
        is RawNotificationEnvelopeV1 -> receipt.completion == "terminal"
        is CaptureEnvelopeV1 -> {
            val required = buildSet {
                if (envelope.paymentObservation != null) add(CaptureBranch.PAYMENT)
                if (envelope.balanceObservation != null) add(CaptureBranch.BALANCE)
            }
            terminal.containsAll(required)
        }
    }
    return CaptureReceiptDecision(followUps, terminal, completed)
}

/**
 * 새 APK의 raw notification과 전환 전 APK의 CaptureEnvelope를 같은 암호화 Queue에서 전달합니다.
 * 서버에서 이미 성공한 branch는 재실행 후속 효과에서 제외하고 retryable entry만 최대 72시간 유지합니다.
 */
class CaptureDeliveryQueue(
    private val store: CaptureQueueStore,
    private val requestNativeQuickEdit: () -> Boolean = { false },
    private val nowEpochMillis: () -> Long = System::currentTimeMillis
) {
    private val mutex = Mutex()
    private val deliveryMutex = Mutex()
    private val purgedScopes = mutableSetOf<CaptureSessionScope>()
    private var purgeSequence = 0L

    private val recentNotifications = mutableMapOf<Pair<CaptureSessionScope, String>, Long>()

    /** 모든 후보를 한 번의 암호화 store 교체로 기록한 뒤에만 원격 제출을 허용합니다. */
    internal suspend fun enqueueAll(
        scope: CaptureSessionScope,
        envelopes: List<CaptureDeliveryEnvelope>,
        recentKeys: Map<String, String> = emptyMap()
    ): CaptureBatchEnqueueResult = mutex.withLock {
        if (!scope.isUsable || scope in purgedScopes || envelopes.isEmpty()) {
            return@withLock CaptureBatchEnqueueResult.Rejected
        }
        val entries = store.load().filterNot { isExpired(it) }
        val existingByObservationId = linkedMapOf<String, CaptureDeliveryEnvelope>()
        entries.forEach { entry ->
            val observationId = entry.envelope.observationId
            val existing = existingByObservationId[observationId]
            if (existing != null && !existing.sameInput(entry.envelope)) {
                return@withLock CaptureBatchEnqueueResult.PayloadConflict(observationId)
            }
            existingByObservationId.putIfAbsent(observationId, entry.envelope)
        }

        val uniqueNewEnvelopes = linkedMapOf<String, CaptureDeliveryEnvelope>()
        envelopes.forEach { envelope ->
            val observationId = envelope.observationId
            val canonical = existingByObservationId[observationId]
                ?: uniqueNewEnvelopes[observationId]
            if (canonical != null) {
                if (!canonical.sameInput(envelope)) {
                    return@withLock CaptureBatchEnqueueResult.PayloadConflict(observationId)
                }
                return@forEach
            }
            uniqueNewEnvelopes[observationId] = envelope
        }
        val queuedAtEpochMillis = nowEpochMillis()
        recentNotifications.entries.removeIf { queuedAtEpochMillis - it.value > DUPLICATE_WINDOW_MILLIS }
        val acceptedKeys = mutableSetOf<Pair<CaptureSessionScope, String>>()
        val persistedEnvelopes = uniqueNewEnvelopes.values.filter { envelope ->
            val key = recentKeys[envelope.observationId] ?: return@filter true
            val scopedKey = scope to key
            scopedKey !in recentNotifications && acceptedKeys.add(scopedKey)
        }
        if (persistedEnvelopes.isEmpty()) {
            return@withLock CaptureBatchEnqueueResult.Accepted(emptyList())
        }

        val requested = requestNativeQuickEdit()
        val additions = persistedEnvelopes.map { envelope ->
            val stored = if (requested && envelope is RawNotificationEnvelopeV1) {
                envelope.copy(nativeQuickEdit = NativeQuickEditToken.generate())
            } else envelope
            QueuedCapture(scope, stored, queuedAtEpochMillis)
        }
        store.replace(entries + additions)
        acceptedKeys.forEach { recentNotifications[it] = queuedAtEpochMillis }
        CaptureBatchEnqueueResult.Accepted(persistedEnvelopes)
    }

    // 같은 알림을 다시 관측해도 처음 저장한 임시 권한으로만 재전송합니다.
    private fun CaptureDeliveryEnvelope.sameInput(other: CaptureDeliveryEnvelope): Boolean =
        if (this is RawNotificationEnvelopeV1 && other is RawNotificationEnvelopeV1) {
            packageName == other.packageName && notification == other.notification
        } else toMap() == other.toMap()

    suspend fun flush(
        currentScope: CaptureSessionScope,
        client: CaptureSubmissionClient,
        beforeCommitFollowUps: suspend (List<CaptureDeliveryFollowUp>) -> Unit = {},
        onFailure: (CaptureDeliveryFailure) -> Unit = {}
    ): CaptureFlushOutcome = deliveryMutex.withLock {
        val (pending, initialPurge) = mutex.withLock {
            val canDeliver = currentScope.isUsable && currentScope !in purgedScopes
            val stored = store.load()
            val retained = stored.filter { !isExpired(it) && (!canDeliver || it.scope == currentScope) }
            if (retained.size != stored.size) store.replace(retained)
            (if (canDeliver) retained else emptyList()) to purgeSequence
        }
        val followUps = mutableListOf<CaptureDeliveryFollowUp>()
        val pendingWebEdits = mutableSetOf<String>()
        for (entry in pending) {
            val canSubmit = mutex.withLock {
                // 다른 flush는 직렬화되고 새 입력은 미만료 항목을 지우지 않습니다.
                // 폐기 후 같은 세대를 재개하더라도 폐기 전 목록은 전송하지 않습니다.
                initialPurge == purgeSequence && currentScope !in purgedScopes && !isExpired(entry)
            }
            if (!canSubmit) continue
            var stage = CaptureDeliveryFailureStage.SUBMIT
            try {
                // Delivery is serialized, but incoming journal writes and logout never wait for HTTP.
                val receipt = client.submit(entry.envelope)
                stage = CaptureDeliveryFailureStage.LOCAL_COMMIT
                mutex.withLock commit@ {
                    if (initialPurge != purgeSequence || currentScope in purgedScopes || isExpired(entry)) return@commit
                    val current = store.load()
                    if (entry !in current) return@commit
                    val decision = evaluateCaptureReceipt(entry.envelope, receipt, entry.terminalBranches)
                    // Persist QuickEdit first. Its transactionId dedup covers a crash between stores.
                    beforeCommitFollowUps(decision.followUps)
                    if (decision.completed || entry.terminalBranches != decision.terminalBranches) {
                        store.replace(current.mapNotNull {
                            if (it != entry) it
                            else if (decision.completed) null
                            else it.copy(terminalBranches = decision.terminalBranches)
                        })
                    }
                    followUps += decision.followUps
                    if (decision.completed && receipt.quickEditPending) pendingWebEdits += entry.envelope.observationId
                    if (!decision.completed) {
                        onFailure(CaptureDeliveryFailure(
                            entry.envelope.observationId,
                            CaptureDeliveryFailureStage.SUBMIT,
                            "SERVER_RETRY_REQUIRED"
                        ))
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                // The original journal entry remains retryable after transport or local commit failure.
                onFailure(CaptureDeliveryFailure.from(entry.envelope.observationId, stage, error))
            }
        }
        mutex.withLock { CaptureFlushOutcome(followUps, store.load().size, pendingWebEdits) }
    }

    suspend fun purgeForSessionTransition(previousScope: CaptureSessionScope? = null) = mutex.withLock {
        val scopes = store.load().map { it.scope }
        store.clear()
        purgeSequence++
        recentNotifications.clear()
        purgedScopes.addAll(scopes)
        previousScope?.let(purgedScopes::add)
    }

    suspend fun resumeAfterFailedTransition(scope: CaptureSessionScope) = mutex.withLock {
        purgedScopes.remove(scope)
    }

    suspend fun hasPendingCaptures(): Boolean = mutex.withLock { store.hasEntries() }

    private fun isExpired(entry: QueuedCapture): Boolean =
        nowEpochMillis() - entry.queuedAtEpochMillis > MAX_RETENTION_MILLIS

    companion object {
        private const val DUPLICATE_WINDOW_MILLIS = 30_000L
        const val MAX_RETENTION_MILLIS = 72L * 60L * 60L * 1_000L
    }
}

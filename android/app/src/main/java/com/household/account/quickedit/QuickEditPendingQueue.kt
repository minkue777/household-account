package com.household.account.quickedit

import com.household.account.paymentcapture.CaptureSessionScope
import com.household.account.paymentcapture.CaptureQuickEditSnapshot
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

data class QuickEditQueueEntry(
    val scope: CaptureSessionScope,
    val transactionId: String,
    val sequence: Long,
    val enqueuedAtEpochMillis: Long,
    val snapshot: CaptureQuickEditSnapshot? = null,
    val observationId: String? = null
)

data class QuickEditQueueState(
    val nextSequence: Long = 1L,
    val activeTransactionId: String? = null,
    val entries: List<QuickEditQueueEntry> = emptyList()
)

data class QuickEditEnqueueAndAcquireResult(
    val accepted: Boolean,
    val acquiredHead: QuickEditQueueEntry? = null
)

interface QuickEditQueueStore {
    fun load(): QuickEditQueueState
    fun replace(state: QuickEditQueueState)
    fun clear()
}

class QuickEditPendingQueue(
    private val store: QuickEditQueueStore,
    private val needsRecovery: (CaptureSessionScope, String) -> Boolean = { _, _ -> false },
    private val nowEpochMillis: () -> Long = System::currentTimeMillis
) {
    private val mutex = Mutex()
    private val purgedScopes = mutableSetOf<CaptureSessionScope>()

    suspend fun enqueue(
        scope: CaptureSessionScope,
        transactionId: String,
        snapshot: CaptureQuickEditSnapshot? = null,
        observationId: String? = null
    ): Boolean = mutex.withLock {
        if (!scope.isUsable || scope in purgedScopes || transactionId.isBlank()) return@withLock false
        val state = sanitizeScope(store.load(), scope)
        val updated = enqueueState(state, scope, transactionId, snapshot, observationId)
        if (updated != state) store.replace(updated)
        true
    }

    /**
     * 새 Quick Edit을 durable queue에 넣는 쓰기와 idle head lease를 한 번의
     * 암호화 저장으로 합칩니다. 서버 snapshot이 있으면 호출자가 곧바로 화면을
     * 열 수 있어 별도의 queue 재조회와 lease 저장을 기다리지 않습니다.
     */
    suspend fun enqueueAndAcquireIfIdle(
        scope: CaptureSessionScope,
        transactionId: String,
        snapshot: CaptureQuickEditSnapshot? = null,
        observationId: String? = null
    ): QuickEditEnqueueAndAcquireResult = mutex.withLock {
        if (!scope.isUsable || scope in purgedScopes || transactionId.isBlank()) {
            return@withLock QuickEditEnqueueAndAcquireResult(accepted = false)
        }
        val state = sanitizeScope(store.load(), scope)
        val enqueued = enqueueState(state, scope, transactionId, snapshot, observationId)
        val head = availableHead(scope, enqueued)
        val committed = if (head == null) {
            enqueued
        } else {
            enqueued.copy(activeTransactionId = head.transactionId)
        }
        if (committed != state) store.replace(committed)
        QuickEditEnqueueAndAcquireResult(
            accepted = true,
            acquiredHead = head
        )
    }

    private fun availableHead(scope: CaptureSessionScope, state: QuickEditQueueState): QuickEditQueueEntry? {
        // 프로세스가 다시 시작돼도 실제 창이 없으면 저장된 선두를 그대로 복구합니다.
        val active = state.activeTransactionId
        if (active != null && !needsRecovery(scope, active)) return null
        return state.entries.minByOrNull { it.sequence }
    }

    suspend fun acquireHead(scope: CaptureSessionScope): QuickEditQueueEntry? = mutex.withLock {
        if (!scope.isUsable || scope in purgedScopes) return@withLock null
        val state = sanitizeScope(store.load(), scope)
        val head = availableHead(scope, state) ?: return@withLock null
        if (state.activeTransactionId != head.transactionId) store.replace(state.copy(activeTransactionId = head.transactionId))
        head
    }

    suspend fun activeNativeSnapshot(scope: CaptureSessionScope, transactionId: String): CaptureQuickEditSnapshot? =
        mutex.withLock {
            if (!scope.isUsable || scope in purgedScopes) return@withLock null
            val state = store.load()
            if (state.activeTransactionId != transactionId) return@withLock null
            state.entries.singleOrNull { it.scope == scope && it.transactionId == transactionId }
                ?.snapshot?.takeIf { it.transactionId == transactionId && it.nativeQuickEdit != null }
        }

    suspend fun releaseLease(scope: CaptureSessionScope, transactionId: String) = mutex.withLock {
        if (scope in purgedScopes) return@withLock
        val state = sanitizeScope(store.load(), scope)
        if (state.activeTransactionId == transactionId) {
            store.replace(state.copy(activeTransactionId = null))
        }
    }

    suspend fun complete(scope: CaptureSessionScope, transactionId: String) = mutex.withLock {
        if (scope in purgedScopes) return@withLock
        val state = sanitizeScope(store.load(), scope)
        store.replace(
            state.copy(
                activeTransactionId = state.activeTransactionId?.takeUnless { it == transactionId },
                entries = state.entries.filterNot { it.transactionId == transactionId }
            )
        )
    }

    suspend fun purge(previousScope: CaptureSessionScope? = null) = mutex.withLock {
        val scopes = store.load().entries.map { it.scope }
        store.clear()
        purgedScopes.addAll(scopes)
        previousScope?.let(purgedScopes::add)
    }

    suspend fun resumeAfterFailedTransition(scope: CaptureSessionScope) = mutex.withLock {
        purgedScopes.remove(scope)
    }

    private fun enqueueState(
        state: QuickEditQueueState,
        scope: CaptureSessionScope,
        transactionId: String,
        snapshot: CaptureQuickEditSnapshot?,
        observationId: String?
    ): QuickEditQueueState {
        val acceptedSnapshot = snapshot?.takeIf { it.transactionId == transactionId }
        val acceptedObservationId = observationId?.takeIf { it.isNotBlank() }
        val existingIndex = state.entries.indexOfFirst { it.transactionId == transactionId }
        if (existingIndex >= 0) {
            val existing = state.entries[existingIndex]
            val updatedEntry = existing.copy(
                snapshot = existing.snapshot ?: acceptedSnapshot,
                observationId = existing.observationId ?: acceptedObservationId
            )
            if (updatedEntry == existing) return state
            val updated = state.entries.toMutableList()
            updated[existingIndex] = updatedEntry
            return state.copy(entries = updated)
        }
        val entry = QuickEditQueueEntry(
            scope = scope,
            transactionId = transactionId,
            sequence = state.nextSequence,
            enqueuedAtEpochMillis = nowEpochMillis(),
            snapshot = acceptedSnapshot,
            observationId = acceptedObservationId
        )
        return state.copy(
            nextSequence = state.nextSequence + 1L,
            entries = state.entries + entry
        )
    }

    private fun sanitizeScope(
        state: QuickEditQueueState,
        scope: CaptureSessionScope
    ): QuickEditQueueState {
        val scopedEntries = if (scope.isUsable) {
            state.entries.filter { it.scope == scope }
        } else {
            emptyList()
        }
        val active = state.activeTransactionId?.takeIf { id ->
            scopedEntries.any { it.transactionId == id }
        }
        val sanitized = state.copy(activeTransactionId = active, entries = scopedEntries)
        if (sanitized != state) store.replace(sanitized)
        return sanitized
    }
}

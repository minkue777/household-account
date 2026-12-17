package com.household.account.quickedit

import com.household.account.data.CategoryData
import com.household.account.paymentcapture.CaptureSessionScope
import java.lang.ref.WeakReference

interface QuickEditPresentationOwner {
    val isQuickEditAlive: Boolean
    val isQuickEditVisible: Boolean
}

/** Durable FIFO와 별개로 실제 창의 수명을 추적한다. 모든 callback은 이전 owner/request를 식별한다. */
class QuickEditPresentationRegistry(
    private val elapsedRealtimeMillis: () -> Long,
    private val launchTimeoutMillis: Long = LAUNCH_TIMEOUT_MILLIS
) {
    private data class Key(val scope: CaptureSessionScope, val transactionId: String)
    private data class Presentation(
        val requestId: Long,
        val requestedAt: Long,
        val pending: Boolean,
        val owner: WeakReference<QuickEditPresentationOwner>? = null,
        val categories: List<CategoryData> = emptyList()
    )

    private val presentations = mutableMapOf<Key, Presentation>()
    private var nextRequestId = 0L

    @Synchronized
    fun canReuseActivity(scope: CaptureSessionScope, transactionId: String): Boolean =
        presentations[Key(scope, transactionId)]?.owner?.get()?.isQuickEditAlive == true

    @Synchronized
    fun needsRecovery(scope: CaptureSessionScope, transactionId: String): Boolean {
        val entry = presentations[Key(scope, transactionId)] ?: return true
        val owner = entry.owner?.get()
        if (owner?.isQuickEditAlive == true && owner.isQuickEditVisible) return false
        return !entry.pending || elapsedRealtimeMillis() - entry.requestedAt >= launchTimeoutMillis
    }

    @Synchronized
    fun beginLaunch(
        scope: CaptureSessionScope,
        transactionId: String,
        categories: List<CategoryData> = emptyList()
    ): Long {
        val key = Key(scope, transactionId)
        val requestId = ++nextRequestId
        presentations[key] = Presentation(
            requestId, elapsedRealtimeMillis(), pending = true, owner = presentations[key]?.owner,
            categories = categories
        )
        return requestId
    }

    @Synchronized
    fun created(
        scope: CaptureSessionScope,
        transactionId: String,
        owner: QuickEditPresentationOwner,
        requestId: Long = 0L
    ): List<CategoryData> {
        val key = Key(scope, transactionId)
        val entry = presentations[key] ?: Presentation(++nextRequestId, elapsedRealtimeMillis(), true)
        // Intent에는 요청 번호만 넣고 같은 세션의 같은 창에만 목록을 한 번 전달합니다.
        val matches = entry.requestId == requestId && entry.pending &&
            elapsedRealtimeMillis() - entry.requestedAt < launchTimeoutMillis
        presentations[key] = entry.copy(
            owner = WeakReference(owner),
            categories = if (matches) emptyList() else entry.categories
        )
        return if (matches) entry.categories else emptyList()
    }

    @Synchronized
    fun started(scope: CaptureSessionScope, transactionId: String, owner: QuickEditPresentationOwner) {
        val key = Key(scope, transactionId)
        val entry = presentations[key] ?: return
        if (entry.owner?.get() === owner) presentations[key] = entry.copy(pending = false, categories = emptyList())
    }

    @Synchronized
    fun destroyed(
        scope: CaptureSessionScope,
        transactionId: String,
        owner: QuickEditPresentationOwner,
        changingConfigurations: Boolean
    ) {
        val key = Key(scope, transactionId)
        val entry = presentations[key] ?: return
        if (entry.owner?.get() !== owner) return
        presentations[key] = entry.copy(
            requestId = ++nextRequestId,
            requestedAt = elapsedRealtimeMillis(),
            pending = changingConfigurations,
            owner = null,
            categories = emptyList()
        )
    }

    @Synchronized
    fun expireLaunch(scope: CaptureSessionScope, transactionId: String, requestId: Long): Boolean {
        val key = Key(scope, transactionId)
        val entry = presentations[key] ?: return false
        if (entry.requestId != requestId || !entry.pending || !needsRecovery(scope, transactionId)) return false
        presentations[key] = entry.copy(pending = false, categories = emptyList())
        return true
    }

    @Synchronized
    fun complete(scope: CaptureSessionScope, transactionId: String) {
        presentations.remove(Key(scope, transactionId))
    }

    @Synchronized
    fun purge(scope: CaptureSessionScope?) {
        if (scope == null) presentations.clear() else presentations.keys.removeAll { it.scope == scope }
    }

    companion object {
        const val LAUNCH_TIMEOUT_MILLIS = 10_000L
    }
}

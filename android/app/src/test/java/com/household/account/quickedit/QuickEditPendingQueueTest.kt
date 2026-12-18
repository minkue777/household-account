package com.household.account.quickedit

import com.household.account.data.CategoryData
import com.household.account.ledger.LedgerTransactionQueryResult
import com.household.account.paymentcapture.CaptureSessionScope
import com.household.account.paymentcapture.CaptureQuickEditSnapshot
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class QuickEditPendingQueueTest {
    private class MemoryStore : QuickEditQueueStore {
        var state = QuickEditQueueState()
        var replaceCount = 0
        var loadCount = 0
        override fun load(): QuickEditQueueState { loadCount++; return state }
        override fun replace(state: QuickEditQueueState) {
            replaceCount += 1
            this.state = state
        }
        override fun clear() {
            state = QuickEditQueueState()
        }
    }

    private val scope = CaptureSessionScope("household-1", "member-1", 7L)

    @Test fun `재시작과 연속 결제에서도 현재 세대의 표시 중인 한 건에만 권한과 목록을 돌려준다`() = runTest {
        val store = MemoryStore()
        val queue = QuickEditPendingQueue(store)
        val snapshots = listOf("a", "b").map { id ->
            snapshot(id).copy(nativeQuickEdit = NativeQuickEditToken.generate(), categories = listOf(
                CategoryData(id = "etc", key = "etc", label = "기타-$id", color = "#aaaaaa")
            ))
        }
        snapshots.forEach { queue.enqueueAndAcquireIfIdle(scope, it.transactionId, it) }
        store.state = QuickEditPendingQueueJsonCodec.decode(QuickEditPendingQueueJsonCodec.encode(store.state))
        val restored = QuickEditPendingQueue(store, needsRecovery = { _, _ -> true })
        assertNull(restored.activeNativeSnapshot(scope, "b"))
        assertNull(restored.activeNativeSnapshot(scope.copy(memberId = "other"), "a"))
        assertNull(restored.activeNativeSnapshot(scope.copy(sessionGeneration = 8L), "a"))
        for (expected in snapshots) {
            val id = expected.transactionId
            recoverQuickEditHead(restored, scope, { error("기기 편집은 재조회하지 않습니다") }) { item, _ ->
                assertTrue(item.requiresNativeQuickEdit)
                assertEquals(id, item.transactionId)
                assertTrue(!item.toString().contains(requireNotNull(expected.nativeQuickEdit).value))
                true
            }
            assertEquals(expected, restored.activeNativeSnapshot(scope, id))
            restored.complete(scope, id)
            assertNull(restored.activeNativeSnapshot(scope, id))
        }
    }

    @Test fun `사라진 창은 선두를 다시 획득하고 열린 창은 한 번만 읽고 그대로 둔다`() = runTest {
        val store = MemoryStore()
        var missing = false
        val queue = QuickEditPendingQueue(store, needsRecovery = { actor, id -> actor == scope && id == "a" && missing })
        assertEquals("a", queue.enqueueAndAcquireIfIdle(scope, "a").acquiredHead?.transactionId)
        assertNull(queue.enqueueAndAcquireIfIdle(scope, "b").acquiredHead)
        missing = true
        assertEquals("a", queue.enqueueAndAcquireIfIdle(scope, "c").acquiredHead?.transactionId)
        assertEquals("a", queue.acquireHead(scope)?.transactionId)
        assertEquals(listOf("a", "b", "c"), store.state.entries.map { it.transactionId })
        assertEquals(4, store.loadCount)
        assertEquals(3, store.replaceCount)
    }

    @Test fun `만료된 접근권한과 삭제·수입 거래는 넘기고 다음 지출의 저장된 태그와 원본 알림을 표시한다`() = runTest {
        val queue = QuickEditPendingQueue(MemoryStore())
        val skipped = listOf("forbidden", "missing", "deleted", "income")
        skipped.forEach { queue.enqueue(scope, it) }
        val expense = snapshot("active").copy(memo = "실제 메모", tags = listOf("가족 여행"), aggregateVersion = 4)
        queue.enqueue(scope, "active", expense, "observation-a")
        val queried = mutableListOf<String>()
        val shown = mutableListOf<String>()
        val result = recoverQuickEditHead(queue, scope, { id ->
            queried += id
            when (id) {
                "forbidden" -> LedgerTransactionQueryResult.Forbidden
                "missing" -> LedgerTransactionQueryResult.NotFound
                "deleted" -> LedgerTransactionQueryResult.Success(snapshot(id).toLedgerSnapshot().copy(lifecycleState = "deleted"))
                "income" -> LedgerTransactionQueryResult.Success(snapshot(id).toLedgerSnapshot().copy(transactionType = "income"))
                else -> error("이미 받은 스냅샷을 재조회했습니다")
            }
        }) { item, observationId ->
            shown += item.transactionId
            assertEquals("observation-a", observationId)
            assertEquals(4, item.aggregateVersion)
            assertEquals("실제 메모", item.memo)
            assertEquals(listOf("가족 여행"), item.tags)
            true
        }
        assertEquals(QuickEditRecovery.IDLE, result)
        assertEquals(skipped, queried)
        assertEquals(listOf("active"), shown)
        queue.complete(scope, "active")
        assertNull(queue.acquireHead(scope))
    }

    @Test fun `표시 실패는 재시도할 때까지 같은 첫 거래를 유지하고 뒤의 거래가 추월하지 않는다`() = runTest {
        val queue = QuickEditPendingQueue(MemoryStore())
        queue.enqueue(scope, "first", snapshot("first"))
        queue.enqueue(scope, "next", snapshot("next"))
        val shown = mutableListOf<String>()
        suspend fun recover(canLaunch: Boolean) =
            recoverQuickEditHead(queue, scope, { error("스냅샷 있음") }) { item, _ ->
                shown += item.transactionId
                canLaunch
            }

        assertEquals(QuickEditRecovery.RETRY, recover(false))
        assertEquals(QuickEditRecovery.IDLE, recover(true))
        assertEquals(QuickEditRecovery.IDLE, recover(true))
        assertEquals(listOf("first", "first"), shown)
        queue.complete(scope, "first")
        assertEquals(QuickEditRecovery.IDLE, recover(true))
        assertEquals(listOf("first", "first", "next"), shown)
    }

    @Test fun `다른 거래의 스냅샷은 표시하지 않고 원거래를 확인하며 계약 오류는 자동 반복하지 않는다`() = runTest {
        val queue = QuickEditPendingQueue(MemoryStore())
        queue.enqueue(scope, "expected", snapshot("other"), "original")
        val failure = recoverQuickEditHead(queue, scope, { id ->
            assertEquals("expected", id)
            LedgerTransactionQueryResult.ContractFailure("TRANSACTION_ID_MISMATCH")
        }) { _, _ -> error("잘못된 스냅샷 표시") }
        assertEquals(QuickEditRecovery.IDLE, failure)
        assertEquals("expected", queue.acquireHead(scope)?.transactionId)
    }

    @Test fun `스냅샷 없는 이전 거래의 조회 실패는 worker 재시도로 이어지고 같은 head를 표시한다`() = runTest {
        val queue = QuickEditPendingQueue(MemoryStore())
        queue.enqueue(scope, "transaction-old")
        val first = recoverQuickEditHead(queue, scope, { LedgerTransactionQueryResult.RetryableFailure("TIMEOUT") },
            { _, _ -> error("조회를 완료하기 전에는 표시할 수 없습니다") })
        assertEquals(QuickEditRecovery.RETRY, first)
        val shown = mutableListOf<String>()
        val next = recoverQuickEditHead(queue, scope, { id ->
            LedgerTransactionQueryResult.Success(snapshot(id).toLedgerSnapshot())
        }, { value, _ -> shown.add(value.transactionId) })
        assertEquals(QuickEditRecovery.IDLE, next)
        assertEquals(listOf("transaction-old"), shown)
    }

    @Test fun `이전 세대의 늦은 FIFO 작업은 새 세대 항목을 삭제하거나 재삽입하지 못한다`() = runTest {
        val store = MemoryStore()
        val queue = QuickEditPendingQueue(store)
        queue.enqueue(scope, "old")
        queue.purge(scope)
        assertEquals(false, queue.enqueue(scope, "old"))
        val next = scope.copy(sessionGeneration = scope.sessionGeneration + 1)
        assertTrue(queue.enqueue(next, "new"))
        queue.complete(scope, "old")
        queue.releaseLease(scope, "old")
        assertNull(queue.acquireHead(scope))
        assertEquals("new", store.state.entries.single().transactionId)
    }

    @Test
    fun `새 snapshot을 저장하면서 idle head를 한 번의 저장으로 획득한다`() = runTest {
        val store = MemoryStore()
        val queue = QuickEditPendingQueue(store)
        val snapshot = snapshot("transaction-fast")

        val result = queue.enqueueAndAcquireIfIdle(
            scope = scope,
            transactionId = "transaction-fast",
            snapshot = snapshot,
            observationId = "observation.android.fast"
        )

        assertTrue(result.accepted)
        assertEquals("transaction-fast", result.acquiredHead?.transactionId)
        assertEquals(snapshot, result.acquiredHead?.snapshot)
        assertEquals("transaction-fast", store.state.activeTransactionId)
        assertEquals(1, store.replaceCount)
    }

    @Test
    fun `같은 거래를 중복 없이 FIFO로 한 개씩 lease한다`() = runTest {
        val store = MemoryStore()
        var now = 100L
        val queue = QuickEditPendingQueue(store) { now++ }
        queue.enqueue(scope, "transaction-a")
        queue.enqueue(scope, "transaction-a")
        queue.enqueue(scope, "transaction-b")

        assertEquals("transaction-a", queue.acquireHead(scope)?.transactionId)
        assertNull(queue.acquireHead(scope))

        queue.complete(scope, "transaction-a")
        assertEquals("transaction-b", queue.acquireHead(scope)?.transactionId)
        assertEquals(listOf("transaction-b"), store.state.entries.map { it.transactionId })
        assertEquals(3L, store.state.nextSequence)
    }

    @Test
    fun `프로세스 복구는 사라진 창만 한 번 읽어 복구하고 실패한 선두와 후속 순서를 보존한다`() = runTest {
        val store = MemoryStore()
        val queue = QuickEditPendingQueue(store)
        queue.enqueue(scope, "transaction-a", snapshot("transaction-a"))
        queue.enqueue(scope, "transaction-b")
        queue.acquireHead(scope)

        val registry = QuickEditPresentationRegistry({ 0L })
        val restarted = QuickEditPendingQueue(store, needsRecovery = registry::needsRecovery)
        val writes = store.replaceCount
        val reads = store.loadCount
        assertEquals("transaction-a", restarted.acquireHead(scope)?.snapshot?.transactionId)
        assertEquals(reads + 1, store.loadCount)
        assertEquals(writes, store.replaceCount)
        registry.beginLaunch(scope, "transaction-a")
        assertNull(restarted.acquireHead(scope))
        val owner = object : QuickEditPresentationOwner {
            override val isQuickEditAlive = true
            override val isQuickEditVisible = true
        }
        registry.created(scope, "transaction-a", owner)
        registry.started(scope, "transaction-a", owner)
        assertNull(restarted.enqueueAndAcquireIfIdle(scope, "transaction-c").acquiredHead)

        registry.destroyed(scope, "transaction-a", owner, changingConfigurations = false)
        restarted.releaseLease(scope, "transaction-a")
        assertNull(store.state.activeTransactionId)
        assertEquals("transaction-a", restarted.acquireHead(scope)?.transactionId)
        restarted.complete(scope, "transaction-a")
        assertEquals("transaction-b", restarted.acquireHead(scope)?.transactionId)
    }

    @Test
    fun `다른 session generation은 이전 queue를 표시하지 않는다`() = runTest {
        val store = MemoryStore()
        val queue = QuickEditPendingQueue(store)
        queue.enqueue(scope, "transaction-a")

        val nextScope = scope.copy(sessionGeneration = 8L)

        assertNull(queue.acquireHead(nextScope))
        assertTrue(store.state.entries.isEmpty())
    }

    @Test
    fun `서버 snapshot을 FIFO entry에 보존하고 기존 ID 전용 entry도 나중에 보강한다`() = runTest {
        val store = MemoryStore()
        val queue = QuickEditPendingQueue(store)
        val snapshot = snapshot("transaction-a")

        queue.enqueue(scope, "transaction-a")
        queue.enqueue(scope, "transaction-a", snapshot)

        assertEquals(snapshot, queue.acquireHead(scope)?.snapshot)
        assertEquals(1, store.state.entries.size)
        assertEquals(2L, store.state.nextSequence)
    }

    @Test
    fun `observation id is retained when an existing entry is enriched`() = runTest {
        val store = MemoryStore()
        val queue = QuickEditPendingQueue(store)

        queue.enqueue(scope, "transaction-a")
        queue.enqueue(
            scope = scope,
            transactionId = "transaction-a",
            observationId = "observation.android.queue"
        )

        assertEquals(
            "observation.android.queue",
            queue.acquireHead(scope)?.observationId
        )
        assertEquals(1, store.state.entries.size)
    }

    @Test
    fun `이전 화면의 늦은 완료는 다음 거래의 active lease를 해제하지 않는다`() = runTest {
        val store = MemoryStore()
        val queue = QuickEditPendingQueue(store)
        queue.enqueue(scope, "a")
        queue.enqueue(scope, "b")
        queue.acquireHead(scope)
        queue.complete(scope, "a")
        assertEquals("b", queue.acquireHead(scope)?.transactionId)
        queue.complete(scope, "a")
        assertEquals("b", store.state.activeTransactionId)
        assertNull(queue.acquireHead(scope))
    }

    private fun snapshot(transactionId: String) = CaptureQuickEditSnapshot(
        transactionId = transactionId,
        merchant = "가맹점",
        amountInWon = 10_000,
        accountingDate = "2026-07-23",
        localTime = "19:00",
        categoryId = "etc",
        memo = "",
        aggregateVersion = 1
    )
}

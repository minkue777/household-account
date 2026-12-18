package com.household.account.quickedit

import com.household.account.ledger.HouseholdCommandClient
import com.household.account.ledger.HouseholdCommandEnvelopeV1
import com.household.account.ledger.HouseholdCommandKind
import com.household.account.ledger.HouseholdCommandResult
import com.household.account.ledger.NativeQuickEditGrant
import com.household.account.paymentcapture.CaptureSessionScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class QuickEditCommandOutboxTest {
    private class MemoryStore : QuickEditCommandOutboxStore {
        var entries: List<QuickEditCommandOutboxEntry> = emptyList()
        var unrecoverableLossNotificationPending = false

        var loadCalls = 0
        override fun load(): List<QuickEditCommandOutboxEntry> { loadCalls++; return entries }

        override fun replace(entries: List<QuickEditCommandOutboxEntry>) {
            this.entries = entries
        }

        override fun clear() {
            entries = emptyList()
            unrecoverableLossNotificationPending = false
        }

        override fun hasUnrecoverableLossNotificationPending(): Boolean =
            unrecoverableLossNotificationPending

        override fun acknowledgeUnrecoverableLossNotification() {
            unrecoverableLossNotificationPending = false
        }
    }

    private class RecordingClient(
        private val results: ArrayDeque<HouseholdCommandResult>
    ) : HouseholdCommandClient {
        val envelopes = mutableListOf<HouseholdCommandEnvelopeV1>()

        override suspend fun execute(
            envelope: HouseholdCommandEnvelopeV1
        ): HouseholdCommandResult {
            envelopes += envelope
            return results.removeFirst()
        }
    }

    private val scope = CaptureSessionScope("household-1", "member-1", 7L)

    @Test fun `기기 편집의 모든 명령은 재시작 뒤에도 같은 명령 본문과 별도의 전송 권한을 사용한다`() = runTest {
        for (kind in listOf(HouseholdCommandKind.UPDATE, HouseholdCommandKind.DELETE, HouseholdCommandKind.SPLIT,
            HouseholdCommandKind.REQUEST_HOUSEHOLD_NOTIFICATION)) {
            val store = MemoryStore()
            val outbox = QuickEditCommandOutbox(store)
            val token = NativeQuickEditToken.generate()
            val command = HouseholdCommandEnvelopeV1.create(
                scope.householdId, kind, mapOf("transactionId" to "tx", "expectedVersion" to 1)
            )
            val authorized = command.copy(nativeQuickEdit = NativeQuickEditGrant(token, scope.memberId))
            assertFalse(outbox.enqueue(scope.copy(memberId = "other"), "tx", authorized))
            assertTrue(outbox.enqueue(scope, "tx", authorized))
            assertFalse(outbox.enqueue(scope, "tx", command))
            assertFalse(store.entries.single().toString().contains(token.value))
            store.entries = QuickEditCommandOutboxJsonCodec.decode(QuickEditCommandOutboxJsonCodec.encode(store.entries))
            val client = RecordingClient(ArrayDeque(listOf(
                HouseholdCommandResult.RetryableFailure("TIMEOUT"), HouseholdCommandResult.Succeeded(null)
            )))
            QuickEditCommandOutbox(store).deliverPending(scope.copy(sessionGeneration = 8L), client)
            assertTrue(client.envelopes.isEmpty())
            QuickEditCommandOutbox(store).deliverPending(scope, client)
            QuickEditCommandOutbox(store).deliverPending(scope, client)
            assertEquals(listOf(authorized, authorized), client.envelopes)
            val wire = client.envelopes.last().toMap()
            assertEquals(command.toMap(), wire - "nativeQuickEdit")
            assertEquals(mapOf("memberId" to scope.memberId, "transactionId" to "tx", "token" to token.value),
                wire["nativeQuickEdit"])
            assertTrue(store.entries.isEmpty())
        }
    }

    @Test fun `복구 판정은 같은 세대의 미전송과 실패 및 저장 손상을 한 번에 확인한다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        outbox.enqueue(scope, "transaction-1", envelope("terminal"))
        store.loadCalls = 0
        outbox.deliverPending(scope, RecordingClient(ArrayDeque(listOf(HouseholdCommandResult.Rejected("NOT_ALLOWED")))))
        assertTrue(store.loadCalls <= 2)
        outbox.enqueue(scope, "transaction-2", envelope("pending", "transaction-2"))
        store.unrecoverableLossNotificationPending = true
        store.loadCalls = 0
        val outcome = outbox.pendingOutcome(scope)
        assertEquals(1, store.loadCalls)
        assertEquals(1, outcome.pendingCount)
        assertEquals(2, outcome.failureNotificationPendingCount)
        assertEquals("transaction-1", outcome.failuresAwaitingNotification.single().transactionId)
        assertTrue(outcome.requiresWorkerRetry)
    }

    @Test fun `서버 응답이 없으면 다음 명령보다 먼저 같은 수정 요청을 재전송한다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        val first = envelope("timeout")
        val second = envelope("second", "transaction-2")
        outbox.enqueue(scope, "transaction-1", first)
        outbox.enqueue(scope, "transaction-2", second)
        val attempts = mutableListOf<HouseholdCommandEnvelopeV1>()
        val client = object : HouseholdCommandClient {
            override suspend fun execute(envelope: HouseholdCommandEnvelopeV1): HouseholdCommandResult {
                attempts += envelope
                if (attempts.size == 1) awaitCancellation()
                return HouseholdCommandResult.Succeeded(emptyMap<String, Any>())
            }
        }

        val timedOut = outbox.flush(scope, client)
        assertTrue(timedOut.requiresWorkerRetry)
        assertEquals(2, timedOut.pendingCount)
        assertTrue(timedOut.failuresAwaitingNotification.isEmpty())
        assertEquals(listOf(first), attempts)
        val retried = QuickEditCommandOutbox(store).flush(scope, client)
        assertFalse(retried.requiresWorkerRetry)
        assertEquals(listOf(first, first, second), attempts)
        assertTrue(store.entries.isEmpty())
    }

    @Test fun `전송 작업 취소는 영구 실패 알림을 만들지 않으며 다음 작업이 같은 명령을 처리한다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        val command = envelope("cancel")
        outbox.enqueue(scope, "transaction-1", command)
        val started = CompletableDeferred<Unit>()
        val attempt = async {
            outbox.flush(scope, object : HouseholdCommandClient {
                override suspend fun execute(envelope: HouseholdCommandEnvelopeV1): HouseholdCommandResult {
                    started.complete(Unit)
                    awaitCancellation()
                }
            })
        }
        started.await()
        attempt.cancelAndJoin()
        val retry = RecordingClient(ArrayDeque(listOf(HouseholdCommandResult.Succeeded(emptyMap<String, Any>()))))
        val outcome = outbox.flush(scope, retry)
        assertEquals(listOf(command), retry.envelopes)
        assertFalse(outcome.requiresWorkerRetry)
        assertTrue(store.entries.isEmpty())
    }

    @Test fun `거절된 명령과 응답 형식 오류는 따로 통지하고 나머지 명령은 한 번만 전달한다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        val denied = envelope("denied")
        val malformed = envelope("malformed", "transaction-2")
        val valid = envelope("valid", "transaction-3")
        outbox.enqueue(scope, "transaction-1", denied)
        outbox.enqueue(scope, "transaction-2", malformed)
        outbox.enqueue(scope, "transaction-3", valid)
        val client = RecordingClient(ArrayDeque(listOf(
            HouseholdCommandResult.Rejected("PERMISSION_DENIED"),
            HouseholdCommandResult.ContractFailure("MISSING_RESULT"),
            HouseholdCommandResult.Succeeded(emptyMap<String, Any>())
        )))
        val result = outbox.flush(scope, client)
        assertEquals(0, result.pendingCount)
        assertEquals(listOf("PERMISSION_DENIED", "MISSING_RESULT"), result.failuresAwaitingNotification.map { it.terminalCode })

        outbox.markFailureNotificationDelivered(denied.commandId)
        val reopened = QuickEditCommandOutbox(store)
        val remaining = reopened.flush(scope, client)
        assertTrue(remaining.requiresWorkerRetry)
        assertEquals(malformed, remaining.failuresAwaitingNotification.single().envelope)
        reopened.markFailureNotificationDelivered(malformed.commandId)
        assertFalse(reopened.flush(scope, client).requiresWorkerRetry)
        assertEquals(listOf(denied, malformed, valid), client.envelopes)
        assertTrue(store.entries.isEmpty())
    }

    @Test fun `쉼표를 포함한 태그 한 개와 개별 태그 두 개의 명령을 각각 한 번 저장한다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        fun tagCommand(tags: List<String>, reverseFields: Boolean = false): HouseholdCommandEnvelopeV1 {
            val fields = listOf("transactionId" to "transaction-1", "expectedVersion" to 1,
                "patch" to mapOf("tags" to tags))
            val payload = (if (reverseFields) fields.reversed() else fields).toMap()
            val kind = HouseholdCommandKind.UPDATE
            return HouseholdCommandEnvelopeV1.create(scope.householdId, kind, payload, quickEditOperationId(kind, payload))
        }
        val combined = tagCommand(listOf("봄, 여름"))
        val separate = tagCommand(listOf("봄", "여름"))
        assertTrue(outbox.enqueue(scope, "transaction-1", combined))
        assertTrue(outbox.enqueue(scope, "transaction-1", separate))
        assertTrue(outbox.enqueue(scope, "transaction-1", tagCommand(listOf("봄", "여름"), reverseFields = true)))
        assertEquals(listOf(combined, separate), store.entries.map { it.envelope })
    }

    @Test fun `앱 업데이트 뒤 기존 태그 요청의 서버 ID는 보존하고 다른 태그 요청은 허용한다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        val kind = HouseholdCommandKind.UPDATE
        fun payload(tags: List<String>) = mapOf("transactionId" to "transaction-1", "expectedVersion" to 1,
            "patch" to mapOf("tags" to tags))
        val first = payload(listOf("봄, 여름"))
        val second = payload(listOf("봄", "여름"))
        val oldId = java.util.UUID.nameUUIDFromBytes("transaction-1|1|${kind.wireName}|$first".toByteArray()).toString()
        fun command(body: Map<String, Any>, id: String = quickEditOperationId(kind, body)) =
            HouseholdCommandEnvelopeV1.create(scope.householdId, kind, body, id)
        val old = command(first, oldId)
        val next = command(second)
        assertTrue(outbox.enqueue(scope, "transaction-1", old))
        assertTrue(outbox.enqueue(scope, "transaction-1", command(first)))
        assertTrue(outbox.enqueue(scope, "transaction-1", next))
        assertEquals(listOf(old, next), store.entries.map { it.envelope })
    }

    @Test
    fun `암호화 commit 뒤 일시 실패를 같은 command id와 idempotency key로 재시도한다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store) { 100L }
        val envelope = envelope("operation-1")
        val client = RecordingClient(
            ArrayDeque(
                listOf(
                    HouseholdCommandResult.RetryableFailure("SERVER_UNAVAILABLE"),
                    HouseholdCommandResult.Succeeded(emptyMap<String, Any?>())
                )
            )
        )

        assertTrue(outbox.enqueue(scope, "transaction-1", envelope))
        assertEquals(listOf(envelope), store.entries.map { it.envelope })

        assertEquals(1, outbox.flush(scope, client).pendingCount)
        assertEquals(0, outbox.flush(scope, client).pendingCount)
        assertEquals(emptyList<QuickEditCommandOutboxEntry>(), store.entries)
        assertEquals(listOf(envelope.commandId, envelope.commandId), client.envelopes.map { it.commandId })
        assertEquals(
            listOf(envelope.idempotencyKey, envelope.idempotencyKey),
            client.envelopes.map { it.idempotencyKey }
        )
    }

    @Test
    fun `업그레이드 전 pending 수정 삭제를 다시 접수해도 저장된 key와 재시도 시각을 보존한다`() = runTest {
        for (kind in listOf(HouseholdCommandKind.UPDATE, HouseholdCommandKind.DELETE)) {
            val store = MemoryStore()
            var now = 100L
            val outbox = QuickEditCommandOutbox(store) { now }
            val submitted = envelope("upgrade-${kind.name}").copy(command = kind)
            val legacy = submitted.copy(idempotencyKey = "android-quick-edit:upgrade-${kind.name}")
            assertTrue(outbox.enqueue(scope, "transaction-1", legacy))
            // 디스크에 저장했던 구버전 identity를 프로세스 재시작 뒤 복원합니다.
            store.entries = QuickEditCommandOutboxJsonCodec.decode(
                QuickEditCommandOutboxJsonCodec.encode(store.entries)
            )
            val stored = store.entries.single()
            now = 200L

            assertTrue(outbox.enqueue(scope, "transaction-1", submitted))
            assertEquals(listOf(stored), store.entries)
            val client = RecordingClient(ArrayDeque(listOf(
                HouseholdCommandResult.RetryableFailure("SERVER_UNAVAILABLE"),
                HouseholdCommandResult.Succeeded(emptyMap<String, Any?>())
            )))
            assertEquals(1, outbox.flush(scope, client).pendingCount)
            assertTrue(outbox.enqueue(scope, "transaction-1", submitted))
            assertEquals(listOf(stored), store.entries)
            assertEquals(0, outbox.flush(scope, client).pendingCount)
            assertEquals(listOf(legacy, legacy), client.envelopes)
            assertTrue(store.entries.isEmpty())
        }
    }

    @Test
    fun `구버전 key 호환은 같은 scope payload와 정확한 단방향 key 전환에만 허용한다`() = runTest {
        val submitted = envelope("upgrade-strict")
        val legacy = submitted.copy(idempotencyKey = "android-quick-edit:upgrade-strict")
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store) { 100L }
        assertTrue(outbox.enqueue(scope, "transaction-1", legacy))
        val stored = store.entries.single()

        assertFalse(outbox.enqueue(scope.copy(memberId = "another-member"), "transaction-1", submitted))
        assertFalse(outbox.enqueue(scope.copy(sessionGeneration = 8L), "transaction-1", submitted))
        assertFalse(outbox.enqueue(scope.copy(householdId = "another-household"), "transaction-1",
            submitted.copy(householdId = "another-household")))
        assertFalse(outbox.enqueue(scope, "transaction-2", submitted.copy(
            payload = submitted.payload + ("transactionId" to "transaction-2")
        )))
        assertFalse(outbox.enqueue(scope, "transaction-1", submitted.copy(
            payload = submitted.payload + ("expectedVersion" to 4)
        )))
        assertFalse(outbox.enqueue(scope, "transaction-1", submitted.copy(
            payload = submitted.payload + ("patch" to mapOf("memo" to "다른 수정"))
        )))
        assertFalse(outbox.enqueue(scope, "transaction-1", submitted.copy(command = HouseholdCommandKind.DELETE)))
        assertFalse(outbox.enqueue(scope, "transaction-1", submitted.copy(idempotencyKey = "unexpected-key")))
        assertEquals(listOf(stored), store.entries)

        store.entries = listOf(stored.copy(envelope = legacy.copy(idempotencyKey = "unexpected-old-key")))
        assertFalse(outbox.enqueue(scope, "transaction-1", submitted))
        store.entries = listOf(stored.copy(envelope = submitted))
        assertFalse(outbox.enqueue(scope, "transaction-1", legacy))
        for (kind in listOf(HouseholdCommandKind.SPLIT, HouseholdCommandKind.REQUEST_HOUSEHOLD_NOTIFICATION)) {
            store.entries = listOf(stored.copy(envelope = legacy.copy(command = kind)))
            assertFalse(outbox.enqueue(scope, "transaction-1", submitted.copy(command = kind)))
        }
    }

    @Test
    fun `업그레이드 후 재접수는 기존 TTL을 연장하거나 terminal 상태를 되살리지 않는다`() = runTest {
        val store = MemoryStore()
        var now = 100L
        val outbox = QuickEditCommandOutbox(store) { now }
        val submitted = envelope("upgrade-expired")
        val legacy = submitted.copy(idempotencyKey = "android-quick-edit:upgrade-expired")
        assertTrue(outbox.enqueue(scope, "transaction-1", legacy))
        now += QuickEditCommandOutbox.MAX_RETRY_WINDOW_MILLIS
        assertTrue(outbox.enqueue(scope, "transaction-1", submitted))
        val client = RecordingClient(ArrayDeque())

        assertEquals(0, outbox.flush(scope, client).pendingCount)
        assertTrue(client.envelopes.isEmpty())
        assertEquals("QUICK_EDIT_RETRY_WINDOW_EXPIRED", store.entries.single().terminalCode)
        assertEquals(legacy, store.entries.single().envelope)
        assertFalse(outbox.enqueue(scope, "transaction-1", submitted))
    }

    @Test
    fun `충돌은 알림 전까지만 needs attention으로 보존하고 알림 뒤 삭제하며 자동 재시도하지 않는다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store) { 200L }
        val envelope = envelope("operation-conflict")
        val client = RecordingClient(
            ArrayDeque(listOf(HouseholdCommandResult.Conflict(currentVersion = 8)))
        )
        outbox.enqueue(scope, "transaction-1", envelope)

        val first = outbox.flush(scope, client)

        assertEquals(0, first.pendingCount)
        assertEquals(listOf(envelope.commandId), first.failuresAwaitingNotification.map {
            it.envelope.commandId
        })
        assertEquals(QuickEditCommandDeliveryState.NEEDS_ATTENTION, store.entries.single().deliveryState)
        assertEquals("VERSION_MISMATCH", store.entries.single().terminalCode)
        assertTrue(store.entries.single().failureNotificationPending)

        outbox.markFailureNotificationDelivered(envelope.commandId)

        val second = outbox.flush(scope, client)
        assertEquals(0, second.pendingCount)
        assertTrue(second.failuresAwaitingNotification.isEmpty())
        assertEquals(1, client.envelopes.size)
        assertTrue(store.entries.isEmpty())
    }

    @Test
    fun `기존 명령이 네트워크 응답을 기다리는 동안에도 다음 명령을 즉시 저장한다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        val first = envelope("operation-slow")
        val second = envelope("operation-next", "transaction-2")
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val client = object : HouseholdCommandClient {
            override suspend fun execute(
                envelope: HouseholdCommandEnvelopeV1
            ): HouseholdCommandResult {
                started.complete(Unit)
                release.await()
                return HouseholdCommandResult.Succeeded(emptyMap<String, Any?>())
            }
        }
        outbox.enqueue(scope, "transaction-1", first)

        val flushing = async { outbox.flush(scope, client) }
        started.await()

        assertTrue(withTimeout(1_000L) {
            outbox.enqueue(scope, "transaction-2", second)
        })
        release.complete(Unit)
        flushing.await()

        assertEquals(listOf(second.commandId), store.entries.map { it.envelope.commandId })
    }

    @Test
    fun `앞 명령이 일시 실패하면 뒤 명령을 추월 전송하지 않는다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        val first = envelope("operation-first")
        val second = envelope("operation-second", "transaction-2")
        outbox.enqueue(scope, "transaction-1", first)
        outbox.enqueue(scope, "transaction-2", second)
        val client = RecordingClient(
            ArrayDeque(
                listOf(
                    HouseholdCommandResult.RetryableFailure("SERVER_UNAVAILABLE"),
                    HouseholdCommandResult.Succeeded(emptyMap<String, Any?>()),
                    HouseholdCommandResult.Succeeded(emptyMap<String, Any?>())
                )
            )
        )

        val firstAttempt = outbox.flush(scope, client)

        assertEquals(2, firstAttempt.pendingCount)
        assertEquals(listOf(first.commandId), client.envelopes.map { it.commandId })

        val secondAttempt = outbox.flush(scope, client)
        assertEquals(0, secondAttempt.pendingCount)
        assertEquals(
            listOf(first.commandId, first.commandId, second.commandId),
            client.envelopes.map { it.commandId }
        )
    }

    @Test
    fun `72시간 재시도 창이 지나면 알림 전 확인 필요 상태로 전환하고 알림 뒤 삭제한다`() = runTest {
        val store = MemoryStore()
        var now = 0L
        val outbox = QuickEditCommandOutbox(store) { now }
        val envelope = envelope("operation-expired")
        outbox.enqueue(scope, "transaction-1", envelope)
        now = QuickEditCommandOutbox.MAX_RETRY_WINDOW_MILLIS
        val client = RecordingClient(ArrayDeque())

        val outcome = outbox.flush(scope, client)

        assertEquals(0, outcome.pendingCount)
        assertTrue(client.envelopes.isEmpty())
        assertEquals(QuickEditCommandDeliveryState.NEEDS_ATTENTION, store.entries.single().deliveryState)
        assertEquals("QUICK_EDIT_RETRY_WINDOW_EXPIRED", store.entries.single().terminalCode)
        assertTrue(store.entries.single().failureNotificationPending)

        outbox.markFailureNotificationDelivered(envelope.commandId)

        assertTrue(store.entries.isEmpty())
    }

    @Test
    fun `다른 session 명령은 현재 actor로 전송하거나 삭제하지 않는다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        val envelope = envelope("operation-session")
        outbox.enqueue(scope, "transaction-1", envelope)
        val client = RecordingClient(ArrayDeque())

        val outcome = outbox.flush(scope.copy(sessionGeneration = 8L), client)

        assertEquals(0, outcome.pendingCount)
        assertTrue(client.envelopes.isEmpty())
        assertEquals(listOf(envelope), store.entries.map { it.envelope })
    }

    @Test
    fun `client 예외는 명령을 잃지 않고 retryable pending으로 유지한다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        val envelope = envelope("operation-exception")
        outbox.enqueue(scope, "transaction-1", envelope)
        val throwingClient = object : HouseholdCommandClient {
            override suspend fun execute(
                envelope: HouseholdCommandEnvelopeV1
            ): HouseholdCommandResult = error("network failure")
        }

        val outcome = outbox.flush(scope, throwingClient)

        assertEquals(1, outcome.pendingCount)
        assertEquals(QuickEditCommandDeliveryState.PENDING, store.entries.single().deliveryState)
        assertEquals(envelope, store.entries.single().envelope)
    }

    @Test
    fun `같은 명령은 한 번만 저장하고 terminal 명령을 새 접수로 오인하지 않는다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store) { 300L }
        val envelope = envelope("operation-deduplicated")

        assertTrue(outbox.enqueue(scope, "transaction-1", envelope))
        assertTrue(outbox.enqueue(scope, "transaction-1", envelope))
        assertEquals(1, store.entries.size)

        val client = RecordingClient(
            ArrayDeque(listOf(HouseholdCommandResult.Rejected("NOT_FOUND")))
        )
        outbox.flush(scope, client)

        assertFalse(outbox.enqueue(scope, "transaction-1", envelope))
        assertEquals(1, store.entries.size)
    }

    @Test
    fun `표시 거래와 Ledger payload 거래가 다르면 command를 접수하지 않는다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)

        assertFalse(
            outbox.enqueue(
                scope,
                "different-transaction",
                envelope("operation-mismatched-transaction")
            )
        )
        assertTrue(store.entries.isEmpty())
    }

    @Test
    fun `세션 전환 purge는 진행 중인 전송이 끝난 뒤 반환하고 기존 명령을 모두 제거한다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        val envelope = envelope("operation-session-transition")
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val client = object : HouseholdCommandClient {
            override suspend fun execute(
                envelope: HouseholdCommandEnvelopeV1
            ): HouseholdCommandResult {
                started.complete(Unit)
                release.await()
                return HouseholdCommandResult.Succeeded(emptyMap<String, Any?>())
            }
        }
        outbox.enqueue(scope, "transaction-1", envelope)

        val flushing = async { outbox.flush(scope, client) }
        started.await()
        val purging = async { outbox.purgeForSessionTransition() }

        assertFalse(purging.isCompleted)

        release.complete(Unit)
        flushing.await()
        purging.await()

        assertTrue(store.entries.isEmpty())
    }

    @Test
    fun `72시간 직전의 pending 명령은 같은 envelope로 전송한다`() = runTest {
        val store = MemoryStore()
        var now = 0L
        val outbox = QuickEditCommandOutbox(store) { now }
        val envelope = envelope("operation-before-expiry")
        outbox.enqueue(scope, "transaction-1", envelope)
        now = QuickEditCommandOutbox.MAX_RETRY_WINDOW_MILLIS - 1L
        val client = RecordingClient(
            ArrayDeque(listOf(HouseholdCommandResult.Succeeded(emptyMap<String, Any?>())))
        )

        val outcome = outbox.flush(scope, client)

        assertEquals(0, outcome.pendingCount)
        assertEquals(listOf(envelope), client.envelopes)
        assertTrue(store.entries.isEmpty())
    }

    @Test
    fun `복호화 불가 진단은 알림 확인 전까지 보존하고 session purge에서 제거한다`() = runTest {
        val store = MemoryStore().apply {
            unrecoverableLossNotificationPending = true
        }
        val outbox = QuickEditCommandOutbox(store)

        assertTrue(outbox.hasUnrecoverableLossNotificationPending())
        outbox.acknowledgeUnrecoverableLossNotification()
        assertFalse(outbox.hasUnrecoverableLossNotificationPending())

        store.unrecoverableLossNotificationPending = true
        outbox.purgeForSessionTransition()
        assertFalse(outbox.hasUnrecoverableLossNotificationPending())
    }

    @Test
    fun `실패 알림이 전달되지 않았으면 서버 pending이 없어도 Worker 재시도를 유지한다`() {
        val awaitingNotification = QuickEditCommandFlushOutcome(
            pendingCount = 0,
            failuresAwaitingNotification = emptyList(),
            failureNotificationPendingCount = 1
        )
        val fullyDelivered = QuickEditCommandFlushOutcome(
            pendingCount = 0,
            failuresAwaitingNotification = emptyList(),
            failureNotificationPendingCount = 0
        )

        assertTrue(awaitingNotification.requiresWorkerRetry)
        assertFalse(fullyDelivered.requiresWorkerRetry)
    }

    @Test
    fun `QuickEdit 전달 어댑터는 기존 Ledger 편집 command 외 업무를 접수하지 않는다`() = runTest {
        val store = MemoryStore()
        val outbox = QuickEditCommandOutbox(store)
        val unrelated = HouseholdCommandEnvelopeV1(
            commandId = "android:unrelated",
            idempotencyKey = "android-quick-edit:unrelated",
            householdId = scope.householdId,
            command = HouseholdCommandKind.REGISTER_NOTIFICATION_ENDPOINT,
            payload = emptyMap()
        )

        assertFalse(outbox.enqueue(scope, "transaction-1", unrelated))
        assertTrue(store.entries.isEmpty())
    }

    private fun envelope(
        operationId: String,
        transactionId: String = "transaction-1"
    ) = HouseholdCommandEnvelopeV1.create(
        householdId = scope.householdId,
        command = HouseholdCommandKind.UPDATE,
        payload = mapOf(
            "transactionId" to transactionId,
            "expectedVersion" to 3,
            "patch" to mapOf("memo" to "수정 메모")
        ),
        operationId = operationId
    )
}

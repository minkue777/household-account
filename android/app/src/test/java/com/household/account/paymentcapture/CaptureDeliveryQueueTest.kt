package com.household.account.paymentcapture

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class CaptureDeliveryQueueTest {
    private class MemoryStore : CaptureQueueStore {
        var entries = emptyList<QueuedCapture>()
        var replaceCalls = 0
        var loadCalls = 0
        override fun load(): List<QueuedCapture> { loadCalls++; return entries }
        override fun replace(entries: List<QueuedCapture>) {
            replaceCalls++
            this.entries = entries
        }
        override fun clear() {
            entries = emptyList()
        }
    }

    private val scope = CaptureSessionScope("household-1", "member-1", 3L)

    @Test fun `원문별 임시 권한은 중복 판정과 분리하고 재시작 뒤에도 같은 값으로 전송한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store, requestNativeQuickEdit = { true })
        val raw = rawEnvelope(".first")
        val batch = listOf(raw, rawEnvelope(".second"), combinedEnvelope())
        queue.enqueueAll(scope, batch)
        val original = store.entries.map { it.envelope }
        val tokens = original.filterIsInstance<RawNotificationEnvelopeV1>().map { requireNotNull(it.nativeQuickEdit) }
        assertEquals(2, tokens.distinct().size)
        tokens.forEachIndexed { index, token ->
            assertTrue(token.value.matches(Regex("[0-9a-f]{64}")))
            assertFalse(original[index].toString().contains(token.value))
            assertEquals(token.value, original[index].toMap()["nativeQuickEdit"])
        }
        assertFalse(original.last().toMap().containsKey("nativeQuickEdit"))
        store.entries = store.entries.map { it.copy(envelope = decodeCaptureDeliveryEnvelope(it.envelope.toJson())) }
        val reopened = CaptureDeliveryQueue(store, requestNativeQuickEdit = { true })
        assertEquals(CaptureBatchEnqueueResult.Accepted(emptyList()), reopened.enqueueAll(scope, batch))
        assertTrue(reopened.enqueueAll(scope, listOf(raw.copy(packageName = "other.app"))) is CaptureBatchEnqueueResult.PayloadConflict)
        val delivered = mutableListOf<CaptureDeliveryEnvelope>()
        reopened.flush(scope, object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
                delivered += envelope
                return CaptureSubmissionReceipt("terminal", null, null)
            }
        })
        assertEquals(original, delivered)
        val disabled = MemoryStore()
        CaptureDeliveryQueue(disabled, requestNativeQuickEdit = { false }).enqueueAll(scope, listOf(raw))
        assertFalse(disabled.entries.single().envelope.toMap().containsKey("nativeQuickEdit"))
    }

    @Test fun `웹 편집 요청은 로컬 완료 후에만 반환하며 네이티브 편집에 넣지 않는다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store)
        val batch = listOf(rawEnvelope(".approved"), rawEnvelope(".cancelled"))
        queue.enqueueAll(scope, batch)
        val client = object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope) =
                CaptureSubmissionReceipt("terminal", null, null, quickEditPending = envelope == batch.first())
        }
        val outcome = queue.flush(scope, client)
        assertEquals(setOf(batch.first().observationId), outcome.pendingWebEdits)
        assertTrue(outcome.followUps.isEmpty())
        assertTrue(store.entries.isEmpty())
        assertTrue(queue.flush(scope, client).pendingWebEdits.isEmpty())
    }

    @Test fun `일괄 제출은 완료 시 최신 목록을 보존하고 바뀌지 않은 재시도는 다시 쓰지 않는다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store)
        val batch = (1..6).map { rawEnvelope(".item$it") }
        queue.enqueueAll(scope, batch)
        store.loadCalls = 0
        val result = queue.flush(scope, object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope) =
                CaptureSubmissionReceipt("partial-retryable", CaptureBranchReceipt("retryableFailure", retryable = true), null)
        })
        assertEquals(batch.size, result.retainedCount)
        assertEquals(batch, store.entries.map { it.envelope })
        assertEquals(1, store.replaceCalls)
        assertTrue(store.loadCalls <= batch.size + 2)
    }

    @Test fun `전환 실패로 같은 세대가 재개돼도 폐기 전 대기열을 다시 보내지 않는다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store)
        val first = rawEnvelope(".a")
        val second = rawEnvelope(".b")
        queue.enqueueAll(scope, listOf(first, second))
        val requests = mutableListOf<CaptureDeliveryEnvelope>()
        queue.flush(scope, object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
                requests += envelope
                queue.purgeForSessionTransition(scope)
                queue.resumeAfterFailedTransition(scope)
                queue.enqueueAll(scope, listOf(first))
                return CaptureSubmissionReceipt("terminal", null, null)
            }
        })
        assertEquals(listOf(first), requests)
        assertEquals(listOf(first), store.entries.map { it.envelope })
    }

    @Test fun `동일 원문으로 지출 생성이 확인된 알림만 진단 재전송을 생략한다`() = runTest {
        val created = rawEnvelope(".created")
        val ignored = rawEnvelope(".ignored")
        val partial = rawEnvelope(".partial")
        val offline = rawEnvelope(".offline")
        val store = MemoryStore()
        val failures = mutableMapOf<String, CaptureDeliveryFailure>()
        val candidate = RawNotificationCandidateFactory.create(
            RegisteredNotificationSource.SMS,
            RawNotificationSnapshot(
                java.time.Instant.parse(created.notification.postedAt).toEpochMilli(),
                created.notification.title, "", "", created.notification.textLines
            )
        ).single()
        val outcome = enqueueAndSubmitCaptureBatch(
            CaptureDeliveryQueue(store), scope, listOf(created, ignored, partial, offline),
            object : CaptureSubmissionClient {
                override suspend fun submit(envelope: CaptureDeliveryEnvelope) = when (envelope) {
                    created -> CaptureSubmissionReceipt("terminal", CaptureBranchReceipt("created", "tx1", 1), null)
                    ignored -> CaptureSubmissionReceipt("terminal", null, null)
                    partial -> CaptureSubmissionReceipt("partial-retryable",
                        CaptureBranchReceipt("created", "tx2", 1), CaptureBranchReceipt("retryableFailure", retryable = true))
                    else -> throw java.io.IOException("offline")
                }
            },
            onFailure = { failures[it.observationId] = it }
        )
        assertEquals(listOf(created.observationId, partial.observationId), outcome?.followUps?.map { it.observationId })
        assertTrue(outcome.canSkipPaymentDiagnostic(candidate, created, null))
        assertFalse(outcome.canSkipPaymentDiagnostic(candidate, ignored, null))
        assertFalse(outcome.canSkipPaymentDiagnostic(candidate, partial, failures.getValue(partial.observationId)))
        assertFalse(outcome.canSkipPaymentDiagnostic(candidate, offline, failures.getValue(offline.observationId)))
        assertFalse(outcome.canSkipPaymentDiagnostic(candidate.copy(origin = RawNotificationCandidateOrigin.KAKAO_FALLBACK), created, null))
        assertFalse(outcome.canSkipPaymentDiagnostic(candidate.copy(textLines = candidate.textLines + "추가 원문"), created, null))
        assertEquals(listOf(partial, offline), store.entries.map { it.envelope })
    }

    @Test fun `동일 배치의 첫 거래만 빠른 편집 저장에 실패하면 그 거래만 재시작 후 재전송한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store)
        val first = rawEnvelope(".first")
        val second = rawEnvelope(".second")
        val submitted = mutableListOf<CaptureDeliveryEnvelope>()
        val failures = mutableListOf<CaptureDeliveryFailure>()
        val client = object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
                submitted += envelope
                val id = if (envelope == first) "tx-first" else "tx-second"
                return CaptureSubmissionReceipt("terminal", CaptureBranchReceipt("created", id, 1), null)
            }
        }
        queue.enqueueAll(scope, listOf(first, second))
        val outcome = queue.flush(scope, client, beforeCommitFollowUps = {
            if (it.single().transactionId == "tx-first") throw java.io.IOException("local write failure")
        }, onFailure = { failures += it })
        assertEquals(listOf(CaptureDeliveryFailure(first.observationId, CaptureDeliveryFailureStage.LOCAL_COMMIT, "IO_ERROR")), failures)
        assertEquals(listOf("tx-second"), outcome.followUps.map { it.transactionId })
        assertEquals(listOf(first), store.entries.map { it.envelope })

        val retry = CaptureDeliveryQueue(store).flush(scope, client)
        assertEquals(listOf(first, second, first), submitted)
        assertEquals(listOf("tx-first"), retry.followUps.map { it.transactionId })
        assertEquals(0, retry.retainedCount)
    }

    @Test fun `한 배치에서 중복된 알림은 한 건만 남기며 재로그인한 세대에서는 동일 결제를 허용한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        val first = rawEnvelope(".first")
        val repeated = rawEnvelope(".duplicate")
        val next = rawEnvelope(".next")
        val keys = listOf(first, repeated, next).associate { it.observationId to "same-package-and-content" }
        queue.enqueueAll(scope, listOf(first, repeated), keys)
        assertEquals(listOf(first), store.entries.map { it.envelope })
        queue.purgeForSessionTransition(scope)
        queue.enqueueAll(scope, listOf(repeated), keys)
        assertTrue(store.entries.isEmpty())
        val newScope = scope.copy(sessionGeneration = 4L)
        queue.enqueueAll(newScope, listOf(next), keys)
        assertEquals(newScope, store.entries.single().scope)
        assertEquals(next, store.entries.single().envelope)
    }

    @Test fun `scope를 사용할 수 없어도 만료된 원문은 지우고 아직 유효한 항목을 회복 후 보낸다`() = runTest {
        val store = MemoryStore()
        var now = 100L
        val queue = CaptureDeliveryQueue(store) { now }
        queue.enqueueAll(scope, listOf(rawEnvelope(".expired")))
        now += CaptureDeliveryQueue.MAX_RETENTION_MILLIS
        val fresh = rawEnvelope(".fresh")
        queue.enqueueAll(scope, listOf(fresh))
        now++
        val submitted = mutableListOf<String>()
        val client = object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
                submitted += envelope.observationId
                return CaptureSubmissionReceipt("terminal", null, null)
            }
        }
        assertEquals(1, queue.flush(scope.copy(memberId = ""), client).retainedCount)
        assertTrue(submitted.isEmpty())
        assertEquals(listOf(fresh), store.entries.map { it.envelope })
        assertEquals(0, queue.flush(scope, client).retainedCount)
        assertEquals(listOf(fresh.observationId), submitted)
    }

    @Test fun `저널 쓰기 실패 뒤 같은 결제를 허용하고 쓰기 후 네트워크 실패의 재전달은 한 건만 남긴다`() = runTest {
        val memory = MemoryStore()
        var failWrite = true
        val store = object : CaptureQueueStore by memory {
            override fun replace(entries: List<QueuedCapture>) {
                if (failWrite) throw java.io.IOException("unavailable")
                memory.replace(entries)
            }
        }
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        val client = object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt =
                throw java.io.IOException("offline")
        }
        suspend fun receive(id: String): CaptureFlushOutcome? {
            val envelope = rawEnvelope(id)
            return enqueueAndSubmitCaptureBatch(queue, scope, listOf(envelope), client,
                recentKeys = mapOf(envelope.observationId to "source-content"))
        }
        assertTrue(runCatching { receive(".first") }.exceptionOrNull() is java.io.IOException)
        failWrite = false
        assertEquals(1, receive(".redelivery")?.retainedCount)
        assertEquals(null, receive(".duplicate"))
        assertEquals(listOf(rawEnvelope(".redelivery")), memory.entries.map { it.envelope })
    }

    @Test fun `전송 실패를 관측하고 다음 알림에서 이전 원문부터 중복 없이 처리한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        val first = rawEnvelope(".pending")
        val next = rawEnvelope(".next")
        val failures = mutableListOf<CaptureDeliveryFailure>()
        val failed = enqueueAndSubmitCaptureBatch(queue, scope, listOf(first), object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt =
                throw java.io.IOException("sensitive transport details")
        }, onFailure = { failures += it })

        assertEquals(1, failed?.retainedCount)
        assertEquals(listOf(first), store.entries.map { it.envelope })
        assertEquals(listOf(CaptureDeliveryFailure(first.observationId, CaptureDeliveryFailureStage.SUBMIT, "IO_ERROR")), failures)

        val submitted = mutableListOf<CaptureDeliveryEnvelope>()
        val client = object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
                submitted += envelope
                return CaptureSubmissionReceipt("terminal", null, null)
            }
        }
        enqueueAndSubmitCaptureBatch(queue, scope, listOf(next), client, onFailure = { failures += it })
        queue.flush(scope, client)
        assertEquals(listOf(first, next), submitted)
        assertEquals(1, failures.size)
        assertTrue(store.entries.isEmpty())
    }

    @Test fun `서버 재시도 응답도 전송 예외와 구분하여 기록하고 원문을 보존한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        val envelope = rawEnvelope()
        val failures = mutableListOf<CaptureDeliveryFailure>()
        enqueueAndSubmitCaptureBatch(queue, scope, listOf(envelope), object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope) =
                CaptureSubmissionReceipt("partial-retryable", CaptureBranchReceipt("retryableFailure", retryable = true), null)
        }, onFailure = { failures += it })
        assertEquals("SERVER_RETRY_REQUIRED", failures.single().code)
        assertEquals(CaptureDeliveryFailureStage.SUBMIT, failures.single().stage)
        assertEquals(listOf(envelope), store.entries.map { it.envelope })
    }

    @Test fun `취소는 실패로 삼키지 않고 상위 코루틴으로 전파한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        val failures = mutableListOf<CaptureDeliveryFailure>()
        val error = runCatching {
            enqueueAndSubmitCaptureBatch(queue, scope, listOf(rawEnvelope()), object : CaptureSubmissionClient {
                override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt =
                    throw kotlinx.coroutines.CancellationException()
            }, onFailure = { failures += it })
        }.exceptionOrNull()
        assertTrue(error is kotlinx.coroutines.CancellationException)
        assertTrue(failures.isEmpty())
        assertEquals(1, store.entries.size)
    }

    @Test fun `purge 뒤 늦은 응답과 enqueue는 이전 세대를 복구하지 못한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        val envelope = rawEnvelope(".late")
        queue.enqueueAll(scope, listOf(envelope))
        queue.purgeForSessionTransition(scope)
        assertEquals(CaptureBatchEnqueueResult.Rejected, queue.enqueueAll(scope, listOf(envelope)))
        val next = scope.copy(sessionGeneration = scope.sessionGeneration + 1)
        assertEquals(CaptureBatchEnqueueResult.Accepted(listOf(envelope)), queue.enqueueAll(next, listOf(envelope)))
        queue.flush(scope, object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt =
                error("old scope cannot submit")
        })
        assertEquals(next, store.entries.single().scope)
    }

    @Test fun `실패한 전환은 이전 세대의 새 로컬 입력을 다시 허용한다`() = runTest {
        val queue = CaptureDeliveryQueue(MemoryStore()) { 1_000L }
        queue.purgeForSessionTransition(scope)
        queue.resumeAfterFailedTransition(scope)
        val envelope = rawEnvelope(".retry")
        assertEquals(CaptureBatchEnqueueResult.Accepted(listOf(envelope)), queue.enqueueAll(scope, listOf(envelope)))
    }

    @Test
    fun `batch 후보는 첫 네트워크 제출 전에 한 번의 journal 쓰기로 모두 내구화한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        val envelopes = listOf(rawEnvelope(".1"), rawEnvelope(".2"), rawEnvelope(".3"))
        var journalCallbackIds = emptyList<String>()
        var journalAtFirstSubmission = emptyList<String>()
        val submitted = mutableListOf<String>()
        enqueueAndSubmitCaptureBatch(
            queue = queue,
            scope = scope,
            envelopes = envelopes,
            client = object : CaptureSubmissionClient {
                override suspend fun submit(
                    envelope: CaptureDeliveryEnvelope
                ): CaptureSubmissionReceipt {
                    if (submitted.isEmpty()) {
                        journalAtFirstSubmission = store.entries.map {
                            it.envelope.observationId
                        }
                    }
                    submitted += envelope.observationId
                    return CaptureSubmissionReceipt("terminal", null, null)
                }
            },
            afterJournalPersisted = {
                assertEquals(1, store.replaceCalls)
                journalCallbackIds = store.entries.map { entry ->
                    entry.envelope.observationId
                }
            }
        )

        assertEquals(envelopes.map { it.observationId }, journalCallbackIds)
        assertEquals(envelopes.map { it.observationId }, journalAtFirstSubmission)
        assertEquals(envelopes.map { it.observationId }, submitted)
        assertTrue(store.entries.isEmpty())
    }

    @Test
    fun `enqueueAll은 기존 entry를 보존하고 중복 ID를 한 번만 단일 저장한다`() = runTest {
        val existing = rawEnvelope(".existing")
        val duplicate = rawEnvelope(".duplicate")
        val fresh = rawEnvelope(".fresh")
        val store = MemoryStore().apply {
            entries = listOf(QueuedCapture(scope, existing, 500L))
        }
        val queue = CaptureDeliveryQueue(store) { 1_000L }

        val result = queue.enqueueAll(
            scope,
            listOf(existing, duplicate, duplicate, fresh)
        )

        assertEquals(1, store.replaceCalls)
        assertTrue(result is CaptureBatchEnqueueResult.Accepted)
        assertEquals(
            listOf(duplicate, fresh),
            (result as CaptureBatchEnqueueResult.Accepted).persistedEnvelopes
        )
        assertEquals(
            listOf(existing, duplicate, fresh).map { it.observationId },
            store.entries.map { it.envelope.observationId }
        )
    }

    @Test
    fun `같은 ID와 같은 payload가 journal에 있으면 다시 저장하거나 제출하지 않는다`() = runTest {
        val existing = rawEnvelope(".same")
        val store = MemoryStore().apply {
            entries = listOf(QueuedCapture(scope, existing, 500L))
        }
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        var submissions = 0

        val outcome = enqueueAndSubmitCaptureBatch(
            queue = queue,
            scope = scope,
            envelopes = listOf(existing, existing),
            client = object : CaptureSubmissionClient {
                override suspend fun submit(
                    envelope: CaptureDeliveryEnvelope
                ): CaptureSubmissionReceipt {
                    submissions++
                    return CaptureSubmissionReceipt("terminal", null, null)
                }
            }
        )

        assertEquals(null, outcome)
        assertEquals(0, submissions)
        assertEquals(0, store.replaceCalls)
        assertEquals(listOf(existing), store.entries.map { it.envelope })
    }

    @Test
    fun `후보 한 개도 같은 payload가 이미 있으면 저장 없이 빈 접수 결과를 반환한다`() = runTest {
        val existing = rawEnvelope(".already-queued")
        val store = MemoryStore().apply {
            entries = listOf(QueuedCapture(scope, existing, 500L))
        }
        val queue = CaptureDeliveryQueue(store) { 1_000L }

        assertEquals(CaptureBatchEnqueueResult.Accepted(emptyList()), queue.enqueueAll(scope, listOf(existing)))
        assertEquals(0, store.replaceCalls)
        assertEquals(listOf(existing), store.entries.map { it.envelope })
    }

    @Test
    fun `같은 ID의 title postedAt body가 다르면 batch 전체를 저장 제출하지 않는다`() = runTest {
        val existing = rawEnvelope(".conflict")
        val mutations = listOf(
            existing.copy(
                notification = existing.notification.copy(title = "다른 제목")
            ),
            existing.copy(
                notification = existing.notification.copy(
                    postedAt = "2026-07-22T17:42:00+09:00"
                )
            ),
            existing.copy(
                notification = existing.notification.copy(
                    textLines = listOf("삼성1876승인", "99,900원")
                )
            )
        )

        mutations.forEachIndexed { index, conflicting ->
            val store = MemoryStore().apply {
                entries = listOf(QueuedCapture(scope, existing, 500L))
            }
            val queue = CaptureDeliveryQueue(store) { 1_000L }
            val fresh = rawEnvelope(".fresh-$index")
            var submissions = 0

            val attempt = runCatching {
                enqueueAndSubmitCaptureBatch(
                    queue = queue,
                    scope = scope,
                    envelopes = listOf(fresh, conflicting),
                    client = object : CaptureSubmissionClient {
                        override suspend fun submit(
                            envelope: CaptureDeliveryEnvelope
                        ): CaptureSubmissionReceipt {
                            submissions++
                            return CaptureSubmissionReceipt("terminal", null, null)
                        }
                    }
                )
            }

            assertTrue(
                attempt.exceptionOrNull() is CaptureIdempotencyPayloadMismatchException
            )
            assertEquals(0, submissions)
            assertEquals(0, store.replaceCalls)
            assertEquals(listOf(existing), store.entries.map { it.envelope })
        }
    }

    @Test
    fun `payment 성공과 balance 재시도는 성공 후속효과를 한번만 만들고 entry를 유지한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        queue.enqueueAll(scope, listOf(combinedEnvelope()))

        val partial = object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope) = CaptureSubmissionReceipt(
                completion = "partial-retryable",
                transaction = CaptureBranchReceipt("created", "transaction-1", 2, false),
                balance = CaptureBranchReceipt("retryableFailure", retryable = true)
            )
        }

        val first = queue.flush(scope, partial)
        val second = queue.flush(scope, partial)

        assertEquals(listOf("transaction-1"), first.followUps.map { it.transactionId })
        assertTrue(second.followUps.isEmpty())
        assertEquals(setOf(CaptureBranch.PAYMENT), store.entries.single().terminalBranches)
    }

    @Test
    fun `모든 branch가 terminal이면 삭제하고 다른 session entry는 제출하지 않는다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        queue.enqueueAll(scope, listOf(combinedEnvelope()))
        var calls = 0
        val terminal = object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
                calls++
                return CaptureSubmissionReceipt(
                    "terminal",
                    CaptureBranchReceipt("created", "transaction-1", 1),
                    CaptureBranchReceipt("recorded", "balance-1")
                )
            }
        }

        queue.flush(CaptureSessionScope("household-2", "member-2", 4L), terminal)

        assertEquals(0, calls)
        assertTrue(store.entries.isEmpty())
    }

    @Test
    fun `72시간을 넘긴 entry는 서버에 보내지 않고 삭제한다`() = runTest {
        val store = MemoryStore()
        var now = 1_000L
        val queue = CaptureDeliveryQueue(store) { now }
        queue.enqueueAll(scope, listOf(combinedEnvelope()))
        now += CaptureDeliveryQueue.MAX_RETENTION_MILLIS + 1L
        var calls = 0

        queue.flush(scope, object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
                calls++
                error("호출되면 안 됩니다")
            }
        })

        assertEquals(0, calls)
        assertTrue(store.entries.isEmpty())
    }

    @Test
    fun `원문 envelope는 서버 completion이 terminal이면 parser 결과가 없어도 제거한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        queue.enqueueAll(scope, listOf(rawEnvelope()))

        queue.flush(scope, object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope) =
                CaptureSubmissionReceipt("terminal", null, null)
        })

        assertTrue(store.entries.isEmpty())
    }

    @Test
    fun `원문 envelope의 일부 branch가 재시도 가능하면 유지하고 Quick Edit은 한 번만 만든다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        queue.enqueueAll(scope, listOf(rawEnvelope()))
        val partial = object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope) = CaptureSubmissionReceipt(
                completion = "partial-retryable",
                transaction = CaptureBranchReceipt("created", "transaction-raw", 4),
                balance = CaptureBranchReceipt("retryableFailure", retryable = true)
            )
        }

        val first = queue.flush(scope, partial)
        val second = queue.flush(scope, partial)

        assertEquals(listOf("transaction-raw"), first.followUps.map { it.transactionId })
        assertTrue(second.followUps.isEmpty())
        assertEquals(1, store.entries.size)
    }

    @Test
    fun `직접 제출 receipt는 Quick Edit snapshot을 전달하고 partial branch만 재시도 대상으로 판정한다`() {
        val snapshot = CaptureQuickEditSnapshot(
            transactionId = "transaction-fast",
            merchant = "빠른가맹점",
            amountInWon = 12_000,
            accountingDate = "2026-07-23",
            localTime = "19:10",
            categoryId = "food",
            memo = "",
            aggregateVersion = 3
        )

        val decision = evaluateCaptureReceipt(
            envelope = rawEnvelope(),
            receipt = CaptureSubmissionReceipt(
                completion = "partial-retryable",
                transaction = CaptureBranchReceipt(
                    kind = "created",
                    resourceId = "transaction-fast",
                    aggregateVersion = 3,
                    quickEditSnapshot = snapshot
                ),
                balance = CaptureBranchReceipt(
                    kind = "retryableFailure",
                    retryable = true
                )
            )
        )

        assertEquals(snapshot, decision.followUps.single().quickEditSnapshot)
        assertEquals(
            "observation.android.rawtest",
            decision.followUps.single().observationId
        )
        assertEquals(setOf(CaptureBranch.PAYMENT), decision.terminalBranches)
        assertTrue(!decision.completed)
    }

    @Test
    fun `terminal 직접 제출은 암호화 재시도 Queue가 필요하지 않다`() {
        val decision = evaluateCaptureReceipt(
            envelope = rawEnvelope(),
            receipt = CaptureSubmissionReceipt(
                completion = "terminal",
                transaction = CaptureBranchReceipt(
                    kind = "created",
                    resourceId = "transaction-fast",
                    aggregateVersion = 1
                ),
                balance = null
            )
        )

        assertTrue(decision.completed)
        assertEquals(listOf("transaction-fast"), decision.followUps.map { it.transactionId })
    }

    @Test
    fun `Quick Edit 후속효과를 내구화한 뒤에만 terminal capture를 제거한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        queue.enqueueAll(scope, listOf(rawEnvelope()))
        var callbackObservedJournal = false

        queue.flush(
            currentScope = scope,
            client = object : CaptureSubmissionClient {
                override suspend fun submit(envelope: CaptureDeliveryEnvelope) =
                    CaptureSubmissionReceipt(
                        completion = "terminal",
                        transaction = CaptureBranchReceipt(
                            kind = "created",
                            resourceId = "transaction-fast",
                            aggregateVersion = 1
                        ),
                        balance = null
                    )
            },
            beforeCommitFollowUps = {
                callbackObservedJournal = store.entries.isNotEmpty()
            }
        )

        assertTrue(callbackObservedJournal)
        assertTrue(store.entries.isEmpty())
    }

    @Test
    fun `Quick Edit 후속효과 내구화가 실패하면 capture journal을 보존한다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        queue.enqueueAll(scope, listOf(rawEnvelope()))
        val failures = mutableListOf<CaptureDeliveryFailure>()

        runCatching {
            queue.flush(
                currentScope = scope,
                client = object : CaptureSubmissionClient {
                    override suspend fun submit(envelope: CaptureDeliveryEnvelope) =
                        CaptureSubmissionReceipt(
                            completion = "terminal",
                            transaction = CaptureBranchReceipt(
                                kind = "created",
                                resourceId = "transaction-fast",
                                aggregateVersion = 1
                            ),
                            balance = null
                        )
                },
                beforeCommitFollowUps = { error("QUICK_EDIT_QUEUE_UNAVAILABLE") },
                onFailure = { failures += it }
            )
        }

        assertEquals(1, store.entries.size)
        assertEquals(CaptureDeliveryFailureStage.LOCAL_COMMIT, failures.single().stage)
        assertEquals("UNEXPECTED_ERROR", failures.single().code)
    }

    @Test fun `HTTP 대기 중 새 입력과 purge는 진행되고 이전 응답은 다음 세대 journal을 지우지 않는다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        val first = rawEnvelope(".waiting")
        queue.enqueueAll(scope, listOf(first, rawEnvelope(".pending-old")))
        val response = CompletableDeferred<CaptureSubmissionReceipt>()
        val delivered = mutableListOf<CaptureDeliveryFollowUp>()
        val submissions = mutableListOf<String>()
        val flushing = async { queue.flush(scope, object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
                submissions += envelope.observationId
                return response.await()
            }
        }, beforeCommitFollowUps = { delivered += it }) }
        runCurrent()
        withTimeout(1_000) { queue.enqueueAll(scope, listOf(rawEnvelope(".new"))) }
        assertEquals(3, store.entries.size)
        withTimeout(1_000) { queue.purgeForSessionTransition(scope) }
        val next = scope.copy(sessionGeneration = scope.sessionGeneration + 1)
        queue.enqueueAll(next, listOf(rawEnvelope(".next")))
        response.complete(CaptureSubmissionReceipt("terminal", CaptureBranchReceipt("created", "old-transaction", aggregateVersion = 1), null))
        assertTrue(flushing.await().followUps.isEmpty())
        assertTrue(delivered.isEmpty())
        assertEquals(listOf(first.observationId), submissions)
        assertEquals(next, store.entries.single().scope)
        assertEquals(rawEnvelope(".next"), store.entries.single().envelope)
    }

    @Test fun `새 알림 직접 전달과 worker 재시도는 하나의 attempt를 공유하며 후속효과를 중복 저장하지 않는다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        val response = CompletableDeferred<CaptureSubmissionReceipt>()
        var attempts = 0
        val followUps = mutableListOf<CaptureDeliveryFollowUp>()
        val client = object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
                attempts++
                return response.await()
            }
        }
        val direct = async { enqueueAndSubmitCaptureBatch(queue, scope, listOf(rawEnvelope()), client, beforeCommitFollowUps = { followUps += it }) }
        runCurrent()
        val retry = async { queue.flush(scope, client, beforeCommitFollowUps = { followUps += it }) }
        runCurrent()
        assertEquals(1, attempts)
        response.complete(CaptureSubmissionReceipt("terminal", CaptureBranchReceipt("created", "transaction", aggregateVersion = 1), null))
        direct.await()
        retry.await()
        assertEquals(1, attempts)
        assertEquals(listOf("transaction"), followUps.map { it.transactionId })
        assertTrue(store.entries.isEmpty())
    }

    @Test fun `coroutine 취소는 journal을 남기고 나머지 envelope를 전송하지 않는다`() = runTest {
        val store = MemoryStore()
        val queue = CaptureDeliveryQueue(store) { 1_000L }
        queue.enqueueAll(scope, listOf(rawEnvelope(".a"), rawEnvelope(".b")))
        val response = CompletableDeferred<CaptureSubmissionReceipt>()
        var attempts = 0
        val flushing = async { queue.flush(scope, object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
                attempts++
                return response.await()
            }
        }) }
        runCurrent()
        flushing.cancelAndJoin()
        assertEquals(1, attempts)
        assertEquals(2, store.entries.size)
    }

    private fun combinedEnvelope() = CaptureEnvelopeV1(
        observationId = "observation.android.test",
        sourceEvidence = AndroidRegisteredPackageEvidence(
            "gyeonggi-local-currency",
            "gov.gyeonggi.ggcard"
        ),
        observedAt = "2026-07-19T11:01:00+09:00",
        parser = ParserEvidenceV1("gyeonggi-local-currency-parser", "1.0.0"),
        rawPayloadHash = "sha256:" + "1".repeat(64),
        paymentObservation = PaymentObservationV1(
            branchId = "branch.payment",
            observationType = "approval",
            amountInWon = 5_000,
            occurredLocalDate = "2026-07-19",
            occurredLocalTime = "11:01",
            merchantCandidate = "가맹점 B",
            cardEvidence = CardEvidenceV1("경기지역화폐", "5678"),
            localCurrencyType = "gyeonggi"
        ),
        balanceObservation = BalanceObservationV1(
            "branch.balance",
            "gyeonggi",
            83_000,
            "2026-07-19T11:01:00+09:00"
        )
    )

    private fun rawEnvelope(idSuffix: String = "") = RawNotificationEnvelopeV1(
        observationId = "observation.android.rawtest$idSuffix",
        packageName = "com.samsung.android.messaging",
        notification = RawNotificationContentV1(
            postedAt = "2026-07-22T17:41:00+09:00",
            title = "문자 메시지",
            textLines = listOf("삼성1876승인", "20,300원")
        )
    )
}

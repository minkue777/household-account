package com.household.account.paymentcapture

import com.household.account.data.CategoryData
import com.household.account.quickedit.NativeQuickEditToken
import com.household.account.server.AuthenticatedCallableGateway
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CaptureSubmissionClientTest {
    @Test fun `같은 관측의 기기 전용 승인 응답만 원문 권한을 이어받고 웹 편집과 중복되지 않는다`() = runTest {
        val token = NativeQuickEditToken.generate()
        val raw = rawEnvelope().copy(nativeQuickEdit = token)
        val snapshot = mapOf(
            "transactionId" to "purchase", "aggregateVersion" to 1, "merchant" to "가맹점",
            "amountInWon" to 5000, "accountingDate" to "2026-12-17", "localTime" to "12:00",
            "categoryId" to "food", "memo" to "", "categories" to listOf(
                mapOf("categoryId" to "food", "name" to "식비", "color" to "#888888")
            )
        )
        val native = snapshot + ("nativeQuickEdit" to true)
        suspend fun receive(item: Map<String, Any>, envelope: RawNotificationEnvelopeV1 = raw): CaptureSubmissionReceipt {
            val response = mapOf("result" to mapOf(
                "completion" to "terminal", "observationId" to raw.observationId,
                "quickEditPending" to true, "deviceProcessing" to "queued",
                "transactionResult" to mapOf("kind" to "created", "transactionId" to "purchase",
                    "aggregateVersion" to 1, "quickEditSnapshot" to item)
            ))
            return CallableCaptureSubmissionClient(gateway(response)).submit(envelope)
        }
        val receipt = receive(native)
        assertEquals(false, receipt.quickEditPending)
        val edit = requireNotNull(evaluateCaptureReceipt(raw, receipt).followUps.single().quickEditSnapshot)
        assertEquals(token, edit.nativeQuickEdit)
        assertEquals("식비", edit.categories.single().label)
        assertEquals(false, edit.toString().contains(token.value))
        assertEquals(null, receive(snapshot).transaction?.quickEditSnapshot?.nativeQuickEdit)
        assertEquals(null, receive(snapshot + ("nativeQuickEdit" to "true")).transaction?.quickEditSnapshot?.nativeQuickEdit)
        assertTrue(runCatching { receive(native, rawEnvelope()) }.exceptionOrNull() is CaptureSubmissionContractException)
        assertTrue(runCatching { receive(native + ("transactionId" to "other")) }.exceptionOrNull() is CaptureSubmissionContractException)
    }

    @Test fun `서버가 접수한 새 원문 승인만 기기 편집을 요청한다`() = runTest {
        val raw = rawEnvelope()
        val receipt = mapOf(
            "observationId" to raw.observationId, "completion" to "terminal",
            "deviceProcessing" to "queued", "quickEditPending" to true
        )
        suspend fun pending(result: Map<String, Any?>) =
            CallableCaptureSubmissionClient(gateway(mapOf("result" to result))).submit(raw).quickEditPending
        assertTrue(pending(receipt))
        for (other in listOf(
            receipt - "quickEditPending", receipt + ("quickEditPending" to "true"), receipt - "deviceProcessing",
            receipt + ("deviceProcessing" to "duplicate"), receipt + ("completion" to "partial-retryable"),
            receipt + ("transactionResult" to mapOf("kind" to "duplicate")),
            receipt + ("balanceResult" to mapOf("kind" to "recorded"))
        )) assertEquals(false, pending(other))
    }

    @Test fun `원문 큐는 알 수 없는 응답을 보존하고 구형 branch 또는 명시적 완료만 접수한다`() = runTest {
        val scope = CaptureSessionScope("house", "member", 1)
        val raw = rawEnvelope()
        val store = object : CaptureQueueStore {
            var saved = emptyList<QueuedCapture>()
            override fun load() = saved
            override fun replace(entries: List<QueuedCapture>) { saved = entries }
            override fun clear() { saved = emptyList() }
        }
        val queue = CaptureDeliveryQueue(store)
        for (response in listOf(
            emptyMap(), mapOf("completion" to "unknown"), mapOf("completion" to "terminal"),
            mapOf("observationId" to "other", "completion" to "terminal"),
            mapOf("contractVersion" to "unknown", "result" to mapOf("observationId" to raw.observationId, "completion" to "terminal")),
            mapOf("observationId" to "other", "transactionResult" to mapOf("kind" to "duplicate")),
            mapOf("result" to mapOf("transactionResult" to mapOf("kind" to "unknown"))),
            mapOf("completion" to "terminal", "balanceResult" to "wrong"),
            mapOf("completion" to "terminal", "transactionResult" to mapOf("kind" to "retryableFailure"))
        )) {
            queue.enqueueAll(scope, listOf(raw))
            val failures = mutableListOf<CaptureDeliveryFailure>()
            assertEquals(1, queue.flush(scope, CallableCaptureSubmissionClient(gateway(response)), onFailure = failures::add).retainedCount)
            assertEquals("RECEIPT_INVALID", failures.single().code)
        }
        for (response in listOf(
            mapOf("completion" to "terminal", "observationId" to raw.observationId),
            mapOf("transactionResult" to mapOf("kind" to "duplicate")),
            mapOf("balanceResult" to mapOf("kind" to "recorded"))
        )) {
            queue.enqueueAll(scope, listOf(raw))
            assertEquals(0, queue.flush(scope, CallableCaptureSubmissionClient(gateway(response))).retainedCount)
        }
        queue.enqueueAll(scope, listOf(raw))
        val retry = mapOf("balanceResult" to mapOf("kind" to "retryable-failure"))
        assertEquals(1, queue.flush(scope, CallableCaptureSubmissionClient(gateway(retry))).retainedCount)
    }

    @Test
    fun `snapshot 태그는 그대로 전달하고 구버전 누락과 손상 fallback을 구분한다`() = runTest {
        suspend fun snapshot(tags: Map<String, Any?>): CaptureQuickEditSnapshot? {
            val client = CallableCaptureSubmissionClient(gateway(mapOf("result" to mapOf(
                "completion" to "terminal", "transactionResult" to mapOf(
                    "kind" to "created", "transactionId" to "transaction-1", "aggregateVersion" to 1,
                    "quickEditSnapshot" to (mapOf(
                        "transactionId" to "transaction-1", "merchant" to "상점", "amountInWon" to 1000,
                        "accountingDate" to "2026-09-23", "localTime" to "12:00",
                        "categoryId" to "etc", "memo" to "", "aggregateVersion" to 1
                    ) + tags)
                )
            ))))
            return client.submit(envelope()).transaction?.quickEditSnapshot
        }
        val tags = listOf("2026부산여행", "가족 모임")
        assertEquals(tags, snapshot(mapOf("tags" to tags))?.tags)
        assertEquals(emptyList<String>(), snapshot(emptyMap())?.tags)
        assertEquals(emptyList<String>(), snapshot(mapOf("tags" to emptyList<String>()))?.tags)
        for (invalid in listOf(null, "여행", listOf("여행", 123))) {
            assertEquals(null, snapshot(mapOf("tags" to invalid)))
        }
    }

    @Test
    fun `원문과 레거시 envelope를 각각 호환되는 callable로 전송한다`() = runTest {
        val functions = mutableListOf<String>()
        val gateway = object : AuthenticatedCallableGateway {
            override suspend fun call(
                functionName: String,
                payload: Map<String, Any?>
            ): Map<String, Any?> {
                functions += functionName
                val result = if (functionName == "submitAndroidRawNotification") {
                    mapOf("completion" to "terminal", "observationId" to payload["observationId"])
                } else {
                    mapOf("transactionResult" to mapOf("kind" to "rejected", "code" to "SOURCE_INVALID"))
                }
                return mapOf("result" to result)
            }
        }
        val client = CallableCaptureSubmissionClient(gateway)

        client.submit(rawEnvelope())
        client.submit(envelope())

        assertEquals(
            listOf("submitAndroidRawNotification", "submitCaptureEnvelope"),
            functions
        )
    }

    @Test
    fun `created receipt는 transaction id와 aggregate version을 모두 요구한다`() = runTest {
        val responseWithoutVersion = mapOf<String, Any?>(
            "result" to mapOf(
                "completion" to "terminal",
                "transactionResult" to mapOf(
                    "kind" to "created",
                    "transactionId" to "transaction-1"
                )
            )
        )
        val client = CallableCaptureSubmissionClient(gateway(responseWithoutVersion))

        var contractFailure = false
        try {
            client.submit(envelope())
        } catch (_: CaptureSubmissionContractException) {
            contractFailure = true
        }
        assertTrue(contractFailure)
    }

    @Test
    fun `created receipt의 서버 aggregate version을 그대로 보존한다`() = runTest {
        val client = CallableCaptureSubmissionClient(gateway(mapOf(
            "result" to mapOf(
                "completion" to "terminal",
                "transactionResult" to mapOf(
                    "kind" to "created",
                    "transactionId" to "transaction-1",
                    "aggregateVersion" to 7
                )
            )
        )))

        assertEquals(7, client.submit(envelope()).transaction?.aggregateVersion)
    }

    @Test
    fun `created receipt의 Quick Edit snapshot을 전체 필드와 함께 보존한다`() = runTest {
        val client = CallableCaptureSubmissionClient(gateway(mapOf(
            "result" to mapOf(
                "completion" to "terminal",
                "transactionResult" to mapOf(
                    "kind" to "created",
                    "transactionId" to "transaction-1",
                    "aggregateVersion" to 7,
                    "quickEditSnapshot" to mapOf(
                        "transactionId" to "transaction-1",
                        "merchant" to "동탄상점",
                        "amountInWon" to 20_300,
                        "accountingDate" to "2026-07-23",
                        "localTime" to "18:20",
                        "categoryId" to "etc",
                        "memo" to "",
                        "aggregateVersion" to 7
                    )
                )
            )
        )))

        assertEquals(
            CaptureQuickEditSnapshot(
                transactionId = "transaction-1",
                merchant = "동탄상점",
                amountInWon = 20_300,
                accountingDate = "2026-07-23",
                localTime = "18:20",
                categoryId = "etc",
                memo = "",
                aggregateVersion = 7
            ),
            client.submit(envelope()).transaction?.quickEditSnapshot
        )
    }

    @Test
    fun `승인 직후 서버 순서와 선택 ID를 유지하고 잘못된 목록만 별도 조회로 돌린다`() = runTest {
        val raw = rawEnvelope()
        val food = mapOf("categoryId" to "Food", "name" to "식비", "color" to "#edBb10")
        val cafe = mapOf("categoryId" to "cafe", "name" to "카페", "color" to "#7345AB")
        suspend fun receive(categories: Any?): CaptureQuickEditSnapshot {
            val snapshot = mapOf(
                "transactionId" to "payment", "aggregateVersion" to 1, "merchant" to "커피점",
                "amountInWon" to 2500, "accountingDate" to "2026-12-17", "localTime" to "12:00",
                "categoryId" to "Food", "memo" to "점심", "categories" to categories
            )
            val response = mapOf("result" to mapOf(
                "observationId" to raw.observationId, "completion" to "terminal",
                "transactionResult" to mapOf("kind" to "created", "transactionId" to "payment",
                    "aggregateVersion" to 1, "quickEditSnapshot" to snapshot)
            ))
            val receipt = CallableCaptureSubmissionClient(gateway(response)).submit(raw)
            val decision = evaluateCaptureReceipt(raw, receipt)
            assertTrue(decision.completed)
            return requireNotNull(decision.followUps.single().quickEditSnapshot)
        }
        val received = receive(listOf(cafe, food))
        assertEquals("Food", received.categoryId)
        assertEquals(listOf(
            CategoryData(id = "cafe", key = "cafe", label = "카페", color = "#7345AB", order = 0),
            CategoryData(id = "Food", key = "Food", label = "식비", color = "#edBb10", order = 1)
        ), received.categories)
        for (bad in listOf(
            null, "invalid", emptyList<Any>(), listOf(cafe), listOf(food, null), listOf(food, food),
            listOf(food, cafe - "categoryId"), listOf(food, cafe + ("name" to " ")),
            listOf(food, cafe + ("color" to "#ZZ0000")), listOf(food, cafe + ("color" to 1))
        )) {
            assertEquals(received.copy(categories = emptyList()), receive(bad))
        }
    }

    @Test
    fun `없거나 불완전한 Quick Edit snapshot은 거래 접수를 실패시키지 않고 조회 fallback을 사용한다`() =
        runTest {
            val client = CallableCaptureSubmissionClient(gateway(mapOf(
                "result" to mapOf(
                    "completion" to "terminal",
                    "transactionResult" to mapOf(
                        "kind" to "created",
                        "transactionId" to "transaction-1",
                        "aggregateVersion" to 1,
                        "quickEditSnapshot" to mapOf(
                            "transactionId" to "transaction-1",
                            "merchant" to "가맹점"
                        )
                    )
                )
            )))

            assertEquals(null, client.submit(envelope()).transaction?.quickEditSnapshot)
        }

    private fun gateway(response: Map<String, Any?>) = object : AuthenticatedCallableGateway {
        override suspend fun call(
            functionName: String,
            payload: Map<String, Any?>
        ): Map<String, Any?> = response
    }

    private fun envelope() = CaptureEnvelopeV1(
        observationId = "observation.android.contract",
        sourceEvidence = AndroidRegisteredPackageEvidence("kb", "com.kbcard.cxh.appcard"),
        observedAt = "2026-07-21T10:00:00+09:00",
        parser = ParserEvidenceV1("kb-parser", "1.0.0"),
        rawPayloadHash = "sha256:" + "a".repeat(64),
        paymentObservation = PaymentObservationV1(
            branchId = "branch.payment",
            observationType = "approval",
            amountInWon = 1000,
            occurredLocalDate = "2026-07-21",
            occurredLocalTime = "10:00",
            merchantCandidate = "가맹점",
            cardEvidence = CardEvidenceV1("국민카드", "1234")
        )
    )

    private fun rawEnvelope() = RawNotificationEnvelopeV1(
        observationId = "observation.android.rawcontract",
        packageName = "com.samsung.android.messaging",
        notification = RawNotificationContentV1(
            postedAt = "2026-07-22T17:41:00+09:00",
            text = "삼성1876승인 20,300원"
        )
    )
}

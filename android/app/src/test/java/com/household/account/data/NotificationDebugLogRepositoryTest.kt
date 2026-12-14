package com.household.account.data

import com.household.account.paymentcapture.CaptureSessionScope
import com.household.account.paymentcapture.RawNotificationCandidate
import com.household.account.paymentcapture.RawNotificationCandidateOrigin
import com.household.account.server.AuthenticatedCallableGateway
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class NotificationDebugLogRepositoryTest {
    @Test fun `저장 제외 사유와 안전한 서버 코드만 표시한다`() = runTest {
        suspend fun result(reason: String, code: String? = null): String {
            val repository = NotificationDebugLogRepository(object : AuthenticatedCallableGateway {
                override suspend fun call(functionName: String, payload: Map<String, Any?>) =
                    mapOf("result" to mapOf("kind" to "Skipped", "reason" to reason, "parserCode" to code))
            })
            return repository.saveRawLog("example.card", "제목", "본문", "", emptyList(), "본문", 1L)
        }
        assertEquals("저장 제외 · PARSED", result("PARSED"))
        assertEquals("저장 제외 · EXCLUDED", result("EXCLUDED"))
        assertEquals("저장 제외 · SENSITIVE_CONTENT", result("EXCLUDED", "SENSITIVE_CONTENT"))
        val unsafeCode = "임의의 오류 메시지"
        assertFalse(result("EXCLUDED", unsafeCode).contains(unsafeCode))
    }

    @Test
    fun `진단 지연 중 계정이나 가구 세션이 바뀌면 원문을 전송하지 않는다`() = runTest {
        val original = DiagnosticSession("uid", CaptureSessionScope("house", "member", 1L))
        val sent = mutableListOf<String>()
        val repository = NotificationDebugLogRepository(object : AuthenticatedCallableGateway {
            override suspend fun call(functionName: String, payload: Map<String, Any?>): Map<String, Any?> {
                sent += payload["text"].toString()
                return emptyMap()
            }
        })
        val candidate = RawNotificationCandidate(
            1_768_879_800_000, RawNotificationCandidateOrigin.STANDARD, "카드", "승인", "",
            emptyList(), "승인", "카드 승인"
        )
        for (next in listOf(
            null,
            original.copy(uid = "other"),
            original.copy(scope = original.scope.copy(householdId = "other")),
            original.copy(scope = original.scope.copy(memberId = "other")),
            original.copy(scope = original.scope.copy(sessionGeneration = 3L))
        )) {
            var current: DiagnosticSession? = original
            launch { delay(1_000L); current = next }
            repository.saveIfCurrent(original, { current }, "com.example.card", candidate)
        }
        assertEquals(emptyList<String>(), sent)
        repository.saveIfCurrent(original, { original }, "com.example.card", candidate)
        assertEquals(listOf("승인"), sent)
    }

    @Test
    fun `actor와 source를 클라이언트가 주장하지 않고 서버 진단 callable로 원문을 보낸다`() = runTest {
        var calledFunction = ""
        var calledPayload: Map<String, Any?> = emptyMap()
        val gateway = object : AuthenticatedCallableGateway {
            override suspend fun call(
                functionName: String,
                payload: Map<String, Any?>
            ): Map<String, Any?> {
                calledFunction = functionName
                calledPayload = payload
                return mapOf(
                    "contractVersion" to "notification-diagnostic-response.v1",
                    "result" to mapOf("kind" to "Collected")
                )
            }
        }

        val result = NotificationDebugLogRepository(gateway).saveRawLog(
            packageName = "com.example.card",
            title = "승인",
            text = "본문",
            bigText = "긴 본문",
            textLines = listOf("첫 줄", "둘째 줄"),
            fullText = "승인\n본문",
            postedAtMillis = 1_768_879_800_000
        )

        assertEquals("파싱 실패 · 원문 저장", result)
        assertEquals(NotificationDebugLogRepository.FUNCTION_NAME, calledFunction)
        assertEquals("com.example.card", calledPayload["packageName"])
        assertEquals(listOf("첫 줄", "둘째 줄"), calledPayload["textLines"])
        assertEquals(1_768_879_800_000, calledPayload["postedAtMillis"])
        assertFalse(calledPayload.containsKey("householdId"))
        assertFalse(calledPayload.containsKey("memberId"))
        assertFalse(calledPayload.containsKey("memberName"))
        assertFalse(calledPayload.containsKey("source"))
        assertFalse(calledPayload.containsKey("captureFailure"))
    }

    @Test fun `원문 진단에 같은 알림의 전송 실패 코드만 첨부한다`() = runTest {
        var sent: Map<String, Any?> = emptyMap()
        val gateway = object : AuthenticatedCallableGateway {
            override suspend fun call(functionName: String, payload: Map<String, Any?>): Map<String, Any?> {
                sent = payload
                return emptyMap()
            }
        }
        val failure = com.household.account.paymentcapture.CaptureDeliveryFailure.from(
            "observation-1", com.household.account.paymentcapture.CaptureDeliveryFailureStage.SUBMIT,
            java.io.IOException("private details")
        )
        NotificationDebugLogRepository(gateway).saveRawLog(
            "gov.gyeonggi.ggcard", "결제", "1,800원", "", emptyList(), "결제 1,800원", 1_768_879_800_000,
            captureFailure = failure
        )
        assertEquals(failure.toMap(), sent["captureFailure"])
        assertFalse(sent.toString().contains("private details"))
    }
}

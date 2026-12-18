package com.household.account.ledger

import com.household.account.server.AuthenticatedCallableGateway
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HouseholdCommandClientTest {
    @Test
    fun `command envelope는 actor를 싣지 않고 인증 transport와 household scope만 사용한다`() = runTest {
        var functionName = ""
        var sent = emptyMap<String, Any?>()
        val recordingGateway = object : AuthenticatedCallableGateway {
            override suspend fun call(name: String, payload: Map<String, Any?>): Map<String, Any?> {
                functionName = name
                sent = payload
                return mapOf(
                    "contractVersion" to "household-command-response.v1",
                    "commandId" to payload["commandId"],
                    "result" to mapOf("kind" to "succeeded", "value" to emptyMap<String, Any?>())
                )
            }
        }
        val client = CallableHouseholdCommandClient(recordingGateway)
        val envelope = HouseholdCommandEnvelopeV1.create(
            householdId = "household-1",
            command = HouseholdCommandKind.UPDATE,
            payload = mapOf("transactionId" to "transaction-1", "expectedVersion" to 2),
            operationId = "operation-1"
        )

        assertTrue(client.execute(envelope) is HouseholdCommandResult.Succeeded)
        assertEquals("executeHouseholdCommand", functionName)
        assertEquals("household-command.v1", sent["contractVersion"])
        assertEquals("household-1", sent["householdId"])
        assertEquals("ledger.update-transaction.v1", sent["command"])
        assertEquals("android:operation-1", sent["commandId"])
        assertEquals("android:operation-1", sent["idempotencyKey"])
        assertFalse(sent.containsKey("uid"))
        assertFalse(sent.containsKey("memberId"))
        assertFalse(sent.containsKey("role"))
    }

    @Test
    fun `신규 수정 삭제만 domain receipt key를 공유하고 나머지 command key는 보존한다`() {
        for (kind in HouseholdCommandKind.entries) {
            val envelope = HouseholdCommandEnvelopeV1.create(
                "household-1", kind, emptyMap(), "operation-key"
            )
            assertEquals("android:operation-key", envelope.commandId)
            assertEquals(
                if (kind == HouseholdCommandKind.UPDATE || kind == HouseholdCommandKind.DELETE) {
                    "android:operation-key"
                } else {
                    "android-quick-edit:operation-key"
                },
                envelope.idempotencyKey
            )
        }
        val principal = HouseholdCommandEnvelopeV1.createPrincipal(
            HouseholdCommandKind.RESOLVE_SIGNED_IN_USER, operationId = "principal-key"
        )
        assertEquals("android:principal-key", principal.commandId)
        assertEquals("android-principal:principal-key", principal.idempotencyKey)
    }

    @Test
    fun `저장된 구버전 key도 그대로 전송하고 서버 replay는 성공으로 처리한다`() = runTest {
        val legacy = HouseholdCommandEnvelopeV1.create(
            "household-1", HouseholdCommandKind.UPDATE,
            mapOf("transactionId" to "transaction-1", "expectedVersion" to 3), "legacy"
        ).copy(idempotencyKey = "android-quick-edit:legacy")
        var sent = emptyMap<String, Any?>()
        val client = CallableHouseholdCommandClient(object : AuthenticatedCallableGateway {
            override suspend fun call(
                functionName: String, payload: Map<String, Any?>
            ): Map<String, Any?> {
                sent = payload
                return mapOf(
                    "contractVersion" to "household-command-response.v1",
                    "commandId" to payload["commandId"],
                    "result" to mapOf("kind" to "already-processed", "value" to "confirmed")
                )
            }
        })

        assertEquals(HouseholdCommandResult.Succeeded("confirmed"), client.execute(legacy))
        assertEquals(legacy.toMap(), sent)
    }

    @Test
    fun `Android가 노출하는 모든 command 이름은 공통 manifest의 Android 허용 이름이다`() {
        assertEquals(
            setOf(
                "access.resolve-signed-in-user.v1",
                "ledger.update-transaction.v1",
                "ledger.delete-transaction.v1",
                "ledger.split-transaction.v1",
                "ledger.request-notification.v1",
                "notifications.register-endpoint.v1",
                "notifications.remove-endpoint.v1"
            ),
            HouseholdCommandKind.entries.map { it.wireName }.toSet()
        )
    }

    @Test
    fun `version conflict는 성공으로 축약하지 않는다`() = runTest {
        var code = "VERSION_MISMATCH"
        val client = CallableHouseholdCommandClient(object : AuthenticatedCallableGateway {
            override suspend fun call(
                functionName: String,
                payload: Map<String, Any?>
            ): Map<String, Any?> = mapOf(
                "contractVersion" to "household-command-response.v1",
                "commandId" to payload["commandId"],
                "result" to mapOf(
                    "kind" to "rejected",
                    "error" to mapOf("code" to code, "retryable" to false)
                )
            )
        })
        val command = HouseholdCommandEnvelopeV1.create(
            "household-1",
            HouseholdCommandKind.DELETE,
            mapOf("transactionId" to "transaction-1", "expectedVersion" to 3),
            "operation-2"
        )
        assertEquals(HouseholdCommandResult.Conflict(null), client.execute(command))
        code = "VERSION_CONFLICT"
        assertEquals(HouseholdCommandResult.Conflict(null), client.execute(command))
        code = "NATIVE_QUICK_EDIT_UNAVAILABLE"
        assertEquals(HouseholdCommandResult.Rejected(code), client.execute(command))
    }

    @Test
    fun `계약 버전과 command id가 다른 응답은 성공으로 처리하지 않는다`() = runTest {
        suspend fun execute(response: (Map<String, Any?>) -> Map<String, Any?>): HouseholdCommandResult {
            val client = CallableHouseholdCommandClient(object : AuthenticatedCallableGateway {
                override suspend fun call(
                    functionName: String,
                    payload: Map<String, Any?>
                ): Map<String, Any?> = response(payload)
            })
            return client.execute(
                HouseholdCommandEnvelopeV1.create(
                    "household-1",
                    HouseholdCommandKind.DELETE,
                    mapOf("transactionId" to "transaction-1", "expectedVersion" to 1),
                    "operation-3"
                )
            )
        }

        assertEquals(
            HouseholdCommandResult.ContractFailure("INVALID_RESPONSE_VERSION"),
            execute { payload ->
                mapOf(
                    "contractVersion" to "household-command-response.v2",
                    "commandId" to payload["commandId"],
                    "result" to mapOf("kind" to "succeeded", "value" to null)
                )
            }
        )
        assertEquals(
            HouseholdCommandResult.ContractFailure("COMMAND_ID_MISMATCH"),
            execute {
                mapOf(
                    "contractVersion" to "household-command-response.v1",
                    "commandId" to "another-command",
                    "result" to mapOf("kind" to "succeeded", "value" to null)
                )
            }
        )
    }
}

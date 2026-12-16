package com.household.account.session

import android.content.Context
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.Source
import com.household.account.ledger.CallableHouseholdCommandClient
import com.household.account.ledger.HouseholdCommandEnvelopeV1
import com.household.account.ledger.HouseholdCommandKind
import com.household.account.ledger.HouseholdCommandResult
import com.household.account.paymentcapture.CaptureSessionScope
import com.household.account.server.FirebaseAuthenticatedCallableGateway
import com.household.account.util.HouseholdPreferences
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

sealed interface NativeMembershipResolution {
    data class Ready(val scope: CaptureSessionScope) : NativeMembershipResolution
    data object FirstVisit : NativeMembershipResolution
    data class Failed(val code: String, val retryable: Boolean) : NativeMembershipResolution
}

/** native Firebase principal에서만 Membership을 다시 해석하며 Web이 tenant ID를 주입하지 못하게 합니다. */
object NativeMembershipResolver {
    private val mutex = Mutex()
    private val writes = Mutex()

    // 네트워크 응답은 기다리지 않고 저장 시점만 로그아웃과 직렬화합니다.
    internal suspend fun commitIfCurrent(
        expected: NativeSession,
        current: () -> NativeSession,
        persist: suspend () -> NativeMembershipResolution
    ): NativeMembershipResolution = writes.withLock {
        if (expected.uid == null || expected != current()) NativeMembershipResolution.Failed("SESSION_SCOPE_MISMATCH", false)
        else persist()
    }

    internal suspend fun clearForLogout(clear: suspend () -> Unit) = writes.withLock { clear() }

    /** 같은 Native Firebase principal로 서버가 함께 반환한 해석 결과를 mirror에 반영합니다. */
    internal suspend fun acceptAuthoritative(
        context: Context,
        rawValue: Map<String, Any?>,
        expected: NativeSession = NativeSession.current(context)
    ): NativeMembershipResolution = mutex.withLock { decodeAndPersist(context, rawValue, expected) }

    suspend fun refresh(context: Context): NativeMembershipResolution = mutex.withLock {
        val expected = NativeSession.current(context)
        val result = CallableHouseholdCommandClient(
            FirebaseAuthenticatedCallableGateway()
        ).execute(
            HouseholdCommandEnvelopeV1.createPrincipal(
                command = HouseholdCommandKind.RESOLVE_SIGNED_IN_USER,
                operationId = UUID.randomUUID().toString()
            )
        )

        when (result) {
            is HouseholdCommandResult.Succeeded -> decodeAndPersist(context, result.value, expected)
            is HouseholdCommandResult.RetryableFailure ->
                NativeMembershipResolution.Failed(result.code, retryable = true)
            is HouseholdCommandResult.Rejected ->
                NativeMembershipResolution.Failed(result.code, retryable = false)
            is HouseholdCommandResult.Conflict ->
                NativeMembershipResolution.Failed("MEMBERSHIP_CONFLICT", retryable = false)
            is HouseholdCommandResult.ContractFailure ->
                NativeMembershipResolution.Failed(result.code, retryable = false)
        }
    }

    private suspend fun decodeAndPersist(context: Context, rawValue: Any?, expected: NativeSession): NativeMembershipResolution {
        val value = rawValue as? Map<*, *>
            ?: return NativeMembershipResolution.Failed("MEMBERSHIP_RESPONSE_INVALID", false)
        return when (value["kind"]?.toString()) {
            "first-visit-required" -> withContext(Dispatchers.IO) {
                commitIfCurrent(expected, { NativeSession.current(context) }) {
                    HouseholdPreferences.clearHouseholdKey(context.applicationContext)
                    NativeMembershipResolution.FirstVisit
                }
            }
            "membership-found" -> {
                val membership = value["membership"] as? Map<*, *>
                    ?: return NativeMembershipResolution.Failed("MEMBERSHIP_RESPONSE_INVALID", false)
                val householdId = membership["householdId"]?.toString().orEmpty()
                val memberId = membership["memberId"]?.toString().orEmpty()
                val displayName = membership["displayName"]?.toString().orEmpty()
                if (householdId.isBlank() || memberId.isBlank() || displayName.isBlank()) {
                    return NativeMembershipResolution.Failed("MEMBERSHIP_RESPONSE_INVALID", false)
                }
                val name = if (value.containsKey("household")) householdName(value, householdId)
                    else readVerifiedHouseholdName(householdId)
                withContext(Dispatchers.IO) {
                    commitIfCurrent(expected, { NativeSession.current(context) }) {
                        val generation = HouseholdPreferences.replaceAuthenticatedSession(
                            context.applicationContext, householdId, memberId, displayName, name
                        )
                        NativeMembershipResolution.Ready(CaptureSessionScope(householdId, memberId, generation))
                    }
                }
            }
            else -> NativeMembershipResolution.Failed("MEMBERSHIP_RESPONSE_INVALID", false)
        }
    }

    // 새 가구에는 구형 members 배열이 없어 로그인 응답에서 household 전체가 생략될 수 있습니다.
    // 서버가 확인한 가구 문서만 읽습니다. 표시 이름 조회 실패로 로그인이나 결제 처리를 막지 않습니다.
    private suspend fun readVerifiedHouseholdName(householdId: String): String? = withTimeoutOrNull(1_500L) {
        try {
            FirebaseFirestore.getInstance().collection("households").document(householdId)
                .get(Source.SERVER).await().getString("name")?.trim()?.takeIf { it.isNotEmpty() }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
    }

    /** 표시용 이름도 검증된 membership과 같은 가구에서만 가져옵니다. */
    internal fun householdName(value: Map<*, *>, householdId: String): String? {
        val household = value["household"] as? Map<*, *> ?: return null
        if (household["id"] != householdId) return null
        return (household["name"] as? String)?.trim()?.takeIf(String::isNotEmpty)
    }
}

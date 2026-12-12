package com.household.account.data

import com.household.account.paymentcapture.CaptureDeliveryFailure
import com.household.account.paymentcapture.CaptureSessionScope
import com.household.account.paymentcapture.RawNotificationCandidate
import com.household.account.server.AuthenticatedCallableGateway
import com.household.account.server.FirebaseAuthenticatedCallableGateway
import kotlinx.coroutines.delay

internal data class DiagnosticSession(val uid: String, val scope: CaptureSessionScope)

class NotificationDebugLogRepository(
    private val gateway: AuthenticatedCallableGateway = FirebaseAuthenticatedCallableGateway()
) {
    internal suspend fun saveIfCurrent(
        receivedBy: DiagnosticSession,
        currentSession: () -> DiagnosticSession?,
        packageName: String,
        candidate: RawNotificationCandidate,
        captureFailure: CaptureDeliveryFailure? = null
    ) {
        // 결제 저장과 App Check 토큰 경쟁을 피하고 대기 중 계정이 바뀌면 원문을 폐기합니다.
        delay(5_000L)
        if (receivedBy != currentSession()) return
        saveRawLog(
            packageName, candidate.title, candidate.text, candidate.bigText,
            candidate.textLines, candidate.fullText, candidate.postedAtMillis, captureFailure
        )
    }

    suspend fun saveRawLog(
        packageName: String,
        title: String,
        text: String,
        bigText: String,
        textLines: List<String>,
        fullText: String,
        postedAtMillis: Long,
        captureFailure: CaptureDeliveryFailure? = null
    ) {
        val payload = mapOf(
            "packageName" to packageName,
            "title" to title,
            "text" to text,
            "bigText" to bigText,
            "textLines" to textLines,
            "fullText" to fullText,
            "postedAtMillis" to postedAtMillis
        ) + (captureFailure?.let { mapOf("captureFailure" to it.toMap()) } ?: emptyMap())

        gateway.call(FUNCTION_NAME, payload)
    }

    companion object {
        internal const val FUNCTION_NAME = "submitNotificationDiagnostic"
    }
}

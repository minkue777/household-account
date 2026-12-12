package com.household.account.service

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import com.google.firebase.auth.FirebaseAuth
import com.household.account.BuildConfig
import com.household.account.data.DiagnosticSession
import com.household.account.data.NotificationDebugLogRepository
import com.household.account.paymentcapture.AndroidCaptureDelivery
import com.household.account.paymentcapture.AndroidCaptureLatencyTelemetry
import com.household.account.paymentcapture.CaptureLatencyStage
import com.household.account.paymentcapture.CaptureDeliveryFailure
import com.household.account.paymentcapture.PaymentSourceRegistry
import com.household.account.paymentcapture.RawNotificationCandidate
import com.household.account.paymentcapture.RawNotificationCandidateFactory
import com.household.account.paymentcapture.RawNotificationEnvelopeV1
import com.household.account.paymentcapture.RawNotificationForwardingPolicy
import com.household.account.paymentcapture.RawNotificationGroupSummaryPolicy
import com.household.account.paymentcapture.RawNotificationObservationId
import com.household.account.paymentcapture.RawNotificationSnapshot
import com.household.account.paymentcapture.RegisteredNotificationSource
import com.household.account.util.HouseholdPreferences
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class CardNotificationListenerService : NotificationListenerService() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val notificationDebugLogRepository = NotificationDebugLogRepository()

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        sbn ?: return
        val notification = sbn.notification
        val receivedAtElapsedRealtime = AndroidCaptureLatencyTelemetry.elapsedRealtimeMillis()

        val packageName = sbn.packageName
        val source = PaymentSourceRegistry.resolve(packageName)
        val trace = if (BuildConfig.NOTIFICATION_DIAGNOSTICS) {
            runCatching {
                NotificationDiagnostics.record(packageName, sbn.postTime) {
                    val extras = notification.extras
                    val body = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.joinToString("\n")
                        ?: extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()
                        ?: extras.getCharSequence(Notification.EXTRA_TEXT)?.toString().orEmpty()
                    PaymentNotificationFormat.describe(
                        extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty(), body
                    )
                }
            }.getOrNull()
        } else null

        try {
            if (source == null) {
                trace?.update("미지원 앱 · 등록된 파서 없음")
                return
            }
            if (
                RawNotificationGroupSummaryPolicy.shouldSkip(
                    source = source,
                    isGroupSummary = (
                        notification.flags and Notification.FLAG_GROUP_SUMMARY
                    ) != 0
                )
            ) {
                trace?.update("묶음 알림 요약")
                return
            }
            val extras = notification.extras

            val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: ""
            val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: ""
            val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString() ?: ""
            val textLines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)
                ?.map { it?.toString().orEmpty().trim() }
                ?.filter { it.isNotEmpty() }
                ?: emptyList()
            val candidates = RawNotificationCandidateFactory.create(
                source = source,
                snapshot = RawNotificationSnapshot(
                    postedAtMillis = sbn.postTime,
                    title = title,
                    text = text,
                    bigText = bigText,
                    textLines = textLines,
                    structuredMessages = if (
                        source == RegisteredNotificationSource.KAKAO_TALK_FINANCIAL
                    ) {
                        NotificationMessageExtractor.extract(notification)
                    } else {
                        emptyList()
                    }
                )
            )
            if (candidates.isEmpty()) {
                trace?.update("읽을 수 있는 본문 없음")
                return
            }
            val receivedBy = runCatching { currentDiagnosticSession() }.getOrNull()

            val recentKeys = mutableMapOf<String, String>()
            val deliveries = candidates.mapNotNull { candidate ->
                if (
                    !RawNotificationForwardingPolicy.shouldForward(
                        source,
                        candidate.title,
                        forwardingCandidateText(source, candidate)
                    )
                ) return@mapNotNull null

                val envelope = createRawEnvelope(packageName, source, candidate)
                recentKeys[envelope.observationId] = if (source == RegisteredNotificationSource.KAKAO_TALK_FINANCIAL) {
                    envelope.observationId
                } else {
                    java.util.UUID.nameUUIDFromBytes("$packageName\n${candidate.fullText}".toByteArray(Charsets.UTF_8)).toString()
                }
                candidate to envelope
            }
            if (deliveries.isEmpty()) {
                trace?.update("기기 필터에서 제외")
                return
            }
            trace?.update("전송 중")

            serviceScope.launch {
                val journaled = mutableSetOf<String>()
                val failures = mutableMapOf<String, CaptureDeliveryFailure>()
                AndroidCaptureDelivery.enqueueBatchAndFlush(
                    applicationContext,
                    deliveries.map { (_, envelope) -> envelope },
                    recentKeys = recentKeys,
                    onJournaled = { envelope ->
                        journaled += envelope.observationId
                        AndroidCaptureLatencyTelemetry.mark(
                            observationId = envelope.observationId,
                            stage = CaptureLatencyStage.NOTIFICATION_RECEIVED,
                            atElapsedRealtimeMillis = receivedAtElapsedRealtime
                        )
                    },
                    onFailure = { failures[it.observationId] = it }
                )
                if (journaled.isEmpty() && failures.isEmpty()) trace?.update("중복 또는 전송 대상 없음")
                deliveries.forEach { (candidate, envelope) ->
                    // 임시 parser 진단은 QuickEdit 표시가 끝난 뒤 보내 네트워크와
                    // App Check token을 결제 저장의 빠른 경로와 경쟁시키지 않습니다.
                    if (envelope.observationId in journaled || envelope.observationId in failures) {
                        saveDiagnostic(receivedBy, packageName, candidate, failures[envelope.observationId], trace)
                    }
                }
            }
        } catch (_: Exception) {
            trace?.update("알림 해석 오류")
        }
    }

    private fun forwardingCandidateText(
        source: RegisteredNotificationSource,
        candidate: RawNotificationCandidate
    ): String = if (source == RegisteredNotificationSource.KAKAO_TALK_FINANCIAL) {
        candidate.bodyText
    } else {
        candidate.fullText
    }

    private fun createRawEnvelope(
        packageName: String,
        source: RegisteredNotificationSource,
        candidate: RawNotificationCandidate
    ): RawNotificationEnvelopeV1 = if (
        source == RegisteredNotificationSource.KAKAO_TALK_FINANCIAL
    ) {
        RawNotificationObservationId.createKakaoEnvelope(
            packageName = packageName,
            candidate = candidate
        )
    } else {
        RawNotificationEnvelopeV1.create(
            packageName = packageName,
            postedAtMillis = candidate.postedAtMillis,
            title = candidate.title,
            text = candidate.text,
            bigText = candidate.bigText,
            textLines = candidate.textLines
        )
    }

    private fun currentDiagnosticSession(): DiagnosticSession? {
        val uid = FirebaseAuth.getInstance().currentUser?.uid ?: return null
        val scope = HouseholdPreferences.currentScope(applicationContext)
        return if (scope.isUsable) DiagnosticSession(uid, scope) else null
    }

    private fun saveDiagnostic(
        receivedBy: DiagnosticSession?,
        packageName: String,
        candidate: RawNotificationCandidate,
        failure: CaptureDeliveryFailure?,
        trace: NotificationDiagnostics.Entry?
    ) {
        if (receivedBy == null) {
            trace?.update("로그인 세션 없음")
            return
        }
        serviceScope.launch {
            try {
                val result = notificationDebugLogRepository.saveIfCurrent(
                    receivedBy, ::currentDiagnosticSession, packageName, candidate, failure
                )
                trace?.update(if (failure == null) result else "전송 실패 ${failure.code} · $result")
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                trace?.update("서버 진단 요청 실패")
                // 진단 실패로 결제 전송을 재시도하지 않습니다.
            }
        }
    }
}

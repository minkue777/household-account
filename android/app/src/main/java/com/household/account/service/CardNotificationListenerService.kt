package com.household.account.service

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import com.google.firebase.auth.FirebaseAuth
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

    companion object {
        private val debugOnlyNotificationPackages = setOf(
            "com.shcard.smartpay",
            "com.hyundaicard.appcard",
            "com.hanaskcard.paycla",
            "com.wooricard.smartapp",
            "com.ibk.cdp",
            "kr.co.citibank.citimobile",
            "com.epost.psf.sdsi",
            "com.epost.psf.ss",
            "com.kakaobank.channel",
            "com.kbankwith.smartbank",
            "com.scbank.ma30",
            "co.kr.kdb.android.smartkdb",
            "kr.co.dgb.dgbm",
            "kr.co.busanbank.mbp",
            "com.knb.psb",
            "com.kjbank.asb.pbanking",
            "kr.co.jbbank.privatebank",
            "com.jejubank.smartnew",
            "com.suhyup.pesmb",
            "com.suhyup.psmb",
            "kr.co.cu.onbank",
            "com.smg.spbs"
        )
    }

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val notificationDebugLogRepository = NotificationDebugLogRepository()

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        sbn ?: return
        val notification = sbn.notification
        val receivedAtElapsedRealtime = AndroidCaptureLatencyTelemetry.elapsedRealtimeMillis()

        try {
            val packageName = sbn.packageName
            val source = PaymentSourceRegistry.resolve(packageName)
            if (source == null && packageName !in debugOnlyNotificationPackages) return
            if (
                RawNotificationGroupSummaryPolicy.shouldSkip(
                    source = source,
                    isGroupSummary = (
                        notification.flags and Notification.FLAG_GROUP_SUMMARY
                    ) != 0
                )
            ) return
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
            if (candidates.isEmpty()) return
            val receivedBy = runCatching { currentDiagnosticSession() }.getOrNull()

            if (source == null) {
                candidates.forEach { candidate ->
                    saveDiagnostic(receivedBy, packageName, candidate)
                }
                return
            }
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
            if (deliveries.isEmpty()) return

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
                deliveries.forEach { (candidate, envelope) ->
                    // 임시 parser 진단은 QuickEdit 표시가 끝난 뒤 보내 네트워크와
                    // App Check token을 결제 저장의 빠른 경로와 경쟁시키지 않습니다.
                    if (envelope.observationId in journaled || envelope.observationId in failures) {
                        saveDiagnostic(receivedBy, packageName, candidate, failures[envelope.observationId])
                    }
                }
            }
        } catch (_: Exception) {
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
        failure: CaptureDeliveryFailure? = null
    ) {
        if (receivedBy == null) return
        serviceScope.launch {
            try {
                notificationDebugLogRepository.saveIfCurrent(
                    receivedBy, ::currentDiagnosticSession, packageName, candidate, failure
                )
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // 진단 실패로 결제 전송을 재시도하지 않습니다.
            }
        }
    }
}

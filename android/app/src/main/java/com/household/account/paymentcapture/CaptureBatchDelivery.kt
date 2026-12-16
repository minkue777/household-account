package com.household.account.paymentcapture

/** OS 알림의 모든 후보를 먼저 내구화한 뒤 재시도와 같은 전달 경로를 사용합니다. */
internal suspend fun enqueueAndSubmitCaptureBatch(
    queue: CaptureDeliveryQueue,
    scope: CaptureSessionScope,
    envelopes: List<CaptureDeliveryEnvelope>,
    client: CaptureSubmissionClient,
    recentKeys: Map<String, String> = emptyMap(),
    afterJournalPersisted: (List<CaptureDeliveryEnvelope>) -> Unit = {},
    beforeCommitFollowUps: suspend (List<CaptureDeliveryFollowUp>) -> Unit = {},
    onFailure: (CaptureDeliveryFailure) -> Unit = {}
): CaptureFlushOutcome? {
    val persistedEnvelopes = when (val result = queue.enqueueAll(scope, envelopes, recentKeys)) {
        is CaptureBatchEnqueueResult.Accepted -> result.persistedEnvelopes
        is CaptureBatchEnqueueResult.PayloadConflict -> {
            throw CaptureIdempotencyPayloadMismatchException(result.observationId)
        }
        CaptureBatchEnqueueResult.Rejected -> {
            envelopes.forEach {
                onFailure(CaptureDeliveryFailure(it.observationId, CaptureDeliveryFailureStage.ENQUEUE, "SCOPE_UNAVAILABLE"))
            }
            return null
        }
    }
    if (persistedEnvelopes.isEmpty()) return null
    afterJournalPersisted(persistedEnvelopes)

    return queue.flush(scope, client, beforeCommitFollowUps, onFailure)
}

/**
 * 동일 원문으로 거래 생성이 확인되면 서버 진단도 파싱 성공으로 저장을 건너뜁니다.
 * 카톡은 전송 시 제목·시각이 바뀔 수 있고, 긴 원문은 전송 한도에 따라 잘릴 수 있습니다.
 */
internal fun CaptureFlushOutcome?.canSkipPaymentDiagnostic(
    candidate: RawNotificationCandidate,
    envelope: RawNotificationEnvelopeV1,
    failure: CaptureDeliveryFailure?
): Boolean {
    if (failure != null || this == null || candidate.origin != RawNotificationCandidateOrigin.STANDARD) return false
    val sent = envelope.notification
    return sent.title == candidate.title && sent.text == candidate.text &&
        sent.bigText == candidate.bigText && sent.textLines == candidate.textLines &&
        followUps.any { it.observationId == envelope.observationId }
}

internal class CaptureIdempotencyPayloadMismatchException(
    observationId: String
) : IllegalStateException("Capture payload does not match observation id: $observationId")

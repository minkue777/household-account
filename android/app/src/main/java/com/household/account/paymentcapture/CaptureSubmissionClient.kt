package com.household.account.paymentcapture

import com.household.account.data.CategoryData
import com.household.account.quickedit.NativeQuickEditToken
import com.household.account.server.AuthenticatedCallableGateway

data class CaptureBranchReceipt(
    val kind: String,
    val resourceId: String? = null,
    val aggregateVersion: Int? = null,
    val retryable: Boolean = false,
    val quickEditSnapshot: CaptureQuickEditSnapshot? = null
)

data class CaptureSubmissionReceipt(
    val completion: String,
    val transaction: CaptureBranchReceipt?,
    val balance: CaptureBranchReceipt?,
    val quickEditPending: Boolean = false
)

interface CaptureSubmissionClient {
    suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt
}

class CallableCaptureSubmissionClient(
    private val gateway: AuthenticatedCallableGateway
) : CaptureSubmissionClient {

    override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
        val functionName = when (envelope) {
            is RawNotificationEnvelopeV1 -> RAW_NOTIFICATION_FUNCTION_NAME
            is CaptureEnvelopeV1 -> LEGACY_ENVELOPE_FUNCTION_NAME
        }
        val response = gateway.call(functionName, envelope.toMap())
        if ("contractVersion" in response && response["contractVersion"] != "capture-submission-response.v1") {
            throw CaptureSubmissionContractException("CAPTURE_RESPONSE_VERSION_INVALID")
        }
        val result = if ("result" in response) response.objectValue("result")
            ?: throw CaptureSubmissionContractException("CAPTURE_RESPONSE_INVALID")
        else response
        if ("observationId" in result && result["observationId"] != envelope.observationId) {
            throw CaptureSubmissionContractException("CAPTURE_OBSERVATION_ID_MISMATCH")
        }
        val nativeQuickEdit = (envelope as? RawNotificationEnvelopeV1)
            ?.takeIf { result["observationId"] == it.observationId }?.nativeQuickEdit
        val transaction = result.branch("transactionResult", transactionBranch = true, nativeQuickEdit = nativeQuickEdit)
        val balance = result.branch("balanceResult", transactionBranch = false)
        val retryable = transaction?.retryable == true || balance?.retryable == true
        val completion = when (result["completion"]) {
            "partial-retryable" -> "partial-retryable"
            "terminal" -> when {
                retryable -> null
                transaction != null || balance != null -> "terminal"
                envelope is RawNotificationEnvelopeV1 && result["observationId"] == envelope.observationId -> "terminal"
                else -> null
            }
            null -> when {
                retryable -> "partial-retryable"
                transaction != null || balance != null -> "terminal"
                else -> null
            }
            else -> null
        } ?: throw CaptureSubmissionContractException("CAPTURE_COMPLETION_INVALID")
        return CaptureSubmissionReceipt(
            completion = completion,
            transaction = transaction,
            balance = balance,
            // 승인은 서버 파서가 판정합니다. 기기에 확정 거래나 원문을 추가로 저장하지 않습니다.
            quickEditPending = envelope is RawNotificationEnvelopeV1 && completion == "terminal" &&
                transaction == null && balance == null && result["observationId"] == envelope.observationId &&
                result["deviceProcessing"] == "queued" && result["quickEditPending"] == true
        )
    }

    private fun Map<String, Any?>.branch(
        key: String, transactionBranch: Boolean, nativeQuickEdit: NativeQuickEditToken? = null
    ): CaptureBranchReceipt? {
        if (!containsKey(key)) return null
        val branch = objectValue(key) ?: throw CaptureSubmissionContractException("CAPTURE_BRANCH_INVALID")
        return branch.toReceipt(transactionBranch, nativeQuickEdit)
    }

    private fun Map<String, Any?>.toReceipt(
        transactionBranch: Boolean, nativeQuickEdit: NativeQuickEditToken?
    ): CaptureBranchReceipt {
        val kind = this["kind"] as? String ?: throw CaptureSubmissionContractException("CAPTURE_BRANCH_INVALID")
        val retryable = when (kind.lowercase()) {
            "retryablefailure", "retryable-failure" -> true
            "rejected" -> false
            in (if (transactionBranch) TRANSACTION_KINDS else BALANCE_KINDS) -> false
            else -> throw CaptureSubmissionContractException("CAPTURE_BRANCH_INVALID")
        }
        val resourceId = when {
            !transactionBranch -> this["balanceId"]?.toString()
            kind.equals("duplicate", ignoreCase = true) -> this["existingTransactionId"]?.toString()
            else -> this["transactionId"]?.toString()
        }
        val version = (this["aggregateVersion"] as? Number)?.toInt()
            ?: (this["transactionVersion"] as? Number)?.toInt()

        if (
            transactionBranch &&
            kind.equals("created", ignoreCase = true) &&
            (resourceId.isNullOrBlank() || version == null || version < 1)
        ) {
            throw CaptureSubmissionContractException("CREATED_TRANSACTION_RECEIPT_INVALID")
        }

        val quickEditSnapshot = if (
            transactionBranch &&
            kind.equals("created", ignoreCase = true)
        ) {
            val raw = objectValue("quickEditSnapshot")
            val snapshot = raw?.toQuickEditSnapshot()?.takeIf {
                it.transactionId == resourceId && it.aggregateVersion == version
            }
            // 일반 가구의 created 응답에는 원문 전송 때 발급한 권한을 붙이지 않습니다.
            if (raw?.get("nativeQuickEdit") == true) {
                if (snapshot == null || nativeQuickEdit == null) {
                    throw CaptureSubmissionContractException("NATIVE_QUICK_EDIT_INVALID")
                }
                snapshot.copy(nativeQuickEdit = nativeQuickEdit)
            } else snapshot
        } else {
            null
        }

        return CaptureBranchReceipt(
            kind = kind,
            resourceId = resourceId,
            aggregateVersion = version,
            retryable = retryable,
            quickEditSnapshot = quickEditSnapshot
        )
    }

    @Suppress("UNCHECKED_CAST")
    private fun Map<String, Any?>.objectValue(key: String): Map<String, Any?>? =
        this[key] as? Map<String, Any?>

    private fun Map<String, Any?>.toQuickEditSnapshot(): CaptureQuickEditSnapshot? {
        val transactionId = this["transactionId"] as? String ?: return null
        val merchant = this["merchant"] as? String ?: return null
        val amount = (this["amountInWon"] as? Number)?.toInt() ?: return null
        val accountingDate = this["accountingDate"] as? String ?: return null
        val localTime = this["localTime"] as? String ?: return null
        val categoryId = this["categoryId"] as? String ?: return null
        val memo = this["memo"] as? String ?: return null
        val aggregateVersion = (this["aggregateVersion"] as? Number)?.toInt() ?: return null
        val rawTags = this["tags"]
        val tags = if (!containsKey("tags")) emptyList() else {
            if (rawTags !is List<*> || rawTags.any { it !is String }) return null
            rawTags.filterIsInstance<String>()
        }
        if (
            transactionId.isBlank() ||
            merchant.isBlank() ||
            amount <= 0 ||
            accountingDate.isBlank() ||
            categoryId.isBlank() ||
            aggregateVersion < 1
        ) {
            return null
        }
        return CaptureQuickEditSnapshot(
            transactionId = transactionId,
            merchant = merchant,
            amountInWon = amount,
            accountingDate = accountingDate,
            localTime = localTime,
            categoryId = categoryId,
            memo = memo,
            aggregateVersion = aggregateVersion,
            tags = tags,
            categories = readCategories(this["categories"], categoryId)
        )
    }

    // 부가 정보 오류는 거래 접수나 편집에 영향을 주지 않고 기존 목록 조회로 복구합니다.
    private fun readCategories(raw: Any?, selectedId: String): List<CategoryData> {
        if (raw !is List<*>) return emptyList()
        val ids = mutableSetOf<String>()
        val categories = raw.mapIndexed { index, value ->
            val row = value as? Map<*, *> ?: return emptyList()
            val id = row["categoryId"] as? String ?: return emptyList()
            val label = row["name"] as? String ?: return emptyList()
            val color = row["color"] as? String ?: return emptyList()
            if (id.isBlank() || !ids.add(id) || label.isBlank() || !HEX_COLOR.matches(color)) return emptyList()
            CategoryData(id = id, key = id, label = label, color = color, order = index)
        }
        return if (selectedId in ids) categories else emptyList()
    }

    companion object {
        private val HEX_COLOR = Regex("#[0-9a-fA-F]{6}")
        private val TRANSACTION_KINDS = setOf("created", "duplicate", "cancelled", "needsconfirmation", "notfound")
        private val BALANCE_KINDS = setOf("recorded")
        const val RAW_NOTIFICATION_FUNCTION_NAME = "submitAndroidRawNotification"
        const val LEGACY_ENVELOPE_FUNCTION_NAME = "submitCaptureEnvelope"
    }
}

class CaptureSubmissionContractException(code: String) : IllegalStateException(code)

package com.household.account.quickedit

import com.household.account.ledger.HouseholdCommandKind
import org.json.JSONObject
import java.util.UUID

/** Map 순서는 무시하고 태그·분할 항목의 순서와 문자열 경계는 보존합니다. */
internal fun quickEditOperationId(kind: HouseholdCommandKind, payload: Map<String, Any?>): String {
    val identity = quickEditJson(listOf(kind.wireName, payload))
    return UUID.nameUUIDFromBytes(identity.toByteArray(Charsets.UTF_8)).toString()
}

/** 이미 구버전에서 접수한 요청과 같은 원문인지 확인할 때만 사용합니다. */
internal fun legacyQuickEditOperationId(kind: HouseholdCommandKind, payload: Map<String, Any?>): String {
    val identity = "${payload["transactionId"]}|${payload["expectedVersion"]}|${kind.wireName}|$payload"
    return UUID.nameUUIDFromBytes(identity.toByteArray(Charsets.UTF_8)).toString()
}

private fun quickEditJson(value: Any?): String = when (value) {
    null -> "null"
    is String -> JSONObject.quote(value)
    is Number, is Boolean -> value.toString()
    is List<*> -> value.joinToString(",", "[", "]") { quickEditJson(it) }
    is Map<*, *> -> value.entries.sortedBy { it.key as String }.joinToString(",", "{", "}") {
        JSONObject.quote(it.key as String) + ":" + quickEditJson(it.value)
    }
    else -> error("Unsupported QuickEdit payload type")
}

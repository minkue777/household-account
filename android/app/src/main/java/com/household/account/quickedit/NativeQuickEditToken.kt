package com.household.account.quickedit

import java.security.SecureRandom

/** 승인 한 건에만 쓰는 임시 권한입니다. 객체를 출력해도 값이 노출되지 않습니다. */
@JvmInline
value class NativeQuickEditToken(val value: String) {
    init {
        require(format.matches(value)) { "Invalid native QuickEdit token" }
    }

    override fun toString() = "[redacted]"

    companion object {
        private val format = Regex("[0-9a-f]{64}")
        private val random = SecureRandom()

        fun generate() = NativeQuickEditToken(ByteArray(32).also(random::nextBytes).toHexString())
    }
}

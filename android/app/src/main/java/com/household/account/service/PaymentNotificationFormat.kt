package com.household.account.service

/** 진단 DB에는 금액 자릿수, 줄바꿈, 결제 용어 이외의 원문을 남기지 않습니다. */
internal object PaymentNotificationFormat {
    private val secret = Regex("인증|비밀번호|암호|OTP|보안코드|verification|passcode", RegexOption.IGNORE_CASE)
    private val money = Regex("""\d[\d,]*\s*(?:원|엔|JPY|KRW)""")
    private val event = Regex("승인|결제|취소|사용|이용|잔액|출금|입금|납부|청구|환불")
    private val token = Regex("""\d+|${event.pattern}|일시불|할부|카드|체크|신용|후불교통|완료|거절|원|엔|JPY|KRW|[.,:/() *\n]|.""")
    private val hidden = Regex("…+")

    fun describe(title: String, body: String): String {
        val text = (title.take(256) + "\n" + body.take(2048)).trim()
        if (secret.containsMatchIn(text) || !money.containsMatchIn(text) || !event.containsMatchIn(text)) return ""
        return token.replace(text) {
            when {
                it.value.first().isDigit() -> "#".repeat(it.value.length.coerceAtMost(12))
                it.value.length == 1 && it.value !in "원엔.,:/() *\n" -> "…"
                else -> it.value
            }
        }.replace(hidden, "…").take(384)
    }
}

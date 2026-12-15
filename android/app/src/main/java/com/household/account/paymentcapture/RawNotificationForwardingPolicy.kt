package com.household.account.paymentcapture

/** 공용 iPhone 단축어와 같은 전송 조건입니다. 거래 여부와 카드사는 서버에서 판정합니다. */
object RawNotificationForwardingPolicy {
    private val won = Regex("""(?<![0-9])(?<![0-9][.,])(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)[ ]?원""")
    private val sensitive = Regex(
        """인\s*증|비밀\s*번호|일회용|본인\s*확인|(?:보안|확인|로그인|인가|접속|승인용)\s*(?:번호|코드)|OTP|pass(?:word|code)|(?:verification|security|login|one[- ]time)\s*(?:code|pin)|hca-shortcut\.v1\.""",
        RegexOption.IGNORE_CASE
    )
    private val cityGasMarker = Regex("""도시가스(?:\s*요금)?\s*청구""")

    fun shouldForward(source: RegisteredNotificationSource, candidate: RawNotificationCandidate): Boolean {
        // 금액은 선택한 본문에서만 찾고, 함께 전송되는 다른 표시 필드의 인증정보도 제외합니다.
        if (sensitive.containsMatchIn(candidate.text) || sensitive.containsMatchIn(candidate.bigText)) return false
        return shouldForward(source, candidate.title, candidate.bodyText)
    }

    fun shouldForward(source: RegisteredNotificationSource, title: String, candidateText: String): Boolean {
        if (sensitive.containsMatchIn(title) || sensitive.containsMatchIn(candidateText)) return false
        return when (source) {
            RegisteredNotificationSource.SMS, RegisteredNotificationSource.KAKAO_TALK_FINANCIAL ->
                won.containsMatchIn(candidateText)
            else -> title.isNotBlank() || candidateText.isNotBlank()
        }
    }

    // 기존 관측 ID와 도시가스 제목 보존에만 사용합니다. 전송 여부에는 관여하지 않습니다.
    fun kakaoCandidateKind(body: String): KakaoFinancialCandidateKind =
        if (cityGasMarker.containsMatchIn(body)) KakaoFinancialCandidateKind.CITY_GAS
        else KakaoFinancialCandidateKind.CARD
}

enum class KakaoFinancialCandidateKind {
    CARD,
    CITY_GAS
}

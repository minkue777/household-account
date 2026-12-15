package com.household.account.paymentcapture

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RawNotificationForwardingPolicyTest {
    private val messengers = listOf(RegisteredNotificationSource.SMS, RegisteredNotificationSource.KAKAO_TALK_FINANCIAL)

    @Test
    fun amountInBodyIsEnoughForMessagesAndKakao() {
        val hana = "하나(4*7*) 김*준님\n일시불 12,340원\n09/15 09:37\n누적 89,000원\n예시 백화점"
        val accepted = listOf(
            hana, hana.replace("누적 89,000원", "승인"), "삼성8481승인취소 198,000원 08/08 14:01 신세계사우스시티",
            "[Web발신] 삼성1876승인 20,300원", "NH카드4*3*승인\n김*준\n5,760원 일시불\n07/30 19:09\n예시매장",
            "국민행복카드(신용)농협(4321) 가맹점에서 7,900원 사용",
            "[NH농협카드] 07월분 아파트관리비 182,000원 카드 정상(승인)납부 완료.",
            "도시가스요금 청구서 납부하실 총 금액은 48,210원", "이벤트 안내 10,000원", "[광고] 0원",
            "12,000원 보내줘", "포인트 1234 원", "1원", "1,234,567 원", "1234567원"
        )
        val excluded = listOf(
            "오늘 저녁에 만나요", "응원합니다", "원화",
            "12,34원", "12.34원", "1  원", "1\t원", "금액 4,500", "삼성1234승인"
        )
        for (source in messengers) {
            for (body in accepted) assertTrue(body, RawNotificationForwardingPolicy.shouldForward(source, "", body))
            for (body in excluded) assertFalse(body, RawNotificationForwardingPolicy.shouldForward(source, "제목 3,000원", body))
        }
    }

    @Test
    fun financeAppsNeedNoTransactionMarkers() {
        for (source in RegisteredNotificationSource.entries - messengers.toSet()) {
            assertTrue(source.name, RawNotificationForwardingPolicy.shouldForward(source, "새 알림", ""))
            assertTrue(source.name, RawNotificationForwardingPolicy.shouldForward(source, "", "내용 확인"))
            assertFalse(source.name, RawNotificationForwardingPolicy.shouldForward(source, "", "  "))
        }
        assertTrue(RawNotificationForwardingPolicy.shouldForward(RegisteredNotificationSource.TOSS_BANK, "2,000걸음", "걸음 수 알림"))
    }

    @Test
    fun checksTheSelectedBodyAndAllTransmittedFields() {
        val sms = RegisteredNotificationSource.SMS
        val snapshot = RawNotificationSnapshot(1L, "제목 1,200원", "내용 보기", "원문 보기", emptyList())
        fun accepts(value: RawNotificationSnapshot): Boolean =
            RawNotificationForwardingPolicy.shouldForward(sms, RawNotificationCandidateFactory.create(sms, value).single())
        assertFalse(accepts(snapshot))
        assertTrue(accepts(snapshot.copy(bigText = "12,000원 보내줘")))
        assertFalse(accepts(snapshot.copy(text = "인증번호 9876", bigText = "12,000원 보내줘")))
        assertFalse(accepts(snapshot.copy(bigText = "보안코드", textLines = listOf("결제 3,000원"))))
    }

    @Test
    fun neverForwardSecretsEvenWhenAmountIsPresent() {
        for (source in RegisteredNotificationSource.entries) {
            for (word in listOf("인 증", "OTP", "보안 번호", "비밀번호", "로그인코드", "일회용", "passcode", "Security PIN", "hca-shortcut.v1.")) {
                assertFalse(word, RawNotificationForwardingPolicy.shouldForward(source, "", "$word 1,200원"))
                assertFalse(word, RawNotificationForwardingPolicy.shouldForward(source, word, "1,200원"))
            }
        }
    }
}

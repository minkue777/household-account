package com.household.account.service

import org.junit.Assert.assertEquals
import org.junit.Test

class PaymentNotificationFormatTest {
    @Test fun hidesMessagesAndVerificationCodesEvenWhenMoneyIsPresent() {
        for (body in listOf("오늘 같이 밥 먹자", "12,000원", "승인 3,000원 인증번호 123456", "OTP 789123 결제 1,200원")) {
            assertEquals("", PaymentNotificationFormat.describe("알림", body))
        }
    }

    @Test fun keepsThePaymentLayoutWithoutMerchantNameOrNumbers() {
        assertEquals("…카드#### 승인\n##,###원 …\n##/## ##:##",
            PaymentNotificationFormat.describe("테스트카드1234 승인", "12,000원 가상가게\n11/12 18:20"))
    }
}

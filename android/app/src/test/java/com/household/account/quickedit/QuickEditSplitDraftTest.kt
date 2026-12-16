package com.household.account.quickedit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class QuickEditSplitDraftTest {
    private val original = QuickEditDraft("마트", 10_001, "food", "공동 결제", listOf("여행"))

    @Test fun `홀수 원도 손실 없이 나누며 어느 행을 고쳐도 상대 행은 잔액이 된다`() {
        val split = QuickEditSplitDraft(original)
        assertEquals(listOf(5_000, 5_001), split.items.map { it.amount })
        split.setAmount(1, 7_000)
        assertEquals(listOf(3_001, 7_000), split.items.map { it.amount })
        split.setAmount(0, 10_000)
        assertEquals(listOf(10_000, 1), split.items.map { it.amount })
        assertNull(split.validationError())
    }

    @Test fun `총액이 맞아도 0원 또는 음수 항목이 있으면 제출하지 못한다`() {
        val split = QuickEditSplitDraft(original)
        for (amount in listOf(0, -1, original.amountInWon, original.amountInWon + 1)) {
            split.setAmount(0, amount)
            assertNotNull("분할액 $amount", split.validationError())
        }
        split.setAmount(0, 1)
        assertNull(split.validationError())
    }

    @Test fun `세 항목부터는 수동 금액을 유지하고 남은 금액만 새 항목에 배정한다`() {
        val split = QuickEditSplitDraft(original)
        split.add()
        split.setAmount(0, 1_000)
        split.setAmount(2, 2_000)
        assertNotNull(split.validationError())
        split.add()
        assertEquals(listOf(1_000, 5_001, 2_000, 2_000), split.items.map { it.amount })
        assertNull(split.validationError())
        split.remove(2)
        assertNotNull(split.validationError())
        split.remove(2)
        split.remove(0)
        split.setAmount(1, 6_000)
        assertEquals(listOf(4_001, 6_000), split.items.map { it.amount })
        assertNull(split.validationError())
    }

    @Test fun `큰 양수 합계가 정수 범위를 한 바퀴 넘어 원금과 같아져도 거부한다`() {
        val split = QuickEditSplitDraft(original)
        split.add()
        split.setAmount(0, Int.MAX_VALUE)
        split.setAmount(1, Int.MAX_VALUE)
        split.setAmount(2, original.amountInWon + 2)
        assertNotNull(split.validationError())
    }

    @Test fun `분리할 원금의 빈 칸과 범위 초과를 거절하고 수정한 금액만 나눈다`() {
        listOf("", " ", "0", "-1", "2147483648", "123.0").forEach {
            assertNull(parseQuickEditAmount(it))
        }
        val amount = requireNotNull(parseQuickEditAmount(" 301 "))
        val split = QuickEditSplitDraft(original.copy(amountInWon = amount))
        assertEquals(listOf(150, 151), split.items.map { it.amount })
    }

    @Test fun `금액 합계가 맞아도 가맹점이 비어 있으면 분리하지 않는다`() {
        val split = QuickEditSplitDraft(original)
        split.items.last().merchant = "  "
        assertNotNull(split.validationError())
        split.items.last().merchant = "편의점"
        assertNull(split.validationError())
    }

    @Test fun `분리할 행만 수정하면 그 행의 저장값만 바뀌고 가맹점과 메모 양끝 공백은 제거한다`() {
        val split = QuickEditSplitDraft(original)
        val second = split.items[1]
        second.merchant = "  약국 "
        second.memo = "  감기약  "
        second.category = "medical"
        assertEquals(mapOf("merchant" to "약국", "amountInWon" to 5_001, "categoryId" to "medical", "memo" to "감기약"),
            second.toPayload())
        assertEquals("마트", split.items.first().merchant)
        assertEquals("food", split.items.first().category)
    }
}

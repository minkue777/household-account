package com.household.account.quickedit

internal class QuickEditSplitDraft(private val base: QuickEditDraft) {
    data class Item(var merchant: String, var amount: Int, var category: String, var memo: String = "") {
        fun toPayload(): Map<String, Any> = mapOf(
            "merchant" to merchant.trim(),
            "amountInWon" to amount,
            "categoryId" to category,
            "memo" to memo.trim()
        )
    }

    private val rows = mutableListOf(item(base.amountInWon / 2), item(base.amountInWon - base.amountInWon / 2))
    val items: List<Item> get() = rows
    private val total: Long get() = rows.sumOf { it.amount.toLong() }

    private fun item(amount: Int) = Item(base.merchant, amount, base.categoryId)

    fun add() { rows += item((base.amountInWon - total).coerceAtLeast(0).toInt()) }

    fun remove(index: Int) {
        if (rows.size > 2) rows.removeAt(index)
    }

    /** 두 항목에서는 남은 금액을 반영한 상대 행만 다시 표시합니다. */
    fun setAmount(index: Int, amount: Int): Int? {
        rows[index].amount = amount
        if (rows.size != 2) return null
        val other = 1 - index
        rows[other].amount = (base.amountInWon - amount).coerceAtLeast(0)
        return other
    }

    fun validationError(): String? = when {
        rows.any { it.merchant.isBlank() } -> "모든 분할 항목의 가맹점명을 입력해주세요"
        total != base.amountInWon.toLong() -> "분할 금액의 합이 원래 금액과 일치하지 않습니다"
        rows.any { it.amount <= 0 } -> "모든 분할 항목의 금액은 0보다 커야 합니다"
        else -> null
    }
}

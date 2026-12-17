package com.household.account.quickedit

import android.app.Dialog
import android.view.LayoutInflater
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.core.widget.doAfterTextChanged
import androidx.lifecycle.lifecycleScope
import com.google.android.flexbox.FlexboxLayout
import com.household.account.R
import com.household.account.data.CategoryData
import java.text.NumberFormat
import java.util.Locale
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch

internal fun ComponentActivity.showQuickEditSplitDialog(
    draft: QuickEditDraft,
    categories: StateFlow<List<CategoryData>?>,
    onSubmit: (items: List<Map<String, Any>>, dismiss: () -> Unit) -> Unit
) {
    val dialog = Dialog(this)

    val view = LayoutInflater.from(this).inflate(R.layout.dialog_split_expense, null)
    dialog.setContentView(view)
    dialog.window?.setBackgroundDrawableResource(android.R.color.transparent)

    val splits = QuickEditSplitDraft(draft)

    val splitItemsContainer = view.findViewById<LinearLayout>(R.id.splitItemsContainer)
    val tvSplitInfo = view.findViewById<TextView>(R.id.tvSplitInfo)

    tvSplitInfo.text = "${draft.merchant} ${NumberFormat.getNumberInstance(Locale.KOREA).format(draft.amountInWon)}원을 여러 항목으로 나눕니다"

    // 각 항목의 EditText 참조 저장 (자동 금액 조정용)
    val amountEditTexts = mutableListOf<EditText>()
    var isAutoAdjusting = false  // 재귀 호출 방지 플래그

    fun renderCategories(loaded: List<CategoryData>?) {
        splits.items.forEachIndexed { index, split ->
            val row = splitItemsContainer.getChildAt(index)
            row.findViewById<FlexboxLayout>(R.id.categoryContainer)
                .showQuickEditCategories(loaded, split.category, compact = true) { split.category = it }
        }
    }

    fun renderSplitItems() {
        splitItemsContainer.removeAllViews()
        amountEditTexts.clear()

        splits.items.forEachIndexed { index, split ->
            val itemView = LayoutInflater.from(this).inflate(R.layout.item_split_expense, splitItemsContainer, false)

            itemView.findViewById<TextView>(R.id.tvItemNumber).text = "항목 ${index + 1}"

            val merchantField = itemView.findViewById<EditText>(R.id.etMerchant)
            val amountField = itemView.findViewById<EditText>(R.id.etAmount)
            val memoField = itemView.findViewById<EditText>(R.id.etMemo)
            val btnRemove = itemView.findViewById<ImageButton>(R.id.btnRemove)

            merchantField.setText(split.merchant)
            amountField.setText(split.amount.toString())
            memoField.setText(split.memo)

            amountEditTexts.add(amountField)

            // 삭제 버튼 (3개 이상일 때만 표시)
            btnRemove.visibility = if (splits.items.size > 2) View.VISIBLE else View.GONE
            btnRemove.setOnClickListener {
                splits.remove(index)
                renderSplitItems()
            }

            merchantField.doAfterTextChanged { split.merchant = it.toString() }
            memoField.doAfterTextChanged { split.memo = it.toString() }
            amountField.doAfterTextChanged { value ->
                if (isAutoAdjusting) return@doAfterTextChanged
                val otherIndex = splits.setAmount(index, value.toString().toIntOrNull() ?: 0)
                if (otherIndex != null) {
                    val otherAmount = splits.items[otherIndex].amount
                    isAutoAdjusting = true
                    amountEditTexts[otherIndex].setText(otherAmount.toString())
                    isAutoAdjusting = false
                }
            }

            splitItemsContainer.addView(itemView)
        }
        renderCategories(categories.value)
    }

    // 항목 추가 버튼
    view.findViewById<Button>(R.id.btnAddSplit).setOnClickListener {
        splits.add()
        renderSplitItems()
    }

    // 취소 버튼
    view.findViewById<Button>(R.id.btnCancelSplit).setOnClickListener {
        dialog.dismiss()
    }

    // 나누기 확인 버튼
    view.findViewById<Button>(R.id.btnConfirmSplit).setOnClickListener {
        val error = splits.validationError()
        if (error != null) {
            Toast.makeText(this, error, Toast.LENGTH_SHORT).show()
            return@setOnClickListener
        }
        onSubmit(splits.items.map { it.toPayload() }, dialog::dismiss)
    }

    renderSplitItems()

    // 목록이 늦게 도착해도 금액·메모 입력창과 커서는 그대로 둡니다.
    val categoryUpdates = lifecycleScope.launch { categories.drop(1).collect { renderCategories(it) } }
    dialog.setOnDismissListener { categoryUpdates.cancel() }

    dialog.show()

    val display = resources.displayMetrics
    dialog.window?.setLayout(
        minOf(display.widthPixels - (32 * display.density).toInt(), (480 * display.density).toInt()),
        (display.heightPixels * 0.85).toInt()
    )
}

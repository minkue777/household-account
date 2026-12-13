package com.household.account.quickedit

import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.graphics.drawable.StateListDrawable
import android.view.Gravity
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.content.res.AppCompatResources
import androidx.core.view.children
import com.google.android.flexbox.FlexboxLayout
import com.household.account.R
import com.household.account.data.CategoryData
import kotlin.math.roundToInt

// 웹 categoryPalette.ts와 같은 표시색을 쓰고, 저장된 색상과 카테고리 ID는 유지합니다.
private fun categoryAccent(color: String): Int = Color.parseColor(
    when (color.uppercase()) {
        "#FBBF24" -> "#ECD400"
        "#2DD4BF" -> "#16BACA"
        "#F87171" -> "#F8794D"
        "#818CF8" -> "#4853A6"
        "#34D399" -> "#066B80"
        else -> color
    }
)

internal fun FlexboxLayout.showQuickEditCategories(
    categories: List<CategoryData>,
    selectedId: String,
    compact: Boolean = false,
    onSelect: (String) -> Unit
) {
    fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()
    val berry = context.getColor(R.color.quick_edit_berry)
    val config = resources.configuration
    // 좌우 여백 20dp씩을 제외하고 색점·안쪽 여백과 두 글자에 필요한 너비를 확보합니다.
    val columns = ((config.screenWidthDp - 40) / (46 + 32 * config.fontScale)).toInt().coerceIn(2, 5)

    fun View.select(selected: Boolean) {
        isSelected = selected
        val border = GradientDrawable().apply {
            cornerRadius = dp(if (compact) 8 else 10).toFloat()
            setColor(when {
                !selected -> Color.WHITE
                compact -> Color.parseColor("#EFF6FF")
                else -> Color.parseColor("#FFF1F3")
            })
            val stroke = when {
                !selected -> Color.parseColor("#DFE5EB")
                compact -> Color.parseColor("#3B82F6")
                else -> berry
            }
            setStroke(dp(if (selected) 2 else 1), stroke)
        }
        background = if (compact) border else InsetDrawable(border, dp(3))
    }

    removeAllViews()
    for (category in categories) {
        val button = LinearLayout(context).apply {
            gravity = Gravity.CENTER
            contentDescription = category.label
            isFocusable = true
            if (compact) {
                setPadding(16, 8, 16, 8)
                layoutParams = FlexboxLayout.LayoutParams(-2, -2).apply { setMargins(0, 0, 8, 8) }
            } else {
                minimumHeight = dp(50)
                layoutParams = FlexboxLayout.LayoutParams(-2, -2).apply {
                    // 칸마다 픽셀 반올림이 누적되어 마지막 항목이 다음 줄로 밀리지 않도록 합니다.
                    flexBasisPercent = 0.99f / columns
                }
            }
            addView(ImageView(context).apply {
                val dot = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(categoryAccent(category.color))
                }
                val size = dp(if (compact) 12 else 16)
                layoutParams = LinearLayout.LayoutParams(size, size).apply { marginEnd = dp(5) }
                setImageDrawable(if (compact) dot else StateListDrawable().apply {
                    val check = requireNotNull(AppCompatResources.getDrawable(context, R.drawable.ic_quick_check)).mutate()
                    check.setTint(berry)
                    addState(intArrayOf(android.R.attr.state_selected), check)
                    addState(intArrayOf(), InsetDrawable(dot, dp(2)))
                })
            })
            addView(TextView(context).apply {
                text = if (compact) category.label else category.label.take(2)
                textSize = if (compact) 12f else 15f
                gravity = Gravity.CENTER
                setTextColor(if (compact) Color.parseColor("#475569") else Color.parseColor("#243346"))
            })
            select(category.key == selectedId)
        }
        button.setOnClickListener {
            children.forEach { it.select(it === button) }
            onSelect(category.key)
        }
        addView(button)
    }
}

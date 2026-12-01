package com.household.account.quickedit

import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.children
import com.google.android.flexbox.FlexboxLayout
import com.household.account.data.CategoryData

internal fun FlexboxLayout.showQuickEditCategories(
    categories: List<CategoryData>,
    selectedId: String,
    compact: Boolean = false,
    onSelect: (String) -> Unit
) {
    val density = resources.displayMetrics.density
    fun View.select(selected: Boolean) {
        isSelected = selected
        background = GradientDrawable().apply {
            cornerRadius = (if (compact) 8 else 12) * density
            setColor(if (selected) Color.parseColor("#EFF6FF") else Color.TRANSPARENT)
            val border = if (selected) "#3B82F6" else "#E2E8F0"
            setStroke(((if (selected) 2 else 1) * density).toInt(), Color.parseColor(border))
        }
    }

    removeAllViews()
    for (category in categories) {
        val button = LinearLayout(context).apply {
            orientation = if (compact) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            if (compact) setPadding(16, 8, 16, 8) else setPadding(24, 16, 24, 16)
            layoutParams = FlexboxLayout.LayoutParams(-2, -2).apply {
                val gap = if (compact) 8 else 12
                setMargins(0, 0, gap, gap)
            }
            addView(View(context).apply {
                val size = ((if (compact) 12 else 24) * density).toInt()
                layoutParams = LinearLayout.LayoutParams(size, size).apply {
                    if (compact) marginEnd = (6 * density).toInt() else bottomMargin = (4 * density).toInt()
                }
                background = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(Color.parseColor(category.color))
                }
            })
            addView(TextView(context).apply {
                text = if (compact) category.label else category.label.take(2)
                textSize = 12f
                gravity = Gravity.CENTER
                setTextColor(Color.parseColor("#475569"))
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

package com.household.account.quickedit

import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.view.Gravity
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.children
import com.google.android.flexbox.FlexboxLayout
import com.household.account.BuildConfig
import com.household.account.data.CategoryData
import org.json.JSONObject
import kotlin.math.roundToInt

private val palette = JSONObject(BuildConfig.CATEGORY_PALETTE)
private val legacy = palette.getJSONObject("legacy")
private val byColor = buildMap<String, JSONObject> {
    for (group in listOf("options", "previous")) {
        val options = palette.getJSONArray(group)
        for (index in 0 until options.length()) {
            val option = options.getJSONObject(index)
            put(option.getString("value"), option)
            put(option.getString("badge"), option)
            if (option.has("storedBadge")) put(option.getString("storedBadge"), option)
            if (option.has("accent")) put(option.getString("accent"), option)
        }
    }
}

internal fun quickEditCategoryAccent(category: CategoryData, categories: List<CategoryData>): String {
    val key = category.color.uppercase()
    val option = byColor[key] ?: return category.color
    val accent = option.optString("accent", option.getString("value"))
    val rule = legacy.optJSONObject(category.label) ?: return accent
    // 직접 선택한 이름표 색은 유지하고, 이전 저장값과 짝이 모두 맞을 때만 보정합니다.
    if (key != rule.getString("value")) return accent
    fun stored(label: String) = categories.firstOrNull { it.label == label }?.color?.uppercase()
    if (stored(category.label) != key) return accent
    val required = rule.getJSONArray("requires")
    for (i in 0 until required.length()) {
        val name = required.getString(i)
        val pair = legacy.getJSONObject(name)
        // 짝의 이전 이름표와 새 이름표는 같은 팔레트 항목을 가리킵니다.
        val other = stored(name)?.let(byColor::get) ?: return accent
        if (other !== byColor[pair.getString("badge")] && other !== byColor[pair.getString("value")]) return accent
    }
    val adjusted = byColor.getValue(rule.getString("badge"))
    return adjusted.optString("accent", adjusted.getString("value"))
}

internal fun FlexboxLayout.showQuickEditCategories(
    categories: List<CategoryData>,
    selectedId: String,
    compact: Boolean = false,
    onSelect: (String) -> Unit
) {
    fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()
    val selectedStyle = palette.getJSONObject("selection").getJSONObject(if (compact) "compact" else "regular")
    val selectedBackground = Color.parseColor(selectedStyle.getString("backgroundColor"))
    val selectedBorder = Color.parseColor(selectedStyle.getString("borderColor"))
    val config = resources.configuration
    // 기본 이름 세 글자를 기준으로 열 수를 정하고 긴 이름은 칸 안에서 줄을 바꿉니다.
    val columns = ((config.screenWidthDp - 40) / (46 + 45 * config.fontScale)).toInt().coerceIn(2, 5)

    fun View.select(selected: Boolean) {
        isSelected = selected
        val border = GradientDrawable().apply {
            cornerRadius = dp(if (compact) 8 else 10).toFloat()
            setColor(if (selected) selectedBackground else Color.WHITE)
            setStroke(dp(if (selected) 2 else 1), if (selected) selectedBorder else Color.parseColor("#DFE5EB"))
        }
        background = if (compact) border else InsetDrawable(border, dp(3))
    }

    removeAllViews()
    for (category in categories) {
        val button = LinearLayout(context).apply {
            gravity = Gravity.CENTER
            contentDescription = category.label
            isFocusable = true
            val verticalPadding = dp(if (compact) 4 else 8)
            setPadding(dp(8), verticalPadding, dp(8), verticalPadding)
            if (compact) {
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
                    setColor(Color.parseColor(quickEditCategoryAccent(category, categories)))
                }
                val size = dp(if (compact) 12 else 16)
                layoutParams = LinearLayout.LayoutParams(size, size).apply { marginEnd = dp(5) }
                setImageDrawable(if (compact) dot else InsetDrawable(dot, dp(2)))
            })
            addView(TextView(context).apply {
                text = category.label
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

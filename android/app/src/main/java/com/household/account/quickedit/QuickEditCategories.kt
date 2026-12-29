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
import com.household.account.R
import com.household.account.data.CategoryData
import org.json.JSONObject
import kotlin.math.cbrt
import kotlin.math.pow
import kotlin.math.roundToInt

private val palette = JSONObject(BuildConfig.CATEGORY_PALETTE)
private val otherCategory = palette.getJSONObject("otherCategory")
private val legacy = palette.getJSONObject("legacy")
private val hexColor = Regex("#[0-9A-F]{6}")

private fun oklab(hex: String): DoubleArray {
    val rgb = hex.substring(1).toInt(16)
    fun linear(shift: Int): Double {
        val channel = (rgb shr shift and 255) / 255.0
        return if (channel <= 0.04045) channel / 12.92 else ((channel + 0.055) / 1.055).pow(2.4)
    }
    val r = linear(16)
    val g = linear(8)
    val b = linear(0)
    val l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    val m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    val s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
    return doubleArrayOf(
        0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
    )
}

private fun JSONObject.accent() = optString("accent", getString("value"))
private val badgePoints = palette.getJSONArray("options").let { options ->
    List(options.length()) { i ->
        val option = options.getJSONObject(i)
        oklab(option.getString("badge")) to option.accent()
    }
}
private val nearestAccents = mutableMapOf<String, String>()
private fun nearestAccent(hex: String) = nearestAccents.getOrPut(hex) {
    val target = oklab(hex)
    badgePoints.minBy { (point, _) ->
        target.indices.sumOf { i ->
            val delta = target[i] - point[i]
            delta * delta
        }
    }.second
}

// 같은 색점으로 보정된 이전 색끼리도 짝 판정에는 원래 항목을 사용합니다.
private class PaletteEntry(val accent: String)
private val byColor = buildMap<String, PaletteEntry> {
    for (group in listOf("options", "previous")) {
        val options = palette.getJSONArray(group)
        for (index in 0 until options.length()) {
            val option = options.getJSONObject(index)
            val badge = option.getString("badge")
            val entry = PaletteEntry(if (group == "previous") nearestAccent(badge) else option.accent())
            put(option.getString("value"), entry)
            put(badge, entry)
            if (option.has("storedBadge")) put(option.getString("storedBadge"), entry)
            if (option.has("accent")) put(option.getString("accent"), entry)
        }
    }
    val aliases = palette.getJSONObject("aliases")
    for (color in aliases.keys()) put(color, getValue(aliases.getString(color)))
}

internal fun quickEditCategoryAccent(category: CategoryData, categories: List<CategoryData>): String {
    val key = category.color.uppercase()
    val accent = byColor[key]?.accent ?: if (hexColor.matches(key)) nearestAccent(key) else return category.color
    if (category.label == otherCategory.getString("category") &&
        accent == byColor.getValue(otherCategory.getString("value")).accent
    ) {
        return otherCategory.accent()
    }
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
    return byColor.getValue(rule.getString("badge")).accent
}

internal fun FlexboxLayout.showQuickEditCategories(
    categories: List<CategoryData>?,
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
    if (categories.isNullOrEmpty()) {
        addView(TextView(context).apply {
            setText(if (categories == null) R.string.quick_edit_categories_loading else R.string.quick_edit_categories_unavailable)
            setPadding(dp(4), dp(6), dp(4), dp(6))
        })
        return
    }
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

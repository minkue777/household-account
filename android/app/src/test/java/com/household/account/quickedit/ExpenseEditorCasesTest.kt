package com.household.account.quickedit

import com.household.account.data.CategoryData
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ExpenseEditorCasesTest {
    private fun cases(file: String) = JSONArray(
        requireNotNull(javaClass.getResourceAsStream("/$file")).bufferedReader().use { it.readText() }
    )

    @Test
    fun `웹 지출 창과 같은 이름 색상 조합에서 같은 색점을 표시한다`() {
        val cases = cases("categories.json")
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val entries = case.getJSONArray("categories")
            val catalog = List(entries.length()) {
                val item = entries.getJSONObject(it)
                CategoryData(label = item.getString("label"), color = item.getString("color"))
            }
            catalog.forEachIndexed { index, category ->
                assertEquals(
                    "${case.getString("name")} / ${category.label}",
                    entries.getJSONObject(index).getString("dot"),
                    quickEditCategoryAccent(category, catalog)
                )
            }
        }
    }

    @Test
    fun `웹 지출 창과 같은 태그 초안을 검증한다`() {
        fun JSONArray.strings() = List(length()) { getString(it) }
        val cases = cases("tags.json")
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val result = validateQuickEditTags(
                case.getJSONArray("tags").strings(), case.optJSONArray("originalTags")?.strings()
            )
            val name = case.getString("name")
            if (case.isNull("expected")) {
                assertTrue(name, result is QuickEditTagsValidation.Invalid)
            } else {
                assertEquals(name, QuickEditTagsValidation.Valid(case.getJSONArray("expected").strings()), result)
            }
        }
    }
}

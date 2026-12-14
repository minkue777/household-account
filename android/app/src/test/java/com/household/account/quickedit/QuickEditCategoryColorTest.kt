package com.household.account.quickedit

import com.household.account.data.CategoryData
import org.junit.Assert.assertEquals
import org.junit.Test

class QuickEditCategoryColorTest {
    private val food = CategoryData(label = "식비", color = "#FBBF24")
    private val dining = CategoryData(label = "외식/배달", color = "#CBAA91")
    private val reserve = CategoryData(label = "비상금", color = "#f87171")
    private val snack = CategoryData(label = "간식/커피", color = "#A78BFA")
    private val travel = CategoryData(label = "여행", color = "#818CF8")

    private fun dots(vararg categories: CategoryData): List<String> {
        val catalog = categories.toList()
        return catalog.map { quickEditCategoryAccent(it, catalog) }
    }

    @Test
    fun `기존 조합의 다섯 색점은 웹 이름표와 같은 색을 쓴다`() {
        assertEquals(
            listOf("#BE5900", "#965C3F", "#6F7C00", "#A646D8", "#3958A5"),
            dots(food, dining, reserve, snack, travel)
        )
        assertEquals("#f87171", reserve.color)
    }

    @Test
    fun `짝이 없거나 다른 색이면 같은 이름과 원래 색만으로 보정하지 않는다`() {
        assertEquals(listOf("#F8794D", "#ECD400"), dots(reserve, food))
        assertEquals(listOf("#F8794D", "#CBAA91"), dots(reserve, dining))
        assertEquals("#F8794D", dots(reserve, food, dining.copy(color = "#4ADE80")).first())
        assertEquals("#F8794D", dots(reserve.copy(label = "다른 항목"), food, dining).first())
        assertEquals("#A78BFA", dots(snack).single())
        assertEquals("#4853A6", dots(travel).single())
    }

    @Test
    fun `직접 선택한 산호와 노랑과 보라는 자동 보정하지 않는다`() {
        val expected = listOf("#F8794D", "#ECD400", "#965C3F", "#A78BFA", "#3958A5")
        assertEquals(
            expected,
            dots(reserve.copy(color = "#C74C43"), food.copy(color = "#A16A00"), dining,
                snack.copy(color = "#6033BA"), travel)
        )
        assertEquals(
            expected,
            dots(reserve.copy(color = "#D44035"), food.copy(color = "#9D6D00"), dining,
                snack.copy(color = "#7051E9"), travel)
        )
    }

    @Test
    fun `짝이 보정된 색이나 이전 이름표 색으로 저장되어도 기존 선택을 유지한다`() {
        assertEquals("#6F7C00", dots(reserve, food.copy(color = "#BE5900"), dining.copy(color = "#704329")).first())
        assertEquals("#6F7C00", dots(reserve, food.copy(color = "#BE5900"), dining.copy(color = "#965C3F")).first())
        assertEquals("#6F7C00", dots(reserve, food.copy(color = "#A16A00"), dining.copy(color = "#8E6D54")).first())
        assertEquals("#A646D8", dots(snack, travel.copy(color = "#5964D4")).first())
        assertEquals("#A646D8", dots(snack, travel.copy(color = "#3958A5")).first())
        assertEquals("#3958A5", dots(travel, snack.copy(color = "#9156C3")).first())
        assertEquals("#3958A5", dots(travel, snack.copy(color = "#A646D8")).first())
    }
}

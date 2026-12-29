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
            listOf("#B53400", "#701940", "#83890A", "#6F04FF", "#5958A0"),
            dots(food, dining, reserve, snack, travel)
        )
        assertEquals("#f87171", reserve.color)
    }

    @Test
    fun `짝이 없거나 다른 색이면 같은 이름과 원래 색만으로 보정하지 않는다`() {
        assertEquals(listOf("#FF6332", "#FFB52E"), dots(reserve, food))
        assertEquals(listOf("#FF6332", "#FFB52E"), dots(reserve, dining))
        assertEquals("#FF6332", dots(reserve, food, dining.copy(color = "#4ADE80")).first())
        assertEquals("#FF6332", dots(reserve.copy(label = "다른 항목"), food, dining).first())
        assertEquals("#BD56FF", dots(snack).single())
        assertEquals("#378BFF", dots(travel).single())
        assertEquals("#BD56FF", dots(snack, travel.copy(color = "#2563EB")).first())
        assertEquals("#FF6332", dots(reserve, food, dining.copy(color = "#FDBA74")).first())
    }

    @Test
    fun `이전 팔레트는 이름표를 기준으로 미등록 색상은 원본을 기준으로 가까운 색점을 고른다`() {
        fun dot(color: String) = dots(food.copy(color = color)).single()
        assertEquals("#378BFF", dot("#2563EB"))
        assertEquals("#378BFF", dot("#4853A6"))
        assertEquals("#FFB52E", dot("#FDBA74"))
        assertEquals("#FFB52E", dot("#8E6D54"))
        assertEquals("#4AE372", dot("#BEF264"))
        assertEquals("#00B8BA", dot("#67E8F9"))
        assertEquals("#BE96C5", dot("#abcdef"))
        assertEquals("invalid", dot("invalid"))
    }

    @Test
    fun `직접 선택한 산호와 노랑과 보라는 자동 보정하지 않는다`() {
        val expected = listOf("#FF6332", "#FFB52E", "#701940", "#BD56FF", "#5958A0")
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
    fun `교체 전후 이름표로 고른 색은 같은 색점으로 표시한다`() {
        val expected = listOf("#00B8BA", "#AD0994", "#FF6332", "#B53400", "#701940")
        fun selected(vararg colors: String) = colors.map { dots(food.copy(color = it)).single() }
        assertEquals(expected, selected("#008480", "#DC183F", "#D44035", "#BE5900", "#965c3f"))
        assertEquals(expected, selected("#008577", "#CC0059", "#E13200", "#A93B00", "#745147"))
        assertEquals(expected, selected("#007A74", "#A3006A", "#ED2B29", "#A23500", "#621F1E"))
        assertEquals(expected, selected("#008896", "#940086", "#F70027", "#A40500", "#5C0836"))
    }

    @Test
    fun `짝이 보정된 색이나 이전 이름표 색으로 저장되어도 기존 선택을 유지한다`() {
        assertEquals("#83890A", dots(reserve, food.copy(color = "#BE5900"), dining.copy(color = "#704329")).first())
        assertEquals("#83890A", dots(reserve, food.copy(color = "#BE5900"), dining.copy(color = "#965C3F")).first())
        assertEquals("#83890A", dots(reserve, food.copy(color = "#A93B00"), dining.copy(color = "#745147")).first())
        assertEquals("#83890A", dots(reserve, food.copy(color = "#A16A00"), dining.copy(color = "#8E6D54")).first())
        assertEquals("#6F04FF", dots(snack, travel.copy(color = "#5964D4")).first())
        assertEquals("#6F04FF", dots(snack, travel.copy(color = "#3958A5")).first())
        assertEquals("#5958A0", dots(travel, snack.copy(color = "#9156C3")).first())
        assertEquals("#5958A0", dots(travel, snack.copy(color = "#A646D8")).first())
    }
}

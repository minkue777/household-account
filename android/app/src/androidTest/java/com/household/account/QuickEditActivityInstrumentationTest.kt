package com.household.account

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.SystemClock
import android.provider.Settings
import android.view.MotionEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.TextView
import android.widget.LinearLayout
import androidx.core.graphics.drawable.toBitmap
import androidx.core.view.children
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleCallback
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.ViewAction
import androidx.test.espresso.UiController
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.action.ViewActions.closeSoftKeyboard
import androidx.test.espresso.action.ViewActions.replaceText
import androidx.test.espresso.action.ViewActions.scrollTo
import androidx.test.espresso.assertion.ViewAssertions.doesNotExist
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.RootMatchers.isDialog
import androidx.test.espresso.matcher.ViewMatchers.hasFocus
import androidx.test.espresso.matcher.ViewMatchers.isEnabled
import androidx.test.espresso.matcher.ViewMatchers.isSelected
import androidx.test.espresso.matcher.ViewMatchers.withContentDescription
import androidx.test.espresso.matcher.ViewMatchers.withId
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.espresso.matcher.ViewMatchers.isAssignableFrom
import org.hamcrest.Matcher
import com.google.firebase.auth.FirebaseAuth
import com.household.account.quickedit.showQuickEditCategories
import com.household.account.data.CategoryData
import com.household.account.data.CategoryRepository
import com.household.account.quickedit.AndroidKeystoreQuickEditCommandOutboxStore
import com.household.account.quickedit.AndroidKeystoreQuickEditQueueStore
import com.household.account.quickedit.QuickEditCoordinator
import com.household.account.quickedit.NativeQuickEditToken
import com.household.account.quickedit.putQuickEditSnapshot
import com.household.account.quickedit.readQuickEditSnapshot
import com.household.account.quickedit.toLedgerSnapshot
import com.household.account.ledger.LedgerTransactionSnapshot
import com.household.account.quickedit.QuickEditPendingQueue
import com.household.account.paymentcapture.CaptureDeliveryFollowUp
import com.household.account.paymentcapture.CaptureQuickEditSnapshot
import com.household.account.ledger.HouseholdCommandKind
import com.household.account.util.HouseholdPreferences
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeout
import androidx.work.WorkManager
import com.google.android.flexbox.FlexboxLayout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.assertSame
import org.junit.Assert.assertNotNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class QuickEditActivityInstrumentationTest {
    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.getSharedPreferences("household_prefs", Context.MODE_PRIVATE)
            .edit()
            .clear()
            .commit()
        context.getSharedPreferences("quick_edit_pending_queue.v1", Context.MODE_PRIVATE)
            .edit()
            .clear()
            .commit()
    }

    @After
    fun tearDown() {
        runBlocking { HouseholdPreferences.clearHouseholdKey(context) }
        context.getSharedPreferences("household_prefs", Context.MODE_PRIVATE)
            .edit()
            .clear()
            .commit()
        context.getSharedPreferences("quick_edit_pending_queue.v1", Context.MODE_PRIVATE)
            .edit()
            .clear()
            .commit()
    }

    @Test
    fun notifyOnlyPersistsVersionedCommandWithoutUnsavedFormValues() {
        prepareLocalCommandSession()
        launchQuickEdit().use { scenario ->
            scenario.onActivity { activity ->
                activity.findViewById<EditText>(R.id.etMerchant).setText("저장하지 않을 가맹점")
                activity.findViewById<EditText>(R.id.etAmount).setText("99001")
                activity.findViewById<EditText>(R.id.etMemo).setText("저장하지 않을 메모")
                activity.findViewById<EditText>(R.id.etTags).setText("저장하지 않을 태그")
                activity.findViewById<Button>(R.id.btnNotify).performClick()
            }
            val store = AndroidKeystoreQuickEditCommandOutboxStore(context)
            waitUntil("알림 요청 암호화 outbox commit") { store.load().isNotEmpty() }
            val entry = store.load().single()
            assertEquals(HouseholdCommandKind.REQUEST_HOUSEHOLD_NOTIFICATION, entry.envelope.command)
            assertEquals(setOf("transactionId", "expectedVersion"), entry.envelope.payload.keys)
            assertEquals("expense-quick-edit-test", entry.envelope.payload["transactionId"])
            assertEquals(3, (entry.envelope.payload["expectedVersion"] as Number).toInt())
            waitUntil("Worker 영속 예약 후 QuickEdit 닫기") { scenario.state == Lifecycle.State.DESTROYED }
            assertWorkerReservationExists()
        }
    }

    @Test
    fun tagsOnlySaveIncludesAddedAndStillTypingTagsWithoutSplittingTheirSpaces() {
        prepareLocalCommandSession()
        launchQuickEdit(tags = listOf("2026부산여행")).use { scenario ->
            scenario.onActivity { activity ->
                assertTrue(activity.findViewById<FlexboxLayout>(R.id.tagContainer).descendantTexts().contains("#2026부산여행"))
                activity.findViewById<EditText>(R.id.etTags).setText(" ##가족 여행,행사#1 ")
                activity.findViewById<Button>(R.id.btnAddTag).performClick()
                assertEquals("", activity.findViewById<EditText>(R.id.etTags).text.toString())
                activity.findViewById<EditText>(R.id.etTags).setText("#민규용돈")
                activity.findViewById<Button>(R.id.btnSave).performClick()
            }
            val store = AndroidKeystoreQuickEditCommandOutboxStore(context)
            waitUntil("태그만 수정한 암호화 outbox commit") { store.load().isNotEmpty() }
            assertEquals(
                mapOf("tags" to listOf("2026부산여행", "가족 여행,행사#1", "민규용돈")),
                store.load().single().envelope.payload["patch"]
            )
            waitUntil("태그 수정 후 닫기") { scenario.state == Lifecycle.State.DESTROYED }
            assertWorkerReservationExists()
        }
    }

    @Test
    fun removingEveryTagPersistsAnExplicitEmptyArray() {
        prepareLocalCommandSession()
        launchQuickEdit(tags = listOf("2026부산여행")).use { scenario ->
            scenario.onActivity { activity ->
                val container = activity.findViewById<FlexboxLayout>(R.id.tagContainer)
                (container.getChildAt(0) as LinearLayout).getChildAt(1).performClick()
                assertEquals(View.GONE, container.visibility)
                activity.findViewById<Button>(R.id.btnSave).performClick()
            }
            val store = AndroidKeystoreQuickEditCommandOutboxStore(context)
            waitUntil("태그 전체 삭제 outbox commit") { store.load().isNotEmpty() }
            assertEquals(mapOf("tags" to emptyList<String>()), store.load().single().envelope.payload["patch"])
            waitUntil("태그 삭제 후 닫기") { scenario.state == Lifecycle.State.DESTROYED }
        }
    }

    @Test
    fun overLimitTagsBlockSaveAndSplitWithoutDroppingTheInput() {
        prepareLocalCommandSession()
        launchQuickEdit(tags = (1..10).map { "태그$it" }).use { scenario ->
            scenario.onActivity { activity ->
                val input = activity.findViewById<EditText>(R.id.etTags)
                input.setText("🧳".repeat(31))
                activity.findViewById<Button>(R.id.btnSave).performClick()
                assertEquals("태그는 30자까지 입력할 수 있습니다", input.error.toString())
                assertEquals("🧳".repeat(31), input.text.toString())
                assertFalse(activity.isFinishing)
                input.setText("열한번째")
                activity.findViewById<Button>(R.id.btnSplit).performClick()
                assertEquals("태그는 최대 10개까지 추가할 수 있습니다", input.error.toString())
                assertFalse(activity.isFinishing)
            }
            onView(withId(R.id.splitItemsContainer)).check(doesNotExist())
            assertTrue(AndroidKeystoreQuickEditCommandOutboxStore(context).load().isEmpty())
        }
    }

    @Test
    fun koreanComposingInputIsNotCommittedByTheImeAction() {
        prepareLocalCommandSession()
        launchQuickEdit().use { scenario ->
            scenario.onActivity { activity ->
                val input = activity.findViewById<EditText>(R.id.etTags)
                val connection = requireNotNull(input.onCreateInputConnection(EditorInfo()))
                connection.setComposingText("부산", 1)
                input.onEditorAction(EditorInfo.IME_ACTION_DONE)
                assertEquals("부산", input.text.toString())
                assertEquals(0, activity.findViewById<FlexboxLayout>(R.id.tagContainer).childCount)
                connection.finishComposingText()
                input.onEditorAction(EditorInfo.IME_ACTION_DONE)
                assertEquals("", input.text.toString())
                assertTrue(activity.findViewById<FlexboxLayout>(R.id.tagContainer).descendantTexts().contains("#부산"))
            }
            assertTrue(AndroidKeystoreQuickEditCommandOutboxStore(context).load().isEmpty())
        }
    }

    @Test
    fun changingMemoPreservesExistingTagsEvenIfTheyExceedCurrentLimits() {
        prepareLocalCommandSession()
        launchQuickEdit(tags = (1..11).map { "태그$it" }).use { scenario ->
            scenario.onActivity { activity ->
                activity.findViewById<EditText>(R.id.etMemo).setText("메모만 변경")
                activity.findViewById<Button>(R.id.btnSave).performClick()
            }
            val store = AndroidKeystoreQuickEditCommandOutboxStore(context)
            waitUntil("기존 태그 보존 outbox commit") { store.load().isNotEmpty() }
            assertEquals(mapOf("memo" to "메모만 변경"), store.load().single().envelope.payload["patch"])
            waitUntil("메모 수정 후 닫기") { scenario.state == Lifecycle.State.DESTROYED }
        }
    }

    @Test
    fun splitAmountEditingBalancesTwoItemsButKeepsThreeItemsIndependent() {
        prepareLocalCommandSession()
        launchQuickEdit().use { scenario ->
            scenario.onActivity { activity ->
                activity.findViewById<EditText>(R.id.etAmount).setText("12000")
                activity.findViewById<Button>(R.id.btnSplit).performClick()
            }
            editSplitRows { rows ->
                assertEquals(2, rows.childCount)
                val editing = rows.amount(0)
                editing.requestFocus()
                editing.setText("7500")
                editing.setSelection(2)
                val categories = rows.getChildAt(0).findViewById<FlexboxLayout>(R.id.categoryContainer)
                categories.getChildAt(0).performClick()
                assertSame(editing, rows.amount(0))
                assertEquals(2, editing.selectionStart)
                assertTrue(categories.getChildAt(0).isSelected)
                assertEquals("4500", rows.amount(1).text.toString())
            }
            onView(withId(R.id.btnAddSplit)).inRoot(isDialog()).perform(click())
            editSplitRows { rows ->
                assertEquals(3, rows.childCount)
                rows.amount(0).setText("3000")
                assertEquals("4500", rows.amount(1).text.toString())
                assertEquals("0", rows.amount(2).text.toString())
                rows.amount(2).setText("4500")
                assertEquals("3000", rows.amount(0).text.toString())
                assertEquals("4500", rows.amount(1).text.toString())
                rows.getChildAt(2).findViewById<ImageButton>(R.id.btnRemove).performClick()
            }
            editSplitRows { rows ->
                assertEquals(2, rows.childCount)
                rows.amount(0).setText("5000")
                assertEquals("7000", rows.amount(1).text.toString())
            }
            onView(withId(R.id.btnCancelSplit)).inRoot(isDialog()).perform(click())
            scenario.onActivity { activity -> assertFalse(activity.isFinishing) }
            assertTrue(AndroidKeystoreQuickEditCommandOutboxStore(context).load().isEmpty())
        }
    }

    private fun editSplitRows(action: (LinearLayout) -> Unit) {
        onView(withId(R.id.splitItemsContainer)).inRoot(isDialog()).perform(object : ViewAction {
            override fun getConstraints(): Matcher<View> = isAssignableFrom(LinearLayout::class.java)
            override fun getDescription() = "분할 dialog의 실제 금액 입력과 TextWatcher 확인"
            override fun perform(uiController: UiController, view: View) {
                action(view as LinearLayout)
                uiController.loopMainThreadUntilIdle()
            }
        })
    }

    private fun LinearLayout.amount(index: Int): EditText = getChildAt(index).findViewById(R.id.etAmount)

    @Test
    fun zeroWonSplitKeepsEditsAndOnlyTheCorrectedAmountsReachTheOutbox() {
        prepareLocalCommandSession()
        val store = AndroidKeystoreQuickEditCommandOutboxStore(context)
        launchQuickEdit().use { scenario ->
            scenario.onActivity { activity -> activity.findViewById<Button>(R.id.btnSplit).performClick() }
            editSplitRows { rows ->
                rows.getChildAt(1).findViewById<EditText>(R.id.etMerchant).setText("약국")
                rows.getChildAt(1).findViewById<EditText>(R.id.etMemo).setText("감기약")
                rows.amount(0).setText("20300")
                assertEquals("0", rows.amount(1).text.toString())
            }
            onView(withId(R.id.btnConfirmSplit)).inRoot(isDialog()).perform(click())
            assertTrue(store.load().isEmpty())
            editSplitRows { rows ->
                assertEquals("약국", rows.getChildAt(1).findViewById<EditText>(R.id.etMerchant).text.toString())
                assertEquals("감기약", rows.getChildAt(1).findViewById<EditText>(R.id.etMemo).text.toString())
                rows.amount(1).setText("7800")
                assertEquals("12500", rows.amount(0).text.toString())
            }
            onView(withId(R.id.btnConfirmSplit)).inRoot(isDialog()).perform(click())
            waitUntil("수정된 분할 저장 후 닫기") { scenario.state == Lifecycle.State.DESTROYED }
            val command = store.load().single().envelope
            assertEquals(HouseholdCommandKind.SPLIT, command.command)
            val operation = command.payload["operation"] as Map<*, *>
            val items = (operation["items"] as List<*>).map { it as Map<*, *> }
            assertEquals(listOf(12_500, 7_800), items.map { (it["amountInWon"] as Number).toInt() })
            assertEquals("약국", items[1]["merchant"])
            assertEquals("감기약", items[1]["memo"])
        }
    }

    @Test
    fun splitFreezesWholeFormAtDialogOpenAndCommitsOneEnvelope() {
        prepareLocalCommandSession()
        val categoryId = "category-aBcD_123"
        launchQuickEdit(categoryId).use { scenario ->
            scenario.onActivity { activity ->
                activity.findViewById<EditText>(R.id.etMerchant).setText("분할 초안")
                activity.findViewById<EditText>(R.id.etAmount).setText("12000")
                activity.findViewById<EditText>(R.id.etMemo).setText("버튼 시점 메모")
                activity.findViewById<EditText>(R.id.etTags).setText("#버튼 시점 태그")
                activity.findViewById<Button>(R.id.btnSplit).performClick()
                // A later form refresh must not mutate the already opened draft.
                activity.findViewById<EditText>(R.id.etMemo).setText("이후 변경")
                activity.findViewById<EditText>(R.id.etTags).setText("이후 태그 변경")
            }
            onView(withId(R.id.btnConfirmSplit)).inRoot(isDialog()).perform(click())
            val store = AndroidKeystoreQuickEditCommandOutboxStore(context)
            waitUntil("분할 암호화 outbox commit") { store.load().isNotEmpty() }
            val envelope = store.load().single().envelope
            assertEquals(HouseholdCommandKind.SPLIT, envelope.command)
            assertEquals(3, (envelope.payload["expectedVersion"] as Number).toInt())
            val operation = envelope.payload["operation"] as Map<*, *>
            val draft = operation["baseDraft"] as Map<*, *>
            assertEquals("분할 초안", draft["merchant"])
            assertEquals(12000, (draft["amountInWon"] as Number).toInt())
            assertEquals("버튼 시점 메모", draft["memo"])
            assertEquals(categoryId, draft["categoryId"])
            assertEquals(listOf("버튼 시점 태그"), draft["tags"])
            assertEquals(setOf("merchant", "amountInWon", "categoryId", "memo", "tags"), draft.keys)
            val items = operation["items"] as List<*>
            assertEquals(12000, items.sumOf { ((it as Map<*, *>)["amountInWon"] as Number).toInt() })
            assertTrue(items.all { (it as Map<*, *>)["categoryId"] == categoryId })
            waitUntil("Worker 영속 예약 후 QuickEdit 닫기") { scenario.state == Lifecycle.State.DESTROYED }
            assertWorkerReservationExists()
        }
    }

    @Test
    fun selectedCategoryKeepsItsPaletteDotBeforeAndAfterSwitching() {
        prepareLocalCommandSession()
        launchQuickEdit("snack").use { scenario ->
            scenario.onActivity { activity ->
                val categories = activity.findViewById<FlexboxLayout>(R.id.categoryContainer)
                val catalog = listOf(
                    CategoryData(key = "food", label = "식비", color = "#FBBF24"),
                    CategoryData(key = "snack", label = "간식/커피", color = "#A78BFA"),
                    CategoryData(key = "dining", label = "외식/배달", color = "#CBAA91"),
                    CategoryData(key = "reserve", label = "비상금", color = "#F87171"),
                    CategoryData(key = "travel", label = "여행", color = "#818CF8")
                )
                categories.showQuickEditCategories(catalog, "snack") {}
                val colors = listOf("#A93B00", "#A257C0", "#745147", "#576700", "#004DAB")
                fun assertDots(selected: String) {
                    assertEquals(selected, categories.children.single { it.isSelected }.contentDescription)
                    categories.children.forEachIndexed { index, button ->
                        assertTrue(catalog[index].label in button.descendantTexts())
                        button.assertCategoryDot(colors[index])
                    }
                }
                assertDots("간식/커피")
                categories.children.single { it.contentDescription == "비상금" }.performClick()
                assertDots("비상금")
            }
        }
    }

    private fun View.assertCategoryDot(color: String) {
        val icon = (this as LinearLayout).children.filterIsInstance<ImageView>().single()
        val pixels = icon.drawable.toBitmap(32, 32)
        assertEquals(contentDescription.toString(), Color.parseColor(color), pixels.getPixel(16, 16))
    }

    private fun View.assertSelectedColors(fill: String, border: String) {
        val pixels = background.toBitmap(160, 96)
        assertEquals(Color.parseColor(fill), pixels.getPixel(80, 48))
        assertTrue((0 until 80).any { pixels.getPixel(it, 48) == Color.parseColor(border) })
    }

    @Test
    fun missingCaptureCatalogShowsLoadingInsteadOfFiveDefaultButtonsOnCreation() {
        prepareLocalCommandSession()
        // 첫 생성 직후 관측해 비로그인 Firestore 조회의 완료 시점과 분리합니다.
        val monitor = ActivityLifecycleMonitorRegistry.getInstance()
        var firstLabels: List<String>? = null
        val callback = ActivityLifecycleCallback { activity, stage ->
            if (activity is QuickEditActivity && stage == Stage.CREATED) {
                firstLabels = activity.findViewById<FlexboxLayout>(R.id.categoryContainer).descendantTexts()
            }
        }
        monitor.addLifecycleCallback(callback)
        try {
            launchQuickEdit(catalog = emptyList()).use {
                assertEquals(listOf(context.getString(R.string.quick_edit_categories_loading)), firstLabels)
            }
        } finally {
            monitor.removeLifecycleCallback(callback)
        }
    }

    @Test
    fun lateCatalogRefreshesAllSplitRowsWithoutReplacingTheAmountInput() {
        prepareLocalCommandSession()
        launchQuickEdit("Family-A", catalog = emptyList()).use { scenario ->
            scenario.onActivity { it.findViewById<Button>(R.id.btnSplit).performClick() }
            lateinit var editing: EditText
            editSplitRows { rows ->
                editing = rows.amount(0)
                editing.requestFocus()
                editing.setText("7500")
                editing.setSelection(2)
            }
            editSplitRows { rows ->
                // 비로그인 조회의 기본 목록이 중간에 덮어쓰지 않도록 주입과 검증을 같은 UI 작업에서 실행합니다.
                scenario.onActivity { it.showCategories(listOf(
                    CategoryData(key = "Family-A", label = "가족 장보기", color = "#FBBF24")
                )) }
                assertEquals(2, rows.childCount)
                assertSame(editing, rows.amount(0))
                assertEquals("7500", editing.text.toString())
                assertEquals(2, editing.selectionStart)
                rows.children.forEach { row ->
                    val choices = row.findViewById<FlexboxLayout>(R.id.categoryContainer)
                    val shown = choices.children.single()
                    assertTrue("가족 장보기" in shown.descendantTexts())
                    assertTrue(shown.isSelected)
                }
            }
            onView(withId(R.id.btnCancelSplit)).inRoot(isDialog()).perform(click())
        }
    }

    @Test
    fun captureDisplaysItsOwnCategoriesImmediatelyInQuickEditAndSplit() {
        prepareLocalCommandSession()
        withOverlayAllowed {
            val scope = HouseholdPreferences.currentScope(context)
            val id = "instant-categories"
            val snapshot = presentationSnapshot(id).copy(categories = listOf(
                CategoryData(key = "out", label = "가족외식", color = "#00AA88"),
                CategoryData(key = "food", label = "주말장보기", color = "#FBBF24")
            ))
            val instrumentation = InstrumentationRegistry.getInstrumentation()
            val monitor = instrumentation.addMonitor(QuickEditActivity::class.java.name, null, false)
            var opened: QuickEditActivity? = null
            try {
                runBlocking {
                    QuickEditCoordinator.enqueueAndPresent(
                        context, scope, CaptureDeliveryFollowUp("observation.$id", id, 1, snapshot)
                    )
                }
                val activity = requireNotNull(monitor.waitForActivityWithTimeout(8000) as? QuickEditActivity)
                opened = activity
                fun assertCatalog(container: FlexboxLayout) {
                    assertEquals(2, container.childCount)
                    assertTrue("가족외식" in container.getChildAt(0).descendantTexts())
                    assertTrue("주말장보기" in container.getChildAt(1).descendantTexts())
                    assertTrue(container.getChildAt(1).isSelected)
                }
                instrumentation.runOnMainSync {
                    assertCatalog(activity.findViewById(R.id.categoryContainer))
                    activity.findViewById<Button>(R.id.btnSplit).performClick()
                }
                editSplitRows { rows ->
                    for (row in rows.children) assertCatalog(row.findViewById(R.id.categoryContainer))
                }
                onView(withId(R.id.btnCancelSplit)).inRoot(isDialog()).perform(click())
                instrumentation.runOnMainSync { activity.findViewById<ImageButton>(R.id.btnClose).performClick() }
                waitUntil("퀵에딧 종료") { activity.isDestroyed }
            } finally {
                opened?.let { activity -> instrumentation.runOnMainSync { activity.finish() } }
                instrumentation.removeMonitor(monitor)
            }
        }
    }

    @Test
    fun quickEditAndSplitDistinguishSamePrefixCategoriesAndSaveTheirIds() {
        prepareLocalCommandSession()
        launchQuickEdit("food").use { scenario ->
            scenario.onActivity { activity ->
                activity.showCategories(listOf(
                    CategoryData(key = "food", label = "식비/장보기", color = "#FBBF24"),
                    CategoryData(key = "out", label = "식비/외식", color = "#CBAA91")
                ))
                val categories = activity.findViewById<FlexboxLayout>(R.id.categoryContainer)
                val shopping = categories.children.single { "식비/장보기" in it.descendantTexts() }
                val dining = categories.children.single { "식비/외식" in it.descendantTexts() }
                assertTrue(shopping.isSelected)
                // 기존 베이지가 노랑으로 매핑돼도 두 항목은 이름과 ID로 구분됩니다.
                shopping.assertCategoryDot("#ECD400")
                dining.assertCategoryDot("#ECD400")
                dining.performClick()
                assertFalse(shopping.isSelected)
                assertTrue(dining.isSelected)
                dining.assertCategoryDot("#ECD400")
                dining.assertSelectedColors("#FFF1F2", "#BE123C")
                activity.findViewById<Button>(R.id.btnSplit).performClick()
            }
            editSplitRows { rows ->
                val categories = rows.getChildAt(0).findViewById<FlexboxLayout>(R.id.categoryContainer)
                val dining = categories.children.single { "식비/외식" in it.descendantTexts() }
                assertTrue(dining.isSelected)
                dining.assertCategoryDot("#ECD400")
                val shopping = categories.children.single { "식비/장보기" in it.descendantTexts() }
                shopping.assertCategoryDot("#ECD400")
                shopping.performClick()
                assertFalse(dining.isSelected)
                assertTrue(shopping.isSelected)
                shopping.assertCategoryDot("#ECD400")
                shopping.assertSelectedColors("#EFF6FF", "#3B82F6")
            }
            onView(withId(R.id.btnConfirmSplit)).inRoot(isDialog()).perform(click())
            val store = AndroidKeystoreQuickEditCommandOutboxStore(context)
            waitUntil("카테고리 분리 저장 후 닫기") { scenario.state == Lifecycle.State.DESTROYED }
            val operation = store.load().single().envelope.payload["operation"] as Map<*, *>
            assertEquals("out", (operation["baseDraft"] as Map<*, *>)["categoryId"])
            val items = operation["items"] as List<*>
            assertEquals(listOf("food", "out"), items.map { (it as Map<*, *>)["categoryId"] })
        }
    }

    @Test
    fun customCategoryIsSelectedByExactIdAndMemoSavePreservesIt() {
        prepareLocalCommandSession()
        val categoryId = "category-aBcD_123"
        launchQuickEdit(categoryId).use { scenario ->
            scenario.onActivity { activity ->
                // 운영 화면이 쓰는 카테고리 선택 뷰에 대소문자만 다른 실제 카탈로그를 공급합니다.
                val categories = FlexboxLayout(activity)
                val catalog = listOf(
                    CategoryData(key = "category-abcd_123", label = "다른 카테고리"),
                    CategoryData(key = categoryId, label = "간식/디저트/커피")
                )
                var selected: String? = null
                categories.showQuickEditCategories(catalog, categoryId) { selected = it }
                assertFalse(categories.getChildAt(0).isSelected)
                assertTrue(categories.getChildAt(1).isSelected)
                val narrowButton = categories.getChildAt(1) as LinearLayout
                narrowButton.measure(
                    View.MeasureSpec.makeMeasureSpec((96 * activity.resources.displayMetrics.density).toInt(), View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
                )
                val title = narrowButton.children.filterIsInstance<TextView>().single()
                assertEquals("간식/디저트/커피", title.text.toString())
                val layout = requireNotNull(title.layout)
                assertTrue(layout.lineCount > 1)
                assertEquals(title.text.length, layout.getLineEnd(layout.lineCount - 1))
                categories.getChildAt(0).performClick()
                assertEquals("category-abcd_123", selected)
                assertFalse(categories.getChildAt(1).isSelected)
                activity.findViewById<EditText>(R.id.etMemo).setText("메모 추가")
                activity.findViewById<Button>(R.id.btnSave).performClick()
            }

            val store = AndroidKeystoreQuickEditCommandOutboxStore(context)
            waitUntil("메모 수정 암호화 outbox commit") { store.load().isNotEmpty() }
            val envelope = store.load().single().envelope
            assertEquals(HouseholdCommandKind.UPDATE, envelope.command)
            assertEquals(mapOf("memo" to "메모 추가"), envelope.payload["patch"])
            waitUntil("메모 수정 접수 후 QuickEdit 닫기") { scenario.state == Lifecycle.State.DESTROYED }
            assertWorkerReservationExists()
        }
    }

    private fun prepareLocalCommandSession() {
        // No authenticated remote request can leave this instrumentation test.
        check(FirebaseAuth.getInstance().currentUser == null)
        runBlocking {
            HouseholdPreferences.replaceAuthenticatedSession(context, "instrumentation-house", "instrumentation-member", "테스터")
        }
        AndroidKeystoreQuickEditCommandOutboxStore(context).clear()
    }

    @Test
    fun nativeGrantSurvivesActivityRecreationOnlyInEncryptedQueues() {
        prepareLocalCommandSession()
        val scope = HouseholdPreferences.currentScope(context)
        val token = NativeQuickEditToken.generate()
        val id = "native-quick-edit"
        val snapshot = presentationSnapshot(id).copy(
            nativeQuickEdit = token,
            categories = listOf(CategoryData(id = "food", key = "food", label = "기기 식비"))
        )
        val pending = AndroidKeystoreQuickEditQueueStore(context)
        runBlocking { QuickEditPendingQueue(pending).enqueueAndAcquireIfIdle(scope, id, snapshot) }
        val intent = Intent(context, QuickEditActivity::class.java).apply {
            putExtra(QuickEditActivity.EXTRA_HOUSEHOLD_ID, scope.householdId)
            putExtra(QuickEditActivity.EXTRA_MEMBER_ID, scope.memberId)
            putExtra(QuickEditActivity.EXTRA_SESSION_GENERATION, scope.sessionGeneration)
            putQuickEditSnapshot(snapshot.toLedgerSnapshot())
        }
        assertFalse(intent.hasExtra(QuickEditActivity.EXTRA_MERCHANT))
        assertFalse(intent.hasExtra(QuickEditActivity.EXTRA_AMOUNT))
        assertFalse(intent.hasExtra(QuickEditActivity.EXTRA_DATE))
        assertFalse(intent.hasExtra(QuickEditActivity.EXTRA_TIME))
        assertFalse(intent.hasExtra(QuickEditActivity.EXTRA_CATEGORY))
        assertFalse(intent.hasExtra(QuickEditActivity.EXTRA_MEMO))
        assertFalse(intent.hasExtra(QuickEditActivity.EXTRA_TAGS))
        ActivityScenario.launch<QuickEditActivity>(intent).use { scenario ->
            fun awaitForm() = waitUntil("암호화 대기열에서 카테고리 복원") {
                var loaded = false
                scenario.onActivity {
                    loaded = "기기 식비" in it.findViewById<FlexboxLayout>(R.id.categoryContainer).descendantTexts()
                }
                loaded
            }
            awaitForm()
            scenario.onActivity { activity ->
                val extras = requireNotNull(activity.intent.extras)
                @Suppress("DEPRECATION")
                assertTrue(extras.keySet().none { extras.get(it).toString().contains(token.value) })
                assertEquals(snapshot.merchant, activity.findViewById<EditText>(R.id.etMerchant).text.toString())
                activity.findViewById<EditText>(R.id.etMemo).setText("새 메모")
            }
            scenario.recreate()
            awaitForm()
            scenario.onActivity { activity ->
                assertEquals("새 메모", activity.findViewById<EditText>(R.id.etMemo).text.toString())
                activity.findViewById<Button>(R.id.btnSave).performClick()
            }
            waitUntil("기기 전용 편집 저장") { scenario.state == Lifecycle.State.DESTROYED }
            val command = AndroidKeystoreQuickEditCommandOutboxStore(context).load().single().envelope
            assertEquals(mapOf("memo" to "새 메모"), command.payload["patch"])
            assertFalse(command.payload.toString().contains(token.value))
            assertEquals(mapOf("token" to token.value, "memberId" to scope.memberId, "transactionId" to id),
                command.toMap()["nativeQuickEdit"])
            assertTrue(pending.load().entries.isEmpty())
        }
        ActivityScenario.launch<QuickEditActivity>(intent).use { stale ->
            waitUntil("이미 끝난 편집을 다시 열지 않음") { stale.state == Lifecycle.State.DESTROYED }
        }
    }

    @Test
    fun recreatedQuickEditSavesBothTheSelectedCategoryAndMemo() {
        prepareLocalCommandSession()
        launchQuickEdit("food").use { scenario ->
            scenario.onActivity { activity ->
                val categories = activity.findViewById<FlexboxLayout>(R.id.categoryContainer)
                (0 until categories.childCount).map(categories::getChildAt).single {
                    "생활비" in it.descendantTexts()
                }.performClick()
                activity.findViewById<EditText>(R.id.etMemo).setText("다시 연 메모")
            }
            scenario.recreate()
            scenario.onActivity { activity ->
                val categories = activity.findViewById<FlexboxLayout>(R.id.categoryContainer)
                val selected = (0 until categories.childCount).map(categories::getChildAt).single { it.isSelected }
                assertTrue("생활비" in selected.descendantTexts())
                activity.findViewById<Button>(R.id.btnSave).performClick()
            }
            val store = AndroidKeystoreQuickEditCommandOutboxStore(context)
            waitUntil("카테고리와 메모 저장") { store.load().isNotEmpty() }
            assertEquals(mapOf("categoryId" to "living", "memo" to "다시 연 메모"), store.load().single().envelope.payload["patch"])
        }
    }

    @Test
    fun recreatedQuickEditDoesNotSubmitAnOldDraftAsAnotherMember() {
        prepareLocalCommandSession()
        launchQuickEdit().use { scenario ->
            scenario.recreate()
            scenario.onActivity { activity ->
                activity.findViewById<EditText>(R.id.etMemo).setText("이전 화면의 초안")
                // 세션 전환 뒤 포커스 callback이 화면을 닫을 수 있습니다. 같은 UI callback에서 저장까지
                // 시도하여 ActivityScenario가 이미 닫힌 화면을 다시 찾는 경합을 피합니다.
                runBlocking {
                    HouseholdPreferences.replaceAuthenticatedSession(
                        context, "instrumentation-house", "other-member", "다른 사용자"
                    )
                }
                assertTrue(activity.findViewById<Button>(R.id.btnSave).performClick())
            }
            waitUntil("다른 세션의 QuickEdit 닫기") { scenario.state == Lifecycle.State.DESTROYED }
            assertTrue(AndroidKeystoreQuickEditCommandOutboxStore(context).load().isEmpty())
            assertEquals("other-member", HouseholdPreferences.getMemberId(context))
        }
    }

    private fun assertWorkerReservationExists() = runBlocking {
        withTimeout(5_000) {
            WorkManager.getInstance(context)
                .getWorkInfosForUniqueWorkFlow("quick-edit-command-delivery.v1")
                .first { it.isNotEmpty() }
        }
        Unit
    }

    @Test
    fun launchPaintsIntentSnapshotAndSelectedCategoryImmediately() {
        prepareLocalCommandSession()
        launchQuickEdit().use { scenario ->
            scenario.onActivity { activity ->
                assertEquals(
                    "롯데쇼핑동탄",
                    activity.findViewById<EditText>(R.id.etMerchant).text.toString()
                )
                assertEquals(
                    "20300",
                    activity.findViewById<EditText>(R.id.etAmount).text.toString()
                )
                assertEquals(
                    "테스트 메모",
                    activity.findViewById<EditText>(R.id.etMemo).text.toString()
                )
                assertEquals(
                    "07/31 17:40",
                    activity.findViewById<TextView>(R.id.tvDateTime).text.toString()
                )
                listOf(R.id.btnSave, R.id.btnDelete, R.id.btnSplit, R.id.btnNotify)
                    .forEach { buttonId ->
                        assertEquals(View.VISIBLE, activity.findViewById<Button>(buttonId).visibility)
                    }

                val categories =
                    activity.findViewById<FlexboxLayout>(R.id.categoryContainer)
                assertEquals(5, categories.childCount)
                val selected = (0 until categories.childCount)
                    .map(categories::getChildAt)
                    .filter(View::isSelected)
                assertEquals(1, selected.size)
                val selectedLabels = selected.single().descendantTexts()
                assertTrue(selectedLabels.contains("식비"))
            }
        }
    }

    @Test
    fun longExpenseWithWrappedTagsCanReachEveryActionAndSaveTheEditedValues() {
        prepareLocalCommandSession()
        val tags = (1..10).map { "겨울 가족여행 숙박 및 교통비 정산 $it" }
        val merchant = "주식회사 테스트리조트 강원도 평창 가족여행 숙박예약센터"
        launchQuickEdit(tags = tags).use { scenario ->
            onView(withId(R.id.etMerchant)).perform(scrollTo(), replaceText(merchant), closeSoftKeyboard())
            onView(withText("원")).perform(scrollTo(), click())
            onView(withId(R.id.etAmount)).check(matches(hasFocus()))
                .perform(replaceText("123456789"), closeSoftKeyboard())
            onView(withContentDescription("${tags.last()} 태그 제거")).perform(scrollTo(), click())

            for (buttonId in listOf(R.id.btnSplit, R.id.btnNotify, R.id.btnDelete)) {
                onView(withId(buttonId)).perform(scrollTo()).check(matches(isEnabled()))
            }
            onView(withId(R.id.btnSave)).perform(scrollTo(), click())

            waitUntil("긴 지출 수정 후 닫기") { scenario.state == Lifecycle.State.DESTROYED }
            val envelope = AndroidKeystoreQuickEditCommandOutboxStore(context).load().single().envelope
            assertEquals(HouseholdCommandKind.UPDATE, envelope.command)
            val patch = envelope.payload["patch"] as Map<*, *>
            assertEquals(setOf("merchant", "amountInWon", "tags"), patch.keys)
            assertEquals(merchant, patch["merchant"])
            assertEquals(123_456_789, (patch["amountInWon"] as Number).toInt())
            assertEquals(tags.dropLast(1), patch["tags"])
        }
    }

    @Test
    fun sameCatalogReturningDuringTouchKeepsTheCategoryTap() {
        prepareLocalCommandSession()
        launchQuickEdit(categoryId = "food").use { scenario ->
            onView(withText("생활비")).perform(scrollTo())
            scenario.onActivity { activity ->
                val categories = activity.findViewById<FlexboxLayout>(R.id.categoryContainer)
                val living = categories.children.single { it.contentDescription == "생활비" }
                val x = living.x + living.width / 2f
                val y = living.y + living.height / 2f
                val down = SystemClock.uptimeMillis()
                fun touch(action: Int) {
                    val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, x, y, 0)
                    try {
                        categories.dispatchTouchEvent(event)
                    } finally {
                        event.recycle()
                    }
                }
                touch(MotionEvent.ACTION_DOWN)
                activity.showCategories(CategoryRepository.DEFAULT_CATEGORIES)
                touch(MotionEvent.ACTION_UP)
            }
            onView(withContentDescription("생활비")).check(matches(isSelected()))
        }
    }

    @Test
    fun cancellingDeletionPreservesTheNewCategorySelectionWithoutSubmitting() {
        prepareLocalCommandSession()
        launchQuickEdit(categoryId = "food").use { scenario ->
            onView(withText("생활비")).perform(scrollTo(), click())
            onView(withContentDescription("생활비")).check(matches(isSelected()))
            onView(withId(R.id.btnDelete)).perform(scrollTo(), click())
            onView(withText("취소")).inRoot(isDialog()).perform(click())

            onView(withText("생활비")).perform(scrollTo())
            scenario.onActivity { activity ->
                val categories = activity.findViewById<FlexboxLayout>(R.id.categoryContainer)
                val selected = (0 until categories.childCount).map(categories::getChildAt).single { it.isSelected }
                assertTrue("생활비" in selected.descendantTexts())
            }
            assertTrue(AndroidKeystoreQuickEditCommandOutboxStore(context).load().isEmpty())
        }
    }

    @Test
    fun invalidInputStaysOpenAndCloseButtonFinishesTheQuickEdit() {
        prepareLocalCommandSession()
        launchQuickEdit().use { scenario ->
            scenario.onActivity { activity ->
                activity.findViewById<EditText>(R.id.etMerchant).setText("")
                activity.findViewById<Button>(R.id.btnSave).performClick()
                assertFalse(activity.isFinishing)
                assertFalse(activity.isDestroyed)
            }

            scenario.onActivity { activity ->
                activity.findViewById<EditText>(R.id.etMerchant).setText("롯데쇼핑동탄")
                activity.findViewById<EditText>(R.id.etAmount).setText("0")
                activity.findViewById<Button>(R.id.btnSave).performClick()
                assertFalse(activity.isFinishing)
                assertFalse(activity.isDestroyed)
            }

            scenario.onActivity { activity ->
                activity.findViewById<ImageButton>(R.id.btnClose).performClick()
            }
            waitUntil("Quick Edit 닫기") {
                scenario.state == Lifecycle.State.DESTROYED
            }
        }
    }

    @Test
    fun removedActivityRecoversTheSameHeadAndThreeFollowingPaymentsWithoutProcessRestart() {
        prepareLocalCommandSession()
        withOverlayAllowed {
            val scope = HouseholdPreferences.currentScope(context)
            val store = AndroidKeystoreQuickEditQueueStore(context)
            runBlocking {
                QuickEditPendingQueue(store).enqueueAndAcquireIfIdle(
                    scope, "expense-quick-edit-test", presentationSnapshot("expense-quick-edit-test")
                )
            }
            launchQuickEdit().close() // 명시적 닫기 버튼을 거치지 않는 실제 Activity 제거.
            assertEquals("expense-quick-edit-test", store.load().activeTransactionId)

            val instrumentation = InstrumentationRegistry.getInstrumentation()
            val monitor = instrumentation.addMonitor(QuickEditActivity::class.java.name, null, false)
            var opened: QuickEditActivity? = null
            fun awaitNextActivity(previous: QuickEditActivity?): QuickEditActivity? {
                val deadline = SystemClock.elapsedRealtime() + 8_000
                while (true) {
                    val remaining = deadline - SystemClock.elapsedRealtime()
                    if (remaining <= 0) return null
                    val next = monitor.waitForActivityWithTimeout(remaining) as? QuickEditActivity ?: return null
                    // 생성과 재개가 같은 인스턴스를 각각 알린다. 거래 ID가 다른 새 창은 반드시 아래에서 검증한다.
                    if (next !== previous) return next
                }
            }
            try {
                runBlocking {
                    listOf("following-1", "following-2", "following-3").forEach { id ->
                        val snapshot = presentationSnapshot(id).copy(categories = listOf(
                            CategoryData(key = "food", label = "식비-$id")
                        ))
                        QuickEditCoordinator.enqueueAndPresent(
                            context, scope, CaptureDeliveryFollowUp("observation.$id", id, 1, snapshot)
                        )
                    }
                }
                listOf("expense-quick-edit-test", "following-1", "following-2", "following-3").forEach { id ->
                    opened = awaitNextActivity(opened)
                    assertNotNull("실제 FIFO 창이 표시되어야 합니다: $id", opened)
                    val activity = requireNotNull(opened)
                    assertEquals(id, activity.intent.getStringExtra(QuickEditActivity.EXTRA_EXPENSE_ID))
                    assertEquals(id, store.load().activeTransactionId)
                    waitUntil("FIFO 창 실제 표시: $id") { activity.hasWindowFocus() && !activity.isDestroyed }
                    instrumentation.runOnMainSync {
                        if (id.startsWith("following-")) {
                            val categories = activity.findViewById<FlexboxLayout>(R.id.categoryContainer)
                            assertEquals(listOf("식비-$id"), categories.descendantTexts())
                            assertTrue(categories.getChildAt(0).isSelected)
                        }
                        activity.findViewById<ImageButton>(R.id.btnClose).performClick()
                    }
                    waitUntil("닫은 창 종료") { activity.isDestroyed }
                }
                waitUntil("후속 세 거래까지 FIFO 소진") { store.load().entries.isEmpty() }
                assertTrue(AndroidKeystoreQuickEditCommandOutboxStore(context).load().isEmpty())
            } finally {
                opened?.let { activity -> instrumentation.runOnMainSync { activity.finish() } }
                instrumentation.removeMonitor(monitor)
            }
        }
    }

    @Test
    fun hiddenActivityIsReusedWithUnsavedMemoAndRotationDoesNotDuplicateIt() {
        prepareLocalCommandSession()
        withOverlayAllowed {
            val scope = HouseholdPreferences.currentScope(context)
            val id = "expense-quick-edit-test"
            runBlocking {
                QuickEditPendingQueue(AndroidKeystoreQuickEditQueueStore(context))
                    .enqueueAndAcquireIfIdle(scope, id, presentationSnapshot(id))
            }
            launchQuickEdit().use { scenario ->
                var original: QuickEditActivity? = null
                scenario.onActivity { activity ->
                    original = activity
                    activity.findViewById<EditText>(R.id.etMemo).setText("저장하지 않은 입력")
                    activity.findViewById<EditText>(R.id.etTags).setText("추가한 태그")
                    activity.findViewById<Button>(R.id.btnAddTag).performClick()
                    activity.findViewById<EditText>(R.id.etTags).setText("입력 중 태그")
                }
                scenario.moveToState(Lifecycle.State.CREATED)
                runBlocking { QuickEditCoordinator.resumePending(context) }
                waitUntil("숨은 기존 편집창 재개") { scenario.state == Lifecycle.State.RESUMED }
                scenario.onActivity { activity ->
                    assertSame(original, activity)
                    assertEquals("저장하지 않은 입력", activity.findViewById<EditText>(R.id.etMemo).text.toString())
                    assertEquals("입력 중 태그", activity.findViewById<EditText>(R.id.etTags).text.toString())
                    assertTrue(activity.findViewById<FlexboxLayout>(R.id.tagContainer).descendantTexts().contains("#추가한 태그"))
                }
                scenario.recreate()
                runBlocking { QuickEditCoordinator.resumePending(context) }
                scenario.onActivity { activity ->
                    assertEquals("저장하지 않은 입력", activity.findViewById<EditText>(R.id.etMemo).text.toString())
                    assertEquals("입력 중 태그", activity.findViewById<EditText>(R.id.etTags).text.toString())
                    assertTrue(activity.findViewById<FlexboxLayout>(R.id.tagContainer).descendantTexts().contains("#추가한 태그"))
                    assertFalse(QuickEditCoordinator.presentations.needsRecovery(scope, id))
                }
            }
        }
    }

    private fun presentationSnapshot(id: String) = CaptureQuickEditSnapshot(
        id, "로컬 회귀 검사", 1000, "2026-09-20", "11:36", "food", "", 1
    )

    private fun withOverlayAllowed(block: () -> Unit) {
        val wasAllowed = Settings.canDrawOverlays(context)
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        fun setMode(mode: String) {
            automation.executeShellCommand("appops set ${context.packageName} SYSTEM_ALERT_WINDOW $mode").use {
                android.os.ParcelFileDescriptor.AutoCloseInputStream(it).readBytes()
            }
        }
        if (!wasAllowed) setMode("allow")
        try { block() } finally { if (!wasAllowed) setMode("default") }
    }

    @Test fun originalSnapshotUsesTheSameIntentContractWithLegacyDefaults() {
        val snapshot = LedgerTransactionSnapshot("transaction-roundtrip", 7, "active", "expense", 12300, "2026-10-05", "14:00", "원본 가맹점", "custom-Category", "원본 메모", listOf("여행", "용돈"))
        assertEquals(snapshot, Intent().putQuickEditSnapshot(snapshot).readQuickEditSnapshot())
        val legacy = Intent().putExtra(QuickEditActivity.EXTRA_EXPENSE_ID, "legacy").putExtra(QuickEditActivity.EXTRA_VERSION, 0).readQuickEditSnapshot()
        assertEquals("legacy", legacy.transactionId)
        assertEquals(1, legacy.aggregateVersion)
        assertEquals("etc", legacy.categoryId)
        assertEquals(emptyList<String>(), legacy.tags)
    }

    private fun launchQuickEdit(
        categoryId: String = "food",
        tags: List<String> = emptyList(),
        catalog: List<CategoryData> = CategoryRepository.DEFAULT_CATEGORIES
    ): ActivityScenario<QuickEditActivity> {
        val scope = HouseholdPreferences.currentScope(context)
        val intent = Intent(context, QuickEditActivity::class.java).apply {
            val registry = QuickEditCoordinator.presentations
            registry.keepWaitingCatalog(scope, "expense-quick-edit-test", "observation", catalog)
            val request = registry.beginLaunch(scope, "expense-quick-edit-test", "observation")
            putExtra(QuickEditActivity.EXTRA_LAUNCH_REQUEST_ID, request)
            putExtra(QuickEditActivity.EXTRA_HOUSEHOLD_ID, scope.householdId)
            putExtra(QuickEditActivity.EXTRA_MEMBER_ID, scope.memberId)
            putExtra(QuickEditActivity.EXTRA_SESSION_GENERATION, scope.sessionGeneration)
            putExtra(QuickEditActivity.EXTRA_EXPENSE_ID, "expense-quick-edit-test")
            putExtra(QuickEditActivity.EXTRA_MERCHANT, "롯데쇼핑동탄")
            putExtra(QuickEditActivity.EXTRA_AMOUNT, 20_300)
            putExtra(QuickEditActivity.EXTRA_DATE, "2026-07-31")
            putExtra(QuickEditActivity.EXTRA_TIME, "17:40")
            putExtra(QuickEditActivity.EXTRA_CATEGORY, categoryId)
            putExtra(QuickEditActivity.EXTRA_MEMO, "테스트 메모")
            putStringArrayListExtra(QuickEditActivity.EXTRA_TAGS, ArrayList(tags))
            putExtra(QuickEditActivity.EXTRA_VERSION, 3)
        }
        return ActivityScenario.launch(intent)
    }

    private fun View.descendantTexts(): List<String> {
        val values = mutableListOf<String>()
        if (this is TextView) values += text.toString()
        if (this is android.view.ViewGroup) {
            for (index in 0 until childCount) {
                values += getChildAt(index).descendantTexts()
            }
        }
        return values
    }

    private fun waitUntil(
        description: String,
        timeoutMillis: Long = 5_000,
        condition: () -> Boolean
    ) {
        val deadline = System.currentTimeMillis() + timeoutMillis
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return
            Thread.sleep(50)
        }
        assertTrue("$description 상태가 제한 시간 안에 확인되지 않았습니다.", condition())
    }
}

package com.household.account

import android.app.Dialog
import android.graphics.Color
import android.graphics.Rect
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import com.google.android.flexbox.FlexboxLayout
import com.household.account.data.CategoryData
import com.household.account.data.CategoryRepository
import com.household.account.ledger.HouseholdCommandEnvelopeV1
import com.household.account.ledger.HouseholdCommandKind
import com.household.account.paymentcapture.AndroidCaptureLatencyTelemetry
import com.household.account.paymentcapture.CaptureLatencyStage
import com.household.account.paymentcapture.CaptureSessionScope
import com.household.account.quickedit.QuickEditCommandDelivery
import com.household.account.quickedit.QuickEditCommandEnqueueResult
import com.household.account.quickedit.QuickEditCoordinator
import com.household.account.quickedit.QuickEditPresentationOwner
import com.household.account.quickedit.QuickEditTagsValidation
import com.household.account.quickedit.buildQuickEditUpdatePatch
import com.household.account.quickedit.QuickEditDraft
import com.household.account.quickedit.readQuickEditSnapshot
import com.household.account.ledger.LedgerTransactionSnapshot
import com.household.account.quickedit.quickEditOperationId
import com.household.account.quickedit.showQuickEditCategories
import com.household.account.quickedit.showQuickEditSplitDialog
import com.household.account.quickedit.validateQuickEditTags
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.NumberFormat
import java.util.Locale

/**
 * 지출 수정 액티비티
 * 카드 결제 알림 후 가맹점, 금액, 카테고리, 메모, 태그를 수정할 수 있는 화면
 */
class QuickEditActivity : AppCompatActivity(), QuickEditPresentationOwner {
    @Volatile private var quickEditStarted = false
    override val isQuickEditAlive: Boolean get() = !isFinishing && !isDestroyed
    override val isQuickEditVisible: Boolean get() = quickEditStarted

    companion object {
        const val EXTRA_EXPENSE_ID = "expense_id"
        const val EXTRA_MERCHANT = "merchant"
        const val EXTRA_AMOUNT = "amount"
        const val EXTRA_DATE = "date"
        const val EXTRA_TIME = "time"
        const val EXTRA_CATEGORY = "category"
        const val EXTRA_MEMO = "memo"
        const val EXTRA_TAGS = "tags"
        const val EXTRA_VERSION = "aggregate_version"
        const val EXTRA_CAPTURE_OBSERVATION_ID = "capture_observation_id"
        const val EXTRA_HOUSEHOLD_ID = "quick_edit_household_id"
        const val EXTRA_MEMBER_ID = "quick_edit_member_id"
        const val EXTRA_SESSION_GENERATION = "quick_edit_session_generation"
        private const val STATE_SELECTED_CATEGORY = "selected_category"
        private const val STATE_SELECTED_TAGS = "selected_tags"
    }

    private val activityScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val categoryRepository = CategoryRepository()
    private var commandSubmissionInProgress = false
    private var captureObservationId: String? = null
    private var quickEditShownRecorded = false
    private lateinit var editingScope: CaptureSessionScope

    // 원본 데이터
    private lateinit var original: LedgerTransactionSnapshot

    // 현재 선택된 값들
    private var selectedCategoryKey: String = ""
    private var categories: List<CategoryData> = emptyList()
    private var selectedTags: List<String> = emptyList()

    // UI 요소
    private lateinit var etMerchant: EditText
    private lateinit var etAmount: EditText
    private lateinit var etMemo: EditText
    private lateinit var etTags: EditText
    private lateinit var tagContainer: FlexboxLayout
    private lateinit var categoryContainer: FlexboxLayout
    private lateinit var tvDateTime: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        original = intent.readQuickEditSnapshot()

        // Activity 재생성도 처음 표시한 거래의 scope를 유지하며 현재 세션으로 바꾸지 않습니다.
        editingScope = CaptureSessionScope(
            intent.getStringExtra(EXTRA_HOUSEHOLD_ID).orEmpty(),
            intent.getStringExtra(EXTRA_MEMBER_ID).orEmpty(),
            intent.getLongExtra(EXTRA_SESSION_GENERATION, 0L)
        )
        if (!QuickEditCommandDelivery.isCurrentSession(this, editingScope)) {
            finish()
            return
        }

        setContentView(R.layout.activity_quick_edit)

        selectedTags = savedInstanceState?.getStringArrayList(STATE_SELECTED_TAGS)?.toList() ?: original.tags
        captureObservationId = intent.getStringExtra(EXTRA_CAPTURE_OBSERVATION_ID)
        QuickEditCoordinator.presentations.created(editingScope, original.transactionId, this)

        // 서버가 확정한 카테고리 ID는 대소문자를 포함해 그대로 보존합니다.
        selectedCategoryKey = savedInstanceState?.getString(STATE_SELECTED_CATEGORY) ?: original.categoryId

        initViews()
        setupUI()
        showCategories(CategoryRepository.DEFAULT_CATEGORIES)
        loadCategories()
        setupButtons()
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    dismissCurrentQuickEdit()
                }
            }
        )
    }

    override fun onStart() {
        super.onStart()
        quickEditStarted = true
        if (::editingScope.isInitialized) {
            QuickEditCoordinator.presentations.started(editingScope, original.transactionId, this)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString(STATE_SELECTED_CATEGORY, selectedCategoryKey)
        outState.putStringArrayList(STATE_SELECTED_TAGS, ArrayList(selectedTags))
        super.onSaveInstanceState(outState)
    }

    override fun onStop() {
        quickEditStarted = false
        super.onStop()
    }

    override fun onDestroy() {
        quickEditStarted = false
        if (::editingScope.isInitialized) {
            QuickEditCoordinator.presentations.destroyed(editingScope, original.transactionId, this, isChangingConfigurations)
        }
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && !QuickEditCommandDelivery.isCurrentSession(this, editingScope)) {
            finish()
            return
        }
        if (!hasFocus || quickEditShownRecorded) return
        val observationId = captureObservationId ?: return
        quickEditShownRecorded = true
        AndroidCaptureLatencyTelemetry.mark(
            observationId = observationId,
            stage = CaptureLatencyStage.QUICK_EDIT_SHOWN
        )
    }

    private fun initViews() {
        etMerchant = findViewById(R.id.etMerchant)
        etAmount = findViewById(R.id.etAmount)
        etMemo = findViewById(R.id.etMemo)
        etTags = findViewById(R.id.etTags)
        tagContainer = findViewById(R.id.tagContainer)
        categoryContainer = findViewById(R.id.categoryContainer)
        tvDateTime = findViewById(R.id.tvDateTime)

        // 키보드가 올라오면 입력칸 전체를 표시합니다.
        val scroll = findViewById<View>(R.id.quickEditScroll)
        scroll.addOnLayoutChangeListener { view, _, t, _, b, _, oldT, _, oldB ->
            if (b - t < oldB - oldT) {
                val input = view.findFocus() as? EditText ?: return@addOnLayoutChangeListener
                input.requestRectangleOnScreen(Rect(0, 0, input.width, input.height), true)
            }
        }
    }

    private fun setupUI() {
        // 가맹점
        etMerchant.setHorizontallyScrolling(false)
        etMerchant.maxLines = 2
        etMerchant.setText(original.merchant)

        // 원 단위는 숫자 옆에 붙이고, 금액 행 전체를 눌러 편집할 수 있게 합니다.
        etAmount.setText(original.amountInWon.toString())
        findViewById<View>(R.id.amountRow).setOnClickListener {
            etAmount.requestFocus()
            etAmount.setSelection(etAmount.length())
            getSystemService(InputMethodManager::class.java).showSoftInput(etAmount, InputMethodManager.SHOW_IMPLICIT)
        }

        // 메모
        etMemo.setText(original.memo)
        renderTags()

        // 날짜/시간 포맷팅
        val dateTime = buildString {
            if (original.accountingDate.length >= 10) {
                append(original.accountingDate.substring(5, 7))
                append("/")
                append(original.accountingDate.substring(8, 10))
            }
            if (original.localTime.isNotEmpty()) {
                append(" ")
                append(original.localTime)
            }
        }
        tvDateTime.text = dateTime
    }

    private fun loadCategories() {
        activityScope.launch {
            try {
                val householdId = editingScope.householdId
                val loaded = withContext(Dispatchers.IO) {
                    categoryRepository.getActiveCategories(householdId)
                }
                if (!QuickEditCommandDelivery.isCurrentSession(this@QuickEditActivity, editingScope)) {
                    finish()
                    return@launch
                }
                showCategories(loaded)
            } catch (e: Exception) {
                if (!QuickEditCommandDelivery.isCurrentSession(this@QuickEditActivity, editingScope)) {
                    finish()
                    return@launch
                }
                // 기본 카테고리 사용
                showCategories(CategoryRepository.DEFAULT_CATEGORIES)
            }
        }
    }

    internal fun showCategories(loaded: List<CategoryData>) {
        // 조회 실패로 같은 기본 목록이 돌아와도 누르는 중인 버튼을 교체하지 않습니다.
        if (loaded == categories) return
        categories = loaded
        categoryContainer.showQuickEditCategories(categories, selectedCategoryKey) { selectedCategoryKey = it }
    }

    private fun setupButtons() {
        findViewById<Button>(R.id.btnAddTag).setOnClickListener { addTag() }
        etTags.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE &&
                BaseInputConnection.getComposingSpanStart(etTags.text) == -1
            ) {
                addTag()
                true
            } else {
                false
            }
        }
        // 닫기 버튼
        findViewById<ImageButton>(R.id.btnClose).setOnClickListener {
            dismissCurrentQuickEdit()
        }

        // 저장 버튼
        findViewById<Button>(R.id.btnSave).setOnClickListener {
            saveChanges()
        }

        // 알림 보내기 버튼 (저장 없이 알림만)
        findViewById<Button>(R.id.btnNotify).setOnClickListener {
            sendNotifyOnly()
        }

        // 나누기 버튼
        findViewById<Button>(R.id.btnSplit).setOnClickListener {
            showSplitDialog()
        }

        // 삭제 버튼
        findViewById<Button>(R.id.btnDelete).setOnClickListener {
            showDeleteConfirmation()
        }
    }

    private fun renderTags() {
        tagContainer.removeAllViews()
        tagContainer.visibility = if (selectedTags.isEmpty()) View.GONE else View.VISIBLE
        selectedTags.forEach { tag ->
            val tagView = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                layoutParams = FlexboxLayout.LayoutParams(
                    FlexboxLayout.LayoutParams.WRAP_CONTENT,
                    FlexboxLayout.LayoutParams.WRAP_CONTENT
                ).apply { marginEnd = (8 * resources.displayMetrics.density).toInt() }
            }
            tagView.addView(TextView(this).apply {
                text = "#$tag"
                textSize = 14f
                setTextColor(getColor(R.color.quick_edit_berry))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { weight = 1f }
            })
            tagView.addView(TextView(this).apply {
                text = "×"
                textSize = 18f
                gravity = Gravity.CENTER
                setTextColor(Color.parseColor("#94A3B8"))
                contentDescription = "$tag 태그 제거"
                isFocusable = true
                val targetSize = (40 * resources.displayMetrics.density).toInt()
                layoutParams = LinearLayout.LayoutParams(targetSize, targetSize)
                setOnClickListener {
                    selectedTags = selectedTags.filterNot { it == tag }
                    etTags.error = null
                    renderTags()
                }
            })
            tagContainer.addView(tagView)
        }
    }

    private fun readTagDraft(): List<String>? = when (
        val validation = validateQuickEditTags(selectedTags + etTags.text.toString(), original.tags)
    ) {
        is QuickEditTagsValidation.Valid -> {
            etTags.error = null
            validation.tags
        }
        is QuickEditTagsValidation.Invalid -> {
            etTags.error = validation.message
            etTags.requestFocus()
            null
        }
    }

    private fun addTag() {
        val tags = readTagDraft() ?: return
        selectedTags = tags
        etTags.text.clear()
        renderTags()
    }

    private fun sendNotifyOnly() {
        if (original.transactionId.isEmpty()) {
            finish()
            return
        }

        submitCommand(
            kind = HouseholdCommandKind.REQUEST_HOUSEHOLD_NOTIFICATION,
            payload = mapOf(
                "transactionId" to original.transactionId,
                "expectedVersion" to original.aggregateVersion
            )
        )
    }

    private fun saveChanges() {
        val merchant = etMerchant.text.toString().trim()
        val amountStr = etAmount.text.toString().trim()
        val memo = etMemo.text.toString().trim()

        if (merchant.isEmpty()) {
            Toast.makeText(this, "가맹점명을 입력해주세요", Toast.LENGTH_SHORT).show()
            return
        }

        val amount = amountStr.toIntOrNull()
        if (amount == null || amount <= 0) {
            Toast.makeText(this, "올바른 금액을 입력해주세요", Toast.LENGTH_SHORT).show()
            return
        }

        if (original.transactionId.isEmpty()) {
            finish()
            return
        }

        val tags = readTagDraft() ?: return
        val draft = QuickEditDraft(merchant, amount, selectedCategoryKey, memo, tags)
        val patch = buildQuickEditUpdatePatch(original, draft)
        if (patch.isEmpty()) {
            activityScope.launch { completeCurrentQuickEdit() }
            return
        }

        submitCommand(
            kind = HouseholdCommandKind.UPDATE,
            payload = mapOf(
                "transactionId" to original.transactionId,
                "expectedVersion" to original.aggregateVersion,
                "patch" to patch
            )
        )
    }

    private fun showDeleteConfirmation() {
        val dialog = Dialog(this)
        dialog.setContentView(R.layout.dialog_delete_expense)
        dialog.window?.setBackgroundDrawableResource(android.R.color.transparent)
        dialog.findViewById<TextView>(R.id.deleteMessage).text = getString(
            R.string.quick_edit_delete_message, original.merchant,
            NumberFormat.getNumberInstance(Locale.KOREA).format(original.amountInWon)
        )
        dialog.findViewById<Button>(R.id.cancelDelete).setOnClickListener { dialog.dismiss() }
        dialog.findViewById<Button>(R.id.confirmDelete).setOnClickListener {
            dialog.dismiss()
            deleteExpense()
        }
        dialog.show()
        val display = resources.displayMetrics
        dialog.window?.setLayout(
            minOf(display.widthPixels - (32 * display.density).toInt(), (384 * display.density).toInt()),
            android.view.ViewGroup.LayoutParams.WRAP_CONTENT
        )
    }

    private fun deleteExpense() {
        if (original.transactionId.isEmpty()) {
            finish()
            return
        }

        submitCommand(
            kind = HouseholdCommandKind.DELETE,
            payload = mapOf(
                "transactionId" to original.transactionId,
                "expectedVersion" to original.aggregateVersion
            )
        )
    }

    private fun showSplitDialog() {
        val draft = QuickEditDraft(
            merchant = etMerchant.text.toString().ifEmpty { original.merchant },
            amountInWon = etAmount.text.toString().toIntOrNull() ?: original.amountInWon,
            categoryId = selectedCategoryKey,
            memo = etMemo.text.toString().trim(),
            tags = readTagDraft() ?: return
        )

        showQuickEditSplitDialog(draft, categories) { items, dismiss ->
            submitCommand(
                kind = HouseholdCommandKind.SPLIT,
                payload = mapOf(
                    "transactionId" to original.transactionId,
                    "expectedVersion" to original.aggregateVersion,
                    "operation" to mapOf(
                        "kind" to "items",
                        "baseDraft" to buildMap<String, Any?> {
                            put("merchant", draft.merchant)
                            put("amountInWon", draft.amountInWon)
                            put("categoryId", draft.categoryId)
                            put("memo", draft.memo)
                            if (draft.tags != original.tags) put("tags", draft.tags)
                        },
                        "items" to items
                    )
                ),
                onAccepted = dismiss
            )
        }
    }

    private fun submitCommand(
        kind: HouseholdCommandKind,
        payload: Map<String, Any?>,
        onAccepted: () -> Unit = {}
    ) {
        if (commandSubmissionInProgress) return
        commandSubmissionInProgress = true

        activityScope.launch {
            val householdId = editingScope.householdId
            if (!QuickEditCommandDelivery.isCurrentSession(this@QuickEditActivity, editingScope)) {
                commandSubmissionInProgress = false
                finish()
                return@launch
            }

            val envelope = HouseholdCommandEnvelopeV1.create(
                householdId = householdId,
                command = kind,
                payload = payload,
                operationId = quickEditOperationId(kind, payload)
            )

            when (val result =
                QuickEditCommandDelivery.enqueueAndDispatch(
                    context = applicationContext,
                    expectedScope = editingScope,
                    transactionId = original.transactionId,
                    envelope = envelope
                )
            ) {
                QuickEditCommandEnqueueResult.Accepted -> {
                    onAccepted()
                    completeCurrentQuickEdit()
                }
                is QuickEditCommandEnqueueResult.Rejected -> {
                    commandSubmissionInProgress = false
                    if (result.code == "QUICK_EDIT_SESSION_CHANGED") {
                        finish()
                        return@launch
                    }
                    Toast.makeText(
                        this@QuickEditActivity,
                        result.message,
                        Toast.LENGTH_LONG
                    ).show()
                }
            }
        }
    }

    private suspend fun completeCurrentQuickEdit() {
        val completedTransactionId = original.transactionId
        QuickEditCoordinator.completeCurrent(applicationContext, editingScope, completedTransactionId)
        finish()
        QuickEditCoordinator.presentNextAsync(applicationContext)
    }

    private fun dismissCurrentQuickEdit() {
        activityScope.launch {
            completeCurrentQuickEdit()
        }
    }
}

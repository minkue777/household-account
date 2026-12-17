package com.household.account.data

import android.util.Log
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.Source
import com.household.account.server.AuthenticatedCallableGateway
import com.household.account.server.FirebaseAuthenticatedCallableGateway
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.tasks.await

/**
 * 카테고리 데이터 모델 (Firebase에서 가져오는 동적 카테고리)
 */
data class CategoryData(
    val id: String = "",
    val key: String = "",           // 'living', 'custom_001' 등
    val label: String = "",         // '생활비', '취미' 등
    val color: String = "#9CA3AF",  // '#4ADE80'
    val budget: Long? = null,       // 월 예산 (null이면 무제한)
    val order: Int = 0,             // 정렬 순서
    val isDefault: Boolean = false, // 기본 카테고리 (삭제 불가)
    val isActive: Boolean = true,   // 활성화 여부
    val householdId: String = ""    // 가구 ID
)

/**
 * Firebase Firestore를 통한 카테고리 데이터 관리
 */
class CategoryRepository(
    private val firestore: FirebaseFirestore = FirebaseFirestore.getInstance(),
    private val gateway: AuthenticatedCallableGateway = FirebaseAuthenticatedCallableGateway(),
    private val source: Source = Source.SERVER
) {
    private suspend fun openCategories(householdId: String, path: String, ciphertext: String): List<*> {
        val queryId = "android:${UUID.randomUUID()}"
        val item = mapOf("path" to path, "fields" to mapOf("categories" to ciphertext))
        val response = gateway.call("executeHouseholdQuery", mapOf(
            "contractVersion" to "household-query.v1",
            "queryId" to queryId,
            "householdId" to householdId,
            "query" to "privacy.open-fields.v1",
            "payload" to mapOf("items" to listOf(item))
        ))
        require(response["contractVersion"] == "household-query-response.v1" && response["queryId"] == queryId)
        val result = response["result"] as? Map<*, *>
        require(result != null && result["kind"] == "succeeded")
        val value = result["value"] as? Map<*, *>
        val opened = (value?.get("items") as? List<*>)?.singleOrNull() as? Map<*, *>
        return opened?.get("categories") as? List<*> ?: error("CATEGORY_CATALOG_INVALID")
    }

    private suspend fun readCategories(
        snapshot: DocumentSnapshot,
        householdId: String,
        isCurrentSession: () -> Boolean
    ): List<CategoryData> {
        if (!snapshot.exists()) return emptyList()
        require(snapshot.getLong("schemaVersion") == 1L && snapshot.getString("householdId") == householdId) {
            "CATEGORY_CATALOG_INVALID"
        }
        val entries = if (snapshot.contains("privateFieldsV1")) {
            val ciphertext = snapshot.getString("privateFieldsV1.categories")
            require(!snapshot.contains("categories") && !ciphertext.isNullOrBlank())
            check(isCurrentSession())
            openCategories(householdId, snapshot.reference.path, ciphertext)
        } else {
            snapshot.get("categories") as? List<*> ?: error("CATEGORY_CATALOG_INVALID")
        }
        val defaultCategoryId = snapshot.getString("defaultCategoryId")
        val categories = entries.map { entry ->
            val fields = entry as? Map<*, *> ?: error("CATEGORY_CATALOG_INVALID")
            val key = fields["categoryId"] as? String ?: error("CATEGORY_CATALOG_INVALID")
            val state = fields["state"] as? String ?: error("CATEGORY_CATALOG_INVALID")
            require(key.isNotBlank() && state in listOf("active", "archive-pending", "archived"))
            CategoryData(
                id = key, key = key,
                label = fields["name"] as? String ?: error("CATEGORY_CATALOG_INVALID"),
                color = fields["color"] as? String ?: error("CATEGORY_CATALOG_INVALID"),
                budget = (fields["budgetInWon"] as? Number)?.toLong(),
                order = (fields["sortOrder"] as? Number)?.toInt() ?: error("CATEGORY_CATALOG_INVALID"),
                isDefault = key == defaultCategoryId,
                isActive = state == "active", householdId = householdId,
            )
        }
        require(categories.map { it.key }.distinct().size == categories.size) { "CATEGORY_CATALOG_INVALID" }
        return categories.filter { it.isActive }.sortedWith(compareBy({ it.order }, { it.key }))
    }

    companion object {
        private const val TAG = "CategoryRepository"

        // 기본 카테고리 (Firebase에 없을 때 폴백용)
        val DEFAULT_CATEGORIES = listOf(
            CategoryData(key = "living", label = "생활비", color = "#4ADE80", order = 0, isDefault = true),
            CategoryData(key = "childcare", label = "육아비", color = "#F472B6", order = 1, isDefault = true),
            CategoryData(key = "fixed", label = "고정비", color = "#60A5FA", order = 2, isDefault = true),
            CategoryData(key = "food", label = "식비", color = "#FBBF24", order = 3, isDefault = true),
            CategoryData(key = "etc", label = "기타", color = "#9CA3AF", order = 4, isDefault = true)
        )
    }

    /**
     * 모든 활성 카테고리 조회 (일회성, householdId 필터링)
     */
    suspend fun getActiveCategories(householdId: String, isCurrentSession: () -> Boolean = { true }): List<CategoryData> {
        if (householdId.isEmpty()) {
            Log.w(TAG, "CATEGORY_SCOPE_MISSING")
            return DEFAULT_CATEGORIES
        }

        var fallback = DEFAULT_CATEGORIES
        return try {
            val house = firestore.collection("households").document(householdId)
            val snapshot = house.collection("categoryCatalog").document("current").get(source).await()
            if (snapshot.contains("privateFieldsV1")) {
                fallback = emptyList()
            } else {
                // 이관 중이거나 암호문이 누락된 가구에서 이전 평문을 대신 사용하지 않습니다.
                val policy = house.get(source).await()
                if (!policy.exists() || policy.contains("encryptionVersion") || policy.contains("encryptedHouseholdKey")) {
                    return emptyList()
                }
            }
            val categories = readCategories(snapshot, householdId, isCurrentSession)

            if (categories.isEmpty()) {
                Log.w(TAG, "CATEGORY_RESULT_EMPTY")
                fallback
            } else {
                categories
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (e: Exception) {
            Log.e(TAG, "CATEGORY_READ_FAILED")
            fallback
        }
    }

}

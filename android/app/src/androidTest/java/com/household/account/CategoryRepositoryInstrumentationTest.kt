package com.household.account

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreSettings
import com.google.firebase.firestore.Source
import com.household.account.data.CategoryRepository
import com.household.account.server.AuthenticatedCallableGateway
import java.util.UUID
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CategoryRepositoryInstrumentationTest {
    @Test
    fun actualSdkCatalogPreservesCaseSensitiveIdsAndDefaultSelection() = runBlocking {
        withIsolatedRepository { repository, firestore ->
            firestore.document("households/house-categories").set(mapOf("lifecycleState" to "active"))
            val reference = firestore.collection("households").document("house-categories")
                .collection("categoryCatalog").document("current")
            val entries = listOf(
                mapOf("categoryId" to "category-abcd_123", "name" to "다른 카테고리",
                    "color" to "#123456", "sortOrder" to 2, "state" to "active"),
                mapOf("categoryId" to "category-aBcD_123", "name" to "간식/디저트/커피",
                    "color" to "#654321", "sortOrder" to 1, "state" to "active"),
                mapOf("categoryId" to "archived", "name" to "보관 카테고리",
                    "color" to "#000000", "sortOrder" to 0, "state" to "archived")
            )
            reference.set(mapOf("schemaVersion" to 1, "householdId" to "house-categories",
                "categories" to entries, "catalogVersion" to 1,
                "defaultCategoryId" to "category-aBcD_123"))
            val source = reference.get().await()
            assertEquals(3, (source.get("categories") as List<*>).size)
            assertTrue(source.metadata.isFromCache)

            val categories = repository.getActiveCategories("house-categories")
            assertEquals(listOf("category-aBcD_123", "category-abcd_123"), categories.map { it.key })
            assertEquals(listOf(true, false), categories.map { it.isDefault })
            assertEquals(listOf("간식/디저트/커피", "다른 카테고리"), categories.map { it.label })
            assertTrue(categories.all { it.id == it.key && it.householdId == "house-categories" })
        }
    }

    @Test
    fun protectedCatalogUsesTheCurrentMemberQueryAndDoesNotCacheOpenedFields() = runBlocking {
        withIsolatedRepository { _, firestore ->
            val ref = firestore.document("households/alpha/categoryCatalog/current")
            val doc = mapOf("schemaVersion" to 1, "householdId" to "alpha", "defaultCategoryId" to "Food-A",
                "privateFieldsV1" to mapOf("categories" to "ciphertext"))
            ref.set(doc)
            val entries = listOf(
                mapOf("categoryId" to "retired", "state" to "archived", "name" to "이전",
                    "color" to "#AAAAAA", "sortOrder" to 0),
                mapOf("categoryId" to "Food-A", "state" to "active", "name" to "식비/장보기",
                    "color" to "#123456", "budgetInWon" to 100000, "sortOrder" to 1)
            )
            var calls = 0
            var mismatch = false
            val gateway = object : AuthenticatedCallableGateway {
                override suspend fun call(functionName: String, payload: Map<String, Any?>): Map<String, Any?> {
                    calls++
                    assertEquals("executeHouseholdQuery", functionName)
                    assertEquals("household-query.v1", payload["contractVersion"])
                    assertEquals("alpha", payload["householdId"])
                    assertEquals("privacy.open-fields.v1", payload["query"])
                    assertEquals(mapOf("items" to listOf(mapOf("path" to ref.path,
                        "fields" to mapOf("categories" to "ciphertext")))), payload["payload"])
                    val value = mapOf("items" to listOf(mapOf("categories" to entries)))
                    return mapOf("contractVersion" to "household-query-response.v1",
                        "queryId" to if (mismatch) "different" else payload["queryId"],
                        "result" to mapOf("kind" to "succeeded", "value" to value))
                }
            }
            val repository = CategoryRepository(firestore, gateway, Source.CACHE)
            assertTrue(repository.getActiveCategories("alpha") { false }.isEmpty())
            assertEquals(0, calls)
            val food = repository.getActiveCategories("alpha").single()
            assertEquals("Food-A", food.key)
            assertEquals("식비/장보기", food.label)
            assertEquals("#123456", food.color)
            assertEquals(100000L, food.budget)
            assertTrue(food.isDefault)
            assertTrue(!ref.get().await().contains("categories"))

            mismatch = true
            assertTrue(repository.getActiveCategories("alpha").isEmpty())
            ref.set(doc + ("categories" to entries))
            assertTrue(repository.getActiveCategories("alpha").isEmpty())
            firestore.document("households/alpha").set(mapOf("encryptionVersion" to 1))
            ref.set(doc.minus("privateFieldsV1") + ("categories" to entries))
            assertTrue(repository.getActiveCategories("alpha").isEmpty())
            assertEquals(2, calls)
        }
    }

    // CAT-004 / T-CAT-005: Legacy QuickEdit의 실제 adapter만 별도 SDK 인스턴스로 실행합니다.
    // production singleton과 외부 Firebase는 변경하거나 호출하지 않습니다.
    private suspend fun withIsolatedRepository(
        test: suspend (CategoryRepository, FirebaseFirestore) -> Unit
    ) {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val app = FirebaseApp.initializeApp(
            context,
            FirebaseOptions.Builder()
                .setApplicationId("1:1234567890:android:category-fallback")
                .setProjectId("demo-category-fallback")
                .setApiKey("local-test-key")
                .build(),
            "category-fallback-${UUID.randomUUID()}"
        )
        FirebaseAuth.getInstance(app).useEmulator("127.0.0.1", 1)
        val firestore = FirebaseFirestore.getInstance(app)
        firestore.firestoreSettings = FirebaseFirestoreSettings.Builder()
            .setHost("127.0.0.1:1")
            .setSslEnabled(false)
            .setPersistenceEnabled(false)
            .build()
        firestore.disableNetwork().await()
        val repository = CategoryRepository(firestore, source = Source.CACHE)
        try {
            test(repository, firestore)
        } finally {
            firestore.terminate().await()
            // Firestore 종료는 Auth의 이미 실행 중인 TokenRefresher까지 기다리지 않습니다.
            // 여기서 app.delete()하면 뒤의 Activity 검사 도중 SDK가 삭제된 앱에 접근합니다.
            // 각 fixture는 고유 이름·demo 프로젝트·로컬 endpoint로 격리하며, FirebaseApp은
            // instrumentation 프로세스가 끝날 때 함께 회수합니다. 연결 종료 오류는 숨기지 않습니다.
        }
    }

    @Test
    fun emptySdkCatalogUsesExactlyFiveDisplayOnlyFallbackCategories() = runBlocking {
        withIsolatedRepository { repository, firestore ->
            firestore.document("households/house-empty").set(mapOf("lifecycleState" to "active"))
            val reference = firestore.collection("households").document("house-empty")
                .collection("categoryCatalog").document("current")
            // Fixture is cached locally; no network or production data is used.
            reference.set(mapOf("schemaVersion" to 1, "householdId" to "house-empty",
                "categories" to emptyList<Map<String, Any>>(), "catalogVersion" to 0,
                "defaultCategoryId" to null))
            val source = reference.get().await()
            assertTrue((source.get("categories") as List<*>).isEmpty())
            assertTrue(source.metadata.isFromCache)

            val categories = repository.getActiveCategories("house-empty")
            assertEquals(listOf("living", "childcare", "fixed", "food", "etc"), categories.map { it.key })
            assertTrue(categories.all { it.id.isEmpty() && it.householdId.isEmpty() && it.isDefault })
        }
    }

    @Test
    fun actualSdkReadFailureUsesTheSameDisplayOnlyFallbackWithoutWriting() = runBlocking {
        withIsolatedRepository { repository, firestore ->
            val query = firestore.collection("households").document("house-failure")
                .collection("categoryCatalog").document("current")
            firestore.terminate().await()
            assertNotNull(runCatching { query.get().await() }.exceptionOrNull())

            assertEquals(CategoryRepository.DEFAULT_CATEGORIES, repository.getActiveCategories("house-failure"))
            assertEquals(5, repository.getActiveCategories("").size)
        }
    }
}

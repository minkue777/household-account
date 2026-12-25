package com.household.account

import android.app.ActivityManager
import android.content.ComponentName
import android.content.Context
import android.Manifest
import android.content.pm.PackageManager
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.graphics.drawable.BitmapDrawable
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.Settings
import android.util.Base64
import android.util.AttributeSet
import android.view.Gravity
import android.view.InputDevice
import android.view.LayoutInflater
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceError
import android.webkit.WebResourceResponse
import android.webkit.RenderProcessGoneDetail
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.res.use
import androidx.core.view.children
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleCallback
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import com.google.firebase.FirebaseApp
import com.google.firebase.auth.FirebaseAuth
import com.household.account.e2e.FirebaseEmulatorE2E
import com.household.account.e2e.FirebaseEmulatorTestRunner
import com.household.account.service.CardNotificationListenerService
import com.household.account.paymentcapture.AndroidCaptureDelivery
import com.household.account.quickedit.QuickEditCommandDelivery
import com.household.account.quickedit.QuickEditUpdateFeedbackBridge
import com.household.account.webhost.AndroidHostBridge
import com.household.account.webhost.TrustedWebOrigin
import com.household.account.webhost.NotificationListenerAccess
import com.household.account.util.HouseholdPreferences
import com.household.account.session.NativeMembershipResolver
import com.household.account.session.NativeMembershipResolution
import com.household.account.session.AndroidSessionMirrorStore
import java.io.FileInputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import androidx.lifecycle.Lifecycle
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.json.JSONTokener
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.ViewMatchers.isDisplayingAtLeast
import androidx.test.espresso.matcher.ViewMatchers.withId
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MainActivityInstrumentationTest {
    private lateinit var context: Context
    private lateinit var notificationListener: ComponentName

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        notificationListener = ComponentName(context, CardNotificationListenerService::class.java)
        context.getSharedPreferences("android_permission_prompts", Context.MODE_PRIVATE)
            .edit()
            .putBoolean("postNotificationsRequested", true)
            .commit()
        revokeMandatoryPermissions()
        waitUntil("필수 권한 해제") {
            !Settings.canDrawOverlays(context) && !isNotificationListenerEnabled()
        }
    }

    @After
    fun tearDown() {
        revokeMandatoryPermissions()
        context.getSharedPreferences("android_permission_prompts", Context.MODE_PRIVATE)
            .edit()
            .clear()
            .commit()
    }

    @Test
    fun missingMandatoryPermissionsShowSetupWithoutStartingTheWebPage() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.awaitWebView()
            scenario.onActivity { activity ->
                val permissionLayout =
                    activity.findViewById<LinearLayout>(R.id.permissionLayout)
                val webView = activity.findViewById<WebView>(R.id.webView)
                val notificationPermission =
                    activity.findViewById<Button>(R.id.btnRequestPermission)
                val overlayPermission =
                    activity.findViewById<Button>(R.id.btnRequestOverlayPermission)

                assertEquals(View.VISIBLE, permissionLayout.visibility)
                assertEquals(View.GONE, webView.visibility)
                assertEquals(listOf(permissionLayout),
                    activity.findViewById<ViewGroup>(R.id.container).children.filter { it.isShown }.toList())
                assertEquals(View.VISIBLE, notificationPermission.visibility)
                assertEquals(View.VISIBLE, overlayPermission.visibility)
                assertTrue(notificationPermission.isEnabled)
                assertTrue(overlayPermission.isEnabled)
                assertEquals(null, webView.url)
                assertTrue(webView.settings.javaScriptEnabled)
                assertTrue(webView.settings.domStorageEnabled)
                assertFalse(webView.settings.allowFileAccess)
                assertFalse(webView.settings.allowContentAccess)
                assertEquals(
                    WebSettings.MIXED_CONTENT_NEVER_ALLOW,
                    webView.settings.mixedContentMode
                )
                assertFalse(webView.settings.javaScriptCanOpenWindowsAutomatically)
                assertFalse(webView.settings.supportMultipleWindows())
            }
        }
    }

    @Test
    fun grantedMandatoryPermissionsStartTheTrustedWebPage() {
        grantMandatoryPermissions()
        waitUntil("필수 권한 허용") {
            Settings.canDrawOverlays(context) && isNotificationListenerEnabled()
        }

        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.awaitWebView()
            scenario.onActivity { activity ->
                assertEquals(View.VISIBLE, activity.findViewById<WebView>(R.id.webView).visibility)
                assertEquals(
                    View.GONE,
                    activity.findViewById<LinearLayout>(R.id.permissionLayout).visibility
                )
            }

            waitUntil("신뢰된 가계부 URL 로드") {
                var loadedUrl: String? = null
                var originalUrl: String? = null
                scenario.onActivity { activity ->
                    val webView = activity.findViewById<WebView>(R.id.webView)
                    loadedUrl = webView.url
                    originalUrl = webView.originalUrl
                }
                loadedUrl == TrustedWebOrigin.APP_URL ||
                    originalUrl == TrustedWebOrigin.APP_URL
            }
        }
    }

    @Test
    fun firstWindowDrawDoesNotWaitForWebViewCreation() = runBlocking {
        // 런처는 onCreate 전의 설치된 테마를 읽습니다. ActivityScenario만으로는 이 구간을 관찰할 수 없습니다.
        val launchInfo = context.packageManager.getActivityInfo(ComponentName(context, MainActivity::class.java), 0)
        val launchTheme = context.resources.newTheme().apply { applyStyle(launchInfo.themeResource, true) }
        launchTheme.obtainStyledAttributes(intArrayOf(
            android.R.attr.windowDisablePreview, android.R.attr.windowIsTranslucent
        )).use { attributes ->
            assertTrue("시작 미리보기 생략", attributes.getBoolean(0, false))
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                assertTrue("홈 아이콘 실행에서도 별도 시작 창 생략", attributes.getBoolean(1, false))
            }
        }
        HouseholdPreferences.clearHouseholdKey(context)
        grantMandatoryPermissions()
        assertFirstWindowDraw("모두의 가계부")
        try {
            HouseholdPreferences.replaceAuthenticatedSession(context, "startup-home", "member", "가구원", "별빛달빛네")
            assertFirstWindowDraw("별빛달빛네")
        } finally {
            HouseholdPreferences.clearHouseholdKey(context)
        }
    }

    private fun assertFirstWindowDraw(expectedTitle: String) {
        var firstDraw: Boolean? = null
        val monitor = ActivityLifecycleMonitorRegistry.getInstance()
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val callback = ActivityLifecycleCallback { activity, stage ->
            if (activity is MainActivity && stage == Stage.CREATED) {
                val root = activity.findViewById<ViewGroup>(R.id.container)
                root.viewTreeObserver.addOnDrawListener {
                    if (firstDraw == null) {
                        val startup = root.findViewById<ViewGroup>(R.id.startupImage)
                        val content = startup.findViewById<ViewGroup>(R.id.startupContent)
                        val image = root.findViewById<ImageView>(R.id.startupArtwork)
                        val title = root.findViewById<TextView>(R.id.startupHouseholdName)
                        val subtitle = root.findViewById<TextView>(R.id.startupSubtitle)
                        firstDraw = root.findViewById<WebView>(R.id.webView) == null &&
                            root.children.filter { it.isShown }.map { it.id }.toList() == listOf(R.id.startupImage) &&
                            startup.width == root.width && startup.height == root.height &&
                            startup.background is BitmapDrawable &&
                            image.isShown && image.width > 0 && image.height > 0 && image.drawable != null &&
                            title.isShown && title.text.toString() == expectedTitle &&
                            subtitle.isShown && subtitle.text.toString() == "가계부 · 자산관리" &&
                            startup.children.singleOrNull() == content &&
                            content.children.toList() == listOf(image, title, subtitle) &&
                            activity.window.decorView.background != null
                    }
                }
            }
        }
        instrumentation.runOnMainSync { monitor.addLifecycleCallback(callback) }
        try {
            val document = LocalWebViewDocument(TrustedWebOrigin.APP_URL, "<!doctype html><body>홈</body>")
            withObservedWebViewLifecycle(document) { scenario ->
                scenario.onActivity {
                    assertEquals("웹 생성 전 첫 프레임에 산타 그림과 $expectedTitle 표시", true, firstDraw)
                    it.obtainStyledAttributes(intArrayOf(android.R.attr.windowIsTranslucent, android.R.attr.windowIsFloating))
                        .use { attributes ->
                            assertFalse("첫 프레임부터 앱 창은 불투명", attributes.getBoolean(0, true))
                            assertFalse("일반 전체 화면 창 유지", attributes.getBoolean(1, false))
                        }
                }
            }
        } finally {
            instrumentation.runOnMainSync { monitor.removeLifecycleCallback(callback) }
        }
    }

    @Test
    fun webStartupIsVisibleWhileItsFirstImageLoadsAndAfterRotation() {
        runBlocking { HouseholdPreferences.clearHouseholdKey(context) }
        grantMandatoryPermissions()
        val requested = CountDownLatch(1)
        val responseReady = CountDownLatch(1)
        // 시작 메시지를 보내지 않는 구형 문서도 이미지 응답 전에 그대로 보여야 합니다.
        val document = LocalWebViewDocument(
            TrustedWebOrigin.APP_URL,
            """<!doctype html><html>$navigationHead<body>
                <h1>모두의 가계부</h1><p>가계부 · 자산관리</p>
                <img width="120" src="/native-test/startup.svg">
            </body></html>""".trimIndent(),
            subresourceResponse = { request ->
                if (request.url.path == "/native-test/startup.svg") {
                    requested.countDown()
                    check(responseReady.await(15, TimeUnit.SECONDS))
                    val image = """<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60">
                        <rect width="120" height="60" fill="#061944"/></svg>"""
                    WebResourceResponse("image/svg+xml", "UTF-8", image.byteInputStream())
                } else null
            }
        )
        fun assertStartupWindow(activity: MainActivity) {
            assertOnlyWebViewShown(activity)
            val view = activity.findViewById<LifecycleObservedWebView>(R.id.webView)
            assertEquals("웹 문서가 준비될 때까지 창 배경 유지", Color.TRANSPARENT, view.appliedBackgroundColor)
            // 시스템 창과 앱 창이 같은 밤하늘 단색 및 산타 그림을 사용합니다.
            val navy = Color.rgb(6, 25, 68)
            val background = requireNotNull(activity.window.decorView.background.constantState)
                .newDrawable(activity.resources).mutate()
            val preview = Bitmap.createBitmap(view.width / 4, view.height / 4, Bitmap.Config.ARGB_8888)
            val expected = Bitmap.createBitmap(preview.width, preview.height, Bitmap.Config.ARGB_8888)
            try {
                background.setBounds(0, 0, view.width, view.height)
                background.draw(Canvas(preview).apply { scale(.25f, .25f) })
                expected.eraseColor(navy)
                assertFalse("산타 그림이 비어 있지 않음", preview.sameAs(expected))
                val size = (288 * activity.resources.displayMetrics.density + .5f).toInt()
                val bounds = Rect()
                Gravity.apply(Gravity.CENTER, size, size, background.bounds, bounds)
                val icon = requireNotNull(activity.getDrawable(R.drawable.startup_icon))
                icon.bounds = bounds
                icon.draw(Canvas(expected).apply { scale(.25f, .25f) })
                assertTrue("흰색 런처 배경 없이 동일한 산타 그림을 표시", preview.sameAs(expected))
            } finally {
                expected.recycle()
                preview.recycle()
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                activity.obtainStyledAttributes(intArrayOf(
                    android.R.attr.windowSplashScreenBackground,
                    android.R.attr.windowSplashScreenAnimatedIcon
                )).use { attributes ->
                    assertEquals("시스템과 앱 창의 배경 일치", navy, attributes.getColor(0, Color.TRANSPARENT))
                    assertEquals("시스템에 산타 그림 사용", R.drawable.startup_icon, attributes.getResourceId(1, 0))
                }
            }
            val visibleBounds = Rect()
            assertTrue(view.getGlobalVisibleRect(visibleBounds))
            assertEquals("시스템 UI 또는 부모에 의해 잘리지 않음", view.height, visibleBounds.height())
            assertEquals(view.width, visibleBounds.width())
        }
        try {
            withObservedWebViewLifecycle(document) { scenario ->
                assertTrue("실제 WebView 시작 이미지 요청", requested.await(5, TimeUnit.SECONDS))
                fun checkPendingImage() {
                    waitUntil("이미지 로드 전에 웹 제목과 부제 표시") {
                        evaluateWebView(scenario, """
                            !document.hidden && document.images.length === 1 &&
                            document.querySelector('h1')?.innerText === '모두의 가계부' &&
                            document.querySelector('p')?.innerText === '가계부 · 자산관리'
                        """.trimIndent()) == "true"
                    }
                    awaitUncoveredWebView(scenario)
                    assertEquals("false", evaluateWebView(scenario, "document.images[0].complete"))
                    scenario.onActivity { assertStartupWindow(it) }
                }
                checkPendingImage()
                scenario.onActivity { it.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE }
                waitUntil("가로 화면 WebView 준비") {
                    var landscape = false
                    scenario.onActivity { activity ->
                        val view = activity.findViewById<WebView>(R.id.webView)
                        landscape = view.width > view.height && view.height > 0
                    }
                    landscape
                }
                checkPendingImage()
                responseReady.countDown()
                waitUntil("같은 WebView에서 지연된 이미지 표시") {
                    evaluateWebView(scenario,
                        "document.images[0].complete && document.images[0].naturalWidth === 120 && document.images[0].naturalHeight === 60",
                        afterPage = document.url) == "true"
                }
                waitUntil("웹 문서 표시 후에는 불투명 배경으로 복귀") {
                    var opaque = false
                    scenario.onActivity { activity ->
                        val view = activity.findViewById<LifecycleObservedWebView>(R.id.webView)
                        assertEquals("로드 완료만으로 앱 창 배경을 지우지 않음", Color.TRANSPARENT, view.firstLoadedBackground)
                        opaque = view.appliedBackgroundColor == Color.WHITE
                    }
                    opaque
                }
                // 회전 직후 테스트용 EmptyActivity가 닫혀 앱이 먼저 복귀하는 경합을 피합니다.
                val task = context.getSystemService(ActivityManager::class.java).appTasks.single {
                    it.taskInfo.baseActivity == ComponentName(context, MainActivity::class.java)
                }
                // ActivityScenario.state는 STOPPED → RESTARTED → STARTED 사이의 RESTARTED를 표현하지 못합니다.
                val monitor = ActivityLifecycleMonitorRegistry.getInstance()
                val instrumentation = InstrumentationRegistry.getInstrumentation()
                lateinit var rotated: MainActivity
                scenario.onActivity {
                    rotated = it
                    assertTrue("가로 화면을 배경으로 이동", it.moveTaskToBack(true))
                }
                fun currentStage(): Stage {
                    lateinit var stage: Stage
                    instrumentation.runOnMainSync { stage = monitor.getLifecycleStageOf(rotated) }
                    return stage
                }
                waitUntil("회전한 앱이 실제로 정지") { currentStage() == Stage.STOPPED }
                task.moveToFront()
                waitUntil("같은 앱 작업이 전경으로 복귀") { currentStage() == Stage.RESUMED }
                waitUntil("복귀한 화면의 시작 문서 준비") {
                    evaluateWebView(scenario, "!document.hidden", afterPage = document.url) == "true"
                }
                scenario.onActivity { assertOnlyWebViewShown(it) }
                assertEquals("모두의 가계부", evaluateWebViewText(scenario, "document.querySelector('h1').innerText"))
            }
        } finally {
            responseReady.countDown()
        }
    }

    private fun membershipResponse(id: String, name: String?) = mapOf(
        "kind" to "membership-found",
        "membership" to mapOf("householdId" to id, "memberId" to "member", "displayName" to "가구원"),
    ) + if (name == null) emptyMap() else mapOf("household" to mapOf("id" to id, "name" to name))

    @Test
    fun signedOutMembershipResponseCannotRestoreTheStartupTitle() = runBlocking {
        assertNull(FirebaseAuth.getInstance().currentUser)
        HouseholdPreferences.clearHouseholdKey(context)
        val response = membershipResponse("startup-house", "별빛달빛네")
        assertEquals(
            NativeMembershipResolution.Failed("SESSION_SCOPE_MISMATCH", false),
            NativeMembershipResolver.acceptAuthoritative(context, response)
        )
        assertNull(AndroidSessionMirrorStore(context).load().snapshot)
    }

    @Test
    @FirebaseEmulatorE2E
    fun nativeMembershipChangesNeverOverlayTheWebStartupTitle() = runBlocking {
        val fixture = JSONObject(String(Base64.decode(checkNotNull(
            InstrumentationRegistry.getArguments().getString("fixtureBase64")), Base64.DEFAULT), Charsets.UTF_8))
        check(fixture.getString("projectId") == FirebaseEmulatorTestRunner.PROJECT_ID)
        check(FirebaseApp.getInstance().options.projectId == FirebaseEmulatorTestRunner.PROJECT_ID)
        val auth = FirebaseAuth.getInstance()
        grantMandatoryPermissions()
        suspend fun resolve(id: String, name: String?) {
            val result = NativeMembershipResolver.acceptAuthoritative(context, membershipResponse(id, name))
            assertTrue("가구 정보 반영 실패: $result", result is NativeMembershipResolution.Ready)
            assertEquals(name?.trim()?.takeIf { it.isNotEmpty() }, AndroidSessionMirrorStore(context).load().snapshot?.householdName)
        }
        val document = LocalWebViewDocument(TrustedWebOrigin.APP_URL, """<!doctype html><html><body>
            <h1>웹 가구명</h1><script>
            HouseholdNativeBridge.onmessage = event => { window.reply = JSON.parse(event.data).requestId };
            </script></body></html>""".trimIndent())
        try {
            withTimeout(30_000) {
                auth.signInWithEmailAndPassword(fixture.getString("email"), fixture.getString("password")).await()
            }
            resolve("startup-house", "별빛달빛네")
            withObservedWebViewLifecycle(document) { scenario ->
                waitUntil("웹에서 지정한 최초 제목 표시") {
                    evaluateWebView(scenario, "document.querySelector('h1')?.innerText", afterPage = document.url) ==
                        JSONObject.quote("웹 가구명")
                }
                fun assertWebTitle(id: String) {
                    evaluateWebView(scenario, """
                        HouseholdNativeBridge.postMessage(JSON.stringify({contractVersion:'android-bridge.v1',
                            requestId:'$id',operation:'app.get-version',payload:{}}));
                    """.trimIndent())
                    waitUntil("실제 bridge 응답 수신 $id") { evaluateWebViewText(scenario, "window.reply") == id }
                    scenario.onActivity { assertOnlyWebViewShown(it) }
                    assertEquals("웹 가구명", evaluateWebViewText(scenario, "document.querySelector('h1').innerText"))
                }
                awaitUncoveredWebView(scenario)
                assertWebTitle("initial")
                runBlocking { resolve("startup-house", "새로운집") }
                assertWebTitle("rename")
                runBlocking { resolve("other-house", "푸른하늘네") }
                assertWebTitle("switch")
                runBlocking { resolve("other-house", null) }
                assertWebTitle("missing")
                assertNull("표시용 앱 이름을 가구명으로 저장하지 않음", AndroidSessionMirrorStore(context).load().snapshot?.householdName)
                runBlocking { resolve("other-house", "  ") }
                assertWebTitle("blank")
                runBlocking { resolve("other-house", "푸른하늘네") }
                runBlocking { HouseholdPreferences.clearHouseholdKey(context) }
                assertWebTitle("cleared")
                assertNull(AndroidSessionMirrorStore(context).load().snapshot)
            }
        } finally {
            auth.signOut()
            HouseholdPreferences.clearHouseholdKey(context)
        }
    }

    @Test
    fun permissionGrantShowsStoredNameUntilTheFirstWebContentIsReady() = runBlocking {
        HouseholdPreferences.replaceAuthenticatedSession(context, "startup-home", "member", "가구원", "별빛달빛네")
        val document = LocalWebViewDocument(TrustedWebOrigin.APP_URL, """<!doctype html><html><head>
            <meta name="household-native-startup" content="content-ready-v1">
            <script>
              window.initialElapsed = window.__HOUSEHOLD_STARTUP_ELAPSED_MS__;
              window.replies = {};
              HouseholdNativeBridge.onmessage = event => {
                const reply = JSON.parse(event.data); window.replies[reply.requestId] = reply.result;
              };
              window.ready = (id, payload = {}) => HouseholdNativeBridge.postMessage(JSON.stringify({
                contractVersion:'android-bridge.v1', requestId:id, operation:'startup.content-ready', payload
              }));
            </script></head><body><div data-startup-screen data-startup-handoff="elapsed-v1" data-startup-mode="brand">시작 중</div></body></html>
            """.trimIndent())
        try {
            withObservedWebViewLifecycle(document) { scenario ->
                scenario.onActivity { activity ->
                    assertFalse(activity.findViewById<View>(R.id.startupImage).isShown)
                    assertTrue(activity.findViewById<View>(R.id.permissionLayout).isShown)
                }
                showWebAfterPermissionGrant(scenario)
                fun assertStartupVisible() = scenario.onActivity { activity ->
                    val root = activity.findViewById<ViewGroup>(R.id.container)
                    val startup = activity.findViewById<View>(R.id.startupImage)
                    assertEquals("첫 문서 위에 네이티브 시작 그림 한 장만 표시",
                        listOf(R.id.webView, R.id.startupImage), root.children.filter { it.isShown }.map { it.id }.toList())
                    assertEquals("본문 준비 전에는 그림이 완전히 불투명", 1f, startup.alpha, 0f)
                    assertTrue("준비 전 터치는 시작 그림이 받음", startup.isClickable)
                    assertEquals("가려진 웹 화면의 중복 읽기 방지", View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS,
                        activity.findViewById<WebView>(R.id.webView).importantForAccessibility)
                    assertTrue(startup.findViewById<ImageView>(R.id.startupArtwork).drawable != null)
                    assertEquals("별빛달빛네", startup.findViewById<TextView>(R.id.startupHouseholdName).text.toString())
                }
                waitUntil("최초 신뢰 문서에서만 네이티브 표시 경과 시간 제공") {
                    evaluateWebView(scenario, """
                        Number.isFinite(window.initialElapsed) && window.initialElapsed >= 0 &&
                        typeof window.__HOUSEHOLD_NATIVE_STARTUP__ === 'undefined' &&
                        !!document.querySelector('[data-startup-screen]')
                    """.trimIndent(), afterPage = document.url) == "true"
                }
                assertStartupVisible()
                evaluateWebView(scenario, "ready('bad', {unexpected:true})")
                waitUntil("잘못된 준비 메시지 거절") {
                    evaluateWebViewText(scenario, "window.replies.bad?.error?.code") == "INVALID_PAYLOAD"
                }
                assertStartupVisible()
                evaluateWebView(scenario, """
                    document.querySelector('[data-startup-screen]').remove();
                    document.body.innerHTML = '<main>준비된 홈</main>';
                    ready('content');
                """.trimIndent())
                waitUntil("실제 본문 준비 메시지 수락") {
                    evaluateWebViewText(scenario, "window.replies.content?.kind") == "succeeded"
                }
                awaitUncoveredWebView(scenario)
                assertEquals("준비된 홈", evaluateWebViewText(scenario, "document.querySelector('main').innerText"))
                scenario.onActivity { activity ->
                    assertEquals("본문이 보이면 웹 접근성 복원", View.IMPORTANT_FOR_ACCESSIBILITY_AUTO,
                        activity.findViewById<WebView>(R.id.webView).importantForAccessibility)
                    val startup = activity.findViewById<View>(R.id.startupImage)
                    assertFalse("시작 그림이 터치를 계속 가로채지 않음", startup.isClickable)
                    assertNull(startup.background)
                    assertNull(startup.findViewById<ImageView>(R.id.startupArtwork).drawable)
                }
                evaluateWebView(scenario, "ready('repeat')")
                waitUntil("화면을 인계한 뒤 중복 메시지 무시") {
                    evaluateWebViewText(scenario, "window.replies.repeat?.error?.code") == "UNKNOWN_OPERATION"
                }
                scenario.onActivity { it.findViewById<WebView>(R.id.webView).reload() }
                waitUntil("같은 WebView의 두 번째 문서는 네이티브 시작 표시를 반복하지 않음") {
                    evaluateWebView(scenario, """
                        document.readyState === 'complete' && !!document.querySelector('[data-startup-screen]') &&
                        typeof window.initialElapsed === 'undefined' && !!window.replies
                    """.trimIndent()) == "true"
                }
                scenario.onActivity { assertOnlyWebViewShown(it) }
            }
        } finally {
            HouseholdPreferences.clearHouseholdKey(context)
        }
    }

    @Test
    fun legacyStartupMetadataCannotBlockOrRepeatTheWebScreenAfterRecreation() {
        grantMandatoryPermissions()
        val document = LocalWebViewDocument(TrustedWebOrigin.APP_URL, """<!doctype html><html><head>
            <meta name="household-native-startup" content="content-ready-v1">
            <script>window.supportAtDocumentStart = typeof window.__HOUSEHOLD_NATIVE_STARTUP__;</script>
            </head><body><main id="content">홈 조회 대기</main><script>
            window.replies = {};
            HouseholdNativeBridge.onmessage = event => {
              const reply = JSON.parse(event.data); window.replies[reply.requestId] = reply.result;
            };
            window.sendReady = (id, payload = {}) => HouseholdNativeBridge.postMessage(JSON.stringify({
              contractVersion:'android-bridge.v1', requestId:id, operation:'startup.content-ready', payload
            }));
            </script></body></html>""".trimIndent())
        withObservedWebViewLifecycle(document) { scenario ->
            fun waitForLoadedDocument() {
                waitUntil("구버전 metadata가 있는 문서도 웹 로딩 화면을 즉시 표시") {
                    evaluateWebView(scenario, """
                        document.readyState === 'complete' && window.supportAtDocumentStart === 'undefined' &&
                        !document.hidden && document.getElementById('content').innerText === '홈 조회 대기'
                    """.trimIndent(), afterPage = document.url) == "true"
                }
                awaitUncoveredWebView(scenario)
            }
            fun assertObsoleteSignalIgnored(id: String, expected: String, payload: String = "{}") {
                evaluateWebView(scenario, "sendReady('$id', $payload)")
                waitUntil("이전 화면 준비 신호는 미지원 명령으로 처리") {
                    evaluateWebViewText(scenario, "window.replies.$id?.error?.code") == "UNKNOWN_OPERATION"
                }
                assertEquals(expected, evaluateWebViewText(scenario, "document.getElementById('content').innerText"))
                scenario.onActivity { assertOnlyWebViewShown(it) }
            }
            waitForLoadedDocument()
            assertObsoleteSignalIgnored("invalid", "홈 조회 대기", "{unexpected:true}")
            lateinit var previous: LifecycleObservedWebView
            scenario.onActivity { previous = it.findViewById(R.id.webView) }
            evaluateWebView(scenario, "document.getElementById('content').textContent = '준비된 홈'")
            assertObsoleteSignalIgnored("previous", "준비된 홈")
            scenario.recreate()
            waitForLoadedDocument()
            assertEquals("true", evaluateWebView(scenario, "typeof window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ === 'undefined'"))
            scenario.onActivity { activity ->
                assertNotSame(previous, activity.findViewById<WebView>(R.id.webView))
                assertEquals(1, previous.destroyCalls)
                assertTrue(previous.wasDetachedAtDestroy)
            }
            assertEquals("true", evaluateWebView(scenario, "Object.keys(window.replies).length === 0"))
            evaluateWebView(scenario, "document.getElementById('content').textContent = '준비된 홈'")
            assertEquals("준비된 홈", evaluateWebViewText(scenario, "document.getElementById('content').innerText"))
            assertObsoleteSignalIgnored("current", "준비된 홈")
            assertObsoleteSignalIgnored("repeat", "준비된 홈")
        }
    }

    @Test
    fun webStartupDoesNotCoverTheRealMainDocumentHttpError() {
        grantMandatoryPermissions()
        val document = LocalWebViewDocument(
            TrustedWebOrigin.APP_URL,
            "<!doctype html><html><head><meta name='household-native-startup' content='content-ready-v1'></head><body>서버 연결 오류</body></html>",
            statusCode = 503
        )
        withObservedWebViewLifecycle(document) { scenario ->
            waitUntil("실제 HTTP 오류 문서 표시") {
                evaluateWebView(scenario, "!document.hidden && document.body.innerText === '서버 연결 오류'",
                    afterPage = document.url) == "true"
            }
            awaitUncoveredWebView(scenario)
        }
    }

    private fun awaitUncoveredWebView(scenario: ActivityScenario<MainActivity>) {
        waitUntil("첫 웹 화면이 네이티브 시작 그림을 대체함") {
            var uncovered = false
            scenario.onActivity { activity ->
                uncovered = !activity.findViewById<View>(R.id.startupImage).isShown
            }
            uncovered
        }
        scenario.onActivity { assertOnlyWebViewShown(it) }
    }

    private fun assertOnlyWebViewShown(activity: MainActivity) {
        val view = activity.findViewById<WebView>(R.id.webView)
        assertTrue(view.isShown)
        assertEquals(View.GONE, activity.findViewById<View>(R.id.permissionLayout).visibility)
        assertEquals("네이티브 레이어 없이 웹 화면 하나만 표시", listOf(view),
            activity.findViewById<ViewGroup>(R.id.container).children.filter { it.isShown }.toList())
    }

    @Test
    fun deniedPushPermissionDoesNotBlockWebAndIsNotRequestedAgainAfterRecreation() {
        assumeTrue(Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
        executeShellCommand("pm revoke ${context.packageName} ${Manifest.permission.POST_NOTIFICATIONS}")
        executeShellCommand("pm set-permission-flags ${context.packageName} ${Manifest.permission.POST_NOTIFICATIONS} user-set")
        grantMandatoryPermissions()
        waitUntil("필수 권한 허용") {
            Settings.canDrawOverlays(context) && isNotificationListenerEnabled()
        }

        val document = LocalWebViewDocument(TrustedWebOrigin.APP_URL, """<!doctype html><html><body>
            <p id="permission-ready">알림 권한 없이 웹 사용</p><script>
                window.bridgeVersion = null;
                HouseholdNativeBridge.onmessage = function(event) {
                  window.bridgeVersion = JSON.parse(event.data).result.value.version;
                };
                HouseholdNativeBridge.postMessage(JSON.stringify({contractVersion:'android-bridge.v1',
                  requestId:'permission-check',operation:'app.get-version',payload:{}}));
            </script></body></html>""".trimIndent())
        // 재생성된 WebView까지 같은 문서를 제공하고 실제 문서·bridge 준비를 확인합니다.
        withObservedWebViewLifecycle(localDocument = document) { scenario ->
            fun waitForDocument() {
                waitUntil("알림 권한 거부 상태의 실제 문서와 bridge 준비") {
                    evaluateWebViewText(scenario, """document.readyState === 'complete' &&
                        document.getElementById('permission-ready') && window.bridgeVersion
                    """.trimIndent()) == BuildConfig.VERSION_NAME
                }
            }
            waitForDocument()
            lateinit var original: LifecycleObservedWebView
            scenario.onActivity { original = it.findViewById(R.id.webView) }
            assertEquals(PackageManager.PERMISSION_DENIED,
                context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS))
            assertTrue(context.getSharedPreferences("android_permission_prompts", Context.MODE_PRIVATE)
                .getBoolean("postNotificationsRequested", false))

            scenario.recreate()
            waitForDocument()
            scenario.onActivity { activity ->
                assertNotSame(original, activity.findViewById<WebView>(R.id.webView))
                assertEquals(1, original.destroyCalls)
                assertTrue(original.wasDetachedAtDestroy)
                assertEquals(View.VISIBLE, activity.findViewById<WebView>(R.id.webView).visibility)
                assertEquals(View.GONE, activity.findViewById<LinearLayout>(R.id.permissionLayout).visibility)
                activity.findViewById<Button>(R.id.btnCheckPermission).performClick()
            }
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            assertEquals(PackageManager.PERMISSION_DENIED,
                context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS))
            assertTrue(context.getSharedPreferences("android_permission_prompts", Context.MODE_PRIVATE)
                .getBoolean("postNotificationsRequested", false))
            assertTrue(Settings.canDrawOverlays(context))
            assertTrue(isNotificationListenerEnabled())
        }
    }

    @Test
    fun captureRetryChecksTheSessionOutsideTheMainThread() {
        val checked = CountDownLatch(1)
        val ranOnMainThread = AtomicBoolean(true)
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                AndroidCaptureDelivery.scheduleRetry(activity.applicationContext) {
                    ranOnMainThread.set(android.os.Looper.myLooper() == android.os.Looper.getMainLooper())
                    checked.countDown()
                    false // No worker or remote capture is needed for this thread-boundary check.
                }
            }
            assertTrue(checked.await(5, TimeUnit.SECONDS))
            assertFalse(ranOnMainThread.get())
        }
    }

    @Test
    fun finishingActivityDetachesAndDestroysItsWebViewOnce() {
        withObservedWebViewLifecycle { scenario ->
            loadLifecycleDocument(scenario)
            lateinit var original: LifecycleObservedWebView
            scenario.onActivity { activity ->
                original = activity.findViewById(R.id.webView)
                assertEquals(0, original.destroyCalls)
                assertTrue(original.parent != null)
                activity.finish()
            }
            waitUntil("Activity 종료 후 WebView 해제") {
                scenario.state == Lifecycle.State.DESTROYED
            }
            InstrumentationRegistry.getInstrumentation().runOnMainSync {
                assertNull(original.parent)
                assertEquals(1, original.destroyCalls)
                assertTrue(original.wasDetachedAtDestroy)
            }
        }
    }

    @Test
    fun backgroundPreservesTheDocumentAndRecreationReleasesOnlyTheOldWebView() {
        withObservedWebViewLifecycle { scenario ->
            loadLifecycleDocument(scenario)
            lateinit var original: LifecycleObservedWebView
            grantMandatoryPermissions()
            scenario.onActivity { activity ->
                original = activity.findViewById(R.id.webView)
                activity.findViewById<Button>(R.id.btnCheckPermission).performClick()
            }
            evaluateWebView(scenario, "window.unsavedDraft = 'keep-before-background'")

            scenario.moveToState(Lifecycle.State.CREATED)
            scenario.moveToState(Lifecycle.State.RESUMED)
            scenario.onActivity { activity ->
                assertSame(original, activity.findViewById(R.id.webView))
                assertEquals(0, original.destroyCalls)
                assertTrue(original.parent != null)
            }
            assertEquals("keep-before-background", evaluateWebViewText(scenario, "window.unsavedDraft"))
            assertEquals("1", evaluateWebView(scenario, "window.resumeEvents"))

            scenario.recreate()
            scenario.onActivity { activity ->
                val replacement = activity.findViewById<LifecycleObservedWebView>(R.id.webView)
                assertNotSame(original, replacement)
                assertNull(original.parent)
                assertEquals(1, original.destroyCalls)
                assertTrue(original.wasDetachedAtDestroy)
                assertEquals(0, replacement.destroyCalls)
                assertEquals(View.VISIBLE, replacement.visibility)
            }
            // Exercise the new real renderer and production bridge, independently of remote hosting.
            loadLifecycleDocument(scenario)
            assertEquals("undefined", evaluateWebViewText(scenario, "typeof window.unsavedDraft"))
        }
    }

    @Test
    fun quickEditFeedbackChangesReachRealWebViewAfterResumeAndRecreationWithoutTransactionData() {
        val url = "${TrustedWebOrigin.APP_ORIGIN}/native-test/quick-edit-events"
        val html = """<!doctype html><html><body>QuickEdit changes<script>
            window.quickEditEvents = [];
            window.addEventListener('${QuickEditUpdateFeedbackBridge.CHANGED_EVENT}', function(event) {
              window.quickEditEvents.push({type:event.type, detail:event.detail || null,
                hasTransaction:('transaction' in event || 'patch' in event || 'commandId' in event)});
            });
            window.bridgeVersion = null;
            HouseholdNativeBridge.onmessage = function(event) {
              window.bridgeVersion = JSON.parse(event.data).result.value.version;
            };
            HouseholdNativeBridge.postMessage(JSON.stringify({contractVersion:'android-bridge.v1',
              requestId:'quick-edit-event-version',operation:'app.get-version',payload:{}}));
        </script></body></html>""".trimIndent()
        withObservedWebViewLifecycle(LocalWebViewDocument(url, html)) { scenario ->
            fun documentState() = evaluateWebView(scenario, """JSON.stringify({
                url:location.href, readyState:document.readyState,
                bridge:typeof HouseholdNativeBridge, version:window.bridgeVersion,
                eventObserverReady:Array.isArray(window.quickEditEvents)
            })""".trimIndent())
            fun waitForDocument() {
                try {
                    waitUntil("QuickEdit 변경 관측용 실제 문서 준비") {
                        evaluateWebViewText(scenario, """document.readyState === 'complete' &&
                            location.href === ${JSONObject.quote(url)} &&
                            Array.isArray(window.quickEditEvents) && window.bridgeVersion
                        """.trimIndent()) == BuildConfig.VERSION_NAME
                    }
                } catch (failure: AssertionError) {
                    throw AssertionError("QuickEdit 변경 관측 문서 상태: ${documentState()}", failure)
                }
                InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            }
            fun eventCount(): Int {
                val count = evaluateWebView(scenario, "Array.isArray(window.quickEditEvents) ? window.quickEditEvents.length : null")
                return count?.toIntOrNull()
                    ?: throw AssertionError("QuickEdit 이벤트 개수 관측 실패: $count, 문서: ${documentState()}")
            }
            fun changeNativeState() {
                // 실제 outbox revision 경로를 사용합니다. 서버 명령이나 Web 이벤트를 직접 만들지 않습니다.
                runBlocking { QuickEditCommandDelivery.purgeForSessionTransition(context) }
            }
            fun awaitChangeAfter(previous: Int) = waitUntil("Native 상태 변경의 WebView 이벤트 도착") {
                eventCount() > previous
            }
            fun assertDataFreeEvents() {
                assertEquals("true", evaluateWebView(scenario,
                    "window.quickEditEvents.every(e => e.type === '${QuickEditUpdateFeedbackBridge.CHANGED_EVENT}' && e.detail === null && !e.hasTransaction)"))
            }

            scenario.onActivity { activity ->
                // 이 fixture의 최초 탐색만 시작합니다. 이후 재생성은 앱의 복원 경로를 사용합니다.
                activity.findViewById<WebView>(R.id.webView).loadUrl(url)
            }
            waitForDocument()
            grantMandatoryPermissions()
            scenario.onActivity { it.findViewById<Button>(R.id.btnCheckPermission).performClick() }
            val beforeChange = eventCount()
            changeNativeState()
            awaitChangeAfter(beforeChange)
            assertDataFreeEvents()

            val beforeBackground = eventCount()
            scenario.moveToState(Lifecycle.State.CREATED)
            changeNativeState()
            scenario.moveToState(Lifecycle.State.RESUMED)
            awaitChangeAfter(beforeBackground)
            assertDataFreeEvents()

            lateinit var original: WebView
            scenario.onActivity { original = it.findViewById(R.id.webView) }
            scenario.recreate()
            scenario.onActivity { assertNotSame(original, it.findViewById<WebView>(R.id.webView)) }
            // onCreate의 restoreState와 테스트의 추가 loadUrl이 경쟁하지 않도록,
            // 앱이 복원한 실제 문서의 URL·bridge·이벤트 관측 준비를 확인합니다.
            waitForDocument()
            val beforeRecreatedChange = eventCount()
            changeNativeState()
            awaitChangeAfter(beforeRecreatedChange)
            assertDataFreeEvents()
        }
    }

    @Test
    fun realWebViewQuickEditFeedbackOperationsRejectForeignIdentityAndStayOriginBound() {
        withObservedWebViewLifecycle { scenario ->
            loadLifecycleDocument(scenario)
            evaluateWebView(scenario, """
                window.feedbackResponses = {};
                HouseholdNativeBridge.onmessage = function(event) {
                  const response = JSON.parse(event.data);
                  window.feedbackResponses[response.requestId] = response;
                };
                ['get','ack'].forEach(function(kind) {
                  HouseholdNativeBridge.postMessage(JSON.stringify({contractVersion:'android-bridge.v1',
                    requestId:'feedback-'+kind, operation:'quick-edit.'+kind+'-update-feedback',
                    payload:{principalUid:'foreign-native-test-principal',householdId:'foreign-native-test-house',
                      memberId:'foreign-native-test-member',nativeSessionGeneration:1,commandIds:['foreign-command']}}));
                });
            """.trimIndent())
            waitUntil("실제 bridge의 QuickEdit get/ack 인증 범위 거절") {
                evaluateWebView(scenario, "['feedback-get','feedback-ack'].every(id => window.feedbackResponses[id] && window.feedbackResponses[id].result.kind === 'rejected' && window.feedbackResponses[id].result.error.code === 'SESSION_SCOPE_MISMATCH')") == "true"
            }
            scenario.onActivity { activity ->
                activity.findViewById<WebView>(R.id.webView).loadDataWithBaseURL(
                    "https://untrusted-native-test.invalid/", "<html><body>untrusted</body></html>",
                    "text/html", "UTF-8", null
                )
            }
            waitUntil("다른 origin에는 QuickEdit bridge도 노출하지 않음") {
                evaluateWebView(scenario, "location.origin") == "\"https://untrusted-native-test.invalid\"" &&
                    evaluateWebView(scenario, "typeof HouseholdNativeBridge") == "\"undefined\""
            }
        }
    }

    @Test
    fun foregroundRendererCrashKeepsActivityAndRestoresTrustedPageAndCookie() {
        assumeRendererTerminationSupported()
        grantMandatoryPermissions()
        waitUntil("필수 권한 허용") {
            Settings.canDrawOverlays(context) && isNotificationListenerEnabled()
        }
        val recoveryUrl = "${TrustedWebOrigin.APP_ORIGIN}/native-test/renderer-recovery"
        val cookieName = "native_renderer_recovery_test"
        setRecoveryCookie("$cookieName=preserved; Path=/; SameSite=Lax")
        try {
            withObservedWebViewLifecycle { scenario ->
                loadLifecycleDocument(scenario, recoveryUrl)
                lateinit var originalActivity: MainActivity
                lateinit var original: LifecycleObservedWebView
                scenario.onActivity { activity ->
                    originalActivity = activity
                    original = activity.findViewById(R.id.webView)
                }

                InstrumentationRegistry.getInstrumentation().runOnMainSync {
                    original.loadUrl("chrome://crash")
                }
                waitUntil("전경 renderer 종료 후 새 WebView 복구", 10_000) {
                    var restored = false
                    scenario.onActivity { activity ->
                        assertSame(originalActivity, activity)
                        assertFalse(activity.isFinishing)
                        val replacement = activity.findViewById<WebView>(R.id.webView)
                        restored = replacement != null && replacement !== original &&
                            (replacement.url == recoveryUrl || replacement.originalUrl == recoveryUrl)
                    }
                    restored
                }
                scenario.onActivity { activity ->
                    assertNull(original.parent)
                    assertEquals(1, original.destroyCalls)
                    assertTrue(original.wasDetachedAtDestroy)
                    assertEquals(View.VISIBLE, activity.findViewById<WebView>(R.id.webView).visibility)
                }
                // A local document exercises the new real renderer/production bridge without
                // depending on the remote site's response to the restored navigation request.
                loadLifecycleDocument(scenario, recoveryUrl)
                assertEquals(BuildConfig.VERSION_NAME, evaluateWebViewText(scenario, "window.bridgeVersion"))
                assertTrue(evaluateWebViewText(scenario, "document.cookie")?.contains("$cookieName=preserved") == true)
            }
        } finally {
            setRecoveryCookie("$cookieName=; Max-Age=0; Path=/; SameSite=Lax")
        }
    }

    @Test
    fun backgroundRendererTerminationDefersReplacementUntilTheSameActivityResumes() {
        assumeRendererTerminationSupported()
        grantMandatoryPermissions()
        waitUntil("필수 권한 허용") {
            Settings.canDrawOverlays(context) && isNotificationListenerEnabled()
        }
        withObservedWebViewLifecycle { scenario ->
            loadLifecycleDocument(scenario)
            lateinit var originalActivity: MainActivity
            lateinit var original: LifecycleObservedWebView
            scenario.onActivity { activity ->
                originalActivity = activity
                original = activity.findViewById(R.id.webView)
            }
            scenario.moveToState(Lifecycle.State.CREATED)

            terminateRenderer(original)
            waitUntil("배경 renderer 종료 후 손상된 WebView 해제", 10_000) {
                var released = false
                InstrumentationRegistry.getInstrumentation().runOnMainSync {
                    released = original.destroyCalls == 1
                }
                released
            }
            InstrumentationRegistry.getInstrumentation().runOnMainSync {
                assertFalse(originalActivity.isFinishing)
                assertFalse(originalActivity.isDestroyed)
                assertNull(original.parent)
                assertNull(originalActivity.findViewById<WebView>(R.id.webView))
            }
            assertEquals(Lifecycle.State.CREATED, scenario.state)

            scenario.moveToState(Lifecycle.State.RESUMED)
            waitUntil("전경 복귀 시 WebView 복구", 10_000) {
                var restored = false
                scenario.onActivity { activity ->
                    assertSame(originalActivity, activity)
                    val replacement = activity.findViewById<WebView>(R.id.webView)
                    restored = replacement != null && replacement !== original && replacement.visibility == View.VISIBLE
                }
                restored
            }
            loadLifecycleDocument(scenario)
            assertEquals("true", evaluateWebView(scenario, "typeof window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ === 'undefined'"))
            scenario.onActivity { assertOnlyWebViewShown(it) }
            assertEquals(BuildConfig.VERSION_NAME, evaluateWebViewText(scenario, "window.bridgeVersion"))
        }
    }

    @Test
    fun repeatedRendererTerminationAutomaticallyRestoresTheSameActivityWithoutUserAction() {
        assumeRendererTerminationSupported()
        grantMandatoryPermissions()
        waitUntil("필수 권한 허용") {
            Settings.canDrawOverlays(context) && isNotificationListenerEnabled()
        }
        withObservedWebViewLifecycle { scenario ->
            loadLifecycleDocument(scenario)
            lateinit var originalActivity: MainActivity
            lateinit var original: WebView
            scenario.onActivity { activity ->
                originalActivity = activity
                original = activity.findViewById(R.id.webView)
            }
            terminateRenderer(original)
            lateinit var recovered: WebView
            waitUntil("첫 renderer 종료의 자동 복구", 10_000) {
                var restored = false
                scenario.onActivity { activity ->
                    val replacement = activity.findViewById<WebView>(R.id.webView)
                    if (replacement != null && replacement !== original) {
                        recovered = replacement
                        restored = true
                    }
                }
                restored
            }
            loadLifecycleDocument(scenario)

            terminateRenderer(recovered)
            // Recovery must continue without any click, Activity recreation, or resume action.
            waitUntil("연속 renderer 종료 후 사용자 조작 없이 자동 복구", 10_000) {
                var restored = false
                scenario.onActivity { activity ->
                    assertSame(originalActivity, activity)
                    assertFalse(activity.isFinishing)
                    val replacement = activity.findViewById<WebView>(R.id.webView)
                    restored = replacement != null && replacement !== recovered &&
                        replacement !== original && replacement.visibility == View.VISIBLE
                }
                restored
            }
            scenario.onActivity { assertNull(recovered.parent) }
            loadLifecycleDocument(scenario)
            assertEquals(BuildConfig.VERSION_NAME, evaluateWebViewText(scenario, "window.bridgeVersion"))
        }
    }

    private fun assumeRendererTerminationSupported() {
        assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.GET_WEB_VIEW_RENDERER))
        assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.WEB_VIEW_RENDERER_TERMINATE))
    }

    /** Trigger the actual renderer process exit; never call the production callback ourselves. */
    private fun terminateRenderer(webView: WebView) {
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            val renderer = WebViewCompat.getWebViewRenderProcess(webView)
            assertTrue("Loaded WebView must have a separate renderer", renderer != null)
            assertTrue("Actual WebView renderer termination must be accepted", renderer!!.terminate())
        }
    }

    private fun setRecoveryCookie(cookie: String) {
        val finished = CountDownLatch(1)
        val accepted = AtomicBoolean(false)
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            CookieManager.getInstance().setCookie("${TrustedWebOrigin.APP_ORIGIN}/", cookie) {
                accepted.set(it)
                finished.countDown()
            }
        }
        assertTrue("Test cookie write timed out", finished.await(3, TimeUnit.SECONDS))
        assertTrue("Test cookie write must succeed", accepted.get())
        CookieManager.getInstance().flush()
    }

    private fun loadLifecycleDocument(
        scenario: ActivityScenario<MainActivity>,
        url: String = "${TrustedWebOrigin.APP_ORIGIN}/native-test/lifecycle"
    ) {
        scenario.onActivity { activity ->
            activity.findViewById<WebView>(R.id.webView).loadDataWithBaseURL(
                url,
                """<!doctype html><html><body>Lifecycle document<script>
                    window.resumeEvents = 0;
                    window.addEventListener('household-account:android-resume', function() { window.resumeEvents++; });
                    window.bridgeVersion = null;
                    HouseholdNativeBridge.onmessage = function(event) {
                      window.bridgeVersion = JSON.parse(event.data).result.value.version;
                    };
                    HouseholdNativeBridge.postMessage(JSON.stringify({contractVersion:'android-bridge.v1',
                      requestId:'lifecycle-version',operation:'app.get-version',payload:{}}));
                </script></body></html>""".trimIndent(),
                "text/html", "UTF-8", url
            )
        }
        waitUntil("실제 WebView 문서와 Native bridge 준비") {
            evaluateWebViewText(scenario, "document.readyState === 'complete' && window.bridgeVersion") == BuildConfig.VERSION_NAME
        }
    }

    private fun withObservedWebViewLifecycle(
        localDocument: LocalWebViewDocument? = null,
        block: (ActivityScenario<MainActivity>) -> Unit
    ) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val monitor = ActivityLifecycleMonitorRegistry.getInstance()
        val callback = ActivityLifecycleCallback { activity, stage ->
            if (activity is MainActivity && stage == Stage.PRE_ON_CREATE) {
                activity.layoutInflater.factory2 = object : LayoutInflater.Factory2 {
                    override fun onCreateView(parent: View?, name: String, context: Context, attrs: AttributeSet): View? =
                        if (name == "WebView" || name == WebView::class.java.name) {
                            LifecycleObservedWebView(context, attrs, localDocument)
                        } else {
                            activity.delegate.createView(parent, name, context, attrs)
                        }

                    override fun onCreateView(name: String, context: Context, attrs: AttributeSet): View? =
                        onCreateView(null, name, context, attrs)
                }
            }
        }
        instrumentation.runOnMainSync { monitor.addLifecycleCallback(callback) }
        try {
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                scenario.awaitWebView()
                block(scenario)
            }
        } finally {
            instrumentation.runOnMainSync { monitor.removeLifecycleCallback(callback) }
        }
    }

    private data class LocalWebViewDocument(
        val url: String,
        val html: String,
        val statusCode: Int = 200,
        val subresourceResponse: (WebResourceRequest) -> WebResourceResponse? = { null }
    )

    /** Observe the real WebView teardown; never replace its renderer or destruction behavior. */
    private class LifecycleObservedWebView(
        context: Context,
        attrs: AttributeSet,
        private val localDocument: LocalWebViewDocument?
    ) : WebView(context, attrs) {
        var destroyCalls = 0
            private set
        var wasDetachedAtDestroy = false
            private set
        var lastFinishedUrl: String? = null
            private set
        var appliedBackgroundColor: Int? = null
            private set
        var firstLoadedBackground: Int? = null
            private set

        override fun setBackgroundColor(color: Int) {
            super.setBackgroundColor(color)
            appliedBackgroundColor = color
        }

        override fun setWebViewClient(client: WebViewClient) {
            val document = localDocument
            if (document == null) {
                super.setWebViewClient(client)
                return
            }
            // Installed as production configures every WebView, before restoreState/loadUrl.
            // Preserve all callbacks implemented by MainActivity; replace network responses only.
            super.setWebViewClient(object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean =
                    client.shouldOverrideUrlLoading(view, request)

                override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) =
                    client.doUpdateVisitedHistory(view, url, isReload)

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean =
                    client.onRenderProcessGone(view, detail)

                override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) =
                    client.onPageStarted(view, url, favicon)

                override fun onPageCommitVisible(view: WebView, url: String?) =
                    client.onPageCommitVisible(view, url)

                override fun onPageFinished(view: WebView, url: String?) {
                    client.onPageFinished(view, url)
                    if (url == document.url && firstLoadedBackground == null) firstLoadedBackground = appliedBackgroundColor
                    lastFinishedUrl = url
                }

                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) =
                    client.onReceivedError(view, request, error)

                override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) =
                    client.onReceivedHttpError(view, request, response)

                override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse =
                    if (request?.isForMainFrame == true && request.url.toString().substringBefore('#') == document.url) {
                        WebResourceResponse("text/html", "UTF-8", document.statusCode,
                            if (document.statusCode == 200) "OK" else "Service Unavailable",
                            emptyMap(), document.html.byteInputStream())
                    } else {
                        // Never let an unexpected navigation or subresource contact the live site.
                        request?.let(document.subresourceResponse)
                            ?: WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", emptyMap(), "".byteInputStream())
                    }
            })
        }

        override fun destroy() {
            wasDetachedAtDestroy = parent == null
            super.destroy()
            destroyCalls++
        }
    }

    private fun showWebAfterPermissionGrant(scenario: ActivityScenario<MainActivity>) {
        // 권한을 확인하는 실제 버튼을 거쳐 첫 문서를 로드합니다.
        grantMandatoryPermissions()
        scenario.onActivity { activity ->
            activity.findViewById<Button>(R.id.btnCheckPermission).performClick()
        }
    }

    // Match the mobile page's viewport and tap policy so WebView need not wait for a double tap.
    private val navigationHead = """<head>
        <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
        <style>#navigation { position:fixed; inset:0; width:100%; height:100%; touch-action:manipulation }</style>
    </head>"""

    private fun tapWebNavigation(scenario: ActivityScenario<MainActivity>, destination: String) {
        awaitUncoveredWebView(scenario)
        lateinit var tappedView: WebView
        waitUntil("WebView 중앙에 이동 버튼 표시") {
            var visible = false
            scenario.onActivity { activity ->
                val view = activity.findViewById<WebView>(R.id.webView)
                tappedView = view
                visible = view.isShown && view.hasWindowFocus()
                if (visible) assertOnlyWebViewShown(activity)
            }
            visible && evaluateWebView(scenario, """
                document.readyState === 'complete' && !document.hidden &&
                document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.id === 'navigation'
            """.trimIndent()) == "true"
        }
        onView(withId(R.id.webView)).check(matches(isDisplayingAtLeast(90)))
        val center = IntArray(2)
        scenario.onActivity {
            assertSame(tappedView, it.findViewById<WebView>(R.id.webView))
            assertTrue(tappedView.hasWindowFocus())
            tappedView.getLocationOnScreen(center)
            center[0] += tappedView.width / 2
            center[1] += tappedView.height / 2
        }
        // Espresso가 DOWN 처리 후 대기하는 동안 에뮬레이터가 밀리면 탭이 길게 누르기로 바뀝니다.
        // 한 프레임 간격의 두 입력을 실제 안드로이드 터치 경로로 보내고 UP에서만 완료를 기다립니다.
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        val up = SystemClock.uptimeMillis()
        val down = up - 16L
        fun inject(action: Int, time: Long) {
            val event = MotionEvent.obtain(down, time, action, center[0].toFloat(), center[1].toFloat(), 0)
            try {
                event.source = InputDevice.SOURCE_TOUCHSCREEN
                assertTrue("WebView 터치 전달", automation.injectInputEvent(event, action == MotionEvent.ACTION_UP))
            } finally {
                event.recycle()
            }
        }
        inject(MotionEvent.ACTION_DOWN, down)
        inject(MotionEvent.ACTION_UP, up)
        waitUntil("실제 터치로 WebView history 생성") {
            scenario.onActivity { activity ->
                assertSame("탭 후 경로 확인 전에 WebView가 교체됨", tappedView, activity.findViewById<WebView>(R.id.webView))
            }
            evaluateWebViewText(scenario, "window.trustedTap === true && location.href") == destination
        }
    }

    @Test
    fun realWebViewBridgeIsOriginBoundAndHistoryBackKeepsTheActivityOpen() {
        val untrustedUrl = "https://untrusted-native-test.invalid/"
        val document = LocalWebViewDocument(TrustedWebOrigin.APP_URL, """<!doctype html><html>$navigationHead<body>
            <input id="draft">
            <button id="navigation"
              onclick="window.trustedTap = event.isTrusted; history.pushState({}, '', '/native-test/second')">다음 화면</button><script>
                window.bridgeResult = null;
                HouseholdNativeBridge.onmessage = function(event) { window.bridgeResult = JSON.parse(event.data); };
                HouseholdNativeBridge.postMessage(JSON.stringify({contractVersion:'android-bridge.v1',
                  requestId:'real-webview',operation:'app.get-version',payload:{}}));
            </script></body></html>""".trimIndent()) { request ->
            if (request.isForMainFrame && request.url.toString() == untrustedUrl) {
                WebResourceResponse("text/html", "UTF-8", "<html><body>untrusted</body></html>".byteInputStream())
            } else null
        }
        withObservedWebViewLifecycle(document) { scenario ->
            showWebAfterPermissionGrant(scenario)
            waitUntil("실제 WebView에서 Native bridge 응답") {
                evaluateWebView(scenario, "window.bridgeResult && window.bridgeResult.result.value.version",
                    afterPage = document.url) ==
                    JSONObject.quote(BuildConfig.VERSION_NAME)
            }
            evaluateWebView(scenario, "document.getElementById('draft').value = 'keep-draft'")
            tapWebNavigation(scenario, "${TrustedWebOrigin.APP_ORIGIN}/native-test/second")
            waitUntil("사용자 입력으로 생성된 WebView history 반영") {
                var canGoBack = false
                scenario.onActivity { activity -> canGoBack = activity.findViewById<WebView>(R.id.webView).canGoBack() }
                canGoBack
            }
            scenario.onActivity { activity ->
                assertTrue(activity.findViewById<WebView>(R.id.webView).canGoBack())
                @Suppress("DEPRECATION")
                activity.onBackPressed()
                assertFalse(activity.isFinishing)
            }
            waitUntil("Activity 뒤로가기가 Web history로 이동") {
                evaluateWebViewText(scenario, "location.href") == document.url
            }
            assertEquals("\"keep-draft\"", evaluateWebView(scenario, "document.getElementById('draft').value"))

            scenario.onActivity { activity ->
                activity.findViewById<WebView>(R.id.webView).loadUrl(untrustedUrl)
            }
            waitUntil("허용하지 않은 origin에는 Native bridge가 노출되지 않음") {
                evaluateWebView(scenario, "location.origin", afterPage = untrustedUrl) == "\"https://untrusted-native-test.invalid\"" &&
                    evaluateWebViewText(scenario, "document.body.textContent") == "untrusted" &&
                    evaluateWebView(scenario, "typeof HouseholdNativeBridge") == "\"undefined\""
            }
        }
    }

    @Test
    fun permissionRechecksAndActivityRecreationRetainTheCurrentTrustedNavigation() {
        val initialUrl = TrustedWebOrigin.APP_URL
        val secondUrl = "$initialUrl#second"
        val document = LocalWebViewDocument(initialUrl, """<!doctype html><html>$navigationHead<body>
            <button id="navigation"
              onclick="window.trustedTap = event.isTrusted; history.pushState({}, '', '#second')">다음 화면</button><script>
                window.bridgeVersion = null;
                HouseholdNativeBridge.onmessage = function(event) {
                  window.bridgeVersion = JSON.parse(event.data).result.value.version;
                };
                HouseholdNativeBridge.postMessage(JSON.stringify({contractVersion:'android-bridge.v1',
                  requestId:'navigation-restore',operation:'app.get-version',payload:{}}));
            </script></body></html>""".trimIndent())
        withObservedWebViewLifecycle(localDocument = document) { scenario ->
            lateinit var original: LifecycleObservedWebView
            fun waitForDocument(url: String) {
                waitUntil("로컬 문서·bridge·URL 복원 완료") {
                    evaluateWebViewText(scenario, """document.readyState === 'complete' &&
                        document.getElementById('navigation') &&
                        window.bridgeVersion === ${JSONObject.quote(BuildConfig.VERSION_NAME)} && location.href
                    """.trimIndent()) == url
                }
            }
            scenario.onActivity { activity -> original = activity.findViewById(R.id.webView) }
            showWebAfterPermissionGrant(scenario)
            waitForDocument(initialUrl)
            tapWebNavigation(scenario, secondUrl)
            waitUntil("Native WebView URL 반영") {
                var currentUrl: String? = null
                scenario.onActivity { activity -> currentUrl = activity.findViewById<WebView>(R.id.webView).url }
                currentUrl == secondUrl
            }
            scenario.onActivity { activity ->
                repeat(3) { activity.findViewById<Button>(R.id.btnCheckPermission).performClick() }
                assertEquals(secondUrl, activity.findViewById<WebView>(R.id.webView).url)
            }
            scenario.recreate()
            waitForDocument(secondUrl)
            scenario.onActivity { activity ->
                val replacement = activity.findViewById<WebView>(R.id.webView)
                assertNotSame(original, replacement)
                assertEquals(1, original.destroyCalls)
                assertTrue(original.wasDetachedAtDestroy)
                assertEquals(secondUrl, replacement.url)
                assertTrue(replacement.canGoBack())
                assertEquals(View.GONE, activity.findViewById<LinearLayout>(R.id.permissionLayout).visibility)
                @Suppress("DEPRECATION")
                activity.onBackPressed()
                assertFalse(activity.isFinishing)
            }
            waitForDocument(initialUrl)
        }
    }

    @Test
    fun permissionGuideBackUsesTheActivityDefaultInsteadOfHiddenWebHistory() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                assertEquals(View.VISIBLE, activity.findViewById<LinearLayout>(R.id.permissionLayout).visibility)
                @Suppress("DEPRECATION")
                activity.onBackPressed()
            }
            waitUntil("권한 안내에서 Activity 기본 뒤로가기") { scenario.state == Lifecycle.State.DESTROYED }
        }
    }

    private fun evaluateWebView(
        scenario: ActivityScenario<MainActivity>,
        expression: String,
        afterPage: String? = null
    ): String? {
        val result = AtomicReference<String?>()
        val finished = CountDownLatch(1)
        scenario.onActivity { activity ->
            val view = activity.findViewById<WebView>(R.id.webView)
            // 첫 문서 로드 중 Activity가 교체될 수 있어 같은 인스턴스의 완료와 조회를 한 번에 처리합니다.
            if (afterPage != null && (view as LifecycleObservedWebView).lastFinishedUrl != afterPage) {
                finished.countDown()
                return@onActivity
            }
            view.evaluateJavascript(expression) {
                result.set(it)
                finished.countDown()
            }
        }
        assertTrue("WebView JavaScript evaluation timed out", finished.await(3, TimeUnit.SECONDS))
        return result.get()
    }

    private fun evaluateWebViewText(scenario: ActivityScenario<MainActivity>, expression: String): String? =
        evaluateWebView(scenario, expression)?.let { JSONTokener(it).nextValue() as? String }

    @Test
    fun actualBridgeCodecReturnsPackageVersionAndRejectsInvalidWireRequests() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                val bridge = AndroidHostBridge(activity, consumeAppLaunchDurationMillis = { null })
                fun call(raw: String) = runBlocking { JSONObject(bridge.handle(raw)) }
                val versionRequest = JSONObject()
                    .put("contractVersion", "android-bridge.v1")
                    .put("requestId", "native-wire-version")
                    .put("operation", "app.get-version")
                    .put("payload", JSONObject())
                val response = call(versionRequest.toString())
                assertEquals("android-bridge-response.v1", response.getString("contractVersion"))
                assertEquals("native-wire-version", response.getString("requestId"))
                assertEquals("succeeded", response.getJSONObject("result").getString("kind"))
                assertEquals(BuildConfig.VERSION_NAME,
                    response.getJSONObject("result").getJSONObject("value").getString("version"))

                val malformed = call("{not-json")
                assertEquals("INVALID_JSON", malformed.getJSONObject("result")
                    .getJSONObject("error").getString("code"))
                val unsupported = call(versionRequest.put("contractVersion", "bridge.v1").toString())
                assertEquals("INVALID_CONTRACT", unsupported.getJSONObject("result")
                    .getJSONObject("error").getString("code"))
                val unknown = call(versionRequest.put("contractVersion", "android-bridge.v1")
                    .put("operation", "unknown-operation").toString())
                assertEquals("UNKNOWN_OPERATION", unknown.getJSONObject("result")
                    .getJSONObject("error").getString("code"))
            }
        }
    }

    @Test
    fun bridgeOverlayPreferencePersistsForExactActorAndRejectsAnotherHousehold() = runBlocking {
        HouseholdPreferences.replaceAuthenticatedSession(context, "bridge-house", "member-a", "가구원")
        try {
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                scenario.onActivity { activity ->
                    val bridge = AndroidHostBridge(activity, consumeAppLaunchDurationMillis = { null })
                    fun call(operation: String, household: String, member: String, enabled: Boolean? = null): JSONObject {
                        val payload = JSONObject().put("householdId", household).put("memberId", member)
                        enabled?.let { payload.put("enabled", it) }
                        val request = JSONObject().put("contractVersion", "android-bridge.v1")
                            .put("requestId", "overlay-wire").put("operation", operation).put("payload", payload)
                        return runBlocking { JSONObject(bridge.handle(request.toString())).getJSONObject("result") }
                    }
                    val saved = call("quick-edit.set-overlay-enabled", "bridge-house", "member-a", false)
                    assertEquals("succeeded", saved.getString("kind"))
                    assertFalse(HouseholdPreferences.isQuickEditOverlayEnabled(context, "bridge-house", "member-a"))
                    assertFalse(call("quick-edit.get-overlay-enabled", "bridge-house", "member-a")
                        .getJSONObject("value").getBoolean("enabled"))

                    val rejected = call("quick-edit.set-overlay-enabled", "another-house", "member-a", false)
                    assertEquals("rejected", rejected.getString("kind"))
                    assertEquals("SESSION_SCOPE_MISMATCH", rejected.getJSONObject("error").getString("code"))
                    assertTrue(HouseholdPreferences.isQuickEditOverlayEnabled(context, "another-house", "member-a"))
                }
                scenario.recreate()
                assertFalse(HouseholdPreferences.isQuickEditOverlayEnabled(context, "bridge-house", "member-a"))
            }
            HouseholdPreferences.replaceAuthenticatedSession(context, "bridge-house", "member-b", "가구원")
            assertTrue(HouseholdPreferences.isQuickEditOverlayEnabled(context, "bridge-house", "member-b"))
            assertFalse(HouseholdPreferences.isQuickEditOverlayEnabled(context, "bridge-house", "member-a"))
        } finally {
            HouseholdPreferences.clearHouseholdKey(context)
            context.getSharedPreferences("household_prefs", Context.MODE_PRIVATE).edit().clear().commit()
        }
    }

    @Test
    fun bridgeMetadataSkipsNativeAuthInitializationAndEachAuthOperationRequestsIt() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                var authInitializations = 0
                val stopBeforeAuthentication = IllegalStateException("test-auth-initialization")
                val bridge = AndroidHostBridge(
                    context = activity,
                    createAuthCoordinator = {
                        authInitializations += 1
                        throw stopBeforeAuthentication
                    },
                    consumeAppLaunchDurationMillis = { 42L }
                )
                fun request(operation: String) = JSONObject()
                    .put("contractVersion", AndroidHostBridge.REQUEST_VERSION)
                    .put("requestId", operation)
                    .put("operation", operation)
                    .put("payload", JSONObject())
                    .toString()

                runBlocking {
                    assertEquals(0, authInitializations)
                    assertEquals("succeeded", JSONObject(bridge.handle(request("app.get-version")))
                        .getJSONObject("result").getString("kind"))
                    assertEquals(42L, JSONObject(bridge.handle(request("performance.get-app-launch-duration")))
                        .getJSONObject("result").getJSONObject("value").getLong("durationMs"))
                    assertEquals("UNKNOWN_OPERATION", JSONObject(bridge.handle(request("startup.content-ready")))
                        .getJSONObject("result").getJSONObject("error").getString("code"))
                    assertEquals(0, authInitializations)
                    // Stop at construction so this check never opens login UI or calls Firebase.
                    listOf("auth.sign-in", "auth.sign-out", "session.refresh").forEachIndexed { index, operation ->
                        assertSame(stopBeforeAuthentication, runCatching { bridge.handle(request(operation)) }.exceptionOrNull())
                        assertEquals(index + 1, authInitializations)
                    }
                }
            }
        }
    }

    private fun grantMandatoryPermissions() {
        executeShellCommand(
            "appops set ${context.packageName} SYSTEM_ALERT_WINDOW allow"
        )
        executeShellCommand(
            "cmd notification allow_listener ${notificationListener.flattenToString()}"
        )
        waitUntil("시스템 권한 적용") {
            Settings.canDrawOverlays(context) && isNotificationListenerEnabled()
        }
    }

    private fun revokeMandatoryPermissions() {
        executeShellCommand(
            "cmd notification disallow_listener ${notificationListener.flattenToString()}"
        )
        executeShellCommand(
            "appops set ${context.packageName} SYSTEM_ALERT_WINDOW deny"
        )
    }

    private fun isNotificationListenerEnabled(): Boolean {
        val enabled = Settings.Secure.getString(
            context.contentResolver,
            "enabled_notification_listeners"
        )
        return NotificationListenerAccess.isEnabled(enabled, notificationListener)
    }

    private fun executeShellCommand(command: String) {
        val descriptor: ParcelFileDescriptor =
            InstrumentationRegistry.getInstrumentation()
                .uiAutomation
                .executeShellCommand(command)
        descriptor.use {
            FileInputStream(it.fileDescriptor).use(FileInputStream::readBytes)
        }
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

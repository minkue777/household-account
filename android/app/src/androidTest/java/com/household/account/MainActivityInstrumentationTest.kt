package com.household.account

import android.content.ComponentName
import android.content.Context
import android.Manifest
import android.content.pm.PackageManager
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.os.Build
import android.os.ParcelFileDescriptor
import android.provider.Settings
import android.util.AttributeSet
import android.view.LayoutInflater
import android.view.View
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
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleCallback
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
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
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import androidx.lifecycle.Lifecycle
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.json.JSONTokener
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.action.ViewActions.click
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
                assertEquals(View.GONE, activity.findViewById<View>(R.id.startupImage).visibility)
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
    fun startupArtworkRemainsUntilTheFirstDocumentImageIsReadyToDraw() {
        runBlocking { HouseholdPreferences.clearHouseholdKey(context) }
        grantMandatoryPermissions()
        val requested = CountDownLatch(1)
        val responseReady = CountDownLatch(1)
        val document = LocalWebViewDocument(
            TrustedWebOrigin.APP_URL,
            "<!doctype html><html><body>로그인 또는 홈 준비 화면<img src='/native-test/startup.webp'></body></html>",
            subresourceResponse = { request ->
                if (request.url.path == "/native-test/startup.webp") {
                    requested.countDown()
                    check(responseReady.await(15, TimeUnit.SECONDS))
                    val image = context.resources.openRawResource(R.drawable.startup_illustration)
                    WebResourceResponse("image/webp", null, image)
                } else null
            }
        )
        fun assertArtworkLayout(activity: MainActivity) {
            val screen = activity.findViewById<View>(R.id.startupImage)
            val content = activity.findViewById<View>(R.id.startupContent)
            val artwork = activity.findViewById<ImageView>(R.id.startupArtwork)
            val householdName = activity.findViewById<TextView>(R.id.startupHouseholdName)
            val subtitle = activity.findViewById<TextView>(R.id.startupSubtitle)
            val dots = activity.findViewById<View>(R.id.startupDots)
            val density = activity.resources.displayMetrics.density
            val padding = (24 * density).toInt()
            assertEquals(View.VISIBLE, screen.visibility)
            val startupBackground = (screen.background as ColorDrawable).color
            activity.obtainStyledAttributes(intArrayOf(android.R.attr.windowBackground)).use { attributes ->
                assertEquals("OS 시작 창과 Native 로딩 배경 일치", startupBackground,
                    (attributes.getDrawable(0) as ColorDrawable).color)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                activity.obtainStyledAttributes(intArrayOf(
                    android.R.attr.windowSplashScreenBackground,
                    android.R.attr.windowSplashScreenAnimatedIcon
                )).use { attributes ->
                    assertEquals("Android 12 이상 시스템 시작 배경 일치", startupBackground,
                        attributes.getColor(0, Color.TRANSPARENT))
                    val icon = requireNotNull(attributes.getDrawable(1))
                    val bitmap = Bitmap.createBitmap(48, 48, Bitmap.Config.ARGB_8888)
                    try {
                        icon.setBounds(0, 0, bitmap.width, bitmap.height)
                        icon.draw(Canvas(bitmap))
                        val pixels = IntArray(bitmap.width * bitmap.height)
                        bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
                        assertTrue("시스템 화면에 별도의 작은 로고를 표시하지 않음",
                            pixels.all { Color.alpha(it) == 0 })
                    } finally {
                        bitmap.recycle()
                    }
                }
            }
            assertEquals(ImageView.ScaleType.FIT_CENTER, artwork.scaleType)
            assertEquals(padding, screen.paddingLeft)
            assertEquals(padding, screen.paddingTop)
            val short = screen.height <= 450 * density
            val expectedWidth = if (short) minOf(screen.width * .64f, screen.height * .39f)
                else minOf(screen.width * .68f, screen.height * .28f * 1345 / 1169, 324 * density)
            assertEquals(minOf(expectedWidth, screen.width - 2f * padding), artwork.width.toFloat(), 1f)
            assertEquals("썰매 원본 비율", artwork.width * 1169f / 1345, artwork.height.toFloat(), 1f)
            assertEquals(1345, artwork.drawable.intrinsicWidth)
            assertEquals(1169, artwork.drawable.intrinsicHeight)
            assertTrue("화면이 커져도 최대 324dp", artwork.width <= 324 * density + 1)
            if (!short) assertTrue("마을과 제목 공간 확보", artwork.height <= screen.height * .28f + 1)
            assertEquals("그림 가운데 배치", content.width / 2f, artwork.left + artwork.width / 2f, 1f)
            assertEquals("하단 마을 위에 배치", screen.height * .437f, content.top + content.height / 2f, 1.1f)
            assertEquals("가구명이 없으면 다른 가구 이름 대신 앱 이름 표시", "모두의 가계부", householdName.text.toString())
            assertEquals("앱 이름은 한 줄로 표시", 1, householdName.lineCount)
            assertEquals("앱 이름을 말줄임하지 않음", 0, householdName.layout.getEllipsisCount(0))
            assertTrue("앱 이름이 제목 너비 안에 표시", householdName.layout.getLineWidth(0) <=
                householdName.width - householdName.totalPaddingLeft - householdName.totalPaddingRight)
            assertEquals("가구 이름의 높이를 미리 확보",
                activity.resources.getDimensionPixelSize(R.dimen.startup_title_height), householdName.height)
            assertEquals("그림과 제목 간격",
                activity.resources.getDimensionPixelSize(R.dimen.startup_title_margin_top), householdName.top - artwork.bottom)
            assertEquals("제목과 부제 간격",
                activity.resources.getDimensionPixelSize(R.dimen.startup_subtitle_margin_top), subtitle.top - householdName.bottom)
            assertEquals("부제는 이미지 대신 실제 글자", "가계부 · 자산관리", subtitle.text.toString())
            assertEquals("부제의 글자 크기",
                activity.resources.getDimensionPixelSize(R.dimen.startup_subtitle_text_size).toFloat(), subtitle.textSize, 0f)
            assertEquals("부제의 줄 높이",
                activity.resources.getDimensionPixelSize(R.dimen.startup_subtitle_height), subtitle.height)
            assertEquals("점은 화면 하단에 독립 배치",
                maxOf(padding.toFloat(), screen.height * (if (short) .04f else .07f)), (screen.height - dots.bottom).toFloat(), 1f)
            assertEquals("점 가운데 배치", screen.width / 2f, dots.left + dots.width / 2f, 1f)
            assertEquals("점 크기", 7 * density, dots.height.toFloat(), 1f)
            assertTrue("중앙 브랜드와 하단 점이 겹치지 않음", content.bottom < dots.top)
            assertTrue("24dp 여백 안에 전체 구성 보존", content.top >= padding - 1 &&
                content.bottom <= screen.height - padding + 1)
            val displayedImage = RectF(artwork.drawable.bounds)
            artwork.imageMatrix.mapRect(displayedImage)
            assertTrue("물리 픽셀도 원본을 확대하지 않음", displayedImage.width() <= artwork.drawable.intrinsicWidth)
            assertTrue("물리 픽셀 높이도 원본을 확대하지 않음", displayedImage.height() <= artwork.drawable.intrinsicHeight)
            displayedImage.offset((content.left + artwork.left).toFloat(), (content.top + artwork.top).toFloat())
            assertTrue("24dp 여백 안에 전체 원본 보존", displayedImage.left >= padding - 1 &&
                displayedImage.top >= padding - 1 && displayedImage.right <= screen.width - padding + 1 &&
                displayedImage.bottom <= screen.height - padding + 1)
            val visibleBounds = Rect()
            assertTrue(screen.getGlobalVisibleRect(visibleBounds))
            assertEquals("시스템 UI 또는 부모에 의해 잘리지 않음", screen.height, visibleBounds.height())
        }
        try {
            withObservedWebViewLifecycle(document) { scenario ->
                assertTrue("실제 WebView 시작 이미지 요청", requested.await(5, TimeUnit.SECONDS))
                waitUntil("이미지 요청에 대응하는 HTML 요소 준비") {
                    evaluateWebView(scenario, "document.images.length === 1") == "true"
                }
                assertEquals("false", evaluateWebView(scenario, "document.images[0].complete"))
                scenario.onActivity { activity ->
                    assertEquals(View.GONE, activity.findViewById<View>(R.id.permissionLayout).visibility)
                    assertArtworkLayout(activity)
                }
                InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()?.let { screenshot ->
                    File(context.getExternalFilesDir(null), "startup-native.png").outputStream().use {
                        screenshot.compress(Bitmap.CompressFormat.PNG, 100, it)
                    }
                    screenshot.recycle()
                }
                scenario.onActivity { it.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE }
                waitUntil("가로 화면에서도 시작 그림과 실제 부제 전체 보존") {
                    var landscape = false
                    scenario.onActivity { activity ->
                        val screen = activity.findViewById<View>(R.id.startupImage)
                        landscape = screen.width > screen.height
                        if (landscape) assertArtworkLayout(activity)
                    }
                    landscape
                }
                InstrumentationRegistry.getInstrumentation().uiAutomation.waitForIdle(500, 5_000)
                InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()?.let { screenshot ->
                    File(context.getExternalFilesDir(null), "startup-native-landscape.png").outputStream().use {
                        screenshot.compress(Bitmap.CompressFormat.PNG, 100, it)
                    }
                    screenshot.recycle()
                }
                responseReady.countDown()
                waitUntil("Web 이미지가 표시될 준비가 되면 네이티브 시작 화면 종료") {
                    var artworkHidden = false
                    scenario.onActivity { activity ->
                        artworkHidden = activity.findViewById<View>(R.id.startupImage).visibility == View.GONE
                    }
                    artworkHidden && evaluateWebView(scenario,
                        "document.images[0].complete && document.images[0].naturalWidth === 1345 && document.images[0].naturalHeight === 1169") == "true"
                }
                scenario.moveToState(Lifecycle.State.CREATED)
                scenario.moveToState(Lifecycle.State.RESUMED)
                scenario.onActivity { activity ->
                    assertEquals(View.GONE, activity.findViewById<View>(R.id.startupImage).visibility)
                }
            }
        } finally {
            responseReady.countDown()
        }
    }

    @Test
    fun startupHouseholdNameUsesTheStoredSessionBeforeWebAndFollowsSessionChanges() = runBlocking {
        grantMandatoryPermissions()
        val requested = CountDownLatch(1)
        val responseReady = CountDownLatch(1)
        suspend fun resolve(id: String, name: String?) {
            val response = mapOf(
                "kind" to "membership-found",
                "membership" to mapOf("householdId" to id, "memberId" to "member", "displayName" to "가구원"),
            ) + if (name == null) emptyMap() else mapOf("household" to mapOf("id" to id, "name" to name))
            assertTrue(NativeMembershipResolver.acceptAuthoritative(context, response) is NativeMembershipResolution.Ready)
        }
        resolve("startup-house", "별빛달빛네")
        assertEquals("별빛달빛네", AndroidSessionMirrorStore(context).load().snapshot?.householdName)
        val document = LocalWebViewDocument(
            TrustedWebOrigin.APP_URL,
            "<!doctype html><html><body><img src='/native-test/held-startup.webp'></body></html>",
            subresourceResponse = { request ->
                if (request.url.path == "/native-test/held-startup.webp") {
                    requested.countDown()
                    check(responseReady.await(15, TimeUnit.SECONDS))
                    WebResourceResponse("image/webp", null, context.resources.openRawResource(R.drawable.startup_illustration))
                } else null
            }
        )
        try {
            withObservedWebViewLifecycle(document) { scenario ->
                fun assertName(expected: String) = scenario.onActivity { activity ->
                    assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.startupImage).visibility)
                    val title = activity.findViewById<TextView>(R.id.startupHouseholdName)
                    assertEquals(expected, title.text.toString())
                    val expectedPaint = Paint(title.paint).apply { typeface = activity.resources.getFont(R.font.jua_regular) }
                    assertEquals("실제 Jua 글자 너비", expectedPaint.measureText("별빛달빛네 푸른하늘네"),
                        title.paint.measureText("별빛달빛네 푸른하늘네"), 0f)
                    assertEquals(Color.rgb(255, 250, 240), title.currentTextColor)
                    assertTrue("가구명 전체에 동일한 색 적용", title.text !is android.text.Spanned)
                    assertEquals(Color.rgb(227, 245, 255),
                        activity.findViewById<TextView>(R.id.startupSubtitle).currentTextColor)
                }
                // 아직 문서 이미지가 도착하지 않았어도 Native 첫 화면에 이름이 있습니다.
                assertName("별빛달빛네")
                assertTrue(requested.await(5, TimeUnit.SECONDS))
                InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()?.let { screenshot ->
                    File(context.getExternalFilesDir(null), "startup-native-household-name.png").outputStream().use {
                        screenshot.compress(Bitmap.CompressFormat.PNG, 100, it)
                    }
                    screenshot.recycle()
                }
                fun observeExistingBridgeReply() {
                    evaluateWebView(scenario, """window.startupReply = false;
                        HouseholdNativeBridge.onmessage = function() { window.startupReply = true; };
                        HouseholdNativeBridge.postMessage(JSON.stringify({contractVersion:'android-bridge.v1',
                            requestId:'startup-name',operation:'app.get-version',payload:{}}));""".trimIndent())
                    waitUntil("기존 bridge 응답에서 Native 표시 갱신") {
                        evaluateWebView(scenario, "window.startupReply") == "true"
                    }
                }
                runBlocking { resolve("startup-house", "새로운집") }
                observeExistingBridgeReply()
                assertName("새로운집")
                runBlocking { resolve("other-house", "푸른하늘네") }
                observeExistingBridgeReply()
                assertName("푸른하늘네")
                runBlocking { resolve("other-house", null) }
                observeExistingBridgeReply()
                assertName("모두의 가계부")
                assertNull("표시용 앱 이름을 가구명으로 저장하지 않음", AndroidSessionMirrorStore(context).load().snapshot?.householdName)
                runBlocking { resolve("other-house", "  ") }
                observeExistingBridgeReply()
                assertName("모두의 가계부")
                runBlocking { resolve("other-house", "푸른하늘네") }
                runBlocking { HouseholdPreferences.clearHouseholdKey(context) }
                observeExistingBridgeReply()
                assertName("모두의 가계부")
                assertNull(AndroidSessionMirrorStore(context).load().snapshot)
                responseReady.countDown()
            }
        } finally {
            responseReady.countDown()
            HouseholdPreferences.clearHouseholdKey(context)
        }
    }

    @Test
    fun nativeStartupWaitsForActualWebContentAndIgnoresThePreviousViewCompletion() {
        assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT))
        grantMandatoryPermissions()
        val document = LocalWebViewDocument(TrustedWebOrigin.APP_URL, """<!doctype html><html><head>
            <meta name="household-native-startup" content="content-ready-v1">
            <script>window.supportAtDocumentStart = window.__HOUSEHOLD_NATIVE_STARTUP__ === true;</script>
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
                waitUntil("metadata 문서와 실제 onPageFinished 완료") {
                    var finished = false
                    scenario.onActivity { activity ->
                        finished = activity.findViewById<LifecycleObservedWebView>(R.id.webView).pageFinishedCalls > 0
                    }
                    finished && evaluateWebView(scenario, "document.readyState === 'complete' && window.supportAtDocumentStart") == "true"
                }
                InstrumentationRegistry.getInstrumentation().uiAutomation.waitForIdle(100, 5_000)
                scenario.onActivity { activity ->
                    assertEquals("문서가 완전히 로드되어도 실제 내용 준비 전에는 Native 유지",
                        View.VISIBLE, activity.findViewById<View>(R.id.startupImage).visibility)
                }
            }
            waitForLoadedDocument()
            evaluateWebView(scenario, "sendReady('invalid', {unexpected:true})")
            waitUntil("잘못된 준비 payload 거부") {
                evaluateWebViewText(scenario, "window.replies.invalid?.error?.code") == "INVALID_PAYLOAD"
            }
            scenario.onActivity { activity ->
                assertEquals(View.VISIBLE, activity.findViewById<View>(R.id.startupImage).visibility)
            }

            // 실제 bridge 신호로 예약된 화면 완료가 이전 WebView보다 늦게 도착하는 경계입니다.
            lateinit var previous: LifecycleObservedWebView
            scenario.onActivity { activity ->
                previous = activity.findViewById(R.id.webView)
                previous.deferVisualCompletion = true
            }
            evaluateWebView(scenario, "document.getElementById('content').textContent = '준비된 홈'; sendReady('previous')")
            waitUntil("실제 준비 신호의 visual callback 예약") {
                var pending = false
                scenario.onActivity { pending = previous.visualCompletions.isNotEmpty() }
                pending && evaluateWebViewText(scenario, "window.replies.previous?.kind") == "succeeded"
            }
            scenario.recreate()
            waitForLoadedDocument()
            scenario.onActivity { activity ->
                assertEquals(1, previous.destroyCalls)
                previous.visualCompletions.forEach { (id, callback) -> callback.onComplete(id) }
                previous.visualCompletions.clear()
                assertEquals("이전 WebView의 늦은 완료는 새 시작 화면을 숨기지 않음",
                    View.VISIBLE, activity.findViewById<View>(R.id.startupImage).visibility)
            }
            evaluateWebView(scenario, "document.getElementById('content').textContent = '준비된 홈'; sendReady('current')")
            waitUntil("현재 Web의 실제 내용 준비 후 Native 종료") {
                var hidden = false
                scenario.onActivity { hidden = it.findViewById<View>(R.id.startupImage).visibility == View.GONE }
                hidden && evaluateWebViewText(scenario, "document.getElementById('content').textContent") == "준비된 홈" &&
                    evaluateWebViewText(scenario, "window.replies.current?.kind") == "succeeded"
            }
            evaluateWebView(scenario, "sendReady('repeat')")
            waitUntil("이미 종료된 시작 화면의 중복 준비 신호 허용") {
                evaluateWebViewText(scenario, "window.replies.repeat?.kind") == "succeeded"
            }
            scenario.onActivity { assertEquals(View.GONE, it.findViewById<View>(R.id.startupImage).visibility) }
        }
    }

    @Test
    fun startupArtworkDoesNotCoverTheRealMainDocumentHttpError() {
        grantMandatoryPermissions()
        val document = LocalWebViewDocument(
            TrustedWebOrigin.APP_URL,
            "<!doctype html><html><head><meta name='household-native-startup' content='content-ready-v1'></head><body>서버 연결 오류</body></html>",
            statusCode = 503
        )
        withObservedWebViewLifecycle(document) { scenario ->
            waitUntil("시작 이미지 대신 실제 HTTP 오류 문서 표시") {
                var artworkHidden = false
                scenario.onActivity { activity ->
                    artworkHidden = activity.findViewById<View>(R.id.startupImage).visibility == View.GONE
                }
                artworkHidden && evaluateWebViewText(scenario, "document.body.textContent") == "서버 연결 오류"
            }
        }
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
            ActivityScenario.launch(MainActivity::class.java).use(block)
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
        var pageFinishedCalls = 0
            private set
        var deferVisualCompletion = false
        val visualCompletions = mutableListOf<Pair<Long, VisualStateCallback>>()

        override fun postVisualStateCallback(requestId: Long, callback: VisualStateCallback) {
            if (deferVisualCompletion) visualCompletions += requestId to callback
            else super.postVisualStateCallback(requestId, callback)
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

                override fun onPageFinished(view: WebView, url: String?) {
                    client.onPageFinished(view, url)
                    pageFinishedCalls++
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
        // Load through showWebView: a hidden preload can finish before startup artwork is shown.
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
        lateinit var tappedView: WebView
        waitUntil("시작 화면 종료 후 WebView 중앙에 이동 버튼 표시") {
            var visible = false
            scenario.onActivity { activity ->
                val view = activity.findViewById<WebView>(R.id.webView)
                tappedView = view
                visible = view.isShown && view.hasWindowFocus() &&
                    activity.findViewById<View>(R.id.startupImage).visibility == View.GONE
            }
            visible && evaluateWebView(scenario, """
                document.readyState === 'complete' && !document.hidden &&
                document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.id === 'navigation'
            """.trimIndent()) == "true"
        }
        onView(withId(R.id.webView)).perform(click())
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
                evaluateWebView(scenario, "window.bridgeResult && window.bridgeResult.result.value.version") ==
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
                evaluateWebView(scenario, "location.origin") == "\"https://untrusted-native-test.invalid\"" &&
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

    private fun evaluateWebView(scenario: ActivityScenario<MainActivity>, expression: String): String? {
        val result = AtomicReference<String?>()
        val finished = CountDownLatch(1)
        scenario.onActivity { activity ->
            activity.findViewById<WebView>(R.id.webView).evaluateJavascript(expression) {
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
                var contentReadyCalls = 0
                val stopBeforeAuthentication = IllegalStateException("test-auth-initialization")
                val bridge = AndroidHostBridge(
                    context = activity,
                    createAuthCoordinator = {
                        authInitializations += 1
                        throw stopBeforeAuthentication
                    },
                    consumeAppLaunchDurationMillis = { 42L },
                    onStartupContentReady = { contentReadyCalls++ }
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
                    assertEquals("succeeded", JSONObject(bridge.handle(request("startup.content-ready")))
                        .getJSONObject("result").getString("kind"))
                    assertEquals(1, contentReadyCalls)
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

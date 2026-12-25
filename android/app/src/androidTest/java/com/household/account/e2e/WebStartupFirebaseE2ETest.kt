package com.household.account.e2e

import android.Manifest
import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.core.view.children
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.firebase.FirebaseApp
import com.google.firebase.auth.FirebaseAuth
import com.household.account.MainActivity
import com.household.account.R
import com.household.account.session.NativeMembershipResolution
import com.household.account.session.NativeMembershipResolver
import com.household.account.util.HouseholdPreferences
import com.household.account.webhost.TrustedWebOrigin
import java.io.File
import java.io.FileInputStream
import java.net.HttpURLConnection
import java.net.URL
import kotlin.coroutines.resume
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.json.JSONTokener
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/** Real MainActivity clock + origin-bound bridge + served Next application + actual Firebase SDK. */
@FirebaseEmulatorE2E
@RunWith(AndroidJUnit4::class)
class WebStartupFirebaseE2ETest {
    @Test fun realHomePaintReportsActivityElapsedOnceAndReloadKeepsMemoryCacheServerFresh() = runBlocking {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val arguments = InstrumentationRegistry.getArguments()
        val origin = checkNotNull(arguments.getString("webOrigin")) { "Native Web E2E requires its local HTTPS server" }
        check(origin == "https://localhost:3443" && TrustedWebOrigin.APP_ORIGIN == origin)
        check(FirebaseApp.getInstance().options.projectId == FirebaseEmulatorTestRunner.PROJECT_ID)
        val fixture = JSONObject(String(android.util.Base64.decode(checkNotNull(arguments.getString("fixtureBase64")), android.util.Base64.DEFAULT), Charsets.UTF_8))
        val householdId = fixture.getString("householdId")
        val memberId = fixture.getString("memberId")
        val auth = FirebaseAuth.getInstance()
        val oldOverlay = Settings.canDrawOverlays(context)
        val oldListeners = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners")
        fun shell(command: String) = instrumentation.uiAutomation.executeShellCommand(command).use { descriptor ->
            FileInputStream(descriptor.fileDescriptor).use { it.readBytes().toString(Charsets.UTF_8) }
        }
        suspend fun eventually(description: String, check: suspend () -> Boolean) {
            try { withTimeout(90_000) { while (!check()) delay(100) } }
            catch (error: kotlinx.coroutines.TimeoutCancellationException) { throw AssertionError(description, error) }
        }
        var scenario: ActivityScenario<MainActivity>? = null
        try {
            withTimeout(30_000) { auth.signInWithEmailAndPassword(fixture.getString("email"), fixture.getString("password")).await() }
            assertTrue("Resolve the actual native membership", NativeMembershipResolver.refresh(context) is NativeMembershipResolution.Ready)
            val session = checkNotNull(HouseholdPreferences.snapshot(context))
            assertEquals(householdId, session.householdId)
            assertEquals(memberId, session.memberId)
            assertEquals(STARTUP_TITLE, session.householdName)
            fun homeCards(version: Int, budgetFirst: Boolean) {
                val budget = "MONTHLY_REMAINING_BUDGET"
                val spent = "MONTHLY_EXPENSE"
                writeFixture("households/$householdId/homePreferences/home", JSONObject()
                    .put("left", JSONObject().put("stringValue", if (budgetFirst) budget else spent))
                    .put("right", JSONObject().put("stringValue", if (budgetFirst) spent else budget))
                    .put("aggregateVersion", JSONObject().put("integerValue", version.toString())))
            }
            val cardOrder = """(() => {
                const cards = Array.from(document.querySelectorAll('.balance-card-glass'));
                if (cards.length !== 2 || !cards.every(card => card.querySelector('.balance-amount'))) return null;
                const labels = cards.map(card => card.querySelector('.balance-label')?.textContent ?? '');
                if (labels[0].includes('월 잔여 예산') && labels[1].includes('월 지출')) return 'budget-first';
                if (labels[0].includes('월 지출') && labels[1].includes('월 잔여 예산')) return 'spent-first';
                return null;
            })()"""
            homeCards(1, budgetFirst = true)
            // Validate a normal cold launch first, then isolate the repeat-launch Lite success path.
            // Keep cold authentication and the controlled delayed-response scenario independently observable.
            for (preparing in listOf(true, false)) {
                shell("appops set ${context.packageName} SYSTEM_ALERT_WINDOW deny")
                eventually("Permission guide must precede the real navigation") { !Settings.canDrawOverlays(context) }
                scenario = ActivityScenario.launch(MainActivity::class.java)
                val active = scenario
                lateinit var webView: WebView
                var startedAt = 0L
                active.onActivity { activity ->
                    webView = checkNotNull(activity.findViewById<WebView>(R.id.webView))
                    val clock = MainActivity::class.java.getDeclaredField("appLaunchDurationClock").apply { isAccessible = true }.get(activity)
                    startedAt = clock.javaClass.getDeclaredField("startedAtMillis").apply { isAccessible = true }.getLong(clock)
                    check(WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT))
                    val observationScript = OBSERVE_REAL_OPERATIONS.replace("native-startup-listen-released",
                        "native-startup-listen-released-${SystemClock.elapsedRealtime()}")
                        .replace("__COLD_START__", preparing.toString())
                        .replace("__HOLD_LISTEN__", (!preparing).toString())
                        .replace("__MIN_LITE_DELAY_MS__", if (preparing) "0" else LITE_RESPONSE_DELAY_MS.toString())
                        .replace("native-startup-hold-lite", "native-startup-hold-lite-${SystemClock.elapsedRealtime()}")
                    WebViewCompat.addDocumentStartJavaScript(webView, observationScript, setOf(origin))
                    assertTrue(webView.url.isNullOrBlank())
                }
                suspend fun evaluate(script: String): Any? = suspendCancellableCoroutine { continuation ->
                    instrumentation.runOnMainSync {
                        webView.evaluateJavascript(script) { value -> if (continuation.isActive) continuation.resume(JSONTokener(value).nextValue()) }
                    }
                }
                // A real pre-navigation interval proves the metric includes Activity startup, not just Web timing.
                if (!preparing) delay(750)
                val beforeNavigationElapsed = SystemClock.elapsedRealtime() - startedAt
                shell("settings put secure enabled_notification_listeners ${context.packageName}/com.household.account.service.CardNotificationListenerService")
                shell("appops set ${context.packageName} SYSTEM_ALERT_WINDOW allow")
                if (Build.VERSION.SDK_INT >= 33) shell("pm grant ${context.packageName} ${Manifest.permission.POST_NOTIFICATIONS}")
                eventually("Required permissions applied") { Settings.canDrawOverlays(context) }
                val navigationAt = SystemClock.elapsedRealtime()
                active.onActivity {
                    assertEquals("Stored name on permission grant (preparing=$preparing)", STARTUP_TITLE,
                        HouseholdPreferences.snapshot(context)?.householdName)
                    it.findViewById<View>(R.id.btnCheckPermission).performClick()
                }
                fun assertWebViewIsUncovered() = active.onActivity { activity ->
                    val container = activity.findViewById<ViewGroup>(R.id.container)
                    assertEquals("Only the active WebView is visible", listOf(webView), container.children.filter { it.isShown }.toList())
                    assertTrue("The WebView is available to accessibility services",
                        webView.importantForAccessibility == View.IMPORTANT_FOR_ACCESSIBILITY_AUTO ||
                            webView.importantForAccessibility == View.IMPORTANT_FOR_ACCESSIBILITY_YES)
                }
                assertWebViewIsUncovered()
                val expectedTitle = if (preparing) "모두의 가계부" else STARTUP_TITLE
                eventually("First Web startup frame recorded") {
                    evaluate("Boolean(window.nativeE2e?.firstStartupTitle)") == true
                }
                assertEquals("First Web title (preparing=$preparing)", expectedTitle, evaluate("window.nativeE2e.firstStartupTitle"))
                assertTrue("Only the first document starts the Web clock at zero", evaluate("""
                    window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ === 0 &&
                    typeof window.__HOUSEHOLD_NATIVE_STARTUP__ === 'undefined'
                """.trimIndent()) == true)
                if (!preparing) {
                    eventually("Single Web startup during real initial reads") {
                        evaluate("""Boolean(window.nativeE2e?.liteResponses > 0 &&
                            document.querySelectorAll('[data-startup-screen]').length === 1 &&
                            document.querySelector('[data-startup-mode="brand"] .startup-title')?.innerText === '$STARTUP_TITLE' &&
                            document.querySelector('.startup-brand')?.getBoundingClientRect().width > 0)
                        """.trimIndent()) == true
                    }
                    assertWebViewIsUncovered()
                }
                eventually("Actual application login button or authenticated calendar replaces the Web startup") {
                    evaluate("""!document.querySelector('[data-startup-screen]') &&
                        Boolean(document.querySelector('.calendar-glass') ||
                            [...document.querySelectorAll('button')].some(b=>b.textContent.includes('테스트 계정으로 로그인')))
                    """.trimIndent()) == true
                }
                assertTrue("Web startup must respect the 3s minimum", SystemClock.elapsedRealtime() - navigationAt >= 3_000)
                assertWebViewIsUncovered()
                evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('테스트 계정으로 로그인'))?.click();true")
                try {
                    eventually("Real server home data and paint command accepted (preparing=$preparing)") {
                        evaluate("Boolean(document.querySelector('.calendar-glass[aria-busy=\"false\"]') && $cardOrder === 'budget-first' && window.nativeE2e?.commands.some(x=>x.command==='access.record-app-visit.v1' && typeof x.payload.clientStartupDurationMs==='number' && x.success))") == true
                    }
                } catch (error: AssertionError) {
                    val observation = evaluate("JSON.stringify({calendarBusy:document.querySelector('.calendar-glass')?.getAttribute('aria-busy'),cardOrder:$cardOrder,heldListen:window.nativeE2e?.heldListenRequests,liteResponses:window.nativeE2e?.liteResponses,requests:window.nativeE2e?.requests,marks:performance.getEntriesByType('mark').map(x=>({name:x.name,atMs:x.startTime}))})")
                    android.util.Log.e("NativeStartupE2E", "Startup failed (preparing=$preparing): $observation")
                    throw error
                }
                val first = JSONObject(evaluate("JSON.stringify(window.nativeE2e)").toString())
                eventually("Prepared content replaces the Web startup screen directly") {
                    evaluate("document.querySelector('[data-startup-screen]') === null") == true
                }
                assertWebViewIsUncovered()
                if (preparing) {
                    // 배포 교체처럼 설정이 별도 문서로 열린 경우에도 실제 Activity의 뒤로가기를 검증합니다.
                    active.onActivity {
                        WebViewCompat.addDocumentStartJavaScript(webView, """
                            if (window.top === window) {
                              window.showedReturnBrand = false;
                              requestAnimationFrame(function observe() {
                                if (document.querySelector('[data-startup-mode="brand"]')) window.showedReturnBrand = true;
                                if (!document.querySelector('header h1')) requestAnimationFrame(observe);
                              });
                            }
                        """.trimIndent(), setOf(origin))
                        webView.loadUrl("$origin/settings")
                    }
                    eventually("Settings must open in the same WebView") {
                        evaluate("""location.pathname === '/settings' && !!document.querySelector('header a[href="/"]')""") == true
                    }
                    assertTrue("Settings must not restart the Web clock",
                        evaluate("typeof window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ === 'undefined'") == true)
                    active.onActivity { it.onBackPressed() }
                    eventually("Back must reveal the authenticated home without a loading overlay") {
                        evaluate("""location.pathname === '/' && !!document.querySelector('.calendar-glass[aria-busy="false"]') &&
                            $cardOrder === 'budget-first' && !document.querySelector('[data-startup-screen]')""") == true
                    }
                    assertTrue("Back must restore the first document or skip the startup artwork",
                        evaluate("window.nativeE2e.documentId === ${JSONObject.quote(first.getString("documentId"))} || window.showedReturnBrand === false") == true)
                    assertWebViewIsUncovered()
                    File(context.filesDir, "native-startup-cold-e2e-result.json").writeText(first.toString())
                    active.close()
                    scenario = null
                    continue
                }
                val startup = first.getJSONArray("commands").let { commands ->
                    (0 until commands.length()).map(commands::getJSONObject).single { it.getJSONObject("payload").has("clientStartupDurationMs") }
                }
                val duration = startup.getJSONObject("payload").getDouble("clientStartupDurationMs")
                assertEquals("android", startup.getJSONObject("payload").getString("platform"))
                val priorDisplay = (evaluate("window.__HOUSEHOLD_STARTUP_ELAPSED_MS__") as Number).toDouble()
                assertEquals("Permission guide time is excluded", 0.0, priorDisplay, 0.0)
                assertTrue("Home must respect the shared 3s minimum", priorDisplay + startup.getDouble("completePaintAt") >= 3_000)
                assertTrue(duration >= beforeNavigationElapsed)
                assertTrue(duration <= SystemClock.elapsedRealtime() - startedAt)
                assertTrue("Native measurement includes the real phase before Web navigation", duration - startup.getDouble("completePaintAt") >= beforeNavigationElapsed - 250)
                val diagnostics = startup.getJSONObject("payload").getJSONObject("clientStartupDiagnostics")
                val androidTiming = diagnostics.getJSONObject("android")
                val nativeTiming = androidTiming.getJSONObject("nativeTimingsMs")
                val webDuration = androidTiming.getDouble("webDurationMs")
                assertTrue(nativeTiming.getDouble("webViewReady") <= beforeNavigationElapsed)
                assertTrue(nativeTiming.getDouble("navigationRequested") >= beforeNavigationElapsed)
                assertTrue(nativeTiming.getDouble("navigationRequested") <= duration)
                assertTrue(androidTiming.getDouble("bridgeRoundTripMs") >= 0)
                val webTiming = diagnostics.getJSONObject("timingsMs")
                for (key in listOf("bootstrapStarted", "authStarted", "authReady", "homeReady", "firstHomeCompletePaint")) {
                    assertTrue("$key must be observed before Web completion", webTiming.getDouble(key) in 0.0..webDuration)
                }
                for ((source, ready) in listOf("ledger" to "ledgerReady", "categories" to "categoriesReady",
                    "currencyPreferences" to "homeReady")) {
                    val initialStart = webTiming.getDouble(source + "InitialReadStarted")
                    val initialReceived = webTiming.getDouble(source + "InitialReadReceived")
                    assertTrue(initialStart in 0.0..initialReceived)
                    assertTrue(initialReceived <= webTiming.getDouble(ready))
                    assertTrue(webTiming.getDouble(ready) <= webTiming.getDouble("homeReady"))
                    assertTrue(webTiming.getDouble(source + "ListenStarted") >= initialReceived)
                    assertFalse("Held Listen must not supply the first home", webTiming.has(source + "ServerSnapshotReceived"))
                    assertFalse("Slow successful Lite requests must publish before Listen without per-source fallback", webTiming.has(source + "InitialReadFallback"))
                }
                assertEquals(startup.getDouble("completePaintAt"), webTiming.getDouble("firstHomeCompletePaint"), 0.01)
                assertTrue("Real Listen transport must have been held", first.getInt("heldListenRequests") > 0)
                assertTrue("Actual Lite query and document responses must arrive", first.getInt("liteResponses") >= 3)
                val delayedReads = first.getJSONArray("requests").let { requests ->
                    (0 until requests.length()).map(requests::getJSONObject).filter { it.optInt("status") == 200 && it.has("deliveredAt") }
                }
                assertTrue("All three actual initial reads must pass the latency gate", delayedReads.size >= 3)
                delayedReads.forEach { request ->
                    assertTrue("Actual successful responses must be delivered beyond the old 2s budget",
                        request.getDouble("deliveredAt") - request.getDouble("startedAt") >= LITE_RESPONSE_DELAY_MS - 10)
                }
                val databases = first.getJSONArray("databases").let { entries -> (0 until entries.length()).map(entries::getString) }
                assertTrue("Android Firestore must use memory cache", databases.none { it.startsWith("firestore/") })
                val firstDocumentId = first.getString("documentId")
                evaluate("window.nativeE2e.releaseListen();true")
                homeCards(2, budgetFirst = false)
                eventually("Live subscription after Lite must reflect another real server change") {
                    evaluate("$cardOrder === 'spent-first'") == true
                }
                homeCards(3, budgetFirst = true)
                evaluate("window.nativeE2e.holdLiteOnNextDocument();true")
                active.onActivity { webView.reload() }
                eventually("Reload holds all three real initial reads in a new document") {
                    evaluate("Boolean(window.nativeE2e && window.nativeE2e.documentId !== ${JSONObject.quote(firstDocumentId)} && window.nativeE2e.heldLiteResponses >= 3 && document.querySelector('[role=\"status\"][aria-busy=\"true\"]'))") == true
                }
                // 실제 출시용 웹 그림과 제목은 지연된 문서에서 확인해 빠른 홈 전환과 경합하지 않습니다.
                eventually("Real startup artwork, title and subtitle fit the WebView without loading dots") {
                    evaluate(WEB_STARTUP_LAYOUT) == true
                }
                assertWebViewIsUncovered()
                // 오류가 렌더링된 다음 프레임에 공통 시작 화면이 내려갑니다. 그동안에도 홈 완료 처리는 금지합니다.
                eventually("The whole first-home deadline must replace startup with an error and retry while reads remain pending") {
                    val state = JSONObject(evaluate("""JSON.stringify({
                        elapsed: performance.now(),
                        retry: Boolean(document.querySelector('main [role="alert"]')?.textContent.includes('가계부를 불러오지 못했습니다.') &&
                            document.querySelector('main [role="alert"] button')?.textContent === '다시 시도'),
                        startup: !!document.querySelector('[data-startup-screen]'),
                        calendar: !!document.querySelector('.calendar-glass'),
                        paints: performance.getEntriesByName('household-account:startup:home:first-complete-paint').length,
                        commands: window.nativeE2e.commands.length
                    })""").toString())
                    assertFalse("No calendar while reads are held", state.getBoolean("calendar"))
                    assertEquals("No completed home paint", 0, state.getInt("paints"))
                    assertEquals("No visit command", 0, state.getInt("commands"))
                    if (!state.getBoolean("retry")) return@eventually false
                    assertTrue("No error before the 20s deadline", state.getDouble("elapsed") >= 20000)
                    !state.getBoolean("startup")
                }
                assertWebViewIsUncovered()
                evaluate("window.nativeE2e.releaseLite();true")
                eventually("Late successful reads recover the same document with the actual server card order") {
                    evaluate("Boolean(document.querySelector('.calendar-glass[aria-busy=\"false\"]') && $cardOrder === 'budget-first' && !document.querySelector('main [role=\"alert\"]') && window.nativeE2e.commands.some(x=>x.command==='access.record-app-visit.v1' && x.success))") == true
                }
                val reloadedCardOrder = evaluate(cardOrder)
                val reloaded = JSONObject(evaluate("JSON.stringify(window.nativeE2e)").toString())
                val commands = reloaded.getJSONArray("commands")
                assertTrue((0 until commands.length()).map(commands::getJSONObject).none { it.getJSONObject("payload").has("clientStartupDurationMs") })
                assertTrue(evaluate("performance.getEntriesByName('household-account:startup:home:first-complete-paint').length === 1 && window.nativeE2e.releasedLiteResponses >= 3") == true)
                homeCards(4, budgetFirst = false)
                eventually("Live data after the late initial read must reflect newer server changes") {
                    evaluate("$cardOrder === 'spent-first'") == true
                }
                File(context.filesDir, "native-startup-e2e-result.json").writeText(JSONObject()
                    .put("platform", "android").put("durationMs", duration)
                    .put("diagnostics", diagnostics)
                    .put("beforeNavigationElapsedMs", beforeNavigationElapsed).put("sameActivityReloadStartupSamples", 0)
                    .put("initialLoadTimeoutShown", true).put("reloadedCardOrder", reloadedCardOrder)
                    .put("postInitialLiveCardOrder", evaluate(cardOrder)).toString())
            }
        } finally {
            scenario?.close()
            HouseholdPreferences.clearHouseholdKey(context)
            auth.signOut()
            if (!oldOverlay) shell("appops set ${context.packageName} SYSTEM_ALERT_WINDOW deny")
            if (oldListeners.isNullOrBlank()) shell("settings delete secure enabled_notification_listeners")
            else shell("settings put secure enabled_notification_listeners $oldListeners")
        }
    }

    private fun writeFixture(path: String, fields: JSONObject) {
        check(FirebaseApp.getInstance().options.projectId == FirebaseEmulatorTestRunner.PROJECT_ID)
        val connection = URL("http://10.0.2.2:8080/v1/projects/${FirebaseEmulatorTestRunner.PROJECT_ID}/databases/(default)/documents/$path").openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "PATCH"
            connection.connectTimeout = 5_000
            connection.readTimeout = 5_000
            connection.setRequestProperty("Authorization", "Bearer owner")
            connection.setRequestProperty("Content-Type", "application/json")
            connection.doOutput = true
            connection.outputStream.use { it.write(JSONObject().put("fields", fields).toString().toByteArray()) }
            check(connection.responseCode == 200) { "Local Emulator setup failed: ${connection.responseCode}" }
        } finally { connection.disconnect() }
    }

    companion object {
        private const val LITE_RESPONSE_DELAY_MS = 2500
        // 가구 생성 시 서버가 입력값 'Native E2E'에 붙인 '네'까지 실제 저장된 이름으로 확인한다.
        private const val STARTUP_TITLE = "Native E2E네"
        private const val WEB_STARTUP_LAYOUT = """
            (() => {
              const screens = document.querySelectorAll('[data-startup-screen]');
              if (screens.length !== 1 || document.hidden || window.__HOUSEHOLD_NATIVE_STARTUP__ ||
                  typeof window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ !== 'undefined') return false;
              const root = screens[0];
              const image = root.querySelector('img.startup-illustration');
              const title = root.querySelector('.startup-title');
              const subtitle = root.querySelector('.startup-subtitle');
              if (!image?.complete || !title || !subtitle || root.querySelector('.startup-dots')) return false;
              const picture = image.getBoundingClientRect();
              const heading = title.getBoundingClientRect();
              const caption = subtitle.getBoundingClientRect();
              const screen = root.getBoundingClientRect();
              const sky = getComputedStyle(root);
              const scene = [...document.querySelectorAll('link[rel="preload"][as="image"][media]')]
                .find(link => link.href.includes('/startup-') && matchMedia(link.media).matches);
              return sky.backgroundColor === 'rgb(6, 25, 68)' && scene && sky.backgroundImage.includes(scene.href) &&
                getComputedStyle(title).visibility === 'visible' && getComputedStyle(image).objectFit === 'contain' &&
                image.naturalWidth === 1345 && image.naturalHeight === 1169 &&
                picture.width > 0 && picture.width <= 324 && picture.width * devicePixelRatio <= image.naturalWidth &&
                Math.abs(picture.height - picture.width * 1169 / 1345) < 1 &&
                Math.abs(picture.left + picture.width / 2 - screen.width / 2) < 1 &&
                picture.top >= 23 && picture.bottom < heading.top && heading.bottom < caption.top &&
                title.innerText === '$STARTUP_TITLE' && getComputedStyle(title).color === 'rgb(255, 250, 240)' &&
                title.scrollWidth <= title.clientWidth && subtitle.innerText === '가계부 · 자산관리' &&
                getComputedStyle(subtitle).color === 'rgb(227, 245, 255)' &&
                caption.bottom < screen.bottom;
            })()
        """
        // Hold only Listen transport until the first real home; do not fabricate SDK results or clocks.
        private const val OBSERVE_REAL_OPERATIONS = """
            (() => {
              const observation = window.nativeE2e = { documentId: crypto.randomUUID(), commands: [], databases: [], heldListenRequests: 0, listenRequests: 0, liteResponses: 0, heldLiteResponses: 0, releasedLiteResponses: 0, requests: [] };
              if (window.top === window && !sessionStorage.getItem('native-startup-first-document')) {
                sessionStorage.setItem('native-startup-first-document', 'true');
                // 첫 실행은 다른 에뮬레이터 테스트의 멤버십 캐시를 비우고 이후에는 실제 저장값을 씁니다.
                if (__COLD_START__) localStorage.removeItem('household-account.signed-in-membership.v1');
                requestAnimationFrame(function observeFirstFrame() {
                  const title = document.querySelector('[data-startup-mode="brand"] .startup-title');
                  if (title?.getBoundingClientRect().width > 0) observation.firstStartupTitle = title.innerText;
                  else requestAnimationFrame(observeFirstFrame);
                });
              }
              let holding = __HOLD_LISTEN__ && sessionStorage.getItem('native-startup-listen-released') !== 'true';
              let holdingLite = sessionStorage.getItem('native-startup-hold-lite') === 'true';
              const lateResponses = [];
              observation.holdLiteOnNextDocument = () => sessionStorage.setItem('native-startup-hold-lite', 'true');
              observation.releaseLite = () => {
                holdingLite = false;
                sessionStorage.removeItem('native-startup-hold-lite');
                lateResponses.splice(0).forEach(resume => resume());
              };
              const waiting = [];
              const isListen = url => String(url).includes('/google.firestore.v1.Firestore/Listen/channel');
              observation.releaseListen = () => {
                holding = false;
                sessionStorage.setItem('native-startup-listen-released', 'true');
                waiting.splice(0).forEach(resume => resume());
              };
              const urls = new WeakMap();
              const xhrOpen = XMLHttpRequest.prototype.open;
              const xhrSend = XMLHttpRequest.prototype.send;
              XMLHttpRequest.prototype.open = function(...args) { urls.set(this, args[1]); return Reflect.apply(xhrOpen, this, args); };
              XMLHttpRequest.prototype.send = function(...args) {
                if (isListen(urls.get(this))) observation.listenRequests++;
                if (holding && isListen(urls.get(this))) {
                  observation.heldListenRequests++;
                  waiting.push(() => { if (this.readyState === 1) Reflect.apply(xhrSend, this, args); });
                  return;
                }
                return Reflect.apply(xhrSend, this, args);
              };
              const open = IDBFactory.prototype.open;
              IDBFactory.prototype.open = function(...args) { observation.databases.push(args[0]); return Reflect.apply(open, this, args); };
              const originalFetch = window.fetch;
              window.fetch = async function(...args) {
                const url = String(args[0]?.url || args[0]);
                const lite = /\/documents(?:\/[^?]+)?:runQuery|\/documents:batchGet/.test(url);
                const observed = lite ? { kind: url.includes(':runQuery') ? 'runQuery' : 'batchGet', startedAt: performance.now() } : undefined;
                if (observed) observation.requests.push(observed);
                if (isListen(url)) observation.listenRequests++;
                if (holding && isListen(url)) {
                  observation.heldListenRequests++;
                  await new Promise(resolve => waiting.push(resolve));
                }
                const response = await Reflect.apply(originalFetch, this, args);
                if (observed) { observed.responseAt = performance.now(); observed.status = response.status; }
                if (response.ok && lite) {
                  observation.liteResponses++;
                  if (holding && !holdingLite) {
                    const remaining = __MIN_LITE_DELAY_MS__ - (performance.now() - observed.startedAt);
                    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.ceil(remaining)));
                  }
                  if (holdingLite) {
                    observation.heldLiteResponses++;
                    await new Promise(resolve => lateResponses.push(resolve));
                    observation.releasedLiteResponses++;
                  }
                  observed.deliveredAt = performance.now();
                }
                const body = args[1]?.body;
                if (typeof body === 'string' && String(args[0]).includes('executeHouseholdCommand')) {
                  try {
                    const request = JSON.parse(body).data;
                    if (request?.command === 'access.record-app-visit.v1') {
                      response.clone().json().then(result => observation.commands.push({ command: request.command, payload: request.payload,
                        completePaintAt: performance.getEntriesByName('household-account:startup:home:first-complete-paint')[0]?.startTime,
                        success: response.ok && ['succeeded', 'already-processed'].includes(result.result?.result?.kind) }));
                    }
                  } catch {}
                }
                return response;
              };
            })();
        """
    }
}

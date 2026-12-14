package com.household.account

import android.annotation.SuppressLint
import android.Manifest
import android.animation.ValueAnimator
import android.content.Intent
import android.content.ComponentName
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.ViewStub
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.RenderProcessGoneDetail
import android.widget.Button
import android.widget.LinearLayout
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.annotation.RequiresApi
import androidx.core.animation.doOnEnd
import androidx.core.content.ContextCompat
import androidx.core.view.doOnPreDraw
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withResumed
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.household.account.quickedit.QuickEditCoordinator
import com.household.account.quickedit.QuickEditCommandDelivery
import com.household.account.quickedit.QuickEditUpdateFeedbackBridge
import com.household.account.util.HouseholdPreferences
import com.household.account.paymentcapture.AndroidCaptureDelivery
import com.household.account.startup.FirstResumeRefreshGate
import com.household.account.startup.AppLaunchDurationClock
import com.household.account.startup.OneShotExecutionGate
import com.household.account.webhost.AndroidHostBridge
import com.household.account.webhost.TrustedWebOrigin
import com.household.account.webhost.NotificationListenerAccess
import com.household.account.service.CardNotificationListenerService
import kotlinx.coroutines.launch
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.CancellationException

class MainActivity : AppCompatActivity() {

    private val appLaunchDurationClock = AppLaunchDurationClock()
    private var webView: WebView? = null
    private var webMessageScope: CoroutineScope? = null
    private lateinit var permissionLayout: LinearLayout
    private val resumeRefreshGate = FirstResumeRefreshGate()
    private val webStartupGate = OneShotExecutionGate()
    private var webNavigationStarted = false
    private var rendererRecoveryJob: Job? = null
    private var lastRendererRecoveryAt = 0L
    private var lastTrustedUrl = TrustedWebOrigin.APP_URL
    private var pendingNavigation: Bundle? = null
    private val pushPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) connectStartupMoon()
        setContentView(R.layout.activity_main)

        permissionLayout = findViewById(R.id.permissionLayout)
        if (savedInstanceState?.getString("webEnvironmentVersion") == TrustedWebOrigin.ENVIRONMENT_VERSION) {
            savedInstanceState.getString("webRecoveryUrl")?.takeIf(TrustedWebOrigin::contains)?.let {
                lastTrustedUrl = it
            }
        }
        pendingNavigation = savedInstanceState?.takeIf {
            it.getString("webEnvironmentVersion") == TrustedWebOrigin.ENVIRONMENT_VERSION &&
                TrustedWebOrigin.contains(it.getString("webNavigationUrl"))
        }?.getBundle("webNavigation")
        if (BuildConfig.NOTIFICATION_DIAGNOSTICS) {
            com.household.account.service.NotificationDiagnostics.attach(this)
        }
        setupPermissionButtons()
        // 최초 실행은 Chromium 초기화보다 먼저 창의 겨울 배경을 한 프레임 그립니다.
        // 화면 재생성은 기존처럼 상태 복원 전에 WebView를 준비합니다.
        if (savedInstanceState == null) {
            findViewById<View>(R.id.container).doOnPreDraw { root ->
                root.post { if (!isFinishing && !isDestroyed) initializeWebView() }
            }
        } else {
            initializeWebView()
        }
        lifecycleScope.launch {
            try {
                repeatOnLifecycle(Lifecycle.State.STARTED) {
                    QuickEditCommandDelivery.updateFeedbackChanges(applicationContext).collect {
                        webView?.takeIf { TrustedWebOrigin.contains(it.url) }?.evaluateJavascript(
                            "window.dispatchEvent(new Event('${QuickEditUpdateFeedbackBridge.CHANGED_EVENT}'))",
                            null
                        )
                    }
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                // 로컬 표시 피드백이 불가능해도 기존 서버 구독/명령 전달은 계속합니다.
            }
        }
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun connectStartupMoon() {
        splashScreen.setOnExitAnimationListener { splash ->
            val icon = splash.iconView
            if (icon == null || icon.width == 0 || !ValueAnimator.areAnimatorsEnabled() || isFinishing || isDestroyed) {
                splash.remove()
                return@setOnExitAnimationListener
            }
            // 휴대폰 세로 배경의 달에 시스템 달을 포갠 뒤 창을 걷습니다.
            val portrait = splash.height > splash.width && resources.configuration.smallestScreenWidthDp < 600
            val dx = splash.width * .746f - (icon.x + icon.width / 2f)
            val dy = splash.height * .152f - (icon.y + icon.height / 2f)
            // 시스템이 잘라낸 아이콘 뷰 너비와 무관하게 벡터의 실제 달 지름(84dp)을 맞춥니다.
            val scale = splash.width * .116f / (84f * resources.displayMetrics.density)
            ValueAnimator.ofFloat(0f, 1f).apply {
                duration = if (portrait) 300L else 150L
                addUpdateListener {
                    val progress = it.animatedFraction
                    if (portrait) {
                        val move = (progress / .7f).coerceAtMost(1f)
                        icon.translationX = dx * move
                        icon.translationY = dy * move
                        icon.scaleX = 1f + (scale - 1f) * move
                        icon.scaleY = icon.scaleX
                    }
                    splash.alpha = if (portrait) ((1f - progress) / .3f).coerceAtMost(1f) else 1f - progress
                }
                doOnEnd { splash.remove() }
                start()
            }
        }
    }

    private fun initializeWebView() {
        val view = findViewById<ViewStub>(R.id.webViewStub).inflate() as WebView
        webView = view
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        setupWebView(view)
        appLaunchDurationClock.markWebViewReady()
        checkPermissionAndShowContent()
    }

    override fun onResume() {
        super.onResume()
        val shouldRefresh = resumeRefreshGate.shouldRefreshContent()
        if (webView == null && rendererRecoveryJob != null) {
            scheduleRendererRecovery()
        } else if (shouldRefresh && webView != null) {
            checkPermissionAndShowContent()
            webView?.takeIf { it.url != null }?.let { view ->
                view.evaluateJavascript(
                    "window.dispatchEvent(new Event('household-account:android-resume'))",
                    null
                )
            }
        }
        lifecycleScope.launch {
            QuickEditCoordinator.resumePending(applicationContext)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString("webEnvironmentVersion", TrustedWebOrigin.ENVIRONMENT_VERSION)
        outState.putString("webRecoveryUrl", lastTrustedUrl)
        webView?.takeIf { TrustedWebOrigin.contains(it.url) }?.let { view ->
            val navigation = Bundle()
            if (view.saveState(navigation) != null) {
                outState.putBundle("webNavigation", navigation)
                outState.putString("webNavigationUrl", view.url)
            }
        }
        super.onSaveInstanceState(outState)
    }

    override fun onDestroy() {
        super.onDestroy()
        webView?.let { releaseWebView(it) }
    }

    private fun releaseWebView(view: WebView, rendererGone: Boolean = false) {
        if (webView !== view) return
        webView = null
        webMessageScope?.cancel()
        webMessageScope = null
        // 종료된 renderer에는 추가 메시지나 stopLoading을 보내지 않습니다.
        if (!rendererGone) {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                WebViewCompat.removeWebMessageListener(view, AndroidHostBridge.OBJECT_NAME)
            }
            view.stopLoading()
        }
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    private fun handleRendererGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        if (webView !== view) return true
        // URL·가구·거래 내용은 기록하지 않습니다.
        Log.w("HouseholdWebView", "renderer_gone crashed=${detail.didCrash()}")
        releaseWebView(view, rendererGone = true)
        pendingNavigation = null
        webNavigationStarted = false
        // 백그라운드에서는 새 renderer를 만들지 않고 다음 onResume에서 복구합니다.
        scheduleRendererRecovery()
        return true
    }

    private fun scheduleRendererRecovery() {
        if (isFinishing || isDestroyed) return
        if (rendererRecoveryJob?.isActive == true) return
        rendererRecoveryJob = lifecycleScope.launch {
            // 정상적인 첫 복구는 즉시 실행하고, 연속 종료만 재생성 간격을 둡니다.
            delay((lastRendererRecoveryAt + 1_000L - SystemClock.uptimeMillis()).coerceAtLeast(0L))
            // onResume 본문에서는 Lifecycle이 아직 STARTED일 수 있습니다.
            lifecycle.withResumed {
                if (!isFinishing && webView == null) {
                    lastRendererRecoveryAt = SystemClock.uptimeMillis()
                    checkPermissionAndShowContent()
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView(view: WebView) {
        val messageScope = CoroutineScope(
            lifecycleScope.coroutineContext + SupervisorJob(lifecycleScope.coroutineContext[Job])
        )
        webMessageScope = messageScope
        val hostBridge = AndroidHostBridge(
            context = this,
            consumeAppLaunchDurationMillis = appLaunchDurationClock::consumeElapsedMillis,
            readAppLaunchTimings = appLaunchDurationClock::snapshotTimings
        )
        view.apply {
            // HTML 응답 전에는 창의 겨울 배경이 비칩니다. 웹 위를 가리는 뷰나 별도 타이머는 없습니다.
            setBackgroundColor(Color.TRANSPARENT)
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView, url: String?) {
                    if (webView !== view || url.isNullOrBlank() || url == "about:blank") return
                    // 로드 완료와 실제 그리기 준비 사이에는 창의 겨울 배경을 유지합니다.
                    view.postVisualStateCallback(0L, object : WebView.VisualStateCallback() {
                        override fun onComplete(requestId: Long) {
                            if (webView !== view || isDestroyed || view.url != url) return
                            view.setBackgroundColor(Color.WHITE)
                            window.setBackgroundDrawableResource(android.R.color.white)
                        }
                    })
                }

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean =
                    handleRendererGone(view, detail)

                override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                    if (webView === view && TrustedWebOrigin.contains(url)) lastTrustedUrl = url!!
                }

                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val target = request?.url?.toString() ?: return true
                    if (request.isForMainFrame && !TrustedWebOrigin.contains(target)) {
                        runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                        return true
                    }
                    return false
                }
            }
            webChromeClient = WebChromeClient()

            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
                loadWithOverviewMode = true
                useWideViewPort = true
                allowFileAccess = false
                allowContentAccess = false
                mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
            }
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(
                view,
                AndroidHostBridge.OBJECT_NAME,
                setOf(TrustedWebOrigin.APP_ORIGIN)
            ) { _, message, sourceOrigin, isMainFrame, replyProxy ->
                if (webView !== view || !isMainFrame || sourceOrigin.toString() != TrustedWebOrigin.APP_ORIGIN) return@addWebMessageListener
                messageScope.launch {
                    if (webView !== view) return@launch
                    val response = hostBridge.handle(message.data.orEmpty())
                    ensureActive()
                    if (webView === view) replyProxy.postMessage(response)
                }
            }
        }
    }

    private fun setupPermissionButtons() {
        findViewById<Button>(R.id.btnRequestPermission).setOnClickListener {
            openNotificationListenerSettings()
        }

        findViewById<Button>(R.id.btnRequestOverlayPermission)?.setOnClickListener {
            openOverlaySettings()
        }

        findViewById<Button>(R.id.btnCheckPermission).setOnClickListener {
            checkPermissionAndShowContent()
        }
    }

    private fun checkPermissionAndShowContent() {
        val hasNotificationPermission = isNotificationListenerEnabled()
        val hasOverlayPermission = isOverlayPermissionGranted()

        if (hasNotificationPermission && hasOverlayPermission) {
            showWebView()
        } else {
            showPermissionScreen()
            updatePermissionUI(hasNotificationPermission, hasOverlayPermission)
        }
    }

    private fun isOverlayPermissionGranted(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            Settings.canDrawOverlays(this)
        } else {
            true
        }
    }

    private fun updatePermissionUI(hasNotification: Boolean, hasOverlay: Boolean) {
        val btnNotification = findViewById<Button>(R.id.btnRequestPermission)
        btnNotification.isEnabled = !hasNotification
        btnNotification.text = if (hasNotification) "알림 권한 ✓" else "알림 접근 권한 설정"

        val btnOverlay = findViewById<Button>(R.id.btnRequestOverlayPermission)
        btnOverlay?.let {
            it.visibility = View.VISIBLE
            it.isEnabled = !hasOverlay
            it.text = if (hasOverlay) "오버레이 권한 ✓" else "다른 앱 위에 표시 권한 설정"
        }
    }

    private fun openOverlaySettings() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:$packageName")
            )
            startActivity(intent)
        }
    }

    private fun showWebView() {
        permissionLayout.visibility = View.GONE
        val view = webView ?: WebView(this).also {
            window.setBackgroundDrawableResource(R.drawable.startup_sky)
            it.id = R.id.webView
            it.layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            )
            webView = it
            setupWebView(it)
            findViewById<ViewGroup>(R.id.container).addView(it, 0)
        }
        view.visibility = View.VISIBLE

        if (!webNavigationStarted) {
            webNavigationStarted = true
            appLaunchDurationClock.markNavigationRequested()
            pendingNavigation?.let { view.restoreState(it) }
            pendingNavigation = null
            // WebView Firebase Auth가 남아 있으면 그 세션을 즉시 재사용합니다.
            // 세션이 없는 경우에만 Web이 Native bridge에 교환을 요청하므로 앱을
            // 열 때마다 Cloud Function을 선행 호출하지 않습니다.
            if (view.url == null) view.loadUrl(lastTrustedUrl)
        }

        if (!webStartupGate.tryEnter()) return
        requestPushPermissionOnceIfNeeded()

        val appContext = applicationContext
        AndroidCaptureDelivery.scheduleRetry(appContext) {
            HouseholdPreferences.snapshot(appContext)?.memberName?.isNotEmpty() == true
        }
    }

    /** 푸시 권한은 편의 기능이므로 알림 수집/QuickEdit 필수 권한 판정과 분리합니다. */
    private fun requestPushPermissionOnceIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) return
        val preferences = getSharedPreferences("android_permission_prompts", MODE_PRIVATE)
        if (preferences.getBoolean("postNotificationsRequested", false)) return
        preferences.edit().putBoolean("postNotificationsRequested", true).apply()
        pushPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun showPermissionScreen() {
        webView?.visibility = View.GONE
        permissionLayout.visibility = View.VISIBLE
    }

    private fun isNotificationListenerEnabled(): Boolean {
        val flat = Settings.Secure.getString(contentResolver, "enabled_notification_listeners")
        return NotificationListenerAccess.isEnabled(flat, ComponentName(this, CardNotificationListenerService::class.java))
    }

    private fun openNotificationListenerSettings() {
        startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val view = webView
        if (view?.visibility == View.VISIBLE && view.canGoBack()) {
            view.goBack()
        } else {
            super.onBackPressed()
        }
    }
}

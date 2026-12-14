package com.household.account.startup

import android.content.res.Configuration
import android.os.SystemClock
import android.view.View
import android.webkit.WebView
import androidx.core.view.doOnPreDraw
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.household.account.util.HouseholdPreferences
import com.household.account.webhost.TrustedWebOrigin

/** 첫 실행에서만 로컬 그림을 보여 주고, 준비된 웹 본문으로 한 번 전환합니다. */
internal class StartupPresentation(private val layout: StartupLayout) {
    private val context = layout.context.applicationContext
    private var startedAt: Long? = null
    private var script: ScriptHandler? = null
    private var activeView: WebView? = null
    private val revealOnBridgeFailure = Runnable { activeView?.let { contentReady(it) } }

    init {
        layout.visibility = View.GONE
    }

    fun show() {
        if (layout.visibility == View.VISIBLE) return
        val config = layout.resources.configuration
        val scene = when {
            config.orientation == Configuration.ORIENTATION_LANDSCAPE -> "wide"
            config.smallestScreenWidthDp >= 600 -> "tablet"
            else -> "night"
        }
        val art = StartupArtworkCache(context).read(scene)
        val name = runCatching { HouseholdPreferences.snapshot(context)?.householdName }.getOrNull()
        layout.bind(name, art?.first, art?.second)
        layout.visibility = View.VISIBLE
        layout.doOnPreDraw { startedAt = SystemClock.elapsedRealtime() }
    }

    fun startNavigation(view: WebView) {
        show()
        activeView = view
        view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            val elapsed = startedAt?.let { SystemClock.elapsedRealtime() - it } ?: 0L
            script = WebViewCompat.addDocumentStartJavaScript(view,
                "if(window.top===window) window.__HOUSEHOLD_STARTUP_ELAPSED_MS__=$elapsed;",
                setOf(TrustedWebOrigin.APP_ORIGIN))
        }
    }

    /** 구 문서나 오류 화면이 현재 앱의 준비 신호를 보낼 때까지 가려지지 않게 합니다. */
    fun onDocumentVisible(view: WebView) {
        if (activeView !== view) return
        script?.remove()
        script = null
        view.evaluateJavascript("""
            typeof window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ === 'number' &&
              (!document.body ||
                !!document.querySelector('[data-startup-screen][data-startup-handoff="elapsed-v1"]:not([data-startup-mode="admin"])'))
        """.trimIndent()) { waiting ->
            if (activeView !== view) return@evaluateJavascript
            if (waiting != "true") {
                contentReady(view)
            } else {
                // 웹의 20초 홈 오류 경계까지 지난 뒤에도 준비 메시지가 유실되면 실제 문서를 노출합니다.
                layout.removeCallbacks(revealOnBridgeFailure)
                layout.postDelayed(revealOnBridgeFailure, 25_000L)
            }
        }
    }

    fun readyCallback(view: WebView): (() -> Unit)? =
        if (activeView === view) ({ contentReady(view) }) else null

    private fun contentReady(view: WebView) {
        if (activeView !== view) return
        view.postVisualStateCallback(0L, object : WebView.VisualStateCallback() {
            override fun onComplete(requestId: Long) {
                if (activeView === view) hide(fade = true)
            }
        })
    }

    fun hide(rendererGone: Boolean = false, fade: Boolean = false) {
        layout.removeCallbacks(revealOnBridgeFailure)
        if (!rendererGone) {
            script?.remove()
            activeView?.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
        }
        activeView = null
        script = null
        startedAt = null
        layout.release(fade)
    }
}

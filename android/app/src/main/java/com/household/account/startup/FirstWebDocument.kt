package com.household.account.startup

import android.webkit.WebView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.household.account.webhost.TrustedWebOrigin

/** 웹은 처음부터 표시합니다. 첫 문서의 준비 신호는 업데이트 창만 기다리게 합니다. */
internal class FirstWebDocument(private val onReady: () -> Unit) {
    private var active: WebView? = null
    private var script: ScriptHandler? = null
    private val timeout = Runnable { active?.let(::finish) }
    val pending get() = active != null

    fun startNavigation(view: WebView) {
        active = view
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            // 웹 탐색 전의 표시 시간은 0입니다. 첫 문서가 performance.now()로 자신의 로딩 시간을 계산합니다.
            script = WebViewCompat.addDocumentStartJavaScript(view,
                "if(window.top===window) window.__HOUSEHOLD_STARTUP_ELAPSED_MS__=0;",
                setOf(TrustedWebOrigin.APP_ORIGIN))
        }
    }

    fun onDocumentVisible(view: WebView) {
        if (active !== view) return
        script?.remove()
        script = null
        view.evaluateJavascript("""
            typeof window.__HOUSEHOLD_STARTUP_ELAPSED_MS__ === 'number' &&
              (!document.body ||
                !!document.querySelector('[data-startup-screen][data-startup-handoff="elapsed-v1"]:not([data-startup-mode="admin"])'))
        """.trimIndent()) { waiting ->
            if (active !== view) return@evaluateJavascript
            if (waiting != "true") finish(view)
            else {
                // 웹의 20초 오류 처리 이후에도 신호가 없으면 업데이트를 계속 진행합니다.
                view.removeCallbacks(timeout)
                view.postDelayed(timeout, 25_000L)
            }
        }
    }

    fun readyCallback(view: WebView): (() -> Unit)? = if (active === view) ({ finish(view) }) else null

    fun finish(view: WebView) {
        if (active !== view) return
        cancel()
        onReady()
    }

    fun cancel(rendererGone: Boolean = false) {
        active?.removeCallbacks(timeout)
        if (!rendererGone) script?.remove()
        script = null
        active = null
    }
}

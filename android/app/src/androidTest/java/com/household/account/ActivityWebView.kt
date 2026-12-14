package com.household.account

import android.os.SystemClock
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario

/** 첫 프레임 뒤에 생성되는 실제 WebView만 기다립니다. 문서 로드는 각 검사가 관측합니다. */
internal fun ActivityScenario<MainActivity>.awaitWebView(): WebView {
    val deadline = SystemClock.elapsedRealtime() + 5_000
    do {
        var view: WebView? = null
        onActivity { view = it.findViewById(R.id.webView) }
        view?.let { return it }
        SystemClock.sleep(16)
    } while (SystemClock.elapsedRealtime() < deadline)
    throw AssertionError("첫 화면 이후 WebView가 생성되지 않았습니다.")
}

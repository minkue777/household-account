package com.household.account

import android.webkit.WebView
import androidx.test.core.app.ActivityScenario

internal fun ActivityScenario<MainActivity>.requireWebView(): WebView {
    lateinit var view: WebView
    onActivity { view = it.findViewById(R.id.webView) }
    return view
}

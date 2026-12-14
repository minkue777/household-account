package com.household.account.update

import android.os.SystemClock
import android.view.MotionEvent
import android.view.ViewConfiguration
import androidx.test.core.app.ActivityScenario
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.Espresso.pressBack
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.assertion.ViewAssertions.doesNotExist
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.RootMatchers.isDialog
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.matcher.ViewMatchers.isEnabled
import androidx.test.espresso.matcher.ViewMatchers.withId
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.household.account.MainActivity
import com.household.account.R
import org.hamcrest.CoreMatchers.anyOf
import org.hamcrest.CoreMatchers.containsString
import org.hamcrest.CoreMatchers.not
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RequiredUpdateDialogTest {
    @Test
    fun keepsUpdateRequiredAfterBackOutsideTapAndInstallRetry() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var dialog: RequiredUpdateDialog
            var requests = 0
            scenario.onActivity { activity ->
                dialog = RequiredUpdateDialog(activity, "99.0.1") { requests++ }
                dialog.show()
                dialog.render(allowed = false, installing = false, failed = false)
            }
            try {
                fun action() = onView(withId(R.id.updateAction)).inRoot(isDialog())
                onView(withId(R.id.updateVersion)).inRoot(isDialog())
                    .check(matches(withText(containsString("99.0.1"))))
                onView(anyOf(withText("나중에"), withText("취소"), withText("닫기")))
                    .inRoot(isDialog()).check(doesNotExist())
                pressBack()
                scenario.onActivity { activity ->
                    assertTrue(dialog.isShowing)
                    // 실제 창 바깥을 누를 때 전달되는 로컬 좌표로 닫힘 여부를 검사합니다.
                    val outside = -ViewConfiguration.get(activity).scaledWindowTouchSlop - 1f
                    val now = SystemClock.uptimeMillis()
                    val event = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, outside, outside, 0)
                    try {
                        dialog.dispatchTouchEvent(event)
                    } finally {
                        event.recycle()
                    }
                    assertTrue(dialog.isShowing)
                    assertEquals(0, requests)
                }

                action().check(matches(withText("설치 허용하기"))).perform(click())
                scenario.onActivity {
                    assertEquals(1, requests)
                    assertTrue(dialog.isShowing)
                    dialog.render(allowed = true, installing = false, failed = false)
                }
                action().check(matches(withText("지금 업데이트"))).perform(click())
                scenario.onActivity {
                    assertEquals(2, requests)
                    assertTrue(dialog.isShowing)
                    dialog.render(allowed = true, installing = true, failed = false)
                }
                action().check(matches(not(isEnabled())))
                scenario.onActivity {
                    dialog.render(allowed = true, installing = false, failed = true)
                }
                action().check(matches(withText("다시 시도"))).check(matches(isEnabled())).perform(click())
                scenario.onActivity {
                    assertEquals(3, requests)
                    assertTrue(dialog.isShowing)
                    dialog.render(allowed = false, installing = false, failed = true)
                }
                action().check(matches(isDisplayed())).check(matches(withText("설치 허용하기")))
            } finally {
                scenario.onActivity { dialog.dismiss() }
            }
        }
    }
}

package com.household.account.service

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NotificationDiagnosticsTest {
    @After fun clear() = NotificationDiagnostics.stop()

    @Test fun onlyCollectsDuringAnExplicitSessionAndIgnoresDelayedRepliesAfterStop() {
        val log = NotificationDiagnostics
        log.stop()
        assertNull(log.record("unknown.app", 1) { error("꺼져 있을 때 본문 접근") })
        log.start()
        val entry = checkNotNull(log.record("unknown.app", 1) { "" })
        entry.update("미지원 앱")
        assertTrue(log.summary().contains("unknown.app"))
        assertTrue(log.summary().contains("미지원 앱"))
        log.stop()
        assertEquals("", log.summary())
        log.start()
        checkNotNull(log.record("other.app", 2) { "" }).update("기기 필터에서 제외")
        entry.update("늦은 응답")
        assertTrue(log.summary().contains("기기 필터에서 제외"))
        assertFalse(log.summary().contains("늦은 응답"))
        assertFalse(log.summary().contains("unknown.app"))
    }
}

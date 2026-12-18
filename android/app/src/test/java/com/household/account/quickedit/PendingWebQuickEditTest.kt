package com.household.account.quickedit

import com.household.account.paymentcapture.CaptureSessionScope
import com.household.account.session.NativeSession
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

class PendingWebQuickEditTest {
    private val session = NativeSession("uid", CaptureSessionScope("home", "member", 4))

    @Test fun `기기 설정 해제나 회원 전환 중에는 편집을 시작하지 않는다`() = runTest {
        for (current in listOf(
            session.copy(transitioning = true), session.copy(uid = "other"),
            session.copy(scope = session.scope.copy(sessionGeneration = 5)),
            session.copy(scope = session.scope.copy(memberId = "other"))
        )) {
            requestWebQuickEdit(session, { current }, { true }, { true }, { error("launch") }, { error("alert") })
        }
        requestWebQuickEdit(session, { session }, { false }, { true }, { error("launch") }, { error("alert") })
    }

    @Test fun `다른 앱 위에 표시할 수 없거나 직접 열기가 차단되면 알림만 남긴다`() = runTest {
        val calls = mutableListOf<String>()
        requestWebQuickEdit(session, { session }, { true }, { false }, { calls += "open" }, { calls += "tap" })
        requestWebQuickEdit(session, { session }, { true }, { true }, { throw SecurityException() }, { calls += "tap" })
        requestWebQuickEdit(session, { session }, { true }, { true }, { calls += "blocked" }, { calls += "tap" })
        assertEquals(listOf("tap", "tap", "blocked", "tap"), calls)
    }

    @Test fun `웹 화면이 열렸거나 시작 중 세션이 바뀌면 뒤늦은 알림을 보내지 않는다`() = runTest {
        var visible = false
        requestWebQuickEdit(session, { session }, { !visible }, { true }, { visible = true }, { error("alert") })
        assertEquals(true, visible)
        var current = session
        requestWebQuickEdit(session, { current }, { true }, { true },
            { current = session.copy(uid = null) }, { error("alert") })
    }
}

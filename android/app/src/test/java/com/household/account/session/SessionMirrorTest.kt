package com.household.account.session

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class SessionMirrorTest {
    private class Store(var value: SessionMirrorState = SessionMirrorState()) : SessionMirrorStore {
        var failNextCommit = false
        var writes = 0
        override fun load() = SessionMirrorJson.decode(SessionMirrorJson.encode(value))
        override fun replace(state: SessionMirrorState) {
            if (failNextCommit) { failNextCommit = false; error("storage failed") }
            writes++
            value = SessionMirrorJson.decode(SessionMirrorJson.encode(state))
        }
    }

    @Test fun `알림은 수신 계정의 첫 소속 복구만 허용하고 전환 도중과 재로그인은 차단한다`() = runTest {
        val mirror = SessionMirror(Store())
        val initial = mirror.sessionFor("u")
        val anonymous = mirror.sessionFor(null)
        var changing: NativeSession? = null
        mirror.replace("a", "m", "A") { changing = mirror.sessionFor("u") }
        val member = mirror.sessionFor("u")
        assertTrue(initial.canDeliverTo(member))
        assertTrue(member.canDeliverTo(member))
        assertFalse(anonymous.canDeliverTo(member))
        assertFalse(changing!!.canDeliverTo(member))
        assertFalse(member.canDeliverTo(mirror.sessionFor("other")))
        mirror.clear {}
        mirror.replace("a", "m", "A") {}
        assertFalse(initial.canDeliverTo(mirror.sessionFor("u")))
        assertFalse(member.canDeliverTo(mirror.sessionFor("u")))
        mirror.replace("b", "n", "B") {}
        assertFalse(member.canDeliverTo(mirror.sessionFor("u")))
    }

    @Test fun `가구명 조회 도중 로그아웃하면 늦은 응답은 새 세션을 만들거나 지우지 못한다`() = runTest {
        val mirror = SessionMirror(Store())
        mirror.replace("a", "m", "A") {}
        val atRequest = mirror.sessionFor("u")
        val ready = CompletableDeferred<Unit>()
        val response = async(start = CoroutineStart.UNDISPATCHED) {
            ready.await()
            NativeMembershipResolver.commitIfCurrent(atRequest, { mirror.sessionFor("u") }) {
                error("로그아웃 전 응답으로 저장하면 안 됩니다")
            }
        }
        NativeMembershipResolver.clearForLogout { mirror.clear {} }
        mirror.replace("b", "n", "B") {}
        ready.complete(Unit)
        assertEquals(NativeMembershipResolution.Failed("SESSION_SCOPE_MISMATCH", false), response.await())
        assertEquals("b", mirror.snapshot()?.householdId)
    }

    @Test fun failedTransitionStartLeavesPreviousMemberAndPendingWorkIntact() = runTest {
        val store = Store()
        val mirror = SessionMirror(store)
        val previous = mirror.replace("house", "member-a", "A") {}
        store.failNextCommit = true
        val result = runCatching {
            mirror.replace("house", "member-b", "B") { fail("purge before durable transition") }
        }
        assertTrue(result.exceptionOrNull() is IllegalStateException)
        assertEquals(previous, mirror.snapshot())
        assertEquals(previous, SessionMirror(store).snapshot())
    }

    @Test fun failedLogoutPurgeAndRollbackNeverExposeAnUncertainMemberAfterRestart() = runTest {
        val store = Store()
        val mirror = SessionMirror(store)
        val old = mirror.replace("house", "member-a", "A") {}
        val result = runCatching {
            mirror.clear {
                store.failNextCommit = true
                error("purge failed")
            }
        }
        assertTrue(result.isFailure)
        assertNull(mirror.snapshot())
        val restarted = SessionMirror(store)
        assertNull(restarted.snapshot())
        val interrupted = restarted.sessionFor("u")
        assertEquals("u", interrupted.uid)
        assertFalse(interrupted.scope.isUsable)
        var cleaned = false
        val recovered = restarted.replace("house", "member-a", "A") {
            assertNull(it)
            cleaned = true
        }
        assertTrue(cleaned)
        assertFalse(interrupted.canDeliverTo(restarted.sessionFor("u")))
        assertTrue(recovered.generation > old.generation)
        assertEquals(recovered, SessionMirror(store).snapshot())
    }

    @Test fun concurrentLogoutWaitsForMemberSwitchAndPurgesTheNewMember() = runTest {
        val store = Store()
        val mirror = SessionMirror(store)
        val first = mirror.replace("house", "member-a", "A") {}
        val release = CompletableDeferred<Unit>()
        val purged = mutableListOf<SessionMirrorSnapshot?>()
        val switch = async(start = CoroutineStart.UNDISPATCHED) {
            mirror.replace("house", "member-b", "B") {
                purged += it
                release.await()
            }
        }
        val logout = async(start = CoroutineStart.UNDISPATCHED) { mirror.clear { purged += it } }
        assertFalse(logout.isCompleted)
        assertNull(mirror.snapshot())
        release.complete(Unit)
        val second = switch.await()
        logout.await()
        assertEquals(listOf(first, second), purged)
        assertTrue(second.generation > first.generation)
        assertTrue(mirror.generation() > second.generation)
        assertNull(mirror.snapshot())
        assertNull(SessionMirror(store).snapshot())
    }

    @Test fun newActorIsInvisibleUntilPurgeCompletesAndFailureRetainsPreviousActor() = runTest {
        val store = Store()
        val mirror = SessionMirror(store) { 10L }
        val previous = mirror.replace("h1", "m1", "name") { }
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val change = async { runCatching { mirror.replace("h2", "m2", "other") {
            assertEquals(previous, it)
            entered.complete(Unit)
            release.await()
            error("purge failed")
        } } }
        entered.await()
        assertNull(mirror.snapshot())
        assertNotNull(store.value.transition)
        release.complete(Unit)
        assertTrue(change.await().isFailure)
        assertEquals(previous, mirror.snapshot())
        assertNull(store.value.transition)
    }

    @Test fun processDeathAfterPurgeBeforeCommitRecoversWithoutEitherActor() = runTest {
        val store = Store()
        val mirror = SessionMirror(store) { 10L }
        mirror.replace("h1", "m1", "name") { }
        try {
            mirror.replace("h2", "m2", "other") { store.failNextCommit = true }
            fail("commit must fail")
        } catch (_: IllegalStateException) { }
        assertNotNull(store.value.transition)
        val restarted = SessionMirror(store)
        assertNull(restarted.snapshot())
        var purged = false
        val restored = restarted.replace("h2", "m2", "other") { purged = true }
        assertTrue(purged)
        assertEquals(restored, restarted.snapshot())
        assertNull(store.value.transition)
    }

    @Test fun `복귀 후 동일 소속은 다시 쓰지 않고 이름이 바뀔 때만 변경 시각을 갱신한다`() = runTest {
        val store = Store()
        var now = 10L
        val first = SessionMirror(store) { now }.replace("h", "m", "멤버", "가구") {}
        val writes = store.writes
        val restored = SessionMirror(store) { now }
        suspend fun refresh(member: String, household: String?) = restored.replace("h", "m", member, household) {
            fail("동일한 소속의 자료를 폐기하면 안 됩니다")
        }
        now = 20L
        assertEquals(first, refresh("멤버", "가구"))
        assertEquals(writes, store.writes)
        val renamed = refresh("새 이름", "가구")
        assertEquals(first.copy(memberName = "새 이름", updatedAtEpochMillis = now), renamed)
        now = 30L
        assertEquals(renamed.copy(householdName = null, updatedAtEpochMillis = now), refresh("새 이름", null))
        now = 40L
        refresh("새 이름", null)
        assertEquals(writes + 2, store.writes)
        assertEquals(restored.snapshot(), SessionMirror(store).snapshot())
    }

    @Test fun `미완료 전환은 이름과 소속이 이전과 같아도 폐기와 복구를 생략하지 않는다`() = runTest {
        val store = Store()
        val mirror = SessionMirror(store)
        val first = mirror.replace("h", "m", "멤버", "가구") {}
        assertTrue(runCatching { mirror.clear { store.failNextCommit = true } }.isFailure)
        assertNotNull(store.value.transition)
        var cleaned = false
        val restored = mirror.replace("h", "m", "멤버", "가구") { cleaned = true }
        assertTrue(cleaned)
        assertTrue(restored.generation > first.generation)
        assertNull(store.value.transition)
        assertEquals(restored, SessionMirror(store).snapshot())
    }

    @Test fun nameChangeKeepsStableGenerationAndLogoutPurgesBeforeClearing() = runTest {
        val mirror = SessionMirror(Store()) { 10L }
        val first = mirror.replace("h", "m", "old", "별빛달빛네") { }
        val renamed = mirror.replace("h", "m", "new", "푸른하늘네") { fail("same actor must not purge") }
        assertEquals(first.generation, renamed.generation)
        assertEquals("푸른하늘네", renamed.householdName)
        mirror.clear { previous ->
            assertEquals(renamed, previous)
            assertNull(mirror.snapshot())
        }
        assertNull(mirror.snapshot())
        assertTrue(mirror.generation() > first.generation)
    }

    @Test fun householdNameIsOptionalInOldSnapshotsAndNeverBorrowedByAnotherSession() = runTest {
        val store = Store()
        val mirror = SessionMirror(store)
        val first = mirror.replace("h1", "m1", "member", "별빛달빛네") { }
        assertEquals("별빛달빛네", SessionMirror(store).snapshot()?.householdName)
        val oldJson = org.json.JSONObject(SessionMirrorJson.encode(store.value)).apply {
            getJSONObject("snapshot").remove("householdName")
        }
        assertEquals(first.copy(householdName = null), SessionMirrorJson.decode(oldJson.toString()).snapshot)

        val oldResponse = mirror.replace("h1", "m1", "member") { fail("same actor must not purge") }
        assertNull(oldResponse.householdName)
        mirror.replace("h1", "m1", "member", "별빛달빛네") { }
        val switched = mirror.replace("h2", "m2", "other") {
            assertNull(mirror.snapshot())
        }
        assertNull(switched.householdName)
        assertNull(SessionMirror(store).snapshot()?.householdName)
    }

    @Test fun authoritativeHouseholdNameMustMatchTheResolvedMembership() {
        fun response(id: String, name: Any?) = mapOf("household" to mapOf("id" to id, "name" to name))
        assertEquals("별빛달빛네", NativeMembershipResolver.householdName(response("h", " 별빛달빛네 "), "h"))
        assertNull(NativeMembershipResolver.householdName(response("other", "푸른하늘네"), "h"))
        assertNull(NativeMembershipResolver.householdName(emptyMap<String, Any>(), "h"))
        assertNull(NativeMembershipResolver.householdName(response("h", "  "), "h"))
        assertNull(NativeMembershipResolver.householdName(response("h", 42), "h"))
    }
}

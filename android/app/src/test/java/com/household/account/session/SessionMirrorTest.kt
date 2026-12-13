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
        override fun load() = SessionMirrorJson.decode(SessionMirrorJson.encode(value))
        override fun replace(state: SessionMirrorState) {
            if (failNextCommit) { failNextCommit = false; error("storage failed") }
            value = SessionMirrorJson.decode(SessionMirrorJson.encode(state))
        }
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
        var cleaned = false
        val recovered = restarted.replace("house", "member-a", "A") {
            assertNull(it)
            cleaned = true
        }
        assertTrue(cleaned)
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

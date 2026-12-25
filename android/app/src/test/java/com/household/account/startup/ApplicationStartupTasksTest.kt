package com.household.account.startup

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.Rule
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class ApplicationStartupTasksTest {
    @get:Rule val files = TemporaryFolder()

    @Test
    fun `기존 버전의 시작 그림 두 파일만 반복 정리한다`() {
        files.newFile("startup-artwork-v1.bin")
        files.newFile("startup-artwork-v1.bin.pending")
        val keep = files.newFile("app-data")
        keep.writeText("keep")

        repeat(2) { removeLegacyStartupArtwork(files.root) }

        assertEquals(listOf(keep), files.root.listFiles()!!.toList())
        assertEquals("keep", keep.readText())
    }

    @Test
    fun `FCM 차단은 먼저 실행하고 QuickEdit 복구는 지연한다`() =
        runTest {
            val events = mutableListOf<String>()
            scheduleApplicationStartupTasks(
                scope = this,
                quickEditRecoveryDelayMillis = 1_000L,
                enforceFcmDeliveryGate = { events += "fcm-gate" },
                resumeQuickEditOutbox = { events += "quick-edit-recovery" }
            )

            runCurrent()

            assertEquals(listOf("fcm-gate"), events)

            advanceTimeBy(999L)
            runCurrent()
            assertEquals(listOf("fcm-gate"), events)

            advanceTimeBy(1L)
            runCurrent()
            assertEquals(listOf("fcm-gate", "quick-edit-recovery"), events)
        }

    @Test
    fun `FCM 차단 실패가 지연된 QuickEdit 복구를 취소하지 않는다`() = runTest {
        var recovered = false
        scheduleApplicationStartupTasks(
            scope = this,
            quickEditRecoveryDelayMillis = 1_000L,
            enforceFcmDeliveryGate = { error("package manager unavailable") },
            resumeQuickEditOutbox = { recovered = true }
        )

        advanceTimeBy(1_000L)
        runCurrent()

        assertTrue(recovered)
    }
}

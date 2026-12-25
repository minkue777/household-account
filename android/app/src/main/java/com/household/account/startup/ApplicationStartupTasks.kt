package com.household.account.startup

import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** 2.1.10 이하에서 생성한 전용 그림만 정리합니다. */
internal fun removeLegacyStartupArtwork(directory: File) {
    directory.resolve("startup-artwork-v1.bin").delete()
    directory.resolve("startup-artwork-v1.bin.pending").delete()
}

/**
 * 앱 프로세스마다 한 번만 FCM 전달 차단과 QuickEdit outbox 복구를 예약합니다.
 *
 * 전달하는 scope는 메인 스레드가 아닌 백그라운드 dispatcher를 사용해야 합니다.
 */
internal fun scheduleApplicationStartupTasks(
    scope: CoroutineScope,
    quickEditRecoveryDelayMillis: Long,
    enforceFcmDeliveryGate: () -> Unit,
    resumeQuickEditOutbox: () -> Unit
) = scope.launch {
    runBestEffort(enforceFcmDeliveryGate)
    delay(quickEditRecoveryDelayMillis)
    runBestEffort(resumeQuickEditOutbox)
}

private inline fun runBestEffort(block: () -> Unit) {
    try {
        block()
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        // 다음 프로세스 시작 또는 이미 예약된 Worker가 복구를 다시 시도합니다.
    }
}

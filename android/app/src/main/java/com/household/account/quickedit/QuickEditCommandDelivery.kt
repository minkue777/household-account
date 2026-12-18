package com.household.account.quickedit

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.await
import com.household.account.MainActivity
import com.household.account.R
import com.household.account.ledger.CallableHouseholdCommandClient
import com.household.account.ledger.HouseholdCommandEnvelopeV1
import com.household.account.ledger.NativeQuickEditGrant
import com.household.account.paymentcapture.CaptureSessionScope
import com.household.account.server.FirebaseAuthenticatedCallableGateway
import com.household.account.util.HouseholdPreferences
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.StateFlow

sealed interface QuickEditCommandEnqueueResult {
    data object Accepted : QuickEditCommandEnqueueResult
    data class Rejected(val code: String) : QuickEditCommandEnqueueResult {
        val message: String
            get() = if (code == "QUICK_EDIT_WORK_SCHEDULE_FAILED") {
                "요청을 기기에 저장했습니다. 전송 예약에 실패했지만 나중에 자동으로 전송될 수 있습니다."
            } else {
                "빠른 편집을 안전하게 저장하지 못했습니다. 다시 시도해 주세요"
            }
    }
}

object QuickEditCommandDelivery {
    @Volatile
    private var outboxInstance: QuickEditCommandOutbox? = null
    private val deliveryScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val deliveryLifecycle = QuickEditCommandDeliveryLifecycle()

    private fun outbox(context: Context): QuickEditCommandOutbox =
        outboxInstance ?: synchronized(this) {
            outboxInstance ?: QuickEditCommandOutbox(
                AndroidKeystoreQuickEditCommandOutboxStore(context.applicationContext)
            ).also { outboxInstance = it }
        }

    /**
     * 암호화 outbox commit과 WorkManager 영속 예약까지만 기다립니다. 서버 응답은 기다리지 않습니다.
     */
    suspend fun enqueueAndDispatch(
        context: Context,
        expectedScope: CaptureSessionScope,
        transactionId: String,
        envelope: HouseholdCommandEnvelopeV1,
        requiresNativeQuickEdit: Boolean = false
    ): QuickEditCommandEnqueueResult {
        val applicationContext = context.applicationContext
        val enqueueResult = deliveryLifecycle.admit(
            currentScope = { currentScope(applicationContext) },
            expectedScope = expectedScope,
            transactionId = transactionId,
            envelope = envelope,
            persist = { scope, storedTransactionId, storedEnvelope ->
                withContext(Dispatchers.IO) {
                    // Intent에 담지 않은 권한은 현재 세션에서 표시 중인 거래에 한해 읽습니다.
                    val command = if (requiresNativeQuickEdit) {
                        val token = QuickEditCoordinator.activeNativeSnapshot(applicationContext, scope, storedTransactionId)
                            ?.nativeQuickEdit ?: return@withContext false
                        storedEnvelope.copy(nativeQuickEdit = NativeQuickEditGrant(token, scope.memberId))
                    } else storedEnvelope
                    outbox(applicationContext).enqueue(
                        scope,
                        storedTransactionId,
                        command
                    )
                }
            },
            reserveDelivery = { scheduleRetry(applicationContext) }
        )
        if (enqueueResult !is QuickEditCommandEnqueueResult.Accepted) return enqueueResult

        withContext(Dispatchers.IO) {
            runCatching { outbox(applicationContext).acceptUpdateFeedback(expectedScope) }
        }
        deliveryScope.launch { flush(applicationContext) }
        return QuickEditCommandEnqueueResult.Accepted
    }

    /** Process가 outbox commit 뒤 종료됐어도 저장된 envelope 전달을 다시 예약합니다. */
    fun resumePending(context: Context) {
        val applicationContext = context.applicationContext
        deliveryScope.launch {
            try {
                deliveryLifecycle.runExclusive {
                    val scope = currentScope(applicationContext)
                    val remaining = notifyAndCheckPending(applicationContext, scope)
                    if (remaining.requiresWorkerRetry) {
                        scheduleRecovery(applicationContext)
                        if (remaining.pendingCount > 0) outbox(applicationContext).acceptUpdateFeedback(scope)
                    }
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                // 다음 application 시작 또는 이미 예약된 Worker가 다시 복구한다.
            }
        }
    }

    suspend fun flush(context: Context): QuickEditCommandFlushOutcome {
        val applicationContext = context.applicationContext
        // 서버 왕복은 session lifecycle lock 밖에서 수행한다. outbox 자체 delivery mutex가
        // purge와 전송을 직렬화하므로, 느린 네트워크가 다음 QuickEdit 로컬 접수를 막지 않는다.
        outbox(applicationContext).deliverPending(
            currentScope = currentScope(applicationContext),
            client = CallableHouseholdCommandClient(FirebaseAuthenticatedCallableGateway())
        )

        return deliveryLifecycle.runExclusive {
            notifyAndCheckPending(applicationContext, currentScope(applicationContext))
        }
    }

    suspend fun purgeForSessionTransition(context: Context, previousScope: CaptureSessionScope? = currentScope(context)) =
        deliveryLifecycle.purge(
            currentScope = { previousScope ?: currentScope(context) },
            clearOutbox = { outbox(context).purgeForSessionTransition() },
            cancelDelivery = {
                WorkManager.getInstance(context).cancelUniqueWork(WORK_NAME).await()
            }
        )

    suspend fun resumeAfterFailedTransition(scope: CaptureSessionScope) =
        deliveryLifecycle.resumeAfterFailedTransition(scope)

    private suspend fun scheduleRetry(context: Context) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            WORK_NAME,
            ExistingWorkPolicy.APPEND_OR_REPLACE,
            retryRequest()
        ).await()
    }

    private suspend fun scheduleRecovery(context: Context) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            WORK_NAME,
            ExistingWorkPolicy.KEEP,
            retryRequest()
        ).await()
    }

    private fun retryRequest() = OneTimeWorkRequestBuilder<QuickEditCommandDeliveryWorker>()
        .setConstraints(
            Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
        )
        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.MINUTES)
        .build()

    private suspend fun notifyAndCheckPending(
        context: Context,
        scope: CaptureSessionScope
    ): QuickEditCommandFlushOutcome {
        val box = outbox(context)
        val pending = box.pendingOutcome(scope)
        if (pending.failureNotificationPendingCount == 0) return pending
        var changed = false
        pending.failuresAwaitingNotification.forEach { entry ->
            if (QuickEditNotifications.show(context, entry)) {
                box.markFailureNotificationDelivered(entry.envelope.commandId)
                changed = true
            }
        }
        if (box.hasUnrecoverableLossNotificationPending() && QuickEditNotifications.showUnrecoverableLoss(context)) {
            box.acknowledgeUnrecoverableLossNotification()
            changed = true
        }
        return if (changed) box.pendingOutcome(scope) else pending
    }

    private fun currentScope(context: Context) = HouseholdPreferences.currentScope(context)

    fun updateFeedbackChanges(context: Context): StateFlow<Long> = outbox(context).updateFeedbackChanges

    suspend fun updateFeedback(context: Context, scope: CaptureSessionScope): List<QuickEditUpdateFeedback> =
        withContext(Dispatchers.IO) {
            check(isCurrentSession(context, scope)) { "SESSION_SCOPE_MISMATCH" }
            outbox(context).updateFeedback(scope).also {
                check(isCurrentSession(context, scope)) { "SESSION_SCOPE_MISMATCH" }
            }
        }

    suspend fun acknowledgeUpdateFeedback(context: Context, scope: CaptureSessionScope, commandIds: Set<String>) =
        withContext(Dispatchers.IO) {
            check(isCurrentSession(context, scope)) { "SESSION_SCOPE_MISMATCH" }
            outbox(context).acknowledgeUpdateFeedback(scope, commandIds)
            check(isCurrentSession(context, scope)) { "SESSION_SCOPE_MISMATCH" }
        }

    fun isCurrentSession(context: Context, expectedScope: CaptureSessionScope): Boolean =
        QuickEditCommandDeliveryLifecycle.isCurrentSession(expectedScope, currentScope(context))

    private const val WORK_NAME = "quick-edit-command-delivery.v1"
}

class QuickEditCommandDeliveryWorker(
    appContext: Context,
    workerParams: WorkerParameters
) : CoroutineWorker(appContext, workerParams) {
    override suspend fun doWork(): Result {
        val outcome = try {
            QuickEditCommandDelivery.flush(applicationContext)
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            return Result.retry()
        }
        return if (outcome.requiresWorkerRetry) Result.retry() else Result.success()
    }
}

internal object QuickEditNotifications {
    private const val CHANNEL_ID = "quick_edit_command_failures"
    private const val CHANNEL_NAME = "빠른 편집 처리 오류"
    private const val PENDING_WEB_ID = 0x51454F43

    fun showPendingWebEdit(context: Context, intent: Intent) = showNotification(
        context, PENDING_WEB_ID, "확인할 결제가 있습니다", "가계부를 열어 새 결제를 반영해 주세요.",
        channelId = "quick_edit_device_pending", channelName = "기기 결제 확인",
        intent = intent
    )

    fun clearPendingWebEdit(context: Context) {
        runCatching { context.getSystemService(NotificationManager::class.java).cancel(PENDING_WEB_ID) }
    }

    fun show(context: Context, entry: QuickEditCommandOutboxEntry): Boolean =
        showNotification(
            context = context,
            notificationId = entry.envelope.commandId.hashCode(),
            title = "빠른 편집을 반영하지 못했습니다",
            text = "앱에서 최신 지출 내역을 확인해 주세요"
        )

    fun showUnrecoverableLoss(context: Context): Boolean = showNotification(
        context = context,
        notificationId = STORAGE_FAILURE_NOTIFICATION_ID,
        title = "빠른 편집 일부를 복구하지 못했습니다",
        text = "앱에서 최근 지출 내역을 확인해 주세요"
    )

    private fun showNotification(
        context: Context,
        notificationId: Int,
        title: String,
        text: String,
        channelId: String = CHANNEL_ID,
        channelName: String = CHANNEL_NAME,
        intent: Intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
    ): Boolean = runCatching {
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return@runCatching false
        }
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) {
            return@runCatching false
        }

        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(
                channelId,
                channelName,
                NotificationManager.IMPORTANCE_DEFAULT
            )
        )
        if (
            manager.getNotificationChannel(channelId)?.importance ==
            NotificationManager.IMPORTANCE_NONE
        ) {
            return@runCatching false
        }

        val pendingIntent = PendingIntent.getActivity(
            context,
            notificationId,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notification = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(title)
            .setContentText(text)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        manager.notify(notificationId, notification)
        true
    }.getOrDefault(false)

    private const val STORAGE_FAILURE_NOTIFICATION_ID = 0x51454F42
}

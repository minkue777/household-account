package com.household.account.quickedit

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import android.provider.Settings
import com.household.account.MainActivity
import com.household.account.session.NativeSession
import com.household.account.util.HouseholdPreferences
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// 확정 거래가 없는 기기 전용 승인입니다. 원문·기기 키·거래 ID를 Intent에 넣지 않습니다.
internal object PendingWebQuickEdit {
    private val main = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var visible = false
    private var pending: Job? = null

    fun onResume(context: Context) {
        visible = true
        clear(context)
    }

    fun onPause() { visible = false }

    fun clear(context: Context) {
        val app = context.applicationContext
        main.launch {
            pending?.cancel()
            pending = null
            QuickEditNotifications.clearPendingWebEdit(app)
        }
    }

    fun present(context: Context, recipient: NativeSession) {
        val app = context.applicationContext
        main.launch {
            if (pending?.isActive == true) return@launch
            val intent = Intent(app, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            pending = launch {
                requestWebQuickEdit(
                    recipient,
                    current = { NativeSession.current(app) },
                    enabled = { !visible && HouseholdPreferences.isQuickEditOverlayEnabled(app) },
                    canOpen = {
                        Settings.canDrawOverlays(app) &&
                            app.getSystemService(PowerManager::class.java).isInteractive &&
                            !app.getSystemService(KeyguardManager::class.java).isKeyguardLocked
                    },
                    open = { app.startActivity(intent) },
                    notify = { QuickEditNotifications.showPendingWebEdit(app, intent) }
                )
            }
        }
    }
}

internal suspend fun requestWebQuickEdit(
    recipient: NativeSession,
    current: () -> NativeSession,
    enabled: () -> Boolean,
    canOpen: () -> Boolean,
    open: () -> Unit,
    notify: () -> Unit
) {
    fun eligible() = runCatching {
        !recipient.transitioning && !recipient.uid.isNullOrBlank() && recipient.scope.isUsable &&
            recipient == current() && enabled()
    }.getOrDefault(false)
    if (!eligible()) return
    // startActivity가 예외 없이 거절될 수도 있습니다. 실제 onResume이 오면 대기를 취소합니다.
    if (runCatching { canOpen() }.getOrDefault(false) && eligible() && runCatching(open).isSuccess) {
        delay(2500)
    }
    if (eligible()) notify()
}

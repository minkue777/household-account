package com.household.account.update

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import androidx.core.content.IntentCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.withContext

internal suspend fun AppRelease.install(
    context: Context,
    canCommit: () -> Boolean
) = withContext(Dispatchers.IO) {
    // 권한 설정 중 캐시가 정리됐거나 이전 시도에서 손상됐다면 다시 받습니다.
    if (!apkFile(context).isFile) prepareApk(context)
    val installer = context.packageManager.packageInstaller
    val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
        setAppPackageName(context.packageName)
        setSize(size)
        if (Build.VERSION.SDK_INT >= 31) {
            setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
    }
    val id = installer.createSession(params)
    var committed = false
    try {
        installer.openSession(id).use { session ->
            session.openWrite("base.apk", 0, size).use { output ->
                // 캐시를 재사용하더라도 실제로 설치할 바이트를 다시 확인합니다.
                apkFile(context).inputStream().use { copyVerified(it, output) }
                session.fsync(output)
            }
            val result = Intent(context, InstallResultReceiver::class.java).putExtra("version", version)
            val flags = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
            val callback = PendingIntent.getBroadcast(context, id, result, flags or PendingIntent.FLAG_UPDATE_CURRENT)
            withContext(Dispatchers.Main.immediate) {
                if (canCommit()) {
                    session.commit(callback.intentSender)
                    committed = true
                }
            }
        }
    } finally {
        if (!committed) runCatching { installer.abandonSession(id) }
    }
    committed
}

// 외부 앱에서 직접 실행할 수 없으며 PackageInstaller의 명시적 결과만 받습니다.
class InstallResultReceiver : BroadcastReceiver() {
    companion object {
        internal val failures = MutableSharedFlow<String>(extraBufferCapacity = 1)
    }

    override fun onReceive(context: Context, intent: Intent) {
        val version = intent.getStringExtra("version") ?: return
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_SUCCESS -> return
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirm = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
                if (confirm != null && runCatching {
                    context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }.isSuccess) return
            }
        }
        // 시스템 창에서 취소해도 검증한 APK와 현재 업데이트 창은 유지합니다.
        failures.tryEmit(version)
    }
}

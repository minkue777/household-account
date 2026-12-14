package com.household.account.update

import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.View
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.edit
import androidx.core.net.toUri
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.snackbar.Snackbar
import com.household.account.BuildConfig
import com.household.account.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private val Context.updatePrefs get() = getSharedPreferences("app_updates", Context.MODE_PRIVATE)

internal fun Context.deferUpdate(version: String) {
    updatePrefs.edit {
        putString("deferred", version)
        putLong("until", System.currentTimeMillis() + 24 * 60 * 60 * 1000L)
    }
}

/** 네이티브 가계부 창에서만 실행합니다. 웹 메시지로 다운로드 주소를 받지 않습니다. */
internal class AppUpdater(private val activity: AppCompatActivity) {
    private val app = activity.applicationContext
    private var nextCheck = 0L
    private var ready: AppRelease? = null
    private var busy = false
    private var untouched = false
    private var installRequested = false
    private val settings = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        val release = ready ?: return@registerForActivityResult
        if (app.packageManager.canRequestPackageInstalls()) {
            app.updatePrefs.edit { putBoolean("approved", true) }
            installRequested = true
            busy = false
            presentIfReady()
        } else {
            later(release)
        }
    }

    fun check(newLaunch: Boolean) {
        if (ready != null) return presentIfReady()
        if (busy) return
        val now = SystemClock.elapsedRealtime()
        if (now < nextCheck) return
        nextCheck = now + 10 * 60 * 1000L
        untouched = newLaunch
        activity.lifecycleScope.launch {
            try {
                ready = withContext(Dispatchers.IO) {
                    val release = latestRelease(BuildConfig.UPDATE_REPOSITORY, BuildConfig.VERSION_NAME)
                    app.clearOldApks(release)
                    if (release == null || (app.updatePrefs.getString("deferred", null) == release.version &&
                        System.currentTimeMillis() < app.updatePrefs.getLong("until", 0))) return@withContext null
                    release.prepareApk(app)
                    release
                }
                presentIfReady()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                Log.w("AppUpdater", "Update unavailable: ${error.javaClass.simpleName}")
            }
        }
    }

    fun onUserInteraction() {
        untouched = false
    }

    private fun inForeground() = activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
        !activity.isFinishing && activity.hasWindowFocus() &&
        activity.findViewById<View>(R.id.webView)?.isShown == true &&
        !activity.findViewById<View>(R.id.startupImage).isShown

    fun presentIfReady() {
        val release = ready ?: return
        if (busy || !inForeground()) return
        busy = true
        val allowed = app.packageManager.canRequestPackageInstalls()
        if (!allowed || !app.updatePrefs.getBoolean("approved", false)) {
            val explanation = if (allowed) "" else "\n\n다음 화면에서 ‘이 출처 허용’을 켜고 돌아와 주세요."
            MaterialAlertDialogBuilder(activity)
                .setTitle("새 버전 ${release.version}")
                .setMessage("지금 업데이트하면 앱이 종료될 수 있습니다. 이후에는 앱을 열 때 새 버전을 자동으로 설치하며, 기기에 따라 설치 확인이 필요합니다.$explanation")
                .setNegativeButton("나중에") { _, _ -> later(release) }
                .setOnCancelListener { later(release) }
                .setPositiveButton(if (allowed) "업데이트" else "설치 허용하기") { _, _ ->
                    if (allowed) {
                        app.updatePrefs.edit { putBoolean("approved", true) }
                        install(release, automatic = false)
                    } else {
                        try {
                            settings.launch(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, "package:${app.packageName}".toUri()))
                        } catch (_: Exception) {
                            failed()
                        }
                    }
                }
                .show()
        } else if (installRequested || untouched) {
            install(release, automatic = !installRequested)
        } else {
            // 이미 입력 중인 화면이나 백그라운드에서 복귀한 화면을 자동으로 닫지 않습니다.
            Snackbar.make(activity.findViewById(R.id.container), "새 버전 ${release.version} 준비 완료", Snackbar.LENGTH_LONG)
                .setAction("업데이트") { install(release, automatic = false) }
                .addCallback(object : Snackbar.Callback() {
                    override fun onDismissed(bar: Snackbar?, event: Int) {
                        if (event != DISMISS_EVENT_ACTION) {
                            ready = null
                            busy = false
                        }
                    }
                }).show()
        }
    }

    private fun install(release: AppRelease, automatic: Boolean) {
        installRequested = false
        activity.lifecycleScope.launch {
            try {
                val committed = release.install(app) {
                    inForeground() && (!automatic || untouched)
                }
                ready = null
                busy = false
                if (!committed) {
                    ready = release
                    presentIfReady()
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                Log.w("AppUpdater", "Installation unavailable: ${error.javaClass.simpleName}")
                release.apkFile(app).delete()
                failed()
            }
        }
    }

    private fun later(release: AppRelease) {
        app.deferUpdate(release.version)
        ready = null
        busy = false
    }

    private fun failed() {
        ready = null
        busy = false
        Toast.makeText(app, "업데이트하지 못했습니다. 다음에 다시 시도합니다.", Toast.LENGTH_SHORT).show()
    }
}

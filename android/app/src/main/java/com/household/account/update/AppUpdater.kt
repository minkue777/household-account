package com.household.account.update

import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.View
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.edit
import androidx.core.net.toUri
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import com.household.account.BuildConfig
import com.household.account.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** 서명까지 검증한 정식 APK가 있을 때만 가계부 메인 화면을 잠급니다. */
internal class AppUpdater(private val activity: AppCompatActivity) {
    private val app = activity.applicationContext
    private val prefs = app.getSharedPreferences("app_updates", Context.MODE_PRIVATE)
    private var nextCheck = 0L
    private var ready: AppRelease? = null
    private var dialog: RequiredUpdateDialog? = null
    private var untouched = false
    private var installRequested = false
    private var installing = false
    private val settings = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        if (canInstall()) {
            installRequested = true
            presentIfReady()
        } else {
            retry()
        }
    }

    fun check(newLaunch: Boolean) {
        if (ready != null) return presentIfReady()
        val now = SystemClock.elapsedRealtime()
        if (now < nextCheck) return
        nextCheck = now + 10 * 60 * 1000L
        untouched = newLaunch
        activity.lifecycleScope.launch {
            try {
                ready = withContext(Dispatchers.IO) {
                    val release = latestRelease(BuildConfig.UPDATE_REPOSITORY, BuildConfig.VERSION_NAME)
                    app.clearOldApks(release)
                    release?.apply { prepareApk(app) }
                } ?: return@launch
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                Log.w("AppUpdater", "Update unavailable: ${error.javaClass.simpleName}")
                return@launch
            }
            presentIfReady()
            InstallResultReceiver.failures.collect { version ->
                if (version == ready?.version && installing) retry()
            }
        }
    }

    fun onUserInteraction() {
        untouched = false
    }

    private fun canInstall() = app.packageManager.canRequestPackageInstalls()

    private fun inForeground() = activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
        !activity.isFinishing && !activity.isDestroyed &&
        (activity.hasWindowFocus() || dialog?.window?.decorView?.hasWindowFocus() == true) &&
        activity.findViewById<View>(R.id.webView)?.isShown == true &&
        !activity.findViewById<View>(R.id.startupImage).isShown

    fun presentIfReady() {
        val release = ready ?: return
        if (installing || !inForeground()) return
        if (dialog == null) {
            val allowed = canInstall()
            installRequested = untouched && allowed && prefs.getBoolean("approved", false)
            val prompt = RequiredUpdateDialog(activity, release.version) {
                if (canInstall()) {
                    installRequested = true
                    presentIfReady()
                } else {
                    try {
                        settings.launch(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, "package:${app.packageName}".toUri()))
                    } catch (_: Exception) {
                        retry()
                    }
                }
            }
            dialog = prompt
            prompt.render(allowed, installing = installRequested, failed = false)
            // 권한 설정에서 돌아올 때는 Activity 대신 대화상자가 포커스를 받습니다.
            prompt.onFocus = ::presentIfReady
            prompt.show()
            return
        }
        if (!installRequested) return
        installRequested = false
        if (!canInstall()) return retry()
        prefs.edit { putBoolean("approved", true) }
        installing = true
        dialog?.render(allowed = true, installing = true, failed = false)
        activity.lifecycleScope.launch {
            try {
                if (!release.install(app, ::inForeground)) retry()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                Log.w("AppUpdater", "Installation unavailable: ${error.javaClass.simpleName}")
                release.apkFile(app).delete()
                retry()
            }
        }
    }

    private fun retry() {
        installRequested = false
        installing = false
        dialog?.render(canInstall(), installing = false, failed = true)
    }

    fun dismiss() {
        dialog?.dismiss()
        dialog = null
    }
}

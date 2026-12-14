package com.household.account.update

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import java.io.InputStream
import java.net.URL
import javax.net.ssl.HttpsURLConnection

private fun <T> download(url: String, read: (InputStream) -> T): T {
    var current = URL(url)
    repeat(3) {
        val connection = current.openConnection() as HttpsURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = 5_000
            connection.readTimeout = 15_000
            connection.setRequestProperty("User-Agent", "Household-Account-Android")
            when (connection.responseCode) {
                200 -> return connection.inputStream.use(read)
                301, 302, 307, 308 -> {
                    current = URL(current, connection.getHeaderField("Location"))
                    check(current.protocol == "https" && current.userInfo == null &&
                        current.host in setOf("release-assets.githubusercontent.com", "objects.githubusercontent.com"))
                }
                else -> error("Release HTTP ${connection.responseCode}")
            }
        } finally {
            connection.disconnect()
        }
    }
    error("Too many release redirects")
}

internal fun latestRelease(repository: String, installed: String): AppRelease? =
    download("https://api.github.com/repos/$repository/releases/latest") { input ->
        val json = input.bufferedReader().use { reader ->
            val buffer = CharArray(4096)
            buildString {
                while (true) {
                    val count = reader.read(buffer)
                    if (count < 0) break
                    check(length + count <= 256 * 1024)
                    append(buffer, 0, count)
                }
            }
        }
        AppRelease.parse(repository, installed, json)
    }

@Suppress("DEPRECATION")
internal fun isTrustedUpgrade(installed: PackageInfo, archive: PackageInfo, version: String): Boolean {
    fun PackageInfo.signers() = if (Build.VERSION.SDK_INT >= 28) {
        signingInfo?.apkContentsSigners
    } else signatures
    val trusted = installed.signers()?.toSet().orEmpty()
    return installed.packageName == archive.packageName && archive.versionName == version &&
        PackageInfoCompat.getLongVersionCode(archive) > PackageInfoCompat.getLongVersionCode(installed) &&
        trusted.isNotEmpty() && trusted == archive.signers()?.toSet()
}

private val Context.updateDirectory get() = File(cacheDir, "app-updates")

internal fun AppRelease.apkFile(context: Context) = File(context.updateDirectory, "$sha256.apk")

internal fun Context.clearOldApks(latest: AppRelease?) {
    val keep = latest?.apkFile(this)
    updateDirectory.listFiles()?.filter { it.extension == "apk" && it != keep }?.forEach { it.delete() }
}

@Suppress("DEPRECATION")
internal fun AppRelease.prepareApk(context: Context) {
    val apk = apkFile(context)
    // 이전 실행이 남긴 파일도 설치를 필수로 안내하기 전에 검증합니다.
    val verified = apk.isFile && runCatching {
        apk.inputStream().use { copyVerified(it) }
    }.isSuccess
    if (!verified) {
        if (apk.exists()) check(apk.delete())
        val temp = File.createTempFile("download-", ".part", context.updateDirectory.apply { mkdirs() })
        try {
            download(url) { input -> temp.outputStream().use { copyVerified(input, it) } }
            check(temp.renameTo(apk))
        } finally {
            temp.delete()
        }
    }

    val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
    val pm = context.packageManager
    val installed = pm.getPackageInfo(context.packageName, flags)
    val archive = pm.getPackageArchiveInfo(apk.absolutePath, flags)
    if (archive == null || !isTrustedUpgrade(installed, archive, version)) {
        apk.delete()
        error("Unexpected APK identity")
    }
}

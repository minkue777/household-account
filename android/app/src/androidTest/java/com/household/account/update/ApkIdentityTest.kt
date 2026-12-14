package com.household.account.update

import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@Suppress("DEPRECATION")
@RunWith(AndroidJUnit4::class)
class ApkIdentityTest {
    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val pm = app.packageManager
    private val flags = if (Build.VERSION.SDK_INT >= 28) {
        PackageManager.GET_SIGNING_CERTIFICATES
    } else {
        PackageManager.GET_SIGNATURES
    }
    private val installed = pm.getPackageInfo(app.packageName, flags)
    private val version = "99.0.0"

    // 실제 APK에서 읽은 패키지명과 서명은 유지하고 메모리에서만 새 버전을 가정합니다.
    private fun candidate(): PackageInfo =
        requireNotNull(pm.getPackageArchiveInfo(app.applicationInfo.sourceDir, flags)).apply {
            versionName = version
            versionCode = installed.versionCode + 1
        }

    @Test
    fun requiresMatchingPackageAndPublishedVersionWithHigherCode() {
        val archive = candidate()
        assertTrue(isTrustedUpgrade(installed, archive, version))
        assertFalse(isTrustedUpgrade(installed, archive, "99.0.1"))
        archive.packageName = app.packageName + ".other"
        assertFalse(isTrustedUpgrade(installed, archive, version))
        archive.packageName = app.packageName
        archive.versionCode = installed.versionCode
        assertFalse(isTrustedUpgrade(installed, archive, version))
        archive.versionCode--
        assertFalse(isTrustedUpgrade(installed, archive, version))
    }

    @Test
    fun rejectsMissingAndDifferentSignersEvenWhenAllOtherFieldsMatch() {
        val archive = candidate()
        val platform = pm.getPackageInfo("android", flags)
        if (Build.VERSION.SDK_INT >= 28) {
            assertFalse(platform.signingInfo?.apkContentsSigners.isNullOrEmpty())
            archive.signingInfo = platform.signingInfo
        } else {
            assertFalse(platform.signatures.isNullOrEmpty())
            archive.signatures = platform.signatures
        }
        assertFalse(isTrustedUpgrade(installed, archive, version))

        if (Build.VERSION.SDK_INT >= 28) archive.signingInfo = null
        archive.signatures = null
        assertFalse(isTrustedUpgrade(installed, archive, version))
        val unsignedInstalled = PackageInfo().apply {
            packageName = app.packageName
            versionCode = installed.versionCode
            versionName = installed.versionName
        }
        assertFalse(isTrustedUpgrade(unsignedInstalled, candidate(), version))
        assertFalse(isTrustedUpgrade(unsignedInstalled, archive, version))
    }
}

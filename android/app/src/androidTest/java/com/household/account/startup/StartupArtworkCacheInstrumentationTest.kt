package com.household.account.startup

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.BitmapDrawable
import android.os.SystemClock
import android.view.ContextThemeWrapper
import android.view.LayoutInflater
import android.widget.ImageView
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.household.account.R
import com.household.account.webhost.TrustedWebOrigin
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.nio.file.Files
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class StartupArtworkCacheInstrumentationTest {
    @Test
    fun downloadedArtworkAppearsOnlyOnNextLaunchAndSurvivesDamagedUpdate() = runBlocking {
        val app = ApplicationProvider.getApplicationContext<Context>()
        val dir = Files.createTempDirectory(app.cacheDir.toPath(), "startup-artwork-").toFile()
        val context = object : ContextThemeWrapper(app, R.style.Theme_HouseholdAccount) {
            override fun getApplicationContext(): Context = this
            override fun getNoBackupFilesDir(): File = dir
        }
        val manifest = app.assets.open("startup-artwork-v1.json").use { it.readBytes() }
        fun hash(data: ByteArray) = MessageDigest.getInstance("SHA-256").digest(data).toHexString()
        val bundled = app.resources.openRawResource(R.drawable.startup_illustration).use { it.readBytes() }
        assertEquals(JSONObject(manifest.decodeToString()).getString("illustration"), hash(bundled))
        val original = requireNotNull(BitmapFactory.decodeByteArray(bundled, 0, bundled.size))
        val resized = Bitmap.createScaledBitmap(original, 120, 104, true)
        val replacement = ByteArrayOutputStream().use {
            @Suppress("DEPRECATION")
            check(resized.compress(Bitmap.CompressFormat.WEBP, 100, it))
            it.toByteArray()
        }
        val scene = app.resources.openRawResource(R.drawable.startup_night).use { it.readBytes() }
        val published = mutableMapOf("night" to scene, "tablet" to scene, "wide" to scene, "illustration" to replacement)
        var requests = 0
        val cache = StartupArtworkCache(File(dir, "startup-artwork-v1.bin"), { manifest }, connect = { url ->
            requests++
            assertEquals(TrustedWebOrigin.APP_ORIGIN + url.path, url.toString())
            val bytes = if (url.path == "/launch/artwork-v1.json") {
                JSONObject(published.mapValues { hash(it.value) }).toString().toByteArray()
            } else {
                published.getValue(url.path.removePrefix("/launch/artwork-v1/").removeSuffix(".webp"))
            }
            object : HttpURLConnection(url) {
                override fun connect() = Unit
                override fun disconnect() = Unit
                override fun usingProxy() = false
                override fun getResponseCode() = HttpURLConnection.HTTP_OK
                override fun getContentLengthLong() = bytes.size.toLong()
                override fun getInputStream() = bytes.inputStream()
            }
        })
        suspend fun start() = withContext(Dispatchers.Main) {
            val layout = LayoutInflater.from(context).inflate(R.layout.startup_screen, null) as StartupLayout
            StartupPresentation(layout).show()
            layout.findViewById<ImageView>(R.id.startupArtwork)
        }
        suspend fun assertShown(view: ImageView, expected: Bitmap) = withContext(Dispatchers.Main) {
            assertTrue((view.drawable as BitmapDrawable).bitmap.sameAs(expected))
        }
        try {
            val first = start()
            assertShown(first, original)
            // 앞선 Activity의 갱신이 끝나고 첫 요청이 시작될 때까지만 기다립니다.
            val deadline = SystemClock.elapsedRealtime() + 10_000
            while (requests == 0 && SystemClock.elapsedRealtime() < deadline) {
                cache.refresh()
                if (requests == 0) delay(50)
            }
            assertEquals(5, requests)
            assertShown(first, original)
            val updated = requireNotNull(BitmapFactory.decodeByteArray(replacement, 0, replacement.size))
            assertShown(start(), updated)

            // 해시는 응답과 일치하지만 WebP 데이터가 잘렸으므로 기존 정상본을 유지해야 합니다.
            published["illustration"] = replacement.copyOf(replacement.size / 2)
            cache.refresh()
            assertEquals(7, requests)
            assertShown(start(), updated)
        } finally {
            dir.deleteRecursively()
        }
    }
}

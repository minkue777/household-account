package com.household.account.startup

import com.household.account.webhost.TrustedWebOrigin
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class StartupArtworkCacheTest {
    @get:Rule val directory = TemporaryFolder()
    private val file get() = File(directory.root, "art.bin")
    private val names = listOf("night", "tablet", "wide", "illustration")
    private val manifest = "/launch/artwork-v1.json"
    private val requests = mutableListOf<String>()
    private val responses = mutableMapOf<String, ByteArray>()
    private var responseCode = 200
    private var whenReading: (String) -> Unit = {}
    private val bundled = images("bundle")

    private fun images(version: String) = names.associateWith { "$version-$it".toByteArray() }
    private fun path(name: String) = "/launch/artwork-v1/$name.webp"
    private fun hashes(images: Map<String, ByteArray>) = JSONObject(images.mapValues {
        MessageDigest.getInstance("SHA-256").digest(it.value).toHexString()
    }).toString().toByteArray()

    private fun publish(images: Map<String, ByteArray>) {
        requests.clear()
        responses[manifest] = hashes(images)
        images.forEach { (key, bytes) -> responses[path(key)] = bytes }
    }

    private fun connection(target: URL): HttpURLConnection {
        assertEquals(TrustedWebOrigin.APP_ORIGIN + target.path, target.toString())
        requests += target.path
        return object : HttpURLConnection(target) {
            override fun connect() = Unit
            override fun disconnect() = Unit
            override fun usingProxy() = false
            override fun getResponseCode(): Int {
                assertFalse(instanceFollowRedirects)
                assertTrue(connectTimeout > 0 && readTimeout > 0)
                return this@StartupArtworkCacheTest.responseCode
            }
            override fun getContentLengthLong() = -1L
            override fun getInputStream(): InputStream {
                assertEquals(200, this@StartupArtworkCacheTest.responseCode)
                whenReading(target.path)
                return responses[target.path]?.inputStream() ?: throw IOException("offline")
            }
        }
    }

    // 로컬 JVM은 Android BitmapFactory가 없으므로 디코더 경계에서만 손상 응답을 주입합니다.
    private fun cache(defaults: Map<String, ByteArray> = bundled) =
        StartupArtworkCache(file, { hashes(defaults) }, ::connection) { bytes ->
            require(!bytes.decodeToString().startsWith("corrupt"))
        }

    private fun assertStored(images: Map<String, ByteArray>) {
        val saved = requireNotNull(cache().snapshot())
        assertEquals(images.mapValues { MessageDigest.getInstance("SHA-256").digest(it.value).toHexString() }, saved.hashes)
        val actual = saved.images
        assertEquals(images.keys, actual.keys)
        images.forEach { (name, bytes) -> assertArrayEquals(bytes, actual.getValue(name)) }
    }

    @Test
    fun `내장본과 동일하면 목록만 확인하고 웹이 되돌아오면 내장본을 다시 사용한다`() {
        assertNull(cache().snapshot())
        assertTrue(requests.isEmpty())
        publish(bundled)
        cache().refresh()
        assertEquals(listOf(manifest), requests)
        assertNull(cache().snapshot())

        publish(images("spring"))
        cache().refresh()
        assertStored(images("spring"))
        assertNull(cache(images("new-apk")).snapshot())
        publish(bundled)
        cache().refresh()
        assertEquals(listOf(manifest), requests)
        assertNull(cache().snapshot())
    }

    @Test
    fun `저장한 네 그림은 재시작 후 함께 보이고 갱신 중인 화면은 다음 묶음과 섞이지 않는다`() {
        val first = images("spring")
        publish(first)
        cache().refresh()
        assertStored(first)
        assertEquals(setOf(manifest) + names.map(::path), requests.toSet())
        requests.clear()
        cache().refresh()
        assertEquals(listOf(manifest), requests)

        val second = first + ("illustration" to "new-art".toByteArray())
        publish(second)
        whenReading = { url ->
            if (url == path("illustration")) {
                assertStored(first)
                cache().refresh()
            }
        }
        cache().refresh()
        assertEquals(listOf(manifest, path("illustration")), requests)
        assertStored(second)
    }

    @Test
    fun `정상본은 오프라인과 리다이렉트 및 불완전한 배포에서 유지된다`() {
        val first = images("spring")
        publish(first)
        cache().refresh()
        val next = images("summer")
        publish(next)
        responseCode = 302
        cache().refresh()
        assertEquals(listOf(manifest), requests)
        assertStored(first)
        responseCode = 200
        responses.remove(path("illustration"))
        cache().refresh()
        assertStored(first)
        responses[path("illustration")] = "wrong digest".toByteArray()
        cache().refresh()
        assertStored(first)
        publish(next + ("wide" to "corrupt".toByteArray()))
        cache().refresh()
        assertStored(first)
        publish(next + ("wide" to ByteArray(2_000_000)))
        cache().refresh()
        assertStored(first)
    }

    @Test
    fun `원격 경로와 목록 외 키를 거부하고 손상 파일은 내장본으로 대체한 뒤 복구한다`() {
        val original = images("spring")
        publish(original)
        for (bad in listOf(
            JSONObject(hashes(original).decodeToString()).put("wide", "https://other.test/asset"),
            JSONObject(hashes(original).decodeToString()).put("../file", "unexpected"),
            JSONObject(hashes(original).decodeToString()).apply { remove("tablet") }
        )) {
            requests.clear()
            responses[manifest] = bad.toString().toByteArray()
            cache().refresh()
            assertEquals(listOf(manifest), requests)
            assertNull(cache().snapshot())
        }
        publish(original)
        cache().refresh()
        assertStored(original)
        file.writeBytes(file.readBytes().apply { this[lastIndex] = (last().toInt() xor 1).toByte() })
        assertNull(cache().snapshot())
        cache().refresh()
        assertStored(original)
    }
}

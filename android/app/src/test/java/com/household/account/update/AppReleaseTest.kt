package com.household.account.update

import java.io.ByteArrayOutputStream
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class AppReleaseTest {
    private val repository = "example/ledger"
    private val name = "household-account-v2.0.10.apk"
    private val url = "https://github.com/$repository/releases/download/v2.0.10/$name"
    private val sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    private val release = AppRelease("2.0.10", url, 3L, sha256)

    private fun asset() = JSONObject()
        .put("name", name).put("browser_download_url", url)
        .put("state", "uploaded").put("size", 3).put("digest", "sha256:$sha256")

    private fun metadata(vararg assets: JSONObject) = JSONObject()
        .put("tag_name", "v2.0.10").put("draft", false).put("prerelease", false)
        .put("assets", JSONArray(assets.toList()))

    private fun parse(json: JSONObject, installed: String = "2.0.9") =
        AppRelease.parse(repository, installed, json.toString())

    @Test
    fun `정식 버전을 숫자로 비교하고 다른 파일은 건너뛴다`() {
        val other = asset().put("name", "other.apk")
        val notes = JSONObject().put("name", "notes.txt")
        val json = metadata(other, notes, asset())
        assertEquals(release, parse(json))
        assertNull(parse(metadata(notes, other)))
        for (installed in listOf("2.0.10", "2.0.11", "2.1.0", "3.0.0")) {
            assertNull(installed, parse(json, installed))
        }
    }

    @Test
    fun `손상된 응답과 누락된 필드 및 비정식 릴리스를 거부한다`() {
        assertNull(AppRelease.parse(repository, "2.0.9", "{"))
        for (field in listOf("tag_name", "draft", "prerelease", "assets")) {
            assertNull(field, parse(metadata(asset()).apply { remove(field) }))
        }
        for (field in listOf("draft", "prerelease")) {
            assertNull(field, parse(metadata(asset()).put(field, true)))
        }
        for (tag in listOf("2.0.10", "v2.10", "v2.0.10-rc1", "v2.0.10.1", "v2.0.11")) {
            assertNull(tag, parse(metadata(asset()).put("tag_name", tag)))
        }
    }

    @Test
    fun `같은 저장소의 버전별 공개 주소와 업로드가 완료된 파일만 허용한다`() {
        for (field in listOf("name", "browser_download_url", "state", "size", "digest")) {
            assertNull(field, parse(metadata(asset().apply { remove(field) })))
        }
        assertNull(parse(metadata(asset().put("state", "starter"))))
        for (invalid in listOf(
            url.replace("https:", "http:"), url.replace("github.com", "github.com.example"),
            url.replace(repository, "other/ledger"), url.replace("/v2.0.10/", "/v2.0.9/"),
            url.replace(name, "other.apk"), "$url?different"
        )) {
            assertNull(invalid, parse(metadata(asset().put("browser_download_url", invalid))))
        }
    }

    @Test
    fun `파일 크기 경계와 SHA256 형식을 검사한다`() {
        val limit = 64L * 1024 * 1024
        for (size in listOf(1L, limit)) {
            assertEquals(release.copy(size = size), parse(metadata(asset().put("size", size))))
        }
        for (size in listOf(-1L, 0L, limit + 1)) {
            assertNull(parse(metadata(asset().put("size", size))))
        }
        for (digest in listOf(sha256, "sha512:$sha256", "sha256:${sha256.uppercase()}",
            "sha256:${sha256.drop(1)}", "sha256:${sha256}0", "sha256:g${sha256.drop(1)}")) {
            assertNull(digest, parse(metadata(asset().put("digest", digest))))
        }
    }

    @Test
    fun `캐시된 설치 파일도 크기가 같은 변조나 잘린 파일을 거른다`() {
        release.copyVerified("abc".byteInputStream())
        for (text in listOf("ab", "abd", "abcd")) {
            assertThrows(IllegalStateException::class.java) { release.copyVerified(text.byteInputStream()) }
        }
    }

    @Test
    fun `다운로드한 바이트의 길이와 해시가 모두 맞아야 성공한다`() {
        val bytes = "abc".toByteArray()
        val output = ByteArrayOutputStream()
        release.copyVerified(bytes.inputStream(), output)
        assertArrayEquals(bytes, output.toByteArray())
        for (invalid in listOf(release.copy(size = 2), release.copy(size = 4), release.copy(sha256 = "0".repeat(64)))) {
            assertThrows(Exception::class.java) {
                invalid.copyVerified(bytes.inputStream(), ByteArrayOutputStream())
            }
        }
    }
}

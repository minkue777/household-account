package com.household.account.update

import org.json.JSONException
import org.json.JSONObject
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest

internal data class AppRelease(val version: String, val url: String, val size: Long, val sha256: String) {
    companion object {
        private val versionFormat = Regex("""\d{1,9}\.\d{1,9}\.\d{1,9}""")
        private val digestFormat = Regex("sha256:[a-f0-9]{64}")

        fun parse(repository: String, installed: String, json: String): AppRelease? {
            try {
                val release = JSONObject(json)
                if (release.opt("draft") != false || release.opt("prerelease") != false) return null
                val tag = release.getString("tag_name")
                val version = tag.removePrefix("v")
                if (tag != "v$version" || !versionFormat.matches(version) || !versionFormat.matches(installed)) return null
                val change = version.split('.').zip(installed.split('.')) { new, old -> new.toInt() - old.toInt() }
                if ((change.firstOrNull { it != 0 } ?: 0) <= 0) return null

                val filename = "household-account-$tag.apk"
                val url = "https://github.com/$repository/releases/download/$tag/$filename"
                val assets = release.getJSONArray("assets")
                for (i in 0 until assets.length()) {
                    val asset = assets.optJSONObject(i) ?: continue
                    if (asset.optString("name") != filename) continue
                    val digest = asset.getString("digest")
                    val size = asset.getLong("size")
                    if (asset.optString("state") != "uploaded" || asset.optString("browser_download_url") != url ||
                        size !in 1L..64L * 1024 * 1024 || !digestFormat.matches(digest)) return null
                    return AppRelease(version, url, size, digest.removePrefix("sha256:"))
                }
            } catch (_: JSONException) {
                return null
            }
            return null
        }
    }
}

internal fun AppRelease.copyVerified(input: InputStream, output: OutputStream? = null) {
    val hash = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var count = 0L
    while (true) {
        val n = input.read(buffer)
        if (n < 0) break
        count += n
        check(count <= size)
        hash.update(buffer, 0, n)
        output?.write(buffer, 0, n)
    }
    check(count == size && hash.digest().joinToString("") { "%02x".format(it) } == sha256)
}

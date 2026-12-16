package com.household.account.startup

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import com.household.account.webhost.TrustedWebOrigin
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

/** 그리는 동안은 한 파일의 스냅샷만 사용합니다. 갱신은 다음 실행부터 반영됩니다. */
internal class StartupArtworkCache(
    private val file: File,
    private val bundledManifest: () -> ByteArray,
    private val connect: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection },
    private val verifyImage: (ByteArray) -> Unit = { decode(it).recycle() }
) {
    constructor(context: Context) : this(
        File(context.noBackupFilesDir, "startup-artwork-v1.bin"),
        { context.assets.open("startup-artwork-v1.json").use { it.readBytes() } }
    )

    private val bundled by lazy { parseManifest(bundledManifest()) }
    private val base by lazy {
        val source = "${TrustedWebOrigin.APP_ORIGIN}:${TrustedWebOrigin.ENVIRONMENT_VERSION}:$bundled"
        sha256(source.toByteArray())
    }

    fun read(scene: String): Pair<Bitmap, Bitmap>? {
        if (scene !in names || scene == "illustration") return null
        val images = snapshot()?.images ?: return null
        return try {
            decode(images.getValue(scene)) to decode(images.getValue("illustration"))
        } catch (_: Exception) {
            null
        }
    }

    internal class Snapshot(val images: Map<String, ByteArray>, val hashes: Map<String, String>)

    internal fun snapshot(): Snapshot? {
        if (!file.isFile) return null
        return try {
            DataInputStream(file.inputStream().buffered()).use { input ->
                if (input.readUTF() != base) return null
                val hashes = mutableMapOf<String, String>()
                val images = names.associateWith { name ->
                    val hash = input.readUTF()
                    val bytes = ByteArray(input.readInt().also { require(it in 1..MAX_IMAGE_BYTES) })
                    input.readFully(bytes)
                    require(sha256(bytes) == hash)
                    hashes[name] = hash
                    bytes
                }
                require(input.read() == -1)
                Snapshot(images, hashes)
            }
        } catch (_: Exception) {
            null
        }
    }

    /** 웹 로딩과 별도로 IO 스레드에서 실행합니다. 읽기는 갱신을 기다리지 않습니다. */
    fun refresh() {
        if (!refreshing.compareAndSet(false, true)) return
        val pending = File(file.parentFile, "${file.name}.pending")
        try {
            val expected = parseManifest(fetch("/launch/artwork-v1.json", 4096))
            if (expected == bundled) {
                file.delete()
                return
            }
            val previous = snapshot()
            if (previous?.hashes == expected) return

            DataOutputStream(pending.outputStream().buffered()).use { output ->
                output.writeUTF(base)
                for ((name, hash) in expected) {
                    val bytes = if (previous != null && previous.hashes[name] == hash) {
                        previous.images.getValue(name)
                    } else {
                        fetch("/launch/artwork-v1/$name.webp", MAX_IMAGE_BYTES).also {
                            require(sha256(it) == hash)
                            verifyImage(it)
                        }
                    }
                    output.writeUTF(hash)
                    output.writeInt(bytes.size)
                    output.write(bytes)
                }
            }
            // 같은 앱 전용 디렉터리에서만 교체합니다. 중간에 종료돼도 이전 파일은 남습니다.
            Files.move(pending.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } catch (_: Exception) {
            // 오프라인, 부분 배포, 잘못된 그림, 저장 실패 시 마지막 정상본을 유지합니다.
        } finally {
            pending.delete()
            refreshing.set(false)
        }
    }

    private fun fetch(path: String, limit: Int): ByteArray {
        // 서버가 보내는 값은 해시뿐입니다. URL과 파일명은 앱이 고정합니다.
        val connection = connect(URL(TrustedWebOrigin.APP_ORIGIN + path))
        try {
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = 3_000
            connection.readTimeout = 5_000
            require(connection.responseCode == HttpURLConnection.HTTP_OK)
            require(connection.contentLengthLong <= limit)
            return connection.inputStream.use { it.readBounded(limit) }
        } finally {
            connection.disconnect()
        }
    }

    private fun InputStream.readBounded(limit: Int): ByteArray {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        while (true) {
            val read = read(buffer)
            if (read == -1) return output.toByteArray()
            require(output.size() + read <= limit)
            output.write(buffer, 0, read)
        }
    }

    private companion object {
        const val MAX_IMAGE_BYTES = 1_572_864
        val names = listOf("night", "tablet", "wide", "illustration")
        val digestPattern = Regex("[0-9a-f]{64}")
        val refreshing = AtomicBoolean()

        fun parseManifest(bytes: ByteArray): Map<String, String> {
            val json = JSONObject(bytes.decodeToString(throwOnInvalidSequence = true))
            require(json.length() == names.size)
            return names.associateWith { name ->
                (json.get(name) as String).also { require(digestPattern.matches(it)) }
            }
        }

        fun sha256(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()

        fun decode(bytes: ByteArray): Bitmap {
            // 디코더의 부분 복구로 잘린 그림이나 동영상의 첫 프레임이 캐시되는 것을 막습니다.
            require(bytes.size >= 21 && ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).getInt(4) == bytes.size - 8)
            if (String(bytes, 12, 4, Charsets.US_ASCII) == "VP8X") require((bytes[20].toInt() and 0x02) == 0)
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            require(bounds.outMimeType == "image/webp" && bounds.outWidth in 1..4096 && bounds.outHeight in 1..4096)
            require(bounds.outWidth * bounds.outHeight <= 4_194_304)
            return requireNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size))
        }
    }
}

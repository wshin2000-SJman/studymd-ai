package com.mytinylibrary.app

import android.util.Base64
import org.json.JSONArray
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URISyntaxException
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Minimal HTTPS bridge called by the Rust sync engine via JNI (`rust-server/src/android.rs`).
 *
 * Uses Android's built-in [HttpURLConnection] so the APK needs no Rust TLS stack (`rustls`).
 * Only Google OAuth and Drive API hosts over HTTPS are permitted; redirects are disabled so
 * requests can never leave the allowlist.
 */
object HttpBridge {
    private val ALLOWED_HOSTS = setOf("oauth2.googleapis.com", "www.googleapis.com")
    private const val CONNECT_TIMEOUT_MS = 30_000
    private const val READ_TIMEOUT_MS = 60_000
    private const val MAX_RESPONSE_BYTES = 64 * 1024 * 1024
    /**
     * Whole-request limit, like the desktop's per-file 5 minutes (`sync/drive.rs` TRANSFER_TIMEOUT).
     * The read timeout alone only limits the gap between two packets, so a server that trickles
     * a byte every few seconds could otherwise hold the sync (and its lock) forever.
     */
    internal const val OVERALL_TIMEOUT_MS = 5L * 60 * 1000

    /** Disconnects a request that is still running at its deadline (covers uploads too). */
    private val watchdog = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "mtl-http-watchdog").apply { isDaemon = true }
    }

    class TooBig : IOException("Response exceeds 64 MB limit")
    class TooSlow : IOException("Request took longer than 5 minutes")

    /**
     * Reads the whole body, failing once it passes [maxBytes] or once [deadlineNanos] (on the
     * [now] clock) has passed between two reads.
     */
    internal fun readBody(
        input: InputStream,
        deadlineNanos: Long,
        maxBytes: Int = MAX_RESPONSE_BYTES,
        now: () -> Long = System::nanoTime,
    ): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            total += n
            if (total > maxBytes) throw TooBig()
            out.write(buf, 0, n)
            if (now() - deadlineNanos > 0) throw TooSlow()
        }
        return out.toByteArray()
    }

    fun isAllowedUrl(url: String): Boolean {
        val uri = try {
            URI(url)
        } catch (_: URISyntaxException) {
            return false
        }
        if (!uri.scheme.equals("https", ignoreCase = true)) return false
        if (uri.rawUserInfo != null) return false
        val host = uri.host?.lowercase() ?: return false
        return host in ALLOWED_HOSTS
    }

    @JvmStatic
    fun send(method: String, url: String, headersJson: String, body: ByteArray?): String {
        return try {
            if (!isAllowedUrl(url)) {
                return """{"error":${Json.quote("Blocked sync URL host")}}"""
            }
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(OVERALL_TIMEOUT_MS)
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                requestMethod = method
                doInput = true
            }
            val stopper = watchdog.schedule({ conn.disconnect() }, OVERALL_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            try {
                val headers = JSONArray(headersJson)
                for (i in 0 until headers.length()) {
                    val pair = headers.optJSONArray(i) ?: continue
                    val k = pair.optString(0, "")
                    val v = pair.optString(1, "")
                    if (k.isNotEmpty()) conn.setRequestProperty(k, v)
                }
                if (body != null) {
                    conn.doOutput = true
                    conn.setFixedLengthStreamingMode(body.size)
                    conn.outputStream.use { it.write(body) }
                }
                val status = conn.responseCode
                val stream = if (status in 200..399) conn.inputStream else conn.errorStream
                val bytes = stream?.use { readBody(it, deadline) } ?: ByteArray(0)
                val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                """{"status":$status,"body_b64":${Json.quote(b64)}}"""
            } finally {
                stopper.cancel(false)
                conn.disconnect()
            }
        } catch (t: Throwable) {
            val msg = t.message ?: t.javaClass.simpleName
            """{"error":${Json.quote(msg)}}"""
        }
    }
}

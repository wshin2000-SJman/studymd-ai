package com.mytinylibrary.app

import android.util.Base64
import org.json.JSONArray
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URISyntaxException
import java.net.URL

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
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                requestMethod = method
                doInput = true
            }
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
                val bytes = if (stream != null) {
                    stream.use { input ->
                        val out = ByteArrayOutputStream()
                        val buf = ByteArray(16 * 1024)
                        var total = 0
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            total += n
                            if (total > MAX_RESPONSE_BYTES) {
                                return """{"error":${Json.quote("Response exceeds 64 MB limit")}}"""
                            }
                            out.write(buf, 0, n)
                        }
                        out.toByteArray()
                    }
                } else {
                    ByteArray(0)
                }
                val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                """{"status":$status,"body_b64":${Json.quote(b64)}}"""
            } finally {
                conn.disconnect()
            }
        } catch (t: Throwable) {
            val msg = t.message ?: t.javaClass.simpleName
            """{"error":${Json.quote(msg)}}"""
        }
    }
}

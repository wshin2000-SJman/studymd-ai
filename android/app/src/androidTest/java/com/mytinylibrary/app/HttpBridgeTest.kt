package com.mytinylibrary.app

import junit.framework.TestCase
import java.io.ByteArrayInputStream
import java.io.InputStream

class HttpBridgeTest : TestCase() {
    fun testAllowsOnlyGoogleOAuthAndDriveHttpsUrls() {
        assertTrue(HttpBridge.isAllowedUrl("https://oauth2.googleapis.com/token"))
        assertTrue(HttpBridge.isAllowedUrl("https://www.googleapis.com/drive/v3/files?q=test"))
        assertTrue(HttpBridge.isAllowedUrl("https://www.googleapis.com/upload/drive/v3/files"))

        assertFalse(HttpBridge.isAllowedUrl("http://www.googleapis.com/drive/v3/files"))
        assertFalse(HttpBridge.isAllowedUrl("https://evil.example.com/drive/v3/files"))
        assertFalse(HttpBridge.isAllowedUrl("https://127.0.0.1:8000/api/notes"))
        assertFalse(HttpBridge.isAllowedUrl("https://www.googleapis.com@evil.example.com/token"))
        assertFalse(HttpBridge.isAllowedUrl("not a url"))
    }

    /** A server that sends one byte per read, with a fake clock moving 1 s per read. */
    private class Trickle(private val total: Int, private val clock: LongArray) : InputStream() {
        private var sent = 0
        override fun read(): Int = if (sent < total) { sent++; clock[0] += 1_000_000_000L; 'x'.code } else -1
        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (sent >= total) return -1
            b[off] = 'x'.code.toByte()
            sent++
            clock[0] += 1_000_000_000L
            return 1
        }
    }

    fun testATricklingResponseStopsAtTheDeadline() {
        val clock = longArrayOf(0L)
        // 10 minutes of one byte per second against a 5 minute deadline.
        val input = Trickle(600, clock)
        val deadline = 300L * 1_000_000_000L
        try {
            HttpBridge.readBody(input, deadline, now = { clock[0] })
            fail("expected TooSlow")
        } catch (_: HttpBridge.TooSlow) {
        }
        assertTrue("stopped soon after the deadline", clock[0] <= deadline + 1_000_000_000L)
    }

    fun testAFastResponseIsReadWhole() {
        val data = ByteArray(100_000) { (it % 251).toByte() }
        val got = HttpBridge.readBody(ByteArrayInputStream(data), Long.MAX_VALUE, now = { 0L })
        assertTrue(data.contentEquals(got))
    }

    fun testATooBigResponseIsRefused() {
        try {
            HttpBridge.readBody(ByteArrayInputStream(ByteArray(2_000)), Long.MAX_VALUE, maxBytes = 1_000, now = { 0L })
            fail("expected TooBig")
        } catch (_: HttpBridge.TooBig) {
        }
    }
}

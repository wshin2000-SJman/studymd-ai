package com.mytinylibrary.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class ServerSessionTest {
    @Test
    fun firstOpenStartsTheServer() {
        val s = ServerSession()
        var starts = 0
        val url = s.urlForOpen(start = { starts++; """{"port":4242,"code":"c1"}""" }, newCode = { "unused" })
        assertEquals("http://127.0.0.1:4242/?launch=c1", url)
        assertEquals(1, starts)
        assertEquals(4242, s.port)
    }

    @Test
    fun laterOpensOnlyAskForAFreshCode() {
        val s = ServerSession()
        var starts = 0
        s.urlForOpen(start = { starts++; """{"port":4242,"code":"c1"}""" }, newCode = { "x" })
        val again = s.urlForOpen(start = { starts++; """{"port":4242,"code":"c1"}""" }, newCode = { "c2" })
        assertEquals("http://127.0.0.1:4242/?launch=c2", again)
        assertEquals(1, starts)
    }

    @Test
    fun reopenAfterRestartUsesFreshCode() {
        // Process 1 opened the page with code c1, then the process died.
        val first = ServerSession()
        first.urlForOpen(start = { """{"port":4242,"code":"c1"}""" }, newCode = { "" })

        // Process 2: a new session (statics are gone); the WebView is recreated.
        val second = ServerSession()
        var starts = 0
        val url = second.urlForOpen(
            start = { starts++; """{"port":5151,"code":"c9"}""" },
            newCode = { "" }, // the new process has no server yet
        )
        assertEquals(1, starts)
        assertEquals("http://127.0.0.1:5151/?launch=c9", url)
    }

    @Test
    fun emptyCodeFallsBackToStart() {
        val s = ServerSession()
        s.urlForOpen(start = { """{"port":4242,"code":"c1"}""" }, newCode = { "" })
        var starts = 0
        val url = s.urlForOpen(start = { starts++; """{"port":4242,"code":"c3"}""" }, newCode = { "" })
        assertEquals(1, starts)
        assertEquals("http://127.0.0.1:4242/?launch=c3", url)
    }

    @Test
    fun startErrorsBecomeStartFailed() {
        val s = ServerSession()
        val e = assertThrows(StartFailed::class.java) {
            s.urlForOpen(start = { """{"error":"the notes folder is a system folder"}""" }, newCode = { "" })
        }
        assertEquals("the notes folder is a system folder", e.message)
        assertEquals(0, s.port)
        assertThrows(StartFailed::class.java) { s.urlForOpen(start = { null }, newCode = { "" }) }
        assertThrows(StartFailed::class.java) { s.urlForOpen(start = { "garbage" }, newCode = { "" }) }
        assertThrows(StartFailed::class.java) { s.urlForOpen(start = { """{"port":0,"code":"a"}""" }, newCode = { "" }) }
        assertThrows(StartFailed::class.java) { s.urlForOpen(start = { """{"port":4242,"code":""}""" }, newCode = { "" }) }
    }

    @Test
    fun codeIsUrlEncoded() {
        assertEquals("http://127.0.0.1:1/?launch=a%2Bb%26c", ServerSession.launchUrl(1, "a+b&c"))
    }
}

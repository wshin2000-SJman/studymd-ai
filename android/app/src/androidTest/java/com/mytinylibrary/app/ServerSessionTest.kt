package com.mytinylibrary.app

import junit.framework.TestCase

/** Pure JVM logic, run on the emulator by the platform JUnit 3 runner (no extra libraries). */
class ServerSessionTest : TestCase() {
    fun testFirstOpenStartsTheServer() {
        val s = ServerSession()
        var starts = 0
        val url = s.urlForOpen(start = { starts++; """{"port":4242,"code":"c1"}""" }, newCode = { "unused" })
        assertEquals("http://127.0.0.1:4242/?launch=c1", url)
        assertEquals(1, starts)
        assertEquals(4242, s.port)
    }

    fun testLaterOpensOnlyAskForAFreshCode() {
        val s = ServerSession()
        var starts = 0
        s.urlForOpen(start = { starts++; """{"port":4242,"code":"c1"}""" }, newCode = { "x" })
        val again = s.urlForOpen(start = { starts++; """{"port":4242,"code":"c1"}""" }, newCode = { "c2" })
        assertEquals("http://127.0.0.1:4242/?launch=c2", again)
        assertEquals(1, starts)
    }

    fun testReopenAfterRestartUsesFreshCode() {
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

    fun testEmptyCodeFallsBackToStart() {
        val s = ServerSession()
        s.urlForOpen(start = { """{"port":4242,"code":"c1"}""" }, newCode = { "" })
        var starts = 0
        val url = s.urlForOpen(start = { starts++; """{"port":4242,"code":"c3"}""" }, newCode = { "" })
        assertEquals(1, starts)
        assertEquals("http://127.0.0.1:4242/?launch=c3", url)
    }

    fun testStartErrorsBecomeStartFailed() {
        val s = ServerSession()
        val e = startFails(s) { """{"error":"the notes folder is a system folder"}""" }
        assertEquals("the notes folder is a system folder", e.message)
        assertEquals(0, s.port)
        startFails(s) { null }
        startFails(s) { "garbage" }
        startFails(s) { """{"port":0,"code":"a"}""" }
        startFails(s) { """{"port":4242,"code":""}""" }
    }

    fun testCodeIsUrlEncoded() {
        assertEquals("http://127.0.0.1:1/?launch=a%2Bb%26c", ServerSession.launchUrl(1, "a+b&c"))
    }

    private fun startFails(s: ServerSession, start: () -> String?): StartFailed {
        try {
            s.urlForOpen(start = start, newCode = { "" })
        } catch (e: StartFailed) {
            return e
        }
        throw AssertionError("expected StartFailed")
    }
}

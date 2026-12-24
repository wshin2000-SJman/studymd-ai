package com.mytinylibrary.app

import junit.framework.TestCase

/** Pure JVM logic, run on the emulator by the platform JUnit 3 runner (no extra libraries). */
class ShellUrlsTest : TestCase() {
    private val port = 41234
    private val origin = "http://127.0.0.1:$port"
    private val ticket = "0123456789abcdef0123456789abcdef"

    private fun main(url: String) = ShellUrls.classify(url, true, port)
    private fun frame(url: String) = ShellUrls.classify(url, false, port)

    fun testOurOriginIsInApp() {
        assertEquals(Action.InApp, main("$origin/?launch=abc"))
        assertEquals(Action.InApp, main("$origin/relaunch"))
    }

    fun testAnotherPortOrHostIsExternal() {
        assertEquals(Action.External("http://127.0.0.1:9999/"), main("http://127.0.0.1:9999/"))
        assertEquals(Action.External("http://localhost:$port/"), main("http://localhost:$port/"))
        assertEquals(Action.External("https://127.0.0.1:$port/"), main("https://127.0.0.1:$port/"))
        // User info can hide the real host.
        assertEquals(Action.External("http://127.0.0.1:$port@evil.example/"), main("http://127.0.0.1:$port@evil.example/"))
    }

    fun testWebLinksAreExternal() {
        assertEquals(Action.External("https://example.com"), main("https://example.com"))
        assertEquals(Action.External("http://example.com/a?b=c"), main("http://example.com/a?b=c"))
    }

    fun testOtherSchemesAreBlocked() {
        assertEquals(Action.Block, main("javascript:alert(1)"))
        assertEquals(Action.Block, main("intent://scan/#Intent;scheme=zxing;end"))
        assertEquals(Action.Block, main("file:///data/data/com.mytinylibrary.app/files/data/settings.json"))
        assertEquals(Action.Block, main("content://com.example/x"))
        assertEquals(Action.Block, main("data:text/html,hi"))
        assertEquals(Action.Block, main("not a url"))
    }

    fun testPdfCommandInMainFrame() {
        assertEquals(Action.Pdf("받은 파일/a b.pdf", 3), main("mtl://pdf?path=%EB%B0%9B%EC%9D%80%20%ED%8C%8C%EC%9D%BC%2Fa%20b.pdf&page=3"))
        assertEquals(Action.Pdf("a+b.pdf", 0), main("mtl://pdf?path=a%2Bb.pdf"))
        assertEquals(Action.Pdf("x.pdf", 0), main("mtl://pdf?path=x.pdf&page=-2"))
        assertEquals(Action.Block, main("mtl://pdf?page=1"))
        assertEquals(Action.Block, main("mtl://pdf?path=%E0%A4%A"))
    }

    fun testSubframePdfIsBlocked() {
        assertEquals(Action.Block, frame("mtl://pdf?path=x.pdf"))
    }

    fun testKeepScreenOn() {
        assertEquals(Action.KeepScreenOn(true), main("mtl://keep-screen-on?on=1"))
        assertEquals(Action.KeepScreenOn(false), main("mtl://keep-screen-on?on=0"))
        assertEquals(Action.Block, main("mtl://keep-screen-on?on=yes"))
        assertEquals(Action.Block, frame("mtl://keep-screen-on?on=1"))
        assertEquals(Action.Block, main("mtl://other?x=1"))
    }

    // Navigations as shouldOverrideUrlLoading sees them. Chromium sends only non-http(s) sub-frame
    // navigations there; for http(s) frames the server's frame-ancestors 'none' / X-Frame-Options:
    // DENY is the primary guard and blockFrameDocument (below) the native second layer.
    fun testSubframeOnlyForTheHtmlViewer() {
        assertEquals(Action.InApp, frame("$origin/view/$ticket/x.html"))
        assertEquals(Action.InApp, frame("$origin/view/$ticket/%ED%95%9C.html"))
        assertEquals(Action.Block, frame("$origin/api/notes"))
        assertEquals(Action.Block, frame("$origin/"))
        assertEquals(Action.Block, frame("$origin/view/short/x.html"))
        assertEquals(Action.Block, frame("$origin/view/${ticket.uppercase()}/x.html"))
        assertEquals(Action.Block, frame("https://example.com"))
        assertEquals(Action.Block, frame("http://127.0.0.1:9999/view/$ticket/x.html"))
        assertEquals(Action.Block, frame("javascript:alert(1)"))
    }

    fun testNoPortMeansNothingIsOurs() {
        assertEquals(Action.External("$origin/"), ShellUrls.classify("$origin/", true, 0))
        assertFalse(ShellUrls.allowRequest("$origin/", 0))
    }

    fun testRequestsStayOnOurOrigin() {
        assertTrue(ShellUrls.allowRequest("$origin/assets/index.js", port))
        assertTrue(ShellUrls.allowRequest("$origin/api/notes?kinds=all", port))
        assertTrue(ShellUrls.allowRequest("data:image/png;base64,AAAA", port))
        assertTrue(ShellUrls.allowRequest("blob:$origin/1234-5678", port))
        assertTrue(ShellUrls.allowRequest("about:blank", port))
        assertFalse(ShellUrls.allowRequest("https://example.com/font.woff2", port))
        assertFalse(ShellUrls.allowRequest("http://127.0.0.1:9999/", port))
        assertFalse(ShellUrls.allowRequest("blob:https://example.com/1234", port))
        assertFalse(ShellUrls.allowRequest("file:///etc/hosts", port))
        assertFalse(ShellUrls.allowRequest("mtl://pdf?path=x.pdf", port))
    }

    private fun frameDoc(url: String, headers: Map<String, String>, isMainFrame: Boolean = false) =
        ShellUrls.blockFrameDocument(url, isMainFrame, port, headers)

    fun testFrameDocumentOutsideTheViewerIsBlocked() {
        assertTrue(frameDoc("$origin/api/notes", mapOf("Sec-Fetch-Dest" to "iframe")))
        assertTrue(frameDoc("$origin/api/notes", mapOf("sec-fetch-dest" to "frame")))
        assertTrue(frameDoc("$origin/", mapOf("Sec-Fetch-Dest" to "document")))
        // No Sec-Fetch-Dest: decided by Accept.
        assertTrue(frameDoc("$origin/api/notes", mapOf("Accept" to "text/html,application/xhtml+xml,*/*;q=0.8")))
    }

    fun testViewerDocumentsAndSubresourcesPass() {
        assertFalse(frameDoc("$origin/view/$ticket/a.html", mapOf("Sec-Fetch-Dest" to "iframe")))
        assertFalse(frameDoc("$origin/view/$ticket/a.html", mapOf("Accept" to "text/html")))
        assertFalse(frameDoc("$origin/view/$ticket/a.png", mapOf("Accept" to "image/*")))
        // The app's own fetches and assets.
        assertFalse(frameDoc("$origin/api/notes", mapOf("Accept" to "*/*")))
        assertFalse(frameDoc("$origin/api/notes", mapOf("Sec-Fetch-Dest" to "empty", "Accept" to "text/html")))
        assertFalse(frameDoc("$origin/assets/x.png", mapOf("Sec-Fetch-Dest" to "image")))
        assertFalse(frameDoc("$origin/api/notes", emptyMap()))
    }

    fun testMainFrameAndOtherOriginsAreNotHandledHere() {
        assertFalse(frameDoc("$origin/", mapOf("Sec-Fetch-Dest" to "document"), isMainFrame = true))
        assertFalse(frameDoc("https://example.com/", mapOf("Sec-Fetch-Dest" to "iframe")))
        assertFalse(frameDoc("not a url", mapOf("Sec-Fetch-Dest" to "iframe")))
    }
}

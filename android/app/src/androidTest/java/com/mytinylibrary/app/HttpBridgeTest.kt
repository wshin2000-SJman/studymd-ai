package com.mytinylibrary.app

import junit.framework.TestCase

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
}

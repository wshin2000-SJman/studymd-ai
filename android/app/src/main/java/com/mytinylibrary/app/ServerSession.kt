package com.mytinylibrary.app

import java.net.URLEncoder

/** The server could not start (or answered something unreadable). */
class StartFailed(message: String) : Exception(message)

/**
 * The address the WebView opens. One instance lives as long as the process (the server does too):
 * the first open starts the server, later opens only ask for a fresh one-time launch code. After the
 * process died, a new instance starts the server again, so a reopened WebView never reuses a code.
 */
class ServerSession {
    @Volatile
    var port: Int = 0
        private set

    /**
     * `http://127.0.0.1:<port>/?launch=<code>`. [start] is `NativeServer.start(...)` (JSON
     * `{"port","code"}` or `{"error"}`), [newCode] is `NativeServer.newLaunchCode()` ("" = not
     * started). Blocks while the server starts: call it off the main thread.
     */
    @Synchronized
    fun urlForOpen(start: () -> String?, newCode: () -> String?): String {
        if (port > 0) {
            val code = newCode().orEmpty()
            if (code.isNotEmpty()) return launchUrl(port, code)
        }
        val answer = Json.parseFlat(start().orEmpty())
            ?: throw StartFailed("unreadable answer from the server")
        (answer["error"] as? String)?.let { throw StartFailed(it) }
        val p = (answer["port"] as? Long)?.toInt() ?: 0
        val code = answer["code"] as? String
        if (p !in 1..65535 || code.isNullOrEmpty()) throw StartFailed("the server gave no address")
        port = p
        return launchUrl(p, code)
    }

    companion object {
        fun launchUrl(port: Int, code: String): String =
            "http://127.0.0.1:$port/?launch=" + URLEncoder.encode(code, "UTF-8")
    }
}

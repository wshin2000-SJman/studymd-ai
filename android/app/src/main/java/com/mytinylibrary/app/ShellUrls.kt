package com.mytinylibrary.app

import java.net.URI
import java.net.URISyntaxException
import java.net.URLDecoder

/** What the shell does with a URL the WebView wants to load. */
sealed class Action {
    /** Our own server: load it in the WebView. */
    object InApp : Action()

    /** `mtl://pdf?path=<enc>&page=<n>`: open the PDF screen (`page` counts from 0). */
    data class Pdf(val path: String, val page: Int) : Action()

    /** `mtl://keep-screen-on?on=1|0`. */
    data class KeepScreenOn(val on: Boolean) : Action()

    /** A web link: hand it to the system browser. */
    data class External(val url: String) : Action()

    /** Refuse quietly. */
    object Block : Action()
}

/** The WebView's URL rules. Pure (java.net only) so the JVM tests cover them. */
object ShellUrls {
    /** The HTML viewer's address: `/view/<32 lowercase hex ticket>/<file>` (htmlview.rs). */
    private val VIEW_PATH = Regex("^/view/[0-9a-f]{32}/.+")

    /**
     * A navigation (main frame or a frame inside the page).
     *  - Main frame: our origin → [Action.InApp]; `mtl://pdf` and `mtl://keep-screen-on` → their
     *    actions; other http(s) → [Action.External]; anything else → [Action.Block].
     *  - Sub frame: only the HTML viewer address on our origin is [Action.InApp]. Everything else is
     *    [Action.Block]: the sandboxed HTML page can navigate its own frame, and `mtl://` must only
     *    come from the app page itself.
     */
    fun classify(url: String, isMainFrame: Boolean, port: Int): Action {
        val uri = parse(url) ?: return Action.Block
        return when (uri.scheme?.lowercase()) {
            "mtl" -> if (isMainFrame) shellCommand(uri) else Action.Block
            "http", "https" -> when {
                isOurs(uri, port) ->
                    if (isMainFrame || VIEW_PATH.matches(uri.rawPath ?: "")) Action.InApp else Action.Block
                isMainFrame -> Action.External(url)
                else -> Action.Block
            }
            else -> Action.Block
        }
    }

    /**
     * Any request the page makes (`shouldInterceptRequest`: pages, scripts, images, fetches, frames).
     * Only our origin goes out; `data:`, `blob:` (of our origin) and `about:` never leave the phone.
     */
    fun allowRequest(url: String, port: Int): Boolean {
        val uri = parse(url) ?: return false
        return when (uri.scheme?.lowercase()) {
            "http", "https" -> isOurs(uri, port)
            "data", "about" -> true
            "blob" -> parse(uri.rawSchemeSpecificPart ?: "")?.let { isOurs(it, port) } ?: false
            else -> false
        }
    }

    /** `http://127.0.0.1:<port>` exactly (no user info, which could hide another host). */
    fun isOurs(uri: URI, port: Int): Boolean =
        port > 0 &&
            uri.scheme.equals("http", ignoreCase = true) &&
            uri.rawUserInfo == null &&
            uri.host == "127.0.0.1" &&
            uri.port == port

    private fun shellCommand(uri: URI): Action {
        val q = query(uri) ?: return Action.Block
        return when (uri.host?.lowercase()) {
            "pdf" -> {
                val path = q["path"]
                if (path.isNullOrEmpty()) return Action.Block
                val page = q["page"]?.toIntOrNull()?.takeIf { it >= 0 } ?: 0
                Action.Pdf(path, page)
            }
            "keep-screen-on" -> when (q["on"]) {
                "1" -> Action.KeepScreenOn(true)
                "0" -> Action.KeepScreenOn(false)
                else -> Action.Block
            }
            else -> Action.Block
        }
    }

    /** The decoded query parameters (first value wins), or null when one can't be decoded. */
    private fun query(uri: URI): Map<String, String>? {
        val raw = uri.rawQuery ?: return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (part in raw.split('&')) {
            if (part.isEmpty()) continue
            val k = part.substringBefore('=')
            val v = if ('=' in part) part.substringAfter('=') else ""
            try {
                val key = URLDecoder.decode(k, "UTF-8")
                if (key !in out) out[key] = URLDecoder.decode(v, "UTF-8")
            } catch (ignored: IllegalArgumentException) {
                return null
            }
        }
        return out
    }

    private fun parse(url: String): URI? = try {
        URI(url)
    } catch (ignored: URISyntaxException) {
        null
    }
}

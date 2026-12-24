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
     * A navigation, as `shouldOverrideUrlLoading` sees it.
     *  - Main frame: our origin → [Action.InApp]; `mtl://pdf` and `mtl://keep-screen-on` → their
     *    actions; other http(s) → [Action.External]; anything else → [Action.Block].
     *  - Sub frame: only the HTML viewer address on our origin is [Action.InApp], everything else is
     *    [Action.Block] (`mtl://` must only come from the app page itself). Note: Chromium WebView
     *    sends only non-http(s) sub-frame navigations here. For an http(s) frame the primary guard
     *    is the server: every response outside `/view/` carries `frame-ancestors 'none'` and
     *    `X-Frame-Options: DENY`, so it can't be shown in a frame. [blockFrameDocument] in
     *    `shouldInterceptRequest` is a second, best-effort layer.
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

    /**
     * Second layer behind the server's `frame-ancestors 'none'` / `X-Frame-Options: DENY`: true
     * when a request on our origin outside `/view/<ticket>/` looks like a frame document (the
     * sandboxed HTML page navigating its frame to e.g. `/api/notes`). It is decided from the
     * request headers: `Sec-Fetch-Dest` (iframe, frame or document) when the WebView gives it, else
     * an `Accept` starting with `text/html`. Main-frame requests and other origins are not handled
     * here (false); images, css and scripts stay with [allowRequest]. Header names are matched
     * without regard to case.
     */
    fun blockFrameDocument(url: String, isMainFrame: Boolean, port: Int, headers: Map<String, String>): Boolean {
        if (isMainFrame) return false
        val uri = parse(url) ?: return false
        if (!isOurs(uri, port) || VIEW_PATH.matches(uri.rawPath ?: "")) return false
        fun header(name: String): String? =
            headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value?.trim()?.lowercase()
        val dest = header("Sec-Fetch-Dest")
        if (!dest.isNullOrEmpty()) return dest == "iframe" || dest == "frame" || dest == "document"
        return header("Accept")?.startsWith("text/html") == true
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

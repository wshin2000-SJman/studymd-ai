package com.mytinylibrary.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedDispatcher
import java.io.ByteArrayInputStream
import java.io.File
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.max

/**
 * The single app screen: starts the Rust server off the main thread, then shows the phone UI in a
 * WebView. Handles back, "open with" / share, the PDF screen and keeping the screen on.
 */
class MainActivity : Activity() {
    companion object {
        /** Lives as long as the process, like the server. */
        val session = ServerSession()

        /** The notes folder the running server was started with (fixed for the process). */
        @Volatile
        var runningNotesDir: File? = null

        /** Fresh pages after a crashed page renderer, in this process (main thread only). */
        private var rendererRestarts = 0
        private const val MAX_RENDERER_RESTARTS = 3

        const val PREFS = "shell"
        const val KEY_ASKED_ALL_FILES = "asked_all_files"
        private const val REQ_PDF = 1
        private const val REQ_STORAGE = 2
        private const val PAGE_CALL_TRIES = 80
        private const val PAGE_CALL_DELAY_MS = 250L
        private const val MAX_SHARED_TEXT_BYTES = 5 * 1024 * 1024
        private const val MAX_RECEIVED_FILE_BYTES = 200L * 1024 * 1024
        /** Shared text larger than this is not kept across a restart (the saved state must stay small). */
        private const val MAX_SAVED_TEXT_BYTES = 100 * 1024
        private const val STATE_PENDING = "pendingIntents"
        private const val INCOMING = "incoming"
    }

    private val main = Handler(Looper.getMainLooper())
    private val worker: ExecutorService = Executors.newSingleThreadExecutor()
    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var statusBox: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var retryButton: Button

    private var webViewGone = false
    private var starting = false
    private var pageRequested = false
    private var waitingForSettings = false
    private val pendingIntents = ArrayList<Intent>()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        buildViews()
        setContentView(root)
        fitSystemBars(this, root)
        registerBack()

        // Leftovers of a copy cut off when an earlier process died mid-import (first activity of
        // this process only: a finished activity's worker may still be copying).
        if (session.port == 0) worker.execute { File(cacheDir, INCOMING).listFiles()?.forEach { it.delete() } }

        // After a restore the launch intent was already taken; only what was still waiting comes back.
        if (savedInstanceState == null) {
            takeIntent(intent)
        } else {
            savedPendingIntents(savedInstanceState).forEach { takeIntent(it) }
        }

        if (session.port > 0 || hasAllFiles() || prefs().getBoolean(KEY_ASKED_ALL_FILES, false)) {
            startServer()
        } else {
            askAllFilesOnce()
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        // A large shared text would make the saved state too big for Android (it can crash the app):
        // such a share is dropped here and has to be shared again.
        val keep = pendingIntents.filter { savedTextBytes(it) <= MAX_SAVED_TEXT_BYTES }
        if (keep.isNotEmpty()) outState.putParcelableArrayList(STATE_PENDING, ArrayList(keep))
    }

    /** Rough size (UTF-16 bytes) of the intent's shared text. */
    private fun savedTextBytes(intent: Intent): Int =
        (intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.length ?: 0) * 2

    private fun savedPendingIntents(state: Bundle): List<Intent> =
        if (Build.VERSION.SDK_INT >= 33) {
            state.getParcelableArrayList(STATE_PENDING, Intent::class.java).orEmpty()
        } else {
            @Suppress("DEPRECATION")
            state.getParcelableArrayList<Intent>(STATE_PENDING).orEmpty()
        }

    /** uiMode is handled here (no recreate, so the page is not reloaded on a dark-mode switch). */
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // The shell colours are fixed (Warm Paper, no night variant); re-applied in case the
        // system redrew the bars.
        root.setBackgroundColor(getColor(R.color.shell_bg))
        if (!webViewGone) webView.setBackgroundColor(getColor(R.color.shell_bg))
        statusText.setTextColor(getColor(R.color.shell_text))
        applySystemBarColors(this)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        takeIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        if (!webViewGone) webView.onResume()
        if (waitingForSettings) {
            waitingForSettings = false
            startServer()
        }
    }

    override fun onPause() {
        // Lets the page see visibilitychange (the drafts journal flushes on hide).
        if (!webViewGone) webView.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        worker.shutdown()
        dropWebView()
        super.onDestroy()
    }

    private fun dropWebView() {
        if (webViewGone) return
        webViewGone = true
        root.removeView(webView)
        webView.destroy()
    }

    // ---- views ----

    private fun buildViews() {
        root = FrameLayout(this)
        root.setBackgroundColor(getColor(R.color.shell_bg))

        webView = WebView(this)
        webView.visibility = View.INVISIBLE
        webView.setBackgroundColor(getColor(R.color.shell_bg))
        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            mediaPlaybackRequiresUserGesture = true
            // Pinch zoom stays off: WebView zoom scales the whole app page (bars, editor), not just
            // the HTML viewer frame.
            builtInZoomControls = false
            displayZoomControls = false
            userAgentString = "$userAgentString MTLAndroid/${BuildConfig.VERSION_NAME}"
            // One look (Warm Paper) also in dark mode: no forced darkening of pages.
            if (Build.VERSION.SDK_INT >= 33) {
                isAlgorithmicDarkeningAllowed = false
            } else {
                @Suppress("DEPRECATION")
                forceDark = WebSettings.FORCE_DARK_OFF
            }
        }
        webView.webViewClient = ShellClient()
        webView.webChromeClient = WebChromeClient() // default alert/confirm dialogs
        root.addView(webView, FrameLayout.LayoutParams(MATCH, MATCH))

        statusBox = LinearLayout(this)
        statusBox.orientation = LinearLayout.VERTICAL
        statusBox.gravity = Gravity.CENTER
        val pad = dp(24)
        statusBox.setPadding(pad, pad, pad, pad)
        statusText = TextView(this)
        statusText.setTextColor(getColor(R.color.shell_text))
        statusText.textSize = 17f
        statusText.gravity = Gravity.CENTER
        statusText.setText(R.string.loading)
        retryButton = Button(this)
        retryButton.setText(R.string.retry)
        retryButton.visibility = View.GONE
        // After the page renderer gave up, a fresh activity (and WebView) is the way back.
        retryButton.setOnClickListener { if (webViewGone) recreate() else startServer() }
        statusBox.addView(statusText, LinearLayout.LayoutParams(WRAP, WRAP))
        statusBox.addView(retryButton, LinearLayout.LayoutParams(WRAP, WRAP).apply { topMargin = dp(16) })
        root.addView(statusBox, FrameLayout.LayoutParams(MATCH, MATCH))
    }

    private fun showStatus(text: String, canRetry: Boolean) {
        statusText.text = text
        retryButton.visibility = if (canRetry) View.VISIBLE else View.GONE
        statusBox.visibility = View.VISIBLE
        if (!webViewGone) webView.visibility = View.INVISIBLE
    }

    // ---- storage permission ----

    private fun prefs() = getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun hasAllFiles(): Boolean =
        if (Build.VERSION.SDK_INT >= 30) Environment.isExternalStorageManager()
        else checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED

    /** First start only: a plain explanation, then settings (11+) or the system prompt (10). */
    private fun askAllFilesOnce() {
        val legacy = Build.VERSION.SDK_INT < 30
        AlertDialog.Builder(this)
            .setTitle(R.string.perm_title)
            .setMessage(R.string.perm_body)
            .setCancelable(false)
            .setPositiveButton(if (legacy) R.string.perm_allow else R.string.perm_open_settings) { _, _ ->
                markAsked()
                if (legacy) requestLegacyStorage() else openAllFilesSettings()
            }
            .setNegativeButton(R.string.perm_later) { _, _ ->
                markAsked()
                startServer()
            }
            .show()
    }

    /** Saved only when a button is picked: a dialog cut off by a crash asks again next time. */
    private fun markAsked() {
        prefs().edit().putBoolean(KEY_ASKED_ALL_FILES, true).apply()
    }

    private fun requestLegacyStorage() {
        requestPermissions(
            arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE, Manifest.permission.READ_EXTERNAL_STORAGE),
            REQ_STORAGE,
        )
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_STORAGE) startServer()
    }

    private fun openAllFilesSettings() {
        val forApp = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:$packageName"))
        val general = Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)
        for (i in listOf(forApp, general)) {
            try {
                startActivity(i)
                waitingForSettings = true // onResume starts the server
                return
            } catch (ignored: ActivityNotFoundException) {
            }
        }
        startServer()
    }

    // ---- server ----

    private fun startServer() {
        if (starting || pageRequested) return
        starting = true
        showStatus(getString(R.string.loading), canRetry = false)
        val allFiles = hasAllFiles()
        val external = getExternalFilesDir(null) ?: File(filesDir, "external")
        @Suppress("DEPRECATION")
        val documents = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS)
        val data = Storage.dataDir(filesDir)
        val suffix = getString(R.string.moved_name_suffix)
        worker.execute {
            val result = runCatching {
                var (notes, fallback) = Storage.notesDir(allFiles, external, documents)
                var documentsFailed = false
                if (!Storage.prepare(notes)) {
                    val second = Storage.notesDir(false, external, documents)
                    notes = second.first
                    fallback = second.second
                    documentsFailed = allFiles
                    if (!Storage.prepare(notes)) throw StartFailed("no folder for the notes: ${notes.path}")
                }
                if (!Storage.prepare(data)) throw StartFailed("no folder for the app data: ${data.path}")
                if (Storage.nests(data, notes)) throw StartFailed("the notes folder and the app data overlap")
                // Notes kept in the app's own folder before "All files access" was granted move to
                // the shared folder (audit A2). Only before this process starts its server: a
                // running server keeps the folder it was started with.
                var moved: Storage.MoveResult? = null
                if (!fallback && session.port == 0 && runningNotesDir == null) {
                    val old = Storage.notesDir(false, external, documents).first
                    if (!Storage.nests(old, notes) && Storage.hasEntries(old)) {
                        main.post { if (!isDestroyed) statusText.setText(R.string.moving_notes) }
                        moved = Storage.moveNotes(old, notes, suffix)
                    }
                }
                val url = session.urlForOpen(
                    start = { NativeServer.start(data.path, notes.path, fallback) },
                    newCode = { NativeServer.newLaunchCode() },
                )
                if (runningNotesDir == null) runningNotesDir = notes
                StartInfo(url, moved, documentsFailed)
            }
            main.post {
                if (isDestroyed) return@post
                starting = false
                result.fold(
                    onSuccess = {
                        openPage(it.url)
                        tellAboutTheFolder(it)
                    },
                    onFailure = { e ->
                        // UnsatisfiedLinkError (no libmtl.so) lands here too.
                        showStatus(getString(R.string.start_failed, e.message ?: e.javaClass.simpleName), canRetry = true)
                    },
                )
            }
        }
    }

    /** What the start found out about the notes folder. */
    private class StartInfo(val url: String, val moved: Storage.MoveResult?, val documentsFailed: Boolean)

    /** A plain notice when notes were moved, or when the shared folder could not be used. */
    private fun tellAboutTheFolder(info: StartInfo) {
        val parts = ArrayList<String>()
        val moved = info.moved
        if (moved != null && moved.anything) {
            if (moved.moved > 0) parts.add(getString(R.string.notes_moved, moved.moved))
            if (moved.renamed > 0) {
                parts.add(getString(R.string.notes_moved_renamed, moved.renamed, getString(R.string.moved_name_suffix)))
            }
            if (moved.failed > 0) parts.add(getString(R.string.notes_move_failed, moved.failed))
        }
        if (info.documentsFailed) parts.add(getString(R.string.documents_unavailable))
        if (parts.isEmpty()) return
        AlertDialog.Builder(this)
            .setTitle(R.string.notes_folder_title)
            .setMessage(parts.joinToString("\n\n"))
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }

    private fun openPage(url: String) {
        pageRequested = true
        statusBox.visibility = View.GONE
        webView.visibility = View.VISIBLE
        webView.loadUrl(url)
        drainIntents()
    }

    /** Calls `window.<fn>(<arg>)` once the page has installed it (it appears after React starts). */
    private fun callPage(fn: String, argJs: String, attempt: Int = 0) {
        if (isDestroyed || webViewGone) return
        if (!pageRequested) {
            if (attempt < PAGE_CALL_TRIES) main.postDelayed({ callPage(fn, argJs, attempt + 1) }, PAGE_CALL_DELAY_MS)
            return
        }
        val js = "(function(){var f=window.$fn;if(typeof f!=='function')return false;f($argJs);return true})()"
        webView.evaluateJavascript(js) { r ->
            if (r != "true" && attempt < PAGE_CALL_TRIES) {
                main.postDelayed({ callPage(fn, argJs, attempt + 1) }, PAGE_CALL_DELAY_MS)
            }
        }
    }

    /** For the instrumentation smoke test. */
    fun evaluateForTest(js: String, callback: (String?) -> Unit) {
        if (!pageRequested || webViewGone) callback(null) else webView.evaluateJavascript(js) { callback(it) }
    }

    // ---- back ----

    private fun registerBack() {
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { onBack() }
        }
    }

    @Deprecated("Android 12 and older only; 13+ uses the OnBackInvokedCallback")
    override fun onBackPressed() {
        onBack()
    }

    private fun onBack() {
        if (!pageRequested || webViewGone) {
            finish()
            return
        }
        webView.evaluateJavascript("window.mtlBack ? window.mtlBack() : false") { r ->
            if (r != "true" && !isFinishing) finish()
        }
    }

    // ---- WebView rules ----

    private inner class ShellClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
            navigate(request.url.toString(), request.isForMainFrame)

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url.toString()
            val port = session.port
            if (!ShellUrls.allowRequest(url, port)) return forbidden()
            // Second layer only: the server already forbids framing anything outside /view/
            // (frame-ancestors 'none', X-Frame-Options: DENY). Chromium doesn't send http(s)
            // sub-frame navigations to shouldOverrideUrlLoading, so this is the native check.
            val headers = request.requestHeaders ?: emptyMap()
            if (ShellUrls.blockFrameDocument(url, request.isForMainFrame, port, headers)) return forbidden()
            return null
        }

        private fun forbidden() =
            WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // The page's renderer died: start over with a fresh page (and launch code), at most
            // MAX_RENDERER_RESTARTS times per process; after that the status screen with Retry.
            dropWebView()
            if (rendererRestarts < MAX_RENDERER_RESTARTS) {
                rendererRestarts++
                recreate()
            } else {
                showStatus(getString(R.string.page_crashed), canRetry = true)
            }
            return true
        }
    }

    /** True = the WebView must not load it. */
    private fun navigate(url: String, isMainFrame: Boolean): Boolean =
        when (val a = ShellUrls.classify(url, isMainFrame, session.port)) {
            Action.InApp -> false
            is Action.Pdf -> {
                openPdf(a)
                true
            }
            is Action.KeepScreenOn -> {
                if (a.on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                true
            }
            is Action.External -> {
                openExternal(a.url)
                true
            }
            Action.Block -> true
        }

    private fun openExternal(url: String) {
        val i = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE)
        try {
            startActivity(i)
        } catch (ignored: ActivityNotFoundException) {
            Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show()
        }
    }

    // ---- PDF ----

    private fun openPdf(a: Action.Pdf) {
        val notes = runningNotesDir ?: return
        val i = Intent(this, PdfActivity::class.java)
            .putExtra(PdfActivity.EXTRA_NOTES_DIR, notes.path)
            .putExtra(PdfActivity.EXTRA_PATH, a.path)
            .putExtra(PdfActivity.EXTRA_PAGE, a.page)
        startActivityForResult(i, REQ_PDF)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_PDF || resultCode != RESULT_OK || data == null) return
        val path = data.getStringExtra(PdfActivity.EXTRA_PATH) ?: return
        val page = data.getIntExtra(PdfActivity.EXTRA_PAGE, -1)
        if (page < 0) return
        // The frontend saves it with putPosition (Kotlin has no API token).
        callPage("mtlPdfClosed", "{\"path\":${Json.quote(path)},\"page\":$page}")
    }

    // ---- received files and text ----

    private fun takeIntent(intent: Intent?) {
        if (intent == null) return
        if (intent.action != Intent.ACTION_VIEW && intent.action != Intent.ACTION_SEND) return
        pendingIntents.add(intent)
        setIntent(Intent(this, MainActivity::class.java)) // not again after a recreate
        drainIntents()
    }

    private fun drainIntents() {
        if (session.port <= 0 || !pageRequested) return
        val todo = ArrayList(pendingIntents)
        pendingIntents.clear()
        for (intent in todo) worker.execute { importIntent(intent) }
    }

    /** On the worker thread. */
    private fun importIntent(intent: Intent) {
        val answer: String? = try {
            when (intent.action) {
                Intent.ACTION_VIEW -> intent.data?.let { importUri(it, intent.type) }
                Intent.ACTION_SEND -> {
                    val stream = sharedStream(intent)
                    if (stream != null) {
                        importUri(stream, intent.type)
                    } else {
                        val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
                        if (text.isNullOrEmpty()) null
                        else NativeServer.importText(intent.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty(), text)
                    }
                }
                else -> null
            }
        } catch (e: FileTooBig) {
            main.post { if (!isDestroyed) Toast.makeText(this, R.string.file_too_big, Toast.LENGTH_LONG).show() }
            return
        } catch (e: Exception) {
            Json.quote(e.message ?: e.javaClass.simpleName).let { "{\"error\":$it}" }
        } ?: return
        val parsed = Json.parseFlat(answer ?: return)
        val path = parsed?.get("path") as? String
        main.post {
            if (isDestroyed) return@post
            if (!path.isNullOrEmpty()) {
                callPage("mtlOpen", Json.quote(path))
            } else {
                val why = parsed?.get("error") as? String ?: "?"
                Toast.makeText(this, getString(R.string.import_failed, why), Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun sharedStream(intent: Intent): Uri? {
        val extra: Uri? = if (Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
        }
        return extra ?: intent.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.uri
    }

    /**
     * Copies a `content://` file into the cache, then lets the server copy it into the inbox.
     * Only `content://`: a `file://` path could point at this app's private files.
     */
    private fun importUri(uri: Uri, intentType: String?): String? {
        if (uri.scheme != "content") throw IllegalArgumentException("only content:// files can be received")
        val mime = contentResolver.getType(uri) ?: intentType
        val name = Storage.wantedName(displayName(uri) ?: uri.lastPathSegment, mime)

        // A plain-text file (e.g. a shared .txt) becomes a new note.
        if (mime?.startsWith("text/plain") == true && !Storage.hasLibraryExtension(name)) {
            val bytes = contentResolver.openInputStream(uri)?.use { input ->
                val out = java.io.ByteArrayOutputStream()
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                    if (out.size() > MAX_SHARED_TEXT_BYTES) throw IllegalArgumentException("the text is larger than 5 MB")
                }
                out.toByteArray()
            } ?: return null
            return NativeServer.importText(name.substringBeforeLast('.'), String(bytes, Charsets.UTF_8))
        }

        val dir = File(cacheDir, INCOMING)
        dir.mkdirs()
        val tmp = File(dir, UUID.randomUUID().toString())
        try {
            val input = contentResolver.openInputStream(uri) ?: return null
            input.use { inp ->
                tmp.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    var total = 0L
                    while (true) {
                        val n = inp.read(buf)
                        if (n < 0) break
                        total += n
                        if (total > MAX_RECEIVED_FILE_BYTES) throw FileTooBig()
                        out.write(buf, 0, n)
                    }
                }
            }
            return NativeServer.importFile(tmp.path, name)
        } finally {
            tmp.delete()
        }
    }

    private fun displayName(uri: Uri): String? = try {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst() && !c.isNull(0)) c.getString(0) else null
        }
    } catch (ignored: Exception) {
        null
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()
}

/** A received file over the size cap (200 MB): not copied, a plain notice instead. */
private class FileTooBig : Exception("file too big")

/**
 * Status/navigation bar colours and icon shade (fixed Warm Paper, dark icons). The theme sets
 * them at start; this re-applies them after a dark-mode switch while the activity stays (uiMode
 * handled).
 */
@Suppress("DEPRECATION")
internal fun applySystemBarColors(activity: Activity) {
    val window = activity.window
    val bg = activity.getColor(R.color.shell_bg)
    val light = activity.resources.getBoolean(R.bool.light_bars)
    if (Build.VERSION.SDK_INT < 35) {
        window.statusBarColor = bg
        window.navigationBarColor = bg
    }
    if (Build.VERSION.SDK_INT >= 30) {
        val mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
        window.insetsController?.setSystemBarsAppearance(if (light) mask else 0, mask)
    } else {
        val flags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        val decor = window.decorView
        decor.systemUiVisibility = if (light) decor.systemUiVisibility or flags else decor.systemUiVisibility and flags.inv()
    }
}

private const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
private const val WRAP = ViewGroup.LayoutParams.WRAP_CONTENT

/**
 * Android 15+ draws apps edge to edge (target 36 can't opt out), and adjustResize no longer
 * resizes the window there. From Android 11 the shell lays out edge to edge itself and pads the
 * content by the system bars and the keyboard, so the edit toolbar stays above the keyboard. On
 * Android 10 the window still fits the bars and adjustResize does the keyboard.
 */
internal fun fitSystemBars(activity: Activity, content: View) {
    if (Build.VERSION.SDK_INT < 30) return
    activity.window.setDecorFitsSystemWindows(false)
    content.setOnApplyWindowInsetsListener { v, insets ->
        val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
        val ime = insets.getInsets(WindowInsets.Type.ime())
        v.setPadding(bars.left, bars.top, bars.right, max(bars.bottom, ime.bottom))
        WindowInsets.CONSUMED
    }
}

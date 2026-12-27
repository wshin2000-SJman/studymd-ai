package com.mytinylibrary.app

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.pdf.PdfRenderer
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.text.InputType
import android.util.TypedValue
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.OverScroller
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedDispatcher
import java.io.File
import java.util.concurrent.Executors
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * The PDF screen: Android's PdfRenderer, pages drawn lazily as bitmaps, pinch zoom 1–4×, "Go to
 * page". It does not save the reading position (no API token here): on close it returns
 * `{path, page}` and MainActivity hands that to `window.mtlPdfClosed`.
 */
class PdfActivity : Activity() {
    companion object {
        const val EXTRA_NOTES_DIR = "notesDir"
        const val EXTRA_PATH = "path"
        const val EXTRA_PAGE = "page"
        private const val STATE_PAGE = "currentPage"
    }

    private var pfd: ParcelFileDescriptor? = null
    private var pages: PdfPagesView? = null
    private var relPath: String? = null
    private var currentPage = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val notes = intent.getStringExtra(EXTRA_NOTES_DIR)
        val rel = intent.getStringExtra(EXTRA_PATH)
        val file = if (notes != null && rel != null) Storage.resolvePdf(File(notes), rel) else null
        if (file == null) return closeUnreadable()

        var opened: PdfRenderer? = null
        var pageCount = 0
        var firstSize = 1 to 1
        try {
            val fd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
            pfd = fd
            val r = PdfRenderer(fd)
            opened = r
            pageCount = r.pageCount
            if (pageCount <= 0) throw IllegalStateException("no pages")
            // Only the first page here: reading every page's size on this thread froze the screen
            // ("not responding") for PDFs with thousands of pages (stability audit A6). The view
            // assumes this size for all pages and measures the rest in the background.
            val p = r.openPage(0)
            try {
                firstSize = max(1, p.width) to max(1, p.height)
            } finally {
                p.close()
            }
        } catch (ignored: Exception) {
            // Damaged, password-protected or unreadable.
            try {
                opened?.close()
                pfd?.close()
            } catch (ignored: Exception) {
            }
            pfd = null
            return closeUnreadable()
        }
        val renderer: PdfRenderer = opened ?: return closeUnreadable()
        relPath = rel
        // After a dark-mode switch (or any restart by the system) the page on screen wins over the
        // page the screen was opened at.
        val saved = savedInstanceState?.getInt(STATE_PAGE, -1) ?: -1
        val start = (if (saved >= 0) saved else intent.getIntExtra(EXTRA_PAGE, 0)).coerceIn(0, pageCount - 1)
        currentPage = start

        val root = LinearLayout(this)
        root.orientation = LinearLayout.VERTICAL
        root.setBackgroundColor(getColor(R.color.shell_bg))

        val bar = LinearLayout(this)
        bar.orientation = LinearLayout.HORIZONTAL
        bar.gravity = Gravity.CENTER_VERTICAL
        val close = Button(this, null, android.R.attr.borderlessButtonStyle)
        close.setText(R.string.pdf_close)
        close.setOnClickListener { finish() }
        val title = TextView(this)
        title.text = file.name
        title.setTextColor(getColor(R.color.shell_text))
        title.setSingleLine(true)
        title.ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
        val counter = TextView(this)
        counter.setTextColor(getColor(R.color.shell_text))
        counter.setPadding(dp(8), 0, dp(8), 0)
        val goTo = Button(this, null, android.R.attr.borderlessButtonStyle)
        goTo.setText(R.string.pdf_go_to_page)
        bar.addView(close, LinearLayout.LayoutParams(WRAP, dp(48)))
        bar.addView(title, LinearLayout.LayoutParams(0, WRAP, 1f))
        bar.addView(counter, LinearLayout.LayoutParams(WRAP, WRAP))
        bar.addView(goTo, LinearLayout.LayoutParams(WRAP, dp(48)))

        val total = pageCount
        val view = PdfPagesView(this, renderer, pageCount, firstSize, start, getString(R.string.pdf_page_failed)) {
            // Runs last on the render thread, after every render.
            try {
                renderer.close()
            } catch (ignored: Exception) {
            }
            try {
                pfd?.close()
            } catch (ignored: Exception) {
            }
        }
        view.setBackgroundColor(getColor(R.color.pdf_bg))
        fun showPage(i: Int) {
            currentPage = i
            counter.text = getString(R.string.pdf_page_of, i + 1, total)
        }
        showPage(start)
        view.onPageChanged = { showPage(it) }
        goTo.setOnClickListener { askPage(total) { view.goToPage(it) } }
        pages = view

        root.addView(bar, LinearLayout.LayoutParams(MATCH, WRAP))
        root.addView(view, LinearLayout.LayoutParams(MATCH, 0, 1f))
        setContentView(root)
        fitSystemBars(this, root)

        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { finish() }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putInt(STATE_PAGE, currentPage)
    }

    @Deprecated("Android 12 and older only; 13+ uses the OnBackInvokedCallback")
    override fun onBackPressed() {
        finish()
    }

    /** Every way out passes here: hand the page back to MainActivity. */
    override fun finish() {
        val rel = relPath
        if (rel != null) setResult(RESULT_OK, Intent().putExtra(EXTRA_PATH, rel).putExtra(EXTRA_PAGE, currentPage))
        super.finish()
    }

    override fun onDestroy() {
        pages?.release()
        pages = null
        super.onDestroy()
    }

    private fun closeUnreadable() {
        Toast.makeText(this, R.string.file_cant_open, Toast.LENGTH_LONG).show()
        relPath = null
        setResult(RESULT_CANCELED)
        finish()
    }

    private fun askPage(total: Int, go: (Int) -> Unit) {
        val input = EditText(this)
        input.inputType = InputType.TYPE_CLASS_NUMBER
        input.hint = getString(R.string.pdf_page_hint, total)
        input.setText((currentPage + 1).toString())
        input.selectAll()
        val box = LinearLayout(this)
        box.setPadding(dp(24), dp(8), dp(24), 0)
        box.addView(input, LinearLayout.LayoutParams(MATCH, WRAP))
        AlertDialog.Builder(this)
            .setTitle(R.string.pdf_go_to_page)
            .setView(box)
            .setPositiveButton(R.string.pdf_go) { _, _ ->
                val n = input.text.toString().trim().toIntOrNull()
                if (n != null) go(n.coerceIn(1, total) - 1)
            }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()
}

private const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
private const val WRAP = ViewGroup.LayoutParams.WRAP_CONTENT

/**
 * All pages in one scrolling column at the view's width × zoom. Bitmaps are rendered on one
 * background thread (PdfRenderer allows one open page at a time) only for the pages on screen and
 * their neighbours; others are dropped. Every page starts with the first page's size; a second
 * background thread reads the real sizes and, if any differ, lays the column out again once.
 */
private class PdfPagesView(
    context: Context,
    private val renderer: PdfRenderer,
    pageCount: Int,
    firstSize: Pair<Int, Int>,
    startPage: Int,
    private val failedText: String,
    private val onReleased: () -> Unit,
) : View(context) {
    var onPageChanged: ((Int) -> Unit)? = null

    private val n = pageCount
    /** Page sizes in PDF points (main thread only); the first page's size until measured. */
    private val widths = IntArray(n) { firstSize.first }
    private val heights = IntArray(n) { firstSize.second }
    private val gap = 8 * resources.displayMetrics.density
    private val baseTops = FloatArray(n)
    private val baseHeights = FloatArray(n)
    private var baseTotal = 0f
    private var zoom = 1f
    private var sx = 0f
    private var sy = 0f
    private var pendingPage = startPage
    private var page = startPage
    private var scaling = false
    @Volatile private var released = false
    private var maxPixels = 4_000_000

    private val cache = HashMap<Int, Bitmap>()
    private val inFlight = HashSet<Int>()
    /** Pages whose render threw (broken page, out of memory): not retried until the zoom or size changes. */
    private val failed = HashSet<Int>()
    @Volatile private var wantFirst = 0
    @Volatile private var wantLast = 0
    private val lock = Any()
    private val renderThread = Executors.newSingleThreadExecutor()
    private val measureThread = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val scroller = OverScroller(context)
    private val pagePaint = Paint().apply { color = Color.WHITE }
    private val bitmapPaint = Paint(Paint.FILTER_BITMAP_FLAG)
    private val dst = RectF()
    private val failedPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.DKGRAY
        textAlign = Paint.Align.CENTER
        textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 16f, resources.displayMetrics)
    }

    private val scaleDetector = ScaleGestureDetector(context, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
            scaling = true
            scroller.forceFinished(true)
            return true
        }

        override fun onScale(detector: ScaleGestureDetector): Boolean {
            zoomTo(zoom * detector.scaleFactor, detector.focusX, detector.focusY)
            return true
        }

        override fun onScaleEnd(detector: ScaleGestureDetector) {
            scaling = false
            failed.clear() // a page too big at one zoom may fit at another
            invalidate() // renders at the new zoom
        }
    })

    private val gestures = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e: MotionEvent): Boolean {
            scroller.forceFinished(true)
            return true
        }

        override fun onScroll(e1: MotionEvent?, e2: MotionEvent, distanceX: Float, distanceY: Float): Boolean {
            if (!scaling) scrollToClamped(sx + distanceX, sy + distanceY)
            return true
        }

        override fun onFling(e1: MotionEvent?, e2: MotionEvent, velocityX: Float, velocityY: Float): Boolean {
            if (scaling) return false
            scroller.fling(sx.toInt(), sy.toInt(), -velocityX.toInt(), -velocityY.toInt(), 0, maxX().toInt(), 0, maxY().toInt())
            postInvalidateOnAnimation()
            return true
        }

        override fun onDoubleTap(e: MotionEvent): Boolean {
            failed.clear()
            zoomTo(if (zoom < 1.5f) 2f else 1f, e.x, e.y)
            return true
        }
    })

    init {
        measureSizes(firstSize)
    }

    /**
     * Reads every page's size off the main thread, one page at a time under [lock] so renders can
     * slip in between, then hands the sizes to [applySizes]. Stops once the view is released.
     */
    private fun measureSizes(firstSize: Pair<Int, Int>) {
        if (n <= 1) return
        measureThread.execute {
            val w = IntArray(n)
            val h = IntArray(n)
            for (i in 0 until n) {
                try {
                    synchronized(lock) {
                        if (released) return@execute
                        val p = renderer.openPage(i)
                        try {
                            w[i] = max(1, p.width)
                            h[i] = max(1, p.height)
                        } finally {
                            p.close()
                        }
                    }
                } catch (ignored: Exception) {
                    // A broken page keeps the first page's size (its render shows the placeholder).
                    w[i] = firstSize.first
                    h[i] = firstSize.second
                }
            }
            main.post { applySizes(w, h) }
        }
    }

    /** Main thread: the measured sizes; lays the pages out again only when one differs. */
    private fun applySizes(w: IntArray, h: IntArray) {
        if (released || (w.contentEquals(widths) && h.contentEquals(heights))) return
        val keep = if (pendingPage >= 0) pendingPage else page
        // How far into the kept page the top of the screen is, so the same spot stays in view.
        val into = if (width > 0) sy / zoom - baseTops[keep] else 0f
        w.copyInto(widths)
        h.copyInto(heights)
        if (width <= 0) return // onSizeChanged lays out with these sizes
        layoutPages(width)
        dropAll()
        failed.clear()
        scrollToClamped(sx, (baseTops[keep] + into.coerceAtMost(baseHeights[keep])) * zoom)
    }

    private fun layoutPages(w: Int) {
        var top = 0f
        for (i in 0 until n) {
            baseTops[i] = top
            baseHeights[i] = w * heights[i].toFloat() / widths[i]
            top += baseHeights[i] + gap
        }
        baseTotal = max(0f, top - gap)
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (w <= 0 || h <= 0) return
        val keepPage = if (pendingPage >= 0) pendingPage else page
        layoutPages(w)
        maxPixels = max(2_000_000, 2 * w * h)
        dropAll() // sizes changed
        failed.clear()
        pendingPage = -1
        sx = 0f
        scrollToClamped(sx, baseTops[keepPage] * zoom)
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        scaleDetector.onTouchEvent(event)
        gestures.onTouchEvent(event)
        return true
    }

    override fun computeScroll() {
        if (scroller.computeScrollOffset()) {
            scrollToClamped(scroller.currX.toFloat(), scroller.currY.toFloat())
            postInvalidateOnAnimation()
        }
    }

    fun goToPage(i: Int) {
        val p = i.coerceIn(0, n - 1)
        scroller.forceFinished(true)
        if (width == 0) {
            pendingPage = p
            return
        }
        scrollToClamped(sx, baseTops[p] * zoom)
    }

    private fun maxX() = max(0f, width * zoom - width)

    private fun maxY() = max(0f, baseTotal * zoom - height)

    private fun scrollToClamped(x: Float, y: Float) {
        sx = x.coerceIn(0f, maxX())
        sy = y.coerceIn(0f, maxY())
        updatePage()
        invalidate()
    }

    private fun zoomTo(z: Float, fx: Float, fy: Float) {
        val nz = z.coerceIn(1f, 4f)
        if (nz == zoom || width == 0) return
        val cx = (sx + fx) / zoom
        val cy = (sy + fy) / zoom
        zoom = nz
        scrollToClamped(cx * nz - fx, cy * nz - fy)
    }

    /** The page under a line a third down the screen. */
    private fun updatePage() {
        if (width == 0) return
        val p = pageAt((sy + height / 3f) / zoom)
        if (p != page) {
            page = p
            onPageChanged?.invoke(p)
        }
    }

    /** The last page whose top is at or above [baseY]. */
    private fun pageAt(baseY: Float): Int {
        var lo = 0
        var hi = n - 1
        while (lo < hi) {
            val mid = (lo + hi + 1) / 2
            if (baseTops[mid] <= baseY) lo = mid else hi = mid - 1
        }
        return lo
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (width == 0 || n == 0) return
        val first = pageAt(sy / zoom)
        var last = first
        var i = first
        while (i < n) {
            val top = baseTops[i] * zoom - sy
            if (top > height) break
            last = i
            dst.set(-sx, top, -sx + width * zoom, top + baseHeights[i] * zoom)
            canvas.drawRect(dst, pagePaint)
            val bmp = cache[i]
            if (bmp != null) {
                canvas.drawBitmap(bmp, null, dst, bitmapPaint)
            } else if (i in failed) {
                canvas.drawText(failedText, dst.centerX(), dst.centerY(), failedPaint)
            }
            if (!scaling && i !in failed && needsRender(i, bmp)) requestRender(i)
            i++
        }
        wantFirst = max(0, first - 1)
        wantLast = min(n - 1, last + 1)
        if (!scaling) {
            if (wantFirst < first && cache[wantFirst] == null && wantFirst !in failed) requestRender(wantFirst)
            if (wantLast > last && cache[wantLast] == null && wantLast !in failed) requestRender(wantLast)
        }
        val drop = cache.keys.filter { it < wantFirst || it > wantLast }
        for (k in drop) cache.remove(k)?.recycle()
    }

    /** Bitmap size for page [i] at the current zoom, capped so one page stays a few MB. */
    private fun targetSize(i: Int): Pair<Int, Int> {
        var w = width * zoom
        var h = baseHeights[i] * zoom
        val px = w * h
        if (px > maxPixels) {
            val f = sqrt(maxPixels / px)
            w *= f
            h *= f
        }
        return max(1, w.toInt()) to max(1, h.toInt())
    }

    private fun needsRender(i: Int, bmp: Bitmap?): Boolean {
        if (bmp == null) return true
        val tw = targetSize(i).first
        return abs(bmp.width - tw) > tw * 0.15f
    }

    private fun requestRender(i: Int) {
        if (released || i in inFlight) return
        inFlight.add(i)
        val (tw, th) = targetSize(i)
        renderThread.execute {
            var bmp: Bitmap? = null
            var broke = false
            if (i in wantFirst..wantLast) {
                try {
                    synchronized(lock) {
                        if (!released) {
                            val b = Bitmap.createBitmap(tw, th, Bitmap.Config.ARGB_8888)
                            b.eraseColor(Color.WHITE)
                            val p = renderer.openPage(i)
                            try {
                                p.render(b, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                            } finally {
                                p.close()
                            }
                            bmp = b
                        }
                    }
                } catch (ignored: Throwable) {
                    // Out of memory or a broken page: a plain placeholder, not retried every frame.
                    bmp?.recycle()
                    bmp = null
                    broke = true
                }
            }
            val done = bmp
            val renderFailed = broke
            main.post {
                inFlight.remove(i)
                if (renderFailed && !released) {
                    failed.add(i)
                    invalidate()
                }
                if (done == null) return@post
                if (released || i !in wantFirst..wantLast) {
                    done.recycle()
                    return@post
                }
                cache.put(i, done)?.recycle()
                invalidate()
            }
        }
    }

    private fun dropAll() {
        for (b in cache.values) b.recycle()
        cache.clear()
    }

    /** Stops rendering, then closes the renderer on the render thread (after any running job). */
    fun release() {
        if (released) return
        released = true
        main.removeCallbacksAndMessages(null)
        scroller.forceFinished(true)
        dropAll()
        renderThread.execute {
            synchronized(lock) { onReleased() }
        }
        renderThread.shutdown()
        measureThread.shutdown() // a running measure loop sees `released` and stops
    }
}

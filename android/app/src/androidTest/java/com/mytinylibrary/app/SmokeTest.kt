package com.mytinylibrary.app

import android.content.Context
import android.content.res.Configuration
import android.os.ParcelFileDescriptor
import android.test.ActivityInstrumentationTestCase2
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Emulator checks (no AndroidX: the platform's JUnit 3 runner):
 * - the app starts its server and the WebView shows the phone UI (`data-testid="mobile-app"`);
 * - a frame on the app page that points at `/api/notes` gets no body (server framing refusal
 *   and/or the shell's 403 in `shouldInterceptRequest`);
 * - a system dark-mode switch keeps the page (uiMode is handled, the activity is not recreated).
 */
@Suppress("DEPRECATION")
class SmokeTest : ActivityInstrumentationTestCase2<MainActivity>(MainActivity::class.java) {
    override fun setUp() {
        super.setUp()
        // Skip the first-start "All files access" dialog: the app uses its own folder.
        instrumentation.targetContext
            .getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(MainActivity.KEY_ASKED_ALL_FILES, true)
            .commit()
    }

    fun testShowsThePhoneUi() {
        waitForPhoneUi(activity)
    }

    fun testFrameOnApiGetsNoBody() {
        val activity = activity
        waitForPhoneUi(activity)
        val start = """
            (function () {
              var f = document.createElement('iframe');
              f.id = 'mtl-frame-test';
              window.__mtlFrameLoaded = false;
              f.onload = function () { window.__mtlFrameLoaded = true; };
              f.src = '/api/notes';
              document.body.appendChild(f);
              return 'started';
            })()
        """.trimIndent()
        assertEquals("\"started\"", eval(activity, start))
        // Only a frame whose load fired after the navigation counts; "never loaded" fails, so the
        // test can't pass on a frame that simply never navigated.
        val check = """
            (function () {
              if (!window.__mtlFrameLoaded) return 'waiting';
              var f = document.getElementById('mtl-frame-test');
              try {
                var d = f.contentDocument;
                if (!d || !d.body) return 'blocked';
                if (d.location && d.location.href === 'about:blank') return 'not-navigated';
                var s = d.body.textContent || '';
                return s.length === 0 ? 'empty' : 'body:' + s.slice(0, 80);
              } catch (e) { return 'blocked'; }
            })()
        """.trimIndent()
        val deadline = System.currentTimeMillis() + 20_000
        var result = "\"waiting\""
        while (result == "\"waiting\"" && System.currentTimeMillis() < deadline) {
            Thread.sleep(500)
            result = eval(activity, check) ?: "\"waiting\""
        }
        assertTrue(
            "a frame on /api/notes must load and get no body, got $result",
            result == "\"empty\"" || result == "\"blocked\"",
        )
    }

    fun testDarkModeSwitchKeepsThePage() {
        val activity = activity
        waitForPhoneUi(activity)
        assertEquals("\"set\"", eval(activity, "window.__mtlKeep = 'kept'; 'set'"))
        try {
            shell("cmd uimode night yes")
            val deadline = System.currentTimeMillis() + 10_000
            while (!isNight(activity) && System.currentTimeMillis() < deadline) Thread.sleep(250)
            assertTrue("the emulator did not switch to dark mode (cmd uimode night yes)", isNight(activity))
            Thread.sleep(2_000) // a recreate (the bug this guards against) would have happened by now
            assertFalse("the activity was recreated on a dark-mode switch", activity.isDestroyed || activity.isFinishing)
            assertEquals("the page was reloaded on a dark-mode switch", "\"kept\"", eval(activity, "window.__mtlKeep || 'gone'"))
            // One look (Warm Paper) also in dark mode: page and shell stay cream.
            assertEquals(
                "the phone page left Warm Paper in dark mode",
                "\"rgb(245, 241, 232)\"",
                eval(activity, "getComputedStyle(document.querySelector('.mtl-mobile')).backgroundColor"),
            )
            // Some phone brands darken "light" apps in dark mode (force dark); the theme opts out.
            val attrs = activity.obtainStyledAttributes(intArrayOf(android.R.attr.forceDarkAllowed))
            try {
                assertFalse("the app theme allows force dark", attrs.getBoolean(0, true))
            } finally {
                attrs.recycle()
            }
        } finally {
            shell("cmd uimode night no")
        }
    }

    private fun isNight(activity: MainActivity): Boolean =
        (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    /** Runs a shell command as the shell user and waits for it to finish. */
    private fun shell(command: String) {
        val pfd = instrumentation.uiAutomation.executeShellCommand(command)
        ParcelFileDescriptor.AutoCloseInputStream(pfd).use { it.readBytes() }
    }

    private fun waitForPhoneUi(activity: MainActivity) {
        val js = "document.querySelector('[data-testid=\"mobile-app\"]') !== null"
        val deadline = System.currentTimeMillis() + 120_000
        var seen = false
        while (!seen && System.currentTimeMillis() < deadline) {
            seen = eval(activity, js) == "true"
            if (!seen) Thread.sleep(500)
        }
        assertTrue("the phone UI (data-testid=mobile-app) did not appear within 120 s", seen)
    }

    /** evaluateJavascript's result (JSON-encoded), or null if the page isn't there or 5 s pass. */
    private fun eval(activity: MainActivity, js: String): String? {
        val latch = CountDownLatch(1)
        var result: String? = null
        activity.runOnUiThread {
            activity.evaluateForTest(js) {
                result = it
                latch.countDown()
            }
        }
        latch.await(5, TimeUnit.SECONDS)
        return result
    }
}

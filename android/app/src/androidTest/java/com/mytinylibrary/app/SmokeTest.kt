package com.mytinylibrary.app

import android.content.Context
import android.test.ActivityInstrumentationTestCase2
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Emulator check (no AndroidX: the platform's JUnit 3 runner): the app starts its server and the
 * WebView shows the phone UI (`data-testid="mobile-app"`).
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
        val activity = activity
        val js = "document.querySelector('[data-testid=\"mobile-app\"]') !== null"
        val deadline = System.currentTimeMillis() + 120_000
        var seen = false
        while (!seen && System.currentTimeMillis() < deadline) {
            val latch = CountDownLatch(1)
            var result: String? = null
            activity.runOnUiThread {
                activity.evaluateForTest(js) {
                    result = it
                    latch.countDown()
                }
            }
            latch.await(5, TimeUnit.SECONDS)
            seen = result == "true"
            if (!seen) Thread.sleep(500)
        }
        assertTrue("the phone UI (data-testid=mobile-app) did not appear within 120 s", seen)
    }
}

"""Diagnosis browser check (runs inside the Playwright container, see run.sh).

Needs a frontend built with MTL_TEST_HOOKS=1 (a panel crashes on the `mtl-test-crash` event) and
a debug server (`POST /api/debug/panic`).

Env: MTL_PORT, MTL_LAUNCH_URL, NOTES_DIR (seeded by run.sh), WORK
"""
import json
import os
import re
import sys
import time
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, "/e2e/note-safety")
from browser_check import (  # noqa: E402  (note-safety helpers)
    LAUNCH, PORT, WORK, editor_text, open_note, read, start_forwarder, type_at_end, wait_for,
)
from playwright.sync_api import sync_playwright  # noqa: E402

LAUNCH_SECRET = parse_qs(urlparse(LAUNCH).query)["launch"][0]
BOX_KO = "이 부분에 문제가 생겼습니다."


PAGE = None


def app_log():
    """The last 200 log lines, read through "Copy diagnostic info" (GET /api/diagnostics): the
    container's view of a file the Mac keeps appending to can be stale. run.sh checks the raw
    file on the Mac afterwards."""
    status, body, _ = api(PAGE, "GET", "/api/diagnostics")
    return json.loads(body)["text"] if status == 200 else ""


def crash(page, panel):
    page.evaluate(f"() => window.dispatchEvent(new CustomEvent('mtl-test-crash', {{ detail: '{panel}' }}))")


def api(page, method, path, body=None):
    """A call with the session token, like the app's own client (status, text)."""
    return page.evaluate(
        """async ([method, path, body]) => {
            const s = { token: sessionStorage.getItem('mtl_session_token') };  // kept by the page
            const r = await fetch(path, { method, headers: { 'X-StudyMD-Token': s.token,
              'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
            return [r.status, await r.text(), s.token];
        }""",
        [method, path, body],
    )


def main() -> int:
    start_forwarder(PORT, "host.docker.internal")
    console = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(locale="ko-KR", timezone_id="Asia/Seoul")
        ctx.grant_permissions(["clipboard-read", "clipboard-write"], origin=f"http://127.0.0.1:{PORT}")
        page = ctx.new_page()
        global PAGE
        PAGE = page
        page.on("pageerror", lambda e: console.append(f"[pageerror] {e}"))
        page.goto(LAUNCH)
        page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
        page.get_by_text("diag", exact=True).first.wait_for(timeout=15000)

        # Startup line: version, OS, portable, port; never the launch secret.
        wait_for(lambda: "INFO app: started: My Tiny Library" in app_log(), 10, "startup line")
        start = next(l for l in app_log().splitlines() if "started: My Tiny Library" in l)
        assert re.search(r"My Tiny Library \d+\.\d+\.\d+ on \w+/\w+, portable=(true|false), port=" + str(PORT), start), start
        print("ok: startup line:", start)

        # The editor panel crashes: a small box, the rest of the app works, the typed text is kept.
        open_note(page, "diag")
        type_at_end(page, " typed-before-crash")
        crash(page, "workspace")
        box = page.get_by_test_id("panel-error")
        box.wait_for(timeout=5000)
        assert BOX_KO in box.inner_text(), box.inner_text()
        assert "쓰던 글은 그대로 보관되어 있습니다." in box.inner_text()
        assert page.locator(".cm-content").count() == 0, "the editor panel is down"
        # Still usable: the sidebar lists notes, the About window opens and closes.
        assert page.get_by_text("other", exact=True).first.is_visible()
        page.get_by_title("My Tiny Library 정보 보기").click()
        page.get_by_test_id("diag-copy").wait_for(timeout=5000)
        page.keyboard.press("Escape")
        page.get_by_test_id("panel-retry").click()
        page.locator(".cm-content").wait_for(timeout=10000)
        assert "typed-before-crash" in editor_text(page), editor_text(page)
        wait_for(lambda: b"typed-before-crash" in read("diag.md"), 15, "typed text saved after the crash")
        print("ok: editor crash shows the box, text kept and saved, Try again brings it back")

        # The sidebar crashes: the editor keeps working.
        crash(page, "sidebar")
        page.get_by_test_id("panel-error").wait_for(timeout=5000)
        type_at_end(page, " after-sidebar-crash")
        wait_for(lambda: b"after-sidebar-crash" in read("diag.md"), 15, "editor works while the sidebar is down")
        page.get_by_test_id("panel-retry").click()
        page.get_by_text("other", exact=True).first.wait_for(timeout=5000)
        assert page.get_by_test_id("panel-error").count() == 0
        print("ok: sidebar crash leaves the editor working; Try again brings the sidebar back")

        # The boundary, window.onerror and unhandledrejection all reach app.log as "ui" lines.
        wait_for(lambda: 'ERROR ui: screen part workspace crashed: Error: test crash in the workspace panel (page /)' in app_log(),
                 10, "boundary line in app.log")
        wait_for(lambda: 'screen part sidebar crashed' in app_log(), 10, "sidebar boundary line")
        page.evaluate("() => { setTimeout(() => { throw new Error('diag-onerror-check'); }); }")
        page.evaluate("() => { Promise.reject(new Error('diag-rejection-check')); }")
        wait_for(lambda: "ERROR ui: window.onerror: Error: diag-onerror-check (page /)" in app_log(), 10, "onerror line")
        wait_for(lambda: "ERROR ui: unhandledrejection: Error: diag-rejection-check (page /)" in app_log(), 10,
                 "unhandledrejection line")
        # A browser error that quotes its input (JSON.parse) keeps the input out of the log.
        page.evaluate("() => { Promise.resolve().then(() => JSON.parse('my diary parse-check')); }")
        wait_for(lambda: "unhandledrejection: SyntaxError: Unexpected token" in app_log(), 10, "JSON.parse line")
        assert "diary parse-check" not in app_log(), "quoted input reached the log"
        print("ok: boundary, onerror and unhandledrejection lines are in app.log")

        # A panic inside a request (debug route) is written with its place and a backtrace;
        # the debug server keeps running.
        status, _, token = api(page, "POST", "/api/debug/panic")
        assert status == 500, status
        wait_for(lambda: "ERROR panic: the app hit an internal error (panic) at " in app_log(), 10, "panic line")
        log = app_log()
        assert "test panic from /api/debug/panic" in log
        assert "src/diag.rs:" in log, "panic location"
        panic_block = log[log.index("ERROR panic:"):]
        assert "\n  " in panic_block, "backtrace lines follow"
        print("ok: panic written with location and backtrace")

        # Keys and the token in a page error are masked before they reach the file.
        status, _, _ = api(page, "POST", "/api/client-log", {
            "level": "error", "message": f"leak-check sk-abcdefgh12345678XYZ token={token} {token}",
            "url": LAUNCH,
        })
        assert status == 200, status
        wait_for(lambda: "leak-check" in app_log(), 10, "leak-check line")
        leak = next(l for l in app_log().splitlines() if "leak-check" in l)
        assert "sk-***" in leak and token not in leak and LAUNCH_SECRET not in leak, leak
        print("ok: keys and token masked:", leak)

        # Copy diagnostic info (About): version, paths, last log lines; no token or secret.
        page.get_by_title("My Tiny Library 정보 보기").click()
        btn = page.get_by_test_id("diag-copy")
        assert "경로" in (btn.get_attribute("title") or ""), "the tooltip says paths are included"
        btn.click()
        page.get_by_test_id("diag-status").wait_for(timeout=10000)
        if page.get_by_test_id("diag-text").count():
            text = page.get_by_test_id("diag-text").input_value()
            print("note: clipboard refused, text shown for manual copy")
        else:
            text = page.evaluate("() => navigator.clipboard.readText()")
        assert re.search(r"^version: \d+\.\d+\.\d+$", text, re.M), text[:400]
        assert "data folder: " in text and "notes folder: " in text and "log folder: " in text
        assert "test panic from /api/debug/panic" in text, "log lines included"
        assert token not in text and LAUNCH_SECRET not in text, "no token or launch secret"
        assert "abcdefgh12345678" not in text
        print("ok: diagnostic info copied (", len(text.splitlines()), "lines )")
        page.keyboard.press("Escape")

        # Rate limit: at most 20 page lines a minute; the rest are refused (429).
        codes = [api(page, "POST", "/api/client-log", {"message": f"flood-{i}"})[0] for i in range(25)]
        assert 429 in codes, codes
        assert app_log().count("flood-") <= 20
        print("ok: client-log rate limit", codes.count(200), "accepted,", codes.count(429), "refused")

        # run.sh looks through the whole raw app.log for these afterwards.
        with open(os.path.join(WORK, "must-not-be-logged.txt"), "w", encoding="utf-8") as f:
            f.write("\n".join([token, LAUNCH_SECRET, "typed-before-crash", "diag base", "abcdefgh12345678", "diary parse-check"]) + "\n")

        page.screenshot(path=os.path.join(WORK, "final.png"))
        browser.close()
    # The test crashes and the thrown errors above are expected page errors.
    expected = ("test crash in the", "diag-onerror-check", "diag-rejection-check", "Unexpected token")
    errors = [c for c in console if "pageerror" in c and not any(x in c for x in expected)]
    if errors:
        print("\n".join(errors))
        return 1
    print("ALL OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())

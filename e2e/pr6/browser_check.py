"""PR 6 browser check (runs inside the Playwright container, see run.sh). PHASE = A, B, C or D.

Env: PHASE, MTL_PORT, MTL_LAUNCH_URL, (C) MTL_SECOND_URL, NOTES_DIR, WORK, FAKE_PORT
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, "/e2e/note-safety")
from browser_check import LAUNCH, NOTES, PORT, WORK, open_note, start_forwarder, type_at_end, wait_for  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

PHASE = os.environ["PHASE"]
FAKE = f"http://host.docker.internal:{os.environ['FAKE_PORT']}"
ORIGIN = f"http://127.0.0.1:{PORT}"
SAFE_KO = "지난번 시작이 두 번 실패해 플러그인을 끈 채로 열었습니다."
SAFE_URL_KO = "안전 모드: 플러그인을 끈 채로 열었습니다."
GONE_KO = "앱이 종료되어 연결이 끊겼습니다"
CHAT_KEY = "studymd_chat_history:launch.md"
ANSWER = "kept answer from the home port"


def pump_until(page, cond, timeout, what):
    """Waits with page.wait_for_timeout, so Playwright keeps serving routes and events."""
    end = time.time() + timeout
    while time.time() < end:
        try:
            v = cond()
        except Exception:  # the page may be navigating
            v = None
        if v:
            return v
        page.wait_for_timeout(250)
    raise AssertionError(f"timed out waiting for: {what}")


def app_loaded(page):
    page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
    page.get_by_text("launch", exact=True).first.wait_for(timeout=20000)


def api(page, method, path, body=None):
    """The page's own API call (its token from sessionStorage). Returns (status, json)."""
    return page.evaluate(
        """async ([method, path, body]) => {
            const token = sessionStorage.getItem('mtl_session_token');
            const init = { method, headers: { 'X-StudyMD-Token': token, 'X-MTL-Lang': 'ko' } };
            if (body !== null) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
            const r = await fetch(path, init);
            let j = null; try { j = await r.json(); } catch (e) {}
            return [r.status, j];
        }""",
        [method, path, body],
    )


def mode(name):
    urllib.request.urlopen(f"{FAKE}/mode/{name}", timeout=5).read()


def server_up():
    """A public page that does not count as a heartbeat."""
    try:
        urllib.request.urlopen(f"{ORIGIN}/relaunch", timeout=3).read()
        return True
    except urllib.error.HTTPError:
        return True  # any HTTP answer: the server is there
    except (urllib.error.URLError, ConnectionError, OSError):
        return False


def q(path):
    return urllib.request.quote(path, safe="")


def phase_a(browser):
    ctx = browser.new_context(locale="ko-KR")
    page = ctx.new_page()
    page.goto(LAUNCH)
    app_loaded(page)

    # S-M2: notes with names the app wouldn't make, and in folders named like routes.
    for name in ["왜 그럴까?", "Q&A: networking"]:
        open_note(page, name)
        type_at_end(page, " edited")
        wait_for(lambda n=name: open(os.path.join(NOTES, n + ".md"), encoding="utf-8").read().endswith(" edited"), 15, f"save {name}")
    if page.get_by_text("x-in-stats", exact=True).count() == 0:
        page.get_by_text("Stats", exact=True).first.click()  # folders may start closed
    open_note(page, "x-in-stats")
    type_at_end(page, " edited")
    wait_for(lambda: open(os.path.join(NOTES, "Stats/x-in-stats.md"), encoding="utf-8").read().endswith(" edited"), 15, "save Stats/x")
    st, body = api(page, "PATCH", f"/api/note?path={q('Q&A: networking.md')}", {"new_name": "renamed-colon.md"})
    assert st == 200, (st, body)
    st, body = api(page, "DELETE", f"/api/note?path={q('Search/y.md')}")
    assert st == 200, (st, body)
    st, body = api(page, "POST", "/api/notes", {"name": "new?.md"})
    assert st == 400, (st, body)
    print("ok: awkward names open, save, rename and delete; new ones stay strict")

    # SEC-M1: the signed index.
    mode("unsigned")
    st, body = api(page, "POST", "/api/plugins/catalog")
    assert st == 502 and "서명이 없어" in body["detail"], (st, body)
    mode("bad")
    st, body = api(page, "POST", "/api/plugins/catalog")
    assert st == 502 and "서명이 맞지 않습니다" in body["detail"], (st, body)
    st, body = api(page, "POST", "/api/plugins/install", {"id": "mtl-hello"})
    assert st == 502 and "서명" in body["detail"], (st, body)
    mode("good")
    st, body = api(page, "POST", "/api/plugins/catalog")
    assert st == 200 and body["plugins"][0]["version"] == "0.2.0", (st, body)
    st, body = api(page, "POST", "/api/plugins/install", {"id": "mtl-hello"})
    assert st == 200 and body["version"] == "0.2.0", (st, body)
    print("ok: unsigned and badly signed lists refused; the signed one installs")
    # The settings screen shows the refusal too.
    mode("bad")
    page.get_by_role("button", name="API 키 / 설정").first.click()
    page.get_by_role("button", name="공식 플러그인 목록 보기").click()
    page.get_by_text("서명이 맞지 않습니다", exact=False).first.wait_for(timeout=15000)
    page.keyboard.press("Escape")
    print("ok: the settings screen says the list's signature does not match")
    mode("old")
    st, body = api(page, "POST", "/api/plugins/install", {"id": "mtl-hello"})
    assert st == 400 and "0.2.0" in body["detail"] and "0.1.0" in body["detail"], (st, body)
    st, body = api(page, "GET", "/api/plugins")
    assert body["plugins"][0]["version"] == "0.2.0", body
    print("ok: a downgrade to 0.1.0 is refused")

    # The plugin runs, and a good start clears the start count.
    page.reload()
    app_loaded(page)
    pump_until(page, lambda: page.evaluate("() => document.documentElement.dataset.hello") == "0.2.0", 15, "plugin 0.2.0 ran")
    pump_until(page, lambda: page.evaluate("() => localStorage.getItem('studymd_plugin_start_failures')") == "0", 25, "count back to 0")
    print("ok: plugin 0.2.0 loaded and the start counted as good")
    # Quick reloads after the plugins loaded (a quick look, the user pressing reload) are not
    # failed starts. (Leaving while they still load does count.)
    for _ in range(3):
        page.reload()
        page.wait_for_load_state("load")
        pump_until(page, lambda: page.evaluate("() => document.documentElement.dataset.hello") == "0.2.0", 15, "plugin loaded")
    app_loaded(page)
    pump_until(page, lambda: page.evaluate("() => document.documentElement.dataset.hello") == "0.2.0", 15, "plugin ran after quick reloads")
    assert page.get_by_test_id("plugin-safe-mode-banner").count() == 0
    pump_until(page, lambda: page.evaluate("() => localStorage.getItem('studymd_plugin_start_failures')") == "0", 25, "count 0 after quick reloads")
    print("ok: quick reloads don't count as failed starts")

    # S-L5: 0.3.0 errors and reloads the page on every start; after two such starts the app opens without plugins.
    mode("loop")
    st, body = api(page, "POST", "/api/plugins/install", {"id": "mtl-hello"})
    assert st == 200 and body["version"] == "0.3.0", (st, body)
    page.reload()
    pump_until(page, lambda: page.get_by_test_id("plugin-safe-mode-banner").count() > 0, 60, "safe mode banner")
    banner = page.get_by_test_id("plugin-safe-mode-banner").inner_text()
    assert SAFE_KO in banner, banner
    assert page.evaluate("() => document.documentElement.dataset.hello") is None
    print("ok: two failed starts -> plugins off, with the banner")
    # A fixed version, then "turn back on".
    mode("fixed")
    st, body = api(page, "POST", "/api/plugins/install", {"id": "mtl-hello"})
    assert st == 200 and body["version"] == "0.3.1", (st, body)
    page.get_by_test_id("plugin-safe-mode-reenable").click()
    pump_until(page, lambda: page.evaluate("() => document.documentElement.dataset.hello") == "0.3.1", 30, "plugins back on")
    assert page.get_by_test_id("plugin-safe-mode-banner").count() == 0
    print("ok: 'turn back on' loads the plugins again")
    page.goto(f"{ORIGIN}/?safe=1")
    pump_until(page, lambda: page.get_by_test_id("plugin-safe-mode-banner").count() > 0, 20, "?safe=1 banner")
    assert SAFE_URL_KO in page.get_by_test_id("plugin-safe-mode-banner").inner_text()
    assert page.evaluate("() => document.documentElement.dataset.hello") is None
    print("ok: ?safe=1 opens without plugins")
    st, _ = api(page, "DELETE", "/api/plugins/mtl-hello")
    assert st == 200

    # S-M4: chat history and theme go to the server.
    page.evaluate(
        """([key, answer]) => {
            localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), messages: [
              { id: 'u1', role: 'user', content: 'a question' },
              { id: 'a1', role: 'assistant', content: answer } ] }));
            localStorage.setItem('studymd_theme', 'everforest');
        }""",
        [CHAT_KEY, ANSWER],
    )

    def on_server():
        st, body = api(page, "GET", "/api/ui-state")
        e = body["entries"]
        return st == 200 and e.get("studymd_theme", {}).get("value") == "everforest" and ANSWER in (e.get(CHAT_KEY, {}).get("value") or "")

    pump_until(page, on_server, 20, "chat and theme on the server")
    print("ok: chat history and theme are kept on the server")
    ctx.close()


def phase_b(browser):
    ctx = browser.new_context(locale="ko-KR")
    page = ctx.new_page()
    page.goto(LAUNCH)
    app_loaded(page)
    assert page.evaluate("() => document.documentElement.getAttribute('data-theme')") == "everforest"
    open_note(page, "launch")
    page.get_by_text(ANSWER).first.wait_for(timeout=15000)
    print(f"ok: on port {PORT} the theme and the chat of the home port are there")
    ctx.close()


def freeze(page, seconds):
    """Freezes the page like a sleeping tab; checks that its timers really stopped."""
    page.evaluate("() => { window.__ticks = 0; setInterval(() => { window.__ticks += 1; }, 500); }")
    # The page's JavaScript stops in the debugger: no timer, no heartbeat runs (like a frozen tab
    # or a sleeping laptop), while its open connections stay open. (Page.setWebLifecycleState
    # "frozen" did not stop the timers of a visible headless page.)
    cdp = page.context.new_cdp_session(page)
    cdp.send("Debugger.enable")
    cdp.send("Debugger.pause")
    time.sleep(seconds)
    cdp.send("Debugger.resume")
    cdp.send("Debugger.disable")
    ticks = page.evaluate("() => window.__ticks")
    assert ticks < seconds, f"the page was not frozen ({ticks} ticks in {seconds} s)"


def phase_c(browser):
    ctx = browser.new_context(locale="ko-KR")
    a = ctx.new_page()
    # No heartbeats from this window at all: only the presence connection is left.
    a.route("**/api/health", lambda r: r.abort())
    a.goto(LAUNCH)
    app_loaded(a)
    a.wait_for_timeout(1500)
    freeze(a, 20)  # a frozen tab (or a sleeping laptop): no timers run for 20 s, limit is 8 s
    assert server_up(), "the server stopped under a frozen window"
    print("ok: a frozen window without heartbeats keeps the server (20 s, limit 8 s)")
    b = ctx.new_page()
    b.route("**/api/health", lambda r: r.abort())
    b.goto(os.environ["MTL_SECOND_URL"])
    app_loaded(b)
    a.close()  # the window holding the connection goes; the other one takes it over
    time.sleep(20)
    assert server_up(), "the server stopped although a window is open"
    print("ok: the second window took over the presence connection")
    open(os.path.join(WORK, "kill-now"), "w").close()
    pump_until(b, lambda: b.get_by_text(GONE_KO, exact=False).count() > 0, 20, "server-gone notice")
    print("ok: a stopped server shows the notice at once")
    ctx.close()


def phase_d(browser):
    ctx = browser.new_context(locale="ko-KR")
    page = ctx.new_page()
    page.route("**/api/health", lambda r: r.abort())
    page.goto(LAUNCH)
    app_loaded(page)
    time.sleep(10)
    assert server_up(), "stopped with the window open"
    page.close()
    wait_for(lambda: not server_up(), 25, "server stops after the window closed")
    print("ok: closing the window stops the server")
    ctx.close()


def main() -> int:
    start_forwarder(PORT, "host.docker.internal")
    with sync_playwright() as p:
        browser = p.chromium.launch()
        {"A": phase_a, "B": phase_b, "C": phase_c, "D": phase_d}[PHASE](browser)
        browser.close()
    print(f"PHASE {PHASE} OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())

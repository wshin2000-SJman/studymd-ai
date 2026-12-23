"""Launch link browser check (runs inside the Playwright container, see run.sh).

Env: MTL_PORT, MTL_LAUNCH_URL, MTL_SECOND_URL, MTL_EXPIRE_URL, NOTES_DIR, WORK
"""
import os
import sys
import time

sys.path.insert(0, "/e2e/note-safety")
from browser_check import LAUNCH, PORT, WORK, open_note, start_forwarder, type_at_end  # noqa: E402  (note-safety helpers)
from playwright.sync_api import sync_playwright  # noqa: E402

SECOND = os.environ["MTL_SECOND_URL"]
TO_EXPIRE = os.environ["MTL_EXPIRE_URL"]
THIRD = os.environ["MTL_THIRD_URL"]
KEPT_KO = "앱이 다시 시작되었습니다. 앱 아이콘으로 다시 열어 주세요."


def pump_until(page, cond, timeout, what):
    """Waits with page.wait_for_timeout, so Playwright keeps serving the routes meanwhile."""
    end = time.time() + timeout
    while time.time() < end:
        v = cond()
        if v:
            return v
        page.wait_for_timeout(250)
    raise AssertionError(f"timed out waiting for: {what}")


def stale_token(route):
    """The app was restarted: the tab's token no longer works, and nothing gives a new one."""
    if route.request.url.endswith("/api/health"):
        route.continue_()
    else:
        route.fulfill(status=401, content_type="application/json", body='{"detail":"x"}')


IDB_DRAFT_PATHS = """() => new Promise((res) => { const r = indexedDB.open('mtl-drafts', 1);
  r.onsuccess = () => { try { const q = r.result.transaction('drafts').objectStore('drafts').getAll();
  q.onsuccess = () => res(q.result.map(x => [x.path, x.text])); } catch (e) { res([]); } };
  r.onerror = () => res([]); })"""
ORIGIN = f"http://127.0.0.1:{PORT}"
EXPIRED_KO = "이 링크는 이미 쓰였거나 만료되었습니다. 앱을 다시 실행해 주세요."
EXPIRED_EN = "This link was already used or has expired."
STARTED = time.time()  # the links were made just before this container started


def app_loaded(page):
    page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
    page.get_by_text("launch", exact=True).first.wait_for(timeout=15000)


def status_of(page, path, token=None):
    return page.evaluate(
        """async ([path, token]) => {
            const h = token ? { 'X-StudyMD-Token': token } : {};
            return (await fetch(path, { headers: h })).status;
        }""",
        [path, token],
    )


def main() -> int:
    start_forwarder(PORT, "host.docker.internal")
    with sync_playwright() as p:
        browser = p.chromium.launch()

        # 1. The launch link opens the app: the page trades the code for the token (kept in this
        #    tab's sessionStorage) and an HttpOnly file cookie named with the port.
        ctx = browser.new_context(locale="ko-KR")
        page = ctx.new_page()
        resp = page.goto(LAUNCH)
        assert resp is not None and resp.status == 200, resp and resp.status
        app_loaded(page)
        assert page.url == f"{ORIGIN}/", page.url  # the code is gone from the address bar
        cookies = ctx.cookies(ORIGIN)
        assert [c["name"] for c in cookies] == [f"mtl_session_{PORT}"], cookies
        c = cookies[0]
        assert c["httpOnly"] and c["sameSite"] == "Strict" and c["path"] == "/", c
        token = page.evaluate("() => sessionStorage.getItem('mtl_session_token')")
        assert token and len(token) == 64 and token != c["value"], "the cookie is not the API token"
        assert page.evaluate("() => document.cookie") == "", "the page script cannot read the cookie"
        # The cookie alone is not API auth, and it does not give out the token either.
        assert status_of(page, "/api/notes") == 401
        assert status_of(page, "/api/notes", token) == 200
        assert status_of(page, "/api/session") == 405, "no GET exchange any more"
        no_code = page.evaluate("""async () => (await fetch('/api/session', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: '{}' })).status""")
        assert no_code == 401, no_code
        print("ok: launch link opens the app; HttpOnly cookie differs from the token; cookie alone gets neither API nor token")

        # A reload keeps working (the token is kept in this tab).
        page.reload()
        app_loaded(page)
        assert status_of(page, "/api/notes", token) == 200
        print("ok: reload keeps the app working")

        # The used link in the same tab: the expired page, whose button goes back to the app.
        resp = page.goto(LAUNCH)
        assert resp is not None and resp.status == 403, resp and resp.status
        page.get_by_role("link", name="앱으로 돌아가기 / Back to the app").click()
        page.wait_for_url(f"{ORIGIN}/")
        app_loaded(page)
        print("ok: the expired page's button goes back to the app in a tab that has its token")

        # A tab opened by hand at / (cookie, but no token of its own): asks to start the app again.
        hand = ctx.new_page()
        hand.goto(f"{ORIGIN}/")
        hand.wait_for_url(f"{ORIGIN}/relaunch", timeout=15000)
        hand.get_by_text("앱 아이콘으로 다시 열어 주세요", exact=False).first.wait_for(timeout=15000)
        hand.screenshot(path=os.path.join(WORK, "tab-without-token.png"))
        hand.close()
        print("ok: a tab without its own token goes to the 'reopen the app' page")

        # 2. The same link again, in a fresh browser profile: the expired page, no cookie.
        ctx2 = browser.new_context(locale="ko-KR")
        page2 = ctx2.new_page()
        resp = page2.goto(LAUNCH)
        assert resp is not None and resp.status == 403, resp and resp.status
        body = page2.inner_text("body")
        assert EXPIRED_KO in body and EXPIRED_EN in body, body
        assert ctx2.cookies(ORIGIN) == [], ctx2.cookies(ORIGIN)
        assert page2.get_by_role("link", name="앱으로 돌아가기 / Back to the app").count() == 1
        page2.screenshot(path=os.path.join(WORK, "expired-page.png"))
        # Without the cookie and the token, the API and the page are closed.
        assert status_of(page2, "/api/notes") == 401
        assert status_of(page2, "/api/settings") == 401
        assert status_of(page2, "/api/session") == 405
        assert page2.goto(f"{ORIGIN}/").status == 403
        print("ok: used link shows the expired page; no cookie -> API 401, page 403")

        # 3. The link from a second start works once.
        page3 = ctx2.new_page()
        resp = page3.goto(SECOND)
        assert resp is not None and resp.status == 200, resp and resp.status
        app_loaded(page3)
        print("ok: second start's link opens the app")

        # N4: an ordinary link to another note opens inside the app (same tab); an external
        # link still opens a new tab.
        open_note(page3, "links")
        note_link = page3.locator("a[data-note-link]").first
        note_link.wait_for(timeout=10000)
        ext = page3.locator("a[href='https://example.org/']").first
        assert ext.get_attribute("target") == "_blank", "external links unchanged"
        assert note_link.get_attribute("target") is None, "the note link stays in this tab"
        pages_before = len(ctx2.pages)
        note_link.click()
        page3.locator("h1", has_text="target").first.wait_for(timeout=10000)
        assert len(ctx2.pages) == pages_before and page3.url == f"{ORIGIN}/", (len(ctx2.pages), page3.url)
        print("ok: a relative note link opens the note inside the app; external links unchanged")

        # N2: the app was restarted while the open note has unsaved text: the page stays, the
        # text is kept in IndexedDB and a banner says what to do.
        open_note(page3, "launch")
        page3.route("**/api/**", stale_token)
        type_at_end(page3, " unsaved words")
        banner = page3.get_by_test_id("relaunch-banner")
        pump_until(page3, lambda: banner.count() > 0, 30, "relaunch banner")
        assert KEPT_KO in banner.inner_text(), banner.inner_text()
        assert page3.url == f"{ORIGIN}/", page3.url
        pump_until(page3, lambda: any(p == "launch.md" and "unsaved words" in t for p, t in page3.evaluate(IDB_DRAFT_PATHS)),
                   15, "unsaved text in IndexedDB")
        page3.screenshot(path=os.path.join(WORK, "relaunch-banner.png"))
        page3.unroute_all()
        print("ok: restarted app + unsaved text: the page stays, the text is kept, a banner explains")

        # ... and with nothing unsaved, the tab goes to the "reopen the app" page.
        ctx4 = browser.new_context(locale="ko-KR")
        page5 = ctx4.new_page()
        assert page5.goto(THIRD).status == 200
        app_loaded(page5)
        page5.route("**/api/**", stale_token)
        page5.reload()
        pump_until(page5, lambda: page5.url == f"{ORIGIN}/relaunch", 20, "relaunch page")
        page5.unroute_all()
        print("ok: restarted app + nothing unsaved: the 'reopen the app' page")

        # 4. An unused link stops working after 120 s.
        wait = 122 - (time.time() - STARTED)
        if wait > 0:
            time.sleep(wait)
        ctx3 = browser.new_context(locale="ko-KR")
        page4 = ctx3.new_page()
        resp = page4.goto(TO_EXPIRE)
        assert resp is not None and resp.status == 403, resp and resp.status
        assert EXPIRED_KO in page4.inner_text("body")
        assert ctx3.cookies(ORIGIN) == []
        print("ok: an unused link has expired after 120 s")

        # The window opened in step 1 keeps working (its cookie and token stay valid).
        assert status_of(page, "/api/notes", token) == 200
        browser.close()
    print("ALL OK (launch browser)")
    return 0


if __name__ == "__main__":
    sys.exit(main())

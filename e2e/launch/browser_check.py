"""Launch link browser check (runs inside the Playwright container, see run.sh).

Env: MTL_PORT, MTL_LAUNCH_URL, MTL_SECOND_URL, MTL_EXPIRE_URL, NOTES_DIR, WORK
"""
import os
import sys
import time

sys.path.insert(0, "/e2e/note-safety")
from browser_check import LAUNCH, PORT, WORK, start_forwarder  # noqa: E402  (note-safety helpers)
from playwright.sync_api import sync_playwright  # noqa: E402

SECOND = os.environ["MTL_SECOND_URL"]
TO_EXPIRE = os.environ["MTL_EXPIRE_URL"]
ORIGIN = f"http://127.0.0.1:{PORT}"
EXPIRED_KO = "이 링크는 이미 쓰였거나 만료되었습니다. 앱을 다시 실행해 주세요."
EXPIRED_EN = "This link was already used or has expired."
STARTED = time.time()  # the links were made just before this container started


def app_loaded(page):
    page.wait_for_load_state("networkidle")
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

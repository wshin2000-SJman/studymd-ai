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

        # 1. The launch link opens the app and sets an HttpOnly cookie named with the port.
        ctx = browser.new_context(locale="ko-KR")
        page = ctx.new_page()
        resp = page.goto(LAUNCH)
        assert resp is not None and resp.status == 200, resp and resp.status
        assert page.url == f"{ORIGIN}/", page.url  # the code is gone from the address bar
        app_loaded(page)
        cookies = ctx.cookies(ORIGIN)
        assert [c["name"] for c in cookies] == [f"mtl_session_{PORT}"], cookies
        c = cookies[0]
        assert c["httpOnly"] and c["sameSite"] == "Strict" and c["path"] == "/", c
        token = page.evaluate("async () => (await (await fetch('/api/session')).json()).token")
        assert len(token) == 64 and token != c["value"], "the cookie is not the API token"
        assert page.evaluate("() => document.cookie") == "", "the page script cannot read the cookie"
        # The cookie alone is not API auth; the token is.
        assert status_of(page, "/api/notes") == 401
        assert status_of(page, "/api/notes", token) == 200
        print("ok: launch link opens the app; HttpOnly cookie differs from the token; cookie alone is 401")

        # 2. The same link again, in a fresh browser profile: the expired page, no cookie.
        ctx2 = browser.new_context(locale="ko-KR")
        page2 = ctx2.new_page()
        resp = page2.goto(LAUNCH)
        assert resp is not None and resp.status == 403, resp and resp.status
        body = page2.inner_text("body")
        assert EXPIRED_KO in body and EXPIRED_EN in body, body
        assert ctx2.cookies(ORIGIN) == [], ctx2.cookies(ORIGIN)
        page2.screenshot(path=os.path.join(WORK, "expired-page.png"))
        # Without the cookie and the token, the API and the page are closed.
        assert status_of(page2, "/api/notes") == 401
        assert status_of(page2, "/api/settings") == 401
        assert status_of(page2, "/api/session") == 401
        assert page2.goto(f"{ORIGIN}/").status == 403
        print("ok: used link shows the expired page; no cookie -> API 401, session 401, page 403")

        # 3. The link from a second start works once.
        page3 = ctx2.new_page()
        resp = page3.goto(SECOND)
        assert resp is not None and resp.status == 200, resp and resp.status
        app_loaded(page3)
        print("ok: second start's link opens the app")

        # 4. An unused link stops working after 60 s.
        wait = 62 - (time.time() - STARTED)
        if wait > 0:
            time.sleep(wait)
        ctx3 = browser.new_context(locale="ko-KR")
        page4 = ctx3.new_page()
        resp = page4.goto(TO_EXPIRE)
        assert resp is not None and resp.status == 403, resp and resp.status
        assert EXPIRED_KO in page4.inner_text("body")
        assert ctx3.cookies(ORIGIN) == []
        print("ok: an unused link has expired after 60 s")

        # The window opened in step 1 keeps working (its cookie and token stay valid).
        assert status_of(page, "/api/notes", token) == 200
        browser.close()
    print("ALL OK (launch browser)")
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""Phone library, reader, html sandbox and review mode (runs in the Playwright container, see run.sh).

Chromium at 393x851 with touch, against the phone host server (`mtl-mobile-host`). The fixture
library is written here: a CRLF + BOM note, an html file with an image, an inline script, a
`fetch('https://example.com')`, a `parent.document` access and a sessionStorage read, and a PDF.

Named cases (each prints `case <name>` when it passes):
  phone_layout_has_no_small_targets, open_and_back_sends_no_put, back_order,
  back_closes_sheet_first, html_sandbox_blocks_network_and_token, html_guard_blocks_navigation,
  review_flow, rename_keeps_review, review_from_sheet, review_pdf
Env: MTL_PORT, MTL_LAUNCH_URL, NOTES_DIR, WORK (see lib.py)
"""
import json
import sys
import time

from playwright.sync_api import sync_playwright

from lib import LAUNCH, PORT, VIEWPORT, WORK, exists, ok, path, read, start_forwarder, write, write_bytes

# 1x1 red PNG.
PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de"
    "0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082"
)
BOM_CRLF = b"\xef\xbb\xbfWindows note\r\nline two\r\nline three"

HTML = """<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>sandbox</title></head>
<body>
<p id="txt">before</p>
<img id="pic" src="pic.png" width="40" height="40" alt="pic">
<pre id="out"></pre>
<script>
document.getElementById('txt').textContent = 'after';
var out = {};
try { void parent.document.title; out.parent = 'reached'; } catch (e) { out.parent = 'blocked'; }
try { out.token = sessionStorage.getItem('mtl_session_token'); out.ss = 'reached'; } catch (e) { out.ss = 'blocked'; }
fetch('https://example.com').then(function () { out.fetch = 'reached'; }, function () { out.fetch = 'blocked'; })
  .then(function () { document.getElementById('out').textContent = JSON.stringify(out); });
</script>
</body></html>
"""

# A page that sends its own frame to another site (the navigation guard stops it).
LEAK_HTML = """<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>leak</title></head>
<body><p id="here">leak page</p>
<button id="go" style="width:200px;height:60px" onclick="location.href='https://example.com/?leak=1'">go</button>
</body></html>
"""

DAY1 = "2026-03-10"
DAY2 = "2026-03-11"
DAY3 = "2026-03-12"
DAY5 = "2026-03-14"


def seed():
    write_bytes("crlf.md", BOM_CRLF)
    for name in ("star-a", "star-b", "star-c", "ren", "gone", "vanish"):
        write(f"{name}.md", f"# {name}\n\ntext of {name}\n")
    write("page.html", HTML)
    write("leak.html", LEAK_HTML)
    write_bytes("pic.png", PNG)
    write_bytes("doc.pdf", b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n")


def main():
    seed()
    start_forwarder(PORT, "host.docker.internal")
    puts = []  # every PUT /api/note
    external = []  # every request that left for another site
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport=VIEWPORT, has_touch=True, is_mobile=True, locale="ko-KR")
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("request", lambda r: puts.append(r.url) if r.method == "PUT" and "/api/note?" in r.url else None)
        page.on("request", lambda r: external.append(r.url) if "example.com" in r.url else None)

        def pump(cond, timeout, what):
            end = time.time() + timeout
            while time.time() < end:
                v = cond()
                if v:
                    return v
                page.wait_for_timeout(100)
            raise AssertionError(f"timed out waiting for: {what}")

        def row(rel):
            return page.locator(f'[data-testid="files"] li[data-path="{rel}"]')

        def on_library():
            return page.locator('[data-testid="open-trash"]').count() > 0

        def home():
            for _ in range(10):
                if on_library():
                    page.wait_for_selector('[data-testid="files"]')
                    return
                page.evaluate("window.mtlBack && window.mtlBack()")
                page.wait_for_timeout(300)
            raise AssertionError("could not get back to the library")

        def open_reader(rel):
            row(rel).locator(".mtl-row__main").click()
            page.wait_for_selector('[data-testid="reader"]')

        def api(method, url, body=None):
            return page.evaluate(
                """async ([m, u, b]) => {
                  const t = sessionStorage.getItem('mtl_session_token');
                  const h = { 'X-StudyMD-Token': t };
                  if (b) h['Content-Type'] = 'application/json';
                  const r = await fetch(u, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined });
                  return { status: r.status, body: await r.json().catch(() => null) };
                }""",
                [method, url, body],
            )

        def small_targets():
            """Buttons and links of the screen itself that are smaller than 44x44 (page text links excluded)."""
            return page.evaluate(
                """() => {
                  const bad = [];
                  for (const el of document.querySelectorAll('button, a[href], input, select, [role="button"]')) {
                    if (el.closest('article, .markdown-body, .cm-content')) continue;
                    const r = el.getBoundingClientRect();
                    const s = getComputedStyle(el);
                    if (r.width === 0 || r.height === 0 || s.visibility === 'hidden' || s.display === 'none') continue;
                    if (el.type === 'hidden') continue;
                    if (r.width < 43.5 || r.height < 43.5) {
                      bad.push((el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 30)
                        + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
                    }
                  }
                  return bad;
                }"""
            )

        # ---------------------------------------------------------------- start
        # An older version may have saved a desktop theme; the phone must ignore it, not change it.
        page.add_init_script("try { localStorage.setItem('studymd_theme', 'default-dark') } catch (e) {}")
        page.goto(LAUNCH)
        page.wait_for_load_state("load")
        page.wait_for_selector('[data-testid="mobile-app"]')
        page.wait_for_selector('[data-testid="files"] li[data-path="crlf.md"]')
        assert row("doc.pdf").count() == 1 and row("page.html").count() == 1, "fixture files not listed"

        # ---------------------------------------------------------------- phone_look_matches_desktop
        def look(sel):
            return page.evaluate(
                """(sel) => { const el = document.querySelector(sel); if (!el) return null;
                  const s = getComputedStyle(el); return { bg: s.backgroundColor, color: s.color, font: s.fontFamily }; }""",
                sel,
            )

        def probe(cls):
            # Not every element is on screen at once (the primary button is in the conflict sheet): add one.
            return page.evaluate(
                """(cls) => { const b = document.createElement('button'); b.className = cls;
                  document.querySelector('.mtl-mobile').appendChild(b);
                  const s = getComputedStyle(b); const r = { bg: s.backgroundColor, font: s.fontFamily }; b.remove(); return r; }""",
                cls,
            )

        assert page.evaluate("document.documentElement.dataset.theme") == "warm-paper"
        assert page.evaluate("localStorage.getItem('studymd_theme')") == "default-dark", "the phone changed the saved theme"
        app = look(".mtl-mobile")
        assert app["bg"] == "rgb(245, 241, 232)" and app["color"] == "rgb(40, 37, 32)", app
        assert "D2Coding" in app["font"], app
        assert "D2Coding" in probe("mtl-mobile__btn")["font"]
        assert probe("mtl-mobile__btn mtl-mobile__btn--primary")["bg"] == "rgb(59, 110, 92)"
        page.screenshot(path=f"{WORK}/look-library.png")
        row("crlf.md").locator(".mtl-row__more").click()
        page.wait_for_selector('[data-testid="file-sheet"]')
        sheet = look('[data-testid="file-sheet"] .mtl-sheet')
        assert sheet and sheet["bg"] == "rgb(245, 241, 232)", sheet
        page.screenshot(path=f"{WORK}/look-sheet.png")
        page.locator('[data-testid="file-sheet"]').click(position={"x": 5, "y": 5})
        page.wait_for_selector('[data-testid="file-sheet"]', state="detached")
        open_reader("crlf.md")
        page.wait_for_selector('[data-testid="reader-body"] article')
        page.screenshot(path=f"{WORK}/look-reader.png")
        home()
        page.get_by_role("button", name="설정").click()
        page.wait_for_selector('[data-testid="settings"]')
        assert "화면 색" not in page.locator('[data-testid="settings"]').inner_text(), "theme choice still on the phone"
        page.screenshot(path=f"{WORK}/look-settings.png", full_page=True)
        home()
        ok("case phone_look_matches_desktop (Warm Paper, D2Coding, saved desktop theme untouched, no theme choice)")

        # ---------------------------------------------------------------- phone_layout_has_no_small_targets
        found = {}
        found["library"] = small_targets()
        row("crlf.md").locator(".mtl-row__more").click()
        page.wait_for_selector('[data-testid="file-sheet"]')
        found["library file menu"] = small_targets()
        page.keyboard.press("Escape")
        page.locator('[data-testid="file-sheet"]').click(position={"x": 5, "y": 5})
        page.wait_for_selector('[data-testid="file-sheet"]', state="detached")
        open_reader("crlf.md")
        page.wait_for_selector('[data-testid="reader-body"] article')
        found["reader"] = small_targets()
        page.get_by_role("button", name="더 보기").click()
        page.wait_for_selector('[data-testid="file-sheet"]')
        found["reader menu"] = small_targets()
        page.locator('[data-testid="file-sheet"]').click(position={"x": 5, "y": 5})
        page.wait_for_selector('[data-testid="file-sheet"]', state="detached")
        page.get_by_role("button", name="편집").click()
        page.wait_for_selector('[data-testid="edit-screen"] .cm-content')
        found["edit"] = small_targets()
        page.evaluate("window.mtlBack()")
        page.wait_for_selector('[data-testid="reader"]')
        home()
        open_reader("page.html")
        page.wait_for_selector('[data-testid="html-viewer"]')
        page.wait_for_selector("iframe")
        found["html reader"] = small_targets()
        home()
        found = {k: v for k, v in found.items() if v}
        assert not found, f"small touch targets: {found}"
        ok("case phone_layout_has_no_small_targets (library, menus, reader, edit, html reader)")

        # ---------------------------------------------------------------- list_refreshes_on_return_and_button
        # A file copied in over USB shows up when the app comes back to the front, or with ↻.
        write("from-usb.md", "# from usb\n")
        assert row("from-usb.md").count() == 0, "listed before any refresh"
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        page.wait_for_selector('[data-testid="files"] li[data-path="from-usb.md"]', timeout=5000)
        write("from-usb-2.md", "# from usb 2\n")
        page.locator('[data-testid="library-refresh"]').click()
        page.wait_for_selector('[data-testid="files"] li[data-path="from-usb-2.md"]', timeout=5000)
        ok("case list_refreshes_on_return_and_button (visibilitychange and the refresh button)")

        # ---------------------------------------------------------------- open_and_back_sends_no_put
        before = read("crlf.md")
        puts.clear()
        open_reader("crlf.md")
        pump(lambda: "Windows note" in page.locator('[data-testid="reader-body"]').inner_text(), 5, "reader text")
        text = page.locator('[data-testid="reader-body"]').inner_text()
        assert "﻿" not in text and "\r" not in text, repr(text)
        page.get_by_role("button", name="편집").click()
        page.wait_for_selector('[data-testid="edit-screen"] .cm-content')
        page.wait_for_timeout(2500)  # past the 2 s draft timer and the autosave delay
        page.locator('[data-testid="edit-back"]').click()
        page.wait_for_selector('[data-testid="reader"]')
        page.wait_for_timeout(500)
        page.get_by_role("button", name="뒤로").first.click()
        page.wait_for_selector('[data-testid="open-trash"]')
        page.wait_for_timeout(800)
        assert puts == [], f"PUT /api/note sent: {puts}"
        assert read("crlf.md") == before, "the CRLF/BOM file changed"
        ok("case open_and_back_sends_no_put (CRLF + BOM note opened in reader and editor, bytes unchanged)")

        # ---------------------------------------------------------------- back_order
        open_reader("crlf.md")
        page.get_by_role("button", name="편집").click()
        page.wait_for_selector('[data-testid="edit-screen"] .cm-content')
        assert page.evaluate("window.mtlBack()") is True
        page.wait_for_selector('[data-testid="reader"]')
        assert page.locator('[data-testid="edit-screen"]').count() == 0, "edit -> back did not leave the editor"
        assert page.evaluate("window.mtlBack()") is True
        page.wait_for_selector('[data-testid="open-trash"]')
        assert page.locator('[data-testid="reader"]').count() == 0, "reader -> back did not reach the library"
        assert page.evaluate("window.mtlBack()") is False, "mtlBack at the library root must return false"
        assert on_library(), "root back left the library"
        ok("case back_order (edit -> reader -> library; mtlBack() is false at the root)")

        # ---------------------------------------------------------------- back_closes_sheet_first
        row("crlf.md").locator(".mtl-row__more").click()
        page.wait_for_selector('[data-testid="file-sheet"]')
        assert page.evaluate("window.mtlBack()") is True, "back with a sheet open at the root must be handled"
        page.wait_for_selector('[data-testid="file-sheet"]', state="detached", timeout=3000)
        assert on_library(), "back with the sheet open left the library"
        page.locator('[data-testid="library-add"]').click()
        page.wait_for_selector('[data-testid="file-sheet"]')
        page.locator('[data-testid="action-new-folder"]').click()
        page.wait_for_selector('[data-testid="name-sheet"]')
        assert page.evaluate("window.mtlBack()") is True
        page.wait_for_selector('[data-testid="name-sheet"]', state="detached", timeout=3000)
        assert page.locator('[data-testid="file-sheet"]').count() == 0 and on_library()
        open_reader("crlf.md")
        page.get_by_role("button", name="더 보기").click()
        page.locator('[data-testid="action-rename"]').click()
        page.locator('[data-testid="name-input"]').fill("typed-name")
        page.wait_for_timeout(300)
        assert page.locator('[data-testid="name-input"]').input_value() == "typed-name", "typed name lost"
        assert page.evaluate("window.mtlBack()") is True
        page.wait_for_selector('[data-testid="name-sheet"]', state="detached", timeout=3000)
        assert page.locator('[data-testid="reader"]').count() == 1, "back with a sheet open left the reader"
        assert page.locator(".mtl-mobile__title").first.inner_text() == "crlf.md"
        assert exists("crlf.md") and not exists("typed-name.md"), "back renamed the file"
        page.get_by_role("button", name="더 보기").click()
        page.get_by_role("button", name="파일 정보").click()
        page.wait_for_selector('[data-testid="reader-sheet"]')
        assert page.evaluate("window.mtlBack()") is True
        page.wait_for_selector('[data-testid="reader-sheet"]', state="detached", timeout=3000)
        assert page.locator('[data-testid="reader"]').count() == 1, "back from the info sheet left the reader"
        assert page.evaluate("window.mtlBack()") is True
        page.wait_for_selector('[data-testid="open-trash"]')
        ok("case back_closes_sheet_first (file sheet, + sheet, name sheet, reader rename and info sheets close before any screen)")

        # ---------------------------------------------------------------- PDF row (outside the shell)
        row("doc.pdf").locator(".mtl-row__main").click()
        page.wait_for_selector('[data-testid="mobile-notice"]')
        assert "PDF는 휴대폰 앱에서 열립니다" in page.locator('[data-testid="mobile-notice"]').inner_text()
        assert page.locator('[data-testid="reader"]').count() == 0, "a PDF opened a reader outside the shell"
        ok("PDF row outside the shell shows the notice and opens nothing")
        page.wait_for_selector('[data-testid="mobile-notice"]', state="detached", timeout=8000)

        # ---------------------------------------------------------------- html_sandbox_blocks_network_and_token
        open_reader("page.html")
        page.wait_for_selector("iframe")
        frame = page.frame_locator("iframe")
        pump(lambda: frame.locator("#out").inner_text().strip().startswith("{"), 10, "the page's own result")
        assert frame.locator("#txt").inner_text() == "after", "the inline script did not run"
        result = json.loads(frame.locator("#out").inner_text())
        assert result["fetch"] == "blocked", f"fetch to example.com was not blocked: {result}"
        assert result["parent"] == "blocked", f"parent.document was reachable: {result}"
        assert result["ss"] == "blocked", f"sessionStorage was reachable: {result}"
        token = page.evaluate("sessionStorage.getItem('mtl_session_token')")
        assert token and token not in json.dumps(result), "the session token leaked into the page"
        assert page.evaluate("sessionStorage.getItem('mtl_session_token')") == token, "app token changed"
        pump(lambda: frame.locator("#pic").evaluate("e => e.complete && e.naturalWidth > 0"), 5, "image loaded")
        assert not external, f"a request left for example.com: {external}"
        ok("case html_sandbox_blocks_network_and_token (script ran, fetch/parent/sessionStorage blocked, image loaded)")
        home()

        # ---------------------------------------------------------------- html_guard_blocks_navigation
        external.clear()
        open_reader("leak.html")
        page.wait_for_selector("iframe")
        frame = page.frame_locator("iframe")
        frame.locator("#go").wait_for(timeout=10000)
        frame.locator("#go").click()
        page.wait_for_selector('[data-testid="html-blocked"]', timeout=10000)
        page.wait_for_timeout(500)
        assert not external, f"the page's navigation reached example.com: {external}"
        page.locator('[data-testid="html-blocked"] button').click()
        page.wait_for_selector('[data-testid="html-blocked"]', state="detached", timeout=10000)
        page.frame_locator("iframe").locator("#here").wait_for(timeout=10000)
        assert page.frame_locator("iframe").locator("#here").inner_text() == "leak page"
        ok("case html_guard_blocks_navigation (location.href to example.com stopped, no request left, 다시 열기 reloads)")
        home()

        # ---------------------------------------------------------------- review: at a fixed day
        def card():
            return page.locator('[data-testid="review-card"]')

        def due_rows():
            return card().locator("li[data-path]:not([data-missing])")

        def set_day(day, reload=True):
            page.clock.set_fixed_time(f"{day}T12:00:00")
            if reload:
                page.reload()
                page.wait_for_load_state("load")
                page.wait_for_selector('[data-testid="files"]')

        def star(rel):
            open_reader(rel)
            btn = page.locator('[data-testid="reader-star"]')
            pump(lambda: btn.is_enabled(), 5, "star button enabled")
            assert btn.get_attribute("aria-pressed") == "false"
            btn.click()
            pump(lambda: btn.get_attribute("aria-pressed") == "true", 5, "starred")
            home()

        set_day(DAY1)
        assert page.evaluate("new Date().getDate()") == 10
        for name in ("star-a", "star-b", "star-c", "vanish", "gone"):
            star(f"{name}.md")
        assert card().count() == 0, "review card visible with nothing due"

        # ---------------------------------------------------------------- review_flow
        import os

        os.remove(path("gone.md"))
        set_day(DAY2)
        card().wait_for(timeout=8000)
        pump(lambda: due_rows().count() == 4, 5, "four due rows")
        assert due_rows().first.locator(".mtl-row__sub").inner_text() == "1일 전에 봤어요"
        gone = card().locator('li[data-path="gone.md"]')
        assert gone.count() == 1 and gone.get_attribute("data-missing") == "1", "missing entry not shown greyed"
        assert "파일을 찾을 수 없음" in gone.inner_text()
        assert gone.locator(".mtl-row__main").is_disabled(), "missing entry is tappable"
        assert not small_targets(), f"small targets with the review card: {small_targets()}"
        ok("review card lists 4 due items (1일 전에 봤어요) and a greyed, untappable missing one")

        seen = []
        saw_gone_notice = False
        due_rows().first.locator(".mtl-row__main").click()
        for _ in range(8):
            page.wait_for_selector('[data-testid="reader"]')
            bar = page.locator('[data-testid="review-bar"]')
            bar.wait_for(timeout=5000)
            title = page.locator(".mtl-mobile__title").first.inner_text()
            assert title not in seen, f"{title} opened twice"
            seen.append(title)
            labels = [b.inner_text() for b in bar.locator("button").all()]
            assert labels == ["😊 잘 기억나요", "🤔 가물가물해요", "✅ 이제 다 알아요"], labels
            assert all(h >= 44 for h in bar.locator("button").evaluate_all("els => els.map(e => e.getBoundingClientRect().height)"))
            assert not small_targets(), small_targets()
            if title == "vanish.md":
                os.remove(path("vanish.md"))
                bar.locator('[data-rating="remember"]').click()
                page.wait_for_selector('[data-testid="mobile-notice"]')
                assert "찾을 수 없" in page.locator('[data-testid="mobile-notice"]').inner_text()
                saw_gone_notice = True
            elif title == "star-a.md":
                bar.locator('[data-rating="remember"]').click()
            elif title == "star-b.md":
                bar.locator('[data-rating="fuzzy"]').click()
            else:
                bar.locator('[data-rating="know"]').click()
            page.wait_for_timeout(600)
            if on_library():
                break
        assert on_library(), f"still in the reader after {seen}"
        assert sorted(seen) == ["star-a.md", "star-b.md", "star-c.md", "vanish.md"], seen
        assert saw_gone_notice
        pump(lambda: due_rows().count() == 0, 5, "no due rows after the last rating")
        r = api("GET", f"/api/review?today={DAY2}")["body"]
        assert not [i for i in r["due"] if i["path"] in ("star-a.md", "star-b.md")], r["due"]
        a = [i for i in r["all"] if i["path"] == "star-a.md"]
        assert a and a[0]["step"] == 1 and a[0]["due"] == DAY5, a
        assert not [i for i in r["all"] if i["path"] == "star-c.md"], "know left star-c in the list"
        b = [i for i in r["all"] if i["path"] == "star-b.md"]
        assert b and b[0]["step"] == 0 and b[0]["due"] == DAY3, f"fuzzy should come back tomorrow: {b}"
        assert not [i for i in r["due"] if i["path"] == "star-b.md"], "fuzzy item still due today"
        ok("case review_flow (star on day 1, day 2 card, remember -> due in 3 days, fuzzy -> tomorrow, know -> removed, 409 notice, back to the library)")

        # ---------------------------------------------------------------- rename_keeps_review
        star("ren.md")
        row("ren.md").locator(".mtl-row__more").click()
        page.locator('[data-testid="action-rename"]').click()
        page.locator('[data-testid="name-input"]').fill("ren2")
        page.locator('[data-testid="name-ok"]').click()
        pump(lambda: exists("ren2.md") and not exists("ren.md"), 5, "rename on disk")
        r = api("GET", f"/api/review?today={DAY3}")["body"]
        paths = [i["path"] for i in r["all"]]
        assert "ren2.md" in paths and "ren.md" not in paths, paths
        set_day(DAY3)
        card().wait_for(timeout=8000)
        pump(lambda: card().locator('li[data-path="ren2.md"]:not([data-missing])').count() == 1, 5, "renamed note in the card")
        assert card().locator('li[data-path="ren.md"]').count() == 0
        ok("case rename_keeps_review (renamed starred note stays due under its new name)")

        # ---------------------------------------------------------------- pdf review (shell hand-off)
        # Pretend to be the Android shell (user agent has MTLAndroid): the PDF row then hands off
        # to the shell (an mtl:// address Chromium ignores), and the shell reports the viewer closing.
        page.add_init_script(
            "Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (Linux; Android 14) MTLAndroid/1.0' });"
        )
        # ---------------------------------------------------------------- review_from_sheet
        def pdf_review_item():
            row("doc.pdf").locator(".mtl-row__more").click()
            item = page.locator('[data-testid="action-review"]')
            pump(lambda: item.get_attribute("data-in-review") in ("0", "1"), 5, "review state known")
            return item

        def pdf_in_review():
            return any(i["path"] == "doc.pdf" for i in api("GET", f"/api/review?today={DAY3}")["body"]["all"])

        item = pdf_review_item()
        assert item.get_attribute("data-in-review") == "0" and item.inner_text() == "복습 목록에 넣기", item.inner_text()
        item.click()
        page.wait_for_selector('[data-testid="file-sheet"]', state="detached")
        pump(pdf_in_review, 5, "doc.pdf in the review list")
        item = pdf_review_item()
        assert item.get_attribute("data-in-review") == "1" and item.inner_text() == "복습 목록에서 빼기", item.inner_text()
        item.click()
        page.wait_for_selector('[data-testid="file-sheet"]', state="detached")
        pump(lambda: not pdf_in_review(), 5, "doc.pdf out of the review list")
        pdf_review_item().click()
        page.wait_for_selector('[data-testid="file-sheet"]', state="detached")
        pump(pdf_in_review, 5, "doc.pdf in the review list again")
        ok("case review_from_sheet (PDF added from the file sheet, removed once, added again)")
        set_day(DAY5)
        card().wait_for(timeout=8000)
        pump(lambda: card().locator('li[data-path="doc.pdf"]:not([data-missing])').count() == 1, 5, "pdf due")
        card().locator('li[data-path="doc.pdf"] .mtl-row__main').click()
        page.wait_for_timeout(800)
        assert page.locator('[data-testid="reader"]').count() == 0, "a PDF opened a reader"
        assert page.locator('[data-testid="pdf-review-sheet"]').count() == 0, "sheet before the viewer closed"
        # A different file closing clears the pending rating: no sheet, even for doc.pdf afterwards.
        page.evaluate("window.mtlPdfClosed({ path: 'other.pdf', page: 9 })")
        page.evaluate("window.mtlPdfClosed({ path: 'doc.pdf', page: 1 })")
        page.wait_for_timeout(500)
        assert page.locator('[data-testid="pdf-review-sheet"]').count() == 0, "sheet for a PDF that was not handed over"
        card().locator('li[data-path="doc.pdf"] .mtl-row__main').click()
        page.wait_for_timeout(500)
        page.evaluate("window.mtlPdfClosed({ path: 'doc.pdf', page: 2 })")
        page.wait_for_selector('[data-testid="pdf-review-sheet"]')
        pos = api("GET", f"/api/positions?today={DAY5}")["body"]
        pump(lambda: api("GET", f"/api/positions?today={DAY5}")["body"].get("doc.pdf", {}).get("page") == 2, 5, "page 2 saved")
        page.locator('[data-testid="pdf-review-sheet"] [data-rating="remember"]').click()
        # The next due note opens in the reader with the rating bar (oldest due first).
        page.wait_for_selector('[data-testid="reader"]')
        page.wait_for_selector('[data-testid="review-bar"]')
        assert page.locator(".mtl-mobile__title").first.inner_text() in ("ren2.md", "star-a.md", "star-b.md"), page.locator(".mtl-mobile__title").first.inner_text()
        assert page.locator('[data-testid="pdf-review-sheet"]').count() == 0
        r = api("GET", f"/api/review?today={DAY5}")["body"]
        d = [i for i in r["all"] if i["path"] == "doc.pdf"]
        assert d and d[0]["step"] == 1, d
        assert not [i for i in r["due"] if i["path"] == "doc.pdf"], r
        for _ in range(5):
            if on_library():
                break
            page.locator('[data-rating="know"]').click()
            page.wait_for_timeout(700)
        assert on_library(), page.locator('body').inner_text()[:300]
        ok("case review_pdf (hand-off, closing the viewer saves page 2 and shows the rating sheet, next due note opens)")

        assert not errors, f"page errors: {errors}"
        browser.close()
    print("ALL OK")


if __name__ == "__main__":
    try:
        main()
    except AssertionError as e:
        import traceback

        traceback.print_exc()
        print(f"FAIL {e}")
        sys.exit(1)

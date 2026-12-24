"""Desktop HTML files browser check (runs inside the Playwright container, see run.sh).

Env: MTL_PORT, MTL_LAUNCH_URL, NOTES_DIR (seeded by run.sh), WORK
"""
import os
import sys
import time

sys.path.insert(0, "/e2e/note-safety")
from browser_check import LAUNCH, NOTES, PORT, WORK, note, start_forwarder, wait_for  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402


def trash_entries():
    d = os.path.join(NOTES, ".trash")
    return [n for n in os.listdir(d) if not n.startswith(".")] if os.path.isdir(d) else []


def main() -> int:
    start_forwarder(PORT, "host.docker.internal")
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(locale="ko-KR", timezone_id="Asia/Seoul", viewport={"width": 1280, "height": 800})
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(LAUNCH)
        page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
        page.get_by_text("plain", exact=True).first.wait_for(timeout=15000)

        def row(name):
            return page.locator("div.group", has=page.get_by_text(name, exact=True)).last

        def viewer():
            return page.get_by_test_id("html-workspace")

        # Listed with the globe icon (a note has the page icon).
        wait_for(lambda: row("page").count() == 1, 10, "page.html listed")
        assert row("page").locator("svg.lucide-globe").count() == 1, "html row has no globe icon"
        assert row("plain").locator("svg.lucide-globe").count() == 0, "a note has the globe icon"
        print("ok: html listed with the globe icon")

        # Opens read-only in the sandboxed viewer.
        row("page").click()
        viewer().wait_for(timeout=10000)
        frame_el = viewer().locator("iframe")
        frame_el.wait_for(timeout=10000)
        assert frame_el.get_attribute("sandbox") == "allow-scripts", frame_el.get_attribute("sandbox")
        wait_for(lambda: page.frame_locator('[data-testid="html-workspace"] iframe').locator("#t").inner_text() == "hello html",
                 10, "html shown in the frame")
        assert page.locator(".cm-content").count() == 0, "an editor is open for the html file"
        print("ok: html opens in the sandboxed viewer (no editor)")

        # Rename keeps .html (the list shows the name without it).
        row("page").hover()
        row("page").get_by_title("이름 변경", exact=True).click()
        inp = page.locator("div.group input[type=text]")
        inp.fill("page2")
        inp.press("Enter")
        wait_for(lambda: os.path.exists(note("page2.html")) and not os.path.exists(note("page.html")), 10, "renamed on disk")
        wait_for(lambda: "page2.html" in viewer().inner_text(), 10, "viewer follows the rename")
        print("ok: rename keeps .html and the viewer follows")

        # Delete: to the trash, and the viewer closes.
        row("page2").hover()
        page.once("dialog", lambda d: d.accept())
        row("page2").get_by_title("삭제", exact=True).click()
        wait_for(lambda: not os.path.exists(note("page2.html")), 10, "deleted")
        assert any(e.endswith("page2.html") for e in trash_entries()), trash_entries()
        wait_for(lambda: viewer().count() == 0, 10, "viewer closed after delete")
        print("ok: delete moves to the trash and closes the viewer")

        # Restore from the trash.
        page.get_by_test_id("open-trash").click()
        page.get_by_test_id("trash-modal").wait_for(timeout=5000)
        item = page.get_by_test_id("trash-item").filter(has_text="page2.html")
        item.wait_for(timeout=10000)
        assert item.locator("svg.lucide-globe").count() == 1, "trash item has no globe icon"
        item.get_by_test_id("trash-restore").click()
        wait_for(lambda: os.path.exists(note("page2.html")), 10, "restored on disk")
        if page.get_by_test_id("trash-modal").count():
            page.keyboard.press("Escape")
        wait_for(lambda: row("page2").count() == 1, 10, "restored file listed")
        print("ok: restore brings it back")

        # Deleting the folder of the open html file closes the viewer.
        if page.get_by_text("inner", exact=True).count() == 0:
            page.get_by_text("sub", exact=True).first.click()
        row("inner").click()
        viewer().wait_for(timeout=10000)
        wait_for(lambda: "inner.html" in viewer().inner_text(), 10, "inner.html open")
        folder = row("sub")
        folder.hover()
        page.once("dialog", lambda d: d.accept())
        folder.get_by_title("폴더 삭제", exact=True).click()
        wait_for(lambda: not os.path.exists(note("sub/inner.html")), 10, "folder deleted")
        time.sleep(1)
        assert viewer().count() == 0, "viewer of a file in the deleted folder is still open"
        print("ok: deleting the folder closes the open html viewer")

        page.screenshot(path=os.path.join(WORK, "final.png"))
        browser.close()
    if errors:
        print("\n".join(errors))
        return 1
    print("ALL OK")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except AssertionError as e:
        import traceback

        traceback.print_exc()
        print(f"FAIL {e}")
        sys.exit(1)

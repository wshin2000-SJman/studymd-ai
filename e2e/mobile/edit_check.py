"""Phone edit screen and file actions (runs inside the Playwright container, see run.sh).

Checks: opening the editor and going back without typing sends no PUT; typing is saved about
1 s after typing stops; a note changed on disk gives the conflict sheet on the next save, the
back gesture stays while it is open, and "Keep both" keeps both texts; the toolbar edits and
saves; new folder, rename (html keeps its extension), move, delete to trash, restore, and a
rename from the reader that the open screen follows; text typed while saves fail survives the
page being closed and comes back through the recovery prompt of a fresh launch.

The server only answers to Host 127.0.0.1, so a small TCP forwarder in this container passes
the bytes to the Mac. Env: MTL_PORT, MTL_LAUNCH_URL, NOTES_DIR, WORK
"""
import os
import sys
import time

from playwright.sync_api import sync_playwright

import glob
import json

from lib import LAUNCH, PORT, WORK, exists, fresh_link, ok, path, read, start_forwarder, write


def main():
    start_forwarder(PORT, "host.docker.internal")
    puts = []  # (time, path) of every PUT /api/note
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport={"width": 400, "height": 800}, has_touch=True, locale="ko-KR")
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on(
            "request",
            lambda r: puts.append((time.time(), r.url)) if r.method == "PUT" and "/api/note?" in r.url else None,
        )

        def pump(cond, timeout, what):
            end = time.time() + timeout
            while time.time() < end:
                try:
                    v = cond()
                except FileNotFoundError:
                    # The server saves by renaming a temporary file over the note; the Docker
                    # folder mount can miss the file for a moment while that happens.
                    v = None
                if v:
                    return v
                page.wait_for_timeout(100)
            raise AssertionError(f"timed out waiting for: {what}")

        def row(rel):
            return page.locator(f'[data-testid="files"] li[data-path="{rel}"]')

        def home():
            for _ in range(10):
                if page.locator('[data-testid="open-trash"]').count() > 0:
                    return
                page.evaluate("window.mtlBack && window.mtlBack()")
                page.wait_for_timeout(300)
            raise AssertionError("could not get back to the library")

        def open_editor(rel):
            row(rel).locator(".mtl-row__main").click()
            page.wait_for_selector('[data-testid="reader"]')
            page.get_by_role("button", name="편집").click()
            page.wait_for_selector('[data-testid="edit-screen"] .cm-content')

        def type_at_end(text):
            page.locator(".cm-content").click()
            page.keyboard.press("Control+End")
            page.keyboard.type(text)

        page.goto(LAUNCH)
        page.wait_for_load_state("load")
        page.wait_for_selector('[data-testid="mobile-app"]')
        page.wait_for_selector('[data-testid="files"] li[data-path="crlf.md"]')

        # 1. Open the editor and leave without typing: no PUT, file bytes unchanged.
        before = read("crlf.md")
        open_editor("crlf.md")
        page.wait_for_timeout(2500)
        page.locator('[data-testid="edit-back"]').click()
        page.wait_for_selector('[data-testid="reader"]')
        page.wait_for_timeout(1000)
        assert puts == [], f"PUT sent without typing: {puts}"
        assert read("crlf.md") == before, "file changed by opening the editor"
        ok("open edit + back without typing sends no PUT (CRLF note untouched)")
        home()

        # Toolbar buttons are touch-sized.
        open_editor("edit-me.md")
        sizes = page.eval_on_selector_all(
            '[data-testid="edit-toolbar"] button', "els => els.map(e => [e.offsetWidth, e.offsetHeight])"
        )
        assert sizes and all(w >= 44 and h >= 44 for w, h in sizes), sizes
        ok(f"toolbar has {len(sizes)} buttons, all at least 44x44")

        # 2. Typing is saved about 1 s after typing stops.
        type_at_end(" world")
        typed_at = time.time()
        pump(lambda: read("edit-me.md") == b"hello world", 6, "autosave of edit-me.md")
        first_put = [t for t, _ in puts][0]
        delay = first_put - typed_at
        assert 0.8 <= delay <= 3.0, f"autosave delay {delay:.2f}s"
        pump(lambda: page.locator('[data-testid="edit-status"][data-status="saved"]').count() > 0, 3, "saved status")
        ok(f"typing saved {delay:.2f}s after typing stopped")
        n_puts = len(puts)
        page.locator('[data-testid="edit-back"]').click()
        page.wait_for_selector('[data-testid="reader"]')
        page.wait_for_timeout(800)
        assert len(puts) == n_puts, "leaving a saved note sent another PUT"
        ok("leaving after the save sends no extra PUT")
        home()

        # 3. Conflict: the file changes on disk, then we type.
        open_editor("conflict.md")
        write("conflict.md", "changed outside")
        type_at_end(" mine")
        page.wait_for_selector('[data-testid="conflict-sheet"]', timeout=8000)
        handled = page.evaluate("window.mtlBack()")
        page.wait_for_timeout(800)
        assert handled is True, f"mtlBack returned {handled!r}"
        assert page.locator('[data-testid="edit-screen"]').count() == 1, "left the edit screen during a conflict"
        assert page.locator('[data-testid="conflict-sheet"]').count() == 1
        ok("conflict sheet appears; back gesture returns true and stays")
        page.locator('[data-testid="conflict-keep-both"]').click()
        copy = "conflict (내 사본).md"
        pump(lambda: exists(copy) and read(copy) == b"original mine", 8, "keep-both copy")
        pump(
            lambda: page.locator(".cm-content").inner_text().strip() == "changed outside",
            8,
            "editor reloaded with the outside version",
        )
        assert read("conflict.md") == b"changed outside"
        ok("Keep both: my text in 'conflict (내 사본).md', original reloaded")

        # Reload: my text goes to the note's history first, then the outside version is shown.
        write("conflict.md", "outside two")
        type_at_end(" x")
        page.wait_for_selector('[data-testid="conflict-sheet"]', timeout=8000)
        page.locator('[data-testid="conflict-reload"]').click()
        pump(
            lambda: page.locator(".cm-content").inner_text().strip() == "outside two",
            8,
            "editor reloaded after Reload",
        )
        hist_dir = path(".history/conflict.md")
        kept = []
        for name in os.listdir(hist_dir) if os.path.isdir(hist_dir) else []:
            with open(os.path.join(hist_dir, name), "rb") as f:
                kept.append(f.read())
        assert b"changed outside x" in kept, f"history copies: {kept}"
        assert read("conflict.md") == b"outside two"
        ok("Reload: my text kept in .history, outside version shown")
        page.locator('[data-testid="edit-back"]').click()
        page.wait_for_selector('[data-testid="reader"]')
        home()

        # 4. Toolbar: heading on the cursor line, saved.
        open_editor("tools.md")
        page.locator(".cm-content").click()
        page.get_by_role("button", name="제목 단계 바꾸기").click()
        pump(lambda: read("tools.md") == b"# tools", 6, "heading saved")
        page.get_by_role("button", name="되돌리기").click()
        pump(lambda: read("tools.md") == b"tools", 6, "undo saved")
        ok("toolbar heading + undo edit the text and save")
        page.locator('[data-testid="edit-back"]').click()
        page.wait_for_selector('[data-testid="reader"]')
        home()

        # 4b. A save that landed but got no answer (the client gave up): the next save adopts
        #     it instead of showing a false conflict sheet.
        state = {"held": 0}

        def drop_answer(route):
            if route.request.method != "PUT" or state["held"] >= 1:
                route.continue_()
                return
            state["held"] += 1
            route.fetch()  # the server writes the file ...
            route.abort()  # ... but the page never hears back (status 0)

        page.route(lambda url: "/api/note?path=landed.md" in url, drop_answer)
        open_editor("landed.md")
        type_at_end(" one")
        pump(lambda: read("landed.md") == b"base one", 6, "unanswered save reached the disk")
        pump(lambda: page.locator('[data-testid="edit-message"]').count() > 0, 6, "save failure message")
        type_at_end(" two")
        pump(lambda: read("landed.md") == b"base one two", 10, "next save after the unanswered one")
        assert page.locator('[data-testid="conflict-sheet"]').count() == 0, "false conflict sheet"
        page.unroute(lambda url: "/api/note?path=landed.md" in url)
        ok("unanswered save that landed is adopted: next save goes through, no conflict sheet")

        # 4c. The shell opens a file while the editor has unsaved text: saved first, then opened.
        type_at_end(" three")
        page.evaluate("window.mtlOpen('tools.md')")
        page.wait_for_selector('[data-testid="reader"]')
        pump(lambda: page.locator(".mtl-mobile__title").first.inner_text() == "tools.md", 5, "tools.md opened")
        assert read("landed.md") == b"base one two three", read("landed.md")
        assert page.locator('[data-testid="edit-screen"]').count() == 0
        ok("mtlOpen while editing saves the text first, then opens the file")
        home()

        # 5. File actions.
        page.locator('[data-testid="library-add"]').click()
        page.locator('[data-testid="action-new-folder"]').click()
        page.locator('[data-testid="name-input"]').fill("box")
        page.locator('[data-testid="name-ok"]').click()
        page.wait_for_selector('li[data-testid="folder-row"][data-path="box"]')
        assert os.path.isdir(path("box"))
        ok("new folder 'box'")

        row("edit-me.md").locator(".mtl-row__more").click()
        page.locator('[data-testid="action-rename"]').click()
        assert page.locator('[data-testid="name-input"]').input_value() == "edit-me"
        page.locator('[data-testid="name-input"]').fill("renamed")
        page.locator('[data-testid="name-ok"]').click()
        pump(lambda: exists("renamed.md") and not exists("edit-me.md"), 5, "rename")
        page.wait_for_selector('[data-testid="files"] li[data-path="renamed.md"]')
        ok("rename edit-me.md -> renamed.md")

        row("page.html").locator(".mtl-row__more").click()
        page.locator('[data-testid="action-rename"]').click()
        page.locator('[data-testid="name-input"]').fill("site")
        page.locator('[data-testid="name-ok"]').click()
        pump(lambda: exists("site.html") and not exists("page.html"), 5, "html rename")
        ok("html rename keeps the extension (site.html)")

        row("renamed.md").locator(".mtl-row__more").click()
        page.locator('[data-testid="action-move"]').click()
        page.locator('[data-testid="folder-pick"][data-folder="box"]').click()
        pump(lambda: exists("box/renamed.md") and not exists("renamed.md"), 5, "move")
        ok("move renamed.md -> box/renamed.md")

        page.locator('li[data-testid="folder-row"][data-path="box"] .mtl-row__main').click()
        page.wait_for_selector('[data-testid="files"] li[data-path="box/renamed.md"]')
        row("box/renamed.md").locator(".mtl-row__more").click()
        page.locator('[data-testid="action-delete"]').click()
        page.locator('[data-testid="confirm-ok"]').click()
        pump(lambda: not exists("box/renamed.md"), 5, "delete")
        assert os.path.isdir(path(".trash")) and os.listdir(path(".trash")), "nothing in .trash"
        ok("delete box/renamed.md to the trash (after a confirm sheet)")
        home()

        page.locator('[data-testid="open-trash"]').click()
        page.wait_for_selector('li[data-testid="trash-row"][data-path="box/renamed.md"]')
        page.locator('li[data-testid="trash-row"][data-path="box/renamed.md"] [data-testid="trash-restore"]').click()
        page.wait_for_selector('[data-testid="reader"]')
        pump(lambda: exists("box/renamed.md"), 5, "restore")
        assert read("box/renamed.md") == b"hello world"
        ok("restore from the trash opens the restored note in the reader")

        # Rename from the reader's menu: the open screen follows the new path.
        page.get_by_role("button", name="더 보기").click()
        page.locator('[data-testid="action-rename"]').click()
        page.locator('[data-testid="name-input"]').fill("again")
        page.locator('[data-testid="name-ok"]').click()
        pump(lambda: exists("box/again.md"), 5, "rename from reader")
        pump(lambda: page.locator(".mtl-mobile__title").first.inner_text() == "again.md", 5, "reader title follows")
        page.get_by_role("button", name="편집").click()
        page.wait_for_selector('[data-testid="edit-screen"] .cm-content')
        assert "hello world" in page.locator(".cm-content").inner_text()
        page.locator('[data-testid="edit-back"]').click()
        page.wait_for_selector('[data-testid="reader"]')
        ok("rename from the reader: title and edit screen use box/again.md")

        # The reader's menu: move to trash leaves the reader.
        page.get_by_role("button", name="더 보기").click()
        page.locator('[data-testid="action-delete"]').click()
        page.locator('[data-testid="confirm-ok"]').click()
        pump(lambda: not exists("box/again.md"), 5, "delete from reader")
        pump(lambda: page.locator('[data-testid="reader"]').count() == 0, 5, "reader closed")
        ok("trash from the reader menu closes the reader")
        home()

        # 6. phone_drafts_journal: saves fail (PUT blocked), the page is closed without saving,
        #    a fresh launch shows "저장하지 못한 글" and restores the text into the note.
        def server_drafts():
            out = {}
            for f in glob.glob(os.path.join(WORK, "data", "drafts", "*.json")):
                try:
                    with open(f, encoding="utf-8") as fh:
                        d = json.load(fh)
                    out[d.get("path")] = d.get("text")
                except (OSError, ValueError):
                    pass
            return out

        block = lambda url: "/api/note?path=journal.md" in url  # noqa: E731
        page.route(block, lambda r: r.abort() if r.request.method == "PUT" else r.continue_())
        open_editor("journal.md")
        type_at_end(" + typed on the phone")
        # Route handlers run only inside Playwright waits (CLAUDE.md): pump, not time.sleep.
        pump(lambda: server_drafts().get("journal.md") == "journal base + typed on the phone", 15, "server draft written")
        assert read("journal.md") == b"journal base", "the blocked save reached the disk"
        page.wait_for_timeout(500)
        page.close()
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(fresh_link())
        page.wait_for_load_state("load")
        page.wait_for_selector('[data-testid="mobile-app"]')
        dlg = page.locator('[data-testid="draft-recovery"]')
        dlg.wait_for(timeout=15000)
        assert "journal" in dlg.inner_text(), dlg.inner_text()
        dlg.locator('[data-testid="draft-restore"]').click()
        pump(lambda: read("journal.md") == b"journal base + typed on the phone", 10, "draft restored into the note")
        pump(lambda: page.locator('[data-testid="draft-recovery"]').count() == 0, 10, "prompt closed")
        pump(lambda: "journal.md" not in server_drafts(), 10, "server draft removed after restoring")
        ok("case phone_drafts_journal (blocked saves, page closed, fresh launch -> recovery prompt -> restored)")

        assert not errors, f"page errors: {errors}"
        browser.close()
    print("ALL OK")


if __name__ == "__main__":
    try:
        main()
    except AssertionError as e:
        print(f"FAIL {e}")
        sys.exit(1)

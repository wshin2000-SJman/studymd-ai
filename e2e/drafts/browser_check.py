"""Unsaved text survives crashes, browser check (runs inside the Playwright container, see run.sh).

Env: MTL_PORT, MTL_LAUNCH_URL, NOTES_DIR (seeded by run.sh), WORK
"""
import glob
import json
import os
import re
import sys
import time

sys.path.insert(0, "/e2e/note-safety")
from browser_check import (  # noqa: E402  (note-safety helpers)
    LAUNCH, NOTES, PORT, WORK, editor_text, note, open_note, read, start_forwarder,
    type_at_end, wait_for, write,
)
from playwright.sync_api import sync_playwright  # noqa: E402

DRAFTS = os.path.join(WORK, "app", "data", "drafts")


def server_drafts():
    out = {}
    for f in glob.glob(os.path.join(DRAFTS, "*.json")):
        try:
            d = json.load(open(f, encoding="utf-8"))
        except (OSError, ValueError):
            continue
        out[d["path"]] = d
    return out


def copies(rel):
    d = os.path.join(NOTES, ".history", rel)
    return sorted(os.listdir(d)) if os.path.isdir(d) else []


def block_saves(target, name):
    """Saves of `name` fail (no answer), as if the server were stuck or gone."""
    pattern = re.compile(r".*/api/notes/" + re.escape(name) + r"$")

    def handle(route):
        if route.request.method == "PUT":
            route.abort()
        else:
            route.continue_()

    target.route(pattern, handle)


def pump_until(page, cond, timeout, what):
    """wait_for that keeps Playwright's event loop running (route handlers only run while
    Playwright is called; a plain sleep would leave a blocked request hanging, and it would go
    through later)."""
    end = time.time() + timeout
    while time.time() < end:
        v = cond()
        if v:
            return v
        page.wait_for_timeout(250)
    raise AssertionError(f"timed out waiting for: {what}")


def restart_app():
    """Kills the app (kill -9, a crash) and starts it again; answers the new launch URL."""
    relaunch = os.path.join(WORK, "relaunch.txt")
    if os.path.exists(relaunch):
        os.remove(relaunch)
    open(os.path.join(WORK, "req-restart"), "w").close()
    wait_for(lambda: os.path.exists(relaunch) and open(relaunch).read().strip(), 60, "app restarted")
    return open(relaunch).read().strip()


def recovery(page):
    dlg = page.get_by_test_id("draft-recovery")
    dlg.wait_for(timeout=15000)
    return dlg


def main() -> int:
    start_forwarder(PORT, "host.docker.internal")
    console = []
    with sync_playwright() as p:
        browser = p.chromium.launch()

        # 1. Typing that never reached the disk, then the server dies (kill -9) and the
        #    browser profile is gone too: the server copy brings it back.
        ctx = browser.new_context(locale="ko-KR", timezone_id="Asia/Seoul")
        page = ctx.new_page()
        page.on("pageerror", lambda e: console.append(f"[pageerror] {e}"))
        page.goto(LAUNCH)
        page.wait_for_load_state("networkidle")
        page.get_by_text("crash", exact=True).first.wait_for(timeout=15000)
        block_saves(page, "crash.md")
        open_note(page, "crash")
        type_at_end(page, " + typed before the crash")
        pump_until(page, lambda: server_drafts().get("crash.md", {}).get("text") == "crash base + typed before the crash",
                   10, "draft kept on the server")
        assert read("crash.md") == b"crash base", "the save was blocked"
        print("ok: unsaved text journaled to <data_dir>/drafts")
        # A second note whose file changes outside after the draft: restore is not offered.
        block_saves(page, "changed.md")
        # Leaving a note whose save failed asks first; "leave anyway" (the draft stays).
        page.once("dialog", lambda d: d.accept())
        open_note(page, "changed")
        type_at_end(page, " + mine")
        pump_until(page, lambda: "changed.md" in server_drafts(), 10, "second draft kept")
        write("changed.md", "changed outside meanwhile")
        launch2 = restart_app()
        ctx.close()  # the browser profile (and its IndexedDB) is gone as well
        port2 = int(re.sub(r"http://127\.0\.0\.1:(\d+)/.*", r"\1", launch2))
        if port2 != PORT:
            start_forwarder(port2, "host.docker.internal")
        ctx = browser.new_context(locale="ko-KR", timezone_id="Asia/Seoul")
        page = ctx.new_page()
        page.on("pageerror", lambda e: console.append(f"[pageerror] {e}"))
        page.goto(launch2)
        dlg = recovery(page)
        page.screenshot(path=os.path.join(WORK, "recovery.png"))
        text = dlg.inner_text()
        # Newest first: "changed" was typed last.
        assert "changed" in text, text
        assert page.get_by_test_id("draft-changed").count() == 1, "changed since: says so"
        assert dlg.get_by_test_id("draft-restore").count() == 0, "no restore over a changed note"
        dlg.get_by_test_id("draft-save-new").click()
        # The new note is claimed empty first, then written: wait for its text.
        wait_for(lambda: os.path.exists(note("changed (되살린 글).md")) and read("changed (되살린 글).md") == b"changed base + mine",
                 10, "saved as a new note")
        assert read("changed.md") == b"changed outside meanwhile"
        print("ok: a note changed since the draft is not overwritten; saved as a new note")

        dlg = recovery(page)
        assert "crash" in dlg.inner_text()
        diff = dlg.get_by_test_id("draft-diff").inner_text()
        assert "+ crash base + typed before the crash" in diff, diff
        dlg.get_by_test_id("draft-restore").click()
        wait_for(lambda: read("crash.md") == b"crash base + typed before the crash", 10, "restored into the note")
        kept = [open(os.path.join(NOTES, ".history", "crash.md", c), "rb").read() for c in copies("crash.md")]
        assert b"crash base" in kept, f"the replaced text is kept first: {kept}"
        wait_for(lambda: page.get_by_test_id("draft-recovery").count() == 0, 10, "dialog closed")
        wait_for(lambda: editor_text(page) == "crash base + typed before the crash", 10, "restored note shown")
        wait_for(lambda: not server_drafts(), 10, "drafts deleted after restoring")
        print("ok: server killed -> restart -> recovery -> restore")

        # 2. The page dies while the server lives, and the server copy could not be written
        #    either: IndexedDB brings it back.
        page.get_by_text("idb", exact=True).first.wait_for(timeout=10000)
        ctx.route(re.compile(r".*/api/drafts.*"), lambda r: r.abort() if r.request.method == "PUT" else r.continue_())
        block_saves(ctx, "idb.md")
        open_note(page, "idb")
        type_at_end(page, " + only in the browser")
        page.wait_for_timeout(3500)  # the 2 s journal (and the failed save)
        assert "idb.md" not in server_drafts()
        page.close()
        ctx.unroute_all()
        page = ctx.new_page()
        page.on("pageerror", lambda e: console.append(f"[pageerror] {e}"))
        page.on("console", lambda m: console.append(f"[console] {m.type} {m.text}"))
        page.goto(f"http://127.0.0.1:{port2}/")
        try:
            dlg = recovery(page)
        except Exception:
            page.screenshot(path=os.path.join(WORK, "idb-fail.png"))
            print("\n".join(console))
            print("IndexedDB drafts:", page.evaluate("""() => new Promise((res) => { const r = indexedDB.open('mtl-drafts', 1); r.onsuccess = () => { const q = r.result.transaction('drafts').objectStore('drafts').getAll(); q.onsuccess = () => res(JSON.stringify(q.result.map(x => [x.key, x.text]))); q.onerror = () => res('err'); }; r.onerror = () => res('openerr'); })"""))
            raise
        assert "idb" in dlg.inner_text()
        dlg.get_by_test_id("draft-save-new").click()
        wait_for(lambda: os.path.exists(note("idb (되살린 글).md")) and read("idb (되살린 글).md") == "idb base + only in the browser".encode(), 10, "saved as a new note from IndexedDB")
        assert read("idb.md") == b"idb base"
        wait_for(lambda: editor_text(page) == "idb base + only in the browser", 10, "new note opened")
        print("ok: page closed -> IndexedDB draft -> save as a new note")

        # 3. The note file vanished: a save gets 404 and offers "Save as a new note".
        open_note(page, "gone")
        os.remove(note("gone.md"))
        type_at_end(page, " + typed after it vanished")
        gone = page.get_by_test_id("note-gone")
        gone.wait_for(timeout=10000)
        page.screenshot(path=os.path.join(WORK, "note-gone.png"))
        gone.get_by_test_id("draft-save-new").click()
        wait_for(lambda: os.path.exists(note("gone (되살린 글).md")) and read("gone (되살린 글).md") == "gone base + typed after it vanished".encode(), 10, "saved as a new note after 404")
        wait_for(lambda: page.get_by_test_id("note-gone").count() == 0, 5, "dialog closed")
        assert not os.path.exists(note("gone.md")), "never re-created silently"
        print("ok: 404 -> save as a new note")

        # 4. Ordinary typing that saves leaves nothing behind: no dialog after a reload.
        type_at_end(page, " more")
        wait_for(lambda: read("gone (되살린 글).md").endswith(b" more"), 10, "saved")
        time.sleep(3)
        assert not server_drafts(), server_drafts()
        page.reload()
        page.wait_for_load_state("networkidle")
        time.sleep(3)
        assert page.get_by_test_id("draft-recovery").count() == 0, "no recovery for saved text"
        print("ok: saved text leaves no draft")

        page.screenshot(path=os.path.join(WORK, "final.png"))
        browser.close()
    errors = [c for c in console if "pageerror" in c]
    if errors:
        print("\n".join(errors))
        return 1
    print("ALL OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())

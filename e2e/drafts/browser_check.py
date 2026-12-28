"""Unsaved text survives crashes, browser check (runs inside the Playwright container, see run.sh).

Env: MTL_PORT, MTL_LAUNCH_URL, NOTES_DIR (seeded by run.sh), WORK
"""
import glob
import hashlib
import json
import os
import re
import urllib.parse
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
    pattern = re.compile(r".*/api/note\?path=" + re.escape(urllib.parse.quote(name, safe="-_.!~*'()")) + r"$")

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
        try:
            v = cond()
        except FileNotFoundError:
            # The server saves by renaming a temporary file over the note; the Docker folder
            # mount can miss the file for a moment while that happens (as in e2e/mobile).
            v = None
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


def fresh_link():
    """A new launch link from the running app (run.sh starts it once more, like a second click on
    the app icon). Each tab needs its own: a link works once and the token lives per tab."""
    link = os.path.join(WORK, "link.txt")
    if os.path.exists(link):
        os.remove(link)
    open(os.path.join(WORK, "req-link"), "w").close()
    wait_for(lambda: os.path.exists(link) and open(link).read().strip(), 60, "fresh link")
    return open(link).read().strip()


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
        page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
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
        # A draft equal to a CRLF+BOM note as the editor sees it (LF, no BOM): dropped quietly.
        root = server_drafts()["crash.md"]["root_id"]
        name = hashlib.sha256(root.encode() + b"\0" + b"eol.md").hexdigest()[:32] + ".json"
        with open(os.path.join(DRAFTS, name), "w", encoding="utf-8") as f:
            json.dump({"root_id": root, "path": "eol.md", "text": "BOM line\nsecond", "base_hash": None, "saved_at": 1}, f)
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
        wait_for(lambda: not server_drafts(), 10, "drafts deleted after restoring (the CRLF+BOM one too)")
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
        page.goto(fresh_link())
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
        page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
        time.sleep(3)
        assert page.get_by_test_id("draft-recovery").count() == 0, "no recovery for saved text"
        print("ok: saved text leaves no draft")

        # 5. Two windows on one note (fix round 1, I-1 and I-3).
        page_a = page
        block_saves(page_a, "twotab.md")
        open_note(page_a, "twotab")
        type_at_end(page_a, " + A")
        pump_until(page_a, lambda: server_drafts().get("twotab.md", {}).get("text") == "twotab base + A", 10, "A's draft kept")
        page_b = ctx.new_page()
        page_b.on("pageerror", lambda e: console.append(f"[pageerror] {e}"))
        page_b.goto(fresh_link())
        # B's start-up scan sees A's unsaved text: "Later" keeps it and closes the dialog.
        recovery(page_b).get_by_test_id("draft-later").click()
        pump_until(page_b, lambda: page_b.get_by_test_id("draft-recovery").count() == 0, 5, "later closes")
        assert server_drafts().get("twotab.md", {}).get("text") == "twotab base + A", "Later keeps the draft"
        # Opening that note asks again.
        block_saves(page_b, "twotab.md")
        open_note(page_b, "twotab")
        recovery(page_b).get_by_test_id("draft-later").click()
        pump_until(page_b, lambda: page_b.get_by_test_id("draft-recovery").count() == 0, 5, "later closes again")
        print("ok: Later keeps the draft; opening the note asks again")
        # B types (its draft replaces A's: one draft per note), then B's save lands and B drops
        # only its own text. A's next failed save writes A's text again.
        type_at_end(page_b, " + B")
        pump_until(page_b, lambda: server_drafts().get("twotab.md", {}).get("text") == "twotab base + B", 10, "B's draft kept")
        page_b.unroute_all()
        type_at_end(page_b, "!")
        pump_until(page_b, lambda: read("twotab.md") == b"twotab base + B!", 15, "B saved")
        pump_until(page_a, lambda: server_drafts().get("twotab.md", {}).get("text") == "twotab base + A", 40,
                   "A's text kept again after B's save")
        print("ok: two windows: a save in one never loses the other's unsaved text")
        page_b.close()
        # Discard: both copies go, and the dialog does not come back. A closes first: its
        # closing writes A's unsaved text to IndexedDB once more, and that write can land a
        # while after the page is gone. Wait for it, so it can't come in after the discard.
        closed_ms = int(time.time() * 1000) - 1000
        page_a.close()
        page_c = ctx.new_page()
        page_c.on("pageerror", lambda e: console.append(f"[pageerror] {e}"))
        page_c.goto(fresh_link())
        idb_rows = """() => new Promise((res) => { const r = indexedDB.open('mtl-drafts', 1);
          r.onsuccess = () => { const q = r.result.transaction('drafts').objectStore('drafts').getAll();
          q.onsuccess = () => res(q.result.map(x => [x.path, x.savedAt])); }; r.onerror = () => res([]); })"""
        try:
            pump_until(page_c, lambda: any(p == "twotab.md" and t >= closed_ms for p, t in page_c.evaluate(idb_rows)),
                       10, "A's closing write landed")
        except AssertionError:
            pass  # it never came: nothing can come in late either
        dlg = recovery(page_c)
        assert "twotab" in dlg.inner_text()
        page_c.once("dialog", lambda d: d.accept())
        dlg.get_by_test_id("draft-discard").click()
        pump_until(page_c, lambda: "twotab.md" not in server_drafts(), 10, "discarded on the server")
        # (a reload right away could cut off the IndexedDB delete; the dialog would then just
        # come back, nothing is lost)
        pump_until(page_c, lambda: not any(p == "twotab.md" for p, _ in page_c.evaluate(idb_rows)), 10,
                   "discarded in IndexedDB")
        page_c.reload()
        page_c.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
        page_c.wait_for_timeout(3000)
        assert page_c.get_by_test_id("draft-recovery").count() == 0, "discarded text does not come back"
        assert read("twotab.md") == b"twotab base + B!"
        print("ok: discard removes both copies")
        page = page_c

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

"""Earlier versions and trash browser check (runs inside the Playwright container, see run.sh).

Env: MTL_PORT, MTL_LAUNCH_URL, NOTES_DIR (seeded by run.sh), WORK
"""
import os
import sys
import time

sys.path.insert(0, "/e2e/note-safety")
from browser_check import (  # noqa: E402  (note-safety helpers)
    LAUNCH, NOTES, PORT, WORK, editor_text, note, open_note, read, start_forwarder,
    type_at_end, wait_for, write,
)
from playwright.sync_api import sync_playwright  # noqa: E402


def copies(rel):
    d = os.path.join(NOTES, ".history", rel)
    return sorted(os.listdir(d)) if os.path.isdir(d) else []


def trash_entries():
    d = os.path.join(NOTES, ".trash")
    return [n for n in os.listdir(d) if not n.startswith(".")] if os.path.isdir(d) else []


def delete_in_sidebar(page, name):
    row = page.locator("div.group", has_text=name).first
    row.hover()
    page.once("dialog", lambda d: d.accept())
    row.get_by_title("삭제", exact=True).click()


def main() -> int:
    start_forwarder(PORT, "host.docker.internal")
    console = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(locale="ko-KR", timezone_id="Asia/Seoul")
        page = ctx.new_page()
        page.on("pageerror", lambda e: console.append(f"[pageerror] {e}"))
        page.goto(LAUNCH)
        page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
        page.get_by_text("hist", exact=True).first.wait_for(timeout=15000)

        # S-H2: an edit keeps the earlier text; it shows in "Previous versions" with a diff.
        original = b"line one\nline two\nline three"
        open_note(page, "hist")
        type_at_end(page, " EDIT")
        wait_for(lambda: read("hist.md") == original + b" EDIT", 10, "edit saved")
        assert len(copies("hist.md")) == 1, copies("hist.md")
        page.get_by_test_id("open-history").click()
        modal = page.get_by_test_id("history-modal")
        modal.wait_for(timeout=5000)
        wait_for(lambda: page.get_by_test_id("history-item").count() == 1, 10, "one earlier version listed")
        diff = page.get_by_test_id("history-diff")
        diff.wait_for(timeout=10000)
        text = diff.inner_text()
        assert "line three EDIT" in text and "line three" in text, text
        page.screenshot(path=os.path.join(WORK, "history-panel.png"))
        print("ok: previous version listed with a diff")

        # "Restore this version" asks first, keeps the current text, then restores.
        page.once("dialog", lambda d: d.accept())
        page.get_by_test_id("history-restore").click()
        wait_for(lambda: read("hist.md") == original, 10, "restored on disk")
        wait_for(lambda: editor_text(page) == original.decode(), 10, "restored in the editor")
        wait_for(lambda: page.get_by_test_id("history-item").count() == 2, 10, "the replaced text is listed too")
        kept = [open(os.path.join(NOTES, ".history", "hist.md", c), "rb").read() for c in copies("hist.md")]
        assert original + b" EDIT" in kept, kept
        page.keyboard.press("Escape")
        wait_for(lambda: page.get_by_test_id("history-modal").count() == 0, 5, "panel closed")
        time.sleep(2)
        assert read("hist.md") == original, "restored text stays (no stale autosave)"
        print("ok: restore")

        # S-L10: delete -> Trash view -> restore to the original path.
        delete_in_sidebar(page, "gone")
        wait_for(lambda: not os.path.exists(note("gone.md")), 10, "deleted")
        page.get_by_test_id("open-trash").click()
        page.get_by_test_id("trash-modal").wait_for(timeout=5000)
        item = page.get_by_test_id("trash-item").filter(has_text="gone.md")
        item.wait_for(timeout=10000)
        page.screenshot(path=os.path.join(WORK, "trash.png"))
        item.get_by_test_id("trash-restore").click()
        wait_for(lambda: os.path.exists(note("gone.md")) and read("gone.md") == b"bring me back", 10, "restored")
        wait_for(lambda: page.get_by_test_id("trash-modal").count() == 0, 5, "trash closed after restoring a note")
        wait_for(lambda: editor_text(page) == "bring me back", 10, "restored note opened")
        print("ok: trash restore to the original path")

        # The original path is taken: restored under "(복원됨)", nothing replaced.
        delete_in_sidebar(page, "gone")
        wait_for(lambda: not os.path.exists(note("gone.md")), 10, "deleted again")
        write("gone.md", "a new note took the name")
        page.get_by_test_id("open-trash").click()
        page.get_by_test_id("trash-item").filter(has_text="gone.md").get_by_test_id("trash-restore").click()
        wait_for(lambda: os.path.exists(note("gone (복원됨).md")), 10, "restored under a free name")
        assert read("gone (복원됨).md") == b"bring me back"
        assert read("gone.md") == b"a new note took the name"
        print("ok: trash restore to a free name")

        # "Empty trash" asks first.
        delete_in_sidebar(page, "other")
        wait_for(lambda: trash_entries(), 10, "something in the trash")
        page.get_by_test_id("open-trash").click()
        page.get_by_test_id("trash-item").first.wait_for(timeout=10000)
        page.once("dialog", lambda d: d.dismiss())
        page.get_by_test_id("trash-empty").click()
        time.sleep(0.5)
        assert trash_entries(), "emptied although the user cancelled"
        assert os.path.isdir(os.path.join(NOTES, ".history", "other.md")), "the delete kept a copy"
        page.once("dialog", lambda d: d.accept())
        page.get_by_test_id("trash-empty").click()
        wait_for(lambda: not trash_entries(), 10, "trash emptied")
        # Its earlier versions go with it (no note lives at that path).
        wait_for(lambda: not os.path.exists(os.path.join(NOTES, ".history", "other.md")), 10,
                 "history of a deleted-for-good note removed")
        assert copies("hist.md"), "history of a live note stays"
        wait_for(lambda: page.get_by_text("휴지통이 비어 있어요.").count() == 1, 5, "empty list shown")
        print("ok: empty trash")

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

"""Note safety browser check (runs inside the Playwright container, see run.sh).

The app server only answers to Host 127.0.0.1/localhost, so the page is opened at
http://127.0.0.1:<port>; a small TCP forwarder in this container passes the bytes to the Mac.

Env: MTL_PORT, MTL_LAUNCH_URL, NOTES_DIR (seeded by run.sh), WORK
"""
import asyncio
import glob
import json
import os
import re
import sys
import threading
import time

from playwright.sync_api import sync_playwright

PORT = int(os.environ["MTL_PORT"])
LAUNCH = os.environ["MTL_LAUNCH_URL"]
NOTES = os.environ["NOTES_DIR"]
WORK = os.environ["WORK"]
ORIGIN = f"http://127.0.0.1:{PORT}"
MODIFIED = "● 수정됨"


def start_forwarder(port: int, target_host: str) -> None:
    async def pipe(r, w):
        try:
            while data := await r.read(65536):
                w.write(data)
                await w.drain()
        except Exception:
            pass
        finally:
            w.close()

    async def handle(cr, cw):
        try:
            tr, tw = await asyncio.open_connection(target_host, port)
        except Exception:
            cw.close()
            return
        await asyncio.gather(pipe(cr, tw), pipe(tr, cw))

    async def main():
        srv = await asyncio.start_server(handle, "127.0.0.1", port)
        async with srv:
            await srv.serve_forever()

    threading.Thread(target=lambda: asyncio.run(main()), daemon=True).start()
    time.sleep(0.5)


def wait_for(cond, timeout, what):
    end = time.time() + timeout
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(0.25)
    raise AssertionError(f"timed out waiting for: {what}")


def note(name):
    return os.path.join(NOTES, name)


def read(name):
    with open(note(name), "rb") as f:
        return f.read()


def write(name, text):
    with open(note(name), "w", encoding="utf-8", newline="") as f:
        f.write(text)


def history(rel):
    return sorted(glob.glob(os.path.join(NOTES, ".history", rel, "*.md")))


def editor_text(page):
    return page.evaluate(
        "() => Array.from(document.querySelectorAll('.cm-content .cm-line')).map(l => l.textContent).join('\\n')"
    )


def open_note(page, name):
    page.get_by_text(name, exact=True).first.click()
    wait_for(lambda: page.locator("h1", has_text=re.compile(f"^{re.escape(name)}$")).count() > 0, 10, f"open {name}")
    page.locator(".cm-content").wait_for(timeout=15000)
    time.sleep(0.3)


def type_at_end(page, text):
    page.locator(".cm-content").click()
    page.keyboard.press("Control+End")
    page.keyboard.type(text)


def conflict_dialog(page):
    dlg = page.get_by_role("dialog")
    dlg.wait_for(timeout=10000)
    return dlg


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
        page.get_by_text("eol-crlf", exact=True).first.wait_for(timeout=15000)

        # S-H1: opening a CRLF / BOM note changes nothing, not even the file time.
        for name, raw in (("eol-crlf", b"Windows note\r\nline two\r\nline three"),
                          ("eol-bom", b"\xef\xbb\xbfBOM note\r\nsecond")):
            before = os.stat(note(f"{name}.md")).st_mtime_ns
            open_note(page, name)
            time.sleep(3)
            assert page.get_by_text(MODIFIED).count() == 0, f"{name}: marked modified without typing"
            assert read(f"{name}.md") == raw, f"{name}: bytes changed: {read(f'{name}.md')!r}"
            assert os.stat(note(f"{name}.md")).st_mtime_ns == before, f"{name}: file time changed"
            assert editor_text(page).count("\n") == raw.count(b"\n"), f"{name}: extra line {editor_text(page)!r}"
            print(f"ok: {name} opened, untouched")
        # ... and typing in it saves with its own line breaks and BOM.
        type_at_end(page, "!")
        wait_for(lambda: read("eol-bom.md") == b"\xef\xbb\xbfBOM note\r\nsecond!", 10, "BOM note saved as CRLF+BOM")
        print("ok: edit keeps CRLF and BOM")

        # S-M1 "Keep both": my text goes to a new note, the other version stays.
        open_note(page, "conflict-keep")
        write("conflict-keep.md", "changed outside")
        type_at_end(page, " + mine")
        dlg = conflict_dialog(page)
        dlg.get_by_role("button", name="둘 다 남기기").click()
        copy = "conflict-keep (내 사본).md"
        # The new note is claimed empty first, then written: wait for its text.
        wait_for(lambda: os.path.exists(note(copy)) and read(copy) == b"original keep + mine", 10, "copy written")
        assert read("conflict-keep.md") == b"changed outside"
        wait_for(lambda: editor_text(page) == "changed outside", 10, "original reloaded")
        print("ok: keep both")

        # S-M1 "Reload": the unsaved typing is kept in .history first.
        open_note(page, "conflict-reload")
        write("conflict-reload.md", "outside reload")
        type_at_end(page, " + typed")
        # A slow disk: the copy takes 1.5 s. Typing meanwhile must not slip past the copy.
        page.evaluate("""() => {
          const real = window.fetch;
          window.fetch = async (input, init) => {
            if (String(input).includes('/api/history/snapshot')) await new Promise((r) => setTimeout(r, 1500));
            return real(input, init);
          };
        }""")
        conflict_dialog(page).get_by_role("button", name="다시 불러오기").click()
        time.sleep(0.3)
        page.keyboard.type("LATE")
        # The editor takes no typing while the copy is written (nothing typed can be lost).
        assert editor_text(page) == "original reload + typed", editor_text(page)
        wait_for(lambda: editor_text(page) == "outside reload", 10, "reloaded")
        copies = history("conflict-reload.md")
        assert copies and open(copies[-1], "rb").read() == b"original reload + typed", copies
        assert all(b"LATE" not in open(c, "rb").read() for c in copies)
        print("ok: reload keeps the dropped text in .history")

        # S-M1 "Overwrite": the replaced disk version is kept in .history.
        open_note(page, "conflict-over")
        write("conflict-over.md", "outside over")
        type_at_end(page, " + mine")
        conflict_dialog(page).get_by_role("button", name="내 내용으로 덮어쓰기").click()
        wait_for(lambda: read("conflict-over.md") == b"original overwrite + mine", 10, "overwritten")
        copies = history("conflict-over.md")
        assert copies and open(copies[-1], "rb").read() == b"outside over", copies
        print("ok: overwrite keeps the replaced text in .history")

        # S-M1 focus re-check: a clean note reloads quietly; an edited one asks now.
        open_note(page, "focus")
        write("focus.md", "focus v2 from sync")
        page.evaluate("() => window.dispatchEvent(new Event('focus'))")
        wait_for(lambda: editor_text(page) == "focus v2 from sync", 10, "quiet reload on focus")
        assert page.get_by_text(MODIFIED).count() == 0
        time.sleep(1.2)  # the re-check runs at most once a second
        type_at_end(page, "X")
        write("focus.md", "focus v3")
        page.evaluate("() => window.dispatchEvent(new Event('focus'))")
        # Sooner than the 1.2 s autosave: the dialog comes from the focus re-check.
        dlg = page.get_by_role("dialog")
        dlg.wait_for(timeout=900)
        assert read("focus.md") == b"focus v3"
        dlg.get_by_role("button", name="다시 불러오기").click()
        wait_for(lambda: editor_text(page) == "focus v3", 10, "reloaded after the focus conflict")
        print("ok: focus re-check")

        # S-L8: a read-only note opens read-only, says so, and is never written.
        open_note(page, "readonly")
        page.get_by_test_id("read-only-notice").wait_for(timeout=5000)
        page.screenshot(path=os.path.join(WORK, "read-only.png"))
        before = os.stat(note("readonly.md")).st_mtime_ns
        type_at_end(page, "should not appear")
        time.sleep(2)
        assert editor_text(page) == "locked text", editor_text(page)
        assert read("readonly.md") == b"locked text" and os.stat(note("readonly.md")).st_mtime_ns == before
        print("ok: read-only")

        # S-M3: a configured notes folder that disappears shows a banner, is not re-created,
        # and the library is back after "Check again".
        other = os.path.join(WORK, "app", "usb-notes")
        # The session cookie is not API auth (SEC-L3): send the token the page keeps, like the app does.
        token = page.evaluate("() => sessionStorage.getItem('mtl_session_token')")
        api = page.request
        r = api.put(f"{ORIGIN}/api/settings", data=json.dumps({"notes_dir": other}),
                    headers={"Content-Type": "application/json", "X-StudyMD-Token": token})
        assert r.ok, f"settings: {r.status} {r.text()}"
        with open(os.path.join(other, "on-the-stick.md"), "w") as f:
            f.write("x")
        os.rename(other, other + "-unplugged")
        page.reload()
        page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
        banner = page.get_by_test_id("notes-folder-banner")
        banner.wait_for(timeout=10000)
        assert other in banner.inner_text() and "지워지지 않았습니다" in banner.inner_text(), banner.inner_text()
        assert not os.path.exists(other), "the missing folder was re-created"
        page.screenshot(path=os.path.join(WORK, "banner.png"))
        print("banner:", banner.inner_text().splitlines()[0][:120])

        # "Create an empty folder here" asks first; "Cancel" creates nothing.
        recreate = banner.get_by_role("button", name="이 자리에 빈 폴더 다시 만들기")
        asked = []
        page.once("dialog", lambda d: (asked.append(d.message), d.dismiss()))
        recreate.click()
        wait_for(lambda: asked, 5, "confirmation asked")
        assert "먼저 그 폴더를 고르세요" in asked[0], asked[0]
        time.sleep(0.5)
        assert not os.path.exists(other), "created although the user cancelled"
        # "OK" creates exactly that folder, empty, and the banner goes away.
        page.once("dialog", lambda d: d.accept())
        recreate.click()
        wait_for(lambda: os.path.isdir(other), 10, "empty folder created")
        wait_for(lambda: page.get_by_test_id("notes-folder-banner").count() == 0, 10, "banner gone after create")
        assert os.listdir(other) == [], os.listdir(other)
        print("ok: create an empty folder here (asks first)")

        # The stick comes back: put the real folder in place and check again.
        os.rmdir(other)
        page.reload()
        page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
        banner.wait_for(timeout=10000)
        os.rename(other + "-unplugged", other)
        banner.get_by_role("button", name="다시 확인").click()
        wait_for(lambda: page.get_by_test_id("notes-folder-banner").count() == 0, 10, "banner gone")
        page.get_by_text("on-the-stick", exact=True).first.wait_for(timeout=10000)
        print("ok: missing folder banner")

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

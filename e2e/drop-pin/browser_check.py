"""Drop pin browser check (runs inside the Playwright container, see run.sh).

(a) a note without a marker shows a virtual pin in the editor and the preview, and stays untouched
(b) dragging the preview pin onto the lower half of the first paragraph puts the marker after it
(c) dragging the editor pin to the top line moves the marker there (one marker); undo restores
(d) "맨 끝으로 되돌리기" removes the marker line and the virtual pin is back
(e) a long chat answer scrolled to its middle keeps its 전체 스크랩 row visible; the next answer's
    row takes over when scrolled past

Env: MTL_PORT, MTL_LAUNCH_URL, NOTES_DIR, WORK
"""
import os
import sys
import time

sys.path.insert(0, "/e2e/note-safety")
from browser_check import LAUNCH, WORK, open_note, read, start_forwarder, wait_for  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

PORT = int(os.environ["MTL_PORT"])
MODIFIED = "● 수정됨"
MARK = b"<!-- mtl-drop-spot -->"
ORIGINAL = b"# Pin note\n\nFirst paragraph line.\n\nSecond paragraph.\n\n- list a\n- list b\n\nLast paragraph.\n"
AFTER_FIRST = ORIGINAL.replace(b"First paragraph line.\n", b"First paragraph line.\n" + MARK + b"\n")
AT_TOP = MARK + b"\n" + ORIGINAL
NOT_EDITOR = "not(ancestor::div[contains(concat(' ', @class, ' '), ' cm-editor ')])"
EDITOR_PIN = ".cm-editor .mtl-drop-spot"
PREVIEW_PIN = f"xpath=//div[contains(concat(' ', @class, ' '), ' mtl-drop-spot ') and {NOT_EDITOR}]"
FIRST_P = f"xpath=//p[normalize-space()='First paragraph line.' and {NOT_EDITOR}]"


def shot(page, name):
    path = os.path.join(WORK, name)
    page.screenshot(path=path)
    print(f"screenshot: {path}")


def center(box):
    return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2


def drag(page, face, to_x, to_y, mid_shot=None):
    """A pointer drag of the pin face with real mouse moves (the pin uses pointer events)."""
    x, y = center(face.bounding_box())
    page.mouse.move(x, y)
    page.mouse.down()
    steps = 12
    for i in range(1, steps + 1):
        page.mouse.move(x + (to_x - x) * i / steps, y + (to_y - y) * i / steps)
        page.wait_for_timeout(30)
    page.wait_for_timeout(150)
    ind = page.locator(".mtl-drop-spot-indicator")
    assert ind.count() == 1 and ind.is_visible(), "no drop line while dragging"
    if mid_shot:
        shot(page, mid_shot)
    page.mouse.up()
    page.wait_for_timeout(100)
    assert page.locator(".mtl-drop-spot-indicator").count() == 0, "drop line left behind"


def wobble(page, face, dx=3, dy=10):
    """Press the pin, move it a few pixels (past the drag threshold) and let go near the same place."""
    x, y = center(face.bounding_box())
    page.mouse.move(x, y)
    page.mouse.down()
    for i in range(1, 5):
        page.mouse.move(x + dx * i / 4, y + dy * i / 4)
        page.wait_for_timeout(30)
    page.mouse.up()
    page.wait_for_timeout(200)
    assert page.locator(".mtl-drop-spot-indicator").count() == 0, "drop line left behind"


def pins_virtual(page):
    ed, pv = page.locator(EDITOR_PIN), page.locator(PREVIEW_PIN)
    return (
        ed.count() == 1 and pv.count() == 1
        and "mtl-drop-spot--virtual" in (ed.get_attribute("class") or "")
        and "mtl-drop-spot--virtual" in (pv.get_attribute("class") or "")
        and ed.is_visible() and pv.is_visible()
    )


def untouched(page, seconds, what):
    before = os.stat(os.path.join(os.environ["NOTES_DIR"], "dp.md")).st_mtime_ns
    end = time.time() + seconds
    while time.time() < end:
        assert page.get_by_text(MODIFIED).count() == 0, f"{what}: marked modified"
        time.sleep(0.25)
    assert read("dp.md") == ORIGINAL, f"{what}: bytes changed: {read('dp.md')!r}"
    assert os.stat(os.path.join(os.environ["NOTES_DIR"], "dp.md")).st_mtime_ns == before, f"{what}: file time changed"


def check_pins(page):
    # (a) virtual pins, nothing written (split, then preview only, then split again).
    wait_for(lambda: pins_virtual(page), 15, "virtual pins in the editor and the preview")
    untouched(page, 3, "split view")
    shot(page, "1-split-virtual-pins.png")
    page.get_by_role("button", name="미리보기", exact=True).click()
    wait_for(lambda: page.locator(PREVIEW_PIN).count() == 1 and page.locator(PREVIEW_PIN).is_visible()
             and not page.locator(".cm-editor").first.is_visible(), 10, "preview only")
    untouched(page, 2, "preview view")
    page.get_by_role("button", name="분할", exact=True).click()
    wait_for(lambda: pins_virtual(page), 10, "split again")
    untouched(page, 1, "back to split")
    print("ok: (a) virtual pin in the editor and the preview, file untouched")
    # A small wobble of either virtual pin is a drop on its own place: nothing is written.
    wobble(page, page.locator(EDITOR_PIN).locator(".mtl-drop-spot__face"))
    wobble(page, page.locator(PREVIEW_PIN).locator(".mtl-drop-spot__face"))
    untouched(page, 2, "virtual pin wobble")
    assert pins_virtual(page)
    print("ok: (a) a small wobble of the virtual pins writes nothing")

    # (b) the preview pin onto the lower half of the first paragraph.
    p = page.locator(FIRST_P).bounding_box()
    face = page.locator(PREVIEW_PIN).locator(".mtl-drop-spot__face")
    drag(page, face, p["x"] + 20, p["y"] + p["height"] * 0.75, "2-preview-mid-drag.png")
    wait_for(lambda: read("dp.md") == AFTER_FIRST, 10, f"marker after the first paragraph, got {read('dp.md')!r}")
    wait_for(lambda: page.get_by_text(MODIFIED).count() == 0, 10, "saved")
    wait_for(lambda: page.locator(EDITOR_PIN).count() == 1
             and "virtual" not in (page.locator(EDITOR_PIN).get_attribute("class") or ""), 10, "real pin in the editor")
    assert "virtual" not in (page.locator(PREVIEW_PIN).get_attribute("class") or "")
    print("ok: (b) preview drop wrote the marker after the first paragraph")
    # A small wobble of the real pins leaves the marker where it is.
    wobble(page, page.locator(EDITOR_PIN).locator(".mtl-drop-spot__face"))
    wobble(page, page.locator(PREVIEW_PIN).locator(".mtl-drop-spot__face"), dy=-10)
    page.wait_for_timeout(1500)
    assert read("dp.md") == AFTER_FIRST, f"wobble moved the marker: {read('dp.md')!r}"
    assert page.get_by_text(MODIFIED).count() == 0, "wobble marked the note modified"
    print("ok: (b) a small wobble of the real pins writes nothing")

    # (c) the editor pin to the top line, then undo.
    line1 = page.locator(".cm-content .cm-line").first.bounding_box()
    face = page.locator(EDITOR_PIN).locator(".mtl-drop-spot__face")
    drag(page, face, line1["x"] + 40, line1["y"] + line1["height"] * 0.25, "3-editor-mid-drag.png")
    wait_for(lambda: read("dp.md") == AT_TOP, 10, f"marker at the top, got {read('dp.md')!r}")
    assert read("dp.md").count(MARK) == 1
    wait_for(lambda: page.locator(PREVIEW_PIN).count() == 1, 10, "one preview pin")
    assert page.locator(EDITOR_PIN).count() == 1
    print("ok: (c) editor drop moved the marker to the top, one marker")
    page.evaluate("() => document.querySelector('.cm-content').focus()")
    page.keyboard.press("Control+z")
    wait_for(lambda: read("dp.md") == AFTER_FIRST, 10, f"undo restores the previous text, got {read('dp.md')!r}")
    print("ok: (c) undo after the editor drop restores the previous text")

    # (d) back to the end.
    page.locator(EDITOR_PIN).locator(".mtl-drop-spot__remove").click()
    wait_for(lambda: read("dp.md") == ORIGINAL, 10, f"marker line removed, got {read('dp.md')!r}")
    wait_for(lambda: pins_virtual(page), 10, "virtual pins back")
    assert page.locator(".mtl-drop-spot__remove").count() == 0, "a virtual pin has no remove button"
    print("ok: (d) 맨 끝으로 되돌리기 removed the marker line, the virtual pin is back")


def row_inside(page, index):
    """Is the index-th 전체 스크랩 button fully inside its chat list's visible box?"""
    return page.evaluate(
        """(i) => {
            const btns = Array.from(document.querySelectorAll('button')).filter((b) => b.textContent.trim() === '전체 스크랩');
            const b = btns[i];
            if (!b) return null;
            let list = b.parentElement;
            while (list && !['auto', 'scroll'].includes(getComputedStyle(list).overflowY)) list = list.parentElement;
            const r = b.getBoundingClientRect(), l = list.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            const row = b.parentElement.getBoundingClientRect();
            return { inside: r.top >= l.top && r.bottom <= l.bottom && r.width > 0, onTop: Boolean(hit && b.contains(hit)),
                     gap: l.bottom - row.bottom };
        }""",
        index,
    )


def scroll_answer(page, tag, fraction):
    """Scrolls the chat so the answer `tag` has its top off-screen and `fraction` of it above the list bottom."""
    page.evaluate(
        """([tag, f]) => {
            const p = Array.from(document.querySelectorAll('p')).find((x) => x.textContent.startsWith(tag + ' paragraph 1:'));
            let list = p.parentElement;
            while (list && !['auto', 'scroll'].includes(getComputedStyle(list).overflowY)) list = list.parentElement;
            const answer = p.closest('.prose');
            const a = answer.getBoundingClientRect(), l = list.getBoundingClientRect();
            list.scrollTop += (a.top - l.top) + a.height * f - l.height;
        }""",
        [tag, fraction],
    )
    page.wait_for_timeout(200)


def check_chat(page):
    # (e) seeded through ui-state.json; no AI is called.
    page.get_by_text("ONE paragraph 1:").first.wait_for(timeout=15000)
    page.get_by_text("TWO paragraph 40:").first.wait_for(timeout=15000)
    scroll_answer(page, "ONE", 0.5)
    top_off = page.evaluate("""() => {
        const p = Array.from(document.querySelectorAll('p')).find((x) => x.textContent.startsWith('ONE paragraph 1:'));
        let list = p.parentElement;
        while (list && !['auto', 'scroll'].includes(getComputedStyle(list).overflowY)) list = list.parentElement;
        return p.getBoundingClientRect().bottom < list.getBoundingClientRect().top;
    }""")
    assert top_off, "the first answer's top should be scrolled off"
    r = row_inside(page, 0)
    assert r and r["inside"] and r["onTop"], f"first answer's row not visible mid-answer: {r}"
    # Stuck to the very bottom: no answer text shows under the row.
    assert abs(r["gap"]) <= 1, f"the stuck row leaves a gap under it: {r}"
    shot(page, "4-chat-long-answer-mid.png")
    print("ok: (e) mid-answer the 전체 스크랩 row stays inside the chat panel")
    scroll_answer(page, "TWO", 0.5)
    r0, r1 = row_inside(page, 0), row_inside(page, 1)
    assert r1 and r1["inside"] and r1["onTop"], f"second answer's row not visible: {r1}"
    assert abs(r1["gap"]) <= 1, f"the stuck row leaves a gap under it: {r1}"
    assert not r0["inside"], f"first answer's row should have scrolled away: {r0}"
    shot(page, "5-chat-next-answer-mid.png")
    print("ok: (e) scrolled past, the next answer's row takes over")


def main() -> int:
    start_forwarder(PORT, "host.docker.internal")
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(locale="ko-KR", timezone_id="Asia/Seoul", viewport={"width": 1600, "height": 1000})
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(f"[pageerror] {e}"))
        page.goto(LAUNCH)
        page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
        page.get_by_text("dp", exact=True).first.wait_for(timeout=20000)
        open_note(page, "dp")
        check_pins(page)
        check_chat(page)
        ctx.close()
        browser.close()
    if errors:
        print("\n".join(errors))
        print("FAIL: page errors")
        return 1
    print("ALL OK (drop pin)")
    return 0


if __name__ == "__main__":
    sys.exit(main())

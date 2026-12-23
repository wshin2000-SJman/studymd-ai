"""Voice chat browser check (runs inside the Playwright container, see README.md).

The app server only answers to Host 127.0.0.1/localhost, and the microphone needs a secure
context, so the page must be opened at http://127.0.0.1:<port>. A small TCP forwarder in this
container listens there and passes the bytes to the Mac (host.docker.internal) unchanged.

Env: MTL_PORT, MTL_LAUNCH_URL, FAKE_PORT, AUDIO_WAV, NOTES_DIR, BROWSER (chromium|webkit)
"""
import asyncio
import glob
import json
import os
import sys
import threading
import time

from playwright.sync_api import sync_playwright

PORT = int(os.environ["MTL_PORT"])
LAUNCH = os.environ["MTL_LAUNCH_URL"]
FAKE = int(os.environ.get("FAKE_PORT", "9101"))
WAV = os.environ["AUDIO_WAV"]
NOTES = os.environ["NOTES_DIR"]
BROWSER = os.environ.get("BROWSER", "chromium")
ORIGIN = f"http://127.0.0.1:{PORT}"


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


def note_files():
    return sorted(glob.glob(os.path.join(NOTES, "음성대화", "*.md")))


def wait_for(cond, timeout, what):
    end = time.time() + timeout
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(0.25)
    raise AssertionError(f"timed out waiting for: {what}")


def main() -> int:
    start_forwarder(PORT, "host.docker.internal")
    console, failed, csp = [], [], []
    with sync_playwright() as p:
        if BROWSER == "webkit":
            browser = p.webkit.launch()
        else:
            browser = p.chromium.launch(
                args=[
                    "--use-fake-ui-for-media-stream",
                    "--use-fake-device-for-media-stream",
                    f"--use-file-for-fake-audio-capture={WAV}",
                    "--autoplay-policy=no-user-gesture-required",
                ]
            )
        ctx = browser.new_context(locale="ko-KR", timezone_id="Asia/Seoul")
        try:
            ctx.grant_permissions(["microphone"], origin=ORIGIN)
        except Exception as e:  # webkit may not know the permission
            print("grant_permissions:", e)
        ctx.add_init_script(
            "document.addEventListener('securitypolicyviolation', e =>"
            " console.error('CSP-VIOLATION ' + e.violatedDirective + ' ' + e.blockedURI));"
        )
        page = ctx.new_page()
        page.on("console", lambda m: console.append(f"[{m.type}] {m.text}"))
        page.on("pageerror", lambda e: console.append(f"[pageerror] {e}"))
        page.on("requestfailed", lambda r: failed.append(f"FAILED {r.url} {r.failure}"))
        page.on("response", lambda r: failed.append(f"{r.status} {r.url}") if r.status >= 400 else None)

        page.goto(LAUNCH)
        page.wait_for_load_state("networkidle")

        # App settings through the API (the page's cookie): fake chat provider, local voice engine.
        api = page.request
        r = api.put(
            f"{ORIGIN}/api/settings",
            data=json.dumps(
                {
                    "provider": "custom",
                    "model": "fake-model",
                    "provider_bases": {"custom": f"http://127.0.0.1:{FAKE}/v1"},
                    "voice": {
                        "engine": "local",
                        "voice": "",
                        "speed": 1.0,
                        "local_base": f"http://127.0.0.1:{FAKE}",
                        "stt_model": "",
                        "tts_model": "",
                        "barge_in": True,
                    },
                }
            ),
            headers={"Content-Type": "application/json"},
        )
        assert r.ok, f"settings: {r.status} {r.text()}"
        r = api.post(
            f"{ORIGIN}/api/plugins/install",
            data=json.dumps({"id": "mtl-voice-chat"}),
            headers={"Content-Type": "application/json"},
        )
        assert r.ok, f"install: {r.status} {r.text()}"
        page.reload()
        page.wait_for_load_state("networkidle")

        mic = page.locator("button[data-plugin=mtl-voice-chat]")
        mic.wait_for(timeout=15000)
        print("header button:", mic.inner_text())
        mic.click()
        state = page.locator("div[data-plugin=mtl-voice-chat] [data-role=state]")
        panel_state = lambda: state.get_attribute("data-state")  # noqa: E731

        try:
            wait_for(lambda: panel_state() == "listening", 60, "listening")
        except AssertionError:
            print("panel:", page.locator("div[data-plugin=mtl-voice-chat]").inner_text())
            raise
        print("listening")
        page.screenshot(path=os.path.join(NOTES, f"..{os.sep}{BROWSER}-listening.png"))

        first = wait_for(
            lambda: [f for f in note_files() if "**AI**:" in open(f, encoding="utf8").read()],
            90,
            "note with one turn",
        )[0]
        print("note:", os.path.basename(first))
        wait_for(lambda: panel_state() == "listening", 30, "listening after the answer")
        page.screenshot(path=os.path.join(NOTES, f"..{os.sep}{BROWSER}-after-turn.png"))
        text = open(first, encoding="utf8").read()
        print("--- note after first turn ---\n" + text)
        assert text.count("**나**:") == 1 and text.count("**AI**:") == 1, "exactly one turn"

        page.locator("div[data-plugin=mtl-voice-chat] [data-role=end]").click()
        wait_for(lambda: panel_state() == "ended", 120, "ended")
        page.locator("div[data-plugin=mtl-voice-chat] [data-role=open-note]").wait_for(timeout=5000)
        text = open(first, encoding="utf8").read()
        print("--- note after End ---\n" + text)
        assert "## 요약 정리" in text and "### 핵심 아이디어" in text, "summary section"
        page.screenshot(path=os.path.join(NOTES, f"..{os.sep}{BROWSER}-ended.png"))
        # Settings panel: loads the saved block, saves it back whole.
        page.locator("div[data-plugin=mtl-voice-chat] button[aria-label='음성 설정']").click()
        page.locator("div[data-plugin=mtl-voice-chat] select").wait_for(timeout=5000)
        engine = page.locator("div[data-plugin=mtl-voice-chat] select").input_value()
        assert engine == "local", engine
        page.screenshot(path=os.path.join(NOTES, f"..{os.sep}{BROWSER}-settings.png"))
        page.locator("div[data-plugin=mtl-voice-chat]").get_by_role("button", name="저장", exact=True).click()
        page.get_by_text("음성 설정을 저장했습니다.").wait_for(timeout=5000)
        v = api.get(f"{ORIGIN}/api/settings").json()["voice"]
        assert v["engine"] == "local" and v["local_base"] == f"http://127.0.0.1:{FAKE}" and v["barge_in"] is True, v
        cfg = api.get(f"{ORIGIN}/api/plugins/mtl-voice-chat/config").json()
        print("plugin config:", cfg)

        page.locator("div[data-plugin=mtl-voice-chat] [data-role=open-note]").click()
        name = os.path.basename(first)[:-3]
        page.get_by_text(name).first.wait_for(timeout=10000)
        print("opened note:", name)

        # A chat ended before anyone spoke makes no note.
        page.locator("button[data-plugin=mtl-voice-chat]").click()  # starts a new chat; end it at once
        page.locator("div[data-plugin=mtl-voice-chat] [data-role=end]").click()
        wait_for(lambda: panel_state() == "ended", 30, "second chat ended")
        assert len(note_files()) == 1, "a chat with no speech makes no note"

        browser.close()

        if BROWSER == "chromium":
            # Microphone permission refused: a clear message in the panel, and no note.
            # Headless Chromium cannot show the permission prompt (it fails with NotSupportedError),
            # so the refusal a real browser gives (NotAllowedError) is simulated in the page.
            b2 = p.chromium.launch(args=["--use-fake-device-for-media-stream"])
            c2 = b2.new_context(locale="ko-KR", timezone_id="Asia/Seoul")
            c2.add_init_script(
                "navigator.mediaDevices.getUserMedia = () =>"
                " Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));"
            )
            pg = c2.new_page()
            pg.on("console", lambda m: console.append(f"[refused-mic {m.type}] {m.text}"))
            pg.goto(LAUNCH)
            pg.wait_for_load_state("networkidle")
            pg.locator("button[data-plugin=mtl-voice-chat]").click()
            st = pg.locator("div[data-plugin=mtl-voice-chat] [data-role=state]")
            wait_for(lambda: st.get_attribute("data-state") == "ended", 60, "ended after refused mic")
            msg = pg.locator("div[data-plugin=mtl-voice-chat]").inner_text()
            print("--- panel with mic refused ---\n" + msg)
            assert "마이크를 쓸 수 있게 허용해 주세요" in msg, (msg, console[-6:])
            assert len(note_files()) == 1, "no note when the mic is refused"
            b2.close()

    print("--- console ---")
    for c in console:
        print(c)
    print("--- failed requests ---")
    for f in failed:
        print(f)
    bad = [c for c in console if "CSP-VIOLATION" in c or "Content Security Policy" in c or "Refused to" in c]
    assert not bad, f"CSP problems: {bad}"
    assert not [f for f in failed if "/api/plugins/files/" in f], "plugin asset request failed"
    print("BROWSER CHECK PASSED:", BROWSER)
    return 0


if __name__ == "__main__":
    sys.exit(main())

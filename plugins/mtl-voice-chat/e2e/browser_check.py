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


# The session token (the cookie alone is not API auth since SEC-L3); set once the page is open.
AUTH = {}


def put_settings(api, body):
    r = api.put(f"{ORIGIN}/api/settings", data=json.dumps(body), headers={"Content-Type": "application/json", **AUTH})
    assert r.ok, f"settings: {r.status} {r.text()}"


CLEANUP_JS = """
async () => {
  const mod = await import('/api/plugins/files/mtl-voice-chat/web/index.js');
  const slots = { topBar: document.createElement('div'), overlay: document.createElement('div'),
                  header: document.createElement('div') };
  for (const s of Object.values(slots)) { s.dataset.cleanupTest = '1'; document.body.appendChild(s); }
  const never = () => new Promise(() => {});
  const host = {
    appVersion: 'test', lang: () => 'ko', onLangChange: () => () => {}, slots,
    openNote: async () => {}, refreshNotes: async () => {}, notify: () => {},
    currentNote: () => null, includeNoteInChat: () => false,
    config: { get: async () => ({ folder: 'cleanup-test' }), set: async () => {} },
    api: {
      getVoiceSettings: async () => ({ voice: { engine: 'local', voice: '', speed: 1,
        local_base: 'http://127.0.0.1:1', stt_model: '', tts_model: '', barge_in: true },
        hasLocalKey: false, hasKey: {} }),
      setVoiceSettings: async () => {}, transcribe: never, speak: never, streamChat: never,
      createNote: never, saveNote: never,
    },
  };
  window.__cleanupSlots = slots;
  window.__cleanupStreamsBefore = window.__mtlStreams.length;
  window.__cleanup = mod.activate(host);
  slots.header.querySelector('button').click();
}
"""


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

        # Every microphone stream the page opens, to check later that it was closed.
        ctx.add_init_script(
            "window.__mtlStreams = [];"
            "const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);"
            "navigator.mediaDevices.getUserMedia = async (c) => { const s = await gum(c);"
            " window.__mtlStreams.push(s); return s; };"
        )
        page.goto(LAUNCH)
        page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
        # "load" doesn't wait for boot()'s token exchange.
        page.wait_for_function("() => sessionStorage.getItem('mtl_session_token')", timeout=30_000)

        # App settings through the API (with the page's session token): fake chat provider. The
        # voice block stays at its default (OpenAI, no key) for the first-use check below.
        AUTH["X-StudyMD-Token"] = page.evaluate("() => sessionStorage.getItem('mtl_session_token')")
        api = page.request
        put_settings(api, {
            "provider": "custom",
            "model": "fake-model",
            "provider_bases": {"custom": f"http://127.0.0.1:{FAKE}/v1"},
        })
        r = api.post(
            f"{ORIGIN}/api/plugins/install",
            data=json.dumps({"id": "mtl-voice-chat"}),
            headers={"Content-Type": "application/json", **AUTH},
        )
        assert r.ok, f"install: {r.status} {r.text()}"
        page.reload()
        page.wait_for_load_state("load")  # never "networkidle": /api/presence stays open

        panel = page.locator("div[data-plugin=mtl-voice-chat]")
        mic = page.locator("button[data-plugin=mtl-voice-chat]")
        mic.wait_for(timeout=15000)
        print("header button:", mic.inner_text())

        # First use, engine not ready (OpenAI without key): settings open, the mic stays off,
        # and "starting" is never shown.
        page.evaluate(
            """() => {
              window.__firstUseStates = [];
              const p = document.querySelector('div[data-plugin=mtl-voice-chat]');
              new MutationObserver(() => {
                const s = p.querySelector('[data-role=state]');
                if (s) window.__firstUseStates.push(s.dataset.state);
              }).observe(p, { childList: true, subtree: true });
            }"""
        )
        mic.click()
        warn = panel.locator("[data-role=engine-problem]")
        warn.wait_for(timeout=10000)
        print("first use:", warn.inner_text())
        assert "OpenAI" in warn.inner_text()
        assert page.evaluate("window.__mtlStreams.length") == 0, "mic opened although the engine is not ready"
        first_states = page.evaluate("window.__firstUseStates")
        assert first_states == [], f"chat states shown on first use: {first_states}"
        page.screenshot(path=os.path.join(NOTES, f"..{os.sep}{BROWSER}-first-use.png"))
        panel.get_by_role("button", name="취소", exact=True).click()
        wait_for(lambda: not panel.is_visible(), 5, "panel hidden after cancel")

        put_settings(api, {"voice": {
            "engine": "local",
            "voice": "",
            "speed": 1.0,
            "local_base": f"http://127.0.0.1:{FAKE}",
            "stt_model": "",
            "tts_model": "",
            "barge_in": True,
        }})

        mic.click()
        state = panel.locator("[data-role=state]")
        panel_state = lambda: state.get_attribute("data-state")  # noqa: E731

        try:
            wait_for(lambda: panel_state() == "listening", 60, "listening")
        except AssertionError:
            print("panel:", panel.inner_text())
            raise
        print("listening")
        page.screenshot(path=os.path.join(NOTES, f"..{os.sep}{BROWSER}-listening.png"))

        # ✕ with the settings open also closes the settings: 🎙 shows the chat again.
        panel.locator("button[aria-label='음성 설정']").click()
        panel.get_by_label("목소리").wait_for(timeout=5000)
        panel.locator("button[aria-label='닫기']").click()
        wait_for(lambda: not panel.is_visible(), 5, "panel hidden after close")
        mic.click()
        wait_for(lambda: panel.is_visible(), 5, "panel shown again")
        assert not panel.get_by_label("목소리").is_visible(), "settings still open after close"
        print("close resets the settings view")

        # Language switch during the chat: button and panel follow at once.
        page.get_by_label("언어: 한국어 (영어로 바꾸기)").click()
        wait_for(lambda: "Voice chat" in mic.inner_text(), 5, "English header button")
        assert "Voice chat" in panel.inner_text() and panel.locator("[data-role=end]").inner_text() == "End"
        print("english:", mic.inner_text(), "/", panel.locator("[data-role=end]").inner_text())
        page.get_by_label("Language: English (switch to Korean)").click()
        wait_for(lambda: "음성 대화" in mic.inner_text(), 5, "Korean header button")

        # Typing in the settings survives the chat's state changes (the form is not redrawn).
        panel.locator("button[aria-label='음성 설정']").click()
        voice_input = panel.get_by_label("목소리")
        voice_input.wait_for(timeout=5000)
        voice_input.click()
        voice_input.type("focus-test")
        page.evaluate(
            """() => {
              window.__states = [];
              const p = document.querySelector('div[data-plugin=mtl-voice-chat]');
              new MutationObserver(() => {
                const s = p.querySelector('[data-role=state]');
                if (s) window.__states.push(s.dataset.state);
              }).observe(p, { childList: true, subtree: true });
            }"""
        )

        first = wait_for(
            lambda: [f for f in note_files() if "**AI**:" in open(f, encoding="utf8").read()],
            90,
            "note with one turn",
        )[0]
        print("note:", os.path.basename(first))
        wait_for(lambda: panel_state() == "listening", 30, "listening after the answer")
        seen = page.evaluate("window.__states")
        print("states while typing:", sorted(set(seen)))
        assert {"transcribing", "thinking", "speaking"} <= set(seen), seen
        focus = page.evaluate(
            "() => { const a = document.activeElement; return [a && a.tagName, a && a.value]; }"
        )
        assert focus == ["INPUT", "focus-test"], f"settings input lost focus/value: {focus}"
        print("settings input kept focus and value")
        panel.get_by_role("button", name="취소", exact=True).click()
        page.screenshot(path=os.path.join(NOTES, f"..{os.sep}{BROWSER}-after-turn.png"))
        text = open(first, encoding="utf8").read()
        print("--- note after first turn ---\n" + text)
        assert text.count("**나**:") == 1 and text.count("**AI**:") == 1, "exactly one turn"

        page.locator("div[data-plugin=mtl-voice-chat] [data-role=end]").click()
        wait_for(lambda: panel_state() == "ended", 120, "ended")
        page.locator("div[data-plugin=mtl-voice-chat] [data-role=open-note]").wait_for(timeout=5000)
        text = open(first, encoding="utf8").read()
        print("--- note after End ---\n" + text)
        assert "## 요약 정리" in text and "### 핵심 아이디어" in text and "### 할 일" in text, "summary section"
        page.screenshot(path=os.path.join(NOTES, f"..{os.sep}{BROWSER}-ended.png"))
        # Settings panel: loads the saved block, saves it back whole.
        page.locator("div[data-plugin=mtl-voice-chat] button[aria-label='음성 설정']").click()
        page.locator("div[data-plugin=mtl-voice-chat] select").wait_for(timeout=5000)
        engine = page.locator("div[data-plugin=mtl-voice-chat] select").input_value()
        assert engine == "local", engine
        page.screenshot(path=os.path.join(NOTES, f"..{os.sep}{BROWSER}-settings.png"))
        page.locator("div[data-plugin=mtl-voice-chat]").get_by_role("button", name="저장", exact=True).click()
        page.get_by_text("음성 설정을 저장했습니다.").wait_for(timeout=5000)
        v = api.get(f"{ORIGIN}/api/settings", headers=AUTH).json()["voice"]
        assert v["engine"] == "local" and v["local_base"] == f"http://127.0.0.1:{FAKE}" and v["barge_in"] is True, v
        cfg = api.get(f"{ORIGIN}/api/plugins/mtl-voice-chat/config", headers=AUTH).json()
        print("plugin config:", cfg)

        page.locator("div[data-plugin=mtl-voice-chat] [data-role=open-note]").click()
        name = os.path.basename(first)[:-3]
        page.get_by_text(name).first.wait_for(timeout=10000)
        print("opened note:", name)

        # The plugin's cleanup during a chat: mic off, elements gone. The app has no unload
        # (turning a plugin off needs a reload), so a second instance is activated here on its
        # own slots with a stub host, and its cleanup is called.
        page.evaluate(CLEANUP_JS)
        wait_for(
            lambda: page.evaluate(
                "() => window.__mtlStreams.length > window.__cleanupStreamsBefore &&"
                " document.querySelector('[data-cleanup-test] [data-role=state]')?.dataset.state === 'listening'"
            ),
            30,
            "cleanup-test chat listening",
        )
        page.evaluate("window.__cleanup()")
        wait_for(
            lambda: page.evaluate(
                "() => window.__mtlStreams.slice(window.__cleanupStreamsBefore)"
                ".every(s => s.getTracks().every(t => t.readyState === 'ended'))"
            ),
            10,
            "mic track ended after cleanup",
        )
        left = page.evaluate("Object.values(window.__cleanupSlots).map(s => s.children.length)")
        assert left == [0, 0, 0], f"elements left after cleanup: {left}"
        print("cleanup: mic track ended, elements removed")

        # A chat ended before anyone spoke makes no note.
        page.locator("button[data-plugin=mtl-voice-chat]").click()  # starts a new chat; end it at once
        page.locator("div[data-plugin=mtl-voice-chat] [data-role=end]").click()
        wait_for(lambda: panel_state() == "ended", 30, "second chat ended")
        assert len(note_files()) == 1, "a chat with no speech makes no note"

        # A launch link works only once (SEC-L1): the second browser below reuses this
        # window's file cookie and its token (sessionStorage, like a reopened tab) instead.
        saved_session = ctx.storage_state()
        browser.close()

        if BROWSER == "chromium":
            # Microphone permission refused: a clear message in the panel, and no note.
            # Headless Chromium cannot show the permission prompt (it fails with NotSupportedError),
            # so the refusal a real browser gives (NotAllowedError) is simulated in the page.
            b2 = p.chromium.launch(args=["--use-fake-device-for-media-stream"])
            c2 = b2.new_context(locale="ko-KR", timezone_id="Asia/Seoul", storage_state=saved_session)
            c2.add_init_script("sessionStorage.setItem('mtl_session_token', %s);" % json.dumps(AUTH["X-StudyMD-Token"]))
            c2.add_init_script(
                "navigator.mediaDevices.getUserMedia = () =>"
                " Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));"
            )
            pg = c2.new_page()
            pg.on("console", lambda m: console.append(f"[refused-mic {m.type}] {m.text}"))
            pg.goto(f"{ORIGIN}/")
            pg.wait_for_load_state("load")  # never "networkidle": /api/presence stays open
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

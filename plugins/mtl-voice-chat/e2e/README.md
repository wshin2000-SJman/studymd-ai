# Voice chat browser check

Drives the real plugin in a real browser: microphone → voice detection → speech-to-text →
answer → speech, then End → summary. Nothing leaves the Mac: the AI and the voice engine are fakes.

```bash
plugins/mtl-voice-chat/e2e/run.sh            # Chromium
```

What `run.sh` does:

1. Builds the plugin in Docker (`node:22-alpine`, `node_modules` from the volume `studymd-voice-nm`),
   packs it with `scripts/plugins/pack-plugin.mjs` and writes a local index with
   `scripts/plugins/update-index.mjs`. The test index leaves `min_app_version` empty, because the
   app under test may still be an older version than the manifest asks for.
2. Builds the debug server (`cargo build`) and copies it to a fresh folder
   `e2e/.work/run-<time>/app/`, so its `data/` and `notes/` are separate from everything else.
   (Not under `/tmp`: the app refuses system folders as the notes folder.)
3. Records a question with `say` (Korean voice Yuna), converts it to a 48 kHz WAV and adds
   6 s of silence before and 40 s after (the fake microphone plays the file in a loop).
4. Starts `fake_servers.py` on `127.0.0.1:9101` (index and package, an OpenAI-compatible chat
   stream, `/v1/audio/transcriptions` with a fixed text and `/v1/audio/speech` with a short silent
   MP3) and the app with `MTL_PLUGIN_INDEX_URL` (read by debug builds only).
5. Runs `browser_check.py` in the Playwright image `sj-monolith-test:py312-node`.

Networking: the app listens on the Mac's `127.0.0.1` and accepts only `Host: 127.0.0.1/localhost`,
and the microphone needs a secure context. So `browser_check.py` starts a TCP forwarder inside the
container on `127.0.0.1:<port>` that passes bytes unchanged to `host.docker.internal:<port>`; the
browser opens `http://127.0.0.1:<port>` as usual. No server check is loosened.

`browser_check.py` checks:

- the app settings (fake chat provider `custom`) and the plugin install, through the app's API;
- first use with the engine not ready (OpenAI, no key): 🎙 opens the settings with the warning and
  the microphone is never opened and no chat state ("starting") is shown;
- with voice engine `local`: 🎙 → `listening`; ✕ with the settings open also closes the settings
  (🎙 shows the chat again); switching the app language changes the button and
  panel text at once;
- typing in the open settings form keeps focus and text while the chat goes through
  transcribing / thinking / speaking;
- a note `음성대화/<date>_<time>_음성대화.md` with exactly one `**나**` / `**AI**` turn;
- `끝내기` → `## 요약 정리` with `### 핵심 아이디어` and `### 할 일`; `노트 열기` opens the note;
- ⚙ shows the saved engine and saves the whole voice block back; the folder is in the plugin config;
- the plugin cleanup during a chat (a second instance on its own slots with a stub host; the app
  has no unload): the mic track ends and its elements are removed;
- a chat ended before anyone spoke makes no note;
- refused microphone (simulated `NotAllowedError`; headless Chromium cannot show the prompt)
  → the "allow the microphone" message and no note;
- no CSP violation in the console and no failed request for the plugin's files.

Screenshots are written next to the app (`e2e/.work/run-<time>/app/*.png`).
`e2e/.work/` is not committed; delete old runs by hand.

WebKit: `run.sh webkit` needs Playwright's WebKit, which the image does not have (installing it is a
download that needs approval), and WebKit has no "audio file as microphone" switch. Safari is
checked by hand (see `docs/manual-checks.md`).

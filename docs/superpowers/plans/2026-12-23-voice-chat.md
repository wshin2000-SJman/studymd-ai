# 음성 대화 플러그인 (mtl-voice-chat) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hands-free voice Q&A (speak → STT → chat AI → TTS, with barge-in) as the downloadable web plugin `mtl-voice-chat`, saving each conversation as a note with a closing summary.

**Architecture:** The app server relays STT/TTS to OpenAI, Gemini or a user-set OpenAI-compatible server, reading the engine only from `settings.json` (`voice` block); keys never leave the server. The chat endpoint gains `style: "voice"` (short spoken answers, no web search). The plugin (plain DOM + TypeScript, built with Vite) runs Silero VAD in the page, drives a testable state machine, and saves notes through a new `host.api` the app hands it.

**Tech Stack:** Rust (axum 0.7, reqwest 0.12 — no new crates), React app host (`frontend/src/plugins/host.ts`), plugin: TypeScript, Vite, `@ricky0123/vad-web` + `onnxruntime-web` (pending the install security gate, Task 6).

**Spec:** `docs/superpowers/specs/2026-12-23-voice-chat-design.md`

## Global Constraints

- No new Rust crates. multipart body, base64 and WAV header are hand-written in `rust-server/src/audio.rs`.
- API keys stay on the server. `/api/settings` shows only masked keys, as today. The plugin never sees a key and never chooses where audio is sent.
- Every new user-facing string has Korean and English: app UI in `frontend/src/i18n/ko.ts`/`en.ts`, server text with `crate::tr!`/`i18n::tr`, plugin text in its own `src/i18n.ts`. Never compare or rewrite Korean strings (CLAUDE.md).
- Note writes go through the existing `POST /api/notes` and `PUT /api/notes/<path>` with `base_mtime`. The plugin never uses `force: true`.
- No timestamps on turns. The title line keeps date and time: `# 2026-12-23 14:05 음성 대화` / `# 2026-12-23 14:05 Voice chat`.
- File name: `YYYY-MM-DD_HHmm_음성대화.md` / `YYYY-MM-DD_HHmm_VoiceChat.md`. On a clash add `_2`, `_3` and so on. The folder is `음성대화` or `VoiceLogs`, fixed by the UI language at first use and stored in the plugin config.
- Turn labels: `**나**:` / `**Me**:` and `**AI**:`. A cut-off answer ends with ` (중간에 끊음)` / ` (cut off)`.
- Summary block: `## 요약 정리` / `## Summary`, with `### 핵심 아이디어` / `### Key ideas` and `### 할 일` / `### To-dos` (`없음` / `None` when empty). On failure: `요약을 만들지 못했습니다.` / `Couldn't make the summary.`
- End commands, matched when the whole utterance is only the command: `대화 끝`, `대화끝`, `대화 종료`, `대화종료`, `end chat`, `stop chat`.
- Context sent with each question: the last 10 turns of this voice chat.
- Size caps: transcribe body ≤ 4 MB (`audio/wav`), speak text ≤ 1000 chars, TTS chunk ≤ 300 chars.
- CSP changes only: `script-src 'self' 'wasm-unsafe-eval'` and a new `media-src 'self' blob:`. Run ONNX single-threaded (`numThreads = 1`) so that `worker-src` stays as it is.
- `/api/audio/*` answer 404 unless the plugin `mtl-voice-chat` is installed and enabled.
- Browsers: Chrome, Edge, Brave and macOS Safari must work. Anywhere else, if the VAD fails to start, show `이 브라우저에서는 음성 대화를 쓸 수 없습니다.` / `Voice chat doesn't work in this browser.`
- Before any `npm install` of a new package: run the 4-step pre-install security check and get the user's approval (global CLAUDE.md).
- No node on this Mac. Run frontend and plugin builds and tests in Docker `node:22-alpine` (see repo CLAUDE.md). Cargo is `~/.cargo/bin/cargo`.

## Review Focus

1. **Speaker sound leaking into the mic** while the AI talks. Expected: no runaway self-interruption. With barge-in off, speech during playback is ignored. → Task 9 test `barge_in_off_ignores_speech_while_speaking`.
2. **STT or TTS or chat fails mid-conversation** (network, 5xx, missing key). Expected: a short notice, the conversation goes back to listening, and already-saved turns stay. → Task 9 test `failed_turn_returns_to_listening_and_keeps_saved_turns`.
3. **User ends while the AI is still thinking or speaking.** Expected: the mic turns off immediately, the stream and playback stop, the partial answer is saved as cut off, then the summary is added. → Task 9 test `stop_during_speaking_saves_cut_answer_then_summary`.
4. **Mic permission denied, or the VAD can't load.** Expected: a message in the panel, no note created, the mic is not left on. → Task 9 test `start_failure_ends_without_note`.
5. **Very long AI answer**, or no sentence breaks at all. Expected: chunks never exceed 300 chars, so TTS requests stay under the server cap. → Task 7 test `splitter_caps_chunk_length`.

---

### Task 1: Voice settings in settings.json

**Files:**
- Modify: `rust-server/src/config.rs` (`AppSettings`, `SettingsUpdate`, `PublicSettings`, `to_public`, tests)
- Modify: `rust-server/src/llm.rs:362-460` (`update_settings`)

**Interfaces:**
- Produces: `pub struct VoiceSettings { pub engine: String /* "openai"|"gemini"|"local", default "openai" */, pub voice: String /* "" = engine default */, pub speed: f32 /* default 1.0, clamped 0.5..=2.0 */, pub local_base: String, pub stt_model: String /* "" = default */, pub tts_model: String, pub barge_in: bool /* default true */ }` with `#[derive(Debug, Clone, Serialize, Deserialize)]` and `Default`. `AppSettings.voice: VoiceSettings` (`#[serde(default)]`). `SettingsUpdate.voice: Option<VoiceSettings>`. `PublicSettings.voice: VoiceSettings`.
- Key slot `"voice_local"` in `api_keys`. It is accepted by `update_settings` and masked and exposed through `has_api_keys` like the other keys. When `voice.local_base` changes and no new `voice_local` key comes in the same request, the key is cleared (same rule as `custom`).

- [ ] **Step 1: Write failing tests** in `config.rs` tests:
  - `voice_settings_default_when_missing`: loading `{"provider":"gemini"}` gives `voice.engine == "openai"`, `speed == 1.0`, `barge_in == true`.
  - `public_settings_include_voice`: `to_public` has `voice`, and `has_api_keys["voice_local"]` is false by default.

  In `main.rs` tests:
  - `voice_settings_update_and_key_reset`: PUT `/api/settings` `{"voice":{"engine":"local","local_base":"http://127.0.0.1:9000",...},"api_keys":{"voice_local":"k1"}}` → GET shows the engine `local` and a masked key. A second PUT with a different `local_base` and no key → `has_api_keys.voice_local == false`.
  - `voice_engine_rejects_unknown`: engine `"azure"` → 400.
  - `voice_speed_clamped`: speed `5.0` → stored `2.0`.
- [ ] **Step 2: Run** `~/.cargo/bin/cargo test --manifest-path rust-server/Cargo.toml voice_` → FAIL (no field `voice`).
- [ ] **Step 3: Implement.** Validate `local_base` with `validate_api_base(raw, true)`; an empty value is allowed. Add `"voice_local"` to the key names `update_settings` accepts. Do not add it to `KNOWN_PROVIDERS`: use a separate `KEY_SLOTS` check so the provider list stays the same.
- [ ] **Step 4: Run** the same command plus the full `cargo test` → PASS. The 5–6 `config` tests that already fail on this Mac on main are known environment failures (see memory); confirm the same names fail on main.
- [ ] **Step 5: Commit** `feat(server): voice settings block and voice_local key`

### Task 2: Audio helpers (WAV, base64, multipart)

**Files:**
- Create: `rust-server/src/audio.rs` (helpers + `#[cfg(test)]`)
- Modify: `rust-server/src/main.rs` (`mod audio;`)

**Interfaces:**
- Produces:
  - `pub(crate) fn wav_from_pcm16(pcm: &[u8], sample_rate: u32, channels: u16) -> Vec<u8>`
  - `pub(crate) fn b64_encode(data: &[u8]) -> String`
  - `pub(crate) fn b64_decode(s: &str) -> Option<Vec<u8>>` (standard alphabet, padding optional, whitespace ignored)
  - `pub(crate) fn multipart_body(boundary: &str, fields: &[(&str, &str)], file_field: &str, file_name: &str, mime: &str, file: &[u8]) -> Vec<u8>`

- [ ] **Step 1: Write failing tests:**
  - `wav_header_is_44_bytes_and_sizes_match`: 4 bytes of PCM, 24000 Hz, mono → len 48, `RIFF` at 0, `WAVE` at 8, little-endian u32 at 24 == 24000, data size at 40 == 4.
  - `b64_roundtrip`: `""`, `"f"`, `"fo"`, `"foo"`, 256 bytes 0..=255 round-trip. `b64_encode(b"foo") == "Zm9v"`. `b64_decode("Zm9v\n") == Some(b"foo")`. `b64_decode("Zm9") == Some(b"fo")`. `b64_decode("!!!!") == None`.
  - `multipart_has_fields_and_file`: the body contains `--B\r\nContent-Disposition: form-data; name="model"\r\n\r\ngpt\r\n`, the file part header `filename="a.wav"` with `Content-Type: audio/wav`, and ends with `--B--\r\n`.
- [ ] **Step 2: Run** `cargo test ... audio::` → FAIL.
- [ ] **Step 3: Implement** the four functions.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(server): wav, base64 and multipart helpers for voice relay`

### Task 3: STT/TTS relay routes, plugin gate, CSP

**Files:**
- Modify: `rust-server/src/audio.rs` (engine requests + handlers)
- Modify: `rust-server/src/main.rs` (`CSP_HEADER`, routes in `build_app`, tests)
- Modify: `rust-server/src/plugins.rs` (`pub(crate) fn is_enabled(plugins_dir: &Path, id: &str) -> bool`)

**Interfaces:**
- Consumes: `VoiceSettings` (Task 1) and the helpers (Task 2). Also `validate_base_async`, `pinned_client`, `http_error_message` and `err_resp` from `llm.rs`: make them `pub(crate)` where needed.
- Produces:
  - `POST /api/audio/transcribe`. Body: raw WAV bytes, `Content-Type: audio/wav`, ≤ 4 MB (413 above). Reply `200 {"text": String}`.
  - `POST /api/audio/speak`. Body `{"text": String}` (1–1000 chars, 400 otherwise). Reply `200` with audio bytes and `Content-Type: audio/mpeg` (OpenAI/local, `response_format: "mp3"`) or `audio/wav` (Gemini: base64 PCM s16le 24 kHz mono wrapped with `wav_from_pcm16`).
  - Both: `404` when `!plugins::is_enabled(dir, "mtl-voice-chat")`. `400` with `음성 엔진 키가 없습니다. 설정에서 OpenAI 키를 넣어 주세요.`-style text when the engine's key is missing. `local` needs `local_base`, and its key is optional. Upstream errors are `502` with `http_error_message`. Timeouts: STT 60 s, TTS 60 s.
  - Engines:
    - `openai`: `https://api.openai.com/v1/audio/transcriptions` (multipart: `file`, `model`) and `/v1/audio/speech` (JSON: `model`, `voice`, `input`, `speed`, `response_format`).
    - `local`: the same paths under the validated `local_base` through `pinned_client`.
    - `gemini`: `models/{stt_model}:generateContent` with a text part asking for a verbatim transcript plus `inline_data {mime_type:"audio/wav", data}`, and `models/{tts_model}:generateContent` with `generationConfig.responseModalities:["AUDIO"]` and `speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName`. Gemini ignores `speed`.
  - Default model and voice names: constants at the top of `audio.rs`. Check them against each provider's current docs (December 2026) while implementing, and write the source date in a comment.
- CSP: `script-src 'self' 'wasm-unsafe-eval'` and an added `media-src 'self' blob:`.

- [ ] **Step 1: Write failing tests** in `main.rs`, using a fake upstream: an axum server on `127.0.0.1:0` that records requests, with the voice engine `local` pointing at it.
  - `audio_routes_404_when_plugin_off`: no plugin installed → transcribe and speak both 404.
  - `transcribe_relays_multipart_and_returns_text`: install the fixture plugin with id `mtl-voice-chat`. Fake replies `{"text":"안녕"}`. Reply is `{"text":"안녕"}`. The fake saw a `multipart/form-data` body with `name="model"` and the WAV bytes.
  - `transcribe_rejects_over_4mb`: 4 MB + 1 → 413.
  - `speak_relays_and_sets_content_type`: the fake returns `b"ID3"` → reply body `ID3`, content type `audio/mpeg`.
  - `speak_rejects_empty_and_long_text`: `""` and 1001 chars → 400.
  - `missing_key_is_400`: engine `openai` with no OpenAI key → 400, and the message is non-empty.
  - `csp_allows_wasm_and_blob_media`: the `CSP_HEADER` string contains `'wasm-unsafe-eval'` and `media-src 'self' blob:`.

  Unit test in `audio.rs`:
  - `gemini_tts_response_becomes_wav`: parse a sample `{"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"audio/L16;codec=pcm;rate=24000","data":"AAA="}}]}}]}` → starts with `RIFF`, rate 24000.
- [ ] **Step 2: Run** `cargo test ... audio` → FAIL.
- [ ] **Step 3: Implement** the handlers in `audio.rs`, routes in `build_app`, `is_enabled` in `plugins.rs`, and the CSP.
- [ ] **Step 4: Run** the full `cargo test` → PASS, apart from the known Mac config failures.
- [ ] **Step 5: Commit** `feat(server): voice relay routes, gated on the voice plugin`

### Task 4: Chat `style: "voice"`

**Files:**
- Modify: `rust-server/src/llm.rs` (`ChatStreamRequest`, `chat_stream`, tests)

**Interfaces:**
- Produces: `ChatStreamRequest.style: Option<String>` (`#[serde(default)]`). `"voice"` appends `voice_style_prompt(lang)` to the system prompt and forces `web_search = false`. Any other value is ignored. `pub(crate) fn voice_style_prompt(l: crate::i18n::Lang) -> &'static str`:
  - ko: `"\n\n[음성 대화] 답은 소리로 읽힙니다. 2~4문장으로 짧게, 말하듯이 답하세요. 표·코드·목록 기호·마크다운을 쓰지 마세요. 사용자가 쓴 언어로 답하세요."`
  - en: `"\n\n[Voice chat] Your answer will be read aloud. Answer in 2–4 short spoken sentences. Don't use tables, code, list markers or Markdown. Answer in the language the user used."`

- [ ] **Step 1: Write failing tests:**
  - `voice_style_prompt_both_languages`: ko contains `2~4문장`, en contains `2–4 short`.
  - `chat_stream_request_accepts_style`: `serde_json::from_str::<ChatStreamRequest>(r#"{"messages":[],"style":"voice"}"#)` gives `style == Some("voice")`.
  - Factor the system-prompt building into `fn chat_system_prompt(settings_prompt: &str, lang, note: Option<(&str,&str)>, style: Option<&str>) -> String` so it can be tested. Test `voice_style_appended_last` checks it.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Do the `web_search` override before `resolve_target`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(server): short spoken answers for voice chat`

### Task 5: App side — client calls, `host.api`, header slot

**Files:**
- Modify: `frontend/src/api/client.ts` (`transcribeAudio`, `speakText`, the `style` param on `streamChat`, `voice` in `updateSettings`)
- Modify: `frontend/src/types.ts` (`VoiceSettings`, `AppSettings.voice`)
- Modify: `frontend/src/plugins/host.ts` (`MtlHost`, `HostDeps`, `createHost`)
- Modify: `frontend/src/App.tsx:209-245` (header slot element, mounted in the app's top header next to the settings button. `openNote` = the existing note-open handler. `refreshNotes(false)`)
- Test: `frontend/tests/pluginHost.test.ts`

**Interfaces:**
- Produces, in `host.ts`:
  ```ts
  slots: { topBar: HTMLElement; overlay: HTMLElement; header: HTMLElement };
  openNote(path: string): Promise<void>;
  refreshNotes(): Promise<void>;
  api: {
    createNote(name: string, content: string): Promise<NoteContent>;
    saveNote(path: string, content: string, baseMtime: number): Promise<NoteContent>;
    streamChat(params: { messages: {role:'user'|'assistant';content:string}[]; style?: 'voice' }, cb: { onDelta(s: string): void; onDone(): void; onError(e: string): void }, signal?: AbortSignal): Promise<void>;
    transcribe(wav: Blob, signal?: AbortSignal): Promise<string>;
    speak(text: string, signal?: AbortSignal): Promise<Blob>;
    getVoiceSettings(): Promise<{ voice: VoiceSettings; hasLocalKey: boolean; hasKey: Record<string, boolean> }>;
    setVoiceSettings(voice: VoiceSettings, localKey?: string): Promise<void>;
  };
  ```
  Errors thrown by `api.*` keep `status: number` (the existing `ApiError`), so the plugin can see 409. `transcribe` and `speak` use a 60 s timeout.
- `VoiceSettings` (TS) mirrors Task 1 in snake_case: `{ engine; voice; speed; local_base; stt_model; tts_model; barge_in }`.

- [ ] **Step 1: Write failing tests** in `pluginHost.test.ts`:
  - `createHost exposes header slot and api`: `host.slots.header` is the element passed in deps, and `host.api.createNote` calls the dep with `(name, content)`.
  - `createHost openNote and refreshNotes call deps`.
- [ ] **Step 2: Run** in Docker: `docker run --rm -v "$PWD/frontend":/app -v studymd-nm:/app/node_modules -w /app node:22-alpine npm test` → FAIL.
- [ ] **Step 3: Implement.** `HostDeps` gains `openNote`, `refreshNotes` and `api`, and `createHost` passes them through. In `App.tsx`, pass the real client functions.
- [ ] **Step 4: Run** `npm test` and `npm run build` in the same container → PASS. `mtl-hello` still loads (existing loader test).
- [ ] **Step 5: Commit** `feat(app): host api, header slot and voice client calls for plugins`

### Task 6: Pre-install security check for the plugin's npm packages (STOP for approval)

**Files:**
- Create: `docs/security/2026-12-23-voice-chat-packages.md`

- [ ] **Step 1:** For `@ricky0123/vad-web`, `onnxruntime-web`, `vite` and `typescript` (latest versions as of the check), run the 4 steps from global CLAUDE.md:
  1. Source and supply chain: the official name, owner, weekly downloads and last release, plus any `preinstall`/`postinstall` in each `package.json`, including transitive dependencies (inspect with `npm view` and `npm pack --dry-run` in a throwaway Docker container, without `npm install`).
  2. Backdoor and malicious behaviour patterns.
  3. Prompt injection and invisible characters in README files.
  4. Report risk / findings / recommendation.

  Also record the size of the ONNX wasm file to be shipped and of `silero_vad` `.onnx`.
- [ ] **Step 2:** Write the report file and commit it: `docs(security): voice chat plugin package check`.
- [ ] **Step 3: STOP.** Show the report to the user in Korean and wait for explicit approval. Do no install, build or run before that.

### Task 7: Plugin scaffold and pure helpers

**Files:**
- Create: `plugins/mtl-voice-chat/manifest.json` (`id` `mtl-voice-chat`, name `음성 대화`/`Voice chat`, version `0.1.0`, `min_app_version` `1.0.6`, `kind` `web`, `web.entry` `web/index.js`)
- Create: `plugins/mtl-voice-chat/package.json` (scripts: `build` = `vite build && node scripts/copy-assets.mjs`, `test` = `node --experimental-strip-types --test tests/*.test.ts`), `package-lock.json`, `vite.config.ts` (library mode, ES module, output `web/index.js`), `tsconfig.json`, `.gitignore` (`web/`, `node_modules/`)
- Create: `plugins/mtl-voice-chat/scripts/copy-assets.mjs` (copies the VAD worklet, the Silero `.onnx`, and only the single-thread ORT `.wasm`/`.mjs` into `web/`)
- Create: `plugins/mtl-voice-chat/src/i18n.ts`, `src/transcript.ts`, `src/endCommand.ts`, `src/sentences.ts`, `src/wav.ts`
- Test: `plugins/mtl-voice-chat/tests/transcript.test.ts`, `endCommand.test.ts`, `sentences.test.ts`, `wav.test.ts`

**Interfaces:**
- Produces:
  - `type Lang = 'ko'|'en'`. `type Turn = { role: 'me'|'ai'; text: string; cut?: boolean }`.
  - `noteTitle(d: Date, lang: Lang): string` → `2026-12-23 14:05 음성 대화`.
  - `noteFileName(d: Date, lang: Lang, n: number): string` → n=1: `2026-12-23_1405_음성대화.md`, n=2: `2026-12-23_1405_음성대화_2.md`.
  - `defaultFolder(lang: Lang): string` → `음성대화` / `VoiceLogs`.
  - `renderNote(title: string, turns: Turn[], lang: Lang, summary: string | null | 'failed'): string`
  - `isEndCommand(text: string): boolean`
  - `class SentenceSplitter { push(delta: string): string[]; flush(): string[] }` — breaks after `. ! ? 。 … ` followed by whitespace or the end, and after a newline. A chunk shorter than 8 chars is merged with the next one. A chunk is force-cut at 300 chars (at the last space if there is one).
  - `encodeWav(samples: Float32Array, sampleRate: number): Uint8Array` (16-bit PCM mono)
  - `summaryPrompt(lang: Lang): string`: asks for exactly the two `###` sections of the Global Constraints, in the conversation's language.

- [ ] **Step 1: Write failing tests:**
  - `renderNote_ko`: two turns plus summary `"### 핵심 아이디어\n- a\n\n### 할 일\n- 없음"` gives exactly `# T\n\n**나**: q\n\n**AI**: a\n\n## 요약 정리\n\n### 핵심 아이디어\n- a\n\n### 할 일\n- 없음\n`.
  - `renderNote_cut_and_failed`: a cut turn ends with ` (중간에 끊음)`. `'failed'` gives `## 요약 정리\n\n요약을 만들지 못했습니다.\n`. `null` gives no summary section.
  - `noteFileName_pads_and_suffixes`: 2026-01-02 03:04 → `2026-01-02_0304_VoiceChat.md`, n=3 → `..._3.md`.
  - `isEndCommand`: true for `대화 끝.`, ` End chat! `, `대화종료`; false for `대화 끝나면 뭐 하지`, `end chat later`.
  - `splitter_basic`: push `"안녕하세요. 오늘은"` then `" 맑아요! 끝"`, then flush → `["안녕하세요. 오늘은 맑아요!", "끝"]` (the first chunk is merged because `안녕하세요.` is under 8 chars).
  - `splitter_caps_chunk_length` (Review Focus 5): 1000 chars with no punctuation → every chunk ≤ 300, and joined they equal the input.
  - `encodeWav_header`: 2 samples at 16000 Hz → 48 bytes, sample `1.0` becomes `0x7fff`.
- [ ] **Step 2: Run** `npm test` in Docker with the plugin folder mounted at `/app` and node_modules on a new volume `studymd-voice-nm` → FAIL.
- [ ] **Step 3: Implement** the modules.
- [ ] **Step 4: Run** `npm test` → PASS. `npm run build` gives `web/index.js` plus the assets. Record their total size.
- [ ] **Step 5: Commit** `feat(voice): plugin scaffold and transcript helpers`

### Task 8: NoteWriter (save every turn, survive 409)

**Files:**
- Create: `plugins/mtl-voice-chat/src/noteWriter.ts`
- Test: `plugins/mtl-voice-chat/tests/noteWriter.test.ts`

**Interfaces:**
- Consumes: `host.api.createNote` and `saveNote` (Task 5); `noteFileName`, `noteTitle` and `renderNote` (Task 7).
- Produces: `class NoteWriter { constructor(api: Pick<MtlHost['api'],'createNote'|'saveNote'>, folder: string, started: Date, lang: Lang, notify: (m: string) => void); save(turns: Turn[], summary?: string | null | 'failed'): Promise<void>; get path(): string | null }`. Saves run one at a time: a call made while one is running waits for it.

- [ ] **Step 1: Write failing tests** with a fake api:
  - `first_save_creates_with_suffix_on_name_clash`: `createNote` throws `{status:409}` once → the second try uses `_2`, and `path` ends with `_2.md`.
  - `later_saves_put_with_base_mtime`: the second `save` calls `saveNote(path, content, mtimeFromCreate)`.
  - `conflict_moves_whole_conversation_to_new_note`: `saveNote` throws `{status:409}` → `notify` is called once, a new note is created with the full content (all turns), and later saves go to the new path. The old note is never written with `force`.
  - `saves_are_serialized`: two `save` calls without awaiting → `saveNote` sees them in order, never overlapping.
  - `no_turns_no_note`: `save([])` makes no call.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Try up to `_20` on name clashes, then report an error.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(voice): note writer`

### Task 9: VoiceSession state machine

**Files:**
- Create: `plugins/mtl-voice-chat/src/session.ts`
- Test: `plugins/mtl-voice-chat/tests/session.test.ts`

**Interfaces:**
- Consumes: `NoteWriter`, `SentenceSplitter`, `isEndCommand`, `encodeWav`, `summaryPrompt` and `host.api`.
- Produces:
  ```ts
  type State = 'idle'|'starting'|'listening'|'transcribing'|'thinking'|'speaking'|'ending'|'ended';
  interface Ears { start(h: { onSpeechStart(): void; onSpeechEnd(samples: Float32Array): void }): Promise<void>; stop(): void }
  interface Mouth { play(audio: Blob, onStarted: () => void): Promise<void>; stopAll(): void }   // resolves when that clip finished or was stopped
  interface Cues { listening(): void; thinking(): void }  // earcons
  class VoiceSession {
    constructor(deps: { api: MtlHost['api']; ears: Ears; mouth: Mouth; cues: Cues; writer: NoteWriter; lang: Lang; bargeIn: boolean; notify(m: string): void; onState(s: State, last?: { me?: string; ai?: string }): void });
    start(): Promise<void>; stop(): Promise<void>; get state(): State;
  }
  ```
  - Rules:
    - Ignore speech end in any state other than `listening`, or in `speaking` when barge-in applies.
    - A transcript empty or shorter than 2 chars after trimming → back to `listening` with no turn.
    - An end command → `stop()`.
    - Chat gets the last 10 turns plus the new question, with `style: 'voice'`.
    - The splitter's chunks go to `api.speak` in order, at most 2 requests ahead.
    - A sentence counts as spoken when its `onStarted` fires.
    - Barge-in (`onSpeechStart` while `speaking` and `bargeIn`): abort chat and speak, `mouth.stopAll()`, record the AI turn as the spoken sentences with `cut: true` (dropped if nothing was spoken), save, then handle the new speech normally.
    - After each full turn (me plus AI), save.
    - `stop()`: set `ending`, `ears.stop()`, abort and stop everything, save a partial AI turn as cut, then if there is at least one turn, call chat with `summaryPrompt` (no `style`) and save with the summary or `'failed'`. End in `ended`.

- [ ] **Step 1: Write failing tests** with fake ears, mouth, api and clock:
  - `one_full_turn_saves_me_and_ai`.
  - `empty_transcript_is_not_a_turn`.
  - `end_command_stops_and_summarizes`: the summary chat call has no `style`, and the final save includes the summary.
  - `barge_in_cuts_answer_to_spoken_sentences`: 3 sentences, only the first started → the saved AI text is sentence 1 with `cut`.
  - `barge_in_off_ignores_speech_while_speaking` (Review Focus 1).
  - `failed_turn_returns_to_listening_and_keeps_saved_turns` (Review Focus 2): `transcribe` rejects on turn 2 → `notify` called, state `listening`, turn 1 still saved, no extra turn.
  - `stop_during_speaking_saves_cut_answer_then_summary` (Review Focus 3): `ears.stop` and `mouth.stopAll` are called before any await, and the final content has the cut turn then the summary.
  - `start_failure_ends_without_note` (Review Focus 4): `ears.start` rejects → state `ended`, `notify` called, `createNote` never called.
  - `context_is_last_10_turns`: on the 13th question, chat receives 10 earlier turns plus 1.
  - `summary_failure_writes_failed`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(voice): voice session state machine`

### Task 10: Real ears, mouth and panel; `activate`

**Files:**
- Create: `plugins/mtl-voice-chat/src/ears.ts` (`MicVAD` from `@ricky0123/vad-web`. `getUserMedia` audio `{ echoCancellation: true, noiseSuppression: true, autoGainControl: true }`. The asset base is `new URL('./', import.meta.url).href`. `ort.env.wasm.numThreads = 1`)
- Create: `plugins/mtl-voice-chat/src/mouth.ts` (one `HTMLAudioElement`, `URL.createObjectURL`, revoked after each clip)
- Create: `plugins/mtl-voice-chat/src/cues.ts` (short WebAudio beeps: listening = one high 880 Hz 80 ms, thinking = two low 440 Hz 60 ms)
- Create: `plugins/mtl-voice-chat/src/panel.ts` (🎙 button in `host.slots.header`. A floating panel in `host.slots.overlay` with the state line, the last question and answer, `끝내기`/`End`, and ⚙)
- Create: `plugins/mtl-voice-chat/src/settingsPanel.ts` (engine, voice, speed, local address, local key, STT and TTS models, barge-in, save folder; uses `getVoiceSettings`/`setVoiceSettings` and `host.config` for the folder)
- Create: `plugins/mtl-voice-chat/src/index.ts` (`export function activate(host)`, which returns a cleanup that stops any session and removes its elements)

**Interfaces:**
- Consumes: everything above. The folder comes from `host.config.get()`, as `{ folder?: string }`. On first start, store `defaultFolder(host.lang())`.
- After `ended` with a saved note: notify `음성 대화를 저장했습니다.` / `Voice chat saved.`, show a `노트 열기` / `Open note` button in the panel that calls `host.openNote(path)`, and call `host.refreshNotes()`.
- Panel style follows the app (slate colours, 11–12 px text, like `mtl-hello` and the app's toolbar buttons).

- [ ] **Step 1:** Build in Docker (`npm run build`), then load it in the app the way `mtl-hello` is tested: a debug build of the server with `MTL_PLUGIN_INDEX_URL` pointing at a local index built by `scripts/plugins/update-index.mjs`.
- [ ] **Step 2: Browser check** in the `sj-monolith-test:py312-node` Playwright container. Chromium flags: `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream --use-file-for-fake-audio-capture=<question.wav>`. Use the fake AI server, plus a small fake voice server for `local` (OpenAI-compatible: `/v1/audio/transcriptions` returns a fixed text, `/v1/audio/speech` returns a short mp3). Expect: a note `음성대화/<date>_음성대화.md` with one turn, then after `끝내기` a `## 요약 정리` section. The browser console shows no CSP violations.
- [ ] **Step 3:** Repeat Step 2 in WebKit (Playwright's Safari engine) to cover macOS Safari. If WebKit cannot fake the mic, record that and add the check to `docs/manual-checks.md` instead.
- [ ] **Step 4: Commit** `feat(voice): microphone, playback and panel`

### Task 11: Docs, version 1.0.6, PR

**Files:**
- Modify: `docs/manual-checks.md` (a new `음성 대화` section)
  - real mic and speaker on a laptop with no headphones: barge-in on and off
  - saying `대화 끝`
  - the app window in the background during a conversation
  - each engine: OpenAI, Gemini, local
  - Safari
- Modify: `docs/windows-checklist.md` (voice chat in the Edge `--app` window: mic permission prompt, barge-in with laptop speakers)
- Modify: `CLAUDE.md` 알아둔 함정, one line each:
  - `/api/audio/*` is gated on the plugin id
  - the voice engine lives in `settings.json` `voice`, never in the plugin config
  - plugins call the server only through `host.api` (the session token header)
- Modify: `docs/plugin-implementation-plan.md` (the Phase 2 status line)
- Modify: the version to `1.0.6` in `rust-server/Cargo.toml`, `Cargo.lock`, `frontend/package.json` and `package-lock.json`
- Modify: `frontend/tests/pluginHost.test.ts` fixtures only if they read the app version

- [ ] **Step 1:** Run the full `cargo test`, frontend `npm test && npm run build`, and plugin `npm test && npm run build` → all PASS. Record the release binary size change (`cargo build --release`, compared with 1.0.5) for the PR text.
- [ ] **Step 2: Commit** `docs: voice chat checks; version 1.0.6`
- [ ] **Step 3:** With the user's approval: `gh auth switch -u wshin2000-SJman`, push `feat/voice-chat`, open a PR (the body has the binary size change, the plugin zip size and the security report link), wait for CI, then `gh auth switch -u SJ-TFT`. Do not merge, and do not tag `v1.0.6` or `plugin-mtl-voice-chat-v0.1.0`, without separate approval.

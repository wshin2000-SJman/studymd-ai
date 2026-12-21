# Korean/English UI Switch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every user-visible string (UI, server messages, AI instructions, app-written text, README) is available in Korean and English, switched by a `한 / EN` button.

**Architecture:** Frontend keeps the language in localStorage and a tiny module store; strings live in `ko.ts` (source) and `en.ts` (typed `typeof ko`). Every API request carries `X-MTL-Lang`; a server middleware writes it into one global value that `tr()` / `tr!` read. No new dependencies.

**Tech Stack:** Rust (Axum 0.7), React 18 + TypeScript + Vite, node test runner (`node --experimental-strip-types --test`).

**Spec:** `docs/superpowers/specs/2026-12-22-english-ui-design.md`

## Global Constraints

- No new npm or cargo dependencies.
- Language values: `"ko"` | `"en"`. Header name: `X-MTL-Lang`. localStorage key: `studymd_language`.
- Missing/unknown header → Korean (existing behavior unchanged).
- First run: `navigator.language` starting with `ko` → `ko`, else `en`.
- Korean text must stay byte-identical to today unless the spec says otherwise (existing Korean tests keep passing unchanged).
- English: natural app English, not literal translation.
- Do not change note contents, existing chat history, or the installer.
- Builds/tests: frontend only in Docker — `cd ~/studymd-ai && docker run --rm -v "$PWD/frontend":/app -v studymd-nm:/app/node_modules -w /app node:22-alpine sh -c 'npm test && npx tsc --noEmit -p . && npm run build'`. Rust: `cd rust-server && RUSTFLAGS="-D warnings" ~/.cargo/bin/cargo test --locked`.
- Commit messages end with the session attribution lines.

## Review Focus

- A server error produced inside `spawn_blocking` or the chat stream task while the UI is English must still be English (global value, not task-local).
- Saving settings with an untouched (empty) system prompt must keep it empty, not write a default into `settings.json`.
- Toast/confirm strings built outside components (`api/client.ts`, `utils/*`) must follow the current language after a switch without reload.
- Code that compared or rewrote Korean message text (`llm.rs` `msg == SETTINGS_BUSY_MSG`, `App.tsx` `done.replace(/했습니다\.$/…)`) must still work in English.
- Startup failure dialog/log shows both languages.

---

### Task 1: Server language core

**Files:**
- Create: `rust-server/src/i18n.rs`
- Modify: `rust-server/src/main.rs` (mod decl, router layer, startup_fail texts), `rust-server/src/config.rs` (default system prompt), `rust-server/src/llm.rs:1622` (use effective prompt)

**Interfaces (Produces):**
- `pub enum Lang { Ko, En }` (`Clone, Copy, PartialEq, Eq, Debug`)
- `pub fn lang_from_header(v: Option<&str>) -> Lang` — trimmed, case-insensitive `"en"` → `En`, else `Ko`
- `pub fn current() -> Lang`, `pub fn set_current(l: Lang)` — one global (`AtomicU8`/`AtomicBool`)
- `pub fn tr_for(l: Lang, ko: &'static str, en: &'static str) -> &'static str`, `pub fn tr(ko, en) -> &'static str` (uses `current()`)
- `tr!(ko_literal, en_literal, args...) -> String` (`#[macro_export]` or `pub(crate) use`), formats with the chosen literal; inline captures like `{e}` must work
- `both!(ko_literal, en_literal, args...) -> String` = `"{ko}\n{en}"` — startup only
- `pub async fn lang_middleware(req: Request, next: Next) -> Response` — `set_current(lang_from_header(header))` then `next.run(req)`; added as the **outermost** layer so security-middleware errors are translated too
- `pub const DEFAULT_SYSTEM_PROMPT_KO` (today's text, moved from config.rs), `DEFAULT_SYSTEM_PROMPT_EN`; `pub fn effective_system_prompt(saved: &str, l: Lang) -> String` — empty/whitespace → default for `l`, else `saved`
- `config.rs::default_system_prompt()` returns `String::new()`; existing settings files keep their stored prompt.

- [ ] **Step 1: Write failing tests** in `i18n.rs`:
  - `lang_from_header`: `Some("en")`, `Some(" EN ")` → En; `Some("ko")`, `None`, `Some("fr")` → Ko
  - `tr_for(Lang::En, "가", "a") == "a"`, `tr_for(Lang::Ko, "가", "a") == "가"`
  - `effective_system_prompt("", En) == DEFAULT_SYSTEM_PROMPT_EN`, `("  ", Ko) == DEFAULT_SYSTEM_PROMPT_KO`, `("mine", En) == "mine"`
  - main.rs: existing `startup_fail_dialog_shows_reason_and_log_path` updated so the head line is `"My Tiny Library를 시작하지 못했습니다.\nMy Tiny Library could not start."`
  - Do NOT write tests that call `set_current(Lang::En)` (parallel tests share the global).
- [ ] **Step 2: Run** `cargo test --locked i18n` → FAIL (module missing).
- [ ] **Step 3: Implement** the interfaces above; wire `mod i18n;`, the layer, and `effective_system_prompt(&settings.system_prompt, i18n::current())` at `llm.rs` system-content build. Startup: dialog head and log head in both languages; call sites of `startup_fail` pass `&both!(...)` details.
- [ ] **Step 4: Run** full `cargo test --locked` with `-D warnings` → all pass (79 + new).
- [ ] **Step 5: Commit** `feat(server): language core — X-MTL-Lang header, tr/tr!, empty prompt uses language default`.

### Task 2: Server strings — config.rs, notes.rs, main.rs

**Files:** Modify `rust-server/src/config.rs`, `rust-server/src/notes.rs`, `rust-server/src/main.rs`

**Interfaces:**
- Consumes: Task 1 `tr`, `tr!`.
- Produces: `SETTINGS_BUSY_MSG` and `FILE_LOCKED_MSG` become `pub(crate) fn settings_busy_msg() -> &'static str` / `fn file_locked_msg() -> &'static str`. `save_with` (config.rs ~996) returns a distinguishable busy error instead of a string compared later — e.g. `enum SaveError { Busy, Other(String) }`; Task 3 consumes it in `llm.rs:417`.

- [ ] **Step 1:** Add tests per file asserting the English variant through `tr_for`-based helpers where a helper exists (e.g. `file_error_text`, `rename_error_text` take `Lang` internally via a `_for(lang, …)` variant only if needed for testing; otherwise rely on existing Korean tests). Keep all existing Korean assertions passing unchanged.
- [ ] **Step 2:** Replace every user-facing Korean literal (error `detail`s, messages) with `tr`/`tr!`. Comments, log-only `eprintln!` in tests, and test code stay as they are.
- [ ] **Step 3:** Welcome note (`config.rs` `WELCOME_NOTE`): one note with an English section first, then the existing Korean text. File name unchanged; existing notes untouched.
- [ ] **Step 4:** Run `cargo test --locked` (`-D warnings`) → pass. Check `grep -nP '"[^"]*[\x{AC00}-\x{D7A3}]' rust-server/src/{config,notes,main}.rs` — every remaining hit is inside `tr`/`tr!`/`both!`, a comment, a test, or the welcome note.
- [ ] **Step 5: Commit** `feat(server): English messages for notes, settings and startup`.

### Task 3: Server strings — llm.rs and AI instructions

**Files:** Modify `rust-server/src/llm.rs`

- [ ] **Step 1:** Replace `Ok(Err(msg)) if msg == SETTINGS_BUSY_MSG` with the Task 2 busy variant; test `settings_update_while_file_locked_is_503` (Windows) must still compile and pass in CI.
- [ ] **Step 2:** Notices (`TRUNCATED_NOTICE`, `SAFETY_NOTICE`, `PAUSE_NOTICE`, `NO_SEARCH_LINE`, search footer), provider/HTTP error messages, follow-up instructions (lines ~1628–1654) → `tr`/`tr!`. Consts become fns. Each AI instruction gets one added sentence: KO "사용자가 질문한 언어로 답해 주세요." / EN "Answer in the language the user asked in."
- [ ] **Step 3:** Existing Korean asserts (e.g. `PAUSE_NOTICE` test at ~1975) keep passing via the Korean path; add `tr_for(Lang::En, …)` asserts for one notice and one instruction.
- [ ] **Step 4:** Run tests (`-D warnings`) → pass; grep check as in Task 2 for llm.rs.
- [ ] **Step 5: Commit** `feat(server): English AI instructions, notices and provider errors`.

### Task 4: Frontend language core + toggle

**Files:**
- Create: `frontend/src/i18n/ko.ts`, `frontend/src/i18n/en.ts`, `frontend/src/i18n/index.ts`, `frontend/src/i18n/useT.ts`, `frontend/tests/i18n.test.ts`
- Modify: `frontend/src/api/client.ts` (`apiFetch` sets `X-MTL-Lang`, also on the 401 retry), `frontend/src/App.tsx` (toggle button next to the settings button ~line 1023), `frontend/index.html` untouched (lang set at runtime)

**Interfaces (Produces):**
- `ko.ts`: `export const ko = { … }` (plain object; strings or `(…args) => string`). `en.ts`: `export const en: typeof ko = { … }`.
- `index.ts` (no React, testable in node): `export type Lang = 'ko' | 'en'`; `detectLang(saved: string | null, navLang: string | undefined): Lang`; `getLang(): Lang`; `setLang(l: Lang): void` (updates store, localStorage `studymd_language`, `document.documentElement.lang`, notifies); `subscribe(fn): () => void`; `t(): typeof ko` (current dictionary, for non-component code).
- `useT.ts`: `useT(): typeof ko` and `useLang(): Lang` via `useSyncExternalStore(subscribe, getLang)` — no Provider.
- Toggle: one button showing `한 / EN` with the active one emphasized; `title`/`aria-label` from dictionary.

- [ ] **Step 1: Failing tests** `tests/i18n.test.ts`: `detectLang('en', 'ko-KR') === 'en'`; `detectLang(null, 'ko-KR') === 'ko'`; `detectLang(null, 'en-US') === 'en'`; `detectLang('xx', 'fr') === 'en'`; `detectLang(null, undefined) === 'ko'` (no browser → today's behavior); every `en` value (strings, and functions called with sample args) is non-empty and contains no Hangul (`/[가-힣]/`); `Object.keys(en)` equals `Object.keys(ko)`.
- [ ] **Step 2:** Run Docker command → FAIL.
- [ ] **Step 3:** Implement core, header in `apiFetch`, toggle in App. Dictionary starts with the toggle's own strings only.
- [ ] **Step 4:** Docker command → tests, `tsc`, build pass.
- [ ] **Step 5: Commit** `feat(ui): language store, X-MTL-Lang header and 한/EN toggle`.

### Task 5: Frontend strings — App, api, utils

**Files:** Modify `frontend/src/App.tsx`, `frontend/src/api/client.ts`, `frontend/src/utils/{theme,aiAccess,markdown,chatStore,useWebSearchSwitch}.ts`, `frontend/src/components/{ErrorBoundary,CrashScreen}.tsx`; extend `ko.ts`/`en.ts`.

- [ ] **Step 1:** Move every Korean UI literal into the dictionaries; components use `useT()`, non-component code uses `t()` at call time (never cached at module load). Theme labels/descriptions become keys resolved at render. `App.tsx` `done.replace(/했습니다\.$/…)` → a separate dictionary entry (e.g. `doneButNotSaved`). Time formatting uses `getLang() === 'ko' ? 'ko-KR' : 'en-US'`.
- [ ] **Step 2:** Existing tests (`client.test.ts` etc.) keep their Korean expectations: in node there is no `localStorage`/`navigator`, so `getLang()` is `'ko'` (see Task 4 `detectLang(null, undefined) === 'ko'`). Add one test: after `setLang('en')`, `errorDetail` fallback for a 500 is English (reset to `ko` after).
- [ ] **Step 3:** Docker command → pass. Grep `grep -rnP '[가-힣]' frontend/src --include=*.ts --include=*.tsx` for these files → only comments remain.
- [ ] **Step 4: Commit** `feat(ui): English strings for app shell, API errors and utilities`.

### Task 6: Frontend strings — components

**Files:** Modify `frontend/src/components/{NoteWorkspace,SettingsModal,MarkdownEditor,LibraryRankBadge,Sidebar,FollowUpModal,ChatPanel,RichMarkdown,AboutModal}.tsx`; extend dictionaries.

- [ ] **Step 1:** Same conversion. `LibraryRankBadge`: rank names and units (권/자/개, "pt 남음") via dictionary; number formatting by language. `SettingsModal`: system prompt textarea shows `placeholder` = current-language default prompt (export both defaults in the dictionary, same text as the Rust constants); saving sends the textarea value as-is (empty stays empty).
- [ ] **Step 2:** Keep `RichMarkdown` callbacks stable — no new per-keystroke closures (CLAUDE.md pitfall).
- [ ] **Step 3:** Docker command → pass. Grep check over all `frontend/src` → only `i18n/ko.ts` and comments contain Hangul.
- [ ] **Step 4: Commit** `feat(ui): English strings for all components`.

### Task 7: README, notes, final checks

**Files:** Create `README.en.md`; modify `README.md` (top link), `CLAUDE.md` (pitfall line), `docs/manual-checks.md` (language checks section).

- [ ] **Step 1:** `README.en.md` = full natural-English version of `README.md`; both start with `한국어 | English` links (`[한국어](README.md) | [English](README.en.md)`).
- [ ] **Step 2:** CLAUDE.md "알아둔 함정": `- 새 화면 문구는 frontend/src/i18n/ko.ts·en.ts 에, 새 서버 사용자용 문구는 i18n::tr / tr! 로 넣는다. 한국어 문구를 비교하거나 고쳐 쓰지 않는다.`
- [ ] **Step 3:** `docs/manual-checks.md`: add checks — toggle switches instantly; persists after reload; English UI shows English for server-down toast, locked-file error, follow-up answer; Korean note asked in Korean on English UI gets a Korean answer.
- [ ] **Step 4:** Full Docker command + `cargo test` + `cargo build --release --locked`; record release binary size vs 5,523,584 bytes in the PR body.
- [ ] **Step 5: Commit** `docs: English README, language checks`.

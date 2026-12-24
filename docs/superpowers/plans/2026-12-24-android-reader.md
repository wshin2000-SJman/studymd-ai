# Android Reader Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An Android app (APK) that opens the user's study library (Markdown, HTML, PDF) for reading, light Markdown editing, file tidying and spaced review, built on the existing Rust server and React frontend.

**Architecture:** The Rust server becomes a library crate with two builds chosen by Cargo features: `desktop` (default, unchanged) and `mobile` (no AI, plugins, audio, presence, second-start or browser launch; adds PDF listing, review data and a capabilities flag). On Android the `mobile` library is a `cdylib` that a single-Activity Kotlin shell starts through JNI and shows in a WebView. The frontend picks a separate phone UI (`MobileApp`) when the server says `mobile: true`; the desktop UI is untouched apart from the new sandboxed HTML viewer.

**Tech Stack:** Rust 1.100.1 (axum 0.7, tokio), `jni` 0.21 (Android only), React 18 + Vite + Tailwind, Kotlin + Android Gradle Plugin with no AndroidX libraries, GitHub Actions (Android SDK/NDK preinstalled on `ubuntu-24.04`), Playwright (existing Docker image) for phone-size browser checks.

**Spec:** `docs/superpowers/specs/2026-12-24-android-reader-design.md`

## Global Constraints

- Base: main at v1.0.8 (`bfc5709`). Branch `feat/android-reader`, worktree `~/worktrees/studymd-android`.
- Android only; minimum Android 10 (API 29); arm64-v8a only; APK ≤ about 15 MB; library visible ≤ about 1 s after a warm start.
- Desktop behaviour must not change. `cargo test --locked` (default features) keeps every existing test passing; the desktop frontend changes only by the HTML viewer and `.html` entries in its list/search.
- No AI, voice, keys, web search or plugin code in the mobile build (compiled out, not hidden).
- Notes are never changed by opening them. HTML and PDF files are never edited and never get `.history` snapshots; their delete still goes to `.trash`.
- Notes folder on the phone: `Documents/MyTinyLibrary` (needs `MANAGE_EXTERNAL_STORAGE`); on refusal, the app-specific external folder plus a banner saying where it is. App data (settings, review, drafts, logs, ui-state) in app-private storage.
- Review intervals: 1, 3, 7, 14, 30, 60 days, then every 60. Ratings: "😊 잘 기억나요 / I remember it" (+1 step), "🤔 가물가물해요 / A bit fuzzy" (−2 steps, floor 1 day), "✅ 이제 다 알아요 / I know it now" (remove). Missing files: greyed "파일을 찾을 수 없음 / File not found" for 30 days, then dropped; same rule for reading positions.
- Forgotten-note card: one note not opened for ≥ 90 days, at most once a day, can be turned off.
- Received files ("Open with", share) are copied into `받은 파일/` (English UI: still the same folder name, shown as "받은 파일 (Inbox)"), name clash → ` (2)`, ` (3)`…, never overwrite. Shared text → new note in the same folder.
- HTML view: `<iframe sandbox="allow-scripts">` (never `allow-same-origin`), ticket URL valid 10 minutes for that file's folder, no network, `form-action 'none'`.
- Touch targets ≥ 44 px, no hover-only UI, one screen at a time, back goes Edit → Reader → Library → leave app.
- New UI text in `frontend/src/i18n/ko.ts`/`en.ts`; new server user text with `tr!`. Logs via `applog::*`, never note text.
- Every new crate, npm package, Gradle plugin and GitHub Action is checked by the Pre-Install Security Gate (Task 0) and approved by the user before it is installed or run. Pin actions by commit SHA, Gradle plugins by exact version.
- Release: `android.yml` runs on the same `v*` tags and attaches `MyTinyLibrary-<ver>-android.apk` plus its SHA256 line to the same release. Signing key in `~/.config/mtl-android-signing/` and Actions secrets.

## Review Focus

1. **Requests from the sandboxed HTML frame carry `Sec-Fetch-Site: cross-site` (opaque origin)** — images inside the HTML must still load; the cross-site block must stay for every other `/api/` route. Test in Task 4 (`view_route_allows_cross_site_but_api_still_blocks`).
2. **An HTML file opened top-level or framed by someone else** — the response itself must still be sandboxed (CSP `sandbox allow-scripts`) and refuse other frame parents. Test in Task 4 (`view_response_headers_are_locked_down`).
3. **A half-copied library over USB (files vanish, then come back)** — review entries and positions survive 30 days and resume when the same path reappears. Test in Task 6 (`missing_entry_kept_30_days_then_dropped`, `reappearing_file_resumes_schedule`).
4. **Opening a CRLF/BOM note in the phone reader or editor without typing** — no save request is sent. Test in Task 11 Playwright check (`open_and_back_sends_no_put`).
5. **Process death while the WebView lives on (Android kills the app in background), then the user returns** — the shell gets a fresh launch code from a restarted server instead of showing the relaunch page. Test in Task 13 (`ServerSessionTest.reopenAfterRestartUsesFreshCode`) and in the emulator smoke test.

## PR grouping

| PR | Tasks | Ships on its own |
|---|---|---|
| A — server split and mobile server | 0–7 | desktop identical; `cargo build --no-default-features --features mobile` runs on the Mac for browser checks |
| B — phone UI and HTML viewer | 8–12 | desktop gains HTML viewer; phone UI testable in Chromium at phone size |
| C — Android shell and release | 13–15 | APK built in CI, signed on tags |

Each PR stacks on the previous branch (`feat/android-a-server`, `feat/android-b-ui`, `feat/android-c-shell`), as in the hardening series.

---

### Task 0: Pre-install security gate (report and stop)

**Files:**
- Create: `docs/security/2026-12-24-android-reader-deps.md`

Nothing is installed in this task. Check, per the gate's four steps, and write one report:
- Crate `jni` 0.21.x and the new crates it pulls into `Cargo.lock` for `aarch64-linux-android` (use `cargo tree --target aarch64-linux-android --no-default-features --features mobile -e normal` after a temporary `Cargo.toml` edit in a scratch copy, never in the worktree, and `cargo vet`-style manual review of build scripts).
- Rust target `aarch64-linux-android` from rustup (official).
- Gradle wrapper (exact version, `distributionSha256Sum` from gradle.org), Android Gradle Plugin and Kotlin Gradle plugin (exact versions, from Google Maven / Maven Central). No AndroidX or other libraries.
- GitHub Actions: `actions/setup-java`, `android-actions/setup-android` only if the runner's SDK lacks the required platform, `reactivecircus/android-emulator-runner` (emulator smoke test). Record the commit SHA to pin.
- Nothing new on npm.

- [ ] **Step 1: Write the report** in the gate format (위험도 / 주요 발견 사항 / 권장 조치) with one row per item and the exact versions and SHAs to pin.
- [ ] **Step 2: Commit the report**

```bash
git add docs/security/2026-12-24-android-reader-deps.md
git commit -m "docs: security check for the Android reader dependencies"
```

- [ ] **Step 3: Stop and ask the user to approve the installs.** Tasks 1–6 need none of these and may proceed while waiting; Task 7 onward waits for approval.

---

### Task 1: Split the server into a library and a thin desktop binary (pure move)

**Files:**
- Create: `rust-server/src/lib.rs` (all `mod` declarations, `pub use` of what the binary needs, `include!` of embedded assets)
- Create: `rust-server/src/server.rs` (from `main.rs`: `AppState`, CSP, pages, security middleware, session/instance handlers, `serve_spa`, `build_app`, `housekeeping`, `bind_listener` and helpers, plus their tests)
- Create: `rust-server/src/desktop.rs` (from `main.rs`: `pub async fn run_desktop()` = today's `main` body, idle watchdog, startup-fail dialog, browser launch)
- Modify: `rust-server/src/main.rs` → only the `windows_subsystem` attribute and `#[tokio::main] async fn main() { my_tiny_library::desktop::run_desktop().await }`
- Modify: `rust-server/Cargo.toml` — `[lib] name = "my_tiny_library"`, `crate-type = ["rlib"]` (Task 7 adds `cdylib`)

**Interfaces:**
- Produces: `my_tiny_library::server::{AppState, build_app(state: Arc<AppState>) -> Router, bind_listener, housekeeping}`; `my_tiny_library::desktop::run_desktop()`.

- [ ] **Step 1:** Record the baseline: `cd rust-server && ~/.cargo/bin/cargo test --locked 2>&1 | grep "test result"` (note the pass counts; the known 5–6 config tests that fail on the Mac also fail on main).
- [ ] **Step 2:** Move the code. No logic edits; only paths (`crate::` stays valid inside the lib), visibility (`pub(crate)` → `pub` only where `desktop.rs`/`main.rs` need it) and the `include!`.
- [ ] **Step 3:** Run `cargo test --locked` and `cargo build --release --locked`. Expected: the same pass counts as Step 1; the binary is still `target/release/MyTinyLibrary`.
- [ ] **Step 4:** Smoke run: `target/release/MyTinyLibrary --no-browser` prints a launch URL; `curl -s 127.0.0.1:<port>/api/health` returns `"status":"ok"`.
- [ ] **Step 5: Commit** `refactor(server): split into library and desktop binary`.

---

### Task 2: `desktop` and `mobile` Cargo features

**Files:**
- Modify: `rust-server/Cargo.toml`
- Modify: `rust-server/src/lib.rs`, `server.rs`, `config.rs`, `diag.rs`, `notes.rs` (only `cfg` attributes where they reach gated modules)
- Create: `rust-server/src/mobile.rs` (`pub async fn run_mobile(dirs: MobileDirs) -> Result<MobileHandle, String>`)
- Create: `rust-server/src/bin/mtl-mobile-host.rs` (`required-features = ["mobile"]`; a host binary for browser checks: `--data-dir <p> --notes-dir <p>`, prints `LAUNCH_URL=http://127.0.0.1:<port>/?launch=<code>`)
- Modify: `.github/workflows/ci.yml` (Linux job: also `cargo test --locked --no-default-features --features mobile`)

**Interfaces:**
- Produces:
  - Features: `default = ["desktop"]`; `desktop = ["dep:reqwest", "dep:ring", "dep:zip", "dep:flate2"]` (whatever `cargo tree` shows only `llm`/`audio`/`plugins`/`launch::ask_running_instance` use); `mobile = []`. Exactly one must be on: `compile_error!` in `lib.rs` if both or neither.
  - Gated by `desktop`: modules `llm`, `audio`, `plugins`, `presence`, the instance routes and second-start check, `AppState.{http_client, plugin_client, plugin_lock, sse_semaphore, presence_open, last_seen_secs, had_client, settings_lock}`, routes `/api/settings`, `/api/models/fetch`, `/api/audio/*`, `/api/chat/*`, `/api/plugins*`, `/api/presence`, `/api/instance/*`.
  - `pub struct MobileDirs { pub data_dir: PathBuf, pub notes_dir: PathBuf, pub notes_fallback: bool }`
  - `pub struct MobileHandle { pub port: u16, state: Arc<AppState> }` with `pub fn new_launch_code(&self) -> String` (mints with `launch_codes`, registers it with `applog::register_one_time_secret`).
  - `ConfigManager::for_mobile(dirs: &MobileDirs) -> ConfigManager` (`portable: false`, no `platform_dirs`, welcome note only on first run as today, notes folder from `notes_dir`, fallback state set when `notes_fallback`).
  - `GET /api/capabilities` (token required, both builds) → `{"mobile": bool, "pdf": bool, "ai": bool, "plugins": bool, "notes_dir": string, "notes_fallback": bool}`; desktop answers `mobile:false, pdf:false, ai:true, plugins:true`.

- [ ] **Step 1: Write failing tests** in `server.rs` tests (run under each feature):

```rust
#[tokio::test]
async fn capabilities_match_the_build() {
    let (app, token) = test_app().await;
    let body = get_json(&app, "/api/capabilities", &token).await;
    assert_eq!(body["mobile"], cfg!(feature = "mobile"));
    assert_eq!(body["ai"], cfg!(feature = "desktop"));
}

#[cfg(feature = "mobile")]
#[tokio::test]
async fn mobile_has_no_ai_or_plugin_routes() {
    let (app, token) = test_app().await;
    for p in ["/api/settings", "/api/chat/stream", "/api/plugins", "/api/presence", "/api/audio/speak"] {
        assert_eq!(status_of(&app, p, &token).await, 404, "{p}");
    }
}
```

- [ ] **Step 2:** Run both: `cargo test --locked capabilities` and `cargo test --locked --no-default-features --features mobile capabilities`. Expected: FAIL (route missing / feature missing).
- [ ] **Step 3:** Implement features, gating, `/api/capabilities`, `mobile.rs`, `ConfigManager::for_mobile`, the host binary. `run_mobile` binds `127.0.0.1:0`, runs `housekeeping` hourly like desktop, never exits on idle, writes no `instance.json`.
- [ ] **Step 4:** Run `cargo test --locked`, `cargo test --locked --no-default-features --features mobile`, `cargo build --release --locked --no-default-features --features mobile --bin mtl-mobile-host`. Expected: all pass; `cargo tree --no-default-features --features mobile | grep -E "reqwest|ring|rustls"` prints nothing.
- [ ] **Step 5: Commit** `feat(server): desktop and mobile builds`.

---

### Task 3: HTML and PDF files in the library

**Files:**
- Modify: `rust-server/src/notes.rs` (scan, summaries, search, path resolution, rename, delete)
- Modify: `rust-server/src/trash.rs` (restore keeps the extension)
- Modify: `frontend/src/types.ts` (`NoteSummary.kind`, `SearchMatch.kind`)

**Interfaces:**
- Produces:
  - `pub enum FileKind { Md, Html, Pdf }` with `fn from_name(name: &str) -> Option<FileKind>`: `.md`/`.markdown` → Md, `.html`/`.htm` → Html (both builds), `.pdf` → Pdf only with `feature = "mobile"`.
  - `NoteSummary.kind: &'static str` (`"md" | "html" | "pdf"`), serialized; old fields unchanged.
  - `resolve_existing_file_path(path, root) -> Result<(PathBuf, FileKind), Response>` and `resolve_rename_file_target(new_name, root, kind)`: like the note versions but keep a known extension instead of appending `.md`; a rename must keep the same kind (400 otherwise).
  - `GET /api/note` on an html/pdf path → 415 `{detail}` (the viewer routes serve them). `PATCH` (rename/move) and `DELETE` accept all three kinds; for html/pdf they skip `history::snapshot`/`move_history` and the `history_warning`.
  - Search: md as today; html matches against visible text from `fn html_visible_text(html: &str) -> String` (drop `<script>`/`<style>`/comments and tags, decode `&amp; &lt; &gt; &quot; &#39; &nbsp;` and numeric entities, collapse whitespace). Line number = 0 for html. PDFs are never searched.

- [ ] **Step 1: Write failing tests** in `notes.rs`:

```rust
#[test] fn scan_lists_html_and_kinds() // a.md, b.html, c.htm, d.pdf, e.txt → kinds md, html, html, (pdf only under mobile); e.txt absent
#[test] fn html_visible_text_strips_scripts_and_tags() // "<p>A&amp;B</p><script>x()</script><style>p{}</style>" == "A&B"
#[tokio::test] async fn search_finds_html_text_not_markup() // query "div" finds nothing in "<div>hello</div>", query "hello" finds it with kind "html"
#[tokio::test] async fn rename_html_keeps_kind_and_makes_no_history() // b.html → sub/b2.html ok, .history has nothing; b.html → b.md is 400
#[tokio::test] async fn delete_pdf_goes_to_trash_without_history() // mobile feature only
#[tokio::test] async fn read_html_as_note_is_415()
```

- [ ] **Step 2:** Run `cargo test --locked notes::` (both features). Expected: FAIL.
- [ ] **Step 3:** Implement. `scan_markdown_files` becomes `scan_library_files` (one walk, same limits); every caller that needs only notes (stats, links, history pruning) filters `kind == Md` so desktop stats/links stay identical.
- [ ] **Step 4:** Run both feature test suites. Expected: PASS, existing counts unchanged plus the new tests.
- [ ] **Step 5: Commit** `feat(server): html and pdf files in the library`.

---

### Task 4: Sandboxed HTML view route

**Files:**
- Create: `rust-server/src/htmlview.rs`
- Modify: `rust-server/src/server.rs` (routes, middleware exemptions, `AppState.view_tickets`)

**Interfaces:**
- Produces:
  - `POST /api/view/html?path=<rel>` (token required) → `{"url": "/view/<ticket>/<url-encoded file name>"}`. Ticket = 32 random hex chars, stored with `(folder_abs, created)`, valid 10 minutes, at most 64 live tickets (oldest dropped). Registered with `applog::register_one_time_secret`.
  - `GET /view/<ticket>/<rel path inside that folder>` (no token, no cookie; the ticket is the authority): serves only files under the ticket's folder (normal segment checks, no symlinks, no `..`), HTML as `text/html; charset=utf-8`, images (`png jpg jpeg gif webp svg avif`), `css`, `js`, fonts; anything else 404. Expired/unknown ticket → 401 page text "이 화면은 만료되었습니다. 파일을 다시 열어 주세요. / This view has expired. Open the file again."
  - Response headers for every `/view/` response (replace, not `or_insert`):
    - `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' http://127.0.0.1:<port>/view/<ticket>/; style-src 'unsafe-inline' http://127.0.0.1:<port>/view/<ticket>/; img-src data: blob: http://127.0.0.1:<port>/view/<ticket>/; font-src data: http://127.0.0.1:<port>/view/<ticket>/; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors http://127.0.0.1:<port>`
    - no `X-Frame-Options` (CSP `frame-ancestors` governs), `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`.
  - Middleware: `/view/` is outside `/api/`, so the token and cross-site checks don't apply; the Host check still does. `serve_spa` must not treat `/view/…` as the SPA.
  - The app CSP gains `frame-src 'self'` explicitly (today implied by `default-src 'self'`).

- [ ] **Step 1: Write failing tests** in `htmlview.rs`:

```rust
#[tokio::test] async fn ticket_serves_file_and_same_folder_image()
#[tokio::test] async fn ticket_refuses_parent_and_other_folders() // "/view/<t>/../x.md" and a sibling folder file → 404
#[tokio::test] async fn ticket_expires_after_ten_minutes() // inject a clock: created = now − 601 s → 401
#[tokio::test] async fn view_response_headers_are_locked_down() // CSP contains "sandbox allow-scripts", "connect-src 'none'", "frame-ancestors http://127.0.0.1:<port>"; no X-Frame-Options
#[tokio::test] async fn view_route_allows_cross_site_but_api_still_blocks() // Sec-Fetch-Site: cross-site → /view/<t>/img.png 200, /api/notes 403
#[tokio::test] async fn ticket_request_needs_token() // POST /api/view/html without token → 401
#[tokio::test] async fn markdown_files_are_not_served_by_view() // /view/<t>/note.md → 404
```

- [ ] **Step 2:** Run `cargo test --locked htmlview` (both features). Expected: FAIL.
- [ ] **Step 3:** Implement with a `Clock` trait or a `created: Instant` the test can backdate.
- [ ] **Step 4:** Run both suites. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): sandboxed html view route`.

---

### Task 5: Inbox and share helpers on the server

The Kotlin shell needs a safe way to put received files into the library without writing files itself in ways the server can't see.

**Files:**
- Create: `rust-server/src/inbox.rs` (`feature = "mobile"` only)
- Modify: `rust-server/src/server.rs` (route)

**Interfaces:**
- Produces:
  - `pub const INBOX_DIR: &str = "받은 파일";`
  - `pub fn unique_name(dir: &Path, wanted: &str) -> String`: returns `wanted`, or `stem (2).ext`, `stem (3).ext`… for the first free name (case-insensitive compare).
  - `pub fn import_file(root: &Path, src: &Path, wanted_name: &str) -> Result<String, String>`: creates `INBOX_DIR` if missing, sanitizes `wanted_name` with the strict new-name rules (invalid characters → `_`, unknown extension → refuse), copies with `create_new` (never overwrites), returns the library-relative path.
  - `pub fn import_text(root: &Path, title_hint: &str, text: &str) -> Result<String, String>`: writes a new `.md` (name from the first non-empty line, 40 chars max, else "공유한 글 / Shared text" with the date), `create_new`, LF line ends.
  - These are called from JNI (Task 7), not over HTTP: no new route.

- [ ] **Step 1: Write failing tests:** `unique_name_adds_counter`, `import_never_overwrites` (existing `a.pdf` stays byte-identical; copy lands as `a (2).pdf`), `import_refuses_unknown_extension` (`x.exe`), `import_text_names_from_first_line`, `import_sanitizes_names` (`a/b:c.md` → `a_b_c.md`).
- [ ] **Step 2:** Run `cargo test --locked --no-default-features --features mobile inbox`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): inbox import for received files`.

---

### Task 6: Review schedule and reading positions

**Files:**
- Create: `rust-server/src/review.rs` (`feature = "mobile"` only)
- Modify: `rust-server/src/notes.rs` (rename/move hook), `rust-server/src/trash.rs` (restore hook), `server.rs` (routes)

**Interfaces:**
- Produces:
  - File `<data_dir>/review.json` (atomic write, `REVIEW_LOCK`): `{"version":1,"items":{<rel>:{"added":"YYYY-MM-DD","last":"YYYY-MM-DD","step":0..5,"missing_since":null|"YYYY-MM-DD"}},"positions":{<rel>:{"opened":"YYYY-MM-DD","pos":f64 0..1,"page":u32|null,"missing_since":…}}}`. Unreadable file → keep it aside as `review.json.broken-<time>`, start empty, `applog::warn`.
  - Dates come from the client as `today` (the phone's local date); the server never reads the clock for scheduling.
  - `pub const INTERVALS: [u32; 6] = [1, 3, 7, 14, 30, 60];`
  - `pub fn due_date(item: &Item) -> NaiveDate` = `last + INTERVALS[step]`.
  - `pub fn rate(item: &mut Item, rating: Rating, today: NaiveDate) -> bool` (returns false when the item is removed): `Remember` → `step = min(step + 1, 5)`, `last = today`; `Fuzzy` → `step = step.saturating_sub(2)`, `last = today`; `Know` → remove.
  - `GET /api/review?today=YYYY-MM-DD` → `{"due":[{path, kind, days_since_last, due}], "all":[…], "missing":[…]}`; first marks entries whose file is gone (`missing_since = today` if unset), clears `missing_since` for files that are back (schedule continues), drops entries missing for > 30 days. `due` = not missing and `due_date <= today`, sorted by `due_date` then path.
  - `PUT /api/review/item {path, today}` (add, idempotent), `DELETE /api/review/item?path=`, `POST /api/review/rate {path, rating: "remember"|"fuzzy"|"know", today}`.
  - `GET /api/positions` → map; `PUT /api/positions {path, pos, page, today}` (sets `opened = today`). Same missing rule on GET.
  - `pub fn on_move(data_dir: &Path, from: &str, to: &str)` called after a successful note/file rename or move (same `SAVE_LOCK` section) and after trash restore to a new name; moves both the review item and the position. Deleting to trash does nothing (the entry turns "missing" and can come back on restore).

- [ ] **Step 1: Write failing tests:**

```rust
#[test] fn remember_walks_the_intervals() // added 2026-01-01: due 01-02; remember → step1 due last+3; … step5 → +60; remember at step5 stays +60
#[test] fn fuzzy_goes_back_two_steps_floor_one_day() // step3 → step1; step1 → step0 (1 day)
#[test] fn know_removes()
#[tokio::test] async fn due_list_sorted_oldest_first()
#[tokio::test] async fn missing_entry_kept_30_days_then_dropped() // file removed: today → missing; today+30 still listed; today+31 gone
#[tokio::test] async fn reappearing_file_resumes_schedule() // missing then back on day 10 → step/last unchanged, missing_since null
#[tokio::test] async fn rename_moves_review_and_position() // PATCH /api/note rename → entry under the new path
#[tokio::test] async fn broken_review_file_is_kept_aside()
```

- [ ] **Step 2:** Run `cargo test --locked --no-default-features --features mobile review`. Expected: FAIL.
- [ ] **Step 3:** Implement with `chrono::NaiveDate` (already a dependency).
- [ ] **Step 4:** Run both feature suites. Expected: PASS (desktop suite unaffected).
- [ ] **Step 5: Commit** `feat(server): review schedule and reading positions`.

---

### Task 7: Android JNI entry point and APK-side Rust build (needs Task 0 approval)

**Files:**
- Create: `rust-server/src/android.rs` (`#[cfg(target_os = "android")]`)
- Modify: `rust-server/Cargo.toml` (`[lib] crate-type = ["rlib", "cdylib"]`; `[target.'cfg(target_os = "android")'.dependencies] jni = { version = "=0.21.x", default-features = false }` with the version Task 0 approved)
- Create: `scripts/android/build-rust.sh` (builds `libmtl.so` for `aarch64-linux-android` with the NDK clang from `$ANDROID_NDK_HOME`, API 29, `--release --no-default-features --features mobile`, copies to `android/app/src/main/jniLibs/arm64-v8a/libmtl.so`)

**Interfaces:**
- Produces (Kotlin class `com.mytinylibrary.app.NativeServer`, `external` functions):
  - `start(dataDir: String, notesDir: String, notesFallback: Boolean): String` → JSON `{"port":n,"code":"…"}` or `{"error":"…"}`. Starts once per process (a second call returns the running port with a fresh code). Runs the tokio runtime on its own thread; panics are caught at the JNI boundary and become `{"error":…}` (the panic hook already logs them).
  - `newLaunchCode(): String` → a fresh one-time code, or `""` if not started.
  - `importFile(srcPath: String, wantedName: String): String` → `{"path":"받은 파일/…"}` or `{"error":…}` (calls `inbox::import_file` with the current notes root).
  - `importText(title: String, text: String): String` → same shape (`inbox::import_text`).
  - Symbol names `Java_com_mytinylibrary_app_NativeServer_<name>`.

- [ ] **Step 1:** Write `build-rust.sh` and run it in CI only (Task 14's workflow); on the Mac, check the Android code compiles: `rustup target add aarch64-linux-android` is part of the approved list; `cargo check --target aarch64-linux-android --no-default-features --features mobile --lib` (no linking needed for `check`).
- [ ] **Step 2:** Unit-test the JSON shaping helpers (host-testable, in `mobile.rs`): `start_result_json_ok`, `start_result_json_error`, `start_twice_returns_same_port` (calls `run_mobile` twice through the same `OnceLock`).
- [ ] **Step 3:** Run `cargo test --locked --no-default-features --features mobile mobile::`. Expected: PASS.
- [ ] **Step 4: Commit** `feat(server): android jni entry`. Open **PR A** (Tasks 0–7) after the user approves pushing.

---

### Task 8: Frontend mode switch, API client and phone layout frame

**Files:**
- Modify: `frontend/src/main.tsx` (after the token: `getCapabilities()`; `mobile ? lazy(() => import('./mobile/MobileApp')) : App`)
- Modify: `frontend/src/api/client.ts` (new calls below)
- Create: `frontend/src/mobile/MobileApp.tsx` (screen stack, back handling, settings)
- Create: `frontend/src/mobile/nav.ts` (pure screen-stack logic)
- Create: `frontend/src/mobile/bridge.ts` (talks to the shell)
- Create: `frontend/src/mobile/mobile.css` (phone-only rules, imported by `MobileApp` only)
- Create: `frontend/tests/mobileNav.test.ts`
- Modify: `frontend/src/i18n/ko.ts`, `en.ts` (`mobile.*` block)

**Interfaces:**
- Consumes: `/api/capabilities` (Task 2), `NoteSummary.kind` (Task 3).
- Produces:
  - `getCapabilities(): Promise<Capabilities>`; `getHtmlViewUrl(path): Promise<string>`; `getReview(today)`, `addReview(path, today)`, `removeReview(path)`, `rateReview(path, rating, today)`, `getPositions()`, `putPosition(p)`; `localToday(): string` (phone local `YYYY-MM-DD`).
  - `type Screen = {kind:'library'; folder?: string} | {kind:'reader'; path: string; fileKind: 'md'|'html'|'pdf'} | {kind:'edit'; path: string} | {kind:'search'} | {kind:'settings'} | {kind:'trash'} | {kind:'history'; path: string}`.
  - `nav.ts`: `push(stack, s)`, `back(stack): {stack, handled: boolean}` (handled false only when the stack is the library root), `replaceTop`.
  - `bridge.ts`: `window.mtlBack = () => boolean` (shell asks; true = handled in the app); `window.mtlOpen = (path: string) => void` (shell opens a received file); `openPdf(path)` and `setKeepScreenOn(on)` navigate the top frame to `mtl://pdf?path=<enc>` / `mtl://keep-screen-on?on=1|0` (the shell intercepts); outside the shell (`!navigator.userAgent.includes('MTLAndroid')`) `openPdf` shows "PDF는 휴대폰 앱에서 열립니다 / PDFs open in the phone app".
  - Settings keys (synced by ui-state): `studymd_mobile_text_size` (`s|m|l|xl`, default `m`), `studymd_mobile_line_spacing` (`1.5|1.75|2`, default `1.75`), `studymd_mobile_keep_screen_on` (`0|1`, default `0`), `studymd_mobile_forgotten_card` (`0|1`, default `1`); theme and language use the existing keys.

- [ ] **Step 1: Write failing tests** `mobileNav.test.ts`: back from edit → reader; back from reader → library; back at library root → `handled:false`; back from a library subfolder → parent folder.
- [ ] **Step 2:** Run in Docker (`node:22-alpine`, volume `studymd-nm`): `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement. The desktop bundle must not import anything under `src/mobile/` statically (check: `grep -l "mobile-app" dist/assets/index-*.js` is empty; put `data-testid="mobile-app"` on the root).
- [ ] **Step 4:** `npm test && npm run build`. Expected: PASS; initial desktop JS within +2 KB of v1.0.8.
- [ ] **Step 5: Commit** `feat(frontend): phone mode switch and screen stack`.

---

### Task 9: Library home, folders, search, settings

**Files:**
- Create: `frontend/src/mobile/LibraryScreen.tsx`, `SearchScreen.tsx`, `SettingsScreen.tsx`, `FileRow.tsx`
- Create: `frontend/src/mobile/forgotten.ts` + `frontend/tests/forgotten.test.ts`

**Interfaces:**
- Consumes: Task 8 API and nav; `listNotesInfo`, `listFolders`, `searchNotes`, `getDiagnostics`.
- Produces:
  - Home order: search field (opens SearchScreen), "오늘 다시 볼 노트 (n) / Today's review (n)" card (Task 12 fills it; hidden when 0), forgotten-note card, "최근 연 노트 / Recently opened" (top 10 by `positions[path].opened`, newest first), "폴더 / Folders" then files of the current folder (folders first, A→Z by `localeCompare`). File icons by kind.
  - Notes-folder banner when `notes_fallback` (text names the actual folder) or when `/api/notes` is 503 (reuse `notesFolderProblem`).
  - `pickForgotten(files: NoteSummary[], positions: Record<string,{opened:string}>, today: string, shownOn: string|null): string|null` — candidates: last opened ≥ 90 days ago, or never opened and `updated_at` ≥ 90 days ago; none if `shownOn === today` was already used for a different day's pick (store `studymd_mobile_forgotten_shown = {day, path}`, same day → same path); choice = candidate at index `hash(today) % n` over candidates sorted by path.
  - Settings: theme, text size, line spacing, keep screen on, forgotten card, notes folder (read-only + explanation), language, About (version, "진단 정보 복사 / Copy diagnostic info").

- [ ] **Step 1: Write failing tests** `forgotten.test.ts`: none under 90 days; never-opened old file is a candidate; same day returns the same path; next day may change; turned-off setting handled by caller (not tested here).
- [ ] **Step 2:** `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement screens. Rows ≥ 44 px tall; long-press or a "⋯" button opens the file action sheet (Task 11 fills actions).
- [ ] **Step 4:** `npm test && npm run build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(frontend): phone library, search and settings`.

---

### Task 10: Reader (Markdown, HTML, PDF hand-off) and reading positions; desktop HTML viewer

**Files:**
- Create: `frontend/src/mobile/ReaderScreen.tsx`
- Create: `frontend/src/components/HtmlViewer.tsx` (shared by desktop and phone)
- Create: `frontend/src/utils/htmlFit.ts` + `frontend/tests/htmlFit.test.ts`
- Modify: `frontend/src/components/Sidebar.tsx`, `frontend/src/App.tsx` (desktop: `.html` rows open `HtmlViewer` in the workspace area, read-only; search results with `kind: 'html'` likewise)

**Interfaces:**
- Consumes: `getHtmlViewUrl`, `getNote`, `getPositions`/`putPosition`, `RichMarkdown` (reading mode props as desktop preview, wiki links via `utils/wikiLink.ts`, note links via `resolveNoteLink` → `push({kind:'reader'})`), `bridge.openPdf`.
- Produces:
  - `HtmlViewer({path}: {path: string})`: fetches a ticket URL, renders `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src={url}>`; on 401 from a reload it fetches a new ticket once; shows the "인터넷이 필요한 부분은 보이지 않을 수 있어요 / Parts that need the internet may not show" note once per file.
  - `fitScale(contentWidth: number, viewWidth: number): number` = `min(1, viewWidth / contentWidth)`; the phone viewer wraps the iframe in a container scaled by this at first open (content width read from the iframe's `load` + a fixed probe width of 1024 px when the document declares no viewport) and allows pinch zoom on the container.
  - Reader top bar: back, title, ⭐ (add/remove review), ✏️ (md only → `push({kind:'edit'})`), ⋯ (earlier versions [md], trash, info). Body font size/line spacing from settings.
  - Position: saved as scroll fraction 1 s after scrolling stops and on leaving; restored after first render. PDF: tapping opens `mtl://pdf` and the reader screen is not pushed.

- [ ] **Step 1: Write failing tests** `htmlFit.test.ts`: `fitScale(1024, 400) ≈ 0.39`, `fitScale(300, 400) === 1`, `fitScale(0, 400) === 1`.
- [ ] **Step 2:** `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement. The reader never calls `saveNote`.
- [ ] **Step 4:** `npm test && npm run build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(frontend): phone reader and sandboxed html viewer`.

---

### Task 11: Edit screen and file actions

**Files:**
- Create: `frontend/src/mobile/EditScreen.tsx`, `FileActions.tsx`, `FolderPicker.tsx`, `TrashScreen.tsx`
- Create: `frontend/src/mobile/editToolbar.ts` + `frontend/tests/editToolbar.test.ts`

**Interfaces:**
- Consumes: `MarkdownEditor` (no wiki-link completion, no drop spot UI), `SaveQueue`, `DraftJournal` + `serverDraftStore` + IndexedDB store, `toEditorText`, `reloadKeepingText`, `keepBothKeepingText`, `findRecoverable` + `DraftRecoveryModal`, `createNote`, `createFolder`, `renameNote`, `deleteNote`, `listTrash`/`restoreTrashItem`, `HistoryModal` (restore only).
- Produces:
  - Autosave as desktop: 1 s after typing stops and on leaving; conflict (409) → sheet with "다시 불러오기 / Reload" and "둘 다 남기기 / Keep both" using the existing helpers; drafts journal every 2 s while modified.
  - Toolbar actions as pure text edits: `toggleBold(text, sel)`, `toggleList(text, sel)`, `cycleHeading(text, sel)` (none → `#` → `##` → `###` → none) returning `{text, sel}`; undo uses the editor's history.
  - File actions sheet: new note (in current folder), new folder, rename, move (FolderPicker over `listFolders`, result = `renameNote(path, folder + '/' + basename)`), delete to trash, and Trash screen with restore. HTML/PDF rows get rename/move/delete only.

- [ ] **Step 1: Write failing tests** `editToolbar.test.ts`: bold wraps and unwraps a selection; list adds `- ` to every selected line and removes it when all have it; heading cycles on the cursor line; empty selection bold inserts `****` with the cursor in the middle.
- [ ] **Step 2:** `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test && npm run build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(frontend): phone edit screen and file actions`.

---

### Task 12: Review UI and phone-size browser check

**Files:**
- Create: `frontend/src/mobile/ReviewCard.tsx`, `ReviewBar.tsx`
- Create: `e2e/mobile/run.sh`, `e2e/mobile/browser_check.py` (Docker Playwright `sj-monolith-test:py312-node`, Chromium 393×851 with touch, host server `mtl-mobile-host`, notes fixture with CRLF+BOM note, an HTML file with an image, inline script and a `fetch('https://example.com')`, and a PDF)
- Modify: `docs/manual-checks.md` (phone section)

**Interfaces:**
- Consumes: review API (Task 6), nav, reader.
- Produces:
  - Home card lists due items (oldest due first, "n일 전에 봤어요 / Last seen n days ago"); missing entries greyed with "파일을 찾을 수 없음 / File not found".
  - Opening a due item from the card shows `ReviewBar` at the bottom of the reader with the three rating buttons (exact copy from Global Constraints); after a rating the next due item opens, or the library when none are left.

- [ ] **Step 1: Write the browser check** with these named cases:
  - `phone_layout_has_no_small_targets` (every button/link ≥ 44×44 px in library, reader, edit)
  - `open_and_back_sends_no_put` (open the CRLF/BOM note in reader and editor, go back; no `PUT /api/note` seen)
  - `html_sandbox_blocks_network_and_token` (inline script runs and changes text; `fetch` fails; `parent.document` throws; `sessionStorage` of the app is unreachable; image loads)
  - `review_flow` (add, set `today` via page clock to the due day, rate remember → item leaves today's list; rate know → gone)
  - `back_order` (edit → reader → library; `window.mtlBack()` returns false at the root)
  - `rename_keeps_review` (rename a starred note from the action sheet; it stays in the review list)
- [ ] **Step 2:** `bash e2e/mobile/run.sh`. Expected: all cases PASS (run until they do; fix the code, not the checks).
- [ ] **Step 3:** Also run the existing desktop checks that touch the list and preview: `e2e/note-safety/run.sh`, `e2e/history/run.sh`, `e2e/drop-pin/run.sh`. Expected: PASS.
- [ ] **Step 4: Commit** `feat(frontend): phone review mode and browser check`. Open **PR B** after the user approves pushing.

---

### Task 13: Kotlin shell (needs Task 0 approval)

**Files:**
- Create: `android/settings.gradle.kts`, `android/build.gradle.kts`, `android/gradle.properties`, `android/gradle/wrapper/*` (wrapper version and SHA-256 from Task 0)
- Create: `android/app/build.gradle.kts` (`namespace = "com.mytinylibrary.app"`, `minSdk = 29`, `targetSdk` = the level Task 0 recorded, `abiFilters += "arm64-v8a"`, `versionName` from `rust-server/Cargo.toml`, `versionCode = major*10000 + minor*100 + patch`, minify on with the default R8 rules, no dependencies beyond the Kotlin stdlib)
- Create: `android/app/src/main/AndroidManifest.xml`
- Create: `android/app/src/main/java/com/mytinylibrary/app/{MainActivity.kt, NativeServer.kt, ServerSession.kt, Storage.kt, PdfActivity.kt, ShellUrls.kt}`
- Create: `android/app/src/test/java/com/mytinylibrary/app/{ShellUrlsTest.kt, ServerSessionTest.kt, StorageTest.kt}` (JVM tests, no Android classes in the tested code)
- Create: `android/app/src/androidTest/java/com/mytinylibrary/app/SmokeTest.kt` (instrumentation: launches, sees `data-testid="mobile-app"` via `evaluateJavascript`)

**Interfaces:**
- Consumes: `NativeServer` JNI (Task 7), `bridge.ts` contract (Task 8).
- Produces:
  - Manifest: `INTERNET` (localhost only in practice), `MANAGE_EXTERNAL_STORAGE`, `READ_EXTERNAL_STORAGE` (`maxSdkVersion="32"`) and `WRITE_EXTERNAL_STORAGE` (`maxSdkVersion="29"`, with `requestLegacyExternalStorage`); `usesCleartextTraffic` only for `127.0.0.1` via a network security config; intent filters `VIEW` for `text/markdown`, `text/html`, `application/pdf` and `.md/.markdown/.html/.htm/.pdf` paths, `SEND` for `text/plain` and those types; `android:allowBackup="false"`.
  - `Storage.notesDir(allFilesGranted: Boolean, externalFilesDir: File, documentsDir: File): Pair<File, Boolean>` → (`Documents/MyTinyLibrary`, false) or (app-specific folder, true).
  - `ShellUrls.classify(url: String, isMainFrame: Boolean, port: Int): Action` with `Action = InApp | Pdf(path) | KeepScreenOn(on) | External(url) | Block`: our origin → `InApp`; `mtl://pdf` / `mtl://keep-screen-on` only when `isMainFrame` (else `Block`); `http(s)` elsewhere → `External` (system browser); everything else `Block`.
  - `ServerSession.urlForOpen(start: () -> String, newCode: () -> String): String` → `http://127.0.0.1:<port>/?launch=<code>`; when the WebView is recreated after the process died, `start` runs again and a fresh code is used.
  - WebView settings: JavaScript on, `allowFileAccess = false`, `allowContentAccess = false`, `mixedContentMode = NEVER_ALLOW`, no `addJavascriptInterface`, user agent suffix `MTLAndroid/<version>`, `WebView.setWebContentsDebuggingEnabled` only in debug builds. Back: `evaluateJavascript("window.mtlBack ? window.mtlBack() : false")`, `"true"` → stay, else `finish()`. Received file: copy the `content://` stream to `cacheDir`, call `NativeServer.importFile`, then `evaluateJavascript("window.mtlOpen(<JSON string>)")`; shared text → `importText`. First start without permission: a plain dialog explaining "모든 파일 접근" with "설정 열기 / Open settings" and "나중에 / Later".
  - `PdfActivity`: `PdfRenderer` over a `ParcelFileDescriptor` of the file (the `path` from `mtl://pdf` is joined to the notes folder and must still be inside it after `canonicalFile`, else the screen closes with "열 수 없는 파일입니다 / This file can't be opened"), a vertical list of lazily rendered page bitmaps at screen width × zoom, pinch zoom 1–4×, "페이지 이동 / Go to page", opens at the page it is given (`page` query parameter, from positions). Kotlin has no API token, so it does not save the position itself: on close it returns `{path, page}` to `MainActivity`, which calls `evaluateJavascript("window.mtlPdfClosed(<json>)")`, and the frontend saves it with `putPosition`.
  - Status bar and navigation bar colours follow the system light/dark setting; the WebView's `prefers-color-scheme` follows the system (no algorithmic darkening).

- [ ] **Step 1: Write failing JVM tests:** `ShellUrlsTest` (subframe `mtl://pdf` is `Block`; `https://example.com` is `External`; `javascript:` and `intent:` are `Block`; our port's origin is `InApp`, another port is `External`), `ServerSessionTest.reopenAfterRestartUsesFreshCode`, `StorageTest` (granted → Documents path; refused → app folder + fallback flag).
- [ ] **Step 2:** Run in CI (`./gradlew testDebugUnitTest`) through Task 14's workflow on the PR. Expected first run: FAIL.
- [ ] **Step 3:** Implement. Add `window.mtlPdfClosed` to `bridge.ts` (saves `{path, page}` with `putPosition`).
- [ ] **Step 4:** CI: `testDebugUnitTest` PASS, `assembleDebug` PASS, emulator `SmokeTest` PASS.
- [ ] **Step 5: Commit** `feat(android): kotlin shell`.

---

### Task 14: Android workflow, signing and release attachment

**Files:**
- Create: `.github/workflows/android.yml`
- Create: `docs/android-signing.md` (modelled on `docs/plugin-index-signing.md`)
- Modify: `scripts/` version bump helper, if any, to also feed `versionName` (or read Cargo.toml in Gradle as in Task 13)

**Interfaces:**
- Produces:
  - Triggers: `pull_request` (paths `android/**`, `rust-server/**`, `frontend/**`, the workflow) → build frontend, `build-rust.sh`, `testDebugUnitTest`, `assembleDebug`, emulator smoke test (GitHub's Linux runners are x86_64, so the test job also builds an `x86_64-linux-android` `.so` and a debug APK with both ABIs; the release APK stays arm64-v8a only; emulator API 29 x86_64 with KVM), APK size gate (fail if `> 15 MB`).
  - `push` tags `v*` → same build, `assembleRelease` signed with secrets `ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`; missing secrets → fail before building; wait for the release that `release.yml` creates (poll `gh release view v<ver>` up to 30 min), then upload `MyTinyLibrary-<ver>-android.apk` and append its line to `SHA256SUMS` (download, append, re-upload with `--clobber`).
  - Permissions: `contents: read` for PRs, `contents: write` only in the upload job.
  - `docs/android-signing.md`: create the keystore once (`keytool -genkeypair -v -keystore ~/.config/mtl-android-signing/release.jks -alias mtl -keyalg RSA -keysize 4096 -validity 36500`), back it up, put the four secrets in with `gh secret set` (as the personal account), and what happens if it is lost.

- [ ] **Step 1:** Write the workflow; run it on the PR. Expected: all PR jobs green, APK artifact ≤ 15 MB.
- [ ] **Step 2:** Run a manual `workflow_dispatch` build without secrets to confirm the release path stops with the "secrets missing" message.
- [ ] **Step 3: Commit** `ci(android): build, test and attach the apk`.

---

### Task 15: Manual checks, docs and PR C

**Files:**
- Modify: `docs/manual-checks.md` (real-phone section: install from APK, permission dialog both ways, USB copy into the folder and see it after pull-to-refresh, open with / share from Files and a chat app, PDF zoom and page jump, dark mode, keep screen on, back gesture, app killed in background then reopened, review over two days, half-copied folder)
- Modify: `README.md`, `README.en.md` (Android section: what it does and doesn't, install from APK, "unknown apps" permission, notes folder)
- Modify: `CLAUDE.md` 알아둔 함정 (feature split; `/view/` is outside `/api/` on purpose; mobile builds have no `/api/settings`; review dates come from the client)

- [ ] **Step 1:** Write the docs.
- [ ] **Step 2:** Full local run: `cargo test --locked` (both features), `npm test && npm run build` in Docker, `e2e/mobile/run.sh`.
- [ ] **Step 3: Commit** `docs: android reader checks and readme`. Open **PR C** after the user approves pushing. Release (version bump, keystore secrets, `v*` tag) is a separate, later user decision.

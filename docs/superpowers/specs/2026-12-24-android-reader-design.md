# My Tiny Library for Android: a study-material reader (design, 2026-12-24)

## Why
My Tiny Library is a desktop and laptop app for studying with AI on Markdown notes. The user wants their study materials with them when they are away from the computer, so they can **read them again and keep reviewing**. Studying with AI stays on the desktop app on purpose.

They already compared the mobile app with the Gemini Android app. A phone app built around AI chat would add nothing over it and would be clumsier. So the phone app is a different product:

> **A pocket study library: open the study notes you made (Markdown, HTML, PDF) comfortably anywhere, and get them back in front of you at the right time (review mode).**

The phone app is mostly used to re-read old notes and to review them.

## Goals
- Android only (decided: no iPhone, because Apple distribution costs money and the user declined paid certificates).
- **Reading comes first.**
  - Markdown looks the same as on the desktop: math, code, `[[wiki links]]`, tables.
  - HTML files open inside the app: fit to width, pinch to zoom, simple scripts allowed in isolation.
  - PDFs open inside the app.
- A library home: recently opened notes (each remembers where you stopped reading), folders, and search (Markdown and HTML text).
- **Reading mode:** large text, line spacing and dark mode; reading position is remembered.
- **Basic editing of Markdown:** a separate edit screen, switched from the reading screen.
- The safety nets from v1.0.7 still apply: no silent rewrite, conflict protection, earlier versions (restore only), Trash, the unsaved-text journal.
- **Review mode** (spec below).
- "Open with My Tiny Library" from a file manager, and "Share → My Tiny Library" (shared text becomes a new note).
- Installable from a downloaded APK. The APK is built by GitHub Actions; nothing heavy is installed on the Mac.

## Non-goals (first version)
These are out of scope:
- AI of any kind: chat, voice, API keys, web search.
- Plugins: no index, no install, no plugin loader.
- Sync with the desktop app. The user moves Markdown and HTML files by hand, the way Obsidian works without paid Sync.
- Graph, backlinks panel, stats, side-by-side edit and preview, drop spots, the version diff view.
- PDF text selection, search or links (decided).
- Editing HTML or PDF.
- iPhone, tablets-specific layouts, Play Store publishing.

## Anti-goals (failure even if it "works")
- The app feels like a cramped desktop page: tiny targets, side panels, hover-only actions.
- A study HTML file can read the app's token or notes, reach the network, or navigate the app away.
- Opening a note changes the file. The same rule as desktop: notes are the user's files, and the app never touches them silently.
- The app grows heavy. Target: APK at most about 15 MB (arm64), and the library shown within about 1 s of a warm start.
- Notes end up somewhere the user can't reach with a file manager or over USB.

## Approaches considered
| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | A thin Android shell (Kotlin) starts the existing Rust server in-process (a shared library built for Android) and shows the existing React frontend in a WebView. | It reuses the server's note safety, history, trash, drafts, launch and token security, and the same frontend as the desktop, so improvements reach both. It needs a small amount of Kotlin and an Android build. A localhost port exists on the phone; PR 5's one-time launch code and per-tab token protect it. |
| B | Tauri 2 mobile | It has richer native plugins and no port if we switch to its IPC. But it means many new crates, and the IPC rewrite would split the frontend from the desktop. Kept as the server, it adds little over A. |
| C | A PWA | It has no server, so notes wouldn't be real files and all server logic would have to be rewritten. It breaks the "move files by hand" model. |

The user chose A after a usability comparison: screen smoothness is the same in A and B because both render in Android WebView.

## Decided details

### Build and packaging
- **Server build.** The Rust server builds for `aarch64-linux-android` as a `cdylib`. Kotlin calls it through JNI to start it on a free localhost port, and gets back the port and a fresh one-time launch code. AI, audio, plugins, presence, the idle-exit heartbeat and launch-browser code are compiled out with Cargo features, so the desktop build is unchanged and the Android build is smaller and has less attack surface.
- **The Kotlin shell.** A single Activity with a WebView. The shell handles:
  - opening `http://127.0.0.1:<port>/?code=…`
  - the back gesture, going back in the app first and only then leaving the app
  - status bar and dark mode following the system
  - keeping the screen on while reading (optional setting)
  - file-open intents (`.md`, `.markdown`, `.html`, `.htm`, `.pdf`)
  - share intents (text, and a single file)
  - the PDF screen
- **APK build and signing.** A GitHub Actions workflow builds the APK (arm64-v8a only). The release APK is signed with a keystore whose secrets live in GitHub Actions secrets. The user generates the keystore once; the procedure is the same as for the plugin signing key. Android needs the same key for every update.
- **Android version.** The minimum is Android 10 (API 29). The target is the current API level required for sideloaded installs.

### Where notes live
- The notes folder is `Documents/MyTinyLibrary` in shared storage, so it can be seen in the Files app and over USB.
- On Android 11 and later this needs "All files access" (`MANAGE_EXTERNAL_STORAGE`). The app asks for it once on first start, with a plain explanation. This is my call: SAF tree URIs aren't usable from Rust `std::fs`, and app-private folders are hard to reach over USB on Android 11+. It is fine for sideloaded APKs. Play Store publishing is a non-goal.
- If permission is refused, the app falls back to its app-specific folder and the banner explains where files are.
- App data stays in app-private storage: settings, review data, drafts, logs and the history index. Note history `.history` and `.trash` stay inside the notes folder, as on the desktop.

### Viewing formats
- **Markdown.** The existing renderer (`RichMarkdown`) in reading mode.
- **HTML.** Rendered in an `<iframe sandbox="allow-scripts">` without `allow-same-origin`, so it gets an opaque origin and can't read the token, cookies, sessionStorage or the API.
  - The server serves the file with a strict CSP:
    - no network: `default-src 'none'; connect-src 'none'`
    - inline scripts and styles allowed
    - images only as data/blob or from the note's own folder through a read-only file route
    - `form-action 'none'`, `frame-ancestors 'self'`
  - No popups, no top navigation and no modals: the sandbox flags simply leave them out.
  - Paper-sized pages are scaled to the screen width at first open; pinch to zoom.
  - What works: footnote popups, tabs, show/hide panels, and any script that stays inside the file. What doesn't: anything needing the internet, such as CDN fonts and libraries. That part simply doesn't load.
- **PDF.** Opened with Android's built-in `PdfRenderer` in a native screen: pages rendered lazily as bitmaps, pinch zoom and page jump. It adds no APK size. Text select and search are not available (decided).
- **Search.** Covers Markdown and the visible text of HTML (tags and scripts stripped). PDFs are listed by name only.
- **The desktop app.** It also gains the HTML viewer, because the frontend is shared. Nothing else changes there.

### Screens (phone layout)
```
Library (home)         →  Reader                         →  Edit (Markdown only)
 🔍 Search                 large text, dark mode             toolbar: bold, list, heading, undo
 Today's review (n)        ⭐ add to review / review buttons  Save happens as on desktop (autosave)
 Recently opened           ✏️ edit   ⋯ earlier versions, trash, info
 Folders
```
- One screen at a time. The back gesture goes Edit → Reader → Library.
- Touch targets are at least 44 px. There is no hover-only UI.
- Settings are short: theme, text size, line spacing, keep the screen on, the forgotten-note card on or off, the notes folder (read-only, with an explanation), language (Korean or English) and About (version, Copy diagnostic info).

### Review mode
- **Marking.** ⭐ "복습 목록에 넣기 / Add to review" on any Markdown, HTML or PDF file.
- **Schedule.** Intervals of 1, 3, 7, 14, 30 and 60 days, counted from the day the file was added or last reviewed. After 60 days it repeats every 60 days.
- **Rating a review.** After reading a due item, the user taps one of three buttons:
  - "😊 잘 기억나요 / I remember it": move to the next interval.
  - "🤔 가물가물해요 / A bit fuzzy": go back two steps, never below 1 day.
  - "✅ 이제 다 알아요 / I know it now": take it off the review list.
- **Home card.** "오늘 다시 볼 노트 (n)" lists due items, oldest due first, showing how many days since the last review. Missed days simply stay due; there is no penalty.
- **"Forgotten note" card.** It shows one note not opened in 90 days or more, at most once a day, and can be turned off in Settings.
- **Storage.**
  - Review data is kept in app data (a small JSON file keyed by the note's relative path), never inside the note file.
  - Renames and moves made in the app carry the entry along. A file that has disappeared is dropped from the list after a notice.
  - Review data stays on the phone; the desktop doesn't use it (decided).

### Security on the phone
- **The local port.** Other apps on the same phone can reach `127.0.0.1:<port>`. The PR 5 model applies:
  - The launch code is single-use and expires in 120 s.
  - Each tab keeps its own token in sessionStorage.
  - The cookie only lets the app load its pages and files.
  - Kotlin passes the code straight into the WebView URL. The code never leaves the process otherwise.
- **The WebView.**
  - JavaScript is on only for our origin.
  - There is no `addJavascriptInterface` beyond a minimal, origin-checked bridge, if one is needed at all.
  - File access from the WebView is off: `setAllowFileAccess(false)`, content access off.
  - Mixed content is blocked.
  - Links outside the app open in the system browser.
- **Out by construction.** No AI keys exist on the phone, because there is no AI code in the Android build.

## What we keep from the desktop
The whole notes server with its safety work: atomic saves, base_hash conflicts, CRLF/BOM preservation, history snapshots, trash, drafts, the redacting app log, error boundaries and the launch and token model. Its behaviour must not change on the desktop. All Android differences live behind Cargo features and a "mobile" frontend mode.

## Left to the builder
- The exact JNI surface (start, stop, port and code) and the Kotlin structure.
- The Gradle setup in the repo, pinned versions, and how the workflow installs the NDK. The Android SDK and NDK come preinstalled on GitHub runners; whatever gets installed beyond them goes through the install security gate.
- How the frontend detects mobile mode: a query flag or a server-provided capability.
- Responsive CSS details, the editor toolbar contents and the PDF screen UI, within the rules above.
- The tests:
  - Rust tests for the feature-gated build
  - frontend tests for mobile mode, the HTML sandbox route and review scheduling
  - a Playwright check of the mobile layout and the HTML sandbox, run in Chromium at phone size
  - whatever Android instrumentation test GitHub Actions can run (an emulator on Linux runners)
- Real-phone checks go in `docs/manual-checks.md`.

## Calls made after the builder check (mine, correctable)
- **HTML and PDF in the library.** They appear in lists, recents, search (HTML text only) and review. Rename, move and delete work for them as for notes, and delete goes to `.trash`. They never get `.history` snapshots, because the app never edits them; the trash copy is enough. This keeps PDFs from filling the 1 GB history cap.
- **Desktop.** The desktop list and search also show `.html` files, which open in the same sandboxed viewer. This is the same server code for both, so there is no feature split. PDF files are listed and opened on Android only (behind the Android feature); the desktop list is unchanged for PDFs.
- **Files from outside the library ("Open with", a shared file).** Kotlin copies the file into the `받은 파일/` (`Inbox/`) folder at the top of the library. On a name clash it adds ` (2)`, ` (3)` and so on, and never overwrites. Then it opens the copy. There is no in-place editing of outside files, so every save still goes through the server's safety path. Shared text becomes a new note in the same folder.
- **Files that go missing.** A review entry whose file is missing is kept as "파일을 찾을 수 없음" for 30 days and shown greyed out, so a half-finished USB copy doesn't wipe its history. If a file appears again at the same path, its schedule continues. After 30 days the entry is dropped. Reading positions follow the same rule.
- **Release.** The APK uses the same version number as the desktop. A separate workflow, `android.yml`, runs on the same `v*` tags and attaches `MyTinyLibrary-<ver>-android.apk` (plus its SHA256 line) to the same release. The plugin-index signature gate stays in `release.yml` only. The user creates the keystore once before the first release, with a guide like `docs/plugin-index-signing.md`. The key is kept in `~/.config/mtl-android-signing/` and in the Actions secrets. Losing it means users must uninstall to update.
- **HTML images.** The sandboxed frame has an opaque origin, so the cookie can't be relied on and the route must not be open. Instead, the HTML response is served at a per-render URL carrying a short-lived single-use token (`/api/view/html?t=…`). Images the file references from its own folder are served under the same token, and the token is valid only for that file's folder, for 10 minutes. Without a valid token the route returns 401.
- **File actions on the phone (decided by the user, 2026-12-24).** New note, new folder, rename, move to another folder (chosen with a folder picker), delete to trash, and restore from trash. They all use the existing server APIs and their safety paths. Review entries and reading positions follow renames and moves made in the app.

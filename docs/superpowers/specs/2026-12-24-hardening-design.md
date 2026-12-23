# Hardening after the v1.0.6 audit (2026-12-24)

## Why
The user asked for a full security and stability review and for reliability to go up "100x". Nobody can measure that, so these are the working goals:
- **No path loses a note.** This comes first.
- No security problem of High or above.
- Every fixed problem is pinned by a test.
- Mistakes can be undone: old versions, trash and unsaved drafts can be brought back.

The audit was done on main 408f071. The detailed reports, with item IDs, are kept out of git:
- `.superpowers/sdd/2026-12-24-hardening/stability.md` (S-H1…S-L10)
- `.superpowers/sdd/2026-12-24-hardening/security.md` (SEC-M1, SEC-L1…L6)

The user approved this order and split on 2026-12-24. Code signing of release binaries (SEC-L6) is out of scope: the user decided no paid certificates.

## Rules for every PR
- Users are non-developers with years of notes. When the choices are "refuse" or "lose text", always refuse and keep the text.
- New user-facing text goes in Korean and English: `frontend/src/i18n/ko.ts`/`en.ts`, and the server's `i18n::tr`.
- No new npm packages or Rust crates without the install security gate, which needs the user's approval. Prefer std and code the repo already has.
- Hidden folders inside the notes folder (`.trash`, the new `.history`) are skipped by the list, search, stats, links and graph, the same way `.trash` is today.
- Each PR adds tests: cargo, vitest and, where the behaviour lives in the browser, a Playwright check.

## PR 1: note safety (fix what silently changes or hides notes)
- **S-H1:** opening a note must not change it.
  - Keep the note's line ending (CRLF or LF) and its UTF-8 BOM. The editor works in LF; saving converts back.
  - `minimalChange` never splits a `\r\n` pair.
  - A note that wasn't typed in is never marked modified.
- **S-M1:** the conflict dialog gets a third choice, "Keep both".
  - My text goes to a new note `<name> (내 사본|my copy) n.md` next to the original. The other version stays where it was.
  - "Overwrite" and "Reload" stay, but whatever they throw away is first saved as a history copy. PR 2 builds the history; until it lands, PR 1 keeps the text the same way, so build the server-side helper here and let PR 2 reuse it.
  - When the window gets focus again, the open note is re-checked. If it changed on disk and has no unsaved edits, it reloads quietly. If it has unsaved edits, it shows the conflict dialog.
- **S-L1:** conflict detection also compares a content hash, not only mtime (FAT32 stores times in 2-second steps).
- **S-M3:** if the notes folder is missing, unreadable or falls back to another folder, the app shows a clear banner with the path and what to do. It never shows an empty library as if it were normal. It never creates a new empty folder in place of a configured folder that disappeared; it shows the banner instead.
- **S-L6:** one invalid field in settings.json drops only that field to its default, not every setting. The notes folder setting must survive.
- **S-L7:** a save from a window that loaded the note from a different notes folder is refused, not written into the wrong folder.
- **S-L2:** rename never overwrites an existing note: create with no-clobber semantics, and refuse with 409 if the target exists.
- **S-L8:** a read-only note opens read-only and says so. Saving it is refused with a clear message, never forced.

## PR 2: earlier versions and trash
- **S-H2:** automatic history in `<notes>/.history/<relative path>/<YYYYMMDD-HHMMSS>.md`. Inside the notes folder it moves and syncs with the notes.
  - Before an overwrite, a copy is taken at most once per note per 10 minutes.
  - A copy is always taken before a force overwrite, a conflict "Overwrite"/"Reload", a restore, a rename, a delete, or a plugin or AI write that replaces the whole note.
  - Pruning: keep 50 per note, delete copies older than 90 days, cap `.history` at 1 GB (oldest first). Never prune the newest copy of any history folder, even one with no note at its path (on a machine still syncing, notes can arrive after their history). A note's whole history is removed only when the user deletes it for good from the Trash (one item or "Empty trash"), and only where no note lives at that path and no other trash item refers to it.
  - A rename moves its history with it.
  - UI: a "Previous versions" panel for the open note lists times and sizes. It shows a version as a read-only preview with a difference view (simple line diff, no new package), and offers "Restore", which first copies the current text into history.
- **S-L10:** a Trash view lists deleted notes with their original paths. It offers "Restore" (to the original path, or with ` (복원됨|restored) n` if that path is taken) and "Empty trash" (asks first). Leftover temp files are cleaned in every folder, not only the top one.

## PR 3: unsaved text survives crashes
- **S-M6:**
  - Unsaved text of every open note is journaled every 2 s and on every failed save, to IndexedDB and to `<data_dir>/drafts/` through a small server API.
  - On start, if a draft is newer than the note on disk, a recovery prompt offers "Restore into the note" (history copy first), "Save as a new note" or "Discard".
  - A save that gets 404 (the note is gone) offers "Save as a new note" and keeps the text.
  - Drafts are deleted after a successful save of the same text, or when the user deals with them on the prompt. Deletes are conditional (only the named text, never another window's newer text).
  - Drafts never expire by age (a user may not open the app for weeks after a crash); only a cap of 200 drafts drops the oldest, and that is logged.
  - The prompt also has "Later": the draft stays and is asked about again at the next start or when that note is opened.

## PR 4: diagnosis
- **S-M5:**
  - A panic hook plus a rotating `<data_dir>/logs/app.log` (5 × 1 MB). Server warnings go there too, not to a console that doesn't exist on Windows.
  - Frontend `onerror`/`unhandledrejection` reach the server log through a small, rate-limited API.
  - An "진단 정보 복사 / Copy diagnostic info" button in About copies the version, OS, paths and the last 200 log lines.
  - No key, token or note text is ever written to the log; this is tested.
  - A React error boundary keeps one broken panel from blanking the app.
- **S-L4:** on Windows, report "access denied" as a permission problem, not as "another program is using the file".

## PR 5: security, low items
- **SEC-L1:** the launch secret is single-use and short-lived. A per-launch nonce is accepted once within 120 s (changed from 60 s in review: a cold browser start can take over a minute), and the long-lived secret is never put in the browser command line or URL.
- **SEC-L2:** the "already running" check is a challenge-response keyed on the secret in `instance.json`, not just a JSON health answer.
- **SEC-L3:** the session cookie value is separate from the API token. The page trades the one-time launch code at `POST /api/session` for the token (kept per tab in sessionStorage); the cookie alone never gives out the token and only lets note images and plugin files load.
- **SEC-L4:** `MTL_DEV` is honoured only in debug builds.
- **SEC-L5:** `npm ci --ignore-scripts` everywhere in CI and release. If esbuild needs its binary, use the package's documented no-script path, and prove it with the build.

## PR 6: the rest
- **SEC-M1:** sign the plugin index with ed25519.
  - The public key is built into the app; the private key is a GitHub Actions secret set by the user.
  - The app refuses an unsigned or badly signed index, and refuses downgrades.
  - Needs a crypto crate, so it goes through the install gate first.
  - The user must add the secret before the next plugin release.
- **S-M2:** notes whose names are legal on the disk but not in the app (`? : * " < > |`, Windows reserved names, top-level `Stats`/`Search`/`Folders`) can still be opened, renamed and deleted.
- **S-M4:** chat history and UI preferences survive a port change: keep them on the server, or under a stable key.
- **S-M7:** the idle exit uses a presence connection (SSE or WebSocket open = alive) instead of a 3-minute timer, so sleep, frozen tabs and Modern Standby don't kill a server whose window is still open.
- **S-L5:** plugin safe mode. If the page fails to start twice in a row after a plugin loaded, plugins start disabled with a banner, and a `?safe=1` start skips plugins.
- **S-L3, S-L9:** stats don't rescan the whole tree after every save, and blocking file-system work runs in `spawn_blocking`.

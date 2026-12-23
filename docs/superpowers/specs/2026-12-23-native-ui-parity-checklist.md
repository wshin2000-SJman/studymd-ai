# 전용 화면 기능 대조표 (웹 화면 기준, main 2e7ec81)

설계: `2026-12-23-native-ui-design.md`. 각 줄은 전용 화면에서 같은 결과가 나와야 한다. 파일 위치는 `frontend/src` 기준. PR이 줄을 끝내면 `[x]`로 바꾼다. (빌더용 목록이라 영어로 적는다.)

## 1. App shell
- [ ] Header 48 px: left-sidebar toggle, logo + title (opens About), LibraryRankBadge, 한/EN toggle, Settings, right chat toggle (App.tsx)
- [ ] Three panes: sidebar 256/288 px, workspace flex, chat 360/420 px
- [ ] Narrow window (<768 px): bottom tab bar Sidebar / Note / Chat, one pane at a time; picking a note or heading switches to Note
- [ ] Per-pane error boundary with Retry; workspace boundary resets on note change
- [ ] Settings load failure → fallback settings (provider gemini), default model label `gemini/gemini-2.5-flash`

## 2. Sidebar (Sidebar.tsx)
- [ ] Tabs "Notes (N)" / "TOC (N)"
- [ ] Tree from folders + note parents; folders sorted `localeCompare(ko)`, notes by `updated_at` desc; folders start expanded; indent 14 px/level
- [ ] Note row: name (+ folder path in search results), active highlight, hover Rename / Delete
- [ ] Inline rename: Enter submits (not while IME composing), Esc cancels, blur submits; empty/unchanged ignored; keeps parent folder
- [ ] Delete note confirm
- [ ] Folder row hover: "New note in folder" (expands folder), "Delete folder" (different confirm when it has notes, `recursive=true`)
- [ ] Toolbar: New note, New folder, Refresh; create form shows target folder; after create switch to Files tab, new folder expanded
- [ ] Drag note onto folder = move; "drop to root" zone only while dragging a note inside a folder; dropping on empty space = root; same parent = no-op
- [ ] Footer: "too many notes" warning when server truncated (`x-notes-truncated`), notes folder path with tooltip
- [ ] TOC: top-level ATX headings, 12 px/level indent, click jumps; empty hint
- [ ] Long lists stay smooth while typing (no re-layout of rows per key)

## 3. Search
- [ ] Name search: client side, case-insensitive substring on name or path, flat list with folder hints
- [ ] Content search: server `GET /api/notes/search?q=`, 260 ms debounce, trimmed, stale results cancelled; row = name, "Ln N", 2-line snippet; click opens note and jumps to the hit
- [ ] In-note search box: case-insensitive, counts up to 500 matches, `i/N`, prev/next; Enter next, Shift+Enter prev, Esc clears; works in edit/split (editor search) and preview (scroll hit to center, select it); resets on note switch
- [ ] Replace (edit/split); from preview switches to split (or edit when narrow <640 px)

## 4. Editor (MarkdownEditor.tsx)
- [ ] Line numbers, active line, undo/redo history, folding, bracket matching, auto-close brackets, search panel (KO/EN phrases), selection-match highlight, line wrapping, placeholder
- [ ] Markdown highlighting; H1 1.35em, H2 1.2em, H3 1.1em; D2Coding 14 px, line-height 1.7, 80 px bottom padding; theme colors
- [ ] Keys: Mod-B `**`, Mod-I `*`, Mod-K link `[..](https://)`, Mod-` code, Mod-Shift-X `~~`, Mod-H find&replace, Mod-Shift-H `==`, Tab indent
- [ ] Format toggle rules: line-prefix add/remove when all selected lines have it; inline wrap/unwrap (selection surrounded or containing markers); no selection → placeholder inserted and selected
- [ ] Paste image from clipboard → upload; drop image files → upload first image
- [ ] Cursor status: line, col, selected char count
- [ ] Never replace text during IME composition; external updates keep cursor and undo history (minimal diff)
- [ ] Editor keeps undo history while in preview mode; recreated only when a different note opens (rename/move keep it)
- [ ] Drop-spot widget: first marker line outside code fences shown as logo + bubble "여기 넣을게요!" + line + ✕ (removes all markers); no full-document scan on ordinary typing
- [ ] Wiki-link completion after `[[`: names containing query, current note left out, same folder first then by name, max 50; duplicate names inserted with folder (`/name` for root) (wikiLinkCompletion.ts) — only when links feature on
- [ ] 550 KB note: typing stays smooth

## 5. Workspace bars (NoteWorkspace.tsx)
- [ ] Title: name + ".md" tag, "Modified" (amber), "Saving…", red save-problem text (blocked / retrying)
- [ ] View buttons Preview / Split / Edit; start `preview` if width <640 else `split`; not saved
- [ ] "Ask about selection" (edit/split): selection + 40 chars prefix/suffix + exact offsets; toast when nothing selected
- [ ] Save button; Download `.md` (`{name or 'note'}.md`)
- [ ] Formatting bar: H1 H2 H3 Bold Italic Strike Highlight Code Link | Bullet Numbered Checklist Quote | Code block (```python print("Hello")) | LaTeX `$$E = mc^2$$` | Place drop spot | Table picker | Image upload (png/jpeg/gif/webp)
- [ ] Table picker: 6×6 hover grid (min 2 rows), custom rows 2-20 cols 1-12, headers "Col N", `:---`, first header cell selected after insert; closes on outside click
- [ ] Image upload: toast, `POST /api/notes/assets`, insert `\n{markdown}\n` at cursor; if note switched meanwhile → copy markdown to clipboard (or toast it) instead
- [ ] Empty state: text + "Create first note"
- [ ] Status bar: Ln/Col (edit/split), selected count, words, chars with/without spaces, reading minutes `max(1, ceil(noSpaces/450))`, single-pass stats
- [ ] Footnote popover on footnote ref click (key normalisation + URL decode)
- [ ] Preview selection popup "Ask about this": maps selection to source range; clamped position; click on mousedown keeps selection
- [ ] Jump (TOC/search): edit/split scroll to line; preview scroll to heading id or snippet text (first 32 chars, `...` removed) once preview is current
- [ ] Split view scroll sync both ways by fraction, no feedback loop
- [ ] Keys: Ctrl/Cmd+S saves (even with dialog open); others ignored while a modal is open; Ctrl+E cycles preview→split→edit (narrow: preview/edit); Ctrl+F focuses note search (outside editor); Ctrl+H replace; Esc closes table picker / footnote card / selection popup; all ignored while IME composing
- [ ] Backlinks button "🔗 N" (counts notes, list has a row per line), opens popover that refetches; truncated warning; click opens note+line (BacklinksPopover.tsx) — links feature on only
- [ ] Graph button opens the graph (links feature on only)

## 6. Preview (RichMarkdown.tsx)
- [ ] GFM (tables, strikethrough with double tilde only — `5~10` not struck, task lists, footnotes, autolinks); single newline = line break
- [ ] `==highlight==` (not inside link/code/math/html, not across lines, `====` literal)
- [ ] Raw HTML limited to the sanitize allow-list (+ details[open], summary, section, mark); no arbitrary classes; others as text
- [ ] Math `$…$` / `$$…$$` (KaTeX options: trust false, strict ignore, maxSize 20, maxExpand 200, no throw) — loaded only when note has `$`
- [ ] Code highlight only when a fence names a language (`detect:false`); fences inside quotes/lists count; plain fallback if loading fails
- [ ] Code block: language label (or "code"), Copy (trailing newline stripped, "Copied" 1.5 s)
- [ ] Callouts `> [!type][+-] Title`: note, info, tip, important, warning, caution, question (unknown → note); labels always English; `<br>` after header skipped
- [ ] Task checkboxes clickable in note preview (toggle source line, keep CRLF; toast if line not found); read-only in chat/follow-up
- [ ] Links: footnote refs → popover; `#anchor` scroll (id, `user-content-`, heading id); external links open system browser
- [ ] Images: remote http(s)/`//` not loaded, shown as "external image (host)" link; local assets from `/api/notes/assets/{file}`, loaded lazily
- [ ] Heading ids: top-level ATX, unicode slug, duplicates `-1`,`-2`, empty → `heading-{line}`
- [ ] Source positions on blocks (p, lists, li, table, details, pre, callout, headings) for selection mapping and clipping
- [ ] Drop-spot mark: first lone marker at block level (root or list item) shown as logo + bubble + line (no ✕)
- [ ] Wiki links `[[target#heading|shown]]` → clickable; not in code/html/links; missing target → confirm create (in current folder or given path) (remarkWikiLink.ts, wikiLink.ts) — links feature on only
- [ ] Re-render only when content/flags change (large-note rule)

## 7. Chat (ChatPanel.tsx)
- [ ] Header: dot, title, model chip (opens Settings), Clear history (disabled while streaming/empty)
- [ ] "Include note" checkbox (default on, persisted): sends `note_title` + `note_context = stripDropSpots(content)` read at send time
- [ ] Web-search switch (§8)
- [ ] Messages: user plain bubble; assistant rendered markdown with source positions, per-message fallback to plain text; "Thinking…" while empty; auto-scroll
- [ ] Enter sends, Shift+Enter newline, not while IME composing; HH:MM timestamps; question saved immediately; history excludes error notices and empty answers; `model` not sent
- [ ] Streaming batched per frame; `status` event → grey line, cleared on first delta/done/error; error keeps partial answer + separate `> ⚠️ **오류**: …` notice; events from a stopped stream ignored
- [ ] Stop button: flush, abort, drop empty placeholder
- [ ] Per answer: "Add to note" (drop spot or end, "Added" 1.5 s), "Clip part" (hidden while streaming), "Copy"
- [ ] Clip part: pickable units (headings, paragraphs, list items, tables, quotes, details, code/callout; nested ones not separate; list item range stops before nested list); click start → hover range → click end; keyboard Tab/Enter/Space; guide, Start/End tags, dims outside; "Put at drop spot"/"Put at end" (chosen at start), Cancel, "N units"; snippet = source from first unit line start to last unit end, common indent removed; Esc cancels (not in editor/modal); no note → toast, pick stays
- [ ] Drag-select in chat → floating "Add selection to note", mapped back to markdown (whole blocks keep syntax); not for the answer being clipped; hides on scroll/collapse
- [ ] Note switching: rename/move keep chat and stream; other note → partial answer saved to OLD note, stream aborted, new history loaded
- [ ] Save history only when idle, under own note path/session; partial answer saved on app close mid-stream
- [ ] Empty state hint

## 8. Web-search switch (useWebSearchSwitch.ts, aiAccess.ts)
- [ ] Off by default, persisted, shared by chat and follow-up
- [ ] Blocked when effective provider not in `web_search_providers` (greyed) or key is free (`free_keys[provider]` or OpenRouter `:free` model)
- [ ] Effective provider: model prefix wins unless selected provider is openrouter/custom or model already starts with it
- [ ] Auto-off only after settings loaded; toast once per block code; toggling before load → "settings not loaded yet"; toggling while blocked → reason
- [ ] Free-key rule mirrors `config.rs::is_free` (reuse the Rust function directly)

## 9. Follow-up modal (FollowUpModal.tsx)
- [ ] Header: model, quoted snippet (scrolls)
- [ ] Insert modes: At drop spot (only if note has one; then default), Below (details, default otherwise), Callout, Footnote; spot disappearing → details
- [ ] Web-search switch; 4 quick prompts; prefilled question; Enter asks (not IME/Shift)
- [ ] Request: `selected_text`, `surrounding_context` (±700 chars or first 1400, markers stripped), `question`, `note_title`, `insert_mode` (drop_spot sent as below), `web_search`
- [ ] Streaming, status line, error box, "Generating" spinner
- [ ] Close via X/Cancel/Esc (Esc ignored while composing or when another modal is above); confirm if answer exists; aborts stream
- [ ] Apply when answer done: drop_spot (`applyDropSpotAnswer`, footnote renumbering), details block after the selection's block, callout, footnote `[^N]` placed outside code/math/link text (after fence if inside one), definition with 4-space continuation, `---` before first definitions; selection not found → confirm append at end (no → toast, dialog stays); toasts per case
- [ ] Exact offsets only if `slice == sourceSlice`, else fuzzy search tolerant of inline markdown
- [ ] Crash → close + toast by shown state

## 10. Drop spot (dropSpot.ts)
- [ ] Marker `<!-- mtl-drop-spot -->` (0-3 spaces, trailing ws); first outside fences counts
- [ ] Place: remove all, insert on line after cursor line (after fence close if inside a fence), keep CRLF, one undo step
- [ ] Insert: trimmed, markers stripped, one blank line before/after, spot stays; no spot → after trimmed end + blank line
- [ ] Text sent to AI always without markers; `hasDropSpot` only on demand

## 11. Settings (SettingsModal.tsx)
- [ ] Theme picker: 4 themes with labels, descriptions, swatches; live preview; Cancel/✕ reverts; Save stores
- [ ] Notes folder field; changing it saves the open note first (stay → cancel settings save)
- [ ] Provider grid (Gemini, OpenAI, Anthropic, OpenRouter, Ollama, Custom/LiteLLM) with ✓ for saved keys; change clears live list and picks first preset
- [ ] API key (hidden for Ollama): masked saved value, empty = keep, trimmed; free-key checkbox (gemini/openai/anthropic/openrouter); settings.json path
- [ ] Model: text, "Fetch live list" (45 s), filter when >8, max 60 chips, paid-only/free-ok tags, paid-only hidden when free key ("N hidden"), warning for paid-only + free key
- [ ] Base URL (ollama/custom): only changed values sent, empty clears; warning when custom base changes with saved custom key and no new key
- [ ] System prompt (placeholder = default prompt)
- [ ] Save body `{provider, model, notes_dir, system_prompt, api_keys?, provider_bases?(changed), free_keys?(changed)}`
- [ ] Read-only mode when real settings not loaded (Save disabled + error)
- [ ] After save: notes_dir changed → clear note, reload list, open first; else reload list; toast "saved (model)"; opening Settings retries loading if never loaded
- [ ] Extra features: links · backlinks · graph switch (off by default)
- [ ] Plugins section: native screen shows "works in the web screen only" notice (design §3)

## 12. Graph (GraphModal.tsx, forceLayout.ts, wikiLink.ts)
- [ ] Every note a node; undirected deduplicated edges, no self/missing; max nodes: most linked first, "N of M shown" note
- [ ] Folder colours readable on light/dark; wheel zoom, drag pan, click opens note; search box (not while IME composing)
- [ ] Layout computed in ~12 ms slices per frame; fit to view until user zooms/pans; refetch with same data keeps layout and zoom

## 13. Links data (useNoteLinks.ts)
- [ ] `GET /api/notes/links` only while links feature on; refetch on note list change, after saves, and when popover/graph opens; failure keeps last data
- [ ] Resolution rules (wikiLink.ts): case-insensitive, NFC, `.md` and `#heading` ignored; `/` = path from root; bare name → same folder, fewest levels, then path order

## 14. Rank badge (LibraryRankBadge.tsx)
- [ ] Score `chars + notes*300 + footnotes*150`; 13 tiers (0, 3k, 10k, 24k, 50k, 100k, 200k, 400k, 760k, 1.3M, 2M, 3M, 5M)
- [ ] Badge Lv.N + name + bar; dropdown with points, next tier %, remaining, stats grid, roadmap ✓; closes on outside/Esc
- [ ] Refresh on start, after save, delete, list refresh

## 15. About
- [ ] Logo, title, tagline, creator, homepage link (system browser); closes on Esc/backdrop/✕/Close

## 16. Errors and notices
- [ ] Toast bottom centre, one at a time, 2.4 s (4.5 s if >40 chars)
- [ ] Sticky amber notice for `settings_reset_backup`
- [ ] Server-gone banner after 2 failed checks, cleared on success (native: backend health)
- [ ] Crash screen: last note path + text read-only, Copy, Retry (confirm if not copied)
- [ ] API error texts: 401 relaunch, `detail`, 413 too large, 5xx generic, `HTTP n`, timeout

## 17. Saving (App.tsx, saveQueue.ts, noteSwitch.ts)
- [ ] Dirty: length differs → dirty; equal length compared 250 ms after pause
- [ ] Autosave 1200 ms; backoff 2,4,8,16 s capped 30 s; paused during conflict dialog, blocked path, or path operation
- [ ] Strict FIFO queue for save/rename/move/delete; save resolves path at its turn
- [ ] Skip save when session changed, note deleted, conflict waiting, blocked autosave, unchanged (unless forced)
- [ ] `PUT` with `base_mtime`; 409 → block + conflict dialog (Later / Reload / Overwrite force); second conflict cancels first
- [ ] 404 → block + "file missing, copy your text"
- [ ] Other errors: toast first failure or manual save; 503/401 without "retrying"; backoff counter
- [ ] Unanswered save: remember body; next save or 409 → GET; same body → adopt mtime
- [ ] Manual save clears block; leaving a note saves first, confirm discard on failure, stay if text would be lost
- [ ] Close-window warning while dirty
- [ ] Delete/rename of open note saves first; delete is a queue job; then open first note
- [ ] Rename/move keep editor, undo, unsaved text; move chat history; block follows path
- [ ] Folder delete affects open note inside; removes chat histories by prefix; "moved to trash" toast
- [ ] Opening a note cancels an earlier load in flight; list order from server; `list[0]` opens at start and after delete

## 18. Preferences (web: localStorage → native: `native-ui.json`, `chat-history/`)
- [ ] Theme (`warm-paper` default, `warm-dark`, `everforest`, `default-dark`)
- [ ] Language ko/en (first run: system locale ko → ko, else en)
- [ ] Include note, web search, links feature
- [ ] Chat history per note: max 50 messages, empty answers dropped, empty list removes; rename migrates; delete removes (prefix for folders)
- [ ] Last-note mirror for the crash screen (≤1/s, skip >2M chars)

## 19. i18n
- [ ] All strings from one KO/EN table (≈375 keys incl. links/plugins); live switch updates editor phrases, placeholder, widgets; date/number locale
- [ ] Logic never compares Korean strings

## 20. Plugins (web only until the egui plugin framework)
- [ ] Native screen does not load web plugins; Settings shows the notice. Server plugin API unchanged.

# Links · Backlinks · Graph (Phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `[[wikilinks]]` (preview click + editor `[[` autocomplete), a backlinks popover and a graph modal in the open note's top bar, all behind one Settings switch that is off by default.

**Architecture:** The server gets one read-only endpoint, `GET /api/notes/links`, that returns every note's `[[...]]` targets (with line and snippet), cached per file by mtime/size like the library stats. All link *resolution* (which note a target means) lives in one pure TS module, `utils/wikiLink.ts`, used by the preview click, the editor completion, the backlinks popover and the graph. Preview links come from a lazily imported remark transform; the graph is a lazily loaded modal drawing on a 2D canvas with a small pure force layout.

**Tech Stack:** Rust (axum) server, React 18 + TypeScript, react-markdown 9 + remark, CodeMirror 6 (`@codemirror/autocomplete`, already a dependency), node:test (`--experimental-strip-types`), Canvas 2D.

**Spec:** `docs/plugin-implementation-plan.md` — Phase 1 (sections 1, 2, 3.1, 3.2)

## Global Constraints

- No new npm packages and no new Rust crates (`package.json`, lockfiles and `Cargo.toml` unchanged). Spec: "Phase 1·2에서는 `Cargo.toml`에 `zip`/`sha256` 등 추가 크레이트도 넣지 않는다."
- One switch, Settings section **[추가 기능] / [Extra features]**, default **OFF**. When off: no `/api/notes/links` request, no wikilink parsing in the preview, no `[[` completion, no top-bar buttons. Stored in `localStorage` key `studymd_links_feature` (`'1'` = on), applied when Settings is saved (like the theme).
- Link syntax: `[[name]]`, `[[name|shown text]]`, `[[folder/name]]`; a `#heading` part after the name is ignored for resolution (`[[name#H]]` opens `name`).
- Resolution rules (spec 3.1-2), case-insensitive, Unicode NFC on both sides, trailing `.md` ignored:
  1. target contains `/` → the note whose path equals `target + '.md'` (leading `/` ignored);
  2. name only → among notes whose file name (without `.md`) equals it: same folder as the current note first, then fewest folder levels, then path order (`localeCompare`).
- Renaming a note does not rewrite links in other notes. A link to a missing note asks (`window.confirm`) and creates the note: at the given path for `[[folder/name]]`, else in the current note's folder.
- `[[...]]` inside fenced code, indented code and inline code is never a link — in the server scan and in the preview.
- Top bar of the open note (left sidebar tabs `[노트] · [목차]` unchanged): backlink button `🔗 N` (popover: notes linking here, with the line snippet; click opens that note at that line) and a `그래프` / `Graph` button (center modal).
- Graph: Canvas 2D, folder colours, search filter, zoom/pan, click a node opens the note; loaded only when opened (`lazyWithRetry`).
- `RichMarkdown` must not redraw on keystrokes: the plugin list is one of two fixed arrays (`remarkPluginsFor` in Task 4), callbacks are read through refs, `sameRender` compares only the new boolean `wikiLinks` prop.
- All new UI text in `frontend/src/i18n/ko.ts` and `en.ts`. Server messages via `crate::tr!`.
- Server endpoint follows `notes_root` read rules (no `notes_root_for_write`: it doesn't write), skips notes over `MAX_NOTE_BYTES`, uses `scan_markdown_files` (20,000 notes / 20 levels) and returns its `truncated` flag.
- Checks (Windows, one at a time, foreground): `cd frontend; npm test` → `ℹ fail 0`; `npm run build` (runs `tsc -b`) → `✓ built`; `cd rust-server; cargo test` → `test result: ok`; `cargo build --release` and record the binary size in the PR (now about 5.56 MB).

## Review Focus

- `[[Note.md]]`, `[[note]]` and `[[NOTE]]` all open `Note.md`; a Korean name typed on macOS (NFD) still matches. → Task 2 test `resolve: case, .md and NFC`.
- `[[x]]` inside a code fence or inline code is neither a preview link nor a backlink. → Task 1 test `skips_code`, Task 4 test `code is not linked`.
- A note linking to itself, or the same note twice, counts once and never as its own backlink. → Task 2 test `backlinks: self and duplicates`.
- Feature off means zero link work: no fetch, plain `[[x]]` text in the preview. → Task 3 test `feature off by default`, Task 4 test `plugin list without wiki when off`.
- A large library (thousands of notes) keeps the graph usable: layout work is capped. → Task 7 test `layout caps iterations and nodes`.

---

### Task 1: Server — `GET /api/notes/links`

**Files:**
- Create: `rust-server/src/links.rs`
- Modify: `rust-server/src/main.rs` (`mod links;`, `AppState.links_cache`, both `AppState` constructors at ~821 and ~1006, route next to `/api/notes/stats`)
- Test: unit tests inside `rust-server/src/links.rs`

**Interfaces:**
- Produces (JSON): `{ "notes": [{ "path": "folder/a.md", "links": [{ "target": "b", "line": 3, "snippet": "see [[b]]" }] }], "truncated": false }` — only notes with at least one link are listed; `target` is the raw text before `|`, trimmed; `line` is 1-based; `snippet` is the trimmed line, at most 140 chars (same as `search_notes`).
- Produces (Rust): `pub fn extract_wiki_links(text: &str) -> Vec<WikiLinkRef>`; `pub type LinksCache = RwLock<HashMap<String, CachedLinks>>`; `pub async fn get_note_links(State(state): State<Arc<AppState>>) -> Response`.

- [ ] **Step 1: Write the failing tests** in `links.rs` `mod tests`:
  - `basic`: `"a [[b]] c\n[[x/y|Y]]"` → targets `["b", "x/y"]`, lines `[1, 2]`, first snippet `"a [[b]] c"`.
  - `skips_code`: `` "```\n[[a]]\n```\n`[[b]]` [[c]]\n~~~~\n[[d]]\n~~~~" `` → targets `["c"]` (backtick and tilde fences, inline code skipped). Known limit, recorded in the PR: 4-space indented code is not detected by the server, so a `[[x]]` there can count as a backlink although the preview shows it as code.
  - `empty_and_unclosed`: `"[[ ]] [[a"` → no links; `"[[a]][[b]]"` → `["a", "b"]`.
  - `bom_and_crlf`: `"\u{feff}x [[a]]\r\ny"` → line 1, snippet without `\r`.
  - `endpoint_cache`: write two notes in a temp root (`temp_root` helper pattern from `notes.rs`), call the blocking scan helper twice; second call reuses the cache (modify one file → only that note's links change).
- [ ] **Step 2: Run** `cd rust-server; cargo test links` → FAIL (module missing).
- [ ] **Step 3: Implement** `extract_wiki_links` (line scan, no regex crate: fence state with the same rules as `computeFenceIds` in `frontend/src/utils/markdown.ts` — ≤3 spaces, same char, closing length ≥ opening, unclosed runs to the end; blank out inline code spans (matching backtick runs) on the line; then take each `[[` … `]]` pair whose inside has no `[`, `]` or newline and is not blank), and `fn collect_links(root: &Path, cache: &LinksCache) -> NoteLinksResponse` mirroring `get_library_stats` (key = full path, reuse when `mtime_ns` and `size` match, `retain` stale keys). `get_note_links` runs it in `spawn_blocking` on `get_notes_root(&state)`.
- [ ] **Step 4: Run** `cargo test` → all pass (88 existing + new).
- [ ] **Step 5: Commit** `feat(server): list wikilinks of every note`

---

### Task 2: `utils/wikiLink.ts` — parse, resolve, backlinks, graph data

**Files:**
- Create: `frontend/src/utils/wikiLink.ts`
- Modify: `frontend/src/types.ts` (add `NoteLinks`, `NoteLinkRef`)
- Test: `frontend/tests/wikiLink.test.ts`

**Interfaces:**
- Consumes: Task 1 JSON shape.
- Produces:
  - `interface NoteLinkRef { target: string; line: number; snippet: string }`, `interface NoteLinks { path: string; links: NoteLinkRef[] }` (types.ts)
  - `parseWikiTarget(raw: string): { target: string; shown: string } ` — `shown` = text after `|` or the raw target; `target` without `#...`.
  - `resolveWikiTarget(target: string, fromPath: string | null, notePaths: readonly string[]): string | null`
  - `newNotePathFor(target: string, fromPath: string | null): string` — create path without `.md`, per Global Constraints.
  - `backlinksFor(path: string, all: readonly NoteLinks[], notePaths: readonly string[]): { path: string; line: number; snippet: string }[]` — one entry per (source note, line); self excluded; sorted by path then line.
  - `buildLinkGraph(all: readonly NoteLinks[], notePaths: readonly string[]): { nodes: string[]; edges: [number, number][] }` — every note is a node; edges deduplicated, undirected, no self edges, unresolved targets dropped.
  - `limitGraph(graph, max: number): { nodes: string[]; edges: [number, number][]; total: number }` — keeps at most `max` nodes: linked notes first (more edges first), then by path; edges re-indexed, edges to dropped nodes removed. The modal draws only this result (`max` = 2,000).
  - Every function returns path strings exactly as given in `notePaths` (never the normalized copy).

- [ ] **Step 1: Write the failing tests:**
  - `resolve: path form` — `resolveWikiTarget('f/b', null, ['b.md','f/b.md'])` → `'f/b.md'`; `'/f/b.md'` → same; `'g/b'` → `null`.
  - `resolve: same folder first, then shallowest` — paths `['b.md','x/b.md','y/z/b.md']`: from `'x/a.md'` → `'x/b.md'`; from `'q/a.md'` → `'b.md'`; paths `['x/b.md','y/b.md']` from `null` → `'x/b.md'`.
  - `resolve: case, .md and NFC` — `'Note.md'`, `'NOTE'`, `'note#Intro'` all → `'Note.md'`; `'공부'.normalize('NFD')` → `'공부.md'`; reverse (macOS): paths `['공부'.normalize('NFD') + '.md']`, target `'공부'` → returns the path string exactly as given (NFD); paths `['Up.MD']`, target `'up'` → `'Up.MD'`.
  - `parse: alias and heading` — `parseWikiTarget('a/b#H|보기')` → `{ target: 'a/b', shown: '보기' }`; `parseWikiTarget(' c ')` → `{ target: 'c', shown: 'c' }`.
  - `newNotePathFor` — `('n', 'x/a.md')` → `'x/n'`; `('f/n', 'x/a.md')` → `'f/n'`; `('n', null)` → `'n'`.
  - `backlinks: self and duplicates` — a links b twice on lines 2 and 5 and itself → backlinks of b = 2 entries from a; of a = none.
  - `graph` — 3 notes, a↔b both directions + a→missing → nodes 3, edges `[[0,1]]`.
  - `limitGraph` — 5 notes, edges a-b, a-c; `max` 2 → nodes `[a, b]` (a has 2 edges, b and c tie → path order), edges `[[0,1]]`, total 5.
- [ ] **Step 2: Run** `npm test` → FAIL (module missing).
- [ ] **Step 3: Implement** the functions in `wikiLink.ts` (pure, no imports besides types; explicit `.ts` import paths).
- [ ] **Step 4: Run** `npm test` → `ℹ fail 0`.
- [ ] **Step 5: Commit** `feat: wikilink resolution and backlink data`

---

### Task 3: Feature switch + Settings [추가 기능] + API client

**Files:**
- Create: `frontend/src/utils/linksFeature.ts`
- Modify: `frontend/src/components/SettingsModal.tsx` (new section under the theme selector; saved in the existing save handler next to `applyTheme(theme, true)`), `frontend/src/api/client.ts` (`getNoteLinks`), `frontend/src/i18n/ko.ts`, `frontend/src/i18n/en.ts`
- Test: `frontend/tests/linksFeature.test.ts`

**Interfaces:**
- Produces: `getLinksFeature(): boolean`, `setLinksFeature(on: boolean): void` (writes key, dispatches `window` event `studymd-links-feature`), `useLinksFeature(): boolean` (re-reads on that event; pattern of `utils/useWebSearchSwitch.ts`); `getNoteLinks(signal?: AbortSignal): Promise<{ notes: NoteLinks[]; truncated: boolean }>` (GET `/api/notes/links`).
- i18n keys (ko / en): `settingsExtrasTitle` 추가 기능 / Extra features; `settingsLinksLabel` 링크 · 백링크 · 그래프 / Links, backlinks & graph; `settingsLinksDesc` `[[노트 이름]]`으로 노트를 잇고, 이 노트를 가리키는 노트와 전체 연결 지도를 봅니다. / Link notes with `[[note name]]`, see which notes point here and a map of all links.

- [ ] **Step 1: Write the failing tests** with a fake `localStorage`/`window` on `globalThis` (as `chatStore.test.ts` does): `feature off by default` (no key → `false`), `set then get` (`true` after `setLinksFeature(true)`, key value `'1'`), `bad storage` (throwing `getItem` → `false`).
- [ ] **Step 2: Run** `npm test` → FAIL.
- [ ] **Step 3: Implement** `linksFeature.ts`, the Settings switch (checkbox styled like the existing provider toggles; modal-local state, persisted only on save), `getNoteLinks`, i18n keys. Run the copy through humanizer before committing (user rule for UI text).
- [ ] **Step 4: Run** `npm test` and `npm run build` → pass.
- [ ] **Step 5: Commit** `feat: settings switch for links and graph`

---

### Task 4: Preview wikilinks (`remarkWikiLink`) + open / create on click

**Files:**
- Create: `frontend/src/utils/remarkWikiLink.ts`
- Modify: `frontend/src/components/RichMarkdown.tsx` (constants, lazy load, `a` component branch, sanitize schema `a: [..., 'dataWikiTarget']`, props, `sameRender`), `frontend/src/components/NoteWorkspace.tsx` (pass props to the note preview only — not to the footnote popover or chat), `frontend/src/App.tsx` (`handleOpenWikiLink`), `frontend/src/index.css` (`a[data-wiki-target]` style using `--c-accent-*`), i18n (`wikiCreateConfirm(name)`, `wikiLinkTitle(name)`)
- Test: `frontend/tests/remarkWikiLink.test.ts`

**Interfaces:**
- Consumes: `parseWikiTarget`, `resolveWikiTarget`, `newNotePathFor` (Task 2); `useLinksFeature` (Task 3).
- Produces: `remarkWikiLink(): (tree) => void` (default export) — splits `text` nodes (not under `link`, `linkReference`, `inlineCode`, `code`, `html`) into text + `{ type: 'wikiLink', data: { hName: 'a', hProperties: { dataWikiTarget: target } }, children: [{ type: 'text', value: shown }] }`.
- `RichMarkdown` new props: `wikiLinks?: boolean`, `onWikiLinkClick?: (target: string) => void`.
- `App` → `NoteWorkspace` new props: `wikiLinks: boolean`, `onOpenWikiLink: (target: string) => void`.

- [ ] **Step 1: Write the failing tests** (parse with `unified` + `remark-parse` + `remark-gfm` + `remark-math`, then run the transform, as `dropSpot.test.ts` already does since PR #20 — `unified`/`remark-parse` come in through react-markdown and are imported only by tests):
  - `links in text` — `'see [[a|A]] and [[b]]'` → two `wikiLink` nodes, targets `a`, `b`, shown `A`, `b`; surrounding text kept.
  - `code is not linked` — fence, inline code and an existing `[x](y)` link containing `[[z]]` stay as they are.
  - `plugin list without wiki when off` — the plugin list moves from `RichMarkdown.tsx` to `frontend/src/utils/remarkPlugins.ts` (no React import): `REMARK_PLUGINS` (today's list, unchanged) and `remarkPluginsFor(wiki: Pluggable | null): PluggableList`. Assert `remarkPluginsFor(null) === REMARK_PLUGINS`; `remarkPluginsFor(remarkWikiLink)` ends with `remarkWikiLink` and returns the same array instance on a second call.
- [ ] **Step 2: Run** `npm test` → FAIL.
- [ ] **Step 3: Implement.** `remarkWikiLink` is loaded with `import()` the first time `wikiLinks` is true (same pattern as `loadMath`, bumping the existing `extrasLoaded` state), then `remarkPluginsFor(loadedWikiPlugin)` is passed to `ReactMarkdown`. The `a` component reads the target as `props['data-wiki-target']` (kebab-case, like `data-footnote-ref` today) and renders a `<a role="link" tabIndex={0}>` without `href`. Click: `onWikiLinkClick` read through a ref; `App.handleOpenWikiLink(target)` → `resolveWikiTarget(target, activePath, notes.map(n => n.path))` → `handleSelectNote(path)`; unresolved → `window.confirm(t().wikiCreateConfirm(name))` → `handleCreateNote(newNotePathFor(target, activePath))`.
- [ ] **Step 4: Run** `npm test`, `npm run build` → pass.
- [ ] **Step 5: Commit** `feat: wikilinks in the preview`

---

### Task 5: Editor `[[` autocomplete

**Files:**
- Create: `frontend/src/components/wikiLinkCompletion.ts`
- Modify: `frontend/src/components/MarkdownEditor.tsx` (new `Compartment`, reconfigured only when the switch changes — the note list is read through a ref by the getter; new props `wikiLinks?: boolean`, `notePaths?: readonly string[]`, `currentPath?: string | null`), `frontend/src/components/NoteWorkspace.tsx` (pass them)
- Test: `frontend/tests/wikiLinkCompletion.test.ts`

**Interfaces:**
- Produces: `wikiCompletionOptions(query: string, notePaths: readonly string[], fromPath: string | null): { label: string; detail: string; apply: string }[]` — `label` = file name without `.md`, `detail` = folder (empty for root), `apply` = name, or `folder/name` when another note has the same name; filter = case-insensitive substring; same-folder notes first, then by name; at most 50. `wikiLinkCompletion(get: () => { notePaths: readonly string[]; fromPath: string | null }): Extension` — triggers after `[[` (text from `[[` to the cursor, no `]`), inserts `apply + ']]'` unless `]]` already follows.
- [ ] **Step 1: Write the failing tests:** `options: same folder first and duplicates get folder` (paths `['a.md','x/a.md','x/b.md']`, from `'x/c.md'`, query `''` → labels `['a','b','a']`, applies `['x/a','b','a']`); `options: filter and limit` (60 matches → 50; query `'B'` matches `'b'`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** with `autocompletion({ override: [source] })` from `@codemirror/autocomplete` inside the compartment (empty extension when off). **Step 4: Run** `npm test`, `npm run build` → pass.
- [ ] **Step 5: Commit** `feat: [[ autocomplete in the editor`

---

### Task 6: Backlinks button and popover

**Files:**
- Create: `frontend/src/components/BacklinksPopover.tsx`, `frontend/src/utils/useNoteLinks.ts`
- Modify: `frontend/src/App.tsx` (hook call, props), `frontend/src/components/NoteWorkspace.tsx` (top bar, left group after the save state), i18n (`backlinksButtonTitle(n)`, `backlinksEmpty`, `backlinksTruncated`, `graphButton`)

**Interfaces:**
- Consumes: `getNoteLinks` (Task 3), `backlinksFor` (Task 2), `useLinksFeature`.
- Produces: `useNoteLinks(enabled: boolean, refreshKey: unknown): { data: NoteLinks[]; truncated: boolean; reload: () => void }` — fetches only when `enabled`; refetches when `refreshKey` changes and when `reload()` is called (popover/graph open); aborts the previous request. App's `refreshKey` = the `notes` array (changes on create/rename/move/delete) plus a `savedTick` counter bumped 1.5 s after a save of the open note finishes (`markSaved`). Opening another note does **not** refetch: backlinks of the new note come from the data already held (`backlinksFor`).
- `BacklinksPopover` sits inside an `ErrorBoundary` (same as the modals in App) so a failure there never takes down the note view. NoteWorkspace props: `backlinks: { path: string; line: number; snippet: string }[] | null` (null = feature off → no buttons), `onOpenBacklink(path: string, line: number)`, `onOpenGraph()`, `onReloadLinks()`.
- [ ] **Step 1:** Implement the hook and the popover (button `🔗 {n}`; list rows "folder/name · line snippet"; click → App's existing `handleJumpToSearchMatch({ path, name, line, snippet })` (opens the note, then sets `jumpTarget` to that line); Esc / outside click closes). No unit test: the logic is Task 2's `backlinksFor`; this step is wiring.
- [ ] **Step 2: Run** `npm test`, `npm run build` → pass; run the app (`cargo run` in `rust-server` after `npm run build`), turn the switch on, check: count, popover list, jump to line, switch off hides the buttons and the Network tab shows no `/api/notes/links`.
- [ ] **Step 3: Commit** `feat: backlinks in the note top bar`

---

### Task 7: Graph modal

**Files:**
- Create: `frontend/src/utils/forceLayout.ts`, `frontend/src/components/GraphModal.tsx`
- Modify: `frontend/src/App.tsx` (`const GraphModal = lazyWithRetry(() => import('./components/GraphModal'))`, open state), i18n (`graphTitle`, `graphSearchPlaceholder`, `graphTooMany(shown, total)`)
- Test: `frontend/tests/forceLayout.test.ts`

**Interfaces:**
- Consumes: `buildLinkGraph` (Task 2).
- Produces: `layoutGraph(nodeCount: number, edges: readonly [number, number][], opts?: { iterations?: number; seed?: number }): { x: Float32Array; y: Float32Array; iterations: number }` — deterministic for a seed; default 300 iterations; repulsion via a uniform grid (no O(n²) above 500 nodes). The modal lays out `limitGraph(buildLinkGraph(...), 2000)` (Task 2; 2,000 is the builder's call, recorded here) and shows `graphTooMany` when `total` exceeds it. `GraphModal` is mounted inside `ErrorBoundary` + `Suspense` like `FollowUpModal` in App.
- [ ] **Step 1: Write the failing tests:** `layout is deterministic` (same seed → same coordinates); `linked nodes end closer than unlinked` (chain 0-1 plus isolated 2: distance(0,1) < distance(0,2)); `layout keeps the iteration cap` (2,000 nodes, `iterations: 50` → result `iterations === 50`, every coordinate finite; no wall-clock assertion).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** `forceLayout.ts`, then `GraphModal` (canvas sized to the modal with devicePixelRatio; node colour by top-level folder from a fixed list of theme variables; search input dims non-matching nodes; wheel = zoom at cursor, drag = pan; click hit-test → `onOpenNote(path)` and close; Esc closes). **Step 4: Run** `npm test`, `npm run build` → pass; open the graph in the running app with the sample notes.
- [ ] **Step 5: Commit** `feat: graph of note links`

---

### Task 8: Docs and final checks

**Files:**
- Modify: `README.md`, `README.en.md` (feature section 6 "링크 · 백링크 · 그래프" / "Links, backlinks & graph", note that it's off by default), `docs/manual-checks.md` (Phase 1 checklist: switch off/on, `[[` completion, preview click, missing-note create, backlinks jump, write `[[B]]` in A and save → B's `🔗` count updates, top bar at window width ≤ 640 px, graph search/zoom/click, Windows + macOS). PR body lists the known limits where the server counts more links than the preview shows: 4-space indented code, HTML comments/blocks, `$$` blocks, `[[a|b]]` inside a GFM table cell, links split by emphasis (`[[a_b_c]]`); also: `[[` completion opens inside code fences; a hand-written `<a data-wiki-target>` acts as a wikilink (create still asks first), `CLAUDE.md` (one line: link resolution rules live only in `utils/wikiLink.ts`; the server only lists raw targets)

- [ ] **Step 1:** Update the docs.
- [ ] **Step 2:** Run all checks from Global Constraints, one at a time; record test counts and the release binary size.
- [ ] **Step 3: Commit** `docs: links, backlinks and graph`; push the branch; open the PR with the checks and the size.

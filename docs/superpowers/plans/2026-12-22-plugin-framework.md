# Official Plugin Framework (web plugins) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the app list, download, install, enable, update and remove official "web" plugins from GitHub releases, and load enabled ones into the page with a small host API.

**Architecture:** A new `rust-server/src/plugins.rs` holds pure, network-free functions (catalog parsing, version compare, package check, install with temp-dir swap, installed.json) plus thin axum handlers and a size-capped HTTPS downloader. Plugin files are served under `/api/plugins/files/<id>/...` so the existing session check covers them. The frontend loads each enabled plugin with `import()` and calls its `activate(host)`; a failing plugin only shows a toast.

**Tech Stack:** Rust (axum, reqwest, new: `zip` with deflate only, `sha2`), React 18 + TypeScript, node:test, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-22-plugin-framework-design.md` (parent: `docs/plugin-implementation-plan.md`, 2026-12-22 revision note at the top)

## Global Constraints

- **Branch base:** the Settings "추가 기능" block and the note top bar buttons this work sits next to come from PR #22 (`feat/links-graph`). Preferred: merge PR #22 first, then rebase `feat/plugin-framework` (docs commits only) onto `origin/main`. If PR #22 is not merged yet: rebase onto `origin/feat/links-graph`, open the PR against it, and after PR #22 is squash-merged run `git rebase --onto origin/main origin/feat/links-graph feat/plugin-framework` and retarget the PR to `main`.
- New crates only after the user approves them (user rule): `zip` (latest on crates.io whose MSRV fits `rust-version` in `rust-server/Cargo.toml` and that has `ZipFile::enclosed_name`; `default-features = false, features = ["deflate"]`), `sha2 = "0.10"`. Measure the release binary before and after and put both sizes in the PR body.
- No network unless the user pressed "목록 보기", "설치" or "업데이트". Nothing at app start.
- Plugin data lives in `<data_dir>/plugins/` (`state.config.data_dir`), never in the notes folder. Per plugin: `<id>/pkg/` = the unpacked package (replaced on update, the only folder served); `<id>/config.json` and `<id>/data/` = the plugin's settings and data (kept across updates, removed with the plugin).
- Limits (spec 5.2): index ≤ 1 MB, package ≤ 60 MB; plugin `id` matches `^[a-z0-9-]+$`; download URLs `https://` only, redirects followed only to `https://`.
- Index URL: `https://github.com/wshin2000-SJman/studymd-ai/releases/download/plugins-index/plugins-index.json`.
- CSP is not changed in this work.
- New UI copy in `frontend/src/i18n/ko.ts` + `en.ts`; server user-facing copy with `tr!`/`i18n::tr`; Korean copy goes through humanize-korean once in Task 6.
- Heavy builds and tests one at a time, in the foreground (user's PC has little memory).
- Explicit `.ts` import paths in modules that node tests import.

## Where this plan differs from the spec

- Files are served at `/api/plugins/files/<id>/...`, not `/plugins/<id>/...` (spec 5.5): under `/api/` the existing session check in `security_middleware` covers them, and the Vite dev proxy already forwards `/api`, so spec 5.8's extra `/plugins` proxy is not needed.
- Plugin write APIs do not use the `try_load` → 503 rule (spec 6): that rule protects the notes folder, whose location comes from settings.json; plugins live in `<data_dir>`, which is known without settings.
- Added `GET/PUT /api/plugins/:id/config` (spec 5.7 `config.get/set` "서버 경유" needs an endpoint; spec 5.6 did not list it).

## Review Focus

- An update whose new package is broken (bad zip, wrong manifest id) leaves the old version installed and working. → Task 1 test `failed_update_keeps_old_version`.
- A plugin whose `import()` 404s or whose `activate` throws: the app keeps working and shows one toast; other plugins still load. → Task 4 test `a failing plugin does not stop the others`.
- File serving with `..`, encoded `%2e%2e`, absolute or backslash paths returns 404, never a file outside the plugin folder. → Task 2 test `files_reject_traversal`.
- Index missing (404) or not JSON: "아직 공개된 플러그인이 없습니다" for 404, a friendly error for the rest, no panic. → Task 2 test `catalog_404_is_empty`.
- A disabled plugin's files are not served and it is not loaded. → Task 2 test `files_only_for_enabled`, Task 4 test `only enabled web plugins load`.

---

### Task 1: Plugin core (pure functions, no network)

**Files:**
- Create: `rust-server/src/plugins.rs`
- Modify: `rust-server/Cargo.toml` (two crates, after user approval), `rust-server/src/main.rs` (`mod plugins;`)

**Interfaces:**
- Produces (all `pub(crate)` in `plugins.rs`):
  - `struct LocalText { ko: String, en: String }`
  - `struct CatalogEntry { id, name: LocalText, description: LocalText, version: String, min_app_version: String, url: String, size: u64, sha256: String }` (serde)
  - `struct Manifest { id, name: LocalText, description: LocalText, version, min_app_version, kind: String, web: Option<WebPart { entry: String }> }`
  - `struct InstalledEntry { id: String, version: String, enabled: bool }`; installed.json is `{ "plugins": [InstalledEntry] }`
  - `fn parse_catalog(bytes: &[u8]) -> Result<Vec<CatalogEntry>, PluginError>` — drops entries with a bad id
  - `fn version_cmp(a: &str, b: &str) -> Ordering` — dotted numeric, missing parts are 0, non-numeric part compares as 0
  - `fn is_compatible(min_app_version: &str) -> bool` — against `env!("CARGO_PKG_VERSION")`
  - `fn check_package(bytes: &[u8], entry: &CatalogEntry) -> Result<(), PluginError>` — size and lowercase hex SHA-256
  - `fn install_package(plugins_dir: &Path, entry: &CatalogEntry, bytes: &[u8]) -> Result<Manifest, PluginError>` — first delete leftover `<id>/.tmp-*` and `<id>/.old-*` folders from an earlier crash; extract to `<id>/.tmp-<nanos>`, require `manifest.json` with `id == entry.id`, `kind == "web"`, `web.entry` a relative path inside the package; then swap only `pkg`: rename `<id>/pkg` to `<id>/.old-<nanos>`, rename tmp to `<id>/pkg` — **if that second rename fails, rename `.old-<nanos>` back to `pkg` and return `Io`** — then delete old (failure to delete is ignored). `<id>/config.json` and `<id>/data/` are never touched. Update installed.json keeping `enabled` (new install: `enabled: true`). Any error before the swap deletes the tmp dir and leaves `pkg` untouched.
  - `fn read_installed(plugins_dir: &Path) -> Vec<InstalledEntry>` (missing/broken file → empty), `fn write_installed(plugins_dir, &[InstalledEntry]) -> io::Result<()>` (use `atomic_write_bytes` from config.rs with `restrict_acl = false`; same for `config.json` in Task 2)
  - `fn set_enabled(plugins_dir, id, enabled) -> Result<(), PluginError>`, `fn remove_plugin(plugins_dir, id) -> Result<(), PluginError>`
  - `fn read_manifest(plugins_dir, id) -> Option<Manifest>` (reads `<id>/pkg/manifest.json`)
  - `enum PluginError { BadId, NotFound, TooBig, Mismatch, BadPackage(String), Io(String), Network(String), NeedsAppUpdate }` with `fn message(&self) -> String` using `tr!` (Korean + English; Task 6 humanizes)
- Zip entries: use `ZipFile::enclosed_name()`; an entry with `None` → `BadPackage`. Caps: at most 2000 entries, at most 200 MB extracted in total.

- [ ] **Step 1: Ask the user to approve `zip` and `sha2`, then add them; `cargo build` to confirm they resolve.**
- [ ] **Step 2: Write failing tests in `plugins.rs` `mod tests`** (tests build zips in memory with `zip::ZipWriter`; temp dirs like `links.rs` `temp_root`):
  - `parse_catalog_drops_bad_ids`: `{"plugins":[{"id":"Bad/..",...},{"id":"ok-1",...}]}` → one entry `ok-1`.
  - `version_compare`: `version_cmp("1.10.0","1.9.0") == Greater`, `("1.0.4","1.0.4") == Equal`, `("1.0","1.0.1") == Less`.
  - `check_package_size_and_hash`: right bytes → Ok; one byte changed → `Mismatch`; wrong size → `Mismatch`.
  - `install_extracts_and_records`: zip with `manifest.json` + `web/index.js` → files exist under `<id>/pkg/`, installed.json has `{id, version, enabled: true}`.
  - `install_rejects_zip_slip`: an entry named `../evil.js` → `BadPackage`, no file outside, no `<id>` dir.
  - `install_rejects_manifest_id_mismatch`: manifest id `other` → `BadPackage`.
  - `failed_update_keeps_old_version`: install v0.1.0, disable it, then install a v0.2.0 zip without manifest → error; `<id>/manifest.json` still says 0.1.0, installed.json still 0.1.0 and `enabled: false`, no `.tmp-*` left.
  - `update_keeps_enabled_flag_and_config`: disabled v0.1.0 with `<id>/config.json` = `{"k":1}` and `<id>/data/x`, then good v0.2.0 → version 0.2.0, `enabled: false`, `config.json` and `data/x` still there.
  - `remove_deletes_dir_and_entry`.
- [ ] **Step 3: Run** `cargo test plugins::` — Expected: compile errors / FAIL (functions missing).
- [ ] **Step 4: Implement the functions above.**
- [ ] **Step 5: Run** `cargo test` — Expected: all pass (existing + these).
- [ ] **Step 6: Commit** `feat: plugin install core (catalog, check, install, remove)`.

### Task 2: Server API, downloader and file serving

**Files:**
- Modify: `rust-server/src/plugins.rs`, `rust-server/src/main.rs` (routes, `AppState`, `content_type_for`, `security_middleware`)

**Interfaces:**
- Consumes: Task 1.
- Produces (routes; JSON shapes are what Task 3 types mirror):
  - `GET /api/plugins` → `{ "app_version": "1.0.4", "plugins": [ { "id", "name": {ko,en}, "version", "enabled", "kind", "entry" } ] }` — entries whose manifest is missing are left out.
  - `POST /api/plugins/catalog` → `{ "plugins": [ { "id", "name", "description", "version", "min_app_version", "installed_version": string|null, "update_available": bool, "compatible": bool } ] }` — `update_available` = installed and `version_cmp(version, installed_version) == Greater`, computed on the server so the frontend needs no version compare
  - `POST /api/plugins/install` body `{ "id" }` → the installed entry (same shape as in `GET /api/plugins`). Fetches the catalog again, finds `id`, refuses `NeedsAppUpdate` if not compatible, downloads, `check_package`, `install_package`.
  - `POST /api/plugins/:id/enabled` body `{ "enabled": bool }` → `{ "ok": true }`
  - `DELETE /api/plugins/:id` → `{ "ok": true }`
  - `GET /api/plugins/:id/config` → stored JSON or `null`; `PUT /api/plugins/:id/config` (any JSON, ≤ 64 KB) → `{ "ok": true }`. Stored at `<data_dir>/plugins/<id>/config.json`; the plugin must be installed.
  - `GET /api/plugins/files/:id/*path` → the file, only if `id` is installed **and enabled**, path resolved inside `<data_dir>/plugins/<id>/pkg/` (reject `..`, absolute, backslash, after percent-decoding; then canonicalize and check the prefix). 404 otherwise. `Cache-Control: no-store`.
  - `pub(crate) fn catalog_from_response(status: u16, bytes: &[u8]) -> Result<Vec<CatalogEntry>, PluginError>` — 404 → `Ok(vec![])`, other non-2xx → `Network`, bad JSON → `BadPackage`.
  - `pub(crate) fn download_url_ok(url: &str, allow_loopback_http: bool) -> bool` — `https://` only, or `http://127.0.0.1|localhost` when `allow_loopback_http`.
  - `async fn download_capped(client: &reqwest::Client, url: &str, max: u64) -> Result<Vec<u8>, PluginError>` — reads with `resp.chunk()` and stops at `max` (`TooBig`); checks `resp.status().is_success()` first (a stopped redirect comes back as 3xx → `Network`), then `Content-Length` when present.
- `AppState` gains `plugin_client: reqwest::Client` (redirect policy: follow up to 5, only to URLs passing `download_url_ok(.., false)`; connect timeout 10 s, total 120 s) and `plugin_lock: tokio::sync::Mutex<()>` held during install/enabled/remove. Add both to `test_state`.
- Index URL: the constant in Global Constraints. In debug builds only (`#[cfg(debug_assertions)]`), env `MTL_PLUGIN_INDEX_URL` overrides it and loopback `http://` is allowed for the index and package URLs (Task 5's manual check uses this). Release builds never read the env var.
- `security_middleware`: in dev mode, `GET /api/plugins/files/...` is allowed without the cookie like `is_asset_get` (a module `import()` cannot send the token header).
- `content_type_for`: add `.wasm` → `application/wasm`, `.onnx` and `.bin` → `application/octet-stream` (`.mjs` is already there).

- [ ] **Step 1: Write failing tests** — handler tests go in `main.rs` `mod tests` (where the private `test_state`, `TmpDir` and request helpers live); `catalog_404_is_empty` and `download_url_rules` go in `plugins.rs`. Install fixtures via Task 1 `install_package`:
  - `list_plugins_empty_then_installed`
  - `enabled_toggle_persists`
  - `files_only_for_enabled`: enabled → 200 with body; after disabling → 404.
  - `files_reject_traversal`: `../installed.json`, `%2e%2e/installed.json`, `..%2Finstalled.json`, `web\\..\\manifest.json` → 404.
  - `plugin_config_roundtrip_and_cap`: PUT `{"a":1}` then GET returns it; 70 KB body → 413 or 400; unknown id → 404.
  - `catalog_404_is_empty`: `catalog_from_response(404, b"")` → empty; `(500, ..)` → `Network`; `(200, b"nope")` → `BadPackage`.
  - `download_url_rules`: `https://x` ok; `http://x` no; `http://127.0.0.1:9/x` only with `allow_loopback_http`; `file:///x` no.
  - `wasm_mime`: `content_type_for("a.wasm") == "application/wasm"`.
- [ ] **Step 2: Run** `cargo test` — Expected: FAIL (routes/functions missing).
- [ ] **Step 3: Implement routes, handlers, downloader, middleware and MIME changes.** Handlers map `PluginError` to 400 (`BadId`, `BadPackage`, `Mismatch`, `NeedsAppUpdate`), 404 (`NotFound`), 413 (`TooBig`), 502 (`Network`), 500 (`Io`) with `{ "detail": message() }`. Blocking file work goes through `spawn_blocking`.
- [ ] **Step 4: Run** `cargo test` — Expected: all pass.
- [ ] **Step 5: Commit** `feat: plugin API, downloader and file serving`.

### Task 3: Frontend types, client and host API

**Files:**
- Modify: `frontend/src/types.ts`, `frontend/src/api/client.ts`
- Create: `frontend/src/plugins/host.ts`, `frontend/src/utils/chatPrefs.ts`, `frontend/tests/pluginHost.test.ts`
- Modify: `frontend/src/components/ChatPanel.tsx` (use `chatPrefs.ts`)

**Interfaces:**
- Produces:
  - Types: `LocalText { ko: string; en: string }`, `InstalledPlugin { id; name: LocalText; version; enabled: boolean; kind: string; entry: string }`, `PluginList { app_version: string; plugins: InstalledPlugin[] }`, `CatalogPlugin { id; name: LocalText; description: LocalText; version; min_app_version; installed_version: string | null; update_available: boolean; compatible: boolean }`.
  - Client: `listPlugins(): Promise<PluginList>`, `getPluginCatalog(): Promise<CatalogPlugin[]>`, `installPlugin(id): Promise<InstalledPlugin>` (calls `apiJson` with a 150 000 ms timeout — the server may download for up to 120 s, and the default 30 s would report a timeout while the download goes on), `setPluginEnabled(id, enabled): Promise<void>`, `removePlugin(id): Promise<void>`, `getPluginConfig(id): Promise<unknown>`, `setPluginConfig(id, value): Promise<void>`.
  - `host.ts`:
    ```ts
    export interface MtlHost {
      appVersion: string;
      lang(): 'ko' | 'en';
      onLangChange(cb: () => void): () => void;
      slots: { topBar: HTMLElement; overlay: HTMLElement };
      notify(message: string): void;
      currentNote(): { path: string; name: string } | null;
      includeNoteInChat(): boolean;
      config: { get(): Promise<unknown>; set(value: unknown): Promise<void> };
    }
    export interface HostDeps { appVersion: string; slots: MtlHost['slots']; notify(m: string): void; currentNote(): { path: string; name: string } | null; getConfig(id: string): Promise<unknown>; setConfig(id: string, v: unknown): Promise<void> }
    export function createHost(pluginId: string, deps: HostDeps): MtlHost
    export function pluginEntryUrl(p: InstalledPlugin): string  // `/api/plugins/files/${encodeURIComponent(id)}/${entry path segments each encodeURIComponent}`
    ```
  - `lang`/`onLangChange` use `getLang`/`subscribe` from `i18n/index.ts`; `includeNoteInChat` reads localStorage `studymd_chat_include_note` (`!== '0'`, default true, same rule as `ChatPanel.tsx:62`) — move the key and its read (`loadIncludeNote(): boolean`) from `ChatPanel.tsx` into a new `frontend/src/utils/chatPrefs.ts` that both `ChatPanel.tsx` and `host.ts` import (exporting from `ChatPanel.tsx` would drag React and JSX into the node test).
- [ ] **Step 1: Write failing tests** `pluginHost.test.ts`: `pluginEntryUrl` encodes segments (`{id:'mtl-hello', entry:'web/a b.js'}` → `/api/plugins/files/mtl-hello/web/a%20b.js`); `createHost` passes the id to `getConfig`/`setConfig`; `includeNoteInChat` is true with no stored value and false with `'0'` (stub `globalThis.localStorage`).
- [ ] **Step 2: Run** `cd frontend && npm test` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` — Expected: all pass.
- [ ] **Step 5: Commit** `feat: plugin client and host API`.

### Task 4: Loading plugins into the app

**Files:**
- Create: `frontend/src/plugins/loader.ts`, `frontend/tests/pluginLoader.test.ts`
- Modify: `frontend/src/App.tsx`, `frontend/src/components/NoteWorkspace.tsx`

**Interfaces:**
- Consumes: Task 3.
- Produces:
  ```ts
  export type PluginModule = { activate(host: MtlHost): void | (() => void) | Promise<void | (() => void)> };
  export async function loadPlugins(
    list: InstalledPlugin[],
    importer: (url: string) => Promise<PluginModule>,
    makeHost: (p: InstalledPlugin) => MtlHost,
    onError: (p: InstalledPlugin, err: unknown) => void,
  ): Promise<string[]>  // ids that activated
  ```
  Only `enabled && kind === 'web'` entries; plugins load one after another; each import/activate failure calls `onError` and continues.
- App: on mount, `listPlugins()` once (failure ignored, no toast). Two stable DOM elements are created once with `document.createElement('div')` and kept in refs: `overlay` is appended to a container at the end of App's root; `topBar` is handed to `NoteWorkspace` as a new prop `pluginSlot?: HTMLElement` and attached with a ref callback into the note top bar (next to the Phase 1 🔗/graph buttons), detached on unmount. `makeHost` uses `showToast`, `activeNotePathRef`/`activeNoteName`, and the client config functions; `appVersion` from the list response. `onError` → `showToast(t().pluginLoadFailed(name))`. The real importer is `(url) => import(/* @vite-ignore */ url)`. `main.tsx` uses `React.StrictMode`, so in `npm run dev` the mount effect runs twice: guard with a `useRef` so plugins load once per page (production is unaffected; there is no unload — turning a plugin off asks for a reload). The toast name is `p.name[getLang()]`.
- [ ] **Step 1: Write failing tests** `pluginLoader.test.ts` with a fake importer:
  - `only enabled web plugins load`: list of 3 (enabled web, disabled web, enabled `kind:'sidecar'`) → importer called once, returns `['a']`.
  - `a failing plugin does not stop the others`: first importer rejects, second module's `activate` throws, third works → `onError` called twice, result `['c']`.
  - `activate gets the host for its own id`.
- [ ] **Step 2: Run** `npm test` — Expected: FAIL.
- [ ] **Step 3: Implement `loader.ts`, then wire App and NoteWorkspace.**
- [ ] **Step 4: Run** `npm test` and `npm run build` — Expected: all pass, build ok, no new chunk warnings.
- [ ] **Step 5: Commit** `feat: load enabled plugins into the page`.

### Task 5: Settings "플러그인" section

**Files:**
- Create: `frontend/src/components/PluginsSection.tsx`
- Modify: `frontend/src/components/SettingsModal.tsx`, `frontend/src/i18n/ko.ts`, `frontend/src/i18n/en.ts`

**Interfaces:**
- Consumes: Task 3 client functions.
- Behavior (spec 5.8): installed list from `listPlugins()` when the section mounts (local, no network): name (current language), version, enabled switch (`setPluginEnabled`), delete (confirm `pluginsRemoveConfirm`). Button `pluginsCatalogButton` with `pluginsCatalogNote` beside it; only on click calls `getPluginCatalog()`; each entry shows `pluginsNeedsAppUpdate` when `!compatible`, else install when `installed_version === null`, update when `update_available`, else "설치됨". Busy state per action, errors shown as the server `detail`. After any install/update/toggle/remove, show `pluginsReloadNote` with a `pluginsReloadButton` that calls `location.reload()`. These actions apply immediately (they are not part of the modal's Save button).
- Section placement: below the Phase 1 "추가 기능" block in `SettingsModal.tsx`.
- i18n keys (ko / en):
  - `pluginsTitle`: '플러그인' / 'Plugins'
  - `pluginsNoneInstalled`: '설치한 플러그인이 없습니다.' / 'No plugins installed.'
  - `pluginsCatalogButton`: '공식 플러그인 목록 보기' / 'Show official plugins'
  - `pluginsCatalogNote`: '누르면 GitHub에 접속해 목록을 받아 옵니다.' / 'This connects to GitHub to get the list.'
  - `pluginsCatalogEmpty`: '아직 공개된 플러그인이 없습니다.' / 'No plugins have been published yet.'
  - `pluginsInstall`: '설치' / 'Install'
  - `pluginsUpdate`: `(v) => \`${v}(으)로 업데이트\`` / `(v) => \`Update to ${v}\``
  - `pluginsInstalled`: '설치됨' / 'Installed'
  - `pluginsRemove`: '삭제' / 'Remove'
  - `pluginsRemoveConfirm`: `(name) => \`'${name}' 플러그인을 삭제할까요?\`` / `(name) => \`Remove the '${name}' plugin?\``
  - `pluginsNeedsAppUpdate`: '앱을 먼저 업데이트하세요' / 'Update the app first'
  - `pluginsReloadNote`: '앱을 새로 고치면 반영됩니다.' / 'Reload the app to apply this.'
  - `pluginsReloadButton`: '새로 고침' / 'Reload'
  - `pluginLoadFailed` (used by Task 4): `(name) => \`'${name}' 플러그인을 불러오지 못했습니다.\`` / `(name) => \`Could not load the '${name}' plugin.\``
- [ ] **Step 1: Implement the section and keys** (UI only; logic it needs is already tested in Tasks 2–4).
- [ ] **Step 2: Run** `npm test` and `npm run build` — Expected: pass.
- [ ] **Step 3: Commit** `feat: plugins section in settings`.

### Task 6: Sample plugin, release workflow, end-to-end check, docs

**Files:**
- Create: `plugins/mtl-hello/manifest.json`, `plugins/mtl-hello/web/index.js` (plain ES module, no build: adds a button to `host.slots.topBar`; click → `host.notify(host.lang() === 'ko' ? '안녕하세요!' : 'Hello!')`; returns a cleanup that removes the button)
- Create: `scripts/plugins/pack-plugin.mjs` (`node scripts/plugins/pack-plugin.mjs <dir> <outDir>` → `<id>-<version>.zip` of `manifest.json` + `web/**` and prints `{ id, version, size, sha256 }` as JSON; runs `npm ci && npm run build` first if the dir has `package.json`), `scripts/plugins/update-index.mjs` (pure `upsertIndex(index, entry)` exported + CLI), `scripts/plugins/update-index.test.mjs`
- Create: `.github/workflows/plugins.yml`
- Modify: `CLAUDE.md`, `docs/manual-checks.md` (the script test runs directly with `node --test scripts/plugins/`, in the workflow too; it is not added to the frontend `npm test`)

**Interfaces:**
- `upsertIndex(index: { plugins: Entry[] }, entry: Entry): { plugins: Entry[] }` — replaces the entry with the same id, keeps others, sorted by id. Entry fields = `CatalogEntry` in Task 1.
- Workflow: on push of tags `plugin-*-v*`: parse id and version from the tag and fail if they differ from `plugins/<id>/manifest.json`; pack; create release `<tag>` with the zip (`make_latest: false`); download `plugins-index.json` from release `plugins-index` (create the release with `make_latest: false` and start from `{"plugins":[]}` if missing); `upsertIndex` with url `https://github.com/<repo>/releases/download/<tag>/<zip>`; upload with clobber. Permissions: `contents: write` only in that job. Pin actions by SHA like `release.yml`.
- [ ] **Step 1: Write failing test** `update-index.test.mjs`: `upsert adds, replaces by id and sorts`.
- [ ] **Step 2: Run it** — Expected: FAIL. **Step 3: Implement both scripts and the sample plugin.** **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Write the workflow.** It is not run in this work (no real release until the voice plugin, spec 2); check it by reading and, if available, `actionlint`.
- [ ] **Step 6: End-to-end check in the real app** (debug build, portable copy in the scratchpad, test notes only; reuse the CDP script already in the scratchpad from the Phase 1 check instead of building new tooling; run nothing else heavy meanwhile): pack `mtl-hello`, write a local `plugins-index.json` pointing at `http://127.0.0.1:<port>/mtl-hello-0.1.0.zip`, serve the folder with `python -m http.server`, start the server with `MTL_PLUGIN_INDEX_URL` set, and drive headless Chrome over CDP: open Settings → list → install → reload → the hello button is in the note top bar → click shows the toast → disable → reload → button gone → remove → folder gone. Also: a broken zip (changed byte) shows the mismatch message and installs nothing. Stop the servers you started.
- [ ] **Step 7: Humanize** the new Korean copy (Task 1 `PluginError` messages + Task 5 keys) with humanize-korean; apply what it changes.
- [ ] **Step 8: Docs:** `CLAUDE.md` one line (plugins live in `<data_dir>/plugins/`, served under `/api/plugins/files/`, loaded by `frontend/src/plugins/loader.ts`; no signature, SHA-256 from the HTTPS index; `MTL_PLUGIN_INDEX_URL` works in debug builds only). `docs/manual-checks.md`: a "플러그인" section with the Step 6 flow for Windows and macOS. No README change (nothing to install until the voice plugin ships).
- [ ] **Step 9: Final checks:** `npm test`, `npm run build`, `cargo test`, `cargo build --release` and the binary size (before/after for the PR). Commit `feat: sample plugin, plugin release workflow and docs`. Push and open the PR (base: `feat/links-graph` until PR #22 merges, then `main`), listing crate sizes, rulings, and that no real plugin release exists yet.

# Phone colours, font and icon match the desktop — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Android app shows the desktop's Warm Paper colours, the D2Coding font and the librarian icon, with no theme choice on the phone.

**Architecture:** The phone forces `data-theme="warm-paper"` and its CSS reads the same CSS variables as the desktop (`--c-slate-*`, `--c-accent-*` in `frontend/src/index.css`), so Tailwind classes and `mobile.css` agree. The Android shell colours (status bar, window, PDF screen) become fixed Warm Paper values with no night override. The launcher icon becomes an adaptive icon whose background layer is the desktop illustration.

**Tech Stack:** React + Tailwind (frontend), plain CSS (`mobile.css`), Android resources (XML, PNG), macOS `sips` for resizing.

**Spec:** `docs/superpowers/specs/2026-12-28-mobile-look-unify-design.md`

## Global Constraints

- The desktop is not touched: `utils/theme.ts` keeps all four themes, `getSavedTheme`/`applyTheme`/`initTheme` keep their behaviour, `components/SettingsModal.tsx` is unchanged.
- The phone never writes `studymd_theme` (that key syncs through ui-state; the phone must not change it).
- Warm Paper values (from `index.css`): background `#F5F1E8` (`--c-slate-950` = 245 241 232), panel `#EBE5D8` (`--c-slate-900` = 235 229 216), text `#2E2B26`, accent `#3B6E5C` (`--c-accent-500` = 59 110 92), border `--c-slate-800` (221 214 198).
- No new dependencies. Frontend tests run in docker (`npm test`), never `npx`.
- Icon source: `frontend/public/icon-512.png` (512×512). `minSdk = 29`, so only the adaptive icon is needed (no legacy `mipmap-*dpi` PNGs).

## Review Focus

- A phone that had `studymd_theme = default-dark` saved from an older version must still show Warm Paper, and the stored value must stay as it was → covered by Task 1 test `phone theme ignores a saved desktop theme` and Task 1 e2e check.
- System dark mode on the phone: the shell (status bar, window background behind the WebView, PDF screen) must not turn black → Task 3 removes the `values-night` colour/bool overrides; checked by the CI build plus the manual check in Task 4.
- Bottom sheets, the edit toolbar and the review bar use `var(--bg, #fff)` today and would stay white → Task 2 replaces every `var(--bg, #fff)` / `var(--text, …)` in `mobile.css`; Task 2 e2e asserts the sheet background.
- The launcher's circle/squircle mask must not cut the face → Task 3 places the art so the face sits in the middle 66dp; Task 3 produces a masked preview image for the user to look at.
- Danger (red) and primary buttons must stay readable on cream → Task 2 maps primary to the accent variable; the danger red `#e11d48` stays (contrast on cream is fine).

---

### Task 1: The phone always uses Warm Paper, and its settings have no theme choice

**Files:**
- Modify: `frontend/src/utils/theme.ts` (add two exports; existing code unchanged)
- Modify: `frontend/src/mobile/MobileApp.tsx` (apply the phone theme on mount)
- Modify: `frontend/src/mobile/SettingsScreen.tsx:4,69,169-177` (remove the theme `Choice`, its state and imports)
- Test: `frontend/tests/phoneTheme.test.ts` (new), `e2e/mobile/browser_check.py` (one new check)

**Interfaces:**
- Produces: `export const PHONE_THEME: ThemeId = 'warm-paper'` and `export function applyPhoneTheme(root: Pick<Element, 'setAttribute'> = document.documentElement): void` in `utils/theme.ts` — sets `data-theme` to `PHONE_THEME`, never touches localStorage.

- [ ] **Step 1: Write the failing test** `frontend/tests/phoneTheme.test.ts`:
  - `PHONE_THEME is warm-paper`: `assert.equal(PHONE_THEME, 'warm-paper')`.
  - `phone theme ignores a saved desktop theme`: stub `globalThis.localStorage` with `studymd_theme = 'default-dark'`, call `applyPhoneTheme(fakeRoot)` where `fakeRoot.setAttribute` records calls; assert the call is `['data-theme', 'warm-paper']` and `localStorage.getItem('studymd_theme')` is still `'default-dark'` (no `setItem` call).
- [ ] **Step 2: Run** `docker run --rm -v "$PWD":/app -v studymd-nm:/app/node_modules -w /app node:22-alpine npm test` from `frontend/`. Expected: FAIL (`applyPhoneTheme` not exported).
- [ ] **Step 3: Implement** the two exports; in `MobileApp.tsx` call `applyPhoneTheme()` once before first paint (a `useLayoutEffect(() => applyPhoneTheme(), [])` at the top of the component). Remove the theme `Choice` and the `THEME_OPTIONS`/`applyTheme`/`getSavedTheme`/`ThemeId` imports and the `theme` state from `SettingsScreen.tsx`. Leave the i18n keys (`mobileSettingTheme`, `theme*`) in place: the desktop uses the `theme*` ones.
- [ ] **Step 4: Run** the same command. Expected: PASS, and `./node_modules/.bin/tsc -b --noEmit` clean.
- [ ] **Step 5: Add the e2e check** in `e2e/mobile/browser_check.py` as its own check function: before opening the app set `localStorage.studymd_theme = 'default-dark'` (via `page.add_init_script`), open the app, then assert `document.documentElement.dataset.theme == 'warm-paper'`, `localStorage.studymd_theme == 'default-dark'`, and the settings screen (`[data-testid=settings]`) contains no element whose text is the theme label (`화면 색` / `Theme` — read from i18n, do not hard-code a different string).
- [ ] **Step 6: Commit** `feat(mobile): always Warm Paper on the phone; no theme choice in phone settings`.

### Task 2: Phone CSS uses the desktop colour variables and D2Coding

**Files:**
- Modify: `frontend/src/mobile/mobile.css`
- Modify: `frontend/src/mobile/ReaderScreen.tsx:305` (prose class string)
- Test: `e2e/mobile/browser_check.py` (extend Task 1's check)

**Interfaces:**
- Consumes: Task 1 (`data-theme="warm-paper"` on `<html>`).

- [ ] **Step 1: Extend the e2e check** with assertions (computed styles, `getComputedStyle`):
  - `.mtl-mobile` background is `rgb(245, 241, 232)`, colour is `rgb(40, 37, 32)` (`--c-slate-100`).
  - Open the file action sheet (long-press or the row's `⋯` button, as existing checks do) and assert `.mtl-sheet` background is `rgb(245, 241, 232)`.
  - `.mtl-mobile` and a `button` inside it have `font-family` containing `D2Coding`.
  - `.mtl-mobile__btn--primary` background is `rgb(59, 110, 92)`.
  - Save a screenshot of the library screen and the reader screen to `$WORK/look-library.png` and `$WORK/look-reader.png`.
- [ ] **Step 2: Run** `bash e2e/mobile/run.sh` (it builds the frontend in docker). Expected: the new assertions FAIL (white background).
- [ ] **Step 3: Implement** in `mobile.css`: define on `.mtl-mobile` and `.mtl-sheet` (sheets are portalled) `--bg: rgb(var(--c-slate-950)); --panel: rgb(var(--c-slate-900)); --text: rgb(var(--c-slate-100)); --line: rgb(var(--c-slate-800)); --accent: rgb(var(--c-accent-500));` and `font-family: 'D2Coding', monospace;`. Replace every `var(--bg, #fff)` with `var(--bg)`, `rgba(128, 128, 128, 0.3|0.4|0.5)` borders with `var(--line)`, the grey fills (`rgba(128,128,128,0.12|0.15|0.3)`) with `var(--panel)`, `.mtl-mobile__btn--primary` background with `var(--accent)`, `.mtl-mono` font with `'D2Coding', monospace`. Set `body { background: rgb(var(--c-slate-950)); }` scoped to `html[data-theme='warm-paper'] body` only inside `mobile.css` (the file is phone-only, so the desktop never loads it). In `ReaderScreen.tsx` change `prose-a:text-indigo-400` to `prose-a:text-accent-500` if the Tailwind config exposes `accent` (check `tailwind.config.js` colours; if the colour key is different, use that key) so links use the theme accent.
- [ ] **Step 4: Run** `bash e2e/mobile/run.sh`. Expected: all checks PASS. Look at the two screenshots.
- [ ] **Step 5: Commit** `feat(mobile): phone screens use the desktop Warm Paper colours and D2Coding`.

### Task 3: Android shell colours and the launcher icon

**Files:**
- Modify: `android/app/src/main/res/values/colors.xml` (`shell_bg` `#F5F1E8`, `shell_text` `#2E2B26`, `pdf_bg` `#EBE5D8`; remove `icon_fg`; `icon_bg` `#F5F1E8`)
- Delete: `android/app/src/main/res/values-night/colors.xml`, `android/app/src/main/res/values-night/bools.xml` (light bars always; Warm Paper is light)
- Create: `android/app/src/main/res/drawable-nodpi/ic_launcher_art.png` (432×432, from `frontend/public/icon-512.png`)
- Delete: `android/app/src/main/res/drawable/ic_launcher_foreground.xml`
- Create: `android/app/src/main/res/drawable/ic_launcher_empty.xml` (transparent `<shape>`)
- Modify: `android/app/src/main/res/mipmap-anydpi/ic_launcher.xml` (background `@drawable/ic_launcher_art`, foreground `@drawable/ic_launcher_empty`, no `<monochrome>`)

- [ ] **Step 1: Make the art:** `sips -z 432 432 frontend/public/icon-512.png --out android/app/src/main/res/drawable-nodpi/ic_launcher_art.png`. The launcher shows the middle 66/108 of the layer (264 px of 432, rows/cols 84–348); in the scaled art the face is roughly rows 85–220, so it stays inside. Make a preview for the user: crop the middle 288×288 and apply a circle mask (Python with only the standard library is not enough for PNG masking — use `sips --cropToHeightWidth 288 288` for the square crop and show that; say the circle is the inscribed circle of it).
- [ ] **Step 2: Edit the XML files** listed above. Grep for `icon_fg` and `ic_launcher_foreground` across `android/` and remove any remaining reference.
- [ ] **Step 3: Verify in CI:** push the branch and open the PR; the Android job (`assembleDebug`, `assembleRelease`, emulator tests, R8 check) must pass — resource errors fail `assembleDebug`.
- [ ] **Step 4: Commit** `feat(android): Warm Paper shell colours and the desktop librarian icon`.

### Task 4: Docs and hand-over

**Files:**
- Modify: `docs/manual-checks.md` (phone section: icon on the home screen, Warm Paper with the phone in dark mode, PDF screen background)
- Modify: `CLAUDE.md` "알아둔 함정": one line — the phone forces `warm-paper` with `applyPhoneTheme` and never writes `studymd_theme`; phone colours come from the `--c-*` variables via `mobile.css` custom properties, never fixed hex.

- [ ] **Step 1:** Write the two doc edits.
- [ ] **Step 2:** Run the full local suite: frontend `npm test` + `tsc -b --noEmit` + `vite build` (docker), `cargo test --locked` and `--no-default-features --features mobile` in `rust-server/`, and `bash e2e/mobile/run.sh`.
- [ ] **Step 3: Commit** `docs: phone look checks and lesson`, push, wait for CI green, send the user the two screenshots and the icon preview.

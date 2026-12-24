[한국어](README.md) | [English](README.en.md)

<div align="center">
  <img src="frontend/public/icon-512.png" alt="My Tiny Library mascot" width="168" style="border-radius: 24px;" />
  <h1>My Tiny Library</h1>
  <p><strong>An ultra-light Markdown study library where you build your own knowledge by talking with an AI librarian</strong></p>
  <p>
    <a href="https://github.com/wshin2000-SJman/studymd-ai/releases/latest">
      <img src="https://img.shields.io/badge/Download-Windows%20%26%20macOS%20(Latest)-3B6E5C?style=for-the-badge" alt="Download Latest Release" />
    </a>
  </p>
  <p>
    Made by <strong>Wonseup Shin</strong> · <a href="https://wsshin.vercel.app/">wsshin.vercel.app</a>
  </p>
</div>

---

## What is My Tiny Library?

When you study with an AI chat, a good explanation often scrolls away, and copying it into a Markdown note later is a chore.  
**My Tiny Library** combines a **local `.md` note editor** with a **multi-provider AI chat** on one screen. You can drop the key parts of a conversation straight into your note, and when a word in your note makes you curious, you can ask a follow-up right there and record the answer **below the passage** or as a **standard Markdown footnote (`[^1]`)**. It is a personal desktop app for learning.

- **Ultra-light, standalone (about 5.2 MB; installer about 5.7 MB)**: no Python or Node.js to install.
- **100% local `.md` files**: your notes are plain `.md` files on your own PC. You can point the notes folder at an Obsidian vault and use both together.
- **Four easy-on-the-eyes themes**: the default **Warm Paper (sepia)**, **Warm Dark (charcoal)**, **Evergreen**, and **Classic Dark**, with a live preview in Settings.
- **Korean and English UI**: switch the screen language with the **한/EN** button at the top. On first run the app follows your computer's language, and it remembers your choice. The AI answers in the language you ask in.
- **Answers with web search**: turn on the switch in the chat and Gemini, Claude, or OpenRouter will search the web before answering. It is blocked for providers marked as using a free key.

---

## Quick install and start (Windows & macOS)

> **Please note first**: this app is free open source and is not Windows code-signed or Apple-notarized (Apple's pre-check). Because of that, you may see warnings the first time you run it. Before running it, please use **[Verify your download](#verify-your-download-sha256)** below to confirm the file is genuine.

### Windows
- **Installer (recommended)**: download **`MyTinyLibrary-Setup-*.exe`** (about 5.7 MB) from the [Releases page](https://github.com/wshin2000-SJman/studymd-ai/releases/latest) and run it.
  - The setup wizard supports Korean, English, and Japanese. It installs only for the current user, so no administrator rights are needed.
  - Because the app is unsigned, if a "Windows protected your PC" window appears, click **More info → Run anyway**.
  - Uninstall from Windows **Settings → Apps**. When you uninstall, it asks **"Also delete settings and API keys?"** and removes the settings file only if you click [Yes]. **Your notes are never deleted either way.**
- **Portable, no install**: download just **`MyTinyLibrary.exe`** (about 5.2 MB) and double-click it in any folder.
- **Where things are stored (Windows)**
  - Notes: `Documents\MyTinyLibrary` (`%USERPROFILE%\Documents\MyTinyLibrary`)
  - Settings and API keys: `%APPDATA%\MyTinyLibrary\data\settings.json`
  - If an older version left a `data\settings.json` next to the executable, it is copied to the new location on first run. If there are notes in a `notes` folder next to the executable, the app keeps using that folder.
- **Portable mode**: create an empty file named `portable.txt` in the same folder as the executable, and settings and notes are stored in `data\` and `notes\` folders next to it (handy for carrying it on a USB drive).

### macOS (all Apple Silicon M-series chips, M1 to M6 and beyond / Intel)
1. Download the `.dmg` that matches your Mac from the [Releases page](https://github.com/wshin2000-SJman/studymd-ai/releases/latest).
   - Apple Silicon (every M chip since M1, including M6): **`MyTinyLibrary-*-macos-apple-silicon.dmg`**. It is the same file whatever the chip generation. Requires macOS 12 or later.
   - Intel Mac: **`MyTinyLibrary-*-macos-intel.dmg`**
2. Open the `.dmg` and drag **`My Tiny Library.app`** into the **`Applications`** folder.
3. *(First run)* Because the app is not Apple-notarized, macOS shows an "unidentified developer" warning. **First [verify the file](#verify-your-download-sha256) to make sure the `.dmg` is genuine**, then either **right-click the app icon → Open**, or run the command below in Terminal once and open the app. (This command removes the "downloaded from the internet" mark to silence the warning, so use it only on files you trust.)
   ```bash
   xattr -cr "/Applications/My Tiny Library.app"
   ```
4. On macOS, the default notes folder is `~/Documents/MyTinyLibrary`, and the settings file is stored at `~/Library/Application Support/MyTinyLibrary/data/settings.json` (readable only by you, `chmod 600`).

### How the app runs
- When you start the app, a small server that only runs on your PC starts and the screen opens in your default browser. If the app is already running, clicking the icon again **reopens the existing window** instead of starting a new one (only one instance runs at a time).
- There is no separate black window (terminal). **About 3 minutes after you close the app window, the server shuts itself off.** If you click the icon again in the meantime, the existing server simply opens the window.
- If you type the address into a browser yourself, you will see a "Please reopen from the app icon" notice. For security, the app works only in a window opened from the app icon.

### Verify your download (SHA256)
The Releases page includes **`SHA256SUMS.txt`**, which lists a unique value (SHA256 checksum) for each file. If the value of the file you downloaded is **identical** to the one listed there, the file has not been altered along the way.
- **Windows** (PowerShell):
  ```powershell
  Get-FileHash .\MyTinyLibrary-Setup-1.2.3.exe -Algorithm SHA256
  ```
- **macOS** (Terminal):
  ```bash
  shasum -a 256 ~/Downloads/MyTinyLibrary-1.2.3-macos-apple-silicon.dmg
  ```
  (Replace `1.2.3` with the actual name of the file you downloaded.)

### Set up an API key after the first run
1. Click the **API Keys / Settings (gear)** button at the top right of the screen.
2. Choose the AI provider you want (**Google Gemini**, **OpenAI**, **Anthropic Claude**, **OpenRouter**, **Ollama**, or **Custom**) and enter your API key. (Ollama and Custom servers that need no key can be used without one. The server address (Base URL) can be changed only for Ollama and Custom.)
3. Click **[Load models from the API]** to pick from the latest models available to that API key.
4. Click **Save and apply**, and the **AI Chat** on the right and the in-note **follow-up questions** become active right away.  
   *(Your API key is stored only in `settings.json` on your PC (readable only by you), and is sent only to the AI company you chose when you ask a question. The Settings window shows only the last 4 characters of the key. The settings file location is also shown in the Settings window.)*

---

## Key features

### 1. AI chat → insert selected Markdown into your note
- **Clip all**: the **[Clip all]** button under an AI answer adds the whole answer at the drop spot (or the end of the note).
- **Clip selection**: **drag just the sentence or paragraph you want** in an AI answer, and the **[Clip selection]** button that appears moves only that part over cleanly.
- **Clip part**: press **[Clip part]** under an answer, then click the first and last line; only the lines between (headings, paragraphs, list items, tables, code blocks) are moved. Keyboard: Tab and Enter; Esc cancels.
- **Drop spot**: the **[Drop spot]** button in the editor toolbar puts a librarian marker (`<!-- mtl-drop-spot -->`, invisible in other Markdown apps) on the line below the cursor; clips then stack just above it in order. Without a marker, clips go to the end of the note.
- **Use the current note**: turn on **[Use the current note as context]** at the top of the chat, and the AI answers with an understanding of the note you are looking at.

### 2. Ask a follow-up while reading a note → insert below or as a footnote
- In the Markdown preview (or editor), drag a word or sentence you are curious about and click **[Ask about this]**. The AI is asked with the surrounding context.
- When you apply the answer to your note, you can choose one of three ways:
  - **Insert below (collapsible)**: inserted right below the paragraph as a `<details>` collapsible block
  - **Insert below (callout)**: inserted as a `> [!note]` callout (the same boxes as in Obsidian)
  - **Attach as a footnote**: adds `[^number]` after the selected passage and a standard footnote at the bottom of the document (click the footnote number in the preview to see it instantly in a popover)

### 3. An Obsidian-class Markdown editor (CodeMirror 6)
- **Live syntax highlighting and `Ctrl+Z` / `Ctrl+Y` undo/redo** (the undo history is not kept after you quit and reopen the app)
- **Visual table size picker** (6×6 grid, or type a size up to 20×12)
- **Click-to-toggle checkboxes in the preview** (`- [ ]` ↔ `- [x]` updates the source immediately)
- **LaTeX (KaTeX) math** (`$E=mc^2$`, `$$...$$`), **code syntax highlighting and a copy button**
- **Callouts** (`> [!note]`, `> [!tip]`, `> [!warning]`, etc., the same syntax as Obsidian) and **highlighter marks** (`==highlight==`)
- **Paste images from the clipboard (`Ctrl+V`)** and drag-to-attach (saved automatically in an `assets/` folder inside your notes folder, up to 10 MB per image)
- **External images are not loaded automatically**: if a note or AI answer contains an image from the internet (`![](https://...)`), the app shows an **"External image: site name"** link instead of the picture, so your information does not leak. Clicking it opens it in a new window.
- **Find / replace in the document** (`Ctrl+F` find, `Ctrl+H` replace; the find/replace panel follows the UI language)
- **Note size limits**: one note can be up to 5 MB. The list shows up to 20,000 notes and folders up to 20 levels deep, and tells you on screen if the limit is exceeded. Folders starting with a dot (.) and the trash (`.trash`) are not shown in the list.
- **Protection for notes changed by another program**: if you edit the same note outside the app (for example in Obsidian) and then try to save, the app tells you the note was changed by another program and prevents overwriting it.

### 4. Shelf (folder) management, live outline (TOC), and full-text search
- In the **Notes** section of the left **Outline/Notes** tab, you can create and delete nested folders, create notes right inside a folder, **move items by drag and drop**, and rename inline.
- Deleting a note or folder does not erase it immediately. It is moved to a hidden **`.trash`** folder inside your notes folder. If you deleted something by mistake, open the **Trash** button at the top left and press "Restore": it goes back where it was. Items stay until you press "Empty trash" (deleting for good also deletes their previous versions).
- When you save a note, its earlier text is kept automatically in a hidden **`.history`** folder inside your notes folder (at most every 10 minutes per note, up to 50 per note and 90 days). The **Previous versions** button above the note shows what changed and offers "Restore this version".
- The search box's **[Name / Text]** toggle lets you search the text of every `.md` note in the folder, and clicking a result jumps straight to that line.
- The live **outline** in the left tab parses `#` to `######` headings in real time so you can jump with a click.

### 5. Links, backlinks & graph (off by default)
Turn it on in **API key / Settings → Extra features**. Until then nothing new appears on screen.
- Write `[[note name]]` or `[[note name|shown text]]` in a note and the preview turns it into a link to that note. Type `[[` in the editor to pick a note name.
- Clicking a note that doesn't exist asks whether to create it, in the same folder as the current note.
- The 🔗 number in the note's top bar counts the notes that link here. Click it for the list; pick one to jump to the line with the link.
- The **Graph** button shows every note and link on one map. Wheel to zoom, drag to move, search by name, click a dot to open that note.
- When several folders hold a note with the same name, the one in the same folder wins. Write `[[folder/name]]` for another folder and `[[/name]]` for the top folder.

### 6. 13-level library growth rank (My Tiny Library Rank)
As you accumulate knowledge by writing notes and adding footnotes (character `+1 pt` · note `+300 pt` · footnote `+150 pt`), your library rank at the top grows. Click the rank badge at the top to see your progress to the next rank and your statistics.

| Lv | Rank | Points needed | Lv | Rank | Points needed |
| :---: | :--- | :---: | :---: | :--- | :---: |
| **Lv.1** | Humble Bookshelf | `0 pt` | **Lv.8** | District Library | `400,000 pt` |
| **Lv.2** | Fine Bookshelf | `3,000 pt` | **Lv.9** | City Library | `760,000 pt` |
| **Lv.3** | Little Bookcase | `10,000 pt` | **Lv.10** | National Library | `1,300,000 pt` |
| **Lv.4** | Sturdy Bookcase | `24,000 pt` | **Lv.11** | Grand Library | `2,000,000 pt` |
| **Lv.5** | Cozy Study | `50,000 pt` | **Lv.12** | Data Center | `3,000,000 pt` |
| **Lv.6** | Handsome Study | `100,000 pt` | **Lv.13** | **Akashic Records** | `5,000,000 pt` |
| **Lv.7** | Neighborhood Library | `200,000 pt` | | | |

---

## Android reader

There is an Android app for **reading, editing and reviewing** your notes on a phone.

| What it does | What it doesn't do |
| --- | --- |
| Read, edit and create Markdown notes | AI chat, voice, plugins (the phone app has no AI features) |
| View HTML files and PDFs (zoom, jump to a page) | Select or search text in a PDF |
| Review the notes that are due | iPhone (iOS) |
| Works offline | Play Store install (the app is not on the Play Store) |

### Install (APK file)
1. On a phone with Android 10 or later, download **`MyTinyLibrary-*-android.apk`** from the [Releases page](https://github.com/wshin2000-SJman/studymd-ai/releases/latest). The APK appears there from the first release that includes Android.
2. Open the downloaded file. Android asks you to allow "unknown apps" for the app you used (your browser or the Files app). Allow it, then install.
3. On first start the app asks for "All files access". Allow it so notes are kept in `Documents/MyTinyLibrary`. If you tap "Later", the app uses its own private folder for now and shows a notice at the top.
   - To allow it later: on the phone, open **Settings → Apps → My Tiny Library → All files access → Allow**, then swipe the app away in the recent apps screen to close it fully and open it again.
   - Notes written in the app's own folder are not moved to `Documents/MyTinyLibrary` automatically. Copy their text over in the app if you need them there.
   - Notes in the app's own folder are deleted when the app is uninstalled.

### Where are my notes?
In the **`Documents/MyTinyLibrary`** folder on the phone, as ordinary files. To move notes between phone and computer, copy that folder over USB or with any sync app you already use. The list refreshes when you come back to the app or tap ↻ above the list, and the new files show up.

## Keyboard shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl + S` | Save the current note immediately (autosave after 1.2 seconds is on by default) |
| `Ctrl + E` | Switch view mode (preview ↔ split ↔ edit) |
| `Ctrl + F` / `Ctrl + H` | Find / replace in the document |
| `Ctrl + B` / `Ctrl + I` | Toggle bold (`**`) / italic (`*`) |
| `Ctrl + Shift + H` | Toggle highlighter (`==highlight==`) |
| `Ctrl + Shift + X` | Toggle strikethrough (`~~`) |
| `Ctrl + K` / ``Ctrl + ` `` | Insert a link / toggle inline code |
| `Tab` / `Shift + Tab` | Indent / outdent multiple lines |
| `Alt + ↑` / `Alt + ↓` | Move the current line up / down |
| `Ctrl + V` (image) | Save a clipboard screenshot locally and insert the Markdown automatically |

---

## Build from source

```powershell
# 1) Build the frontend (Node.js 22 recommended)
cd frontend
npm.cmd ci
npm.cmd run build

# 2) Build the ultra-light standalone Rust executable (latest stable Rust)
cd ..\rust-server
cargo build --release --locked
Copy-Item target\release\MyTinyLibrary.exe ..\MyTinyLibrary.exe -Force

# 3) Package the Windows installer (Setup.exe) (requires Inno Setup 6; the version is optional)
powershell -ExecutionPolicy Bypass -File ..\installer\build_installer.ps1 -Version 1.2.3
```

---

## Project structure

```text
studymd-ai/
├── frontend/          # React + TypeScript + Tailwind CSS + CodeMirror 6 + KaTeX
├── rust-server/       # Ultra-light standalone Rust (Axum) server & multi-LLM streaming router
└── installer/         # Inno Setup 6 Windows setup wizard script (KR/EN/JP)
```

---

## Fonts

All English and Korean text on screen is shown in **D2Coding** (NAVER, SIL Open Font License 1.1). The font is bundled inside the program, so it looks the same on Windows, macOS, and Linux. Only the Regular weight is included, and bold text is made by the browser emboldening the regular font. Full license text: `frontend/src/assets/fonts/D2Coding-OFL.txt`

## License

Released under the [MIT License](LICENSE). Anyone may use, modify and redistribute it, including commercially, as long as copies keep the original copyright notice and license text. The bundled D2Coding font is under the SIL Open Font License 1.1 noted above.

---

## Author

- **Wonseup Shin** — [https://wsshin.vercel.app/](https://wsshin.vercel.app/)

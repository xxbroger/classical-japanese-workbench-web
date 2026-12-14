# Classical Japanese Workbench — Windows app (and shared interface)

A local-first philological studio for reading, parsing, annotating and translating premodern Japanese and
Kanbun texts (*setsuwa*, *nikki*, *monogatari*, *waka*, *kanbun* prefaces, *engi*, etc.).

This repository holds the **Windows app** (`desktop/`, an Electron shell) and the **interface it shares with
the Mac app** (`src/`). The Mac app lives in
[`xxbroger/classical-japanese-workbench`](https://github.com/xxbroger/classical-japanese-workbench).

**Just want to use it?** Download the installers from
[`xxbroger/classical-japanese-workbench-releases`](https://github.com/xxbroger/classical-japanese-workbench-releases).

## Feature Highlights

- **Vertical (*Tategaki*) & Horizontal Reading Stage**:
  - Three-layer aligned pipeline: **原文** → optional **書き下し** → **English Translation**, with a side-by-side companion sentence editor and interactive sentence-to-paragraph highlighting.
  - Full philological inline markup with one-click editor toolbar buttons:
    - **Furigana** (`+振仮名`): `漢字（ふりがな）` (strict kana-only detection keeps regular non-furigana parentheses like `（延暦六年）` untouched) with `All` / `Hover` / `Off` display modes.
    - **Kanbun Kunten**: `^レ`, `^一`, `^二`, `^上`, `^下`, `^一レ` for *kaeriten*; `_ズ`, `_テ`, `_ナリ` for *okurigana*, plus a show/hide *kunten* (*hakubun*) toggle.
    - **Inline Split Notes (`割注`)** (`+割注`): `((［考］恐有|脱字))` or `((考恐有脱字))` with automatic or explicit column breaks and boxed sigla (`［考］`, `［校］`, `［注］`).
    - **Alternative Readings (`+訓読`)** (`[[訓1|訓2]]`) & **Witness Variants (`+校異`)** (`{{本文|校異}}`) with interactive click popovers.
  - Kyūjitai / Shinjitai folding search (`⌘F` / `Ctrl+F`) across the current text or the entire nested Library folder tree.
- **In-Browser Offline MDict (`.mdx` / `.mdd`) Dictionaries**:
  - Open **Dict** (`⌥⌘D` / `Ctrl+Alt+D`) → **Manage** and click **+ Add Dictionary Folder…** (or **+ Add `.mdx` / `.mdd` Files…**) to load local `.mdx` / `.mdd` / `.css` dictionaries read-only.
  - Select any word in the text and press `⌘D` / `Ctrl+D` (or `Alt+D`) for the resizable Quick-Look popover with kyūjitai/historical-kana fallback (`Matched via「…」`) and one-click `+ Add to Note`.
- **Easy Importing, Word (`.docx`) Export & Safe Backups**:
  - Import individual shared `.md` texts directly via **`+ Text` → `Import .md File…`** or by dragging and dropping `.md` / `.json` files onto the window.
  - Pure-JS Word `.docx` export (`⇧⌘E` / `Ctrl+Shift+E`) with vertical (`縦書き`) or horizontal (`横書き`) layout options per Japanese layer, sequential native Word footnotes, and native double-column `割注`.
  - Lossless `.md` sharing (`⇧⌘M` / `Ctrl+Shift+M`), full `.json` backups (`⌘S` / `Ctrl+S`), and safe **Merge & Keep Existing** vs. **Replace Entire Library** backup import (`⌘O` / `Ctrl+O`) with automatic pre-import safety snapshots (`⇧⌘D` / `Ctrl+Shift+D`) and optional live `.json` file auto-sync on Chrome/Edge.
- **Library Vault (Obsidian-style, Chrome/Edge)**: the whole library can live in a user-chosen folder — `<Library>/<Folder…>/<Text>/text.md` (readable Markdown + embedded lossless JSON) with attachments beside each text, `.workbench/vault.json` for library ids/order and kun selections, `.workbench/trash/` for deleted texts. Incremental saves (only changed texts), folder moves on rename/move, rescan on window focus or ↻ (Finder renames rename texts, loose `.md` files become texts), launch screen for the folder permission, and recovery of edits not yet written when a tab closed. IndexedDB remains a cache. Implemented in `src/vault-browser.js`.
- **Layered Library Tree**: Libraries → nested Folders → Texts → Attachments, each level collapsible (state remembered), with hover actions, right-click menus, and drag-and-drop across libraries. Stored as `state.libraries` + `doc.libraryId`; `state.folders` is kept as the union of all libraries' folders for backward compatibility.
- **Attachments Viewer & In-Browser Crop OCR** (ported from the macOS app):
  - Attach PDFs and manuscript image sets to any text (hover 📎, drag-and-drop onto the viewer or a text in the tree). Files use the same `<Folder>/<Text Title>/` relative paths as the Mac app's `Library Sources/` and are kept out of the `.json` backup. Two storage backends (Settings → Attachment Storage): **browser** (IndexedDB, default) or **a folder on disk** (Chrome/Edge File System Access — real files, move-in migration, re-authorization via "Reconnect Folder", ↻ Scan Folder for files added in Finder). `.zip` backup/restore works with both and unpacks straight into the Mac folder.
  - Docked viewer with 右開き / 左開き page turning, 見開き spreads, wheel/pinch zoom, rotation, paragraph → page pinning and 連動 Sync. Backups from the Mac app keep their attachment records and show **File needed → Locate…** until the files are supplied.
  - **🔍 Inspect**: drag a box around a character or short strip and read it with **Custom v3** (`koten-parseq-custom-v3.onnx`) or **NDL Lite** (`parseq-ndl-32x384-tiny-10.onnx`) via onnxruntime-web (WASM, loaded from jsDelivr on first use). `src/parseq-core.js` reproduces `metom/parseq_crop_worker.py` exactly (Pillow 11.3 bicubic resize, orientation rule, greedy decode). Models are loaded once from disk and cached in the browser; **Save Pair** exports a Mac-compatible `training_corrections` .zip. (Metom, pop-out window and full-page NDL OCR remain Mac-only.)
- **Optional AI Scholar & PDF Transcription**:
  - Bring Your Own Key (BYOK) support for **Google Gemini**, **Anthropic Claude**, **OpenAI**, **OpenRouter**, **DeepSeek**, **xAI Grok**, local **Ollama / OpenAI-compatible** endpoints, or the optional **Local CLI Bridge** (`start-cli-bridge.command` for `agy`, `claude`, or `codex`) in Settings (`⌘,` / `Ctrl+,`).
  - Client-side PDF page rendering & CJK text extraction (`⇧⌘P` / `Ctrl+Shift+P`) powered by `pdf.js` + Vision AI to transcribe vertical editions and pin headnotes/footnotes (`頭注` / `脚注` / `補注`) onto matching words.

## Keyboard Shortcuts (macOS / Windows & Linux)

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| Search text or library | `⌘F` | `Ctrl+F` |
| Quick-lookup selected word | `⌘D` (or `⌥D`) | `Ctrl+D` (or `Alt+D`) |
| Open / close Dictionary panel | `⌥⌘D` | `Ctrl+Alt+D` |
| Open / close AI Agent panel | `⌥⌘A` | `Ctrl+Alt+A` |
| Show / hide Notes & Comments | `⌥⌘N` | `Ctrl+Alt+N` |
| Show / hide Library sidebar | `⌃⌘S` | `Ctrl+Alt+S` |
| Enable / hide 書き下し layer | `⇧⌘K` | `Ctrl+Shift+K` |
| Switch 原文 / 書き下し / English | `⌥1` / `⌥2` / `⌥3` | `Alt+1` / `Alt+2` / `Alt+3` |
| Show / hide Attachments viewer | `⌥4` | `Alt+4` |
| Attach / manage attachments | `⌥⌘O` | `Ctrl+Alt+O` |
| Extract text from PDF with AI | `⇧⌘P` | `Ctrl+Shift+P` |
| Export Word (`.docx`) | `⇧⌘E` | `Ctrl+Shift+E` |
| Export lossless Markdown (`.md`) | `⇧⌘M` | `Ctrl+Shift+M` |
| Save full backup (`.json`) | `⌘S` | `Ctrl+S` |
| Import backup or `.md` | `⌘O` | `Ctrl+O` |
| Browser Storage & Snapshots | `⇧⌘D` | `Ctrl+Shift+D` |
| Settings & API Keys | `⌘,` | `Ctrl+,` |

## Repository layout

```text
desktop/      Windows app (Electron): main process, native files, updater, tests, installer build
              -> see desktop/README.md for building and testing
src/          Interface shared with the Mac app (the Mac copy is Resources/WebUI/ in the Mac repo)
scripts/      Helper scripts (build_web.py built the former single-file browser edition, no longer maintained)
.github/      Windows test build and release workflows
```

The former plain-browser edition (a single `.html` file) is no longer maintained; only the Windows and Mac
apps are.

## Licence and credits

The software is open source under the [MIT License](LICENSE), © 2026 the author of Classical Japanese
Workbench. You may use, copy, change and share it, as long as the copyright notice and licence are kept.

The components by others that the apps include (NDL古典籍OCR-Lite, PDF.js, ONNX Runtime Web, Electron and
others) keep their own licences, and the built-in sample texts' transcriptions and translations are under
CC BY-SA 4.0: see [`src/THIRD-PARTY-NOTICES.txt`](src/THIRD-PARTY-NOTICES.txt).

The texts, translations and notes you create with the software are yours.

## How to cite

If the software helped your research, please cite it. GitHub's **Cite this repository** button (from
[`CITATION.cff`](CITATION.cff)) gives ready-made APA and BibTeX entries, for example:

> Classical Japanese Workbench (version X.Y.Z) [Computer software]. 2026.
> https://github.com/xxbroger/classical-japanese-workbench-releases

Questions and problems: open an issue on the
[releases repository](https://github.com/xxbroger/classical-japanese-workbench-releases/issues).

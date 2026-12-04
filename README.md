# Classical Japanese Workbench — Standalone Web Edition (`.html`)

A cross-platform, browser-based philological studio for reading, parsing, annotating, and translating premodern Japanese and Kanbun texts (*setsuwa*, *nikki*, *monogatari*, *waka*, *kanbun* prefaces, *engi*, etc.) on **macOS, Windows, and Linux**.

> **New here or non-technical?** Start with the plain-language **[User Guide (`USER_GUIDE.md`)](USER_GUIDE.md)**—it explains everything you need to open the app, read and annotate texts, and share your work, with zero coding jargon.

## Quick Start (Zero Install)

1. Save **`Classical-Japanese-Workbench.html`** (from `dist/Classical-Japanese-Workbench.html` or the latest GitHub Release) to your computer.
2. **Double-click** `Classical-Japanese-Workbench.html` to open it in any modern desktop browser (**Chrome** or **Edge** recommended for one-click dictionary folders and automatic `.json` backup sync; **Safari** and **Firefox** also supported).
3. All texts, highlights, footnotes, comments, and preferences are saved **locally in your browser** on your own machine—nothing is uploaded to any third-party server unless you choose to use the optional AI panel.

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
| Extract text from PDF with AI | `⇧⌘P` | `Ctrl+Shift+P` |
| Export Word (`.docx`) | `⇧⌘E` | `Ctrl+Shift+E` |
| Export lossless Markdown (`.md`) | `⇧⌘M` | `Ctrl+Shift+M` |
| Save full backup (`.json`) | `⌘S` | `Ctrl+S` |
| Import backup or `.md` | `⌘O` | `Ctrl+O` |
| Browser Storage & Snapshots | `⇧⌘D` | `Ctrl+Shift+D` |
| Settings & API Keys | `⌘,` | `Ctrl+,` |

## Repository Structure & Developer Workflow

```text
Classical Japanese Workbench Web App/
├── USER_GUIDE.md                           # Plain-language guide for non-technical scholars
├── README.md                               # Project overview & developer documentation
├── dist/
│   └── Classical-Japanese-Workbench.html   # Single-file standalone app for end users
├── src/                                    # Modular source files for clean Git diffs
│   ├── index.html
│   ├── styles.css
│   ├── mdict-browser.js                    # Pure-JS MDict v1.2/v2.0 (.mdx/.mdd) engine
│   ├── browser-bridge.js                   # Browser storage, AI fetch, PDF.js & shortcuts shim
│   ├── seed-corpus.js
│   ├── export.js
│   ├── dictionary.js
│   ├── ai-agent.js
│   └── app.js
├── scripts/
│   ├── build_web.py                        # Syncs from Mac WebUI (optional) & builds dist/ HTML
│   └── local_cli_bridge.py                 # Optional localhost:8787 bridge for agy/claude/codex
├── start-cli-bridge.command                # macOS double-click launcher for Local CLI Bridge
├── .github/workflows/
│   └── release.yml                         # Auto-builds & attaches .html to GitHub Releases
└── build.sh
```

### Building Locally

```bash
# Rebuild dist/Classical-Japanese-Workbench.html from modular src/ files:
./build.sh

# Pull latest UI updates from Classical-Japanese-Workbench-Mac/Resources/WebUI/ and rebuild:
./build.sh --sync-from-mac
```

## Private GitHub Distribution & Selected Access Setup

Note: Private access control on hosted *GitHub Pages* URLs requires a paid GitHub Enterprise Cloud plan, whereas a **Private GitHub Repository + GitHub Releases** is **100% free** on standard GitHub accounts and gives invited collaborators clean versioned downloads of `Classical-Japanese-Workbench.html`.

### 1. Create the Private Repository & Push

1. On GitHub, click **New repository**, name it e.g. `Classical-Japanese-Workbench-Web`, select **Private**, and leave "Initialize with a README" unchecked.
2. Push this folder:
   ```bash
   cd "~/Classical Japanese Workbench Web App"
   git remote add origin https://github.com/<YOUR_GITHUB_USERNAME>/Classical-Japanese-Workbench-Web.git
   git push -u origin main
   ```

### 2. Publish an Official Versioned Release (Automatic via GitHub Actions)

Whenever you tag a version and push the tag, `.github/workflows/release.yml` automatically builds `Classical-Japanese-Workbench.html` and attaches it to a new **GitHub Release**:

```bash
git tag v1.0.0
git push origin v1.0.0
```

### 3. Grant Selected Collaborators Access

1. Open your repository on GitHub → **Settings** → **Collaborators** → **Add people**.
2. Invite reading-group members or colleagues by their GitHub username or email.
3. Invited users simply visit the repository's **Releases** tab, click **`Classical-Japanese-Workbench.html`** to download the latest version, and open it in their browser on macOS, Windows, or Linux.

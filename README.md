# Classical Japanese Workbench — Standalone Web Edition (`.html`)

A cross-platform, browser-based philological studio for reading, parsing, annotating, and translating premodern Japanese and Kanbun texts (*setsuwa*, *nikki*, *monogatari*, *waka*, *kambun* prefaces, *engi*, etc.) on **macOS, Windows, and Linux**.

## Quick Start for Users (Zero Install)

1. Download **`Classical-Japanese-Workbench.html`** from the latest **GitHub Release** (or open `dist/Classical-Japanese-Workbench.html`).
2. Double-click `Classical-Japanese-Workbench.html` to open it in any modern desktop browser (**Chrome** or **Edge** recommended for one-click folder permissions and live `.json` file sync; **Safari** and **Firefox** also supported).
3. All texts, highlights, footnotes, comments, and UI preferences are saved **locally in your browser (`IndexedDB`)** on your own machine—nothing is uploaded to any third-party server unless you invoke an AI provider with your own API key.

## Feature Highlights

- **Vertical (*Tategaki*) & Horizontal Reading Stage**:
  - Full Kanbun *kunten* rendering (`^レ`, `^一`, `^二`, `^上`, `^下`, `^一レ` for *kaeriten*; `_ズ`, `_テ`, `_ナリ` for *okurigana*), show/hide *kunten* (*hakubun* toggle), and furigana display modes (`All` / `Hover` / `Off`).
  - Three-layer aligned pipeline: **原文** → optional **書き下し** → **English Translation**, with interactive sentence-to-paragraph span mapping, `[[訓1|訓2]]` alternative kun-reading selectors, and `{{本文|校異}}` witness apparatus popovers.
  - Kyūjitai / Shinjitai folding search (`⌘F` / `Ctrl+F`) across the current text or the entire nested Library folder tree.
- **In-Browser Offline MDict (`.mdx` / `.mdd`) Dictionaries**:
  - Open **Dict** (`⌥⌘D` / `Ctrl+Alt+D`) → **Manage** and click **+ Add Dictionary Folder…** (or **+ Add .mdx / .mdd Files…**) to load your local `.mdx` / `.mdd` / `.css` dictionaries strictly read-only.
  - Select any word in the text and press `⌘D` / `Ctrl+D` (or `Alt+D`) for the 8-edge resizable Quick-Look popover with draggable multi-entry splitters, kyūjitai/historical-kana fallback (`Matched via「…」`), and one-click `+ Add to Note`.
- **Multi-Provider AI Scholar & Client-Side PDF Extraction**:
  - Bring Your Own Key (BYOK) support for **Google Gemini**, **Anthropic Claude**, **OpenAI**, **OpenRouter**, **DeepSeek**, **xAI Grok**, and local **Ollama / OpenAI-compatible** endpoints (`⌘,` / `Ctrl+,` → Settings).
  - Client-side PDF page rendering & CJK text extraction (`⇧⌘P` / `Ctrl+Shift+P`) powered by `pdf.js` + Vision AI to transcribe vertical editions and automatically pin headnotes/footnotes (`頭注` / `脚注` / `補注`) onto matching words in your text.
  - Before/after AI edit confirmation preview + one-click **Undo All Changes in Run** checkpoint rollback.
- **Word (`.docx`), Lossless Markdown (`.md`), & Local `.json` File Sync**:
  - Pure-JS Word `.docx` generator (`⇧⌘E` / `Ctrl+Shift+E`) with vertical (`縦書き`) or horizontal (`横書き`) layout options per Japanese layer and sequential native Word footnotes.
  - Lossless `.md` sharing (`⇧⌘M` / `Ctrl+Shift+M`), full/merge `.json` backups (`⌘S` / `Ctrl+S`, `⌘O` / `Ctrl+O`), rolling IndexedDB safety snapshots (`⇧⌘D` / `Ctrl+Shift+D`), and optional live `.json` file auto-sync to OneDrive / iCloud Drive / Dropbox on Chromium browsers.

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
│   └── build_web.py                        # Syncs from Mac WebUI (optional) & builds dist/ HTML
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

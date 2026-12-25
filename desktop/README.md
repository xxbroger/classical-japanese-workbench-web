# Classical Japanese Workbench — Windows app

Electron shell around the web edition in `../src`. See `../CLAUDE.md` §2 and §5 for the design.

Double-click `Start Workbench.cmd`, or in PowerShell (plain `npm` may be blocked by the execution policy):

```powershell
cd desktop
npm.cmd install # first time only: downloads Electron, pdf.js and onnxruntime into desktop\node_modules
npm.cmd start   # runs the app
npm.cmd test    # automated check (uses a throwaway data folder, never your real one)
```

- `main.js`: window, `app://workbench/` protocol serving `../src`, native actions (IPC).
- `preload.js`: exposes `window.cjwNative` to the page.
- `../src/electron-bridge.js`: added to `index.html` only by `main.js`; takes over the bridge actions
  answered natively and leaves the rest to `browser-bridge.js`. The single-file HTML builds never include it.

User data: `%APPDATA%\Classical Japanese Workbench\` (`workbench_state.json`, `preferences.json`,
`Backups\auto_backup_<day>.json` ×15, plus the browser storage Electron keeps there). The JSON file is the
main copy; browser storage is the fallback.

## Native so far

`loadBootData` / `saveState` / `savePrefs` (file + daily backups, flushed before the window closes),
`backupCorruptState`, `createPreImportBackup`, `exportFile` (Windows Save dialog). Requests from the page to
other sites (AI providers, Ollama, local CLI bridge) go through the main process (`net.fetch`), so CORS
doesn't apply. pdf.js and onnxruntime ship inside the app (phase 4).

Phase 2:
- `native-fs.js` + "Native folders and files" in `electron-bridge.js`: the vault, attachments-folder and
  dictionary code keep using File System Access handles, but get handles backed by Node `fs` (Windows dialogs,
  no permission prompts). Only folders/files picked in a dialog are reachable (`folder-access.json`); names
  Windows forbids and `..` are refused. Handles stored in IndexedDB are revived (`IDBRequest.result` getter).
  `.mdx`/`.mdd` files are read piece by piece (`NativeLazyFile`); other files are cached while unchanged.
- `ai-keys.js`: keys encrypted with `safeStorage` in `ai-keys.json`; the page holds `cjwkey-<provider>-<token>`
  stand-ins, swapped for the real key in `cjw:httpFetch` only for that provider's host (custom: its base URL).
  Keys found in browser storage are moved over on first start.
- `cli-agents.js`: port of `scripts/local_cli_bridge.py`. The page's requests to the bridge URL are answered
  over IPC (nothing listens on a port). `.cmd` launchers go through `cmd.exe` with only fixed, quoted args;
  prompts go via stdin or a file.

Sentence Editor in its own window (`cwPopout*` actions): a second `BrowserWindow` loading
`index.html?window=editor`, which never saves; edits go to the main window, as on the Mac.

Phase 3:
- Attachments are always files. Unless the user picks another folder, they live in `Library Sources\` in the
  data folder, like the Mac (`defaultAttachmentsFolder` in `native-fs.js`, `adoptDefaultFolder` in
  `attachments-browser.js`); attachments an earlier version kept in browser storage are moved there on start.
  "Show in Explorer" (`sourceRevealInFinder`) selects the file or opens the text's folder; `revealDataFolder`
  opens the data folder. "Use Browser Storage" becomes "Use Default Folder" on Windows.
- Menus mirror the Mac's (`buildMenu` in `main.js`), Ctrl for ⌘. All shortcuts are handled in the page
  (`browser-bridge.js`, `app.js`, "Keyboard shortcuts" in `electron-bridge.js`); the menus only display them
  (`registerAccelerator: false`), so nothing runs twice and Playwright can test them.
- Icon: `build\icon.ico` / `icon.png`, made from the Mac's `AppIcon.icns` by `scripts\make-icon.js`
  (`npx.cmd electron scripts\make-icon.js`).

Phase 4:
- Nothing is loaded from the internet. `main.js` serves `app://workbench/vendor/pdfjs/` (`pdfjs-dist` 3.11.174),
  `vendor/ort/` (`onnxruntime-web` 1.31.1, single-threaded WASM) and `vendor/models/` (`desktop/models/`), and
  sends a Content-Security-Policy with `index.html`: scripts only from the app (`'unsafe-inline'` stays for the
  interface's inline handlers), `'wasm-unsafe-eval'` for the OCR engine, no `eval`/`new Function`.
- The official NDL古典籍OCR-Lite PARSeq model is built in: `scripts\fetch-ocr-model.js` (runs before
  `npm start` / `npm test`) downloads `parseq-ndl-32x384-tiny-10.onnx` and its CC BY 4.0 `LICENCE` from
  ndl-lab/ndlkotenocr-lite at a pinned commit, checked by SHA-256, into `models\ndlkotenocr-lite\` (not in git).
  `attachments-browser.js` uses it when the user hasn't loaded their own; Settings shows it as "Built in".
  Custom v3 is still loaded with "Load .onnx Model(s)…" (kept in browser storage), never bundled.

Phase 5 (installer):
- `npm.cmd run dist` makes `dist\Classical-Japanese-Workbench-<version>-windows-setup.exe` with electron-builder
  (config: `"build"` in `package.json`). NSIS one-click, **per user** (no admin; installs to
  `%LOCALAPPDATA%\Programs\classical-japanese-workbench\`), x64, Start menu + desktop shortcuts. Uninstalling
  keeps the data folder. Not code-signed, so SmartScreen warns on first run (More info → Run anyway).
- Packed: `app.asar` = `main.js`, `preload.js`, `native-fs.js`, `ai-keys.js`, `cli-agents.js`, `build\icon.ico`;
  `resources\webui\` = `../src`; `resources\vendor\{pdfjs,ort,models}` = only the pdf.js / onnxruntime files
  the app loads, plus the NDL Lite model. pdf.js and onnxruntime are devDependencies, so no `node_modules`
  are packed; `main.js` picks the folders by `app.isPackaged`.
- `npm.cmd run test:packaged` runs every test against `dist\win-unpacked` (`tests/launch-options.mjs`).

Phase 6 (updates and GitHub builds):
- `updater.js` mirrors the Mac's `UpdateManager.swift`: checks at launch (every 12 h, hourly with test builds) and
  from Help → Check for Updates…; Help → Receive Test Builds opts into pre-releases. Only `windows-v<version>`
  releases with `…-windows-setup.exe` + `.sig` count. The `.sig` (Ed25519 over the installer's SHA-256) must match
  the Mac's public key (`update-key.js`). Then the windows close and save, and as its last step the app starts the
  installer itself (detached, `/S --updated --force-run`), which reopens the app. Versions before 1.1.6 went through
  a hidden, detached PowerShell, which never ran: they can't update themselves, so 1.1.6 or later has to be
  installed once by hand from the download link. Settings in
  `update-settings.json` in the data folder. The development copy never checks by itself.
- `scripts/sign-update.js` writes the `.sig` from the `CJW_SIGNING_KEY` environment variable; refuses a key that
  doesn't match `update-key.js`.
- `.github/workflows/windows-test-build.yml`: every push to `main` builds on `windows-latest`, version
  `<major.minor>.<run number>`, runs `test:packaged`, signs, installs/uninstalls silently as a check, and
  publishes a pre-release `windows-v<version>` titled "Windows — Classical Japanese Workbench <version> (test
  build)" in the releases repo (never marked Latest). `windows-release-to-everyone.yml` (manual) turns it into a
  normal release; it only touches `windows-v` tags. It also copies that installer, renamed
  `Classical-Japanese-Workbench-windows-setup.exe`, into the release tagged `windows-latest`, giving a permanent
  download link (`…/releases/download/windows-latest/Classical-Japanese-Workbench-windows-setup.exe`). Neither
  updater reads that release. The releases repo's `README.md` (its front page, for colleagues) links to it.
- Tests: `tests/updater.mjs` (local stand-in for GitHub, throwaway key, harmless stand-in installer; `CJW_UPDATE_*`
  variables are honoured only by the development copy). `tests/update-install.mjs` lets a packaged app update itself
  with a real signed installer; it changes the installed app, so only the GitHub build runs it.

Tests (`npm.cmd test` runs all): `smoke`, `editor-window`, `native-files`, `ai-keys`, `cli-agents`,
`windows-polish`, `memos`, `sidebar-import`, `ocr`, `updater` in `tests/`. Each uses its own throwaway folders, so
several can run at once, except `editor-window`, which needs the keyboard focus to itself.

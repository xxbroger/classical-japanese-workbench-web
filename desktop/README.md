# Classical Japanese Workbench — Windows app

Electron shell around the web edition in `../src`. See `../CLAUDE.md` §2 and §5 for the design.

Double-click `Start Workbench.cmd`, or in PowerShell (plain `npm` may be blocked by the execution policy):

```powershell
cd desktop
npm.cmd install # first time only: downloads Electron into desktop\node_modules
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

## Native so far (phase 1)

`loadBootData` / `saveState` / `savePrefs` (file + daily backups, flushed before the window closes),
`backupCorruptState`, `createPreImportBackup`, `exportFile` (Windows Save dialog). Requests from the page to
other sites (AI providers, Ollama, local CLI bridge) go through the main process (`net.fetch`), so CORS
doesn't apply; the pdf.js / onnxruntime CDNs load directly. Everything else (dictionaries, vault, attachments,
OCR) is still the browser code.

Sentence Editor in its own window (`cwPopout*` actions): a second `BrowserWindow` loading
`index.html?window=editor`, which never saves; edits go to the main window, as on the Mac.
Tests: `tests/smoke.mjs`, `tests/editor-window.mjs` (`npm.cmd test` runs both).

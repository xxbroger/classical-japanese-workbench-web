# Classical Japanese Workbench — Web edition, and the Windows app built from it

Read this first. It hands over the Windows version and summarises decisions made while building the
Mac app and this web edition, so you don't have to rediscover them.

The person you work with is not a software developer. They
can run commands they're given and send screenshots. Explain choices in plain language, ask before
anything hard to undo, and tell them exactly what to click or type when something has to happen on
their side (GitHub settings, installers, secrets).

---

## 1. Repositories and folders

| What | Where | Notes |
|---|---|---|
| **This repo**: web edition, plus the Windows app | private `xxbroger/classical-japanese-workbench-web` (on the Mac: `~/Classical Japanese Workbench Web App/`) | `src/` = the interface. `dist/` = single-file HTML builds. The Windows app goes in `desktop/` (new). |
| **Mac app** (reference, and the other half of every shared change) | private `xxbroger/classical-japanese-workbench` (on the Mac: `~/Classical Japanese Workbench Local/`) | Swift/AppKit around a WKWebView. Its interface lives in `Resources/WebUI/`. Read its `CLAUDE.md` and ` HANDOFF.md` (leading space in the name). |
| **Public downloads and updates**, shared by Mac and Windows | public `xxbroger/classical-japanese-workbench-releases` | Mac releases are tagged `v1.1.3` etc. **Windows releases must be tagged `windows-v<version>`** (see §6). |

Clone the Mac repo next to this one (`..\classical-japanese-workbench`) for reference: its Swift files
define every native action the interface expects.

Rules:
- **Never** run `build.sh --sync-from-mac` or `build_web.py --sync-from-mac`. It points at an old
  OneDrive copy and would overwrite this edition's browser-specific code.
- Build the web edition with `python scripts/build_web.py` → `dist/Classical-Japanese-Workbench.html`
  and `dist/Classical-Japanese-Workbench-Share.html` (sample-library build with a separate IndexedDB
  name). The single-file HTML must keep working in plain Chrome/Edge: the Windows shell is an
  **addition**, not a replacement.
- `.github/workflows/release.yml` (already here) builds the HTML on every push. It's harmless; leave it
  unless it gets in the way.

## 2. How the interface talks to its "engine"

The interface (`app.js`, `sources.js`, `export.js`, `dictionary.js`, `ai-agent.js`, `seed-corpus.js`)
never touches files directly. It calls

```js
nativeBridge.invoke(action, params)   // → window.webkit.messageHandlers.workbench.postMessage({action, ...params})
```

- **Mac**: Swift answers (`MainWindowController.handleWorkbenchAction`, `VaultManager`,
  `SourceLibraryManager`, `AIService`, `MetomService`, `ParseqCropService`, `UpdateManager`, …).
- **Web**: `src/browser-bridge.js` defines a stand-in `window.webkit` and answers in the browser:
  - **state and prefs**: IndexedDB (`loadBootData`, `saveState`, `savePrefs`, `backupCorruptState`,
    `createPreImportBackup`)
  - **dictionaries**: `src/mdict-browser.js` (MDict .mdx/.mdd parser). Actions: `dictList`,
    `dictLookup`, `dictSuggest`, `dictAddFolder`, `dictRemoveFolder`, `dictToggleEnabled`, `dictMove`,
    `dictReload`.
  - **AI**: direct HTTPS calls to the providers with the user's key. Actions: `aiChat`, `aiCancel`,
    `aiGetConfig`, `aiSaveKey`, `aiDeleteKey`, `aiFetchModels`, `aiUpdatePrefs`. There's also an optional
    local CLI bridge, `scripts/local_cli_bridge.py`, which is insecure if left running (CORS `*`, no
    token): in the desktop app, replace it with spawning `claude`/`codex`/`agy` directly from the main
    process.
  - **files**: export/import and PDF text extraction (`exportFile`, `importJsonFile`,
    `importMarkdownFile`, `pdfSelectFile`, `pdfExtractPages`, `revealDataFolder`). Window actions
    (`startWindowDrag`, `zoomWindow`, `updateWindowSubtitle`) do nothing in a browser.
  - **anything else** goes to `window.CJWAttachmentsBridge` (`src/attachments-browser.js`):
    - attachments, stored in IndexedDB or in a user folder via File System Access
    - page rendering with pdf.js
    - **crop OCR** (`src/parseq-core.js` + onnxruntime-web). It reproduces the Mac's Python worker
      exactly, including the **Pillow 11.3 bicubic resize**. Keep it bit-exact.
    - Save Pair, zip backup
  - **Library vault**: `src/vault-browser.js` (`window.CJWVault`), an Obsidian-style folder. Layout:
    `<Library>/<Folder…>/<Text>/text.md` (readable Markdown + embedded lossless JSON), attachments beside
    each text, `.workbench/vault.json`, `.workbench/trash/`. Plain `.md` files get a path-derived id
    (`pathId`). **The layout must stay identical across editions** so one vault opens everywhere. The Mac
    does the same natively in `VaultManager.swift` + `Resources/WebUI/vault-native.js`.

**So the Windows shell only has to answer the same actions with real native code.** Plan: a preload
script exposes a small IPC API (e.g. `window.cjwNative`), and a new `src/electron-bridge.js` loaded
after `browser-bridge.js` takes over the actions it implements natively, leaving the rest to the
browser code. In a plain browser, `window.cjwNative` is absent and nothing changes.

## 3. Shared interface code: keep both editions in step

`app.js`, `sources.js`, `export.js`, `dictionary.js`, `ai-agent.js`, `styles.css` and `index.html` exist
in both `src/` here and `Resources/WebUI/` in the Mac repo. They differ only where an edition needs to.
When you change one for a feature or fix that isn't platform-specific, port it to the other repo and
mention it to the user. A push to the Mac repo's `main` makes a Mac test build automatically (see its
`CLAUDE.md`).

Code that is inert on the web but used on Mac, and that Windows can reuse:
- **Separate Sentence Editor window** (`IS_CW_POPOUT`, `popOutCompanionWindow`, `__cwApplyFromPopout`,
  `__cwPopoutFocus`, `__cwPopoutReceiveDoc`, `__cwPopoutDockTo`, …). On Mac, a second window loads the
  same page with `window.__CJW_EDITOR_POPOUT__ = true`. Edits travel to the main window, and only the main
  window saves.
- `body.cw-can-popout` hides the Float button where a real window exists.

## 4. Decisions already made (don't undo)

- **Library tree**: Libraries → nested Folders → Texts → Attachments (`state.libraries`,
  `doc.libraryId`; `state.folders` is kept as the union for compatibility).
- **Paragraph ↔ attachment-page links were removed** from the UI (no page chips, no 連動 Sync, no
  📌 Pin). Old `para.sourceRef` data is kept but ignored.
- **Sentence Editor**:
  - ‹ Prev / Next › buttons (⌥⌘↑/↓; Ctrl+Alt+↑/↓ on Windows).
  - Each layer can be shown or hidden per text.
  - Layer widths are draggable, and boxes are resizable (sizes remembered).
  - On Mac it opens in its own window by default (no Float), and can dock Bottom or Left. Windows should
    match the Mac.
- **Furigana**: `漢字（よみ）`, or `｜base（よみ）` / `|base（よみ）` to mark where a reading starts (the
  bar is never shown).
- **Crop OCR models**:
  - The fine-tuned **Custom v3** model is personal: shared builds don't include it, and the UI hides it
    when missing.
  - Shared builds include only the official **NDL古典籍OCR-Lite** and **SakanaAI/Metom** models.
  - Dictionaries are never bundled.
- Full-page OCR is not needed outside the Mac.
- Shortcuts use Ctrl where the Mac uses ⌘ (the web edition already handles this).

## 5. The Windows app: suggested plan

Agree the plan with the user before building. Suggested phases, each ending in something they can try:

1. **Shell.**
   - Electron app in `desktop/` (`package.json`, `main.js`, `preload.js`) that loads the interface from
     `src/`.
   - Serve it from a custom `app://` protocol (registered as standard + secure) rather than `file://`, so
     IndexedDB and fetch behave like a normal site.
   - Data lives in Electron's `userData`. `npm start` runs it.
   - Done when: texts persist across restarts, and dictionaries, export, import and AI work.
2. **Native files.**
   - Vault with no browser permission prompts (mirror the Mac's `vault*` actions in `VaultManager.swift`;
     identical folder layout).
   - Attachments folder.
   - Save/open dialogs.
   - AI keys in Electron `safeStorage`.
   - Built-in CLI agents, replacing `local_cli_bridge.py`.
3. **Windows polish.**
   - Separate Sentence Editor window with Dock Bottom/Left.
   - Menus and shortcuts.
   - App icon (from the Mac repo's `Resources/AppIcon.icns` or its `--generate-icns` drawing).
4. **OCR.**
   - Ship the official NDL Lite PARSeq ONNX model inside the app, so crop OCR works without the user
     picking model files. Custom v3 stays a "choose file" option.
   - **Metom** needs Python + PyTorch (the Mac bundles python-build-standalone and pinned packages in
     its `package.sh`). Treat it as optional and ask the user before adding roughly 1 GB to the installer.
5. **Installer.**
   - electron-builder, NSIS, **per-user install** (no admin, so the app can update itself), x64 (ask
     about ARM64).
   - Without a code-signing certificate, Windows SmartScreen shows "Windows protected your PC" (More info
     → Run anyway). Tell the user, and offer to write a one-page guide for colleagues.
6. **Automatic updates** (§6) and a GitHub Actions build (§7).

Testing:
- The interface can be tested headless (Playwright with a stubbed bridge).
- The Electron app can be driven with Playwright's `_electron.launch`.
- Native behaviour has to be tried on the user's PC: ask for screenshots.

## 6. Automatic updates: mirror the Mac

The Mac updater is `Sources/ClassicalJapaneseWorkbench/UpdateManager.swift` in the Mac repo; read it.
The Windows app should behave the same:

**Behaviour**
- Check on launch (at most every 12 h; every hour with test builds on) and from a **Check for Updates…**
  menu item.
- Ask before installing: **Update and Restart / Later / Skip This Version**. Show the release notes.
- A **Receive Test Builds** menu checkbox opts into GitHub pre-releases (test builds). Off by default.
- User data must live outside the install folder, so updates never touch it.

**Finding a release**
- `GET https://api.github.com/repos/xxbroger/classical-japanese-workbench-releases/releases?per_page=30`
- Skip drafts. Skip pre-releases unless test builds are on.
- **Only consider tags starting with `windows-v`.** Take the highest version that has both assets:
  - `Classical-Japanese-Workbench-<version>-windows-setup.exe`
  - `Classical-Japanese-Workbench-<version>-windows-setup.exe.sig`

**Verifying a download**
- The `.sig` is the base64 **Ed25519 signature of the 32-byte SHA-256 digest** of the .exe (the digest is
  what gets signed, not the file).
- The public key is the Mac's `CJWUpdatePublicKey`: base64 of the raw 32-byte key, in the Mac repo's
  `Resources/Info.plist`. Build it into the app.
- Refuse anything that doesn't verify. Then run the installer silently and relaunch.
- Node verification:

```js
const crypto = require('crypto');
const raw = Buffer.from(PUBLIC_KEY_B64, 'base64');                      // 32 bytes
const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
const key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
const digest = crypto.createHash('sha256').update(fs.readFileSync(exePath)).digest();
const ok = crypto.verify(null, digest, key, Buffer.from(sigB64.trim(), 'base64'));
```

**Signing** (CI or a local release script). The private key file is base64 of the raw 32-byte key:

```js
const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(keyB64.trim(), 'base64')]);
const priv = crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
const sig = crypto.sign(null, digest, priv).toString('base64');
```

Check the derived public key equals the built-in one before publishing.

Don't use electron-updater's GitHub provider: it assumes every "latest" release has its own `latest.yml`,
which fails when a Mac release is the latest in the shared repo. A small updater like the Mac's is
simpler and uses the same key.

## 7. Builds through GitHub (like the Mac)

Mirror the Mac repo's `.github/workflows/test-build.yml` and `release-to-everyone.yml`:
- **On every push to `main`**:
  - Build the installer on `windows-latest`.
  - Version = `<major.minor from desktop/package.json>.<run number>`.
  - Sign the .exe.
  - Publish a **pre-release** tagged `windows-v<version>` in the releases repo.
- **Release to everyone** (manual workflow): turn the newest `windows-v…` pre-release into a normal
  release. Filter tags by prefix so Mac releases are never touched.
- **Secrets** in this repo:
  - `CJW_SIGNING_KEY`: the user adds it from the Mac:
    `gh secret set CJW_SIGNING_KEY --repo xxbroger/classical-japanese-workbench-web < ~/.classical-japanese-workbench/release-signing-key`
  - `RELEASES_TOKEN`: a fine-grained token with Contents read/write on the releases repo only. Its value
    can't be read back from the Mac repo, so the user creates a new one. Walk them through it: Settings →
    Developer settings → Fine-grained tokens; Only select repositories → releases repo; Contents: Read and
    write.
- Lessons from the Mac build:
  - GitHub's hosted Mac machines were sometimes short of capacity. Windows machines usually aren't, but
    if a job sits "queued" for more than ~10 minutes, check the run's annotations.
  - Pushing changes to `.github/workflows/` needs the "workflow" permission on whatever credential is
    pushing.

## 8. Never

- Print, commit or copy the private release key anywhere except the GitHub secret.
- Change the Mac's asset names, tags or public key.
- Bundle dictionaries or the Custom v3 model.
- Break the plain-browser HTML builds.

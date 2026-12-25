# Classical Japanese Workbench — Web edition, and the Windows app built from it

Read this first. It hands over the Windows version and summarises decisions made while building the
Mac app and this web edition, so you don't have to rediscover them.

> **Decision (2026-12-11): only the Mac app and the Windows app are maintained.** The plain-browser
> edition (the single-file HTML in `dist/`) is no longer a product: don't rebuild it, test it, or keep it
> working. The browser code in `src/` (`browser-bridge.js`, `*-browser.js`) stays only because the Windows
> app still uses it for whatever isn't native yet; replace it with native code phase by phase, and remove
> browser-only features once their Windows replacement exists.

The person you work with is not a software developer. They
can run commands they're given and send screenshots. Explain choices in plain language, ask before
anything hard to undo, and tell them exactly what to click or type when something has to happen on
their side (GitHub settings, installers, secrets).

---

## 1. Repositories and folders

| What | Where | Notes |
|---|---|---|
| **This repo**: the Windows app (built on the former web edition) | public `xxbroger/classical-japanese-workbench-web` (on the Mac: `~/Classical Japanese Workbench Web App/`) | `src/` = the interface (shared with the Mac). `desktop/` = the Windows app. `dist/` (former browser builds) was removed from the repo and its history on 2026-12-13. |
| **Mac app** (reference, and the other half of every shared change) | public `xxbroger/classical-japanese-workbench` (on the Mac: `~/Classical Japanese Workbench Local/`) | Swift/AppKit around a WKWebView. Its interface lives in `Resources/WebUI/`. Read its `CLAUDE.md` and ` HANDOFF.md` (leading space in the name). |
| **Public downloads and updates**, shared by Mac and Windows | public `xxbroger/classical-japanese-workbench-releases` | Mac releases are tagged `v1.1.3` etc. **Windows releases must be tagged `windows-v<version>`** (see §6). |

Clone the Mac repo next to this one (`..\classical-japanese-workbench`) for reference: its Swift files
define every native action the interface expects.

Rules:
- **Never** run `build.sh --sync-from-mac` or `build_web.py --sync-from-mac`. It points at an old
  OneDrive copy and would overwrite this edition's browser-specific code.
- The browser HTML builds (`scripts/build_web.py`, `dist/`) are no longer maintained (see the decision
  above). The GitHub workflow that built them was removed on 2026-12-11.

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

`app.js`, `sources.js`, `export.js`, `dictionary.js`, `ai-agent.js`, `memos.js`, `ai-import.js`, `styles.css`
and `index.html` exist in both `src/` here and `Resources/WebUI/` in the Mac repo. They differ only where an edition needs to.
When you change one for a feature or fix that isn't platform-specific, port it to the other repo and
mention it to the user. A push to the Mac repo does **not** make a Mac test build: those come from
`bash test-release.sh "What changed"`, run on the user's Mac when they ask for one (GitHub's Mac build is only a
manual backup; see the Mac repo's `CLAUDE.md`). Here, a push to `main` still publishes a Windows test build (§5a).

Bringing Mac changes over: merge, don't copy. For each shared file, three-way merge the last ported Mac commit,
the new Mac commit and `src/` (`git merge-file`). Last ported: Mac `7e98252` (1.2.5), on 2026-12-25.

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
   - App icon (from the Mac repo's `Resources/AppIcon.icns`).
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

**Progress** (update as phases land):
- Agreed 2026-12-11: no Metom for now (maybe a separate optional download later); x64 only; Windows
  versions start at 1.1.
- Phase 1 built (2026-12-11): `desktop/` (see `desktop/README.md`), `src/electron-bridge.js`,
  `npm test` in `desktop/` (Playwright smoke test). `workbench_state.json` in userData is the main copy:
  Chromium's IndexedDB can lose the last write when the app quits right after saving.
- Separate Sentence Editor window (pulled forward from phase 3 at the user's request, 2026-12-11):
  `desktop/main.js` "Sentence Editor in its own window" mirrors the Mac's `EditorPopoutWindowController`
  + `handleEditorPopoutAction`; served as `index.html?window=editor`. `app.js` `cwPopoutSupported()` also
  accepts `window.__CJW_CAN_POPOUT__` (set by electron-bridge.js; same line in the Mac repo). The web
  `index.html`/`styles.css` gained the Mac's ⧉ Window / Dock Bottom / Dock Left buttons (hidden in browsers).
  Test: `desktop/tests/editor-window.mjs`.
- Phase 2 built (2026-12-11): native folders (vault, attachments folder, dictionaries) via handle shims over
  `desktop/native-fs.js`; AI keys in `safeStorage` (`desktop/ai-keys.js`); built-in CLI agents
  (`desktop/cli-agents.js`, replaces `local_cli_bridge.py` on Windows). Details in `desktop/README.md`.
  "Show in Explorer" for attachments was done in phase 3.
- Phase 3 built (2026-12-11): attachments always stored as files (default `Library Sources\` in the data
  folder, browser-stored ones moved there), Show in Explorer everywhere the web UI offered a .zip download,
  Windows menus mirroring the Mac's (shortcuts handled in the page, menus only display them), app icon from
  the Mac's `AppIcon.icns` (`desktop/scripts/make-icon.js`). Shared fix in both repos: the Sentence Editor
  placement setting says "Window" (not "Float") where the editor opens in its own window; the top-bar
  "Export" menu is now "File" (it also imports and backs up); ←/→ in the Sentence Editor window go to the
  previous/next sentence when the cursor isn't in a box.
  Test: `desktop/tests/windows-polish.mjs`.
- Phase 4 built (2026-12-11): crop OCR and PDFs work offline. pdf.js, onnxruntime-web and the official NDL Lite
  PARSeq model ship inside the app (`app://workbench/vendor/…`; the model is downloaded at build time by
  `desktop/scripts/fetch-ocr-model.js`, pinned commit + SHA-256, not committed). `index.html` gets a
  Content-Security-Policy (no remote scripts, no eval). Custom v3 stays "Load .onnx Model(s)…". Windows-only
  changes (browser-bridge.js, attachments-browser.js, sources.js wording); nothing to port to the Mac.
  Test: `desktop/tests/ocr.mjs`.
- Phase 5 built (2026-12-11): `npm.cmd run dist` in `desktop/` makes the per-user x64 NSIS installer
  `Classical-Japanese-Workbench-<version>-windows-setup.exe` (electron-builder; details in `desktop/README.md`).
  Package name is `classical-japanese-workbench` (= install folder name; don't change it after release).
  `npm.cmd run test:packaged` runs all tests against the packaged app. Not code-signed (SmartScreen warning).
  Colleague guide: `desktop/INSTALL-WINDOWS.md`. It assumes phase 6: Windows releases are **titled starting
  with "Windows"** (e.g. "Windows — Classical Japanese Workbench 1.1.12") and the app checks for updates
  itself; keep the two in step.
- Phase 6 built (2026-12-11): `desktop/updater.js` + `desktop/update-key.js` (Mac's public key),
  `desktop/scripts/sign-update.js`, `.github/workflows/windows-test-build.yml` and
  `windows-release-to-everyone.yml` (details in `desktop/README.md`). Test: `desktop/tests/updater.mjs`,
  and `desktop/tests/update-install.mjs` (a real update, on GitHub's machine). Update and Restart never worked before
  1.1.6 (2026-12-25): anyone on an older version must install once by hand from the download link.
  Secrets: `CJW_SIGNING_KEY` was already set in this repo; `RELEASES_TOKEN` must be added by the user.
- Mac 1.2.5 brought over (2026-12-25; approved for a test build, not yet released to everyone):
  - **Memo pages** (`memos.js`, `doc.memos`): private notes under a text, left out of exports unless ticked. Any
    code that replaces a whole text object must keep its memos (`carryMemosOver` / `keepLocalMemos` in
    `memos.js`), `normalizeDocSchema` must keep the field, and `text.md` is written with
    `{ includeMemos: true }`. Windows versions built before this port drop memos when they save a shared library.
    Unsaved edits left by such a version are recovered without wiping memos (`memos: true` mark in
    `vault-browser.js`).
  - One right sidebar (`#sideRail`) with Dictionary, AI and Notes tabs; `ai-import.js` (Extract and Import with
    External AI, also in the File menu); kunten beside furigana; highlights inside 割注 and several notes on one
    word; gear icon; owl logo (`src/app-icon.png`, `desktop/build/icon.*`).
  - Actions added: `dictReorder` (`mdict-browser.js`; both windows share the order through a BroadcastChannel),
    `cwPopoutRaise` (`main.js`: restore, show, focus), `openExternalLink` (http, https and mailto only).
  - Windows-only: Electron has no `prompt()`, so ask for text with `window.__cjwAskText` (`electron-bridge.js`).
    ⌘ in tooltips and placeholders becomes Ctrl by itself (`adaptShortcutTextForNonApple`); in other text write
    Ctrl.
  - Tests: `desktop/tests/memos.mjs`, `desktop/tests/sidebar-import.mjs`, and window-raise checks in
    `editor-window.mjs`.

Testing:
- The interface can be tested headless (Playwright with a stubbed bridge).
- The Electron app can be driven with Playwright's `_electron.launch`.
- Native behaviour has to be tried on the user's PC: ask for screenshots.

## 5a. Where things stand, and how to make a change now

All six phases are built (see Progress above). Day to day:

1. Edit `src/` (interface) or `desktop/` (Windows shell). If the change is to shared interface code and isn't
   Windows-specific, make the same change in the Mac repo's `Resources/WebUI/` (§3) and say so.
2. On Windows: `cd desktop; npm.cmd test` (all tests; uses throwaway data folders). The tests use Windows
   paths and `.cmd` launchers, so on a Mac don't try to run them: push and let the GitHub build test.
3. Commit with a message a colleague could read (it becomes the test build's release note) and push `main`.
   `.github/workflows/windows-test-build.yml` builds on `windows-latest`, runs every test against the
   packaged app, signs, test-installs, and publishes a pre-release `windows-v1.1.<run>` in the releases repo.
   Pushes that change only `.md` files are skipped. Watch it with
   `gh run list --repo xxbroger/classical-japanese-workbench-web` / `gh run watch <id>`.
4. Tell the user the test build can be installed from the installed app with Help → Check for Updates…
   (with Help → Receive Test Builds on).
5. When the user says it's good: `gh workflow run windows-release-to-everyone.yml --repo
   xxbroger/classical-japanese-workbench-web` (optionally `-f version=1.1.7 -f notes="…"`).

The user tries things by double-clicking `desktop\Start Workbench.cmd` (development copy) or with the
installed app; both use the same data folder, `%APPDATA%\Classical Japanese Workbench`, and only one can run
at a time. PowerShell blocks plain `npm` there: give `npm.cmd` commands.

Sharing (2026-12-12): Windows 1.1.1 was released to everyone. Colleagues get one permanent link,
`https://github.com/xxbroger/classical-japanese-workbench-releases/releases/download/windows-latest/Classical-Japanese-Workbench-windows-setup.exe`,
which "release to everyone" refreshes (a fixed-name copy in the `windows-latest` release). The releases repo's
`README.md` is the public front page (downloads for both platforms, features, basic use, shortcuts), with a
Japanese twin `README.ja.md` (linked both ways at the top: "English | 日本語"; Japanese paragraphs are not
hard-wrapped, since GitHub would show the line breaks as spaces). Both are edited directly in that repo; change
them together. Sections: Download, Installing on Windows / on a Mac, What it does, Basic use, shortcuts, Your
data, Updates, How to cite, Licence and credits, Problems? (contact = issues on the releases repo, which keeps
the user anonymous). The Mac install steps must match the Mac's `Resources/Package/READ ME FIRST.txt` (Terminal
`xattr -dr com.apple.quarantine …`, not "Open Anyway", which can leave the OCR tools blocked). Keep both pages in
step when features, shortcuts or install steps change. The pages are published straight to the releases repo
with `gh api -X PUT repos/…/contents/<file>` (no clone needed; pass the current `sha` when replacing).
The Windows releases (`windows-v…`) are never marked Latest; Latest stays the Mac's. The README's Mac link is
the Mac's own permanent link, `…/releases/download/mac-latest/Classical-Japanese-Workbench-mac.dmg` (refreshed by
the Mac repo's `release.sh`; Mac core test builds have no disk image, so `/releases/latest` can't be used for new
users). Leave `mac-latest` alone from here, as the Mac side leaves `windows-latest` alone.

Licence and credits (updated 2026-12-13, when both source repos became public): the software is open source
under the **MIT License**; the user stays anonymous, so the copyright holder is "the author of Classical Japanese
Workbench" everywhere (never add a personal name). Root `LICENSE` and `src/LICENSE.txt` (MIT text) and
`src/THIRD-PARTY-NOTICES.txt` (every bundled component of both apps with MIT and Apache texts, plus the sample
texts' sources; sample transcriptions/translations are CC BY-SA 4.0) are shared files: identical copies in the Mac
repo (root `LICENSE`, `Resources/WebUI/`) and, as `LICENSE` / `THIRD-PARTY-NOTICES.txt`, in the releases repo. Both
apps open them from Help → License and Credits (Mac: app menu) and the About window. When a bundled component is
added, removed or upgraded, update the notices in all three places. The copyright line ("… MIT License.") also sits
in `desktop/package.json` (`build.copyright`), `desktop/main.js` (`COPYRIGHT` and the About text), the Mac's
`Info.plist`, `AppDelegate.swift` and the Mac DMG's `READ ME FIRST.txt`. `CITATION.cff` drives GitHub's "Cite this
repository".

Anonymity in a public repo: commit as `the author of Classical Japanese Workbench
<358550564+xxbroger@users.noreply.github.com>` (set `git config user.name/user.email` in every clone). Never write
the user's name, home-folder paths (`/Users/<name>/…`, `C:\Users\<name>\…`), cloud-folder names or affiliation
into files, sample data, commit messages or notes: use `~/…` or `%USERPROFILE%\…`. The history was rewritten on
2026-12-13 to remove these, and `src/share-sample.json` (it contained the user's name and quoted modern
commentaries) and `dist/` were removed from it. Everything in `src/` ships inside the Windows installer, so keep
personal or third-party material out of `src/`.

Open items (ask the user before starting any):
- `desktop/INSTALL-WINDOWS.md` (guide for colleagues) can be shared now.
- Possible later: Metom as an optional download (§5, phase 4), ARM64 builds, a code-signing certificate
  (removes the SmartScreen warning), and replacing the remaining browser code in `src/*-browser.js`.
- `RELEASES_TOKEN` (added 2026-12-12) expires if it was created with an expiry date: if the publish step
  fails with an authentication error, have the user make a new token (§7) and replace the secret.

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

Modelled on the Mac repo's `.github/workflows/test-build.yml` (since then only a manual backup there) and `release-to-everyone.yml`:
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

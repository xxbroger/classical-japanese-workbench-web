// Classical Japanese Workbench — Windows app (Electron main process)
//
// Loads the same interface as the web edition (../src) from a private app://workbench/ origin,
// so IndexedDB and fetch behave like a normal secure site. The interface talks to its "engine"
// through window.webkit.messageHandlers.workbench (see src/browser-bridge.js); src/electron-bridge.js,
// injected into index.html only here, takes over the actions this file implements natively.
//
// User data lives in %APPDATA%\Classical Japanese Workbench, never in the install folder.

"use strict";

const { app, BrowserWindow, Menu, dialog, ipcMain, net, protocol, session, shell } = require("electron");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { registerNativeFs } = require("./native-fs");
const { registerAiKeys, resolveHeaders } = require("./ai-keys");
const { registerCliAgents, cancelAllCliAgents } = require("./cli-agents");
const updater = require("./updater");

const APP_NAME = "Classical Japanese Workbench";
const APP_HOST = "workbench";
const APP_ORIGIN = `app://${APP_HOST}`;

// Data folder: set before anything touches userData. A test run can point it elsewhere.
app.setName(APP_NAME);
app.setPath("userData", process.env.CJW_USER_DATA_DIR || path.join(app.getPath("appData"), APP_NAME));
if (process.platform === "win32") app.setAppUserModelId("com.xxbroger.classical-japanese-workbench");

const WEBUI_DIR = app.isPackaged ? path.join(process.resourcesPath, "webui") : path.resolve(__dirname, "..", "src");
const DATA_DIR = app.getPath("userData");

// Copyright notice and the licence / third-party credits shipped with the interface (src/LICENSE.txt,
// src/THIRD-PARTY-NOTICES.txt; the Mac app ships the same two files)
const COPYRIGHT = "© 2026 the author of Classical Japanese Workbench. MIT License.";
function openLegalFiles() {
  for (const name of ["THIRD-PARTY-NOTICES.txt", "LICENSE.txt"]) shell.openPath(path.join(WEBUI_DIR, name));
}
const BACKUPS_DIR = path.join(DATA_DIR, "Backups");
const STATE_FILE = path.join(DATA_DIR, "workbench_state.json");
const PREFS_FILE = path.join(DATA_DIR, "preferences.json");
const WINDOW_STATE_FILE = path.join(DATA_DIR, "window-state.json");
const KEEP_AUTO_BACKUPS = 15;
// The Mac app's icon, converted by scripts/make-icon.js
const WINDOW_ICON = path.join(__dirname, "build", "icon.ico");

protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true }
  }
]);

// Only one copy at a time: two windows writing the same library would overwrite each other.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let mainWindow = null;

// ---------------------------------------------------------------------------
// app:// protocol: serves ../src, with electron-bridge.js added to index.html
// ---------------------------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".onnx": "application/octet-stream",
  ".bcmap": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8"
};

function injectDesktopScripts(html, isEditorWindow) {
  const tag = '<script src="./electron-bridge.js"></script>';
  const anchor = '<script src="./browser-bridge.js"></script>';
  let out = html;
  if (!out.includes(tag)) {
    out = out.includes(anchor)
      ? out.replace(anchor, `${anchor}\n${tag}`)
      : out.replace(/<script src="\.\/seed-corpus\.js"><\/script>/, `${tag}\n$&`); // fallback
  }
  if (isEditorWindow) {
    // The separate Sentence Editor window: same page, showing only the editor (as on the Mac)
    const flag = '<script>window.__CJW_EDITOR_POPOUT__ = true; document.documentElement.classList.add("cw-popout-window");</script>';
    out = out.replace(/<script src="\.\//, `${flag}\n$&`);
  }
  return out;
}

// Libraries and the OCR model shipped inside the app, served under app://workbench/vendor/…
// so nothing is loaded from the internet (the browser edition used CDNs).
// (Installed app: copied to resources\vendor\ by the "extraResources" in package.json.)
const VENDOR_DIRS = app.isPackaged ? {
  pdfjs: path.join(process.resourcesPath, "vendor", "pdfjs"),
  ort: path.join(process.resourcesPath, "vendor", "ort"),
  models: path.join(process.resourcesPath, "vendor", "models")
} : {
  pdfjs: path.join(__dirname, "node_modules", "pdfjs-dist"),
  ort: path.join(__dirname, "node_modules", "onnxruntime-web", "dist"),
  models: path.join(__dirname, "models")
};

// Content Security Policy for the interface: scripts only from the app itself (no CDNs or
// remote code), WebAssembly allowed for the OCR engine. Network requests stay open because
// AI providers and local servers (Ollama etc.) are reached from the page.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "frame-src 'self' about: data: blob:",
  "connect-src 'self' data: blob: https: http:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'"
].join("; ");

function resolveAppPath(rel) {
  const m = /^\/vendor\/([^/]+)(\/.*)$/.exec(rel);
  const root = m ? (Object.prototype.hasOwnProperty.call(VENDOR_DIRS, m[1]) ? VENDOR_DIRS[m[1]] : null) : WEBUI_DIR;
  if (!root) return null;
  const filePath = path.resolve(root, "." + (m ? m[2] : rel));
  if (filePath !== root && !filePath.startsWith(root + path.sep)) return null;
  return filePath;
}

async function handleAppRequest(request) {
  const url = new URL(request.url);
  if (url.host !== APP_HOST) return new Response("Not found", { status: 404 });
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/" || rel === "") rel = "/index.html";
  const filePath = resolveAppPath(rel);
  if (!filePath) return new Response("Forbidden", { status: 403 });
  try {
    const ext = path.extname(filePath).toLowerCase();
    const headers = { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-cache" };
    if (path.dirname(filePath) === WEBUI_DIR && path.basename(filePath).toLowerCase() === "index.html") {
      const html = await fsp.readFile(filePath, "utf8");
      headers["Content-Security-Policy"] = CONTENT_SECURITY_POLICY;
      return new Response(injectDesktopScripts(html, url.searchParams.get("window") === "editor"), { status: 200, headers });
    }
    if (request.method === "HEAD") {
      const st = await fsp.stat(filePath);
      if (!st.isFile()) throw new Error("not a file");
      headers["Content-Length"] = String(st.size);
      return new Response(null, { status: 200, headers });
    }
    const data = await fsp.readFile(filePath);
    headers["Content-Length"] = String(data.length);
    return new Response(data, { status: 200, headers });
  } catch (err) {
    return new Response("Not found", { status: 404 });
  }
}

// ---------------------------------------------------------------------------
// Storage files (same names as the Mac's StorageManager): a real copy of the
// library beside the browser storage, plus rolling daily backups.
// ---------------------------------------------------------------------------
async function ensureDataDirs() {
  await fsp.mkdir(BACKUPS_DIR, { recursive: true });
}

async function writeFileAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, data);
  try {
    await fsp.rename(tmp, filePath);
  } catch (err) {
    // Windows can refuse a rename over a file another program (antivirus, sync) has open: retry once
    await new Promise(r => setTimeout(r, 120));
    try {
      await fsp.rename(tmp, filePath);
    } catch (err2) {
      await fsp.rm(tmp, { force: true });
      throw err2;
    }
  }
}

function localDayStamp(d = new Date()) {
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function localTimeStamp(d = new Date()) {
  const p = n => String(n).padStart(2, "0");
  return `${localDayStamp(d)}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

let lastAutoBackupDay = "";
async function writeDailyBackupIfNeeded(json) {
  const today = localDayStamp();
  const target = path.join(BACKUPS_DIR, `auto_backup_${today}.json`);
  if (lastAutoBackupDay === today && fs.existsSync(target)) return;
  await writeFileAtomic(target, json);
  lastAutoBackupDay = today;
  await pruneAutoBackups();
}

async function pruneAutoBackups() {
  const names = (await fsp.readdir(BACKUPS_DIR)).filter(n => /^auto_backup_.*\.json$/i.test(n)).sort();
  const excess = names.length - KEEP_AUTO_BACKUPS;
  for (let i = 0; i < excess; i++) {
    await fsp.rm(path.join(BACKUPS_DIR, names[i]), { force: true });
  }
}

// Writes are queued so a slow disk never writes an older state after a newer one.
let stateWriteChain = Promise.resolve();
function queueStateWrite(json) {
  const run = stateWriteChain.then(async () => {
    await ensureDataDirs();
    await writeFileAtomic(STATE_FILE, json);
    await writeDailyBackupIfNeeded(json);
  });
  stateWriteChain = run.catch(() => {});
  return run;
}

async function readTextIfExists(filePath) {
  try {
    return await fsp.readFile(filePath, "utf8");
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Window size and position, remembered between launches
// ---------------------------------------------------------------------------
function readWindowStates() {
  try {
    const s = JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, "utf8"));
    if (s && typeof s === "object") return s.main || s.editor ? s : { main: s };
  } catch (_) {}
  return {};
}

function loadWindowState(key, fallback) {
  const s = readWindowStates()[key];
  if (s && Number.isFinite(s.width) && Number.isFinite(s.height)) return s;
  return fallback;
}

function saveWindowState(win, key) {
  try {
    const b = win.getNormalBounds();
    const all = readWindowStates();
    all[key] = { x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(WINDOW_STATE_FILE, JSON.stringify(all));
  } catch (_) {}
}

function boundsAreVisible(s) {
  if (!Number.isFinite(s.x) || !Number.isFinite(s.y)) return false;
  const { screen } = require("electron");
  return screen.getAllDisplays().some(d => {
    const a = d.workArea;
    return s.x + 80 > a.x && s.x < a.x + a.width - 80 && s.y >= a.y - 10 && s.y < a.y + a.height - 60;
  });
}

// ---------------------------------------------------------------------------
// IPC: the native actions electron-bridge.js asks for
// ---------------------------------------------------------------------------
const EXPORT_FILTERS = {
  docx: [{ name: "Word Document", extensions: ["docx"] }],
  md: [{ name: "Markdown", extensions: ["md"] }, { name: "Text", extensions: ["txt"] }],
  json: [{ name: "Workbench Backup (JSON)", extensions: ["json"] }]
};
const EXPORT_TITLES = {
  docx: "Export Word Document (.docx)",
  md: "Export Markdown (.md)",
  json: "Save Workbench Backup (.json)"
};

let lastExportDir = null;

function registerIpc() {
  ipcMain.handle("cjw:appInfo", () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    dataDir: DATA_DIR,
    packaged: app.isPackaged
  }));

  ipcMain.handle("cjw:readStoredState", async () => ({
    stateJson: await readTextIfExists(STATE_FILE),
    prefsJson: await readTextIfExists(PREFS_FILE)
  }));

  ipcMain.handle("cjw:writeState", async (_e, json) => {
    if (typeof json !== "string" || !json) throw new Error("Missing state JSON");
    await queueStateWrite(json);
    return { ok: true };
  });

  ipcMain.handle("cjw:writePrefs", async (_e, json) => {
    if (typeof json !== "string") throw new Error("Missing preferences JSON");
    await ensureDataDirs();
    await writeFileAtomic(PREFS_FILE, json);
    return { ok: true };
  });

  // Copies the current state file into Backups (before an import, or when the saved state was unreadable)
  ipcMain.handle("cjw:snapshotState", async (_e, kind) => {
    const current = await readTextIfExists(STATE_FILE);
    if (!current) return { backupName: null };
    await ensureDataDirs();
    const prefix = kind === "corrupt" ? "workbench_state.corrupt" : "pre_import";
    const name = `${prefix}_${localTimeStamp()}.json`;
    await writeFileAtomic(path.join(BACKUPS_DIR, name), current);
    return { backupName: name };
  });

  ipcMain.handle("cjw:openDataFolder", async () => {
    await ensureDataDirs();
    const err = await shell.openPath(DATA_DIR);
    return { ok: !err, path: DATA_DIR };
  });

  ipcMain.handle("cjw:openExternalLink", (_e, url) => {
    if (/^(https?:\/\/|mailto:)\S+$/i.test(url)) shell.openExternal(url);
    return { ok: true };
  });

  ipcMain.handle("cjw:exportFile", async (e, opts) => {
    const o = opts || {};
    const fileType = String(o.fileType || "txt");
    const suggestedName = path.basename(String(o.suggestedName || "export.txt"));
    const encoding = o.encoding === "base64" ? "base64" : "utf8";
    const data = encoding === "base64" ? Buffer.from(String(o.data || ""), "base64") : Buffer.from(String(o.data || ""), "utf8");
    const win = BrowserWindow.fromWebContents(e.sender);
    const defaultDir = lastExportDir || app.getPath("documents");
    const res = await dialog.showSaveDialog(win, {
      title: EXPORT_TITLES[fileType] || "Export File",
      defaultPath: path.join(defaultDir, suggestedName),
      filters: [...(EXPORT_FILTERS[fileType] || []), { name: "All Files", extensions: ["*"] }]
    });
    if (res.canceled || !res.filePath) return { saved: false };
    await writeFileAtomic(res.filePath, data);
    lastExportDir = path.dirname(res.filePath);
    return { saved: true, path: res.filePath };
  });

  // Network requests made on behalf of the interface (AI providers, Ollama, local helpers).
  // Done here instead of in the page so the providers' browser (CORS) rules don't block them.
  const inflight = new Map();
  ipcMain.handle("cjw:httpFetch", async (_e, reqId, req) => {
    const r = req || {};
    const url = new URL(String(r.url || ""));
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only http(s) requests are allowed");
    const ctrl = new AbortController();
    inflight.set(reqId, ctrl);
    try {
      // AI keys: the page sends stand-ins; the real key is added here, for that provider's server only
      const init = { method: r.method || "GET", headers: resolveHeaders(url.toString(), r.headers || {}), signal: ctrl.signal };
      if (r.body != null && !/^(GET|HEAD)$/i.test(init.method)) {
        init.body = typeof r.body === "string" ? r.body : Buffer.from(r.body);
      }
      const resp = await net.fetch(url.toString(), init);
      const body = Buffer.from(await resp.arrayBuffer());
      return {
        status: resp.status,
        statusText: resp.statusText,
        headers: Array.from(resp.headers.entries()),
        body
      };
    } catch (err) {
      if (ctrl.signal.aborted) return { aborted: true };
      throw err;
    } finally {
      inflight.delete(reqId);
    }
  });
  ipcMain.handle("cjw:httpAbort", (_e, reqId) => {
    const ctrl = inflight.get(reqId);
    if (ctrl) ctrl.abort();
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Menu (a fuller Windows menu comes in phase 3)
// ---------------------------------------------------------------------------
// The Mac app's menus, with Ctrl where the Mac uses ⌘ (Sources/ClassicalJapaneseWorkbench/AppDelegate.swift
// in the Mac repo). The interface handles the shortcuts itself (src/browser-bridge.js, app.js and the
// "Keyboard shortcuts" section of src/electron-bridge.js); menu items only show them ("page" below),
// so a key press never runs twice.
function runInMain(code) {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
  win.webContents.executeJavaScript(code, true).catch(err => console.error("Menu command failed:", err));
}

// Undo/Redo act on whichever window is in front (the Sentence Editor window has its own fields)
function runInFocused(code) {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(code, true).catch(err => console.error("Menu command failed:", err));
}

function buildMenu() {
  const call = (fn, args = "") => () => runInMain(`if (window.${fn}) window.${fn}(${args});`);
  // A shortcut the interface already handles: shown in the menu, not registered again
  const page = (accelerator) => ({ accelerator, registerAccelerator: false });

  const template = [
    {
      label: "&File",
      submenu: [
        { label: "New Text…", ...page("CmdOrCtrl+N"), click: call("openNewDocModal", "''") },
        { label: "New Folder…", ...page("CmdOrCtrl+Shift+N"), click: call("openFolderModal", "'create', ''") },
        { type: "separator" },
        { label: "Attach / Manage Attachments…", ...page("CmdOrCtrl+Alt+O"), click: call("openManageSourcesModal") },
        { label: "Extract Text from PDF with AI…", ...page("CmdOrCtrl+Shift+P"), click: call("openPdfExtractModal") },
        { label: "Extract and Import with External AI…", click: call("openAiImportModal") },
        { label: "Feed / Edit Raw Text…", ...page("CmdOrCtrl+Shift+R"), click: call("openRawTextModal") },
        { label: "Edit Text Info…", ...page("CmdOrCtrl+I"), click: call("openEditDocInfoModal") },
        { type: "separator" },
        { label: "Import / Restore Backup (.json)…", ...page("CmdOrCtrl+O"), click: call("triggerImportJson") },
        { label: "Save Full Backup (.json)…", ...page("CmdOrCtrl+S"), click: call("exportJsonBackup") },
        { type: "separator" },
        { label: "Export Word Document (.docx)…", ...page("CmdOrCtrl+Shift+E"), click: call("exportWordDocx") },
        { label: "Export Markdown (.md)…", ...page("CmdOrCtrl+Shift+M"), click: call("exportMarkdown") },
        { type: "separator" },
        { label: "Show Attachments Folder in Explorer", ...page("CmdOrCtrl+Shift+L"), click: call("revealLibrarySourcesRootInFinder") },
        { label: "Show Data Folder in Explorer", ...page("CmdOrCtrl+Shift+D"), click: () => { ensureDataDirs().then(() => shell.openPath(DATA_DIR)); } },
        { type: "separator" },
        { label: "Settings…", ...page("CmdOrCtrl+,"), click: call("openSettingsModal") },
        { type: "separator" },
        { label: "Close Window", ...page("CmdOrCtrl+W"), click: (_item, win) => { if (win) win.close(); } },
        { role: "quit", label: "E&xit", accelerator: "" }
      ]
    },
    {
      label: "&Edit",
      submenu: [
        { label: "Undo", ...page("CmdOrCtrl+Z"), click: () => runInFocused("if (window.__nativeMenuUndo) window.__nativeMenuUndo();") },
        { label: "Redo", ...page("CmdOrCtrl+Y"), click: () => runInFocused("if (window.__nativeMenuRedo) window.__nativeMenuRedo();") },
        { type: "separator" },
        { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }
      ]
    },
    {
      label: "&View",
      submenu: [
        { label: "Show 原文 (Original Text)", ...page("CmdOrCtrl+1"), click: call("setStageView", "'primary'") },
        { label: "Show 書き下し (Kakikudashi)", ...page("CmdOrCtrl+2"), click: call("setStageView", "'kakikudashi'") },
        { label: "Toggle English Translation Pane", ...page("CmdOrCtrl+3"), click: call("toggleEnglishProductPane") },
        { label: "Toggle Attachments Viewer", ...page("CmdOrCtrl+4"), click: call("toggleSourceViewerPane") },
        { label: "Enable / Hide 書き下し Layer for Text", ...page("CmdOrCtrl+Shift+K"), click: call("toggleDocKakikudashiLayer") },
        { type: "separator" },
        { label: "Toggle Library Sidebar", ...page("CmdOrCtrl+Alt+S"), click: call("toggleSidebar") },
        { label: "Toggle Notes && Comments Panel", ...page("CmdOrCtrl+Alt+N"), click: call("toggleNotesRail") },
        { label: "Quick Lookup Selected Word", ...page("CmdOrCtrl+D"), click: call("quickLookupActiveSelection") },
        { label: "Toggle Dictionary Panel", ...page("CmdOrCtrl+Alt+D"), click: call("toggleDictionaryPanel") },
        { label: "Toggle AI Agent Panel", ...page("CmdOrCtrl+Alt+A"), click: call("toggleAiAgentPanel") },
        { type: "separator" },
        { label: "Bigger Text", ...page("CmdOrCtrl+="), click: call("adjustFontSize", "1.5") },
        { label: "Smaller Text", ...page("CmdOrCtrl+-"), click: call("adjustFontSize", "-1.5") },
        { label: "Reset Text Sizes", ...page("CmdOrCtrl+0"), click: call("resetAllFontSizes") },
        { type: "separator" },
        { role: "togglefullscreen", label: "Toggle Full Screen", accelerator: "F11" }
      ]
    },
    {
      label: "&Window",
      submenu: [
        { role: "minimize" },
        { label: "Maximize / Restore", click: (_item, win) => { if (win) (win.isMaximized() ? win.unmaximize() : win.maximize()); } }
      ]
    },
    {
      label: "&Help",
      submenu: [
        {
          label: `About ${APP_NAME}`,
          click: async () => {
            const { response } = await dialog.showMessageBox(mainWindow, {
              type: "info",
              title: APP_NAME,
              message: APP_NAME,
              detail: `Version ${app.getVersion()} (Windows, ${process.arch})\n\nReading, parsing, annotating and translating Classical Japanese texts.\n\n${COPYRIGHT}\nOpen source under the MIT License; see License and Credits for the terms and for the components by others it includes.\n\nData folder: ${DATA_DIR}`,
              buttons: ["OK", "License and Credits"],
              defaultId: 0,
              cancelId: 0,
              noLink: true
            });
            if (response === 1) openLegalFiles();
          }
        },
        { label: "License and Credits", click: () => openLegalFiles() },
        { type: "separator" },
        { label: "Check for Updates…", click: () => updater.checkFromMenu() },
        { label: "Receive Test Builds", type: "checkbox", checked: updater.receiveTestBuilds(), click: () => updater.toggleTestBuilds() },
        { type: "separator" },
        {
          label: "Troubleshooting",
          submenu: [
            { role: "reload", label: "Reload Interface", accelerator: "" },
            { role: "toggleDevTools", label: "Developer Tools", accelerator: "CmdOrCtrl+Shift+I" }
          ]
        }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------------------
// Windows: shared helpers
// ---------------------------------------------------------------------------
function baseWebPreferences() {
  return {
    preload: path.join(__dirname, "preload.js"),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    spellcheck: false
  };
}

// Links to websites open in the normal browser; an app window never navigates away.
function keepWindowOnApp(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (ev, url) => {
    if (!url.startsWith(APP_ORIGIN + "/")) {
      ev.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });
}

// Asks the page to write anything still waiting to be saved; resolves when it is done (max 4 s).
function flushPage(win) {
  return new Promise(resolve => {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed()) return resolve();
    let timer = null;
    const onReady = e => { if (e.sender === win.webContents) done(); };
    function done() {
      clearTimeout(timer);
      ipcMain.removeListener("cjw:readyToClose", onReady);
      resolve();
    }
    ipcMain.on("cjw:readyToClose", onReady);
    timer = setTimeout(done, 4000);
    win.webContents.send("cjw:beforeClose");
  });
}

// Closing a window first lets its page save (and runs `beforeFlush`, e.g. closing the editor window).
function saveBeforeClosing(win, stateKey, beforeFlush) {
  let ready = false;
  let closing = false;
  win.on("close", ev => {
    saveWindowState(win, stateKey);
    if (ready || win.webContents.isDestroyed() || win.webContents.isCrashed()) return;
    ev.preventDefault();
    if (closing) return;
    closing = true;
    (async () => {
      try {
        if (beforeFlush) await beforeFlush();
        await flushPage(win);
      } finally {
        ready = true;
        if (!win.isDestroyed()) win.close();
      }
    })();
  });
}

// Calls window.<fn>(<payload>) in a window's page. `fn` is always one of the fixed names below.
function callPage(win, fn, payload) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return Promise.resolve();
  const args = payload === undefined ? "" : JSON.stringify(payload);
  return win.webContents.executeJavaScript(`if (window.${fn}) window.${fn}(${args});`, true).catch(err => {
    console.error(`Calling ${fn} failed:`, err);
  });
}

// ---------------------------------------------------------------------------
// Main window
// ---------------------------------------------------------------------------
function createMainWindow() {
  const ws = loadWindowState("main", { width: 1440, height: 920, maximized: false });
  const opts = {
    width: ws.width,
    height: ws.height,
    minWidth: 900,
    minHeight: 600,
    title: APP_NAME,
    show: false,
    backgroundColor: "#f4efe4",
    icon: WINDOW_ICON,
    webPreferences: baseWebPreferences()
  };
  if (boundsAreVisible(ws)) {
    opts.x = ws.x;
    opts.y = ws.y;
  }
  const win = new BrowserWindow(opts);
  mainWindow = win;
  if (ws.maximized) win.maximize();

  win.once("ready-to-show", () => win.show());
  keepWindowOnApp(win);
  // The editor window hands its last edit to this window before this one saves and closes
  saveBeforeClosing(win, "main", closeEditorWindow);
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
    if (editorWindow && !editorWindow.isDestroyed()) editorWindow.destroy();
  });

  win.loadURL(`${APP_ORIGIN}/index.html`);
  return win;
}

// ---------------------------------------------------------------------------
// Sentence Editor in its own window (mirrors the Mac's EditorPopoutWindowController)
//
// A second copy of the interface that shows only the editor. It starts from the main window's
// current library; every edit is handed to the main window, which saves it. It never saves,
// never opens the vault, and both windows follow the same sentence.
// ---------------------------------------------------------------------------
let editorWindow = null;
let editorStateJson = null;   // the main window's library when the editor window opened
let editorFocus = null;       // the sentence shown, and that text's latest version
let editorLoaded = false;

function setEditorTitle(docTitle) {
  if (!editorWindow || editorWindow.isDestroyed()) return;
  const t = String(docTitle || "").trim();
  editorWindow.setTitle(t ? `Sentence Editor — ${t}` : "Sentence Editor");
}

function callEditor(fn, payload) {
  // Before it has loaded, the editor window asks for the current sentence itself (cwPopoutReady)
  if (!editorLoaded) return Promise.resolve();
  return callPage(editorWindow, fn, payload);
}

function raiseEditorWindow() {
  if (editorWindow.isMinimized()) editorWindow.restore();
  editorWindow.show();
  editorWindow.focus();
}

function openEditorWindow(stateJson, focus) {
  editorStateJson = typeof stateJson === "string" ? stateJson : null;
  editorFocus = focus && typeof focus === "object" ? focus : null;
  if (editorWindow && !editorWindow.isDestroyed()) {
    setEditorTitle(editorFocus && editorFocus.docTitle);
    if (editorFocus) callEditor("__cwPopoutFocus", editorFocus);
    raiseEditorWindow();
    return;
  }

  const { screen } = require("electron");
  const display = mainWindow ? screen.getDisplayMatching(mainWindow.getBounds()) : screen.getPrimaryDisplay();
  const wa = display.workArea;
  const width = Math.round(Math.min(1100, wa.width * 0.55));
  const height = Math.round(Math.min(760, wa.height * 0.75));
  const fallback = { x: wa.x + wa.width - width - 24, y: wa.y + wa.height - height - 40, width, height, maximized: false };
  let ws = loadWindowState("editor", fallback);
  if (!boundsAreVisible(ws)) ws = { ...ws, x: fallback.x, y: fallback.y };

  const win = new BrowserWindow({
    x: ws.x,
    y: ws.y,
    width: ws.width,
    height: ws.height,
    minWidth: 560,
    minHeight: 360,
    title: "Sentence Editor",
    show: false,
    backgroundColor: "#f3efe6",
    icon: WINDOW_ICON,
    webPreferences: baseWebPreferences()
  });
  editorWindow = win;
  editorLoaded = false;
  if (ws.maximized) win.maximize();
  setEditorTitle(editorFocus && editorFocus.docTitle);

  win.on("page-title-updated", ev => ev.preventDefault()); // keep "Sentence Editor — <title>"
  win.once("ready-to-show", () => { win.show(); win.focus(); });
  win.webContents.on("did-start-navigation", (_e, _url, isInPlace, isMainFrame) => { if (isMainFrame && !isInPlace) editorLoaded = false; });
  win.webContents.on("did-finish-load", () => { editorLoaded = true; });
  keepWindowOnApp(win);
  saveBeforeClosing(win, "editor");
  win.on("closed", () => {
    if (editorWindow !== win) return;
    editorWindow = null;
    editorStateJson = null;
    editorLoaded = false;
    // Docked back → the main window shows the editor itself; closed → done editing
    callPage(mainWindow, "__cwPopoutClosed");
  });

  win.loadURL(`${APP_ORIGIN}/index.html?window=editor`);
}

// Closes the editor window (letting it hand over its last edit first); resolves once it is gone.
function closeEditorWindow() {
  const win = editorWindow;
  if (!win || win.isDestroyed()) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(resolve, 6000);
    win.once("closed", () => { clearTimeout(timer); resolve(); });
    win.close();
  });
}

function registerEditorWindowIpc() {
  ipcMain.handle("cjw:popout", async (e, action, body) => {
    const b = body && typeof body === "object" ? body : {};
    const fromEditor = Boolean(editorWindow && !editorWindow.isDestroyed() && e.sender === editorWindow.webContents);

    if (fromEditor) {
      switch (action) {
        case "loadBootData":
          return {
            stateJson: editorStateJson || (await readTextIfExists(STATE_FILE)),
            stateFileExists: true,
            prefsJson: await readTextIfExists(PREFS_FILE)
          };
        case "cwPopoutReady":
          return { focus: editorFocus || {} };
        case "cwPopoutDocChanged": {
          const p = { docId: String(b.docId || ""), docJson: String(b.docJson || ""), kunJson: String(b.kunJson || "") };
          await callPage(mainWindow, "__cwApplyFromPopout", p);
          if (editorFocus && editorFocus.docId === p.docId) {
            editorFocus = { ...editorFocus, docJson: p.docJson, kunJson: p.kunJson };
          }
          return { ok: true };
        }
        case "cwPopoutFocusChanged":
          if (editorFocus) editorFocus = { ...editorFocus, paraId: b.paraId, idx: b.idx };
          setEditorTitle(b.docTitle);
          await callPage(mainWindow, "__cwPopoutFocusChanged", { docId: b.docId || "", paraId: b.paraId || "", idx: b.idx || 0 });
          return { ok: true };
        case "cwPopoutDock": {
          // Back into the main window, docked below or left of the text
          const mode = b.mode === "left" ? "left" : "bottom";
          await callPage(mainWindow, "__cwPopoutDockTo", [mode]);
          setImmediate(() => {
            closeEditorWindow().then(() => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus(); });
          });
          return { ok: true };
        }
        case "savePrefs":
          if (typeof b.json === "string") await callPage(mainWindow, "__cwApplyPrefsFromPopout", [b.json]);
          return { ok: true };
        default:
          throw new Error("Not available in the editor window");
      }
    }

    // From the main window
    switch (action) {
      case "cwPopoutOpen":
        openEditorWindow(b.stateJson, b.focus);
        return { ok: true };
      case "cwPopoutFocus":
        if (b.focus && typeof b.focus === "object") {
          editorFocus = b.focus;
          setEditorTitle(b.focus.docTitle);
          await callEditor("__cwPopoutFocus", b.focus);
        }
        return { ok: true, isOpen: Boolean(editorWindow) };
      case "cwPopoutRaise":
        // A sentence was chosen while the editor is behind this window or minimized. A window that is
        // still loading comes to the front by itself.
        if (editorLoaded && editorWindow && !editorWindow.isDestroyed()) raiseEditorWindow();
        return { ok: true, isOpen: Boolean(editorWindow) };
      case "cwPopoutClose":
        setImmediate(() => { closeEditorWindow(); });
        return { ok: true };
      case "cwPopoutPushDoc":
        if (editorFocus && editorFocus.docId === b.docId) {
          editorFocus = { ...editorFocus, docJson: b.docJson, kunJson: b.kunJson };
        }
        await callEditor("__cwPopoutReceiveDoc", { docId: b.docId, docJson: b.docJson, kunJson: b.kunJson });
        return { ok: true };
      default:
        throw new Error(`Unknown editor window action: ${action}`);
    }
  });
}

function configureSession() {
  const ses = session.defaultSession;
  const allowed = new Set(["clipboard-read", "clipboard-sanitized-write", "fileSystem", "persistent-storage", "fullscreen"]);
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const origin = (details && (details.requestingUrl || details.securityOrigin)) || "";
    callback(allowed.has(permission) && origin.startsWith(APP_ORIGIN));
  });
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    return allowed.has(permission) && String(requestingOrigin || "").startsWith(APP_ORIGIN);
  });
}

app.on("second-instance", () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady().then(async () => {
  await ensureDataDirs();
  protocol.handle("app", handleAppRequest);
  configureSession();
  registerIpc();
  registerNativeFs(DATA_DIR);
  registerAiKeys(DATA_DIR);
  registerCliAgents();
  registerEditorWindowIpc();
  updater.initUpdater({ dataDir: DATA_DIR, mainWindow: () => mainWindow, settingsChanged: buildMenu });
  buildMenu();
  createMainWindow();
});

app.on("window-all-closed", () => {
  cancelAllCliAgents();
  try { session.defaultSession.flushStorageData(); } catch (_) {}
  app.quit();
});

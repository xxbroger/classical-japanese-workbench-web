// Phase 3: attachments as real files ("Library Sources" in the data folder), Show in Explorer,
// moving attachments out of browser storage, and the Windows menus.
// Run from desktop\:  node tests/windows-polish.mjs
import { _electron as electron } from "playwright";
import { launchOptions } from "./launch-options.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cjw-polish-"));
const dataDir = path.join(tmp, "data");
const sourcesDir = path.join(dataDir, "Library Sources");
let failures = 0;

function check(ok, label, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
}

async function launch() {
  const app = await electron.launch(launchOptions(dataDir));
  // Record Explorer calls instead of opening windows
  await app.evaluate(({ shell }) => {
    global.__explorer = [];
    shell.showItemInFolder = (p) => { global.__explorer.push(["select", p]); };
    shell.openPath = async (p) => { global.__explorer.push(["open", p]); return ""; };
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("dialog", d => d.accept());
  await page.waitForFunction(() => window.__CJW_BOOT_APPLIED__ === true && typeof state !== "undefined" && state.corpus.length > 0, null, { timeout: 30000 });
  await page.waitForTimeout(500);
  return { app, page, errors };
}

// Explorer calls so far (waits up to 3 s for the first: some commands don't wait for Explorer)
async function explorerCalls(app, wait = true) {
  for (let i = 0; wait && i < 30; i++) {
    if (await app.evaluate(() => global.__explorer.length)) break;
    await new Promise(r => setTimeout(r, 100));
  }
  return app.evaluate(() => { const c = global.__explorer.slice(); global.__explorer.length = 0; return c; });
}

async function quit(app) {
  const exited = new Promise(r => app.process().once("exit", r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(w => w.close()));
  await exited;
}

// Runs a named step against the attachments IndexedDB the browser code used before
// (named steps, not code strings: the app's security policy forbids running strings as code)
const withAttachDb = (page, step) => page.evaluate(async (step) => {
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open("CJW_Web_Attachments_DB_v1", 2);
    r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains("files")) d.createObjectStore("files", { keyPath: "path" }); if (!d.objectStoreNames.contains("meta")) d.createObjectStore("meta", { keyPath: "key" }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const tx = (store, mode, fn) => new Promise((res, rej) => { const t = db.transaction(store, mode); const out = fn(t.objectStore(store)); t.oncomplete = () => res(out && out.result); t.onerror = () => rej(t.error); });
  let result;
  if (step === "seedOldAttachment") {
    await tx("meta", "readwrite", s => s.put({ key: "storageMode", value: "browser" }));
    const blob = new Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], { type: "image/png" });
    await tx("files", "readwrite", s => s.put({ path: "Old Folder/Old Text/scan.png", blob, name: "scan.png", type: "image/png", size: blob.size, addedAt: Date.now() }));
  } else if (step === "countFiles") {
    result = await tx("files", "readonly", s => s.count());
  }
  db.close();
  return result;
}, step);

try {
  // ---- First start: attachments go to Library Sources in the data folder ----
  let { app, page, errors } = await launch();
  let info = await page.evaluate(() => nativeBridge.invoke("sourceGetLibraryInfo"));
  check(info.isDesktop && info.storageMode === "folder" && !info.isCustomRoot, "attachments use a folder by default", JSON.stringify({ mode: info.storageMode, custom: info.isCustomRoot }));
  check(String(info.rootPath).toLowerCase() === sourcesDir.toLowerCase() && fs.existsSync(sourcesDir), "…the Library Sources folder in the data folder", info.rootPath);

  // Pretend an earlier version kept one attachment in browser storage
  await withAttachDb(page, "seedOldAttachment");
  await quit(app);

  // ---- Next start: that file is moved into the folder ------------------------
  ({ app, page, errors } = await launch());
  info = await page.evaluate(() => nativeBridge.invoke("sourceGetLibraryInfo"));
  const moved = path.join(sourcesDir, "Old Folder", "Old Text", "scan.png");
  check(info.storageMode === "folder" && fs.existsSync(moved) && fs.statSync(moved).size === 7, "attachment from browser storage moved into Library Sources", path.relative(dataDir, moved));
  const left = await withAttachDb(page, "countFiles");
  check(left === 0, "…and removed from browser storage", `${left} left`);

  // ---- Attach an image: it is saved as a file -------------------------------
  const att = await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 30; c.height = 40;
    c.getContext("2d").fillRect(0, 0, 30, 40);
    const blob = await new Promise(r => c.toBlob(r, "image/png"));
    const doc = state.corpus[0];
    const res = await nativeBridge.invoke("sourceAttachFiles", { docId: doc.id, docTitle: doc.title, docFolder: doc.folder || "", droppedFiles: [new File([blob], "Page 1.png", { type: "image/png" })] });
    const wit = res && res.witnesses && res.witnesses[res.witnesses.length - 1];
    if (wit) { doc.witnesses = res.witnesses; }
    return { ok: Boolean(res && res.attached), wit, docId: doc.id };
  });
  const imgPath = att.wit ? path.join(sourcesDir, ...att.wit.relPath.split("/"), ...(att.wit.kind === "images" ? [att.wit.files[0]] : [])) : "";
  check(att.ok && fs.existsSync(imgPath), "attached image saved under Library Sources", path.relative(dataDir, imgPath));

  // ---- Show in Explorer --------------------------------------------------------
  await explorerCalls(app, false);
  await page.evaluate(w => nativeBridge.invoke("sourceRevealInFinder", { relPath: w.relPath, page: 1, files: w.files || [], docId: state.corpus[0].id, docTitle: state.corpus[0].title, docFolder: state.corpus[0].folder || "" }), att.wit);
  let calls = await explorerCalls(app);
  check(calls.length === 1 && calls[0][0] === "select" && calls[0][1].toLowerCase() === imgPath.toLowerCase(), "Show in Explorer selects the attachment's file", JSON.stringify(calls));

  await page.evaluate(id => revealDocSourcesInFinder(id), att.docId);
  calls = await explorerCalls(app);
  check(calls.length === 1 && calls[0][1].toLowerCase().startsWith(sourcesDir.toLowerCase() + "\\"), "Show Attachments for a text points into its folder", JSON.stringify(calls));

  await page.evaluate(() => revealLibrarySourcesRootInFinder());
  calls = await explorerCalls(app);
  check(calls.length === 1 && calls[0][0] === "open" && calls[0][1].toLowerCase() === sourcesDir.toLowerCase(), "Show Attachments Folder opens Library Sources", JSON.stringify(calls));

  await page.evaluate(() => revealDataFolder());
  calls = await explorerCalls(app);
  check(calls.length === 1 && calls[0][0] === "open" && calls[0][1].toLowerCase() === dataDir.toLowerCase(), "Show Data Folder opens the data folder", JSON.stringify(calls));

  const labels = await page.evaluate(() => ({ browser: ltIsBrowserEdition(), fm: fileManagerName() }));
  check(!labels.browser && labels.fm === "Explorer", "menus say “Show in Explorer”, not “Download”", JSON.stringify(labels));

  // ---- Windows menus ---------------------------------------------------------
  const menu = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.map(m => ({
    label: m.label, items: m.submenu.items.filter(i => i.type !== "separator").map(i => `${i.label}${i.accelerator ? " [" + i.accelerator + "]" : ""}`)
  })));
  const flat = menu.flatMap(m => m.items);
  check(menu.map(m => m.label).join(",") === "&File,&Edit,&View,&Window,&Help", "menu bar: File, Edit, View, Window, Help", menu.map(m => m.label).join(","));
  for (const want of ["New Text… [CmdOrCtrl+N]", "Save Full Backup (.json)… [CmdOrCtrl+S]", "Toggle Attachments Viewer [CmdOrCtrl+4]", "Bigger Text [CmdOrCtrl+=]", "Show Attachments Folder in Explorer [CmdOrCtrl+Shift+L]"]) {
    check(flat.includes(want), `menu item ${want}`);
  }

  const clickMenu = (label) => app.evaluate(({ Menu, BrowserWindow }, l) => {
    const find = (items) => { for (const i of items) { if (i.label === l) return i; if (i.submenu) { const f = find(i.submenu.items); if (f) return f; } } return null; };
    const item = find(Menu.getApplicationMenu().items);
    item.click(undefined, BrowserWindow.getAllWindows()[0]);
  }, label);

  const before = await page.evaluate(() => sourceViewerState.open);
  await clickMenu("Toggle Attachments Viewer");
  await page.waitForTimeout(400);
  check((await page.evaluate(() => sourceViewerState.open)) !== before, "View → Toggle Attachments Viewer works");

  await clickMenu("New Text…");
  await page.waitForTimeout(400);
  check(await page.evaluate(() => document.getElementById("newDocModal").classList.contains("open")), "File → New Text… opens the new-text dialog");
  await page.evaluate(() => closeNewDocModal());

  const size0 = await page.evaluate(() => String(jpFontSize));
  await clickMenu("Bigger Text");
  await page.waitForTimeout(300);
  const size1 = await page.evaluate(() => String(jpFontSize));
  check(size0 !== size1, "View → Bigger Text changes the text size", `${size0} → ${size1}`);
  await clickMenu("Reset Text Sizes");

  // Real key presses: a shortcut runs once, whether the interface or the menu handles it
  await page.evaluate(() => {
    window.__counts = { backup: 0, viewer: 0 };
    const eb = window.exportJsonBackup; window.exportJsonBackup = function () { window.__counts.backup++; };
    const tv = window.toggleSourceViewerPane; window.toggleSourceViewerPane = function (...a) { window.__counts.viewer++; return tv.apply(this, a); };
    document.activeElement && document.activeElement.blur && document.activeElement.blur();
  });
  await page.keyboard.press("Control+S");
  await page.keyboard.press("Control+4");
  await page.waitForTimeout(500);
  const counts = await page.evaluate(() => window.__counts);
  check(counts.backup === 1, "Ctrl+S saves a backup once", JSON.stringify(counts));
  check(counts.viewer === 1, "Ctrl+4 toggles the Attachments Viewer once", JSON.stringify(counts));

  check(fs.existsSync(path.join(appDir, "build", "icon.ico")), "app icon present (build\\icon.ico)");
  check(errors.length === 0, "no page errors", errors.join(" | "));
  await quit(app);
} catch (err) {
  console.error(err);
  failures++;
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

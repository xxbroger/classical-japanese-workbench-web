// Native folders: vault, revived handles after restart, read-on-demand files, and the safety checks.
// Uses throwaway folders; the folder dialog is answered automatically.
// Run from desktop\:  node tests/native-files.mjs
import { _electron as electron } from "playwright";
import { launchOptions } from "./launch-options.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cjw-native-"));
const dataDir = path.join(tmp, "data");
const vaultDir = path.join(tmp, "My Vault");
const otherDir = path.join(tmp, "Not Chosen");
fs.mkdirSync(vaultDir);
fs.mkdirSync(otherDir);
fs.writeFileSync(path.join(otherDir, "secret.txt"), "secret");
let failures = 0;

function check(ok, label, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
}

function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => {
    const p = path.join(dir, d.name);
    return d.isDirectory() ? [path.relative(base, p) + "\\", ...walk(p, base)] : [path.relative(base, p)];
  });
}

async function launch(pickPath) {
  const app = await electron.launch(launchOptions(dataDir));
  if (pickPath) {
    await app.evaluate(({ dialog }, p) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] }); }, pickPath);
  }
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("dialog", d => d.accept()); // confirm("Create a new vault…?") etc.
  await page.waitForFunction(() => window.__CJW_BOOT_APPLIED__ === true && typeof state !== "undefined" && state.corpus.length > 0, null, { timeout: 30000 });
  await page.waitForTimeout(500);
  return { app, page, errors };
}

async function quit(app) {
  const exited = new Promise(r => app.process().once("exit", r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(w => w.close()));
  await exited;
}

try {
  // ---- Create a vault from the starter library ------------------------------
  let { app, page, errors } = await launch(vaultDir);
  const created = await page.evaluate(() => window.CJWVault.openOrCreateVault());
  check(created && created.changed && created.created, "vault created from the current library", JSON.stringify(created));
  await page.waitForTimeout(800);
  const files = walk(vaultDir);
  const textFiles = files.filter(f => f.endsWith("\\text.md"));
  check(fs.existsSync(path.join(vaultDir, ".workbench", "vault.json")), ".workbench\\vault.json written");
  check(textFiles.length === 4, "one text.md per text", textFiles.join(" | "));
  check(files.every(f => !f.endsWith(".cjwtmp")), "no leftover temporary files");

  // ---- Edit a text: its text.md is rewritten ---------------------------------
  const marker = "VAULT-" + Date.now();
  await page.evaluate(m => { state.corpus[0].paragraphs[0].englishText = m + " " + state.corpus[0].paragraphs[0].englishText; saveState(); }, marker);
  await page.waitForTimeout(1500);
  const hit = textFiles.find(f => fs.readFileSync(path.join(vaultDir, f), "utf8").includes(marker));
  check(Boolean(hit), "edit written into the text's text.md", hit || "");

  // ---- Attach an image to a text: it lands beside that text's text.md -------
  const att = await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 40; c.height = 60;
    const g = c.getContext("2d"); g.fillStyle = "#933"; g.fillRect(0, 0, 40, 60);
    const blob = await new Promise(r => c.toBlob(r, "image/png"));
    const file = new File([blob], "Folio 1.png", { type: "image/png" });
    const doc = state.corpus[0];
    const res = await nativeBridge.invoke("sourceAttachFiles", { docId: doc.id, docTitle: doc.title, docFolder: doc.folder || "", droppedFiles: [file] });
    return { ok: res && res.attached, dir: await window.CJWVault.textDirForDoc(doc.id), wit: res && res.witnesses && res.witnesses[0] };
  });
  const textDir = path.join(vaultDir, ...String(att.dir || "").split("/"));
  const imgPath = att.wit ? path.join(vaultDir, ...att.wit.relPath.split("/"), att.wit.files[0]) : "";
  check(att.ok && fs.existsSync(path.join(textDir, "text.md")) && imgPath.startsWith(textDir + path.sep) && fs.existsSync(imgPath),
    "attached image saved in the text's folder, beside text.md", path.relative(vaultDir, imgPath));

  // ---- A Markdown file added outside the app (Explorer, OneDrive…) appears ----
  const libDir = fs.readdirSync(vaultDir).find(n => !n.startsWith("."));
  fs.writeFileSync(path.join(vaultDir, libDir, "Added Outside.md"), "# Added Outside\n\n外から追加した本文。\n");
  const rescanned = await page.evaluate(() => window.CJWVault.rescan());
  const titles = await page.evaluate(() => state.corpus.map(d => d.title));
  check(rescanned.changed && titles.some(t => /Added Outside/.test(t)), "file added in Explorer shows up", titles.join(" | "));

  // ---- Safety: only the chosen folder is reachable --------------------------
  const outside = await page.evaluate(async p => {
    const r = await window.cjwNative.fs("read", { path: p });
    return r.error ? r.error.name : "READ IT";
  }, path.join(otherDir, "secret.txt"));
  check(outside === "NotAllowedError", "a folder that wasn't chosen is refused", outside);
  const dotdot = await page.evaluate(async p => {
    const r = await window.cjwNative.fs("read", { path: p });
    return r.error ? r.error.name : "READ IT";
  }, vaultDir + "\\..\\Not Chosen\\secret.txt");
  check(dotdot === "NotAllowedError", "“..” can't climb out of the chosen folder", dotdot);
  const badName = await page.evaluate(async () => {
    try { await window.CJWVault.rootHandle().getFileHandle("a:b.txt", { create: true }); return "created"; } catch (e) { return e.name; }
  });
  check(badName === "TypeError", "names Windows doesn't allow are refused", badName);

  // ---- Read-on-demand files (dictionaries) -----------------------------------
  const big = Buffer.alloc(3 * 1024 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  fs.writeFileSync(path.join(vaultDir, ".workbench", "sample.mdx"), big);
  const slice = await page.evaluate(async () => {
    const wb = await window.CJWVault.rootHandle().getDirectoryHandle(".workbench");
    const f = await (await wb.getFileHandle("sample.mdx")).getFile();
    const u8 = new Uint8Array(await f.slice(1000000, 1000010).arrayBuffer());
    return { size: f.size, lazy: !(f instanceof Blob), bytes: Array.from(u8) };
  });
  const expect = Array.from(big.subarray(1000000, 1000010));
  check(slice.lazy && slice.size === big.length && JSON.stringify(slice.bytes) === JSON.stringify(expect), "large dictionary files are read piece by piece");

  await quit(app);
  check(errors.length === 0, "no errors in the page", errors.slice(0, 3).join(" | "));

  // ---- Restart: vault reopens with no prompt --------------------------------
  ({ app, page, errors } = await launch(null));
  const status = await page.evaluate(() => window.CJWVault.status());
  check(status.mode === "vault" && status.granted && status.loaded, "vault reopens after restart without asking", JSON.stringify(status));
  const afterRestart = await page.evaluate(m => ({ edit: JSON.stringify(state).includes(m), titles: state.corpus.map(d => d.title) }), marker);
  check(afterRestart.edit && afterRestart.titles.some(t => /Added Outside/.test(t)), "library comes from the vault folder", afterRestart.titles.length + " texts");

  // A handle stored in browser storage comes back as a working handle
  const revived = await page.evaluate(async () => {
    const kv = window.__cjwBrowserBridge;
    await kv.kvSet("cjwTestHandle", { label: "x", handle: window.CJWVault.rootHandle() });
    const back = await kv.kvGet("cjwTestHandle");
    return typeof back.handle.getDirectoryHandle === "function" && (await back.handle.queryPermission({ mode: "readwrite" }));
  });
  check(revived === "granted", "saved folder handles still work after a restart", String(revived));

  // ---- Delete a text: it goes to .workbench\trash, not the Recycle Bin or oblivion ----
  const delTitle = await page.evaluate(() => {
    const d = state.corpus.find(x => /Added Outside/.test(x.title));
    state.corpus = state.corpus.filter(x => x !== d);
    saveState();
    return d.title;
  });
  await page.waitForTimeout(1500);
  const trash = walk(path.join(vaultDir, ".workbench")).filter(f => f.startsWith("trash\\"));
  check(trash.some(f => /Added Outside/.test(f)), "deleted text moved to .workbench\\trash", trash.slice(-2).join(" | ") || delTitle);

  await quit(app);
  check(errors.length === 0, "no errors after restart", errors.slice(0, 3).join(" | "));
} catch (err) {
  console.error(err);
  failures++;
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
process.exit(failures ? 1 : 0);

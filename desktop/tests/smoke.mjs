// Phase 1 smoke test: drives the real Windows app with Playwright, using a throwaway data folder.
// Run from desktop\:  npm test
import { _electron as electron } from "playwright";
import { launchOptions } from "./launch-options.mjs";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cjw-smoke-"));
const exportPath = path.join(dataDir, "export-test.md");
let failures = 0;

function check(ok, label, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
}

async function launch() {
  const app = await electron.launch(launchOptions(dataDir));
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.waitForFunction(() => window.__CJW_BOOT_APPLIED__ === true && typeof state !== "undefined" && state && Array.isArray(state.corpus) && state.corpus.length > 0, null, { timeout: 30000 });
  await page.waitForTimeout(300);
  return { app, page, errors };
}

async function closeViaWindow(app) {
  const exited = new Promise(r => app.process().once("exit", r));
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].close(); });
  await exited;
}

// A local server that sends no CORS headers: a page fetch would be blocked, the app's route is not.
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", c => (body += c));
  req.on("end", () => {
    if (req.url === "/slow") { setTimeout(() => res.end("late"), 5000); return; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ method: req.method, got: body, auth: req.headers["x-api-key"] || null }));
  });
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

try {
  // ---- First launch -------------------------------------------------------
  let { app, page, errors } = await launch();
  check(await page.evaluate(() => window.__CJW_DESKTOP__ === true), "desktop bridge loaded");
  check(await page.title() !== "", "window has a title", await page.title());
  const count = await page.evaluate(() => state.corpus.length);
  check(count > 0, "starter texts present", `${count} texts`);

  // Edit a text and save
  const marker = "SMOKE-" + Date.now();
  await page.evaluate(m => { state.corpus[0].title = m; saveState(); jpFontSize = 23; saveUiPreferences(); }, marker);

  // Export through the save dialog (dialog answered automatically)
  await app.evaluate(({ dialog }, p) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: p }); }, exportPath);
  const exp = await page.evaluate(() => nativeBridge.exportFile({ suggestedName: "x.md", fileType: "md", encoding: "utf8", data: "# 試験\n" }));
  check(exp && exp.saved && fs.existsSync(exportPath) && fs.readFileSync(exportPath, "utf8") === "# 試験\n", "export writes the chosen file", JSON.stringify(exp));
  const expB64 = await page.evaluate(() => nativeBridge.exportFile({ suggestedName: "x.docx", fileType: "docx", encoding: "base64", data: btoa("PK-binary") }));
  check(expB64.saved && fs.readFileSync(exportPath, "utf8") === "PK-binary", "binary (.docx) export decodes");

  // Network route (as used by AI providers)
  const net = await page.evaluate(async url => {
    const r = await fetch(url, { method: "POST", headers: { "x-api-key": "k", "content-type": "application/json" }, body: JSON.stringify({ a: 1 }) });
    return { status: r.status, json: await r.json() };
  }, `http://127.0.0.1:${port}/echo`);
  check(net.status === 200 && net.json.got === '{"a":1}' && net.json.auth === "k", "cross-site POST goes through the app", JSON.stringify(net));
  const aborted = await page.evaluate(async url => {
    const c = new AbortController();
    setTimeout(() => c.abort(), 300);
    try { await fetch(url, { signal: c.signal }); return "not aborted"; } catch (e) { return e.name; }
  }, `http://127.0.0.1:${port}/slow`);
  check(aborted === "AbortError", "Cancel stops a request", aborted);

  // Bridge actions still answered by the browser code
  const dicts = await page.evaluate(() => nativeBridge.invoke("dictList"));
  check(dicts && Array.isArray(dicts.dictionaries), "dictionary engine answers");
  const ai = await page.evaluate(() => nativeBridge.invoke("aiGetConfig"));
  check(ai && Array.isArray(ai.providers), "AI settings answer", ai ? `${(ai.providers || []).length} providers` : "");

  await closeViaWindow(app);
  check(errors.length === 0, "no errors in the page", errors.slice(0, 5).join(" | "));

  const stateFile = path.join(dataDir, "workbench_state.json");
  check(fs.existsSync(stateFile) && fs.readFileSync(stateFile, "utf8").includes(marker), "edit written to workbench_state.json");
  const backups = fs.readdirSync(path.join(dataDir, "Backups")).filter(n => n.startsWith("auto_backup_"));
  check(backups.length === 1, "daily backup written", backups.join(", "));
  check(fs.existsSync(path.join(dataDir, "preferences.json")), "preferences.json written");

  // ---- Second launch: the edit must still be there ------------------------
  ({ app, page, errors } = await launch());
  const title = await page.evaluate(() => state.corpus[0].title);
  check(title === marker, "edit survives a restart", title);
  check(await page.evaluate(() => jpFontSize) === 23, "setting survives a restart");

  // Fall-back: if browser storage is wiped, the data-folder copy is used
  await page.evaluate(() => new Promise(r => { const q = indexedDB.deleteDatabase("CJW_Web_Workspace_DB_v1"); q.onsuccess = q.onerror = q.onblocked = () => r(); }));
  await page.evaluate(() => localStorage.clear());
  await closeViaWindow(app);
  ({ app, page, errors } = await launch());
  const title2 = await page.evaluate(() => state.corpus[0].title);
  check(title2 === marker, "library restored from the data folder if browser storage is lost", title2);
  await closeViaWindow(app);
} catch (err) {
  console.error(err);
  failures++;
} finally {
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
process.exit(failures ? 1 : 0);

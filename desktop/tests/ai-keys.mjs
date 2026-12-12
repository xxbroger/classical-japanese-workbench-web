// AI keys: moved out of browser storage, encrypted by Windows, and only sent to the provider's server.
// A local fake "OpenAI-compatible" server stands in for a real provider (the "custom" provider).
// Run from desktop\:  node tests/ai-keys.mjs
import { _electron as electron } from "playwright";
import { launchOptions } from "./launch-options.mjs";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cjw-keys-"));
let failures = 0;
const OLD_KEY = "sk-ant-OLDKEY-1234567890-abcdef";
const LOCAL_KEY = "local-secret-9876543210-zyxw";

function check(ok, label, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
}

const seen = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", c => (body += c));
  req.on("end", () => {
    seen.push({ host: req.headers.host, url: req.url, auth: req.headers.authorization || "", xkey: req.headers["x-api-key"] || "" });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "返答: OK" }, finish_reason: "stop" }] }));
  });
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

async function launch() {
  const app = await electron.launch(launchOptions(dataDir));
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  await page.waitForFunction(() => window.__CJW_BOOT_APPLIED__ === true, null, { timeout: 30000 });
  await page.waitForTimeout(400);
  return { app, page, errors };
}
async function quit(app) {
  const exited = new Promise(r => app.process().once("exit", r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(w => w.close()));
  await exited;
}

try {
  // ---- A key saved the old way (plain text in browser storage) --------------
  let { app, page, errors } = await launch();
  await page.evaluate(async k => {
    await window.__cjwBrowserBridge.kvSet("aiKeys", { anthropic: k });
    localStorage.setItem("cj_workbench_web_ai_keys_v1", JSON.stringify({ anthropic: k }));
  }, OLD_KEY);
  await quit(app);

  ({ app, page, errors } = await launch());
  const cfg = await page.evaluate(() => nativeBridge.invoke("aiGetConfig"));
  const anth = cfg.providers.find(p => p.id === "anthropic");
  check(anth.hasKey && anth.maskedKey === "sk-a…cdef", "existing key still shown as set", anth.maskedKey);
  const stored = await page.evaluate(async () => ({
    idb: JSON.stringify(await window.__cjwBrowserBridge.kvGet("aiKeys")),
    ls: localStorage.getItem("cj_workbench_web_ai_keys_v1")
  }));
  check(!stored.idb.includes(OLD_KEY) && !stored.ls.includes(OLD_KEY), "key removed from browser storage", stored.idb);
  const keysFile = fs.readFileSync(path.join(dataDir, "ai-keys.json"), "utf8");
  check(!keysFile.includes(OLD_KEY) && !keysFile.includes("OLDKEY"), "key file holds only encrypted keys");

  // ---- Save a key in Settings and chat with the provider ---------------------
  const base = `http://127.0.0.1:${port}/v1`;
  await page.evaluate(b => nativeBridge.invoke("aiUpdatePrefs", { customBaseURL: b, activeProvider: "custom" }), base);
  const saved = await page.evaluate(k => nativeBridge.invoke("aiSaveKey", { provider: "custom", key: k }), LOCAL_KEY);
  check(saved.providers.find(p => p.id === "custom").maskedKey === "loca…zyxw", "new key saved and shown masked");
  const reply = await page.evaluate(() => nativeBridge.invoke("aiChat", { provider: "custom", model: "test", messages: [{ role: "user", text: "テスト" }] }));
  const last = seen[seen.length - 1];
  check(reply && reply.reply === "返答: OK", "AI chat works", reply && reply.reply);
  check(last && last.auth === `Bearer ${LOCAL_KEY}`, "the provider's server receives the real key", last && last.auth.slice(0, 20));

  // ---- The key is never sent anywhere else ------------------------------------
  const leak = await page.evaluate(async url => {
    const keys = await window.__cjwBrowserBridge.kvGet("aiKeys");
    await fetch(url, { method: "POST", headers: { "x-api-key": keys.anthropic, Authorization: "Bearer " + keys.custom }, body: "{}" });
    return true;
  }, `http://localhost:${port}/elsewhere`);
  const other = seen[seen.length - 1];
  check(leak && other.url === "/elsewhere" && !other.xkey.includes(OLD_KEY) && !other.auth.includes(LOCAL_KEY) && /^cjwkey-/.test(other.xkey),
    "another server gets only the stand-in, never a key", other.xkey.slice(0, 16));

  // ---- Delete the key ---------------------------------------------------------
  const del = await page.evaluate(() => nativeBridge.invoke("aiDeleteKey", { provider: "anthropic" }));
  check(!del.providers.find(p => p.id === "anthropic").hasKey, "key can be deleted");
  check(!JSON.parse(fs.readFileSync(path.join(dataDir, "ai-keys.json"), "utf8")).keys.anthropic, "deleted from the key file too");

  await quit(app);
  check(errors.length === 0, "no errors in the page", errors.slice(0, 3).join(" | "));
} catch (err) {
  console.error(err);
  failures++;
} finally {
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
process.exit(failures ? 1 : 0);

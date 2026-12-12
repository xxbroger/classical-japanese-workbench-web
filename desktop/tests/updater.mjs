// Phase 6: the updater. A local stand-in for GitHub serves a mix of Mac and Windows releases, signed
// with a throwaway key; the app must pick the right one, ask, refuse a bad signature, and hand a
// verified installer over (dry run: nothing is installed).
// Run from desktop\:  node tests/updater.mjs
import { _electron as electron } from "playwright";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");
const { RELEASES_REPO, PUBLIC_KEY, verifyFile } = require("../update-key.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cjw-update-test-"));
const dataDir = path.join(tmp, "data");
const dryRunFile = path.join(tmp, "dry-run.json");
let failures = 0;

function check(ok, label, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
}

// ---- Throwaway signing key and fake installers ---------------------------------------------
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const testPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const sign = (buf) => crypto.sign(null, crypto.createHash("sha256").update(buf).digest(), privateKey).toString("base64");
const files = new Map();
function addInstaller(version, { badSig = false, noSig = false } = {}) {
  const name = `Classical-Japanese-Workbench-${version}-windows-setup.exe`;
  const body = crypto.randomBytes(3 * 1024 * 1024 + 17);
  files.set(name, body);
  if (!noSig) files.set(name + ".sig", Buffer.from(badSig ? sign(crypto.randomBytes(10)) : sign(body)));
  return name;
}
let corruptNext = false;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const base = `http://127.0.0.1:${server.address().port}`;
  const asset = n => ({ name: n, size: files.get(n).length, browser_download_url: `${base}/dl/${encodeURIComponent(n)}` });
  if (url.pathname === `/repos/${RELEASES_REPO}/releases`) {
    const rel = (tag, names, extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, body: `Notes for ${tag}`, html_url: `${base}/page/${tag}`, assets: names.map(asset), ...extra });
    const list = [
      rel("v1.9.0", []),                                                       // a Mac release: ignored
      rel("windows-v1.2.0", ["Classical-Japanese-Workbench-1.2.0-windows-setup.exe", "Classical-Japanese-Workbench-1.2.0-windows-setup.exe.sig"], { draft: true }),
      rel("windows-v1.1.8", ["Classical-Japanese-Workbench-1.1.8-windows-setup.exe"]),  // no signature: ignored
      rel("windows-v1.1.7", ["Classical-Japanese-Workbench-1.1.7-windows-setup.exe", "Classical-Japanese-Workbench-1.1.7-windows-setup.exe.sig"], { prerelease: true }),
      rel("windows-v1.1.5", ["Classical-Japanese-Workbench-1.1.5-windows-setup.exe", "Classical-Japanese-Workbench-1.1.5-windows-setup.exe.sig"]),
      rel("windows-v1.0.9", ["Classical-Japanese-Workbench-1.0.9-windows-setup.exe", "Classical-Japanese-Workbench-1.0.9-windows-setup.exe.sig"])
    ];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(list));
    return;
  }
  if (url.pathname.startsWith("/dl/")) {
    const name = decodeURIComponent(url.pathname.slice(4));
    let body = files.get(name);
    if (!body) { res.writeHead(404); res.end(); return; }
    if (corruptNext && name.endsWith(".exe")) { body = Buffer.from(body); body[100] ^= 1; }
    res.writeHead(200, { "Content-Length": body.length, "Content-Type": "application/octet-stream" });
    res.end(body);
    return;
  }
  res.writeHead(404); res.end();
});

addInstaller("1.2.0");
addInstaller("1.1.8", { noSig: true });
addInstaller("1.1.7");
addInstaller("1.1.5");
addInstaller("1.0.9");
await new Promise(r => server.listen(0, "127.0.0.1", r));

// ---- The real key and the signing script agree ---------------------------------------------
{
  const macPlist = path.resolve(appDir, "..", "..", "classical-japanese-workbench", "Resources", "Info.plist");
  if (fs.existsSync(macPlist)) {
    const m = /<key>CJWUpdatePublicKey<\/key>\s*<string>([^<]+)<\/string>/.exec(fs.readFileSync(macPlist, "utf8"));
    check(m && m[1].trim() === PUBLIC_KEY, "built-in public key is the Mac app's CJWUpdatePublicKey");
  }
  const f = path.join(tmp, "x.exe");
  fs.writeFileSync(f, crypto.randomBytes(1000));
  const { spawnSync } = await import("node:child_process");
  const privRaw = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64");
  const r = spawnSync(process.execPath, [path.join(appDir, "scripts", "sign-update.js"), f], { env: { ...process.env, CJW_SIGNING_KEY: privRaw }, encoding: "utf8" });
  check(r.status !== 0 && /doesn't match/.test(r.stderr) && !fs.existsSync(f + ".sig"), "signing script refuses a key that doesn't match the app's", r.stderr.trim());
  check(!r.stderr.includes(privRaw) && !r.stdout.includes(privRaw), "…and never prints the key");
  check(await verifyFile(f, sign(fs.readFileSync(f)), testPub) === true && await verifyFile(f, sign(Buffer.from("other")), testPub) === false, "signature check accepts a good signature and refuses a wrong one");
}

// Start with automatic checks off, so the test decides when to check
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, "update-settings.json"), JSON.stringify({ autoCheck: false }));

const app = await electron.launch({
  args: [appDir],
  env: {
    ...process.env,
    CJW_USER_DATA_DIR: dataDir,
    CJW_UPDATE_TEST: "1",
    CJW_UPDATE_API: `http://127.0.0.1:${server.address().port}`,
    CJW_UPDATE_PUBLIC_KEY: testPub,
    CJW_UPDATE_CURRENT_VERSION: "1.1.0",
    CJW_UPDATE_DRY_RUN_FILE: dryRunFile
  }
});
const exited = new Promise(r => app.process().once("exit", r));
try {
  const page = await app.firstWindow();
  await page.waitForFunction(() => window.__CJW_BOOT_APPLIED__ === true, null, { timeout: 30000 });

  // Dialogs answer themselves: each call takes the next answer (1 = Later / Cancel by default)
  await app.evaluate(({ dialog }) => {
    global.__dialogs = [];
    global.__answers = [];
    dialog.showMessageBox = async (_w, o) => {
      const opts = o || _w;
      global.__dialogs.push({ message: opts.message, detail: opts.detail, buttons: opts.buttons });
      const a = global.__answers.length ? global.__answers.shift() : 1;
      return { response: a };
    };
  });
  const answer = (...a) => app.evaluate((_e, a) => { global.__answers.push(...a); global.__dialogs.length = 0; }, a);
  const dialogs = () => app.evaluate(() => global.__dialogs.slice());
  const run = (code) => app.evaluate((_e, code) => {
    const u = global.__cjwUpdater;
    if (code === "check-user") return u.check(true);
    if (code === "check-bg") return u.check(false);
    if (code === "toggle") return u.toggleTestBuilds();
  }, code);
  const menuChecked = () => app.evaluate(({ Menu }) => {
    const help = Menu.getApplicationMenu().items.find(i => /Help/.test(i.label));
    const it = help.submenu.items.find(i => i.label === "Receive Test Builds");
    return it ? it.checked : null;
  });

  const helpItems = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.find(i => /Help/.test(i.label)).submenu.items.map(i => i.label));
  check(helpItems.includes("Check for Updates…") && helpItems.includes("Receive Test Builds"), "Help menu has Check for Updates… and Receive Test Builds");

  // Regular releases only
  await answer(1);
  await run("check-user");
  let d = await dialogs();
  check(d.length === 1 && /1\.1\.5 is ready/.test(d[0].detail) && !/test build/.test(d[0].detail), "offers the newest regular Windows release (1.1.5)", d[0] && d[0].detail.split("\n")[0]);
  check(d[0] && d[0].buttons.join("|") === "Update and Restart|Later|Skip This Version", "…with Update and Restart / Later / Skip This Version");
  check(d[0] && /Notes for windows-v1\.1\.5/.test(d[0].detail), "…and shows the release notes");

  // Test builds on
  await answer(0, 1);
  await run("toggle");
  d = await dialogs();
  check(d.length === 2 && /Receive test builds/.test(d[0].message) && /1\.1\.7 \(test build\) is ready \(you have 1\.1\.0\)/.test(d[1].detail), "with test builds on, offers the newest test build (1.1.7), skipping drafts and unsigned ones", d[1] && d[1].detail.split("\n")[0]);
  check(await menuChecked() === true, "…and the menu shows Receive Test Builds checked");

  // Skip This Version: background checks stay quiet about it, asking by hand still offers it
  await answer(2);
  await run("check-bg");
  await answer();
  await run("check-bg");
  const quiet = (await dialogs()).length;
  await answer(1);
  await run("check-user");
  d = await dialogs();
  check(quiet === 0 && d.length === 1 && /1\.1\.7/.test(d[0].detail), "Skip This Version: not offered again automatically, still offered from the menu");

  // A download that doesn't match its signature is refused
  corruptNext = true;
  await answer(0);
  await run("check-user");
  d = await dialogs();
  check(d.some(x => /not installed/.test(x.message) && /could not be verified/.test(x.detail)), "a damaged download is refused", d.map(x => x.message).join(" / "));
  check(!fs.existsSync(dryRunFile), "…and nothing is run");
  corruptNext = false;

  // A good download is handed to the installer, then the app saves and quits
  await page.evaluate(() => { state.corpus[0].title = "Saved before updating"; if (typeof saveState === "function") saveState(); });
  await answer(0);
  await run("check-user");
  const code = await Promise.race([exited.then(() => "exited"), new Promise(r => setTimeout(() => r("still running"), 15000))]);
  check(code === "exited", "after a verified download the app closes for the installer");
  const dry = fs.existsSync(dryRunFile) ? JSON.parse(fs.readFileSync(dryRunFile, "utf8")) : null;
  check(dry && path.basename(dry.exeFile) === "Classical-Japanese-Workbench-1.1.7-windows-setup.exe" && fs.existsSync(dry.exeFile)
    && Buffer.compare(fs.readFileSync(dry.exeFile), files.get("Classical-Japanese-Workbench-1.1.7-windows-setup.exe")) === 0,
    "the installer handed over is the verified 1.1.7 download");
  check(dry && /'\/S','--updated','--force-run'/.test(dry.script) && /Wait-Process/.test(dry.script) && !dry.script.includes(dry.exeFile), "it runs silently after the app has quit, reopens the app, and paths aren't pasted into the command");
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "workbench_state.json"), "utf8"));
  check(JSON.stringify(saved).includes("Saved before updating"), "the library was saved before closing");
  if (dry) fs.rmSync(dry.dir, { recursive: true, force: true });
} catch (err) {
  console.log("FAIL  test crashed — " + (err && err.stack || err));
  failures++;
} finally {
  await app.close().catch(() => {});
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

// A real "Update and Restart": a packaged app is offered a real, signed installer, installs it and the new
// version opens. IT REPLACES THE APP INSTALLED ON THIS COMPUTER, so it isn't part of `npm test`; the GitHub
// build runs it. The app being updated uses a throwaway data folder; the one that opens afterwards doesn't.
//   node tests/update-install.mjs <…-windows-setup.exe, with its .sig beside it> <packaged app .exe> [--close]
// --close: also close the new version once it has opened.
import { _electron as electron } from "playwright";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const { RELEASES_REPO } = createRequire(import.meta.url)("../update-key.js");
const [installer, appExe] = process.argv.slice(2).map(p => path.resolve(p));
const closeAfter = process.argv.includes("--close");
const name = path.basename(installer);
const version = /-(\d+(?:\.\d+)*)-windows-setup\.exe$/.exec(name)[1];
const installDir = path.join(process.env.LOCALAPPDATA, "Programs", "classical-japanese-workbench");
const installedExe = path.join(installDir, "Classical Japanese Workbench.exe");
const marker = path.join(installDir, "old-version.txt"); // gone once the folder has been replaced
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cjw-update-install-"));

const ps = (cmd) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { encoding: "utf8", env: { ...process.env, CJW_EXE: installedExe } }).trim();
const running = () => ps("(Get-Process | Where-Object { $_.Path -eq $env:CJW_EXE } | ForEach-Object Id) -join ' '");
if (path.resolve(appExe) !== installedExe && running()) {
  console.log("Close Classical Japanese Workbench first, then run this again.");
  process.exit(1);
}

const server = http.createServer((req, res) => {
  const base = `http://127.0.0.1:${server.address().port}`;
  if (req.url.startsWith(`/repos/${RELEASES_REPO}/releases`)) {
    const asset = n => ({ name: n, browser_download_url: `${base}/${n}` });
    res.end(JSON.stringify([{ tag_name: `windows-v${version}`, draft: false, prerelease: false, body: "", assets: [asset(name), asset(name + ".sig")] }]));
    return;
  }
  const file = req.url === `/${name}` ? installer : req.url === `/${name}.sig` ? installer + ".sig" : null;
  if (!file) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "Content-Length": fs.statSync(file).size });
  fs.createReadStream(file).pipe(res);
});
await new Promise(r => server.listen(0, "127.0.0.1", r));

let ok = false;
try {
  if (fs.existsSync(installDir)) fs.writeFileSync(marker, "");
  const app = await electron.launch({ executablePath: appExe, args: [], env: { ...process.env, CJW_USER_DATA_DIR: path.join(tmp, "data"), CJW_NO_UPDATE_CHECK: "1" } });
  const exited = new Promise(r => app.process().once("exit", r));
  const page = await app.firstWindow();
  await page.waitForFunction(() => window.__CJW_BOOT_APPLIED__ === true, null, { timeout: 60000 });
  await app.evaluate(({ app: a, dialog, net, Menu }, base) => {
    const realFetch = net.fetch.bind(net);
    net.fetch = (url, o) => realFetch(String(url).replace("https://api.github.com", base), o);
    a.getVersion = () => "0.0.1";
    global.__dialogs = [];
    dialog.showMessageBox = async (_w, o) => { global.__dialogs.push(`${o.message}: ${o.detail}`); return { response: 0 }; };
    Menu.getApplicationMenu().items.find(i => /Help/.test(i.label)).submenu.items.find(i => i.label === "Check for Updates…").click();
  }, `http://127.0.0.1:${server.address().port}`);
  const closed = await Promise.race([exited.then(() => true), new Promise(r => setTimeout(() => r(false), 60000))]);
  if (!closed) {
    console.log("FAIL  the app didn't close for the installer  — " + (await app.evaluate(() => global.__dialogs)).join(" / "));
    await app.close();
  } else {
    console.log("PASS  the app downloaded and verified the installer, then closed");
    let pids = "";
    for (let i = 0; i < 90 && !ok; i++) {
      await new Promise(r => setTimeout(r, 1000));
      if (fs.existsSync(marker) || !fs.existsSync(installedExe)) continue;
      pids = running();
      ok = pids !== "";
    }
    const v = fs.existsSync(installedExe) ? ps("(Get-Item $env:CJW_EXE).VersionInfo.ProductVersion") : "none";
    ok = ok && v.startsWith(version);
    console.log(`${ok ? "PASS" : "FAIL"}  the new version is installed and has opened  — version ${v}, folder replaced: ${!fs.existsSync(marker)}, running: ${pids || "no"}`);
    if (closeAfter && pids) ps("Get-Process | Where-Object { $_.Path -eq $env:CJW_EXE } | Stop-Process -Force");
  }
} catch (err) {
  console.log("FAIL  " + (err && err.stack || err));
} finally {
  server.close();
  fs.rmSync(marker, { force: true });
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}
process.exit(ok ? 0 : 1);

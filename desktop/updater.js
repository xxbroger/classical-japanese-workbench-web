// Updates through GitHub Releases — the Windows twin of the Mac's UpdateManager.swift.
//
// Releases live in the public releases repo shared with the Mac. Windows ones are tagged
// `windows-v<version>` and carry
//   Classical-Japanese-Workbench-<version>-windows-setup.exe       the installer
//   Classical-Japanese-Workbench-<version>-windows-setup.exe.sig   Ed25519 signature of its SHA-256
// (Mac releases, tagged v<version>, are ignored.) GitHub "pre-releases" are test builds: only copies
// with "Receive Test Builds" turned on take them.
//
// On launch (at most every 12 hours; every hour with test builds on) and from Help → Check for
// Updates…, the app looks for the newest Windows release. If it is newer, it asks; "Update and Restart"
// downloads it, checks the signature, saves and closes the app, runs the installer silently and opens
// the new version. The library, settings and keys live in the data folder, so they are untouched.
//
// Only the installed app updates itself; the development copy (npm start) only checks when asked.

"use strict";

const { app, BrowserWindow, dialog, net } = require("electron");
const { spawn } = require("child_process");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const { RELEASES_REPO, TAG_PREFIX, PUBLIC_KEY, installerName, verifyFile } = require("./update-key");

const APP_NAME = "Classical Japanese Workbench";
const TEMP_PREFIX = "cjw-update-";

let settingsFile = null;
let settings = { lastCheck: 0, skipVersion: "", autoCheck: true, receiveTestBuilds: false };
let checking = false;
let installing = false;
let getMainWindow = () => null;
let onSettingsChanged = () => {};

// Tests run the development copy against a local stand-in for GitHub (never honoured once installed)
const testMode = !app.isPackaged && process.env.CJW_UPDATE_TEST === "1";
const apiBase = () => (testMode && process.env.CJW_UPDATE_API) || "https://api.github.com";
const publicKey = () => (testMode && process.env.CJW_UPDATE_PUBLIC_KEY) || PUBLIC_KEY;
const currentVersion = () => (testMode && process.env.CJW_UPDATE_CURRENT_VERSION) || app.getVersion();

// ---- Settings ---------------------------------------------------------------------------
function loadSettings() {
  try {
    settings = Object.assign(settings, JSON.parse(fs.readFileSync(settingsFile, "utf8")));
  } catch (_) {}
}

function saveSettings() {
  try {
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  } catch (_) {}
  onSettingsChanged();
}

// ---- Versions ("1.10.0" > "1.9.2") ------------------------------------------------------
function compareVersions(a, b) {
  const parts = s => String(s).replace(/^[vV ]+/, "").split("-")[0].split(".").map(x => parseInt(x.replace(/\D/g, ""), 10) || 0);
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// ---- Finding a release ------------------------------------------------------------------
// Newest Windows release with both the installer and its signature (pre-releases only if wanted)
function pickRelease(list, includeTests) {
  let best = null;
  for (const rel of Array.isArray(list) ? list : []) {
    if (!rel || rel.draft) continue;
    const isTest = rel.prerelease === true;
    if (isTest && !includeTests) continue;
    const tag = String(rel.tag_name || "");
    if (!tag.startsWith(TAG_PREFIX)) continue;
    const version = tag.slice(TAG_PREFIX.length);
    if (!/^\d+(\.\d+)*$/.test(version)) continue;
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const named = n => assets.find(a => a && a.name === n);
    const exe = named(installerName(version));
    const sig = named(installerName(version) + ".sig");
    if (!exe || !sig || !exe.browser_download_url || !sig.browser_download_url) continue;
    const r = {
      version, tag, isTestBuild: isTest,
      notes: String(rel.body || ""),
      pageURL: String(rel.html_url || ""),
      exeURL: exe.browser_download_url, exeName: exe.name, exeSize: Number(exe.size) || 0,
      sigURL: sig.browser_download_url
    };
    if (!best || compareVersions(r.version, best.version) > 0) best = r;
  }
  return best;
}

async function fetchLatestWindowsRelease() {
  let resp;
  try {
    resp = await net.fetch(`${apiBase()}/repos/${RELEASES_REPO}/releases?per_page=30`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": `ClassicalJapaneseWorkbench-Windows/${currentVersion()}` },
      cache: "no-store"
    });
  } catch (err) {
    throw new Error(`Could not reach GitHub: ${err.message}`);
  }
  if (resp.status !== 200) {
    throw new Error(`Could not reach GitHub: ${resp.status === 404 ? "the releases page was not found" : "status " + resp.status}`);
  }
  return pickRelease(await resp.json(), settings.receiveTestBuilds);
}

// ---- Checking -----------------------------------------------------------------------------
function checkInBackgroundIfDue() {
  if (!(app.isPackaged || testMode) || !settings.autoCheck) return;
  if (process.env.CJW_NO_UPDATE_CHECK === "1") return; // automated tests of the packaged app
  const interval = (settings.receiveTestBuilds ? 1 : 12) * 3600 * 1000;
  if (Date.now() - (Number(settings.lastCheck) || 0) < interval) return;
  setTimeout(() => check(false), testMode ? 200 : 6000);
}

async function check(userInitiated) {
  if (checking || installing) return;
  checking = true;
  let release = null;
  try {
    release = await fetchLatestWindowsRelease();
  } catch (err) {
    checking = false;
    settings.lastCheck = Date.now();
    saveSettings();
    if (userInitiated) await info("Could not check for updates", err.message);
    return;
  }
  checking = false;
  settings.lastCheck = Date.now();
  saveSettings();
  if (!release || compareVersions(release.version, currentVersion()) <= 0) {
    if (userInitiated) await info("You’re up to date", `${APP_NAME} ${currentVersion()} is the newest version.`);
    return;
  }
  if (!userInitiated && settings.skipVersion === release.version) return;
  await offer(release);
}

async function checkFromMenu() {
  if (!app.isPackaged && !testMode) {
    await info("This is the development copy",
      "Only the installed app updates itself. This copy runs from the project folder (npm start).");
    return;
  }
  await check(true);
}

async function toggleTestBuilds() {
  if (settings.receiveTestBuilds) {
    settings.receiveTestBuilds = false;
    saveSettings();
    await info("Test builds turned off",
      "You’ll only be offered versions released to everyone. (A test build you already installed stays until the next regular release.)");
    return;
  }
  const { response } = await dialog.showMessageBox(getMainWindow(), {
    type: "question",
    title: APP_NAME,
    message: "Receive test builds?",
    detail: "Test builds are made automatically each time a change is published, before it is released to everyone. They let you try changes early, but haven’t been checked yet.\n\nYou’ll still be asked before anything is installed.",
    buttons: ["Turn On", "Cancel"],
    defaultId: 0,
    cancelId: 1,
    noLink: true
  });
  if (response !== 0) return;
  settings.receiveTestBuilds = true;
  saveSettings();
  await check(true);
}

// ---- Asking -------------------------------------------------------------------------------
async function offer(release) {
  let notes = release.notes.trim();
  if (notes.length > 900) notes = notes.slice(0, 900) + "…";
  const { response } = await dialog.showMessageBox(getMainWindow(), {
    type: "info",
    title: APP_NAME,
    message: `A new version of ${APP_NAME} is available`,
    detail: `Version ${release.version}${release.isTestBuild ? " (test build)" : ""} is ready (you have ${currentVersion()}).\n\n`
      + (notes ? `What’s new:\n${notes}\n\n` : "")
      + "Your library, notes and settings are kept. The app will restart.",
    buttons: ["Update and Restart", "Later", "Skip This Version"],
    defaultId: 0,
    cancelId: 1,
    noLink: true
  });
  if (response === 0) {
    await install(release);
  } else if (response === 2) {
    settings.skipVersion = release.version;
    saveSettings();
  }
}

// ---- Installing ---------------------------------------------------------------------------
async function download(url, dest, onProgress) {
  const resp = await net.fetch(url, { headers: { "User-Agent": `ClassicalJapaneseWorkbench-Windows/${currentVersion()}` }, cache: "no-store" });
  if (resp.status !== 200 || !resp.body) throw new Error(`download failed (status ${resp.status})`);
  const total = Number(resp.headers.get("content-length")) || 0;
  const out = fs.createWriteStream(dest);
  let got = 0;
  try {
    const reader = resp.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (!out.write(Buffer.from(value))) await new Promise(r => out.once("drain", r));
      if (onProgress) onProgress(got, total);
    }
  } finally {
    await new Promise(r => out.end(r));
  }
}

async function install(release) {
  if (installing) return;
  installing = true;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX));
  const progress = showProgress(`Downloading version ${release.version}…`);
  try {
    const sigFile = path.join(dir, "installer.sig");
    const exeFile = path.join(dir, installerName(release.version));
    await download(release.sigURL, sigFile);
    await download(release.exeURL, exeFile, (got, total) => {
      if (total > 1048576) progress.update(got / total, `Downloading… ${Math.round(got / 1048576)} of ${Math.round(total / 1048576)} MB`);
    });
    progress.update(-1, "Checking the download…");
    const ok = await verifyFile(exeFile, await fsp.readFile(sigFile, "utf8"), publicKey());
    if (!ok) throw new Error("The downloaded update could not be verified, so it was not installed.");
    progress.update(-1, "Installing…");
    await runInstallerAfterQuit(exeFile, dir);
    progress.close();
    // Closing every window saves the library first (see saveBeforeClosing in main.js); then the app quits
    BrowserWindow.getAllWindows().forEach(w => { if (!w.isDestroyed()) w.close(); });
  } catch (err) {
    progress.close();
    installing = false;
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    await info("The update was not installed", err.message || String(err));
  }
}

// A hidden PowerShell waits for this app to exit, then runs the installer silently; the installer
// opens the new version when it is done (--force-run). Paths go in environment variables, not code.
async function runInstallerAfterQuit(exeFile, dir) {
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Wait-Process -Id ([int]$env:CJW_WAIT_PID) -Timeout 120",
    "Start-Process -FilePath $env:CJW_INSTALLER -ArgumentList '/S','--updated','--force-run' -Wait",
    "Start-Sleep -Seconds 5",
    "Remove-Item -LiteralPath $env:CJW_UPDATE_DIR -Recurse -Force"
  ].join("; ");
  const env = { ...process.env, CJW_WAIT_PID: String(process.pid), CJW_INSTALLER: exeFile, CJW_UPDATE_DIR: dir };
  if (testMode && process.env.CJW_UPDATE_DRY_RUN_FILE) {
    // Test: record what would run instead of running it
    fs.writeFileSync(process.env.CJW_UPDATE_DRY_RUN_FILE, JSON.stringify({ exeFile, dir, script, pid: process.pid }));
    return;
  }
  const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", script], {
    env, detached: true, stdio: "ignore", windowsHide: true
  });
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", resolve);
  });
  child.unref();
}

// Removes downloads left over by an earlier update
async function cleanUpOldDownloads() {
  try {
    const tmp = os.tmpdir();
    for (const name of await fsp.readdir(tmp)) {
      if (!name.startsWith(TEMP_PREFIX)) continue;
      const p = path.join(tmp, name);
      const st = await fsp.stat(p).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 3600 * 1000) await fsp.rm(p, { recursive: true, force: true }).catch(() => {});
    }
  } catch (_) {}
}

// ---- UI -----------------------------------------------------------------------------------
function info(title, message) {
  return dialog.showMessageBox(getMainWindow(), { type: "info", title: APP_NAME, message: title, detail: message, buttons: ["OK"], noLink: true });
}

// A small window with a line of text and a bar (also shown on the taskbar button)
function showProgress(text) {
  const parent = getMainWindow();
  const win = new BrowserWindow({
    width: 420, height: 120, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    title: `Updating ${APP_NAME}`, parent: parent || undefined, modal: false, show: false, autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true }
  });
  win.setMenu(null);
  const html = `<!DOCTYPE html><meta charset="utf-8"><body style="font:14px 'Segoe UI',sans-serif;margin:20px;background:#f7f5f0;color:#222">
    <div id="t"></div><div style="margin-top:14px;height:8px;background:#ddd;border-radius:4px;overflow:hidden">
    <div id="b" style="height:100%;width:0;background:#3b4a7a;transition:width .2s"></div></div></body>`;
  win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html)).then(() => {
    set(-1, text);
    if (!win.isDestroyed()) win.show();
  }).catch(() => {});
  function set(fraction, label) {
    if (win.isDestroyed()) return;
    const pct = fraction < 0 ? 100 : Math.round(fraction * 100);
    win.webContents.executeJavaScript(`document.getElementById("t").textContent = ${JSON.stringify(label)};
      document.getElementById("b").style.width = "${pct}%";`).catch(() => {});
    if (parent && !parent.isDestroyed()) parent.setProgressBar(fraction < 0 ? 2 : fraction); // 2 = busy
  }
  return {
    update: set,
    close() {
      if (parent && !parent.isDestroyed()) parent.setProgressBar(-1);
      if (!win.isDestroyed()) win.destroy();
    }
  };
}

// ---- Setup --------------------------------------------------------------------------------
function initUpdater({ dataDir, mainWindow, settingsChanged }) {
  settingsFile = path.join(dataDir, "update-settings.json");
  getMainWindow = mainWindow;
  onSettingsChanged = settingsChanged || (() => {});
  loadSettings();
  if (testMode) global.__cjwUpdater = updater;
  cleanUpOldDownloads();
  checkInBackgroundIfDue();
}

const updater = {
  initUpdater,
  checkFromMenu,
  toggleTestBuilds,
  receiveTestBuilds: () => Boolean(settings.receiveTestBuilds),
  // exposed for tests
  compareVersions,
  pickRelease,
  check
};

module.exports = updater;

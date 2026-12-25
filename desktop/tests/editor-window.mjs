// Sentence Editor in its own window: drives both windows of the real app (throwaway data folder).
// Run from desktop\:  npm.cmd run test:editor
import { _electron as electron } from "playwright";
import { launchOptions } from "./launch-options.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cjw-editor-"));
const stateFile = path.join(dataDir, "workbench_state.json");
let failures = 0;

function check(ok, label, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
}

async function booted(page) {
  await page.waitForFunction(() => window.__CJW_BOOT_APPLIED__ === true && typeof state !== "undefined" && state.corpus.length > 0, null, { timeout: 30000 });
  await page.waitForTimeout(300);
}

async function launch() {
  const app = await electron.launch(launchOptions(dataDir));
  const main = await app.firstWindow();
  const errors = [];
  main.on("pageerror", e => errors.push("main: " + e));
  await booted(main);
  return { app, main, errors };
}

async function windowTitles(app) {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.getTitle()));
}

// Click a sentence in the reading pane; the editor window should open
async function openEditorByClick(app, main, errors) {
  const winPromise = app.waitForEvent("window");
  await main.locator("#tategakiPaper .doc-sent").first().click();
  const editor = await winPromise;
  editor.on("pageerror", e => errors.push("editor: " + e));
  await booted(editor);
  await editor.waitForSelector("#companionWindow.open textarea.en-input", { timeout: 15000 });
  return editor;
}

try {
  let { app, main, errors } = await launch();
  check(await main.evaluate(() => document.body.classList.contains("cw-can-popout")), "main window offers the separate editor window");
  check(await main.evaluate(() => windowMode) === "window", "editor opens in its own window by default (as on the Mac)");

  // ---- Open by clicking a sentence -----------------------------------------
  let editor = await openEditorByClick(app, main, errors);
  check(await editor.evaluate(() => document.documentElement.classList.contains("cw-popout-window")), "second window shows only the editor");
  check(await main.evaluate(() => document.body.classList.contains("cw-popped-out")), "main window knows the editor is out");
  const titles = await windowTitles(app);
  check(titles.some(t => t.startsWith("Sentence Editor")), "editor window title", titles.join(" | "));

  // The editor window must be a real, separate OS window (can be moved anywhere)
  const moved = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find(x => x.getTitle().startsWith("Sentence Editor"));
    w.setPosition(5, 5);
    return w.getPosition();
  });
  check(moved[0] === 5 && moved[1] === 5, "editor window moves independently", moved.join(","));

  // ---- Type in the editor window: the main window gets it and saves it ----
  const marker1 = "EN-" + Date.now();
  await editor.locator("#companionWindow textarea.en-input").first().fill(marker1);
  await main.waitForFunction(m => JSON.stringify(state).includes(m), marker1, { timeout: 5000 }).then(() => true, () => false)
    .then(ok => check(ok, "edit in editor window reaches the main window"));
  await new Promise(r => setTimeout(r, 1200));
  check(fs.readFileSync(stateFile, "utf8").includes(marker1), "main window saved it to disk");

  // ---- Main window → editor window: clicking another sentence follows ----
  const sents = main.locator("#tategakiPaper .doc-sent");
  if (await sents.count() > 1) {
    const target = await sents.nth(1).evaluate(el => ({ para: el.dataset.para, idx: Number(el.dataset.idx) }));
    await sents.nth(1).click();
    const followed = await editor.waitForFunction(t => activeSelection && activeSelection.paraId === t.para && activeSelection.idx === t.idx, target, { timeout: 5000 }).then(() => true, () => false);
    check(followed, "editor window follows the sentence chosen in the main window");
  }

  // ---- Clicking a sentence brings the editor window back to the front ------
  const editorState = () => app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find(x => x.getTitle().startsWith("Sentence Editor"));
    return { minimized: w.isMinimized(), focused: w.isFocused() };
  });
  const inFront = async () => {
    for (let i = 0; i < 30; i++) {
      const st = await editorState();
      if (!st.minimized && (st.focused || !hasFocus)) return true;
      await new Promise(r => setTimeout(r, 100));
    }
    return false;
  };
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(x => !x.getTitle().startsWith("Sentence Editor")).focus());
  await main.waitForTimeout(400);
  // Windows may refuse the app the keyboard focus (e.g. on GitHub's build machine): then check only "not minimized"
  const hasFocus = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow() !== null);
  if (!hasFocus) console.log("NOTE  Windows didn't give the app the focus; focus itself is not checked");
  check(!(await editorState()).focused, "clicking the main window puts the editor behind it");
  await sents.first().click();
  check(await inFront(), "choosing a sentence brings the editor window to the front", JSON.stringify(await editorState()));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(x => x.getTitle().startsWith("Sentence Editor")).minimize());
  await main.waitForTimeout(600);
  check((await editorState()).minimized, "editor window minimized");
  await sents.nth(1).click();
  check(await inFront(), "…also when it was minimized", JSON.stringify(await editorState()));

  // ---- Next › in the editor window: the main window follows -----------------
  const before = await main.evaluate(() => `${activeSelection.paraId}|${activeSelection.idx}`);
  await editor.evaluate(() => { stepCompanionSentence(1); });
  await main.waitForTimeout(500);
  const after = await main.evaluate(() => `${activeSelection.paraId}|${activeSelection.idx}`);
  const editorSel = await editor.evaluate(() => `${activeSelection.paraId}|${activeSelection.idx}`);
  check(after === editorSel, "main window follows the editor window's sentence", `${before} → ${after}`);

  // ---- ← / → in the editor window: previous / next sentence (not while typing) ----
  const sel = () => editor.evaluate(() => `${activeSelection.paraId}|${activeSelection.idx}`);
  await editor.locator("#companionWindow textarea.en-input").first().click();
  const s0 = await sel();
  await editor.keyboard.press("ArrowRight");
  await editor.waitForTimeout(300);
  check((await sel()) === s0, "→ while typing in a box only moves the cursor");
  await editor.evaluate(() => document.activeElement && document.activeElement.blur());
  await editor.keyboard.press("ArrowRight");
  await editor.waitForTimeout(400);
  const s1 = await sel();
  await editor.keyboard.press("ArrowLeft");
  await editor.waitForTimeout(400);
  const s2 = await sel();
  check(s1 !== s0 && s2 === s0, "→ / ← go to the next / previous sentence", `${s0} → ${s1} → ${s2}`);

  // ---- Dock back (Left) -----------------------------------------------------
  const visibleButtons = await editor.evaluate(() => Array.from(document.querySelectorAll("#companionWindow .cw-btn"))
    .filter(b => b.offsetParent !== null).map(b => b.textContent.trim()));
  check(visibleButtons.includes("Dock Bottom") && visibleButtons.includes("Dock Left") && !visibleButtons.includes("Float") && !visibleButtons.includes("⧉ Window"),
    "editor window shows Dock Bottom / Dock Left", visibleButtons.slice(-4).join(" "));
  const closed = new Promise(r => editor.once("close", r));
  await editor.getByRole("button", { name: "Dock Left" }).click();
  await closed;
  await main.waitForTimeout(400);
  check(await main.evaluate(() => windowMode) === "left", "Dock Left puts the editor back into the main window");
  check(await main.evaluate(() => document.getElementById("companionWindow").classList.contains("open")), "docked editor is showing");
  check((await windowTitles(app)).length === 1, "editor window closed after docking");
  const dockedButtons = await main.evaluate(() => Array.from(document.querySelectorAll("#companionWindow .cw-btn"))
    .filter(b => b.offsetParent !== null).map(b => b.textContent.trim()));
  check(dockedButtons.includes("⧉ Window") && !dockedButtons.includes("Float") && !dockedButtons.includes("Dock Left"),
    "docked editor offers ⧉ Window (no Float)", dockedButtons.slice(-5).join(" "));

  // ---- Back to its own window (⧉ Window button), then quit with an edit just typed
  const winPromise = app.waitForEvent("window");
  await main.locator("#winMode_window").click();
  editor = await winPromise;
  await booted(editor);
  await editor.waitForSelector("#companionWindow.open textarea.en-input", { timeout: 15000 });
  const marker2 = "QUIT-" + Date.now();
  await editor.locator("#companionWindow textarea.en-input").first().fill(marker2);
  const exited = new Promise(r => app.process().once("exit", r));
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find(x => !x.getTitle().startsWith("Sentence Editor"));
    w.close();
  });
  await exited;
  check(fs.readFileSync(stateFile, "utf8").includes(marker2), "closing the app right after typing in the editor window keeps the edit");
  check(errors.length === 0, "no errors in either window", errors.slice(0, 4).join(" | "));

  // ---- Reopen: the edit is there ------------------------------------------
  ({ app, main, errors } = await launch());
  check(await main.evaluate(m => JSON.stringify(state).includes(m), marker2), "edit still there after restart");
  const exited2 = new Promise(r => app.process().once("exit", r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await exited2;
} catch (err) {
  console.error(err);
  failures++;
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
process.exit(failures ? 1 : 0);

// Memo pages: written with the keyboard, kept through every way a text is saved, and memos made on the
// Mac survive opening, editing and saving the text here. Throwaway folders; dialogs answered automatically.
// Run from desktop\:  node tests/memos.mjs
import { _electron as electron } from "playwright";
import { launchOptions } from "./launch-options.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cjw-memos-"));
const dataDir = path.join(tmp, "data");
const vaultDir = path.join(tmp, "Shared Library");
fs.mkdirSync(vaultDir);
let failures = 0;

function check(ok, label, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
}

async function booted(page) {
  await page.waitForFunction(() => window.__CJW_BOOT_APPLIED__ === true && typeof state !== "undefined" && state.corpus.length > 0, null, { timeout: 30000 });
  await page.waitForTimeout(500);
}

async function launch() {
  const app = await electron.launch(launchOptions(dataDir));
  await app.evaluate(({ dialog, shell }, p) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
    global.__opened = [];
    shell.openExternal = async (u) => { global.__opened.push(u); };
  }, vaultDir);
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("dialog", d => d.accept());
  await booted(page);
  return { app, page, errors };
}

async function quit(app) {
  const exited = new Promise(r => app.process().once("exit", r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(w => w.close()));
  await exited;
}

const START = "<!-- CJW-DOC-DATA-V1";
const END = "CJW-DOC-DATA-V1 -->";
const readPayload = (file) => {
  const md = fs.readFileSync(file, "utf8");
  const s = md.indexOf(START);
  return JSON.parse(md.slice(s + START.length, md.indexOf(END, s)));
};
const memoTitles = (file) => (readPayload(file).doc.memos || []).map(m => m.title);
const findTextMd = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).filter(f => path.basename(f) === "text.md" && !f.startsWith(".")).map(f => path.join(dir, f));

try {
  // ---- A shared library with a memo made on the Mac -------------------------
  let { app, page, errors } = await launch();
  await page.evaluate(() => window.CJWVault.openOrCreateVault());
  await page.waitForTimeout(800);
  const docId = await page.evaluate(() => state.corpus[0].id);
  await quit(app);

  const textMd = findTextMd(vaultDir).find(f => readPayload(f).doc.id === docId);
  const macMemo = { id: "memo_mac_1", title: "Memo from the Mac", html: "<h2>見出し</h2><p>Written <strong>on the Mac</strong>.</p>", createdAt: 1765000000000, updatedAt: 1765000000000 };
  {
    const md = fs.readFileSync(textMd, "utf8");
    const payload = readPayload(textMd);
    payload.doc.memos = [macMemo];
    fs.writeFileSync(textMd, `${md.slice(0, md.indexOf(START))}${START}\n${JSON.stringify(payload, null, 1)}\n${END}\n`);
  }

  ({ app, page, errors } = await launch());
  const seen = await page.evaluate(id => state.corpus.find(d => d.id === id).memos, docId);
  check(JSON.stringify(seen) === JSON.stringify([macMemo]), "opening the library keeps the Mac's memo exactly", JSON.stringify(seen));

  // Edit and save the text
  await page.evaluate(id => {
    selectDoc(id);
    pushUndoSnapshot("Edit", "");
    getActiveDoc().paragraphs[0].englishText = "FIRST-EDIT " + getActiveDoc().paragraphs[0].englishText;
    saveState();
  }, docId);
  await page.waitForTimeout(1500);
  check(fs.readFileSync(textMd, "utf8").includes("FIRST-EDIT") && memoTitles(textMd)[0] === macMemo.title, "editing and saving the text keeps the memo in text.md");
  check(fs.readFileSync(textMd, "utf8").includes("### Memo from the Mac"), "the readable part of text.md shows the memo too, as on the Mac");

  // Undo replaces the whole text object
  await page.evaluate(() => requestUndo());
  await page.waitForTimeout(1200);
  check(!fs.readFileSync(textMd, "utf8").includes("FIRST-EDIT") && memoTitles(textMd).length === 1, "undo changes the text back and keeps the memo");

  // So does an edit in the Sentence Editor window
  const winPromise = app.waitForEvent("window");
  await page.locator("#tategakiPaper .doc-sent").first().click();
  const editor = await winPromise;
  await booted(editor);
  await editor.waitForSelector("#companionWindow.open textarea.en-input", { timeout: 15000 });
  await editor.locator("#companionWindow textarea.en-input").first().fill("FROM-EDITOR-WINDOW");
  await page.waitForTimeout(2000);
  check(fs.readFileSync(textMd, "utf8").includes("FROM-EDITOR-WINDOW") && memoTitles(textMd).length === 1, "an edit in the Sentence Editor window keeps the memo");
  const editorClosed = new Promise(r => editor.once("close", r));
  await page.evaluate(() => nativeBridge.invoke("cwPopoutClose"));
  await editorClosed;

  // Renaming the text moves its folder
  await page.evaluate(() => { getActiveDoc().title = "Renamed Text"; saveState(); });
  await page.waitForTimeout(1500);
  const renamedMd = findTextMd(vaultDir).find(f => readPayload(f).doc.id === docId);
  check(path.basename(path.dirname(renamedMd)) === "Renamed Text" && memoTitles(renamedMd).length === 1, "renaming the text keeps the memo");

  // ---- First start after the update: edits the old version hadn't written yet ----
  // (that version's copy of the text has no memos and must not wipe them)
  await page.evaluate(async (id) => {
    const old = JSON.parse(JSON.stringify(state));
    const d = old.corpus.find(x => x.id === id);
    delete d.memos;
    d.paragraphs[0].englishText = "OLD-VERSION-EDIT";
    const kv = window.__cjwBrowserBridge;
    await kv.kvSet("stateJson", JSON.stringify(old));
    await kv.kvSet("vaultPending", { at: Date.now(), ids: [id], deleted: [] });
  }, docId);
  await page.waitForTimeout(500);
  {
    const exited = new Promise(r => app.process().once("exit", r));
    app.evaluate(({ app: a, session }) => { session.defaultSession.flushStorageData(); setTimeout(() => a.exit(0), 300); }).catch(() => {});
    await exited;
  }
  ({ app, page, errors } = await launch());
  await page.waitForTimeout(3500);
  check(fs.readFileSync(renamedMd, "utf8").includes("OLD-VERSION-EDIT") && memoTitles(renamedMd)[0] === macMemo.title,
    "an unsaved edit from the old version is recovered without deleting the memo");

  // ---- Writing a memo here -----------------------------------------------------
  await page.evaluate(id => selectDoc(id), docId);
  await page.locator("#paratextBanner button", { hasText: "Add" }).first().click();
  await page.locator("#ltContextMenu button", { hasText: "New Memo" }).click();
  check(await page.evaluate(() => document.activeElement.id) === "memoTitleInput", "+ Add → New Memo opens a memo, ready for its title");
  check(await page.evaluate(() => {
    const m = document.getElementById("memoStage").getBoundingClientRect(), t = document.getElementById("tategakiPaper").getBoundingClientRect();
    return m.width > 200 && t.width > 200 && (m.left >= t.right - 2 || m.right <= t.left + 2);
  }), "it sits beside the text");
  await page.keyboard.type("Windows memo");
  await page.keyboard.press("Enter");
  await page.keyboard.type("plain ");
  await page.keyboard.press("Control+B");
  await page.keyboard.type("bold");
  await page.keyboard.press("Control+B");
  await page.keyboard.type(" ");
  await page.keyboard.press("Control+I");
  await page.keyboard.type("italic");
  await page.keyboard.press("Control+I");
  check(await page.evaluate(() => !document.querySelector(".modal-backdrop.open")), "Ctrl+I in a memo is italic, not Edit Text Info");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+Alt+Digit2");
  await page.keyboard.type("Heading");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  const html = await page.evaluate(() => getActiveDoc().memos[1].html);
  check(/plain <strong>bold<\/strong>(&nbsp;| )<em>italic<\/em>/.test(html) && /<h2>Heading<\/h2>/.test(html), "bold, italic and headings from the keyboard", html);

  // Ctrl+Z in the memo undoes the typing there, not the text
  const textBefore = await page.evaluate(() => JSON.stringify(getActiveDoc().paragraphs));
  await page.keyboard.type("mistake");
  await page.keyboard.press("Control+Z");
  await page.waitForTimeout(500);
  const undone = await page.evaluate(() => ({ memo: getActiveDoc().memos[1].html, text: JSON.stringify(getActiveDoc().paragraphs) }));
  check(!undone.memo.includes("mistake") && undone.memo.includes("Heading") && undone.text === textBefore, "Ctrl+Z works on the memo, not the text");

  // Links (the question is asked in the app's own small window)
  await page.keyboard.type("site");
  await page.keyboard.press("Control+Shift+ArrowLeft");
  await page.keyboard.press("Control+K");
  await page.waitForSelector("#cjwAskTextInput");
  await page.keyboard.type("example.org/x");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  check((await page.evaluate(() => getActiveDoc().memos[1].html)).includes('<a href="https://example.org/x">site</a>'), "Ctrl+K adds a link");
  await page.locator("#memoBody a").click();
  check((await app.evaluate(() => global.__opened)).length === 0, "a plain click on a link only places the cursor");
  await page.locator("#memoBody a").click({ modifiers: ["Control"] });
  await page.waitForTimeout(300);
  const opened = await app.evaluate(() => global.__opened);
  check(opened.length === 1 && opened[0] === "https://example.org/x", "Ctrl+click opens it in the browser", opened.join(" "));
  const refused = await page.evaluate(() => nativeBridge.invoke("openExternalLink", { url: "file:///C:/Windows/notepad.exe" }));
  check(refused.ok && (await app.evaluate(() => global.__opened)).length === 1, "only web and mail links are opened");

  const tips = await page.evaluate(() => Array.from(document.querySelectorAll("[title]")).map(e => e.title).filter(t => /[⌘⌥⇧]/.test(t) && !/Ctrl/.test(t)));
  check(tips.length === 0, "button hints say Ctrl, not ⌘", tips.join(" | "));

  // Full page and back
  await page.locator('#memoStage button[title="Fill the reading area"]').click();
  check(await page.evaluate(() => memoCoversText()), "a memo can fill the reading area");
  await page.locator('#memoStage button[title="Show beside the text"]').click();
  check(await page.evaluate(() => !memoCoversText() && Boolean(memoView.memoId)), "…and go back beside the text");

  // ---- Private: left out of exports unless ticked ---------------------------
  const exported = await page.evaluate(() => ({ off: buildMarkdownExportString(getActiveDoc()), on: buildMarkdownExportString(getActiveDoc(), { includeMemos: true }) }));
  check(!exported.off.includes("Windows memo") && !exported.off.includes("Memo from the Mac") && exported.on.includes("Windows memo"), "exports leave memos out unless asked");
  await page.keyboard.press("Control+Shift+M");
  await page.waitForTimeout(300);
  check(await page.evaluate(() => {
    const m = document.getElementById("docxExportModal");
    return m.classList.contains("open") && /Include memos \(2\)/.test(m.textContent) && !m.querySelector("input[type=checkbox]").checked;
  }), "Export Markdown asks, with “Include memos” off");
  await page.evaluate(() => closeDocxExportModal());

  // ---- Closing right after typing --------------------------------------------
  await page.locator("#memoBody").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" LAST-WORDS");
  await quit(app);
  const saved = readPayload(renamedMd).doc.memos || [];
  check(saved.length === 2 && saved[1].title === "Windows memo" && saved[1].html.includes("LAST-WORDS"), "closing the app right after typing keeps the memo");
  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));

  // ---- After a restart ---------------------------------------------------------
  ({ app, page, errors } = await launch());
  await page.evaluate(id => { selectDoc(id); if (!sourceViewerState.expandedSidebarDocIds.has(id)) toggleSidebarAttachmentsExpand(id); }, docId);
  const rows = await page.locator(".lt-memo .lt-name").allTextContents();
  check(rows.join("|") === "Memo from the Mac|Windows memo", "both memos listed under the text after a restart", rows.join("|"));

  // Move a memo to another text, then delete the other one
  const otherId = await page.evaluate(id => state.corpus.find(d => d.id !== id).id, docId);
  await page.evaluate(([from, to]) => moveMemo(from, getDocMemos(state.corpus.find(d => d.id === from))[1].id, to, "", true), [docId, otherId]);
  await page.evaluate(id => deleteMemo(id, "memo_mac_1"), docId);
  await page.waitForTimeout(1500);
  const otherMd = findTextMd(vaultDir).find(f => readPayload(f).doc.id === otherId);
  check(memoTitles(otherMd).join() === "Windows memo" && !("memos" in readPayload(renamedMd).doc), "memos can be moved to another text and deleted");
  await quit(app);
  check(errors.length === 0, "no page errors after restart", errors.slice(0, 3).join(" | "));
} catch (err) {
  console.error(err);
  failures++;
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
process.exit(failures ? 1 : 0);

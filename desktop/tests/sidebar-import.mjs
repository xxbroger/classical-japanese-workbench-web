// Brought over from Mac 1.2.5: the right sidebar with its tabs, dragging dictionaries into order,
// kunten beside furigana, highlights inside 割注, importing an external AI's reply, and the owl logo.
// Uses two tiny made-up dictionaries and a throwaway data folder.
// Run from desktop\:  node tests/sidebar-import.mjs
import { _electron as electron } from "playwright";
import { launchOptions } from "./launch-options.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cjw-sidebar-"));
const dataDir = path.join(tmp, "data");
const dictDir = path.join(tmp, "Dictionaries");
fs.mkdirSync(dictDir);
let failures = 0;

function check(ok, label, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
}

// Smallest MDict file the app reads: version 1.2, one uncompressed block, one entry
function writeMdx(name, word, definition) {
  const u32 = (...ns) => { const b = Buffer.alloc(4 * ns.length); ns.forEach((n, i) => b.writeUInt32BE(n, i * 4)); return b; };
  const header = Buffer.from(`<Dictionary GeneratedByEngineVersion="1.2" Encrypted="No" Encoding="UTF-8" Title="${name}" />\0`, "utf16le");
  const w = Buffer.from(word), z = Buffer.from([0]);
  const block = (data) => Buffer.concat([u32(0, 0), data]);
  const keys = block(Buffer.concat([u32(0), w, z]));
  const record = Buffer.concat([Buffer.from(definition), z]);
  const info = Buffer.concat([u32(1), Buffer.from([w.length]), w, Buffer.from([w.length]), w, u32(keys.length, keys.length - 8)]);
  const rec = block(record);
  fs.writeFileSync(path.join(dictDir, `${name}.mdx`), Buffer.concat([
    u32(header.length), header, u32(0),
    u32(1, 1, info.length, keys.length), info, keys,
    u32(1, 1, 8, rec.length), u32(rec.length, record.length), rec
  ]));
}
["Alpha", "Beta", "Gamma"].forEach(n => writeMdx(n, "山", `<b>${n}</b> says: mountain`));

async function booted(page) {
  await page.waitForFunction(() => window.__CJW_BOOT_APPLIED__ === true && typeof state !== "undefined" && state.corpus.length > 0, null, { timeout: 30000 });
  await page.waitForTimeout(500);
}

async function launch() {
  const app = await electron.launch(launchOptions(dataDir));
  await app.evaluate(({ dialog }, p) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] }); }, dictDir);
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

async function drag(page, from, to, place) {
  const a = await from.boundingBox(), b = await to.boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 8, a.y + a.height / 2 + 8);
  await page.mouse.move(b.x + b.width * place.x, b.y + b.height * place.y, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(500);
}

const shown = (page) => page.evaluate(() => ({
  open: !document.getElementById("sideRail").classList.contains("collapsed"),
  tabs: ["dictRail", "aiAgentRail", "notesRail"].filter(id => document.getElementById(id).offsetParent !== null).join()
}));
const engineOrder = (page) => page.evaluate(async () => (await nativeBridge.invoke("dictList")).dictionaries.map(d => d.name).join());

try {
  let { app, page, errors } = await launch();

  // ---- Owl logo and gear --------------------------------------------------------
  check(await page.evaluate(() => document.querySelector("img.app-seal").naturalWidth) > 0, "owl logo shows at the top of the library");
  check(await page.locator("#sidebarSettingsBtn svg circle").count() === 1 && await page.locator("#sidebarSettingsBtn").getAttribute("title") === "Settings (Ctrl+,)", "gear button for Settings");

  // ---- One sidebar, three tabs --------------------------------------------------
  check((await shown(page)).tabs === "notesRail", "sidebar starts on Notes", JSON.stringify(await shown(page)));
  await page.locator("#sideTab_ai").click();
  check((await shown(page)).tabs === "aiAgentRail", "AI tab");
  await page.locator("#sideTab_dict").click();
  check((await shown(page)).tabs === "dictRail", "Dictionary tab");
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await page.keyboard.press("Control+Alt+N");
  check((await shown(page)).tabs === "notesRail", "Ctrl+Alt+N shows Notes");
  await page.keyboard.press("Control+Alt+N");
  check(!(await shown(page)).open, "Ctrl+Alt+N again closes the sidebar");
  await page.keyboard.press("Control+Alt+A");
  check((await shown(page)).tabs === "aiAgentRail", "Ctrl+Alt+A shows AI");
  await page.locator("#sideRailToggleBtn").click();
  check(!(await shown(page)).open, "top-bar button closes the sidebar");
  await page.locator("#sideRailToggleBtn").click();
  check((await shown(page)).tabs === "aiAgentRail", "…and opens it on the same tab");

  // ---- Dictionaries: drag into order --------------------------------------------
  await page.evaluate(() => { openDictionaryPanel("manage"); });
  await page.evaluate(() => dictAddFolderAction());
  await page.waitForFunction(() => document.querySelectorAll(".dict-mgr-row").length === 3, null, { timeout: 10000 });
  check(await engineOrder(page) === "Alpha,Beta,Gamma", "three test dictionaries loaded", await engineOrder(page));
  const row = (n) => page.locator(".dict-mgr-row", { hasText: n });
  await drag(page, row("Gamma").locator(".dict-drag-handle"), row("Alpha"), { x: 0.5, y: 0.15 });
  check(await engineOrder(page) === "Gamma,Alpha,Beta", "dragging a row changes the lookup order", await engineOrder(page));

  await page.evaluate(() => lookUpInDictionary("山", null));
  await page.waitForFunction(() => document.querySelectorAll("#dictPanelResultTabs .dict-tab-pill").length === 3, null, { timeout: 10000 });
  const pills = () => page.locator("#dictPanelResultTabs .dict-tab-pill").allTextContents();
  check((await pills()).join() === "Gamma,Alpha,Beta", "lookup shows the dictionaries in that order", (await pills()).join());
  const pill = (n) => page.locator("#dictPanelResultTabs .dict-tab-pill", { hasText: n });
  await drag(page, pill("Alpha"), pill("Beta"), { x: 0.85, y: 0.5 });
  check((await pills()).join() === "Gamma,Beta,Alpha" && await engineOrder(page) === "Gamma,Beta,Alpha", "dragging a dictionary name does the same", (await pills()).join());

  // Float and dock
  await page.locator('#dictRail button[title="Pop out as a floating window"]').click();
  await page.waitForFunction(() => document.querySelectorAll("#dictQuickTabs .dict-tab-pill").length === 3, null, { timeout: 10000 });
  check((await shown(page)).tabs === "aiAgentRail", "popping the dictionary out leaves the sidebar on the tab before it", JSON.stringify(await shown(page)));
  await page.locator("#dictQuickDockBtn").click();
  await page.waitForTimeout(500);
  check((await shown(page)).tabs === "dictRail" && await page.evaluate(() => dictState.panelQuery) === "山", "docking puts it back with the same word");

  // The Sentence Editor window shares the order
  const winPromise = app.waitForEvent("window");
  await page.locator("#tategakiPaper .doc-sent").first().click();
  const editor = await winPromise;
  editor.on("pageerror", e => errors.push("editor: " + e));
  await booted(editor);
  check(await engineOrder(editor) === "Gamma,Beta,Alpha", "the Sentence Editor window uses the same order");
  await editor.evaluate(async () => { const l = (await nativeBridge.invoke("dictList")).dictionaries; await nativeBridge.invoke("dictReorder", { ids: [l[2].id, l[0].id, l[1].id] }); });
  await page.waitForTimeout(500);
  check(await engineOrder(page) === "Alpha,Gamma,Beta" && (await page.evaluate(() => dictState.dictionaries.map(d => d.name).join())) === "Alpha,Gamma,Beta", "…and a change made there reaches the main window");
  const editorClosed = new Promise(r => editor.once("close", r));
  await page.evaluate(() => nativeBridge.invoke("cwPopoutClose"));
  await editorClosed;

  // ---- 返り点 and 送り仮名 beside furigana --------------------------------------
  const kunten = await page.evaluate(() => {
    const d = document.createElement("div");
    d.innerHTML = renderJapaneseRich("有^下朋（とも）自_リ遠方（えんぽう）_ヨリ^レ來", "t");
    return { ruby: Array.from(d.querySelectorAll("ruby")).map(r => r.childNodes[0].textContent + "/" + r.querySelector("rt").textContent), text: d.textContent };
  });
  check(kunten.ruby.join() === "朋/とも,遠方/えんぽう" && !/[\^_]/.test(kunten.text), "kunten beside words with furigana", JSON.stringify(kunten));
  const kuntenMd = await page.evaluate(() => formatJapaneseRubyForMarkdown("有^下朋（とも）"));
  check(kuntenMd === "有<sub>下</sub><ruby>朋<rt>とも</rt></ruby>", "…and in exports", kuntenMd);

  // ---- Highlights inside 割注, several notes on one word --------------------------
  const marks = await page.evaluate(() => {
    const raw = "本文((右側の字|左側の字))續き";
    const hl = (id, start, end) => ({ id, layer: "primary", start, end, color: "amber", note: { text: id } });
    const d = document.createElement("div");
    d.innerHTML = renderJapaneseRichWithHighlights(raw, "t", "p1", "primary", 0, [hl("inside", 4, 6), hl("one", 14, 16), hl("two", 14, 16)], { inside: 1, one: 2, two: 3 });
    return { cols: d.querySelectorAll(".warichu > .warichu-col").length, inside: d.querySelector('.warichu mark[data-hl-id="inside"]')?.textContent, badges: Array.from(d.querySelectorAll(".fn-badge")).map(b => b.textContent).join(), raw: /\(\(|\)\)|[\uE000-\uF8FF]/.test(d.textContent) };
  });
  check(marks.cols === 2 && marks.inside === "右側" && !marks.raw, "a highlight inside a 割注 keeps its two columns", JSON.stringify(marks));
  check(marks.badges === "1,2,3", "two notes on the same word both show", marks.badges);

  // ---- Extract and Import with External AI ----------------------------------------
  const menuLabels = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items.map(i => i.label));
  check(menuLabels.includes("Extract and Import with External AI…"), "File menu has Extract and Import with External AI…");
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items.find(i => /External AI/.test(i.label)).click());
  await page.waitForSelector("#aiImportModal.open", { timeout: 5000 });
  await page.locator("#aiImportCopyBtn").click();
  await page.waitForTimeout(300);
  check((await app.evaluate(({ clipboard }) => clipboard.readText())).includes("== END =="), "Copy Instructions puts them on the clipboard");

  // The example inside the instructions must import with nothing to fix
  const reply = await page.evaluate(() => buildAiImportPrompt(aiImport.opts).match(/```markdown\n([\s\S]*?)```/)[1]);
  const mdFile = path.join(tmp, "論語.md");
  fs.writeFileSync(mdFile, reply.replace(/\n/g, "\r\n"));
  const chooser = page.waitForEvent("filechooser");
  await page.locator("#aiImportModalBody button", { hasText: "Choose .md File…" }).click();
  await (await chooser).setFiles(mdFile);
  await page.waitForSelector("#aiImportModalBody .ai-imp-preview", { timeout: 5000 });
  const parsed = await page.evaluate(() => ({ problems: aiImport.result.problems.map(p => p.text), placed: aiImport.result.placed, paras: aiImport.result.paragraphs.length }));
  check(parsed.problems.length === 0 && parsed.placed === 2 && parsed.paras === 4, "a file made by an AI is checked and previewed", JSON.stringify(parsed));
  const before = await page.evaluate(() => state.corpus.length);
  await page.locator("#aiImportModalBody button", { hasText: "Import as New Text" }).click();
  await page.waitForTimeout(500);
  const imported = await page.evaluate(() => ({ n: state.corpus.length, title: getActiveDoc().title, notes: buildDocumentFootnotes(getActiveDoc()).length, open: document.getElementById("aiImportModal").classList.contains("open") }));
  check(imported.n === before + 1 && imported.title === "論語 學而第一" && imported.notes === 2 && !imported.open, "…and imported as a new text with its notes", JSON.stringify(imported));

  await page.evaluate(() => openPdfExtractModal());
  await page.locator("#pdfExtractModal button", { hasText: "No API key? Use an external AI…" }).click();
  await page.waitForTimeout(300);
  check(await page.evaluate(() => {
    const r = document.querySelector("#aiImportModal .modal-card").getBoundingClientRect();
    return Boolean(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest("#aiImportModal"));
  }), "the PDF window offers it too");
  await page.evaluate(() => { closeAiImportModal(); closePdfExtractModal(); });

  await page.evaluate(() => showSideRailTab("dict"));
  await quit(app);
  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));

  // ---- After a restart ---------------------------------------------------------------
  ({ app, page, errors } = await launch());
  check((await shown(page)).tabs === "dictRail", "sidebar tab remembered", JSON.stringify(await shown(page)));
  check(await engineOrder(page) === "Alpha,Gamma,Beta", "dictionary order remembered", await engineOrder(page));
  await quit(app);
  check(errors.length === 0, "no page errors after restart", errors.slice(0, 3).join(" | "));
} catch (err) {
  console.error(err);
  failures++;
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
process.exit(failures ? 1 : 0);

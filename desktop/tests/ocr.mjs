// Phase 4: crop OCR and PDFs work offline with what ships inside the app — the official
// NDL Lite model, onnxruntime-web and pdf.js — and the page may not load code from the internet.
// Run from desktop\:  node tests/ocr.mjs
import { _electron as electron } from "playwright";
import { launchOptions } from "./launch-options.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cjw-ocr-"));
const dataDir = path.join(tmp, "data");
let failures = 0;

function check(ok, label, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
}

const app = await electron.launch(launchOptions(dataDir));
try {
  // Block and record every request that leaves the app (the internet is "off" for this test)
  await app.evaluate(({ session }) => {
    global.__external = [];
    session.defaultSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (d, cb) => {
      global.__external.push(d.url);
      cb({ cancel: true });
    });
  });
  if (process.env.CJW_TEST_PACKAGED === "1") {
    const info = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, version: app.getVersion(), exe: process.execPath }));
    check(info.packaged, "running the packaged app", `${info.version} · ${info.exe}`);
  }
  const page = await app.firstWindow();
  const errors = [];
  const cspViolations = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("dialog", d => d.accept());
  page.on("console", m => { if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text()); });
  await page.waitForFunction(() => window.__CJW_BOOT_APPLIED__ === true && typeof state !== "undefined" && state.corpus.length > 0, null, { timeout: 30000 });

  // ---- Security policy ---------------------------------------------------------
  const csp = await page.evaluate(async () => (await fetch("./index.html")).headers.get("content-security-policy") || "");
  check(/script-src 'self'/.test(csp) && !/script-src[^;]*https:/.test(csp), "index.html carries a policy allowing only the app's own scripts", csp.slice(0, 80));
  const remoteBlocked = await page.evaluate(() => new Promise(res => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/left-pad@1.3.0/index.js";
    s.onload = () => res(false); s.onerror = () => res(true);
    document.head.appendChild(s);
  }));
  check(remoteBlocked, "a script from the internet is refused");
  cspViolations.length = 0;

  // ---- Bundled files are served, nothing outside them ----------------------------
  const served = await page.evaluate(async () => {
    const st = async (u) => { try { return (await fetch(u)).status; } catch (_) { return "error"; } };
    return {
      pdf: await st("./vendor/pdfjs/build/pdf.min.js"),
      worker: await st("./vendor/pdfjs/build/pdf.worker.min.js"),
      cmap: await st("./vendor/pdfjs/cmaps/UniJIS-UTF16-H.bcmap"),
      ort: await st("./vendor/ort/ort.wasm.min.js"),
      wasm: await st("./vendor/ort/ort-wasm-simd-threaded.wasm"),
      model: await st("./vendor/models/ndlkotenocr-lite/parseq-ndl-32x384-tiny-10.onnx"),
      licence: await st("./vendor/models/ndlkotenocr-lite/LICENCE"),
      escape: await st("./vendor/pdfjs/%2e%2e/%2e%2e/%2e%2e/main.js"),
      unknown: await st("./vendor/nope/x.js")
    };
  });
  check(served.pdf === 200 && served.worker === 200 && served.cmap === 200, "pdf.js is served from inside the app", JSON.stringify(served));
  check(served.ort === 200 && served.wasm === 200, "the OCR engine is served from inside the app");
  check(served.model === 200 && served.licence === 200, "the NDL Lite model and its licence are served from inside the app");
  check(served.escape !== 200 && served.unknown !== 200, "nothing outside the bundled folders is served");

  // ---- NDL Lite is built in ------------------------------------------------------
  const status = await page.evaluate(() => nativeBridge.invoke("metomStatus"));
  const pq = status.parseq || {};
  check(pq.ndlBaseAvailable === true && pq.ndlBaseMeta && pq.ndlBaseMeta.builtIn === true, "NDL Lite counts as installed (built in)", JSON.stringify(pq.ndlBaseMeta));
  check(pq.v3Available === false, "Custom v3 is not included");

  // ---- OCR on an attached image --------------------------------------------------
  const ocr = await page.evaluate(async () => {
    // Three characters written top to bottom, like a column of a printed book
    const c = document.createElement("canvas");
    c.width = 400; c.height = 900;
    const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "#000"; g.font = "180px 'Yu Mincho', 'MS Mincho', serif"; g.textAlign = "center"; g.textBaseline = "middle";
    ["山", "川", "人"].forEach((ch, i) => g.fillText(ch, 200, 170 + i * 260));
    const blob = await new Promise(r => c.toBlob(r, "image/png"));
    const doc = state.corpus[0];
    const res = await nativeBridge.invoke("sourceAttachFiles", { docId: doc.id, docTitle: doc.title, docFolder: doc.folder || "", droppedFiles: [new File([blob], "column.png", { type: "image/png" })] });
    const wit = res.witnesses[res.witnesses.length - 1];
    const t0 = performance.now();
    const out = await nativeBridge.invoke("metomInspectCrop", {
      engine: "ndl_base", relPath: wit.relPath, kind: wit.kind, page: 1, files: wit.files, rotation: 0,
      crop: { x: 0.2, y: 0.03, w: 0.6, h: 0.94 }
    });
    return { ok: out.ok, needsModel: out.needsModel, text: out.parseq && out.parseq.text, conf: out.parseq && out.parseq.confidence, ms: Math.round(performance.now() - t0) };
  });
  check(ocr.ok === true && !ocr.needsModel, "crop OCR runs with the built-in NDL Lite model", `${ocr.ms} ms`);
  check(ocr.text === "山川人", "…and reads the column correctly", `“${ocr.text}” (confidence ${ocr.conf})`);

  // ---- A PDF attachment renders offline ------------------------------------------
  const pdfBytes = await app.evaluate(async ({ BrowserWindow }) => {
    const w = new BrowserWindow({ show: false });
    await w.loadURL("data:text/html;charset=utf-8," + encodeURIComponent("<p style='font-size:60px'>古文書 test</p>"));
    const buf = await w.webContents.printToPDF({});
    w.destroy();
    return buf.toString("base64");
  });
  const pdf = await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));
    const doc = state.corpus[0];
    const res = await nativeBridge.invoke("sourceAttachFiles", { docId: doc.id, docTitle: doc.title, docFolder: doc.folder || "", droppedFiles: [new File([bytes], "printed.pdf", { type: "application/pdf" })] });
    const wit = res.witnesses.find(w => w.kind === "pdf");
    const r = await nativeBridge.invoke("sourceRenderPage", { relPath: wit.relPath, kind: "pdf", page: 1, maxPx: 900 });
    if (!r || !r.url) return { ok: false, r };
    const img = new Image();
    await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = r.url; });
    return { ok: true, w: img.naturalWidth, h: img.naturalHeight, pages: wit.pageCount, worker: window.pdfjsLib.GlobalWorkerOptions.workerSrc };
  }, pdfBytes);
  check(pdf.ok && pdf.w > 100 && pdf.h > 100, "a PDF page renders with the bundled pdf.js", JSON.stringify(pdf));
  check(/^app:\/\/workbench\/vendor\/pdfjs\//.test(pdf.worker || ""), "…using the bundled pdf.js worker");

  // ---- Nothing went to the internet ----------------------------------------------
  const external = await app.evaluate(() => global.__external.slice());
  check(external.length === 0, "no requests left the app", external.slice(0, 3).join(", "));
  check(cspViolations.length === 0, "no security-policy violations", cspViolations.slice(0, 2).join(" | "));
  check(errors.length === 0, "no page errors", errors.slice(0, 2).join(" | "));
} catch (err) {
  console.log("FAIL  test crashed — " + (err && err.stack || err));
  failures++;
} finally {
  await app.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);

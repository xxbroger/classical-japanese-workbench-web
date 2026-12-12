// ============================================================================
// CLASSICAL JAPANESE WORKBENCH — BROWSER ATTACHMENTS STORE & CROP OCR BRIDGE
// ----------------------------------------------------------------------------
// Implements the macOS app's native `source*`, `metom*` and `parseq*` bridge actions
// for the browser edition (registered with browser-bridge.js's dispatcher):
//
//   1. Attachment files (PDFs & image sets) stored as Blobs in IndexedDB, keyed by
//      the SAME relative paths the Mac app uses inside `Library Sources/`
//      (`<Folder>/<Text Title>/<file>`). Mac backups can therefore be re-linked by
//      supplying the files, and .zip backups unpack directly into the Mac folder.
//   2. Page rendering (pdf.js canvas -> JPEG blob URL; images served as blob URLs).
//   3. In-browser PARSeq crop recognition (Custom v3 / NDL Lite) via onnxruntime-web
//      + parseq-core.js, matching metom/parseq_crop_worker.py output exactly.
//   4. "Save Pair" training corrections kept in IndexedDB and exported as a
//      training_corrections .zip (crops/*.png + labels.jsonl, Mac-compatible).
// ============================================================================

(function () {
  "use strict";

  if (window.__IS_NATIVE_MAC_APP__) return;

  const ATTACH_DB_NAME = "CJW_Web_Attachments_DB_v1";
  const CROP_OCR_DB_NAME = "CJW_Web_CropOCR_DB_v1";
  const ORT_VERSION = "1.31.1";
  // The Windows app ships the OCR engine and the official NDL Lite model inside the app
  const IS_DESKTOP_APP = Boolean(window.cjwNative);
  const ORT_BASE_URLS = IS_DESKTOP_APP ? [new URL("./vendor/ort/", location.href).href] : [
    `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`,
    `https://unpkg.com/onnxruntime-web@${ORT_VERSION}/dist/`
  ];
  const BUILTIN_NDL_MODEL = IS_DESKTOP_APP ? {
    url: new URL("./vendor/models/ndlkotenocr-lite/parseq-ndl-32x384-tiny-10.onnx", location.href).href,
    name: "parseq-ndl-32x384-tiny-10.onnx"
  } : null;
  const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|tiff?|heic|heif|avif)$/i;
  const MIME_BY_EXT = {
    pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
    gif: "image/gif", bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff", heic: "image/heic",
    heif: "image/heif", avif: "image/avif", jsonl: "application/x-ndjson"
  };

  const bridgeHelpers = () => window.__cjwBrowserBridge || {};
  const natCmp = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

  // --------------------------------------------------------------------------
  // 1. INDEXEDDB
  // --------------------------------------------------------------------------
  const dbPromises = {};

  function openDb(name, storeDefs, version) {
    if (dbPromises[name]) return dbPromises[name];
    dbPromises[name] = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("This browser does not provide IndexedDB storage, so attachments cannot be stored."));
        return;
      }
      const req = indexedDB.open(name, version || 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        storeDefs.forEach(def => {
          if (!db.objectStoreNames.contains(def.name)) db.createObjectStore(def.name, { keyPath: def.keyPath });
        });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { delete dbPromises[name]; reject(req.error || new Error("Could not open browser storage")); };
      req.onblocked = () => reject(new Error("Browser storage is blocked by another open tab of this app. Close other tabs and retry."));
    });
    return dbPromises[name];
  }

  const attachDb = () => openDb(ATTACH_DB_NAME, [{ name: "files", keyPath: "path" }, { name: "meta", keyPath: "key" }], 2);
  const ocrDb = () => openDb(CROP_OCR_DB_NAME, [{ name: "models", keyPath: "id" }, { name: "pairs", keyPath: "id" }]);

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function storeOp(dbGetter, storeName, mode, fn) {
    const db = await dbGetter();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let result;
      Promise.resolve(fn(store)).then(r => { result = r; }).catch(reject);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error("Storage transaction failed"));
      tx.onabort = () => {
        const err = tx.error;
        if (err && err.name === "QuotaExceededError") {
          reject(new Error("The browser's storage quota is full. Remove some attachments or download a .zip backup and clear older files."));
        } else {
          reject(err || new Error("Storage transaction aborted"));
        }
      };
    });
  }

  const fileGet = (path) => activeStore().then(st => st.get(path));
  const fileExists = (path) => activeStore().then(st => st.exists(path));
  const fileDelete = (path) => activeStore().then(st => st.del(path));
  // All stored file paths under `prefix` (a file path or a directory path; "" = everything)
  const fileListUnder = (prefix) => activeStore().then(st => st.listUnder(prefix || ""));
  const fileKeys = () => fileListUnder("");

  async function fileMove(oldPath, newPath) {
    const st = await activeStore();
    const ok = await st.move(oldPath, newPath);
    invalidateRenderCacheFor(oldPath);
    return ok;
  }

  function mimeFor(name, fallback) {
    const m = /\.([a-z0-9]+)$/i.exec(name || "");
    return (m && MIME_BY_EXT[m[1].toLowerCase()]) || fallback || "application/octet-stream";
  }

  async function putFileBlob(path, blob, name) {
    const st = await activeStore();
    const typed = blob.type ? blob : new Blob([blob], { type: mimeFor(name || path) });
    await st.put(path, typed, name || path.split("/").pop());
  }

  let persistRequested = false;
  function requestPersistentStorage() {
    if (persistRequested) return;
    persistRequested = true;
    try {
      if (navigator.storage && typeof navigator.storage.persist === "function") navigator.storage.persist().catch(() => {});
    } catch (_) {}
  }

  // --------------------------------------------------------------------------
  // 1b. STORAGE BACKENDS: browser (IndexedDB) or a folder on disk (File System Access)
  // --------------------------------------------------------------------------
  const metaGet = (key) => storeOp(attachDb, "meta", "readonly", s => reqToPromise(s.get(key))).then(r => (r ? r.value : undefined));
  const metaSet = (key, value) => storeOp(attachDb, "meta", "readwrite", s => reqToPromise(s.put({ key, value })));

  const idbBackend = {
    kind: "browser",
    async get(path) {
      const r = await storeOp(attachDb, "files", "readonly", s => reqToPromise(s.get(path)));
      return r ? { blob: r.blob, size: r.size, name: r.name, mtime: r.addedAt || 0 } : null;
    },
    async exists(path) {
      const k = await storeOp(attachDb, "files", "readonly", s => reqToPromise(s.getKey(path)));
      return k !== undefined;
    },
    async put(path, blob, name) {
      await storeOp(attachDb, "files", "readwrite", s => reqToPromise(s.put({ path, blob, name, type: blob.type, size: blob.size, addedAt: Date.now() })));
    },
    async del(path) {
      await storeOp(attachDb, "files", "readwrite", s => reqToPromise(s.delete(path)));
    },
    async move(oldPath, newPath) {
      const r = await storeOp(attachDb, "files", "readonly", s => reqToPromise(s.get(oldPath)));
      if (!r) return false;
      await storeOp(attachDb, "files", "readwrite", s => {
        s.put(Object.assign({}, r, { path: newPath }));
        s.delete(oldPath);
      });
      return true;
    },
    async listUnder(prefix) {
      const keys = await storeOp(attachDb, "files", "readonly", s => reqToPromise(s.getAllKeys()));
      if (!prefix) return keys;
      return keys.filter(k => k === prefix || k.startsWith(prefix + "/"));
    },
    async stats() {
      const all = await storeOp(attachDb, "files", "readonly", s => reqToPromise(s.getAll()));
      return { count: all.length, bytes: all.reduce((a, r) => a + (Number(r.size) || 0), 0) };
    }
  };

  const isHiddenName = (n) => !n || n.startsWith(".") || n.startsWith("~$") || n === "Thumbs.db" || n === "desktop.ini";
  const isNotFound = (err) => err && (err.name === "NotFoundError" || err.name === "TypeMismatchError");

  function makeFolderBackend(root) {
    const splitPath = (p) => String(p || "").split("/").filter(Boolean);
    async function dirAt(segs, create) {
      let d = root;
      for (const seg of segs) d = await d.getDirectoryHandle(seg, { create: Boolean(create) });
      return d;
    }
    async function fileHandleAt(path) {
      const segs = splitPath(path);
      if (!segs.length) return null;
      try {
        const dir = await dirAt(segs.slice(0, -1), false);
        return await dir.getFileHandle(segs[segs.length - 1]);
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    }
    async function walk(dir, base, out, limit) {
      for await (const [name, h] of dir.entries()) {
        if (out.length >= limit) return;
        if (isHiddenName(name)) continue;
        const p = base ? `${base}/${name}` : name;
        if (h.kind === "file") out.push(p);
        else await walk(h, p, out, limit);
      }
    }
    async function pruneEmptyDirs(segs) {
      // Remove now-empty parent folders (never the chosen root), like the Mac app
      for (let i = segs.length; i > 0; i--) {
        try {
          const dir = await dirAt(segs.slice(0, i), false);
          let empty = true;
          for await (const [name] of dir.entries()) {
            if (name === ".DS_Store") continue;
            empty = false;
            break;
          }
          if (!empty) return;
          const parent = await dirAt(segs.slice(0, i - 1), false);
          await parent.removeEntry(segs[i - 1], { recursive: true });
        } catch (_) {
          return;
        }
      }
    }
    return {
      kind: "folder",
      root,
      async get(path) {
        const fh = await fileHandleAt(path);
        if (!fh) return null;
        const file = await fh.getFile();
        return { blob: file, size: file.size, name: file.name, mtime: file.lastModified };
      },
      async exists(path) {
        return Boolean(await fileHandleAt(path));
      },
      async put(path, blob) {
        const segs = splitPath(path);
        const dir = await dirAt(segs.slice(0, -1), true);
        const fh = await dir.getFileHandle(segs[segs.length - 1], { create: true });
        const w = await fh.createWritable();
        try {
          await w.write(blob);
          await w.close();
        } catch (err) {
          try { await w.abort(); } catch (_) {}
          throw err;
        }
      },
      async del(path) {
        const segs = splitPath(path);
        if (!segs.length) return;
        try {
          const dir = await dirAt(segs.slice(0, -1), false);
          await dir.removeEntry(segs[segs.length - 1], { recursive: true });
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
        await pruneEmptyDirs(segs.slice(0, -1));
      },
      async move(oldPath, newPath) {
        const fh = await fileHandleAt(oldPath);
        if (!fh) return false;
        const segsNew = splitPath(newPath);
        const newDir = await dirAt(segsNew.slice(0, -1), true);
        let moved = false;
        if (typeof fh.move === "function") {
          try { await fh.move(newDir, segsNew[segsNew.length - 1]); moved = true; } catch (_) {}
        }
        if (!moved) {
          const file = await fh.getFile();
          await this.put(newPath, file);
          const segsOld = splitPath(oldPath);
          const oldDir = await dirAt(segsOld.slice(0, -1), false);
          await oldDir.removeEntry(segsOld[segsOld.length - 1]);
        }
        await pruneEmptyDirs(splitPath(oldPath).slice(0, -1));
        return true;
      },
      async listUnder(prefix) {
        const segs = splitPath(prefix);
        const out = [];
        if (!segs.length) {
          await walk(root, "", out, 50000);
          return out;
        }
        if (await fileHandleAt(prefix)) return [segs.join("/")];
        try {
          const dir = await dirAt(segs, false);
          await walk(dir, segs.join("/"), out, 50000);
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
        return out;
      }
    };
  }

  class FolderPermissionError extends Error {
    constructor(folderName) {
      super(`Your attachments folder “${folderName || "folder"}” needs permission again. Click “Reconnect Folder” (in the Attachments viewer or Settings) and choose Allow.`);
      this.name = "FolderPermissionError";
      this.code = "NEEDS_FOLDER_PERMISSION";
    }
  }

  const storageCfg = { loaded: false, mode: "browser", handle: null, folderName: "", backend: null };

  // Windows app: attachments are always real files. Unless the user picked a folder, they live in
  // "Library Sources" in the app's data folder (as on the Mac); files kept in browser storage by
  // earlier versions are moved there once.
  const desktopFiles = () => window.__cjwDesktopFiles || null;
  let storageCfgLoading = null;

  async function loadStorageCfg() {
    if (storageCfg.loaded) return storageCfg;
    if (!storageCfgLoading) {
      storageCfgLoading = (async () => {
        try {
          const mode = await metaGet("storageMode");
          const handle = await metaGet("rootHandle");
          if (mode === "folder" && handle && typeof handle.queryPermission === "function") {
            storageCfg.mode = "folder";
            storageCfg.handle = handle;
            storageCfg.folderName = handle.name || "";
          }
        } catch (_) {}
        if (storageCfg.mode !== "folder" && desktopFiles()) {
          try {
            await adoptDefaultFolder();
          } catch (err) {
            console.error("Could not set up the attachments folder:", err);
          }
        }
        storageCfg.loaded = true;
      })().finally(() => { storageCfgLoading = null; });
    }
    await storageCfgLoading;
    return storageCfg;
  }

  async function adoptDefaultFolder() {
    const handle = await desktopFiles().defaultAttachmentsFolder();
    const target = makeFolderBackend(handle);
    const keys = await idbBackend.listUnder("").catch(() => []);
    if (keys.length) {
      const report = await copyFiles(keys, idbBackend, target, "Moving attachments into the Library Sources folder");
      if (report.failed.length) {
        console.error("Some attachments could not be moved; they stay in browser storage for now:", report.failed);
        return; // try again next time; nothing was removed
      }
      for (const k of keys) await idbBackend.del(k).catch(() => {});
    }
    await metaSet("rootHandle", handle);
    await metaSet("storageMode", "folder");
    storageCfg.mode = "folder";
    storageCfg.handle = handle;
    storageCfg.folderName = handle.name || "";
    storageCfg.backend = target;
  }

  async function isDefaultFolder(handle) {
    if (!desktopFiles() || !handle) return false;
    try { return await (await desktopFiles().defaultAttachmentsFolder()).isSameEntry(handle); } catch (_) { return false; }
  }

  async function folderPermission(handle, interactive) {
    if (!handle) return "denied";
    try {
      let p = await handle.queryPermission({ mode: "readwrite" });
      if (p !== "granted" && interactive) p = await handle.requestPermission({ mode: "readwrite" });
      return p;
    } catch (_) {
      return "denied";
    }
  }

  const vaultActive = () => Boolean(window.CJWVault && window.CJWVault.isActive());
  let vaultBackend = null;

  // Active backend; throws FolderPermissionError when the folder needs re-authorization
  async function activeStore() {
    if (vaultActive()) {
      const root = window.CJWVault.rootHandle();
      if (!window.CJWVault.isReady()) throw new FolderPermissionError(root ? root.name : "vault");
      if (!vaultBackend || vaultBackend.root !== root) vaultBackend = makeFolderBackend(root);
      return vaultBackend;
    }
    await loadStorageCfg();
    if (storageCfg.mode !== "folder") return idbBackend;
    if (storageCfg.backend) return storageCfg.backend;
    const perm = await folderPermission(storageCfg.handle, false);
    if (perm !== "granted") throw new FolderPermissionError(storageCfg.folderName);
    storageCfg.backend = makeFolderBackend(storageCfg.handle);
    return storageCfg.backend;
  }

  const isPermissionError = (err) => Boolean(err && err.code === "NEEDS_FOLDER_PERMISSION");

  // --------------------------------------------------------------------------
  // 2. PATH RULES (mirror SourceLibraryManager.swift)
  // --------------------------------------------------------------------------
  function sanitizePathComponent(raw, fallback) {
    let cleaned = String(raw || "").trim();
    if (!cleaned) return fallback;
    cleaned = cleaned.replace(/\//g, "・").replace(/:/g, " - ").replace(/\\/g, "＼").replace(/\0/g, "");
    while (cleaned.startsWith(".")) cleaned = cleaned.slice(1);
    cleaned = cleaned.trim();
    const chars = Array.from(cleaned);
    if (chars.length > 120) cleaned = chars.slice(0, 120).join("").trim();
    return cleaned || fallback;
  }

  function docFolderRelativePath(docFolder, docTitle) {
    const segs = String(docFolder || "").split("/").map(s => sanitizePathComponent(s, "")).filter(Boolean);
    segs.push(sanitizePathComponent(docTitle, "Untitled Text"));
    return segs.join("/");
  }

  function splitExt(name) {
    const m = /^(.*?)(?:\.([^./]+))?$/.exec(String(name || ""));
    return { stem: (m && m[1]) || String(name || ""), ext: (m && m[2]) || "" };
  }

  function pathExists(keysSet, path) {
    if (keysSet.has(path)) return true;
    const prefix = path + "/";
    for (const k of keysSet) if (k.startsWith(prefix)) return true;
    return false;
  }

  function uniqueDestination(keysSet, dir, baseName, ext) {
    const safeBase = sanitizePathComponent(baseName, "Source");
    const cleanExt = String(ext || "").replace(/^\.+/, "");
    for (let attempt = 1; attempt < 10000; attempt++) {
      const suffix = attempt === 1 ? "" : ` (${attempt})`;
      const fileName = cleanExt ? `${safeBase}${suffix}.${cleanExt}` : `${safeBase}${suffix}`;
      const candidate = dir ? `${dir}/${fileName}` : fileName;
      if (!pathExists(keysSet, candidate)) return candidate;
    }
    return `${dir}/${safeBase}_${Date.now().toString(36)}${cleanExt ? "." + cleanExt : ""}`;
  }

  function newWitnessId() {
    return `wit_${Date.now()}_${100 + Math.floor(Math.random() * 900)}`;
  }

  function witnessPageKey(relPath, kind, page, files) {
    if (kind === "images") {
      const f = Array.isArray(files) ? files[Math.max(0, (parseInt(page, 10) || 1) - 1)] : "";
      return f ? `${relPath}/${f}` : "";
    }
    return relPath;
  }

  const isPdfFile = (f) => /\.pdf$/i.test(f.name || "") || f.type === "application/pdf";
  const isImageFile = (f) => IMAGE_EXT_RE.test(f.name || "") || /^image\//.test(f.type || "");

  // --------------------------------------------------------------------------
  // 3. FILE PICKERS
  // --------------------------------------------------------------------------
  function pickFiles(accept, multiple) {
    return new Promise((resolve) => {
      const inp = document.createElement("input");
      inp.type = "file";
      inp.accept = accept || "";
      inp.multiple = Boolean(multiple);
      inp.style.display = "none";
      document.body.appendChild(inp);
      let settled = false;
      const finish = (files) => {
        if (settled) return;
        settled = true;
        inp.remove();
        resolve(files);
      };
      inp.addEventListener("change", () => finish(Array.from(inp.files || [])));
      inp.addEventListener("cancel", () => finish([]));
      window.addEventListener("focus", () => {
        setTimeout(() => { if (!settled && (!inp.files || !inp.files.length)) finish([]); }, 800);
      }, { once: true });
      inp.click();
    });
  }

  // --------------------------------------------------------------------------
  // 4. PDF.JS DOCUMENTS & PAGE RENDERING
  // --------------------------------------------------------------------------
  const pdfDocCache = new Map(); // storage path -> Promise<PDFDocumentProxy>

  async function openPdfFromBlob(blob) {
    const h = bridgeHelpers();
    if (typeof h.ensurePdfJsLoaded !== "function") throw new Error("PDF support is not available.");
    const pdfjsLib = await h.ensurePdfJsLoaded();
    const data = new Uint8Array(await blob.arrayBuffer());
    const params = Object.assign({ data }, h.pdfJsParams || {});
    try {
      return await pdfjsLib.getDocument(Object.assign({}, params, { disableWorker: !(h.hasPdfWorker && h.hasPdfWorker()) })).promise;
    } catch (_) {
      return await pdfjsLib.getDocument(Object.assign({}, params, { data: new Uint8Array(await blob.arrayBuffer()), disableWorker: true })).promise;
    }
  }

  async function getPdfDoc(path) {
    if (pdfDocCache.has(path)) {
      const p = pdfDocCache.get(path);
      pdfDocCache.delete(path);
      pdfDocCache.set(path, p);
      return p;
    }
    const rec = await fileGet(path);
    if (!rec || !rec.blob) return null;
    const p = openPdfFromBlob(rec.blob);
    pdfDocCache.set(path, p);
    p.catch(() => pdfDocCache.delete(path));
    while (pdfDocCache.size > 3) {
      const oldestKey = pdfDocCache.keys().next().value;
      const old = pdfDocCache.get(oldestKey);
      pdfDocCache.delete(oldestKey);
      old.then(d => d && d.destroy && d.destroy()).catch(() => {});
    }
    return p;
  }

  async function countPdfPages(blob) {
    const doc = await openPdfFromBlob(blob);
    const n = doc.numPages || 1;
    try { await doc.destroy(); } catch (_) {}
    return n;
  }

  // Mirrors renderPDFPageToJPEG / renderPDFPageToCGImage scale rules (PDF points × scale, capped).
  async function renderPdfPageToCanvas(pdfDoc, pageNum, baseScale, maxPx) {
    const n = Math.max(1, Math.min(pdfDoc.numPages, parseInt(pageNum, 10) || 1));
    const page = await pdfDoc.getPage(n);
    const vp1 = page.getViewport({ scale: 1 });
    const naturalMax = Math.max(vp1.width, vp1.height) * baseScale;
    const scale = naturalMax > maxPx ? (maxPx / Math.max(vp1.width, vp1.height)) : baseScale;
    const vp = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(vp.width));
    canvas.height = Math.max(1, Math.round(vp.height));
    const ctx = canvas.getContext("2d", { alpha: false });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return canvas;
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(b => (b ? resolve(b) : reject(new Error("Could not encode image"))), type, quality);
    });
  }

  // Rendered page URL cache (LRU): key = `${storagePath}|${page}|${maxPx}`
  const pageUrlCache = new Map();
  const PAGE_URL_CACHE_MAX = 48;

  function cacheKeyFor(relPath, kind, page, files, maxPx) {
    const key = witnessPageKey(relPath, kind, page, files);
    if (!key) return "";
    return kind === "images" ? `${key}|img` : `${key}|${parseInt(page, 10) || 1}|${maxPx}`;
  }

  function rememberUrl(cacheKey, url) {
    pageUrlCache.set(cacheKey, url);
    while (pageUrlCache.size > PAGE_URL_CACHE_MAX) {
      const oldest = pageUrlCache.keys().next().value;
      const oldUrl = pageUrlCache.get(oldest);
      pageUrlCache.delete(oldest);
      setTimeout(() => { try { URL.revokeObjectURL(oldUrl); } catch (_) {} }, 30000);
    }
  }

  function invalidateRenderCacheFor(path) {
    for (const [k, url] of Array.from(pageUrlCache.entries())) {
      if (k.startsWith(path + "|") || k.startsWith(path + "/")) {
        pageUrlCache.delete(k);
        setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 30000);
      }
    }
    for (const k of Array.from(pdfDocCache.keys())) {
      if (k === path || k.startsWith(path + "/")) {
        const p = pdfDocCache.get(k);
        pdfDocCache.delete(k);
        p.then(d => d && d.destroy && d.destroy()).catch(() => {});
      }
    }
    for (const k of Array.from(sourceBitmapCache.keys())) {
      if (k.startsWith(path + "|") || k.startsWith(path + "/")) sourceBitmapCache.delete(k);
    }
  }

  const inflight = new Map();

  async function renderPage(body) {
    const relPath = String(body.relPath || "");
    const kind = body.kind === "images" ? "images" : "pdf";
    const page = Math.max(1, parseInt(body.page, 10) || 1);
    const maxPx = Math.max(600, Math.min(4200, parseInt(body.maxPx, 10) || 2400));
    const key = witnessPageKey(relPath, kind, page, body.files);
    if (!key) return { missing: true };
    const ck = cacheKeyFor(relPath, kind, page, body.files, maxPx);
    if (pageUrlCache.has(ck)) return { url: pageUrlCache.get(ck) };
    if (inflight.has(ck)) return inflight.get(ck);

    const job = (async () => {
      if (kind === "images") {
        const rec = await fileGet(key);
        if (!rec || !rec.blob) return { missing: true };
        if (/\.(tiff?|heic|heif)$/i.test(key)) {
          try {
            const bmp = await createImageBitmap(rec.blob);
            if (bmp.close) bmp.close();
          } catch (_) {
            throw new Error("this browser cannot display " + key.split(".").pop().toUpperCase() + " images. Convert the scans to JPEG or PNG (Safari can open TIFF/HEIC).");
          }
        }
        const url = URL.createObjectURL(rec.blob);
        rememberUrl(ck, url);
        return { url };
      }
      const docP = await getPdfDoc(key);
      if (!docP) return { missing: true };
      const pdfDoc = await docP;
      const canvas = await renderPdfPageToCanvas(pdfDoc, page, 2.6, maxPx);
      const blob = await canvasToBlob(canvas, "image/jpeg", 0.9);
      canvas.width = 0; canvas.height = 0;
      const url = URL.createObjectURL(blob);
      rememberUrl(ck, url);
      return { url };
    })();
    inflight.set(ck, job);
    try {
      return await job;
    } catch (err) {
      if (isPermissionError(err)) return { needsPermission: true, message: err.message };
      throw err;
    } finally {
      inflight.delete(ck);
    }
  }

  function peekPageUrl(witness, page, maxPx) {
    if (!witness) return "";
    const ck = cacheKeyFor(witness.relPath, witness.kind, page, witness.files, maxPx);
    return (ck && pageUrlCache.get(ck)) || "";
  }

  // --------------------------------------------------------------------------
  // 5. ATTACH / RELINK / RELOCATE / DELETE
  // --------------------------------------------------------------------------
  async function importPdf(file, docDir, keysSet, preferredTitle) {
    const pageCount = await countPdfPages(file);
    const rawStem = (preferredTitle && String(preferredTitle).trim()) || splitExt(file.name || "Edition.pdf").stem;
    const exact = `${docDir}/${sanitizePathComponent(rawStem, "Edition")}.pdf`;
    let finalPath = "";
    if (keysSet.has(exact)) {
      const existing = await fileGet(exact);
      if (existing && existing.size === file.size) finalPath = exact;
    }
    if (!finalPath) {
      finalPath = uniqueDestination(keysSet, docDir, rawStem, "pdf");
      await putFileBlob(finalPath, file, finalPath.split("/").pop());
      keysSet.add(finalPath);
    }
    const display = (preferredTitle && String(preferredTitle).trim()) || splitExt(finalPath.split("/").pop()).stem;
    return {
      id: newWitnessId(),
      title: display,
      kind: "pdf",
      relPath: finalPath,
      pageCount: Math.max(1, pageCount),
      readingDirection: "rtl",
      folioMode: "page",
      folioStart: 1,
      pageOffset: 0,
      files: []
    };
  }

  async function importImages(files, docDir, keysSet, preferredTitle) {
    const sorted = files.slice().sort((a, b) => natCmp(a.name || "", b.name || ""));
    if (!sorted.length) throw new Error("No supported manuscript image files (.jpg, .png, .webp, .gif, .bmp, .tif, .heic) were found.");
    const firstStem = splitExt(sorted[0].name || "folio").stem;
    const defaultSetName = sorted.length === 1 ? firstStem : `${firstStem} Scans`;
    const witnessTitle = (preferredTitle && String(preferredTitle).trim()) || defaultSetName;
    const setDir = uniqueDestination(keysSet, docDir, witnessTitle, "");
    const padWidth = Math.max(3, String(sorted.length).length);
    const names = [];
    for (let i = 0; i < sorted.length; i++) {
      const f = sorted[i];
      const { stem, ext: rawExt } = splitExt(f.name || "folio.jpg");
      const origName = sanitizePathComponent(stem, "folio");
      const ext = (rawExt || "jpg").toLowerCase();
      const hasLeadingDigits = /^\d/.test(origName);
      let destName = hasLeadingDigits ? `${origName}.${ext}` : `${String(i + 1).padStart(padWidth, "0")}_${origName}.${ext}`;
      if (names.includes(destName)) destName = `${String(i + 1).padStart(padWidth, "0")}_${origName} (${i + 1}).${ext}`;
      await putFileBlob(`${setDir}/${destName}`, f, destName);
      keysSet.add(`${setDir}/${destName}`);
      names.push(destName);
    }
    return {
      id: newWitnessId(),
      title: witnessTitle,
      kind: "images",
      relPath: setDir,
      pageCount: names.length,
      readingDirection: "rtl",
      folioMode: "recto_verso",
      folioStart: 1,
      pageOffset: 0,
      files: names
    };
  }

  // Folder that holds a text's attachments: the text's own folder in a vault, else <Folder>/<Text Title>
  async function docDirFromBody(body) {
    if (vaultActive() && body.docId) return window.CJWVault.textDirForDoc(body.docId);
    return docFolderRelativePath(body.docFolder, body.docTitle);
  }

  async function attachFiles(body) {
    let files = Array.isArray(body.droppedFiles) && body.droppedFiles.length ? body.droppedFiles : null;
    if (!files) files = await pickFiles(".pdf,application/pdf,image/*,.tif,.tiff,.heic,.heif", true);
    if (!files || !files.length) return { attached: false, witnesses: [] };
    const pdfs = files.filter(isPdfFile);
    const imgs = files.filter(f => !isPdfFile(f) && isImageFile(f));
    if (!pdfs.length && !imgs.length) throw new Error("Choose PDF or image files (PDF, PNG, JPEG, WebP, GIF, BMP, TIFF, HEIC).");
    requestPersistentStorage();
    const docDir = await docDirFromBody(body);
    const keysSet = new Set(await fileListUnder(docDir));
    const preferred = body.witnessTitle;
    const out = [];
    for (const f of pdfs) out.push(await importPdf(f, docDir, keysSet, pdfs.length === 1 ? preferred : null));
    if (imgs.length) out.push(await importImages(imgs, docDir, keysSet, pdfs.length ? null : preferred));
    return { attached: out.length > 0, witnesses: out };
  }

  async function attachPdf(body) {
    let file = null;
    if (body.sourcePath) {
      const reg = bridgeHelpers().getRegisteredPdfBlob ? bridgeHelpers().getRegisteredPdfBlob(body.sourcePath) : null;
      if (reg && reg.blob) file = new File([reg.blob], reg.filename || body.filename || "Edition.pdf", { type: "application/pdf" });
      if (!file) return { attached: false };
    } else {
      const picked = await pickFiles(".pdf,application/pdf", false);
      file = picked[0] || null;
      if (!file) return { attached: false };
    }
    requestPersistentStorage();
    const docDir = await docDirFromBody(body);
    const keysSet = new Set(await fileListUnder(docDir));
    const wit = await importPdf(file, docDir, keysSet, body.witnessTitle || null);
    return Object.assign({ attached: true }, wit);
  }

  async function attachImages(body) {
    const picked = await pickFiles("image/*,.tif,.tiff,.heic,.heif", true);
    const imgs = picked.filter(isImageFile);
    if (!imgs.length) return { attached: false };
    requestPersistentStorage();
    const docDir = await docDirFromBody(body);
    const keysSet = new Set(await fileListUnder(docDir));
    const wit = await importImages(imgs, docDir, keysSet, body.witnessTitle || null);
    return Object.assign({ attached: true }, wit);
  }

  async function checkWitnesses(body) {
    const missingIds = [];
    try {
      for (const w of (Array.isArray(body.witnesses) ? body.witnesses : [])) {
        if (!w || !w.relPath) continue;
        if (w.kind === "images") {
          const files = Array.isArray(w.files) ? w.files : [];
          const present = new Set(await fileListUnder(w.relPath));
          if (!files.length || files.some(f => !present.has(`${w.relPath}/${f}`))) missingIds.push(w.id);
        } else if (!(await fileExists(w.relPath))) {
          missingIds.push(w.id);
        }
      }
    } catch (err) {
      if (isPermissionError(err)) return { missingIds: [], needsPermission: true };
      throw err;
    }
    return { missingIds };
  }

  async function relinkWitness(body) {
    const w = body.witness || {};
    if (!w.relPath) throw new Error("Attachment has no storage path.");
    requestPersistentStorage();
    if (w.kind !== "images") {
      const picked = await pickFiles(".pdf,application/pdf", false);
      const f = picked[0];
      if (!f) return { relinked: false };
      const pageCount = await countPdfPages(f);
      await putFileBlob(w.relPath, f, w.relPath.split("/").pop());
      invalidateRenderCacheFor(w.relPath);
      const expected = Number(w.pageCount) || 0;
      return {
        relinked: true,
        pageCount,
        message: expected && expected !== pageCount ? `Note: this PDF has ${pageCount} pages, but the attachment expected ${expected}. Page links may point to different pages.` : ""
      };
    }
    const picked = (await pickFiles("image/*,.tif,.tiff,.heic,.heif", true)).filter(isImageFile);
    if (!picked.length) return { relinked: false };
    const expectedFiles = Array.isArray(w.files) ? w.files : [];
    const byName = new Map(picked.map(f => [f.name, f]));
    const stripPrefix = (n) => n.replace(/^\d{3,}_/, "");
    let mapping = null;
    if (expectedFiles.length && expectedFiles.every(n => byName.has(n))) {
      mapping = expectedFiles.map(n => [n, byName.get(n)]);
    } else if (expectedFiles.length) {
      const byStripped = new Map(picked.map(f => [stripPrefix(f.name), f]));
      if (expectedFiles.every(n => byStripped.has(stripPrefix(n)))) {
        mapping = expectedFiles.map(n => [n, byStripped.get(stripPrefix(n))]);
      } else if (picked.length === expectedFiles.length) {
        const sorted = picked.slice().sort((a, b) => natCmp(a.name, b.name));
        mapping = expectedFiles.map((n, i) => [n, sorted[i]]);
      }
    }
    let files = expectedFiles;
    let message = "";
    if (!mapping) {
      const sorted = picked.slice().sort((a, b) => natCmp(a.name, b.name));
      files = sorted.map(f => sanitizePathComponent(f.name, "folio"));
      mapping = files.map((n, i) => [n, sorted[i]]);
      message = `Linked ${files.length} image(s) in filename order (expected ${expectedFiles.length}). Check that page links still match.`;
    }
    for (const [name, f] of mapping) {
      await putFileBlob(`${w.relPath}/${name}`, f, name);
    }
    invalidateRenderCacheFor(w.relPath);
    return { relinked: true, files, pageCount: files.length, message };
  }

  function parentDir(path) {
    const i = path.lastIndexOf("/");
    return i >= 0 ? path.slice(0, i) : "";
  }

  // Re-keys stored files when a text is renamed or moved (Mac: relocateWitnessesForDoc)
  async function relocateDoc(body) {
    const witnesses = Array.isArray(body.witnesses) ? body.witnesses : [];
    if (vaultActive()) {
      // The vault moves the whole text folder (attachments included) and repoints witnesses
      await window.CJWVault.flushNow();
      const live = (typeof state !== "undefined" && state && state.corpus || []).find(d => d.id === body.docId); // eslint-disable-line no-undef
      return { witnesses: live && Array.isArray(live.witnesses) ? live.witnesses : witnesses };
    }
    if (!witnesses.length) return { witnesses };
    const targetDir = docFolderRelativePath(body.docFolder, body.docTitle);
    const keysSet = new Set(await fileListUnder(targetDir));
    for (const w of witnesses) {
      if (w && w.relPath) (await fileListUnder(String(w.relPath))).forEach(k => keysSet.add(k));
    }
    const updated = [];
    for (const wIn of witnesses) {
      const w = Object.assign({}, wIn);
      const oldRel = String(w.relPath || "");
      if (!oldRel || parentDir(oldRel) === targetDir) { updated.push(w); continue; }
      if (w.kind === "images") {
        const files = Array.isArray(w.files) ? w.files : [];
        if (!files.length || !files.every(f => keysSet.has(`${oldRel}/${f}`))) { updated.push(w); continue; }
        const base = oldRel.split("/").pop();
        const newDir = uniqueDestination(keysSet, targetDir, base, "");
        for (const f of files) {
          await fileMove(`${oldRel}/${f}`, `${newDir}/${f}`);
          keysSet.delete(`${oldRel}/${f}`);
          keysSet.add(`${newDir}/${f}`);
        }
        w.relPath = newDir;
      } else {
        if (!keysSet.has(oldRel)) { updated.push(w); continue; }
        const { stem, ext } = splitExt(oldRel.split("/").pop());
        const dest = uniqueDestination(keysSet, targetDir, stem, ext);
        await fileMove(oldRel, dest);
        keysSet.delete(oldRel);
        keysSet.add(dest);
        w.relPath = dest;
      }
      updated.push(w);
    }
    return { witnesses: updated };
  }

  async function deleteWitnessFile(body) {
    const relPath = String(body.relPath || "");
    if (!relPath) return { ok: false };
    const doomed = await fileListUnder(relPath);
    for (const k of doomed) await fileDelete(k);
    invalidateRenderCacheFor(relPath);
    return { ok: true, deleted: doomed.length };
  }

  // --------------------------------------------------------------------------
  // 6. ZIP BACKUP / RESTORE ("Show in Finder" in the Mac app = download here)
  // --------------------------------------------------------------------------
  function todayStamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function safeDownloadName(s) {
    return String(s || "Attachments").replace(/[\\/:*?"<>|#&']+/g, " ").replace(/\s+/g, " ").trim().slice(0, 90) || "Attachments";
  }

  async function zipPaths(paths, rootPrefix) {
    if (typeof window.buildZipUint8Array !== "function") {
      throw new Error("Zip support is unavailable.");
    }
    const zipFn = window.buildZipUint8Array;
    const entries = [];
    for (const p of paths.sort(natCmp)) {
      const rec = await fileGet(p);
      if (!rec || !rec.blob) continue;
      entries.push({ name: (rootPrefix ? rootPrefix + "/" : "") + p, data: new Uint8Array(await rec.blob.arrayBuffer()) });
    }
    return new Blob([zipFn(entries)], { type: "application/zip" });
  }

  // Windows app: show the files in Explorer, as the Mac shows them in Finder
  async function revealInExplorer(body) {
    const df = desktopFiles();
    const store = await activeStore();
    const root = store.root;
    if (!df || !root || !df.isNative(root)) return null;
    const relPath = String(body.relPath || "");
    if (relPath) {
      const segs = relPath.split("/").filter(Boolean);
      const locate = async (parts) => {
        let h = root;
        for (let i = 0; i < parts.length; i++) {
          const last = i === parts.length - 1;
          try {
            h = await h.getDirectoryHandle(parts[i]);
          } catch (err) {
            if (!last) return null;
            try { h = await h.getFileHandle(parts[i]); } catch (_) { return null; }
          }
        }
        return h;
      };
      const found = await locate(segs);
      if (found) {
        // A page of an image set: select that image
        const page = Number(body.page);
        const files = Array.isArray(body.files) ? body.files : [];
        if (found.kind === "directory" && page >= 1 && page <= files.length) {
          try {
            await df.reveal(await found.getFileHandle(String(files[page - 1])));
            return { ok: true };
          } catch (_) {}
        }
        await df.reveal(found);
        return { ok: true };
      }
    }
    if (body.docTitle || body.docFolder || body.docId) {
      const dir = (vaultActive() && body.docId && window.CJWVault.peekDocDir(body.docId)) || docFolderRelativePath(body.docFolder, body.docTitle);
      await df.openFolder(root, dir);
      return { ok: true };
    }
    await df.openFolder(root, "");
    return { ok: true };
  }

  async function revealOrDownload(body) {
    const shown = await revealInExplorer(body);
    if (shown) return shown;
    const dl = bridgeHelpers().triggerBlobDownload;
    const relPath = String(body.relPath || "");
    if (relPath) {
      const keys = await fileListUnder(relPath);
      if (keys.includes(relPath)) {
        const rec = await fileGet(relPath);
        dl(rec.blob, relPath.split("/").pop());
        return { ok: true };
      }
      const inside = keys.filter(k => k.startsWith(relPath + "/"));
      if (inside.length) {
        dl(await zipPaths(inside, ""), `${safeDownloadName(relPath.split("/").pop())}.zip`);
        return { ok: true };
      }
    }
    if (body.docTitle || body.docFolder) {
      const dir = (vaultActive() && body.docId && window.CJWVault.peekDocDir(body.docId)) || docFolderRelativePath(body.docFolder, body.docTitle);
      const inside = await fileListUnder(dir);
      if (!inside.length) {
        alert(`No attachment files for this text are in ${storageCfg.mode === "folder" ? "your attachments folder" : "this browser"} yet.`);
        return { ok: false };
      }
      dl(await zipPaths(inside, ""), `Attachments - ${safeDownloadName(dir.split("/").pop())}.zip`);
      return { ok: true };
    }
    // Whole library: every stored file (browser) or every file the library references (folder)
    const keys = (storageCfg.mode === "folder" || vaultActive()) ? await referencedKeysPresent() : await fileKeys();
    if (!keys.length) {
      alert(`No attachment files are in ${storageCfg.mode === "folder" ? "your attachments folder" : "this browser"} yet.`);
      return { ok: false };
    }
    dl(await zipPaths(keys, ""), `Classical Japanese Workbench Attachments ${todayStamp()}.zip`);
    return { ok: true };
  }

  // Minimal ZIP reader (stored + deflate via DecompressionStream)
  async function readZipEntries(blob) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("Not a valid .zip file.");
    let count = dv.getUint16(eocd + 10, true);
    let cdOffset = dv.getUint32(eocd + 16, true);
    if (cdOffset === 0xffffffff || count === 0xffff) throw new Error("ZIP64 archives are not supported — please zip fewer/smaller files.");
    const utf8 = new TextDecoder("utf-8");
    const out = [];
    let p = cdOffset;
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true);
      const compSize = dv.getUint32(p + 20, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const localOff = dv.getUint32(p + 42, true);
      const name = utf8.decode(buf.subarray(p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith("/")) continue;
      const lNameLen = dv.getUint16(localOff + 26, true);
      const lExtraLen = dv.getUint16(localOff + 28, true);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      out.push({ name, method, data: buf.subarray(dataStart, dataStart + compSize) });
    }
    return out;
  }

  async function inflateEntry(entry) {
    if (entry.method === 0) return new Blob([entry.data]);
    if (entry.method === 8) {
      if (typeof DecompressionStream === "undefined") throw new Error("This browser cannot unpack compressed .zip files. Update the browser or use an uncompressed zip.");
      const stream = new Blob([entry.data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return await new Response(stream).blob();
    }
    throw new Error(`Unsupported zip compression method ${entry.method} in ${entry.name}`);
  }

  async function referencedKeysPresent() {
    const out = [];
    for (const k of expectedWitnessKeys()) {
      if (await fileExists(k)) out.push(k);
    }
    return out;
  }

  function expectedWitnessKeys() {
    const keys = new Set();
    const corpus = (window.state && Array.isArray(window.state.corpus)) ? window.state.corpus
      : (typeof state !== "undefined" && state && Array.isArray(state.corpus) ? state.corpus : []); // eslint-disable-line no-undef
    corpus.forEach(d => (d.witnesses || []).forEach(w => {
      if (!w || !w.relPath) return;
      if (w.kind === "images") (w.files || []).forEach(f => keys.add(`${w.relPath}/${f}`));
      else keys.add(w.relPath);
    }));
    return keys;
  }

  async function importZip() {
    const picked = await pickFiles(".zip,application/zip", false);
    const zipFile = picked[0];
    if (!zipFile) return { imported: 0 };
    requestPersistentStorage();
    const entries = (await readZipEntries(zipFile)).filter(e => {
      const parts = e.name.split("/");
      const base = parts[parts.length - 1];
      return !parts.includes("__MACOSX") && base !== ".DS_Store" && !base.startsWith("._") && (/\.pdf$/i.test(base) || IMAGE_EXT_RE.test(base));
    });
    if (!entries.length) throw new Error("The .zip contains no PDF or image files.");
    // Choose how many leading folders to strip (e.g. a zipped "Library Sources/" folder) to best match known attachments
    const expected = expectedWitnessKeys();
    let bestStrip = 0, bestHits = -1;
    for (let strip = 0; strip <= 2; strip++) {
      let hits = 0;
      entries.forEach(e => {
        const parts = e.name.split("/");
        if (parts.length > strip + 1 && expected.has(parts.slice(strip).join("/"))) hits++;
      });
      if (hits > bestHits) { bestHits = hits; bestStrip = strip; }
    }
    if (bestHits === 0) {
      const tops = new Set(entries.map(e => e.name.split("/")[0]));
      if (tops.size === 1 && /^(library sources|classical japanese workbench sources|attachments)/i.test([...tops][0])) bestStrip = 1;
    }
    let imported = 0;
    for (const e of entries) {
      const parts = e.name.split("/");
      const path = parts.slice(Math.min(bestStrip, parts.length - 1)).join("/");
      const blob = await inflateEntry(e);
      await putFileBlob(path, new Blob([blob], { type: mimeFor(path) }), parts[parts.length - 1]);
      invalidateRenderCacheFor(path);
      imported++;
    }
    return { imported, matched: bestHits };
  }

  async function libraryInfo() {
    await loadStorageCfg();
    const fmt = bridgeHelpers().formatBytes || ((n) => `${Math.round(n / 1048576)} MB`);
    const supported = typeof window.showDirectoryPicker === "function";
    let browserStats = { count: 0, bytes: 0 };
    try { browserStats = await idbBackend.stats(); } catch (_) {}
    let usageText = "", quotaText = "", persisted = null;
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        if (est && Number.isFinite(est.usage)) usageText = fmt(est.usage);
        if (est && Number.isFinite(est.quota)) quotaText = est.quota > 1073741824 ? `${(est.quota / 1073741824).toFixed(1)} GB` : fmt(est.quota);
      }
      if (navigator.storage && navigator.storage.persisted) persisted = await navigator.storage.persisted();
    } catch (_) {}
    const base = {
      defaultRootPath: "",
      isBrowser: !desktopFiles(),
      isDesktop: Boolean(desktopFiles()),
      folderSupported: supported,
      browserFileCount: browserStats.count,
      browserBytesText: fmt(browserStats.bytes),
      usageText,
      quotaText,
      persisted
    };
    if (vaultActive()) {
      const vs = window.CJWVault.status();
      return Object.assign(base, {
        storageMode: "vault",
        folderName: vs.name,
        permission: vs.granted ? "granted" : "prompt",
        rootPath: `Vault “${vs.name}”`,
        isCustomRoot: true,
        fileCount: null
      });
    }
    if (storageCfg.mode === "folder") {
      const permission = await folderPermission(storageCfg.handle, false);
      return Object.assign(base, {
        storageMode: "folder",
        folderName: storageCfg.folderName,
        permission,
        rootPath: (desktopFiles() && desktopFiles().pathOf(storageCfg.handle)) || `Folder “${storageCfg.folderName}” on this computer`,
        isCustomRoot: !(await isDefaultFolder(storageCfg.handle)),
        fileCount: null
      });
    }
    return Object.assign(base, {
      storageMode: "browser",
      folderName: "",
      permission: "",
      rootPath: "This browser (IndexedDB)",
      isCustomRoot: false,
      fileCount: browserStats.count
    });
  }

  // ---- Progress toast for copying files between storage locations
  function showStorageToast(text) {
    let el = document.getElementById("cjwStorageToast");
    if (!text) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = "cjwStorageToast";
      el.style.cssText = "position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:6000;background:#23251f;color:#fff;padding:9px 16px;border-radius:9px;font-size:12.5px;font-weight:600;box-shadow:0 8px 26px rgba(0,0,0,0.25);";
      document.body.appendChild(el);
    }
    el.textContent = text;
  }

  async function copyFiles(paths, fromStore, toStore, label) {
    let copied = 0, skipped = 0;
    const failed = [];
    for (let i = 0; i < paths.length; i++) {
      const p = paths[i];
      showStorageToast(`${label} ${i + 1} / ${paths.length}…`);
      try {
        const rec = await fromStore.get(p);
        if (!rec || !rec.blob) { skipped++; continue; }
        const existing = await toStore.get(p).catch(() => null);
        if (existing && existing.size === rec.size) { skipped++; continue; }
        await toStore.put(p, rec.blob, p.split("/").pop());
        copied++;
      } catch (err) {
        failed.push(`${p}: ${(err && err.message) || err}`);
      }
    }
    showStorageToast("");
    return { copied, skipped, failed };
  }

  function invalidateAllCaches() {
    for (const url of pageUrlCache.values()) setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 30000);
    pageUrlCache.clear();
    for (const p of pdfDocCache.values()) p.then(d => d && d.destroy && d.destroy()).catch(() => {});
    pdfDocCache.clear();
    sourceBitmapCache.clear();
  }

  // Choose (or change) the attachments folder; moves browser-stored files into it
  async function chooseRootFolder() {
    if (vaultActive()) throw new Error("Attachments are stored inside your vault, next to each text.");
    if (typeof window.showDirectoryPicker !== "function") {
      throw new Error("Saving attachments to a folder needs Chrome or Edge (File System Access). Other browsers keep them in browser storage.");
    }
    await loadStorageCfg();
    let handle;
    try {
      handle = await window.showDirectoryPicker({ id: "cjw-attachments", mode: "readwrite", startIn: "documents" });
    } catch (err) {
      if (err && err.name === "AbortError") return Object.assign(await libraryInfo(), { changed: false });
      throw err;
    }
    if (await folderPermission(handle, true) !== "granted") {
      throw new Error("Permission to edit that folder was not granted.");
    }
    if (storageCfg.handle && typeof storageCfg.handle.isSameEntry === "function" && storageCfg.mode === "folder") {
      try { if (await storageCfg.handle.isSameEntry(handle)) return Object.assign(await libraryInfo(), { changed: false }); } catch (_) {}
    }
    const target = makeFolderBackend(handle);
    let report = null;

    if (storageCfg.mode === "folder" && storageCfg.handle) {
      // Changing folders: copy the files the library references from the old folder (if still accessible)
      if (await folderPermission(storageCfg.handle, true) === "granted") {
        const oldStore = makeFolderBackend(storageCfg.handle);
        const refs = [];
        for (const k of expectedWitnessKeys()) if (await oldStore.exists(k).catch(() => false)) refs.push(k);
        if (refs.length && confirm(`Copy ${refs.length} attachment file(s) from “${storageCfg.folderName}” into “${handle.name}”?\n\nThe old folder is left untouched.`)) {
          report = await copyFiles(refs, oldStore, target, "Copying attachments");
        }
      }
    } else {
      const keys = await idbBackend.listUnder("");
      if (keys.length) {
        const stats = await idbBackend.stats();
        const fmt = bridgeHelpers().formatBytes || ((n) => `${n} B`);
        if (!confirm(`Move ${keys.length} attachment file(s) (${fmt(stats.bytes)}) from this browser's storage into “${handle.name}”?\n\nThey are copied first and removed from browser storage only after every copy succeeds.`)) {
          return Object.assign(await libraryInfo(), { changed: false });
        }
        report = await copyFiles(keys, idbBackend, target, "Moving attachments into folder");
        if (!report.failed.length) {
          for (const k of keys) await idbBackend.del(k).catch(() => {});
        }
      }
    }
    if (report && report.failed.length) {
      throw new Error(`Could not copy ${report.failed.length} file(s); your attachments were left where they were.\n\n${report.failed.slice(0, 6).join("\n")}`);
    }
    await metaSet("rootHandle", handle);
    await metaSet("storageMode", "folder");
    storageCfg.mode = "folder";
    storageCfg.handle = handle;
    storageCfg.folderName = handle.name || "";
    storageCfg.backend = target;
    invalidateAllCaches();
    return Object.assign(await libraryInfo(), { changed: true, copied: report ? report.copied : 0 });
  }

  // Switch back to browser storage (copies referenced files back; the folder is not touched)
  // Windows app: back to the "Library Sources" folder in the data folder
  async function resetToDefaultFolder() {
    if (vaultActive()) throw new Error("Attachments are stored inside your vault. Stop using the vault first (Settings → Library Vault).");
    await loadStorageCfg();
    const handle = await desktopFiles().defaultAttachmentsFolder();
    if (storageCfg.mode === "folder" && await isDefaultFolder(storageCfg.handle)) return Object.assign(await libraryInfo(), { changed: false });
    const target = makeFolderBackend(handle);
    let report = null;
    if (storageCfg.mode === "folder" && storageCfg.handle && await folderPermission(storageCfg.handle, false) === "granted") {
      const oldStore = makeFolderBackend(storageCfg.handle);
      const refs = [];
      for (const k of expectedWitnessKeys()) if (await oldStore.exists(k).catch(() => false)) refs.push(k);
      if (refs.length) {
        if (!confirm(`Copy ${refs.length} attachment file(s) from “${storageCfg.folderName}” into the app's own Library Sources folder?\n\nThe old folder is left untouched.`)) {
          return Object.assign(await libraryInfo(), { changed: false });
        }
        report = await copyFiles(refs, oldStore, target, "Copying attachments");
        if (report.failed.length) {
          throw new Error(`Could not copy ${report.failed.length} file(s); still using “${storageCfg.folderName}”.\n\n${report.failed.slice(0, 6).join("\n")}`);
        }
      }
    }
    await metaSet("rootHandle", handle);
    await metaSet("storageMode", "folder");
    storageCfg.mode = "folder";
    storageCfg.handle = handle;
    storageCfg.folderName = handle.name || "";
    storageCfg.backend = target;
    invalidateAllCaches();
    return Object.assign(await libraryInfo(), { changed: true, copied: report ? report.copied : 0 });
  }

  async function resetToBrowserStorage() {
    if (desktopFiles()) return resetToDefaultFolder();
    if (vaultActive()) throw new Error("Attachments are stored inside your vault. Stop using the vault first (Settings → Library Vault).");
    await loadStorageCfg();
    if (storageCfg.mode !== "folder") return Object.assign(await libraryInfo(), { changed: false });
    let report = null;
    if (await folderPermission(storageCfg.handle, true) === "granted") {
      const fromStore = makeFolderBackend(storageCfg.handle);
      const refs = [];
      for (const k of expectedWitnessKeys()) if (await fromStore.exists(k).catch(() => false)) refs.push(k);
      if (refs.length) {
        if (!confirm(`Copy ${refs.length} attachment file(s) from “${storageCfg.folderName}” into this browser's storage?\n\nThe folder and its files stay as they are.`)) {
          return Object.assign(await libraryInfo(), { changed: false });
        }
        requestPersistentStorage();
        report = await copyFiles(refs, fromStore, idbBackend, "Copying attachments into browser");
        if (report.failed.length) {
          throw new Error(`Could not copy ${report.failed.length} file(s); still using the folder.\n\n${report.failed.slice(0, 6).join("\n")}`);
        }
      }
    } else if (!confirm(`The folder “${storageCfg.folderName}” isn't accessible right now, so its files can't be copied. Switch to browser storage anyway? (Attachments will show “File needed” until you restore them.)`)) {
      return Object.assign(await libraryInfo(), { changed: false });
    }
    await metaSet("storageMode", "browser");
    storageCfg.mode = "browser";
    storageCfg.backend = null;
    invalidateAllCaches();
    return Object.assign(await libraryInfo(), { changed: true, copied: report ? report.copied : 0 });
  }

  async function reconnectFolder() {
    if (vaultActive()) {
      await window.CJWVault.reconnect();
      invalidateAllCaches();
      return libraryInfo();
    }
    await loadStorageCfg();
    if (storageCfg.mode !== "folder" || !storageCfg.handle) return libraryInfo();
    const perm = await folderPermission(storageCfg.handle, true);
    if (perm === "granted") {
      storageCfg.backend = makeFolderBackend(storageCfg.handle);
      invalidateAllCaches();
    }
    return libraryInfo();
  }

  // Folder mode: discover PDFs / image folders dropped into the text's folder in Finder (Mac: scanDocFinderFolder)
  async function scanDocFolder(body) {
    const witnesses = Array.isArray(body.witnesses) ? body.witnesses.map(w => Object.assign({}, w)) : [];
    await loadStorageCfg();
    if (storageCfg.mode !== "folder" && !vaultActive()) return { witnesses };
    let st;
    try { st = await activeStore(); } catch (err) {
      if (isPermissionError(err)) return { witnesses, needsPermission: true };
      throw err;
    }
    const known = new Set(witnesses.map(w => w.relPath));
    // Refresh image lists of existing image sets
    for (const w of witnesses) {
      if (w.kind !== "images" || !w.relPath) continue;
      const files = (await st.listUnder(w.relPath))
        .filter(p => p.split("/").length === w.relPath.split("/").length + 1 && IMAGE_EXT_RE.test(p))
        .map(p => p.split("/").pop())
        .sort(natCmp);
      if (files.length) { w.files = files; w.pageCount = files.length; }
    }
    const docDir = await docDirFromBody(body);
    const all = (await st.listUnder(docDir)).filter(p => !/\/text\.md$/i.test(p));
    const depth = docDir.split("/").length;
    const pdfs = [], imageDirs = new Map();
    all.forEach(p => {
      const parts = p.split("/");
      if (parts.length === depth + 1 && /\.pdf$/i.test(p)) pdfs.push(p);
      else if (parts.length === depth + 2 && IMAGE_EXT_RE.test(p)) {
        const dir = parts.slice(0, depth + 1).join("/");
        if (!imageDirs.has(dir)) imageDirs.set(dir, []);
        imageDirs.get(dir).push(parts[depth + 1]);
      }
    });
    for (const p of pdfs.sort(natCmp)) {
      if (known.has(p)) continue;
      let pageCount = 1;
      try { pageCount = await countPdfPages((await st.get(p)).blob); } catch (_) { continue; }
      witnesses.push({
        id: newWitnessId(), title: splitExt(p.split("/").pop()).stem, kind: "pdf", relPath: p, pageCount,
        readingDirection: "rtl", folioMode: "page", folioStart: 1, pageOffset: 0, files: []
      });
      known.add(p);
    }
    for (const dir of Array.from(imageDirs.keys()).sort(natCmp)) {
      if (known.has(dir)) continue;
      const files = imageDirs.get(dir).sort(natCmp);
      witnesses.push({
        id: newWitnessId(), title: dir.split("/").pop(), kind: "images", relPath: dir, pageCount: files.length,
        readingDirection: "rtl", folioMode: "recto_verso", folioStart: 1, pageOffset: 0, files
      });
      known.add(dir);
    }
    return { witnesses };
  }

  // --------------------------------------------------------------------------
  // 7. IN-BROWSER PARSeq CROP OCR (Custom v3 / NDL Lite)
  // --------------------------------------------------------------------------
  let ortPromise = null;
  const engineCache = new Map(); // modelId -> Promise<engine>

  async function ensureOrt() {
    if (window.ort && window.ort.InferenceSession) return window.ort;
    if (ortPromise) return ortPromise;
    ortPromise = (async () => {
      const loadScript = bridgeHelpers().loadScriptOnce;
      let lastErr = null;
      for (const base of ORT_BASE_URLS) {
        try {
          await loadScript(base + "ort.wasm.min.js");
          if (window.ort && window.ort.InferenceSession) {
            window.ort.env.wasm.wasmPaths = base;
            // file:// pages are never cross-origin isolated, so WASM runs single-threaded
            window.ort.env.wasm.numThreads = (self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1);
            window.ort.env.wasm.proxy = false;
            return window.ort;
          }
        } catch (err) {
          lastErr = err;
        }
      }
      ortPromise = null;
      throw new Error((IS_DESKTOP_APP
        ? "Could not start the OCR engine that comes with the app. Reinstalling the app should fix this."
        : "Could not load the in-browser AI runtime (onnxruntime-web). Check your internet connection the first time you use 🔍 Inspect.") + (lastErr ? ` (${lastErr.message})` : ""));
    })();
    return ortPromise;
  }

  const modelGet = (id) => storeOp(ocrDb, "models", "readonly", s => reqToPromise(s.get(id)));
  const modelPut = (rec) => storeOp(ocrDb, "models", "readwrite", s => reqToPromise(s.put(rec)));
  const modelDelete = (id) => storeOp(ocrDb, "models", "readwrite", s => reqToPromise(s.delete(id)));
  const pairCount = () => storeOp(ocrDb, "pairs", "readonly", s => reqToPromise(s.count()));

  async function modelMeta(id) {
    try {
      // Read metadata without loading model bytes into memory
      const db = await ocrDb();
      return await new Promise((resolve) => {
        const tx = db.transaction("models", "readonly");
        const req = tx.objectStore("models").get(id);
        req.onsuccess = () => {
          const r = req.result;
          const fmt = bridgeHelpers().formatBytes || ((n) => `${n} B`);
          resolve(r ? { name: r.name, size: r.size, sizeText: fmt(r.size), height: r.height, width: r.width } : null);
        };
        req.onerror = () => resolve(null);
      });
    } catch (_) {
      return null;
    }
  }

  // Windows app: the official NDL Lite model is built in (a model the user loaded still takes precedence)
  let builtinNdlMetaPromise = null;
  function builtinNdlMeta() {
    if (!BUILTIN_NDL_MODEL) return Promise.resolve(null);
    if (!builtinNdlMetaPromise) {
      builtinNdlMetaPromise = fetch(BUILTIN_NDL_MODEL.url, { method: "HEAD" }).then(r => {
        if (!r.ok) return null;
        const size = Number(r.headers.get("content-length")) || 0;
        const fmt = bridgeHelpers().formatBytes || ((n) => `${n} B`);
        return { name: BUILTIN_NDL_MODEL.name, size, sizeText: size ? fmt(size) : "", height: 32, width: 384, builtIn: true };
      }).catch(() => null);
      builtinNdlMetaPromise.then(m => { if (!m) builtinNdlMetaPromise = null; });
    }
    return builtinNdlMetaPromise;
  }

  async function cropStatus() {
    const [v3, ndlLoaded, ndlBuiltin] = await Promise.all([modelMeta("v3"), modelMeta("ndl_base"), builtinNdlMeta()]);
    const ndl = ndlLoaded || ndlBuiltin;
    let saved = 0;
    try { saved = await pairCount(); } catch (_) {}
    return {
      installed: false,
      installing: false,
      browser: true,
      metomDir: "",
      message: "Metom is available in the Mac app only.",
      desktop: IS_DESKTOP_APP,
      parseq: {
        v3Available: Boolean(v3),
        ndlBaseAvailable: Boolean(ndl),
        v3Meta: v3,
        ndlBaseMeta: ndl,
        savedCorrectionCount: saved,
        kotenAppAvailable: false
      }
    };
  }

  function classifyModel(name, shape) {
    if (shape && shape.width === 384) {
      if (shape.height === 24) return "v3";
      if (shape.height === 32) return "ndl_base";
    }
    const lower = String(name || "").toLowerCase();
    if (/custom|v3|koten-parseq/.test(lower)) return "v3";
    if (/ndl|32x384/.test(lower)) return "ndl_base";
    return "";
  }

  async function loadModels() {
    const picked = await pickFiles(".onnx", true);
    const rejected = [];
    for (const f of picked) {
      const head = new Uint8Array(await f.arrayBuffer());
      const shape = window.CJWParseqCore ? window.CJWParseqCore.sniffOnnxInputShape(head) : null;
      const id = classifyModel(f.name, shape);
      if (!id || (shape && shape.width !== 384)) {
        rejected.push(`${f.name}${shape ? ` (input ${shape.height}×${shape.width})` : ""}`);
        continue;
      }
      requestPersistentStorage();
      await modelPut({
        id,
        name: f.name,
        blob: new Blob([head], { type: "application/octet-stream" }),
        size: f.size,
        height: shape ? shape.height : (id === "v3" ? 24 : 32),
        width: shape ? shape.width : 384,
        addedAt: Date.now()
      });
      engineCache.delete(id);
    }
    const st = await cropStatus();
    st.rejected = rejected;
    st.loadedCount = picked.length - rejected.length;
    return st;
  }

  async function removeModel(body) {
    const id = body && body.id;
    if (id !== "v3" && id !== "ndl_base") throw new Error("Unknown model");
    await modelDelete(id);
    engineCache.delete(id);
    return cropStatus();
  }

  async function getEngine(id) {
    if (engineCache.has(id)) return engineCache.get(id);
    const p = (async () => {
      const rec = await modelGet(id);
      let bytes = null;
      if (rec && rec.blob) {
        bytes = new Uint8Array(await rec.blob.arrayBuffer());
      } else if (id === "ndl_base" && BUILTIN_NDL_MODEL) {
        const resp = await fetch(BUILTIN_NDL_MODEL.url);
        if (!resp.ok) return null;
        bytes = new Uint8Array(await resp.arrayBuffer());
      } else {
        return null;
      }
      const ort = await ensureOrt();
      const charlist = Array.from(window.CJW_NDLMOJI_CHARSET || "");
      if (charlist.length !== 7141) throw new Error("PARSeq charset is missing or incomplete.");
      return window.CJWParseqCore.createEngine(ort, bytes, charlist);
    })();
    engineCache.set(id, p);
    p.then(e => { if (!e) engineCache.delete(id); }).catch(() => engineCache.delete(id));
    return p;
  }

  // Full-resolution page source for cropping (Mac: loadPageCGImage), cached per page+rotation
  const sourceBitmapCache = new Map();

  async function loadPageSourceCanvas(relPath, kind, page, files, rotation) {
    const key = witnessPageKey(relPath, kind, page, files);
    if (!key) return null;
    const rot = ((parseInt(rotation, 10) || 0) % 360 + 360) % 360;
    const ck = `${key}|${kind === "pdf" ? page : "img"}|${rot}`;
    if (sourceBitmapCache.has(ck)) return sourceBitmapCache.get(ck);

    let base = null;
    if (kind === "images") {
      const rec = await fileGet(key);
      if (!rec || !rec.blob) return null;
      let bmp = await createImageBitmap(rec.blob);
      const maxDim = Math.max(bmp.width, bmp.height);
      if (maxDim > 3400) {
        const s = 3400 / maxDim;
        const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
        if (bmp.close) bmp.close();
        bmp = await createImageBitmap(rec.blob, { resizeWidth: w, resizeHeight: h, resizeQuality: "high" });
      }
      base = document.createElement("canvas");
      base.width = bmp.width; base.height = bmp.height;
      base.getContext("2d").drawImage(bmp, 0, 0);
      if (bmp.close) bmp.close();
    } else {
      const docP = await getPdfDoc(key);
      if (!docP) return null;
      base = await renderPdfPageToCanvas(await docP, page, 2.8, 2800);
    }

    let out = base;
    if (rot) {
      const swap = rot === 90 || rot === 270;
      out = document.createElement("canvas");
      out.width = swap ? base.height : base.width;
      out.height = swap ? base.width : base.height;
      const ctx = out.getContext("2d");
      ctx.translate(out.width / 2, out.height / 2);
      ctx.rotate(rot * Math.PI / 180);
      ctx.drawImage(base, -base.width / 2, -base.height / 2);
    }
    sourceBitmapCache.set(ck, out);
    while (sourceBitmapCache.size > 3) sourceBitmapCache.delete(sourceBitmapCache.keys().next().value);
    return out;
  }

  // Mac: cropSingleGlyph (4% margin so stroke tips are not clipped)
  function cropGlyph(canvas, norm) {
    const imgW = canvas.width, imgH = canvas.height;
    if (imgW <= 4 || imgH <= 4) return null;
    const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
    const cx = clamp01(norm.x) * imgW;
    const cy = clamp01(norm.y) * imgH;
    const cw = Math.max(0, Math.min(1 - Math.max(0, Number(norm.x) || 0), Number(norm.w) || 0)) * imgW;
    const ch = Math.max(0, Math.min(1 - Math.max(0, Number(norm.y) || 0), Number(norm.h) || 0)) * imgH;
    if (cw < 6 || ch < 6) return null;
    const padX = cw * 0.04, padY = ch * 0.04;
    const rx = Math.max(0, Math.floor(cx - padX));
    const ry = Math.max(0, Math.floor(cy - padY));
    const rw = Math.min(imgW - rx, Math.ceil(cw + padX * 2));
    const rh = Math.min(imgH - ry, Math.ceil(ch + padY * 2));
    if (rw < 6 || rh < 6) return null;
    const out = document.createElement("canvas");
    out.width = rw; out.height = rh;
    const ctx = out.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, rw, rh);
    ctx.drawImage(canvas, rx, ry, rw, rh, 0, 0, rw, rh);
    return out;
  }

  async function inspectCrop(body) {
    const engineId = body.engine === "ndl_base" ? "ndl_base" : (body.engine === "metom" ? "metom" : "v3");
    if (engineId === "metom") {
      throw new Error("SakanaAI/Metom is only available in the Mac app. Switch to Custom v3 or NDL Lite.");
    }
    const t0 = performance.now();
    const engineP = getEngine(engineId);
    const engine = await engineP;
    if (!engine) {
      return { ok: false, engine: engineId, needsModel: true, status: await cropStatus() };
    }
    const src = await loadPageSourceCanvas(String(body.relPath || ""), body.kind === "images" ? "images" : "pdf", Math.max(1, parseInt(body.page, 10) || 1), body.files, body.rotation);
    if (!src) throw new Error("This attachment's file is not stored in this browser — locate the file first.");
    const crop = cropGlyph(src, body.crop || {});
    if (!crop) throw new Error("Selected region is too small—drag a box around a character or phrase.");
    const cropDataUrl = crop.toDataURL("image/png");
    const imgData = crop.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, crop.width, crop.height);
    const pRes = await window.CJWParseqCore.recognize(engine, imgData.data, crop.width, crop.height, { orientation: "auto", topK: 8, channels: 4 });
    let saved = 0;
    try { saved = await pairCount(); } catch (_) {}
    return {
      ok: true,
      engine: engineId,
      modelLabel: engineId === "v3" ? "Fine-Tuned v3" : "NDL Lite (Original)",
      cropDataUrl,
      cropWidth: crop.width,
      cropHeight: crop.height,
      elapsedMs: Math.round(performance.now() - t0),
      parseq: pRes,
      candidates: [],
      savedCorrectionCount: saved
    };
  }

  // --------------------------------------------------------------------------
  // 8. SAVE PAIR (training_corrections) — same record format as ParseqCropService.swift
  // --------------------------------------------------------------------------
  function dataUrlToBlob(dataUrl) {
    const m = /^data:([^;,]+)?(;base64)?,(.*)$/.exec(String(dataUrl || ""));
    if (!m) throw new Error("Crop image data is missing or invalid.");
    const bin = atob(m[3]);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new Blob([u8], { type: m[1] || "image/png" });
  }

  function sortedRecord(obj) {
    const out = {};
    Object.keys(obj).sort().forEach(k => { out[k] = obj[k]; });
    return out;
  }

  async function saveCorrection(body) {
    const text = String(body.correctedText || "").trim();
    if (!text) throw new Error("Enter the corrected character(s) before saving.");
    const png = dataUrlToBlob(body.cropDataUrl);
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const shortId = Math.random().toString(16).slice(2, 8).padEnd(6, "0");
    const fileName = `crop_${ts}_${shortId}.png`;
    const record = sortedRecord({
      image: `crops/${fileName}`,
      text,
      parseq_pred: String(body.parseqPred || ""),
      metom_top: String(body.metomTop || ""),
      doc_title: String(body.docTitle || ""),
      witness_title: String(body.witnessTitle || ""),
      page: Math.max(1, parseInt(body.page, 10) || 1),
      orientation: String(body.orientation || "vertical"),
      saved_at: d.toISOString().replace(/\.\d{3}Z$/, "Z")
    });
    requestPersistentStorage();
    await storeOp(ocrDb, "pairs", "readwrite", s => reqToPromise(s.put({ id: fileName, png, record, createdAt: d.getTime() })));
    return { ok: true, savedCount: await pairCount(), image: record.image };
  }

  async function exportCorrections() {
    const pairs = await storeOp(ocrDb, "pairs", "readonly", s => reqToPromise(s.getAll()));
    if (!pairs || !pairs.length) {
      alert("No training pairs saved yet. Use 🔍 Inspect → Save Pair to collect verified crops.");
      return { ok: false };
    }
    pairs.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const zipFn = window.buildZipUint8Array;
    const entries = [];
    const lines = [];
    for (const pr of pairs) {
      entries.push({ name: `training_corrections/${pr.record.image}`, data: new Uint8Array(await pr.png.arrayBuffer()) });
      lines.push(JSON.stringify(pr.record));
    }
    entries.push({ name: "training_corrections/labels.jsonl", data: lines.join("\n") + "\n" });
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    bridgeHelpers().triggerBlobDownload(new Blob([zipFn(entries)], { type: "application/zip" }),
      `training_corrections_web_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.zip`);
    return { ok: true, count: pairs.length };
  }

  async function clearCorrections() {
    await storeOp(ocrDb, "pairs", "readwrite", s => reqToPromise(s.clear()));
    return cropStatus();
  }

  // --------------------------------------------------------------------------
  // 9. DISPATCH TABLE
  // --------------------------------------------------------------------------
  const HANDLERS = {
    sourceGetLibraryInfo: () => libraryInfo(),
    sourceAttachFiles: (b) => attachFiles(b),
    sourceAttachPDF: (b) => attachPdf(b),
    sourceAttachImages: (b) => attachImages(b),
    sourceRenderPage: (b) => renderPage(b),
    sourceCheckWitnesses: (b) => checkWitnesses(b),
    sourceRelinkWitness: (b) => relinkWitness(b),
    sourceScanDocFolder: (b) => scanDocFolder(b),
    sourceReconnectFolder: () => reconnectFolder(),
    sourceRelocateDoc: (b) => relocateDoc(b),
    sourceDeleteWitnessFile: (b) => deleteWitnessFile(b),
    sourceRevealInFinder: (b) => revealOrDownload(b),
    sourceImportZip: () => importZip(),
    sourceChooseRootFolder: () => chooseRootFolder(),
    sourceResetRootFolder: () => resetToBrowserStorage(),
    metomStatus: () => cropStatus(),
    metomInstall: () => { throw new Error("SakanaAI/Metom is only available in the Mac app."); },
    metomInspectCrop: (b) => inspectCrop(b),
    parseqLoadModels: () => loadModels(),
    parseqRemoveModel: (b) => removeModel(b),
    parseqSaveCorrection: (b) => saveCorrection(b),
    parseqRevealCorrections: () => exportCorrections(),
    parseqClearCorrections: () => clearCorrections()
  };

  window.CJWAttachmentsBridge = {
    handles: (action) => Object.prototype.hasOwnProperty.call(HANDLERS, action),
    dispatch: (action, body) => Promise.resolve().then(() => HANDLERS[action](body || {}))
  };

  // Reader bound to the CURRENT (pre-vault) attachment storage, for migrating into a new vault
  async function captureAttachmentReader() {
    const st = await activeStore();
    return async (path) => {
      const rec = await st.get(path);
      return rec && rec.blob ? rec.blob : null;
    };
  }

  // Leaving a vault: keep reading attachments from the vault folder (witness paths are vault-relative)
  async function useFolderRootForAttachments(handle) {
    await loadStorageCfg();
    await metaSet("rootHandle", handle);
    await metaSet("storageMode", "folder");
    storageCfg.mode = "folder";
    storageCfg.handle = handle;
    storageCfg.folderName = handle.name || "";
    storageCfg.backend = null;
    invalidateAllCaches();
  }

  window.CJWAttachStore = {
    peekPageUrl,
    sanitizePathComponent,
    docFolderRelativePath,
    invalidateRenderCacheFor,
    invalidateAllCaches,
    captureAttachmentReader,
    useFolderRootForAttachments
  };
})();

// ============================================================================
// CLASSICAL JAPANESE WORKBENCH — LIBRARY VAULT (OBSIDIAN-STYLE FOLDER) — BROWSER
// ----------------------------------------------------------------------------
// Optional mode (Chrome / Edge, File System Access API): the whole library lives in
// a folder the user chooses. One file per text, attachments beside it:
//
//   <Vault>/
//     .workbench/vault.json            library ids / names / order, kun selections
//     .workbench/trash/<stamp>/...     texts deleted in the app (never hard-deleted)
//     <Library>/<Folder>/<Sub…>/<Text Title>/
//        text.md                       readable Markdown + embedded lossless JSON
//        Edition Scan.pdf              attachments (witness relPaths stored as "./…")
//        Folio Scans/001.jpg …
//
// Rules when reading a vault:
//   - top-level folders = Libraries; a folder containing `text.md` = a Text;
//     other folders inside a Library = (nested) Folders
//   - a loose `*.md` inside a Library/Folder becomes a new Text (moved into its own folder)
//   - a Text folder renamed in Finder renames the text; moving it moves the text
// The browser's IndexedDB copy stays as a cache + safety net; edits not yet written
// when the tab closes are re-applied to the vault on the next launch.
// ============================================================================

(function () {
  "use strict";

  if (window.__IS_NATIVE_MAC_APP__) return;

  const META_DIR = ".workbench";
  const META_FILE = "vault.json";
  const TEXT_FILE = "text.md";
  const TRASH_DIR = "trash";
  const KV_MODE = "vaultMode";
  const KV_HANDLE = "vaultHandle";
  const KV_PENDING = "vaultPending";

  const H = () => window.__cjwBrowserBridge || {};
  const S = () => window.CJWAttachStore || {};
  const natCmp = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
  const sanitize = (raw, fallback) => (S().sanitizePathComponent ? S().sanitizePathComponent(raw, fallback) : String(raw || fallback || "").trim() || fallback);
  const isHidden = (n) => !n || n.startsWith(".") || n.startsWith("~$") || n === "Thumbs.db" || n === "desktop.ini";
  const isNotFound = (err) => err && (err.name === "NotFoundError" || err.name === "TypeMismatchError");

  const V = {
    mode: "browser",       // "browser" | "vault"
    handle: null,
    name: "",
    granted: false,
    docDir: new Map(),     // docId -> vault-relative dir of the text
    docJson: new Map(),    // docId -> JSON string last written/read (change detection)
    libDir: new Map(),     // libraryId -> top-level dir name
    metaJson: "",
    sig: null,             // { files: Map(path -> lastModified), dirs: Set(path) }
    flushTimer: null,
    flushChain: Promise.resolve(),
    lastScanAt: 0,
    loaded: false
  };

  // --------------------------------------------------------------------------
  // 1. FILE HELPERS (vault-relative paths)
  // --------------------------------------------------------------------------
  const segsOf = (p) => String(p || "").split("/").filter(Boolean);
  const parentOf = (p) => segsOf(p).slice(0, -1).join("/");
  const baseOf = (p) => { const s = segsOf(p); return s[s.length - 1] || ""; };

  async function dirAt(path, create) {
    let d = V.handle;
    for (const seg of segsOf(path)) d = await d.getDirectoryHandle(seg, { create: Boolean(create) });
    return d;
  }

  async function tryDirAt(path) {
    try { return await dirAt(path, false); } catch (err) { if (isNotFound(err)) return null; throw err; }
  }

  async function fileHandleAt(path) {
    try {
      const dir = await dirAt(parentOf(path), false);
      return await dir.getFileHandle(baseOf(path));
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async function readText(path) {
    const fh = await fileHandleAt(path);
    if (!fh) return null;
    return await (await fh.getFile()).text();
  }

  async function writeText(path, text) {
    const dir = await dirAt(parentOf(path), true);
    const fh = await dir.getFileHandle(baseOf(path), { create: true });
    const w = await fh.createWritable();
    try {
      await w.write(new Blob([text], { type: "text/plain;charset=utf-8" }));
      await w.close();
    } catch (err) {
      try { await w.abort(); } catch (_) {}
      throw err;
    }
    if (V.sig && !isHiddenPath(path)) {
      try { V.sig.files.set(path, (await fh.getFile()).lastModified); } catch (_) {}
      addDirsToSig(parentOf(path));
    }
  }

  async function ensureDir(path) {
    await dirAt(path, true);
    addDirsToSig(path);
  }

  async function pathExists(path) {
    if (!segsOf(path).length) return true;
    const parent = await tryDirAt(parentOf(path));
    if (!parent) return false;
    for await (const [name] of parent.entries()) if (name === baseOf(path)) return true;
    return false;
  }

  async function copyDirRecursive(srcDir, dstDir) {
    for await (const [name, h] of srcDir.entries()) {
      if (h.kind === "file") {
        const file = await h.getFile();
        const fh = await dstDir.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        await w.write(file);
        await w.close();
      } else {
        await copyDirRecursive(h, await dstDir.getDirectoryHandle(name, { create: true }));
      }
    }
  }

  // Moves a folder (and everything in it) inside the vault
  async function moveDir(fromPath, toPath) {
    if (fromPath === toPath) return;
    const src = await dirAt(fromPath, false);
    const dstParent = await dirAt(parentOf(toPath), true);
    let moved = false;
    if (typeof src.move === "function") {
      try { await src.move(dstParent, baseOf(toPath)); moved = true; } catch (_) {}
    }
    if (!moved) {
      const dst = await dstParent.getDirectoryHandle(baseOf(toPath), { create: true });
      await copyDirRecursive(src, dst);
      const oldParent = await dirAt(parentOf(fromPath), false);
      await oldParent.removeEntry(baseOf(fromPath), { recursive: true });
    }
    if (S().invalidateRenderCacheFor) S().invalidateRenderCacheFor(fromPath);
    if (V.sig) {
      if (isHiddenPath(toPath)) removeFromSig(fromPath);
      else renameInSig(fromPath, toPath);
    }
  }

  async function removeEntryAt(path) {
    const parent = await tryDirAt(parentOf(path));
    if (!parent) return;
    try { await parent.removeEntry(baseOf(path), { recursive: true }); } catch (err) { if (!isNotFound(err)) throw err; }
    if (V.sig) removeFromSig(path);
  }

  async function isDirEmpty(dir) {
    for await (const [name] of dir.entries()) {
      if (name === ".DS_Store") continue;
      return false;
    }
    return true;
  }

  async function uniqueDirPath(desired, allowExisting) {
    if (allowExisting && desired === allowExisting) return desired;
    if (!(await pathExists(desired))) return desired;
    for (let n = 2; n < 1000; n++) {
      const cand = `${desired} (${n})`;
      if (allowExisting && cand === allowExisting) return cand;
      if (!(await pathExists(cand))) return cand;
    }
    return `${desired} (${Date.now().toString(36)})`;
  }

  // --------------------------------------------------------------------------
  // 2. CHANGE SIGNATURE (detects edits made outside the app)
  // --------------------------------------------------------------------------
  const isHiddenPath = (p) => isHidden(segsOf(p)[0] || "");
  function addDirsToSig(path) {
    if (!V.sig || isHiddenPath(path)) return;
    const segs = segsOf(path);
    for (let i = 1; i <= segs.length; i++) V.sig.dirs.add(segs.slice(0, i).join("/"));
  }
  function renameInSig(from, to) {
    const re = (p) => (p === from ? to : (p.startsWith(from + "/") ? to + p.slice(from.length) : p));
    V.sig.files = new Map(Array.from(V.sig.files.entries()).map(([k, v]) => [re(k), v]));
    V.sig.dirs = new Set(Array.from(V.sig.dirs).map(re));
    addDirsToSig(to);
  }
  function removeFromSig(path) {
    for (const k of Array.from(V.sig.files.keys())) if (k === path || k.startsWith(path + "/")) V.sig.files.delete(k);
    for (const d of Array.from(V.sig.dirs)) if (d === path || d.startsWith(path + "/")) V.sig.dirs.delete(d);
  }

  // Walks Libraries/Folders/Texts (not inside text folders) collecting text.md mtimes, loose .md files and folders
  async function computeSignature() {
    const sig = { files: new Map(), dirs: new Set() };
    async function walk(dir, path, depth) {
      const entries = [];
      for await (const [name, h] of dir.entries()) entries.push([name, h]);
      const textEntry = entries.find(([n, h]) => n === TEXT_FILE && h.kind === "file");
      if (textEntry && depth > 0) {
        sig.files.set(`${path}/${TEXT_FILE}`, (await textEntry[1].getFile()).lastModified);
        return;
      }
      for (const [name, h] of entries) {
        if (isHidden(name)) continue;
        const p = path ? `${path}/${name}` : name;
        if (h.kind === "directory") {
          sig.dirs.add(p);
          await walk(h, p, depth + 1);
        } else if (depth > 0 && /\.md$/i.test(name)) {
          sig.files.set(p, (await h.getFile()).lastModified);
        }
      }
    }
    await walk(V.handle, "", 0);
    return sig;
  }

  function sigEqual(a, b) {
    if (!a || !b) return false;
    if (a.files.size !== b.files.size || a.dirs.size !== b.dirs.size) return false;
    for (const [k, v] of a.files) if (b.files.get(k) !== v) return false;
    for (const d of a.dirs) if (!b.dirs.has(d)) return false;
    return true;
  }

  // --------------------------------------------------------------------------
  // 3. TEXT FILE FORMAT (text.md = readable Markdown + embedded lossless JSON)
  // --------------------------------------------------------------------------
  const DATA_START = "<!-- CJW-DOC-DATA-V1";
  const DATA_END = "CJW-DOC-DATA-V1 -->";

  function toTextRelative(doc, textDir) {
    const clone = JSON.parse(JSON.stringify(doc));
    (clone.witnesses || []).forEach(w => {
      if (w && typeof w.relPath === "string" && (w.relPath === textDir || w.relPath.startsWith(textDir + "/"))) {
        w.relPath = "./" + w.relPath.slice(textDir.length + 1);
      }
    });
    return clone;
  }

  function buildTextMd(doc, textDir) {
    const clone = toTextRelative(doc, textDir);
    let md = typeof buildMarkdownExportString === "function" ? buildMarkdownExportString(clone, { includeMemos: true }) : ""; // eslint-disable-line no-undef
    // Pretty-print the embedded JSON (friendlier diffs for git / sync tools); drop the volatile timestamp
    const s = md.indexOf(DATA_START);
    const e = s >= 0 ? md.indexOf(DATA_END, s) : -1;
    if (s >= 0 && e > s) {
      try {
        const payload = JSON.parse(md.slice(s + DATA_START.length, e).trim());
        delete payload.exportedAt;
        payload.vault = true;
        const pretty = JSON.stringify(payload, null, 1).replace(/-->/g, "--\\u003e");
        md = md.slice(0, s) + `${DATA_START}\n${pretty}\n${DATA_END}\n`;
      } catch (_) {}
    } else if (!md) {
      md = `# ${doc.title || "Untitled"}\n\n${DATA_START}\n${JSON.stringify({ schemaVersion: 1, app: "ClassicalJapaneseWorkbench", doc: clone, vault: true }, null, 1).replace(/-->/g, "--\\u003e")}\n${DATA_END}\n`;
    }
    return md;
  }

  function parseTextMd(text, fallbackName) {
    const s = text.indexOf(DATA_START);
    const e = s >= 0 ? text.indexOf(DATA_END, s + DATA_START.length) : -1;
    if (s >= 0 && e > s) {
      try {
        const payload = JSON.parse(text.slice(s + DATA_START.length, e).trim());
        if (payload && payload.doc && typeof payload.doc === "object") {
          return { doc: payload.doc, kun: payload.kunSelections || null, lossless: true };
        }
      } catch (err) {
        console.warn("Vault: could not parse embedded data in", fallbackName, err);
      }
    }
    if (typeof parsePlainMarkdownToDoc === "function") { // eslint-disable-line no-undef
      return { doc: parsePlainMarkdownToDoc(text, fallbackName), kun: null, lossless: false }; // eslint-disable-line no-undef
    }
    return null;
  }

  // --------------------------------------------------------------------------
  // 4. LOAD: folder tree -> workbench state
  // --------------------------------------------------------------------------
  function normalizeDoc(raw) {
    try { return typeof normalizeDocSchema === "function" ? normalizeDocSchema(raw) : raw; } catch (_) { return raw; } // eslint-disable-line no-undef
  }

  function pathId(path) {
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (const ch of String(path)) {
      const c = ch.codePointAt(0);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
    }
    return `doc_md_${h1.toString(36)}${h2.toString(36)}`;
  }

  function newId(prefix) {
    return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }

  async function readMeta() {
    try {
      const txt = await readText(`${META_DIR}/${META_FILE}`);
      if (txt) {
        const m = JSON.parse(txt);
        if (m && typeof m === "object") return m;
      }
    } catch (_) {}
    return null;
  }

  async function loadVaultState() {
    const meta = (await readMeta()) || { libraries: [] };
    const metaLibs = Array.isArray(meta.libraries) ? meta.libraries : [];
    const corpus = [];
    const kunSelections = Object.assign({}, meta.kunSelections || {});
    const libraries = [];
    const seenDocIds = new Set();
    V.docDir = new Map();
    V.docJson = new Map();
    V.libDir = new Map();
    V.sig = { files: new Map(), dirs: new Set() };

    const topEntries = [];
    for await (const [name, h] of V.handle.entries()) {
      if (h.kind === "directory" && !isHidden(name)) topEntries.push([name, h]);
    }
    const metaOrder = (dirName) => {
      const i = metaLibs.findIndex(l => l && l.dir === dirName);
      return i < 0 ? 1e6 : i;
    };
    topEntries.sort((a, b) => (metaOrder(a[0]) - metaOrder(b[0])) || natCmp(a[0], b[0]));

    const usedLibIds = new Set();
    for (const [dirName, libHandle] of topEntries) {
      const entry = metaLibs.find(l => l && l.dir === dirName);
      let id = entry && entry.id ? String(entry.id) : newId("lib");
      while (usedLibIds.has(id)) id = newId("lib");
      usedLibIds.add(id);
      const name = entry && entry.name && sanitize(entry.name, "Library") === dirName ? entry.name : dirName;
      const lib = { id, name, folders: [] };
      libraries.push(lib);
      V.libDir.set(id, dirName);
      V.sig.dirs.add(dirName);

      const walk = async (dir, relSegs) => {
        const entries = [];
        for await (const [n, h] of dir.entries()) entries.push([n, h]);
        const vaultPath = [dirName, ...relSegs].join("/");
        const textEntry = entries.find(([n, h]) => n === TEXT_FILE && h.kind === "file");
        if (textEntry && relSegs.length) {
          await loadTextDir(textEntry[1], vaultPath, relSegs, lib);
          return;
        }
        if (relSegs.length) lib.folders.push(relSegs.join("/"));
        // Loose Markdown files become new texts (moved into their own folder)
        for (const [n, h] of entries) {
          if (h.kind !== "file" || isHidden(n) || !/\.md$/i.test(n) || n === TEXT_FILE) continue;
          try {
            const stem = n.replace(/\.md$/i, "");
            const newDir = await uniqueDirPath(`${vaultPath}/${sanitize(stem, "Untitled")}`);
            const file = await h.getFile();
            await writeText(`${newDir}/${TEXT_FILE}`, await file.text());
            await dir.removeEntry(n);
            const fh = await fileHandleAt(`${newDir}/${TEXT_FILE}`);
            await loadTextDir(fh, newDir, segsOf(newDir).slice(1), lib);
          } catch (err) {
            console.warn("Vault: could not import loose Markdown file", n, err);
          }
        }
        for (const [n, h] of entries.sort((a, b) => natCmp(a[0], b[0]))) {
          if (h.kind !== "directory" || isHidden(n)) continue;
          V.sig.dirs.add(`${vaultPath}/${n}`);
          await walk(h, [...relSegs, n]);
        }
      };

      const loadTextDir = async (fileHandle, textDir, relSegs, libObj) => {
        const file = await fileHandle.getFile();
        V.sig.files.set(`${textDir}/${TEXT_FILE}`, file.lastModified);
        const parsed = parseTextMd(await file.text(), baseOf(textDir));
        if (!parsed || !parsed.doc) return;
        const raw = parsed.doc;
        // Plain Markdown has no id of its own yet: derive one from its place, so it is the same text on every load
        if (!parsed.lossless) raw.id = pathId(textDir);
        if (!raw.id || seenDocIds.has(raw.id)) raw.id = newId("doc");
        seenDocIds.add(raw.id);
        raw.libraryId = libObj.id;
        raw.folder = relSegs.slice(0, -1).join("/");
        raw.collection = raw.folder;
        // Renamed in Finder? The folder name becomes the title
        const base = baseOf(textDir).replace(/ \(\d+\)$/, "");
        if (!raw.title || sanitize(raw.title, "Untitled Text") !== base) raw.title = base;
        (raw.witnesses || []).forEach(w => {
          if (w && typeof w.relPath === "string" && w.relPath.startsWith("./")) w.relPath = `${textDir}/${w.relPath.slice(2)}`;
        });
        if (parsed.kun) Object.assign(kunSelections, parsed.kun);
        const doc = normalizeDoc(raw);
        doc.libraryId = libObj.id;
        corpus.push(doc);
        V.docDir.set(doc.id, textDir);
        // Plain Markdown (no embedded data yet): leave unrecorded so the next save embeds it (stable id)
        if (parsed.lossless) V.docJson.set(doc.id, JSON.stringify(doc));
      };

      await walk(libHandle, []);
    }

    const folders = [];
    libraries.forEach(l => l.folders.forEach(f => { if (!folders.includes(f)) folders.push(f); }));
    const st = { corpus, kunSelections, folders, libraries };
    V.metaJson = JSON.stringify(buildMetaObject(st));
    V.loaded = true;
    V.lastScanAt = Date.now();
    return st;
  }

  function buildMetaObject(st) {
    return {
      format: "classical-japanese-workbench-vault",
      version: 1,
      libraries: (st.libraries || []).map(l => ({ id: l.id, name: l.name, dir: V.libDir.get(l.id) || sanitize(l.name, "Library") })),
      kunSelections: st.kunSelections || {}
    };
  }

  // --------------------------------------------------------------------------
  // 5. SAVE: workbench state -> folder tree (only what changed)
  // --------------------------------------------------------------------------
  function liveState() {
    return (typeof state !== "undefined" && state) ? state : null; // eslint-disable-line no-undef
  }

  function docLibId(doc, st) {
    const libs = st.libraries || [];
    if (libs.some(l => l.id === doc.libraryId)) return doc.libraryId;
    return libs[0] ? libs[0].id : "";
  }

  function folderSegs(folder) {
    return segsOf(folder).map(s => sanitize(s, "Folder"));
  }

  function desiredDocDir(doc, st) {
    const libDirName = V.libDir.get(docLibId(doc, st)) || sanitize("My Library", "Library");
    return [libDirName, ...folderSegs(doc.folder || ""), sanitize(doc.title, "Untitled Text")].join("/");
  }

  function needsMove(cur, desired) {
    if (parentOf(cur) !== parentOf(desired)) return true;
    const b = baseOf(cur), d = baseOf(desired);
    if (b === d) return false;
    return !(b.startsWith(d + " (") && /\(\d+\)$/.test(b));
  }

  function shiftWitnessPrefix(doc, from, to) {
    (doc.witnesses || []).forEach(w => {
      if (w && typeof w.relPath === "string" && (w.relPath === from || w.relPath.startsWith(from + "/"))) {
        w.relPath = to + w.relPath.slice(from.length);
      }
    });
  }

  // Reserve (and create) the folder of a text so attachments can be written into it
  async function textDirForDoc(docId) {
    const st = liveState();
    const doc = st && (st.corpus || []).find(d => d.id === docId);
    if (!doc) throw new Error("Text not found in the vault.");
    if (V.docDir.has(docId)) {
      const cur = V.docDir.get(docId);
      if (!needsMove(cur, desiredDocDir(doc, st))) {
        await ensureDir(cur);
        return cur;
      }
      await flushNow();
      return V.docDir.get(docId);
    }
    await ensureLibraryDirs(st);
    const dir = await uniqueDirPath(desiredDocDir(doc, st));
    await ensureDir(dir);
    V.docDir.set(docId, dir);
    return dir;
  }

  async function ensureLibraryDirs(st) {
    const libs = st.libraries || [];
    const used = new Set();
    for (const lib of libs) {
      const desired = sanitize(lib.name, "Library");
      const cur = V.libDir.get(lib.id);
      const isVariant = (d) => d === desired || (d.startsWith(desired + " (") && /\(\d+\)$/.test(d));
      if (cur && !used.has(cur) && isVariant(cur)) {
        await ensureDir(cur);
        used.add(cur);
        continue;
      }
      const otherDirs = new Set(Array.from(V.libDir.entries()).filter(([id]) => id !== lib.id).map(([, d]) => d));
      let target = desired;
      for (let n = 2; used.has(target) || otherDirs.has(target); n++) target = `${desired} (${n})`;
      if (cur && cur !== target && (await pathExists(cur))) {
        if (await pathExists(target)) target = await uniqueDirPath(desired);
        await moveDir(cur, target);
        for (const [id, dir] of Array.from(V.docDir.entries())) {
          if (dir === cur || dir.startsWith(cur + "/")) {
            V.docDir.set(id, target + dir.slice(cur.length));
            const d = (st.corpus || []).find(x => x.id === id);
            if (d) shiftWitnessPrefix(d, cur, target);
          }
        }
      } else {
        await ensureDir(target);
      }
      V.libDir.set(lib.id, target);
      used.add(target);
    }
  }

  async function pruneEmptyFolders(st) {
    // Remove folder directories that are empty and no longer part of any library
    const keep = new Set();
    (st.libraries || []).forEach(lib => {
      const ld = V.libDir.get(lib.id);
      if (!ld) return;
      keep.add(ld);
      (lib.folders || []).forEach(f => {
        const segs = folderSegs(f);
        for (let i = 1; i <= segs.length; i++) keep.add([ld, ...segs.slice(0, i)].join("/"));
      });
    });
    for (const dir of V.docDir.values()) {
      const segs = segsOf(dir);
      for (let i = 1; i <= segs.length; i++) keep.add(segs.slice(0, i).join("/"));
    }
    const candidates = Array.from(V.sig ? V.sig.dirs : []).filter(d => !keep.has(d)).sort((a, b) => segsOf(b).length - segsOf(a).length);
    for (const d of candidates) {
      // never touch folders inside a text (e.g. image sets)
      if (Array.from(V.docDir.values()).some(td => d.startsWith(td + "/"))) continue;
      const h = await tryDirAt(d);
      if (!h) { if (V.sig) removeFromSig(d); continue; }
      if (await isDirEmpty(h)) await removeEntryAt(d);
    }
  }

  async function trashDocDir(dir) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dest = await uniqueDirPath(`${META_DIR}/${TRASH_DIR}/${stamp}/${baseOf(dir)}`);
    await moveDir(dir, dest);
  }

  async function doFlush(stArg) {
    if (V.mode !== "vault" || !V.handle || !V.granted || !V.loaded) return;
    const st = stArg || liveState();
    if (!st || !Array.isArray(st.corpus)) return;
    await ensureLibraryDirs(st);
    for (const lib of st.libraries || []) {
      const ld = V.libDir.get(lib.id);
      for (const f of lib.folders || []) await ensureDir([ld, ...folderSegs(f)].join("/"));
    }
    const liveIds = new Set();
    for (const doc of st.corpus) {
      liveIds.add(doc.id);
      const desired = desiredDocDir(doc, st);
      let dir = V.docDir.get(doc.id);
      if (!dir) {
        dir = await uniqueDirPath(desired);
        await ensureDir(dir);
        V.docDir.set(doc.id, dir);
      } else if (needsMove(dir, desired)) {
        const target = await uniqueDirPath(desired);
        if (await pathExists(dir)) await moveDir(dir, target);
        else await ensureDir(target);
        shiftWitnessPrefix(doc, dir, target);
        V.docDir.set(doc.id, target);
        V.docJson.delete(doc.id);
        dir = target;
      }
      const json = JSON.stringify(doc);
      if (json !== V.docJson.get(doc.id)) {
        await writeText(`${dir}/${TEXT_FILE}`, buildTextMd(doc, dir));
        V.docJson.set(doc.id, json);
      }
    }
    for (const [id, dir] of Array.from(V.docDir.entries())) {
      if (liveIds.has(id)) continue;
      try { if (await pathExists(dir)) await trashDocDir(dir); } catch (err) { console.warn("Vault: could not move deleted text to trash", dir, err); }
      V.docDir.delete(id);
      V.docJson.delete(id);
    }
    await pruneEmptyFolders(st);
    const metaJson = JSON.stringify(buildMetaObject(st));
    if (metaJson !== V.metaJson) {
      await writeText(`${META_DIR}/${META_FILE}`, JSON.stringify(JSON.parse(metaJson), null, 1));
      V.metaJson = metaJson;
    }
  }

  function flushNow(stArg) {
    if (V.flushTimer) { clearTimeout(V.flushTimer); V.flushTimer = null; }
    V.flushChain = V.flushChain.then(async () => {
      try {
        await doFlush(stArg);
        await H().kvSet(KV_PENDING, null);
      } catch (err) {
        console.error("Vault: save failed", err);
        if (err && (err.name === "NotAllowedError" || err.name === "SecurityError")) {
          V.granted = false;
          notifyUi();
        }
      }
    });
    return V.flushChain;
  }

  function dirtyDocIds(st) {
    const ids = [];
    (st.corpus || []).forEach(d => { if (JSON.stringify(d) !== V.docJson.get(d.id)) ids.push(d.id); });
    const deleted = Array.from(V.docDir.keys()).filter(id => !(st.corpus || []).some(d => d.id === id));
    return { ids, deleted };
  }

  // Called after every workspace save (browser-bridge `saveState`)
  function onStateSaved() {
    if (V.mode !== "vault" || !V.granted || !V.loaded) return;
    const st = liveState();
    if (st) {
      const dirty = dirtyDocIds(st);
      if (dirty.ids.length || dirty.deleted.length) H().kvSet(KV_PENDING, Object.assign({ at: Date.now(), memos: true }, dirty)).catch(() => {});
    }
    if (V.flushTimer) clearTimeout(V.flushTimer);
    V.flushTimer = setTimeout(() => { V.flushTimer = null; flushNow(); }, 450);
  }

  // --------------------------------------------------------------------------
  // 6. BOOT, OPEN / CREATE, LEAVE
  // --------------------------------------------------------------------------
  async function permissionOf(handle, interactive) {
    try {
      let p = await handle.queryPermission({ mode: "readwrite" });
      if (p !== "granted" && interactive) p = await handle.requestPermission({ mode: "readwrite" });
      return p;
    } catch (_) {
      return "denied";
    }
  }

  async function setVault(handle) {
    V.mode = "vault";
    V.handle = handle;
    V.name = handle.name || "Vault";
    V.granted = true;
    await H().kvSet(KV_HANDLE, handle);
    await H().kvSet(KV_MODE, "vault");
  }

  // Re-applies texts edited but not yet written when the tab last closed
  async function applyPendingFromCache(st) {
    let pending = null;
    try { pending = await H().kvGet(KV_PENDING); } catch (_) {}
    if (!pending || (!pending.ids && !pending.deleted)) return false;
    let cached = null;
    try { cached = JSON.parse((await H().kvGet("stateJson")) || "null"); } catch (_) {}
    if (!cached || !Array.isArray(cached.corpus)) return false;
    let changed = false;
    (pending.ids || []).forEach(id => {
      const doc = cached.corpus.find(d => d.id === id);
      if (!doc) return;
      const i = st.corpus.findIndex(d => d.id === id);
      // Versions before memos (no `memos` mark) dropped them from their copy: keep the ones in the vault
      if (i >= 0 && !pending.memos && typeof keepLocalMemos === "function") keepLocalMemos(st.corpus[i], doc); // eslint-disable-line no-undef
      if (i >= 0) st.corpus[i] = doc; else st.corpus.push(doc);
      changed = true;
    });
    (pending.deleted || []).forEach(id => {
      const i = st.corpus.findIndex(d => d.id === id);
      if (i >= 0) { st.corpus.splice(i, 1); changed = true; }
    });
    if (Array.isArray(cached.libraries)) {
      // keep libraries created/renamed locally
      cached.libraries.forEach(l => {
        const ex = st.libraries.find(x => x.id === l.id);
        if (!ex) st.libraries.push(l);
        else if (ex.name !== l.name) ex.name = l.name;
      });
    }
    return changed;
  }

  function showOverlay(html) {
    let el = document.getElementById("cjwVaultOverlay");
    if (!el) {
      el = document.createElement("div");
      el.id = "cjwVaultOverlay";
      el.className = "vault-overlay";
      document.body.appendChild(el);
    }
    el.innerHTML = `<div class="vault-card">${html}</div>`;
    return el;
  }

  function hideOverlay() {
    const el = document.getElementById("cjwVaultOverlay");
    if (el) el.remove();
  }

  function escHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  const VAULT_ICON = `<svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7.5C3 6.4 3.9 5.5 5 5.5H9.2L11.2 7.6H19C20.1 7.6 21 8.5 21 9.6V17.5C21 18.6 20.1 19.5 19 19.5H5C3.9 19.5 3 18.6 3 17.5V7.5Z"/><path d="M8.5 13.2H15.5M12 10.2V16.2"/></svg>`;

  // Obsidian-style "Open vault" screen at launch (one click grants folder access for the session)
  function askToOpenVault(handle) {
    return new Promise((resolve) => {
      const el = showOverlay(`
        <div class="vault-icon">${VAULT_ICON}</div>
        <div class="vault-title">Open your library vault</div>
        <div class="vault-name">📁 ${escHtml(handle.name)}</div>
        <div class="vault-sub">For your privacy, the browser asks before this page can open the folder. Choose <strong>Allow</strong> — or <strong>Allow on every visit</strong> if offered, so you won't be asked again.</div>
        <button type="button" class="vault-btn vault-btn-primary" data-act="open">Open Vault</button>
        <div class="vault-alt">
          <button type="button" class="vault-link" data-act="choose">Open a different vault…</button>
          <span>·</span>
          <button type="button" class="vault-link" data-act="browser">Use the library in this browser</button>
        </div>
        <div class="vault-err" id="vaultOverlayErr"></div>`);
      el.addEventListener("click", async (ev) => {
        const btn = ev.target.closest("[data-act]");
        if (!btn) return;
        const act = btn.getAttribute("data-act");
        if (act === "open") {
          const p = await permissionOf(handle, true);
          if (p === "granted") resolve({ act: "open" });
          else document.getElementById("vaultOverlayErr").textContent = "Permission wasn't granted. Click Open Vault and choose Allow.";
        } else if (act === "choose") {
          try {
            const h = await window.showDirectoryPicker({ id: "cjw-vault", mode: "readwrite" });
            resolve({ act: "choose", handle: h });
          } catch (_) {}
        } else if (act === "browser") {
          resolve({ act: "browser" });
        }
      });
    });
  }

  // Called from browser-bridge `loadBootData`. Returns { stateJson } in vault mode, or null.
  async function bootLoad() {
    let mode = null, handle = null;
    try {
      mode = await H().kvGet(KV_MODE);
      handle = await H().kvGet(KV_HANDLE);
    } catch (_) {}
    if (mode !== "vault" || !handle || typeof handle.queryPermission !== "function") return null;
    V.mode = "vault";
    V.handle = handle;
    V.name = handle.name || "Vault";

    let perm = await permissionOf(handle, false);
    if (perm !== "granted") {
      const choice = await askToOpenVault(handle);
      if (choice.act === "browser") {
        await H().kvSet(KV_MODE, "browser");
        V.mode = "browser";
        hideOverlay();
        return null;
      }
      if (choice.act === "choose") {
        const kind = await classifyFolder(choice.handle);
        if (kind !== "vault") {
          hideOverlay();
          alert(`“${choice.handle.name}” isn't a Workbench vault. Opening your previous library; create a new vault from Settings → Library Vault.`);
          return bootLoad();
        }
        await setVault(choice.handle);
      }
      perm = "granted";
    }
    V.granted = true;
    showOverlay(`<div class="vault-icon">${VAULT_ICON}</div><div class="vault-title">Opening “${escHtml(V.name)}”…</div>`);
    try {
      const st = await loadVaultState();
      await applyPendingFromCache(st);
      hideOverlay();
      // Write back recovered edits / newly imported Markdown once the app has booted
      setTimeout(() => { flushNow(); }, 2500);
      if (!st.corpus.length) return { stateJson: null, vault: true };
      return { stateJson: JSON.stringify(st), vault: true };
    } catch (err) {
      hideOverlay();
      alert("Could not read the vault “" + V.name + "”: " + ((err && err.message) || err) + "\n\nShowing the library saved in this browser instead.");
      V.loaded = false;
      return null;
    }
  }

  // "vault" (has .workbench/vault.json or text.md files), "empty", or "other"
  async function classifyFolder(handle) {
    try {
      const meta = await handle.getDirectoryHandle(META_DIR).then(d => d.getFileHandle(META_FILE)).catch(() => null);
      if (meta) return "vault";
      let count = 0, found = false;
      const walk = async (dir, depth) => {
        for await (const [name, h] of dir.entries()) {
          if (found || count > 400) return;
          if (name === ".DS_Store") continue;
          count++;
          if (h.kind === "file" && name === TEXT_FILE && depth >= 2) { found = true; return; }
          if (h.kind === "directory" && depth < 5 && !isHidden(name)) await walk(h, depth + 1);
        }
      };
      await walk(handle, 0);
      if (found) return "vault";
      return count === 0 ? "empty" : "other";
    } catch (_) {
      return "other";
    }
  }

  // Copies the current library's attachments into each text's vault folder and repoints witnesses
  async function copyAttachmentsIntoVault(st, readOld) {
    if (typeof readOld !== "function") return { copied: 0, missing: 0 };
    let copied = 0, missing = 0, n = 0;
    const total = st.corpus.reduce((a, d) => a + (d.witnesses || []).length, 0);
    for (const doc of st.corpus) {
      const textDir = V.docDir.get(doc.id);
      for (const w of doc.witnesses || []) {
        n++;
        toast(`Copying attachments into the vault… ${n} / ${total}`);
        if (!w || !w.relPath) continue;
        const name = sanitize(baseOf(w.relPath), w.kind === "images" ? "Scans" : "Edition.pdf");
        const dest = await uniqueDirPath(`${textDir}/${name}`);
        let ok = true;
        const parts = w.kind === "images" ? (w.files || []).map(f => [`${w.relPath}/${f}`, `${dest}/${f}`]) : [[w.relPath, dest]];
        for (const [src, dst] of parts) {
          const blob = await readOld(src).catch(() => null);
          if (!blob) { ok = false; continue; }
          const dir = await dirAt(parentOf(dst), true);
          const fh = await dir.getFileHandle(baseOf(dst), { create: true });
          const wr = await fh.createWritable();
          await wr.write(blob);
          await wr.close();
        }
        if (ok) copied++; else missing++;
        w.relPath = dest;
      }
    }
    toast("");
    return { copied, missing };
  }

  function toast(text) {
    let el = document.getElementById("cjwVaultToast");
    if (!text) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = "cjwVaultToast";
      el.className = "vault-toast";
      document.body.appendChild(el);
    }
    el.textContent = text;
  }

  function applyStateToApp(st) {
    if (typeof window.applyVaultStateToApp === "function") window.applyVaultStateToApp(st);
  }

  // Settings → "Open or Create Vault…"
  async function openOrCreateVault() {
    if (typeof window.showDirectoryPicker !== "function") {
      throw new Error("Vaults need Chrome or Edge (the File System Access API). Other browsers keep the library in browser storage.");
    }
    let handle;
    try {
      handle = await window.showDirectoryPicker({ id: "cjw-vault", mode: "readwrite", startIn: "documents" });
    } catch (err) {
      if (err && err.name === "AbortError") return { changed: false };
      throw err;
    }
    if (await permissionOf(handle, true) !== "granted") throw new Error("Permission to edit that folder was not granted.");
    let kind = await classifyFolder(handle);
    if (kind === "other") {
      if (!confirm(`“${handle.name}” already contains other files.\n\nCreate a new vault folder named “Classical Japanese Workbench Vault” inside it?`)) return { changed: false };
      let name = "Classical Japanese Workbench Vault";
      for (let n = 2; ; n++) {
        const exists = await handle.getDirectoryHandle(name).then(() => true).catch(() => false);
        if (!exists) break;
        name = `Classical Japanese Workbench Vault (${n})`;
      }
      handle = await handle.getDirectoryHandle(name, { create: true });
      kind = "empty";
    }
    const st = liveState();
    if (kind === "vault") {
      if (!confirm(`Open the vault “${handle.name}”?\n\nThe sidebar will show the texts stored in that folder. The library currently in this browser stays saved here, and you can return to it any time (Settings → Library Vault → Stop Using Vault).`)) return { changed: false };
      await flushNow();
      await setVault(handle);
      const loaded = await loadVaultState();
      applyStateToApp(loaded);
      return { changed: true, created: false, texts: loaded.corpus.length };
    }
    // Empty folder: create a vault from the current library
    const nTexts = st ? st.corpus.length : 0;
    const nAtt = st ? st.corpus.reduce((a, d) => a + (d.witnesses || []).length, 0) : 0;
    if (!confirm(`Create a new vault in “${handle.name}”?\n\nYour current library (${nTexts} text(s)${nAtt ? `, ${nAtt} attachment(s)` : ""}) will be copied into it — one folder per text, with attachments beside it. The copy in this browser is kept as a backup.`)) return { changed: false };
    let readOld = null;
    try { readOld = S().captureAttachmentReader ? await S().captureAttachmentReader() : null; } catch (err) {
      if (!confirm(`Your current attachments can't be read right now (${(err && err.message) || err}).\n\nCreate the vault anyway? Attachments will show “File needed” until you restore them.`)) return { changed: false };
    }
    await setVault(handle);
    V.docDir = new Map();
    V.docJson = new Map();
    V.libDir = new Map();
    V.metaJson = "";
    V.sig = { files: new Map(), dirs: new Set() };
    V.loaded = true;
    if (st) {
      await ensureLibraryDirs(st);
      for (const doc of st.corpus) {
        const dir = await uniqueDirPath(desiredDocDir(doc, st));
        await ensureDir(dir);
        V.docDir.set(doc.id, dir);
      }
      const rep = await copyAttachmentsIntoVault(st, readOld);
      await flushNow(st);
      if (S().invalidateAllCaches) S().invalidateAllCaches();
      applyStateToApp(st);
      return { changed: true, created: true, texts: nTexts, attachmentsCopied: rep.copied, attachmentsMissing: rep.missing };
    }
    return { changed: true, created: true, texts: 0 };
  }

  // Settings → "Stop Using Vault": keep everything in this browser; attachments stay readable from the vault folder
  async function leaveVault() {
    if (V.mode !== "vault") return { changed: false };
    await flushNow();
    const handle = V.handle;
    await H().kvSet(KV_MODE, "browser");
    await H().kvSet(KV_PENDING, null);
    V.mode = "browser";
    V.loaded = false;
    if (handle && S().useFolderRootForAttachments) await S().useFolderRootForAttachments(handle);
    if (S().invalidateAllCaches) S().invalidateAllCaches();
    return { changed: true };
  }

  // Re-reads the vault when files were changed outside the app (Finder, sync, another computer)
  async function rescan(force) {
    if (V.mode !== "vault" || !V.granted || !V.loaded) return { changed: false };
    await flushNow();
    let changed = true;
    if (!force) {
      try {
        const fresh = await computeSignature();
        changed = !sigEqual(fresh, V.sig);
      } catch (err) {
        console.warn("Vault: rescan failed", err);
        return { changed: false };
      }
    }
    V.lastScanAt = Date.now();
    if (!changed) return { changed: false };
    const loaded = await loadVaultState();
    applyStateToApp(loaded);
    return { changed: true, texts: loaded.corpus.length };
  }

  let focusTimer = null;
  function onAppFocus() {
    if (V.mode !== "vault" || !V.granted || !V.loaded) return;
    if (Date.now() - V.lastScanAt < 2500) return;
    if (focusTimer) clearTimeout(focusTimer);
    focusTimer = setTimeout(() => { focusTimer = null; rescan(false).catch(() => {}); }, 250);
  }
  window.addEventListener("focus", onAppFocus);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") onAppFocus(); });

  function notifyUi() {
    if (typeof renderSidebar === "function") { try { renderSidebar(); } catch (_) {} } // eslint-disable-line no-undef
  }

  async function reconnect() {
    if (V.mode !== "vault" || !V.handle) return false;
    const p = await permissionOf(V.handle, true);
    V.granted = p === "granted";
    if (V.granted && !V.loaded) {
      const loaded = await loadVaultState();
      applyStateToApp(loaded);
    }
    notifyUi();
    return V.granted;
  }

  window.CJWVault = {
    bootLoad,
    onStateSaved,
    flushNow,
    rescan,
    reconnect,
    openOrCreateVault,
    leaveVault,
    textDirForDoc,
    isActive: () => V.mode === "vault" && Boolean(V.handle),
    isReady: () => V.mode === "vault" && V.granted && V.loaded,
    rootHandle: () => V.handle,
    peekDocDir: (docId) => V.docDir.get(docId) || "",
    status: () => ({ mode: V.mode, name: V.name, granted: V.granted, loaded: V.loaded, supported: typeof window.showDirectoryPicker === "function" })
  };
})();

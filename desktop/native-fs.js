// Classical Japanese Workbench — Windows app: native folder and file access.
//
// The interface's vault, attachments folder and dictionary code (src/vault-browser.js,
// src/attachments-browser.js, src/mdict-browser.js) work with File System Access "handles".
// src/electron-bridge.js gives them handles backed by this module instead of the browser's,
// so there are no permission prompts and folder pickers are ordinary Windows dialogs.
//
// Safety: the page can only reach folders and files the user picked in one of this module's
// dialogs (remembered in folder-access.json in the data folder). Every path is checked against
// them; names with path separators, "..", or characters Windows does not allow are refused.

"use strict";

const { app, dialog, ipcMain, shell, BrowserWindow } = require("electron");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");

const IS_WIN = process.platform === "win32";
let accessFile = null;
let dataDirPath = null;
let access = { roots: [], lastDirs: {} };

function norm(p) {
  return path.resolve(String(p));
}

function sameOrInside(child, root) {
  const c = IS_WIN ? child.toLowerCase() : child;
  const r = IS_WIN ? root.toLowerCase() : root;
  if (c === r) return true;
  const withSep = r.endsWith(path.sep) ? r : r + path.sep;
  return c.startsWith(withSep);
}

function loadAccess() {
  try {
    const raw = JSON.parse(fs.readFileSync(accessFile, "utf8"));
    access = {
      roots: Array.isArray(raw.roots) ? raw.roots.filter(r => typeof r === "string" && path.isAbsolute(r)).map(norm) : [],
      lastDirs: raw.lastDirs && typeof raw.lastDirs === "object" ? raw.lastDirs : {}
    };
  } catch (_) {
    access = { roots: [], lastDirs: {} };
  }
}

function saveAccess() {
  try {
    fs.mkdirSync(path.dirname(accessFile), { recursive: true });
    fs.writeFileSync(accessFile, JSON.stringify(access, null, 2));
  } catch (err) {
    console.error("Could not save folder-access.json:", err);
  }
}

function allowRoot(p) {
  const n = norm(p);
  if (!access.roots.some(r => sameOrInside(n, r))) {
    access.roots = access.roots.filter(r => !sameOrInside(r, n)); // a parent replaces its children
    access.roots.push(n);
    saveAccess();
  }
  return n;
}

function isAllowed(p) {
  return access.roots.some(r => sameOrInside(p, r));
}

// Errors carry the names the File System Access API uses, which the interface checks for
class FsError extends Error {
  constructor(name, message) {
    super(message);
    this.name = name;
  }
}

function checked(p) {
  if (typeof p !== "string" || !path.isAbsolute(p)) throw new FsError("SecurityError", "Not a full path");
  const n = norm(p); // resolves any ".." before the folder check below
  if (!isAllowed(n)) throw new FsError("NotAllowedError", "This folder has not been opened in the app");
  return n;
}

const BAD_NAME = IS_WIN ? /[\\/:*?"<>|\u0000-\u001f]/ : /[\\/\u0000]/;
function checkedName(name) {
  const s = String(name || "");
  if (!s || s === "." || s === ".." || BAD_NAME.test(s) || (IS_WIN && /[ .]$/.test(s))) {
    throw new FsError("TypeError", `Name is not allowed: ${s}`);
  }
  return s;
}

function childOf(dir, name) {
  return checked(path.join(checked(dir), checkedName(name)));
}

function mapNodeError(err) {
  if (err instanceof FsError) return err;
  switch (err && err.code) {
    case "ENOENT": return new FsError("NotFoundError", "A requested file or directory could not be found");
    case "ENOTDIR": return new FsError("TypeMismatchError", "The path is not a folder");
    case "EISDIR": return new FsError("TypeMismatchError", "The path is a folder");
    case "EEXIST":
    case "ENOTEMPTY": return new FsError("InvalidModificationError", (err && err.message) || "The folder is not empty");
    case "EACCES":
    case "EPERM": return new FsError("NotAllowedError", (err && err.message) || "Windows refused access");
    case "EBUSY": return new FsError("NoModificationAllowedError", "The file is in use by another program");
    case "ENOSPC": return new FsError("QuotaExceededError", "The disk is full");
    default: return new FsError("UnknownError", (err && err.message) || String(err));
  }
}

async function kindOf(p) {
  const st = await fsp.stat(p); // follows links and junctions
  return st.isDirectory() ? "directory" : "file";
}

async function withRetry(fn) {
  // Sync clients (OneDrive, Dropbox) and antivirus can hold a file for a moment
  let lastErr = null;
  for (let i = 0; i < 4; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!["EBUSY", "EPERM", "EACCES"].includes(err && err.code)) throw err;
      await new Promise(r => setTimeout(r, 120 * (i + 1)));
    }
  }
  throw lastErr;
}

async function writeAtomic(target, data) {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.cjwtmp`);
  await fsp.writeFile(tmp, data);
  try {
    await withRetry(() => fsp.rename(tmp, target));
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function moveEntry(src, dest) {
  try {
    await withRetry(() => fsp.rename(src, dest));
  } catch (err) {
    if (err && err.code === "EXDEV") {
      await fsp.cp(src, dest, { recursive: true, errorOnExist: true, force: false });
      await fsp.rm(src, { recursive: true, force: true });
      return;
    }
    throw err;
  }
}

function dialogDefaultPath(id, startIn) {
  const remembered = id && access.lastDirs[id];
  if (remembered && fs.existsSync(remembered)) return remembered;
  const wellKnown = { desktop: "desktop", documents: "documents", downloads: "downloads", music: "music", pictures: "pictures", videos: "videos" };
  try {
    return app.getPath(wellKnown[startIn] || "documents");
  } catch (_) {
    return app.getPath("documents");
  }
}

function rememberDir(id, dir) {
  if (!id) return;
  access.lastDirs[id] = dir;
  saveAccess();
}

const DIALOG_TITLES = {
  "cjw-vault": "Choose a Folder for the Library Vault",
  "cjw-attachments": "Choose a Folder for Attachments"
};

const ops = {
  // ---- Dialogs (the only way a folder or file becomes reachable) ----
  async pickDirectory(win, a) {
    const res = await dialog.showOpenDialog(win, {
      title: DIALOG_TITLES[a.id] || "Choose a Folder",
      defaultPath: dialogDefaultPath(a.id, a.startIn),
      properties: ["openDirectory", "createDirectory", "dontAddToRecent"]
    });
    if (res.canceled || !res.filePaths.length) return null;
    const p = allowRoot(res.filePaths[0]);
    rememberDir(a.id, path.dirname(p));
    return { path: p, name: path.basename(p) || p };
  },

  async pickFiles(win, a) {
    const res = await dialog.showOpenDialog(win, {
      title: a.title || "Open",
      defaultPath: dialogDefaultPath(a.id, a.startIn),
      filters: Array.isArray(a.filters) && a.filters.length ? a.filters : undefined,
      properties: ["openFile", ...(a.multiple ? ["multiSelections"] : []), "dontAddToRecent"]
    });
    if (res.canceled || !res.filePaths.length) return null;
    rememberDir(a.id, path.dirname(res.filePaths[0]));
    return res.filePaths.map(f => { const p = allowRoot(f); return { path: p, name: path.basename(p) }; });
  },

  async pickSaveFile(win, a) {
    const res = await dialog.showSaveDialog(win, {
      title: a.title || "Save",
      defaultPath: path.join(dialogDefaultPath(a.id, a.startIn), path.basename(String(a.suggestedName || "untitled"))),
      filters: Array.isArray(a.filters) && a.filters.length ? a.filters : undefined
    });
    if (res.canceled || !res.filePath) return null;
    rememberDir(a.id, path.dirname(res.filePath));
    const p = allowRoot(res.filePath);
    return { path: p, name: path.basename(p) };
  },

  // ---- Permissions (handles revived from browser storage) ----
  permission(_win, a) {
    try { checked(a.path); return "granted"; } catch (_) { return "prompt"; }
  },

  async requestPermission(win, a) {
    if (ops.permission(win, a) === "granted") return "granted";
    if (typeof a.path !== "string" || !path.isAbsolute(a.path)) return "denied";
    const p = norm(a.path);
    const res = await dialog.showMessageBox(win, {
      type: "question",
      buttons: ["Allow", "Don't Allow"],
      defaultId: 0,
      cancelId: 1,
      title: "Classical Japanese Workbench",
      message: "Allow the Workbench to use this folder again?",
      detail: p
    });
    if (res.response !== 0) return "denied";
    allowRoot(p);
    return "granted";
  },

  // ---- Folders ----
  async list(_win, a) {
    const dir = checked(a.path);
    const dirents = await fsp.readdir(dir, { withFileTypes: true });
    const out = [];
    for (const d of dirents) {
      if (d.name.endsWith(".cjwtmp")) continue; // our own unfinished writes
      let kind = d.isDirectory() ? "directory" : d.isFile() ? "file" : null;
      if (!kind) {
        try { kind = await kindOf(path.join(dir, d.name)); } catch (_) { continue; }
      }
      out.push({ name: d.name, kind });
    }
    return out;
  },

  // getDirectoryHandle / getFileHandle: check (or create) a child of the given kind
  async child(_win, a) {
    const p = childOf(a.path, a.name);
    const want = a.kind === "directory" ? "directory" : "file";
    let kind = null;
    try { kind = await kindOf(p); } catch (err) { if (!err || err.code !== "ENOENT") throw err; }
    if (kind && kind !== want) throw new FsError("TypeMismatchError", `“${a.name}” is a ${kind === "directory" ? "folder" : "file"}`);
    if (!kind) {
      if (!a.create) throw new FsError("NotFoundError", `“${a.name}” was not found`);
      if (want === "directory") await fsp.mkdir(p);
      else await (await fsp.open(p, "a")).close();
    }
    return { path: p, name: path.basename(p) };
  },

  async removeEntry(_win, a) {
    const p = childOf(a.path, a.name);
    const kind = await kindOf(p);
    if (kind === "directory") {
      if (!a.recursive && (await fsp.readdir(p)).length) {
        throw new FsError("InvalidModificationError", `The folder “${a.name}” is not empty`);
      }
      await withRetry(() => fsp.rm(p, { recursive: true, force: false }));
    } else {
      await withRetry(() => fsp.unlink(p));
    }
    return true;
  },

  // handle.remove()
  async remove(_win, a) {
    const p = checked(a.path);
    if (access.roots.some(r => (IS_WIN ? r.toLowerCase() === p.toLowerCase() : r === p))) {
      throw new FsError("NoModificationAllowedError", "A folder you chose can't be deleted from the app");
    }
    await withRetry(() => fsp.rm(p, { recursive: Boolean(a.recursive), force: false }));
    return true;
  },

  // handle.move(newParent?, newName?)
  async move(_win, a) {
    const src = checked(a.path);
    const destDir = checked(a.destDir || path.dirname(src));
    const dest = path.join(destDir, checkedName(a.newName || path.basename(src)));
    checked(dest);
    if (dest === src) return { path: dest, name: path.basename(dest) };
    const caseOnly = IS_WIN && dest.toLowerCase() === src.toLowerCase();
    if (!caseOnly && fs.existsSync(dest)) {
      const [ks, kd] = [await kindOf(src), await kindOf(dest)];
      if (ks === "directory" || kd === "directory") throw new FsError("InvalidModificationError", `“${path.basename(dest)}” already exists`);
      await withRetry(() => fsp.unlink(dest)); // a file replaces a file, as in the browser
    }
    await moveEntry(src, dest);
    return { path: dest, name: path.basename(dest) };
  },

  reveal(_win, a) {
    const p = checked(a.path);
    shell.showItemInFolder(p);
    return true;
  },

  // Opens a folder in Explorer (created first if needed), like "Show in Finder" on the Mac
  async openFolder(_win, a) {
    const p = checked(a.path);
    await fsp.mkdir(p, { recursive: true });
    const err = await shell.openPath(p);
    if (err) throw new FsError("NotFoundError", err);
    return true;
  },

  // The attachments folder used unless the user picks another: "Library Sources" in the data
  // folder, as on the Mac
  async defaultAttachmentsFolder() {
    const p = path.join(dataDirPath, "Library Sources");
    await fsp.mkdir(p, { recursive: true });
    allowRoot(p);
    return { path: p, name: path.basename(p) };
  },

  // ---- Files ----
  async stat(_win, a) {
    const st = await fsp.stat(checked(a.path));
    return { size: st.size, mtimeMs: st.mtimeMs, kind: st.isDirectory() ? "directory" : "file" };
  },

  // Whole file, unless the caller's cached copy (same size and time) is still current
  async read(_win, a) {
    const p = checked(a.path);
    const st = await fsp.stat(p);
    if (st.isDirectory()) throw new FsError("TypeMismatchError", "The path is a folder");
    const meta = { size: st.size, mtimeMs: st.mtimeMs };
    if (a.ifSize === st.size && a.ifMtime === st.mtimeMs) return { ...meta, unchanged: true };
    if (a.metaOnly) return meta;
    return { ...meta, data: await withRetry(() => fsp.readFile(p)) };
  },

  async readRange(_win, a) {
    const p = checked(a.path);
    const start = Math.max(0, Math.floor(Number(a.start) || 0));
    const end = Math.max(start, Math.floor(Number(a.end) || 0));
    const fh = await fsp.open(p, "r");
    try {
      const buf = Buffer.alloc(end - start);
      let off = 0;
      while (off < buf.length) {
        const { bytesRead } = await fh.read(buf, off, buf.length - off, start + off);
        if (!bytesRead) break;
        off += bytesRead;
      }
      return off === buf.length ? buf : buf.subarray(0, off);
    } finally {
      await fh.close();
    }
  },

  async write(_win, a) {
    const p = checked(a.path);
    const data = a.data == null ? Buffer.alloc(0) : typeof a.data === "string" ? Buffer.from(a.data, "utf8") : Buffer.from(a.data);
    await writeAtomic(p, data);
    const st = await fsp.stat(p);
    return { size: st.size, mtimeMs: st.mtimeMs };
  }
};

function registerNativeFs(dataDir) {
  dataDirPath = dataDir;
  accessFile = path.join(dataDir, "folder-access.json");
  loadAccess();
  ipcMain.handle("cjw:fs", async (e, op, args) => {
    const fn = Object.prototype.hasOwnProperty.call(ops, op) ? ops[op] : null;
    if (!fn) return { error: { name: "NotSupportedError", message: `Unknown file operation: ${op}` } };
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      return { result: await fn(win, args && typeof args === "object" ? args : {}) };
    } catch (err) {
      const mapped = mapNodeError(err);
      return { error: { name: mapped.name, message: mapped.message } };
    }
  });
}

module.exports = { registerNativeFs, allowRoot, isAllowed };

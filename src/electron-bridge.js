// ============================================================================
// CLASSICAL JAPANESE WORKBENCH — WINDOWS APP BRIDGE (Electron)
// ----------------------------------------------------------------------------
// Loaded right after browser-bridge.js, and only by the Windows app (desktop/main.js adds the
// <script> tag when it serves index.html; the single-file HTML builds never include it).
// It takes over the bridge actions the Windows app answers natively and passes every other
// action to the browser implementation, so anything not yet native keeps working as on the web.
// In a plain browser window.cjwNative is absent and this file does nothing.
// ============================================================================

(function () {
  "use strict";

  const native = window.cjwNative;
  if (!native || window.__IS_NATIVE_MAC_APP__) return;
  const handlers = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.workbench;
  if (!handlers || typeof handlers.postMessage !== "function") return;

  window.__CJW_DESKTOP__ = true;
  document.documentElement.classList.add("cjw-desktop", "cjw-windows");

  const browserPost = handlers.postMessage.bind(handlers);

  // --------------------------------------------------------------------------
  // Native folders and files (desktop/native-fs.js)
  // The vault, attachments folder and dictionary code use File System Access handles. These
  // classes behave like the browser's, but read and write through the app: no permission
  // prompts, Windows folder dialogs, and the same files on disk as before.
  // --------------------------------------------------------------------------
  async function fsCall(op, args) {
    const res = await native.fs(op, args);
    if (res && res.error) {
      const name = res.error.name || "UnknownError";
      if (name === "TypeError") throw new TypeError(res.error.message);
      throw new DOMException(res.error.message || name, name);
    }
    return res ? res.result : undefined;
  }

  const MIME_BY_EXT = {
    pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff", heic: "image/heic",
    svg: "image/svg+xml", md: "text/markdown", markdown: "text/markdown", txt: "text/plain",
    json: "application/json", css: "text/css", html: "text/html", zip: "application/zip"
  };
  const extOf = (name) => { const m = /\.([^.]+)$/.exec(String(name || "")); return m ? m[1].toLowerCase() : ""; };
  const mimeOf = (name) => MIME_BY_EXT[extOf(name)] || "";
  const samePath = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

  // Read-on-demand stand-in for File, for dictionaries (.mdx/.mdd can be gigabytes):
  // slice(a, b).arrayBuffer() reads only those bytes, like a file-backed Blob does in the browser.
  class NativeLazyBlob {
    constructor(path, start, end, type) {
      this._path = path;
      this._start = start;
      this._end = end;
      this.type = type || "";
    }
    get size() { return this._end - this._start; }
    slice(start, end, contentType) {
      const n = this.size;
      const rel = (v, d) => (v === undefined ? d : v < 0 ? Math.max(n + v, 0) : Math.min(v, n));
      const s = rel(start, 0);
      const e = Math.max(s, rel(end, n));
      return new NativeLazyBlob(this._path, this._start + s, this._start + e, contentType || "");
    }
    async arrayBuffer() {
      if (!this.size) return new ArrayBuffer(0);
      const u8 = await fsCall("readRange", { path: this._path, start: this._start, end: this._end });
      return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;
    }
    async bytes() { return new Uint8Array(await this.arrayBuffer()); }
    async text() { return new TextDecoder().decode(await this.arrayBuffer()); }
    stream() { return new Blob([]).stream(); /* not used by the dictionary reader */ }
  }
  class NativeLazyFile extends NativeLazyBlob {
    constructor(path, name, size, mtimeMs) {
      super(path, 0, size, mimeOf(name));
      this.name = name;
      this.lastModified = Math.floor(mtimeMs);
      this.webkitRelativePath = "";
    }
  }

  // Recently read files, reused while unchanged on disk (the vault re-checks text.md files often)
  const fileCache = new Map(); // path → { size, mtimeMs, file }
  let fileCacheBytes = 0;
  const FILE_CACHE_MAX = 192 * 1024 * 1024;
  const FILE_CACHE_ITEM_MAX = 24 * 1024 * 1024;
  function cachePut(path, entry) {
    const old = fileCache.get(path);
    if (old) { fileCacheBytes -= old.size; fileCache.delete(path); }
    if (entry.size > FILE_CACHE_ITEM_MAX) return;
    fileCache.set(path, entry);
    fileCacheBytes += entry.size;
    for (const [k, v] of fileCache) {
      if (fileCacheBytes <= FILE_CACHE_MAX) break;
      fileCache.delete(k);
      fileCacheBytes -= v.size;
    }
  }
  const LAZY_EXTS = new Set(["mdx", "mdd"]);

  class NativeHandle {
    constructor(kind, name, path) {
      // Plain fields only: they survive being stored in IndexedDB (see "revive" below)
      this.__cjwNativeHandle = 1;
      this.kind = kind;
      this.name = name;
      this.__path = path;
    }
    async isSameEntry(other) {
      return Boolean(other && other.__cjwNativeHandle && other.kind === this.kind && samePath(other.__path, this.__path));
    }
    async queryPermission() { return fsCall("permission", { path: this.__path }); }
    async requestPermission() { return fsCall("requestPermission", { path: this.__path }); }
    // move(newName) or move(newParentDirectory, newName?)
    async move(a, b) {
      const args = { path: this.__path };
      if (typeof a === "string") args.newName = a;
      else if (a && a.__cjwNativeHandle) { args.destDir = a.__path; if (typeof b === "string") args.newName = b; }
      else throw new TypeError("move() needs a name or a folder handle");
      const r = await fsCall("move", args);
      this.__path = r.path;
      this.name = r.name;
      fileCache.clear();
    }
    async remove(opts) {
      await fsCall("remove", { path: this.__path, recursive: Boolean(opts && opts.recursive) });
      fileCache.clear();
    }
  }

  class NativeFileHandle extends NativeHandle {
    constructor(name, path) { super("file", name, path); }

    async getFile() {
      const path = this.__path;
      if (LAZY_EXTS.has(extOf(this.name))) {
        const st = await fsCall("stat", { path });
        return new NativeLazyFile(path, this.name, st.size, st.mtimeMs);
      }
      const cached = fileCache.get(path);
      const r = await fsCall("read", cached ? { path, ifSize: cached.size, ifMtime: cached.mtimeMs } : { path });
      if (r.unchanged && cached) return cached.file;
      const file = new File([r.data], this.name, { type: mimeOf(this.name), lastModified: Math.floor(r.mtimeMs) });
      cachePut(path, { size: r.size, mtimeMs: r.mtimeMs, file });
      return file;
    }

    async createWritable(opts) {
      const path = this.__path;
      let buf = new Uint8Array(0);
      if (opts && opts.keepExistingData) {
        buf = new Uint8Array(await (await this.getFile()).arrayBuffer());
      }
      let pos = 0;
      let done = false;
      const ensure = (n) => {
        if (n <= buf.length) return;
        const grown = new Uint8Array(n);
        grown.set(buf);
        buf = grown;
      };
      const toBytes = async (d) => {
        if (typeof d === "string") return new TextEncoder().encode(d);
        if (d instanceof ArrayBuffer) return new Uint8Array(d);
        if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
        if (d && typeof d.arrayBuffer === "function") return new Uint8Array(await d.arrayBuffer());
        throw new TypeError("Unsupported data for write()");
      };
      const self = this;
      return {
        async write(chunk) {
          if (done) throw new TypeError("The file was already closed");
          if (chunk && typeof chunk === "object" && typeof chunk.type === "string" && !(chunk instanceof Blob) && !ArrayBuffer.isView(chunk)) {
            if (chunk.type === "seek") { pos = Number(chunk.position) || 0; return; }
            if (chunk.type === "truncate") {
              const n = Number(chunk.size) || 0;
              if (n < buf.length) buf = buf.slice(0, n); else ensure(n);
              if (pos > n) pos = n;
              return;
            }
            if (typeof chunk.position === "number") pos = chunk.position;
            chunk = chunk.data;
          }
          const bytes = await toBytes(chunk);
          ensure(pos + bytes.length);
          buf.set(bytes, pos);
          pos += bytes.length;
        },
        async seek(p) { pos = Number(p) || 0; },
        async truncate(n) { return this.write({ type: "truncate", size: n }); },
        async close() {
          if (done) return;
          done = true;
          const st = await fsCall("write", { path, data: buf });
          const file = new File([buf], self.name, { type: mimeOf(self.name), lastModified: Math.floor(st.mtimeMs) });
          cachePut(path, { size: st.size, mtimeMs: st.mtimeMs, file });
        },
        async abort() { done = true; buf = new Uint8Array(0); }
      };
    }
  }

  class NativeDirectoryHandle extends NativeHandle {
    constructor(name, path) { super("directory", name, path); }

    async getDirectoryHandle(name, opts) {
      const r = await fsCall("child", { path: this.__path, name, kind: "directory", create: Boolean(opts && opts.create) });
      return new NativeDirectoryHandle(r.name, r.path);
    }
    async getFileHandle(name, opts) {
      const r = await fsCall("child", { path: this.__path, name, kind: "file", create: Boolean(opts && opts.create) });
      return new NativeFileHandle(r.name, r.path);
    }
    async removeEntry(name, opts) {
      await fsCall("removeEntry", { path: this.__path, name, recursive: Boolean(opts && opts.recursive) });
      fileCache.clear();
    }
    async resolve(possibleDescendant) {
      if (!possibleDescendant || !possibleDescendant.__cjwNativeHandle) return null;
      const base = String(this.__path).replace(/[\\/]+$/, "");
      const p = String(possibleDescendant.__path);
      if (samePath(p, base)) return [];
      if (!p.toLowerCase().startsWith(base.toLowerCase() + "\\") && !p.toLowerCase().startsWith(base.toLowerCase() + "/")) return null;
      return p.slice(base.length + 1).split(/[\\/]/).filter(Boolean);
    }
    async *entries() {
      const list = await fsCall("list", { path: this.__path });
      const sep = /\\/.test(this.__path) ? "\\" : "/";
      const base = String(this.__path).replace(/[\\/]+$/, "");
      for (const it of list) {
        const p = base + sep + it.name;
        yield [it.name, it.kind === "directory" ? new NativeDirectoryHandle(it.name, p) : new NativeFileHandle(it.name, p)];
      }
    }
    async *keys() { for await (const [name] of this.entries()) yield name; }
    async *values() { for await (const [, h] of this.entries()) yield h; }
    [Symbol.asyncIterator]() { return this.entries(); }
  }

  function reviveHandle(v) {
    return v.kind === "directory" ? new NativeDirectoryHandle(v.name, v.__path) : new NativeFileHandle(v.name, v.__path);
  }

  // Handles are saved in IndexedDB (which keeps only their plain fields); turn them back into
  // working handles whenever they are read again.
  function reviveDeep(v, depth) {
    if (!v || typeof v !== "object" || depth > 6) return v;
    if (v.__cjwNativeHandle && !(v instanceof NativeHandle) && typeof v.__path === "string") return reviveHandle(v);
    const proto = Object.getPrototypeOf(v);
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) v[i] = reviveDeep(v[i], depth + 1);
    } else if (proto === Object.prototype || proto === null) {
      for (const k of Object.keys(v)) v[k] = reviveDeep(v[k], depth + 1);
    }
    return v;
  }
  function patchGetter(proto, prop) {
    const d = proto && Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || typeof d.get !== "function") return;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: d.enumerable,
      get() {
        const v = d.get.call(this);
        return v && typeof v === "object" ? reviveDeep(v, 0) : v;
      }
    });
  }
  patchGetter(window.IDBRequest && IDBRequest.prototype, "result");
  patchGetter(window.IDBCursorWithValue && IDBCursorWithValue.prototype, "value");

  function pickerFilters(types) {
    if (!Array.isArray(types)) return [];
    return types.map(t => {
      const exts = new Set();
      Object.values((t && t.accept) || {}).forEach(list => (Array.isArray(list) ? list : [list]).forEach(e => {
        const x = String(e || "").replace(/^\./, "").trim();
        if (x) exts.add(x);
      }));
      return { name: (t && t.description) || "Files", extensions: Array.from(exts) };
    }).filter(f => f.extensions.length);
  }
  const abortError = () => new DOMException("The user aborted a request.", "AbortError");

  // Folder and file pickers become Windows dialogs
  window.showDirectoryPicker = async function (opts) {
    const o = opts || {};
    const r = await fsCall("pickDirectory", { id: o.id || "", startIn: typeof o.startIn === "string" ? o.startIn : "", mode: o.mode || "read" });
    if (!r) throw abortError();
    return new NativeDirectoryHandle(r.name, r.path);
  };
  window.showOpenFilePicker = async function (opts) {
    const o = opts || {};
    const r = await fsCall("pickFiles", { id: o.id || "", startIn: typeof o.startIn === "string" ? o.startIn : "", multiple: Boolean(o.multiple), filters: pickerFilters(o.types) });
    if (!r || !r.length) throw abortError();
    return r.map(f => new NativeFileHandle(f.name, f.path));
  };
  window.showSaveFilePicker = async function (opts) {
    const o = opts || {};
    const r = await fsCall("pickSaveFile", { id: o.id || "", startIn: typeof o.startIn === "string" ? o.startIn : "", suggestedName: o.suggestedName || "", filters: pickerFilters(o.types) });
    if (!r) throw abortError();
    return new NativeFileHandle(r.name, r.path);
  };
  window.FileSystemHandle = NativeHandle;
  window.FileSystemFileHandle = NativeFileHandle;
  window.FileSystemDirectoryHandle = NativeDirectoryHandle;

  // "Show in Explorer" for a handle (used by the desktop menus)
  window.__cjwRevealHandle = (h) => (h && h.__cjwNativeHandle ? fsCall("reveal", { path: h.__path }) : Promise.resolve(false));

  // Attachments as real files (src/attachments-browser.js uses these when present)
  let defaultFolderPromise = null;
  window.__cjwDesktopFiles = {
    // "Library Sources" in the app's data folder, the attachments folder unless the user picks another
    defaultAttachmentsFolder() {
      if (!defaultFolderPromise) {
        defaultFolderPromise = fsCall("defaultAttachmentsFolder", {}).then(r => new NativeDirectoryHandle(r.name, r.path));
        defaultFolderPromise.catch(() => { defaultFolderPromise = null; });
      }
      return defaultFolderPromise;
    },
    isNative: (h) => Boolean(h && h.__cjwNativeHandle),
    pathOf: (h) => (h && h.__cjwNativeHandle ? h.__path : ""),
    // Selects a file or folder in an Explorer window
    reveal: (h) => fsCall("reveal", { path: h.__path }),
    // Opens a folder (created if missing): root handle + "a/b/c"
    openFolder(root, relDir) {
      const segs = String(relDir || "").split("/").filter(Boolean);
      if (segs.some(s => s === "." || s === ".." || /[\\:*?"<>|]/.test(s))) throw new Error("Invalid folder name");
      const sep = root.__path.includes("\\") ? "\\" : "/";
      const p = [String(root.__path).replace(/[\\/]+$/, ""), ...segs].join(sep);
      return fsCall("openFolder", { path: p });
    }
  };

  // Saves still on their way to disk; the window waits for them before closing.
  const pendingWrites = new Set();
  function track(promise) {
    pendingWrites.add(promise);
    promise.then(() => pendingWrites.delete(promise), () => pendingWrites.delete(promise));
    return promise;
  }

  // Main copy: workbench_state.json / preferences.json in the app's data folder (as on the Mac).
  // An open Library vault still comes first (the browser code reads it); browser storage is the
  // fallback. Browser storage can lag behind when the app quits right after a save, so it is not
  // trusted over the file.
  async function bootPayload(msg) {
      let boot = null;
      try {
        boot = await browserPost(msg);
      } catch (err) {
        console.warn("Browser storage could not be read; using the data folder copy.", err);
      }
      const stored = await native.readStoredState().catch(() => null);
      const prefsJson = (stored && stored.prefsJson) || (boot && boot.prefsJson) || null;
      const vaultOpen = Boolean(window.CJWVault && window.CJWVault.isActive && window.CJWVault.isActive());
      if (vaultOpen && boot && boot.stateJson) return { ...boot, prefsJson };
      if (stored && stored.stateJson) return { stateJson: stored.stateJson, stateFileExists: true, prefsJson };
      if (boot && boot.stateJson) return { ...boot, prefsJson };
      return { stateJson: null, stateFileExists: false, prefsJson };
  }

  const nativeActions = {
    async loadBootData(msg) {
      const result = await bootPayload(msg);
      // Lets automated tests wait until the saved library has reached the interface
      setTimeout(() => { window.__CJW_BOOT_APPLIED__ = true; }, 0);
      return result;
    },

    saveState(msg) {
      return track((async () => {
        const result = await browserPost(msg);
        try {
          await native.writeState(String(msg.json || ""));
        } catch (err) {
          console.error("Could not write workbench_state.json:", err);
        }
        return result;
      })());
    },

    savePrefs(msg) {
      return track((async () => {
        const result = await browserPost(msg);
        try {
          await native.writePrefs(String(msg.json || ""));
        } catch (err) {
          console.error("Could not write preferences.json:", err);
        }
        return result;
      })());
    },

    async backupCorruptState(msg) {
      const fileCopy = await native.snapshotState("corrupt").catch(() => null);
      const browserCopy = await browserPost(msg).catch(() => null);
      return { backupName: (fileCopy && fileCopy.backupName) || (browserCopy && browserCopy.backupName) || null };
    },

    async createPreImportBackup(msg) {
      const fileCopy = await native.snapshotState("pre_import").catch(() => null);
      const browserCopy = await browserPost(msg).catch(() => null);
      return { backupName: (fileCopy && fileCopy.backupName) || (browserCopy && browserCopy.backupName) || null };
    },

    // The data folder (workbench_state.json, Backups) in Explorer, as "Show in Finder" on the Mac
    async revealDataFolder() {
      await native.openDataFolder();
      return { ok: true };
    },

    // A link in a memo: opens in the default browser or mail app
    openExternalLink(msg) {
      return native.openExternalLink(String(msg.url || ""));
    },

    exportFile(msg) {
      return native.exportFile({
        suggestedName: msg.suggestedName,
        fileType: msg.fileType,
        encoding: msg.encoding,
        data: msg.data
      });
    }
  };

  // --------------------------------------------------------------------------
  // AI keys, encrypted by Windows (desktop/ai-keys.js). The browser code keeps a stand-in
  // ("cjwkey-…") where it used to keep the key; the app adds the real key when the request leaves.
  // --------------------------------------------------------------------------
  const LS_AI_KEYS = "cj_workbench_web_ai_keys_v1";
  const LS_AI_CFG = "cj_workbench_web_ai_cfg_v1";
  const isStandIn = (k) => /^cjwkey-[a-z0-9_]+-[a-f0-9]{24}$/.test(String(k || ""));

  // Moves keys saved by earlier versions out of browser storage, once, before any AI action
  const aiKeysSecure = (async () => {
    if (!(await native.aiKeys("available"))) return false;
    const kv = window.__cjwBrowserBridge;
    let keys = kv ? await kv.kvGet("aiKeys") : null;
    if (!keys) { try { keys = JSON.parse(localStorage.getItem(LS_AI_KEYS) || "null"); } catch (_) {} }
    if (keys && typeof keys === "object") {
      let changed = false;
      for (const [provider, key] of Object.entries(keys)) {
        if (typeof key === "string" && key.trim() && !isStandIn(key)) {
          keys[provider] = await native.aiKeys("set", { provider, key });
          changed = true;
        }
      }
      if (changed) {
        if (kv) await kv.kvSet("aiKeys", keys);
        try { localStorage.setItem(LS_AI_KEYS, JSON.stringify(keys)); } catch (_) {}
      }
    }
    let cfg = kv ? await kv.kvGet("aiConfig") : null;
    if (!cfg) { try { cfg = JSON.parse(localStorage.getItem(LS_AI_CFG) || "null"); } catch (_) {} }
    if (cfg && cfg.customBaseURL) await native.aiKeys("setCustomBase", { url: cfg.customBaseURL });
    if (cfg && cfg.cliBridgeURL) window.__cjwSetCliBridgeBase(cfg.cliBridgeURL);
    return true;
  })().catch(err => {
    console.error("AI keys: could not use Windows encryption; keys stay in app storage.", err);
    return false;
  });

  async function withKeyPreviews(payload) {
    if (!payload || !Array.isArray(payload.providers)) return payload;
    const previews = await native.aiKeys("previews").catch(() => ({}));
    payload.providers.forEach(p => {
      if (p && p.hasKey && previews[p.id]) p.maskedKey = previews[p.id].preview;
      // No separate bridge on Windows: the app runs the CLIs itself
      if (p && typeof p.name === "string") p.name = p.name.replace(" (Local CLI Bridge)", " (Local CLI)");
    });
    return payload;
  }

  async function rememberCustomBase(msg) {
    if (msg && typeof msg.customBaseURL === "string" && msg.customBaseURL.trim()) {
      await native.aiKeys("setCustomBase", { url: msg.customBaseURL.trim() });
    }
  }

  Object.assign(nativeActions, {
    async aiGetConfig(msg) {
      await aiKeysSecure;
      return withKeyPreviews(await browserPost(msg));
    },
    async aiSaveKey(msg) {
      const secure = await aiKeysSecure;
      let m = msg;
      if (secure && typeof msg.key === "string" && msg.key.trim() && !isStandIn(msg.key)) {
        m = { ...msg, key: await native.aiKeys("set", { provider: msg.provider, key: msg.key }) };
      }
      await rememberCustomBase(msg);
      return withKeyPreviews(await browserPost(m));
    },
    async aiDeleteKey(msg) {
      if (await aiKeysSecure) await native.aiKeys("delete", { provider: msg.provider });
      return withKeyPreviews(await browserPost(msg));
    },
    async aiUpdatePrefs(msg) {
      await aiKeysSecure;
      await rememberCustomBase(msg);
      if (msg && msg.cliBridgeURL) window.__cjwSetCliBridgeBase(msg.cliBridgeURL);
      return withKeyPreviews(await browserPost(msg));
    },
    async aiFetchModels(msg) { await aiKeysSecure; return browserPost(msg); },
    async aiChat(msg) { await aiKeysSecure; return browserPost(msg); },
    async pdfExtractPages(msg) { await aiKeysSecure; return browserPost(msg); }
  });

  // --------------------------------------------------------------------------
  // Sentence Editor in its own window (same design as the Mac app, see app.js "IS_CW_POPOUT").
  // --------------------------------------------------------------------------
  const IS_EDITOR_WINDOW = Boolean(window.__CJW_EDITOR_POPOUT__);
  window.__CJW_CAN_POPOUT__ = true;
  const popout = (msg) => track(Promise.resolve(native.popout(msg.action, msg)));

  // Main window: open / follow / bring forward / update / close the editor window
  const MAIN_WINDOW_ACTIONS = ["cwPopoutOpen", "cwPopoutFocus", "cwPopoutRaise", "cwPopoutClose", "cwPopoutPushDoc"];
  MAIN_WINDOW_ACTIONS.forEach(a => { nativeActions[a] = popout; });

  if (IS_EDITOR_WINDOW) {
    // The editor window never saves or opens the vault: it starts from the main window's library,
    // and its edits and settings go to the main window, which saves them.
    Object.assign(nativeActions, {
      async loadBootData(msg) {
        const result = await native.popout("loadBootData", {});
        setTimeout(() => { window.__CJW_BOOT_APPLIED__ = true; }, 0);
        return result;
      },
      saveState: () => Promise.resolve({ ok: true }),
      savePrefs: popout,
      backupCorruptState: () => Promise.resolve({ backupName: null }),
      createPreImportBackup: () => Promise.resolve({ backupName: null }),
      updateWindowSubtitle: () => Promise.resolve({ ok: true }),
      cwPopoutReady: popout,
      cwPopoutDocChanged: popout,
      cwPopoutFocusChanged: popout,
      cwPopoutDock: popout
    });
    MAIN_WINDOW_ACTIONS.forEach(a => {
      nativeActions[a] = () => Promise.reject(new Error("Not available in the editor window"));
    });
  }

  handlers.postMessage = function (msg) {
    const fn = msg && typeof msg.action === "string" ? nativeActions[msg.action] : null;
    if (fn) {
      try {
        return Promise.resolve(fn(msg));
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return browserPost(msg);
  };

  // Dictionary order or on/off changed in the other window (mdict-browser.js): show the new list here too
  window.addEventListener("cjw-dict-config-changed", async () => {
    if (typeof dictState === "undefined" || !dictState.loadedList) return; // eslint-disable-line no-undef
    const res = await handlers.postMessage({ action: "dictList" });
    dictState.dictionaries = res.dictionaries; // eslint-disable-line no-undef
    applyDictOrderToViews(); // eslint-disable-line no-undef
  });

  // --------------------------------------------------------------------------
  // Asks for one line of text, like prompt(), which Electron doesn't have.
  // Resolves to the text, or null if cancelled.
  // --------------------------------------------------------------------------
  window.__cjwAskText = (message, value) => new Promise(resolve => {
    const el = document.createElement("div");
    el.className = "modal-backdrop open";
    el.id = "cjwAskText";
    el.innerHTML = `
      <form class="modal-card" style="width:min(460px,94vw);" role="dialog" aria-modal="true">
        <div class="modal-body">
          <label for="cjwAskTextInput"></label>
          <input type="text" id="cjwAskTextInput" class="pdf-dest-select" spellcheck="false" autocomplete="off">
          <div style="display:flex;justify-content:flex-end;gap:8px;">
            <button type="button" class="btn">Cancel</button>
            <button type="submit" class="btn active">OK</button>
          </div>
        </div>
      </form>`;
    const input = el.querySelector("input");
    const done = (answer) => { el.remove(); resolve(answer); };
    el.querySelector("label").textContent = message;
    input.value = value || "";
    el.querySelector("button").onclick = () => done(null);
    el.querySelector("form").onsubmit = (ev) => { ev.preventDefault(); done(input.value); };
    el.onkeydown = (ev) => { ev.stopPropagation(); if (ev.key === "Escape") done(null); };
    document.body.appendChild(el);
    input.focus();
    input.select();
  });

  // --------------------------------------------------------------------------
  // Network: requests to other sites (AI providers, Ollama, local helpers) go through the app,
  // which is not bound by the browser's cross-site (CORS) rules. Script libraries from the
  // public CDNs load normally.
  // --------------------------------------------------------------------------
  const pageFetch = window.fetch.bind(window);
  const DIRECT_HOSTS = /(^|\.)(cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)$/i;
  let reqCounter = 0;

  function shouldProxy(url) {
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    if (url.origin === window.location.origin) return false;
    return !DIRECT_HOSTS.test(url.hostname);
  }

  async function bodyToTransferable(body) {
    if (body == null) return null;
    if (typeof body === "string") return body;
    if (body instanceof URLSearchParams) return body.toString();
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
    return undefined; // FormData, streams: not supported through the app
  }

  function headersToObject(h) {
    const out = {};
    if (!h) return out;
    new Headers(h).forEach((v, k) => { out[k] = v; });
    return out;
  }

  // Local CLI agents: the interface talks to "the CLI bridge" (http://localhost:8787 by default);
  // the app answers those requests itself (desktop/cli-agents.js), so no helper script is needed.
  let cliBridgeBase = "http://localhost:8787";
  const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
  function cliBridgePath(url) {
    let base;
    try { base = new URL(cliBridgeBase); } catch (_) { return null; }
    if (!LOOPBACK.has(url.hostname) || !LOOPBACK.has(base.hostname)) return null;
    if ((url.port || "80") !== (base.port || "80")) return null;
    const prefix = base.pathname.replace(/\/+$/, "");
    if (prefix && !url.pathname.startsWith(prefix + "/")) return null;
    const rest = url.pathname.slice(prefix.length) || "/";
    return ["/", "/health", "/models", "/chat", "/cancel"].includes(rest) ? rest : null;
  }
  window.__cjwSetCliBridgeBase = (u) => { if (typeof u === "string" && u.trim()) cliBridgeBase = u.trim(); };

  async function answerCliBridge(url, path, method, rawBody, signal) {
    let body = null;
    if (typeof rawBody === "string" && rawBody) { try { body = JSON.parse(rawBody); } catch (_) {} }
    const query = {};
    url.searchParams.forEach((v, k) => { query[k] = v; });
    const call = native.cliAgent({ method: String(method || "GET").toUpperCase(), path, query, body });
    const res = await (signal
      ? Promise.race([call, new Promise((_, rej) => {
          if (signal.aborted) rej(new DOMException("The operation was aborted.", "AbortError"));
          signal.addEventListener("abort", () => rej(new DOMException("The operation was aborted.", "AbortError")), { once: true });
        })])
      : call);
    return new Response(JSON.stringify(res.json), { status: res.status, headers: { "Content-Type": "application/json" } });
  }

  window.fetch = async function (input, init) {
    let url;
    try {
      url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    } catch (_) {
      return pageFetch(input, init);
    }
    const cliPath = cliBridgePath(url);
    if (cliPath) {
      const o = init || {};
      return answerCliBridge(url, cliPath, o.method || (input instanceof Request ? input.method : "GET"),
        typeof o.body === "string" ? o.body : (input instanceof Request ? await input.clone().text() : ""), o.signal || null);
    }
    if (!shouldProxy(url)) return pageFetch(input, init);

    const opts = init || {};
    let method = opts.method || (input instanceof Request ? input.method : "GET");
    let headers = headersToObject(opts.headers || (input instanceof Request ? input.headers : null));
    let rawBody = opts.body;
    if (rawBody === undefined && input instanceof Request && !/^(GET|HEAD)$/i.test(method)) {
      rawBody = await input.clone().arrayBuffer();
    }
    const body = await bodyToTransferable(rawBody);
    if (body === undefined) return pageFetch(input, init);
    const signal = opts.signal || (input instanceof Request ? input.signal : null);
    if (signal && signal.aborted) throw new DOMException("The operation was aborted.", "AbortError");

    const reqId = `r${Date.now().toString(36)}_${++reqCounter}`;
    let onAbort = null;
    const abortPromise = new Promise((_, reject) => {
      if (!signal) return;
      onAbort = () => {
        native.httpAbort(reqId).catch(() => {});
        reject(new DOMException("The operation was aborted.", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const res = await Promise.race([
        native.httpFetch(reqId, { url: url.toString(), method: String(method).toUpperCase(), headers, body }),
        abortPromise
      ]);
      if (!res || res.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      const nullBody = [101, 103, 204, 205, 304].includes(res.status) || String(method).toUpperCase() === "HEAD";
      const respHeaders = new Headers();
      for (const [k, v] of res.headers || []) {
        try { respHeaders.append(k, v); } catch (_) {}
      }
      return new Response(nullBody ? null : res.body, {
        status: res.status,
        statusText: res.statusText || "",
        headers: respHeaders
      });
    } catch (err) {
      if (err && err.name === "AbortError") throw err;
      // Same kind of error the page would see from a failed fetch
      throw new TypeError(`Failed to fetch: ${(err && err.message) || err}`);
    } finally {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  };

  // --------------------------------------------------------------------------
  // Keyboard shortcuts from the Windows menus (desktop/main.js buildMenu) that the shared interface
  // doesn't handle itself: the Mac's ⌘ shortcuts with Ctrl. The menus only display them.
  // --------------------------------------------------------------------------
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || !e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const code = e.code || "";
    const run = (fn, ...args) => {
      e.preventDefault();
      if (typeof window[fn] === "function") window[fn](...args);
    };
    if (code === "KeyW" && !e.shiftKey) { e.preventDefault(); window.close(); return; }
    if (window.__CJW_EDITOR_POPOUT__) return; // the Sentence Editor window: the rest act on the main window's library
    if (!e.shiftKey) {
      if (code === "Digit1") return run("setStageView", "primary");
      if (code === "Digit2") return run("setStageView", "kakikudashi");
      if (code === "Digit3") return run("toggleEnglishProductPane");
      if (code === "Digit4") return run("toggleSourceViewerPane");
      if (code === "KeyN") return run("openNewDocModal", "");
      if (code === "Digit0" || code === "Numpad0") return run("resetAllFontSizes");
      if (code === "Minus" || code === "NumpadSubtract") return run("adjustFontSize", -1.5);
    }
    if (code === "Equal" || code === "NumpadAdd") return run("adjustFontSize", 1.5); // Ctrl+= and Ctrl++
    if (e.shiftKey) {
      if (code === "KeyN") return run("openFolderModal", "create", "");
      if (code === "KeyR") return run("openRawTextModal");
      if (code === "KeyL") return run("revealLibrarySourcesRootInFinder");
    }
  });

  // --------------------------------------------------------------------------
  // Closing the window: write the edit in progress, wait for every save to finish.
  // --------------------------------------------------------------------------
  native.setBeforeCloseHandler(async () => {
    // Preferences are saved 150 ms after the last change; give a just-made change time to queue
    await new Promise(r => setTimeout(r, 200));
    if (typeof window.flushLocalStateSaveNow === "function") window.flushLocalStateSaveNow();
    if (window.CJWVault && typeof window.CJWVault.flushNow === "function" && window.CJWVault.isActive && window.CJWVault.isActive()) {
      try { await window.CJWVault.flushNow(); } catch (err) { console.error("Vault flush failed:", err); }
    }
    while (pendingWrites.size) {
      await Promise.allSettled(Array.from(pendingWrites));
    }
  });
})();

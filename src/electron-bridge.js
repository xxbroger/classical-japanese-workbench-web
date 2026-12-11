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
  // Sentence Editor in its own window (same design as the Mac app, see app.js "IS_CW_POPOUT").
  // --------------------------------------------------------------------------
  const IS_EDITOR_WINDOW = Boolean(window.__CJW_EDITOR_POPOUT__);
  window.__CJW_CAN_POPOUT__ = true;
  const popout = (msg) => track(Promise.resolve(native.popout(msg.action, msg)));

  // Main window: open / follow / update / close the editor window
  ["cwPopoutOpen", "cwPopoutFocus", "cwPopoutClose", "cwPopoutPushDoc"].forEach(a => { nativeActions[a] = popout; });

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
    ["cwPopoutOpen", "cwPopoutFocus", "cwPopoutClose", "cwPopoutPushDoc"].forEach(a => {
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

  window.fetch = async function (input, init) {
    let url;
    try {
      url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    } catch (_) {
      return pageFetch(input, init);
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

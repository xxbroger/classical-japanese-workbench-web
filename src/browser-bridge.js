// ============================================================================
// CLASSICAL JAPANESE WORKBENCH — CROSS-PLATFORM BROWSER BRIDGE SHIM
// ----------------------------------------------------------------------------
// Drop-in browser replacement for macOS WKWebView `window.webkit.messageHandlers.workbench`.
// Provides:
//   1. Persistent IndexedDB workspace storage + rolling safety snapshots
//      + optional File System Access API live `.json` file sync
//   2. Browser Blob downloads (.docx, .md, .json) & FileReader / drag-drop imports
//   3. Delegation to CJWMDictEngine (in-browser .mdx / .mdd offline dictionaries)
//   4. Direct browser BYOK multi-provider AI client (Gemini, Claude, OpenAI,
//      OpenRouter, DeepSeek, xAI Grok, Custom/Ollama) with AbortController
//   5. Client-side PDF page rendering & CJK text extraction via pdf.js (file:// safe)
//   6. Cross-OS keyboard shortcuts & automatic Windows/Linux shortcut badge labels
// ============================================================================

(function () {
  "use strict";

  // Do not override if running inside the native macOS WKWebView host
  if (window.__IS_NATIVE_MAC_APP__) return;

  const WS_DB_NAME = "CJW_Web_Workspace_DB_v1";
  const STORE_KV = "kv";
  const STORE_SNAPSHOTS = "snapshots";
  const MAX_SNAPSHOTS = 20;

  const LS_STATE_KEY = "cj_workbench_mac_local_v1";
  const LS_PREFS_KEY = "cj_workbench_mac_prefs_v1";
  const LS_AI_CFG_KEY = "cj_workbench_web_ai_cfg_v1";
  const LS_AI_KEYS_KEY = "cj_workbench_web_ai_keys_v1";

  // --------------------------------------------------------------------------
  // 1. INDEXEDDB HELPERS (WITH IN-MEMORY & LOCALSTORAGE FALLBACK)
  // --------------------------------------------------------------------------
  let wsDbPromise = null;
  const memKV = new Map();

  function openWorkspaceDB() {
    if (wsDbPromise) return wsDbPromise;
    wsDbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const req = indexedDB.open(WS_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_KV)) {
          db.createObjectStore(STORE_KV);
        }
        if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
          db.createObjectStore(STORE_SNAPSHOTS, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        wsDbPromise = null;
        reject(req.error);
      };
    });
    return wsDbPromise;
  }

  async function kvGet(key) {
    try {
      const db = await openWorkspaceDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_KV, "readonly");
        const req = tx.objectStore(STORE_KV).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } catch (_) {
      return memKV.get(key);
    }
  }

  async function kvSet(key, value) {
    memKV.set(key, value);
    try {
      const db = await openWorkspaceDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_KV, "readwrite");
        tx.objectStore(STORE_KV).put(value, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function kvDelete(key) {
    memKV.delete(key);
    try {
      const db = await openWorkspaceDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_KV, "readwrite");
        tx.objectStore(STORE_KV).delete(key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {}
  }

  async function listSnapshots() {
    try {
      const db = await openWorkspaceDB();
      const all = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_SNAPSHOTS, "readonly");
        const req = tx.objectStore(STORE_SNAPSHOTS).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      return all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    } catch (_) {
      return [];
    }
  }

  async function createSnapshot(kindLabel) {
    const currentJson = (await kvGet("stateJson")) || safeLocalStorageGet(LS_STATE_KEY);
    if (!currentJson) return "";
    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const id = `snap_${now.getTime()}_${Math.random().toString(36).slice(2, 6)}`;
    const name = `${kindLabel || "snapshot"}_${stamp}.json`;
    let docCount = 0;
    try {
      const parsed = JSON.parse(currentJson);
      if (parsed && Array.isArray(parsed.corpus)) docCount = parsed.corpus.length;
    } catch (_) {}

    const record = {
      id,
      name,
      kind: kindLabel || "Manual Snapshot",
      createdAt: now.getTime(),
      sizeBytes: currentJson.length,
      docCount,
      json: currentJson
    };

    try {
      const db = await openWorkspaceDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_SNAPSHOTS, "readwrite");
        tx.objectStore(STORE_SNAPSHOTS).put(record);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
      const existing = await listSnapshots();
      if (existing.length > MAX_SNAPSHOTS) {
        const stale = existing.slice(MAX_SNAPSHOTS);
        for (const s of stale) {
          await deleteSnapshotById(s.id);
        }
      }
    } catch (err) {
      console.warn("Could not save snapshot in IndexedDB:", err);
    }
    return name;
  }

  async function deleteSnapshotById(id) {
    try {
      const db = await openWorkspaceDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_SNAPSHOTS, "readwrite");
        tx.objectStore(STORE_SNAPSHOTS).delete(id);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {}
  }

  function safeLocalStorageGet(key) {
    try {
      return localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function safeLocalStorageSet(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch (_) {}
  }

  // --------------------------------------------------------------------------
  // 2. OPTIONAL LIVE LOCAL .JSON WORKSPACE FILE SYNC (CHROMIUM FILE SYSTEM API)
  // --------------------------------------------------------------------------
  let linkedFileHandle = null;
  let linkedFileNeedsPerm = false;
  let linkedFileWriteTimer = null;
  let lastSavedAtMs = 0;

  async function initLinkedWorkspaceFile() {
    try {
      const handle = await kvGet("linkedWorkspaceHandle");
      if (!handle || typeof handle.queryPermission !== "function") return null;
      linkedFileHandle = handle;
      const perm = await handle.queryPermission({ mode: "readwrite" });
      if (perm === "granted") {
        linkedFileNeedsPerm = false;
        const file = await handle.getFile();
        const text = await file.text();
        if (text && text.trim().startsWith("{")) {
          return text;
        }
      } else {
        linkedFileNeedsPerm = true;
      }
    } catch (err) {
      console.warn("Linked workspace file init warning:", err);
    }
    return null;
  }

  function scheduleLinkedFileWrite(jsonStr) {
    if (!linkedFileHandle || linkedFileNeedsPerm) return;
    if (linkedFileWriteTimer) clearTimeout(linkedFileWriteTimer);
    linkedFileWriteTimer = setTimeout(async () => {
      linkedFileWriteTimer = null;
      try {
        const perm = await linkedFileHandle.queryPermission({ mode: "readwrite" });
        if (perm !== "granted") {
          linkedFileNeedsPerm = true;
          return;
        }
        const writable = await linkedFileHandle.createWritable();
        await writable.write(jsonStr);
        await writable.close();
      } catch (err) {
        console.warn("Failed auto-writing to linked .json file:", err);
      }
    }, 300);
  }

  // --------------------------------------------------------------------------
  // 3. FILE DOWNLOAD & IMPORT PICKERS
  // --------------------------------------------------------------------------
  function base64ToUint8Array(b64) {
    const clean = String(b64 || "").replace(/\s+/g, "");
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  function mimeForExportType(fileType) {
    switch (fileType) {
      case "docx":
        return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      case "md":
        return "text/markdown;charset=utf-8";
      case "json":
        return "application/json;charset=utf-8";
      default:
        return "application/octet-stream";
    }
  }

  function triggerBlobDownload(blob, suggestedName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = suggestedName || "export.txt";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 8000);
  }

  async function handleBrowserExportFile(body) {
    const suggestedName = body.suggestedName || "export.txt";
    const fileType = body.fileType || "txt";
    const encoding = body.encoding || "utf8";
    const payload = body.data || "";
    const mime = mimeForExportType(fileType);

    const blob = encoding === "base64"
      ? new Blob([base64ToUint8Array(payload)], { type: mime })
      : new Blob([String(payload)], { type: mime });

    triggerBlobDownload(blob, suggestedName);
    return { saved: true, path: suggestedName };
  }

  function pickTextFileViaInput(acceptAttr) {
    return new Promise((resolve) => {
      const inp = document.createElement("input");
      inp.type = "file";
      inp.accept = acceptAttr;
      inp.style.display = "none";
      document.body.appendChild(inp);

      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        inp.remove();
        resolve(res);
      };

      inp.addEventListener("change", () => {
        const file = inp.files && inp.files[0];
        if (!file) {
          finish({ loaded: false });
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          finish({
            loaded: true,
            filename: file.name,
            content: String(reader.result || "")
          });
        };
        reader.onerror = () => finish({ loaded: false });
        reader.readAsText(file, "utf-8");
      });
      inp.addEventListener("cancel", () => finish({ loaded: false }));
      window.addEventListener("focus", () => {
        setTimeout(() => {
          if (!settled && (!inp.files || !inp.files.length)) {
            finish({ loaded: false });
          }
        }, 650);
      }, { once: true });

      inp.click();
    });
  }

  // --------------------------------------------------------------------------
  // 4. BROWSER STORAGE, SNAPSHOTS & LOCAL FILE SYNC MODAL (`revealDataFolder`)
  // --------------------------------------------------------------------------
  function escHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function ensureStorageModalDOM() {
    let modal = document.getElementById("cjwBrowserStorageModal");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "cjwBrowserStorageModal";
    modal.className = "modal-backdrop";
    modal.addEventListener("click", (ev) => {
      if (ev.target === modal) closeBrowserStorageModal();
    });
    modal.innerHTML = `
      <div class="modal-card" style="width:min(660px,95vw);max-height:86vh;display:flex;flex-direction:column;">
        <div class="modal-head">
          <span>Browser Storage, Snapshots &amp; File Sync</span>
          <button type="button" class="cw-btn" onclick="window.__cjwCloseStorageModal()">✕</button>
        </div>
        <div class="modal-body" id="cjwBrowserStorageModalBody" style="overflow-y:auto;"></div>
      </div>
    `;
    document.body.appendChild(modal);
    return modal;
  }

  async function renderBrowserStorageModal() {
    const modal = ensureStorageModalDOM();
    const body = document.getElementById("cjwBrowserStorageModalBody");
    if (!body) return;

    const currentJson = (typeof state !== "undefined" && state)
      ? JSON.stringify(state)
      : ((await kvGet("stateJson")) || "");
    const docCount = (typeof state !== "undefined" && state && Array.isArray(state.corpus))
      ? state.corpus.length
      : 0;
    const byteSize = new Blob([currentJson]).size;
    const savedAt = lastSavedAtMs || (await kvGet("lastSavedAt")) || 0;
    const savedStr = savedAt ? new Date(savedAt).toLocaleString() : "Auto-saved on edit";

    let persisted = false;
    if (navigator.storage && typeof navigator.storage.persisted === "function") {
      try { persisted = await navigator.storage.persisted(); } catch (_) {}
    }

    const supportsFSA = typeof window.showSaveFilePicker === "function" && typeof window.showOpenFilePicker === "function";
    const snapshots = await listSnapshots();

    let syncRowHtml = "";
    if (supportsFSA) {
      if (linkedFileHandle) {
        syncRowHtml = `
          <div class="settings-card-row">
            <div>
              <strong>Linked Local File: <code>${escHtml(linkedFileHandle.name)}</code></strong>
              <div class="settings-card-sub">
                ${linkedFileNeedsPerm
                  ? "Read/write permission needs re-approval for this browser session."
                  : "Every edit automatically syncs to this local .json file on disk."}
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${linkedFileNeedsPerm
                ? `<button type="button" class="btn btn-sm active" onclick="window.__cjwReconnectLinkedFile()">Grant Sync Access</button>`
                : `<button type="button" class="btn btn-sm" onclick="window.__cjwFlushToLinkedFileNow()">Sync Now</button>`}
              <button type="button" class="btn btn-sm" onclick="window.__cjwUnlinkWorkspaceFile()">Unlink</button>
            </div>
          </div>
        `;
      } else {
        syncRowHtml = `
          <div class="settings-card-row">
            <div>
              <strong>Live Local <code>.json</code> File Sync (Optional)</strong>
              <div class="settings-card-sub">Mirror your workspace automatically to a file in OneDrive, iCloud Drive, Dropbox, or Desktop</div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn btn-sm" onclick="window.__cjwCreateLinkedFile()">Create Synced .json…</button>
              <button type="button" class="btn btn-sm" onclick="window.__cjwOpenLinkedFile()">Link Existing .json…</button>
            </div>
          </div>
        `;
      }
    } else {
      syncRowHtml = `
        <div class="settings-card-row">
          <div>
            <strong>Portable <code>.json</code> Backups</strong>
            <div class="settings-card-sub">Use <strong>Save Full Backup (.json)</strong> anytime to keep an external copy in OneDrive, iCloud, or Git</div>
          </div>
          <button type="button" class="btn btn-sm active" onclick="if(window.exportJsonBackup) exportJsonBackup();">Download .json Backup</button>
        </div>
      `;
    }

    const snapListHtml = snapshots.length
      ? snapshots.map(s => `
          <div class="settings-card-row" style="padding:8px 12px;">
            <div style="min-width:0;">
              <div style="font-size:12.5px;font-weight:600;">${escHtml(s.kind)} · ${new Date(s.createdAt).toLocaleString()}</div>
              <div class="settings-card-sub">${s.docCount || 0} texts · ${formatBytes(s.sizeBytes)}</div>
            </div>
            <div style="display:inline-flex;gap:5px;flex-shrink:0;">
              <button type="button" class="btn btn-sm" onclick="window.__cjwDownloadSnapshot('${escHtml(s.id)}')">Download</button>
              <button type="button" class="btn btn-sm active" onclick="window.__cjwRestoreSnapshot('${escHtml(s.id)}')">Restore</button>
              <button type="button" class="btn btn-sm" onclick="window.__cjwDeleteSnapshot('${escHtml(s.id)}')" title="Delete snapshot">✕</button>
            </div>
          </div>
        `).join("")
      : `<div class="settings-card-row"><span style="font-size:12px;color:var(--ink-muted);">No snapshots recorded yet. Snapshots are saved automatically before importing backups, or click <strong>+ Snapshot Now</strong>.</span></div>`;

    body.innerHTML = `
      <div class="settings-section-title" style="margin-top:0;">Local Browser Storage Status</div>
      <div class="settings-card-group">
        <div class="settings-card-row">
          <div>
            <strong>IndexedDB Workspace (${docCount} ${docCount === 1 ? "text" : "texts"} · ${formatBytes(byteSize)})</strong>
            <div class="settings-card-sub">Last saved: ${escHtml(savedStr)} · Private to this browser on your device</div>
          </div>
          <div style="display:flex;gap:6px;align-items:center;">
            ${persisted
              ? `<span class="ai-key-pill is-ok">Persistent Storage Active</span>`
              : `<button type="button" class="btn btn-sm" onclick="window.__cjwRequestPersistentStorage()">Protect from Browser Eviction</button>`}
            <button type="button" class="btn btn-sm active" onclick="if(window.exportJsonBackup) exportJsonBackup();">Save Backup (.json)</button>
          </div>
        </div>
        ${syncRowHtml}
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;margin:14px 0 6px;">
        <div class="settings-section-title" style="margin:0;">Safety Snapshots (Rolling Max ${MAX_SNAPSHOTS})</div>
        <button type="button" class="btn btn-sm" onclick="window.__cjwTakeManualSnapshot()">+ Snapshot Now</button>
      </div>
      <div class="settings-card-group">
        ${snapListHtml}
      </div>
    `;

    modal.classList.add("open");
  }

  function closeBrowserStorageModal() {
    const modal = document.getElementById("cjwBrowserStorageModal");
    if (modal) modal.classList.remove("open");
  }

  window.__cjwCloseStorageModal = closeBrowserStorageModal;

  window.__cjwRequestPersistentStorage = async function () {
    if (navigator.storage && typeof navigator.storage.persist === "function") {
      try { await navigator.storage.persist(); } catch (_) {}
    }
    renderBrowserStorageModal();
  };

  window.__cjwTakeManualSnapshot = async function () {
    if (typeof flushLocalStateSaveNow === "function") flushLocalStateSaveNow();
    if (typeof state !== "undefined" && state) {
      await kvSet("stateJson", JSON.stringify(state));
    }
    await createSnapshot("Manual Snapshot");
    renderBrowserStorageModal();
  };

  window.__cjwDownloadSnapshot = async function (id) {
    const snaps = await listSnapshots();
    const hit = snaps.find(s => s.id === id);
    if (!hit || !hit.json) return;
    triggerBlobDownload(new Blob([hit.json], { type: "application/json;charset=utf-8" }), hit.name || "snapshot.json");
  };

  window.__cjwRestoreSnapshot = async function (id) {
    const snaps = await listSnapshots();
    const hit = snaps.find(s => s.id === id);
    if (!hit || !hit.json) return;
    closeBrowserStorageModal();
    if (typeof window.applyImportedJsonString === "function") {
      await window.applyImportedJsonString(hit.json);
    }
  };

  window.__cjwDeleteSnapshot = async function (id) {
    await deleteSnapshotById(id);
    renderBrowserStorageModal();
  };

  window.__cjwCreateLinkedFile = async function () {
    try {
      const stamp = new Date().toISOString().slice(0, 10);
      const handle = await window.showSaveFilePicker({
        suggestedName: `workbench_state_${stamp}.json`,
        types: [{ description: "Workbench JSON", accept: { "application/json": [".json"] } }]
      });
      linkedFileHandle = handle;
      linkedFileNeedsPerm = false;
      await kvSet("linkedWorkspaceHandle", handle);
      const jsonStr = (typeof state !== "undefined" && state) ? JSON.stringify(state, null, 2) : ((await kvGet("stateJson")) || "{}");
      const writable = await handle.createWritable();
      await writable.write(jsonStr);
      await writable.close();
      renderBrowserStorageModal();
    } catch (err) {
      if (err && err.name !== "AbortError") {
        alert("Could not create synced file: " + (err.message || err));
      }
    }
  };

  window.__cjwOpenLinkedFile = async function () {
    try {
      const [handle] = await window.showOpenFilePicker({
        multiple: false,
        types: [{ description: "Workbench JSON", accept: { "application/json": [".json"] } }]
      });
      if (!handle) return;
      const perm = await handle.requestPermission({ mode: "readwrite" });
      linkedFileHandle = handle;
      linkedFileNeedsPerm = perm !== "granted";
      await kvSet("linkedWorkspaceHandle", handle);
      const file = await handle.getFile();
      const text = await file.text();
      if (text && text.trim().startsWith("{") && typeof window.applyImportedJsonString === "function") {
        await window.applyImportedJsonString(text);
      }
      renderBrowserStorageModal();
    } catch (err) {
      if (err && err.name !== "AbortError") {
        alert("Could not link JSON file: " + (err.message || err));
      }
    }
  };

  window.__cjwReconnectLinkedFile = async function () {
    if (!linkedFileHandle) return;
    try {
      const perm = await linkedFileHandle.requestPermission({ mode: "readwrite" });
      linkedFileNeedsPerm = perm !== "granted";
      if (!linkedFileNeedsPerm && typeof state !== "undefined" && state) {
        scheduleLinkedFileWrite(JSON.stringify(state, null, 2));
      }
      renderBrowserStorageModal();
    } catch (_) {}
  };

  window.__cjwFlushToLinkedFileNow = async function () {
    if (!linkedFileHandle) return;
    try {
      const perm = await linkedFileHandle.requestPermission({ mode: "readwrite" });
      if (perm !== "granted") return;
      linkedFileNeedsPerm = false;
      const jsonStr = (typeof state !== "undefined" && state) ? JSON.stringify(state, null, 2) : "{}";
      const writable = await linkedFileHandle.createWritable();
      await writable.write(jsonStr);
      await writable.close();
      lastSavedAtMs = Date.now();
      renderBrowserStorageModal();
    } catch (err) {
      alert("Sync failed: " + (err.message || err));
    }
  };

  window.__cjwUnlinkWorkspaceFile = async function () {
    linkedFileHandle = null;
    linkedFileNeedsPerm = false;
    await kvDelete("linkedWorkspaceHandle");
    renderBrowserStorageModal();
  };

  // --------------------------------------------------------------------------
  // 5. MULTI-PROVIDER BROWSER AI ENGINE (DIRECT-FETCH + LOCAL CLI BRIDGE)
  // --------------------------------------------------------------------------
  const LOCAL_CLI_PROVIDER_IDS = new Set(["antigravity", "claude_code", "codex"]);
  const DEFAULT_CLI_BRIDGE_URL = "http://localhost:8787";

  const AI_PROVIDERS = [
    {
      id: "antigravity",
      name: "Google Antigravity (Local CLI Bridge)",
      requiresKey: false,
      isLocalCli: true,
      cliCommand: "agy",
      defaultModel: "auto",
      presetModels: [
        "auto",
        "gemini-2.5-pro",
        "gemini-2.5-flash"
      ],
      defaultBaseURL: DEFAULT_CLI_BRIDGE_URL,
      supportsVision: true
    },
    {
      id: "claude_code",
      name: "Claude Code (Local CLI Bridge)",
      requiresKey: false,
      isLocalCli: true,
      cliCommand: "claude",
      defaultModel: "sonnet",
      presetModels: [
        "sonnet",
        "opus",
        "haiku"
      ],
      defaultBaseURL: DEFAULT_CLI_BRIDGE_URL,
      supportsVision: true
    },
    {
      id: "codex",
      name: "OpenAI Codex (Local CLI Bridge)",
      requiresKey: false,
      isLocalCli: true,
      cliCommand: "codex",
      defaultModel: "default",
      presetModels: [
        "default",
        "gpt-5",
        "o3"
      ],
      defaultBaseURL: DEFAULT_CLI_BRIDGE_URL,
      supportsVision: true
    },
    {
      id: "gemini",
      name: "Google Gemini",
      requiresKey: true,
      defaultModel: "gemini-3.6-flash",
      presetModels: [
        "gemini-3.8-flash",
        "gemini-3.6-flash",
        "gemini-3.5-flash-lite",
        "gemini-2.5-pro",
        "gemini-2.5-flash"
      ],
      defaultBaseURL: "https://generativelanguage.googleapis.com/v1beta",
      supportsVision: true
    },
    {
      id: "anthropic",
      name: "Anthropic Claude",
      requiresKey: true,
      defaultModel: "claude-sonnet-5-5",
      presetModels: [
        "claude-sonnet-5-5",
        "claude-opus-5-5",
        "claude-opus-4-6",
        "claude-haiku-4-5-20251001"
      ],
      defaultBaseURL: "https://api.anthropic.com/v1",
      supportsVision: true
    },
    {
      id: "openai",
      name: "OpenAI",
      requiresKey: true,
      defaultModel: "gpt-6.2-sol",
      presetModels: [
        "gpt-6.2-astra",
        "gpt-6.2-sol",
        "gpt-5",
        "gpt-4.1",
        "gpt-4.1-mini"
      ],
      defaultBaseURL: "https://api.openai.com/v1",
      supportsVision: true
    },
    {
      id: "openrouter",
      name: "OpenRouter",
      requiresKey: true,
      defaultModel: "anthropic/claude-sonnet-5.5",
      presetModels: [
        "anthropic/claude-sonnet-5.5",
        "google/gemini-3.6-flash",
        "openai/gpt-6.2-sol",
        "deepseek/deepseek-flash"
      ],
      defaultBaseURL: "https://openrouter.ai/api/v1",
      supportsVision: true
    },
    {
      id: "deepseek",
      name: "DeepSeek",
      requiresKey: true,
      defaultModel: "deepseek-flash",
      presetModels: [
        "deepseek-flash",
        "deepseek-chat",
        "deepseek-reasoner"
      ],
      defaultBaseURL: "https://api.deepseek.com",
      supportsVision: false
    },
    {
      id: "xai",
      name: "xAI Grok",
      requiresKey: true,
      defaultModel: "grok-4.7",
      presetModels: [
        "grok-4.7",
        "grok-4.6"
      ],
      defaultBaseURL: "https://api.x.ai/v1",
      supportsVision: true
    },
    {
      id: "custom",
      name: "Custom / Ollama (OpenAI-Compatible)",
      requiresKey: false,
      defaultModel: "qwen2.5:14b",
      presetModels: [
        "qwen2.5:14b",
        "llama3.3:latest",
        "gemma3:27b"
      ],
      defaultBaseURL: "http://localhost:11434/v1",
      supportsVision: true
    }
  ];

  let aiConfigCache = null;
  let aiKeysCache = null;
  const activeAbortControllers = new Set();

  async function ensureAiStoreLoaded() {
    if (!aiConfigCache) {
      let saved = await kvGet("aiConfig");
      if (!saved) {
        const ls = safeLocalStorageGet(LS_AI_CFG_KEY);
        if (ls) {
          try { saved = JSON.parse(ls); } catch (_) {}
        }
      }
      const defaults = {};
      for (const p of AI_PROVIDERS) defaults[p.id] = p.defaultModel;
      aiConfigCache = {
        activeProvider: (saved && saved.activeProvider && AI_PROVIDERS.some(p => p.id === saved.activeProvider))
          ? saved.activeProvider
          : "gemini",
        selectedModels: { ...defaults, ...((saved && saved.selectedModels) || {}) },
        customBaseURL: (saved && saved.customBaseURL) ? saved.customBaseURL : "http://localhost:11434/v1",
        cliBridgeURL: (saved && saved.cliBridgeURL) ? saved.cliBridgeURL : DEFAULT_CLI_BRIDGE_URL,
        cliPaths: {
          antigravity: (saved && saved.cliPaths && saved.cliPaths.antigravity) || "",
          claude_code: (saved && saved.cliPaths && saved.cliPaths.claude_code) || "",
          codex: (saved && saved.cliPaths && saved.cliPaths.codex) || ""
        }
      };
    }
    if (!aiKeysCache) {
      let keys = await kvGet("aiKeys");
      if (!keys) {
        const ls = safeLocalStorageGet(LS_AI_KEYS_KEY);
        if (ls) {
          try { keys = JSON.parse(ls); } catch (_) {}
        }
      }
      aiKeysCache = (keys && typeof keys === "object") ? keys : {};
    }
  }

  async function persistAiStore() {
    if (aiConfigCache) {
      await kvSet("aiConfig", aiConfigCache);
      safeLocalStorageSet(LS_AI_CFG_KEY, JSON.stringify(aiConfigCache));
    }
    if (aiKeysCache) {
      await kvSet("aiKeys", aiKeysCache);
      safeLocalStorageSet(LS_AI_KEYS_KEY, JSON.stringify(aiKeysCache));
    }
  }

  function maskKeyPreview(raw) {
    const k = String(raw || "").trim();
    if (!k) return "";
    if (k.length <= 8) return "••••";
    return `${k.slice(0, 4)}…${k.slice(-4)}`;
  }

  async function probeLocalCliBridgeHealth() {
    await ensureAiStoreLoaded();
    const base = String(aiConfigCache.cliBridgeURL || DEFAULT_CLI_BRIDGE_URL).replace(/\/+$/, "");
    const qs = new URLSearchParams();
    const paths = aiConfigCache.cliPaths || {};
    if (paths.antigravity) qs.set("antigravityPath", paths.antigravity);
    if (paths.claude_code) qs.set("claude_codePath", paths.claude_code);
    if (paths.codex) qs.set("codexPath", paths.codex);
    const url = `${base}/health${qs.toString() ? "?" + qs.toString() : ""}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1100);
    try {
      const resp = await fetch(url, { method: "GET", signal: ctrl.signal });
      if (!resp.ok) return { connected: false, cli: {} };
      const json = await resp.json();
      if (json && json.ok) {
        return { connected: true, version: json.version || "", cli: json.cli || {} };
      }
      return { connected: false, cli: {} };
    } catch (_) {
      return { connected: false, cli: {} };
    } finally {
      clearTimeout(timer);
    }
  }

  async function getAiConfigPayload() {
    await ensureAiStoreLoaded();
    const bridgeHealth = await probeLocalCliBridgeHealth();
    const cliStatus = bridgeHealth.cli || {};
    const cliPaths = aiConfigCache.cliPaths || {};
    const providers = AI_PROVIDERS.map(p => {
      const k = String(aiKeysCache[p.id] || "").trim();
      const cliEntry = cliStatus[p.id] || { available: false, path: "" };
      return {
        id: p.id,
        name: p.name,
        requiresKey: p.requiresKey,
        isLocalCli: Boolean(p.isLocalCli),
        cliCommand: p.cliCommand || "",
        cliBridgeConnected: Boolean(bridgeHealth.connected),
        cliAvailable: Boolean(bridgeHealth.connected && cliEntry.available),
        cliDetectedPath: cliEntry.path || "",
        cliCustomPath: cliPaths[p.id] || "",
        hasKey: Boolean(k),
        maskedKey: maskKeyPreview(k),
        selectedModel: aiConfigCache.selectedModels[p.id] || p.defaultModel,
        presetModels: p.presetModels.slice(),
        defaultBaseURL: p.defaultBaseURL,
        supportsVision: p.supportsVision
      };
    });
    return {
      activeProvider: aiConfigCache.activeProvider,
      customBaseURL: aiConfigCache.customBaseURL,
      cliBridgeURL: aiConfigCache.cliBridgeURL || DEFAULT_CLI_BRIDGE_URL,
      cliBridgeConnected: Boolean(bridgeHealth.connected),
      antigravityPath: cliPaths.antigravity || "",
      antigravityDetectedPath: (cliStatus.antigravity && cliStatus.antigravity.path) || "",
      providers
    };
  }

  async function checkFetchResponse(resp) {
    if (resp.ok) return resp.json();
    let detail = "";
    try {
      const txt = await resp.text();
      detail = txt;
      const parsed = JSON.parse(txt);
      if (parsed && parsed.error) {
        detail = typeof parsed.error === "string" ? parsed.error : (parsed.error.message || txt);
      } else if (parsed && parsed.message) {
        detail = parsed.message;
      }
    } catch (_) {}
    if (detail.length > 360) detail = detail.slice(0, 360) + "…";
    throw new Error(`API error (HTTP ${resp.status}): ${detail || resp.statusText}`);
  }

  async function fetchRemoteModelsBrowser(providerId) {
    await ensureAiStoreLoaded();
    const pid = providerId || aiConfigCache.activeProvider;
    const desc = AI_PROVIDERS.find(p => p.id === pid);
    if (!desc) return [];
    if (LOCAL_CLI_PROVIDER_IDS.has(pid)) {
      const base = String(aiConfigCache.cliBridgeURL || DEFAULT_CLI_BRIDGE_URL).replace(/\/+$/, "");
      const customPath = (aiConfigCache.cliPaths && aiConfigCache.cliPaths[pid]) || "";
      const qs = new URLSearchParams({ provider: pid });
      if (customPath) qs.set("binaryPath", customPath);
      try {
        const json = await checkFetchResponse(await fetch(`${base}/models?${qs.toString()}`, { method: "GET" }));
        const list = Array.isArray(json && json.models) ? json.models : [];
        return list.length ? list : desc.presetModels;
      } catch (err) {
        if (/failed to fetch|networkerror/i.test(String(err))) {
          throw new Error(`Local CLI Bridge is not running at ${base}. Start it in Terminal with: python3 scripts/local_cli_bridge.py`);
        }
        throw err;
      }
    }
    const apiKey = String(aiKeysCache[pid] || "").trim();
    if (desc.requiresKey && !apiKey) {
      throw new Error(`No API key saved for ${desc.name}. Paste your API key first.`);
    }

    if (pid === "gemini") {
      const url = `${desc.defaultBaseURL}/models?pageSize=100`;
      const json = await checkFetchResponse(await fetch(url, {
        method: "GET",
        headers: { "x-goog-api-key": apiKey }
      }));
      const list = Array.isArray(json && json.models) ? json.models : [];
      const names = list
        .filter(m => {
          const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
          return !methods.length || methods.includes("generateContent");
        })
        .map(m => String(m.name || "").replace(/^models\//, ""))
        .filter(n => n && !n.includes("embedding") && !n.startsWith("aqa"))
        .reverse();
      return names.length ? names : desc.presetModels;
    }

    if (pid === "anthropic") {
      const url = `${desc.defaultBaseURL}/models`;
      const json = await checkFetchResponse(await fetch(url, {
        method: "GET",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true"
        }
      }));
      const ids = (Array.isArray(json && json.data) ? json.data : []).map(x => x.id).filter(Boolean);
      return ids.length ? ids : desc.presetModels;
    }

    const base = String(pid === "custom" ? aiConfigCache.customBaseURL : desc.defaultBaseURL).replace(/\/+$/, "");
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    try {
      const json = await checkFetchResponse(await fetch(`${base}/models`, { method: "GET", headers }));
      const ids = (Array.isArray(json && json.data) ? json.data : []).map(x => x.id).filter(Boolean).sort();
      return ids.length ? ids : desc.presetModels;
    } catch (err) {
      if (pid === "custom" && /failed to fetch|networkerror/i.test(String(err))) {
        throw new Error(`Could not connect to ${base}/models. Make sure your local server (e.g. Ollama) is running with CORS enabled (OLLAMA_ORIGINS="*").`);
      }
      throw err;
    }
  }

  async function sendBrowserAIChat(params) {
    await ensureAiStoreLoaded();
    const pid = params.provider || aiConfigCache.activeProvider;
    const desc = AI_PROVIDERS.find(p => p.id === pid) || AI_PROVIDERS[0];
    const model = String(params.model || aiConfigCache.selectedModels[desc.id] || desc.defaultModel).trim();
    const systemPrompt = String(params.systemPrompt || "");
    const messages = Array.isArray(params.messages) ? params.messages : [];
    const apiKey = String(aiKeysCache[desc.id] || "").trim();

    if (desc.requiresKey && !apiKey) {
      throw new Error(`No API key configured for ${desc.name}. Open Settings → AI Providers to enter your key.`);
    }

    const controller = new AbortController();
    activeAbortControllers.add(controller);

    try {
      if (LOCAL_CLI_PROVIDER_IDS.has(desc.id)) {
        const base = String(aiConfigCache.cliBridgeURL || DEFAULT_CLI_BRIDGE_URL).replace(/\/+$/, "");
        const reqId = `cjw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        const customPath = (aiConfigCache.cliPaths && aiConfigCache.cliPaths[desc.id]) || "";
        controller.signal.addEventListener("abort", () => {
          fetch(`${base}/cancel`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ requestId: reqId })
          }).catch(() => {});
        }, { once: true });
        let json;
        try {
          json = await checkFetchResponse(await fetch(`${base}/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              provider: desc.id,
              model,
              systemPrompt,
              messages,
              binaryPath: customPath,
              requestId: reqId
            }),
            signal: controller.signal
          }));
        } catch (err) {
          if (/failed to fetch|networkerror/i.test(String(err))) {
            throw new Error(`Could not reach Local CLI Bridge at ${base}. Run \`python3 scripts/local_cli_bridge.py\` (or double-click start-cli-bridge.command) first.`);
          }
          throw err;
        }
        const reply = String((json && json.reply) || "").trim();
        if (!reply) throw new Error(`${desc.name} returned an empty response.`);
        return {
          reply,
          providerName: desc.name,
          modelUsed: model,
          truncated: Boolean(json && json.truncated),
          finishReason: (json && json.finishReason) || "stop"
        };
      }

      if (desc.id === "gemini") {
        const cleanModel = model.replace(/^models\//, "");
        const url = `${desc.defaultBaseURL}/models/${encodeURIComponent(cleanModel)}:generateContent`;
        const contents = [];
        for (const msg of messages) {
          const parts = [];
          for (const img of (msg.images || [])) {
            if (img && img.base64Data) {
              parts.push({ inline_data: { mime_type: img.mimeType || "image/jpeg", data: img.base64Data } });
            }
          }
          if (msg.text) parts.push({ text: String(msg.text) });
          if (parts.length) {
            contents.push({ role: msg.role === "assistant" ? "model" : "user", parts });
          }
        }
        const body = {
          contents,
          generationConfig: { maxOutputTokens: 16384 }
        };
        if (systemPrompt) {
          body.systemInstruction = { parts: [{ text: systemPrompt }] };
        }
        const json = await checkFetchResponse(await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
          },
          body: JSON.stringify(body),
          signal: controller.signal
        }));
        const first = json && Array.isArray(json.candidates) ? json.candidates[0] : null;
        const parts = first && first.content && Array.isArray(first.content.parts) ? first.content.parts : [];
        const finishReason = (first && first.finishReason) || "";
        const reply = parts
          .filter(p => !p.thought && typeof p.text === "string")
          .map(p => p.text)
          .join("\n")
          .trim();
        if (!reply) throw new Error("Gemini returned no text output.");
        return {
          reply,
          providerName: desc.name,
          modelUsed: model,
          truncated: finishReason === "MAX_TOKENS",
          finishReason
        };
      }

      if (desc.id === "anthropic") {
        const url = `${desc.defaultBaseURL}/messages`;
        const apiMessages = [];
        for (const msg of messages) {
          const blocks = [];
          for (const img of (msg.images || [])) {
            if (img && img.base64Data) {
              blocks.push({
                type: "image",
                source: {
                  type: "base64",
                  media_type: img.mimeType || "image/jpeg",
                  data: img.base64Data
                }
              });
            }
          }
          if (msg.text) blocks.push({ type: "text", text: String(msg.text) });
          if (blocks.length) {
            apiMessages.push({
              role: msg.role === "assistant" ? "assistant" : "user",
              content: blocks
            });
          }
        }
        const body = {
          model,
          max_tokens: 8192,
          messages: apiMessages
        };
        if (systemPrompt) body.system = systemPrompt;

        const json = await checkFetchResponse(await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
            "anthropic-dangerous-direct-browser-access": "true"
          },
          body: JSON.stringify(body),
          signal: controller.signal
        }));
        const blocks = Array.isArray(json && json.content) ? json.content : [];
        const stopReason = (json && json.stop_reason) || "";
        const reply = blocks
          .filter(b => b && b.type === "text" && typeof b.text === "string")
          .map(b => b.text)
          .join("\n")
          .trim();
        if (!reply) throw new Error("Anthropic returned no text content.");
        return {
          reply,
          providerName: desc.name,
          modelUsed: model,
          truncated: stopReason === "max_tokens",
          finishReason: stopReason
        };
      }

      // OpenAI-compatible (OpenAI, OpenRouter, DeepSeek, xAI, Custom/Ollama)
      const base = String(desc.id === "custom" ? aiConfigCache.customBaseURL : desc.defaultBaseURL).replace(/\/+$/, "");
      const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
      const apiMessages = [];
      if (systemPrompt) {
        apiMessages.push({ role: "system", content: systemPrompt });
      }
      for (const msg of messages) {
        const role = msg.role === "assistant" ? "assistant" : "user";
        const imgs = Array.isArray(msg.images) ? msg.images.filter(i => i && i.base64Data) : [];
        if (!imgs.length) {
          apiMessages.push({ role, content: String(msg.text || "") });
        } else {
          const contentArr = [];
          if (msg.text) contentArr.push({ type: "text", text: String(msg.text) });
          for (const img of imgs) {
            contentArr.push({
              type: "image_url",
              image_url: { url: `data:${img.mimeType || "image/jpeg"};base64,${img.base64Data}` }
            });
          }
          apiMessages.push({ role, content: contentArr });
        }
      }

      const body = { model, messages: apiMessages };
      if (desc.id === "openai") body.max_completion_tokens = 16384;
      else body.max_tokens = 16384;

      const headers = { "Content-Type": "application/json" };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      if (desc.id === "openrouter") {
        headers["X-Title"] = "Classical Japanese Workbench (Web)";
      }

      const json = await checkFetchResponse(await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      }));
      const first = json && Array.isArray(json.choices) ? json.choices[0] : null;
      const msgObj = first && first.message ? first.message : {};
      const finishReason = (first && first.finish_reason) || "";
      let reply = "";
      if (typeof msgObj.content === "string") {
        reply = msgObj.content.trim();
      } else if (Array.isArray(msgObj.content)) {
        reply = msgObj.content.map(c => c && c.text).filter(Boolean).join("\n").trim();
      }
      if (!reply) throw new Error("Provider returned an empty message.");
      return {
        reply,
        providerName: desc.name,
        modelUsed: model,
        truncated: finishReason === "length",
        finishReason
      };
    } catch (err) {
      if (err && (err.name === "AbortError" || /aborted/i.test(String(err.message || "")))) {
        throw new Error("Stopped by user.");
      }
      if (desc.id === "custom" && /failed to fetch|networkerror/i.test(String(err))) {
        throw new Error("Could not reach local endpoint. Ensure Ollama/server is running with CORS allowed (e.g. OLLAMA_ORIGINS=\"*\").");
      }
      throw err;
    } finally {
      activeAbortControllers.delete(controller);
    }
  }

  // --------------------------------------------------------------------------
  // 6. CLIENT-SIDE PDF EXTRACTION VIA PDF.JS (3.11.174, FILE:// SAFE)
  // --------------------------------------------------------------------------
  const PDFJS_VERSION = "3.11.174";
  // The Windows app ships pdf.js inside the app (served from app://workbench/vendor/pdfjs/),
  // so PDFs work offline and no code is loaded from the internet.
  const PDFJS_LOCAL = window.cjwNative ? "./vendor/pdfjs/" : "";
  const PDFJS_URLS = PDFJS_LOCAL ? [`${PDFJS_LOCAL}build/pdf.min.js`] : [
    `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.min.js`,
    `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.js`
  ];
  const PDFJS_WORKER_URLS = PDFJS_LOCAL ? [`${PDFJS_LOCAL}build/pdf.worker.min.js`] : [
    `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.worker.min.js`,
    `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.js`
  ];
  const PDFJS_CMAP_URL = PDFJS_LOCAL ? `${PDFJS_LOCAL}cmaps/` : `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/cmaps/`;
  const PDFJS_FONTS_URL = PDFJS_LOCAL ? `${PDFJS_LOCAL}standard_fonts/` : `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/standard_fonts/`;

  let pdfJsReadyPromise = null;
  let pdfWorkerBlobUrl = null;
  const pdfDocRegistry = new Map(); // virtualPath -> { doc, filename }

  function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = () => resolve(true);
      s.onerror = () => {
        s.remove();
        reject(new Error(`Failed to load ${src}`));
      };
      document.head.appendChild(s);
    });
  }

  async function ensurePdfJsLoaded() {
    if (window.pdfjsLib) return window.pdfjsLib;
    if (pdfJsReadyPromise) return pdfJsReadyPromise;

    pdfJsReadyPromise = (async () => {
      let lastErr = null;
      for (const url of PDFJS_URLS) {
        try {
          await loadScriptOnce(url);
          if (window.pdfjsLib) break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!window.pdfjsLib) {
        pdfJsReadyPromise = null;
        throw new Error(
          "Could not load pdf.js library. Please check your internet connection the first time you use PDF extraction."
          + (lastErr ? ` (${lastErr.message})` : "")
        );
      }

      if (PDFJS_LOCAL) {
        // Windows app: the worker is same-origin already
        pdfWorkerBlobUrl = new URL(PDFJS_WORKER_URLS[0], location.href).href;
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerBlobUrl;
        return window.pdfjsLib;
      }
      // Create same-origin Blob worker so `file://` origin never throws a cross-origin Worker SecurityError
      for (const wUrl of PDFJS_WORKER_URLS) {
        try {
          const resp = await fetch(wUrl);
          if (resp.ok) {
            const code = await resp.text();
            pdfWorkerBlobUrl = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
            window.pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerBlobUrl;
            break;
          }
        } catch (_) {}
      }
      return window.pdfjsLib;
    })();

    return pdfJsReadyPromise;
  }

  async function openPdfDocumentFromBytes(u8, filename) {
    const pdfjsLib = await ensurePdfJsLoaded();
    // Keep a copy of the original bytes (pdf.js may transfer/detach `u8`) so the PDF can be
    // stored as an attachment after AI extraction ("Attach this PDF to the text").
    const keepBlob = new Blob([u8], { type: "application/pdf" });
    const baseParams = {
      data: u8,
      cMapUrl: PDFJS_CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: PDFJS_FONTS_URL
    };
    let pdfDoc;
    try {
      pdfDoc = await pdfjsLib.getDocument({
        ...baseParams,
        disableWorker: !pdfWorkerBlobUrl
      }).promise;
    } catch (_) {
      pdfDoc = await pdfjsLib.getDocument({
        ...baseParams,
        disableWorker: true
      }).promise;
    }

    let title = "";
    let author = "";
    try {
      const meta = await pdfDoc.getMetadata();
      if (meta && meta.info) {
        title = String(meta.info.Title || "").trim();
        author = String(meta.info.Author || "").trim();
      }
    } catch (_) {}

    const virtualPath = `browser-pdf://${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}/${filename}`;
    pdfDocRegistry.set(virtualPath, { doc: pdfDoc, filename, blob: keepBlob });
    // Keep registry bounded so large PDFs don't accumulate in RAM
    if (pdfDocRegistry.size > 4) {
      const oldestKey = pdfDocRegistry.keys().next().value;
      const oldEntry = pdfDocRegistry.get(oldestKey);
      if (oldEntry && oldEntry.doc && typeof oldEntry.doc.destroy === "function") {
        oldEntry.doc.destroy().catch(() => {});
      }
      pdfDocRegistry.delete(oldestKey);
    }

    return {
      selected: true,
      path: virtualPath,
      filename,
      pageCount: pdfDoc.numPages,
      title,
      author
    };
  }

  async function handleBrowserPdfSelectFile() {
    const pickedFile = await new Promise((resolve) => {
      const inp = document.createElement("input");
      inp.type = "file";
      inp.accept = ".pdf,application/pdf";
      inp.style.display = "none";
      document.body.appendChild(inp);

      let settled = false;
      const finish = (f) => {
        if (settled) return;
        settled = true;
        inp.remove();
        resolve(f);
      };
      inp.addEventListener("change", () => finish((inp.files && inp.files[0]) || null));
      inp.addEventListener("cancel", () => finish(null));
      window.addEventListener("focus", () => {
        setTimeout(() => { if (!settled && (!inp.files || !inp.files.length)) finish(null); }, 650);
      }, { once: true });
      inp.click();
    });

    if (!pickedFile) return { selected: false };
    const ab = await pickedFile.arrayBuffer();
    return openPdfDocumentFromBytes(new Uint8Array(ab), pickedFile.name);
  }

  async function handleBrowserPdfExtractPages(params) {
    const entry = pdfDocRegistry.get(params.path);
    if (!entry || !entry.doc) {
      throw new Error("PDF file is no longer loaded in memory. Please click 'Choose PDF…' again.");
    }
    const pdfDoc = entry.doc;
    const startPage = Math.max(1, Math.min(pdfDoc.numPages, Number(params.startPage) || 1));
    const endPage = Math.max(startPage, Math.min(pdfDoc.numPages, Number(params.endPage) || startPage));
    const renderImages = params.renderImages !== false;
    const pagesOut = [];

    for (let pNum = startPage; pNum <= endPage; pNum++) {
      const page = await pdfDoc.getPage(pNum);

      // 1. Extract embedded text (preserving line/column breaks via hasEOL or coordinate jumps)
      let embeddedText = "";
      try {
        const tc = await page.getTextContent();
        const parts = [];
        for (const item of (tc.items || [])) {
          if (typeof item.str === "string") {
            parts.push(item.str);
            if (item.hasEOL) parts.push("\n");
          }
        }
        embeddedText = parts.join("").replace(/[ \t]+\n/g, "\n").trim();
      } catch (_) {}

      // 2. Render crisp page image for multimodal Vision AI (up to 1750px max edge, matching PDFExtractor.swift)
      let pngBase64 = "";
      let widthPx = 0;
      let heightPx = 0;
      if (renderImages) {
        const baseVp = page.getViewport({ scale: 1.0 });
        const maxEdge = Math.max(baseVp.width, baseVp.height, 1);
        const targetScale = Math.min(2.6, Math.max(1.35, 1750 / maxEdge));
        const vp = page.getViewport({ scale: targetScale });
        widthPx = Math.round(vp.width);
        heightPx = Math.round(vp.height);

        const canvas = document.createElement("canvas");
        canvas.width = widthPx;
        canvas.height = heightPx;
        const ctx = canvas.getContext("2d", { alpha: false });
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, widthPx, heightPx);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
        const comma = dataUrl.indexOf(",");
        pngBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : "";
        canvas.width = 0;
        canvas.height = 0;
      }

      pagesOut.push({
        pageNumber: pNum,
        embeddedText,
        pngBase64,
        widthPx,
        heightPx
      });
    }

    return { pages: pagesOut };
  }

  // --------------------------------------------------------------------------
  // 7. UNIFIED `window.webkit.messageHandlers.workbench.postMessage` DISPATCHER
  // --------------------------------------------------------------------------
  async function dispatchBridgeMessage(body) {
    if (!body || typeof body !== "object" || typeof body.action !== "string") {
      throw new Error("Invalid bridge message");
    }
    const action = body.action;
    const dictMgr = window.CJWMDictEngine ? window.CJWMDictEngine.manager : null;

    switch (action) {
      case "loadBootData": {
        if (navigator.storage && typeof navigator.storage.persist === "function") {
          navigator.storage.persist().catch(() => {});
        }
        // Library vault (folder on disk) takes precedence when one is open
        let vaultBoot = null;
        if (window.CJWVault) {
          try { vaultBoot = await window.CJWVault.bootLoad(); } catch (err) { console.warn("Vault boot failed:", err); }
        }
        if (vaultBoot) {
          const prefsJsonV = (await kvGet("prefsJson")) || safeLocalStorageGet(LS_PREFS_KEY) || null;
          if (vaultBoot.stateJson) await kvSet("stateJson", vaultBoot.stateJson);
          return { stateJson: vaultBoot.stateJson, stateFileExists: Boolean(vaultBoot.stateJson), prefsJson: prefsJsonV };
        }
        const linkedText = await initLinkedWorkspaceFile();
        let stateJson = linkedText || (await kvGet("stateJson")) || safeLocalStorageGet(LS_STATE_KEY) || null;
        let prefsJson = (await kvGet("prefsJson")) || safeLocalStorageGet(LS_PREFS_KEY) || null;
        if (stateJson) {
          await kvSet("stateJson", stateJson);
        }
        return {
          stateJson,
          stateFileExists: Boolean(stateJson),
          prefsJson
        };
      }

      case "saveState": {
        const json = String(body.json || "");
        if (!json) throw new Error("Missing state JSON");
        lastSavedAtMs = Date.now();
        const idbSaved = await kvSet("stateJson", json);
        await kvSet("lastSavedAt", lastSavedAtMs);
        // Avoid localStorage 5 MB quota & main-thread sync stalls on large corpora once IndexedDB succeeds
        if (!idbSaved || json.length <= 1000000) {
          safeLocalStorageSet(LS_STATE_KEY, json);
        } else {
          try { localStorage.removeItem(LS_STATE_KEY); } catch (_) {}
        }
        scheduleLinkedFileWrite(json);
        if (window.CJWVault) window.CJWVault.onStateSaved();
        return { ok: true };
      }

      case "savePrefs": {
        const json = String(body.json || "");
        await kvSet("prefsJson", json);
        safeLocalStorageSet(LS_PREFS_KEY, json);
        return { ok: true };
      }

      case "backupCorruptState": {
        const backupName = await createSnapshot("Corrupt_Recovery");
        return { backupName };
      }

      case "createPreImportBackup": {
        const backupName = await createSnapshot("Pre_Import");
        return { backupName };
      }

      case "revealDataFolder": {
        await renderBrowserStorageModal();
        return { ok: true };
      }

      case "updateWindowSubtitle": {
        document.title = "Classical Japanese Workbench";
        return { ok: true };
      }

      case "startWindowDrag":
      case "zoomWindow":
        return { ok: true };

      case "exportFile":
        return handleBrowserExportFile(body);

      case "importJsonFile":
        return pickTextFileViaInput(".json,.md,.markdown,application/json,text/markdown");

      case "importMarkdownFile":
        return pickTextFileViaInput(".md,.markdown,text/markdown,text/plain");

      // --- Offline MDict Dictionary Engine ---
      case "dictList": {
        if (!dictMgr) return { dictionaries: [], folders: [] };
        await dictMgr.init(false);
        return dictMgr.getListPayload();
      }

      case "dictReload": {
        if (!dictMgr) return { dictionaries: [], folders: [] };
        await dictMgr.init(true);
        return dictMgr.reconnectPendingPermissions();
      }

      case "dictLookup": {
        if (!dictMgr) return { query: body.query || "", results: [] };
        return dictMgr.lookup(body.query || "", body.dictId || "");
      }

      case "dictSuggest": {
        if (!dictMgr) return { suggestions: [] };
        const suggestions = await dictMgr.suggest(body.prefix || "", body.limit || 18);
        return { suggestions };
      }

      case "dictAddFolder": {
        if (!dictMgr) return { dictionaries: [], folders: [], added: false };
        return dictMgr.addFolderOrFilesViaBrowserPicker(body.mode || "auto");
      }

      case "dictRemoveFolder": {
        if (!dictMgr) return { dictionaries: [], folders: [] };
        return dictMgr.removeFolder(body.path || "");
      }

      case "dictToggleEnabled": {
        if (!dictMgr) return { dictionaries: [], folders: [] };
        return dictMgr.setEnabled(body.id || "", Boolean(body.enabled));
      }

      case "dictMove": {
        if (!dictMgr) return { dictionaries: [], folders: [] };
        return dictMgr.moveDictionary(body.id || "", Number(body.direction) || 0);
      }

      case "dictReorder": {
        if (!dictMgr) return { dictionaries: [], folders: [] };
        return dictMgr.reorderDictionaries(Array.isArray(body.ids) ? body.ids.map(String) : []);
      }

      // --- Multi-Provider Browser AI ---
      case "aiGetConfig":
        return getAiConfigPayload();

      case "aiSaveKey": {
        await ensureAiStoreLoaded();
        const prov = String(body.provider || "").trim();
        if (!prov) throw new Error("Missing provider ID");
        if (typeof body.key === "string") {
          aiKeysCache[prov] = body.key.trim();
        }
        if (typeof body.model === "string" && body.model.trim()) {
          aiConfigCache.selectedModels[prov] = body.model.trim();
        }
        if (typeof body.customBaseURL === "string" && body.customBaseURL.trim()) {
          aiConfigCache.customBaseURL = body.customBaseURL.trim();
        }
        await persistAiStore();
        return getAiConfigPayload();
      }

      case "aiDeleteKey": {
        await ensureAiStoreLoaded();
        const prov = String(body.provider || "").trim();
        if (prov) delete aiKeysCache[prov];
        await persistAiStore();
        return getAiConfigPayload();
      }

      case "aiUpdatePrefs": {
        await ensureAiStoreLoaded();
        if (typeof body.activeProvider === "string" && AI_PROVIDERS.some(p => p.id === body.activeProvider)) {
          aiConfigCache.activeProvider = body.activeProvider;
        }
        if (typeof body.provider === "string" && typeof body.model === "string" && body.model.trim()) {
          aiConfigCache.selectedModels[body.provider] = body.model.trim();
        }
        if (typeof body.customBaseURL === "string" && body.customBaseURL.trim()) {
          aiConfigCache.customBaseURL = body.customBaseURL.trim();
        }
        if (typeof body.cliBridgeURL === "string" && body.cliBridgeURL.trim()) {
          aiConfigCache.cliBridgeURL = body.cliBridgeURL.trim();
        }
        if (!aiConfigCache.cliPaths) aiConfigCache.cliPaths = {};
        if (typeof body.antigravityPath === "string") {
          aiConfigCache.cliPaths.antigravity = body.antigravityPath.trim();
        }
        if (typeof body.provider === "string" && LOCAL_CLI_PROVIDER_IDS.has(body.provider) && typeof body.cliPath === "string") {
          aiConfigCache.cliPaths[body.provider] = body.cliPath.trim();
        }
        await persistAiStore();
        return getAiConfigPayload();
      }

      case "aiFetchModels": {
        const models = await fetchRemoteModelsBrowser(body.provider || "");
        return { models };
      }

      case "aiCancel": {
        for (const ctrl of activeAbortControllers) {
          try { ctrl.abort(); } catch (_) {}
        }
        activeAbortControllers.clear();
        return { ok: true };
      }

      case "aiChat":
        return sendBrowserAIChat(body);

      // --- PDF Extraction ---
      case "pdfSelectFile":
        return handleBrowserPdfSelectFile();

      case "pdfExtractPages":
        return handleBrowserPdfExtractPages(body);

      default:
        if (window.CJWAttachmentsBridge && window.CJWAttachmentsBridge.handles(action)) {
          return window.CJWAttachmentsBridge.dispatch(action, body);
        }
        throw new Error(`Unknown workbench bridge action: ${action}`);
    }
  }

  // Shared helpers for attachments-browser.js (attachments library + in-browser crop OCR)
  window.__cjwBrowserBridge = {
    ensurePdfJsLoaded,
    pdfJsParams: { cMapUrl: PDFJS_CMAP_URL, cMapPacked: true, standardFontDataUrl: PDFJS_FONTS_URL },
    hasPdfWorker: () => Boolean(pdfWorkerBlobUrl),
    getRegisteredPdfBlob(virtualPath) {
      const entry = pdfDocRegistry.get(String(virtualPath || ""));
      return entry && entry.blob ? { blob: entry.blob, filename: entry.filename } : null;
    },
    triggerBlobDownload,
    loadScriptOnce,
    formatBytes,
    kvGet,
    kvSet
  };

  // Install `window.webkit.messageHandlers.workbench` shim before `app.js` executes
  window.webkit = window.webkit || {};
  window.webkit.messageHandlers = window.webkit.messageHandlers || {};
  if (!window.webkit.messageHandlers.workbench) {
    window.webkit.messageHandlers.workbench = {
      postMessage(msg) {
        return dispatchBridgeMessage(msg);
      }
    };
  }

  // --------------------------------------------------------------------------
  // 8. CROSS-PLATFORM KEYBOARD SHORTCUTS & DRAG-DROP FILE IMPORT
  // --------------------------------------------------------------------------
  const isApplePlatform = /Mac|iPhone|iPad|iPod/i.test(
    (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || ""
  );

  function adaptShortcutTextForNonApple(str) {
    if (!str || isApplePlatform) return str;
    return String(str)
      .replace(/⌘-click/g, "Ctrl+click")
      .replace(/⌃⌘([A-Z0-9,])/g, "Ctrl+Alt+$1")
      .replace(/⌥⌘([A-Z0-9,])/g, "Ctrl+Alt+$1")
      .replace(/⇧⌘([A-Z0-9,])/g, "Ctrl+Shift+$1")
      .replace(/⌘([A-Z0-9,+=-])/g, "Ctrl+$1")
      .replace(/⌥([0-9])/g, "Alt+$1")
      .replace(/⇧↵/g, "Shift+Enter");
  }

  function applyNonAppleShortcutLabels(rootEl) {
    if (isApplePlatform || !rootEl) return;
    const scope = rootEl.querySelectorAll ? rootEl : document;
    if (scope !== document) applyNonAppleShortcutAttrs(scope);
    scope.querySelectorAll(".dropdown-shortcut").forEach(el => {
      const next = adaptShortcutTextForNonApple(el.textContent);
      if (next !== el.textContent) el.textContent = next;
    });
    scope.querySelectorAll("[title], input[placeholder]").forEach(applyNonAppleShortcutAttrs);
  }

  function applyNonAppleShortcutAttrs(el) {
    ["title", "placeholder"].forEach(name => {
      const cur = el.getAttribute(name);
      const next = adaptShortcutTextForNonApple(cur);
      if (next !== cur) el.setAttribute(name, next);
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    if (!isApplePlatform) {
      applyNonAppleShortcutLabels(document);
      const obs = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === "attributes") applyNonAppleShortcutAttrs(m.target);
          for (const node of m.addedNodes) {
            if (node && node.nodeType === 1) applyNonAppleShortcutLabels(node);
          }
        }
      });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["title", "placeholder"] });
    }

    // Close Browser Storage modal on Escape
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        const sm = document.getElementById("cjwBrowserStorageModal");
        if (sm && sm.classList.contains("open")) {
          closeBrowserStorageModal();
          e.stopPropagation();
          return;
        }
      }

      const mod = isApplePlatform ? e.metaKey : e.ctrlKey;
      const alt = e.altKey;
      const shift = e.shiftKey;
      const key = (e.key || "").toLowerCase();
      const code = e.code || "";
      const activeTag = (document.activeElement && document.activeElement.tagName) || "";
      const inTextInput = activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT" || Boolean(document.activeElement && document.activeElement.isContentEditable);

      // ⌥⌘D / Ctrl+Alt+D -> Toggle Dictionary Panel
      if (mod && alt && !shift && (code === "KeyD" || key === "d")) {
        e.preventDefault();
        if (typeof window.toggleDictionaryPanel === "function") window.toggleDictionaryPanel();
        return;
      }

      // ⌥⌘A / Ctrl+Alt+A -> Toggle AI Agent Panel
      if (mod && alt && !shift && (code === "KeyA" || key === "a")) {
        e.preventDefault();
        if (typeof window.toggleAiAgentPanel === "function") window.toggleAiAgentPanel();
        return;
      }

      // ⌥⌘N / Ctrl+Alt+N -> Toggle Notes & Comments Panel
      if (mod && alt && !shift && (code === "KeyN" || key === "n")) {
        e.preventDefault();
        if (typeof window.toggleNotesRail === "function") window.toggleNotesRail();
        return;
      }

      // ⌃⌘S (Mac) or Ctrl+Alt+S -> Toggle Library Sidebar
      if (((isApplePlatform && e.metaKey && e.ctrlKey) || (mod && alt)) && !shift && (code === "KeyS" || key === "s")) {
        e.preventDefault();
        if (typeof window.toggleSidebar === "function") window.toggleSidebar();
        return;
      }

      // ⌘D / Ctrl+D -> Quick Lookup Selected Word (or Alt+D anytime)
      if ((mod && !alt && !shift && key === "d") || (!mod && alt && !shift && code === "KeyD")) {
        const sel = window.getSelection ? window.getSelection() : null;
        const hasSel = Boolean((sel && !sel.isCollapsed && sel.toString().trim()) || (typeof dictState !== "undefined" && dictState.popOpen));
        if (hasSel || (!mod && alt) || !inTextInput) {
          e.preventDefault();
          if (typeof window.quickLookupActiveSelection === "function") window.quickLookupActiveSelection();
          return;
        }
      }

      // ⌘, / Ctrl+, -> Settings Modal
      if (mod && !alt && !shift && key === ",") {
        e.preventDefault();
        if (typeof window.openSettingsModal === "function") window.openSettingsModal();
        return;
      }

      // ⇧⌘D / Ctrl+Shift+D -> Browser Storage & Snapshots Modal
      if (mod && !alt && shift && (code === "KeyD" || key === "d")) {
        e.preventDefault();
        if (window.__CJW_DESKTOP__ && window.cjwNative) window.cjwNative.openDataFolder(); // Windows app
        else renderBrowserStorageModal();
        return;
      }

      // ⌘S / Ctrl+S -> Save Full Backup (.json)
      if (mod && !alt && !shift && key === "s") {
        e.preventDefault();
        if (typeof window.exportJsonBackup === "function") window.exportJsonBackup();
        return;
      }

      // ⌘O / Ctrl+O -> Import / Restore Backup (.json)
      if (mod && !alt && !shift && key === "o") {
        e.preventDefault();
        if (typeof window.triggerImportJson === "function") window.triggerImportJson();
        return;
      }

      // ⇧⌘E / Ctrl+Shift+E -> Export Word (.docx)
      if (mod && !alt && shift && (code === "KeyE" || key === "e")) {
        e.preventDefault();
        if (typeof window.exportWordDocx === "function") window.exportWordDocx();
        return;
      }

      // ⇧⌘M / Ctrl+Shift+M -> Export Markdown (.md)
      if (mod && !alt && shift && (code === "KeyM" || key === "m")) {
        e.preventDefault();
        if (typeof window.exportMarkdown === "function") window.exportMarkdown();
        return;
      }

      // ⇧⌘P / Ctrl+Shift+P -> Extract Text from PDF with AI
      if (mod && !alt && shift && (code === "KeyP" || key === "p")) {
        e.preventDefault();
        if (typeof window.openPdfExtractModal === "function") window.openPdfExtractModal();
        return;
      }

      // ⇧⌘K / Ctrl+Shift+K -> Enable/Hide 書き下し Layer
      if (mod && !alt && shift && (code === "KeyK" || key === "k")) {
        e.preventDefault();
        if (typeof window.toggleDocKakikudashiLayer === "function") window.toggleDocKakikudashiLayer();
        return;
      }

      // ⌘I / Ctrl+I (when not typing inside an input/textarea) -> Edit Text Info
      if (mod && !alt && !shift && !inTextInput && key === "i") {
        e.preventDefault();
        if (typeof window.openEditDocInfoModal === "function") window.openEditDocInfoModal();
        return;
      }

      // Alt+1 / Alt+2 / Alt+3 -> Switch 原文 / 書き下し / English Pane without clashing with browser tab switching
      if (!mod && alt && !shift && !inTextInput) {
        if (code === "Digit1" || key === "1") {
          e.preventDefault();
          if (typeof window.setStageView === "function") window.setStageView("primary");
        } else if (code === "Digit2" || key === "2") {
          e.preventDefault();
          if (typeof window.setStageView === "function") window.setStageView("kakikudashi");
        } else if (code === "Digit3" || key === "3") {
          e.preventDefault();
          if (typeof window.toggleEnglishProductPane === "function") window.toggleEnglishProductPane();
        }
      }
    });

    // Reliably flush pending debounced state writes into IndexedDB when tab hides
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && typeof window.flushLocalStateSaveNow === "function") {
        window.flushLocalStateSaveNow();
      }
    });

    // Support dragging & dropping external `.json` or `.md` files onto the window
    window.addEventListener("dragover", (ev) => {
      if (ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes("Files")) {
        ev.preventDefault();
      }
    });

    window.addEventListener("drop", (ev) => {
      if (!ev.dataTransfer || !ev.dataTransfer.files || !ev.dataTransfer.files.length) return;
      // Ignore if dropped onto an explicit file input
      if (ev.target && ev.target.tagName === "INPUT" && ev.target.type === "file") return;
      const file = ev.dataTransfer.files[0];
      if (!file) return;
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".json") || lower.endsWith(".md") || lower.endsWith(".markdown")) {
        ev.preventDefault();
        const reader = new FileReader();
        reader.onload = () => {
          const content = String(reader.result || "");
          if (lower.endsWith(".md") || lower.endsWith(".markdown") || content.includes("<!-- CJW-DOC-DATA-V1")) {
            if (typeof window.applyImportedMarkdownString === "function") {
              window.applyImportedMarkdownString(content, file.name);
            }
          } else if (typeof window.applyImportedJsonString === "function") {
            window.applyImportedJsonString(content);
          }
        };
        reader.readAsText(file, "utf-8");
      } else if (lower.endsWith(".pdf")) {
        ev.preventDefault();
        file.arrayBuffer().then(async (ab) => {
          const info = await openPdfDocumentFromBytes(new Uint8Array(ab), file.name);
          if (typeof aiState !== "undefined" && info && info.selected) {
            aiState.pdfInfo = info;
            aiState.pdfExtractedDraft = null;
            aiState.pdfOpts.startPage = 1;
            aiState.pdfOpts.endPage = info.pageCount || 1;
            if (typeof window.openPdfExtractModal === "function") window.openPdfExtractModal();
          }
        }).catch(err => alert("Could not open dropped PDF: " + (err.message || err)));
      }
    });
  });
})();

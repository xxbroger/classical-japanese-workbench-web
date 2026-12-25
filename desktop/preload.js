// Classical Japanese Workbench — Windows app preload.
// Exposes a small, fixed API (window.cjwNative) to the interface. src/electron-bridge.js uses it;
// in a plain browser window.cjwNative does not exist and the web edition behaves as before.

"use strict";

const { contextBridge, ipcRenderer } = require("electron");

let beforeCloseHandler = null;
ipcRenderer.on("cjw:beforeClose", async () => {
  try {
    if (beforeCloseHandler) await beforeCloseHandler();
  } catch (err) {
    console.error("Saving before close failed:", err);
  }
  ipcRenderer.send("cjw:readyToClose");
});

contextBridge.exposeInMainWorld("cjwNative", {
  platform: process.platform,
  appInfo: () => ipcRenderer.invoke("cjw:appInfo"),

  // Storage files beside the browser storage
  readStoredState: () => ipcRenderer.invoke("cjw:readStoredState"),
  writeState: json => ipcRenderer.invoke("cjw:writeState", String(json)),
  writePrefs: json => ipcRenderer.invoke("cjw:writePrefs", String(json)),
  snapshotState: kind => ipcRenderer.invoke("cjw:snapshotState", String(kind || "")),
  openDataFolder: () => ipcRenderer.invoke("cjw:openDataFolder"),

  // A web or mail link, opened outside the app
  openExternalLink: url => ipcRenderer.invoke("cjw:openExternalLink", String(url)),

  // Save dialog + write
  exportFile: opts => ipcRenderer.invoke("cjw:exportFile", opts),

  // Network requests without browser CORS limits (AI providers, Ollama, local helpers)
  httpFetch: (reqId, req) => ipcRenderer.invoke("cjw:httpFetch", String(reqId), req),
  httpAbort: reqId => ipcRenderer.invoke("cjw:httpAbort", String(reqId)),

  // Folders and files the user picked (vault, attachments folder, dictionaries): see native-fs.js
  fs: (op, args) => ipcRenderer.invoke("cjw:fs", String(op), args || {}),

  // AI keys, encrypted by Windows (see ai-keys.js); the page only holds stand-ins
  aiKeys: (op, args) => ipcRenderer.invoke("cjw:aiKeys", String(op), args || {}),

  // Built-in local CLI agents (claude, codex, agy): see cli-agents.js
  cliAgent: req => ipcRenderer.invoke("cjw:cliAgent", req || {}),

  // Sentence Editor in its own window: messages between the main window and the editor window
  popout: (action, body) => ipcRenderer.invoke("cjw:popout", String(action), body || {}),

  // Called when the window is about to close; the returned promise is awaited (max 4 s)
  setBeforeCloseHandler: fn => { beforeCloseHandler = typeof fn === "function" ? fn : null; }
});

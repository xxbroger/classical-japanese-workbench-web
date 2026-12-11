// Classical Japanese Workbench — Windows app: AI provider keys, encrypted by Windows.
//
// Keys are stored in ai-keys.json in the data folder, encrypted with Electron's safeStorage
// (Windows DPAPI: only this Windows account can decrypt them). The interface only ever holds a
// stand-in ("cjwkey-<provider>-<token>"); main.js swaps in the real key while sending a request,
// and only when the request goes to that provider's own server.

"use strict";

const { ipcMain, safeStorage } = require("electron");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// Where each provider's key may be sent (the "custom" provider: the server set in its settings)
const PROVIDER_HOSTS = {
  gemini: ["generativelanguage.googleapis.com"],
  anthropic: ["api.anthropic.com"],
  openai: ["api.openai.com"],
  openrouter: ["openrouter.ai"],
  deepseek: ["api.deepseek.com"],
  xai: ["api.x.ai"]
};
const PLACEHOLDER_RE = /cjwkey-([a-z0-9_]+)-([a-f0-9]{24})/g;

let keysFile = null;
let store = { keys: {}, customBaseURL: "" }; // keys[provider] = { token, enc, preview }

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(keysFile, "utf8"));
    store = { keys: raw.keys && typeof raw.keys === "object" ? raw.keys : {}, customBaseURL: String(raw.customBaseURL || "") };
  } catch (_) {
    store = { keys: {}, customBaseURL: "" };
  }
}

function save() {
  fs.mkdirSync(path.dirname(keysFile), { recursive: true });
  const tmp = `${keysFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, keysFile);
}

function preview(k) {
  if (!k) return "";
  if (k.length <= 8) return "••••";
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

function placeholderFor(provider) {
  const e = store.keys[provider];
  return e ? `cjwkey-${provider}-${e.token}` : "";
}

function available() {
  try { return safeStorage.isEncryptionAvailable(); } catch (_) { return false; }
}

function setKey(provider, key) {
  const p = String(provider || "");
  if (!/^[a-z0-9_]+$/.test(p)) throw new Error("Bad provider id");
  const k = String(key || "").trim();
  if (!k) { delete store.keys[p]; save(); return ""; }
  if (!available()) throw new Error("Windows encryption is not available");
  const token = crypto.randomBytes(12).toString("hex");
  store.keys[p] = { token, enc: safeStorage.encryptString(k).toString("base64"), preview: preview(k) };
  save();
  return placeholderFor(p);
}

function realKey(provider, token) {
  const e = store.keys[provider];
  if (!e || e.token !== token) return null;
  try {
    return safeStorage.decryptString(Buffer.from(e.enc, "base64"));
  } catch (err) {
    console.error(`Could not decrypt the ${provider} key:`, err);
    return null;
  }
}

function hostAllowed(provider, url) {
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch (_) { return false; }
  if (provider === "custom") {
    try { return Boolean(store.customBaseURL) && new URL(store.customBaseURL).hostname.toLowerCase() === host; } catch (_) { return false; }
  }
  return (PROVIDER_HOSTS[provider] || []).includes(host);
}

// Replaces stand-ins in request headers with the real keys (only for that provider's server)
function resolveHeaders(url, headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    out[name] = typeof value !== "string" ? value : value.replace(PLACEHOLDER_RE, (whole, provider, token) => {
      if (!hostAllowed(provider, url)) {
        console.warn(`Not sending the ${provider} key to ${url}`);
        return whole;
      }
      const k = realKey(provider, token);
      return k == null ? whole : k;
    });
  }
  return out;
}

function registerAiKeys(dataDir) {
  keysFile = path.join(dataDir, "ai-keys.json");
  load();
  ipcMain.handle("cjw:aiKeys", (_e, op, a) => {
    const args = a && typeof a === "object" ? a : {};
    switch (op) {
      case "available": return available();
      case "set": return setKey(args.provider, args.key);
      case "delete": delete store.keys[String(args.provider || "")]; save(); return true;
      case "previews": {
        const out = {};
        for (const [p, e] of Object.entries(store.keys)) out[p] = { preview: e.preview, placeholder: placeholderFor(p) };
        return out;
      }
      case "setCustomBase":
        if (typeof args.url === "string" && args.url.trim() && args.url !== store.customBaseURL) {
          store.customBaseURL = args.url.trim();
          save();
        }
        return true;
      default: throw new Error(`Unknown key operation: ${op}`);
    }
  });
}

module.exports = { registerAiKeys, resolveHeaders };

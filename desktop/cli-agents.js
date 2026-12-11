// Classical Japanese Workbench — Windows app: built-in local CLI agents (Antigravity `agy`,
// Claude Code `claude`, Codex `codex`), replacing scripts/local_cli_bridge.py.
//
// The interface still speaks the bridge's little HTTP protocol (/health, /models, /chat, /cancel);
// src/electron-bridge.js hands those requests here instead of to a network port, so nothing listens
// on the network. Behaviour follows local_cli_bridge.py: each run happens in a fresh temporary
// folder, the prompt goes in on stdin (or a file), and the agent is told not to run commands or
// edit files (Claude Code without tools, Codex in a read-only sandbox).

"use strict";

const { ipcMain } = require("electron");
const { spawn, execFile } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");

const VERSION = "desktop-1";
const CLI_TIMEOUT_MS = 600 * 1000;
const IS_WIN = process.platform === "win32";
const ANSI_RE = /\x1B\[[0-9;]*[A-Za-z]/g;
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{2,}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,80}$/;
const CLI_NAMES = { antigravity: "agy", claude_code: "claude", codex: "codex" };

const active = new Map(); // requestId → child process

function cliEnv() {
  const env = { ...process.env, NO_COLOR: "1" };
  const home = os.homedir();
  const extra = IS_WIN
    ? [
        path.join(home, ".local", "bin"),
        path.join(home, ".antigravity", "antigravity", "bin"),
        path.join(process.env.APPDATA || "", "npm"),
        path.join(process.env.LOCALAPPDATA || "", "Programs", "Antigravity", "resources", "app", "bin")
      ]
    : [path.join(home, ".local", "bin"), path.join(home, ".antigravity", "antigravity", "bin"), path.join(home, ".claude", "local"),
       path.join(home, ".npm-global", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  const key = Object.keys(env).find(k => k.toLowerCase() === "path") || "PATH";
  env[key] = [...extra.filter(Boolean), env[key] || ""].join(path.delimiter);
  return env;
}

function isRunnableFile(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (IS_WIN) return /\.(exe|cmd|bat|com)$/i.test(p);
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function which(name) {
  const envPath = cliEnv();
  const dirs = String(envPath[Object.keys(envPath).find(k => k.toLowerCase() === "path")] || "").split(path.delimiter).filter(Boolean);
  const exts = IS_WIN ? ["", ...(process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)] : [""];
  for (const d of dirs) {
    for (const ext of exts) {
      const p = path.join(d, name + ext.toLowerCase());
      if (isRunnableFile(p)) return p;
    }
  }
  return null;
}

function resolveCli(provider, customPath) {
  const custom = String(customPath || "").trim().replace(/^"(.*)"$/, "$1");
  if (custom) {
    const expanded = custom.startsWith("~") ? path.join(os.homedir(), custom.slice(1)) : custom;
    if (path.isAbsolute(expanded) && isRunnableFile(expanded)) return expanded;
    if (!/[\\/]/.test(expanded)) {
      const found = which(expanded);
      if (found) return found;
    }
  }
  const name = CLI_NAMES[provider];
  if (!name) return null;
  const found = which(name);
  if (found) return found;
  const home = os.homedir();
  const fixed = IS_WIN
    ? {
        antigravity: [path.join(process.env.LOCALAPPDATA || "", "Programs", "Antigravity", "resources", "app", "bin", "agy.cmd")],
        claude_code: [path.join(home, ".local", "bin", "claude.exe"), path.join(process.env.APPDATA || "", "npm", "claude.cmd")],
        codex: [path.join(process.env.APPDATA || "", "npm", "codex.cmd")]
      }[provider] || []
    : [];
  return fixed.find(isRunnableFile) || null;
}

// .cmd/.bat launchers (npm installs) must go through cmd.exe. Only fixed words, checked model
// names and paths we made ever reach the command line; prompts always go via stdin or a file.
function quoteForCmd(arg) {
  const s = String(arg);
  if (/["%^&|<>!\r\n]/.test(s)) throw new Error(`Refusing to pass an unsafe value to the command line: ${s.slice(0, 40)}`);
  return `"${s}"`;
}

function startProcess(bin, args, cwd) {
  const opts = { cwd, env: cliEnv(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] };
  if (IS_WIN && /\.(cmd|bat)$/i.test(bin)) {
    const line = [bin, ...args].map(quoteForCmd).join(" ");
    return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...opts, windowsVerbatimArguments: true });
  }
  return spawn(bin, args, opts);
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
  else try { child.kill("SIGTERM"); } catch (_) {}
}

function runManaged(bin, args, cwd, stdinText, requestId, timeoutMs = CLI_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = startProcess(bin, args, cwd);
    } catch (err) {
      reject(err);
      return;
    }
    const key = requestId || crypto.randomUUID();
    active.set(key, child);
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    child.stdout.on("data", d => out.push(d));
    child.stderr.on("data", d => err.push(d));
    child.on("error", e => { clearTimeout(timer); active.delete(key); reject(e); });
    child.on("close", code => {
      clearTimeout(timer);
      active.delete(key);
      resolve({ code: code || 0, out: Buffer.concat(out).toString("utf8"), err: Buffer.concat(err).toString("utf8"), timedOut });
    });
    child.stdin.on("error", () => {});
    if (stdinText != null) child.stdin.end(stdinText, "utf8");
    else child.stdin.end();
  });
}

async function withTempDir(prefix, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function stageImages(messages, dir) {
  const staged = [];
  let n = 0;
  for (const m of messages) {
    for (const img of (m && m.images) || []) {
      const b64 = img && img.base64Data;
      if (!b64) continue;
      const raw = Buffer.from(String(b64), "base64");
      if (!raw.length) continue;
      n++;
      const mime = String((img && img.mimeType) || "image/png").toLowerCase();
      const ext = /jpe?g/.test(mime) ? "jpg" : "png";
      const p = path.join(dir, `page_${n}.${ext}`);
      await fsp.writeFile(p, raw);
      staged.push(p);
    }
  }
  return staged;
}

function headlessPrompt(systemPrompt, messages, images, refStyle) {
  const sections = [
    "[Headless Execution Rules]\nDo NOT run shell commands, do NOT search external directories, do NOT write or edit files, " +
    "and do NOT spawn subagents. Only inspect the attached image file(s) in the current directory " +
    "(if any) and output your final answer directly."
  ];
  if (String(systemPrompt || "").trim()) sections.push(`[System Instructions]\n${String(systemPrompt).trim()}`);
  if (images.length) {
    if (refStyle === "at") sections.push(`[Attached Page Images — inspect all of these files in the current directory]\n${images.map(p => "@" + path.basename(p)).join(" ")}`);
    else if (refStyle === "path") sections.push(`[Attached Page Images — read all of these files in the current directory before answering]\n${images.map(p => "- ./" + path.basename(p)).join("\n")}`);
    else sections.push(`[Attached Page Images]\n${images.length} image(s) attached.`);
  }
  if (messages.length === 1) sections.push(String(messages[0].text || ""));
  else sections.push("[Conversation]\n" + messages.map(m => `${m.role === "assistant" ? "Assistant" : "User"}:\n${m.text || ""}`).join("\n\n---\n\n"));
  return sections.join("\n\n");
}

function modelArgs(model, ignore) {
  const m = String(model || "").trim();
  if (!m || ignore.includes(m.toLowerCase())) return [];
  if (!SAFE_MODEL_RE.test(m)) throw new Error(`Model name not allowed: ${m}`);
  return ["--model", m];
}

async function callAntigravity(bin, model, systemPrompt, messages, requestId) {
  return withTempDir("cjw_agy_", async dir => {
    const images = await stageImages(messages, dir);
    // The prompt always goes in a file: it never has to pass through the Windows command line
    await fsp.writeFile(path.join(dir, "prompt_input.txt"), headlessPrompt(systemPrompt, messages, images, "at"), "utf8");
    const args = ["-p", "Read and follow all instructions in @prompt_input.txt verbatim.", "--output-format", "stream-json",
      "--print-timeout", "600s", ...modelArgs(model, ["auto"])];
    const r = await runManaged(bin, args, dir, null, requestId);
    if (r.timedOut) throw new Error("Antigravity CLI timed out after 10 minutes.");
    let response = "";
    let error = "";
    const deltas = [];
    for (const raw of r.out.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line.startsWith("{")) continue;
      let obj;
      try { obj = JSON.parse(line); } catch (_) { continue; }
      if (obj.event === "result" && obj.result && typeof obj.result === "object") {
        if (obj.result.error) error = String(obj.result.error);
        if (typeof obj.result.response === "string" && obj.result.response.trim()) response = obj.result.response.trim();
      } else if (obj.event === "step_update" && obj.step_update && typeof obj.step_update.text_delta === "string") {
        deltas.push(obj.step_update.text_delta);
      } else {
        if (obj.error) error = String(obj.error);
        if (typeof obj.response === "string" && obj.response.trim()) response = obj.response.trim();
        else if (typeof obj.text === "string" && obj.text.trim()) response = obj.text.trim();
      }
    }
    if (error) throw new Error(`Antigravity CLI error: ${error}`);
    let reply = response || deltas.join("").trim();
    if (!reply) {
      if (r.code !== 0) throw new Error(`Antigravity CLI failed: ${(r.err.trim() || r.out.trim() || `Exit status ${r.code}`).slice(0, 380)}`);
      reply = r.out.trim();
    }
    if (!reply) throw new Error('Antigravity CLI returned empty output. Run `agy -p "hello"` in a terminal to check you are signed in.');
    return { reply, truncated: false, finishReason: "stop" };
  });
}

async function callClaudeCode(bin, model, systemPrompt, messages, requestId) {
  return withTempDir("cjw_claude_", async dir => {
    const images = await stageImages(messages, dir);
    const prompt = headlessPrompt(systemPrompt, messages, images, images.length ? "path" : "none");
    const args = ["-p", "--output-format", "json", "--no-session-persistence",
      ...(images.length ? ["--allowedTools", "Read"] : ["--tools", ""]), ...modelArgs(model, ["auto", "default"])];
    const r = await runManaged(bin, args, dir, prompt, requestId);
    if (r.timedOut) throw new Error("Claude Code CLI timed out after 10 minutes.");
    const trimmed = r.out.trim();
    let reply = "";
    let parsedErr = "";
    if (trimmed.startsWith("{")) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj.is_error) parsedErr = String(obj.result || obj.error || "Claude Code returned an error.");
        else if (typeof obj.result === "string") reply = obj.result.trim();
      } catch (_) {}
    }
    if (parsedErr) throw new Error(`Claude Code CLI error: ${parsedErr.slice(0, 380)}`);
    if (!reply) {
      if (r.code !== 0) throw new Error(`Claude Code CLI failed: ${(r.err.trim() || trimmed || `Exit status ${r.code}`).slice(0, 380)}`);
      reply = trimmed;
    }
    if (!reply) throw new Error('Claude Code CLI returned empty output. Run `claude -p "hello"` in a terminal to check you are signed in.');
    return { reply, truncated: false, finishReason: "stop" };
  });
}

async function callCodex(bin, model, systemPrompt, messages, requestId) {
  return withTempDir("cjw_codex_", async dir => {
    const images = await stageImages(messages, dir);
    const outFile = path.join(dir, "codex_last_message.txt");
    const prompt = headlessPrompt(systemPrompt, messages, images, "attached");
    const args = ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "-o", outFile, ...modelArgs(model, ["auto", "default"])];
    images.forEach(p => args.push("-i", p));
    args.push("-");
    const r = await runManaged(bin, args, dir, prompt, requestId);
    if (r.timedOut) throw new Error("Codex CLI timed out after 10 minutes.");
    let reply = "";
    try { reply = (await fsp.readFile(outFile, "utf8")).trim(); } catch (_) {}
    if (!reply) {
      if (r.code !== 0) throw new Error(`Codex CLI failed: ${(r.err.trim() || r.out.trim() || `Exit status ${r.code}`).slice(0, 380)}`);
      reply = r.out.trim();
    }
    if (!reply) throw new Error('Codex CLI returned empty output. Run `codex exec "hello"` in a terminal to check you are signed in.');
    return { reply, truncated: false, finishReason: "stop" };
  });
}

async function antigravityModels(bin) {
  const r = await withTempDir("cjw_agy_models_", dir => runManaged(bin, ["models"], dir, null, null, 25000));
  if (r.timedOut) throw new Error("`agy models` timed out after 25 seconds.");
  if (r.code !== 0 && !r.out.trim()) throw new Error(`\`agy models\` failed: ${r.err.trim() || `Exit ${r.code}`}`);
  const skip = new Set(["model", "models", "available", "id", "name", "tier", "default", "description", "identifier", "alias", "plan"]);
  const seen = new Set();
  const parsed = [];
  for (const raw of r.out.replace(ANSI_RE, "").split(/\r?\n/)) {
    let line = raw.trim();
    while (line && "*•✓✔→▸-│|".includes(line[0])) line = line.slice(1).trim();
    const cand = (line.split(/[\s|│]+/)[0] || "").toLowerCase();
    if ((cand.includes("-") || cand === "auto") && !skip.has(cand) && MODEL_ID_RE.test(cand) && !seen.has(cand)) {
      seen.add(cand);
      parsed.push(cand);
    }
  }
  return parsed;
}

// Answers one bridge request: { method, path, query, body } → { status, json }
async function handleRequest(req) {
  const p = String(req.path || "/");
  const q = req.query || {};
  const body = req.body && typeof req.body === "object" ? req.body : {};

  if (req.method === "GET" && (p === "/" || p === "/health")) {
    const cli = {};
    for (const pid of Object.keys(CLI_NAMES)) {
      const found = resolveCli(pid, q[`${pid}Path`]);
      cli[pid] = { available: Boolean(found), path: found || "" };
    }
    return { status: 200, json: { ok: true, version: VERSION, builtIn: true, cli } };
  }

  if (req.method === "GET" && p === "/models") {
    const pid = q.provider || "antigravity";
    if (pid === "antigravity") {
      const bin = resolveCli("antigravity", q.binaryPath);
      if (!bin) return { status: 404, json: { ok: false, error: "Antigravity CLI (agy) not found on this computer." } };
      return { status: 200, json: { ok: true, models: await antigravityModels(bin) } };
    }
    if (pid === "claude_code") return { status: 200, json: { ok: true, models: ["sonnet", "opus", "haiku", "claude-sonnet-4-6", "claude-opus-4-6"] } };
    if (pid === "codex") return { status: 200, json: { ok: true, models: ["default", "gpt-5.4", "gpt-5.3-codex", "o3"] } };
    return { status: 400, json: { ok: false, error: `Unknown CLI provider: ${pid}` } };
  }

  if (req.method === "POST" && p === "/cancel") {
    const id = body.requestId;
    const targets = id && active.has(id) ? [id] : Array.from(active.keys());
    targets.forEach(k => killTree(active.get(k)));
    return { status: 200, json: { ok: true, terminated: targets.length } };
  }

  if (req.method === "POST" && p === "/chat") {
    const pid = String(body.provider || "antigravity");
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const requestId = String(body.requestId || crypto.randomUUID());
    const bin = resolveCli(pid, body.binaryPath);
    if (!bin) {
      return { status: 404, json: { ok: false, error: `${pid} CLI (\`${CLI_NAMES[pid] || pid}\`) was not found on this computer. Install it and sign in once in a terminal, or set its full path in Settings.` } };
    }
    const run = { antigravity: callAntigravity, claude_code: callClaudeCode, codex: callCodex }[pid];
    if (!run) return { status: 400, json: { ok: false, error: `Unsupported local CLI provider: ${pid}` } };
    const res = await run(bin, String(body.model || ""), String(body.systemPrompt || ""), messages, requestId);
    return { status: 200, json: { ok: true, ...res } };
  }

  return { status: 404, json: { ok: false, error: "Not found" } };
}

function registerCliAgents() {
  ipcMain.handle("cjw:cliAgent", async (_e, req) => {
    try {
      return await handleRequest(req && typeof req === "object" ? req : {});
    } catch (err) {
      return { status: 500, json: { ok: false, error: (err && err.message) || String(err) } };
    }
  });
}

function cancelAllCliAgents() {
  for (const child of active.values()) killTree(child);
}

module.exports = { registerCliAgents, cancelAllCliAgents, _handleRequest: handleRequest };

// Built-in CLI agents: fake `claude` / `codex` launchers (.cmd, like npm installs) stand in for the
// real CLIs, so this checks how the app starts them, passes the prompt, reads replies and cancels.
// Run from desktop\:  node tests/cli-agents.mjs
import { _electron as electron } from "playwright";
import { launchOptions } from "./launch-options.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cjw-cli-"));
const dataDir = path.join(tmp, "data");
const binDir = path.join(tmp, "fake bin"); // a space in the path, like many Windows user folders
fs.mkdirSync(binDir);
let failures = 0;

function check(ok, label, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
}

// Fake Claude Code: prints the JSON `claude -p --output-format json` prints; "SLOW" in the prompt waits
fs.writeFileSync(path.join(binDir, "fake-claude.js"), `
let input = "";
process.stdin.on("data", d => input += d).on("end", () => {
  const reply = { result: "CLAUDE:" + JSON.stringify(process.argv.slice(2)) + "|" + (input.includes("こんにちは") ? "prompt-ok" : "prompt-missing") + "|cwd=" + process.cwd() };
  if (input.includes("SLOW")) { require("fs").writeFileSync(${JSON.stringify(path.join(tmp, "slow-started.txt"))}, String(process.pid)); setTimeout(() => console.log(JSON.stringify(reply)), 30000); }
  else console.log(JSON.stringify(reply));
});`);
fs.writeFileSync(path.join(binDir, "claude.cmd"), `@echo off\r\nnode "%~dp0fake-claude.js" %*\r\n`);

// Fake Codex: writes its answer to the -o file
fs.writeFileSync(path.join(binDir, "fake-codex.js"), `
const a = process.argv.slice(2); const o = a[a.indexOf("-o") + 1];
let input = ""; process.stdin.on("data", d => input += d).on("end", () => {
  require("fs").writeFileSync(o, "CODEX:" + (a.includes("read-only") ? "sandboxed" : "NOT-SANDBOXED") + "|" + (input.includes("こんにちは") ? "prompt-ok" : "prompt-missing"));
});`);
fs.writeFileSync(path.join(binDir, "codex.cmd"), `@echo off\r\nnode "%~dp0fake-codex.js" %*\r\n`);

try {
  const app = await electron.launch(launchOptions(dataDir));
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  await page.waitForFunction(() => window.__CJW_BOOT_APPLIED__ === true, null, { timeout: 30000 });

  // Point the two providers at the fakes (Settings → AI → CLI path)
  await page.evaluate(async ([c, x]) => {
    await nativeBridge.invoke("aiUpdatePrefs", { provider: "claude_code", cliPath: c });
    await nativeBridge.invoke("aiUpdatePrefs", { provider: "codex", cliPath: x });
  }, [path.join(binDir, "claude.cmd"), path.join(binDir, "codex.cmd")]);

  const cfg = await page.evaluate(() => nativeBridge.invoke("aiGetConfig"));
  const cc = cfg.providers.find(p => p.id === "claude_code");
  check(cfg.cliBridgeConnected === true, "built-in agents available without the helper script");
  check(cc.cliAvailable && cc.cliDetectedPath.endsWith("claude.cmd"), "Claude Code found at the chosen path", cc.cliDetectedPath);
  check(cc.name === "Claude Code (Local CLI)", "provider name", cc.name);

  const r1 = await page.evaluate(() => nativeBridge.invoke("aiChat", { provider: "claude_code", model: "sonnet", messages: [{ role: "user", text: "こんにちは \"quotes\" & %PATH% ^ | < > !" }] }));
  const reply = (r1 && r1.reply) || "";
  check(reply.includes("prompt-ok"), "prompt reaches Claude Code intact (via stdin)", reply.slice(0, 60));
  check(reply.includes('"--tools",""') && reply.includes('"--model","sonnet"'), "runs with no tools and the chosen model", reply.slice(7, 110));
  check(/cwd=.*cjw_claude_/i.test(reply), "runs in a fresh temporary folder");
  check(!fs.readdirSync(os.tmpdir()).some(n => n.startsWith("cjw_claude_") && reply.includes(n)), "temporary folder removed afterwards");

  const r2 = await page.evaluate(() => nativeBridge.invoke("aiChat", { provider: "codex", model: "default", messages: [{ role: "user", text: "こんにちは" }] }));
  check(r2 && r2.reply === "CODEX:sandboxed|prompt-ok", "Codex runs read-only and returns its answer", r2 && r2.reply);

  const bad = await page.evaluate(() => nativeBridge.invoke("aiChat", { provider: "claude_code", model: "x\" & calc", messages: [{ role: "user", text: "hi" }] }).then(() => "ran", e => e.message));
  check(/Model name not allowed/.test(bad), "unsafe model names are refused", bad.slice(0, 60));

  // Stop: the CLI process (and the node process it started) is ended
  const stopped = await page.evaluate(async () => {
    const run = nativeBridge.invoke("aiChat", { provider: "claude_code", messages: [{ role: "user", text: "こんにちは SLOW" }] }).then(() => "finished", e => e.message);
    await new Promise(r => setTimeout(r, 2500));
    await nativeBridge.invoke("aiCancel");
    return run;
  });
  check(/Stopped/i.test(stopped), "Stop ends the run", stopped);
  await new Promise(r => setTimeout(r, 1500));
  let alive = false;
  try { const pid = Number(fs.readFileSync(path.join(tmp, "slow-started.txt"), "utf8")); process.kill(pid, 0); alive = true; } catch (_) {}
  check(!alive, "the CLI process is gone after Stop");

  // The real Claude Code on this PC is found when no path is set
  await page.evaluate(() => nativeBridge.invoke("aiUpdatePrefs", { provider: "claude_code", cliPath: "" }));
  const cfg2 = await page.evaluate(() => nativeBridge.invoke("aiGetConfig"));
  const cc2 = cfg2.providers.find(p => p.id === "claude_code");
  console.log(`INFO  installed Claude Code detected: ${cc2.cliDetectedPath || "(none)"}`);

  const exited = new Promise(r => app.process().once("exit", r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(w => w.close()));
  await exited;
  check(errors.length === 0, "no errors in the page", errors.slice(0, 3).join(" | "));
} catch (err) {
  console.error(err);
  failures++;
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
process.exit(failures ? 1 : 0);

#!/usr/bin/env python3
"""
Local CLI Bridge for Classical Japanese Workbench (Web Edition)

Allows the browser-based Classical Japanese Workbench (.html or GitHub Pages)
to use your locally installed & signed-in AI CLIs without separate API keys:
  - Google Antigravity (`agy`)
  - Claude Code (`claude`)
  - OpenAI Codex (`codex`)

Usage:
  python3 scripts/local_cli_bridge.py
  python3 scripts/local_cli_bridge.py --port 8787

Zero external dependencies (Python 3 standard library only).
Binds strictly to 127.0.0.1 (localhost) by default.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

VERSION = "1.0.0"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8787
CLI_TIMEOUT_SECONDS = 600

ANSI_RE = re.compile(r"\x1B\[[0-9;]*[A-Za-z]")
MODEL_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{2,}$")

ACTIVE_PROCS_LOCK = threading.Lock()
ACTIVE_PROCS: dict[str, subprocess.Popen] = {}


def build_cli_env() -> dict[str, str]:
    env = os.environ.copy()
    home = str(Path.home())
    if platform.system() == "Windows":
        extra = [
            os.path.join(home, ".local", "bin"),
            os.path.join(home, ".antigravity", "antigravity", "bin"),
            os.path.join(os.environ.get("APPDATA", ""), "npm"),
            os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "Antigravity", "resources", "app", "bin"),
        ]
        sep = ";"
    else:
        extra = [
            f"{home}/.local/bin",
            f"{home}/.antigravity/antigravity/bin",
            f"{home}/.claude/local",
            f"{home}/.npm-global/bin",
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
        ]
        sep = ":"
    existing = env.get("PATH", "")
    parts = [p for p in extra if p] + ([existing] if existing else [])
    env["PATH"] = sep.join(parts)
    env["NO_COLOR"] = "1"
    return env


def resolve_cli_binary(provider: str, custom_path: str = "") -> str | None:
    custom = (custom_path or "").strip()
    if custom:
        expanded = os.path.expanduser(custom)
        if os.path.isfile(expanded) and os.access(expanded, os.X_OK):
            return expanded
        found_custom = shutil.which(expanded)
        if found_custom:
            return found_custom

    env_path = build_cli_env().get("PATH", "")
    home = str(Path.home())
    is_win = platform.system() == "Windows"

    candidates: dict[str, list[str]] = {
        "antigravity": [
            "agy",
            f"{home}/.antigravity/antigravity/bin/agy",
            "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
            "/Applications/Google Antigravity.app/Contents/Resources/app/bin/agy",
            f"{home}/.local/bin/agy",
            "/opt/homebrew/bin/agy",
            "/usr/local/bin/agy",
        ],
        "claude_code": [
            "claude",
            f"{home}/.local/bin/claude",
            f"{home}/.claude/local/claude",
            f"{home}/.npm-global/bin/claude",
            "/opt/homebrew/bin/claude",
            "/usr/local/bin/claude",
        ],
        "codex": [
            "codex",
            f"{home}/.local/bin/codex",
            f"{home}/.npm-global/bin/codex",
            "/opt/homebrew/bin/codex",
            "/usr/local/bin/codex",
        ],
    }

    if is_win:
        appdata = os.environ.get("APPDATA", "")
        localappdata = os.environ.get("LOCALAPPDATA", "")
        candidates["antigravity"].extend([
            "agy.cmd", "agy.exe",
            os.path.join(localappdata, "Programs", "Antigravity", "resources", "app", "bin", "agy.cmd"),
        ])
        candidates["claude_code"].extend([
            "claude.cmd", "claude.exe",
            os.path.join(appdata, "npm", "claude.cmd"),
        ])
        candidates["codex"].extend([
            "codex.cmd", "codex.exe",
            os.path.join(appdata, "npm", "codex.cmd"),
        ])

    for cand in candidates.get(provider, []):
        if os.path.sep in cand or (os.path.altsep and os.path.altsep in cand):
            if os.path.isfile(cand) and os.access(cand, os.X_OK):
                return cand
        else:
            found = shutil.which(cand, path=env_path)
            if found:
                return found
    return None


def stage_images(messages: list[dict], work_dir: Path) -> list[Path]:
    staged: list[Path] = []
    counter = 0
    for msg in messages:
        for img in msg.get("images") or []:
            b64 = (img or {}).get("base64Data") or ""
            if not b64:
                continue
            try:
                raw = base64.b64decode(b64)
            except Exception:
                continue
            if not raw:
                continue
            counter += 1
            mime = str((img or {}).get("mimeType") or "image/png").lower()
            ext = "jpg" if "jpeg" in mime or "jpg" in mime else "png"
            out_path = work_dir / f"page_{counter}.{ext}"
            out_path.write_bytes(raw)
            staged.append(out_path)
    return staged


def build_headless_prompt(
    system_prompt: str,
    messages: list[dict],
    image_paths: list[Path],
    image_ref_style: str = "at",
) -> str:
    sections: list[str] = [
        "[Headless Execution Rules]\n"
        "Do NOT run shell commands, do NOT search external directories, do NOT write or edit files, "
        "and do NOT spawn subagents. Only inspect the attached image file(s) in the current directory "
        "(if any) and output your final answer directly."
    ]
    if system_prompt.strip():
        sections.append(f"[System Instructions]\n{system_prompt.strip()}")
    if image_paths:
        if image_ref_style == "at":
            refs = " ".join(f"@{p.name}" for p in image_paths)
            sections.append(f"[Attached Page Images — inspect all of these files in the current directory]\n{refs}")
        elif image_ref_style == "path":
            refs = "\n".join(f"- ./{p.name}" for p in image_paths)
            sections.append(f"[Attached Page Images — read all of these files in the current directory before answering]\n{refs}")
        else:
            sections.append(f"[Attached Page Images]\n{len(image_paths)} image(s) attached.")
    if len(messages) == 1:
        sections.append(str(messages[0].get("text") or ""))
    else:
        transcript_parts = []
        for m in messages:
            speaker = "Assistant" if m.get("role") == "assistant" else "User"
            transcript_parts.append(f"{speaker}:\n{m.get('text') or ''}")
        sections.append("[Conversation]\n" + "\n\n---\n\n".join(transcript_parts))
    return "\n\n".join(sections)


def run_managed_process(
    cmd: list[str],
    cwd: Path,
    stdin_text: str | None = None,
    request_id: str | None = None,
    timeout: int = CLI_TIMEOUT_SECONDS,
) -> tuple[int, str, str, bool]:
    req_key = request_id or str(uuid.uuid4())
    proc = subprocess.Popen(
        cmd,
        cwd=str(cwd),
        env=build_cli_env(),
        stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    with ACTIVE_PROCS_LOCK:
        ACTIVE_PROCS[req_key] = proc

    timed_out = False
    try:
        stdout, stderr = proc.communicate(input=stdin_text, timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            proc.terminate()
            stdout, stderr = proc.communicate(timeout=5)
        except Exception:
            proc.kill()
            stdout, stderr = proc.communicate()
    finally:
        with ACTIVE_PROCS_LOCK:
            ACTIVE_PROCS.pop(req_key, None)

    return proc.returncode or 0, stdout or "", stderr or "", timed_out


def fetch_antigravity_models(binary_path: str) -> list[str]:
    rc, out, err, timed_out = run_managed_process([binary_path, "models"], cwd=Path.home(), timeout=25)
    if timed_out:
        raise RuntimeError("`agy models` timed out after 25 seconds.")
    if rc != 0 and not out.strip():
        raise RuntimeError(f"`agy models` failed: {err.strip() or f'Exit {rc}'}")

    clean = ANSI_RE.sub("", out)
    skip_words = {"model", "models", "available", "id", "name", "tier", "default", "description", "identifier", "alias", "plan"}
    seen: set[str] = set()
    parsed: list[str] = []
    for raw_line in clean.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        while line and line[0] in "*•✓✔→▸-│|":
            line = line[1:].strip()
        tokens = re.split(r"[\s|│]+", line)
        if not tokens:
            continue
        cand = tokens[0].lower()
        if (("-" in cand) or cand == "auto") and cand not in skip_words and MODEL_ID_RE.match(cand):
            if cand not in seen:
                seen.add(cand)
                parsed.append(cand)
    return parsed


def call_antigravity(
    binary_path: str,
    model: str,
    system_prompt: str,
    messages: list[dict],
    request_id: str | None = None,
) -> dict:
    with tempfile.TemporaryDirectory(prefix="cjw_agy_") as tmp:
        work_dir = Path(tmp)
        images = stage_images(messages, work_dir)
        full_prompt = build_headless_prompt(system_prompt, messages, images, image_ref_style="at")
        if len(full_prompt.encode("utf-8")) > 32768:
            (work_dir / "prompt_input.txt").write_text(full_prompt, encoding="utf-8")
            prompt_arg = "Read and follow all instructions in @prompt_input.txt verbatim."
        else:
            prompt_arg = full_prompt

        cmd = [binary_path, "-p", prompt_arg, "--output-format", "stream-json", "--print-timeout", "600s"]
        clean_model = (model or "").strip()
        if clean_model and clean_model.lower() != "auto":
            cmd.extend(["--model", clean_model])

        rc, out, err, timed_out = run_managed_process(cmd, cwd=work_dir, request_id=request_id)
        if timed_out:
            raise RuntimeError("Antigravity CLI timed out after 10 minutes.")

        result_response = ""
        result_error = ""
        streamed_deltas: list[str] = []
        for raw_line in out.splitlines():
            line = raw_line.strip()
            if not line.startswith("{"):
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            ev = obj.get("event")
            if ev == "result" and isinstance(obj.get("result"), dict):
                res = obj["result"]
                if res.get("error"):
                    result_error = str(res["error"])
                if isinstance(res.get("response"), str) and res["response"].strip():
                    result_response = res["response"].strip()
            elif ev == "step_update" and isinstance(obj.get("step_update"), dict):
                delta = obj["step_update"].get("text_delta")
                if isinstance(delta, str) and delta:
                    streamed_deltas.append(delta)
            else:
                if obj.get("error"):
                    result_error = str(obj["error"])
                if isinstance(obj.get("response"), str) and obj["response"].strip():
                    result_response = obj["response"].strip()
                elif isinstance(obj.get("text"), str) and obj["text"].strip():
                    result_response = obj["text"].strip()

        if result_error:
            raise RuntimeError(f"Antigravity CLI error: {result_error}")
        reply = result_response or "".join(streamed_deltas).strip()
        if not reply:
            if rc != 0:
                detail = err.strip() or out.strip() or f"Exit status {rc}"
                raise RuntimeError(f"Antigravity CLI failed: {detail[:380]}")
            reply = out.strip()
        if not reply:
            raise RuntimeError('Antigravity CLI returned empty output. Run `agy -p "hello"` in Terminal to verify your sign-in session.')
        return {"reply": reply, "truncated": False, "finishReason": "stop"}


def call_claude_code(
    binary_path: str,
    model: str,
    system_prompt: str,
    messages: list[dict],
    request_id: str | None = None,
) -> dict:
    with tempfile.TemporaryDirectory(prefix="cjw_claude_") as tmp:
        work_dir = Path(tmp)
        images = stage_images(messages, work_dir)
        full_prompt = build_headless_prompt(
            system_prompt,
            messages,
            images,
            image_ref_style="path" if images else "none",
        )

        cmd = [
            binary_path,
            "-p",
            "--output-format", "json",
            "--no-session-persistence",
        ]
        if images:
            cmd.extend(["--allowedTools", "Read"])
        else:
            cmd.extend(["--tools", ""])

        clean_model = (model or "").strip()
        if clean_model and clean_model.lower() not in ("auto", "default"):
            cmd.extend(["--model", clean_model])

        rc, out, err, timed_out = run_managed_process(cmd, cwd=work_dir, stdin_text=full_prompt, request_id=request_id)
        if timed_out:
            raise RuntimeError("Claude Code CLI timed out after 10 minutes.")

        reply = ""
        parsed_err = ""
        trimmed_out = out.strip()
        if trimmed_out.startswith("{"):
            try:
                obj = json.loads(trimmed_out)
                if obj.get("is_error"):
                    parsed_err = str(obj.get("result") or obj.get("error") or "Claude Code returned an error.")
                elif isinstance(obj.get("result"), str):
                    reply = obj["result"].strip()
            except Exception:
                pass

        if parsed_err:
            raise RuntimeError(f"Claude Code CLI error: {parsed_err[:380]}")
        if not reply:
            if rc != 0:
                detail = err.strip() or trimmed_out or f"Exit status {rc}"
                raise RuntimeError(f"Claude Code CLI failed: {detail[:380]}")
            reply = trimmed_out
        if not reply:
            raise RuntimeError('Claude Code CLI returned empty output. Run `claude -p "hello"` in Terminal to verify your sign-in session.')
        return {"reply": reply, "truncated": False, "finishReason": "stop"}


def call_codex(
    binary_path: str,
    model: str,
    system_prompt: str,
    messages: list[dict],
    request_id: str | None = None,
) -> dict:
    with tempfile.TemporaryDirectory(prefix="cjw_codex_") as tmp:
        work_dir = Path(tmp)
        images = stage_images(messages, work_dir)
        out_file = work_dir / "codex_last_message.txt"
        full_prompt = build_headless_prompt(system_prompt, messages, images, image_ref_style="attached")

        cmd = [
            binary_path,
            "exec",
            "--skip-git-repo-check",
            "--sandbox", "read-only",
            "-o", str(out_file),
        ]
        clean_model = (model or "").strip()
        if clean_model and clean_model.lower() not in ("auto", "default"):
            cmd.extend(["--model", clean_model])
        for img_path in images:
            cmd.extend(["-i", str(img_path)])
        cmd.append("-")

        rc, out, err, timed_out = run_managed_process(cmd, cwd=work_dir, stdin_text=full_prompt, request_id=request_id)
        if timed_out:
            raise RuntimeError("Codex CLI timed out after 10 minutes.")

        reply = ""
        if out_file.is_file():
            reply = out_file.read_text(encoding="utf-8", errors="replace").strip()
        if not reply:
            if rc != 0:
                detail = err.strip() or out.strip() or f"Exit status {rc}"
                raise RuntimeError(f"Codex CLI failed: {detail[:380]}")
            reply = out.strip()
        if not reply:
            raise RuntimeError('Codex CLI returned empty output. Run `codex exec "hello"` in Terminal to verify your sign-in session.')
        return {"reply": reply, "truncated": False, "finishReason": "stop"}


class BridgeHandler(BaseHTTPRequestHandler):
    server_version = f"CJWLocalCLIBridge/{VERSION}"

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write(f"[bridge] {self.address_string()} - {fmt % args}\n")

    def _send_cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)

        if parsed.path in ("/", "/health"):
            cli_info = {}
            for pid in ("antigravity", "claude_code", "codex"):
                custom = (qs.get(f"{pid}Path") or [""])[0]
                path = resolve_cli_binary(pid, custom)
                cli_info[pid] = {"available": bool(path), "path": path or ""}
            self._send_json(200, {"ok": True, "version": VERSION, "cli": cli_info})
            return

        if parsed.path == "/models":
            pid = (qs.get("provider") or ["antigravity"])[0]
            custom = (qs.get("binaryPath") or [""])[0]
            try:
                if pid == "antigravity":
                    bin_path = resolve_cli_binary("antigravity", custom)
                    if not bin_path:
                        self._send_json(404, {"ok": False, "error": "Antigravity CLI (agy) not found on this machine."})
                        return
                    models = fetch_antigravity_models(bin_path)
                    self._send_json(200, {"ok": True, "models": models})
                    return
                if pid == "claude_code":
                    self._send_json(200, {"ok": True, "models": ["sonnet", "opus", "haiku", "claude-sonnet-4-6", "claude-opus-4-6"]})
                    return
                if pid == "codex":
                    self._send_json(200, {"ok": True, "models": ["default", "gpt-5.4", "gpt-5.3-codex", "o3"]})
                    return
                self._send_json(400, {"ok": False, "error": f"Unknown CLI provider: {pid}"})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            self._send_json(400, {"ok": False, "error": "Invalid JSON body"})
            return

        if parsed.path == "/cancel":
            req_id = body.get("requestId")
            terminated = 0
            with ACTIVE_PROCS_LOCK:
                targets = [req_id] if req_id and req_id in ACTIVE_PROCS else list(ACTIVE_PROCS.keys())
                for k in targets:
                    proc = ACTIVE_PROCS.get(k)
                    if proc and proc.poll() is None:
                        try:
                            proc.terminate()
                            terminated += 1
                        except Exception:
                            pass
            self._send_json(200, {"ok": True, "terminated": terminated})
            return

        if parsed.path == "/chat":
            pid = str(body.get("provider") or "antigravity")
            model = str(body.get("model") or "")
            system_prompt = str(body.get("systemPrompt") or "")
            messages = body.get("messages") if isinstance(body.get("messages"), list) else []
            custom_path = str(body.get("binaryPath") or "")
            request_id = str(body.get("requestId") or uuid.uuid4())

            bin_path = resolve_cli_binary(pid, custom_path)
            if not bin_path:
                cli_name = {"antigravity": "agy", "claude_code": "claude", "codex": "codex"}.get(pid, pid)
                self._send_json(
                    404,
                    {"ok": False, "error": f"{pid} CLI (`{cli_name}`) was not found on this machine. Install it and sign in once in Terminal, or set its full path in Settings."},
                )
                return

            try:
                if pid == "antigravity":
                    res = call_antigravity(bin_path, model, system_prompt, messages, request_id=request_id)
                elif pid == "claude_code":
                    res = call_claude_code(bin_path, model, system_prompt, messages, request_id=request_id)
                elif pid == "codex":
                    res = call_codex(bin_path, model, system_prompt, messages, request_id=request_id)
                else:
                    self._send_json(400, {"ok": False, "error": f"Unsupported local CLI provider: {pid}"})
                    return
                self._send_json(200, {"ok": True, **res})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        self._send_json(404, {"ok": False, "error": "Not found"})


def main() -> int:
    parser = argparse.ArgumentParser(description="Local CLI Bridge for Classical Japanese Workbench (Web)")
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"Bind host (default: {DEFAULT_HOST})")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"Bind port (default: {DEFAULT_PORT})")
    args = parser.parse_args()

    print(f"Classical Japanese Workbench — Local CLI Bridge v{VERSION}")
    print(f"Listening on http://{args.host}:{args.port} (Ctrl+C to stop)")
    for pid, label in (("antigravity", "Antigravity (agy)"), ("claude_code", "Claude Code (claude)"), ("codex", "Codex (codex)")):
        found = resolve_cli_binary(pid)
        status = f"READY ({found})" if found else "not found in PATH"
        print(f"  - {label}: {status}")

    server = ThreadingHTTPServer((args.host, args.port), BridgeHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped Local CLI Bridge.")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""
Build & Sync Script for Classical Japanese Workbench (Web Edition)

Usage:
  python3 scripts/build_web.py                                  # Build dist/Classical-Japanese-Workbench.html from src/
  python3 scripts/build_web.py --sync-from-mac <MAC_WEBUI_DIR>  # Sync UI from Mac Resources/WebUI/ into src/ and rebuild
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT_DIR / "src"
DIST_DIR = ROOT_DIR / "dist"
OUTPUT_HTML = DIST_DIR / "Classical-Japanese-Workbench.html"

FAVICON_TAG = (
    '<link rel="icon" href="data:image/svg+xml,'
    "%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E"
    "%3Crect width='64' height='64' rx='14' fill='%239e3d2c'/%3E"
    "%3Ctext x='32' y='46' text-anchor='middle' font-size='38' "
    "font-family='Hiragino Mincho ProN,Yu Mincho,Noto Serif JP,serif' "
    "fill='%23fbf8f1'%3E%E8%AE%80%3C/text%3E%3C/svg%3E\">"
)


def transform_index_html(raw: str) -> str:
    out = raw
    # Remove restrictive native WKWebView dict:/connect-src-'none' meta tag so browser fetch & pdf.js work cleanly
    out = re.sub(r'\s*<meta\s+http-equiv="Content-Security-Policy"[^>]*>', "", out, count=1)
    if 'rel="icon"' not in out:
        out = out.replace(
            "<title>Classical Japanese Workbench</title>",
            "<title>Classical Japanese Workbench</title>\n" + FAVICON_TAG,
            1,
        )
    out = out.replace('<body class="ruby-full">', '<body class="ruby-full is-fullscreen">', 1)
    if "./mdict-browser.js" not in out:
        out = out.replace(
            '<script src="./seed-corpus.js"></script>',
            '<script src="./mdict-browser.js"></script>\n'
            '<script src="./browser-bridge.js"></script>\n'
            '<script src="./seed-corpus.js"></script>',
            1,
        )
    out = out.replace("Reveal Local Data Folder", "Browser Storage &amp; Snapshots…")
    return out


def transform_app_js(raw: str) -> str:
    out = raw
    out = out.replace("Reveal Local Data Folder", "Browser Storage &amp; Snapshots…")
    out = out.replace(
        "Use Export ▾ → Browser Storage &amp; Snapshots… to inspect or restore a backup from Backups/.",
        "Use Export ▾ → Browser Storage & Snapshots… to inspect or restore a safety snapshot.",
    )
    out = re.sub(
        r">[~A-Za-z0-9_./ ]*ClassicalJapaneseWorkbench<",
        ">Stored locally in your browser (IndexedDB) · optional .json file sync<",
        out,
    )
    out = out.replace(">Show in Finder<", ">Manage Storage…<")
    # Adaptive save debounce so typing stays 60fps even with hundreds of imported texts
    out = out.replace(
        "}, 120);",
        "}, (state && Array.isArray(state.corpus) && state.corpus.length > 80) ? 450 : 120);",
        1,
    )
    # Add "Import .md File…" button directly inside the "+ Text" (New Text) modal
    if "importMarkdownFromNewDocModal" not in out:
        old_footer = """    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button class="btn" onclick="closeNewDocModal()">Cancel</button>
      <button class="btn active" onclick="createNewDocFromModal()">Create Text</button>
    </div>"""
        new_footer = """    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
      <button type="button" class="btn" onclick="importMarkdownFromNewDocModal()" title="Create a new text directly from a Markdown (.md) file">Import .md File…</button>
      <div style="display:flex;gap:8px;">
        <button class="btn" onclick="closeNewDocModal()">Cancel</button>
        <button class="btn active" onclick="createNewDocFromModal()">Create Text</button>
      </div>
    </div>"""
        out = out.replace(old_footer, new_footer, 1)

        old_close = """function closeNewDocModal() {
  document.getElementById("newDocModal").classList.remove("open");
}"""
        new_close = """function closeNewDocModal() {
  document.getElementById("newDocModal").classList.remove("open");
}

async function importMarkdownFromNewDocModal() {
  const folderEl = document.getElementById("nd_folder");
  const chosenFolder = folderEl ? normalizeFolderPath(folderEl.value || "") : "";
  closeNewDocModal();
  if (typeof triggerImportMarkdown === "function") {
    await triggerImportMarkdown(chosenFolder);
  }
}"""
        out = out.replace(old_close, new_close, 1)
    return out


def transform_export_js(raw: str) -> str:
    out = raw
    if "targetFolder" not in out:
        out = out.replace(
            "window.applyImportedMarkdownString = function(mdStr, filename) {",
            "window.applyImportedMarkdownString = function(mdStr, filename, targetFolder) {",
            1,
        )
        out = out.replace(
            """  const normalized = normalizeDocSchema(importedDoc);
  if (!normalized.id) {""",
            """  const normalized = normalizeDocSchema(importedDoc);
  const cleanTargetFolder = typeof targetFolder === "string" && typeof normalizeFolderPath === "function"
    ? normalizeFolderPath(targetFolder)
    : String(targetFolder || "").trim();
  if (cleanTargetFolder && !normalized.folder) {
    normalized.folder = cleanTargetFolder;
  }
  if (!normalized.id) {""",
            1,
        )
        out = out.replace(
            """async function triggerImportMarkdown() {
  if (nativeBridge.isAvailable) {
    try {
      const res = await nativeBridge.importMarkdownFile();
      if (res && res.loaded && typeof res.content === "string") {
        window.applyImportedMarkdownString(res.content, res.filename || "");
      }
    } catch (err) {
      alert("Could not open Markdown file: " + err.message);
    }
  } else {
    const input = document.getElementById("mdImportFallbackInput");
    if (input) input.click();
  }
}

function handleFallbackMarkdownImport(ev) {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    window.applyImportedMarkdownString(String(reader.result || ""), file.name);
    ev.target.value = "";
  };
  reader.readAsText(file);
}""",
            """let pendingMdImportFolder = "";

async function triggerImportMarkdown(targetFolder) {
  const folderHint = typeof targetFolder === "string" ? targetFolder : "";
  if (nativeBridge.isAvailable) {
    try {
      const res = await nativeBridge.importMarkdownFile();
      if (res && res.loaded && typeof res.content === "string") {
        window.applyImportedMarkdownString(res.content, res.filename || "", folderHint);
      }
    } catch (err) {
      alert("Could not open Markdown file: " + err.message);
    }
  } else {
    pendingMdImportFolder = folderHint;
    const input = document.getElementById("mdImportFallbackInput");
    if (input) input.click();
  }
}

function handleFallbackMarkdownImport(ev) {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  const folderHint = pendingMdImportFolder;
  pendingMdImportFolder = "";
  const reader = new FileReader();
  reader.onload = () => {
    window.applyImportedMarkdownString(String(reader.result || ""), file.name, folderHint);
    ev.target.value = "";
  };
  reader.readAsText(file);
}""",
            1,
        )
    return out


def transform_dictionary_js(raw: str) -> str:
    out = raw
    if "function dictAddFilesAction(" not in out:
        target_fn = """async function dictAddFolderAction() {
  if (!nativeBridge.isAvailable) return;
  const res = await nativeBridge.invoke("dictAddFolder");
  if (res && Array.isArray(res.dictionaries)) {
    dictState.dictionaries = res.dictionaries;
    dictState.folders = Array.isArray(res.folders) ? res.folders : [];
    dictState.loadedList = true;
    renderDictionaryPanel();
  }
}"""
        replacement_fn = target_fn + """

async function dictAddFilesAction() {
  if (!nativeBridge.isAvailable) return;
  const res = await nativeBridge.invoke("dictAddFolder", { mode: "files" });
  if (res && Array.isArray(res.dictionaries)) {
    dictState.dictionaries = res.dictionaries;
    dictState.folders = Array.isArray(res.folders) ? res.folders : [];
    dictState.loadedList = true;
    renderDictionaryPanel();
  }
}"""
        out = out.replace(target_fn, replacement_fn, 1)

    if 'onclick="dictAddFilesAction()"' not in out:
        out = out.replace(
            '<button type="button" class="btn active" onclick="dictAddFolderAction()">+ Add Dictionary Folder…</button>',
            '<button type="button" class="btn active" onclick="dictAddFolderAction()">+ Add Dictionary Folder…</button>\n'
            '          <button type="button" class="btn" onclick="dictAddFilesAction()">+ Add .mdx / .mdd Files…</button>',
            1,
        )

    # Fix unescaped backticks inside template literal in upstream dictionary.js (throws TypeError when 0 dicts loaded)
    out = out.replace(
        "No `.mdx` dictionaries found yet.",
        "No <code>.mdx</code> dictionaries found yet.",
    )

    out = out.replace(
        "Click <strong>+ Add Dictionary Folder…</strong> to link a folder of `.mdx`/`.mdd` files (read-only).",
        "Click <strong>+ Add Dictionary Folder…</strong> (or <strong>+ Add .mdx / .mdd Files…</strong>) to load local MDict dictionaries (read-only).",
    )

    out = out.replace(
        'entriesEl.innerHTML = `<div class="dict-status-msg">Enter a word above to search across ${enabledCount} enabled offline MDict dictionaries, or click <strong>Manage</strong> to choose folders and reorder priority.</div>`;',
        'entriesEl.innerHTML = dictState.dictionaries.length === 0\n'
        '      ? `<div class="dict-empty-state"><div class="dict-empty-mark">辞</div><div class="dict-empty-title">No offline dictionaries loaded yet</div><div class="dict-empty-text">Link a folder of local <code>.mdx</code> / <code>.mdd</code> dictionaries or select individual files to search offline (strictly read-only).</div><div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;"><button type="button" class="btn active" onclick="dictAddFolderAction()">+ Add Dictionary Folder…</button><button type="button" class="btn" onclick="dictAddFilesAction()">+ Add .mdx / .mdd Files…</button></div></div>`\n'
        '      : `<div class="dict-status-msg">Enter a word above to search across ${enabledCount} enabled offline MDict dictionaries, or click <strong>Manage</strong> to choose folders and reorder priority.</div>`;',
    )
    return out


def transform_ai_agent_js(raw: str) -> str:
    out = raw
    out = out.replace(
        "inside **Classical Japanese Workbench** (a native macOS application",
        "inside **Classical Japanese Workbench** (a philological workspace application",
    )
    out = re.sub(
        r"to add your [A-Za-z ]+ in macOS [A-Za-z]+\.",
        "to save your provider key locally in this browser.",
        out,
    )
    out = re.sub(
        r"Key in [A-Za-z]+ \(\$\{escapeHtml\(p\.maskedKey\)\}\)",
        "Key Saved (${escapeHtml(p.maskedKey)})",
        out,
    )
    out = re.sub(
        r"\(saved in [A-Za-z]+\)…",
        "(saved locally in browser)…",
        out,
    )
    out = re.sub(
        r'title="Remove key from [A-Za-z]+"',
        'title="Remove saved key"',
        out,
    )
    out = re.sub(
        r"\(macOS [A-Za-z]+\)",
        "(Saved Locally in Browser)",
        out,
    )
    return out


def sync_from_mac(mac_webui_dir: Path) -> None:
    if not mac_webui_dir.is_dir():
        raise FileNotFoundError(f"Mac WebUI directory not found: {mac_webui_dir}")

    SRC_DIR.mkdir(parents=True, exist_ok=True)
    copy_transforms = {
        "styles.css": lambda s: s,
        "seed-corpus.js": lambda s: s,
        "export.js": transform_export_js,
        "dictionary.js": transform_dictionary_js,
        "ai-agent.js": transform_ai_agent_js,
        "app.js": transform_app_js,
        "index.html": transform_index_html,
    }

    for filename, transform in copy_transforms.items():
        src_path = mac_webui_dir / filename
        if not src_path.is_file():
            raise FileNotFoundError(f"Missing required WebUI file: {src_path}")
        raw = src_path.read_text(encoding="utf-8")
        transformed = transform(raw)
        (SRC_DIR / filename).write_text(transformed, encoding="utf-8")
        print(f"  [sync] {filename} -> src/{filename} ({len(transformed):,} chars)")


def sanitize_inline_js(js_source: str, filename: str) -> str:
    safe = re.sub(r"</(script)", r"<\/\1", js_source, flags=re.IGNORECASE)
    if re.search(r"</script", safe, flags=re.IGNORECASE):
        raise RuntimeError(f"Unescaped </script tag remains in {filename}")
    return safe


def build_single_file_html() -> Path:
    required_files = [
        "index.html",
        "styles.css",
        "mdict-browser.js",
        "browser-bridge.js",
        "seed-corpus.js",
        "export.js",
        "dictionary.js",
        "ai-agent.js",
        "app.js",
    ]
    for name in required_files:
        p = SRC_DIR / name
        if not p.is_file():
            raise FileNotFoundError(f"Missing src/{name}. Run with --sync-from-mac first.")

    html = (SRC_DIR / "index.html").read_text(encoding="utf-8")
    css = (SRC_DIR / "styles.css").read_text(encoding="utf-8")

    if '<link rel="stylesheet" href="./styles.css">' not in html:
        raise RuntimeError('Expected `<link rel="stylesheet" href="./styles.css">` in src/index.html')

    html = html.replace(
        '<link rel="stylesheet" href="./styles.css">',
        f"<style>\n{css}\n</style>",
        1,
    )

    js_order = [
        "mdict-browser.js",
        "browser-bridge.js",
        "seed-corpus.js",
        "export.js",
        "dictionary.js",
        "ai-agent.js",
        "app.js",
    ]
    for js_name in js_order:
        tag = f'<script src="./{js_name}"></script>'
        if tag not in html:
            raise RuntimeError(f"Expected `{tag}` in src/index.html")
        raw_js = (SRC_DIR / js_name).read_text(encoding="utf-8")
        safe_js = sanitize_inline_js(raw_js, js_name)
        html = html.replace(tag, f"<script>\n{safe_js}\n</script>", 1)

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    OUTPUT_HTML.write_text(html, encoding="utf-8")
    size_kb = OUTPUT_HTML.stat().st_size / 1024.0
    print(f"  [build] Wrote {OUTPUT_HTML.relative_to(ROOT_DIR)} ({size_kb:,.1f} KB)")
    return OUTPUT_HTML


def main() -> int:
    parser = argparse.ArgumentParser(description="Build standalone Classical Japanese Workbench .html app")
    parser.add_argument(
        "--sync-from-mac",
        type=Path,
        default=None,
        help="Sync latest Resources/WebUI/ files from Classical-Japanese-Workbench-Mac into src/ before building",
    )
    args = parser.parse_args()

    if args.sync_from_mac is not None:
        print(f"Syncing WebUI sources from: {args.sync_from_mac}")
        sync_from_mac(args.sync_from_mac)

    print("Bundling single-file cross-platform HTML application...")
    build_single_file_html()
    return 0


if __name__ == "__main__":
    sys.exit(main())

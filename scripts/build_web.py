"""
Build & Sync Script for Classical Japanese Workbench (Web Edition)

Usage:
  python3 scripts/build_web.py                                  # Build dist/Classical-Japanese-Workbench.html from src/
  python3 scripts/build_web.py --sync-from-mac <MAC_WEBUI_DIR>  # Sync UI from Mac Resources/WebUI/ into src/ and rebuild
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT_DIR / "src"
DIST_DIR = ROOT_DIR / "dist"
OUTPUT_HTML = DIST_DIR / "Classical-Japanese-Workbench.html"
SHARE_OUTPUT_HTML = DIST_DIR / "Classical-Japanese-Workbench-Share.html"
SHARE_SAMPLE_JSON = SRC_DIR / "share-sample.json"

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

    # Prevent normalizeParagraphSchema from wiping kakikudashiText when sentMeta lacks explicit kkRanges
    old_kk_join = "      kakikudashiText = kkParts.join(\"\");"
    new_kk_join = """      kakikudashiText = kkParts.join("");
      if (!kakikudashiText && typeof rawPara.kakikudashiText === "string" && rawPara.kakikudashiText.trim()) {
        kakikudashiText = (docStyle === "wabun" && rawPara.kakikudashiText === rawPara.primaryText) ? "" : rawPara.kakikudashiText;
      }"""
    if "if (!kakikudashiText && typeof rawPara.kakikudashiText" not in out:
        out = out.replace(old_kk_join, new_kk_join, 1)

    # Support inline double-column warichū notes: ((right|left)) or ((auto-split)) with boxed sigla [考] / ［考］
    if "function renderWarichuBlock(" not in out:
        out = out.replace(
            'function stripParen(str) {\n  return stripKuntenMarks(String(str || "").replace(/（[^）]+）|\\([^)]+\\)/g, ""));\n}',
            'function stripParen(str) {\n  return stripKuntenMarks(String(str || "").replace(/\\(\\([\\s\\S]*?\\)\\)|（（[\\s\\S]*?））/g, "").replace(/（[^）]+）|\\([^)]+\\)/g, ""));\n}',
            1,
        )
        old_rich = """function renderJapaneseRich(raw, regPrefix) {
  if (!raw) return "";
  let html = escapeHtml(raw);"""
        new_rich = """function formatWarichuSubcol(text) {
  let out = String(text || "");
  out = out.replace(/(?:［([^］]{1,2})］|\\[([^\\]]{1,2})\\])/g, (_, a, b) => `<span class="warichu-box">${a || b}</span>`);
  out = parseFurigana(out);
  out = parseKunten(out);
  return out;
}

function splitWarichuBalanced(inner) {
  const s = String(inner || "").trim();
  const pipeIdx = s.search(/[|｜]/);
  if (pipeIdx >= 0) {
    return [s.slice(0, pipeIdx).trim(), s.slice(pipeIdx + 1).trim()];
  }
  // Tokenize so boxed sigla like ［考］ or [考] count as 1 balanced visual unit
  const tokens = [];
  const re = /［[^］]{1,2}］|\\[[^\\]]{1,2}\\]|./gu;
  let m;
  while ((m = re.exec(s)) !== null) tokens.push(m[0]);
  if (tokens.length <= 1) return [s, ""];
  const mid = Math.ceil(tokens.length / 2);
  return [tokens.slice(0, mid).join(""), tokens.slice(mid).join("")];
}

function renderWarichuBlock(inner) {
  const [rightCol, leftCol] = splitWarichuBalanced(inner);
  const rHtml = formatWarichuSubcol(rightCol);
  const lHtml = leftCol ? formatWarichuSubcol(leftCol) : "";
  return `<span class="warichu"><span class="warichu-col">${rHtml}</span>${lHtml ? `<span class="warichu-col">${lHtml}</span>` : ""}</span>`;
}

function renderJapaneseRich(raw, regPrefix) {
  if (!raw) return "";
  let html = escapeHtml(raw);

  const warichuSlots = [];
  html = html.replace(/\\(\\(([\\s\\S]+?)\\)\\)|（（([\\s\\S]+?)））/g, (_, a, b) => {
    const idx = warichuSlots.length;
    warichuSlots.push(renderWarichuBlock(a !== undefined ? a : b));
    return `\\uE000WARICHU_${idx}\\uE001`;
  });"""
        out = out.replace(old_rich, new_rich, 1)
        out = out.replace(
            """  html = html.replace(/〴〵|〳〵|／〃＼/g, m => `<span class="kunoji">${m}</span>`);
  return html;""",
            """  html = html.replace(/〴〵|〳〵|／〃＼/g, m => `<span class="kunoji">${m}</span>`);
  if (warichuSlots.length) {
    html = html.replace(/\\uE000WARICHU_(\\d+)\\uE001/g, (_, idx) => warichuSlots[Number(idx)] || "");
  }
  return html;""",
            1,
        )

    # Fix sentence-editor slice overwrite bug + add +割注 button:
    # Pin data-orig-start/data-orig-end on the companion textarea and block auto-commit when delimiters are unbalanced
    if "hasUnbalancedInlineDelimiters" not in out:
        out = out.replace(
            """            <button type="button" class="markup-btn" onclick="wrapKakikudashiMarkup('${taId}', '${previewId}', '${para.id}', ${idx}, 'var')">+校異</button>""",
            """            <button type="button" class="markup-btn" onclick="wrapKakikudashiMarkup('${taId}', '${previewId}', '${para.id}', ${idx}, 'var')">+校異</button>
            <button type="button" class="markup-btn" onclick="wrapKakikudashiMarkup('${taId}', '${previewId}', '${para.id}', ${idx}, 'warichu')">+割注</button>""",
            1,
        )
        out = out.replace(
            """            <button type="button" class="markup-btn" onclick="wrapPrimaryMarkup('${taId}', '${para.id}', ${idx}, 'var')">+校異</button>""",
            """            <button type="button" class="markup-btn" onclick="wrapPrimaryMarkup('${taId}', '${para.id}', ${idx}, 'var')">+校異</button>
            <button type="button" class="markup-btn" onclick="wrapPrimaryMarkup('${taId}', '${para.id}', ${idx}, 'warichu')">+割注</button>""",
            1,
        )
        out = out.replace(
            """    if (kind === "var") rep = `{{${sel}|校異注}}`;""",
            """    if (kind === "var") rep = `{{${sel}|校異注}}`;
    if (kind === "warichu") rep = rawSel ? `((${rawSel}))` : `((［考］右行|左行))`;""",
        )
        out = out.replace(
            """          data-para-id="${para.id}"
          data-start-idx="${idx}"
          data-dirty-danku="0" """,
            """          data-para-id="${para.id}"
          data-start-idx="${idx}"
          data-orig-start="${units[idx] ? units[idx].start : 0}"
          data-orig-end="${units[idx] ? units[idx].end : 0}"
          data-dirty-danku="0" """,
        )
        out = out.replace(
            """          data-para-id="${para.id}"
          data-start-idx="${idx}"
          data-dirty-danku="0\"""",
            """          data-para-id="${para.id}"
          data-start-idx="${idx}"
          data-orig-start="${units[idx] ? units[idx].start : 0}"
          data-orig-end="${units[idx] ? units[idx].end : 0}"
          data-dirty-danku="0\"""",
            1,
        )
        old_input_fn = """function onPrimarySentenceInput(taId, previewId, applyBtnId, paraId, idx) {
  const ta = document.getElementById(taId);
  if (!ta) return;
  const val = ta.value;
  const prev = document.getElementById(previewId);
  if (prev) prev.innerHTML = renderJapaneseRich(val, `cw_prim_${paraId}_${idx}`);

  const newUnits = splitByMaru(val);
  const doc = getActiveDoc();
  const para = doc.paragraphs.find(p => p.id === paraId);
  const { units: currentAllUnits } = getParaUnitsAndMeta(para);
  const hasFollowing = idx < currentAllUnits.length - 1;
  const endsWithMaru = /。[」』]*\\s*$/.test(val);
  const willChangeSegmentation = (newUnits.length !== 1) || (hasFollowing && !endsWithMaru);"""

        new_input_fn = """function hasUnbalancedInlineDelimiters(str) {
  const s = String(str || "");
  let paren = 0, brace = 0, bracket = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i], next = s[i + 1] || "";
    if (ch === "{" && next === "{") { brace++; i++; continue; }
    if (ch === "}" && next === "}") { if (brace === 0) return true; brace--; i++; continue; }
    if (ch === "[" && next === "[") { bracket++; i++; continue; }
    if (ch === "]" && next === "]") { if (bracket === 0) return true; bracket--; i++; continue; }
    if (ch === "(" || ch === "（") { paren++; continue; }
    if (ch === ")" || ch === "）") { if (paren === 0) return true; paren--; continue; }
  }
  return paren !== 0 || brace !== 0 || bracket !== 0;
}

function onPrimarySentenceInput(taId, previewId, applyBtnId, paraId, idx) {
  const ta = document.getElementById(taId);
  if (!ta) return;
  const val = ta.value;
  const prev = document.getElementById(previewId);
  if (prev) prev.innerHTML = renderJapaneseRich(val, `cw_prim_${paraId}_${idx}`);

  const newUnits = splitByMaru(val);
  const doc = getActiveDoc();
  const para = doc.paragraphs.find(p => p.id === paraId);
  const { units: currentAllUnits } = getParaUnitsAndMeta(para);
  const origEnd = Number(ta.dataset.origEnd);
  const hasFollowing = !Number.isNaN(origEnd)
    ? origEnd < (para.primaryText || "").length
    : idx < currentAllUnits.length - 1;
  const endsWithMaru = /。[」』]*\\s*$/.test(val);
  const unbalanced = hasUnbalancedInlineDelimiters(val);
  const willChangeSegmentation = unbalanced || (newUnits.length !== 1) || (hasFollowing && !endsWithMaru);"""
        out = out.replace(old_input_fn, new_input_fn, 1)

        old_apply_label = """      applyBtn.textContent = !endsWithMaru && hasFollowing
        ? `⚡ Apply Merge`
        : `⚡ Apply (${newUnits.length} sents)`;"""
        new_apply_label = """      applyBtn.textContent = unbalanced
        ? `Unclosed ( ) / {{ }}`
        : (!endsWithMaru && hasFollowing
          ? `⚡ Apply Merge`
          : `⚡ Apply (${newUnits.length} sents)`);"""
        out = out.replace(old_apply_label, new_apply_label, 1)

        out = out.replace(
            'onchange="if(this.dataset.dirtyDanku===\'1\'){applyPrimarySentenceEdit(',
            'onchange="if(this.dataset.dirtyDanku===\'1\' && !hasUnbalancedInlineDelimiters(this.value)){applyPrimarySentenceEdit(',
            1,
        )

        old_commit_fn = """  if (!willChangeSegmentation) {
    commitPrimarySliceReplacement(para, idx, val, false);
  }
}

function applyPrimarySentenceEdit(taId, paraId, idx) {
  const ta = document.getElementById(taId);
  if (!ta) return;
  ta.dataset.dirtyDanku = "0";
  const doc = getActiveDoc();
  const para = doc.paragraphs.find(p => p.id === paraId);
  if (!para) return;
  commitPrimarySliceReplacement(para, idx, ta.value, true);
}

function commitPrimarySliceReplacement(para, idx, replacementText, fullReRender) {
  pushUndoSnapshot(fullReRender ? "Edit sentence punctuation" : "Edit original text", fullReRender ? null : `prim_${para.id}_${idx}`);
  const { units, metaArr } = getParaUnitsAndMeta(para);
  if (units.length === 0) {
    para.primaryText = replacementText;
    saveState(activeDocId);
    if (fullReRender) { renderPrimaryStage(); renderCompanionWindow(); }
    return;
  }

  const charStart = units[idx].start;
  const charEnd = units[idx].end;
  const oldRaw = para.primaryText || "";
  const nextRaw = oldRaw.slice(0, charStart) + replacementText + oldRaw.slice(charEnd);"""

        new_commit_fn = """  if (!willChangeSegmentation) {
    commitPrimarySliceReplacement(para, idx, val, false, ta);
  }
}

function applyPrimarySentenceEdit(taId, paraId, idx) {
  const ta = document.getElementById(taId);
  if (!ta) return;
  ta.dataset.dirtyDanku = "0";
  const doc = getActiveDoc();
  const para = doc.paragraphs.find(p => p.id === paraId);
  if (!para) return;
  commitPrimarySliceReplacement(para, idx, ta.value, true, ta);
}

function commitPrimarySliceReplacement(para, idx, replacementText, fullReRender, taEl) {
  pushUndoSnapshot(fullReRender ? "Edit sentence punctuation" : "Edit original text", fullReRender ? null : `prim_${para.id}_${idx}`);
  const { units, metaArr } = getParaUnitsAndMeta(para);
  if (units.length === 0 && !taEl) {
    para.primaryText = replacementText;
    saveState(activeDocId);
    if (fullReRender) { renderPrimaryStage(); renderCompanionWindow(); }
    return;
  }

  const oldRaw = para.primaryText || "";
  const pinnedStart = taEl && taEl.dataset && taEl.dataset.origStart !== undefined ? Number(taEl.dataset.origStart) : NaN;
  const pinnedEnd = taEl && taEl.dataset && taEl.dataset.origEnd !== undefined ? Number(taEl.dataset.origEnd) : NaN;
  const charStart = !Number.isNaN(pinnedStart) ? pinnedStart : (units[idx] ? units[idx].start : 0);
  const charEnd = !Number.isNaN(pinnedEnd) ? pinnedEnd : (units[idx] ? units[idx].end : oldRaw.length);
  const nextRaw = oldRaw.slice(0, charStart) + replacementText + oldRaw.slice(charEnd);
  if (taEl && taEl.dataset && !fullReRender) {
    taEl.dataset.origStart = String(charStart);
    taEl.dataset.origEnd = String(charStart + replacementText.length);
  }"""
        out = out.replace(old_commit_fn, new_commit_fn, 1)
    # Support explicit ｜ / | ruby base-start marker + smart +振仮名 insertion
    if "function formatSmartRubyInsertion(" not in out:
        out = out.replace(
            r'''function parseFurigana(str) {
  return str.replace(/([一-龯㐀-䶿々ヶ]+)(?:（([ぁ-んァ-ヶー・]+)）|\(([ぁ-んァ-ヶー・]+)\))/g, (_, base, r1, r2) => `<ruby>${base}<rt>${r1 || r2}</rt></ruby>`);
}''',
            r'''function parseFurigana(str) {
  return str.replace(/(?:[｜|]([^｜|（）()<>《》
]+)|([一-龯㐀-䶿々ヶ]+))(?:（([ぁ-んァ-ヶー・]+)）|\(([ぁ-んァ-ヶー・]+)\))/g, (_, markedBase, kanjiBase, r1, r2) => `<ruby>${markedBase || kanjiBase}<rt>${r1 || r2}</rt></ruby>`);
}''',
            1,
        )
        out = out.replace(
            r'''function stripParen(str) {
  return stripKuntenMarks(String(str || "").replace(/\(\([\s\S]*?\)\)|（（[\s\S]*?））/g, "").replace(/（[^）]+）|\([^)]+\)/g, ""));
}''',
            r'''function stripParen(str) {
  return stripKuntenMarks(
    String(str || "")
      .replace(/\(\([\s\S]*?\)\)|（（[\s\S]*?））/g, "")
      .replace(/[｜|](?=[^｜|（）()<>《》
]+(?:（[ぁ-んァ-ヶー・]+）|\([ぁ-んァ-ヶー・]+\)))/g, "")
      .replace(/（[^）]+）|\([^)]+\)/g, "")
  );
}''',
            1,
        )
        out = out.replace(
            r'''function normalizeForSearch(str) {
  return foldKanjiForSearch(
    stripKuntenMarks(String(str || ""))
      .replace(/[（(][^）)]*[）)]/g, "")''',
            r'''function normalizeForSearch(str) {
  return foldKanjiForSearch(
    stripKuntenMarks(String(str || ""))
      .replace(/[｜|](?=[^｜|（）()<>《》
]+(?:（[ぁ-んァ-ヶー・]+）|\([ぁ-んァ-ヶー・]+\)))/g, "")
      .replace(/[（(][^）)]*[）)]/g, "")''',
            1,
        )
        out = out.replace(
            r'''function wrapKakikudashiMarkup(taId, previewId, paraId, idx, kind) {
  const ta = document.getElementById(taId);
  if (!ta) return;
  const s = ta.selectionStart, e = ta.selectionEnd;
  const rawSel = ta.value.substring(s, e);
  let rep = rawSel;
  let caretPos = null;
  if (kind === "ruby") {
    rep = `${rawSel}（）`;
    caretPos = s + rawSel.length + 1;
  } else {''',
            r'''function formatSmartRubyInsertion(fullVal, selStart, rawSel) {
  const needMarker = Boolean(
    rawSel &&
    !/^[｜|]/.test(rawSel) &&
    ((selStart > 0 && /[一-龯㐀-䶿々ヶ]/.test(fullVal[selStart - 1])) ||
      /[^一-龯㐀-䶿々ヶ]/.test(rawSel))
  );
  if (needMarker) {
    return { rep: `｜${rawSel}（）`, caretOffset: rawSel.length + 2 };
  }
  return { rep: `${rawSel}（）`, caretOffset: rawSel.length + 1 };
}

function wrapKakikudashiMarkup(taId, previewId, paraId, idx, kind) {
  const ta = document.getElementById(taId);
  if (!ta) return;
  const s = ta.selectionStart, e = ta.selectionEnd;
  const rawSel = ta.value.substring(s, e);
  let rep = rawSel;
  let caretPos = null;
  if (kind === "ruby") {
    const r = formatSmartRubyInsertion(ta.value, s, rawSel);
    rep = r.rep;
    caretPos = s + r.caretOffset;
  } else {''',
            1,
        )
        out = out.replace(
            r'''function wrapPrimaryMarkup(taId, paraId, idx, kind) {
  const ta = document.getElementById(taId);
  if (!ta) return;
  const s = ta.selectionStart, e = ta.selectionEnd;
  const rawSel = ta.value.substring(s, e);
  let rep = rawSel;
  let caretPos = null;
  if (kind === "ruby") {
    rep = `${rawSel}（）`;
    caretPos = s + rawSel.length + 1;
  } else {''',
            r'''function wrapPrimaryMarkup(taId, paraId, idx, kind) {
  const ta = document.getElementById(taId);
  if (!ta) return;
  const s = ta.selectionStart, e = ta.selectionEnd;
  const rawSel = ta.value.substring(s, e);
  let rep = rawSel;
  let caretPos = null;
  if (kind === "ruby") {
    const r = formatSmartRubyInsertion(ta.value, s, rawSel);
    rep = r.rep;
    caretPos = s + r.caretOffset;
  } else {''',
            1,
        )
        out = out.replace(
            r'''    while (i < slice.length) {
      const ch = slice[i];
      if (ch === "（" || ch === "(") {''',
            r'''    while (i < slice.length) {
      const ch = slice[i];
      if ((ch === "｜" || ch === "|") && /^[^｜|（）()<>《》
]+(?:（[ぁ-んァ-ヶー・]+）|\([ぁ-んァ-ヶー・]+\))/.test(slice.slice(i + 1))) {
        i++; continue;
      }
      if (ch === "（" || ch === "(") {''',
            1,
        )
        out = out.replace(
            r'''          for (let j = i + 2; j < bar; j++) {
            if (slice[j] === "（") { const cl = slice.indexOf("）", j + 1); if (cl > j && cl < bar) { j = cl; continue; } }
            chars.push(slice[j]); rawPos.push(baseOffset + j);
          }''',
            r'''          for (let j = i + 2; j < bar; j++) {
            if ((slice[j] === "｜" || slice[j] === "|") && /^[^｜|（）()<>《》
]+(?:（[ぁ-んァ-ヶー・]+）|\([ぁ-んァ-ヶー・]+\))/.test(slice.slice(j + 1, bar))) { continue; }
            if (slice[j] === "（") { const cl = slice.indexOf("）", j + 1); if (cl > j && cl < bar) { j = cl; continue; } }
            chars.push(slice[j]); rawPos.push(baseOffset + j);
          }''',
            1,
        )
        out = out.replace(
            r'''    const rStart = rawPos[found];
    let rEnd = rawPos[found + target.length - 1] + 1;''',
            r'''    let rStart = rawPos[found];
    if (rStart > 0 && (fullRaw[rStart - 1] === "｜" || fullRaw[rStart - 1] === "|") && /^[^｜|（）()<>《》
]+(?:（[ぁ-んァ-ヶー・]+）|\([ぁ-んァ-ヶー・]+\))/.test(fullRaw.slice(rStart))) {
      rStart -= 1;
    }
    let rEnd = rawPos[found + target.length - 1] + 1;''',
            1,
        )
    return out


def transform_export_js(raw: str) -> str:
    out = raw
    # Support inline warichū ((right|left)) in Markdown and Word (.docx) exports
    if "WARICHU_EXPORT_RE" not in out:
        out = out.replace(
            "function formatJapaneseRubyForMarkdown(raw) {",
            """const WARICHU_EXPORT_RE = /\\(\\(([\\s\\S]+?)\\)\\)|（（([\\s\\S]+?)））/g;

function formatJapaneseRubyForMarkdown(raw) {""",
            1,
        )
        out = out.replace(
            """  return resolved
    .replace(EXPORT_FURIGANA_RE, (_, base, r1, r2) => `<ruby>${base}<rt>${r1 || r2}</rt></ruby>`)""",
            """  const wSlots = [];
  const withSlots = resolved.replace(WARICHU_EXPORT_RE, (_, a, b) => {
    const body = String(a !== undefined ? a : b).trim().replace(/[|｜]/g, "｜");
    const idx = wSlots.length;
    wSlots.push(`<small>（${body}）</small>`);
    return `\\uE000WMD_${idx}\\uE001`;
  });
  return withSlots
    .replace(EXPORT_FURIGANA_RE, (_, base, r1, r2) => `<ruby>${base}<rt>${r1 || r2}</rt></ruby>`)""",
            1,
        )
        out = out.replace(
            """    .replace(/_([ァ-ヶーぁ-ん]+)/g, (_, o) => `<sup>${o}</sup>`);
}""",
            """    .replace(/_([ァ-ヶーぁ-ん]+)/g, (_, o) => `<sup>${o}</sup>`)
    .replace(/\\uE000WMD_(\\d+)\\uE001/g, (_, idx) => wSlots[Number(idx)] || "");
}""",
            1,
        )
        out = out.replace(
            'return String(str || "").replace(/<ruby>([^<]+)<rt>([^<]+)<\\/rt><\\/ruby>/gi, "$1（$2）");',
            'return String(str || "").replace(/<small>（([\\s\\S]*?)）<\\/small>/gi, "(($1))").replace(/<ruby>([^<]+)<rt>([^<]+)<\\/rt><\\/ruby>/gi, "$1（$2）");',
            1,
        )
        out = out.replace(
            """function wJapaneseRuns(text, opts) {
  const str = String(text || "");
  if (!str) return "";
  EXPORT_JP_UNIT_RE.lastIndex = 0;""",
            """function wJapaneseRunsPlain(text, opts) {
  const str = String(text || "");
  if (!str) return "";
  EXPORT_JP_UNIT_RE.lastIndex = 0;""",
            1,
        )
        out = out.replace(
            """  if (lastIdx < str.length) {
    out += wTextRun(str.slice(lastIdx), opts);
  }
  return out;
}""",
            """  if (lastIdx < str.length) {
    out += wTextRun(str.slice(lastIdx), opts);
  }
  return out;
}

function wJapaneseRuns(text, opts) {
  const str = String(text || "");
  if (!str) return "";
  if (!str.includes("((") && !str.includes("（（")) {
    return wJapaneseRunsPlain(str, opts);
  }
  const baseSize = (opts && opts.size) || 22;
  const warichuSize = Math.max(11, Math.round(baseSize * 0.55));
  const eaFont = (opts && opts.eaFont) || "Hiragino Mincho ProN";
  const f = (opts && opts.font) || "Georgia";
  WARICHU_EXPORT_RE.lastIndex = 0;
  let out = "";
  let lastIdx = 0;
  let m;
  while ((m = WARICHU_EXPORT_RE.exec(str)) !== null) {
    if (m.index > lastIdx) {
      out += wJapaneseRunsPlain(str.slice(lastIdx, m.index), opts);
    }
    const inner = String(m[1] !== undefined ? m[1] : m[2]).trim().replace(/[|｜]/g, "");
    const colorXml = (opts && opts.color) ? `<w:color w:val="${opts.color}"/>` : "";
    out += `<w:r><w:rPr><w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:eastAsia="${eaFont}"/>${colorXml}<w:sz w:val="${warichuSize}"/><w:szCs w:val="${warichuSize}"/><w:eastAsianLayout w:combine="true" w:combineBrackets="none"/></w:rPr><w:t xml:space="preserve">${xmlEscape(inner)}</w:t></w:r>`;
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < str.length) {
    out += wJapaneseRunsPlain(str.slice(lastIdx), opts);
  }
  return out;
}""",
            1,
        )
    # Upgrade parsePlainMarkdownToDoc to parse Firebase / legacy Markdown exports (Author, Metadata,
    # 原文, 書き下し, English Translation, Editorial Notes, and auto-mapped sentMeta/highlights)
    old_plain_parser = """function parsePlainMarkdownToDoc(mdStr, filename) {
  const raw = String(mdStr || "").replace(/\\r\\n/g, "\\n");
  const titleMatch = raw.match(/^#\\s+(.+)$/m);
  const fallbackTitle = String(filename || "Imported Markdown").replace(/\\.(md|markdown|txt)$/i, "");
  const title = (titleMatch && titleMatch[1].trim()) || fallbackTitle;

  const getSection = (heading) => {
    const re = new RegExp(`^##\\\\s+${heading}\\\\s*$\\\\n([\\\\s\\\\S]*?)(?=^##\\\\s+|$(?!\\\\n))`, "m");
    const m = raw.match(re);
    return m ? m[1].trim() : "";
  };

  const primSec = getSection("原文");
  const kkSec = getSection("書き下し");
  const enSec = getSection("English Translation");

  const splitBlocks = (s) => s ? s.split(/\\n\\s*\\n+/).map(x => parseMarkdownRubyToParens(x).trim()).filter(Boolean) : [];
  let primBlocks = splitBlocks(primSec);
  const kkBlocks = splitBlocks(kkSec);
  const enBlocks = enSec ? enSec.split(/\\n\\s*\\n+/).map(x => x.trim()).filter(Boolean) : [];

  if (!primBlocks.length && !kkBlocks.length && !enBlocks.length) {
    const bodyOnly = raw.replace(/^#\\s+.+$/m, "").trim();
    primBlocks = splitBlocks(bodyOnly);
  }

  const maxLen = Math.max(1, primBlocks.length, kkBlocks.length, enBlocks.length);
  const paragraphs = [];
  for (let i = 0; i < maxLen; i++) {
    paragraphs.push({
      id: `p${i + 1}`,
      label: `第${i + 1}段`,
      primaryText: primBlocks[i] || "",
      kakikudashiText: kkBlocks[i] || "",
      englishText: enBlocks[i] || "",
      sentMeta: [],
      highlights: []
    });
  }
  return {
    id: "doc_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
    title,
    author: "",
    folder: "",
    metadata: filename ? `Imported from ${filename}` : "",
    hasKakikudashi: kkBlocks.length > 0,
    paragraphs
  };
}"""

    new_plain_parser = """function parsePlainMarkdownToDoc(mdStr, filename) {
  const raw = String(mdStr || "").replace(/\\r\\n/g, "\\n");
  const titleMatch = raw.match(/^#\\s+(.+)$/m);
  const fallbackTitle = String(filename || "Imported Markdown").replace(/\\.(md|markdown|txt)$/i, "");
  const title = (titleMatch && titleMatch[1].trim()) || fallbackTitle;

  // Extract optional Author and > Metadata from header block before first ## heading
  let author = "";
  let metadata = filename ? `Imported from ${filename}` : "";
  const firstH2Idx = raw.search(/^##\\s+/m);
  const headerChunk = (firstH2Idx >= 0 ? raw.slice(0, firstH2Idx) : raw).replace(/^#\\s+.+$/m, "").trim();
  if (headerChunk) {
    const headerLines = headerChunk.split("\\n").map(l => l.trim()).filter(Boolean);
    const metaLines = [];
    headerLines.forEach(line => {
      if (line.startsWith(">")) {
        const cleaned = line.replace(/^>+\\s*/, "").trim();
        if (cleaned) metaLines.push(cleaned);
      } else if (!author && !line.startsWith("#") && !line.startsWith("- ")) {
        author = line;
      }
    });
    if (metaLines.length) metadata = metaLines.join(" ");
  }

  const getSection = (aliases) => {
    for (const heading of aliases) {
      const escaped = heading.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&");
      const re = new RegExp(`^##\\\\s+${escaped}\\\\s*$\\\\n([\\\\s\\\\S]*?)(?=^##\\\\s+|$(?!\\\\n))`, "im");
      const m = raw.match(re);
      if (m && m[1] && m[1].trim()) return m[1].trim();
    }
    return "";
  };

  const primSec = getSection(["原文", "漢文", "Primary Text", "Original Text"]);
  const kkSec = getSection(["書き下し", "書き下し文", "訓読", "Kakikudashi"]);
  const enSec = getSection(["English Translation", "English", "Translation"]);
  const notesSec = getSection(["Editorial Notes", "Philological Notes", "Notes", "Footnotes"]);

  const splitBlocks = (s) => s ? s.split(/\\n\\s*\\n+/).map(x => parseMarkdownRubyToParens(x).trim()).filter(Boolean) : [];
  let primBlocks = splitBlocks(primSec);
  const kkBlocks = splitBlocks(kkSec);
  const enBlocks = enSec ? enSec.split(/\\n\\s*\\n+/).map(x => x.trim()).filter(Boolean) : [];

  if (!primBlocks.length && !kkBlocks.length && !enBlocks.length) {
    const bodyOnly = raw.replace(/^#\\s+.+$/m, "").trim();
    primBlocks = splitBlocks(bodyOnly);
  }

  const splitEnSentences = (txt) => {
    const s = String(txt || "").trim();
    if (!s) return [];
    const spans = [];
    const re = /[^.!?]+(?:[.!?]+["'”’\\])]*)?/g;
    let m;
    while ((m = re.exec(s)) !== null) {
      const seg = m[0].trim();
      if (!seg) continue;
      const start = s.indexOf(seg, m.index);
      spans.push({ start, end: start + seg.length, snapshot: seg });
    }
    return spans;
  };

  const maxLen = Math.max(1, primBlocks.length, kkBlocks.length, enBlocks.length);
  const paragraphs = [];
  for (let i = 0; i < maxLen; i++) {
    const pText = primBlocks[i] || "";
    const kkText = kkBlocks[i] || "";
    const enText = enBlocks[i] || "";
    const pUnits = (typeof splitByMaru === "function") ? splitByMaru(pText) : (pText ? [{ text: pText }] : []);
    const slotCount = Math.max(1, pUnits.length);
    const kkUnits = (typeof splitByMaru === "function" && kkText) ? splitByMaru(kkText) : [];
    const enUnits = enText ? splitEnSentences(enText) : [];

    const sentMeta = [];
    for (let s = 0; s < slotCount; s++) {
      let kkRanges = [];
      let enRanges = [];
      if (kkText) {
        if (kkUnits.length === slotCount && kkUnits[s]) {
          kkRanges = [{ start: kkUnits[s].start, end: kkUnits[s].end, snapshot: kkUnits[s].text }];
        } else if (slotCount === 1) {
          kkRanges = [{ start: 0, end: kkText.length, snapshot: kkText }];
        }
      }
      if (enText) {
        if (enUnits.length === slotCount && enUnits[s]) {
          enRanges = [enUnits[s]];
        } else if (slotCount === 1) {
          enRanges = [{ start: 0, end: enText.length, snapshot: enText }];
        }
      }
      sentMeta.push({ kkRanges, enRanges, notes: [] });
    }

    paragraphs.push({
      id: `p${i + 1}`,
      label: `第${i + 1}段`,
      primaryText: pText,
      kakikudashiText: kkText,
      englishText: enText,
      sentMeta,
      highlights: []
    });
  }

  // Parse ## Editorial Notes bullets from Firebase / Workbench Markdown exports
  let importedNotesCount = 0;
  if (notesSec) {
    const noteItems = [];
    notesSec.split("\\n").forEach(line => {
      if (/^\\s*-\\s+/.test(line)) {
        noteItems.push(line.replace(/^\\s*-\\s+/, "").trim());
      } else if (noteItems.length > 0 && line.trim()) {
        noteItems[noteItems.length - 1] += "\\n" + line.trim();
      }
    });

    const findSnippetInLayer = (layerKey, snippet) => {
      const clean = String(snippet || "").replace(/[…]+$/g, "").replace(/\\.{3}$/g, "").trim();
      if (!clean) return null;
      const field = layerKey === "kakikudashi" ? "kakikudashiText" : (layerKey === "english" ? "englishText" : "primaryText");
      for (const p of paragraphs) {
        const hay = p[field] || "";
        if (!hay) continue;
        let idx = hay.indexOf(clean);
        if (idx >= 0) return { para: p, start: idx, end: idx + clean.length, snapshot: hay.slice(idx, idx + clean.length) };
        if (layerKey === "english") {
          idx = hay.toLowerCase().indexOf(clean.toLowerCase());
          if (idx >= 0) return { para: p, start: idx, end: idx + clean.length, snapshot: hay.slice(idx, idx + clean.length) };
        }
      }
      return null;
    };

    const findSentenceForSnippet = (snippet) => {
      const clean = String(snippet || "").replace(/[…]+$/g, "").replace(/\\.{3}$/g, "").trim();
      if (!clean) return null;
      for (const p of paragraphs) {
        const units = (typeof splitByMaru === "function") ? splitByMaru(p.primaryText || "") : [];
        for (let si = 0; si < units.length; si++) {
          if ((units[si].text || "").includes(clean)) {
            return { para: p, sentIdx: si };
          }
        }
      }
      return null;
    };

    const nowIso = new Date().toISOString();
    noteItems.forEach((item, idx) => {
      // Format: **[1] [原文] 「snippet」** (Author · timestamp): note text
      //     or: **[1] 「snippet」** (Author · timestamp): note text
      //     or: **[1]** (Author): note text
      let layerKey = "";
      let snippet = "";
      let noteAuthor = "Imported";
      let noteText = item;

      const m = item.match(/^\\*\\*\\[\\d+\\]\\s*(?:\\[(原文|書き下し|English|EN|漢文)\\]\\s*)?(?:「([^」]*)」|"([^"]*)")?\\*\\*\\s*(?:\\(([^)]*)\\))?\\s*[:：]\\s*([\\s\\S]*)$/i);
      if (m) {
        const rawLayer = (m[1] || "").trim().toLowerCase();
        if (rawLayer === "原文" || rawLayer === "漢文") layerKey = "primary";
        else if (rawLayer === "書き下し") layerKey = "kakikudashi";
        else if (rawLayer === "english" || rawLayer === "en") layerKey = "english";
        snippet = (m[2] || m[3] || "").trim();
        if (m[4]) {
          noteAuthor = m[4].split("·")[0].trim() || "Imported";
        }
        noteText = (m[5] || "").trim();
      }

      if (!noteText) return;
      const noteObj = { author: noteAuthor, text: noteText, createdAt: nowIso, updatedAt: nowIso };
      importedNotesCount++;

      if (layerKey && snippet) {
        const match = findSnippetInLayer(layerKey, snippet);
        if (match) {
          match.para.highlights.push({
            id: `hl_imp_${Date.now().toString(36)}_${idx}`,
            layer: layerKey,
            start: match.start,
            end: match.end,
            color: "amber",
            snapshot: match.snapshot,
            note: noteObj,
            comments: []
          });
          return;
        }
      }

      const sentMatch = snippet ? findSentenceForSnippet(snippet) : null;
      if (sentMatch) {
        if (!sentMatch.para.sentMeta[sentMatch.sentIdx]) {
          sentMatch.para.sentMeta[sentMatch.sentIdx] = { kkRanges: [], enRanges: [], notes: [] };
        }
        sentMatch.para.sentMeta[sentMatch.sentIdx].notes.push(noteObj);
      } else {
        const fallbackPrefix = snippet ? `[${snippet}] ` : "";
        paragraphs[0].sentMeta[0].notes.push({
          ...noteObj,
          text: fallbackPrefix + noteObj.text
        });
      }
    });
  }

  return {
    id: "doc_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
    title,
    author,
    folder: "",
    metadata,
    hasKakikudashi: kkBlocks.length > 0,
    _importedNotesCount: importedNotesCount,
    paragraphs
  };
}"""

    if "findSnippetInLayer" not in out:
        out = out.replace(old_plain_parser, new_plain_parser, 1)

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
            """  if (!isLossless) {
    alert(`Imported "${normalized.title}" as plain Markdown (no embedded Workbench annotations were found in this file).`);
  }""",
            """  if (!isLossless) {
    const parts = [`${(normalized.paragraphs || []).length} paragraph(s)`];
    if (normalized.hasKakikudashi) parts.push("書き下し");
    if ((normalized.paragraphs || []).some(p => (p.englishText || "").trim())) parts.push("English");
    if (importedDoc && importedDoc._importedNotesCount > 0) parts.push(`${importedDoc._importedNotesCount} editorial note(s)`);
    alert(`Imported "${normalized.title}" (${parts.join(", ")}).`);
  }""",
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

    # Upgrade full JSON backup import to offer Merge (keep existing texts) vs. Replace
    old_full_backup_branch = """    } else if (parsed && Array.isArray(parsed.corpus) && parsed.corpus.length > 0) {
      const ok = confirm(
        `Replace your entire library (${state.corpus.length} text(s)) with this backup (${parsed.corpus.length} text(s))?\\n\\nA safety snapshot of your current library will be saved in Backups/ before replacing.`
      );
      if (!ok) return;
      if (nativeBridge.isAvailable) {
        try { await nativeBridge.invoke("createPreImportBackup"); } catch (_) {}
      }
      pushUndoSnapshot("Restore JSON backup", "");
      state = {
        corpus: parsed.corpus.map(normalizeDocSchema),
        kunSelections: parsed.kunSelections || {},
        folders: Array.isArray(parsed.folders) ? parsed.folders.map(normalizeFolderPath).filter(Boolean) : []
      };
      activeDocId = state.corpus[0].id;
      activeSelection = null;
      stageView = "primary";
      flushLocalStateSaveNow();
    } else {"""

    new_full_backup_branch = """    } else if (parsed && Array.isArray(parsed.corpus) && parsed.corpus.length > 0) {
      const incomingDocs = parsed.corpus.map(normalizeDocSchema).filter(Boolean);
      const currentCount = (state.corpus || []).length;
      const existingIds = new Set((state.corpus || []).map(d => d.id));
      const overlapCount = incomingDocs.filter(d => existingIds.has(d.id)).length;
      const newCount = incomingDocs.length - overlapCount;

      const choice = await promptFullBackupImportMode({
        currentCount,
        incomingCount: incomingDocs.length,
        newCount,
        overlapCount
      });
      if (!choice || choice.mode === "cancel") return;

      if (nativeBridge.isAvailable) {
        try { await nativeBridge.invoke("createPreImportBackup"); } catch (_) {}
      }

      if (choice.mode === "merge") {
        pushUndoSnapshot("Merge JSON backup", "");
        let added = 0;
        let replaced = 0;
        let duplicated = 0;
        let firstImportedId = null;

        incomingDocs.forEach(docCopy => {
          const idx = state.corpus.findIndex(d => d.id === docCopy.id);
          if (idx >= 0) {
            if (choice.replaceMatching) {
              state.corpus[idx] = docCopy;
              replaced++;
            } else {
              let uniqueId = docCopy.id + "_imp_" + Math.random().toString(36).slice(2, 6);
              while (state.corpus.some(d => d.id === uniqueId)) {
                uniqueId = docCopy.id + "_imp_" + Math.random().toString(36).slice(2, 6);
              }
              docCopy.id = uniqueId;
              state.corpus.push(docCopy);
              duplicated++;
            }
          } else {
            state.corpus.push(docCopy);
            added++;
          }
          if (!firstImportedId) firstImportedId = docCopy.id;
          if (docCopy.folder && typeof ensureLibraryFolderRecorded === "function") {
            ensureLibraryFolderRecorded(docCopy.folder);
          }
        });

        if (Array.isArray(parsed.folders)) {
          parsed.folders.forEach(f => {
            const clean = typeof normalizeFolderPath === "function" ? normalizeFolderPath(f) : String(f || "").trim();
            if (clean && typeof ensureLibraryFolderRecorded === "function") ensureLibraryFolderRecorded(clean);
          });
        }
        if (parsed.kunSelections && typeof parsed.kunSelections === "object") {
          state.kunSelections = choice.replaceMatching
            ? { ...(state.kunSelections || {}), ...parsed.kunSelections }
            : { ...parsed.kunSelections, ...(state.kunSelections || {}) };
        }

        if (firstImportedId) activeDocId = firstImportedId;
        activeSelection = null;
        stageView = "primary";
        flushLocalStateSaveNow();

        const summaryParts = [];
        if (added > 0) summaryParts.push(`${added} added`);
        if (replaced > 0) summaryParts.push(`${replaced} updated`);
        if (duplicated > 0) summaryParts.push(`${duplicated} imported as separate copies`);
        alert(`Merged backup into your library (${summaryParts.join(", ") || "no changes"}). Your existing texts were kept.`);
      } else {
        pushUndoSnapshot("Restore JSON backup", "");
        state = {
          corpus: incomingDocs,
          kunSelections: parsed.kunSelections || {},
          folders: Array.isArray(parsed.folders) ? parsed.folders.map(normalizeFolderPath).filter(Boolean) : []
        };
        activeDocId = state.corpus[0].id;
        activeSelection = null;
        stageView = "primary";
        flushLocalStateSaveNow();
      }
    } else {"""

    helper_modal_fn = """
function promptFullBackupImportMode({ currentCount, incomingCount, newCount, overlapCount }) {
  return new Promise((resolve) => {
    if (typeof document === "undefined" || !document.body) {
      resolve({ mode: "merge", replaceMatching: false });
      return;
    }
    let backdrop = document.getElementById("jsonBackupImportModal");
    if (!backdrop) {
      backdrop = document.createElement("div");
      backdrop.className = "modal-backdrop";
      backdrop.id = "jsonBackupImportModal";
      backdrop.style.zIndex = "560";
      document.body.appendChild(backdrop);
    }

    const done = (result) => {
      backdrop.classList.remove("open");
      backdrop.innerHTML = "";
      resolve(result);
    };

    backdrop.onclick = (ev) => {
      if (ev.target === backdrop) done({ mode: "cancel" });
    };

    backdrop.innerHTML = `
      <div class="modal-card" style="width:min(480px,94vw);">
        <div class="modal-head">
          <span>Import Library Backup (.json)</span>
          <button type="button" class="cw-btn" id="jbImpCloseBtn">✕</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;font-size:13px;line-height:1.55;">
          <div>
            This backup contains <strong>${incomingCount} text(s)</strong> (<strong>${newCount}</strong> new${overlapCount > 0 ? `, <strong>${overlapCount}</strong> with IDs already in your library` : ""}).
            Your current library has <strong>${currentCount} text(s)</strong>.
          </div>
          <div style="padding:10px 12px;border-radius:8px;background:var(--paper-soft, rgba(0,0,0,0.03));border:1px solid var(--border-strong);font-size:12.5px;">
            <div><strong>Merge (Recommended)</strong> keeps all texts currently in this web app and adds texts from the backup alongside them.</div>
            ${overlapCount > 0 ? `
              <label style="display:flex;align-items:flex-start;gap:8px;margin-top:8px;cursor:pointer;">
                <input type="checkbox" id="jbImpReplaceMatching" style="margin-top:3px;">
                <span>Replace the ${overlapCount} matching text(s) with the backup version (leave unchecked to keep both copies)</span>
              </label>
            ` : ""}
          </div>
          <div style="font-size:12px;color:var(--ink-muted);">
            A safety snapshot of your current library will be saved automatically before importing.
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:4px;">
            <button type="button" class="btn" id="jbImpReplaceAllBtn" style="color:#b42318;border-color:rgba(180,35,24,0.35);">Replace Entire Library</button>
            <div style="display:flex;gap:8px;">
              <button type="button" class="btn" id="jbImpCancelBtn">Cancel</button>
              <button type="button" class="btn active" id="jbImpMergeBtn">Merge &amp; Keep Existing</button>
            </div>
          </div>
        </div>
      </div>
    `;

    backdrop.querySelector("#jbImpCloseBtn").onclick = () => done({ mode: "cancel" });
    backdrop.querySelector("#jbImpCancelBtn").onclick = () => done({ mode: "cancel" });
    backdrop.querySelector("#jbImpMergeBtn").onclick = () => {
      const cb = backdrop.querySelector("#jbImpReplaceMatching");
      done({ mode: "merge", replaceMatching: Boolean(cb && cb.checked) });
    };
    backdrop.querySelector("#jbImpReplaceAllBtn").onclick = () => {
      done({ mode: "replace" });
    };

    backdrop.classList.add("open");
  });
}
"""

    if "promptFullBackupImportMode" not in out:
        out = out.replace(old_full_backup_branch, new_full_backup_branch, 1)
        out = out + helper_modal_fn
    # Support explicit ｜ / | ruby base-start marker in Word (.docx) and Markdown export/import
    if "markedBase" not in out:
        out = out.replace(
            r'''const EXPORT_FURIGANA_RE = /([一-龯㐀-䶿々ヶ]+)(?:（([ぁ-んァ-ヶー・]+)）|\(([ぁ-んァ-ヶー・]+)\))/g;''',
            r'''const EXPORT_FURIGANA_RE = /(?:[｜|]([^｜|（）()<>《》
]+)|([一-龯㐀-䶿々ヶ]+))(?:（([ぁ-んァ-ヶー・]+)）|\(([ぁ-んァ-ヶー・]+)\))/g;''',
            1,
        )
        out = out.replace(
            r'''const EXPORT_JP_UNIT_RE = new RegExp(
  `([\u4e00-\u9faf\u3400-\u4dbf々ヶ]+)(?:（([ぁ-んァ-ヶー・]+)）|\(([ぁ-んァ-ヶー・]+)\))(${EXPORT_KUNTEN_MARKS_SRC})?|(${EXPORT_KUNTEN_MARKS_SRC})`,
  "g"
);''',
            r'''const EXPORT_JP_UNIT_RE = new RegExp(
  `(?:[｜|]([^｜|（）()<>《》\r\n]+)|([\u4e00-\u9faf\u3400-\u4dbf々ヶ]+))(?:（([ぁ-んァ-ヶー・]+)）|\(([ぁ-んァ-ヶー・]+)\))(${EXPORT_KUNTEN_MARKS_SRC})?|(${EXPORT_KUNTEN_MARKS_SRC})`,
  "g"
);''',
            1,
        )
        out = out.replace(
            r'''    .replace(EXPORT_FURIGANA_RE, (_, base, r1, r2) => `<ruby>${base}<rt>${r1 || r2}</rt></ruby>`)''',
            r'''    .replace(EXPORT_FURIGANA_RE, (_, markedBase, kanjiBase, r1, r2) => `<ruby>${markedBase || kanjiBase}<rt>${r1 || r2}</rt></ruby>`)''',
            1,
        )
        out = out.replace(
            r'''    if (m[1]) {
      out += wRubyRun(m[1], m[2] || m[3], opts);
      if (m[4]) out += wKuntenRuns(m[4], opts);
    } else if (m[5]) {
      out += wKuntenRuns(m[5], opts);
    }''',
            r'''    const rubyBase = m[1] || m[2];
    if (rubyBase) {
      out += wRubyRun(rubyBase, m[3] || m[4], opts);
      if (m[5]) out += wKuntenRuns(m[5], opts);
    } else if (m[6]) {
      out += wKuntenRuns(m[6], opts);
    }''',
            1,
        )
        out = out.replace(
            r'''function parseMarkdownRubyToParens(str) {
  return String(str || "").replace(/<small>（([\s\S]*?)）<\/small>/gi, "(($1))").replace(/<ruby>([^<]+)<rt>([^<]+)<\/rt><\/ruby>/gi, "$1（$2）");
}''',
            r'''function parseMarkdownRubyToParens(str) {
  return String(str || "")
    .replace(/<small>（([\s\S]*?)）<\/small>/gi, "(($1))")
    .replace(/<ruby>([^<]+)<rt>([^<]+)<\/rt><\/ruby>/gi, (_, base, rt, offset, full) => {
      const needMarker = (offset > 0 && /[一-龯㐀-䶿々ヶ]/.test(full[offset - 1])) ||
        /[^一-龯㐀-䶿々ヶ]/.test(base);
      return needMarker ? `｜${base}（${rt}）` : `${base}（${rt}）`;
    });
}''',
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
    if "[｜|](?=[^｜|（）()<>《》" not in out:
        out = out.replace(
            r'''    .replace(/\{\{([^|}]+)(?:\|[^}]*)?\}\}/g, "$1")
    .replace(/[（(][ぁ-んァ-ヶー・]+[）)]/g, "")''',
            r'''    .replace(/\{\{([^|}]+)(?:\|[^}]*)?\}\}/g, "$1")
    .replace(/[｜|](?=[^｜|（）()<>《》
]+(?:（[ぁ-んァ-ヶー・]+）|\([ぁ-んァ-ヶー・]+\)))/g, "")
    .replace(/[（(][ぁ-んァ-ヶー・]+[）)]/g, "")''',
            1,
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

    # Wire Local CLI Bridge (Antigravity, Claude Code, Codex) into ai-agent.js settings UI
    if "cliBridgeURL" not in out:
        out = out.replace(
            '  if (typeof cfg.antigravityDetectedPath === "string") aiState.antigravityDetectedPath = cfg.antigravityDetectedPath;',
            '  if (typeof cfg.antigravityDetectedPath === "string") aiState.antigravityDetectedPath = cfg.antigravityDetectedPath;\n'
            '  if (typeof cfg.cliBridgeURL === "string") aiState.cliBridgeURL = cfg.cliBridgeURL;\n'
            '  if (typeof cfg.cliBridgeConnected === "boolean") aiState.cliBridgeConnected = cfg.cliBridgeConnected;',
            1,
        )
        out = out.replace(
            """  const agyPathInp = document.getElementById("ai_antigravity_path_inp");
  const statusEl = document.getElementById(`ai_key_status_${providerId}`);

  const rawKey = keyInp ? keyInp.value.trim() : "";
  const modelVal = modelInp ? modelInp.value.trim() : "";
  const customBaseURL = customUrlInp ? customUrlInp.value.trim() : undefined;
  const antigravityPath = agyPathInp ? agyPathInp.value.trim() : undefined;""",
            """  const agyPathInp = document.getElementById("ai_antigravity_path_inp");
  const cliPathInp = document.getElementById(`ai_cli_path_inp_${providerId}`);
  const cliBridgeUrlInp = document.getElementById("ai_cli_bridge_url_inp");
  const statusEl = document.getElementById(`ai_key_status_${providerId}`);

  const rawKey = keyInp ? keyInp.value.trim() : "";
  const modelVal = modelInp ? modelInp.value.trim() : "";
  const customBaseURL = customUrlInp ? customUrlInp.value.trim() : undefined;
  const antigravityPath = agyPathInp ? agyPathInp.value.trim() : undefined;
  const cliPath = cliPathInp ? cliPathInp.value.trim() : undefined;
  const cliBridgeURL = cliBridgeUrlInp ? cliBridgeUrlInp.value.trim() : undefined;""",
            1,
        )
        out = out.replace(
            """      cfg = await nativeBridge.invoke("aiUpdatePrefs", {
        provider: providerId,
        model: modelVal || undefined,
        customBaseURL,
        antigravityPath
      });""",
            """      cfg = await nativeBridge.invoke("aiUpdatePrefs", {
        provider: providerId,
        model: modelVal || undefined,
        customBaseURL,
        antigravityPath,
        cliPath,
        cliBridgeURL
      });""",
            1,
        )
        out = out.replace(
            "async function clearAiProviderKeyFromSettings(providerId) {",
            """async function refreshLocalCliBridgeStatus() {
  if (!nativeBridge.isAvailable) return;
  const urlInp = document.getElementById("ai_cli_bridge_url_inp");
  const cliBridgeURL = urlInp ? urlInp.value.trim() : undefined;
  const cfg = await nativeBridge.invoke("aiUpdatePrefs", { cliBridgeURL });
  applyAiConfigPayload(cfg);
  if (typeof renderSettingsModalBody === "function") renderSettingsModalBody();
}

async function clearAiProviderKeyFromSettings(providerId) {""",
            1,
        )

        old_prov_block = """    const isAgy = p.id === "antigravity";
    let badge;
    if (isAgy) {
      badge = aiState.antigravityDetectedPath
        ? `<span class="ai-key-pill is-ok" title="${escapeHtml(aiState.antigravityDetectedPath)}">agy CLI Ready</span>`
        : `<span class="ai-key-pill">agy CLI Not Found</span>`;
    } else if (!p.requiresKey) {
      badge = `<span class="ai-key-pill is-ok">Local / Optional Key</span>`;
    } else if (p.hasKey) {
      badge = `<span class="ai-key-pill is-ok">Key Saved (${escapeHtml(p.maskedKey)})</span>`;
    } else {
      badge = `<span class="ai-key-pill">No Key</span>`;
    }

    const leftInputHtml = isAgy
      ? `<input type="text" id="ai_antigravity_path_inp" value="${escapeHtml(aiState.antigravityPath || "")}" placeholder="${aiState.antigravityDetectedPath ? "Auto: " + escapeHtml(aiState.antigravityDetectedPath) : "Path to agy binary (auto-detected if in PATH)…"}" style="padding:5px 8px;font-size:12px;border:1px solid var(--border-strong);border-radius:6px;">`
      : `<input type="password" id="ai_key_inp_${escapeHtml(p.id)}" placeholder="${p.hasKey ? "Enter new key to replace…" : (p.requiresKey ? "Paste API key (saved locally in browser)…" : "Optional Bearer key…")}" style="padding:5px 8px;font-size:12px;border:1px solid var(--border-strong);border-radius:6px;">`;

    return `
      <div class="settings-card-row" style="flex-direction:column;align-items:stretch;gap:7px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="radio" name="aiActiveProvRadio" ${p.id === aiState.activeProvider ? "checked" : ""} onchange="onChangeAiProvider('${safeId}')">
            <strong>${escapeHtml(p.name)}</strong>
          </label>
          ${badge}
        </div>
        ${isAgy ? `<div class="settings-card-sub" style="margin-top:-2px;">Uses your signed-in local <code>agy</code> CLI session — no API key needed. Run <code>agy</code> once in Terminal to sign in.</div>` : ""}"""

        new_prov_block = """    const isLocalCli = Boolean(p.isLocalCli) || p.id === "antigravity";
    const cliCmd = p.cliCommand || (p.id === "antigravity" ? "agy" : p.id);
    let badge;
    if (isLocalCli) {
      if (p.cliAvailable) {
        badge = `<span class="ai-key-pill is-ok" title="${escapeHtml(p.cliDetectedPath || "")}">${escapeHtml(cliCmd)} CLI Ready</span>`;
      } else if (p.cliBridgeConnected) {
        badge = `<span class="ai-key-pill">${escapeHtml(cliCmd)} CLI Not Found</span>`;
      } else {
        badge = `<span class="ai-key-pill">Bridge Offline</span>`;
      }
    } else if (!p.requiresKey) {
      badge = `<span class="ai-key-pill is-ok">Local / Optional Key</span>`;
    } else if (p.hasKey) {
      badge = `<span class="ai-key-pill is-ok">Key Saved (${escapeHtml(p.maskedKey)})</span>`;
    } else {
      badge = `<span class="ai-key-pill">No Key</span>`;
    }

    const leftInputHtml = isLocalCli
      ? `<input type="text" id="ai_cli_path_inp_${escapeHtml(p.id)}" value="${escapeHtml(p.cliCustomPath || "")}" placeholder="${p.cliDetectedPath ? "Auto: " + escapeHtml(p.cliDetectedPath) : "Optional path to " + escapeHtml(cliCmd) + " binary (auto-detected)…"}" style="padding:5px 8px;font-size:12px;border:1px solid var(--border-strong);border-radius:6px;">`
      : `<input type="password" id="ai_key_inp_${escapeHtml(p.id)}" placeholder="${p.hasKey ? "Enter new key to replace…" : (p.requiresKey ? "Paste API key (saved locally in browser)…" : "Optional Bearer key…")}" style="padding:5px 8px;font-size:12px;border:1px solid var(--border-strong);border-radius:6px;">`;

    const cliHintHtml = isLocalCli
      ? `<div class="settings-card-sub" style="margin-top:-2px;">Uses your signed-in local <code>${escapeHtml(cliCmd)}</code> CLI via the Local CLI Bridge — no API key needed.</div>`
      : "";

    return `
      <div class="settings-card-row" style="flex-direction:column;align-items:stretch;gap:7px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="radio" name="aiActiveProvRadio" ${p.id === aiState.activeProvider ? "checked" : ""} onchange="onChangeAiProvider('${safeId}')">
            <strong>${escapeHtml(p.name)}</strong>
          </label>
          ${badge}
        </div>
        ${cliHintHtml}"""

        out = out.replace(old_prov_block, new_prov_block, 1)
        out = out.replace(
            "${(!isAgy && p.hasKey) ?",
            "${(!isLocalCli && p.hasKey) ?",
            1,
        )

        # Add compact Local CLI Bridge status bar inside AI Providers settings card
        bridge_banner = """      <div class="settings-card-row" style="flex-direction:column;align-items:stretch;gap:6px;background:var(--paper-soft, rgba(0,0,0,0.025));">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <strong>Local CLI Bridge (Antigravity · Claude Code · Codex)</strong>
          <span class="ai-key-pill ${aiState.cliBridgeConnected ? "is-ok" : ""}">${aiState.cliBridgeConnected ? "Bridge Connected" : "Bridge Offline"}</span>
        </div>
        <div class="settings-card-sub">Run <code>python3 scripts/local_cli_bridge.py</code> (or double-click <code>start-cli-bridge.command</code>) to connect your local CLIs without API keys.</div>
        <div style="display:flex;gap:6px;align-items:center;">
          <input type="text" id="ai_cli_bridge_url_inp" value="${escapeHtml(aiState.cliBridgeURL || "http://localhost:8787")}" placeholder="http://localhost:8787" style="flex:1;padding:5px 8px;font-size:12px;border:1px solid var(--border-strong);border-radius:6px;">
          <button type="button" class="btn btn-sm" onclick="refreshLocalCliBridgeStatus()">Test Bridge</button>
        </div>
      </div>
      ${provRows ||"""
        out = out.replace("      ${provRows ||", bridge_banner, 1)

    # Teach both PDF AI extraction paths AND the main AI Chat Agent to transcribe 割注 as ((right|left))
    if "((right|left))" not in out:
        out = out.replace(
            "  - **Textual / Witness Variants**: `{{base text|witness or collation note}}` (e.g., `{{諸楽|興福寺本「平城」}}`).",
            "  - **Textual / Witness Variants**: `{{base text|witness or collation note}}` (e.g., `{{諸楽|興福寺本「平城」}}`).\n"
            "  - **Inline Warichū (割注 / double-column split notes)**: `((right-column|left-column))` or `((auto-split))` (e.g., `((［考］恐有|脱字))` or `((［考］燒|恐悅))`). Boxed sigla like `［考］`, `［校］`, `［注］` inside `((...))` automatically render with a square frame. Never put 割注 in plain single parentheses `（...）`.",
            1,
        )
        out = out.replace(
            "for 送り仮名 (e.g., 不_ズ^レ知_ラ).`);",
            "for 送り仮名 (e.g., 不_ズ^レ知_ラ). If the source prints inline double-column split notes (割注 / 割り注), transcribe them inline at their exact position using ((right-column|left-column)) and preserve boxed sigla such as ［考］, ［校］, or ［注］ inside the note (e.g., ((［考］恐有|脱字))).`);",
        )
        out = out.replace(
            "- Extract every headnote (頭注), footnote (脚注), endnote (補注), or textual/lexical commentary note printed on this page.",
            "- Extract every headnote (頭注), footnote (脚注), endnote (補注), or textual/lexical commentary note printed on this page (keep inline double-column split notes / 割注 inside primaryText using ((right|left)) rather than moving them to notes).",
        )
    if "二百三十六｜歳（さい）" not in out:
        out = out.replace(
            r'''  - **Furigana / Ruby**: \`漢字（ふりがな）\` or \`漢字(ふりがな)\` immediately after the kanji compound (e.g., \`日本（にほん）霊異記（りょういき）\`).''',
            r'''  - **Furigana / Ruby**: \`漢字（ふりがな）\` or \`漢字(ふりがな)\` immediately after the kanji compound (e.g., \`日本（にほん）霊異記（りょういき）\`). When furigana applies only to part of a consecutive kanji run (or to a mixed kanji+kana span), place \`｜\` right before the ruby base (e.g., \`二百三十六｜歳（さい）\`, \`比丘｜斎食（さいじき）\`).''',
            1,
        )
        out = out.replace(
            "Preserve printed furigana as 漢字（ふりがな）.",
            "Preserve printed furigana as 漢字（ふりがな）; when furigana applies only to trailing kanji in a consecutive kanji run, insert ｜ before the ruby base (e.g., 二百三十六｜歳（さい）).",
        )
    return out


def transform_styles_css(raw: str) -> str:
    out = raw
    if ".warichu {" not in out:
        out = out + """

/* ============================================================================
   INLINE WARICHU (割注 / DOUBLE-COLUMN SPLIT NOTES) & BOXED SIGLA (［考］)
   Uses pure inline-block + block children (avoids Chromium/WebKit inline-flex
   vertical-rl line-breaking/clipping bugs).
   ============================================================================ */
.warichu {
  display: inline-block;
  vertical-align: middle;
  text-indent: 0;
  font-size: 0.54em;
  line-height: 1.12;
  letter-spacing: 0.02em;
  margin: 0.12em 0;
  padding: 0;
  color: inherit;
}

.warichu-col {
  display: block;
  text-indent: 0;
  white-space: nowrap;
}

.warichu-box {
  display: inline-block;
  text-indent: 0;
  border: 1px solid currentColor;
  padding: 0.04em 0.06em;
  line-height: 1;
  margin-block-end: 0.1em;
  font-size: 0.92em;
  box-sizing: border-box;
}

body.jp-horizontal .warichu {
  margin: 0 0.16em;
  padding: 0.02em 0;
  vertical-align: middle;
}

body.jp-horizontal .warichu-box {
  margin-block-end: 0;
  margin-inline-end: 0.12em;
}
"""
    return out


def transform_seed_corpus_js(raw: str) -> str:
    out = raw
    # Bound unclosed '(' / '{{' / '[[' lookahead in splitByMaru so a typo never swallows the rest of a paragraph
    old_loop = """    if (ch === "{" && next === "{") { braceDepth++; i++; continue; }
    if (ch === "}" && next === "}") { braceDepth = Math.max(0, braceDepth - 1); i++; continue; }
    if (ch === "[" && next === "[") { bracketDepth++; i++; continue; }
    if (ch === "]" && next === "]") { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
    if (ch === "（" || ch === "(") { parenDepth++; continue; }
    if (ch === "）" || ch === ")") { parenDepth = Math.max(0, parenDepth - 1); continue; }"""

    new_loop = """    if (ch === "{" && next === "{" && str.indexOf("}}", i + 2) !== -1) { braceDepth++; i++; continue; }
    if (ch === "}" && next === "}") { braceDepth = Math.max(0, braceDepth - 1); i++; continue; }
    if (ch === "[" && next === "[" && str.indexOf("]]", i + 2) !== -1) { bracketDepth++; i++; continue; }
    if (ch === "]" && next === "]") { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
    if (ch === "（" || ch === "(") {
      const closeHalf = str.indexOf(")", i + 1);
      const closeFull = str.indexOf("）", i + 1);
      const nearestClose = (closeHalf >= 0 && closeFull >= 0) ? Math.min(closeHalf, closeFull) : Math.max(closeHalf, closeFull);
      if (nearestClose !== -1 && (nearestClose - i) <= 240) { parenDepth++; continue; }
    }
    if (ch === "）" || ch === ")") { parenDepth = Math.max(0, parenDepth - 1); continue; }"""
    if "nearestClose" not in out:
        out = out.replace(old_loop, new_loop, 1)
    return out


def sync_from_mac(mac_webui_dir: Path) -> None:
    if not mac_webui_dir.is_dir():
        raise FileNotFoundError(f"Mac WebUI directory not found: {mac_webui_dir}")

    SRC_DIR.mkdir(parents=True, exist_ok=True)
    copy_transforms = {
        "styles.css": transform_styles_css,
        "seed-corpus.js": transform_seed_corpus_js,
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


def override_seed_corpus_with_single_sample(seed_js: str, sample_json_path: Path) -> str:
    payload = json.loads(sample_json_path.read_text(encoding="utf-8"))
    doc = payload.get("doc") if isinstance(payload, dict) and isinstance(payload.get("doc"), dict) else payload
    if not isinstance(doc, dict):
        raise RuntimeError(f"Invalid share sample JSON in {sample_json_path}")
    marker = "function buildInitialCorpus() {"
    idx = seed_js.find(marker)
    if idx < 0:
        raise RuntimeError("Could not locate buildInitialCorpus() in src/seed-corpus.js")
    doc_literal = json.dumps([doc], ensure_ascii=False)
    prefix = seed_js[:idx]
    return prefix + f"function buildInitialCorpus() {{\n  return {doc_literal};\n}}\n"


def build_single_file_html(output_path: Path = OUTPUT_HTML, share_sample_path: Path | None = None) -> Path:
    required_files = [
        "index.html",
        "styles.css",
        "mdict-browser.js",
        "browser-bridge.js",
        "ndlmoji-charset.js",
        "parseq-core.js",
        "attachments-browser.js",
        "vault-browser.js",
        "seed-corpus.js",
        "export.js",
        "dictionary.js",
        "ai-agent.js",
        "sources.js",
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
        "ndlmoji-charset.js",
        "parseq-core.js",
        "attachments-browser.js",
        "vault-browser.js",
        "seed-corpus.js",
        "export.js",
        "dictionary.js",
        "ai-agent.js",
        "sources.js",
        "app.js",
    ]
    for js_name in js_order:
        tag = f'<script src="./{js_name}"></script>'
        if tag not in html:
            raise RuntimeError(f"Expected `{tag}` in src/index.html")
        raw_js = (SRC_DIR / js_name).read_text(encoding="utf-8")
        if share_sample_path is not None:
            if js_name == "seed-corpus.js":
                raw_js = override_seed_corpus_with_single_sample(raw_js, share_sample_path)
            elif js_name == "browser-bridge.js":
                # Isolate Share build storage so previously opened copies of the regular web app never override the share sample
                raw_js = (
                    raw_js
                    .replace('const WS_DB_NAME = "CJW_Web_Workspace_DB_v1";', 'const WS_DB_NAME = "CJW_Web_Share_DB_v1";', 1)
                    .replace('const LS_STATE_KEY = "cj_workbench_mac_local_v1";', 'const LS_STATE_KEY = "cj_workbench_share_local_v1";', 1)
                    .replace('const LS_PREFS_KEY = "cj_workbench_mac_prefs_v1";', 'const LS_PREFS_KEY = "cj_workbench_share_prefs_v1";', 1)
                )
            elif js_name == "attachments-browser.js":
                # Share build keeps its attachment files separate from the main web app's
                raw_js = raw_js.replace(
                    'const ATTACH_DB_NAME = "CJW_Web_Attachments_DB_v1";',
                    'const ATTACH_DB_NAME = "CJW_Web_Share_Attachments_DB_v1";',
                    1,
                )
                if "CJW_Web_Share_Attachments_DB_v1" not in raw_js:
                    raise RuntimeError("Could not isolate Share attachments DB name in attachments-browser.js")
            elif js_name == "app.js":
                sample_payload = json.loads(share_sample_path.read_text(encoding="utf-8"))
                sample_doc = sample_payload.get("doc") if isinstance(sample_payload, dict) and isinstance(sample_payload.get("doc"), dict) else sample_payload
                sample_folder = (sample_doc.get("folder") or "").strip() if isinstance(sample_doc, dict) else ""
                share_folders = json.dumps([sample_folder] if sample_folder else [], ensure_ascii=False)
                raw_js = (
                    raw_js
                    .replace('const FALLBACK_STORAGE_KEY = "cj_workbench_mac_local_v1";', 'const FALLBACK_STORAGE_KEY = "cj_workbench_share_local_v1";', 1)
                    .replace('const FALLBACK_PREFS_KEY = "cj_workbench_mac_prefs_v1";', 'const FALLBACK_PREFS_KEY = "cj_workbench_share_prefs_v1";', 1)
                    .replace('folders: ["日本霊異記", "三宝絵"]', f'folders: {share_folders}', 1)
                )
        safe_js = sanitize_inline_js(raw_js, js_name)
        html = html.replace(tag, f"<script>\n{safe_js}\n</script>", 1)

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    output_path.write_text(html, encoding="utf-8")
    size_kb = output_path.stat().st_size / 1024.0
    print(f"  [build] Wrote {output_path.relative_to(ROOT_DIR)} ({size_kb:,.1f} KB)")
    return output_path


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
    build_single_file_html(OUTPUT_HTML)
    if SHARE_SAMPLE_JSON.is_file():
        build_single_file_html(SHARE_OUTPUT_HTML, share_sample_path=SHARE_SAMPLE_JSON)
    return 0


if __name__ == "__main__":
    sys.exit(main())

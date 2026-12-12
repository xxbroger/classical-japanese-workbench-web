// ============================================================================
// ATTACHMENTS LIBRARY & FACSIMILE VIEWER — BROWSER EDITION
// ----------------------------------------------------------------------------
// Ported from the macOS app (Resources/WebUI/sources.js). Differences:
//   - Files live in this browser's IndexedDB (attachments-browser.js) under the
//     same relative paths the Mac app uses in Library Sources/, so Mac backups
//     can be re-linked and attachment .zip backups drop straight into Finder.
//   - Page images are rendered asynchronously (pdf.js / blob URLs) instead of
//     the native source:// scheme.
//   - Crop inspector runs Custom v3 / NDL Lite PARSeq in-browser (onnxruntime-web).
//   - No pop-out window, Metom, or full-page NDL OCR in the browser edition.
// ============================================================================

const sourceViewerState = {
  open: false,
  poppedOut: false,
  dockSide: "left", // "left" | "right"
  paneWidth: 460,
  autoSync: true,
  spread: false,
  fitMode: "page", // "page" | "width" | "manual"
  zoom: 1.0,
  baseHeight: 760,
  rotation: 0,
  ocrBusy: false,
  inspectMode: false,
  inspectEngine: "v3", // "v3" | "ndl_base" (Metom is Mac-only)
  // Witness ids whose stored file is missing from this browser (e.g. imported from the Mac app)
  missingWitnessIds: new Set(),
  metomStatus: { installed: false, installing: false, metomDir: "", message: "" },
  lastMetomRequest: null,
  // Per-doc viewer position memory: docId -> { witnessId, page }
  docViewPos: {},
  // Left sidebar expanded attachment lists (Set of docIds)
  expandedSidebarDocIds: new Set(),
  // Active inline rename target in sidebar: { docId, witId } | null
  renamingSidebarAttach: null,
  // Cached Library Sources root info from native bridge
  libraryInfo: {
    rootPath: "",
    defaultRootPath: "",
    isCustomRoot: false
  },
  managingDocId: null
};

// ============================================================================
// 1. SCHEMA NORMALIZATION & FOLIO FORMATTING
// ============================================================================

window.normalizeWitnessesArray = function(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.map((w, idx) => {
    if (!w || typeof w !== "object") return null;
    const relPath = String(w.relPath || "").trim();
    if (!relPath) return null;
    const kind = w.kind === "images" ? "images" : "pdf";
    const files = Array.isArray(w.files) ? w.files.map(f => String(f || "").trim()).filter(Boolean) : [];
    const pageCount = Math.max(1, parseInt(w.pageCount, 10) || files.length || 1);
    return {
      id: sanitizeSafeId(w.id, `wit${idx + 1}`),
      title: String(w.title || `Attachment ${idx + 1}`).trim() || `Attachment ${idx + 1}`,
      kind,
      relPath,
      pageCount,
      readingDirection: w.readingDirection === "ltr" ? "ltr" : "rtl",
      folioMode: w.folioMode === "recto_verso" ? "recto_verso" : "page",
      folioStart: Math.max(1, parseInt(w.folioStart, 10) || 1),
      pageOffset: Number.isFinite(Number(w.pageOffset)) ? Math.trunc(Number(w.pageOffset)) : 0,
      files
    };
  }).filter(Boolean);
};

window.normalizeParagraphSourceRef = function(rawRef) {
  if (!rawRef || typeof rawRef !== "object") return null;
  const witnessId = String(rawRef.witnessId || "").trim();
  const page = parseInt(rawRef.page, 10);
  if (!witnessId || !Number.isFinite(page) || page < 1) return null;
  const label = String(rawRef.label || "").trim();
  return label ? { witnessId, page, label } : { witnessId, page };
};

window.formatWitnessPageLabel = function(witness, pageNum) {
  const p = Math.max(1, parseInt(pageNum, 10) || 1);
  if (!witness) return `p. ${p}`;
  if (witness.folioMode === "recto_verso") {
    const startCho = Math.max(1, parseInt(witness.folioStart, 10) || 1);
    const zeroIdx = p - 1;
    const cho = startCho + Math.floor(zeroIdx / 2);
    const side = (zeroIdx % 2 === 0) ? "オ" : "ウ";
    return `${cho}${side}`;
  }
  const adjusted = p + (parseInt(witness.pageOffset, 10) || 0);
  return `p. ${adjusted}`;
};

window.formatParagraphSourceBadgeText = function(doc, para) {
  if (!doc || !para || !para.sourceRef) return "";
  if (para.sourceRef.label) return para.sourceRef.label;
  const witnesses = Array.isArray(doc.witnesses) ? doc.witnesses : [];
  const wit = witnesses.find(w => w.id === para.sourceRef.witnessId) || witnesses[0] || null;
  const pageLbl = formatWitnessPageLabel(wit, para.sourceRef.page);
  if (witnesses.length > 1 && wit) {
    const shortWit = wit.title.length > 8 ? wit.title.slice(0, 7) + "…" : wit.title;
    return `${shortWit} ${pageLbl}`;
  }
  return pageLbl;
};

function getDocWitnesses(doc) {
  if (!doc) return [];
  if (!Array.isArray(doc.witnesses)) doc.witnesses = [];
  return doc.witnesses;
}

function getActiveWitnessAndPage(doc) {
  const witnesses = getDocWitnesses(doc);
  if (!doc || !witnesses.length) return { witness: null, page: 1 };
  const saved = sourceViewerState.docViewPos[doc.id] || {};
  const witness = witnesses.find(w => w.id === saved.witnessId) || witnesses[0];
  const page = Math.max(1, Math.min(witness.pageCount || 1, parseInt(saved.page, 10) || 1));
  sourceViewerState.docViewPos[doc.id] = { witnessId: witness.id, page };
  return { witness, page };
}

function setActiveWitnessAndPage(doc, witnessId, pageNum) {
  if (!doc) return;
  const witnesses = getDocWitnesses(doc);
  const wit = witnesses.find(w => w.id === witnessId) || witnesses[0];
  if (!wit) return;
  const clamped = Math.max(1, Math.min(wit.pageCount || 1, parseInt(pageNum, 10) || 1));
  sourceViewerState.docViewPos[doc.id] = { witnessId: wit.id, page: clamped };
}

// ============================================================================
// 2. PREFERENCES & BOOT INITIALIZATION
// ============================================================================

window.loadSourceViewerPrefs = function(prefsObj) {
  if (!prefsObj || typeof prefsObj !== "object") return;
  if (prefsObj.sourceDockSide === "right" || prefsObj.sourceDockSide === "left") {
    sourceViewerState.dockSide = prefsObj.sourceDockSide;
  }
  if (typeof prefsObj.sourcePaneWidth === "number" && prefsObj.sourcePaneWidth >= 280 && prefsObj.sourcePaneWidth <= 1100) {
    sourceViewerState.paneWidth = prefsObj.sourcePaneWidth;
  }
  if (typeof prefsObj.sourceAutoSync === "boolean") {
    sourceViewerState.autoSync = prefsObj.sourceAutoSync;
  }
  if (typeof prefsObj.sourceSpread === "boolean") {
    sourceViewerState.spread = prefsObj.sourceSpread;
  }
  if (prefsObj.sourceFitMode === "page" || prefsObj.sourceFitMode === "width" || prefsObj.sourceFitMode === "manual") {
    sourceViewerState.fitMode = prefsObj.sourceFitMode;
  }
  if (prefsObj.sourceDocViewPos && typeof prefsObj.sourceDocViewPos === "object") {
    sourceViewerState.docViewPos = prefsObj.sourceDocViewPos;
  }
  if (Array.isArray(prefsObj.sourceExpandedSidebarDocIds)) {
    sourceViewerState.expandedSidebarDocIds = new Set(prefsObj.sourceExpandedSidebarDocIds.map(String));
  }
  if (prefsObj.sourceInspectEngine === "v3" || prefsObj.sourceInspectEngine === "ndl_base") {
    sourceViewerState.inspectEngine = prefsObj.sourceInspectEngine;
  }
};

window.exportSourceViewerPrefs = function() {
  return {
    sourceDockSide: sourceViewerState.dockSide,
    sourcePaneWidth: sourceViewerState.paneWidth,
    sourceAutoSync: sourceViewerState.autoSync,
    sourceSpread: sourceViewerState.spread,
    sourceFitMode: sourceViewerState.fitMode,
    sourceDocViewPos: sourceViewerState.docViewPos,
    sourceExpandedSidebarDocIds: Array.from(sourceViewerState.expandedSidebarDocIds || []),
    sourceInspectEngine: sourceViewerState.inspectEngine
  };
};

window.initSourceLibrarySystem = async function() {
  applySourceDockPlacement();
  initSourceViewerResizer();
  initSourceViewerStageInteractions();
  if (nativeBridge.isAvailable) {
    try {
      const info = await nativeBridge.invoke("sourceGetLibraryInfo");
      if (info && typeof info === "object") {
        sourceViewerState.libraryInfo = info;
        if (info.storageMode === "folder" && typeof renderSidebar === "function") renderSidebar();
      }
      const mSt = await nativeBridge.invoke("metomStatus");
      if (mSt && typeof mSt === "object") {
        sourceViewerState.metomStatus = mSt;
        if (sourceViewerState.inspectEngine === "v3" && mSt.parseq && mSt.parseq.v3Available === false && mSt.parseq.ndlBaseAvailable) {
          sourceViewerState.inspectEngine = "ndl_base";
        }
      }
    } catch (_) {}
  }
  initAttachmentFileDropTargets();
  initAttachmentShortcuts();
  syncSourceTopbarButton();
  refreshMissingWitnessStatus(getActiveDoc());
};

// Drop PDF / image files onto the Attachments Viewer or onto a text in the Library sidebar
function initAttachmentFileDropTargets() {
  const isFileDrag = (ev) => ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes("Files");
  const resolveDocId = (ev) => {
    const t = ev.target;
    if (!t || !t.closest) return "";
    if (t.closest("#sourceViewerPane")) return activeDocId || "";
    const entry = t.closest("[data-doc-entry]");
    if (entry) return entry.getAttribute("data-doc-entry") || "";
    const item = t.closest(".lt-text[data-doc-id]");
    if (item) return item.getAttribute("data-doc-id") || "";
    return "";
  };
  const isAttachable = (f) => /\.(pdf|png|jpe?g|webp|gif|bmp|tiff?|heic|heif|avif)$/i.test(f.name || "") || /^(image\/|application\/pdf)/.test(f.type || "");
  let hoverEl = null;
  const setHover = (el) => {
    if (hoverEl === el) return;
    if (hoverEl) hoverEl.classList.remove("sv-file-drop-over");
    hoverEl = el;
    if (hoverEl) hoverEl.classList.add("sv-file-drop-over");
  };
  document.addEventListener("dragover", (ev) => {
    if (!isFileDrag(ev) || !isScribe) return;
    const docId = resolveDocId(ev);
    if (!docId) { setHover(null); return; }
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
    const t = ev.target;
    setHover(t.closest("#sourceViewerPane") || (t.closest("[data-doc-entry]") && t.closest("[data-doc-entry]").querySelector(":scope > .lt-text")) || t.closest(".lt-text"));
  }, true);
  document.addEventListener("dragleave", (ev) => {
    if (!ev.relatedTarget) setHover(null);
  }, true);
  document.addEventListener("drop", (ev) => {
    setHover(null);
    if (!isFileDrag(ev) || !isScribe) return;
    const docId = resolveDocId(ev);
    if (!docId) return;
    const files = Array.from((ev.dataTransfer && ev.dataTransfer.files) || []).filter(isAttachable);
    if (!files.length) return;
    ev.preventDefault();
    ev.stopPropagation();
    attachFilesToDoc(docId, files);
  }, true);
}

function initAttachmentShortcuts() {
  const isApple = /Mac|iPhone|iPad|iPod/i.test((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "");
  document.addEventListener("keydown", (e) => {
    const mod = isApple ? e.metaKey : e.ctrlKey;
    const activeTag = (document.activeElement && document.activeElement.tagName) || "";
    const inTextInput = activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT";
    // ⌥4 / Alt+4 -> toggle Attachments Viewer (matches ⌥1–⌥3 layer shortcuts)
    if (!mod && e.altKey && !e.shiftKey && !inTextInput && (e.code === "Digit4" || e.key === "4")) {
      e.preventDefault();
      toggleSourceViewerPane();
      return;
    }
    // ⌥⌘O / Ctrl+Alt+O -> Attach / Manage Attachments
    if (mod && e.altKey && !e.shiftKey && (e.code === "KeyO" || (e.key || "").toLowerCase() === "o")) {
      e.preventDefault();
      openManageSourcesModal();
    }
  });
}

// ============================================================================
// 3. TOPBAR, SIDEBAR, BANNER & PARAGRAPH UI HOOKS
// ============================================================================

window.syncSourceTopbarButton = function() {
  const btn = document.getElementById("sourceViewerToggleBtn");
  const badge = document.getElementById("sourceViewerCountBadge");
  const doc = typeof getActiveDoc === "function" ? getActiveDoc() : null;
  const count = doc && Array.isArray(doc.witnesses) ? doc.witnesses.length : 0;
  if (btn) {
    btn.classList.toggle("active", Boolean(sourceViewerState.open || sourceViewerState.poppedOut));
  }
  if (badge) {
    if (count > 0) {
      badge.textContent = String(count);
      badge.style.display = "inline-flex";
    } else {
      badge.textContent = "";
      badge.style.display = "none";
    }
  }
};

// Sidebar tree (app.js renderLibraryDocItem) — texts expand to show their attachments as leaf rows
window.buildSidebarDocSourceBadgeHtml = function() { return ""; };
window.buildSidebarDocAttachmentsDrawerHtml = function() { return ""; };

window.buildSidebarAttachmentRowsHtml = function(doc, depth) {
  if (!doc) return "";
  const witnesses = getDocWitnesses(doc);
  const d = depth || 0;
  const jsDocId = escapeHtml(doc.id).replace(/'/g, "\\'");
  const isViewerOpen = doc.id === activeDocId && Boolean(sourceViewerState.open || sourceViewerState.poppedOut);
  const activePair = isViewerOpen ? getActiveWitnessAndPage(doc) : { witness: null };
  const renaming = sourceViewerState.renamingSidebarAttach;
  const icons = (typeof LT_ICONS !== "undefined") ? LT_ICONS : {};
  return witnesses.map(w => {
    const jsWitId = escapeHtml(w.id).replace(/'/g, "\\'");
    const isViewing = isViewerOpen && activePair.witness && activePair.witness.id === w.id;
    const isRenaming = renaming && renaming.docId === doc.id && renaming.witId === w.id;
    const isMissing = Boolean(sourceViewerState.missingWitnessIds && sourceViewerState.missingWitnessIds.has(w.id));
    const meta = w.kind === "images" ? `${w.pageCount} img` : `${w.pageCount}p`;
    const nameHtml = isRenaming
      ? `<input type="text" class="lib-attach-rename-inp" id="libAttachRenameInp" value="${escapeHtml(w.title)}" onclick="event.stopPropagation()" onkeydown="onSidebarAttachRenameKeydown(event, '${jsDocId}', '${jsWitId}')" onblur="commitSidebarAttachRename('${jsDocId}', '${jsWitId}', this.value)">`
      : `<span class="lt-name">${escapeHtml(w.title)}</span>`;
    const tip = `${w.title} — ${w.kind === "images" ? `${w.pageCount} image(s)` : `PDF, ${w.pageCount} page(s)`}${isMissing ? "\nFile not stored in this browser — open it to locate the file" : ""}\nClick to view${isScribe ? " · double-click to rename · drag to reorder or move to another text" : ""}`;
    return `
      <div class="lt-row lt-attach ${isViewing ? "is-active" : ""} ${isMissing ? "is-missing" : ""} is-${w.kind === "images" ? "images" : "pdf"}" style="--depth:${d}"
           draggable="${isScribe && !isRenaming ? "true" : "false"}" data-attach-doc-id="${escapeHtml(doc.id)}" data-attach-id="${escapeHtml(w.id)}"
           onclick="event.stopPropagation(); ${isRenaming ? "" : `openSidebarAttachment('${jsDocId}', '${jsWitId}')`}"
           ondblclick="event.stopPropagation(); ${isScribe && !isRenaming ? `startSidebarAttachRename('${jsDocId}', '${jsWitId}')` : ""}"
           oncontextmenu="openLibraryTreeMenu(event, 'attachment', '${jsDocId}', '${jsWitId}')" title="${escapeHtml(tip)}">
        <span class="lt-caret is-leaf" aria-hidden="true"></span>
        <span class="lt-icon">${w.kind === "images" ? (icons.images || "") : (icons.pdf || "")}</span>
        ${nameHtml}
        ${isMissing ? `<span class="sv-missing-dot">!</span>` : ""}
        ${!isRenaming ? `<span class="lt-meta">${escapeHtml(meta)}</span>
        <span class="lt-actions">
          <button type="button" class="lt-act" draggable="false" onclick="event.stopPropagation(); openLibraryTreeMenu(event, 'attachment', '${jsDocId}', '${jsWitId}')" title="More actions">${icons.more || "⋯"}</button>
        </span>` : ""}
      </div>`;
  }).join("");
};

window.toggleSidebarAttachmentsExpand = function(docId) {
  if (!docId) return;
  if (sourceViewerState.expandedSidebarDocIds.has(docId)) {
    sourceViewerState.expandedSidebarDocIds.delete(docId);
    if (sourceViewerState.renamingSidebarAttach && sourceViewerState.renamingSidebarAttach.docId === docId) {
      sourceViewerState.renamingSidebarAttach = null;
    }
  } else {
    sourceViewerState.expandedSidebarDocIds.add(docId);
  }
  if (typeof saveUiPreferences === "function") saveUiPreferences();
  if (typeof renderSidebar === "function") renderSidebar();
};

window.openSidebarAttachment = function(docId, witId) {
  if (!docId || !witId) return;
  if (docId !== activeDocId && typeof selectDoc === "function") {
    selectDoc(docId);
  }
  const doc = (state.corpus || []).find(d => d.id === docId) || getActiveDoc();
  if (!doc) return;
  const cur = sourceViewerState.docViewPos[doc.id];
  const targetPage = (cur && cur.witnessId === witId && cur.page) ? cur.page : 1;
  setActiveWitnessAndPage(doc, witId, targetPage);
  if (sourceViewerState.poppedOut) {
    syncPopoutWindowIfOpen(true);
    if (typeof renderSidebar === "function") renderSidebar();
  } else if (!sourceViewerState.open) {
    toggleSourceViewerPane(true);
  } else {
    renderSourceViewerPane();
    if (typeof renderSidebar === "function") renderSidebar();
  }
};

window.startSidebarAttachRename = function(docId, witId) {
  if (!isScribe) return;
  sourceViewerState.expandedSidebarDocIds.add(docId);
  sourceViewerState.renamingSidebarAttach = { docId, witId };
  if (typeof renderSidebar === "function") renderSidebar();
  setTimeout(() => {
    const inp = document.getElementById("libAttachRenameInp");
    if (inp) {
      inp.focus();
      inp.select();
    }
  }, 0);
};

window.cancelSidebarAttachRename = function() {
  if (!sourceViewerState.renamingSidebarAttach) return;
  sourceViewerState.renamingSidebarAttach = null;
  if (typeof renderSidebar === "function") renderSidebar();
};

window.commitSidebarAttachRename = function(docId, witId, rawVal) {
  const active = sourceViewerState.renamingSidebarAttach;
  if (!active || active.docId !== docId || active.witId !== witId) return;
  sourceViewerState.renamingSidebarAttach = null;
  const clean = String(rawVal || "").trim();
  const doc = (state.corpus || []).find(d => d.id === docId);
  const wit = doc && getDocWitnesses(doc).find(w => w.id === witId);
  if (doc && wit && clean && clean !== wit.title) {
    wit.title = clean;
    saveState(doc.id);
    if (doc.id === activeDocId) {
      if (sourceViewerState.open) renderSourceViewerPane();
      syncPopoutWindowIfOpen(false);
      if (activeSelection) renderCompanionWindow();
    }
    if (document.getElementById("manageSourcesModal")?.classList.contains("open")) {
      renderManageSourcesModalBody();
    }
  }
  if (typeof renderSidebar === "function") renderSidebar();
};

window.onSidebarAttachRenameKeydown = function(ev, docId, witId) {
  ev.stopPropagation();
  if (ev.key === "Enter") {
    ev.preventDefault();
    commitSidebarAttachRename(docId, witId, ev.target.value);
  } else if (ev.key === "Escape") {
    ev.preventDefault();
    cancelSidebarAttachRename();
  }
};

window.moveOrReorderAttachmentFromSidebar = async function(fromDocId, witId, toDocId, targetWitId, placeAfter) {
  if (!isScribe || !fromDocId || !witId || !toDocId) return;
  const fromDoc = (state.corpus || []).find(d => d.id === fromDocId);
  const toDoc = (state.corpus || []).find(d => d.id === toDocId);
  if (!fromDoc || !toDoc) return;
  const fromList = getDocWitnesses(fromDoc);
  const fromIdx = fromList.findIndex(w => w.id === witId);
  if (fromIdx < 0) return;

  if (fromDocId === toDocId) {
    if (targetWitId === witId) return;
    const [moved] = fromList.splice(fromIdx, 1);
    if (targetWitId) {
      let insertIdx = fromList.findIndex(w => w.id === targetWitId);
      if (insertIdx < 0) {
        fromList.push(moved);
      } else {
        if (placeAfter) insertIdx += 1;
        fromList.splice(insertIdx, 0, moved);
      }
    } else {
      fromList.push(moved);
    }
    saveState(fromDoc.id);
    if (typeof renderSidebar === "function") renderSidebar();
    if (fromDoc.id === activeDocId) {
      if (sourceViewerState.open) renderSourceViewerPane();
      syncPopoutWindowIfOpen(false);
    }
    if (document.getElementById("manageSourcesModal")?.classList.contains("open")) {
      renderManageSourcesModalBody();
    }
    return;
  }

  // Moving attachment to a different text
  const [moved] = fromList.splice(fromIdx, 1);
  (fromDoc.paragraphs || []).forEach(p => {
    if (p.sourceRef && p.sourceRef.witnessId === witId) {
      p.sourceRef = null;
    }
  });
  const toList = getDocWitnesses(toDoc);
  if (toList.some(w => w.id === moved.id)) {
    moved.id = `wit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }
  if (targetWitId) {
    let insertIdx = toList.findIndex(w => w.id === targetWitId);
    if (insertIdx < 0) {
      toList.push(moved);
    } else {
      if (placeAfter) insertIdx += 1;
      toList.splice(insertIdx, 0, moved);
    }
  } else {
    toList.push(moved);
  }

  sourceViewerState.expandedSidebarDocIds.add(toDoc.id);
  saveState(fromDoc.id);
  saveState(toDoc.id);
  if (typeof saveUiPreferences === "function") saveUiPreferences();
  if (typeof renderSidebar === "function") renderSidebar();
  if (typeof renderBanner === "function") renderBanner();
  syncSourceTopbarButton();
  if (activeDocId === fromDoc.id || activeDocId === toDoc.id) {
    if (typeof renderPrimaryStage === "function") renderPrimaryStage();
    if (sourceViewerState.open) renderSourceViewerPane();
    syncPopoutWindowIfOpen(false);
  }
  if (document.getElementById("manageSourcesModal")?.classList.contains("open")) {
    renderManageSourcesModalBody();
  }
  await relocateDocSourcesInFinderIfNeeded(toDoc);
};

window.openDocWithSourceViewer = function(docId) {
  if (docId && docId !== activeDocId && typeof selectDoc === "function") {
    selectDoc(docId);
  }
  if (!sourceViewerState.open && !sourceViewerState.poppedOut) {
    toggleSourceViewerPane(true);
  } else {
    renderSourceViewerPane();
    syncPopoutWindowIfOpen(true);
    if (typeof renderSidebar === "function") renderSidebar();
  }
};

window.buildBannerSourceActionsHtml = function(doc) {
  if (!doc) return "";
  const count = Array.isArray(doc.witnesses) ? doc.witnesses.length : 0;
  const finderBtn = "";
  return `
    <button type="button" class="tb-btn tb-ghost-action" onclick="openManageSourcesModal('${escapeHtml(doc.id).replace(/'/g, "\\'")}')" title="Attach or manage PDFs and images (⌥⌘O)">
      <svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M11.6 5.2L6.4 10.4C5.6 11.2 4.3 11.2 3.5 10.4C2.7 9.6 2.7 8.3 3.5 7.5L9.1 1.9C10.3 0.7 12.2 0.7 13.4 1.9C14.6 3.1 14.6 5 13.4 6.2L7.7 11.9C6.1 13.5 3.5 13.5 1.9 11.9"/></svg>
      <span>${count > 0 ? `Attachments (${count})` : "+ Attach File"}</span>
    </button>
    ${finderBtn}
  `;
};

// Paragraph ↔ attachment-page links were removed (not reliable enough): no page chips in the text
window.buildParagraphSourceBadgeHtml = function(doc, para) {
  return "";
  // eslint-disable-next-line no-unreachable
  if (!doc || !para) return "";
  const jsParaId = escapeHtml(para.id).replace(/'/g, "\\'");
  if (para.sourceRef && para.sourceRef.witnessId) {
    const label = formatParagraphSourceBadgeText(doc, para);
    return `<button type="button" class="para-folio-chip" contenteditable="false" onclick="event.stopPropagation(); jumpSourceViewerToParagraph('${jsParaId}')" title="Jump Attachments Viewer to ${escapeHtml(label)} (⌥-click to re-link or clear)">${escapeHtml(label)}</button>`;
  }
  if ((sourceViewerState.open || sourceViewerState.poppedOut) && isScribe && Array.isArray(doc.witnesses) && doc.witnesses.length > 0) {
    return `<button type="button" class="para-folio-chip is-unlinked" contenteditable="false" onclick="event.stopPropagation(); linkParagraphToCurrentViewerPage('${jsParaId}')" title="Link this paragraph to the page currently open in Attachments Viewer">+Page</button>`;
  }
  return "";
};

window.buildCompanionSourceAnchorBarHtml = function(doc, para) {
  return "";
  // eslint-disable-next-line no-unreachable
  if (!doc || !para) return "";
  const witnesses = getDocWitnesses(doc);
  const jsParaId = escapeHtml(para.id).replace(/'/g, "\\'");
  if (!witnesses.length) {
    return `
      <div class="cw-source-bar is-empty">
        <span class="cw-source-lbl">Attachment:</span>
        <span style="color:var(--ink-muted);font-size:11.5px;">No files attached yet</span>
        ${isScribe ? `<button type="button" class="cw-btn" style="margin-left:auto;" onclick="openManageSourcesModal()">+ Attach File…</button>` : ""}
      </div>
    `;
  }

  const curRef = para.sourceRef;
  const activePair = getActiveWitnessAndPage(doc);
  const selectedWit = (curRef && witnesses.find(w => w.id === curRef.witnessId)) || activePair.witness || witnesses[0];
  const selectedPage = curRef ? curRef.page : activePair.page;
  const folioPreview = formatWitnessPageLabel(selectedWit, selectedPage);
  const currentViewerFolio = activePair.witness ? formatWitnessPageLabel(activePair.witness, activePair.page) : "";

  const witOptions = witnesses.map(w =>
    `<option value="${escapeHtml(w.id)}" ${w.id === selectedWit.id ? "selected" : ""}>${escapeHtml(w.title)} (${w.pageCount})</option>`
  ).join("");

  return `
    <div class="cw-source-bar">
      <span class="cw-source-lbl">Attachment Page:</span>
      <select id="cwSourceWitSel" class="cw-source-select" ${!isScribe ? "disabled" : ""} onchange="onCwSourceAnchorEdited('${jsParaId}')">
        ${witOptions}
      </select>
      <input id="cwSourcePageInp" type="number" min="1" max="${selectedWit.pageCount || 9999}" value="${selectedPage}" class="cw-source-page-inp" ${!isScribe ? "disabled" : ""} onchange="onCwSourceAnchorEdited('${jsParaId}')">
      <span class="cw-source-folio-tag">${escapeHtml(folioPreview)}</span>
      <button type="button" class="cw-btn active" onclick="jumpSourceViewerToParagraph('${jsParaId}', true)" title="Open Attachments Viewer at this page">View Attachment</button>
      ${isScribe && (sourceViewerState.open || sourceViewerState.poppedOut) ? `<button type="button" class="cw-btn" onclick="linkParagraphToCurrentViewerPage('${jsParaId}')" title="Pin this paragraph to the page currently open in the viewer (${escapeHtml(currentViewerFolio)})">Pin Viewer (${escapeHtml(currentViewerFolio)})</button>` : ""}
      ${isScribe && curRef ? `<button type="button" class="cw-btn" onclick="clearParagraphSourceRef('${jsParaId}')" title="Remove page link from this paragraph">✕</button>` : ""}
    </div>
  `;
};

window.onCwSourceAnchorEdited = function(paraId) {
  if (!isScribe) return;
  const doc = getActiveDoc();
  const para = doc && doc.paragraphs.find(p => p.id === paraId);
  if (!doc || !para) return;
  const sel = document.getElementById("cwSourceWitSel");
  const inp = document.getElementById("cwSourcePageInp");
  if (!sel || !inp) return;
  const wit = getDocWitnesses(doc).find(w => w.id === sel.value) || getDocWitnesses(doc)[0];
  if (!wit) return;
  const page = Math.max(1, Math.min(wit.pageCount || 9999, parseInt(inp.value, 10) || 1));
  pushUndoSnapshot("Link paragraph to source page");
  para.sourceRef = { witnessId: wit.id, page };
  saveState(doc.id);
  renderPrimaryStage();
  renderCompanionWindow();
  if (sourceViewerState.open || sourceViewerState.poppedOut) {
    setActiveWitnessAndPage(doc, wit.id, page);
    renderSourceViewerPane();
    syncPopoutWindowIfOpen(false);
  }
};

window.linkParagraphToCurrentViewerPage = function(paraId) {
  if (!isScribe) return;
  const doc = getActiveDoc();
  if (!doc) return;
  const targetParaId = paraId || (activeSelection && activeSelection.paraId) || (doc.paragraphs[0] && doc.paragraphs[0].id);
  const para = doc.paragraphs.find(p => p.id === targetParaId);
  const { witness, page } = getActiveWitnessAndPage(doc);
  if (!para || !witness) return;
  pushUndoSnapshot("Pin paragraph to source page");
  para.sourceRef = { witnessId: witness.id, page };
  saveState(doc.id);
  renderPrimaryStage();
  if (activeSelection) renderCompanionWindow();
  renderSourceViewerPane();
};

window.clearParagraphSourceRef = function(paraId) {
  if (!isScribe) return;
  const doc = getActiveDoc();
  const para = doc && doc.paragraphs.find(p => p.id === paraId);
  if (!doc || !para || !para.sourceRef) return;
  pushUndoSnapshot("Clear paragraph source link");
  para.sourceRef = null;
  saveState(doc.id);
  renderPrimaryStage();
  if (activeSelection) renderCompanionWindow();
};

window.jumpSourceViewerToParagraph = function(paraId, fallbackToEditorValues) {
  const doc = getActiveDoc();
  const para = doc && doc.paragraphs.find(p => p.id === paraId);
  if (!doc || !para) return;
  if (window.event && window.event.altKey && isScribe) {
    if (confirm(`Clear the source page link on paragraph ${para.id}?`)) {
      clearParagraphSourceRef(paraId);
    }
    return;
  }

  let witId = para.sourceRef && para.sourceRef.witnessId;
  let page = para.sourceRef && para.sourceRef.page;
  if ((!witId || !page) && fallbackToEditorValues) {
    const sel = document.getElementById("cwSourceWitSel");
    const inp = document.getElementById("cwSourcePageInp");
    witId = sel ? sel.value : "";
    page = inp ? parseInt(inp.value, 10) : 1;
  }
  if (!witId) return;

  setActiveWitnessAndPage(doc, witId, page || 1);
  if (sourceViewerState.poppedOut) {
    syncPopoutWindowIfOpen(true);
  } else {
    if (!sourceViewerState.open) {
      toggleSourceViewerPane(true);
    } else {
      renderSourceViewerPane();
    }
  }
};

window.onParagraphActivatedSyncSource = function(paraId) {
  return; // the viewer no longer follows the text; users turn pages themselves
  // eslint-disable-next-line no-unreachable
  if (!sourceViewerState.autoSync) return;
  if (!sourceViewerState.open && !sourceViewerState.poppedOut) return;
  const doc = getActiveDoc();
  const para = doc && doc.paragraphs.find(p => p.id === paraId);
  if (!doc || !para || !para.sourceRef) return;
  const cur = getActiveWitnessAndPage(doc);
  if (cur.witness && cur.witness.id === para.sourceRef.witnessId && cur.page === para.sourceRef.page) {
    return;
  }
  setActiveWitnessAndPage(doc, para.sourceRef.witnessId, para.sourceRef.page);
  if (sourceViewerState.open) renderSourceViewerPane();
  if (sourceViewerState.poppedOut) syncPopoutWindowIfOpen(false);
};

// ============================================================================
// 4. DOCKED & POP-OUT PRIMARY SOURCE VIEWER
// ============================================================================

window.toggleSourceViewerPane = function(forceState) {
  if (sourceViewerState.poppedOut && forceState !== false) {
    syncPopoutWindowIfOpen(true);
    return;
  }
  const next = typeof forceState === "boolean" ? forceState : !sourceViewerState.open;
  sourceViewerState.open = next;
  const pane = document.getElementById("sourceViewerPane");
  const resizer = document.getElementById("sourceViewerResizer");
  if (pane) pane.classList.toggle("collapsed", !next);
  if (resizer) resizer.classList.toggle("hidden", !next);
  applySourceDockPlacement();
  syncSourceTopbarButton();
  if (next) {
    if (isFolderStorageMode() && !folderNeedsReconnect()) syncCurrentDocSourcesWithFinderQuietly();
    refreshMissingWitnessStatus(getActiveDoc());
    renderSourceViewerPane();
  }
  if (typeof renderSidebar === "function") renderSidebar();
  if (typeof renderPrimaryStage === "function") renderPrimaryStage();
};

function applySourceDockPlacement() {
  const split = document.querySelector(".main-split");
  const pane = document.getElementById("sourceViewerPane");
  const resizer = document.getElementById("sourceViewerResizer");
  const stageBody = document.getElementById("stageBody");
  if (!split || !pane || !resizer || !stageBody) return;

  pane.style.width = `${sourceViewerState.paneWidth}px`;
  if (sourceViewerState.dockSide === "left") {
    split.insertBefore(pane, stageBody);
    split.insertBefore(resizer, stageBody);
  } else {
    // Dock immediately to the right of stageBody (before notesRailResizer)
    const notesResizer = document.getElementById("notesRailResizer");
    if (notesResizer && notesResizer.parentNode === split) {
      split.insertBefore(resizer, notesResizer);
      split.insertBefore(pane, notesResizer);
    } else {
      split.appendChild(resizer);
      split.appendChild(pane);
    }
  }
}

window.toggleSourceDockSide = function() {
  sourceViewerState.dockSide = sourceViewerState.dockSide === "left" ? "right" : "left";
  applySourceDockPlacement();
  renderSourceViewerPane();
  if (typeof saveUiPreferences === "function") saveUiPreferences();
};

const SV_BLANK_IMG = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

function currentSourceMaxPx() {
  return (sourceViewerState.fitMode === "manual" && sourceViewerState.zoom > 1.55) ? 3400 : 2400;
}

// Browser edition: pages are rendered asynchronously. Returns a cached blob URL when
// available, otherwise a blank placeholder that hydrateSourceViewerImages() fills in.
function buildWitnessPageUrl(witness, pageNum) {
  const store = window.CJWAttachStore;
  const cached = store ? store.peekPageUrl(witness, pageNum, currentSourceMaxPx()) : "";
  return cached || SV_BLANK_IMG;
}

async function hydrateSourceViewerImages(stageEl, witness) {
  if (!stageEl || !witness) return;
  const imgs = Array.from(stageEl.querySelectorAll(".sv-page-img"));
  const maxPx = currentSourceMaxPx();
  for (const img of imgs) {
    const p = parseInt(img.getAttribute("data-page"), 10) || 1;
    if (img.getAttribute("data-maxpx") === String(maxPx) && img.src && !img.src.startsWith("data:")) continue;
    try {
      const res = await nativeBridge.invoke("sourceRenderPage", {
        relPath: witness.relPath,
        kind: witness.kind,
        page: p,
        files: witness.files || [],
        maxPx
      });
      if (!img.isConnected) return;
      if (res && res.needsPermission) {
        if (markFolderNeedsPermission()) renderSourceViewerPane();
        return;
      }
      if (res && res.missing) {
        sourceViewerState.missingWitnessIds.add(witness.id);
        renderSourceViewerPane();
        if (typeof renderSidebar === "function") renderSidebar();
        return;
      }
      if (res && res.url) {
        img.src = res.url;
        img.setAttribute("data-maxpx", String(maxPx));
        img.classList.remove("is-loading");
      }
    } catch (err) {
      if (!img.isConnected) return;
      img.classList.remove("is-loading");
      img.alt = "Could not display this page: " + ((err && err.message) || err);
      img.classList.add("is-broken");
      const note = document.createElement("div");
      note.className = "sv-render-err";
      note.textContent = "Could not display this page: " + ((err && err.message) || err);
      if (img.parentNode) img.parentNode.insertBefore(note, img.nextSibling);
    }
  }
}

function isFolderStorageMode() {
  const info = sourceViewerState.libraryInfo || {};
  return info.storageMode === "folder" || info.storageMode === "vault";
}

function folderNeedsReconnect() {
  const info = sourceViewerState.libraryInfo || {};
  return (info.storageMode === "folder" || info.storageMode === "vault") && info.permission && info.permission !== "granted";
}

function markFolderNeedsPermission() {
  const info = sourceViewerState.libraryInfo || {};
  if (info.storageMode !== "folder" && info.storageMode !== "vault") {
    // Storage info not loaded yet / stale: assume folder mode needing permission
    sourceViewerState.libraryInfo = Object.assign({}, info, { storageMode: "folder", permission: "prompt" });
    if (typeof renderSidebar === "function") renderSidebar();
    return true;
  }
  if (info.permission !== "prompt") {
    sourceViewerState.libraryInfo = Object.assign({}, info, { permission: "prompt" });
    if (typeof renderSidebar === "function") renderSidebar();
    return true;
  }
  return false;
}

// Shown in the sidebar, viewer and Manage dialog when Chrome needs the folder permission again
window.buildAttachmentFolderNoticeHtml = function(compact) {
  if (!folderNeedsReconnect()) return "";
  const name = escapeHtml((sourceViewerState.libraryInfo || {}).folderName || "attachments folder");
  return `
    <div class="sv-folder-notice ${compact ? "is-compact" : ""}">
      <span class="sv-folder-notice-text">Attachments folder <strong>“${name}”</strong> needs permission${compact ? "" : " again for this session"}.</span>
      <button type="button" class="btn btn-sm active" onclick="reconnectAttachmentsFolder()">Reconnect Folder</button>
    </div>`;
};

async function afterStorageLocationChanged(info) {
  if (info && typeof info === "object") sourceViewerState.libraryInfo = info;
  sourceViewerState.missingWitnessIds.clear();
  const doc = getActiveDoc();
  if (doc && isFolderStorageMode()) await syncDocSourcesFromFinder(doc.id, true);
  await refreshMissingWitnessStatus(doc);
  if (typeof renderSidebar === "function") renderSidebar();
  if (sourceViewerState.open) renderSourceViewerPane();
  if (document.getElementById("manageSourcesModal")?.classList.contains("open")) renderManageSourcesModalBody();
  if (document.getElementById("settingsModal")?.classList.contains("open") && typeof renderSettingsModalBody === "function") renderSettingsModalBody();
}

window.reconnectAttachmentsFolder = async function() {
  try {
    const info = await nativeBridge.invoke("sourceReconnectFolder");
    if (info && info.permission !== "granted") {
      alert("Permission wasn't granted, so attachments in the folder can't be shown. You can try again, or switch back to browser storage in Settings → Attachments.");
    }
    await afterStorageLocationChanged(info);
  } catch (err) {
    alert("Could not reconnect the folder: " + ((err && err.message) || err));
  }
};

async function refreshMissingWitnessStatus(doc) {
  if (!doc || !nativeBridge.isAvailable) return;
  const witnesses = getDocWitnesses(doc);
  if (!witnesses.length) return;
  try {
    const res = await nativeBridge.invoke("sourceCheckWitnesses", { witnesses });
    if (res && res.needsPermission) {
      if (markFolderNeedsPermission() && sourceViewerState.open && doc.id === activeDocId) renderSourceViewerPane();
      return;
    }
    const missing = new Set((res && res.missingIds) || []);
    let changed = false;
    witnesses.forEach(w => {
      const was = sourceViewerState.missingWitnessIds.has(w.id);
      const now = missing.has(w.id);
      if (was !== now) {
        changed = true;
        if (now) sourceViewerState.missingWitnessIds.add(w.id);
        else sourceViewerState.missingWitnessIds.delete(w.id);
      }
    });
    if (changed) {
      if (sourceViewerState.open && doc.id === activeDocId) renderSourceViewerPane();
      if (typeof renderSidebar === "function") renderSidebar();
      if (document.getElementById("manageSourcesModal")?.classList.contains("open")) renderManageSourcesModalBody();
    }
  } catch (_) {}
}

window.relinkMissingWitnessFile = async function(docId, witId) {
  const doc = (docId ? state.corpus.find(d => d.id === docId) : null) || getActiveDoc();
  const wit = doc && getDocWitnesses(doc).find(w => w.id === witId);
  if (!doc || !wit) return;
  try {
    const res = await nativeBridge.invoke("sourceRelinkWitness", { witness: wit });
    if (!res || !res.relinked) return;
    if (Number.isFinite(res.pageCount) && res.pageCount > 0) wit.pageCount = res.pageCount;
    if (Array.isArray(res.files) && wit.kind === "images") wit.files = res.files;
    sourceViewerState.missingWitnessIds.delete(wit.id);
    saveState(doc.id);
    if (typeof renderSidebar === "function") renderSidebar();
    if (sourceViewerState.open && doc.id === activeDocId) renderSourceViewerPane();
    if (document.getElementById("manageSourcesModal")?.classList.contains("open")) renderManageSourcesModalBody();
    if (res.message) alert(res.message);
  } catch (err) {
    alert("Could not link file: " + ((err && err.message) || err));
  }
};

window.importAttachmentsBackupZip = async function() {
  try {
    const res = await nativeBridge.invoke("sourceImportZip");
    if (!res || !res.imported) return;
    sourceViewerState.missingWitnessIds.clear();
    const doc = getActiveDoc();
    await refreshMissingWitnessStatus(doc);
    if (typeof renderSidebar === "function") renderSidebar();
    if (sourceViewerState.open) renderSourceViewerPane();
    if (document.getElementById("settingsModal")?.classList.contains("open") && typeof renderSettingsModalBody === "function") renderSettingsModalBody();
    alert(`Restored ${res.imported} file(s) into this browser's attachment storage.`);
  } catch (err) {
    alert("Could not restore attachments: " + ((err && err.message) || err));
  }
};

window.renderSourceViewerPane = function() {
  syncSourceTopbarButton();
  const pane = document.getElementById("sourceViewerPane");
  if (!pane || !sourceViewerState.open) return;

  const doc = getActiveDoc();
  const headEl = document.getElementById("sourceViewerHead");
  const stageEl = document.getElementById("sourceViewerStage");
  const footEl = document.getElementById("sourceViewerFoot");
  if (!doc || !headEl || !stageEl || !footEl) return;

  const witnesses = getDocWitnesses(doc);
  if (!witnesses.length) {
    headEl.innerHTML = `
      <div class="sv-bar-row">
        <span class="sv-pane-title">Attachments</span>
        <div class="sv-bar-right">
          <button type="button" class="cw-btn" onclick="toggleSourceDockSide()" title="Move viewer to ${sourceViewerState.dockSide === 'left' ? 'right' : 'left'} side">${sourceViewerState.dockSide === "left" ? "◨ Right" : "◧ Left"}</button>
          <button type="button" class="cw-btn" onclick="toggleSourceViewerPane(false)" title="Close Attachments Viewer (⌘4)">✕</button>
        </div>
      </div>
    `;
    stageEl.innerHTML = `
      <div class="sv-empty-card">
        <div class="sv-empty-seal">Attachments</div>
        <div class="sv-empty-title">Attach PDFs or Images</div>
        <div class="sv-empty-sub">
          Attach PDFs, scans, or images to <strong>${escapeHtml(doc.title)}</strong>. ${isFolderStorageMode()
            ? `Files are saved as ordinary files in your attachments folder <strong>“${escapeHtml((sourceViewerState.libraryInfo || {}).folderName || "")}”</strong>, under this text's folder.`
            : `Files stay privately in this browser on your computer (never uploaded) and are kept out of your workspace backup — use <em>Back Up All Attachments (.zip)</em> to save copies, or keep them in a folder (Settings → Attachments).`}
        </div>
        <div class="sv-empty-actions">
          <button type="button" class="btn active" onclick="attachFilesToDoc('${escapeHtml(doc.id).replace(/'/g, "\\'")}')" ${!isScribe ? "disabled" : ""}>+Attachment</button>
        </div>
        <div class="sv-empty-finder-row">
          <span>or drop PDF / image files here</span>
          <span>·</span>
          ${isFolderStorageMode()
            ? `<button type="button" class="ai-link-btn" onclick="syncDocSourcesFromFinder('${escapeHtml(doc.id).replace(/'/g, "\\'")}', false)">↻ Scan Folder</button>`
            : `<button type="button" class="ai-link-btn" onclick="importAttachmentsBackupZip()">Restore Attachments .zip…</button>`}
        </div>
        ${buildAttachmentFolderNoticeHtml(false)}
      </div>
    `;
    footEl.innerHTML = "";
    footEl.style.display = "none";
    return;
  }

  footEl.style.display = "flex";
  const { witness, page } = getActiveWitnessAndPage(doc);
  const total = Math.max(1, witness.pageCount || 1);
  const isRtl = (witness.readingDirection || "rtl") === "rtl";
  const folioTag = formatWitnessPageLabel(witness, page);

  const witOptionsHtml = witnesses.map(w =>
    `<option value="${escapeHtml(w.id)}" ${w.id === witness.id ? "selected" : ""}>${escapeHtml(w.title)} (${w.kind === "images" ? `${w.pageCount} img` : `${w.pageCount}p`})</option>`
  ).join("");

  const zoomLabel = sourceViewerState.fitMode === "page"
    ? "Fit"
    : (sourceViewerState.fitMode === "width" ? "Width" : `${Math.round(sourceViewerState.zoom * 100)}%`);

  headEl.innerHTML = `
    <div class="sv-bar-row">
      <select class="sv-wit-select" onchange="onSelectSourceWitness(this.value)" title="Switch attachment">
        ${witOptionsHtml}
      </select>
      <button type="button" class="cw-btn" onclick="openManageSourcesModal()" title="Attach, rename, or configure attachments (⌥⌘O)">⚙ Manage</button>
      <button type="button" class="cw-btn" onclick="revealActiveSourceInFinder()" title="${window.__CJW_DESKTOP__ ? "Show this attachment's file in Explorer" : "Download this attachment's file"}">${window.__CJW_DESKTOP__ ? "📂" : "⬇"}</button>
      <div class="sv-bar-right">
        <button type="button" class="cw-btn" onclick="toggleSourceDockSide()" title="Dock viewer on ${sourceViewerState.dockSide === 'left' ? 'right' : 'left'}">${sourceViewerState.dockSide === "left" ? "◨" : "◧"}</button>
        <button type="button" class="cw-btn" onclick="toggleSourceViewerPane(false)" title="Close Attachments Viewer (⌘4)">✕</button>
      </div>
    </div>
    <div class="sv-bar-row is-sub">
      <div class="sv-nav-cluster">
        <button type="button" class="cw-btn" onclick="stepSourceViewerVisual(-1)" title="${isRtl ? 'Next page (右開き left turn)' : 'Previous page'}">◀</button>
        <span class="sv-folio-badge" title="Formatted folio / page label">${escapeHtml(folioTag)}</span>
        <input type="number" class="sv-page-inp" min="1" max="${total}" value="${page}" onchange="jumpSourceViewerPage(this.value)" title="Page / image index (1–${total})">
        <span class="sv-page-total">/ ${total}</span>
        <button type="button" class="cw-btn" onclick="stepSourceViewerVisual(1)" title="${isRtl ? 'Previous page (右開き right turn)' : 'Next page'}">▶</button>
      </div>
      <div class="sv-zoom-cluster">
        <button type="button" class="cw-btn" onclick="toggleActiveWitnessDirection()" title="Toggle Japanese 右開き (right-to-left) vs Western 左開き (left-to-right)">${isRtl ? "右開き" : "左開き"}</button>
        <button type="button" class="cw-btn ${sourceViewerState.spread ? "active" : ""}" onclick="toggleSourceSpreadMode()" title="Two-page facing spread (見開き)">見開き</button>
        <button type="button" class="cw-btn" onclick="adjustSourceZoom(-0.2)" title="Zoom out">−</button>
        <button type="button" class="cw-btn" id="svZoomBtn" onclick="cycleSourceFitMode()" title="Cycle Fit Page / Fit Width / 100%">${zoomLabel}</button>
        <button type="button" class="cw-btn" onclick="adjustSourceZoom(0.2)" title="Zoom in">+</button>
        <button type="button" class="cw-btn" onclick="rotateSourcePage90()" title="Rotate 90°">⟳</button>
        <button type="button" class="cw-btn ${sourceViewerState.inspectMode ? "active" : ""}" onclick="toggleSourceKuzushijiInspectMode()" title="Drag a box around 1 character or a short strip — read it with Custom v3 or NDL Lite (runs in your browser)">🔍 Inspect</button>
      </div>
    </div>
    ${sourceViewerState.inspectMode ? `<div class="sv-inspect-banner"><div class="sv-inspect-banner-row"><span>Drag a box around <strong>1 character or a short strip</strong> (Esc to exit)</span>${buildInspectEngineSegmentedHtml(sourceViewerState.inspectEngine, false)}</div></div>` : ""}
  `;

  let imgStyle = "";
  if (sourceViewerState.fitMode === "page") {
    const maxW = sourceViewerState.spread ? "calc(50% - 6px)" : "100%";
    imgStyle = `max-height:100%;max-width:${maxW};width:auto;height:auto;`;
  } else if (sourceViewerState.fitMode === "width") {
    const wPct = sourceViewerState.spread ? "calc(50% - 6px)" : "100%";
    imgStyle = `width:${wPct};height:auto;`;
  } else {
    const pxH = Math.round((sourceViewerState.baseHeight || 760) * sourceViewerState.zoom);
    imgStyle = `height:${pxH}px;width:auto;max-width:none;max-height:none;`;
  }
  const rotCss = sourceViewerState.rotation ? `transform:rotate(${sourceViewerState.rotation}deg);` : "";

  if (folderNeedsReconnect()) {
    stageEl.classList.remove("is-fit-page", "is-inspect-mode");
    stageEl.innerHTML = `
      <div class="sv-empty-card">
        <div class="sv-empty-seal">Folder</div>
        <div class="sv-empty-title">Reconnect your attachments folder</div>
        <div class="sv-empty-sub">For your privacy, the browser asks again before this page can open files in <strong>“${escapeHtml((sourceViewerState.libraryInfo || {}).folderName || "")}”</strong>. Choose <em>Allow on every visit</em> if your browser offers it.</div>
        <div class="sv-empty-actions">
          <button type="button" class="btn active" onclick="reconnectAttachmentsFolder()">Reconnect Folder</button>
        </div>
      </div>`;
    footEl.innerHTML = "";
    footEl.style.display = "none";
    return;
  }

  if (sourceViewerState.missingWitnessIds.has(witness.id)) {
    const jsDocId = escapeHtml(doc.id).replace(/'/g, "\\'");
    const jsWitId = escapeHtml(witness.id).replace(/'/g, "\\'");
    stageEl.classList.remove("is-fit-page", "is-inspect-mode");
    stageEl.innerHTML = `
      <div class="sv-empty-card">
        <div class="sv-empty-seal">File needed</div>
        <div class="sv-empty-title">${escapeHtml(witness.title)} isn't ${isFolderStorageMode() ? "in your attachments folder" : "stored in this browser"} yet</div>
        <div class="sv-empty-sub">
          This attachment's details came from a backup (for example from the Mac app), but the ${witness.kind === "images" ? "image files are" : "PDF file is"} not in ${isFolderStorageMode() ? `the folder “${escapeHtml((sourceViewerState.libraryInfo || {}).folderName || "")}”` : "this browser's storage"}.
          Locate the original ${witness.kind === "images" ? `image files (${witness.pageCount})` : "PDF"} — expected at <code>${escapeHtml(witness.relPath)}</code> inside the Mac app's <em>Library Sources</em> folder — or restore an attachments .zip.
        </div>
        <div class="sv-empty-actions">
          <button type="button" class="btn active" onclick="relinkMissingWitnessFile('${jsDocId}', '${jsWitId}')" ${!isScribe ? "disabled" : ""}>Locate ${witness.kind === "images" ? "Image Files" : "PDF"}…</button>
          <button type="button" class="btn" onclick="importAttachmentsBackupZip()">Restore .zip…</button>
        </div>
      </div>`;
    footEl.innerHTML = "";
    footEl.style.display = "none";
    return;
  }

  const firstImgHtml = `<img class="sv-page-img is-loading" data-page="${page}" src="${buildWitnessPageUrl(witness, page)}" alt="${escapeHtml(witness.title)} page ${page}" style="${imgStyle}${rotCss}" draggable="false">`;
  let spreadHtml = firstImgHtml;
  if (sourceViewerState.spread && page + 1 <= total) {
    const secondImgHtml = `<img class="sv-page-img is-loading" data-page="${page + 1}" src="${buildWitnessPageUrl(witness, page + 1)}" alt="${escapeHtml(witness.title)} page ${page + 1}" style="${imgStyle}${rotCss}" draggable="false">`;
    spreadHtml = isRtl ? `${secondImgHtml}${firstImgHtml}` : `${firstImgHtml}${secondImgHtml}`;
  }

  stageEl.classList.toggle("is-fit-page", sourceViewerState.fitMode === "page" && !sourceViewerState.rotation);
  stageEl.classList.toggle("is-inspect-mode", Boolean(sourceViewerState.inspectMode));
  stageEl.innerHTML = `<div class="sv-spread-wrap">${spreadHtml}</div>`;
  hydrateSourceViewerImages(stageEl, witness);

  footEl.innerHTML = `
  `;
  footEl.style.display = footEl.children.length ? "" : "none";
};

window.onSelectSourceWitness = function(witId) {
  const doc = getActiveDoc();
  if (!doc) return;
  setActiveWitnessAndPage(doc, witId, 1);
  sourceViewerState.rotation = 0;
  renderSourceViewerPane();
  syncPopoutWindowIfOpen(false);
  if (typeof saveUiPreferences === "function") saveUiPreferences();
};

window.jumpSourceViewerPage = function(val) {
  const doc = getActiveDoc();
  if (!doc) return;
  const { witness } = getActiveWitnessAndPage(doc);
  if (!witness) return;
  setActiveWitnessAndPage(doc, witness.id, parseInt(val, 10) || 1);
  renderSourceViewerPane();
  syncPopoutWindowIfOpen(false);
  if (typeof saveUiPreferences === "function") saveUiPreferences();
};

window.stepSourceViewerLogical = function(delta) {
  const doc = getActiveDoc();
  if (!doc) return;
  const { witness, page } = getActiveWitnessAndPage(doc);
  if (!witness) return;
  const step = sourceViewerState.spread ? delta * 2 : delta;
  setActiveWitnessAndPage(doc, witness.id, page + step);
  renderSourceViewerPane();
  syncPopoutWindowIfOpen(false);
  if (typeof saveUiPreferences === "function") saveUiPreferences();
};

window.stepSourceViewerVisual = function(visualDir) {
  const doc = getActiveDoc();
  if (!doc) return;
  const { witness } = getActiveWitnessAndPage(doc);
  if (!witness) return;
  const isRtl = (witness.readingDirection || "rtl") === "rtl";
  stepSourceViewerLogical(isRtl ? -visualDir : visualDir);
};

window.toggleActiveWitnessDirection = function() {
  const doc = getActiveDoc();
  if (!doc) return;
  const { witness } = getActiveWitnessAndPage(doc);
  if (!witness) return;
  witness.readingDirection = (witness.readingDirection || "rtl") === "rtl" ? "ltr" : "rtl";
  saveState(doc.id);
  renderSourceViewerPane();
  syncPopoutWindowIfOpen(false);
};

window.toggleSourceSpreadMode = function() {
  sourceViewerState.spread = !sourceViewerState.spread;
  renderSourceViewerPane();
  syncPopoutWindowIfOpen(false);
  if (typeof saveUiPreferences === "function") saveUiPreferences();
};

window.cycleSourceFitMode = function() {
  if (sourceViewerState.fitMode === "page") {
    sourceViewerState.fitMode = "width";
  } else if (sourceViewerState.fitMode === "width") {
    sourceViewerState.fitMode = "manual";
    sourceViewerState.zoom = 1.0;
  } else {
    sourceViewerState.fitMode = "page";
  }
  renderSourceViewerPane();
  if (typeof saveUiPreferences === "function") saveUiPreferences();
};

let sourceZoomUpgradeTimer = null;

function applySourceZoomLive(nextZoom, anchorClientX, anchorClientY) {
  const stage = document.getElementById("sourceViewerStage");
  const imgs = stage ? Array.from(stage.querySelectorAll(".sv-page-img")) : [];
  const clamped = Math.max(0.25, Math.min(5.0, Math.round(nextZoom * 1000) / 1000));
  if (!stage || !imgs.length) {
    sourceViewerState.fitMode = "manual";
    sourceViewerState.zoom = clamped;
    renderSourceViewerPane();
    return;
  }
  if (sourceViewerState.fitMode !== "manual") {
    const firstH = imgs[0].getBoundingClientRect().height;
    sourceViewerState.baseHeight = (firstH && firstH > 80) ? firstH : Math.max(480, stage.clientHeight - 28);
  }
  const rect = stage.getBoundingClientRect();
  const relX = (typeof anchorClientX === "number" ? anchorClientX : (rect.left + rect.width / 2)) - rect.left;
  const relY = (typeof anchorClientY === "number" ? anchorClientY : (rect.top + rect.height / 2)) - rect.top;
  const prevSW = Math.max(1, stage.scrollWidth);
  const prevSH = Math.max(1, stage.scrollHeight);
  const anchorX = stage.scrollLeft + relX;
  const anchorY = stage.scrollTop + relY;

  sourceViewerState.fitMode = "manual";
  sourceViewerState.zoom = clamped;
  stage.classList.remove("is-fit-page");

  const pxH = Math.max(120, Math.round((sourceViewerState.baseHeight || 760) * clamped));
  imgs.forEach(img => {
    img.style.maxHeight = "none";
    img.style.maxWidth = "none";
    img.style.width = "auto";
    img.style.height = `${pxH}px`;
  });

  const zoomBtn = document.getElementById("svZoomBtn");
  if (zoomBtn) zoomBtn.textContent = `${Math.round(clamped * 100)}%`;

  const nextSW = Math.max(1, stage.scrollWidth);
  const nextSH = Math.max(1, stage.scrollHeight);
  stage.scrollLeft = Math.max(0, anchorX * (nextSW / prevSW) - relX);
  stage.scrollTop = Math.max(0, anchorY * (nextSH / prevSH) - relY);

  const doc = typeof getActiveDoc === "function" ? getActiveDoc() : null;
  const pair = doc ? getActiveWitnessAndPage(doc) : { witness: null, page: 1 };
  if (pair.witness && pair.witness.kind === "pdf") {
    clearTimeout(sourceZoomUpgradeTimer);
    sourceZoomUpgradeTimer = setTimeout(() => {
      const st = document.getElementById("sourceViewerStage");
      if (st) hydrateSourceViewerImages(st, pair.witness);
    }, 260);
  }
}

window.adjustSourceZoom = function(delta) {
  const base = sourceViewerState.fitMode === "manual" ? sourceViewerState.zoom : 1.0;
  applySourceZoomLive(base + delta);
};

window.rotateSourcePage90 = function() {
  sourceViewerState.rotation = (sourceViewerState.rotation + 90) % 360;
  renderSourceViewerPane();
};

window.setSourceAutoSync = function(enabled) {
  sourceViewerState.autoSync = Boolean(enabled);
  if (typeof saveUiPreferences === "function") saveUiPreferences();
};

// Drag-to-pan, pinch-to-zoom, and resizer for #sourceViewerPane
function initSourceViewerResizer() {
  const resizer = document.getElementById("sourceViewerResizer");
  const pane = document.getElementById("sourceViewerPane");
  if (!resizer || !pane) return;

  resizer.addEventListener("dblclick", () => {
    sourceViewerState.paneWidth = 460;
    pane.style.width = "460px";
    if (typeof saveUiPreferences === "function") saveUiPreferences();
  });

  resizer.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = pane.getBoundingClientRect().width;
    resizer.classList.add("dragging");
    document.body.style.cursor = "col-resize";

    const onMove = (me) => {
      const dx = me.clientX - startX;
      const nextW = sourceViewerState.dockSide === "left" ? (startW + dx) : (startW - dx);
      const clamped = Math.max(290, Math.min(Math.floor(window.innerWidth * 0.68), Math.round(nextW)));
      sourceViewerState.paneWidth = clamped;
      pane.style.width = `${clamped}px`;
    };
    const onUp = () => {
      resizer.classList.remove("dragging");
      document.body.style.cursor = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (typeof saveUiPreferences === "function") saveUiPreferences();
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
}

function ensureMetomOverlayElements() {
  let mq = document.getElementById("svKuzushijiMarquee");
  if (!mq) {
    mq = document.createElement("div");
    mq.id = "svKuzushijiMarquee";
    mq.className = "sv-kuzushiji-marquee";
    document.body.appendChild(mq);
  }
  let pop = document.getElementById("svMetomPopover");
  if (!pop) {
    pop = document.createElement("div");
    pop.id = "svMetomPopover";
    pop.className = "sv-metom-popover";
    document.body.appendChild(pop);
  }
  return { mq, pop };
}

window.toggleSourceKuzushijiInspectMode = function(forceVal) {
  sourceViewerState.inspectMode = typeof forceVal === "boolean" ? forceVal : !sourceViewerState.inspectMode;
  if (!sourceViewerState.inspectMode) {
    closeMetomPopover();
  }
  renderSourceViewerPane();
};

window.closeMetomPopover = function() {
  const pop = document.getElementById("svMetomPopover");
  if (pop) pop.classList.remove("open");
};

function initSourceViewerStageInteractions() {
  const stage = document.getElementById("sourceViewerStage");
  if (!stage) return;

  let dragging = false;
  let inspectTargetImg = null;
  let sx = 0, sy = 0, sl = 0, st = 0;

  stage.addEventListener("mousedown", (ev) => {
    if (ev.button !== 0 || ev.target.closest("button, input, select")) return;
    if (sourceViewerState.inspectMode) {
      const img = ev.target.closest(".sv-page-img");
      if (!img) return;
      ev.preventDefault();
      dragging = true;
      inspectTargetImg = img;
      sx = ev.clientX;
      sy = ev.clientY;
      const { mq } = ensureMetomOverlayElements();
      mq.style.display = "block";
      mq.style.left = `${sx}px`;
      mq.style.top = `${sy}px`;
      mq.style.width = "0px";
      mq.style.height = "0px";
      return;
    }
    dragging = true;
    inspectTargetImg = null;
    stage.classList.add("is-panning");
    sx = ev.clientX;
    sy = ev.clientY;
    sl = stage.scrollLeft;
    st = stage.scrollTop;
  });

  window.addEventListener("mousemove", (ev) => {
    if (!dragging) return;
    if (sourceViewerState.inspectMode && inspectTargetImg) {
      const { mq } = ensureMetomOverlayElements();
      const x1 = Math.min(sx, ev.clientX);
      const y1 = Math.min(sy, ev.clientY);
      const x2 = Math.max(sx, ev.clientX);
      const y2 = Math.max(sy, ev.clientY);
      mq.style.left = `${x1}px`;
      mq.style.top = `${y1}px`;
      mq.style.width = `${x2 - x1}px`;
      mq.style.height = `${y2 - y1}px`;
      return;
    }
    stage.scrollLeft = sl - (ev.clientX - sx);
    stage.scrollTop = st - (ev.clientY - sy);
  });

  window.addEventListener("mouseup", (ev) => {
    if (!dragging) return;
    dragging = false;
    stage.classList.remove("is-panning");
    if (sourceViewerState.inspectMode && inspectTargetImg) {
      const { mq } = ensureMetomOverlayElements();
      mq.style.display = "none";
      const imgEl = inspectTargetImg;
      inspectTargetImg = null;
      const rect = imgEl.getBoundingClientRect();
      const x1 = Math.max(rect.left, Math.min(sx, ev.clientX));
      const y1 = Math.max(rect.top, Math.min(sy, ev.clientY));
      const x2 = Math.min(rect.right, Math.max(sx, ev.clientX));
      const y2 = Math.min(rect.bottom, Math.max(sy, ev.clientY));
      const w = x2 - x1;
      const h = y2 - y1;
      if (w < 8 || h < 8 || rect.width < 10 || rect.height < 10) return;
      const doc = getActiveDoc();
      const { witness, page } = getActiveWitnessAndPage(doc);
      if (!witness) return;
      const targetPage = parseInt(imgEl.getAttribute("data-page"), 10) || page;
      runMetomCharacterInspect({
        relPath: witness.relPath,
        kind: witness.kind,
        page: targetPage,
        files: witness.files || [],
        rotation: sourceViewerState.rotation || 0,
        engine: sourceViewerState.inspectEngine || "v3",
        crop: {
          x: (x1 - rect.left) / rect.width,
          y: (y1 - rect.top) / rect.height,
          w: w / rect.width,
          h: h / rect.height
        }
      }, { anchorX: x2, anchorY: y1 });
    }
  });

  stage.addEventListener("wheel", (ev) => {
    if (!stage.querySelector(".sv-page-img")) return;
    const isPinch = Boolean(ev.ctrlKey || ev.metaKey);
    const isVerticalScroll = !ev.shiftKey && Math.abs(ev.deltaY) >= Math.abs(ev.deltaX) && Math.abs(ev.deltaY) > 0;
    if (isPinch || isVerticalScroll) {
      ev.preventDefault();
      const cur = sourceViewerState.fitMode === "manual" ? sourceViewerState.zoom : 1.0;
      const factor = Math.exp(-ev.deltaY * (isPinch ? 0.01 : 0.0022));
      applySourceZoomLive(cur * factor, ev.clientX, ev.clientY);
    }
  }, { passive: false });

  let gestureBaseZoom = 1.0;
  stage.addEventListener("gesturestart", (ev) => {
    if (!stage.querySelector(".sv-page-img")) return;
    ev.preventDefault();
    gestureBaseZoom = sourceViewerState.fitMode === "manual" ? sourceViewerState.zoom : 1.0;
  }, { passive: false });
  stage.addEventListener("gesturechange", (ev) => {
    if (!stage.querySelector(".sv-page-img")) return;
    ev.preventDefault();
    applySourceZoomLive(gestureBaseZoom * (ev.scale || 1), ev.clientX, ev.clientY);
  }, { passive: false });
  stage.addEventListener("gestureend", (ev) => {
    ev.preventDefault();
  }, { passive: false });
}

function getInspectEngineLabel(eng) {
  if (eng === "v3") return "Fine-Tuned v3";
  if (eng === "ndl_base") return "NDL Lite (Original)";
  return "Fine-Tuned v3";
}

function buildInspectEngineSegmentedHtml(activeEng, rerunPopover) {
  const rerunFlag = rerunPopover ? "true" : "false";
  const eng = activeEng || sourceViewerState.inspectEngine || "v3";
  return `
    <span class="sv-engine-seg" title="Choose crop recognition model">
      <button type="button" class="${eng === "v3" ? "active" : ""}" onclick="setSourceInspectEngine('v3', ${rerunFlag})">Custom v3</button>
      <button type="button" class="${eng === "ndl_base" ? "active" : ""}" onclick="setSourceInspectEngine('ndl_base', ${rerunFlag})">NDL Lite</button>
    </span>
  `;
}

window.setSourceInspectEngine = function(engine, rerunPopover) {
  if (engine !== "v3" && engine !== "ndl_base") return;
  sourceViewerState.inspectEngine = engine;
  if (typeof saveUiPreferences === "function") saveUiPreferences();
  if (sourceViewerState.open) renderSourceViewerPane();
  syncPopoutWindowIfOpen(false);
  if (document.getElementById("settingsModal")?.classList.contains("open") && typeof renderSettingsModalBody === "function") {
    renderSettingsModalBody();
  }
  if (rerunPopover && sourceViewerState.lastMetomRequest) {
    const nextReq = Object.assign({}, sourceViewerState.lastMetomRequest.reqPayload, { engine });
    runMetomCharacterInspect(nextReq, sourceViewerState.lastMetomRequest.anchorPos);
  }
};

window.launchKotenCropOCRApp = async function() {
  if (!nativeBridge.isAvailable) return;
  try {
    await nativeBridge.invoke("kotenAppLaunch");
  } catch (err) {
    alert("Could not open KotenCropOCR.app: " + ((err && err.message) || err));
  }
};

async function runMetomCharacterInspect(reqPayload, anchorPos) {
  if (!nativeBridge.isAvailable) return;
  const engine = (reqPayload && reqPayload.engine) || sourceViewerState.inspectEngine || "v3";
  const payload = Object.assign({}, reqPayload, { engine });
  sourceViewerState.lastMetomRequest = { reqPayload: payload, anchorPos };
  const { pop } = ensureMetomOverlayElements();
  positionMetomPopover(pop, anchorPos);
  pop.innerHTML = `<div class="sv-metom-loading">🔍 Analyzing crop with <strong>${escapeHtml(getInspectEngineLabel(engine))}</strong>…</div>`;
  pop.classList.add("open");

  try {
    const res = await nativeBridge.invoke("metomInspectCrop", payload);
    if (res && res.needsModel) {
      if (res.status) sourceViewerState.metomStatus = res.status;
      renderModelLoadPromptInPopover(pop, engine);
      return;
    }
    sourceViewerState.lastInspectResult = res;
    renderMetomCandidatesInPopover(pop, res);
  } catch (err) {
    pop.innerHTML = `
      <div class="sv-metom-head">
        <strong>Script Inspector</strong>
        <button type="button" class="cw-btn" onclick="closeMetomPopover()">✕</button>
      </div>
      <div class="sv-pop-engine-bar">${buildInspectEngineSegmentedHtml(engine, true)}</div>
      <div class="sv-metom-err">${escapeHtml((err && err.message) || String(err))}</div>
    `;
  }
}

function positionMetomPopover(pop, anchorPos) {
  const pane = document.getElementById("sourceViewerPane");
  const paneRect = pane ? pane.getBoundingClientRect() : { left: 20, top: 80, right: 440, bottom: 700 };
  const popW = 342;
  let left = anchorPos ? (anchorPos.anchorX + 12) : (paneRect.right - popW - 14);
  if (left + popW > window.innerWidth - 14) {
    left = Math.max(14, (anchorPos ? anchorPos.anchorX - popW - 12 : window.innerWidth - popW - 14));
  }
  let top = anchorPos ? Math.max(54, Math.min(window.innerHeight - 440, anchorPos.anchorY - 12)) : (paneRect.top + 60);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function renderModelLoadPromptInPopover(pop, engine) {
  const isV3 = engine === "v3";
  pop.innerHTML = `
    <div class="sv-metom-head">
      <span>🔍 Load ${isV3 ? "Custom v3" : "NDL Lite"} Model</span>
      <button type="button" class="cw-btn" onclick="closeMetomPopover()">✕</button>
    </div>
    <div class="sv-pop-engine-bar">${buildInspectEngineSegmentedHtml(engine, true)}</div>
    <div class="sv-metom-install-body">
      <p>${window.__CJW_DESKTOP__ ? "The crop reader runs on your computer" : "The crop reader runs entirely in your browser"}, but the model file isn't loaded yet. Choose
      ${isV3 ? "<code>koten-parseq-custom-v3.onnx</code> (~38 MB)" : "<code>parseq-ndl-32x384-tiny-10.onnx</code> (~42 MB, from ndlkotenocr-lite)"}
      once — it is kept ${window.__CJW_DESKTOP__ ? "by the app" : "in this browser"} for next time.${window.__CJW_DESKTOP__ ? "" : " You can select both files together."}</p>
      <button type="button" class="btn active" style="width:100%;" id="svModelLoadBtn" onclick="loadCropModelFiles(true)">Choose .onnx Model File(s)…</button>
    </div>
  `;
}

window.loadCropModelFiles = async function(fromPopover) {
  const btn = document.getElementById("svModelLoadBtn");
  if (btn) { btn.disabled = true; btn.textContent = "Loading…"; }
  try {
    const st = await nativeBridge.invoke("parseqLoadModels");
    if (st && typeof st === "object" && st.parseq) {
      sourceViewerState.metomStatus = st;
    }
    if (st && Array.isArray(st.rejected) && st.rejected.length) {
      alert("Some files were not recognized as PARSeq crop models:\n\n" + st.rejected.join("\n"));
    }
    if (document.getElementById("settingsModal")?.classList.contains("open") && typeof renderSettingsModalBody === "function") {
      renderSettingsModalBody();
    }
    if (fromPopover && sourceViewerState.lastMetomRequest) {
      const { reqPayload, anchorPos } = sourceViewerState.lastMetomRequest;
      await runMetomCharacterInspect(reqPayload, anchorPos);
    }
  } catch (err) {
    alert("Could not load model: " + ((err && err.message) || err));
  } finally {
    const b2 = document.getElementById("svModelLoadBtn");
    if (b2) { b2.disabled = false; b2.textContent = "Choose .onnx Model File(s)…"; }
  }
};

window.removeCropModel = async function(modelId) {
  if (!confirm(`Remove the ${modelId === "v3" ? "Custom v3" : "NDL Lite"} model from ${window.__CJW_DESKTOP__ ? "the app" : "this browser"}? You can load it again any time.${window.__CJW_DESKTOP__ && modelId === "ndl_base" ? " The NDL Lite model that comes with the app will be used instead." : ""}`)) return;
  try {
    const st = await nativeBridge.invoke("parseqRemoveModel", { id: modelId });
    if (st && st.parseq) sourceViewerState.metomStatus = st;
    if (typeof renderSettingsModalBody === "function") renderSettingsModalBody();
  } catch (err) {
    alert("Could not remove model: " + ((err && err.message) || err));
  }
};

window.clearSavedTrainingPairs = async function() {
  const n = Number(((sourceViewerState.metomStatus || {}).parseq || {}).savedCorrectionCount) || 0;
  if (!n) return;
  if (!confirm(`Delete all ${n} saved training pair(s) from this browser?\n\nExport them first (Export Pairs .zip) if you have not already.`)) return;
  try {
    const st = await nativeBridge.invoke("parseqClearCorrections");
    if (st && st.parseq) sourceViewerState.metomStatus = st;
    if (typeof renderSettingsModalBody === "function") renderSettingsModalBody();
  } catch (err) {
    alert("Could not clear pairs: " + ((err && err.message) || err));
  }
};

function renderMetomInstallPromptInPopover(pop) {
  pop.innerHTML = `
    <div class="sv-metom-head">
      <span>🔍 Set Up SakanaAI/Metom</span>
      <button type="button" class="cw-btn" onclick="closeMetomPopover()">✕</button>
    </div>
    <div class="sv-pop-engine-bar">${buildInspectEngineSegmentedHtml("metom", true)}</div>
    <div class="sv-metom-install-body">
      <p>Download <strong>SakanaAI/Metom</strong> (~23 MB Vision Transformer, Apache 2.0) once to classify single Kuzushiji characters 100% offline on your Mac — or switch to <strong>Custom v3</strong> / <strong>NDL Lite</strong> above.</p>
      <button type="button" class="btn active" style="width:100%;" id="svMetomInstallBtn" onclick="installMetomModelNow(true)">⬇ Download &amp; Set Up Metom</button>
    </div>
  `;
}

window.installMetomModelNow = async function(fromPopover) {
  if (!nativeBridge.isAvailable || sourceViewerState.metomStatus.installing) return;
  sourceViewerState.metomStatus.installing = true;
  const btn = document.getElementById("svMetomInstallBtn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Downloading & setting up (~30–60s)…";
  }
  if (document.getElementById("settingsModal")?.classList.contains("open") && typeof renderSettingsModalBody === "function") {
    renderSettingsModalBody();
  }
  try {
    const st = await nativeBridge.invoke("metomInstall");
    if (st && typeof st === "object") {
      sourceViewerState.metomStatus = Object.assign({}, sourceViewerState.metomStatus, st);
    }
    if (document.getElementById("settingsModal")?.classList.contains("open") && typeof renderSettingsModalBody === "function") {
      renderSettingsModalBody();
    }
    if (fromPopover && sourceViewerState.lastMetomRequest) {
      const { reqPayload, anchorPos } = sourceViewerState.lastMetomRequest;
      await runMetomCharacterInspect(reqPayload, anchorPos);
    }
  } catch (err) {
    sourceViewerState.metomStatus.installing = false;
    if (document.getElementById("settingsModal")?.classList.contains("open") && typeof renderSettingsModalBody === "function") {
      renderSettingsModalBody();
    }
    alert("Could not complete SakanaAI/Metom setup: " + ((err && err.message) || err));
  }
};

function renderMetomCandidatesInPopover(pop, res) {
  const activeEng = (res && res.engine) || sourceViewerState.inspectEngine || "v3";
  const modelLabel = (res && res.modelLabel) || getInspectEngineLabel(activeEng);
  const pq = (res && res.parseq && typeof res.parseq === "object") ? res.parseq : null;
  const metomObj = (res && res.metom && typeof res.metom === "object") ? res.metom : null;
  const candidates = (res && Array.isArray(res.candidates)) ? res.candidates : [];
  const savedCount = Number(res && res.savedCorrectionCount) || 0;

  let resultBodyHtml = "";
  if (activeEng === "metom") {
    const rowsHtml = candidates.map((c, i) => {
      const pct = Math.round((Number(c.prob) || 0) * 1000) / 10;
      const pctStr = pct >= 0.1 ? `${pct.toFixed(1)}%` : "<0.1%";
      const jsCh = escapeHtml(c.char || "").replace(/'/g, "\\'");
      return `
        <div class="sv-metom-row ${i === 0 ? "is-top" : ""}">
          <span class="sv-metom-glyph" title="Click to fill correction box" style="cursor:pointer;" onclick="fillInspectCorrectionInput('${jsCh}')">${escapeHtml(c.char || "")}</span>
          <div class="sv-metom-meta">
            <div class="sv-metom-prob-line">
              <strong>${pctStr}</strong>
              <span>${escapeHtml(c.codepoint || "")}</span>
            </div>
            <div class="sv-metom-bar"><div style="width:${Math.max(2, Math.min(100, pct))}%;"></div></div>
          </div>
          <div class="sv-metom-actions">
            <button type="button" class="cw-btn" onclick="lookupMetomCandidateInDict('${jsCh}')" title="Look up in built-in MDict dictionaries">辞書</button>
            <button type="button" class="cw-btn active" onclick="insertOrCopyMetomCandidate('${jsCh}', this)" title="Insert at active editor cursor (or copy to clipboard)">Insert</button>
          </div>
        </div>
      `;
    }).join("");
    const metomMs = (metomObj && metomObj.elapsedMs) || (res && res.elapsedMs) ? `${(metomObj && metomObj.elapsedMs) || res.elapsedMs} ms` : "Kuzushiji Top-K";
    resultBodyHtml = `
      <div class="sv-section-label" style="padding:6px 10px 2px;"><span>${escapeHtml(modelLabel)}</span><span class="sv-section-pill">${metomMs}</span></div>
      <div class="sv-metom-list">${rowsHtml || `<div style="padding:8px;font-size:12px;color:#b5ac9d;">${escapeHtml((metomObj && metomObj.error) || "No Metom candidates returned.")}</div>`}</div>
    `;
  } else if (pq && pq.ok) {
    const pqText = String(pq.text || "");
    const jsPqText = escapeHtml(pqText).replace(/'/g, "\\'");
    const confPct = Math.round((Number(pq.confidence) || 0) * 1000) / 10;
    const orientTag = pq.orientation === "horizontal" ? "横" : "縦";
    const pqMs = pq.elapsedMs ? `${pq.elapsedMs} ms` : "offline";
    const pqAlts = Array.isArray(pq.candidates) && pq.candidates.length > 1 && pqText.length <= 2
      ? pq.candidates.slice(1, 6).map(c => {
          const p = Math.round((Number(c.prob) || 0) * 1000) / 10;
          const jsAlt = escapeHtml(c.char || "").replace(/'/g, "\\'");
          return `<button type="button" class="sv-parseq-alt-chip" onclick="fillInspectCorrectionInput('${jsAlt}'); insertOrCopyMetomCandidate('${jsAlt}', null)" title="Insert / copy &amp; fill correction box"><span>${escapeHtml(c.char || "")}</span><small>${p.toFixed(1)}%</small></button>`;
        }).join("")
      : "";
    resultBodyHtml = `
      <div class="sv-parseq-card">
        <div class="sv-section-label">
          <span>${escapeHtml(modelLabel)}</span>
          <span class="sv-section-pill">${confPct.toFixed(1)}% · ${orientTag} · ${pqMs}</span>
        </div>
        <div class="sv-parseq-main">
          <span class="sv-parseq-text" title="Click to fill correction box" onclick="fillInspectCorrectionInput('${jsPqText}')">${escapeHtml(pqText || "—")}</span>
          ${pqText ? `
            <div class="sv-parseq-actions">
              <button type="button" class="cw-btn" onclick="lookupMetomCandidateInDict('${jsPqText}')" title="Look up in built-in MDict dictionaries">辞書</button>
              <button type="button" class="cw-btn active" onclick="insertOrCopyMetomCandidate('${jsPqText}', this)" title="Insert at active editor cursor (or copy to clipboard)">Insert</button>
            </div>
          ` : ""}
        </div>
        ${pqAlts ? `<div class="sv-parseq-alts">${pqAlts}</div>` : ""}
      </div>
    `;
  } else {
    resultBodyHtml = `
      <div class="sv-parseq-card">
        <div class="sv-section-label"><span>${escapeHtml(modelLabel)}</span><span class="sv-section-pill">Unavailable</span></div>
        <div style="font-size:11px;color:#b5ac9d;">${escapeHtml((pq && pq.error) || (res && res.error) || "Model returned no text.")}</div>
      </div>
    `;
  }

  const defaultCorrection = (pq && pq.ok && pq.text) ? String(pq.text) : (candidates[0] ? String(candidates[0].char || "") : "");
  const trainBarHtml = res && res.cropDataUrl ? `
    <div class="sv-train-bar">
      <div class="sv-train-row">
        <input type="text" id="svTrainCorrectionInp" class="sv-train-inp" value="${escapeHtml(defaultCorrection)}" placeholder="Correct character(s)…" onkeydown="if(event.key==='Enter'){event.preventDefault();saveCurrentInspectCorrection(document.getElementById('svTrainSaveBtn'));}">
        <button type="button" id="svTrainSaveBtn" class="cw-btn active" onclick="saveCurrentInspectCorrection(this)" title="Save (crop PNG + verified label) in this browser for future fine-tuning — export as training_corrections .zip">Save Pair</button>
      </div>
      <div class="sv-train-meta">
        <span id="svTrainSavedCount">Saved: ${savedCount} pair${savedCount === 1 ? "" : "s"}</span>
        <button type="button" class="sv-train-link" onclick="revealTrainingCorrectionsInFinder()" title="Download all saved pairs as a training_corrections .zip (crops/*.png + labels.jsonl)">Export .zip ⬇</button>
      </div>
    </div>
  ` : "";

  pop.innerHTML = `
    <div class="sv-metom-head">
      <div style="display:flex;align-items:center;gap:8px;min-width:0;">
        ${res && res.cropDataUrl ? `<img src="${res.cropDataUrl}" class="sv-metom-crop-thumb" alt="Cropped glyph">` : ""}
        <div>
          <div style="font-weight:600;font-size:12.5px;">Manuscript Inspector</div>
          <div style="font-size:10.5px;color:#a59c8e;">${escapeHtml(modelLabel)} · ${res && res.elapsedMs ? `${res.elapsedMs} ms` : "in browser"}</div>
        </div>
      </div>
      <button type="button" class="cw-btn" onclick="closeMetomPopover()">✕</button>
    </div>
    <div class="sv-pop-engine-bar">${buildInspectEngineSegmentedHtml(activeEng, true)}</div>
    <div class="sv-metom-scroll">
      ${resultBodyHtml}
      ${trainBarHtml}
    </div>
  `;
}

window.fillInspectCorrectionInput = function(ch) {
  const inp = document.getElementById("svTrainCorrectionInp");
  if (inp && ch) {
    inp.value = ch;
  }
};

window.saveCurrentInspectCorrection = async function(btnEl) {
  if (!nativeBridge.isAvailable) return;
  const res = sourceViewerState.lastInspectResult;
  const inp = document.getElementById("svTrainCorrectionInp");
  const correctedText = inp ? String(inp.value || "").trim() : "";
  if (!correctedText) {
    if (inp) inp.focus();
    return;
  }
  if (!res || !res.cropDataUrl) return;
  const doc = typeof getActiveDoc === "function" ? getActiveDoc() : null;
  const pair = doc ? getActiveWitnessAndPage(doc) : { witness: null, page: 1 };
  const origLbl = btnEl ? btnEl.textContent : "Save Pair";
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Saving…";
  }
  try {
    const out = await nativeBridge.invoke("parseqSaveCorrection", {
      cropDataUrl: res.cropDataUrl,
      correctedText,
      parseqPred: (res.parseq && res.parseq.text) ? String(res.parseq.text) : "",
      metomTop: (Array.isArray(res.candidates) && res.candidates[0]) ? String(res.candidates[0].char || "") : "",
      docTitle: doc ? String(doc.title || "") : "",
      witnessTitle: pair.witness ? String(pair.witness.title || "") : "",
      page: (sourceViewerState.lastMetomRequest && sourceViewerState.lastMetomRequest.reqPayload && sourceViewerState.lastMetomRequest.reqPayload.page) || pair.page || 1,
      orientation: (res.parseq && res.parseq.orientation) ? String(res.parseq.orientation) : "vertical"
    });
    const count = Number(out && out.savedCount) || 0;
    if (sourceViewerState.metomStatus && sourceViewerState.metomStatus.parseq) {
      sourceViewerState.metomStatus.parseq.savedCorrectionCount = count;
    }
    const cntEl = document.getElementById("svTrainSavedCount");
    if (cntEl) cntEl.textContent = `Saved: ${count} pair${count === 1 ? "" : "s"}`;
    if (btnEl) {
      btnEl.textContent = "Saved ✓";
      setTimeout(() => {
        if (btnEl.isConnected) {
          btnEl.disabled = false;
          btnEl.textContent = origLbl;
        }
      }, 1100);
    }
  } catch (err) {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = origLbl;
    }
    alert("Could not save training pair: " + ((err && err.message) || err));
  }
};

window.revealTrainingCorrectionsInFinder = async function() {
  if (!nativeBridge.isAvailable) return;
  await nativeBridge.invoke("parseqRevealCorrections").catch(() => {});
};

window.lookupMetomCandidateInDict = function(ch) {
  if (!ch) return;
  if (typeof performQuickDictLookup === "function") {
    performQuickDictLookup(ch, null);
  } else if (typeof openDictionaryPanel === "function") {
    openDictionaryPanel("search");
  }
};

window.insertOrCopyMetomCandidate = function(ch, btnEl) {
  if (!ch) return;
  const activeTa = document.querySelector("#companionWindow.open textarea:focus")
    || document.querySelector("#companionWindow.open textarea.jp-input");
  if (activeTa && !activeTa.disabled && isScribe) {
    const s = activeTa.selectionStart ?? activeTa.value.length;
    const e = activeTa.selectionEnd ?? s;
    activeTa.value = activeTa.value.slice(0, s) + ch + activeTa.value.slice(e);
    activeTa.focus();
    activeTa.setSelectionRange(s + ch.length, s + ch.length);
    activeTa.dispatchEvent(new Event("input", { bubbles: true }));
    if (btnEl) {
      const orig = btnEl.textContent;
      btnEl.textContent = "Inserted ✓";
      setTimeout(() => { if (btnEl.isConnected) btnEl.textContent = orig; }, 900);
    }
    return;
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(ch).catch(() => {});
  }
  if (btnEl) {
    const orig = btnEl.textContent;
    btnEl.textContent = "Copied ✓";
    setTimeout(() => { if (btnEl.isConnected) btnEl.textContent = orig; }, 900);
  }
};

// ============================================================================
// 5. POP-OUT SECONDARY WINDOW COORDINATION
// ============================================================================

function buildPopoutSyncPayload(doc) {
  const targetDoc = doc || getActiveDoc();
  if (!targetDoc) return { docTitle: "", witnesses: [], activeWitnessId: "", page: 1, spread: sourceViewerState.spread, inspectEngine: sourceViewerState.inspectEngine || "v3" };
  const { witness, page } = getActiveWitnessAndPage(targetDoc);
  return {
    docTitle: targetDoc.title || "",
    witnesses: getDocWitnesses(targetDoc),
    activeWitnessId: witness ? witness.id : "",
    page,
    spread: sourceViewerState.spread,
    inspectEngine: sourceViewerState.inspectEngine || "v3"
  };
}

window.popOutSourceViewerWindow = async function() {
  if (!window.__IS_NATIVE_MAC_APP__) return;
  if (!nativeBridge.isAvailable) return;
  const doc = getActiveDoc();
  sourceViewerState.poppedOut = true;
  sourceViewerState.open = false;
  const pane = document.getElementById("sourceViewerPane");
  const resizer = document.getElementById("sourceViewerResizer");
  if (pane) pane.classList.add("collapsed");
  if (resizer) resizer.classList.add("hidden");
  syncSourceTopbarButton();
  if (typeof renderSidebar === "function") renderSidebar();
  await nativeBridge.invoke("sourceOpenPopout", buildPopoutSyncPayload(doc));
  if (typeof renderPrimaryStage === "function") renderPrimaryStage();
};

window.syncPopoutWindowIfOpen = function(bringToFront) {
  if (!nativeBridge.isAvailable || !sourceViewerState.poppedOut) return;
  const action = bringToFront ? "sourceOpenPopout" : "sourceSyncPopout";
  nativeBridge.invoke(action, buildPopoutSyncPayload(getActiveDoc())).catch(() => {});
};

window.__onSourcePopoutDockedBack = function() {
  sourceViewerState.poppedOut = false;
  toggleSourceViewerPane(true);
};

window.__onSourcePopoutClosed = function() {
  sourceViewerState.poppedOut = false;
  syncSourceTopbarButton();
  if (typeof renderSidebar === "function") renderSidebar();
  if (typeof renderPrimaryStage === "function") renderPrimaryStage();
};

window.__onSourcePopoutEvent = function(ev) {
  if (!ev || typeof ev !== "object") return;
  if (ev.event === "inspectEngineChanged" && ev.engine) {
    if (ev.engine === "v3" || ev.engine === "ndl_base" || ev.engine === "metom") {
      sourceViewerState.inspectEngine = ev.engine;
      if (typeof saveUiPreferences === "function") saveUiPreferences();
      if (sourceViewerState.open) renderSourceViewerPane();
      if (document.getElementById("settingsModal")?.classList.contains("open") && typeof renderSettingsModalBody === "function") {
        renderSettingsModalBody();
      }
    }
    return;
  }
  const doc = getActiveDoc();
  if (!doc) return;
  if (ev.event === "pageChanged" && ev.witnessId) {
    setActiveWitnessAndPage(doc, ev.witnessId, ev.page || 1);
    if (typeof saveUiPreferences === "function") saveUiPreferences();
  } else if (ev.event === "updateWitness" && ev.witnessId) {
    const w = getDocWitnesses(doc).find(x => x.id === ev.witnessId);
    if (w && ev.readingDirection) {
      w.readingDirection = ev.readingDirection === "ltr" ? "ltr" : "rtl";
      saveState(doc.id);
    }
  } else if (ev.event === "revealFinder") {
    revealActiveSourceInFinder();
  } else if (ev.event === "ocrPage") {
    if (ev.witnessId) setActiveWitnessAndPage(doc, ev.witnessId, ev.page || 1);
    ocrCurrentSourceViewerPage();
  } else if (ev.event === "metomDict" && ev.char) {
    lookupMetomCandidateInDict(ev.char);
  } else if (ev.event === "metomInsert" && ev.char) {
    insertOrCopyMetomCandidate(ev.char, null);
  }
};

// ============================================================================
// 6. ONE-CLICK OCR FROM VIEWER PAGE (NDL古典籍OCR-Lite)
// ============================================================================

window.ocrCurrentSourceViewerPage = async function() {
  // Full-page NDL古典籍OCR-Lite is Mac-only; the browser edition uses AI extraction (⇧⌘P) and 🔍 Inspect.
  if (!window.__IS_NATIVE_MAC_APP__) return;
  if (!nativeBridge.isAvailable || sourceViewerState.ocrBusy) return;
  const doc = getActiveDoc();
  if (!doc) return;
  const { witness, page } = getActiveWitnessAndPage(doc);
  if (!witness) return;

  sourceViewerState.ocrBusy = true;
  renderSourceViewerPane();
  try {
    const res = await nativeBridge.invoke("sourceOcrWitnessPage", {
      relPath: witness.relPath,
      kind: witness.kind,
      page,
      files: witness.files || []
    });
    const rawText = String((res && res.text) || "").trim();
    if (!rawText) {
      alert(`NDL古典籍OCR-Lite finished scanning ${formatWitnessPageLabel(witness, page)}, but no text lines were detected.`);
      return;
    }
    const joined = rawText.split(/\r?\n+/).map(s => s.trim()).filter(Boolean).join("");
    const folioLbl = formatWitnessPageLabel(witness, page);
    const preview = joined.length > 260 ? joined.slice(0, 260) + "…" : joined;
    if (!confirm(`Append OCR transcription from ${witness.title} (${folioLbl}) as a new linked paragraph in "${doc.title}"?\n\n${preview}`)) {
      return;
    }

    pushUndoSnapshot(`OCR ${folioLbl}`);
    if (!isScribe && typeof toggleRole === "function") toggleRole();
    if (typeof isBlankPlaceholderParagraph === "function" && doc.paragraphs.length > 0) {
      doc.paragraphs = doc.paragraphs.filter(p => !isBlankPlaceholderParagraph(p));
    }
    const newPara = normalizeParagraphSchema({
      id: `p${doc.paragraphs.length + 1}_${Date.now().toString(36)}`,
      primaryText: joined,
      kakikudashiText: "",
      englishText: "",
      sentMeta: [],
      highlights: [],
      sourceRef: { witnessId: witness.id, page }
    }, doc.primaryStyle);
    doc.paragraphs.push(newPara);
    doc.paraOrder = doc.paragraphs.map(p => p.id);
    saveState(doc.id);
    renderPrimaryStage();
    renderNotesRail();
  } catch (err) {
    alert("Could not run NDL古典籍OCR-Lite on this page: " + ((err && err.message) || err));
  } finally {
    sourceViewerState.ocrBusy = false;
    renderSourceViewerPane();
  }
};

// ============================================================================
// 7. ATTACH, MANAGE, REVEAL IN FINDER & RELOCATE ON RENAME/MOVE
// ============================================================================

window.revealActiveSourceInFinder = async function() {
  if (!nativeBridge.isAvailable) return;
  const doc = getActiveDoc();
  if (!doc) return;
  const { witness, page } = getActiveWitnessAndPage(doc);
  if (witness) {
    await nativeBridge.invoke("sourceRevealInFinder", {
      relPath: witness.relPath,
      page,
      files: witness.files || [],
      docFolder: doc.folder || "",
      docId: doc.id, docTitle: doc.title || ""
    });
  } else {
    await revealDocSourcesInFinder(doc.id);
  }
};

window.revealDocSourcesInFinder = async function(docId) {
  if (!nativeBridge.isAvailable) return;
  const doc = (docId ? state.corpus.find(d => d.id === docId) : null) || getActiveDoc();
  if (!doc) return;
  const firstWit = Array.isArray(doc.witnesses) && doc.witnesses[0] ? doc.witnesses[0] : null;
  await nativeBridge.invoke("sourceRevealInFinder", {
    relPath: firstWit ? firstWit.relPath : "",
    docFolder: doc.folder || "",
    docId: doc.id, docTitle: doc.title || ""
  });
};

window.revealLibrarySourcesRootInFinder = async function() {
  if (!nativeBridge.isAvailable) return;
  await nativeBridge.invoke("sourceRevealInFinder", {});
};

window.attachFilesToDoc = async function(docId, droppedFiles) {
  if (!nativeBridge.isAvailable || !isScribe) return;
  const doc = (docId ? state.corpus.find(d => d.id === docId) : null) || getActiveDoc();
  if (!doc) return;
  try {
    const res = await nativeBridge.invoke("sourceAttachFiles", {
      docFolder: doc.folder || "",
      docId: doc.id, docTitle: doc.title || "Untitled Text",
      droppedFiles: Array.isArray(droppedFiles) ? droppedFiles : null
    });
    if (!res || !res.attached || !Array.isArray(res.witnesses) || !res.witnesses.length) return;
    const norms = normalizeWitnessesArray(res.witnesses);
    if (!norms.length) return;
    doc.witnesses = getDocWitnesses(doc);
    norms.forEach(n => doc.witnesses.push(n));
    sourceViewerState.expandedSidebarDocIds.add(doc.id);
    setActiveWitnessAndPage(doc, norms[0].id, 1);
    saveState(doc.id);
    if (typeof saveUiPreferences === "function") saveUiPreferences();
    renderSidebar();
    renderBanner();
    syncSourceTopbarButton();
    if (doc.id !== activeDocId && typeof selectDoc === "function") selectDoc(doc.id);
    if (sourceViewerState.open) renderSourceViewerPane();
    else toggleSourceViewerPane(true);
    if (document.getElementById("manageSourcesModal")?.classList.contains("open")) {
      renderManageSourcesModalBody();
    }
    if (document.getElementById("editDocInfoModal")?.classList.contains("open")) {
      openEditDocInfoModal(doc.id);
    }
  } catch (err) {
    alert("Could not attach file(s): " + ((err && err.message) || err));
  }
};

window.attachPdfToDoc = async function(docId) {
  if (!nativeBridge.isAvailable || !isScribe) return;
  const doc = (docId ? state.corpus.find(d => d.id === docId) : null) || getActiveDoc();
  if (!doc) return;
  try {
    const res = await nativeBridge.invoke("sourceAttachPDF", {
      docFolder: doc.folder || "",
      docId: doc.id, docTitle: doc.title || "Untitled Text"
    });
    if (!res || !res.attached) return;
    const norm = normalizeWitnessesArray([res])[0];
    if (!norm) return;
    doc.witnesses = getDocWitnesses(doc);
    doc.witnesses.push(norm);
    sourceViewerState.expandedSidebarDocIds.add(doc.id);
    setActiveWitnessAndPage(doc, norm.id, 1);
    saveState(doc.id);
    renderSidebar();
    renderBanner();
    syncSourceTopbarButton();
    if (sourceViewerState.open) renderSourceViewerPane();
    else toggleSourceViewerPane(true);
    syncPopoutWindowIfOpen(false);
    if (document.getElementById("manageSourcesModal")?.classList.contains("open")) {
      renderManageSourcesModalBody();
    }
    if (document.getElementById("editDocInfoModal")?.classList.contains("open")) {
      openEditDocInfoModal(doc.id);
    }
  } catch (err) {
    alert("Could not attach PDF: " + ((err && err.message) || err));
  }
};

window.attachImagesToDoc = async function(docId) {
  if (!nativeBridge.isAvailable || !isScribe) return;
  const doc = (docId ? state.corpus.find(d => d.id === docId) : null) || getActiveDoc();
  if (!doc) return;
  try {
    const res = await nativeBridge.invoke("sourceAttachImages", {
      docFolder: doc.folder || "",
      docId: doc.id, docTitle: doc.title || "Untitled Text"
    });
    if (!res || !res.attached) return;
    const norm = normalizeWitnessesArray([res])[0];
    if (!norm) return;
    doc.witnesses = getDocWitnesses(doc);
    doc.witnesses.push(norm);
    sourceViewerState.expandedSidebarDocIds.add(doc.id);
    setActiveWitnessAndPage(doc, norm.id, 1);
    saveState(doc.id);
    renderSidebar();
    renderBanner();
    syncSourceTopbarButton();
    if (sourceViewerState.open) renderSourceViewerPane();
    else toggleSourceViewerPane(true);
    syncPopoutWindowIfOpen(false);
    if (document.getElementById("manageSourcesModal")?.classList.contains("open")) {
      renderManageSourcesModalBody();
    }
    if (document.getElementById("editDocInfoModal")?.classList.contains("open")) {
      openEditDocInfoModal(doc.id);
    }
  } catch (err) {
    alert("Could not attach manuscript images: " + ((err && err.message) || err));
  }
};

/// Automatically attaches the PDF or image set used during PDF/Koten-OCR extraction
/// and links each extracted paragraph to its exact source page.
window.autoAttachExtractedSourceToDoc = async function(doc, pdfInfo, targetParagraphs) {
  if (!nativeBridge.isAvailable || !doc || !pdfInfo) return null;
  try {
    let attachedRaw = null;
    if (pdfInfo.isImages && Array.isArray(pdfInfo.files) && pdfInfo.files.length > 0) {
      const paths = pdfInfo.files.map(f => f.path).filter(Boolean);
      if (!paths.length) return null;
      attachedRaw = await nativeBridge.invoke("sourceAttachImages", {
        docFolder: doc.folder || "",
        docId: doc.id, docTitle: doc.title || "Untitled Text",
        witnessTitle: pdfInfo.title || "",
        sourcePaths: paths
      });
    } else if (pdfInfo.path) {
      // Reuse existing witness if the exact same filename is already attached
      const stem = String(pdfInfo.filename || "").replace(/\.pdf$/i, "").trim();
      const existing = getDocWitnesses(doc).find(w => w.kind === "pdf" && (w.title === stem || w.relPath.endsWith("/" + pdfInfo.filename)));
      if (existing) {
        attachedRaw = existing;
      } else {
        attachedRaw = await nativeBridge.invoke("sourceAttachPDF", {
          docFolder: doc.folder || "",
          docId: doc.id, docTitle: doc.title || "Untitled Text",
          witnessTitle: stem || pdfInfo.title || "Edition",
          sourcePath: pdfInfo.path,
          filename: pdfInfo.filename || ""
        });
      }
    }

    const norm = attachedRaw ? (normalizeWitnessesArray([attachedRaw])[0] || null) : null;
    if (!norm) return null;

    doc.witnesses = getDocWitnesses(doc);
    if (!doc.witnesses.some(w => w.id === norm.id)) {
      doc.witnesses.push(norm);
    }

    if (Array.isArray(targetParagraphs)) {
      targetParagraphs.forEach(item => {
        if (item && item.para && item.sourcePage && item.sourcePage >= 1) {
          item.para.sourceRef = { witnessId: norm.id, page: item.sourcePage };
        }
      });
    }

    const firstLinkedPage = (Array.isArray(targetParagraphs) && targetParagraphs[0] && targetParagraphs[0].sourcePage) || 1;
    setActiveWitnessAndPage(doc, norm.id, firstLinkedPage);
    saveState(doc.id);
    renderSidebar();
    renderBanner();
    syncSourceTopbarButton();
    if (sourceViewerState.open) renderSourceViewerPane();
    syncPopoutWindowIfOpen(false);
    return norm;
  } catch (err) {
    console.warn("Auto-attach extracted source warning:", err);
    return null;
  }
};

window.syncDocSourcesFromFinder = async function(docId, silent) {
  if (!nativeBridge.isAvailable) return;
  const doc = (docId ? state.corpus.find(d => d.id === docId) : null) || getActiveDoc();
  if (!doc) return;
  try {
    const beforeCount = getDocWitnesses(doc).length;
    const res = await nativeBridge.invoke("sourceScanDocFolder", {
      docFolder: doc.folder || "",
      docId: doc.id, docTitle: doc.title || "Untitled Text",
      witnesses: getDocWitnesses(doc)
    });
    if (res && res.needsPermission) {
      markFolderNeedsPermission();
      if (!silent) alert("The attachments folder needs permission again — click “Reconnect Folder” first.");
      return;
    }
    if (res && Array.isArray(res.witnesses)) {
      const beforeJson = JSON.stringify(getDocWitnesses(doc));
      doc.witnesses = normalizeWitnessesArray(res.witnesses);
      const afterCount = doc.witnesses.length;
      if (afterCount !== beforeCount || JSON.stringify(doc.witnesses) !== beforeJson) {
        saveState(doc.id);
        renderSidebar();
        renderBanner();
        syncSourceTopbarButton();
      }
      if (sourceViewerState.open && doc.id === activeDocId) renderSourceViewerPane();
      if (document.getElementById("manageSourcesModal")?.classList.contains("open")) {
        renderManageSourcesModalBody();
      }
      if (!silent && afterCount > beforeCount) {
        alert(`Found ${afterCount - beforeCount} new attachment(s) in the folder for "${doc.title}".`);
      } else if (!silent) {
        alert(`No new PDFs or image folders found in this text's folder.\n\nTip: put PDFs directly in the text's folder, and each set of page images in its own subfolder.`);
      }
    }
  } catch (_) {}
};

function syncCurrentDocSourcesWithFinderQuietly() {
  const doc = getActiveDoc();
  if (doc) syncDocSourcesFromFinder(doc.id, true);
}

window.relocateDocSourcesInFinderIfNeeded = async function(doc) {
  if (!nativeBridge.isAvailable || !doc || !Array.isArray(doc.witnesses) || !doc.witnesses.length) return;
  try {
    const res = await nativeBridge.invoke("sourceRelocateDoc", {
      docFolder: doc.folder || "",
      docId: doc.id, docTitle: doc.title || "Untitled Text",
      witnesses: doc.witnesses
    });
    if (res && Array.isArray(res.witnesses)) {
      doc.witnesses = normalizeWitnessesArray(res.witnesses);
      saveState(doc.id);
      if (sourceViewerState.open && doc.id === activeDocId) renderSourceViewerPane();
      syncPopoutWindowIfOpen(false);
    }
  } catch (err) {
    console.warn("Could not relocate doc sources in Finder:", err);
  }
};

// ============================================================================
// 8. MANAGE PRIMARY SOURCES MODAL (#manageSourcesModal) & SETTINGS SECTION
// ============================================================================

window.openManageSourcesModal = async function(docId) {
  const doc = (docId ? state.corpus.find(d => d.id === docId) : null) || getActiveDoc();
  if (!doc) return;
  sourceViewerState.managingDocId = doc.id;
  if (isFolderStorageMode() && !folderNeedsReconnect()) await syncDocSourcesFromFinder(doc.id, true);
  refreshMissingWitnessStatus(doc);
  if (nativeBridge.isAvailable) {
    try {
      const info = await nativeBridge.invoke("sourceGetLibraryInfo");
      if (info) sourceViewerState.libraryInfo = info;
    } catch (_) {}
  }
  const modal = document.getElementById("manageSourcesModal");
  if (!modal) return;
  renderManageSourcesModalBody();
  modal.classList.add("open");
};

window.closeManageSourcesModal = function() {
  sourceViewerState.managingDocId = null;
  const modal = document.getElementById("manageSourcesModal");
  if (modal) modal.classList.remove("open");
};

window.renderManageSourcesModalBody = function() {
  const body = document.getElementById("manageSourcesModalBody");
  const titleEl = document.getElementById("manageSourcesModalTitle");
  if (!body) return;
  const doc = (sourceViewerState.managingDocId ? state.corpus.find(d => d.id === sourceViewerState.managingDocId) : null) || getActiveDoc();
  if (!doc) return;

  if (titleEl) {
    titleEl.textContent = `Attachments — ${(doc.title || "").split("—")[0].trim()}`;
  }

  const info = sourceViewerState.libraryInfo || {};
  const usageTxt = info.usageText ? ` · ${info.usageText} used by this browser` : "";
  const docDirPreview = (info.storageMode === "vault" && window.CJWVault && window.CJWVault.peekDocDir(doc.id))
    || (window.CJWAttachStore ? window.CJWAttachStore.docFolderRelativePath(doc.folder, doc.title) : [doc.folder, doc.title].filter(Boolean).join("/"));
  const witnesses = getDocWitnesses(doc);
  const jsDocId = escapeHtml(doc.id).replace(/'/g, "\\'");

  const listHtml = witnesses.length === 0
    ? `<div class="sv-mgr-empty">No attachments yet. Click <strong>+Attachment</strong> below (or drop PDF / image files onto the viewer or this text in the Library) to attach them.</div>`
    : witnesses.map((w, idx) => {
        const jsWitId = escapeHtml(w.id).replace(/'/g, "\\'");
        return `
          <div class="sv-mgr-card">
            <div class="sv-mgr-card-top">
              <span class="sv-kind-pill ${w.kind === "images" ? "is-img" : "is-pdf"}">${w.kind === "images" ? "Images" : "PDF"}</span>
              <input type="text" class="sv-mgr-title-inp" value="${escapeHtml(w.title)}" ${!isScribe ? "disabled" : ""} onchange="updateWitnessField('${jsDocId}', '${jsWitId}', 'title', this.value)" placeholder="Attachment title (e.g. Edition PDF, Scans, Reference)">
              <span class="sv-mgr-count">${w.pageCount} ${w.kind === "images" ? "image(s)" : "page(s)"}</span>
              <div class="sv-mgr-card-btns">
                <button type="button" class="cw-btn" onclick="openWitnessFromManager('${jsDocId}', '${jsWitId}')" title="Open in Attachments Viewer">View</button>
                ${sourceViewerState.missingWitnessIds.has(w.id)
                  ? `<button type="button" class="cw-btn active" onclick="relinkMissingWitnessFile('${jsDocId}', '${jsWitId}')" title="File not stored in this browser — locate it">Locate File…</button>`
                  : `<button type="button" class="cw-btn" onclick="revealSpecificWitnessInFinder('${jsDocId}', '${jsWitId}')" title="${window.__CJW_DESKTOP__ ? "Show this file in Explorer" : "Download this file"}">${window.__CJW_DESKTOP__ ? "Show in Explorer" : "Download"}</button>`}
                ${isScribe ? `
                  <button type="button" class="cw-btn" onclick="moveWitnessOrder('${jsDocId}', '${jsWitId}', -1)" ${idx === 0 ? "disabled" : ""} title="Move up">↑</button>
                  <button type="button" class="cw-btn" onclick="moveWitnessOrder('${jsDocId}', '${jsWitId}', 1)" ${idx === witnesses.length - 1 ? "disabled" : ""} title="Move down">↓</button>
                  <button type="button" class="cw-btn" style="color:var(--scribe);" onclick="removeWitnessFromDoc('${jsDocId}', '${jsWitId}')" title="Remove attachment">✕</button>
                ` : ""}
              </div>
            </div>
            <div class="sv-mgr-card-opts">
              <label class="sv-mgr-opt">
                <span>Turn Direction:</span>
                <select onchange="updateWitnessField('${jsDocId}', '${jsWitId}', 'readingDirection', this.value)" ${!isScribe ? "disabled" : ""}>
                  <option value="rtl" ${w.readingDirection !== "ltr" ? "selected" : ""}>右開き (Japanese RTL)</option>
                  <option value="ltr" ${w.readingDirection === "ltr" ? "selected" : ""}>左開き (Western LTR)</option>
                </select>
              </label>
              <label class="sv-mgr-opt">
                <span>Numbering:</span>
                <select onchange="updateWitnessField('${jsDocId}', '${jsWitId}', 'folioMode', this.value)" ${!isScribe ? "disabled" : ""}>
                  <option value="page" ${w.folioMode !== "recto_verso" ? "selected" : ""}>Pages (p. 1, p. 2…)</option>
                  <option value="recto_verso" ${w.folioMode === "recto_verso" ? "selected" : ""}>Classical Folios (1オ, 1ウ…)</option>
                </select>
              </label>
              ${w.folioMode === "recto_verso" ? `
                <label class="sv-mgr-opt">
                  <span>Start 丁:</span>
                  <input type="number" min="1" value="${w.folioStart || 1}" style="width:56px;" onchange="updateWitnessField('${jsDocId}', '${jsWitId}', 'folioStart', this.value)" ${!isScribe ? "disabled" : ""}>
                </label>
              ` : `
                <label class="sv-mgr-opt" title="Add an offset if PDF page 1 corresponds to printed book page 18 (enter 17)">
                  <span>Page Offset:</span>
                  <input type="number" value="${w.pageOffset || 0}" style="width:60px;" onchange="updateWitnessField('${jsDocId}', '${jsWitId}', 'pageOffset', this.value)" ${!isScribe ? "disabled" : ""}>
                </label>
              `}
              <span class="sv-mgr-relpath" title="${escapeHtml(w.relPath)}">${escapeHtml(w.relPath)}</span>
            </div>
          </div>
        `;
      }).join("");

  body.innerHTML = `
    ${buildAttachmentFolderNoticeHtml(false)}
    ${isFolderStorageMode() ? `
    <div class="sv-mgr-finder-banner">
      <div style="min-width:0;flex:1;">
        <div style="font-size:11.5px;font-weight:600;color:var(--ink);">${info.storageMode === "vault" ? `In your vault “${escapeHtml(info.folderName || "")}”, beside the text` : `Stored in folder “${escapeHtml(info.folderName || "")}” on this computer`}</div>
        <div class="sv-mgr-path-code" title="${escapeHtml(docDirPreview)}">${escapeHtml((info.folderName || "") + "/" + docDirPreview)}</div>
        <div class="settings-card-sub">Drop PDFs (or folders of page images) into this text's folder in Finder / Explorer, then click <em>Scan Folder</em>.</div>
      </div>
      <div style="display:flex;gap:6px;flex-shrink:0;">
        <button type="button" class="btn btn-sm" onclick="syncDocSourcesFromFinder('${jsDocId}', false)" title="Look for PDFs or image folders added to this text's folder">↻ Scan Folder</button>
        ${window.__CJW_DESKTOP__
          ? `<button type="button" class="btn btn-sm active" onclick="revealDocSourcesInFinder('${jsDocId}')">Show in Explorer</button>`
          : `<button type="button" class="btn btn-sm active" onclick="revealDocSourcesInFinder('${jsDocId}')" ${witnesses.length ? "" : "disabled"}>Download .zip</button>`}
      </div>
    </div>` : `
    <div class="sv-mgr-finder-banner">
      <div style="min-width:0;flex:1;">
        <div style="font-size:11.5px;font-weight:600;color:var(--ink);">Stored privately in this browser${escapeHtml(usageTxt)}</div>
        <div class="settings-card-sub">Files are not uploaded anywhere and are not included in your .json backup. Download a .zip to keep copies${info.folderSupported ? `, or keep attachments as real files in a folder: <a href="#" onclick="event.preventDefault(); chooseCustomSourceLibraryRoot();">Use a Folder…</a>` : ""}.</div>
      </div>
      <div style="display:flex;gap:6px;flex-shrink:0;">
        <button type="button" class="btn btn-sm" onclick="importAttachmentsBackupZip()" title="Restore files from an attachments .zip">Restore .zip…</button>
        <button type="button" class="btn btn-sm active" onclick="revealDocSourcesInFinder('${jsDocId}')" ${witnesses.length ? "" : "disabled"}>Download .zip</button>
      </div>
    </div>`}

    <div class="sv-mgr-list">${listHtml}</div>

    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:14px;flex-wrap:wrap;">
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" class="btn active" onclick="attachFilesToDoc('${jsDocId}')" ${!isScribe ? "disabled" : ""}>+Attachment</button>
      </div>
      <button type="button" class="btn" onclick="closeManageSourcesModal()">Done</button>
    </div>
  `;
};

window.updateWitnessField = function(docId, witId, field, rawVal) {
  if (!isScribe) return;
  const doc = state.corpus.find(d => d.id === docId);
  const wit = doc && getDocWitnesses(doc).find(w => w.id === witId);
  if (!doc || !wit) return;

  if (field === "title") {
    const clean = String(rawVal || "").trim();
    if (clean) wit.title = clean;
  } else if (field === "readingDirection") {
    wit.readingDirection = rawVal === "ltr" ? "ltr" : "rtl";
  } else if (field === "folioMode") {
    wit.folioMode = rawVal === "recto_verso" ? "recto_verso" : "page";
  } else if (field === "folioStart") {
    wit.folioStart = Math.max(1, parseInt(rawVal, 10) || 1);
  } else if (field === "pageOffset") {
    wit.pageOffset = parseInt(rawVal, 10) || 0;
  }

  saveState(doc.id);
  renderManageSourcesModalBody();
  if (doc.id === activeDocId) {
    renderPrimaryStage();
    if (activeSelection) renderCompanionWindow();
    if (sourceViewerState.open) renderSourceViewerPane();
    syncPopoutWindowIfOpen(false);
  }
};

window.moveWitnessOrder = function(docId, witId, delta) {
  if (!isScribe) return;
  const doc = state.corpus.find(d => d.id === docId);
  if (!doc) return;
  const arr = getDocWitnesses(doc);
  const idx = arr.findIndex(w => w.id === witId);
  const target = idx + delta;
  if (idx < 0 || target < 0 || target >= arr.length) return;
  const [item] = arr.splice(idx, 1);
  arr.splice(target, 0, item);
  saveState(doc.id);
  renderManageSourcesModalBody();
  if (doc.id === activeDocId && sourceViewerState.open) renderSourceViewerPane();
};

window.removeWitnessFromDoc = async function(docId, witId) {
  if (!isScribe) return;
  const doc = state.corpus.find(d => d.id === docId);
  const wit = doc && getDocWitnesses(doc).find(w => w.id === witId);
  if (!doc || !wit) return;

  const sharedElsewhere = (state.corpus || []).some(d => (d.witnesses || []).some(w => w !== wit && w.relPath === wit.relPath));
  if (!confirm(`Remove "${wit.title}" from "${doc.title}"?${sharedElsewhere ? "" : "\n\nIts stored file will also be deleted from this browser (download it first if you need a copy)."}`)) return;
  const alsoTrash = nativeBridge.isAvailable && !sharedElsewhere;

  doc.witnesses = getDocWitnesses(doc).filter(w => w.id !== witId);
  sourceViewerState.missingWitnessIds.delete(witId);
  (doc.paragraphs || []).forEach(p => {
    if (p.sourceRef && p.sourceRef.witnessId === witId) {
      p.sourceRef = null;
    }
  });
  if (alsoTrash) {
    await nativeBridge.invoke("sourceDeleteWitnessFile", { relPath: wit.relPath, kind: wit.kind, files: wit.files || [] }).catch(() => {});
  }

  saveState(doc.id);
  renderSidebar();
  renderBanner();
  syncSourceTopbarButton();
  renderManageSourcesModalBody();
  if (doc.id === activeDocId) {
    renderPrimaryStage();
    if (activeSelection) renderCompanionWindow();
    if (sourceViewerState.open) renderSourceViewerPane();
    syncPopoutWindowIfOpen(false);
  }
};

window.revealSpecificWitnessInFinder = async function(docId, witId) {
  if (!nativeBridge.isAvailable) return;
  const doc = state.corpus.find(d => d.id === docId);
  const wit = doc && getDocWitnesses(doc).find(w => w.id === witId);
  if (!doc || !wit) return;
  await nativeBridge.invoke("sourceRevealInFinder", {
    relPath: wit.relPath,
    docFolder: doc.folder || "",
    docId: doc.id, docTitle: doc.title || ""
  });
};

window.openWitnessFromManager = function(docId, witId) {
  closeManageSourcesModal();
  if (docId !== activeDocId && typeof selectDoc === "function") {
    selectDoc(docId);
  }
  const doc = getActiveDoc();
  if (!doc) return;
  setActiveWitnessAndPage(doc, witId, 1);
  if (sourceViewerState.poppedOut) {
    syncPopoutWindowIfOpen(true);
  } else {
    toggleSourceViewerPane(true);
  }
};

let sourceSettingsRefreshAt = 0;
async function refreshSourceStatusForSettings() {
  const now = Date.now();
  if (now - sourceSettingsRefreshAt < 2000) return;
  sourceSettingsRefreshAt = now;
  try {
    const [info, st] = await Promise.all([
      nativeBridge.invoke("sourceGetLibraryInfo"),
      nativeBridge.invoke("metomStatus")
    ]);
    const before = JSON.stringify([sourceViewerState.libraryInfo, sourceViewerState.metomStatus]);
    if (info) sourceViewerState.libraryInfo = info;
    if (st) sourceViewerState.metomStatus = st;
    const after = JSON.stringify([sourceViewerState.libraryInfo, sourceViewerState.metomStatus]);
    if (before !== after && document.getElementById("settingsModal")?.classList.contains("open") && typeof renderSettingsModalBody === "function") {
      renderSettingsModalBody();
    }
  } catch (_) {}
}

window.buildSourceLibrarySettingsSectionHtml = function() {
  refreshSourceStatusForSettings();
  const info = sourceViewerState.libraryInfo || {};
  const mSt = sourceViewerState.metomStatus || {};
  const pqSt = (mSt && mSt.parseq) || {};
  const savedPairs = Number(pqSt.savedCorrectionCount) || 0;
  const modelRow = (id, title, sub, ready, meta) => `
      <div class="settings-card-row" style="gap:12px;">
        <div style="min-width:0;flex:1;">
          <strong>${title}</strong>
          <div class="settings-card-sub">${sub}${ready && meta ? ` · <code>${escapeHtml(meta.name || "")}</code> (${escapeHtml(meta.sizeText || "")})` : ""}</div>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;flex-wrap:wrap;">
          ${ready && meta && meta.builtIn
            ? `<span class="ai-key-pill is-ok">Built in</span>`
            : ready
            ? `<span class="ai-key-pill is-ok">Ready</span><button type="button" class="btn btn-sm" onclick="removeCropModel('${id}')">Remove</button>`
            : `<span class="ai-key-pill">Not loaded</span>`}
        </div>
      </div>`;
  const vs = window.CJWVault ? window.CJWVault.status() : null;
  const vaultCard = vs ? `
      <div class="settings-card-row" style="gap:12px;">
        <div style="min-width:0;flex:1;">
          <strong>Library Vault</strong>
          ${vs.mode === "vault" ? `
          <div class="settings-card-sub"><strong style="color:var(--ink);">📁 Vault “${escapeHtml(vs.name)}”</strong> · ${vs.granted ? "open" : `<span style="color:var(--scribe);">needs permission</span>`}</div>
          <div class="settings-card-sub">Your whole library lives in this folder: one sub-folder per Library and Folder, one <code>text.md</code> per text (readable Markdown with the full data embedded), attachments beside each text. Edits are saved there as you work; changes made in ${window.__CJW_DESKTOP__ ? "Explorer" : "Finder"} or by sync tools are picked up when you return to the app (or click ↻). Deleted texts go to <code>.workbench/trash</code>.</div>
          ` : `
          <div class="settings-card-sub"><strong style="color:var(--ink);">Not using a vault</strong> — the library is stored ${window.__CJW_DESKTOP__ ? "in the app's data folder" : "in this browser"}.</div>
          <div class="settings-card-sub">${vs.supported
            ? "Like an Obsidian vault: keep the whole library — texts, notes and attachments — as ordinary files in a folder you choose (e.g. in " + (window.__CJW_DESKTOP__ ? "OneDrive" : "iCloud Drive") + " or Dropbox). Choose an empty folder to create a vault from your current library, or an existing vault to open it."
            : "Vaults (keeping the library as files in a folder) need Chrome or Edge."}</div>
          `}
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end;">
          ${vs.mode === "vault" ? `
            ${vs.granted ? `<button type="button" class="btn btn-sm" onclick="rescanVaultNow()">↻ Rescan</button>` : `<button type="button" class="btn btn-sm active" onclick="reconnectAttachmentsFolder()">Reconnect</button>`}
            <button type="button" class="btn btn-sm" onclick="openOrCreateLibraryVault()">Switch Vault…</button>
            <button type="button" class="btn btn-sm" onclick="stopUsingLibraryVault()">Stop Using Vault…</button>
          ` : (vs.supported ? `<button type="button" class="btn btn-sm active" onclick="openOrCreateLibraryVault()">Open or Create Vault…</button>` : "")}
        </div>
      </div>` : "";
  return `
    <div class="settings-section-title">Library Vault, Attachments &amp; Crop OCR</div>
    <div class="settings-card-group">
      ${vaultCard}
      ${info.storageMode === "vault" ? `
      <div class="settings-card-row" style="gap:12px;">
        <div style="min-width:0;flex:1;">
          <strong>Attachment Storage</strong>
          <div class="settings-card-sub">Inside the vault, in each text's folder. Drop PDFs or folders of page images there in ${window.__CJW_DESKTOP__ ? "Explorer" : "Finder"} and use <em>Manage Attachments → ↻ Scan Folder</em>.</div>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end;">
          <button type="button" class="btn btn-sm" onclick="revealLibrarySourcesRootInFinder()">${window.__CJW_DESKTOP__ ? "Show Vault in Explorer" : "Back Up All (.zip)"}</button>
        </div>
      </div>` : `
      <div class="settings-card-row" style="gap:12px;">
        <div style="min-width:0;flex:1;">
          <strong>Attachment Storage</strong>
          ${info.isDesktop && info.storageMode === "folder" ? `
          <div class="settings-card-sub"><strong style="color:var(--ink);">📁 ${info.isCustomRoot ? `Folder “${escapeHtml(info.folderName || "")}”` : "Library Sources (in the app's data folder)"}</strong> · ${info.permission === "granted" ? "connected" : `<span style="color:var(--scribe);">not found</span>`}</div>
          <div class="settings-card-sub" style="overflow-wrap:anywhere;">${escapeHtml(info.rootPath || "")}</div>
          <div class="settings-card-sub">Attachments are ordinary files in <code>&lt;Folder&gt;/&lt;Text Title&gt;/</code>, the same layout as the Mac app's <code>Library Sources</code>. You can keep them in another folder instead (for example one synced with OneDrive or Dropbox).</div>
          ` : info.storageMode === "folder" ? `
          <div class="settings-card-sub"><strong style="color:var(--ink);">📁 Folder “${escapeHtml(info.folderName || "")}”</strong> on this computer · ${info.permission === "granted" ? "connected" : `<span style="color:var(--scribe);">needs permission</span>`}</div>
          <div class="settings-card-sub">Attachments are ordinary files in <code>&lt;Folder&gt;/&lt;Text Title&gt;/</code> — the same layout as the Mac app's <code>Library Sources</code>. Back the folder up or sync it (iCloud Drive, Dropbox…) like any other. Choosing the Mac app's <code>Library Sources</code> folder lets both apps share the same files.</div>
          ` : `
          <div class="settings-card-sub"><strong style="color:var(--ink);">This browser</strong> · ${escapeHtml(info.fileCount != null ? `${info.fileCount} file(s)` : "")}${info.browserBytesText ? ` (${escapeHtml(info.browserBytesText)})` : ""}${info.quotaText ? ` · ~${escapeHtml(info.quotaText)} available` : ""}${info.persisted === false ? " · <span style=\"color:var(--scribe);\">browser may clear storage under pressure — keep .zip backups</span>" : ""}</div>
          <div class="settings-card-sub">${info.folderSupported
            ? "Recommended for large libraries: <strong>Use a Folder…</strong> keeps attachments as real files (in Chrome/Edge), outside the browser's storage limits. Existing attachments are moved into it."
            : "PDFs and scans stay privately in this browser (IndexedDB), not in the .json backup. Saving to a folder on disk needs Chrome or Edge."}</div>
          `}
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;${info.isDesktop ? "flex-direction:column;align-items:stretch;" : "flex-wrap:wrap;justify-content:flex-end;"}">
          ${info.isDesktop && info.storageMode === "folder" ? `
            <button type="button" class="btn btn-sm active" onclick="revealLibrarySourcesRootInFinder()">Show in Explorer</button>
            <button type="button" class="btn btn-sm" onclick="chooseCustomSourceLibraryRoot()">Change Folder…</button>
            ${info.isCustomRoot ? `<button type="button" class="btn btn-sm" onclick="resetDefaultSourceLibraryRoot()">Use Default Folder…</button>` : ""}
          ` : info.storageMode === "folder" ? `
            ${info.permission !== "granted" ? `<button type="button" class="btn btn-sm active" onclick="reconnectAttachmentsFolder()">Reconnect Folder</button>` : ""}
            <button type="button" class="btn btn-sm" onclick="chooseCustomSourceLibraryRoot()">Change Folder…</button>
            <button type="button" class="btn btn-sm" onclick="resetDefaultSourceLibraryRoot()">Use Browser Storage…</button>
          ` : `
            ${info.folderSupported ? `<button type="button" class="btn btn-sm active" onclick="chooseCustomSourceLibraryRoot()">Use a Folder…</button>` : ""}
          `}
          ${info.isDesktop ? "" : `<button type="button" class="btn btn-sm" onclick="revealLibrarySourcesRootInFinder()">Back Up All (.zip)</button>`}
          <button type="button" class="btn btn-sm" onclick="importAttachmentsBackupZip()">Restore .zip…</button>
        </div>
      </div>`}
      <div class="settings-card-row" style="gap:12px;">
        <div style="min-width:0;flex:1;">
          <strong>Default 🔍 Inspect Crop Model</strong>
          <div class="settings-card-sub">Model used when you drag a box in the Attachments Viewer (switch live in the Inspect banner or result popover). ${window.__CJW_DESKTOP__
            ? "Runs on your computer; your images never leave it. NDL Lite comes with the app; Custom v3 is loaded from its .onnx file."
            : "Runs on your computer via onnxruntime-web — the engine downloads once from a CDN; your images never leave the browser."}</div>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;flex-wrap:wrap;">
          <select class="sv-wit-select" style="min-width:170px;" onchange="setSourceInspectEngine(this.value, false)">
            <option value="v3" ${sourceViewerState.inspectEngine === "v3" ? "selected" : ""}>Fine-Tuned v3 (Custom)</option>
            <option value="ndl_base" ${sourceViewerState.inspectEngine === "ndl_base" ? "selected" : ""}>Original NDL Lite</option>
          </select>
          <button type="button" class="btn btn-sm" onclick="loadCropModelFiles(false)">Load .onnx Model(s)…</button>
        </div>
      </div>
      ${modelRow("v3", "1. Fine-Tuned v3 PARSeq (<code>koten-parseq-custom-v3.onnx</code>)", "Custom crop recognizer from Koten Crop OCR (24×384; single characters and short strips).", Boolean(pqSt.v3Available), pqSt.v3Meta)}
      ${modelRow("ndl_base", "2. Original NDL古典籍OCR-Lite PARSeq (<code>parseq-ndl-32x384-tiny-10.onnx</code>)", "Stock NDL Lite recognizer (32×384; kuzushiji + kaisho/kanbun). CC BY 4.0, National Diet Library.", Boolean(pqSt.ndlBaseAvailable), pqSt.ndlBaseMeta)}
      <div class="settings-card-row" style="gap:12px;">
        <div style="min-width:0;flex:1;">
          <strong>Saved Training Pairs (${savedPairs})</strong>
          <div class="settings-card-sub">Verified crops saved with <em>Save Pair</em>. Export as a <code>training_corrections</code> .zip (<code>crops/*.png</code> + <code>labels.jsonl</code>, same format as the Mac app) for Colab fine-tuning.</div>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm active" onclick="revealTrainingCorrectionsInFinder()" ${savedPairs ? "" : "disabled"}>Export Pairs (.zip)</button>
          <button type="button" class="btn btn-sm" onclick="clearSavedTrainingPairs()" ${savedPairs ? "" : "disabled"}>Clear…</button>
        </div>
      </div>
    </div>
  `;
};

window.chooseCustomSourceLibraryRoot = async function() {
  if (!nativeBridge.isAvailable) return;
  try {
    const res = await nativeBridge.invoke("sourceChooseRootFolder");
    if (res && res.changed) {
      await afterStorageLocationChanged(res);
      alert(`Attachments are now saved in the folder “${res.folderName}”${res.copied ? ` (${res.copied} file(s) moved in)` : ""}.${window.__CJW_DESKTOP__ ? "" : "\n\nChrome may ask for permission again in a new session — click “Reconnect Folder” when it does (choose “Allow on every visit” if offered)."}`);
    } else if (res) {
      sourceViewerState.libraryInfo = res;
      if (typeof renderSettingsModalBody === "function") renderSettingsModalBody();
    }
  } catch (err) {
    alert("Could not use that folder: " + ((err && err.message) || err));
  }
};

window.resetDefaultSourceLibraryRoot = async function() {
  if (!nativeBridge.isAvailable) return;
  try {
    const res = await nativeBridge.invoke("sourceResetRootFolder");
    if (res && res.changed) {
      await afterStorageLocationChanged(res);
      alert(window.__CJW_DESKTOP__
        ? `Attachments are stored in the app's own Library Sources folder again${res.copied ? ` (${res.copied} file(s) copied in)` : ""}. The other folder was left unchanged.`
        : `Attachments are stored in this browser again${res.copied ? ` (${res.copied} file(s) copied in)` : ""}. The folder was left unchanged.`);
    }
  } catch (err) {
    alert("Could not switch storage: " + ((err && err.message) || err));
  }
};

// ---- Library vault actions (Settings) -------------------------------------------
window.openOrCreateLibraryVault = async function() {
  if (!window.CJWVault) return;
  try {
    const res = await window.CJWVault.openOrCreateVault();
    if (!res || !res.changed) return;
    sourceViewerState.libraryInfo = await nativeBridge.invoke("sourceGetLibraryInfo");
    await afterStorageLocationChanged(sourceViewerState.libraryInfo);
    const vs = window.CJWVault.status();
    alert(res.created
      ? `Created the vault “${vs.name}” with ${res.texts} text(s)${res.attachmentsCopied ? ` and ${res.attachmentsCopied} attachment(s)` : ""}.${res.attachmentsMissing ? `\n\n${res.attachmentsMissing} attachment(s) could not be copied (their files weren't available) and will show “File needed”.` : ""}\n\nFrom now on the app opens this vault. In a new session, click “Open Vault” and choose Allow (or “Allow on every visit”).`
      : `Opened the vault “${vs.name}” (${res.texts} text(s)).`);
  } catch (err) {
    alert("Could not open or create the vault: " + ((err && err.message) || err));
  }
};

window.stopUsingLibraryVault = async function() {
  if (!window.CJWVault) return;
  const vs = window.CJWVault.status();
  if (!confirm(`Stop using the vault “${vs.name}”?\n\nThe library stays in this browser exactly as it is now, and attachments keep being read from the vault folder. Nothing in the folder is deleted; you can open the vault again any time.`)) return;
  try {
    await window.CJWVault.leaveVault();
    sourceViewerState.libraryInfo = await nativeBridge.invoke("sourceGetLibraryInfo");
    await afterStorageLocationChanged(sourceViewerState.libraryInfo);
  } catch (err) {
    alert("Could not leave the vault: " + ((err && err.message) || err));
  }
};

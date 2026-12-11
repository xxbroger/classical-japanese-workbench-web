// ============================================================================
// CLASSICAL JAPANESE WORKBENCH — IN-BROWSER PARSeq CROP RECOGNIZER (CORE)
// ----------------------------------------------------------------------------
// Pure-JS port of metom/parseq_crop_worker.py so the browser edition returns the
// same readings as the macOS app for the same crop pixels:
//   - Vertical strips (h > w) rotated 90° counter-clockwise (PIL.Image.ROTATE_90)
//   - Square-ish crops (0.72 <= h/w <= 1.18) in auto mode try both orientations and
//     prefer vertical unless horizontal beats it by > 0.08 confidence
//   - Pillow-exact antialiased BICUBIC resize (fixed-point, a = -0.5, support 2)
//   - RGB -> BGR, scale to [-1, 1], NCHW float32 (1, 3, H, W) — H/W read from model
//   - Greedy decode: token 0 = EOS, token k >= 1 = charlist[k - 1]
// Inference runs on onnxruntime-web (WASM, single-threaded so it works from file://).
// ============================================================================

(function () {
  "use strict";

  const PRECISION_BITS = 32 - 8 - 2; // Pillow Resample.c (8bpc)

  function bicubicFilter(x) {
    const a = -0.5;
    if (x < 0) x = -x;
    if (x < 1) return ((a + 2) * x - (a + 3)) * x * x + 1;
    if (x < 2) return (((x - 5) * x + 8) * x - 4) * a;
    return 0;
  }

  // Port of Pillow precompute_coeffs() + normalize_coeffs_8bpc()
  function precomputeCoeffs(inSize, outSize) {
    const support0 = 2.0;
    const scale = inSize / outSize;
    const filterscale = scale < 1 ? 1 : scale;
    const support = support0 * filterscale;
    const ksize = Math.ceil(support) * 2 + 1;
    const pre = new Float64Array(outSize * ksize);
    const bounds = new Int32Array(outSize * 2);
    for (let xx = 0; xx < outSize; xx++) {
      const center = (xx + 0.5) * scale;
      let ww = 0;
      const ss = 1 / filterscale;
      let xmin = Math.trunc(center - support + 0.5);
      if (xmin < 0) xmin = 0;
      let xmax = Math.trunc(center + support + 0.5);
      if (xmax > inSize) xmax = inSize;
      xmax -= xmin;
      const base = xx * ksize;
      for (let x = 0; x < xmax; x++) {
        const w = bicubicFilter((x + xmin - center + 0.5) * ss);
        pre[base + x] = w;
        ww += w;
      }
      for (let x = 0; x < xmax; x++) {
        if (ww !== 0) pre[base + x] /= ww;
      }
      bounds[xx * 2] = xmin;
      bounds[xx * 2 + 1] = xmax;
    }
    const kk = new Int32Array(outSize * ksize);
    const one = 1 << PRECISION_BITS;
    for (let i = 0; i < kk.length; i++) {
      const v = pre[i];
      kk[i] = v < 0 ? Math.trunc(-0.5 + v * one) : Math.trunc(0.5 + v * one);
    }
    return { ksize, bounds, kk };
  }

  function clip8(v) {
    if (v >= (1 << PRECISION_BITS) * 256) return 255;
    if (v <= 0) return 0;
    return Math.floor(v / (1 << PRECISION_BITS));
  }

  // src: RGB(A) bytes with `ch` channels per pixel. Returns RGB Uint8Array (3 ch).
  function pilResizeBicubic(src, w, h, ch, outW, outH) {
    const half = 1 << (PRECISION_BITS - 1);
    // Horizontal pass (only if width changes) -> tmp (w' x h, 3ch)
    let cur = src, curW = w, curCh = ch;
    if (outW !== w) {
      const { ksize, bounds, kk } = precomputeCoeffs(w, outW);
      const tmp = new Uint8Array(outW * h * 3);
      for (let y = 0; y < h; y++) {
        const rowIn = y * w * ch;
        const rowOut = y * outW * 3;
        for (let xx = 0; xx < outW; xx++) {
          const xmin = bounds[xx * 2], xmax = bounds[xx * 2 + 1], kb = xx * ksize;
          let s0 = half, s1 = half, s2 = half;
          for (let x = 0; x < xmax; x++) {
            const k = kk[kb + x];
            const p = rowIn + (x + xmin) * ch;
            s0 += src[p] * k; s1 += src[p + 1] * k; s2 += src[p + 2] * k;
          }
          const o = rowOut + xx * 3;
          tmp[o] = clip8(s0); tmp[o + 1] = clip8(s1); tmp[o + 2] = clip8(s2);
        }
      }
      cur = tmp; curW = outW; curCh = 3;
    }
    if (outH === h) {
      if (curCh === 3) return cur;
      const out = new Uint8Array(curW * h * 3);
      for (let i = 0, j = 0; i < curW * h; i++, j += curCh) {
        out[i * 3] = cur[j]; out[i * 3 + 1] = cur[j + 1]; out[i * 3 + 2] = cur[j + 2];
      }
      return out;
    }
    // Vertical pass
    const { ksize, bounds, kk } = precomputeCoeffs(h, outH);
    const out = new Uint8Array(curW * outH * 3);
    for (let yy = 0; yy < outH; yy++) {
      const ymin = bounds[yy * 2], ymax = bounds[yy * 2 + 1], kb = yy * ksize;
      for (let x = 0; x < curW; x++) {
        let s0 = half, s1 = half, s2 = half;
        for (let y = 0; y < ymax; y++) {
          const k = kk[kb + y];
          const p = ((y + ymin) * curW + x) * curCh;
          s0 += cur[p] * k; s1 += cur[p + 1] * k; s2 += cur[p + 2] * k;
        }
        const o = (yy * curW + x) * 3;
        out[o] = clip8(s0); out[o + 1] = clip8(s1); out[o + 2] = clip8(s2);
      }
    }
    return out;
  }

  // PIL Image.ROTATE_90 (counter-clockwise). Input RGBA/RGB `ch` channels; output same ch.
  function rotateCCW90(src, w, h, ch) {
    const out = new Uint8Array(w * h * ch);
    const ow = h; // output width = input height
    for (let oy = 0; oy < w; oy++) {
      const sx = w - 1 - oy;
      for (let ox = 0; ox < ow; ox++) {
        const sp = (ox * w + sx) * ch;
        const op = (oy * ow + ox) * ch;
        for (let c = 0; c < ch; c++) out[op + c] = src[sp + c];
      }
    }
    return { data: out, w: h, h: w };
  }

  function preprocess(rgba, w, h, ch, rotateCcw, inH, inW) {
    let data = rgba, cw = w, chh = h;
    if (rotateCcw) {
      const r = rotateCCW90(rgba, w, h, ch);
      data = r.data; cw = r.w; chh = r.h;
    }
    const rgb = pilResizeBicubic(data, cw, chh, ch, inW, inH);
    const plane = inH * inW;
    const t = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      // BGR order: channel 0 = B, 1 = G, 2 = R
      t[i] = (rgb[i * 3 + 2] / 255 - 0.5) * 2;
      t[plane + i] = (rgb[i * 3 + 1] / 255 - 0.5) * 2;
      t[2 * plane + i] = (rgb[i * 3] / 255 - 0.5) * 2;
    }
    return t;
  }

  function decodeLogits(logits, seqLen, vocab, charlist, topK) {
    const probs = new Float64Array(seqLen * vocab);
    for (let s = 0; s < seqLen; s++) {
      const off = s * vocab;
      let mx = -Infinity;
      for (let v = 0; v < vocab; v++) if (logits[off + v] > mx) mx = logits[off + v];
      let sum = 0;
      for (let v = 0; v < vocab; v++) { const e = Math.exp(logits[off + v] - mx); probs[off + v] = e; sum += e; }
      for (let v = 0; v < vocab; v++) probs[off + v] /= sum;
    }
    const chars = [];
    const chosen = [];
    for (let s = 0; s < seqLen; s++) {
      const off = s * vocab;
      let best = 0, bp = -1;
      for (let v = 0; v < vocab; v++) if (probs[off + v] > bp) { bp = probs[off + v]; best = v; }
      if (best === 0) break;
      const idx = best - 1;
      if (idx >= 0 && idx < charlist.length) { chars.push(charlist[idx]); chosen.push(bp); }
    }
    const text = chars.join("");
    const confidence = chosen.length ? chosen.reduce((a, b) => a * b, 1) : 0;
    const candidates = [];
    if (chars.length <= 1 && seqLen > 0 && topK > 0) {
      const n = Math.min(charlist.length, vocab - 1);
      const idxs = [];
      for (let i = 0; i < n; i++) idxs.push(i);
      idxs.sort((a, b) => probs[1 + b] - probs[1 + a]);
      for (const i of idxs.slice(0, Math.min(topK, n))) {
        const c = charlist[i];
        const cp = c.codePointAt(0);
        candidates.push({
          char: c,
          prob: Math.round(probs[1 + i] * 1e6) / 1e6,
          codepoint: Array.from(c).length === 1 ? "U+" + cp.toString(16).toUpperCase().padStart(4, "0") : ""
        });
      }
    }
    return { text, confidence, candidates };
  }

  async function runOnce(engine, rgba, w, h, ch, rotateCcw, topK) {
    const ort = engine.ort;
    const tensorData = preprocess(rgba, w, h, ch, rotateCcw, engine.inputHeight, engine.inputWidth);
    const tensor = new ort.Tensor("float32", tensorData, [1, 3, engine.inputHeight, engine.inputWidth]);
    const feeds = {};
    feeds[engine.inputName] = tensor;
    const out = await engine.session.run(feeds);
    const o = out[engine.outputName];
    const dims = o.dims;
    const res = decodeLogits(o.data, dims[1], dims[2], engine.charlist, topK);
    if (typeof o.dispose === "function") o.dispose();
    return res;
  }

  // Mirrors ParseqCropEngine.recognize(); `rgba` = Uint8(Clamped)Array with `ch` channels.
  async function recognize(engine, rgba, w, h, opts) {
    const ch = (opts && opts.channels) || 4;
    const orientation = String((opts && opts.orientation) || "auto").toLowerCase();
    const topK = (opts && Number.isFinite(opts.topK)) ? opts.topK : 6;
    const t0 = performance.now();
    const ratio = h / Math.max(w, 1);
    let r, chosen;
    if (orientation === "vertical") {
      r = await runOnce(engine, rgba, w, h, ch, true, topK); chosen = "vertical";
    } else if (orientation === "horizontal") {
      r = await runOnce(engine, rgba, w, h, ch, false, topK); chosen = "horizontal";
    } else if (ratio >= 0.72 && ratio <= 1.18) {
      const v = await runOnce(engine, rgba, w, h, ch, true, topK);
      const hz = await runOnce(engine, rgba, w, h, ch, false, topK);
      if (hz.confidence > v.confidence + 0.08) { r = hz; chosen = "horizontal"; }
      else { r = v; chosen = "vertical"; }
    } else if (h > w) {
      r = await runOnce(engine, rgba, w, h, ch, true, topK); chosen = "vertical";
    } else {
      r = await runOnce(engine, rgba, w, h, ch, false, topK); chosen = "horizontal";
    }
    return {
      ok: true,
      engine: "parseq-ndl-koten",
      elapsedMs: Math.round(performance.now() - t0),
      text: r.text,
      confidence: Math.round(r.confidence * 1e4) / 1e4,
      charCount: Array.from(r.text).length,
      orientation: chosen,
      cropSize: { w, h },
      candidates: r.candidates
    };
  }

  async function createEngine(ort, modelBytes, charlist) {
    const session = await ort.InferenceSession.create(modelBytes, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all"
    });
    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];
    let inputHeight = 32, inputWidth = 384;
    try {
      const meta = session.inputMetadata && session.inputMetadata[0];
      const shape = meta && (meta.shape || meta.dims);
      if (Array.isArray(shape) && shape.length >= 4) {
        if (Number.isInteger(shape[2])) inputHeight = shape[2];
        if (Number.isInteger(shape[3])) inputWidth = shape[3];
      }
    } catch (_) {}
    return { ort, session, inputName, outputName, inputHeight, inputWidth, charlist };
  }

  // Reads the fixed input H×W straight from the ONNX protobuf so a model can be
  // identified (24×384 custom v3 vs 32×384 NDL) before creating a session.
  function sniffOnnxInputShape(bytes) {
    try {
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const limit = u8.length;
      const readVarint = (pos) => {
        let res = 0, shift = 0, b;
        do { b = u8[pos++]; res += (b & 0x7f) * Math.pow(2, shift); shift += 7; } while (b & 0x80 && pos < limit);
        return [res, pos];
      };
      // Walk ModelProto: field 7 = graph (length-delimited)
      let pos = 0;
      while (pos < limit) {
        const [key, p1] = readVarint(pos); pos = p1;
        const field = Math.floor(key / 8), wt = key & 7;
        if (wt === 0) { pos = readVarint(pos)[1]; continue; }
        if (wt === 1) { pos += 8; continue; }
        if (wt === 5) { pos += 4; continue; }
        if (wt !== 2) return null;
        const [len, p2] = readVarint(pos); pos = p2;
        if (field === 7) {
          const gEnd = pos + len;
          let gp = pos;
          while (gp < gEnd) {
            const [gk, q1] = readVarint(gp); gp = q1;
            const gf = Math.floor(gk / 8), gwt = gk & 7;
            if (gwt === 0) { gp = readVarint(gp)[1]; continue; }
            if (gwt === 1) { gp += 8; continue; }
            if (gwt === 5) { gp += 4; continue; }
            const [glen, q2] = readVarint(gp); gp = q2;
            if (gf === 11) { // graph.input ValueInfoProto
              const dims = [];
              const scan = (s, e, depth) => {
                let sp = s;
                while (sp < e) {
                  const [k, r1] = readVarint(sp); sp = r1;
                  const f = Math.floor(k / 8), t = k & 7;
                  if (t === 0) { const [v, r2] = readVarint(sp); sp = r2; if (depth === "dim" && f === 1) dims.push(v); continue; }
                  if (t === 1) { sp += 8; continue; }
                  if (t === 5) { sp += 4; continue; }
                  const [l, r3] = readVarint(sp); sp = r3;
                  // ValueInfo.type(2) -> TypeProto.tensor_type(1) -> shape(2) -> dim(1) -> dim_value(1)
                  if (depth === "vi" && f === 2) scan(sp, sp + l, "type");
                  else if (depth === "type" && f === 1) scan(sp, sp + l, "tensor");
                  else if (depth === "tensor" && f === 2) scan(sp, sp + l, "shape");
                  else if (depth === "shape" && f === 1) scan(sp, sp + l, "dim");
                  sp += l;
                }
              };
              scan(gp, gp + glen, "vi");
              if (dims.length >= 4) return { height: dims[2], width: dims[3] };
            }
            gp += glen;
          }
          return null;
        }
        pos += len;
      }
    } catch (_) {}
    return null;
  }

  window.CJWParseqCore = {
    pilResizeBicubic,
    rotateCCW90,
    preprocess,
    decodeLogits,
    recognize,
    createEngine,
    sniffOnnxInputShape
  };
})();

// ============================================================================
// CLASSICAL JAPANESE WORKBENCH — IN-BROWSER MDICT (.MDX / .MDD) ENGINE
// ----------------------------------------------------------------------------
// Pure-JS, strictly read-only MDict v1.2 / v2.0 reader with:
//   - On-demand File.slice() binary reads (opens multi-hundred-MB dicts in ms)
//   - RIPEMD-128 key-block decryption (Encrypted="2")
//   - Native DecompressionStream("deflate") + pure-JS RFC1951 & LZO1X fallbacks
//   - Full KanjiNormalizer (旧字体/異体字/CJK compatibility/歴史的仮名遣い)
//   - Persistent IndexedDB storage (FileSystemDirectoryHandle + File Blobs)
//   - Self-contained srcdoc HTML wrapping (inlined CSS + data: URI .mdd assets)
// ============================================================================

(function () {
  "use strict";

  // --------------------------------------------------------------------------
  // 1. PURE-JS RIPEMD-128 (FOR MDICT ENCRYPTED="2" KEY-BLOCK INFO)
  // --------------------------------------------------------------------------
  const R1 = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    7, 4, 13, 1, 10, 6, 15, 3, 12, 0, 9, 5, 2, 14, 11, 8,
    3, 10, 14, 4, 9, 15, 8, 1, 2, 7, 0, 6, 13, 11, 5, 12,
    1, 9, 11, 10, 0, 8, 12, 4, 13, 3, 7, 15, 14, 5, 6, 2
  ];
  const R2 = [
    5, 14, 7, 0, 9, 2, 11, 4, 13, 6, 15, 8, 1, 10, 3, 12,
    6, 11, 3, 7, 0, 13, 5, 10, 14, 15, 8, 12, 4, 9, 1, 2,
    15, 5, 1, 3, 7, 14, 6, 9, 11, 8, 12, 2, 10, 0, 4, 13,
    8, 6, 4, 1, 3, 11, 15, 0, 5, 12, 2, 13, 9, 7, 10, 14
  ];
  const S1 = [
    11, 14, 15, 12, 5, 8, 7, 9, 11, 13, 14, 15, 6, 7, 9, 8,
    7, 6, 8, 13, 11, 9, 7, 15, 7, 12, 15, 9, 11, 7, 13, 12,
    11, 13, 6, 7, 14, 9, 13, 15, 14, 8, 13, 6, 5, 12, 7, 5,
    11, 12, 14, 15, 14, 15, 9, 8, 9, 14, 5, 6, 8, 6, 5, 12
  ];
  const S2 = [
    8, 9, 9, 11, 13, 15, 15, 5, 7, 7, 8, 11, 14, 14, 12, 6,
    9, 13, 15, 7, 12, 8, 9, 11, 7, 7, 12, 7, 6, 15, 13, 11,
    9, 7, 15, 11, 8, 6, 6, 14, 12, 13, 5, 14, 13, 13, 7, 5,
    15, 5, 8, 11, 14, 14, 6, 14, 6, 9, 12, 9, 12, 5, 15, 8
  ];

  function rol32(x, n) {
    return ((x << n) | (x >>> (32 - n))) >>> 0;
  }

  function ripemd128(inputBytes) {
    const bitLenLo = (inputBytes.length * 8) >>> 0;
    const bitLenHi = Math.floor((inputBytes.length * 8) / 0x100000000) >>> 0;
    const padLen = ((56 - ((inputBytes.length + 1) % 64)) + 64) % 64;
    const msg = new Uint8Array(inputBytes.length + 1 + padLen + 8);
    msg.set(inputBytes, 0);
    msg[inputBytes.length] = 0x80;
    const dv = new DataView(msg.buffer);
    dv.setUint32(msg.length - 8, bitLenLo, true);
    dv.setUint32(msg.length - 4, bitLenHi, true);

    let h0 = 0x67452301;
    let h1 = 0xefcdab89;
    let h2 = 0x98badcfe;
    let h3 = 0x10325476;
    const x = new Uint32Array(16);

    for (let offset = 0; offset < msg.length; offset += 64) {
      for (let i = 0; i < 16; i++) {
        x[i] = dv.getUint32(offset + i * 4, true);
      }
      let a1 = h0, b1 = h1, c1 = h2, d1 = h3;
      let a2 = h0, b2 = h1, c2 = h2, d2 = h3;

      for (let j = 0; j < 64; j++) {
        let f1, k1, f2, k2;
        if (j < 16) {
          f1 = (b1 ^ c1 ^ d1) >>> 0; k1 = 0x00000000;
          f2 = ((b2 & d2) | (c2 & (~d2))) >>> 0; k2 = 0x50a28be6;
        } else if (j < 32) {
          f1 = ((b1 & c1) | ((~b1) & d1)) >>> 0; k1 = 0x5a827999;
          f2 = ((b2 | (~c2)) ^ d2) >>> 0; k2 = 0x5c4dd124;
        } else if (j < 48) {
          f1 = ((b1 | (~c1)) ^ d1) >>> 0; k1 = 0x6ed9eba1;
          f2 = ((b2 & c2) | ((~b2) & d2)) >>> 0; k2 = 0x6d703ef3;
        } else {
          f1 = ((b1 & d1) | (c1 & (~d1))) >>> 0; k1 = 0x8f1bbcdc;
          f2 = (b2 ^ c2 ^ d2) >>> 0; k2 = 0x00000000;
        }
        const t1 = rol32((a1 + f1 + x[R1[j]] + k1) >>> 0, S1[j]);
        a1 = d1; d1 = c1; c1 = b1; b1 = t1;

        const t2 = rol32((a2 + f2 + x[R2[j]] + k2) >>> 0, S2[j]);
        a2 = d2; d2 = c2; c2 = b2; b2 = t2;
      }

      const t = (h1 + c1 + d2) >>> 0;
      h1 = (h2 + d1 + a2) >>> 0;
      h2 = (h3 + a1 + b2) >>> 0;
      h3 = (h0 + b1 + c2) >>> 0;
      h0 = t;
    }

    const out = new Uint8Array(16);
    const outDv = new DataView(out.buffer);
    outDv.setUint32(0, h0, true);
    outDv.setUint32(4, h1, true);
    outDv.setUint32(8, h2, true);
    outDv.setUint32(12, h3, true);
    return out;
  }

  function decryptKeyBlockInfo(raw) {
    if (raw.length < 8) return raw;
    const seed = new Uint8Array(8);
    seed.set(raw.subarray(4, 8), 0);
    seed[4] = 0x95;
    seed[5] = 0x36;
    seed[6] = 0x00;
    seed[7] = 0x00;
    const key = ripemd128(seed);

    const out = new Uint8Array(raw);
    let prev = 0x36;
    for (let i = 8; i < out.length; i++) {
      const idx = i - 8;
      const orig = out[i];
      let b = ((orig >>> 4) | ((orig << 4) & 0xff)) & 0xff;
      b = (b ^ prev ^ (idx & 0xff) ^ key[idx % key.length]) & 0xff;
      prev = orig;
      out[i] = b;
    }
    return out;
  }

  // --------------------------------------------------------------------------
  // 2. DECOMPRESSION: ZLIB (NATIVE STREAM + PURE-JS FALLBACK) & LZO1X
  // --------------------------------------------------------------------------

  // Pure-JS RFC 1951 raw DEFLATE fallback for resilience on malformed trailers
  const FIXED_LIT_TABLE = (() => {
    const lengths = new Uint8Array(288);
    for (let i = 0; i <= 143; i++) lengths[i] = 8;
    for (let i = 144; i <= 255; i++) lengths[i] = 9;
    for (let i = 256; i <= 279; i++) lengths[i] = 7;
    for (let i = 280; i <= 287; i++) lengths[i] = 8;
    return buildHuffman(lengths);
  })();

  const FIXED_DIST_TABLE = (() => {
    const lengths = new Uint8Array(32);
    lengths.fill(5);
    return buildHuffman(lengths);
  })();

  const LEN_BASE = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
    35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258
  ];
  const LEN_EXTRA = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
    3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0
  ];
  const DIST_BASE = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
    257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577
  ];
  const DIST_EXTRA = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
    7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13
  ];
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  function buildHuffman(lengths) {
    let maxBits = 0;
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] > maxBits) maxBits = lengths[i];
    }
    if (maxBits === 0) return { maxBits: 1, table: new Int32Array(2) };
    const blCount = new Int32Array(maxBits + 1);
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] > 0) blCount[lengths[i]]++;
    }
    const nextCode = new Int32Array(maxBits + 1);
    let code = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      code = (code + blCount[bits - 1]) << 1;
      nextCode[bits] = code;
    }
    const size = 1 << maxBits;
    const table = new Int32Array(size);
    table.fill(-1);
    for (let sym = 0; sym < lengths.length; sym++) {
      const len = lengths[sym];
      if (len === 0) continue;
      const c = nextCode[len]++;
      // Reverse bit order for LSB-first lookup
      let rev = 0;
      for (let b = 0; b < len; b++) {
        rev = (rev << 1) | ((c >>> b) & 1);
      }
      const step = 1 << len;
      const packed = (sym << 8) | len;
      for (let idx = rev; idx < size; idx += step) {
        table[idx] = packed;
      }
    }
    return { maxBits, table };
  }

  function inflateRawJS(src, expectedSize) {
    let out = new Uint8Array(Math.max(expectedSize || 0, src.length * 3, 4096));
    let outPos = 0;
    let bitBuf = 0;
    let bitCnt = 0;
    let srcPos = 0;

    const ensureOut = (need) => {
      if (outPos + need <= out.length) return;
      let nextLen = out.length * 2;
      while (nextLen < outPos + need) nextLen *= 2;
      const grown = new Uint8Array(nextLen);
      grown.set(out.subarray(0, outPos));
      out = grown;
    };

    const bits = (n) => {
      while (bitCnt < n) {
        bitBuf |= (srcPos < src.length ? src[srcPos++] : 0) << bitCnt;
        bitCnt += 8;
      }
      const val = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n;
      bitCnt -= n;
      return val;
    };

    const decodeSym = (huff) => {
      while (bitCnt < huff.maxBits) {
        bitBuf |= (srcPos < src.length ? src[srcPos++] : 0) << bitCnt;
        bitCnt += 8;
      }
      const packed = huff.table[bitBuf & ((1 << huff.maxBits) - 1)];
      if (packed < 0) throw new Error("Invalid DEFLATE Huffman symbol");
      const len = packed & 0xff;
      bitBuf >>>= len;
      bitCnt -= len;
      return packed >>> 8;
    };

    let bfinal = 0;
    while (!bfinal) {
      bfinal = bits(1);
      const btype = bits(2);
      if (btype === 0) {
        bitBuf = 0;
        bitCnt = 0;
        if (srcPos + 4 > src.length) throw new Error("Truncated uncompressed DEFLATE block");
        const len = src[srcPos] | (src[srcPos + 1] << 8);
        srcPos += 4;
        ensureOut(len);
        out.set(src.subarray(srcPos, srcPos + len), outPos);
        srcPos += len;
        outPos += len;
      } else if (btype === 1 || btype === 2) {
        let litHuff = FIXED_LIT_TABLE;
        let distHuff = FIXED_DIST_TABLE;
        if (btype === 2) {
          const hlit = bits(5) + 257;
          const hdist = bits(5) + 1;
          const hclen = bits(4) + 4;
          const clLens = new Uint8Array(19);
          for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = bits(3);
          const clHuff = buildHuffman(clLens);
          const allLens = new Uint8Array(hlit + hdist);
          let idx = 0;
          while (idx < allLens.length) {
            const s = decodeSym(clHuff);
            if (s < 16) {
              allLens[idx++] = s;
            } else if (s === 16) {
              const rep = bits(2) + 3;
              const prev = idx > 0 ? allLens[idx - 1] : 0;
              for (let r = 0; r < rep; r++) allLens[idx++] = prev;
            } else if (s === 17) {
              const rep = bits(3) + 3;
              for (let r = 0; r < rep; r++) allLens[idx++] = 0;
            } else {
              const rep = bits(7) + 11;
              for (let r = 0; r < rep; r++) allLens[idx++] = 0;
            }
          }
          litHuff = buildHuffman(allLens.subarray(0, hlit));
          distHuff = buildHuffman(allLens.subarray(hlit));
        }

        while (true) {
          const sym = decodeSym(litHuff);
          if (sym < 256) {
            if (outPos >= out.length) ensureOut(4096);
            out[outPos++] = sym;
          } else if (sym === 256) {
            break;
          } else {
            const lIdx = sym - 257;
            const length = LEN_BASE[lIdx] + (LEN_EXTRA[lIdx] ? bits(LEN_EXTRA[lIdx]) : 0);
            const dSym = decodeSym(distHuff);
            const dist = DIST_BASE[dSym] + (DIST_EXTRA[dSym] ? bits(DIST_EXTRA[dSym]) : 0);
            ensureOut(length);
            let copySrc = outPos - dist;
            for (let k = 0; k < length; k++) {
              out[outPos++] = out[copySrc++];
            }
          }
        }
      } else {
        throw new Error("Invalid DEFLATE block type 3");
      }
    }
    return out.subarray(0, outPos);
  }

  async function inflateZlibBytes(zlibPayload, expectedSize) {
    if (typeof DecompressionStream !== "undefined") {
      try {
        const ds = new DecompressionStream("deflate");
        const writer = ds.writable.getWriter();
        writer.write(zlibPayload).catch(() => {});
        writer.close().catch(() => {});
        const reader = ds.readable.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const { value, done } = await reader.read();
          if (value && value.byteLength) {
            chunks.push(value);
            total += value.byteLength;
          }
          if (done) break;
        }
        if (chunks.length === 1) return chunks[0];
        const merged = new Uint8Array(total);
        let p = 0;
        for (const c of chunks) {
          merged.set(c, p);
          p += c.byteLength;
        }
        return merged;
      } catch (_) {
        // Fallback to pure-JS raw inflate below
      }
    }
    // Strip 2-byte RFC 1950 zlib header (+ optional 4-byte FDICT if bit 5 is set)
    const flg = zlibPayload.length > 1 ? zlibPayload[1] : 0;
    const hdrSkip = (flg & 0x20) ? 6 : 2;
    return inflateRawJS(zlibPayload.subarray(hdrSkip), expectedSize);
  }

  // Pure-JS LZO1X-1 decompressor for older MDict compType === 1 dictionaries
  function decompressLZO1X(src, expectedSize) {
    let out = new Uint8Array(Math.max(expectedSize || 0, src.length * 3, 4096));
    let ip = 0;
    let op = 0;
    let t = src[ip++];

    const ensureOut = (need) => {
      if (op + need <= out.length) return;
      let nextLen = out.length * 2;
      while (nextLen < op + need) nextLen *= 2;
      const grown = new Uint8Array(nextLen);
      grown.set(out.subarray(0, op));
      out = grown;
    };

    const copyMatch = (mPos, len) => {
      ensureOut(len);
      for (let i = 0; i < len; i++) out[op++] = out[mPos++];
    };

    let skipFirstLiteral = false;
    if (t > 17) {
      t -= 17;
      ensureOut(t);
      while (t-- > 0) out[op++] = src[ip++];
      t = src[ip++];
      skipFirstLiteral = true;
    }

    outer: while (ip <= src.length) {
      if (!skipFirstLiteral) {
        if (t < 16) {
          if (t === 0) {
            while (src[ip] === 0) { t += 255; ip++; }
            t += 15 + src[ip++];
          }
          const n = t + 3;
          ensureOut(n);
          for (let i = 0; i < n; i++) out[op++] = src[ip++];
          t = src[ip++];
          if (t < 16) {
            const mPos = op - (1 + 0x0800) - (t >> 2) - (src[ip++] << 2);
            copyMatch(mPos, 3);
            t = src[ip - 2] & 3;
            if (t === 0) continue outer;
            ensureOut(t);
            for (let i = 0; i < t; i++) out[op++] = src[ip++];
            t = src[ip++];
          }
        }
      }
      skipFirstLiteral = false;

      while (true) {
        let mPos, mLen;
        if (t >= 64) {
          mPos = op - 1 - ((t >> 2) & 7) - (src[ip++] << 3);
          mLen = (t >> 5) + 1;
        } else if (t >= 32) {
          t &= 31;
          if (t === 0) {
            while (src[ip] === 0) { t += 255; ip++; }
            t += 31 + src[ip++];
          }
          mPos = op - 1 - (src[ip] >> 2) - (src[ip + 1] << 6);
          ip += 2;
          mLen = t + 2;
        } else if (t >= 16) {
          mPos = op - ((t & 8) << 11);
          t &= 7;
          if (t === 0) {
            while (src[ip] === 0) { t += 255; ip++; }
            t += 7 + src[ip++];
          }
          mPos -= (src[ip] >> 2) + (src[ip + 1] << 6);
          ip += 2;
          if (mPos === op) break outer; // EOF marker
          mPos -= 0x4000;
          mLen = t + 2;
        } else {
          mPos = op - 1 - (t >> 2) - (src[ip++] << 2);
          copyMatch(mPos, 2);
          t = src[ip - 2] & 3;
          if (t === 0) { t = src[ip++]; continue outer; }
          ensureOut(t);
          for (let i = 0; i < t; i++) out[op++] = src[ip++];
          t = src[ip++];
          continue;
        }
        copyMatch(mPos, mLen);
        const lit = src[ip - 2] & 3;
        if (lit === 0) {
          t = src[ip++];
          continue outer;
        }
        ensureOut(lit);
        for (let i = 0; i < lit; i++) out[op++] = src[ip++];
        t = src[ip++];
      }
    }
    return out.subarray(0, op);
  }

  async function decompressMDictBlock(rawBytes, expectedSize) {
    if (rawBytes.byteLength < 8) {
      throw new Error("Compressed MDict block too small");
    }
    const compType = rawBytes[0];
    const payload = rawBytes.subarray(8);
    if (compType === 0) return payload;
    if (compType === 1) return decompressLZO1X(payload, expectedSize);
    if (compType === 2) return inflateZlibBytes(payload, expectedSize);
    throw new Error(`Unsupported MDict compression type: ${compType}`);
  }

  // --------------------------------------------------------------------------
  // 3. KANJI & HISTORICAL KANA NORMALIZER (PORTED FROM KanjiNormalizer.swift)
  // --------------------------------------------------------------------------

  const KYUJITAI_TO_SHINJITAI = {
    "亞":"亜","惡":"悪","壓":"圧","圍":"囲","爲":"為","醫":"医","壹":"壱","稻":"稲","飮":"飲","隱":"隠",
    "營":"営","榮":"栄","衞":"衛","驛":"駅","悅":"悦","閱":"閲","圓":"円","緣":"縁","艷":"艶","鹽":"塩",
    "奧":"奥","應":"応","橫":"横","歐":"欧","毆":"殴","黃":"黄","溫":"温","穩":"穏","焰":"炎","燄":"炎",
    "假":"仮","價":"価","畫":"画","會":"会","壞":"壊","懷":"懐","繪":"絵","擴":"拡","殼":"殻","覺":"覚",
    "學":"学","嶽":"岳","樂":"楽","勸":"勧","卷":"巻","歡":"歓","罐":"缶","觀":"観","關":"関","陷":"陥",
    "顏":"顔","歸":"帰","氣":"気","龜":"亀","僞":"偽","戲":"戯","犧":"犠","舊":"旧","據":"拠","擧":"挙",
    "虛":"虚","峽":"峡","挾":"挟","狹":"狭","鄕":"郷","曉":"暁","區":"区","驅":"駆","勳":"勲","薰":"薫",
    "徑":"径","惠":"恵","溪":"渓","經":"経","繼":"継","莖":"茎","螢":"蛍","輕":"軽","鷄":"鶏","雞":"鶏",
    "藝":"芸","擊":"撃","缺":"欠","儉":"倹","劍":"剣","劔":"剣","圈":"圏","檢":"検","權":"権","獻":"献",
    "縣":"県","險":"険","顯":"顕","驗":"験","嚴":"厳","效":"効","廣":"広","恆":"恒","鑛":"鉱","號":"号",
    "國":"国","黑":"黒","旣":"既","敎":"教","恠":"怪","屆":"届","碎":"砕","濟":"済","齋":"斎","劑":"剤",
    "櫻":"桜","雜":"雑","參":"参","慘":"惨","棧":"桟","蠶":"蚕","贊":"賛","讚":"賛","殘":"残","絲":"糸",
    "齒":"歯","兒":"児","辭":"辞","濕":"湿","實":"実","寫":"写","釋":"釈","壽":"寿","收":"収","從":"従",
    "澁":"渋","獸":"獣","縱":"縦","肅":"粛","處":"処","敍":"叙","敘":"叙","將":"将","稱":"称","燒":"焼",
    "證":"証","乘":"乗","剩":"剰","壤":"壌","孃":"嬢","條":"条","淨":"浄","狀":"状","疊":"畳","讓":"譲",
    "釀":"醸","囑":"嘱","觸":"触","寢":"寝","愼":"慎","晉":"晋","眞":"真","盡":"尽","圖":"図","粹":"粋",
    "醉":"酔","穗":"穂","隨":"随","髓":"髄","數":"数","樞":"枢","瀨":"瀬","聲":"声","靜":"静","齊":"斉",
    "攝":"摂","竊":"窃","專":"専","戰":"戦","淺":"浅","潛":"潜","纖":"繊","踐":"践","錢":"銭","禪":"禅",
    "雙":"双","壯":"壮","搜":"捜","插":"挿","巢":"巣","爭":"争","瘦":"痩","總":"総","莊":"荘","裝":"装",
    "騷":"騒","增":"増","憎":"憎","臟":"臓","藏":"蔵","屬":"属","續":"続","舍":"舎","咒":"呪","聰":"聡",
    "墮":"堕","體":"体","對":"対","帶":"帯","滯":"滞","臺":"台","瀧":"滝","擇":"択","澤":"沢","單":"単",
    "擔":"担","膽":"胆","團":"団","彈":"弾","斷":"断","癡":"痴","遲":"遅","晝":"昼","蟲":"虫","鑄":"鋳",
    "廳":"庁","徵":"徴","聽":"聴","鎭":"鎮","遞":"逓","鐵":"鉄","轉":"転","點":"点","傳":"伝","黨":"党",
    "盜":"盗","燈":"灯","當":"当","鬪":"闘","獨":"独","讀":"読","德":"徳","敕":"勅","顚":"顛","繩":"縄",
    "貳":"弐","惱":"悩","腦":"脳","霸":"覇","廢":"廃","拜":"拝","賣":"売","麥":"麦","發":"発","髮":"髪",
    "拔":"抜","蠻":"蛮","祕":"秘","濱":"浜","拂":"払","佛":"仏","變":"変","邊":"辺","邉":"辺","辨":"弁",
    "瓣":"弁","辯":"弁","舖":"舗","步":"歩","寶":"宝","豐":"豊","沒":"没","飜":"翻","晚":"晩","戶":"戸",
    "每":"毎","戾":"戻","竝":"並","萬":"万","滿":"満","默":"黙","彌":"弥","藥":"薬","譯":"訳","豫":"予",
    "餘":"余","與":"与","譽":"誉","搖":"揺","樣":"様","謠":"謡","來":"来","賴":"頼","亂":"乱","覽":"覧",
    "畧":"略","龍":"竜","兩":"両","獵":"猟","綠":"緑","淚":"涙","壘":"塁","勵":"励","禮":"礼","隸":"隷",
    "靈":"霊","齡":"齢","戀":"恋","爐":"炉","勞":"労","樓":"楼","祿":"禄","錄":"録","灣":"湾","曆":"暦",
    "裡":"裏","弌":"一","弍":"二","﨑":"崎","髙":"高","濵":"浜"
  };

  const HIST_KANA_PAIRS = [
    ["ゐ", "い"], ["ゑ", "え"],
    ["くわ", "か"], ["ぐわ", "が"],
    ["あう", "おう"], ["かう", "こう"], ["がう", "ごう"],
    ["さう", "そう"], ["ざう", "ぞう"], ["たう", "とう"], ["だう", "どう"],
    ["なう", "のう"], ["はう", "ほう"], ["ばう", "ぼう"], ["ぱう", "ぽう"],
    ["まう", "もう"], ["やう", "よう"], ["らう", "ろう"], ["わう", "おう"],
    ["いう", "ゆう"], ["きう", "きゅう"], ["しう", "しゅう"], ["ちう", "ちゅう"],
    ["にう", "にゅう"], ["ひう", "ひゅう"], ["みう", "みゅう"], ["りう", "りゅう"],
    ["えう", "よう"], ["けう", "きょう"], ["せう", "しょう"], ["てう", "ちょう"],
    ["ねう", "にょう"], ["へう", "ひょう"], ["めう", "みょう"], ["れう", "りょう"],
    ["てふ", "ちょう"], ["けふ", "きょう"], ["せふ", "しょう"], ["ねふ", "にょう"]
  ];

  const CJWKanjiNormalizer = {
    normalizeCompatibility(input) {
      let out = "";
      for (const ch of String(input || "")) {
        const cp = ch.codePointAt(0);
        if ((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)) continue;
        if ((cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x2f800 && cp <= 0x2fa1f)) {
          out += ch.normalize("NFKC");
        } else {
          out += ch;
        }
      }
      return out;
    },
    toShinjitai(input) {
      const compat = this.normalizeCompatibility(input);
      let out = "";
      for (const ch of compat) {
        out += KYUJITAI_TO_SHINJITAI[ch] || ch;
      }
      return out;
    },
    katakanaToHiragana(input) {
      let out = "";
      for (const ch of String(input || "")) {
        const cp = ch.codePointAt(0);
        if (cp === 0x30f0) out += "い";
        else if (cp === 0x30f1) out += "え";
        else if (cp >= 0x30a1 && cp <= 0x30f6) out += String.fromCodePoint(cp - 0x60);
        else out += ch;
      }
      return out;
    },
    historicalToModernKana(input) {
      let s = this.katakanaToHiragana(input);
      for (const [oldK, modK] of HIST_KANA_PAIRS) {
        if (s.includes(oldK)) s = s.split(oldK).join(modK);
      }
      return s;
    },
    lookupCandidates(query) {
      const list = [];
      const add = (s) => { if (s && !list.includes(s)) list.push(s); };
      add(query);
      add(this.normalizeCompatibility(query));
      const shin = this.toShinjitai(query);
      add(shin);
      add(this.katakanaToHiragana(shin));
      add(this.historicalToModernKana(shin));
      return list;
    }
  };

  // --------------------------------------------------------------------------
  // 4. MDICT V1.2 / V2.0 BINARY READER (ON-DEMAND BLOB/FILE SLICING)
  // --------------------------------------------------------------------------

  const utf8Dec = new TextDecoder("utf-8", { fatal: false });
  const utf16leDec = new TextDecoder("utf-16le", { fatal: false });

  function readUInt64Number(dv, offset) {
    const hi = dv.getUint32(offset, false);
    const lo = dv.getUint32(offset + 4, false);
    return hi * 0x100000000 + lo;
  }

  function parseXMLAttributes(xmlStr) {
    const attrs = {};
    const re = /(\w+)\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(xmlStr)) !== null) {
      attrs[m[1]] = m[2]
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
    }
    return attrs;
  }

  class MDictBrowserReader {
    constructor(blob, filename) {
      this.blob = blob;
      this.filename = filename || (blob && blob.name) || "dictionary.mdx";
      this.isMDD = /\.mdd$/i.test(this.filename);
      this.headerAttributes = {};
      this.title = "";
      this.descriptionHTML = "";
      this.isUTF16 = this.isMDD;
      this.textDecoder = this.isMDD ? utf16leDec : utf8Dec;
      this.isV2 = true;
      this.keyCaseSensitive = false;
      this.stripKey = !this.isMDD;
      this.encryptedFlags = 0;
      this.totalEntries = 0;
      this.keyBlocks = [];
      this.recordBlocks = [];
      this.totalRecordDecompSize = 0;
      this.keyBlockCache = new Map();
      this.recordBlockCache = new Map();
    }

    static async open(blob, filename) {
      const reader = new MDictBrowserReader(blob, filename);
      await reader._init();
      return reader;
    }

    async _readSlice(offset, length) {
      const ab = await this.blob.slice(offset, offset + length).arrayBuffer();
      return new Uint8Array(ab);
    }

    _decodeBytes(u8, start, end) {
      if (end <= start) return "";
      return this.textDecoder.decode(u8.subarray(start, end));
    }

    _normalizeKey(str) {
      let s = this.keyCaseSensitive ? String(str || "") : String(str || "").toLowerCase();
      if (!this.isMDD && this.stripKey) {
        s = s.trim();
      }
      return s;
    }

    async _init() {
      const headProbe = await this._readSlice(0, 4);
      if (headProbe.byteLength < 4) throw new Error("Empty MDict file");
      const hdrLen = new DataView(headProbe.buffer).getUint32(0, false);
      if (hdrLen <= 0 || hdrLen > 4000000) {
        throw new Error(`Unexpected MDict header length: ${hdrLen}`);
      }

      const hdrBlock = await this._readSlice(4, hdrLen + 4);
      const hdrStr = utf16leDec.decode(hdrBlock.subarray(0, hdrLen)).replace(/\0+$/g, "");
      const attrs = parseXMLAttributes(hdrStr);
      this.headerAttributes = attrs;

      const ver = parseFloat(attrs.GeneratedByEngineVersion || "2.0") || 2.0;
      if (ver >= 3.0) {
        throw new Error(`MDict v${ver} is not supported (expected v1.2–v2.0).`);
      }
      this.isV2 = ver >= 2.0;
      const numWidth = this.isV2 ? 8 : 4;

      this.title = attrs.Title || "";
      this.descriptionHTML = attrs.Description || "";

      const encStr = String(attrs.Encoding || (this.isMDD ? "UTF-16" : "UTF-8")).toUpperCase();
      if (this.isMDD || encStr.includes("UTF-16") || encStr.includes("UTF16")) {
        this.isUTF16 = true;
        this.textDecoder = utf16leDec;
      } else {
        this.isUTF16 = false;
        try {
          const label = (encStr === "GBK" || encStr === "GB2312" || encStr === "GB18030") ? "gb18030"
            : (encStr === "BIG5" ? "big5" : (encStr.includes("SHIFT") || encStr === "SJIS" ? "shift-jis" : "utf-8"));
          this.textDecoder = new TextDecoder(label, { fatal: false });
        } catch (_) {
          this.textDecoder = utf8Dec;
        }
      }

      const kcs = String(attrs.KeyCaseSensitive || "No").toLowerCase();
      this.keyCaseSensitive = (kcs === "yes" || kcs === "1" || kcs === "true");
      const sk = String(attrs.StripKey || attrs.Stripkey || "Yes").toLowerCase();
      this.stripKey = !this.isMDD && (sk === "yes" || sk === "1" || sk === "true");

      const encFlagStr = String(attrs.Encrypted || "0").toLowerCase();
      if (encFlagStr === "no" || encFlagStr === "0" || !encFlagStr) this.encryptedFlags = 0;
      else if (encFlagStr === "yes") this.encryptedFlags = 1;
      else this.encryptedFlags = parseInt(encFlagStr, 10) || 0;

      // Key section header
      let cursor = 4 + hdrLen + 4;
      const keyHdrLen = this.isV2 ? (5 * 8 + 4) : (4 * 4);
      const keyHdrBytes = await this._readSlice(cursor, keyHdrLen);
      cursor += keyHdrLen;
      const khDv = new DataView(keyHdrBytes.buffer, keyHdrBytes.byteOffset, keyHdrBytes.byteLength);

      let numKeyBlocks, numEntries, kbInfoDecompSize, kbInfoCompSize, kbTotalCompSize;
      if (this.isV2) {
        numKeyBlocks = readUInt64Number(khDv, 0);
        numEntries = readUInt64Number(khDv, 8);
        kbInfoDecompSize = readUInt64Number(khDv, 16);
        kbInfoCompSize = readUInt64Number(khDv, 24);
        kbTotalCompSize = readUInt64Number(khDv, 32);
      } else {
        numKeyBlocks = khDv.getUint32(0, false);
        numEntries = khDv.getUint32(4, false);
        kbInfoCompSize = khDv.getUint32(8, false);
        kbInfoDecompSize = kbInfoCompSize;
        kbTotalCompSize = khDv.getUint32(12, false);
      }
      this.totalEntries = numEntries;

      let kbInfoRaw = await this._readSlice(cursor, kbInfoCompSize);
      cursor += kbInfoCompSize;

      let kbInfoDecomp;
      if (this.isV2) {
        if ((this.encryptedFlags & 2) !== 0) {
          kbInfoRaw = decryptKeyBlockInfo(kbInfoRaw);
        }
        kbInfoDecomp = await decompressMDictBlock(kbInfoRaw, kbInfoDecompSize);
      } else {
        kbInfoDecomp = kbInfoRaw;
      }

      const keyBlocksStartOffset = cursor;
      const kbDv = new DataView(kbInfoDecomp.buffer, kbInfoDecomp.byteOffset, kbInfoDecomp.byteLength);
      const unitWidth = this.isUTF16 ? 2 : 1;
      let pos = 0;
      let curFileOffset = keyBlocksStartOffset;

      for (let i = 0; i < numKeyBlocks; i++) {
        if (pos + numWidth > kbInfoDecomp.byteLength) break;
        const entryCount = this.isV2 ? readUInt64Number(kbDv, pos) : kbDv.getUint32(pos, false);
        pos += numWidth;

        let firstLen = this.isV2 ? kbDv.getUint16(pos, false) : kbInfoDecomp[pos];
        pos += this.isV2 ? 2 : 1;
        const firstTextBytes = firstLen * unitWidth;
        const firstKey = this._decodeBytes(kbInfoDecomp, pos, pos + firstTextBytes);
        pos += this.isV2 ? (firstLen + 1) * unitWidth : firstTextBytes;

        let lastLen = this.isV2 ? kbDv.getUint16(pos, false) : kbInfoDecomp[pos];
        pos += this.isV2 ? 2 : 1;
        const lastTextBytes = lastLen * unitWidth;
        const lastKey = this._decodeBytes(kbInfoDecomp, pos, pos + lastTextBytes);
        pos += this.isV2 ? (lastLen + 1) * unitWidth : lastTextBytes;

        const compSize = this.isV2 ? readUInt64Number(kbDv, pos) : kbDv.getUint32(pos, false);
        pos += numWidth;
        const decompSize = this.isV2 ? readUInt64Number(kbDv, pos) : kbDv.getUint32(pos, false);
        pos += numWidth;

        this.keyBlocks.push({
          entryCount,
          firstKey,
          lastKey,
          firstKeyNorm: this._normalizeKey(firstKey),
          lastKeyNorm: this._normalizeKey(lastKey),
          compSize,
          decompSize,
          fileOffset: curFileOffset
        });
        curFileOffset += compSize;
      }

      // Record Section Header
      const recSectionStart = keyBlocksStartOffset + kbTotalCompSize;
      const recHdrLen = 4 * numWidth;
      const recHdrBytes = await this._readSlice(recSectionStart, recHdrLen);
      const rhDv = new DataView(recHdrBytes.buffer, recHdrBytes.byteOffset, recHdrBytes.byteLength);
      const numRecordBlocks = this.isV2 ? readUInt64Number(rhDv, 0) : rhDv.getUint32(0, false);
      const recInfoSize = this.isV2 ? readUInt64Number(rhDv, 16) : rhDv.getUint32(8, false);

      const recInfoBytes = await this._readSlice(recSectionStart + recHdrLen, recInfoSize);
      const riDv = new DataView(recInfoBytes.buffer, recInfoBytes.byteOffset, recInfoBytes.byteLength);
      let recFileOffset = recSectionStart + recHdrLen + recInfoSize;
      let recDecompOffset = 0;
      let rpos = 0;
      const pairWidth = numWidth * 2;

      for (let i = 0; i < numRecordBlocks; i++) {
        if (rpos + pairWidth > recInfoBytes.byteLength) break;
        const compSz = this.isV2 ? readUInt64Number(riDv, rpos) : riDv.getUint32(rpos, false);
        const decompSz = this.isV2 ? readUInt64Number(riDv, rpos + numWidth) : riDv.getUint32(rpos + numWidth, false);
        rpos += pairWidth;
        this.recordBlocks.push({
          compSize: compSz,
          decompSize: decompSz,
          fileOffset: recFileOffset,
          decompOffsetStart: recDecompOffset
        });
        recFileOffset += compSz;
        recDecompOffset += decompSz;
      }
      this.totalRecordDecompSize = recDecompOffset;
    }

    _findCandidateKeyBlockIndex(norm) {
      if (!this.keyBlocks.length) return 0;
      let lo = 0;
      let hi = this.keyBlocks.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const blk = this.keyBlocks[mid];
        if (norm < blk.firstKeyNorm) hi = mid - 1;
        else if (norm > blk.lastKeyNorm) lo = mid + 1;
        else return mid;
      }
      return Math.min(Math.max(0, lo), this.keyBlocks.length - 1);
    }

    async _loadKeyBlock(index) {
      if (this.keyBlockCache.has(index)) {
        const cached = this.keyBlockCache.get(index);
        this.keyBlockCache.delete(index);
        this.keyBlockCache.set(index, cached);
        return cached;
      }
      if (index < 0 || index >= this.keyBlocks.length) return null;

      const meta = this.keyBlocks[index];
      const compData = await this._readSlice(meta.fileOffset, meta.compSize);
      const decomp = await decompressMDictBlock(compData, meta.decompSize);
      const dv = new DataView(decomp.buffer, decomp.byteOffset, decomp.byteLength);
      const numWidth = this.isV2 ? 8 : 4;
      const len = decomp.byteLength;
      const rawPairs = [];
      let pos = 0;

      while (pos + numWidth <= len) {
        const recOffset = this.isV2 ? readUInt64Number(dv, pos) : dv.getUint32(pos, false);
        pos += numWidth;
        if (this.isUTF16) {
          const start = pos;
          while (pos + 1 < len && !(decomp[pos] === 0 && decomp[pos + 1] === 0)) {
            pos += 2;
          }
          const key = this._decodeBytes(decomp, start, pos);
          pos += 2;
          rawPairs.push([recOffset, key]);
        } else {
          const start = pos;
          while (pos < len && decomp[pos] !== 0) {
            pos += 1;
          }
          const key = this._decodeBytes(decomp, start, pos);
          pos += 1;
          rawPairs.push([recOffset, key]);
        }
      }

      let blockEndOffset = this.totalRecordDecompSize;
      if (index + 1 < this.keyBlocks.length) {
        const nextMeta = this.keyBlocks[index + 1];
        try {
          const nextComp = await this._readSlice(nextMeta.fileOffset, nextMeta.compSize);
          const nextDecomp = await decompressMDictBlock(nextComp, nextMeta.decompSize);
          if (nextDecomp.byteLength >= numWidth) {
            const nextDv = new DataView(nextDecomp.buffer, nextDecomp.byteOffset, nextDecomp.byteLength);
            blockEndOffset = this.isV2 ? readUInt64Number(nextDv, 0) : nextDv.getUint32(0, false);
          }
        } catch (_) {}
      }

      const entries = rawPairs.map(([recOff, key], i) => ({
        key,
        normKey: this._normalizeKey(key),
        recordOffset: recOff,
        nextRecordOffset: (i + 1 < rawPairs.length) ? rawPairs[i + 1][0] : blockEndOffset
      }));

      this.keyBlockCache.set(index, entries);
      if (this.keyBlockCache.size > 32) {
        const oldest = this.keyBlockCache.keys().next().value;
        this.keyBlockCache.delete(oldest);
      }
      return entries;
    }

    async _loadRecordBlock(index) {
      if (this.recordBlockCache.has(index)) {
        const cached = this.recordBlockCache.get(index);
        this.recordBlockCache.delete(index);
        this.recordBlockCache.set(index, cached);
        return cached;
      }
      if (index < 0 || index >= this.recordBlocks.length) return null;
      const meta = this.recordBlocks[index];
      const compData = await this._readSlice(meta.fileOffset, meta.compSize);
      const decomp = await decompressMDictBlock(compData, meta.decompSize);
      this.recordBlockCache.set(index, decomp);
      if (this.recordBlockCache.size > 16) {
        const oldest = this.recordBlockCache.keys().next().value;
        this.recordBlockCache.delete(oldest);
      }
      return decomp;
    }

    async _readRecordBytes(startOffset, endOffset) {
      if (!this.recordBlocks.length || endOffset < startOffset) return null;
      let lo = 0;
      let hi = this.recordBlocks.length - 1;
      let blockIdx = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const blk = this.recordBlocks[mid];
        if (startOffset < blk.decompOffsetStart) hi = mid - 1;
        else if (startOffset >= blk.decompOffsetStart + blk.decompSize) lo = mid + 1;
        else { blockIdx = mid; break; }
      }

      const chunks = [];
      let total = 0;
      let curOffset = startOffset;
      let curBlockIdx = blockIdx;

      while (curOffset < endOffset && curBlockIdx < this.recordBlocks.length) {
        const blockData = await this._loadRecordBlock(curBlockIdx);
        if (!blockData) break;
        const meta = this.recordBlocks[curBlockIdx];
        const localStart = curOffset - meta.decompOffsetStart;
        const localEnd = Math.min(blockData.byteLength, endOffset - meta.decompOffsetStart);
        if (localStart >= 0 && localEnd > localStart && localEnd <= blockData.byteLength) {
          const slice = blockData.subarray(localStart, localEnd);
          chunks.push(slice);
          total += slice.byteLength;
          curOffset += slice.byteLength;
        } else {
          break;
        }
        curBlockIdx += 1;
      }

      if (!chunks.length) return new Uint8Array(0);
      if (chunks.length === 1) return chunks[0];
      const out = new Uint8Array(total);
      let p = 0;
      for (const c of chunks) {
        out.set(c, p);
        p += c.byteLength;
      }
      return out;
    }

    async lookupExact(query, maxRedirectDepth = 5) {
      if (this.isMDD || !query) return [];
      const visited = new Set();
      const raw = await this._lookupExactInternal(query, 0, maxRedirectDepth, visited);
      const deduped = [];
      const seenPairs = new Set();
      for (const item of raw) {
        const k = `${item.headword}\0${item.html}`;
        if (!seenPairs.has(k)) {
          seenPairs.add(k);
          deduped.push(item);
        }
      }
      return deduped;
    }

    async _lookupExactInternal(query, depth, maxDepth, visited) {
      const norm = this._normalizeKey(query);
      if (!norm || visited.has(norm)) return [];
      visited.add(norm);

      const centerIdx = this._findCandidateKeyBlockIndex(norm);
      const lo = Math.max(0, centerIdx - 1);
      const hi = Math.min(this.keyBlocks.length - 1, centerIdx + 1);
      const matchedEntries = [];

      for (let bIdx = lo; bIdx <= hi; bIdx++) {
        const entries = await this._loadKeyBlock(bIdx);
        if (!entries) continue;
        for (const e of entries) {
          if (e.normKey === norm || e.key === query) {
            matchedEntries.push(e);
          }
        }
      }

      const results = [];
      const seenOffsets = new Set();

      for (const entry of matchedEntries) {
        if (seenOffsets.has(entry.recordOffset)) continue;
        seenOffsets.add(entry.recordOffset);
        const rawBytes = await this._readRecordBytes(entry.recordOffset, entry.nextRecordOffset);
        if (!rawBytes) continue;
        const rawStr = this._decodeBytes(rawBytes, 0, rawBytes.byteLength).replace(/^[\0 \r\n]+|[\0 \r\n]+$/g, "");

        if (rawStr.startsWith("@@@LINK=")) {
          const target = rawStr.slice(8).trim();
          if (target) {
            const targetNorm = this._normalizeKey(target);
            if (visited.has(targetNorm)) continue;
            if (depth < maxDepth) {
              const redirected = await this._lookupExactInternal(target, depth + 1, maxDepth, visited);
              if (redirected.length) {
                results.push(...redirected);
                continue;
              }
            }
          }
          if (results.length) continue;
        }
        results.push({ headword: entry.key, html: rawStr });
      }
      return results;
    }

    async suggest(prefix, limit = 20) {
      if (this.isMDD) return [];
      const norm = this._normalizeKey(prefix);
      if (!norm) return [];
      const centerIdx = this._findCandidateKeyBlockIndex(norm);
      const startBlock = Math.max(0, centerIdx - 1);
      const endBlock = Math.min(this.keyBlocks.length - 1, centerIdx + 3);
      const out = [];
      const seen = new Set();

      for (let bIdx = startBlock; bIdx <= endBlock; bIdx++) {
        const entries = await this._loadKeyBlock(bIdx);
        if (!entries) continue;
        for (const e of entries) {
          if (e.normKey.startsWith(norm) || e.key.startsWith(prefix)) {
            if (!seen.has(e.key)) {
              seen.add(e.key);
              out.push(e.key);
              if (out.length >= limit) return out;
            }
          }
        }
      }
      return out;
    }

    async readResource(resourcePath) {
      if (!this.isMDD) return null;
      let key = String(resourcePath || "").replace(/\//g, "\\");
      if (!key.startsWith("\\")) key = "\\" + key;
      const norm = this._normalizeKey(key);
      const keyLower = key.toLowerCase();
      const centerIdx = this._findCandidateKeyBlockIndex(norm);
      const lo = Math.max(0, centerIdx - 1);
      const hi = Math.min(this.keyBlocks.length - 1, centerIdx + 1);

      for (let bIdx = lo; bIdx <= hi; bIdx++) {
        const entries = await this._loadKeyBlock(bIdx);
        if (!entries) continue;
        for (const e of entries) {
          if (e.normKey === norm || e.key.toLowerCase() === keyLower) {
            return await this._readRecordBytes(e.recordOffset, e.nextRecordOffset);
          }
        }
      }
      return null;
    }
  }

  // --------------------------------------------------------------------------
  // 5. INDEXEDDB PERSISTENCE & MULTI-DICTIONARY MANAGER
  // --------------------------------------------------------------------------

  const DICT_DB_NAME = "CJW_MDict_Browser_DB_v1";
  const STORE_META = "meta";
  const STORE_SOURCES = "sources";

  function openDictIDB() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const req = indexedDB.open(DICT_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META);
        if (!db.objectStoreNames.contains(STORE_SOURCES)) db.createObjectStore(STORE_SOURCES, { keyPath: "sourceId" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGet(storeName, key) {
    const db = await openDictIDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGetAll(storeName) {
    const db = await openDictIDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbPut(storeName, value, key) {
    const db = await openDictIDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      if (key !== undefined) store.put(value, key);
      else store.put(value);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function idbDelete(storeName, key) {
    const db = await openDictIDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  function fnv1aHex(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= (c + i) & 0xff;
      h2 = Math.imul(h2, 0x01000193) >>> 0;
    }
    return "d" + h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  }

  function bytesToBase64(u8) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {
      binary += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function mimeTypeForPath(path) {
    const ext = (String(path || "").split(".").pop() || "").toLowerCase();
    switch (ext) {
      case "css": return "text/css;charset=utf-8";
      case "js": return "application/javascript;charset=utf-8";
      case "png": return "image/png";
      case "jpg":
      case "jpeg": return "image/jpeg";
      case "gif": return "image/gif";
      case "svg": return "image/svg+xml";
      case "webp": return "image/webp";
      case "bmp": return "image/bmp";
      case "mp3": return "audio/mpeg";
      case "wav": return "audio/wav";
      case "ogg":
      case "spx": return "audio/ogg";
      case "ttf": return "font/ttf";
      case "otf": return "font/otf";
      case "woff": return "font/woff";
      case "woff2": return "font/woff2";
      default: return "application/octet-stream";
    }
  }

  const DEFAULT_DICT_PRIORITY = [
    "日本国語大辞典",
    "広辞苑",
    "大辞林",
    "大辞泉",
    "漢検漢字辞典",
    "古語",
    "国語辞典",
    "新和英",
    "日本語表現活用",
    "日本語口語表現",
    "類語辞典",
    "人名地名",
    "日中辞典",
    "ウィズダム"
  ];

  class CJWBrowserDictManager {
    constructor() {
      this.config = { disabledIds: [], orderIds: [] };
      this.sources = []; // loaded from IDB: { sourceId, label, kind: 'dirHandle'|'files', handle?, files? }
      this.pendingPermissionSources = new Map(); // sourceId -> { sourceId, label, handle }
      this.dictionaries = [];
      this.dictById = new Map();
      this.assetDataUriCache = new Map();
      this.initialized = false;
      // The Sentence Editor window has its own copy of this: pass changes of order and on/off between them
      this.channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("cjw-dict-config") : null;
      if (this.channel) this.channel.onmessage = (ev) => this._adoptConfig(ev.data);
    }

    _adoptConfig(config) {
      if (!this.initialized || !config || !Array.isArray(config.orderIds) || !Array.isArray(config.disabledIds)) return;
      this.config = config;
      this._sortDictionaries(this.dictionaries);
      window.dispatchEvent(new Event("cjw-dict-config-changed"));
    }

    async init(forceReload = false) {
      if (this.initialized && !forceReload) return;
      try {
        const savedCfg = await idbGet(STORE_META, "config");
        if (savedCfg && typeof savedCfg === "object") {
          this.config.disabledIds = Array.isArray(savedCfg.disabledIds) ? savedCfg.disabledIds : [];
          this.config.orderIds = Array.isArray(savedCfg.orderIds) ? savedCfg.orderIds : [];
        }
        this.sources = await idbGetAll(STORE_SOURCES);
      } catch (err) {
        console.warn("MDict IndexedDB init fallback (in-memory):", err);
      }
      await this._rebuildDictionaries(false);
      this.initialized = true;
    }

    async _saveConfig() {
      try {
        await idbPut(STORE_META, this.config, "config");
      } catch (_) {}
      if (this.channel) this.channel.postMessage(this.config);
    }

    async _collectVirtualFilesFromHandle(dirHandle, prefix = "") {
      const virtualFiles = [];
      for await (const [name, entry] of dirHandle.entries()) {
        if (name.startsWith(".")) continue;
        const relPath = prefix ? `${prefix}/${name}` : name;
        if (entry.kind === "file") {
          if (/\.(mdx|mdd|css|png|jpg|jpeg|gif|svg|webp)$/i.test(name)) {
            const file = await entry.getFile();
            virtualFiles.push({ relPath, name, folderPath: prefix, blob: file });
          }
        } else if (entry.kind === "directory") {
          const sub = await this._collectVirtualFilesFromHandle(entry, relPath);
          virtualFiles.push(...sub);
        }
      }
      return virtualFiles;
    }

    async _rebuildDictionaries(interactivePermission = false) {
      this.pendingPermissionSources.clear();
      const loaded = [];
      const byId = new Map();

      for (const src of this.sources) {
        let vFiles = [];
        if (src.kind === "dirHandle" && src.handle) {
          try {
            let perm = await src.handle.queryPermission({ mode: "read" });
            if (perm !== "granted" && interactivePermission) {
              perm = await src.handle.requestPermission({ mode: "read" });
            }
            if (perm !== "granted") {
              this.pendingPermissionSources.set(src.sourceId, src);
              continue;
            }
            vFiles = await this._collectVirtualFilesFromHandle(src.handle, src.label);
          } catch (err) {
            console.warn("Could not read directory handle:", err);
            continue;
          }
        } else if (src.kind === "files" && Array.isArray(src.files)) {
          vFiles = src.files.map(f => ({
            relPath: f.relPath || f.name,
            name: f.name,
            folderPath: f.folderPath || src.label,
            blob: f.blob
          }));
        }

        // Group virtual files by immediate parent folder so sibling .mdd/.css/.png pair accurately
        const byFolder = new Map();
        for (const vf of vFiles) {
          const key = vf.folderPath || "";
          if (!byFolder.has(key)) byFolder.set(key, []);
          byFolder.get(key).push(vf);
        }

        for (const [folderKey, siblings] of byFolder.entries()) {
          const mdxFiles = siblings.filter(s => /\.mdx$/i.test(s.name));
          for (const mdxVf of mdxFiles) {
            try {
              const reader = await MDictBrowserReader.open(mdxVf.blob, mdxVf.name);
              const stem = mdxVf.name.replace(/\.mdx$/i, "");
              const id = fnv1aHex(`${src.sourceId}:${mdxVf.relPath}`);
              if (byId.has(id)) continue;

              const mddReaders = [];
              const cssTexts = [];
              const siblingMap = new Map(); // lowercase filename -> vf
              let iconDataUri = "";

              const sortedSibs = siblings.slice().sort((a, b) => a.name.localeCompare(b.name));
              for (const sib of sortedSibs) {
                siblingMap.set(sib.name.toLowerCase(), sib);
                const ext = (sib.name.split(".").pop() || "").toLowerCase();
                const sibBase = sib.name.slice(0, -(ext.length + 1));
                if (
                  ext === "mdd" &&
                  (sibBase === stem ||
                    sibBase.startsWith(stem + ".") ||
                    sibBase.startsWith(stem + "-") ||
                    sibBase.startsWith(stem + "_") ||
                    sibBase.startsWith(stem + " ") ||
                    sibBase.startsWith(stem + "(") ||
                    mdxFiles.length === 1)
                ) {
                  try {
                    const mddR = await MDictBrowserReader.open(sib.blob, sib.name);
                    mddReaders.push(mddR);
                  } catch (e) {
                    console.warn("Skipping unreadable MDD:", sib.name, e);
                  }
                } else if (ext === "css" && (sibBase === stem || mdxFiles.length === 1)) {
                  try {
                    const cssTxt = await sib.blob.text();
                    cssTexts.push({ name: sib.name, text: cssTxt });
                  } catch (_) {}
                } else if ((ext === "png" || ext === "jpg" || ext === "jpeg") && !iconDataUri) {
                  if (sibBase === stem || (mdxFiles.length === 1 && !sib.name.includes("介绍"))) {
                    try {
                      const u8 = new Uint8Array(await sib.blob.arrayBuffer());
                      if (u8.byteLength <= 512 * 1024) {
                        iconDataUri = `data:${mimeTypeForPath(sib.name)};base64,${bytesToBase64(u8)}`;
                      }
                    } catch (_) {}
                  }
                }
              }

              const folderLeaf = folderKey.split("/").filter(Boolean).pop() || "";
              const cleanHeaderTitle = String(reader.title || "").trim();
              let displayName = "";
              if (cleanHeaderTitle && !cleanHeaderTitle.includes("No HTML code allowed")) {
                displayName = cleanHeaderTitle;
              } else if (mdxFiles.length === 1 && folderLeaf && folderLeaf !== "Dictionaries" && !folderLeaf.startsWith("Uploaded")) {
                displayName = folderLeaf;
              } else {
                displayName = stem;
              }

              const dictObj = {
                id,
                sourceId: src.sourceId,
                displayName,
                path: mdxVf.relPath,
                reader,
                mddReaders,
                cssTexts,
                siblingMap,
                iconDataUri
              };
              loaded.push(dictObj);
              byId.set(id, dictObj);
            } catch (err) {
              console.warn(`Failed to open MDX ${mdxVf.name}:`, err);
            }
          }
        }
      }

      this._sortDictionaries(loaded);
      this.dictionaries = loaded;
      this.dictById = byId;
    }

    // The user's order first, then the usual priority of well-known dictionaries, then by name
    _sortDictionaries(list) {
      list.sort((a, b) => {
        const ia = this.config.orderIds.indexOf(a.id);
        const ib = this.config.orderIds.indexOf(b.id);
        if (ia >= 0 && ib >= 0) return ia - ib;
        if (ia >= 0) return -1;
        if (ib >= 0) return 1;
        const pa = DEFAULT_DICT_PRIORITY.findIndex(k => a.displayName.includes(k));
        const pb = DEFAULT_DICT_PRIORITY.findIndex(k => b.displayName.includes(k));
        const rankA = pa >= 0 ? pa : 999;
        const rankB = pb >= 0 ? pb : 999;
        if (rankA !== rankB) return rankA - rankB;
        return a.displayName.localeCompare(b.displayName, "ja");
      });
    }

    async reconnectPendingPermissions() {
      if (!this.pendingPermissionSources.size) return this.getListPayload();
      await this._rebuildDictionaries(true);
      return this.getListPayload();
    }

    getListPayload() {
      const items = this.dictionaries.map(d => ({
        id: d.id,
        name: d.displayName,
        entries: d.reader.totalEntries,
        enabled: !this.config.disabledIds.includes(d.id),
        hasMdd: d.mddReaders.length > 0,
        hasCss: d.cssTexts.length > 0,
        iconUrl: d.iconDataUri || "",
        path: d.path
      }));
      const folders = this.sources.map(s => {
        const needsPerm = this.pendingPermissionSources.has(s.sourceId);
        return needsPerm ? `${s.label} (Click Rescan to grant read access)` : s.label;
      });
      return {
        dictionaries: items,
        folders,
        needsPermissionReconnect: this.pendingPermissionSources.size > 0
      };
    }

    async addFolderOrFilesViaBrowserPicker(mode = "auto") {
      await this.init(false);

      // Prefer FileSystemDirectoryHandle on Chromium when adding a folder (handles multi-GB .mdd with 0 copy overhead)
      if (mode !== "files" && typeof window.showDirectoryPicker === "function") {
        try {
          const handle = await window.showDirectoryPicker({ mode: "read" });
          const sourceId = `dir_${handle.name}_${Date.now().toString(36)}`;
          const record = { sourceId, label: handle.name, kind: "dirHandle", handle };
          const existingIdx = this.sources.findIndex(s => s.kind === "dirHandle" && s.label === handle.name);
          if (existingIdx >= 0) {
            await idbDelete(STORE_SOURCES, this.sources[existingIdx].sourceId).catch(() => {});
            this.sources.splice(existingIdx, 1);
          }
          this.sources.push(record);
          await idbPut(STORE_SOURCES, record).catch(err => console.warn("IDB handle save:", err));
          await this._rebuildDictionaries(true);
          return { ...this.getListPayload(), added: true };
        } catch (err) {
          if (err && err.name === "AbortError") {
            return { ...this.getListPayload(), added: false };
          }
          // SecurityError on some restricted origins -> fall through to <input type="file">
        }
      }

      // Fallback: <input type="file"> supporting either directory selection or multiple .mdx/.mdd/.css files
      const pickedFiles = await new Promise((resolve) => {
        const inp = document.createElement("input");
        inp.type = "file";
        inp.multiple = true;
        if (mode !== "files" && "webkitdirectory" in inp) {
          inp.webkitdirectory = true;
        } else {
          inp.accept = ".mdx,.mdd,.css,.png,.jpg,.jpeg";
        }
        inp.style.display = "none";
        document.body.appendChild(inp);

        let settled = false;
        const finish = (files) => {
          if (settled) return;
          settled = true;
          inp.remove();
          resolve(files);
        };
        inp.addEventListener("change", () => finish(Array.from(inp.files || [])));
        inp.addEventListener("cancel", () => finish([]));
        window.addEventListener("focus", () => {
          setTimeout(() => { if (!settled && (!inp.files || !inp.files.length)) finish([]); }, 600);
        }, { once: true });
        inp.click();
      });

      if (!pickedFiles.length) {
        return { ...this.getListPayload(), added: false };
      }

      const relevant = pickedFiles.filter(f => /\.(mdx|mdd|css|png|jpg|jpeg|gif|svg|webp)$/i.test(f.name));
      if (!relevant.length) {
        alert("No .mdx or .mdd dictionary files were found in your selection.");
        return { ...this.getListPayload(), added: false };
      }

      const firstRel = relevant[0].webkitRelativePath || "";
      const rootLabel = firstRel.includes("/")
        ? firstRel.split("/")[0]
        : (relevant.length === 1 ? relevant[0].name : `Dictionaries (${relevant.filter(f => /\.mdx$/i.test(f.name)).length} MDX)`);

      const storedFiles = relevant.map(f => {
        const rel = f.webkitRelativePath || `${rootLabel}/${f.name}`;
        const parts = rel.split("/");
        parts.pop();
        return {
          name: f.name,
          relPath: rel,
          folderPath: parts.join("/") || rootLabel,
          blob: f
        };
      });

      const sourceId = `files_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const record = { sourceId, label: rootLabel, kind: "files", files: storedFiles };
      this.sources.push(record);
      try {
        await idbPut(STORE_SOURCES, record);
      } catch (err) {
        console.warn("IndexedDB quota reached when caching dictionary blobs; active for current session:", err);
      }
      await this._rebuildDictionaries(false);
      return { ...this.getListPayload(), added: true };
    }

    async removeFolder(labelOrPath) {
      await this.init(false);
      const clean = String(labelOrPath || "").replace(/\s*\(Click Rescan to grant read access\)\s*$/, "");
      const toRemove = this.sources.filter(s => s.label === clean || s.sourceId === clean);
      for (const s of toRemove) {
        await idbDelete(STORE_SOURCES, s.sourceId).catch(() => {});
      }
      this.sources = this.sources.filter(s => s.label !== clean && s.sourceId !== clean);
      await this._rebuildDictionaries(false);
      return this.getListPayload();
    }

    async setEnabled(id, enabled) {
      await this.init(false);
      if (enabled) {
        this.config.disabledIds = this.config.disabledIds.filter(x => x !== id);
      } else if (!this.config.disabledIds.includes(id)) {
        this.config.disabledIds.push(id);
      }
      await this._saveConfig();
      return this.getListPayload();
    }

    async moveDictionary(id, direction) {
      await this.init(false);
      const curOrder = this.dictionaries.map(d => d.id);
      const idx = curOrder.indexOf(id);
      const target = idx + direction;
      if (idx < 0 || target < 0 || target >= curOrder.length) return this.getListPayload();
      const tmp = curOrder[idx];
      curOrder[idx] = curOrder[target];
      curOrder[target] = tmp;
      await this._applyOrder(curOrder);
      return this.getListPayload();
    }

    // Saves a whole new priority order (drag and drop). Dictionaries missing from `ids` keep their
    // relative order at the end.
    async reorderDictionaries(ids) {
      await this.init(false);
      const order = Array.from(new Set(ids)).filter(id => this.dictById.has(id));
      this.dictionaries.forEach(d => { if (!order.includes(d.id)) order.push(d.id); });
      await this._applyOrder(order);
      return this.getListPayload();
    }

    // `order` holds every loaded id once. Re-sorts in memory, so the dictionary files aren't read again.
    async _applyOrder(order) {
      this.dictionaries = order.map(id => this.dictById.get(id));
      // Remember the place of dictionaries whose folder is missing right now (e.g. on an unplugged disk)
      this.config.orderIds = order.concat(this.config.orderIds.filter(id => !order.includes(id)));
      await this._saveConfig();
    }

    static cleanQuery(raw) {
      return String(raw || "")
        .replace(/\[\[([^|\]]+)(?:\|[^\]]*)?\]\]/g, "$1")
        .replace(/\{\{([^|}]+)(?:\|[^}]*)?\}\}/g, "$1")
        .replace(/[｜|](?=[^｜|（）()<>《》\r\n]+(?:（[ぁ-んァ-ヶー・]+）|\([ぁ-んァ-ヶー・]+\)))/g, "")
        .replace(/[（(][ぁ-んァ-ヶー・]+[）)]/g, "")
        .replace(/\^(?:(?:[一二三四上中下甲乙丙丁天地人]レ?)|レ)/g, "")
        .replace(/[\u3190-\u319f]+/g, "")
        .replace(/_[ァ-ヶーぁ-ん]+/g, "")
        .replace(/^[\s。、・「」『』（）()［］[\]【】〈〉《》.,;:!?"']+|[\s。、・「」『』（）()［］[\]【】〈〉《》.,;:!?"']+$/g, "")
        .trim();
    }

    async resolveAssetDataUri(dict, rawRef) {
      const decoded = (() => {
        try { return decodeURIComponent(rawRef); } catch (_) { return rawRef; }
      })();
      const cleanRel = decoded.replace(/^file:\/\/*/i, "").replace(/\\/g, "/").replace(/^\/+/, "").split("#")[0].split("?")[0];
      if (!cleanRel || cleanRel.includes("..")) return null;

      const cacheKey = `${dict.id}:${cleanRel.toLowerCase()}`;
      if (this.assetDataUriCache.has(cacheKey)) {
        return this.assetDataUriCache.get(cacheKey);
      }

      const mime = mimeTypeForPath(cleanRel);
      let bytes = null;

      // 1. Check sibling file
      const leaf = cleanRel.split("/").pop().toLowerCase();
      const sib = dict.siblingMap.get(leaf);
      if (sib && sib.blob) {
        try {
          bytes = new Uint8Array(await sib.blob.arrayBuffer());
        } catch (_) {}
      }

      // 2. Check .mdd archives
      if (!bytes) {
        for (const mdd of dict.mddReaders) {
          bytes = await mdd.readResource(cleanRel);
          if (bytes && bytes.byteLength > 0) break;
        }
      }

      if (!bytes || !bytes.byteLength) return null;
      const dataUri = `data:${mime};base64,${bytesToBase64(bytes)}`;
      this.assetDataUriCache.set(cacheKey, dataUri);
      if (this.assetDataUriCache.size > 400) {
        const oldest = this.assetDataUriCache.keys().next().value;
        this.assetDataUriCache.delete(oldest);
      }
      return dataUri;
    }

    async wrapEntryHTML(rawHTML, dict) {
      let body = String(rawHTML || "");

      // Remove external <link rel="stylesheet"> tags pointing to sibling CSS that we inline directly
      body = body.replace(/<link\b[^>]*rel\s*=\s*["']?stylesheet["']?[^>]*>/gi, "");

      // Resolve inline <img src="..."> and <source src="..."> from .mdd / sibling files into data: URIs
      const srcRe = /\b(src)\s*=\s*(["'])([^"']+)\2/gi;
      const matches = Array.from(body.matchAll(srcRe));
      for (let i = matches.length - 1; i >= 0; i--) {
        const m = matches[i];
        const quote = m[2];
        const val = m[3].trim();
        const low = val.toLowerCase();
        if (!val || low.startsWith("data:") || low.startsWith("http://") || low.startsWith("https://") || low.startsWith("blob:")) {
          continue;
        }
        const resolved = await this.resolveAssetDataUri(dict, val);
        if (resolved) {
          body = body.slice(0, m.index) + `src=${quote}${resolved}${quote}` + body.slice(m.index + m[0].length);
        }
      }

      const inlineCss = dict.cssTexts.map(c => `/* ${c.name} */\n${c.text}`).join("\n");

      return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<style>
  html, body {
    margin: 0;
    padding: 10px 12px 18px 12px;
    background: #fbf8f1;
    color: #1d1c19;
    font-family: "Hiragino Mincho ProN", "YuMincho", "Yu Mincho", "Noto Serif JP", "Hiragino Sans", -apple-system, serif;
    font-size: 14px;
    line-height: 1.72;
    word-break: break-word;
    overflow-wrap: anywhere;
  }
  img { max-width: 100%; height: auto; vertical-align: middle; }
  a { color: #2b4c7e; text-decoration: none; }
  a:hover { text-decoration: underline; }
</style>
${inlineCss ? `<style>\n${inlineCss}\n</style>` : ""}
</head>
<body>
${body}
<script>
document.addEventListener('click', function(ev) {
  var a = ev.target && ev.target.closest ? ev.target.closest('a') : null;
  if (!a) return;
  var href = a.getAttribute('href') || '';
  if (href.indexOf('entry://') === 0) {
    ev.preventDefault();
    var target = decodeURIComponent(href.slice(8)).replace(/^#/, '');
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'dict-entry-jump', word: target, dictId: '${dict.id}' }, '*');
    }
  } else if (href.indexOf('sound://') === 0) {
    ev.preventDefault();
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'dict-play-sound', path: href.slice(8), dictId: '${dict.id}' }, '*');
    }
  } else if (href.indexOf('http://') === 0 || href.indexOf('https://') === 0) {
    ev.preventDefault();
  }
});
<\/script>
</body>
</html>`;
    }

    async lookup(rawQuery, onlyDictId) {
      await this.init(false);
      if (!this.dictionaries.length && this.pendingPermissionSources.size > 0) {
        await this._rebuildDictionaries(true);
      }

      const cleaned = CJWBrowserDictManager.cleanQuery(rawQuery);
      if (!cleaned) return { query: "", results: [] };

      let activeDicts;
      if (onlyDictId && this.dictById.has(onlyDictId)) {
        activeDicts = [this.dictById.get(onlyDictId)];
      } else {
        activeDicts = this.dictionaries.filter(d => !this.config.disabledIds.includes(d.id));
      }

      const candidates = CJWKanjiNormalizer.lookupCandidates(cleaned);
      const results = [];

      for (const dict of activeDicts) {
        let matchedHits = [];
        let usedCandidate = cleaned;
        for (const cand of candidates) {
          const hits = await dict.reader.lookupExact(cand);
          if (hits.length > 0) {
            matchedHits = hits;
            usedCandidate = cand;
            break;
          }
        }
        if (matchedHits.length > 0) {
          const entriesPayload = [];
          for (const hit of matchedHits) {
            entriesPayload.push({
              headword: hit.headword,
              html: await this.wrapEntryHTML(hit.html, dict)
            });
          }
          const dictPayload = {
            dictId: dict.id,
            dictName: dict.displayName,
            iconUrl: dict.iconDataUri || "",
            entries: entriesPayload
          };
          if (usedCandidate !== cleaned) {
            dictPayload.matchedQuery = usedCandidate;
          }
          results.push(dictPayload);
        }
      }

      return { query: cleaned, results };
    }

    async suggest(rawPrefix, limit = 18) {
      await this.init(false);
      const cleaned = CJWBrowserDictManager.cleanQuery(rawPrefix);
      if (!cleaned) return [];
      const activeDicts = this.dictionaries.filter(d => !this.config.disabledIds.includes(d.id));
      const candidates = CJWKanjiNormalizer.lookupCandidates(cleaned);
      const merged = [];
      const seen = new Set();

      for (const cand of candidates) {
        for (const dict of activeDicts) {
          const sugs = await dict.reader.suggest(cand, limit);
          for (const s of sugs) {
            if (!seen.has(s)) {
              seen.add(s);
              merged.push(s);
              if (merged.length >= limit) return merged;
            }
          }
        }
        if (merged.length >= limit) break;
      }
      return merged;
    }

    async playSound(dictId, rawSoundPath) {
      const dict = this.dictById.get(dictId);
      if (!dict) return;
      const dataUri = await this.resolveAssetDataUri(dict, rawSoundPath);
      if (dataUri) {
        const audio = new Audio(dataUri);
        audio.play().catch(() => {});
      }
    }
  }

  const managerInstance = new CJWBrowserDictManager();

  window.addEventListener("message", (ev) => {
    const d = ev && ev.data;
    if (d && d.type === "dict-play-sound" && d.dictId && d.path) {
      managerInstance.playSound(d.dictId, d.path);
    }
  });

  window.CJWMDictEngine = {
    MDictBrowserReader,
    CJWKanjiNormalizer,
    manager: managerInstance,
    ripemd128,
    inflateZlibBytes
  };
})();

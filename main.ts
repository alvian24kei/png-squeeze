// png-squeeze: squeeze 1280x720 screenshots into the smallest lossless PNG.
// An original entry for make.fun competition png-squeeze-01-run-20261127.
// Pipeline per image: decode to RGBA -> pick the best colour form and row
// filters by screening -> compress the filtered bytes with an original
// optimal-parse DEFLATE (multi-distance hash-chain matches + two-pass
// dynamic Huffman, block-split) -> write a minimal valid PNG.
// Deterministic: no clock, no randomness, fixed work per image. Pure Node
// built-ins only; runs as `node /bot/main.ts` (Node 22, erasable TS).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0, i = 0;
  const n = bytes.length;
  while (i < n) {
    const end = Math.min(n, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Filter one row of `cur` (stride samples) against `prev` (or null) by `type`.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// Decode a PNG (bit depth 8, non-interlaced, colour types 0/2/3/4/6) to RGBA.
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('short chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC: ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType) || header.interlace !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!ended || idat.length === 0 || header === null) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0); }
    else if (ft === 2) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0); }
    else if (ft === 3) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1); }
    else if (ft === 4) { for (let i = 0; i < stride; i++) { const a = i >= bpp ? samples[o + i - bpp] : 0; const b = y > 0 ? samples[p + i] : 0; const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0; samples[o + i] = raw[src + i] + paeth(a, b, c); } }
    else throw new Error('bad filter type ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ------------------------------------------------------- forms and filters
// Analyse an RGBA image: opaque? grey? its colours when at most 256.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

// The one fully-transparent value the image can key by tRNS (grey or RGB):
// every pixel opaque or that exact value at alpha 0, and no opaque pixel
// of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette entries: transparent ones first (by alpha), then by `order`.
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const FILTERS_PALETTE = [0];
const FILTERS_PALETTE_LUM = [0, 'minsum', 'brute'];
const FILTERS_CHANNELS = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];

// The forms an image can be written in, exactly: palette (<=256 colours),
// grey / grey+alpha, RGB / RGBA, or a tRNS key when one transparent value
// is the only non-opaque colour. A non-grey palette image is tried as a
// palette only (it holds in a third of the bytes of RGB or less).
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS_PALETTE], ['luminance', FILTERS_PALETTE_LUM]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filter `samples` (height rows of width*bpp) by `choice`: one fixed filter
// for every row, or 'minsum' (least signed sum), 'pairs' (fewest distinct
// byte pairs), or 'brute' (each of the five filters compressed by zlib after
// the 32 KiB written before it, smallest kept). Lower type wins a tie.
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => { const row = new Uint8Array(stride + 1); row[0] = t; return row; });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const SCREEN = { level: 6, memLevel: 8 };
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form/filter choice by zlib level 6; the smallest wins.
// Returns {form, choice, data}.
function screen(rgba, width, height) {
  let best = null, spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ------------------------------------------- optimal-parse DEFLATE (original)
// A zopfli-style optimal parser written for this entry: hash-chain matches
// (best match per distance bucket, so a short run match is never crowded out
// by a longer row-repeat), a two-pass dynamic Huffman (fixed-cost pass for
// frequencies, then a true-cost pass), block-split at 128 KiB, and exact bit
// costs for dynamic/fixed/stored blocks. Deterministic: fixed work, no clock.
const WSIZE = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distSymbol(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}

// Huffman code lengths from frequencies, capped at maxBits. The overflow
// fix runs until the Kraft sum is exactly 1 (each fix step reduces it by
// exactly 2^-maxBits), so the code is always a valid complete prefix code.
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const heap = [];
  const less = (a, b) => a.f < b.f || (a.f === b.f && a.s < b.s);
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (!less(heap[i], heap[p])) break; const t = heap[p]; heap[p] = heap[i]; heap[i] = t; i = p; }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t; i = m;
      }
    }
    return top;
  };
  for (const s of syms) push({ f: freqs[s], s, sym: s, left: null, right: null });
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push({ f: a.f + b.f, s: Math.min(a.s, b.s), sym: -1, left: a, right: b });
  }
  const depth = new Uint8Array(n);
  const stack = [[heap[0], 0]];
  while (stack.length) {
    const [node, d] = stack.pop();
    if (node.sym >= 0) { depth[node.sym] = d; continue; }
    stack.push([node.left, d + 1], [node.right, d + 1]);
  }
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (const s of syms) {
    if (depth[s] > maxBits) { overflow++; blCount[maxBits]++; }
    else blCount[depth[s]]++;
  }
  if (overflow > 0) {
    let kraftUnits = 0;
    for (let b = 1; b <= maxBits; b++) kraftUnits += blCount[b] * (1 << (maxBits - b));
    const target = 1 << maxBits;
    while (kraftUnits > target) {
      let bits = maxBits - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0 || blCount[maxBits] === 0) break;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      kraftUnits -= 1;
    }
    const order = syms.slice().sort((a, b) => freqs[b] - freqs[a] || a - b);
    let idx = 0;
    for (let b = 1; b <= maxBits; b++) for (let k = 0; k < blCount[b]; k++) lengths[order[idx++]] = b;
    return lengths;
  }
  for (const s of syms) lengths[s] = depth[s];
  return lengths;
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  for (let i = 0; i < n; i++) { const len = lengths[i]; if (len !== 0) codes[i] = nextCode[len]++; }
  return { codes, maxLen };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity + 1024);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitLen = 0;
  }
  writeBits(code, len) {
    this.bitBuf |= code << this.bitLen;
    this.bitLen += len;
    while (this.bitLen >= 8) { this.buf[this.pos++] = this.bitBuf & 0xff; this.bitBuf >>>= 8; this.bitLen -= 8; }
  }
  writeBitsRev(code, len) { this.writeBits(reverseBits(code, len), len); }
  align() {
    if (this.bitLen > 0) { this.buf[this.pos++] = this.bitBuf & 0xff; this.bitBuf = 0; this.bitLen = 0; }
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}

// Hash-chain match finder, inserted incrementally as the parse advances.
class Matcher {
  constructor(data, chainLimit) {
    this.d = data;
    this.n = data.length;
    this.chainLimit = chainLimit;
    this.u32 = new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2);
    this.head = new Int32Array(32768).fill(-1);
    this.prev = new Int32Array(this.n);
    this.inserted = 0;
  }
  hash(i) {
    const d = this.d;
    return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & 0x7fff;
  }
  insert(i) {
    const h = this.hash(i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
    this.inserted = i + 1;
  }
  matchLen(a, b, maxLen) {
    const d = this.d;
    let len = 0;
    if ((a & 3) === 0 && (b & 3) === 0 && maxLen >= 4) {
      const u32 = this.u32;
      const aw = a >>> 2, bw = b >>> 2;
      const words = maxLen >>> 2;
      let w = 0;
      while (w < words && u32[aw + w] === u32[bw + w]) w++;
      len = w << 2;
      if (w < words) {
        const x = u32[aw + w] ^ u32[bw + w];
        len += (x & 0xff) ? 0 : (x & 0xff00) ? 1 : (x & 0xff0000) ? 2 : 3;
        return Math.min(len, maxLen);
      }
    }
    while (len < maxLen && d[a + len] === d[b + len]) len++;
    return len;
  }
  // Best match per distance bucket in one chain walk.
  // Buckets: dist<=32 (runs, previous pixel), <=2048 (row repeats), <=32768.
  findMulti(i, maxLen) {
    const d = this.d, n = this.n;
    if (i + MIN_MATCH > n) return [];
    const limit = Math.max(0, i - WSIZE);
    let cur = this.head[this.hash(i)];
    const best = [0, 0, 0], bdist = [0, 0, 0];
    let steps = 0, chain = this.chainLimit;
    while (cur >= limit && steps < chain) {
      const dist = i - cur;
      const b = dist <= 32 ? 0 : dist <= 2048 ? 1 : 2;
      if (best[b] < maxLen && d[cur + best[b]] === d[i + best[b]]) {
        const len = this.matchLen(cur, i, Math.min(maxLen, n - i));
        if (len > best[b]) {
          best[b] = len; bdist[b] = dist;
          if (len >= maxLen) break;
          if (len >= 32) chain = Math.min(chain, (this.chainLimit >> 2) + steps);
        }
      }
      cur = this.prev[cur];
      steps++;
    }
    const out = [];
    for (let b = 0; b < 3; b++) if (best[b] >= 3) out.push([best[b], bdist[b]]);
    return out;
  }
}

const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;

function buildCosts(litLengths, distLengths) {
  const litLen = new Float64Array(256);
  for (let i = 0; i < 256; i++) litLen[i] = litLengths[i];
  const lenCost = new Float64Array(MAX_MATCH + 1);
  for (let L = 3; L <= MAX_MATCH; L++) {
    const s = lenSymbol(L);
    lenCost[L] = litLengths[257 + s] + LEN_EXTRA[s];
  }
  const distCost = new Float64Array(WSIZE + 1);
  for (let d = 1; d <= WSIZE; d++) {
    const s = distSymbol(d);
    distCost[d] = distLengths[s] + DIST_EXTRA[s];
  }
  return { litLen, lenCost, distCost };
}

// Optimal-parse one block [bs, be). Tokens: [0, byte] literal, [1, len, dist].
// For each position the DP takes the literal and, for every bucket's best
// match, the longest length of each length symbol (same bit cost as any
// shorter length in the symbol, more coverage) -- the cheapest parse under
// the given cost model.
function deflateBlock(data, bs, be, matcher, litLen, lenCost, distCost) {
  const blen = be - bs;
  const dp = new Float64Array(blen + 1).fill(Infinity);
  const choice = new Int32Array(blen + 1);
  const choiceDist = new Int32Array(blen + 1);
  dp[0] = 0;
  let prevLen = 0, prevDist = 0;
  for (let i = 0; i < blen; i++) {
    const base = dp[i];
    const p = bs + i;
    const litCost = base + litLen[data[p]];
    if (litCost < dp[i + 1]) { dp[i + 1] = litCost; choice[i + 1] = 0; }
    if (i + MIN_MATCH <= blen) {
      const maxL = Math.min(MAX_MATCH, blen - i);
      let matches = null;
      if (prevLen >= 4) {
        let L = prevLen - 1;
        const src = p - prevDist;
        while (L < maxL && data[p + L] === data[src + L]) L++;
        if (L >= 3) matches = [[L, prevDist]];
      }
      const multi = matcher.findMulti(p, maxL);
      if (multi.length) matches = matches ? matches.concat(multi) : multi;
      if (matches) {
        const mLen = [0, 0, 0, 0], mDist = [0, 0, 0, 0];
        let mCnt = 0;
        for (let mi = 0; mi < matches.length; mi++) {
          const L = matches[mi][0], D = matches[mi][1];
          let k = 0;
          while (k < mCnt && mDist[k] !== D) k++;
          if (k < mCnt) { if (L > mLen[k]) mLen[k] = L; }
          else { mDist[mCnt] = D; mLen[mCnt] = L; mCnt++; }
        }
        for (let mi = 0; mi < mCnt; mi++) {
          const mlen = mLen[mi], mdist = mDist[mi];
          const dc = distCost[mdist];
          let prevL = -1;
          for (let s = 0; s < 29; s++) {
            const end = LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
            const L = Math.min(mlen, end);
            if (L < 3 || L === prevL) continue;
            prevL = L;
            const c = base + lenCost[L] + dc;
            if (c < dp[i + L]) { dp[i + L] = c; choice[i + L] = L; choiceDist[i + L] = mdist; }
            if (L === mlen) break;
          }
        }
        let bl = 0, bd = 0;
        for (let mi = 0; mi < mCnt; mi++) if (mLen[mi] > bl) { bl = mLen[mi]; bd = mDist[mi]; }
        prevLen = bl; prevDist = bd;
      } else { prevLen = 0; prevDist = 0; }
    } else { prevLen = 0; prevDist = 0; }
    matcher.insert(p);
  }
  const tokens = [];
  let i = blen;
  while (i > 0) {
    const L = choice[i];
    if (L === 0) { tokens.push([0, data[bs + i - 1]]); i--; }
    else { tokens.push([1, L, choiceDist[i]]); i -= L; }
  }
  tokens.reverse();
  return tokens;
}

function tokensToFreqs(tokens) {
  const litFreq = new Float64Array(286);
  const distFreq = new Float64Array(30);
  for (const t of tokens) {
    if (t[0] === 0) litFreq[t[1]]++;
    else { litFreq[257 + lenSymbol(t[1])]++; distFreq[distSymbol(t[2])]++; }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function rleLengths(seq) {
  const rle = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      while (run >= 11) { const take = Math.min(run, 138); rle.push([18, take - 11]); run -= take; }
      if (run >= 3) { rle.push([17, run - 3]); run = 0; }
      while (run > 0) { rle.push([0, 0]); run--; }
    } else {
      rle.push([v, 0]);
      run--;
      while (run >= 3) { const take = Math.min(run, 6); rle.push([16, take - 3]); run -= take; }
      while (run > 0) { rle.push([v, 0]); run--; }
    }
    let r = 1;
    while (i + r < seq.length && seq[i + r] === v) r++;
    i += r;
  }
  return rle;
}

function dynamicHeader(litLengths, distLengths) {
  let hlit = 29;
  while (hlit > 0 && litLengths[256 + hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLengths[hdist] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < 257 + hlit; i++) seq.push(litLengths[i]);
  for (let i = 0; i < 1 + hdist; i++) seq.push(distLengths[i]);
  const rle = rleLengths(seq);
  const clFreq = new Float64Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  let hclen = 18;
  while (hclen > 3 && clLengths[CL_ORDER[hclen]] === 0) hclen--;
  let bits = 3 + 5 + 5 + 4 + 3 * (hclen + 1);
  for (const [s, extra] of rle) {
    bits += clLengths[s];
    if (s === 16) bits += 2;
    else if (s === 17) bits += 3;
    else if (s === 18) bits += 7;
  }
  return { hlit, hdist, hclen, clLengths, rle, bits };
}

function writeDynamicBlock(w, tokens, litLengths, distLengths, hdr, isFinal) {
  const { codes: clCodes } = canonicalCodes(hdr.clLengths);
  w.writeBits(isFinal ? 1 : 0, 1);
  w.writeBits(2, 2);
  w.writeBits(hdr.hlit, 5);
  w.writeBits(hdr.hdist, 5);
  w.writeBits(hdr.hclen - 3, 4);
  for (let k = 0; k <= hdr.hclen; k++) w.writeBits(hdr.clLengths[CL_ORDER[k]], 3);
  for (const [s, extra] of hdr.rle) {
    w.writeBitsRev(clCodes[s], hdr.clLengths[s]);
    if (s === 16) w.writeBits(extra, 2);
    else if (s === 17) w.writeBits(extra, 3);
    else if (s === 18) w.writeBits(extra, 7);
  }
  const { codes: litCodes } = canonicalCodes(litLengths);
  const { codes: distCodes } = canonicalCodes(distLengths);
  for (const t of tokens) {
    if (t[0] === 0) {
      w.writeBitsRev(litCodes[t[1]], litLengths[t[1]]);
    } else {
      const ls = lenSymbol(t[1]);
      w.writeBitsRev(litCodes[257 + ls], litLengths[257 + ls]);
      if (LEN_EXTRA[ls] > 0) w.writeBits(t[1] - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbol(t[2]);
      w.writeBitsRev(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds] > 0) w.writeBits(t[2] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeBitsRev(litCodes[256], litLengths[256]);
}

function writeFixedBlock(w, tokens, isFinal) {
  w.writeBits(isFinal ? 1 : 0, 1);
  w.writeBits(1, 2);
  for (const t of tokens) {
    if (t[0] === 0) {
      const v = t[1];
      if (v < 144) w.writeBitsRev(0x30 + v, 8);
      else w.writeBitsRev(0x190 + (v - 144), 9);
    } else {
      const ls = lenSymbol(t[1]);
      if (ls <= 22) w.writeBitsRev(ls + 1, 7);
      else w.writeBitsRev(0xc0 + (ls - 23), 8);
      if (LEN_EXTRA[ls] > 0) w.writeBits(t[1] - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbol(t[2]);
      w.writeBitsRev(ds, 5);
      if (DIST_EXTRA[ds] > 0) w.writeBits(t[2] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeBitsRev(0, 7);
}

function writeStoredBlock(w, data, bs, be, isFinal) {
  w.align();
  let p = bs;
  let first = true;
  while (p < be || first) {
    const chunk = Math.min(65535, be - p);
    const last = (p + chunk >= be) && isFinal;
    w.buf[w.pos++] = last ? 1 : 0;
    w.buf[w.pos++] = chunk & 0xff;
    w.buf[w.pos++] = (chunk >>> 8) & 0xff;
    const nlen = (~chunk) & 0xffff;
    w.buf[w.pos++] = nlen & 0xff;
    w.buf[w.pos++] = (nlen >>> 8) & 0xff;
    w.buf.set(data.subarray(p, p + chunk), w.pos);
    w.pos += chunk;
    p += chunk;
    first = false;
  }
}

function fixedTokenBits(tokens) {
  let bits = 3;
  for (const t of tokens) {
    if (t[0] === 0) bits += FIXED_LIT_LEN[t[1]];
    else {
      const s = lenSymbol(t[1]);
      bits += FIXED_LIT_LEN[257 + s] + LEN_EXTRA[s] + 5 + DIST_EXTRA[distSymbol(t[2])];
    }
  }
  bits += 7;
  return bits;
}

function dynamicTokenBits(tokens, litLengths, distLengths) {
  let bits = 0;
  for (const t of tokens) {
    if (t[0] === 0) bits += litLengths[t[1]];
    else {
      const ls = lenSymbol(t[1]);
      bits += litLengths[257 + ls] + LEN_EXTRA[ls] + distLengths[distSymbol(t[2])] + DIST_EXTRA[distSymbol(t[2])];
    }
  }
  bits += litLengths[256];
  return bits;
}

// Compress `data` to a zlib stream with optimal-parse DEFLATE.
// Two passes per 128 KiB block: fixed-cost DP for token frequencies, then a
// true-cost DP. The cheaper chain limit serves pass 1 (frequencies only).
function deflateOptimal(data) {
  const CHAIN = 96, CHAIN1 = 32, BLOCK = 131072;
  const n = data.length;
  const matcher = new Matcher(data, CHAIN);
  const distLengths0 = new Uint8Array(30).fill(5);
  const costsFixed = buildCosts(FIXED_LIT_LEN, distLengths0);
  const out = new BitWriter(n + 1024);
  out.buf[out.pos++] = 0x78;
  out.buf[out.pos++] = 0x9c;
  let bs = 0;
  while (bs < n) {
    const be = Math.min(n, bs + BLOCK);
    const isFinal = be === n;
    const headSave = matcher.head.slice();
    matcher.chainLimit = CHAIN1;
    const tokens1 = deflateBlock(data, bs, be, matcher, costsFixed.litLen, costsFixed.lenCost, costsFixed.distCost);
    const f1 = tokensToFreqs(tokens1);
    for (let i = 0; i < 286; i++) f1.litFreq[i]++;
    for (let i = 0; i < 30; i++) f1.distFreq[i]++;
    const costs = buildCosts(huffmanLengths(f1.litFreq, 15), huffmanLengths(f1.distFreq, 15));
    matcher.head.set(headSave);
    matcher.inserted = bs;
    matcher.chainLimit = CHAIN;
    const tokens = deflateBlock(data, bs, be, matcher, costs.litLen, costs.lenCost, costs.distCost);
    const { litFreq, distFreq } = tokensToFreqs(tokens);
    const litLengths = huffmanLengths(litFreq, 15);
    const distLengths = huffmanLengths(distFreq, 15);
    let litCount = 0, distCount = 0;
    for (let i = 0; i < 286; i++) if (litLengths[i] > 0) litCount++;
    for (let i = 0; i < 30; i++) if (distLengths[i] > 0) distCount++;
    if (litCount < 2) for (let i = 0; i < 286; i++) if (litFreq[i] === 0) { litLengths[i] = 1; break; }
    if (distCount < 2) for (let i = 0; i < 30; i++) if (distFreq[i] === 0) { distLengths[i] = 1; break; }
    const hdr = dynamicHeader(litLengths, distLengths);
    const dynBits = hdr.bits + dynamicTokenBits(tokens, litLengths, distLengths);
    const fixedBits = fixedTokenBits(tokens);
    const chunks = Math.max(1, Math.ceil((be - bs) / 65535));
    const storedBits = ((be - bs) + 5 * chunks) * 8;
    if (storedBits <= dynBits && storedBits <= fixedBits) writeStoredBlock(out, data, bs, be, isFinal);
    else if (fixedBits <= dynBits) writeFixedBlock(out, tokens, isFinal);
    else writeDynamicBlock(out, tokens, litLengths, distLengths, hdr, isFinal);
    bs = be;
  }
  out.align();
  const adler = adler32(data);
  out.buf[out.pos++] = (adler >>> 24) & 0xff;
  out.buf[out.pos++] = (adler >>> 16) & 0xff;
  out.buf[out.pos++] = (adler >>> 8) & 0xff;
  out.buf[out.pos++] = adler & 0xff;
  return out.bytes();
}

// ------------------------------------------------------------------- driver
// One run answers every instance in /input/<id>/image.png, writing
// /output/<id>/image.png (creating the directory). Env overrides exist for
// local runs: MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR.
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const { form, data } = screen(rgba, width, height);
  const idat = deflateOptimal(data);
  const png = pngOfForm(width, height, form, idat);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}

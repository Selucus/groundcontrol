#!/usr/bin/env node
// Generates the tray icons and the 1024px app-icon source as PNGs, with no dependencies.
//
//   node scripts/gen-icons.mjs
//
// Output:
//   src-tauri/icons/tray/tray-template.png   black glyph, macOS template image (adapts to light/dark)
//   src-tauri/icons/tray/tray-dim.png        same glyph at low alpha (core unreachable)
//   src-tauri/icons/tray/tray-red.png        red glyph, non-template (something crashed)
//   src-tauri/icons/source/app-icon-1024.png app icon source for `tauri icon`
//
// The glyph is a "dock": three containers standing on a pier. Shapes are defined on an
// 18x18 grid and rasterised with 8x8 supersampling for anti-aliasing.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "icons");

// ---------- PNG encoding ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** rgba: Uint8Array of w*h*4 */
function encodePng(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------- shapes ----------
/** Rounded rect coverage test in unit space. */
function inRoundRect(px, py, r) {
  const { x0, y0, x1, y1, rad } = r;
  if (px < x0 || px > x1 || py < y0 || py > y1) return false;
  const cx = Math.min(Math.max(px, x0 + rad), x1 - rad);
  const cy = Math.min(Math.max(py, y0 + rad), y1 - rad);
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= rad * rad;
}

// The dock glyph on an 18x18 grid.
const GLYPH = [
  // containers
  { x0: 2, y0: 7.5, x1: 6.3, y1: 12, rad: 0.8 },
  { x0: 6.9, y0: 3.5, x1: 11.1, y1: 12, rad: 0.8 },
  { x0: 11.7, y0: 7.5, x1: 16, y1: 12, rad: 0.8 },
  // pier
  { x0: 0.8, y0: 12.9, x1: 17.2, y1: 14.6, rad: 0.85 },
  // piles
  { x0: 3, y0: 14, x1: 4.4, y1: 16.6, rad: 0.5 },
  { x0: 13.6, y0: 14, x1: 15, y1: 16.6, rad: 0.5 },
];
// Slots cut out of the containers so they read as boxes, not blobs (tall one gets two).
const CUTS = [
  { x0: 3.6, y0: 9, x1: 4.7, y1: 10.6, rad: 0.3 },
  { x0: 8.45, y0: 5.2, x1: 9.55, y1: 7, rad: 0.3 },
  { x0: 8.45, y0: 8.6, x1: 9.55, y1: 10.4, rad: 0.3 },
  { x0: 13.3, y0: 9, x1: 14.4, y1: 10.6, rad: 0.3 },
];

/**
 * Rasterise the glyph.
 * @param size output px
 * @param grid units the glyph grid maps onto (glyph is drawn at offset `off` units)
 */
function glyphCoverage(size, { grid = 18, off = 0 } = {}) {
  const ss = 8;
  const cov = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hit = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = ((x + (sx + 0.5) / ss) / size) * grid - off;
          const v = ((y + (sy + 0.5) / ss) / size) * grid - off;
          if (GLYPH.some((r) => inRoundRect(u, v, r)) && !CUTS.some((r) => inRoundRect(u, v, r))) hit++;
        }
      }
      cov[y * size + x] = hit / (ss * ss);
    }
  }
  return cov;
}

function solid(size, cov, [r, g, b], alpha = 1) {
  const out = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    out[i * 4] = r;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = b;
    out[i * 4 + 3] = Math.round(cov[i] * alpha * 255);
  }
  return out;
}

function write(rel, size, rgba) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, encodePng(size, size, rgba));
  console.log(`wrote ${rel} (${size}x${size})`);
}

// ---------- tray icons (36px = 18pt @2x) ----------
const TRAY = 36;
const trayCov = glyphCoverage(TRAY);
write("tray/tray-template.png", TRAY, solid(TRAY, trayCov, [0, 0, 0]));
write("tray/tray-dim.png", TRAY, solid(TRAY, trayCov, [0, 0, 0], 0.35));
write("tray/tray-red.png", TRAY, solid(TRAY, trayCov, [0xe5, 0x3e, 0x3e]));

// ---------- app icon (1024px): rounded-square gradient tile + white glyph ----------
{
  const S = 1024;
  const out = new Uint8Array(S * S * 4);
  // macOS icon grid: 824px tile centred, ~185px corner radius.
  const tile = { x0: 100, y0: 100, x1: 924, y1: 924, rad: 185 };
  // Glyph fills ~560px of the tile: 18 grid units -> 560px, centred.
  const gScale = 560 / 18;
  const gOff = (S - 560) / 2;
  const ss = 4;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let tileHit = 0;
      let glyphHit = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const px = x + (sx + 0.5) / ss;
          const py = y + (sy + 0.5) / ss;
          if (!inRoundRect(px, py, tile)) continue;
          tileHit++;
          const u = (px - gOff) / gScale;
          const v = (py - gOff + 20) / gScale;
          if (GLYPH.some((r) => inRoundRect(u, v, r)) && !CUTS.some((r) => inRoundRect(u, v, r))) glyphHit++;
        }
      }
      const i = (y * S + x) * 4;
      const t = tileHit / (ss * ss);
      const gcov = glyphHit / (ss * ss);
      // vertical gradient: indigo -> deep blue
      const k = y / S;
      const bg = [Math.round(0x4f + (0x1e - 0x4f) * k), Math.round(0x46 + (0x2a - 0x46) * k), Math.round(0xe5 + (0x8a - 0xe5) * k)];
      const fg = gcov / Math.max(t, 1e-6);
      out[i] = Math.round(bg[0] + (255 - bg[0]) * fg);
      out[i + 1] = Math.round(bg[1] + (255 - bg[1]) * fg);
      out[i + 2] = Math.round(bg[2] + (255 - bg[2]) * fg);
      out[i + 3] = Math.round(t * 255);
    }
  }
  write("source/app-icon-1024.png", S, out);
}

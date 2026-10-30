// The sales site's one dither pipeline, for still images (camelai-salessite
// app/components/dither/core.ts and scripts/generate-og-images.ts): a low-res
// intensity field, 8x8 Bayer ordering into a 5-step palette, nearest-neighbour
// upscale. Every piece of store art draws through this.
//
// It borrows @napi-rs/canvas and the fonts from the sales site checkout
// (SALESSITE, default ~/Projects/camelai-salessite).

import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, "../../..");
export const SALES = process.env.SALESSITE ?? join(process.env.HOME, "Projects/camelai-salessite");
const require = createRequire(join(SALES, "package.json"));
export const { createCanvas, loadImage, GlobalFonts, Path2D } = require("@napi-rs/canvas");

// Display face, pixel label face, body face (plans/009-dither-design-key.md §1.3).
GlobalFonts.registerFromPath(join(SALES, "public/fonts/camelCoolFont-Regular.ttf"), "CamelCool");
GlobalFonts.registerFromPath(join(SALES, "scripts/fonts/Silkscreen-Regular.ttf"), "Silkscreen");
GlobalFonts.registerFromPath(join(SALES, "scripts/fonts/Figtree.ttf"), "Figtree");

export const BAYER8 = (() => {
  let m = [[0]];
  while (m.length < 8) {
    const n = m.length;
    const next = Array.from({ length: n * 2 }, () => new Array(n * 2).fill(0));
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const v = m[y][x] * 4;
        next[y][x] = v;
        next[y][x + n] = v + 2;
        next[y + n][x] = v + 3;
        next[y + n][x + n] = v + 1;
      }
    }
    m = next;
  }
  return m.flat().map((v) => (v + 0.5) / 64);
})();

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

// The site's palettes (plans/009 §1.1). MONO is the dark theme's ramp, ground
// to ink. BLUE is the same ramp run through signal blue, the site's one accent:
// use it sparingly, for the premium piece.
export const MONO = 0;
export const BLUE = 1;
export const PAPER = 2;
export const PALETTES = [
  ["#0b0b0c", "#2c2c31", "#6e6e77", "#b3b1aa", "#f4f2ea"].map(rgb),
  ["#0b0b0c", "#132a45", "#2d63a3", "#5aa7ff", "#f4f2ea"].map(rgb),
  ["#f6f4ee", "#c6c3ba", "#8a888f", "#3f3f45", "#111113"].map(rgb),
];

// Flat steps of a ramp, which dither to nothing: 0, 1/4 … 1.
export const STEP = [0, 0.25, 0.5, 0.75, 1];

export function hash2(x, y) {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = (h ^ (h >> 13)) | 0;
  h = Math.imul(h, 1274126177);
  return ((h ^ (h >> 16)) >>> 0) / 4294967296;
}

export const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));

// One brightness (0..1) and one palette index per cell.
export class Field {
  constructor(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.v = new Float32Array(cols * rows);
    this.p = new Uint8Array(cols * rows);
  }
  in(x, y) {
    return x >= 0 && y >= 0 && x < this.cols && y < this.rows;
  }
  get(x, y) {
    return this.in(x, y) ? this.v[y * this.cols + x] : 0;
  }
  set(x, y, v, p) {
    if (!this.in(x, y)) return;
    this.v[y * this.cols + x] = v;
    if (p !== undefined) this.p[y * this.cols + x] = p;
  }
  each(fn) {
    for (let y = 0; y < this.rows; y++) for (let x = 0; x < this.cols; x++) fn(x, y);
  }
  // Paint at `cell` px a cell into ctx at (ox, oy).
  paint(ctx, cell, ox = 0, oy = 0) {
    for (let y = 0; y < this.rows; y++) {
      for (let x = 0; x < this.cols; x++) {
        const i = y * this.cols + x;
        const pal = PALETTES[this.p[i]];
        const t = clamp(this.v[i]) * (pal.length - 1);
        const b = Math.floor(t);
        const idx = Math.min(pal.length - 1, t - b > BAYER8[(y & 7) * 8 + (x & 7)] ? b + 1 : b);
        const [r, g, bl] = pal[idx];
        ctx.fillStyle = `rgb(${r},${g},${bl})`;
        ctx.fillRect(ox + x * cell, oy + y * cell, cell, cell);
      }
    }
  }
  canvas(cell) {
    const c = createCanvas(this.cols * cell, this.rows * cell);
    this.paint(c.getContext("2d"), cell);
    return c;
  }
}

// The camelAI camel (web/public/favicon.svg, its second path), facing left.
const CAMEL_D = [...readFileSync(join(REPO, "web/public/favicon.svg"), "utf8").matchAll(/ d="([^"]+)"/g)][1][1];
const CAMEL_BOX = { x: 99, y: 83, w: 269, h: 300 };

// The camel as a cell mask `h` cells tall: mask[y][x] is true where it covers
// more than half a cell. Pass flip to face it right.
export function camelMask(h, { flip = false } = {}) {
  const ss = 6;
  const s = (h / CAMEL_BOX.h) * ss;
  const w = Math.ceil(CAMEL_BOX.w * (h / CAMEL_BOX.h));
  const c = createCanvas(w * ss, h * ss);
  const ctx = c.getContext("2d");
  ctx.scale(s, s);
  ctx.translate(-CAMEL_BOX.x, -CAMEL_BOX.y);
  ctx.fillStyle = "#fff";
  ctx.fill(new Path2D(CAMEL_D));
  const data = ctx.getImageData(0, 0, w * ss, h * ss).data;
  const mask = [];
  for (let y = 0; y < h; y++) {
    const row = [];
    for (let x = 0; x < w; x++) {
      let on = 0;
      for (let sy = 0; sy < ss; sy++)
        for (let sx = 0; sx < ss; sx++) on += data[((y * ss + sy) * w * ss + x * ss + sx) * 4 + 3] > 127;
      row.push(on > (ss * ss) / 2);
    }
    mask.push(flip ? row.reverse() : row);
  }
  return mask;
}

// A four-point sparkle: a plus with arms of `r` cells, dimmer at the tips.
export function sparkle(f, cx, cy, r, v = 1, p) {
  f.set(cx, cy, v, p);
  for (let k = 1; k <= r; k++) {
    const vk = k === r ? Math.max(STEP[2], v - 0.25) : v;
    f.set(cx + k, cy, vk, p);
    f.set(cx - k, cy, vk, p);
    f.set(cx, cy + k, vk, p);
    f.set(cx, cy - k, vk, p);
  }
}

export function save(canvas, path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, canvas.toBuffer("image/png"));
}

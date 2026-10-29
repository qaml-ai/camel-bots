// Direction "tokens": credit is a thin square token struck with the camelAI
// camel. Each pack shows one of its tokens lifted up and turned to the camera,
// glowing, over its pile: a small pile for 500, a handful of stacks for 1,000,
// a vault for 2,500. camelBot Plus is the camel under a full moon, the one
// piece in blue; the moon glows in the same rings of light as the packs' token.
//
// Run: node docs/store-art/tokens/render.mjs  (writes tokens/out/*.png)

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BLUE, Field, MONO, STEP, camelMask, hash2, save, sparkle } from "../lib/dither.mjs";
import { storePreview } from "../lib/preview.mjs";
import { storePreviewLight } from "./preview-light.mjs";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "out");

// Glow in flat bands: each band is one fixed Bayer level, so a pool of light
// reads as designed rings of dots, not static. `bands` is [[r, v], ...] with r
// the normalised radius each band ends at.
function banded(r, bands) {
  for (const [end, v] of bands) if (r < end) return v;
  return 0;
}

// ---------------------------------------------------------------------------
// Two ways to strike a token's face; FACE picks one, for the hero and every
// stack top alike, so the stack tops are miniatures of the hero.
//   ink:  a bright face, STEP[3] only on its bottom-right rim; on the hero the
//         camel is the logo's silhouette, flat at ground, as on Plus's moon.
//   dark: the camelAI logo tile; a dark face inside a 2-cell rim, STEP[4] top
//         and left, STEP[3] right and bottom; the camel in STEP[4] with a
//         STEP[3] edge on its right and bottom, and a ground shadow up-left.
// ---------------------------------------------------------------------------

const FACES = {
  ink: { face: STEP[4], rimLit: STEP[4], rimDim: STEP[3], rim: 1, mark: 0, markEdge: STEP[2] },
  dark: { face: STEP[1], rimLit: STEP[4], rimDim: STEP[3], rim: 2, mark: STEP[4], markEdge: STEP[3], shadow: 0 },
};
let FACE = FACES.ink;

// The value of a struck face at a cell: `inMark(x, y)` says where the camel
// (or, on a stack top, its mark) is. On a stack top (`mini`) the ink face's
// mark is STEP[2] with no edge: at 4 x 2 cells a ground-black mark on white
// reads as an eye or a dice pip.
function strike(inMark, x, y, mini = false) {
  const F = FACE;
  const m = inMark(x, y);
  if (F === FACES.ink) {
    if (mini) return m ? STEP[2] : F.face;
    if (m) return F.mark;
    if (inMark(x - 1, y) || inMark(x, y - 1)) return F.markEdge;
    return F.face;
  }
  if (m) return !inMark(x + 1, y) || !inMark(x, y + 1) ? F.markEdge : F.mark;
  if (inMark(x - 1, y - 1)) return F.shadow;
  return F.face;
}

// ---------------------------------------------------------------------------
// Stack tokens: square tokens in 2:1 isometric. (X, Y) is the centre of the
// top face; S its half-width, H = S / 2 its half-height, T its thickness. The
// top is the hero's face seen from above, with a short mark where the camel is
// struck (too small here to draw as a camel).
// ---------------------------------------------------------------------------

const TK = { S: 8, T: 2, G: 10 };

// Columns far from the hero sit outside the pool's light: they drop one flat
// step, so a big pile fades into the dark without dithering its tokens.
const dimStep = (v, dim) => (dim ? STEP[Math.max(0, Math.round(v * 4) - dim)] : v);

function stackToken(f, X, Y, { S, T }, top, dim = 0, pal = MONO, sideDim = 0) {
  const H = S / 2;
  // Distance in rows from (x, y) to the top face's nearest edge, and which.
  const edge = (x, y) => {
    const a = (x + 0.5 - X) / S;
    const b = (y + 0.5 - Y) / H;
    if (Math.abs(a) + Math.abs(b) > 1) return null;
    const u = (1 + a + b) / 2;
    const w = (1 - a + b) / 2;
    const back = Math.min(u, w) * 2 * H;
    const front = Math.min(1 - u, 1 - w) * 2 * H;
    return { e: Math.min(back, front), front: front < back };
  };
  const inMark = (x, y) => {
    const q = edge(x, y);
    return q !== null && q.e >= 2.6;
  };
  for (let y = Y - H; y < Y + H + T; y++) {
    for (let x = X - S; x < X + S; x++) {
      const q = edge(x, y);
      if (q) {
        if (!top) continue;
        let v;
        if (q.e < 1) v = q.front ? FACE.rimDim : FACE.rimLit;
        else v = strike(inMark, x, y, true);
        f.set(x, y, dimStep(v, dim), pal);
        continue;
      }
      // The two side faces under the front edges.
      const dx = x + 0.5 - X;
      const dy = y + 0.5 - Y;
      const left = dx < 0;
      const yEdge = left ? H * (1 + dx / S) : H * (1 - dx / S);
      const d = dy - yEdge;
      if (d <= 0 || d > T) continue;
      let v;
      if (d > T - 1) v = 0; // the seam to the token below
      else v = left ? STEP[3] : STEP[2];
      f.set(x, y, dimStep(v, dim + sideDim), pal);
    }
  }
}

// A column of n tokens standing on the floor point (X, Yf).
function column(f, X, Yf, n, dim = 0, tk = TK, pal = MONO, sideDim = 0) {
  for (let k = 0; k < n; k++) {
    const j = k === 0 ? 0 : Math.floor(hash2(X * 7 + k, Yf * 13) * 3) - 1;
    stackToken(f, X + j, Yf - (k + 1) * tk.T, tk, k === n - 1, dim, pal, sideDim);
  }
}

// ---------------------------------------------------------------------------
// The hero token: one of the credit tokens lifted up and turned to the camera,
// the camel struck into its face big enough to read. The face is L cells
// square with 1-cell notches at the corners. The camera looks down on the
// pile, so the token's lit thickness shows above it, D cells deep.
// ---------------------------------------------------------------------------

function heroToken(f, cx, cy, L, D = 2, ring = 2) {
  const cells = [];
  const put = (x, y, v) => cells.push([x, y, v]);
  const x0 = Math.round(cx - L / 2);
  const y0 = Math.round(cy - L / 2);
  // The camelAI logo's camel, the same 24-cell silhouette as Plus's, so the
  // packs and the plan show one camel.
  const mask = camelMask(PLUS_CAMEL);
  const mh = mask.length;
  const mw = mask[0].length;
  const mx0 = x0 + Math.round((L - mw) / 2);
  const my0 = y0 + Math.round((L - mh) / 2);
  const camel = (x, y) => {
    const i = x - mx0;
    const j = y - my0;
    return j >= 0 && j < mh && i >= 0 && i < mw && mask[j][i];
  };
  const R = FACE.rim;
  for (let j = -D; j < L; j++) {
    for (let i = 0; i < L; i++) {
      const x = x0 + i;
      const y = y0 + j;
      const end = i === 0 || i === L - 1;
      if (j < 0) {
        // The token's thickness, lit from above, with its notched ends.
        if (j === -D && end) continue;
        put(x, y, STEP[3]);
        continue;
      }
      if (end && (j === 0 || j === L - 1)) continue; // the notches
      let v;
      if (Math.min(i, j, L - 1 - i, L - 1 - j) < R) {
        // The rim: lit on the top and left, dimmer on the right and bottom.
        const lit = R === 1 ? i < L - 1 && j < L - 1 : i + j < L - 1;
        v = lit ? FACE.rimLit : FACE.rimDim;
      } else if (FACE === FACES.ink) v = camel(x, y) ? 0 : FACE.face; // flat, as on Plus's moon
      else v = strike(camel, x, y);
      put(x, y, v);
    }
  }
  // A ring of ground round it, to lift it off whatever is behind.
  const on = new Set(cells.map(([x, y]) => `${x},${y}`));
  for (const [x, y] of cells)
    for (let oy = -ring; oy <= ring; oy++)
      for (let ox = -ring; ox <= ring; ox++) if (!on.has(`${x + ox},${y + oy}`)) f.set(x + ox, y + oy, 0, MONO);
  for (const [x, y, v] of cells) f.set(x, y, v, MONO);
  return { x0, y0: y0 - D, L };
}

// ---------------------------------------------------------------------------
// The packs: one camera, one token size, more credit as the pack grows
// ---------------------------------------------------------------------------

const PACK = { cols: 170, rows: 60, cell: 4 }; // 680 x 240, the item image
// The camel's height in cells, on the hero token and on Plus alike.
const PLUS_CAMEL = 24;
const FY = 50; // the floor line of the front row
const CX = 85;
const HERO = { x: CX - 1, y: 27, L: 30, halo: 22 };
// A glint on the hero's top edge. Off: anywhere on the token it reads as light
// on glass or as a picture hook.
const HERO_GLINT = false;

function packArt({ pool, cols, glints = [], dimAt = 99, backDim = 0, nearDim = 0 }) {
  const f = new Field(PACK.cols, PACK.rows);
  // The hero's halo (the same rings of light as Plus's moon, in grey) and
  // the pool of light on the floor, in bands.
  f.each((x, y) => {
    const r = Math.hypot((x + 0.5 - CX) / pool.rx, (y + 0.5 - (FY + 1)) / pool.ry);
    const pv = banded(r, [
      [0.5, STEP[1]],
      [0.68, 0.1875],
      [0.82, 0.125],
      [0.93, 0.0625],
      [1, 0.03125],
    ]);
    const hr = Math.hypot(x + 0.5 - HERO.x, y + 0.5 - HERO.y) / HERO.halo;
    const hv = banded(hr, [
      [1.12, 0.1875],
      [1.32, 0.125],
      [1.6, 0.0625],
      [1.95, 0.03125],
    ]);
    f.set(x, y, Math.max(pv, hv), MONO);
  });
  // The hero's shadow on the floor: a flat stepped lozenge, 12 / 18 / 12.
  const sx = HERO.x - 0.5;
  for (const [y, w] of [
    [FY, 12],
    [FY + 1, 18],
    [FY + 2, 12],
  ])
    for (let x = Math.round(sx - w / 2); x < Math.round(sx + w / 2); x++) f.set(x, y, 0, MONO);
  const sorted = [...cols].sort((p, q) => q[0] - p[0] || Math.abs(q[1]) - Math.abs(p[1]));
  const back = Math.max(...cols.map((c) => c[0]));
  const sparks = [];
  for (const [row, dx, n, glint] of sorted) {
    const X = CX + dx;
    const Yf = FY - row * (TK.G / 2);
    // A contact shadow, to the lower right.
    for (let y = Yf - 6; y < Yf + 8; y++)
      for (let x = X - TK.S; x < X + TK.S + 6; x++) {
        const a = (x + 0.5 - X - 3) / (TK.S + 1);
        const b = (y + 0.5 - Yf - 1) / ((TK.S + 1) / 2);
        if (Math.abs(a) + Math.abs(b) <= 1) f.set(x, y, 0, MONO);
      }
    // Dimmer to the sides and at the back; the columns right beside the hero
    // drop a step too, so it stays the brightest, clearest thing.
    const near = Math.abs(dx) <= 24 && row > 0 ? nearDim : 0;
    const dim = (Math.abs(dx) > dimAt ? 1 : 0) + (row === back && row > 0 ? backDim : 0) + near;
    column(f, X, Yf, n, dim);
    // A glint on the top token's back corner.
    if (glint) sparks.push([X, Yf - n * TK.T - TK.S / 2, glint]);
  }
  // The hero token, floating over its shadow, a glint on its top edge a third
  // of the way in.
  const h = heroToken(f, HERO.x, HERO.y, HERO.L);
  const heroGlint = HERO_GLINT ? [[h.x0 + Math.round(h.L / 3), h.y0, 2]] : [];
  for (const [x, y, r] of [...sparks, ...glints, ...heroGlint]) sparkle(f, x, y, r);
  return f;
}

// Columns as [row, X offset from the centre, tokens]. Row 0 is the front;
// a row sits G / 2 rows behind the one in front of it.
// mirror() takes [row, x, left n, right n, left glint, right glint].
const mirror = (list) => list.flatMap(([r, x, n, m = n, gl, gr]) => [[r, -x, n, gl], [r, x, m, gr]]);

const PACKS = {
  pack500: {
    pool: { rx: 50, ry: 9 },
    cols: [
      [0, -22, 5],
      [0, 22, 4, 1],
      [0, 40, 1], // one loose token, on the floor beside the stack
    ],
  },
  pack1000: {
    pool: { rx: 66, ry: 10 },
    cols: mirror([
      [2, 26, 7, 8, 0, 2],
      [1, 56, 2, 2],
      [0, 38, 4, 3, 1, 0],
    ]),
  },
  pack2500: {
    pool: { rx: 96, ry: 12 },
    dimAt: 62,
    backDim: 1,
    nearDim: 1,
    cols: mirror([
      [4, 32, 10, 10, 2, 0],
      [4, 58, 9, 8],
      [4, 84, 6, 7],
      [2, 20, 8, 9],
      [2, 45, 7, 6, 1, 2],
      [2, 70, 5, 5],
      [0, 32, 3, 4, 0, 1],
      [0, 58, 3, 2, 1, 0],
      [0, 84, 1, 2],
    ]),
  },
};

// ---------------------------------------------------------------------------
// camelBot Plus: the camel under a full moon, the one piece in blue. Discord
// shows a subscription's image in a circle, so it all sits inside one, every
// sparkle at least 3 cells in from its edge. With `credit`, a short stack of
// the same tokens stands on the dune by the camel's feet, lit by the moon.
// ---------------------------------------------------------------------------

const PLUS = { size: 50, cell: 5 }; // exactly 250 x 250

function plusArt({ credit = false } = {}) {
  const n = PLUS.size;
  const f = new Field(n, n);
  const moon = { x: 26, y: 21, r: 15 };
  const duneY = (x) => 38.8 + 2.7 * Math.cos((x - 20) * 0.083) + 0.6 * Math.sin(x * 0.27);
  const farY = (x) => 35.6 + 1.7 * Math.sin(x * 0.14 + 2.2);
  f.each((x, y) => {
    const dx = x + 0.5 - moon.x;
    const dy = y + 0.5 - moon.y;
    const r = Math.hypot(dx, dy) / moon.r;
    let v;
    // The moon: one clean flat disc. (Seas, in any value, read as dirt here.)
    if (r < 1) v = STEP[4];
    else
      v = banded(r, [
        [1.1, STEP[3]],
        [1.24, 0.625],
        [1.42, STEP[2]],
        [1.64, 0.375],
        [9, STEP[1]], // flat out to the corners: no dark specks in the square view
      ]);
    const far = farY(x + 0.5);
    if (y + 0.5 >= far) v = y + 0.5 < far + 1 ? STEP[2] : STEP[1]; // a far dune the moon rises behind
    const top = duneY(x + 0.5);
    if (y + 0.5 >= top) v = y + 0.5 < top + 1 ? STEP[2] : 0; // the crest, moonlit from behind
    f.set(x, y, v, BLUE);
  });
  if (credit) column(f, 12, 40, 3, 0, { S: 6, T: 2, G: 7 }, BLUE, 1);
  const h = PLUS_CAMEL;
  const mask = camelMask(h);
  const w = mask[0].length;
  const ox = Math.round(moon.x - w / 2 - 1);
  const oy = Math.round(duneY(moon.x) - h + 1.5);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) if (mask[y][x]) f.set(ox + x, oy + y, 0, BLUE);
  sparkle(f, 10, 11, 2, 1, MONO);
  sparkle(f, 43, 30, 1, 1, MONO);
  return f;
}

// ---------------------------------------------------------------------------

// The set the founder approved on 2026-10-29: the ink face, and Plus without
// the stack (at 80 px the stack is a blue speck by the camel's chest that does
// not read as credit; the plain camel and moon read at once). FACES.dark and
// plusArt({ credit: true }) are the variants it was chosen over.
const art = {};
FACE = FACES.ink;
for (const [k, spec] of Object.entries(PACKS)) {
  art[k] = packArt(spec).canvas(PACK.cell);
  save(art[k], join(OUT, `${k}.png`));
}
art.plan = plusArt().canvas(PLUS.cell);
save(art.plan, join(OUT, "plan.png"));
save(storePreview(art), join(OUT, "preview.png"));
save(storePreview(art, 1), join(OUT, "preview-1x.png"));
save(storePreviewLight(art), join(OUT, "preview-light.png"));
console.log("wrote", OUT);

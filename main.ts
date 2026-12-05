// cutest-puppy — "Draw the Cutest Puppy" (make.fun)
// A program that draws ONE cute puppy, entirely with code, and writes it
// to /output/entry.png (1024x1024 PNG, under 1 MiB).
//
// How it works: pure Node 22 standard library only — no dependencies, no
// network, no randomness, no clock. The picture is rasterised pixel by
// pixel from signed-distance-field shapes (ellipses, circles, capsules,
// polylines) composited back to front with analytic anti-aliasing, then
// encoded as a PNG with node:zlib. Two runs write byte-identical files.
//
// Run locally:  mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts
// The grader runs it with no env set, so it writes to /output/entry.png.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------
const W = 1024;
const H = 1024;

// ---------------------------------------------------------------------------
// Tiny SDF helpers. All distances are in canvas pixels; y grows downwards.
// ---------------------------------------------------------------------------
type V2 = [number, number];

function sdCircle(px: number, py: number, cx: number, cy: number, r: number): number {
  return Math.hypot(px - cx, py - cy) - r;
}

// Ellipse SDF (approximate, exact enough for soft cartoon shapes).
function sdEllipse(px: number, py: number, cx: number, cy: number, rx: number, ry: number): number {
  const dx = (px - cx) / rx;
  const dy = (py - cy) / ry;
  const k = Math.hypot(dx, dy);
  if (k === 0) return -Math.min(rx, ry);
  // Scale the radial distance back to pixel units.
  const s = Math.min(rx, ry);
  return (k - 1) * s;
}

// Rotated ellipse SDF.
function sdEllipseRot(
  px: number, py: number, cx: number, cy: number,
  rx: number, ry: number, angDeg: number,
): number {
  const a = (angDeg * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const dx = px - cx;
  const dy = py - cy;
  // Rotate the point by -a into the ellipse's local frame.
  const lx = dx * cos + dy * sin;
  const ly = -dx * sin + dy * cos;
  return sdEllipse(lx, ly, 0, 0, rx, ry);
}

// Capsule (line segment with round caps) SDF — used for strokes.
function sdSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy;
  let t = len2 === 0 ? 0 : (wx * vx + wy * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * vx;
  const cy = ay + t * vy;
  return Math.hypot(px - cx, py - cy);
}

// Rounded box SDF (iq).
function sdRoundBox(px: number, py: number, cx: number, cy: number, hx: number, hy: number, r: number): number {
  const qx = Math.abs(px - cx) - (hx - r);
  const qy = Math.abs(py - cy) - (hy - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

// Four-point sparkle (a plus sign with tapered arms).
function sdSparkle(px: number, py: number, cx: number, cy: number, size: number): number {
  const x = Math.abs(px - cx);
  const y = Math.abs(py - cy);
  // Distance to the vertical bar and the horizontal bar, tapered.
  const v = Math.max(x - size * 0.14, y - size);
  const h = Math.max(x - size, y - size * 0.14);
  return Math.min(v, h);
}

// Small heart: union of two circles and a 45-degree rotated square below.
function sdHeart(px: number, py: number, cx: number, cy: number, s: number): number {
  const d1 = sdCircle(px, py, cx - s * 0.30, cy - s * 0.20, s * 0.36);
  const d2 = sdCircle(px, py, cx + s * 0.30, cy - s * 0.20, s * 0.36);
  // Rotated square (diamond) forming the point of the heart.
  const a = Math.PI / 4;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const dx = px - cx;
  const dy = py - (cy + s * 0.16);
  const lx = dx * cos + dy * sin;
  const ly = -dx * sin + dy * cos;
  const d3 = sdRoundBox(lx, ly, 0, 0, s * 0.40, s * 0.40, s * 0.08);
  return Math.min(d1, d2, d3);
}

// ---------------------------------------------------------------------------
// Palette (warm, soft, storybook)
// ---------------------------------------------------------------------------
type RGB = [number, number, number];
const C = {
  bgTop: [255, 246, 230] as RGB,      // cream
  bgBottom: [255, 224, 186] as RGB,   // warm peach
  glow: [255, 252, 244] as RGB,       // soft light behind the pup
  fur: [240, 190, 110] as RGB,        // golden fur
  furDark: [214, 154, 74] as RGB,     // shading / outline
  ear: [198, 132, 66] as RGB,         // floppy ears
  earInner: [232, 178, 128] as RGB,   // inner ear
  cream: [255, 247, 232] as RGB,      // muzzle / chest
  dark: [46, 31, 22] as RGB,          // eyes / nose / mouth
  noseHi: [122, 84, 66] as RGB,       // nose highlight
  blush: [255, 158, 158] as RGB,      // cheek blush
  tongue: [255, 143, 163] as RGB,     // tongue
  tongueLine: [214, 96, 120] as RGB,  // tongue centre line
  bow: [228, 87, 78] as RGB,          // coral-red bow
  bowDark: [196, 58, 52] as RGB,
  heart: [255, 150, 170] as RGB,      // floating hearts
  sparkle: [255, 214, 120] as RGB,    // sparkles
  shadow: [146, 94, 52] as RGB,       // ground shadow
  brow: [176, 118, 58] as RGB,        // eyebrows
};

// ---------------------------------------------------------------------------
// Draw list. Each op paints one filled SDF shape. Ops are composited back
// to front; `a` is the peak opacity (0..1), `feather` the AA width in px.
// bbox lets the rasteriser skip pixels far from the shape.
// ---------------------------------------------------------------------------
interface Op {
  sdf: (x: number, y: number) => number;
  fill: RGB;
  a: number;
  feather: number;
  bbox: [number, number, number, number]; // x0, y0, x1, y1 (inclusive)
}

const ops: Op[] = [];
function addOp(
  sdf: (x: number, y: number) => number,
  fill: RGB,
  a: number,
  feather: number,
  bbox: [number, number, number, number],
): void {
  ops.push({ sdf, fill, a, feather, bbox });
}

function bb(cx: number, cy: number, r: number): [number, number, number, number] {
  return [cx - r - 4, cy - r - 4, cx + r + 4, cy + r + 4];
}

// --- soft background bokeh (very faint, painted first) ----------------------
addOp((x, y) => sdCircle(x, y, 180, 210, 90), [255, 255, 255], 0.35, 24, bb(180, 210, 110));
addOp((x, y) => sdCircle(x, y, 860, 160, 70), [255, 255, 255], 0.30, 24, bb(860, 160, 90));
addOp((x, y) => sdCircle(x, y, 890, 830, 80), [255, 255, 255], 0.28, 24, bb(890, 830, 100));
addOp((x, y) => sdCircle(x, y, 130, 800, 60), [255, 255, 255], 0.28, 24, bb(130, 800, 80));

// --- ground shadow -----------------------------------------------------------
addOp((x, y) => sdEllipse(x, y, 512, 905, 330, 42), C.shadow, 0.20, 26, [150, 830, 875, 980]);

// --- ears (behind the head) --------------------------------------------------
addOp((x, y) => sdEllipseRot(x, y, 245, 500, 92, 195, -24), C.ear, 1, 1.6, [90, 280, 400, 720]);
addOp((x, y) => sdEllipseRot(x, y, 779, 500, 92, 195, 24), C.ear, 1, 1.6, [624, 280, 934, 720]);
// inner ear
addOp((x, y) => sdEllipseRot(x, y, 252, 505, 52, 140, -24), C.earInner, 1, 1.6, [160, 340, 345, 675]);
addOp((x, y) => sdEllipseRot(x, y, 772, 505, 52, 140, 24), C.earInner, 1, 1.6, [679, 340, 864, 675]);

// --- head outline (slightly darker, peeks out as a rim) ----------------------
addOp((x, y) => sdEllipse(x, y, 512, 470, 308, 292), C.furDark, 1, 1.6, [190, 160, 835, 780]);
// --- head --------------------------------------------------------------------
addOp((x, y) => sdEllipse(x, y, 512, 470, 300, 284), C.fur, 1, 1.6, [198, 168, 827, 772]);
// --- soft shading on the lower-right of the head -----------------------------
addOp((x, y) => sdEllipse(x, y, 700, 640, 190, 150), C.furDark, 0.18, 60, [480, 460, 830, 800]);
// --- forehead light ------------------------------------------------------------
addOp((x, y) => sdEllipse(x, y, 470, 300, 150, 90), [255, 226, 170], 0.35, 60, [290, 190, 650, 410]);

// --- forehead tuft (three little fur spikes) ----------------------------------
addOp((x, y) => sdEllipseRot(x, y, 470, 190, 26, 52, -18), C.fur, 1, 1.6, [425, 125, 520, 250]);
addOp((x, y) => sdEllipseRot(x, y, 512, 178, 26, 58, 0), C.fur, 1, 1.6, [470, 105, 555, 245]);
addOp((x, y) => sdEllipseRot(x, y, 554, 190, 26, 52, 18), C.fur, 1, 1.6, [505, 125, 600, 250]);

// --- chest / front paws (below the head) ---------------------------------------
addOp((x, y) => sdEllipse(x, y, 512, 800, 210, 120), C.cream, 1, 1.6, [280, 660, 745, 930]);
addOp((x, y) => sdEllipse(x, y, 420, 880, 78, 52), C.cream, 1, 1.6, [330, 815, 510, 945]);
addOp((x, y) => sdEllipse(x, y, 604, 880, 78, 52), C.cream, 1, 1.6, [514, 815, 694, 945]);
// toe lines on the paws
for (const [px0, py0, px1, py1] of [
  [400, 862, 400, 905],
  [428, 858, 428, 908],
  [584, 858, 584, 908],
  [612, 862, 612, 905],
] as const) {
  addOp((x, y) => sdSegment(x, y, px0, py0, px1, py1) - 3, C.furDark, 0.55, 1.4, [px0 - 8, py0 - 8, px1 + 8, py1 + 8]);
}

// --- muzzle (cream patch on the lower face) -------------------------------------
addOp((x, y) => sdEllipse(x, y, 512, 600, 205, 140), C.cream, 1, 1.6, [295, 448, 730, 752]);

// --- blush ----------------------------------------------------------------------
addOp((x, y) => sdEllipse(x, y, 330, 585, 46, 28), C.blush, 0.55, 14, [270, 545, 390, 625]);
addOp((x, y) => sdEllipse(x, y, 694, 585, 46, 28), C.blush, 0.55, 14, [634, 545, 754, 625]);

// --- eyes: big, glossy, oversized ----------------------------------------------
const EYE_Y = 448;
const EYE_R = 60;
for (const ex of [392, 632]) {
  // white of the eye is skipped: a cartoon pup's eyes are all dark gloss.
  addOp((x, y) => sdCircle(x, y, ex, EYE_Y, EYE_R), C.dark, 1, 1.6, bb(ex, EYE_Y, EYE_R + 4));
  // big highlight, top-left
  addOp((x, y) => sdCircle(x, y, ex - 20, EYE_Y - 22, 19), [255, 255, 255], 1, 1.4, bb(ex - 20, EYE_Y - 22, 23));
  // small second highlight, bottom-right
  addOp((x, y) => sdCircle(x, y, ex + 20, EYE_Y + 22, 9), [255, 255, 255], 0.9, 1.4, bb(ex + 20, EYE_Y + 22, 13));
  // upper lid: a thin fur-coloured cap so the eyes sit *in* the face
  // (kept shallow so the eyes stay big and round, not sleepy)
  addOp((x, y) => sdEllipse(x, y, ex, EYE_Y - EYE_R - 8, 64, 14), C.fur, 1, 1.6, [ex - 70, EYE_Y - EYE_R - 26, ex + 70, EYE_Y - EYE_R + 10]);
}
// eyelashes: two tiny flicks at the outer top of each eye
for (const [ax, ay, bx, by] of [
  [340, 396, 322, 378],
  [356, 388, 344, 366],
  [684, 396, 702, 378],
  [668, 388, 680, 366],
] as const) {
  addOp((x, y) => sdSegment(x, y, ax, ay, bx, by) - 3.5, C.dark, 1, 1.4, [Math.min(ax, bx) - 8, Math.min(ay, by) - 8, Math.max(ax, bx) + 8, Math.max(ay, by) + 8]);
}
// eyebrows: soft, short, gently arched (never slanting down at the centre)
addOp((x, y) => sdSegment(x, y, 352, 358, 394, 346) - 4, C.brow, 0.9, 2.5, [344, 334, 402, 366]);
addOp((x, y) => sdSegment(x, y, 630, 346, 672, 358) - 4, C.brow, 0.9, 2.5, [622, 334, 680, 366]);

// --- nose ------------------------------------------------------------------------
addOp((x, y) => sdEllipse(x, y, 512, 566, 48, 34), C.dark, 1, 1.6, [458, 526, 566, 606]);
// nose shine
addOp((x, y) => sdEllipse(x, y, 496, 556, 13, 8), C.noseHi, 1, 1.4, [478, 543, 514, 569]);

// --- mouth: little "w" under the nose ----------------------------------------------
addOp((x, y) => sdSegment(x, y, 512, 600, 486, 632) - 4, C.dark, 1, 1.4, [478, 592, 520, 640]);
addOp((x, y) => sdSegment(x, y, 486, 632, 462, 620) - 4, C.dark, 1, 1.4, [454, 612, 494, 640]);
addOp((x, y) => sdSegment(x, y, 512, 600, 538, 632) - 4, C.dark, 1, 1.4, [504, 592, 546, 640]);
addOp((x, y) => sdSegment(x, y, 538, 632, 562, 620) - 4, C.dark, 1, 1.4, [530, 612, 570, 640]);

// --- tongue peeking out (rounded, not boxy) -----------------------------------
addOp((x, y) => sdEllipse(x, y, 512, 670, 30, 28), C.tongue, 1, 1.6, [476, 636, 548, 702]);
addOp((x, y) => sdSegment(x, y, 512, 654, 512, 688) - 2, C.tongueLine, 0.8, 1.4, [506, 648, 518, 694]);

// --- bow on the right ear -------------------------------------------------------------
addOp((x, y) => sdEllipseRot(x, y, 700, 300, 34, 22, -30), C.bow, 1, 1.6, [655, 265, 745, 335]);
addOp((x, y) => sdEllipseRot(x, y, 758, 300, 34, 22, 30), C.bow, 1, 1.6, [713, 265, 803, 335]);
addOp((x, y) => sdCircle(x, y, 729, 300, 14), C.bowDark, 1, 1.6, bb(729, 300, 18));

// --- floating hearts & sparkles ---------------------------------------------------------
addOp((x, y) => sdHeart(x, y, 150, 330, 30), C.heart, 0.9, 1.6, [110, 290, 190, 375]);
addOp((x, y) => sdHeart(x, y, 880, 430, 22), C.heart, 0.85, 1.6, [850, 400, 910, 460]);
addOp((x, y) => sdSparkle(x, y, 165, 620, 22), C.sparkle, 0.9, 1.4, [135, 590, 195, 650]);
addOp((x, y) => sdSparkle(x, y, 872, 640, 18), C.sparkle, 0.9, 1.4, [848, 616, 896, 664]);
addOp((x, y) => sdSparkle(x, y, 830, 230, 16), C.sparkle, 0.85, 1.4, [808, 208, 852, 252]);

// ---------------------------------------------------------------------------
// Rasterise: background gradient + radial glow, then the ops back to front.
// ---------------------------------------------------------------------------
function render(): Uint8Array {
  const img = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    // Vertical gradient, cream -> peach.
    let r = C.bgTop[0] + (C.bgBottom[0] - C.bgTop[0]) * t;
    let g = C.bgTop[1] + (C.bgBottom[1] - C.bgTop[1]) * t;
    let b = C.bgTop[2] + (C.bgBottom[2] - C.bgTop[2]) * t;
    for (let x = 0; x < W; x++) {
      // Soft radial glow centred on the puppy's face.
      const gd = Math.hypot(x - 512, y - 470) / 620;
      const glow = Math.max(0, 1 - gd) * 0.3;
      let pr = r + (C.glow[0] - r) * glow;
      let pg = g + (C.glow[1] - g) * glow;
      let pb = b + (C.glow[2] - b) * glow;
      for (const op of ops) {
        const [x0, y0, x1, y1] = op.bbox;
        if (x < x0 || x > x1 || y < y0 || y > y1) continue;
        const d = op.sdf(x + 0.5, y + 0.5);
        if (d > op.feather) continue;
        // Coverage: 1 deep inside, 0 outside, smooth across `feather` px.
        const cov = Math.max(0, Math.min(1, 0.5 - d / (2 * op.feather)));
        const a = cov * op.a;
        if (a <= 0) continue;
        pr = pr * (1 - a) + op.fill[0] * a;
        pg = pg * (1 - a) + op.fill[1] * a;
        pb = pb * (1 - a) + op.fill[2] * a;
      }
      const i = (y * W + x) * 4;
      img[i] = Math.round(Math.max(0, Math.min(255, pr)));
      img[i + 1] = Math.round(Math.max(0, Math.min(255, pg)));
      img[i + 2] = Math.round(Math.max(0, Math.min(255, pb)));
      img[i + 3] = 255;
    }
  }
  return img;
}

// ---------------------------------------------------------------------------
// Minimal deterministic PNG encoder (filter 0, zlib level 9, CRC32).
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function encodePng(img: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W);
  dv.setUint32(4, H);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = W * 4 + 1;
  const raw = new Uint8Array(stride * H);
  for (let y = 0; y < H; y++) {
    raw[y * stride] = 0; // filter: none
    raw.set(img.subarray(y * W * 4, (y + 1) * W * 4), y * stride + 1);
  }
  const idat = deflateSync(raw, { level: 9 });

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    png.set(p, off);
    off += p.length;
  }
  return png;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function main(): void {
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const png = encodePng(render());
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'entry.png');
  writeFileSync(outPath, png);
  console.log(`wrote ${outPath} (${png.length} bytes, ${W}x${H})`);
}

main();

/**
 * A picture for a bot's look in Discord made small enough to set (set_bot_profile, set_app_pictures): a look's picture
 * or banner is 700 KB at most here, and one camel-builder draws (generate_image) is a PNG of about 1.3 MB. Such a PNG
 * is halved (each side, each pixel the average of four) until it fits: a 1,024 px square drawing becomes 512 px, which
 * Discord shows sharp (its largest avatar is about 128 px). Only 8-bit, non-interlaced PNGs without a palette (grey,
 * grey and alpha, RGB, RGBA: what image models make) are read here.
 */
import { crc32, deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Channels per PNG color type: grey, RGB, grey and alpha, RGBA. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
/** A side is never halved below this. */
const SMALLEST = 128;
/** The most pixels read here (a 5,000 px square): what image models make is far less. */
const MAX_PIXELS = 25_000_000;

/** A PNG's pixels: `channels` bytes each, row by row. */
export interface Pixels { width: number; height: number; colorType: number; channels: number; data: Uint8Array }

/**
 * `png` at most `maxBytes`: as it is when it fits, else halved until it does. Null when it can't be: not a PNG read
 * here, or still too large at SMALLEST px a side.
 */
export function shrinkPng(png: Uint8Array, maxBytes: number): Uint8Array | null {
  if (png.byteLength <= maxBytes) return png;
  let image = decodePng(png);
  if (!image) return null;
  while (Math.min(image.width, image.height) >= 2 * SMALLEST) {
    image = halve(image);
    const out = encode(image);
    if (out.byteLength <= maxBytes) return out;
  }
  return null;
}

/** What a filter predicts from the byte to the left (a), above (b) and above-left (c). */
function predict(filter: number, a: number, b: number, c: number): number {
  if (filter === 0) return 0;
  if (filter === 1) return a;
  if (filter === 2) return b;
  if (filter === 3) return (a + b) >> 1;
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** The pixels of a PNG read here; null for any other file. */
export function decodePng(png: Uint8Array): Pixels | null {
  const bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(SIGNATURE)) return null;
  let header: { width: number; height: number; depth: number; colorType: number; interlace: number } | null = null;
  const idat: Buffer[] = [];
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString("latin1", at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (body.length !== length) return null;
    if (type === "IHDR" && length >= 13) header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8]!, colorType: body[9]!, interlace: body[12]! };
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    at += 12 + length;
  }
  if (!header || header.depth !== 8 || header.interlace !== 0 || !CHANNELS[header.colorType]) return null;
  const { width, height, colorType } = header;
  if (!width || !height || width * height > MAX_PIXELS) return null;
  const channels = CHANNELS[colorType]!;
  const stride = width * channels;
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(idat)); } catch { return null; }
  if (raw.length < (stride + 1) * height) return null;
  const data = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    if (filter > 4) return null;
    const from = y * (stride + 1) + 1, row = y * stride, up = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? data[row + x - channels]! : 0;
      const b = y ? data[up + x]! : 0;
      const c = y && x >= channels ? data[up + x - channels]! : 0;
      data[row + x] = raw[from + x]! + predict(filter, a, b, c);
    }
  }
  return { width, height, colorType, channels, data };
}

/** Half as wide and as high: each pixel the average of the four it covers (their colours weighted by their alpha). */
function halve({ width, height, colorType, channels, data }: Pixels): Pixels {
  const w = width >> 1, h = height >> 1;
  const out = new Uint8Array(w * h * channels);
  const alpha = channels === 2 || channels === 4 ? channels - 1 : -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p0 = (2 * y * width + 2 * x) * channels, p1 = p0 + channels, p2 = p0 + width * channels, p3 = p2 + channels;
      const at = (y * w + x) * channels;
      if (alpha < 0) {
        for (let k = 0; k < channels; k++) out[at + k] = (data[p0 + k]! + data[p1 + k]! + data[p2 + k]! + data[p3 + k]! + 2) >> 2;
        continue;
      }
      const a0 = data[p0 + alpha]!, a1 = data[p1 + alpha]!, a2 = data[p2 + alpha]!, a3 = data[p3 + alpha]!;
      const sum = a0 + a1 + a2 + a3;
      out[at + alpha] = (sum + 2) >> 2;
      for (let k = 0; k < alpha; k++) out[at + k] = sum ? Math.round((data[p0 + k]! * a0 + data[p1 + k]! * a1 + data[p2 + k]! * a2 + data[p3 + k]! * a3) / sum) : 0;
    }
  }
  return { width: w, height: h, colorType, channels, data: out };
}

/** A PNG of the pixels: each row with the filter that leaves the smallest bytes, as encoders choose. */
function encode({ width, height, colorType, channels, data }: Pixels): Buffer {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  /** The byte at (x, y) less what `filter` predicts for it. */
  const filtered = (filter: number, y: number, x: number) => {
    const row = y * stride, up = row - stride;
    const a = x >= channels ? data[row + x - channels]! : 0;
    const b = y ? data[up + x]! : 0;
    const c = y && x >= channels ? data[up + x - channels]! : 0;
    return (data[row + x]! - predict(filter, a, b, c)) & 0xff;
  };
  for (let y = 0; y < height; y++) {
    let best = 0, least = Infinity;
    for (let filter = 0; filter <= 4; filter++) {
      let score = 0;
      for (let x = 0; x < stride && score < least; x++) {
        const value = filtered(filter, y, x);
        score += value < 128 ? value : 256 - value;
      }
      if (score < least) { best = filter; least = score; }
    }
    const to = y * (stride + 1);
    raw[to] = best;
    for (let x = 0; x < stride; x++) raw[to + 1 + x] = filtered(best, y, x);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = colorType;
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

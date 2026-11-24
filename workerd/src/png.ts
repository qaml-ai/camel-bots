// Pure zero-dependency host PNG encoder using workerd's native CompressionStream("deflate") + CRC32.
// Encodes RGBA8 (width * height * 4 bytes) into a valid RFC 2083 PNG Uint8Array.

const IMAGE_RENDER_LIMITS = {
  maxDimension: 2048,
  maxPixels: 4_194_304,
  maxOutputBytes: 8 * 1024 * 1024,
} as const;

export interface RenderedPng {
  data: Uint8Array;
  width: number;
  height: number;
}

function checkDimension(value: unknown, name: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > IMAGE_RENDER_LIMITS.maxDimension
  ) {
    throw new RangeError(`${name} must be an integer from 1 to ${IMAGE_RENDER_LIMITS.maxDimension}`);
  }
  return value;
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

// Precomputed IEEE 802.3 CRC32 table
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(typeBytes: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i++) {
    c = CRC_TABLE[(c ^ typeBytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new Uint8Array([
    type.charCodeAt(0),
    type.charCodeAt(1),
    type.charCodeAt(2),
    type.charCodeAt(3),
  ]);
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out.set(typeBytes, 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(typeBytes, data), false);
  return out;
}

async function zlibDeflate(input: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  const writePromise = writer.write(input).then(() => writer.close());
  const readPromise = new Response(cs.readable).arrayBuffer();
  const [, buf] = await Promise.all([writePromise, readPromise]);
  return new Uint8Array(buf);
}

export async function encodePng(
  rgba: Uint8Array,
  widthInput: unknown,
  heightInput: unknown,
): Promise<RenderedPng> {
  const width = checkDimension(widthInput, "width");
  const height = checkDimension(heightInput, "height");
  if (width * height > IMAGE_RENDER_LIMITS.maxPixels) {
    throw new RangeError(
      `Image ${width}x${height} exceeds the ${IMAGE_RENDER_LIMITS.maxPixels} pixel limit`,
    );
  }
  if (!(rgba instanceof Uint8Array)) {
    throw new TypeError("rgba must be a Uint8Array or ArrayBuffer");
  }
  const expectedLen = width * height * 4;
  if (rgba.byteLength !== expectedLen) {
    throw new RangeError(
      `rgba byteLength is ${rgba.byteLength}; expected ${expectedLen} (${width} * ${height} * 4 for RGBA8)`,
    );
  }

  // Build PNG scanlines: 1 filter byte (0 = None) + width*4 RGBA bytes per row
  const rowBytes = width * 4;
  const raw = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const dstOff = y * (rowBytes + 1);
    raw[dstOff] = 0; // Filter type 0 (None)
    raw.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), dstOff + 1);
  }

  const compressed = await zlibDeflate(raw);

  // IHDR chunk (13 bytes): width, height, bitDepth=8, colorType=6 (RGBA), comp=0, filter=0, interlace=0
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdrData[8] = 8; // 8-bit depth
  ihdrData[9] = 6; // RGBA
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const ihdr = makeChunk("IHDR", ihdrData);
  const idat = makeChunk("IDAT", compressed);
  const iend = makeChunk("IEND", new Uint8Array(0));

  const png = new Uint8Array(PNG_SIGNATURE.length + ihdr.length + idat.length + iend.length);
  let offset = 0;
  png.set(PNG_SIGNATURE, offset);
  offset += PNG_SIGNATURE.length;
  png.set(ihdr, offset);
  offset += ihdr.length;
  png.set(idat, offset);
  offset += idat.length;
  png.set(iend, offset);

  if (png.byteLength > IMAGE_RENDER_LIMITS.maxOutputBytes) {
    throw new RangeError(
      `Encoded PNG is ${(png.byteLength / 1024 / 1024).toFixed(1)} MiB; at most ${IMAGE_RENDER_LIMITS.maxOutputBytes / 1024 / 1024} MiB`,
    );
  }
  return { data: png, width, height };
}

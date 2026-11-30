import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { PictureWorker } from "../src/runtime/pictures.ts";
import { PICTURE_WORDS, PICTURE_LIMITS, pngHasAlpha } from "../src/runtime/picture.ts";

const png = (width = 8, height = 4) => sharp({ create: { width, height, channels: 3,
  background: { r: 240, g: 10, b: 20 } } }).png().toBuffer();

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A generated JPEG's EXIF: rotate 90 degrees and GPS latitude 40°30'N. */
function withGpsAndRotation(jpeg: Buffer): Buffer {
  const tiff = Buffer.alloc(92);
  tiff.write("II", 0); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(2, 8);
  tiff.writeUInt16LE(0x0112, 10); tiff.writeUInt16LE(3, 12); tiff.writeUInt32LE(1, 14); tiff.writeUInt16LE(6, 18);
  tiff.writeUInt16LE(0x8825, 22); tiff.writeUInt16LE(4, 24); tiff.writeUInt32LE(1, 26); tiff.writeUInt32LE(38, 30);
  tiff.writeUInt16LE(2, 38);
  tiff.writeUInt16LE(1, 40); tiff.writeUInt16LE(2, 42); tiff.writeUInt32LE(2, 44); tiff.write("N\0", 48);
  tiff.writeUInt16LE(2, 52); tiff.writeUInt16LE(5, 54); tiff.writeUInt32LE(3, 56); tiff.writeUInt32LE(68, 60);
  [40, 1, 30, 1, 0, 1].forEach((value, i) => tiff.writeUInt32LE(value, 68 + i * 4));
  const exif = Buffer.concat([Buffer.from("Exif\0\0"), tiff]), marker = Buffer.alloc(4);
  marker.writeUInt16BE(0xffe1, 0); marker.writeUInt16BE(exif.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), marker, exif, jpeg.subarray(2)]);
}

test("real worker redraws JPEG/WebP/PNG, strips trailing data, rotates EXIF and drops GPS", async t => {
  const worker = new PictureWorker(); t.after(() => worker.close());
  const original = await sharp(await png()).jpeg().toBuffer();
  const input = withGpsAndRotation(original);
  const before = await sharp(input).metadata();
  assert.equal(before.orientation, 6);
  assert.ok(before.exif && before.exif.includes(Buffer.from([0x25, 0x88])), "input has a GPS IFD pointer");
  const result = await worker.redraw(Buffer.concat([input, Buffer.from("private-trailing-data")]));
  assert.equal(result.format, "jpg");
  assert.deepEqual([result.width, result.height], [4, 8]);
  const after = await sharp(result.bytes).metadata();
  for (const key of ["exif", "icc", "xmp", "iptc", "orientation"] as const) assert.equal(after[key], undefined);
  assert.equal(Buffer.from(result.bytes).includes(Buffer.from("private-trailing-data")), false);
  const webp = await sharp(await png()).webp().toBuffer();
  assert.equal((await worker.redraw(webp)).format, "jpg");
  assert.equal((await worker.redraw(await png())).format, "jpg");
  const resized = await worker.redraw(await png(3000, 2));
  assert.equal(resized.width, 2048); assert.ok(resized.height >= 1);
  assert.ok(resized.bytes.length <= PICTURE_LIMITS.outputBytes);
});

test("animated GIF retains only its first frame", async t => {
  const worker = new PictureWorker(); t.after(() => worker.close());
  // Two small frames, red then blue, laid out vertically for sharp's raw pageHeight input.
  const raw = Buffer.alloc(4 * 4 * 2 * 3);
  for (let pixel = 0; pixel < 32; pixel++) raw[pixel * 3 + (pixel < 16 ? 0 : 2)] = 255;
  const input = await sharp(raw, { raw: { width: 4, height: 8, channels: 3, pageHeight: 4 } }).gif({ loop: 0, delay: [100, 100] }).toBuffer();
  assert.equal((await sharp(input, { animated: true }).metadata()).pages, 2);
  const result = await worker.redraw(input);
  assert.deepEqual([result.width, result.height], [4, 4]);
  const { data } = await sharp(result.bytes).raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[0] > 230 && data[1] < 25 && data[2] < 25, "first frame remains red");
  assert.equal((await sharp(result.bytes).metadata()).pages, undefined);
});

test("asset jobs keep PNG transparency and redraw opaque pictures as 4:4:4 JPEG", async t => {
  const worker = new PictureWorker(); t.after(() => worker.close());
  const transparent = await sharp({ create: { width: 8, height: 4, channels: 4, background: "#1238" } }).png().toBuffer();
  const result = await worker.redrawAsset(transparent);
  assert.equal(result.format, "png");
  assert.ok(pngHasAlpha(result.bytes));
  assert.deepEqual(await sharp(result.bytes).raw().toBuffer(), await sharp(transparent).raw().toBuffer());
  const opaque = await png();
  for (const input of [opaque, await sharp(opaque).jpeg().toBuffer()]) {
    const jpg = await worker.redrawAsset(input);
    assert.equal(jpg.format, "jpg");
    assert.deepEqual([jpg.width, jpg.height], [8, 4]);
    assert.equal((await sharp(jpg.bytes).metadata()).chromaSubsampling, "4:4:4");
  }
});

test("corrupt file and decompression bomb fail without preventing a later job", async t => {
  const worker = new PictureWorker(); t.after(() => worker.close());
  const valid = await png();
  await assert.rejects(worker.redraw(valid.subarray(0, 36)), { message: PICTURE_WORDS.corrupt });
  const huge = Buffer.from(valid);
  huge.writeUInt32BE(2049, 16); huge.writeUInt32BE(2048, 20);
  huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29);
  await assert.rejects(worker.redraw(huge), { message: PICTURE_WORDS.pixels });
  assert.equal((await worker.redraw(valid)).width, 8);
});


test("transparent input is flattened onto Discord's embed colour before JPEG encoding", async t => {
  const worker = new PictureWorker(); t.after(() => worker.close());
  for (const alpha of [0, 0.5, 1]) {
    const input = await sharp({ create: { width: 8, height: 4, channels: 4,
      background: { r: 255, g: 255, b: 255, alpha } } }).png().toBuffer();
    const result = await worker.redraw(input);
    assert.equal(result.format, "jpg");
    const metadata = await sharp(result.bytes).metadata();
    assert.equal(metadata.format, "jpeg");
    assert.equal(metadata.hasAlpha, false);
    const { data, info } = await sharp(result.bytes).raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.channels, 3);
    for (let channel = 0; channel < 3; channel++) {
      const background = [43, 45, 49][channel];
      const expected = background + alpha * (255 - background);
      assert.ok(Math.abs(data[channel] - expected) <= 3, `channel ${channel}: ${data[channel]} vs ${expected}`);
    }
  }
});

test("a maximum-size upload fits in one parse frame", async t => {
  const worker = new PictureWorker(); t.after(() => worker.close());
  const jpeg = await sharp(await png()).jpeg().toBuffer();
  const input = Buffer.alloc(PICTURE_LIMITS.inputBytes);
  jpeg.copy(input);
  const result = await worker.redraw(input);
  assert.equal(result.format, "jpg");
  assert.deepEqual([result.width, result.height], [8, 4]);
  assert.ok(result.bytes.length < jpeg.length + 100);
});

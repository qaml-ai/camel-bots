// ctx.files.info's picture sizes, read from headers (src/runtime/image-info.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { imageInfo } from "../src/runtime/image-info.ts";

const u16 = (value: number, little = false) => little ? [value & 0xff, value >> 8] : [value >> 8, value & 0xff];
const u32 = (value: number) => [value >>> 24, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
const ascii = (text: string) => [...text].map(char => char.charCodeAt(0));

test("imageInfo: PNG, GIF, JPEG (past EXIF, progressive) and WebP's three headers; anything else is no picture", () => {
  const png = Uint8Array.from([0x89, ...ascii("PNG\r\n\x1a\n"), ...u32(13), ...ascii("IHDR"), ...u32(1920), ...u32(1080), 8, 6, 0, 0, 0, ...deflateSync(Buffer.alloc(1))]);
  assert.deepEqual(imageInfo(png), { format: "png", width: 1920, height: 1080 });
  assert.deepEqual(imageInfo(Uint8Array.from([...ascii("GIF89a"), ...u16(320, true), ...u16(240, true), 0])), { format: "gif", width: 320, height: 240 });
  // An APP1 (EXIF) segment first, then DQT, then a progressive start of frame (SOF2).
  const exif = [0xff, 0xe1, ...u16(2 + 300), ...new Array(300).fill(0)];
  const jpeg = Uint8Array.from([0xff, 0xd8, ...exif, 0xff, 0xdb, ...u16(4), 0, 0, 0xff, 0xc2, ...u16(17), 8, ...u16(600), ...u16(800), 3, ...new Array(9).fill(0), 0xff, 0xd9]);
  assert.deepEqual(imageInfo(jpeg), { format: "jpeg", width: 800, height: 600 });
  const riff = (chunk: string, body: number[]) => Uint8Array.from([...ascii("RIFF"), ...u32(0), ...ascii("WEBP"), ...ascii(chunk), ...u32(body.length), ...body, ...new Array(8).fill(0)]);
  assert.deepEqual(imageInfo(riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...u16(640, true), ...u16(480, true)])), { format: "webp", width: 640, height: 480 });
  const bits = (100 - 1) | ((50 - 1) << 14);
  assert.deepEqual(imageInfo(riff("VP8L", [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, bits >>> 24])), { format: "webp", width: 100, height: 50 });
  assert.deepEqual(imageInfo(riff("VP8X", [0, 0, 0, 0, 4095 & 0xff, 4095 >> 8, 0, 1999 & 0xff, 1999 >> 8, 0])), { format: "webp", width: 4096, height: 2000 });
  for (const other of [new Uint8Array(0), Uint8Array.from(ascii("hello, world, not a picture")), png.slice(0, 20), Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff]), Uint8Array.from([...ascii("ftypqt  "), ...new Array(30).fill(0)])]) {
    assert.equal(imageInfo(other), undefined);
  }
});

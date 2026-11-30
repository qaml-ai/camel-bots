import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { ASSET_PICTURE, PICTURE_LIMITS, PICTURE_WORDS, pngHasAlpha, readPictureResponse } from "../src/runtime/picture.ts";
import { pictureResponse } from "./fixtures/picture-response.ts";

test("the input pixel limit and refusal match 2048 by 2048", () => {
  assert.equal(PICTURE_LIMITS.pixels, 4_194_304);
  assert.equal(PICTURE_WORDS.pixels, "Use a picture of at most 2048 by 2048 pixels.");
});

const rgba = await sharp({ create: { width: 1, height: 1, channels: 4, background: "#1234" } }).png().toBuffer();

function pngWithSize(size: number) {
  const text = Buffer.alloc(size - rgba.length, 0x20);
  text.writeUInt32BE(text.length - 12);
  text.write("tEXtComment\0", 4);
  text.writeUInt32BE(crc32(text.subarray(4, -4)), text.length - 4);
  return Buffer.concat([rgba.subarray(0, -12), text, rgba.subarray(-12)]);
}

test("asset replies admit bounded PNGs and JPEGs whose dimensions match", () => {
  const result = { bytes: rgba.toString("base64"), format: "png", width: 1, height: 1 };
  assert.deepEqual(readPictureResponse({ result }, "asset"), { ...result, bytes: rgba });
  assert.deepEqual(readPictureResponse(pictureResponse, "asset"), readPictureResponse(pictureResponse));
  assert.throws(() => readPictureResponse({ result }, "picture"), { code: "worker" });
  const atLimit = pngWithSize(ASSET_PICTURE.outputBytes);
  assert.deepEqual(readPictureResponse({ result: { ...result, bytes: atLimit.toString("base64") } }, "asset").bytes, atLimit);
  for (const patch of [{ bytes: rgba.subarray(0, -12).toString("base64") }, { width: 2 }, { format: "gif" },
    { format: "jpg" }, { bytes: pngWithSize(ASSET_PICTURE.outputBytes + 1).toString("base64") }]) {
    assert.throws(() => readPictureResponse({ result: { ...result, ...patch } }, "asset"), { code: "worker" });
  }
});

test("PNG alpha comes from the colour type or a tRNS chunk before image data", async () => {
  const grayAlpha = await sharp(rgba).toColourspace("b-w").png().toBuffer();
  const rgb = await sharp(rgba).removeAlpha().png().toBuffer();
  const trns = Buffer.alloc(18);
  trns.writeUInt32BE(6);
  trns.write("tRNS", 4);
  trns.writeUInt32BE(crc32(trns.subarray(4, -4)), 14);
  const beforeData = rgb.indexOf("IDAT") - 4;
  const withTrns = Buffer.concat([rgb.subarray(0, beforeData), trns, rgb.subarray(beforeData)]);
  assert.equal(rgba[25], 6);
  assert.equal(grayAlpha[25], 4);
  for (const png of [rgba, grayAlpha, withTrns]) assert.ok(pngHasAlpha(png));
  for (const bytes of [rgb, Buffer.from(pictureResponse.result.bytes, "base64"), rgba.subarray(0, 26),
    withTrns.subarray(0, beforeData + 10), Buffer.concat([rgb.subarray(0, -12), trns, rgb.subarray(-12)])]) {
    assert.equal(pngHasAlpha(bytes), false);
  }
});

test("a bounded JPEG reply is converted from base64 only after its shape is checked", () => {
  const result = readPictureResponse(pictureResponse);
  assert.deepEqual(result, { ...pictureResponse.result, bytes: Buffer.from(pictureResponse.result.bytes, "base64") });
  for (const error of ["type", "input", "pixels", "corrupt", "output", "worker"]) {
    assert.throws(() => readPictureResponse({ error }), { code: error });
  }
});

test("untrusted replies cannot smuggle bad shapes, sizes, formats or error codes into storage", () => {
  const valid = pictureResponse.result;
  const large = Buffer.alloc(PICTURE_LIMITS.outputBytes + 1).toString("base64");
  const invalid: unknown[] = [null, [], true, "ok", {}, { error: null }, { error: "__proto__" }, { error: "refused" },
    { error: "worker", result: valid }, { result: valid, extra: 1 }, { type: "exit", code: 0 },
    { result: null }, { result: [] },
    ...Object.keys(valid).map(key => ({ result: Object.fromEntries(Object.entries(valid).filter(([name]) => name !== key)) })),
    ...[{ format: "png" }, { format: "jpeg" }, { extra: 1 },
      { width: 0 }, { width: -1 }, { width: 2049 }, { height: 2049 }, { height: 1.5 }, { width: "1" }, { height: NaN },
      { bytes: [] }, { bytes: "" }, { bytes: "!!!!" }, { bytes: valid.bytes + "\n" }, { bytes: large },
      { bytes: "A".repeat(4 * Math.ceil(PICTURE_LIMITS.outputBytes / 3) + 4) },
      { width: 2 }, { height: 2 },
      { bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") },
      { bytes: Buffer.from([255, 216, 255]).toString("base64") },
      { bytes: Buffer.from(valid.bytes, "base64").subarray(0, -2).toString("base64") },
    ].map(patch => ({ result: { ...valid, ...patch } })),
  ];
  for (const response of invalid) assert.throws(() => readPictureResponse(response), { code: "worker" });
});

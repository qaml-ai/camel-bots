import assert from "node:assert/strict";
import { test } from "node:test";
import { PICTURE_LIMITS, PICTURE_WORDS, readPictureResponse } from "../src/runtime/picture.ts";
import { pictureResponse } from "./fixtures/picture-response.ts";

test("the input pixel limit and refusal match 4096 by 4096", () => {
  assert.equal(PICTURE_LIMITS.pixels, 16_777_216);
  assert.equal(PICTURE_WORDS.pixels, "Use a picture of at most 4096 by 4096 pixels.");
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

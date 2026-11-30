import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  IMAGE_RENDER_LIMITS,
  crc32,
  createCfSvgRenderer,
  encodeRgbaToPng,
  renderSvgToPngPure,
  type ResvgConstructorLike,
} from "../src/runtime/cf-image-render.ts";
import {
  createCloudflareImagesAssetRedraw,
  createCloudflareImagesRedraw,
  type CloudflareImagesBinding,
} from "../src/runtime/cf-pictures.ts";
import { RenderPlatformError } from "../src/runtime/image-render.ts";
import { imageInfo } from "../src/runtime/image-info.ts";
import { resolveSvgPictures } from "../src/runtime/svg-pictures.ts";
import { ASSET_PICTURE, PICTURE_LIMITS, PictureError } from "../src/runtime/picture.ts";

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface ParsedPngChunk {
  type: string;
  data: Uint8Array;
  crc: number;
  expectedCrc: number;
}

/** Independently parse a PNG file into chunks and compute CRC32 for each chunk. */
function parsePngChunks(bytes: Uint8Array): ParsedPngChunk[] {
  assert.ok(bytes.byteLength >= 8, "PNG must be at least 8 bytes");
  assert.deepEqual(bytes.subarray(0, 8), PNG_SIGNATURE, "PNG signature mismatch");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: ParsedPngChunk[] = [];
  let offset = 8;
  while (offset < bytes.byteLength) {
    assert.ok(offset + 12 <= bytes.byteLength, "Truncated PNG chunk");
    const length = view.getUint32(offset, false);
    const typeBytes = bytes.subarray(offset + 4, offset + 8);
    const type = new TextDecoder("ascii").decode(typeBytes);
    assert.ok(offset + 12 + length <= bytes.byteLength, `Truncated ${type} chunk`);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const storedCrc = view.getUint32(offset + 8 + length, false);
    const expectedCrc = crc32(bytes.subarray(offset + 4, offset + 8 + length));
    chunks.push({ type, data, crc: storedCrc, expectedCrc });
    offset += 12 + length;
  }
  return chunks;
}

async function inflateZlib(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate");
  const writer = ds.writable.getWriter();
  const writePromise = (async () => {
    await writer.write(new Uint8Array(compressed));
    await writer.close();
  })();
  const reader = ds.readable.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  const readPromise = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      total += value.byteLength;
    }
  })();
  await Promise.all([readPromise, writePromise]);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/** Build a minimal valid JPEG with SOF0 header (width, height), optional EXIF APP1, and EOI. */
function makeMinimalJpeg(width: number, height: number, extraPayload?: Uint8Array): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];
  if (extraPayload) {
    // APP1 marker segment
    const len = extraPayload.byteLength + 2;
    const app1 = new Uint8Array(2 + len);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1[2] = (len >>> 8) & 0xff;
    app1[3] = len & 0xff;
    app1.set(extraPayload, 4);
    parts.push(app1);
  }
  // SOF0 segment: FF C0, length 11 (00 0B), precision 8, height (2 BE), width (2 BE), 1 component
  const sof0 = new Uint8Array([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >>> 8) & 0xff, height & 0xff,
    (width >>> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ]);
  parts.push(sof0, new Uint8Array([0xff, 0xd9]));

  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

async function consumeStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

test("encodeRgbaToPng produces a spec-compliant PNG with valid IHDR, IDAT, IEND, and CRC32s", async () => {
  const width = 4;
  const height = 3;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = (i * 23) & 0xff;
    rgba[i * 4 + 1] = (i * 59) & 0xff;
    rgba[i * 4 + 2] = (i * 97) & 0xff;
    rgba[i * 4 + 3] = i === 0 ? 128 : 255;
  }

  const png = await encodeRgbaToPng({ width, height, rgba, name: "sprite.png" });
  assert.equal(png.width, width);
  assert.equal(png.height, height);
  assert.deepEqual(imageInfo(png.data), { format: "png", width, height });

  const chunks = parsePngChunks(png.data);
  assert.equal(chunks.length, 3);
  assert.deepEqual(
    chunks.map(c => c.type),
    ["IHDR", "IDAT", "IEND"],
  );

  // Every chunk CRC32 must match.
  for (const chunk of chunks) {
    assert.equal(chunk.crc, chunk.expectedCrc, `CRC32 mismatch on ${chunk.type}`);
  }

  // Verify IHDR payload fields.
  const ihdr = chunks[0]!;
  assert.equal(ihdr.data.byteLength, 13);
  const ihdrView = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, ihdr.data.byteLength);
  assert.equal(ihdrView.getUint32(0, false), width);
  assert.equal(ihdrView.getUint32(4, false), height);
  assert.equal(ihdr.data[8], 8, "bit depth must be 8");
  assert.equal(ihdr.data[9], 6, "colorType must be 6 (RGBA)");
  assert.equal(ihdr.data[10], 0, "compression method must be 0");
  assert.equal(ihdr.data[11], 0, "filter method must be 0");
  assert.equal(ihdr.data[12], 0, "interlace method must be 0");

  // Verify IDAT decompresses back to exact filtered scanlines & RGBA pixels.
  const idat = chunks[1]!;
  const scanlines = await inflateZlib(idat.data);
  const stride = width * 4 + 1;
  assert.equal(scanlines.byteLength, height * stride);
  const decoded = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    assert.equal(scanlines[y * stride], 0, "filter byte must be 0 (None)");
    decoded.set(scanlines.subarray(y * stride + 1, (y + 1) * stride), y * width * 4);
  }
  assert.deepEqual(decoded, rgba);

  // Verify IEND chunk.
  const iend = chunks[2]!;
  assert.equal(iend.data.byteLength, 0);
  assert.equal(iend.crc, 0xae426082);
});

test("encodeRgbaToPng accepts number[] pixels and enforces IMAGE_RENDER_LIMITS", async () => {
  const png = await encodeRgbaToPng({
    width: 1,
    height: 1,
    rgba: [255, 0, 128, 255],
    name: "dot",
  });
  assert.equal(png.width, 1);
  assert.equal(png.height, 1);
  const chunks = parsePngChunks(png.data);
  assert.equal(chunks[0]!.crc, chunks[0]!.expectedCrc);

  // Dimension limits
  await assert.rejects(
    () => encodeRgbaToPng({ width: 0, height: 1, rgba: new Uint8Array(0) }),
    RangeError,
  );
  await assert.rejects(
    () => encodeRgbaToPng({ width: IMAGE_RENDER_LIMITS.maxDimension + 1, height: 1, rgba: new Uint8Array(4) }),
    RangeError,
  );
  await assert.rejects(
    () => encodeRgbaToPng({ width: 1, height: IMAGE_RENDER_LIMITS.maxDimension + 1, rgba: new Uint8Array(4) }),
    RangeError,
  );
  await assert.rejects(
    () => encodeRgbaToPng({ width: 2.5, height: 2, rgba: new Uint8Array(20) }),
    RangeError,
  );

  // RGBA length mismatch & wrong type
  await assert.rejects(
    () => encodeRgbaToPng({ width: 2, height: 2, rgba: new Uint8Array(12) }),
    /expected 16/,
  );
  await assert.rejects(
    () => encodeRgbaToPng({ width: 2, height: 2, rgba: [1, 2, 3] }),
    /expected 16/,
  );
  await assert.rejects(
    () => encodeRgbaToPng({ width: 1, height: 1, rgba: "not-bytes" as unknown as Uint8Array }),
    TypeError,
  );

  // Invalid file name
  await assert.rejects(
    () => encodeRgbaToPng({ width: 1, height: 1, rgba: [0, 0, 0, 255], name: "evil.jpg" }),
    TypeError,
  );
});

test("createCloudflareImagesRedraw transforms valid input, strips metadata, and validates JPEG output", async () => {
  const exifMarker = new TextEncoder().encode("Exif\0\0SECRET_GPS_COORDS");
  const inputJpeg = makeMinimalJpeg(800, 600, exifMarker);
  const strippedJpeg = makeMinimalJpeg(800, 600);

  let infoBytesSeen = 0;
  let transformArgs: unknown;
  let outputArgs: unknown;

  const mockImages: CloudflareImagesBinding = {
    async info(stream) {
      const received = await consumeStream(stream);
      infoBytesSeen = received.byteLength;
      return { width: 800, height: 600, format: "image/jpeg" };
    },
    input(stream) {
      return {
        transform(opts) {
          transformArgs = opts;
          return this;
        },
        async output(opts) {
          outputArgs = opts;
          await consumeStream(stream);
          return {
            response: () => new Response(strippedJpeg, { headers: { "content-type": "image/jpeg" } }),
          };
        },
      };
    },
  };

  const redraw = createCloudflareImagesRedraw(mockImages);
  const result = await redraw(inputJpeg);

  assert.equal(infoBytesSeen, inputJpeg.byteLength);
  assert.deepEqual(transformArgs, { fit: "scale-down", width: 2048, height: 2048 });
  assert.deepEqual(outputArgs, { format: "image/jpeg", quality: 85 });
  assert.equal(result.format, "jpg");
  assert.equal(result.width, 800);
  assert.equal(result.height, 600);
  assert.deepEqual(result.bytes, strippedJpeg);
  assert.ok(!new TextDecoder("latin1").decode(result.bytes).includes("SECRET_GPS_COORDS"));
});

test("createCloudflareImagesRedraw supports image() ReadableStream output and enforces PictureError limits", async () => {
  const validPng = (await encodeRgbaToPng({ width: 2, height: 2, rgba: new Uint8Array(16) })).data;
  const validOutJpeg = makeMinimalJpeg(2, 2);

  // Supports output().image() ReadableStream path
  const streamBinding: CloudflareImagesBinding = {
    async info(stream) {
      await consumeStream(stream);
      return { width: 2, height: 2, format: "image/png" };
    },
    input(stream) {
      return {
        transform() {
          return this;
        },
        async output() {
          await consumeStream(stream);
          return {
            image: () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(validOutJpeg);
                  controller.close();
                },
              }),
          };
        },
      };
    },
  };
  const fromStream = await createCloudflareImagesRedraw(streamBinding)(validPng);
  assert.deepEqual(fromStream, { bytes: validOutJpeg, width: 2, height: 2, format: "jpg" });

  // Rejects non-image input bytes with PictureError("type")
  let infoCalled = false;
  const noopBinding: CloudflareImagesBinding = {
    async info() {
      infoCalled = true;
      return { width: 1, height: 1, format: "image/png" };
    },
    input() {
      throw new Error("should not be called");
    },
  };
  await assert.rejects(
    () => createCloudflareImagesRedraw(noopBinding)(new TextEncoder().encode("not an image")),
    (err: unknown) => err instanceof PictureError && err.code === "type",
  );
  assert.equal(infoCalled, false);

  // Rejects oversized input (> 10 MiB) with PictureError("input")
  const hugeInput = new Uint8Array(PICTURE_LIMITS.inputBytes + 1);
  hugeInput.set(PNG_SIGNATURE, 0);
  await assert.rejects(
    () => createCloudflareImagesRedraw(noopBinding)(hugeInput),
    (err: unknown) => err instanceof PictureError && err.code === "input",
  );
  assert.equal(infoCalled, false);

  // Rejects images exceeding PICTURE_LIMITS.pixels with PictureError("pixels")
  const hugePixelsBinding: CloudflareImagesBinding = {
    async info(stream) {
      await consumeStream(stream);
      return { width: 2049, height: 2049, format: "image/png" };
    },
    input() {
      throw new Error("input() must not be called when pixel limit is exceeded");
    },
  };
  await assert.rejects(
    () => createCloudflareImagesRedraw(hugePixelsBinding)(validPng),
    (err: unknown) => err instanceof PictureError && err.code === "pixels",
  );

  // Rejects non-JPEG output bytes with PictureError("worker")
  const badMagicBinding: CloudflareImagesBinding = {
    async info(stream) {
      await consumeStream(stream);
      return { width: 2, height: 2, format: "image/png" };
    },
    input(stream) {
      return {
        transform() {
          return this;
        },
        async output() {
          await consumeStream(stream);
          return { response: () => new Response(new Uint8Array(validPng)) };
        },
      };
    },
  };
  await assert.rejects(
    () => createCloudflareImagesRedraw(badMagicBinding)(validPng),
    (err: unknown) => err instanceof PictureError && err.code === "worker",
  );

  // Rejects corrupt input when info() throws with PictureError("corrupt")
  const corruptBinding: CloudflareImagesBinding = {
    async info() {
      throw new Error("ImagesError 9412: not an image");
    },
    input() {
      throw new Error("should not be called");
    },
  };
  await assert.rejects(
    () => createCloudflareImagesRedraw(corruptBinding)(validPng),
    (err: unknown) => err instanceof PictureError && err.code === "corrupt",
  );
});

function imagesReturning(input: Uint8Array, outputAt: (side: number) => Uint8Array) {
  const transforms: Array<{ width?: number; height?: number; background?: string }> = [];
  const outputs: Array<{ format: string; quality?: number }> = [];
  const binding: CloudflareImagesBinding = {
    async info(stream) {
      assert.deepEqual(await consumeStream(stream), new Uint8Array(input));
      return imageInfo(input)!;
    },
    input(stream) {
      let side: number;
      return {
        transform(options) {
          transforms.push(options);
          side = options.width!;
          return this;
        },
        async output(options) {
          outputs.push(options);
          assert.deepEqual(await consumeStream(stream), new Uint8Array(input));
          return outputAt(side);
        },
      };
    },
  };
  return { binding, transforms, outputs };
}

function oversizedJpeg(limit: number) {
  const bytes = new Uint8Array(limit + 1);
  const jpeg = makeMinimalJpeg(2048, 1);
  bytes.set(jpeg.subarray(0, -2));
  bytes.set(jpeg.subarray(-2), bytes.length - 2);
  return bytes;
}

test("page pictures retry oversized JPEGs at 1600 and 1280 with the same quality", async () => {
  const input = makeMinimalJpeg(2048, 1), big = oversizedJpeg(PICTURE_LIMITS.outputBytes);
  for (const fits of [true, false]) {
    const { binding, transforms, outputs } = imagesReturning(input, side => fits && side === 1600 ? makeMinimalJpeg(side, 1) : big);
    const result = createCloudflareImagesRedraw(binding)(input);
    if (fits) assert.equal((await result).width, 1600);
    else await assert.rejects(result, { code: "output" });
    const sides = fits ? [2048, 1600] : [2048, 1600, 1280];
    assert.deepEqual(transforms, sides.map(side => ({ fit: "scale-down", width: side, height: side })));
    assert.deepEqual(outputs, sides.map(() => ({ format: "image/jpeg", quality: 85 })));
  }
});

test("saved images request transparent PNG without palette conversion and log a dropped alpha channel", async t => {
  const input = (await encodeRgbaToPng({ width: 1, height: 1, rgba: [1, 2, 3, 128] })).data;
  const rgb = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC", "base64");
  const log = t.mock.method(console, "log", () => {});
  for (const png of [input, rgb]) {
    const { binding, transforms, outputs } = imagesReturning(input, () => png);
    assert.deepEqual(await createCloudflareImagesAssetRedraw(binding)(input), { bytes: png, format: "png", width: 1, height: 1 });
    assert.deepEqual(transforms, [{ fit: "scale-down", width: 2048, height: 2048, background: "rgba(0,0,0,0)" }]);
    assert.deepEqual(outputs, [{ format: "image/png" }]);
  }
  assert.deepEqual(log.mock.calls.map(call => JSON.parse(call.arguments[0])), [{ type: "image_asset_alpha_dropped", width: 1, height: 1 }]);
  const { binding } = imagesReturning(input, () => input.subarray(0, -12));
  await assert.rejects(createCloudflareImagesAssetRedraw(binding)(input), { code: "worker" });
  await assert.rejects(createCloudflareImagesAssetRedraw(binding)(Buffer.from("GIF89a")), { code: "type" });
});

test("JPEG assets retry down to 1024 at quality 90 and validate the actual output dimensions", async () => {
  const input = makeMinimalJpeg(2048, 1), big = oversizedJpeg(ASSET_PICTURE.outputBytes);
  for (const finalSide of [1024, 1025, 0]) {
    const { binding, transforms, outputs } = imagesReturning(input, side =>
      side === 1024 && finalSide ? makeMinimalJpeg(finalSide, 1) : big);
    const result = createCloudflareImagesAssetRedraw(binding)(input);
    if (finalSide === 1024) assert.deepEqual(await result, { bytes: makeMinimalJpeg(1024, 1), width: 1024, height: 1, format: "jpg" });
    else await assert.rejects(result, { code: finalSide ? "worker" : "output" });
    assert.deepEqual(transforms, [2048, 1600, 1280, 1024].map(side => ({ fit: "scale-down", width: side, height: side })));
    assert.deepEqual(outputs, transforms.map(() => ({ format: "image/jpeg", quality: 90 })));
  }
});

test("createCfSvgRenderer calls service binding with sanitized SVG and rejects unsafe SVGs before fetch", async () => {
  const samplePng = await encodeRgbaToPng({ width: 4, height: 2, rgba: new Uint8Array(4 * 2 * 4) });
  const requests: Array<{ method: string; pathname: string; body: Record<string, unknown> }> = [];

  const serviceBinding = {
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const body = (await req.json()) as Record<string, unknown>;
      requests.push({ method: req.method, pathname: url.pathname, body });
      return new Response(new Uint8Array(samplePng.data), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    },
  };

  const renderer = createCfSvgRenderer({ serviceBinding });
  const svg = `<!-- secret comment --><svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"><rect width="4" height="2" fill="#5865f2"/></svg>`;

  const rendered = await renderer.renderSvg(svg, { width: 4, height: 2, background: "#112233", name: "card.png" });
  assert.equal(rendered.width, 4);
  assert.equal(rendered.height, 2);
  assert.deepEqual(rendered.data, samplePng.data);

  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, "POST");
  assert.equal(requests[0]!.pathname, "/render");
  assert.equal(requests[0]!.body.width, 4);
  assert.equal(requests[0]!.body.height, 2);
  assert.equal(requests[0]!.body.background, "#112233");
  assert.ok(!String(requests[0]!.body.svg).includes("secret comment"), "XML comments must be stripped by sanitizeSvg");

  // Callable invocation and renderSvgToPngPure helper work identically.
  const rendered2 = await renderer(svg);
  assert.equal(rendered2.width, 4);
  const rendered3 = await renderSvgToPngPure(svg, { serviceBinding, width: 4 });
  assert.equal(rendered3.width, 4);
  assert.equal(requests.length, 3);

  // Unsafe SVGs must be rejected by sanitizeSvg WITHOUT hitting the service binding.
  const unsafeSvgs = [
    `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
    `<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&xxe;</svg>`,
    `<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/a.png"/></svg>`,
    `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>`,
    `<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.example/x.css");</style></svg>`,
  ];
  for (const bad of unsafeSvgs) {
    await assert.rejects(() => renderer.renderSvg(bad), TypeError);
  }
  assert.equal(requests.length, 3, "service binding must never be called for rejected SVGs");

  // Service error status is surfaced clearly.
  const failingRenderer = createCfSvgRenderer({
    serviceBinding: {
      async fetch() {
        return new Response("render failed", { status: 500 });
      },
    },
  });
  await assert.rejects(
    () => failingRenderer.renderSvg(svg),
    /HTTP 500: render failed/,
  );
});

test("createCfSvgRenderer adapts XML declaration, dimensions, background, and inline base64 images for camelrun-v2-svg-renderer", async () => {
  const samplePng = await encodeRgbaToPng({ width: 8, height: 4, rgba: new Uint8Array(8 * 4 * 4) });
  const pngB64 = Buffer.from(samplePng.data).toString("base64");
  let lastBody: Record<string, unknown> | undefined;

  const serviceBinding = {
    async fetch(req: Request): Promise<Response> {
      lastBody = (await req.json()) as Record<string, unknown>;
      return new Response(new Uint8Array(samplePng.data), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    },
  };

  const renderer = createCfSvgRenderer({ serviceBinding });
  const svg =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2">` +
    `<image x="0" y="0" width="4" height="2" href="data:image/png;base64,${pngB64}"/>` +
    `</svg>`;

  const rendered = await renderer.renderSvg(svg, { width: 8, background: "#0f172a" });
  assert.equal(rendered.width, 8);
  assert.equal(rendered.height, 4);

  const sentSvg = String(lastBody?.svg ?? "");
  assert.ok(!sentSvg.includes("<?xml"), "XML declaration must be stripped");
  assert.ok(sentSvg.includes('viewBox="0 0 4 2"'), "original coordinate space preserved in viewBox");
  assert.ok(sentSvg.includes('width="8"'), "target width written onto root <svg>");
  assert.ok(sentSvg.includes('height="4"'), "proportional target height written onto root <svg>");
  assert.ok(sentSvg.includes('<rect width="100%" height="100%" fill="#0f172a"/>'), "background rect injected");
  assert.ok(sentSvg.includes('href="img_0"'), "inline base64 image rewritten to files key");
  assert.deepEqual(lastBody?.files, { img_0: { data: pngB64 } });
});

test("the SVG binding receives resolved pictures as files and reports fallback scripts", async t => {
  const png = await encodeRgbaToPng({ width: 1, height: 1, rgba: [255, 0, 0, 255] });
  const jpeg = makeMinimalJpeg(2, 3);
  const id = "pic_" + "a".repeat(26);
  const savedImages = '<image title="a > b" href="asset:card"/>'.repeat(5);
  const inline = "data:image/png;base64," + Buffer.from(png.data).toString("base64");
  const original = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1" height="1">`
    + `<text>雪</text>${savedImages}<image href="${inline}"/><image xlink:href='${id}'/></svg>`;
  const resolved = await resolveSvgPictures(original + " ".repeat(IMAGE_RENDER_LIMITS.svgBytes - Buffer.byteLength(original)), {
    asset: async () => ({ bytes: png.data, contentType: "image/png" }),
    picture: async () => ({ bytes: jpeg, contentType: "image/jpeg" }),
  });
  assert.equal(typeof resolved.svg, "string");
  const svg = resolved.svg as string;
  const requests: Array<{ svg: string; files: Record<string, { data: string }> }> = [];
  const scripts = "Arab,Hani,".repeat(24);
  const renderer = createCfSvgRenderer({ serviceBinding: { async fetch(req) {
    requests.push(await req.json() as typeof requests[number]);
    return new Response(new Uint8Array(png.data), { headers: { "x-fallback-scripts": scripts } });
  } } });
  const log = t.mock.method(console, "log", () => {});
  await assert.rejects(renderer.renderSvg(svg), /256 KiB/);
  assert.equal(requests.length, 0);
  await assert.rejects(renderer.renderSvg(svg, {}, { maxSvgBytes: IMAGE_RENDER_LIMITS.svgBytes + resolved.addedBytes }), /must only reference/);
  assert.equal(requests.length, 0);
  await renderer.renderSvg(svg, {}, { maxSvgBytes: IMAGE_RENDER_LIMITS.svgBytes + resolved.addedBytes, pictures: resolved.pictures });
  assert.equal(requests.length, 1);
  const [saved, server] = [...resolved.pictures.keys()];
  assert.equal(requests[0].svg.trimEnd(), original.replaceAll("asset:card", saved).replace(id, server).replace(inline, "img_0"));
  assert.deepEqual(requests[0].files, {
    [saved]: { data: Buffer.from(png.data).toString("base64") }, [server]: { data: Buffer.from(jpeg).toString("base64") },
    img_0: { data: Buffer.from(png.data).toString("base64") },
  });
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    [JSON.stringify({ type: "svg_fallback_scripts", scripts: scripts.slice(0, 200) })],
  ]);
});

test("createCfSvgRenderer supports pure WASM resvgInit and throws clearly when unconfigured", async () => {
  const samplePng = await encodeRgbaToPng({ width: 3, height: 2, rgba: new Uint8Array(3 * 2 * 4) });
  let initCalls = 0;
  let freedInstances = 0;
  let freedImages = 0;
  let lastFitTo: unknown;
  let lastSvg: unknown;

  const MockResvg: ResvgConstructorLike = class {
    readonly width = 3;
    readonly height = 2;
    constructor(_svg: Uint8Array | string, opts?: { fitTo?: unknown }) {
      lastSvg = _svg;
      lastFitTo = opts?.fitTo;
    }
    render() {
      return {
        width: 3,
        height: 2,
        asPng: () => samplePng.data,
        free() {
          freedImages++;
        },
      };
    }
    free() {
      freedInstances++;
    }
  };

  const renderer = createCfSvgRenderer({
    resvgInit: async () => {
      initCalls++;
      return { Resvg: MockResvg };
    },
  });

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"><rect width="3" height="2"/></svg>`;
  const first = await renderer.renderSvg(svg, { width: 3 });
  const second = await renderer.renderSvg(svg, { height: 2 });

  assert.equal(initCalls, 1, "resvgInit must only run once");
  assert.equal(first.width, 3);
  assert.equal(first.height, 2);
  assert.equal(second.width, 3);
  assert.deepEqual(lastFitTo, { mode: "height", value: 2 });
  assert.equal(freedInstances, 2);
  assert.equal(freedImages, 2);

  const keyed = '<svg width="3" height="2"><image href=" ref&#95;1 "/></svg>';
  await renderer(keyed, {}, { pictures: new Map([["ref_1", { bytes: samplePng.data, contentType: "image/png" }]]) });
  assert.equal(lastSvg, keyed.replace(" ref&#95;1 ", "data:image/png;base64," + Buffer.from(samplePng.data).toString("base64")));

  // Unconfigured renderer throws clear error.
  await assert.rejects(
    () => renderSvgToPngPure(svg),
    /SVG rendering is not configured/,
  );
});

test("cf-image-render.ts and cf-pictures.ts have zero native Node addon or filesystem imports", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const cfImageRenderSrc = fs.readFileSync(path.join(dir, "../src/runtime/cf-image-render.ts"), "utf8");
  const cfPicturesSrc = fs.readFileSync(path.join(dir, "../src/runtime/cf-pictures.ts"), "utf8");

  for (const [name, src] of [
    ["cf-image-render.ts", cfImageRenderSrc],
    ["cf-pictures.ts", cfPicturesSrc],
  ] as const) {
    assert.ok(!/from\s+["']sharp["']|import\s*\(\s*["']sharp["']\s*\)/.test(src), `${name} must not import sharp`);
    assert.ok(!/from\s+["'](?:node:)?child_process["']|import\s*\(\s*["'](?:node:)?child_process["']\s*\)/.test(src), `${name} must not import child_process`);
    assert.ok(!/from\s+["'](?:node:)?fs["']|import\s*\(\s*["'](?:node:)?fs["']\s*\)/.test(src), `${name} must not import node:fs`);
  }
});

test("the SVG binding gets one file per picture however often it is placed, and entity-encoded data URIs too", async () => {
  const png = await encodeRgbaToPng({ width: 1, height: 1, rgba: [255, 0, 0, 255] });
  const b64 = Buffer.from(png.data).toString("base64");
  const requests: Array<{ svg: string; files: Record<string, { data: string }> }> = [];
  const renderer = createCfSvgRenderer({ serviceBinding: { async fetch(req) {
    requests.push(await req.json() as typeof requests[number]);
    return new Response(new Uint8Array(png.data));
  } } });
  const placed = Array.from({ length: 17 }, (_, i) => `<image x="${i}" href="data:image/png;base64,${b64}"/>`).join("");
  await renderer.renderSvg(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="1">${placed}<image href=" data&#58;image/png;base64,${b64} "/></svg>`);
  assert.deepEqual(requests[0].files, { img_0: { data: b64 } });
  assert.equal(requests[0].svg.match(/href="img_0"/g)?.length, 18);
  assert.doesNotMatch(requests[0].svg, /data:|data&#58;/);
});

test("the binding gets complete base64 chunks for every byte length around 48 KiB", async t => {
  const png = await encodeRgbaToPng({ width: 1, height: 1, rgba: [1, 2, 3, 255] });
  const chunk = 48 * 1024;
  const pictures = new Map([chunk - 1, chunk, chunk + 1, chunk * 2 + 2].map(size => {
    const bytes = Uint8Array.from({ length: size + 11 }, (_, index) => index % 251).subarray(11);
    return [`ref_0123abcd_${size}`, { bytes, contentType: "image/png" as const }] as const;
  }));
  const svg = '<svg><text>雪 " \u{1F600}</text>' + [...pictures.keys()].map(key => `<image href="${key}"/>`).join("") + "</svg>";
  const log = t.mock.method(console, "log", () => {});
  const renderer = createCfSvgRenderer({ serviceBinding: { async fetch(request) {
    const payload = await request.json();
    assert.deepEqual(payload, { svg, files: Object.fromEntries([...pictures].map(([key, pic]) => [key, { data: Buffer.from(pic.bytes).toString("base64") }])) });
    return new Response(new Uint8Array(png.data), { headers: { "x-fallback-scripts": "" } });
  } } });
  await renderer(svg, {}, { pictures });
  assert.equal(log.mock.callCount(), 0);
});

test("the binding refuses 17 files, counting resolved pictures and data URIs together", async () => {
  const pictures = new Map(Array.from({ length: 16 }, (_, i) => [`ref_1234abcd_${i}`, { bytes: Uint8Array.of(i), contentType: "image/png" as const }] as const));
  const renderer = createCfSvgRenderer({ serviceBinding: { async fetch() { assert.fail("unexpected request"); } } });
  const svg = "<svg>" + [...pictures.keys()].map(key => `<image href="${key}"/>`).join("") + '<image href="data:image/png;base64,AA=="/></svg>';
  await assert.rejects(renderer(svg, {}, { pictures }), { name: "RangeError", message: /at most 16 different pictures.*this one has 17/ });
});

test("the binding reports its configured timeout for a stalled fetch, PNG body, and HTTP error body", { timeout: 3_000 }, async t => {
  // AbortSignal.timeout alone does not keep Node's event loop alive.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  for (const status of [0, 200, 503]) {
    let request: Request | undefined;
    const renderer = createCfSvgRenderer({ timeoutMs: 120, serviceBinding: { async fetch(req) {
      request = req;
      return status ? new Response(new ReadableStream(), { status }) : new Promise<Response>(() => {});
    } } });
    await assert.rejects(renderer("<svg/>"), error =>
      error instanceof RenderPlatformError && error.message === "renderSvg's renderer didn't answer in 0.1 seconds. Try again.");
    assert.ok(request?.signal.aborted);
  }
});

test("the event abort reaches the binding and rejects a render with the event's reason", async () => {
  const controller = new AbortController();
  const reason = new Error("event ended");
  const renderer = createCfSvgRenderer({ serviceBinding: { async fetch(req) {
    controller.abort(reason);
    assert.equal(req.signal.reason, reason);
    return new Promise(() => {});
  } } });
  await assert.rejects(renderer("<svg/>", {}, { signal: controller.signal }), error => error === reason);
});

test("renderer 5xx responses mark a platform fault and 4xx responses are ordinary errors", async () => {
  for (const status of [503, 400]) {
    const renderer = createCfSvgRenderer({ serviceBinding: { async fetch() { return new Response("detail", { status }); } } });
    await assert.rejects(renderer("<svg/>"), (error: Error) => error instanceof RenderPlatformError === (status === 503)
      && error.message === `SVG renderer service returned HTTP ${status}: detail`);
  }
});

test("the review's 120 KB <style> input stops at once on the Workers path, before the renderer", async () => {
  // Under the bridge's 128 KB argument limit, through resolveSvgPictures and the service-binding renderer: 22.7 s before.
  const head = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><style>`, tail = "</style></svg>";
  const unit = "<a>\\\\\\";
  const svg = head + unit.repeat(Math.floor((120 * 1024 - head.length - tail.length) / unit.length)) + tail;
  const renderer = createCfSvgRenderer({ serviceBinding: { async fetch() { assert.fail("the renderer was called"); } } });
  const start = performance.now();
  const resolved = await resolveSvgPictures(svg, {});
  await assert.rejects(renderer.renderSvg(resolved.svg as string, {}, { pictures: resolved.pictures }),
    { name: "TypeError", message: "svg <style> must hold only CSS text: no elements inside it" });
  assert.ok(performance.now() - start < 1_000, `${Math.round(performance.now() - start)} ms`);
});

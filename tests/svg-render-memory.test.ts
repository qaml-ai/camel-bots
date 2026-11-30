import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createCfSvgRenderer } from "../src/runtime/cf-image-render.ts";
import { DEFAULT_AVATARS } from "../src/runtime/default-avatars.ts";
import { IMAGE_RENDER_LIMITS } from "../src/runtime/image-render.ts";
import { resolveSvgPictures, SvgPictureCache } from "../src/runtime/svg-pictures.ts";

const mib = 1024 * 1024;
const avatar = "https://cdn.discordapp.com/avatars/123456789016539982/abcdef0123456789abcdef0123456789.png";

function pngBytes(side: number, size: number) {
  const bytes = randomBytes(size);
  bytes.set([0x89, 80, 78, 71, 13, 10, 26, 10]);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(side, 16);
  bytes.writeUInt32BE(side, 20);
  return bytes;
}

async function measure(refs: string[]) {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const live = () => {
    gc();
    const { heapUsed, arrayBuffers } = process.memoryUsage();
    return heapUsed + arrayBuffers;
  };

  // Load Node's fetch implementation before measuring the render.
  const reply = new Response(new Uint8Array(DEFAULT_AVATARS[0].bytes));
  const cache = new SvgPictureCache();
  const svg = '<svg width="256" height="256">' + refs.map(ref => `<image href="${ref}" width="256" height="256"/>`).join("") + "</svg>";
  const baseline = live();
  let above = 0;
  const renderer = createCfSvgRenderer({ serviceBinding: { async fetch(request) {
    // Hold the unread request across a turn, as a binding waiting for its worker does.
    await setImmediate();
    above = live() - baseline;
    assert.ok(request.body);
    return reply;
  } } });
  const resolved = await resolveSvgPictures(svg, {
    takeFetch: () => true,
    asset: async () => ({ bytes: pngBytes(1024, 2 * mib), contentType: "image/png" }),
  }, { cache, fetch: async () => new Response(pngBytes(256, 100 * 1024)) });
  await renderer(resolved.svg as string, {}, { pictures: resolved.pictures, maxSvgBytes: IMAGE_RENDER_LIMITS.svgBytes + resolved.addedBytes });
  assert.equal(resolved.pictures.size, new Set(refs).size);
  return above;
}

test("live picture memory while the renderer holds its request", async t => {
  for (const [label, refs, limit] of [
    ["one 100 KiB avatar drawn 64 times", Array<string>(64).fill(avatar), 4],
    ["two 2 MiB saved images", ["asset:a", "asset:b"], 16],
  ] as const) {
    const bytes = await measure([...refs]);
    t.diagnostic(`${label}: ${(bytes / mib).toFixed(2)} MiB above baseline`);
    assert.ok(bytes < limit * mib, `${label}: ${bytes} bytes above baseline`);
  }
});

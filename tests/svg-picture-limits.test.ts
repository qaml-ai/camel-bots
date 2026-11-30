import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { DEFAULT_AVATARS } from "../src/runtime/default-avatars.ts";
import { forgetDefaultAvatars, resolveSvgPictures, SvgPictureCache } from "../src/runtime/svg-pictures.ts";

const icon = "https://cdn.discordapp.com/icons/234567890123456789/abcdef0123456789abcdef0123456789.png?size=256";
const embed = "https://cdn.discordapp.com/embed/avatars/0.png";
const card = (...refs: string[]) => "<svg>" + refs.map(ref => `<image href="${ref}"/>`).join("") + "</svg>";
const png = DEFAULT_AVATARS[5]!;
const success = async () => new Response(new Uint8Array(png.bytes));
const canDownload = { takeFetch: () => true };
const MiB = 1024 * 1024;

beforeEach(() => { forgetDefaultAvatars(); takeLimitHits(); });

test("only a new download takes a fetch slot, and a refused icon keeps its default for the event", async t => {
  let room = true;
  const takeFetch = t.mock.fn(() => room), fetch = t.mock.fn(success);
  const bot = "cards", cache = new SvgPictureCache();
  await resolveSvgPictures(card(embed), { takeFetch }, { bot, fetch });
  room = false;
  const draw = () => resolveSvgPictures(card(embed, icon, icon), { takeFetch }, { bot, cache, fetch });
  assert.deepEqual([...(await draw()).pictures.values()], [png]);
  room = true;
  await draw();
  assert.equal(cache.discord.size, 1);
  assert.equal(takeFetch.mock.callCount(), 2);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(takeLimitHits(), [{ limit: "svg_avatar_minute", bot, owner: null, value: 60, n: 1 }]);
  await resolveSvgPictures(card(icon), { takeFetch }, { bot, fetch });
  assert.equal(fetch.mock.callCount(), 2);
});

test("a host without takeFetch keeps default icons and avatars for the event without a download or limit hit", async t => {
  const fetch = t.mock.fn(success), cache = new SvgPictureCache();
  const svg = card(icon, "https://cdn.discordapp.com/embed/avatars/3.png");
  const defaults = [DEFAULT_AVATARS[0], DEFAULT_AVATARS[3]];
  const first = await resolveSvgPictures(svg, {}, { cache, fetch });
  assert.deepEqual([...first.pictures.values()], defaults);
  const again = await resolveSvgPictures(svg, canDownload, { cache, fetch });
  assert.deepEqual([...again.pictures.values()], defaults);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(takeLimitHits(), []);
});

test("a 429 pauses new downloads across events and bots until Retry-After expires", async t => {
  const start = Date.UTC(2026, 0, 1);
  let now = start;
  t.mock.method(Date, "now", () => now);
  const log = t.mock.method(console, "error", () => {});
  const cases: [string | null, number][] = [
    ["30", 30_000], [new Date(start + 15_000).toUTCString(), 15_000], ["120", 60_000],
    [null, 60_000], ["bad header", 60_000], ["0.5", 60_000], ["0", 0],
  ];
  for (const [header, ms] of cases) {
    forgetDefaultAvatars();
    now = start;
    const takeFetch = t.mock.fn(() => true);
    const fetch = t.mock.fn(async () => new Response(null, { status: 429, headers: header === null ? {} : { "retry-after": header } }));
    await resolveSvgPictures(card(icon), { takeFetch }, { bot: "first", fetch });
    assert.deepEqual(JSON.parse(log.mock.calls.at(-1)!.arguments[0]), { type: "svg_avatar_fetch_failed", bot: "first", failures: { "429": 1 } });
    fetch.mock.mockImplementation(success);
    const draw = () => resolveSvgPictures(card(icon), { takeFetch }, { bot: "second", fetch });
    if (ms) {
      now += ms - 1;
      assert.deepEqual([...(await draw()).pictures.values()], [DEFAULT_AVATARS[0]], String(header));
      assert.equal(fetch.mock.callCount(), 1);
      assert.equal(takeFetch.mock.callCount(), 1);
    }
    now = start + ms;
    assert.deepEqual([...(await draw()).pictures.values()], [png], String(header));
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal(takeFetch.mock.callCount(), 2);
  }
  assert.deepEqual(takeLimitHits(), []);
});

test("avatar failure logs count the burst across bots and omit 404s", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const log = t.mock.method(console, "error", () => {});
  const draw = (status: number, bot = "a") => resolveSvgPictures(card(icon), canDownload, { bot, fetch: async () => new Response(null, { status }) });
  await draw(404);
  assert.equal(log.mock.callCount(), 0);
  await draw(503);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), { type: "svg_avatar_fetch_failed", bot: "a", failures: { "503": 1 } });
  now += 59_999;
  await draw(503);
  await draw(503, "b");
  await draw(404);
  await resolveSvgPictures(card(icon), canDownload, { fetch: async () => new Response("bad bytes") });
  await resolveSvgPictures(card(icon), canDownload, { fetch: async () => { throw new Error("offline"); } });
  assert.equal(log.mock.callCount(), 1);
  now++;
  await draw(503, "c");
  assert.equal(log.mock.callCount(), 2);
  assert.deepEqual(JSON.parse(log.mock.calls[1].arguments[0]), {
    type: "svg_avatar_fetch_failed", bot: "c", failures: { "503": 3, type: 1, error: 1 },
  });
});

test("ending the event cancels the avatar download without a failure log", async t => {
  const log = t.mock.method(console, "error", () => {});
  const controller = new AbortController(), reason = new Error("event ended");
  const result = resolveSvgPictures(card(icon), canDownload, { signal: controller.signal, fetch: async () => {
    controller.abort(reason);
    throw reason;
  } });
  await assert.rejects(result, error => error === reason);
  assert.equal(log.mock.callCount(), 0);
});

test("a resolve deadline during a download logs a timeout", async t => {
  const log = t.mock.method(console, "error", () => {});
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 5 ? deadline.signal : new AbortController().signal);
  const result = resolveSvgPictures(card(icon), canDownload, { bot: "cards", resolveMs: 5, fetch: async () => {
    deadline.abort();
    return new Promise<Response>(() => {});
  } });
  await assert.rejects(result, { name: "RenderPlatformError", message: /couldn't load its pictures in time/ });
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), { type: "svg_avatar_fetch_failed", bot: "cards", failures: { timeout: 1 } });
});

test("sixteen renders of two 3 MiB saved images refuse before reading either", async t => {
  const sizes = t.mock.fn(async (refs: string[]) => new Map(refs.map(ref => [ref, { bytes: 3 * MiB, width: 1, height: 1 }])));
  const asset = t.mock.fn(async () => png), fetch = t.mock.fn(success);
  const cache = new SvgPictureCache(), refs = ["asset:a", "asset:b"];
  for (let i = 0; i < 16; i++) {
    await assert.rejects(resolveSvgPictures(card(icon, ...refs, refs[1]), { sizes, asset, ...canDownload }, { bot: "cards", cache, fetch }), {
      name: "RangeError", message: /more than 4 MB/,
    });
  }
  assert.deepEqual(sizes.mock.calls.map(call => call.arguments[0]), Array(16).fill(refs));
  assert.equal(asset.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(takeLimitHits(), [{ limit: "svg_picture_bytes", bot: "cards", owner: null, value: 4 * MiB, n: 16 }]);
});

test("cached bytes count before reads without changing eviction order", async t => {
  const cache = new SvgPictureCache(), picture = { ...png, bytes: Buffer.alloc(2 * MiB) };
  cache.keep("asset:first", picture);
  cache.keep("asset:second", picture);
  const sizes = t.mock.fn(async (refs: string[]) => new Map([[refs[0], { bytes: 3 * MiB, width: 1, height: 1 }]]));
  const asset = t.mock.fn(async () => png);
  await assert.rejects(resolveSvgPictures(card("asset:first", "asset:large"), { asset, sizes }, { cache }), /more than 4 MB/);
  assert.deepEqual(sizes.mock.calls[0].arguments[0], ["asset:large"]);
  assert.equal(asset.mock.callCount(), 0);
  cache.keep("asset:third", picture);
  assert.equal(cache.peek("asset:first"), undefined);
  assert.equal(cache.peek("asset:second"), picture);
});

test("a picture replaced after the size query still counts at its actual size", async () => {
  const cache = new SvgPictureCache(), twoMiB = { ...png, bytes: Buffer.alloc(2 * MiB) };
  cache.keep("asset:cached", twoMiB);
  const sizes = async () => new Map([["asset:changed", { bytes: 2 * MiB, width: 1, height: 1 }]]);
  const asset = async () => ({ ...png, bytes: Buffer.alloc(2 * MiB + 1) });
  await assert.rejects(resolveSvgPictures(card("asset:cached", "asset:changed"), { sizes, asset }, { cache }), /more than 4 MB/);
});

test("cached dimensions and each placement count before a stored picture is read", async t => {
  const cache = new SvgPictureCache();
  cache.keep("asset:cached", png);
  const asset = t.mock.fn(async () => png);
  const sizes = async () => new Map([["asset:wide", { bytes: 1, width: 2048, height: 1024 }]]);
  await assert.rejects(resolveSvgPictures(card("asset:wide", "asset:wide", "asset:cached"), { asset, sizes }, { cache }),
    { name: "RangeError", message: /more than 4,194,304 pixels/ });
  assert.equal(asset.mock.callCount(), 0);
  assert.deepEqual(takeLimitHits(), [{ limit: "svg_picture_pixels", bot: null, owner: null, value: 4_194_304, n: 1 }]);
});

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import sharp from "sharp";
import { BotImageAssets } from "../src/api/image-assets.ts";
import { PagePictures, type PictureScope } from "../src/api/page-pictures.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { DEFAULT_AVATARS } from "../src/runtime/default-avatars.ts";
import { IMAGE_RENDER_LIMITS, RenderPlatformError, sanitizeSvg } from "../src/runtime/image-render.ts";
import { discordPictureUrl, forgetDefaultAvatars, resolveSvgPictures, SVG_PICTURE_LIMITS, SvgPictureCache, svgPictureHost } from "../src/runtime/svg-pictures.ts";
import { MemoryObjectStore } from "../src/storage/object-store.ts";
import type { SvgPicture } from "../src/types.ts";
import { pictureModeration } from "./fixtures/picture-moderation.ts";
import { testDatabase } from "./storage-helpers.ts";

const cdn = "https://cdn.discordapp.com", user = "123456789016539982", guild = "234567890123456789";
const hash = "abcdef0123456789abcdef0123456789";
const path = `/avatars/${user}/${hash}`, avatar = cdn + path + ".png?size=256";
const canDownload = { takeFetch: () => true };
const pic = "pic_" + "a".repeat(26);
const image = (ref: string) => `<image href="${ref}"/>`;
const card = (...refs: string[]) => `<svg>${refs.map(image).join("")}</svg>`;
const png: SvgPicture = { contentType: "image/png", bytes: await sharp({
  create: { width: 1, height: 1, channels: 3, background: "red" },
}).png().toBuffer() };
const jpeg: SvgPicture = { contentType: "image/jpeg", bytes: await sharp(png.bytes).jpeg().toBuffer() };
const uri = (picture: SvgPicture) => `data:${picture.contentType};base64,${Buffer.from(picture.bytes).toString("base64")}`;
// Discord's default avatars are kept per isolate (here, per process): each test starts without them.
beforeEach(() => forgetDefaultAvatars());

test("picture hrefs keep the surrounding SVG and read each normalized reference once", async () => {
  const guildPath = `/guilds/${guild}/users/${user}/avatars/a_${hash}`, iconPath = `/icons/${guild}/${hash}`;
  const defaultAvatar = cdn + "/embed/avatars/5.png";
  const refs = [" asset&#x3a;card ", pic, cdn + path + ".webp?size=64&amp;x=1", cdn + guildPath + ".gif",
    cdn + iconPath + ".jpg", defaultAvatar + "?x=y", "asset:card", pic, avatar];

  const namespaces = 'xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:other="http://www.w3.org/1999/xlink"';
  const ignored = `<!-- <image href="asset:ignored"/> --><![CDATA[<image href="${pic}"/>]]>`;
  const document = (values: string[]) => `<?xml version="1.0"?>\n<svg ${namespaces}>${ignored}` + values.map((v, i) => i % 2
    ? `<image title="a > b" xlink:href = '${v}'/>` : `<s:image alt='href="asset:ignored"' other:href="${v}"/>`).join("")
    + `<text>雪 asset:card ${pic} &amp; ${avatar}</text><image href='#frag'/><image href="${uri(jpeg)}"/></svg>`;
  const reads: string[] = [], urls: string[] = [], requests: RequestInit[] = [];
  const result = await resolveSvgPictures(document(refs), {
    ...canDownload,
    asset: async name => { reads.push(name); return png; },
    picture: async id => { reads.push(id); return jpeg; },
  }, { fetch: async (url, init) => {
    urls.push(String(url));
    requests.push(init!);
    return new Response(new Uint8Array(String(url).includes("/icons/") ? jpeg.bytes : png.bytes));
  } });
  const keys = [...(result.svg as string).matchAll(/(?:other:href="|xlink:href = ')(ref_[0-9a-f]{8}_\d+)/g)].map(match => match[1]);
  assert.deepEqual(keys, [...keys.slice(0, 6), keys[0], keys[1], keys[2]]);
  assert.equal(new Set(keys).size, 6);
  assert.equal(result.pictures.size, 6);
  assert.equal(result.svg, document(keys));
  assert.deepEqual(keys.slice(0, 6).map(key => result.pictures.get(key)), [png, jpeg, png, png, jpeg, png]);
  assert.equal(result.server, true);
  assert.equal(result.addedBytes, Math.max(0, Buffer.byteLength(document(keys)) - Buffer.byteLength(document(refs))));
  assert.deepEqual(reads, ["card", pic]);
  assert.deepEqual(urls, [avatar, cdn + guildPath + ".png?size=256", cdn + iconPath + ".png?size=256", defaultAvatar]);
  for (const init of requests) {
    assert.equal(init.redirect, "manual");
    assert.equal(new Headers(init.headers).get("accept"), "image/png");
    assert.ok(init.signal instanceof AbortSignal);
  }
  for (const ext of ["png", "jpeg", "jpg", "webp", "gif"]) {
    assert.deepEqual(discordPictureUrl(cdn + path + "." + ext), { url: avatar, fallback: 1 });
  }
  assert.equal(discordPictureUrl(cdn + guildPath + ".gif")?.fallback, 1);
  assert.equal(discordPictureUrl(cdn + iconPath + ".jpg")?.fallback, 0);
});

test("renderSvg refuses other links before reading a picture or fetching a URL", async () => {
  const links = [
    "http://cdn.discordapp.com" + path + ".png", "https://cdn.discordapp.com.evil.test" + path + ".png",
    "https://evil.test/?x=cdn.discordapp.com" + path + ".png", "https://media.discordapp.net" + path + ".png",
    "https://user:pw@cdn.discordapp.com" + path + ".png", cdn + ":8443" + path + ".png", cdn + ":443" + path + ".png",
    cdn + "/attachments/1/2/card.png", cdn + "/emojis/123.png", cdn + "/avatars/../..", cdn + "/discard/.." + path + ".png",
    cdn + "/%61vatars/" + user + "/" + hash + ".png", cdn + "/%2e/" + path.slice(1) + ".png",
    cdn + path.replace("/avatars/", "/avatars\\") + ".png", cdn + "/" + path + ".png", "//cdn.discordapp.com" + path + ".png",
    cdn + path + ".svg", cdn + path.replace(hash, hash.toUpperCase()) + ".png", cdn + "/embed/avatars/6.png",
    cdn + path.replace(user, user.slice(0, 16)) + ".png", cdn + path.replace(user, user + "123") + ".png",
  ];
  let calls = 0;
  for (const link of links) {
    assert.equal(discordPictureUrl(link), null, link);
    await assert.rejects(resolveSvgPictures(card("asset:card", link), { ...canDownload, asset: async () => { calls++; return png; } },
      { fetch: async () => { calls++; return new Response(); } }),
    { name: "TypeError", message: /renderSvg can't load pictures from .*\. An <image href> takes asset:NAME/ });
  }
  assert.equal(calls, 0);
});

test("the nested <use> element budget applies after resolving a saved image", async () => {
  // The security review's input: 10^8 copies of one counted placement once expanded.
  let defs = '<image id="l0" href="asset:a" width="2048" height="2048"/>';
  for (let level = 1; level <= 8; level++) defs += `<g id="l${level}">${`<use href="#l${level - 1}"/>`.repeat(10)}</g>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><defs>${defs}</defs><use href="#l8"/></svg>`;
  const result = await resolveSvgPictures(svg, { asset: async name => { assert.equal(name, "a"); return png; } });
  assert.equal(result.pictures.size, 1);
  const [key] = result.pictures.keys();
  assert.equal(result.svg, svg.replace("asset:a", key));
  assert.throws(() => sanitizeSvg(result.svg as string, { imageKeys: new Set(result.pictures.keys()) }), {
    name: "RangeError", message: "svg <use> elements copy more than 10,000 elements in all; copy smaller parts, or fewer.",
  });
});

test("resolveSvgPictures stops at malformed markup and declarations before any picture I/O", async t => {
  const asset = t.mock.fn(async () => png);
  const fetch = t.mock.fn(async () => new Response());
  const malformed = "svg contains malformed tag markup";
  const declaration = "svg must not contain DOCTYPE, ENTITY, or DTD declarations";
  for (const [svg, message] of [
    ['<<image href="asset:a"/>', malformed],
    [`<!DOCTYPE svg>${card("asset:a", avatar)}`, declaration],
    [card("asset:a", avatar) + "<!", declaration],
    [card("asset:a", avatar) + "<<g/>", malformed],
  ]) {
    await assert.rejects(resolveSvgPictures(svg, { ...canDownload, asset }, { fetch }), { name: "TypeError", message });
    assert.equal(asset.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), 0);
  }
});

test("only image elements can load pictures; other hrefs and skipped markup go to sanitizeSvg unchanged", async () => {
  for (const tag of ["use", "feImage", "a"]) {
    for (const ref of ["asset:card", pic, avatar]) {
      await assert.rejects(resolveSvgPictures(`<svg><${tag} x:href='${ref}'/></svg>`, {}), {
        name: "TypeError", message: `asset:, pic_ ids and Discord links work only in <image href>, not in <${tag}>.`,
      });
    }
  }
  const svg = `<?pi <image href="asset:pi"/>?>`
    + `<svg><!-- ${image("asset:comment")} --><![CDATA[${image("asset:cdata")}]]><image href=unquoted />`
    + `<use href='#x'/><image href='${uri(png)}'/><a href='other'/></svg>`;
  assert.deepEqual(await resolveSvgPictures(svg, {}), { svg, addedBytes: 0, pictures: new Map(), server: false });
  assert.deepEqual(await resolveSvgPictures(null, {}), { svg: null, addedBytes: 0, pictures: new Map(), server: false });
  await assert.rejects(resolveSvgPictures(card("asset:../card"), {}), {
    name: "TypeError", message: "asset:../card isn't a saved image name: lowercase letters, digits, - and _.",
  });
});

test("unknown images and unavailable stores explain what can be used", async () => {
  await assert.rejects(resolveSvgPictures(card("asset:x"), {}), { name: "TypeError", message: "Saved images (asset:) aren't available here." });
  await assert.rejects(resolveSvgPictures(card(pic), {}), { name: "TypeError", message: "Server pictures (pic_) aren't available here." });
  await assert.rejects(resolveSvgPictures(card("asset:x"), { sizes: async () => new Map(), asset: async () => null, assetNames: async () => ["card", "rank"] }),
    { name: "TypeError", message: "No saved image named x. This bot's saved images: card, rank." });
  await assert.rejects(resolveSvgPictures(card("asset:x"), { asset: async () => null }),
    { name: "TypeError", message: "No saved image named x: this bot has no saved images yet." });
  await assert.rejects(resolveSvgPictures(card(pic), { picture: async () => null }),
    { name: "TypeError", message: `${pic} isn't a picture of this server for this bot. A pic_ id works only in events from the server it was picked in (in a test run, the test server's).` });
});

test("renderSvg accepts 16 distinct pictures and refuses 17 before reading", async () => {
  const refs = Array.from({ length: 16 }, (_, i) => "asset:card-" + i);
  const reads: string[] = [];
  const source = { asset: async (name: string) => { reads.push(name); return png; } };
  const many = [...refs, ...refs];
  const ok = await resolveSvgPictures(card(...many), source);
  const keys = [...ok.pictures.keys()];
  assert.equal(keys.length, 16);
  assert.equal(ok.svg, card(...keys, ...keys));
  assert.equal(reads.length, 16);
  await assert.rejects(resolveSvgPictures(card(...many, "asset:extra"), source, { bot: "b" }), {
    name: "RangeError", message: "renderSvg takes at most 16 pictures (asset:, pic_ and Discord links) in one SVG; this one has 17.",
  });
  assert.equal(reads.length, 16);
  assert.ok(takeLimitHits().some(hit => hit.limit === "svg_picture_refs" && hit.bot === "b" && hit.value === 16));
});

test("renderSvg checks the bot's UTF-8 bytes before reads and grants room only for its keys", async () => {
  let reads = 0;
  const source = { asset: async () => { reads++; return { ...png, bytes: Buffer.alloc(3 * 1024 * 1024) }; } };
  const svg = card("asset:card");
  const small = svg.padEnd(IMAGE_RENDER_LIMITS.svgBytes - 1);
  await assert.rejects(resolveSvgPictures(small + "é", source),
    { name: "RangeError", message: "svg is 262145 bytes; at most 262144 bytes (256 KiB)" });
  assert.equal(reads, 0);
  const result = await resolveSvgPictures(small, source);
  assert.equal(reads, 1);
  assert.ok(typeof result.svg === "string");
  assert.equal(result.addedBytes, Buffer.byteLength(result.svg) - Buffer.byteLength(small));
  assert.ok(result.addedBytes > 0 && result.addedBytes < 16);
  assert.equal(sanitizeSvg(result.svg, { maxBytes: IMAGE_RENDER_LIMITS.svgBytes + result.addedBytes, imageKeys: new Set(result.pictures.keys()) }).length, Buffer.byteLength(result.svg));
});

test("the 4 MB budget counts a picture once and stops before the next read or fetch", async () => {
  const calls: string[] = [];
  const source = { ...canDownload, asset: async (name: string) => {
    calls.push(name);
    return { ...png, bytes: Buffer.alloc((name === "large" ? 3 : 2.5) * 1024 * 1024) };
  } };
  const options = { bot: "b", fetch: async () => { calls.push("fetch"); return new Response(); } };
  const repeated = await resolveSvgPictures(card("asset:large", "asset:large"), source, options);
  assert.equal(repeated.pictures.size, 1);
  assert.deepEqual(calls.splice(0), ["large"]);
  await assert.rejects(resolveSvgPictures(card(avatar, "asset:a", "asset:b", "asset:c"), source, options),
    { name: "RangeError", message: "renderSvg's pictures add up to more than 4 MB in one SVG (each different picture counts once). Use smaller saved images." });
  assert.deepEqual(calls, ["a", "b"]);
  assert.ok(takeLimitHits().some(hit => hit.limit === "svg_picture_bytes" && hit.bot === "b" && hit.value === SVG_PICTURE_LIMITS.bytes));
});

test("failed avatars draw the bundled default, including redirects, bad bytes and oversized streams", async () => {
  let cancelled = false;
  const responses = [
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 302, headers: { location: "https://example.test/redirect" } }),
    () => new Response("not an image", { headers: { "content-type": "image/png" } }),
    () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(SVG_PICTURE_LIMITS.avatarBytes)); controller.enqueue(Uint8Array.of(1)); },
      cancel() { cancelled = true; },
    })),
  ];
  for (const response of responses) {
    const urls: string[] = [];
    const result = await resolveSvgPictures(card(avatar), canDownload, { bot: "cards", fetch: async url => {
      urls.push(String(url));
      return response();
    } });
    assert.deepEqual([...result.pictures.values()], [DEFAULT_AVATARS[1]]);
    assert.deepEqual(urls, [avatar]);
  }
  assert.ok(cancelled);
  assert.ok(takeLimitHits().some(hit => hit.limit === "svg_avatar_bytes" && hit.bot === "cards"));
});

test("an avatar's own timeout draws the default", async t => {
  const log = t.mock.method(console, "error", () => {});
  const timeouts: number[] = [];
  const avatarDeadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms);
    return ms === SVG_PICTURE_LIMITS.avatarMs ? avatarDeadline.signal : new AbortController().signal;
  });
  let called = 0;
  const result = await resolveSvgPictures(card(avatar), canDownload, { fetch: async () => {
    called++;
    avatarDeadline.abort();
    return new Promise<Response>(() => {});
  } });
  assert.equal(called, 1);
  assert.deepEqual(timeouts, [5_000, 3_000]);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), { type: "svg_avatar_fetch_failed", bot: null, failures: { timeout: 1 } });
  assert.deepEqual([...result.pictures.values()], [DEFAULT_AVATARS[1]]);
});

test("sixteen 404s draw the correct defaults and the seventeenth new link is refused before fetch", async () => {
  const links = Array.from({ length: 17 }, (_, i) => avatar.replace(user, String(BigInt(user) + (BigInt(i) << 22n))));
  const urls: string[] = [];
  const cache = new SvgPictureCache();
  let release!: () => void;
  const batch = new Promise<void>(resolve => { release = resolve; });
  const options = { bot: "cards", cache, fetch: async (url: Parameters<typeof fetch>[0]) => {
    urls.push(String(url));
    await batch;
    return new Response(null, { status: 404 });
  } };
  const first = links.slice(0, 16);
  const loading = resolveSvgPictures(card(...first), canDownload, options);
  // All new links start before any of their responses arrives.
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(urls, first);
  } finally { release(); }
  const result = await loading;
  assert.equal(result.pictures.size, 6);
  const keys = [...(result.svg as string).matchAll(/href="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(keys.map(key => result.pictures.get(key)), first.map((_, i) => DEFAULT_AVATARS[(1 + i) % 6]));
  assert.equal(result.server, false);
  assert.equal(cache.fetches, 16);
  await resolveSvgPictures(card(...first), canDownload, options);
  await assert.rejects(resolveSvgPictures(card(links[0], links[16]), canDownload, options), { name: "RangeError",
    message: "renderSvg fetches at most 16 different Discord avatars and icons in one event; this event has fetched 16 and this SVG needs 1 more. Draw fewer avatars in one event." });
  assert.deepEqual(urls, first);
  assert.ok(takeLimitHits().some(hit => hit.limit === "svg_avatar_fetches" && hit.bot === "cards" && hit.value === 16));
});

test("Discord's default avatars are fetched once per isolate, a miss counts toward the event's 16, and only a failed fetch draws the placeholder", async () => {
  const fetched: SvgPicture = { contentType: "image/png", bytes: await sharp({
    create: { width: 2, height: 2, channels: 3, background: "blue" },
  }).png().toBuffer() };
  const three = cdn + "/embed/avatars/3.png", four = cdn + "/embed/avatars/4.png";
  // user's fallback is 1, so this one's is 3: (id >> 22) % 6.
  const member = avatar.replace(user, String(BigInt(user) + (2n << 22n)));
  assert.equal(discordPictureUrl(member)?.fallback, 3);
  const urls: string[] = [];
  let answer = () => new Response(new Uint8Array(fetched.bytes));
  const options = (cache = new SvgPictureCache()) => ({ cache, fetch: async (url: Parameters<typeof fetch>[0]) => {
    urls.push(String(url));
    return String(url) === member ? new Response(null, { status: 404 }) : answer();
  } });

  // A miss: one fetch, counted in the event.
  const first = options();
  const drawn = await resolveSvgPictures(card(three, three), canDownload, first);
  assert.deepEqual([...drawn.pictures.values()], [fetched]);
  assert.deepEqual(urls.splice(0), [three]);
  assert.equal(first.cache.fetches, 1);
  // Another event: no fetch, nothing counted, the same picture; a failed avatar of fallback 3 draws it too, sent once.
  const second = options();
  const again = await resolveSvgPictures(card(three, member), canDownload, second);
  assert.deepEqual(urls.splice(0), [member]);
  assert.equal(again.pictures.size, 1);
  assert.equal([...again.pictures.values()][0], [...drawn.pictures.values()][0]);
  assert.equal(second.cache.fetches, 1);

  // An event that has fetched 16 links can still draw a default this isolate has, but not one it would have to fetch.
  const full = options();
  for (let i = 0; i < 16; i++) full.cache.discord.set(`${cdn}/icons/${guild}/${hash}.png?n=${i}`, png);
  await resolveSvgPictures(card(three), canDownload, full);
  await assert.rejects(resolveSvgPictures(card(four), canDownload, full), { name: "RangeError",
    message: "renderSvg fetches at most 16 different Discord avatars and icons in one event; this event has fetched 16 and this SVG needs 1 more. Draw fewer avatars in one event." });
  assert.deepEqual(urls, []);

  // A failed fetch draws the placeholder and isn't kept: a later event fetches again.
  answer = () => new Response(null, { status: 503 });
  assert.deepEqual([...(await resolveSvgPictures(card(four), canDownload, options())).pictures.values()], [DEFAULT_AVATARS[4]]);
  answer = () => new Response(new Uint8Array(fetched.bytes));
  assert.deepEqual([...(await resolveSvgPictures(card(four), canDownload, options())).pictures.values()], [fetched]);
  assert.deepEqual(urls, [four, four]);
});

test("one event reuses stored pictures and links across renders, with fresh file keys", async () => {
  const calls: string[] = [];
  const source = { ...canDownload, asset: async (name: string) => { calls.push(name); return png; }, picture: async (id: string) => { calls.push(id); return jpeg; } };
  const options = { cache: new SvgPictureCache(), fetch: async () => { calls.push(avatar); return new Response(new Uint8Array(png.bytes)); } };
  const svg = card("asset:card", pic, avatar, avatar);
  const first = await resolveSvgPictures(svg, source, options);
  const second = await resolveSvgPictures(svg, source, options);
  assert.notEqual(first.svg, second.svg);
  assert.deepEqual([...first.pictures.values()], [...second.pictures.values()]);
  assert.deepEqual(calls, ["card", pic, avatar]);
});

test("the stored-picture cache evicts the least recently used and retries missing pictures", async () => {
  const calls: string[] = [];
  const options = { cache: new SvgPictureCache() };
  const source = { asset: async (name: string) => {
    calls.push(name);
    return name === "missing" ? null : { ...png, bytes: Buffer.alloc(2 * 1024 * 1024) };
  } };
  for (const name of ["a", "b", "a", "c", "a", "b"]) await resolveSvgPictures(card("asset:" + name), source, options);
  for (let i = 0; i < 2; i++) await assert.rejects(resolveSvgPictures(card("asset:missing"), source, options), /No saved image/);
  assert.deepEqual(calls, ["a", "b", "c", "b", "missing", "missing"]);
});

test("refs and inline images share the 16-file limit, before any read", async () => {
  const inlines = Array.from({ length: 17 }, (_, i) => "data:image/png;base64," + Buffer.from([i]).toString("base64"));
  let calls = 0;
  const source = { ...canDownload, asset: async () => { calls++; return png; } };
  const options = { bot: "b", fetch: async () => { calls++; return new Response(); } };
  const extra = " data&#58;image/jpeg;base64, AA == ";
  await resolveSvgPictures(card(...inlines.slice(0, 16), extra), source, options);
  for (const refs of [inlines, [...inlines.slice(0, 15), "asset:card", avatar]]) {
    await assert.rejects(resolveSvgPictures(card(...refs), source, options), { name: "RangeError",
      message: "renderSvg draws at most 16 different pictures in one SVG, counting asset:, pic_ and Discord links and its own data: images together; this one has 17." });
  }
  assert.equal(calls, 0);
  assert.ok(takeLimitHits().some(hit => hit.limit === "svg_picture_files" && hit.bot === "b" && hit.value === 16));
});

test("picture hrefs need quotes and a preceding space", async () => {
  for (const attr of ['href=asset:card', 'x="0"href="asset:card"', 'href=//cdn.discordapp.com']) {
    await assert.rejects(resolveSvgPictures(`<svg><image ${attr}/></svg>`, {}), { name: "TypeError",
      message: 'SVG is XML: write each attribute value in quotes, with a space before each attribute, like <image x="0" href="asset:card"/>.' });
  }
});

test("a render stops waiting for storage on abort or deadline", async () => {
  const controller = new AbortController();
  const reason = new Error("event ended");
  const pending = resolveSvgPictures(card("asset:x"), { asset: async () => {
    controller.abort(reason);
    return new Promise(() => {});
  } }, { signal: controller.signal });
  await assert.rejects(pending, error => error === reason);
  await assert.rejects(resolveSvgPictures("<svg/>", {}, { signal: controller.signal }), error => error === reason);
  await assert.rejects(resolveSvgPictures(card("asset:x"), { asset: () => new Promise(resolve => setTimeout(() => resolve(png), 30)) }, { resolveMs: 5 }),
    { name: "RenderPlatformError", message: "renderSvg couldn't load its pictures in time. Try again." });
  await assert.rejects(resolveSvgPictures(card("asset:x"), { sizes: () => new Promise(resolve => setTimeout(() => resolve(new Map()), 30)) }, { resolveMs: 5 }),
    { name: "RenderPlatformError", message: "renderSvg couldn't load its pictures in time. Try again." });
});

test("storage failures log the cause and expose only the reference", async t => {
  const log = t.mock.method(console, "error", () => {});
  const fail = async () => { throw new Error("internal storage key"); };
  for (const [ref, source] of [["asset:x", { sizes: fail }], ["asset:x", { asset: fail }], ["asset:x", { asset: async () => null, assetNames: fail }], [pic, { picture: fail }]] as const) {
    await assert.rejects(resolveSvgPictures(card(ref), source, { bot: "b" }), error =>
      error instanceof RenderPlatformError && error.message === `renderSvg couldn't read ${ref} just now; the problem is on our side. Try again.`);
    assert.deepEqual(JSON.parse(String(log.mock.calls.at(-1)!.arguments[0])), {
      type: "svg_picture_read_failed", bot: "b", ref, error: "Error: internal storage key",
    });
  }
});

test("svgPictureHost passes the bot and event scope and skips page picture reads without a guild", async () => {
  const calls: unknown[] = [];
  const size = { bytes: 123, width: 1, height: 2 };
  const assets = {
    read: async (bot: string, name: unknown) => { calls.push([bot, name]); return { ...png, width: 1, height: 1 }; },
    names: async (bot: string) => { calls.push(bot); return ["card"]; },
    sizes: async (bot: string, names: string[]) => { calls.push([bot, names]); return new Map([["card", size]]); },
  };
  const pictures = {
    read: async (scope: PictureScope, id: unknown) => { calls.push([scope, id]); return null; },
    sizes: async (scope: PictureScope, ids: string[]) => { calls.push([scope, ids]); return new Map([[pic, size]]); },
  };
  for (const preview of [true, false]) {
    const host = svgPictureHost("cards", guild, preview, assets, pictures);
    assert.deepEqual(await host.asset!("card"), png);
    assert.deepEqual(await host.assetNames!(), ["card"]);
    assert.equal(await host.picture!(pic), null);
    assert.deepEqual(calls.splice(0), [["cards", "card"], "cards", [{ bot: "cards", guild, preview }, pic]]);
    assert.deepEqual(await host.sizes!(["asset:card", "asset:missing", pic]), new Map([["asset:card", size], [pic, size]]));
    assert.deepEqual(calls.splice(0), [["cards", ["card", "missing"]], [{ bot: "cards", guild, preview }, [pic]]]);
    await host.sizes!([pic]);
    assert.deepEqual(calls.splice(0), [[{ bot: "cards", guild, preview }, [pic]]]);
  }
  const dm = svgPictureHost("cards", null, false, assets, pictures);
  assert.equal(await dm.picture!(pic), null);
  assert.deepEqual(await dm.sizes!([pic]), new Map());
  assert.deepEqual(calls, []);
  assert.deepEqual(svgPictureHost("cards", guild, true), {});
});

test("stored images are isolated by bot and page pictures by bot, server and live or preview", async () => {
  const db = (await testDatabase()).pool();
  await db.query("insert into users (id, name) values ('owner','Owner')");
  await db.query("insert into discord_bots (bot, name) values ('cards','Cards'),('other','Other')");
  await db.query("insert into app_bots (bot, owner) values ('cards','owner'),('other','owner')");
  const otherGuild = "234567890123456790";
  await db.query("insert into discord_bindings (bot, guild) values ('cards',$1),('cards',$2),('other',$1)", [guild, otherGuild]);
  const stores = { db, objects: new MemoryObjectStore(), camelRun: { moderateImage: async () => pictureModeration() },
    redraw: async () => ({ bytes: jpeg.bytes, width: 1, height: 1, format: "jpg" as const }) };
  const assets = new BotImageAssets(stores);
  const pictures = new PagePictures({ ...stores, host: "pictures.example", sign: async key => "https://pictures.example/" + key });
  await assets.save("cards", "owner", "card", png.bytes);
  const scope = { bot: "cards", guild, preview: false };
  const live = await pictures.upload(scope, "owner", jpeg.bytes, async () => {});
  const preview = await pictures.upload({ ...scope, preview: true }, "owner", jpeg.bytes, async () => {});
  const host = (bot: string, server: string, preview: boolean) => svgPictureHost(bot, server, preview, assets, pictures);
  const liveHost = host("cards", guild, false), previewHost = host("cards", guild, true), otherBot = host("other", guild, false);
  // A saved image draws the stored redraw (the store's redraw answers jpeg), each distinct picture once.
  assert.deepEqual([...(await resolveSvgPictures(card("asset:card", live.id), liveHost)).pictures.values()].map(uri), [uri(jpeg), uri(jpeg)]);
  assert.deepEqual([...(await resolveSvgPictures(card("asset:card", preview.id), previewHost)).pictures.values()].map(uri), [uri(jpeg), uri(jpeg)]);
  await assert.rejects(resolveSvgPictures(card("asset:card"), otherBot), /No saved image named card: this bot has no saved images yet/);
  const wrongScope = /isn't a picture of this server for this bot/;
  await assert.rejects(resolveSvgPictures(card(live.id), otherBot), wrongScope);
  await assert.rejects(resolveSvgPictures(card(live.id), host("cards", otherGuild, false)), wrongScope);
  await assert.rejects(resolveSvgPictures(card(live.id), previewHost), wrongScope);
  await assert.rejects(resolveSvgPictures(card(preview.id), liveHost), wrongScope);
});

test("the pictures' pixels, each placement counted, stay within the renderer's 4,194,304", async () => {
  const big: SvgPicture = { contentType: "image/png", bytes: await sharp({
    create: { width: 1500, height: 1500, channels: 3, background: "blue" },
  }).png().toBuffer() };
  const source = { asset: async () => big };
  const one = await resolveSvgPictures(card("asset:card"), source, { bot: "b" });
  assert.deepEqual([...one.pictures.values()], [big]);
  await assert.rejects(resolveSvgPictures(card("asset:card", "asset:card"), source, { bot: "b" }), {
    name: "RangeError",
    message: "renderSvg's pictures add up to more than 4,194,304 pixels in one SVG (each placement counts). Use smaller saved images or fewer pictures.",
  });
  assert.ok(takeLimitHits().some(hit => hit.limit === "svg_picture_pixels" && hit.bot === "b" && hit.value === IMAGE_RENDER_LIMITS.maxPixels));
});

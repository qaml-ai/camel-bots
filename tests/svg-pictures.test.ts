import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { BotImageAssets } from "../src/api/image-assets.ts";
import { PagePictures, type PictureScope } from "../src/api/page-pictures.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { IMAGE_RENDER_LIMITS, sanitizeSvg } from "../src/runtime/image-render.ts";
import { discordPictureUrl, resolveSvgPictures, SVG_PICTURE_LIMITS, svgPictureHost } from "../src/runtime/svg-pictures.ts";
import { MemoryObjectStore } from "../src/storage/object-store.ts";
import type { SvgPicture } from "../src/types.ts";
import { pictureModeration } from "./fixtures/picture-moderation.ts";
import { testDatabase } from "./storage-helpers.ts";

const cdn = "https://cdn.discordapp.com", user = "123456789016539982", guild = "234567890123456789";
const hash = "abcdef0123456789abcdef0123456789";
const path = `/avatars/${user}/${hash}`, avatar = cdn + path + ".png?size=256";
const fallback = cdn + "/embed/avatars/1.png";
const pic = "pic_" + "a".repeat(26);
const image = (ref: string) => `<image href="${ref}"/>`;
const card = (...refs: string[]) => `<svg>${refs.map(image).join("")}</svg>`;
const png: SvgPicture = { contentType: "image/png", bytes: await sharp({
  create: { width: 1, height: 1, channels: 3, background: "red" },
}).png().toBuffer() };
const jpeg: SvgPicture = { contentType: "image/jpeg", bytes: await sharp(png.bytes).jpeg().toBuffer() };
const uri = (picture: SvgPicture) => `data:${picture.contentType};base64,${Buffer.from(picture.bytes).toString("base64")}`;

test("picture hrefs keep the surrounding SVG and read each normalized reference once", async () => {
  const guildPath = `/guilds/${guild}/users/${user}/avatars/a_${hash}`, iconPath = `/icons/${guild}/${hash}`;
  const defaultAvatar = cdn + "/embed/avatars/5.png";
  const refs = [" asset&#x3a;card ", pic, cdn + path + ".webp?size=64&amp;x=1", cdn + guildPath + ".gif",
    cdn + iconPath + ".jpg", defaultAvatar + "?x=y", "asset:card", pic, avatar];
  const pictures = [png, jpeg, png, png, jpeg, png, png, jpeg, png];
  const namespaces = 'xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:other="http://www.w3.org/1999/xlink"';
  const ignored = `<!-- <image href="asset:ignored"/> --><![CDATA[<image href="${pic}"/>]]>`;
  const document = (values: string[]) => `<?xml version="1.0"?>\n<svg ${namespaces}>${ignored}` + values.map((v, i) => i % 2
    ? `<image title="a > b" xlink:href = '${v}'/>` : `<s:image alt='href="asset:ignored"' other:href="${v}"/>`).join("")
    + `<text>雪 asset:card ${pic} &amp; ${avatar}</text><image href='#frag'/><image href="${uri(jpeg)}"/></svg>`;
  const reads: string[] = [], urls: string[] = [], requests: RequestInit[] = [];
  const result = await resolveSvgPictures(document(refs), {
    asset: async name => { reads.push(name); return png; },
    picture: async id => { reads.push(id); return jpeg; },
  }, { fetch: async (url, init) => {
    urls.push(String(url));
    requests.push(init!);
    return new Response(new Uint8Array(String(url).includes("/icons/") ? jpeg.bytes : png.bytes));
  } });
  assert.equal(result.svg, document(pictures.map(uri)));
  assert.equal(result.addedBytes, Buffer.byteLength(document(pictures.map(uri))) - Buffer.byteLength(document(refs)));
  assert.deepEqual(reads, ["card", pic]);
  assert.deepEqual(urls, [avatar, cdn + guildPath + ".png?size=256", cdn + iconPath + ".png?size=256", defaultAvatar]);
  for (const init of requests) {
    assert.equal(init.redirect, "manual");
    assert.equal(new Headers(init.headers).get("accept"), "image/png");
    assert.ok(init.signal instanceof AbortSignal);
  }
  for (const ext of ["png", "jpeg", "jpg", "webp", "gif"]) {
    assert.deepEqual(discordPictureUrl(cdn + path + "." + ext), { url: avatar, fallback });
  }
  assert.equal(discordPictureUrl(cdn + guildPath + ".gif")?.fallback, fallback);
  assert.equal(discordPictureUrl(cdn + iconPath + ".jpg")?.fallback, cdn + "/embed/avatars/0.png");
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
    await assert.rejects(resolveSvgPictures(card("asset:card", link), { asset: async () => { calls++; return png; } },
      { fetch: async () => { calls++; return new Response(); } }),
    { name: "TypeError", message: /renderSvg can't load pictures from .*\. An <image href> takes asset:NAME/ });
  }
  assert.equal(calls, 0);
});

test("only image elements can load pictures; other hrefs and skipped markup go to sanitizeSvg unchanged", async () => {
  for (const tag of ["use", "feImage", "a"]) {
    for (const ref of ["asset:card", pic, avatar]) {
      await assert.rejects(resolveSvgPictures(`<svg><${tag} x:href='${ref}'/></svg>`, {}), {
        name: "TypeError", message: `asset:, pic_ ids and Discord links work only in <image href>, not in <${tag}>.`,
      });
    }
  }
  const svg = `<?pi <image href="asset:pi"/>?><!DOCTYPE svg [<!ENTITY x '<image href="asset:dtd"/>'>]>`
    + `<svg><!-- ${image("asset:comment")} --><![CDATA[${image("asset:cdata")}]]><image href=asset:unquoted />`
    + `<use href='#x'/><image href='${uri(png)}'/><a href='other'/></svg>`;
  assert.deepEqual(await resolveSvgPictures(svg, {}), { svg, addedBytes: 0 });
  assert.deepEqual(await resolveSvgPictures(null, {}), { svg: null, addedBytes: 0 });
  await assert.rejects(resolveSvgPictures(card("asset:../card"), {}), {
    name: "TypeError", message: "asset:../card isn't a saved image name: lowercase letters, digits, - and _.",
  });
});

test("unknown images and unavailable stores explain what can be used", async () => {
  await assert.rejects(resolveSvgPictures(card("asset:x"), {}), { name: "TypeError", message: "Saved images (asset:) aren't available here." });
  await assert.rejects(resolveSvgPictures(card(pic), {}), { name: "TypeError", message: "Server pictures (pic_) aren't available here." });
  await assert.rejects(resolveSvgPictures(card("asset:x"), { asset: async () => null, assetNames: async () => ["card", "rank"] }),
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
  assert.equal(ok.svg, card(...many.map(() => uri(png))));
  assert.equal(reads.length, 16);
  await assert.rejects(resolveSvgPictures(card(...many, "asset:extra"), source, { bot: "b" }), {
    name: "RangeError", message: "renderSvg takes at most 16 pictures (asset:, pic_ and Discord links) in one SVG; this one has 17.",
  });
  assert.equal(reads.length, 16);
  assert.ok(takeLimitHits().some(hit => hit.limit === "svg_picture_refs" && hit.bot === "b" && hit.value === 16));
});

test("renderSvg checks the bot's UTF-8 bytes before reads and grants room only for the inlined data", async () => {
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
  assert.ok(result.addedBytes > 3 * 1024 * 1024);
  assert.equal(sanitizeSvg(result.svg, { maxBytes: IMAGE_RENDER_LIMITS.svgBytes + result.addedBytes }).length, Buffer.byteLength(result.svg));
});

test("the 8 MB budget counts each placement and stops before later store reads or CDN requests", async () => {
  const large = { ...png, bytes: Buffer.alloc(4 * 1024 * 1024) }, calls: string[] = [];
  const source = { asset: async (name: string) => { calls.push(name); return large; }, picture: async (id: string) => { calls.push(id); return jpeg; } };
  const options = { bot: "b", fetch: async () => { calls.push("fetch"); return new Response(); } };
  await assert.rejects(resolveSvgPictures(card(avatar, "asset:card", "asset:card", pic, "asset:last"), source, options),
    { name: "RangeError", message: "renderSvg's pictures add up to more than 8 MB in one SVG. Use smaller saved images." });
  assert.deepEqual(calls, ["card", pic]);
  assert.ok(takeLimitHits().some(hit => hit.limit === "svg_picture_bytes" && hit.bot === "b" && hit.value === SVG_PICTURE_LIMITS.bytes));
  calls.length = 0;
  await assert.rejects(resolveSvgPictures(card("asset:a", "asset:b", "asset:c", "asset:d"), source, options), RangeError);
  assert.deepEqual(calls, ["a", "b", "c"]);
});

test("failed avatars use the user's default, including redirects, bad bytes and oversized streams", async () => {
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
  for (const first of responses) {
    const calls: Array<[string, RequestRedirect | undefined]> = [];
    const { svg } = await resolveSvgPictures(card(avatar), {}, { fetch: async (url, init) => {
      calls.push([String(url), init?.redirect]);
      return calls.length === 1 ? first() : new Response(new Uint8Array(jpeg.bytes));
    } });
    assert.equal(svg, card(uri(jpeg)));
    assert.deepEqual(calls, [[avatar, "manual"], [fallback, "manual"]]);
  }
  assert.ok(cancelled);
});

test("an expired avatar request uses a fresh timeout for the default avatar", async t => {
  const timeouts: number[] = [], urls: string[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms);
    return timeouts.length === 1 ? AbortSignal.abort(new DOMException("timed out", "TimeoutError")) : new AbortController().signal;
  });
  const { svg } = await resolveSvgPictures(card(avatar), {}, { fetch: async (url, init) => {
    urls.push(String(url));
    init?.signal?.throwIfAborted();
    return new Response(new Uint8Array(png.bytes));
  } });
  assert.deepEqual(timeouts, [3_000, 3_000]);
  assert.deepEqual(urls, [avatar, fallback]);
  assert.equal(svg, card(uri(png)));
});

test("the last-resort avatar decodes as an opaque gray pixel", async () => {
  const calls: string[] = [];
  const { svg } = await resolveSvgPictures(card(avatar), {}, { fetch: async url => {
    calls.push(String(url)); return new Response(null, { status: 503 });
  } });
  assert.deepEqual(calls, [avatar, fallback]);
  assert.ok(typeof svg === "string");
  const b64 = /href="data:image\/png;base64,([^"]+)"/.exec(svg)?.[1];
  assert.ok(b64);
  const { data, info } = await sharp(Buffer.from(b64, "base64")).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, ...data], [1, 1, 128, 132, 142, 255]);
});

test("svgPictureHost passes the bot and event scope and skips page picture reads without a guild", async () => {
  const calls: unknown[] = [];
  const assets = {
    read: async (bot: string, name: unknown) => { calls.push([bot, name]); return { ...png, width: 1, height: 1 }; },
    names: async (bot: string) => { calls.push(bot); return ["card"]; },
  };
  const pictures = { read: async (scope: PictureScope, id: unknown) => { calls.push([scope, id]); return null; } };
  for (const preview of [true, false]) {
    const host = svgPictureHost("cards", guild, preview, assets, pictures);
    assert.deepEqual(await host.asset!("card"), png);
    assert.deepEqual(await host.assetNames!(), ["card"]);
    assert.equal(await host.picture!(pic), null);
    assert.deepEqual(calls.splice(0), [["cards", "card"], "cards", [{ bot: "cards", guild, preview }, pic]]);
  }
  assert.equal(await svgPictureHost("cards", null, false, assets, pictures).picture!(pic), null);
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
  assert.equal((await resolveSvgPictures(card("asset:card", live.id), liveHost)).svg, card(uri(png), uri(jpeg)));
  assert.equal((await resolveSvgPictures(card("asset:card", preview.id), previewHost)).svg, card(uri(png), uri(jpeg)));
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
  assert.match(one.svg as string, /data:image\/png;base64,/);
  await assert.rejects(resolveSvgPictures(card("asset:card", "asset:card"), source, { bot: "b" }), {
    name: "RangeError",
    message: "renderSvg's pictures add up to more than 4,194,304 pixels in one SVG (each placement counts). Use smaller saved images or fewer pictures.",
  });
  assert.ok(takeLimitHits().some(hit => hit.limit === "svg_picture_pixels" && hit.bot === "b" && hit.value === IMAGE_RENDER_LIMITS.maxPixels));
});

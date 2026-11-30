import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { beforeEach, test } from "node:test";
import type { ToolContext } from "@camelai/run";
import sharp from "sharp";
import { botHistory } from "../src/api/bot-changes.ts";
import { HEAL_TOOLS, WORKER_TOOLS } from "../src/api/bot-workers.ts";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { Builder, type BuilderConfig } from "../src/api/builder.ts";
import { BotImageAssets, IMAGE_ASSET_LIMITS, imageAssetKey, newImageAssetId } from "../src/api/image-assets.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { ASSET_PICTURE, PictureError, pictureType, pngHasAlpha, type RedrawnAsset } from "../src/runtime/picture.ts";
import { SVG_PICTURE_LIMITS } from "../src/runtime/svg-pictures.ts";
import { MemoryObjectStore } from "../src/storage/object-store.ts";
import { pictureModeration } from "./fixtures/picture-moderation.ts";
import { testDatabase } from "./storage-helpers.ts";

const OWNER = "owner", EDITOR = "editor", OTHER = "other";
const db = (await testDatabase()).pool();
await db.query("insert into users (id, name) select person, person from unnest($1::text[]) person", [[OWNER, EDITOR, OTHER]]);
const png = await sharp({ create: { width: 2, height: 3, channels: 4, background: "#abcd" } }).png().toBuffer();
const jpeg = await sharp({ create: { width: 3, height: 2, channels: 3, background: "#abc" } }).jpeg().toBuffer();
const storedPng = await sharp(png).resize(1, 2, { fit: "fill" }).png().toBuffer();
const storedJpeg = await sharp(jpeg).jpeg({ quality: 90, chromaSubsampling: "4:4:4" }).toBuffer();

// The tests share these three people. Give each test its own attempt window.
beforeEach(async () => { await db.query("delete from page_picture_attempts"); });

async function makeBot(bot: string) {
  await db.query("insert into discord_bots (bot, name) values ($1, $2)", [bot, bot + "-bot"]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, OWNER]);
}

async function fixture(bot: string) {
  await makeBot(bot);
  const objects = new MemoryObjectStore();
  const redraw = async (bytes: Uint8Array): Promise<RedrawnAsset> => pngHasAlpha(bytes)
    ? { bytes: storedPng, width: 1, height: 2, format: "png" }
    : { bytes: storedJpeg, width: 3, height: 2, format: "jpg" };
  const scanner = { moderateImage: async (bytes: Uint8Array, type: "image/png" | "image/jpeg") => {
    assert.equal(type, pictureType(bytes));
    assert.deepEqual(bytes, type === "image/png" ? storedPng : storedJpeg);
    return pictureModeration();
  } };
  const assets = new BotImageAssets({ db, objects, redraw, camelRun: scanner });
  return { assets, objects, redraw, scanner };
}

async function seed(bot: string, count: number, sizeBytes: number) {
  const ids = Array.from({ length: count }, newImageAssetId);
  await db.query(`insert into bot_image_assets
    (id, bot_id, name, content_type, width, height, draw_width, draw_height, size_bytes, sha256, object_key, moderation_id, moderation_sexual, created_by)
    select id, $2, 'seed-' || n, 'image/png', 2, 3, 2, 3, $3, repeat('0', 64), 'image-assets/' || $2 || '/' || id || '.png', 'mod', 0.01, $4
    from unnest($1::text[]) with ordinality as seeds(id, n)`, [ids, bot, sizeBytes, OWNER]);
}

test("saved image sizes include only the requested names for this bot", async () => {
  const bot = "sizes", { assets } = await fixture(bot);
  await seed(bot, 3, 123);
  await makeBot("other-sizes");
  await seed("other-sizes", 4, 456);
  assert.deepEqual(await assets.sizes(bot, ["seed-2", "seed-3", "seed-4"]), new Map([
    ["seed-2", { bytes: 123, width: 2, height: 3 }], ["seed-3", { bytes: 123, width: 2, height: 3 }],
  ]));
});

test("saved images keep the scanned redraw, replace by name, and record who saved and removed them", async () => {
  const bot = "cards", { assets, objects } = await fixture(bot);
  await makeBot("second");
  const first = await assets.save(bot, OWNER, "card", png);
  assert.deepEqual(first, { name: "card", contentType: "image/png", width: 1, height: 2, drawWidth: 2, drawHeight: 3, sizeBytes: storedPng.length,
    createdAt: new Date(first.createdAt).toISOString(), replaced: false });
  const { rows: [row] } = await db.query("select * from bot_image_assets where bot_id = $1", [bot]);
  assert.match(row.id, /^ast_[a-z2-7]{26}$/);
  assert.equal(row.object_key, `image-assets/cards/${row.id}.png`);
  assert.deepEqual([row.sha256, row.moderation_id, Number(row.moderation_sexual), row.created_by],
    [createHash("sha256").update(storedPng).digest("hex"), pictureModeration().id, 0.01, OWNER]);
  assert.deepEqual(await assets.read(bot, "card"), { bytes: new Uint8Array(storedPng), contentType: "image/png", width: 1, height: 2 });
  assert.equal(await assets.read("second", "card"), null);
  for (const name of [null, {}, "", "BAD", "../card"]) assert.equal(await assets.read(bot, name), null);

  const opaquePng = await sharp(jpeg).png().toBuffer();
  const { replaced, ...card } = await assets.save(bot, EDITOR, "card", opaquePng);
  assert.deepEqual([card.drawWidth, card.drawHeight], [3, 2]);
  assert.equal(replaced, true);
  assert.equal(await objects.get(row.object_key), undefined);
  assert.equal(objects.objects.size, 1);
  const { rows: [updated], rowCount } = await db.query("select id, object_key, sha256 from bot_image_assets where bot_id = $1", [bot]);
  assert.equal(rowCount, 1);
  assert.notEqual(updated.id, row.id);
  assert.equal(updated.sha256, createHash("sha256").update(storedJpeg).digest("hex"));
  assert.equal(updated.object_key, imageAssetKey(bot, updated.id, "image/jpeg"));
  assert.match(updated.object_key, /\.jpg$/);
  assert.deepEqual(await assets.read(bot, "card"), { bytes: new Uint8Array(storedJpeg), contentType: "image/jpeg", width: 3, height: 2 });

  const { replaced: badgeReplaced, ...badge } = await assets.save(bot, OWNER, "badge-gold", png);
  assert.equal(badgeReplaced, false);
  assert.deepEqual([badge.drawWidth, badge.drawHeight], [2, 3]);
  assert.deepEqual(await assets.names(bot), ["badge-gold", "card"]);
  assert.deepEqual(await assets.list(bot), { assets: [badge, card], used: 2, max: 50, bytes: storedPng.length + storedJpeg.length, maxBytes: 100 * 1024 * 1024 });
  await assets.remove(bot, "card", EDITOR);
  assert.deepEqual(await assets.names(bot), ["badge-gold"]);
  assert.equal(await assets.read(bot, "card"), null);
  assert.equal(await objects.get(updated.object_key), undefined);
  await assert.rejects(assets.remove(bot, "card", OWNER), { status: 404, message: "cards-bot has no saved image named card." });
  const { rows } = await db.query("select person, kind, detail from bot_changes where bot = $1 and detail->>'name' = 'card' order by id", [bot]);
  assert.deepEqual(rows, [
    { person: OWNER, kind: "image_asset_saved", detail: { name: "card", replaced: false } },
    { person: EDITOR, kind: "image_asset_saved", detail: { name: "card", replaced: true } },
    { person: EDITOR, kind: "image_asset_removed", detail: { name: "card" } },
  ]);
  const history = await botHistory(db, OWNER, { bot, owner: OWNER, role: "owner" });
  assert.deepEqual(history.items.filter(item => item.detail.name === "card").map(item => item.detail), rows.reverse().map(row => row.detail));
});

test("invalid files and failed scans leave no saved image", async t => {
  const bot = "refusals", { assets, objects, redraw, scanner } = await fixture(bot);
  const save = (bytes: Uint8Array, name = "card") => assets.save(bot, OWNER, name, bytes);
  const scan = t.mock.method(scanner, "moderateImage");
  for (const name of ["", "-card", "A", "a".repeat(41)]) await assert.rejects(save(png, name), { status: 400, code: "image_asset_name" });
  for (const bytes of [Buffer.from("GIF89a"), Buffer.from("RIFF    WEBP")]) {
    await assert.rejects(save(bytes), { status: 400, code: "image_asset_type", message: "Save a PNG or JPEG picture. Convert this one first." });
  }
  await assert.rejects(save(Buffer.concat([png], IMAGE_ASSET_LIMITS.uploadBytes + 1)), { status: 413, code: "image_asset_bytes" });
  await assert.rejects(save(png.subarray(0, 8)), { status: 400, code: "image_asset_corrupt" });
  for (const [width, height] of [[2049, 1], [1, 2049], [2048, 1500]]) {
    const header = Buffer.from(png);
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    await assert.rejects(save(header), { status: 400, code: "image_asset_pixels",
      message: `That picture is ${width} by ${height} pixels. A saved image is at most 2048 pixels a side and 3,000,000 pixels in all (2000 by 1500 fits): use a smaller one.` });
  }
  assert.equal(scan.mock.callCount(), 0);
  scan.mock.mockImplementation(async () => pictureModeration({ category_scores: { sexual: 0.99 } }));
  await assert.rejects(save(png), { status: 400, code: "picture_refused" });
  scan.mock.mockImplementation(async () => { throw new Error("offline"); });
  await assert.rejects(save(png), { status: 503, code: "picture_check_unavailable" });
  const broken = new BotImageAssets({ db, objects, redraw: async () => { throw new PictureError("corrupt"); }, camelRun: scanner });
  await assert.rejects(broken.save(bot, OWNER, "card", png), { status: 400, code: "picture_corrupt" });
  const unconfigured = new BotImageAssets({ db, objects, redraw });
  await assert.rejects(unconfigured.save(bot, OWNER, "card", png), { status: 503, code: "picture_check_unavailable" });
  assert.deepEqual(await assets.names(bot), []);
  assert.equal(objects.objects.size, 0);
});

test("every stored saved image fits a render's picture budget, whatever the upload's size", () => {
  // The upload may be 5 MiB; what is stored and drawn is the redraw, at most 3 MiB, under a card's 4 MiB of pictures.
  assert.equal(IMAGE_ASSET_LIMITS.uploadBytes, 5 * 1024 * 1024);
  assert.equal(IMAGE_ASSET_LIMITS.storedBytes, ASSET_PICTURE.outputBytes);
  assert.equal(IMAGE_ASSET_LIMITS.storedBytes, 3 * 1024 * 1024);
  assert.equal(SVG_PICTURE_LIMITS.bytes, 4 * 1024 * 1024);
  assert.ok(IMAGE_ASSET_LIMITS.storedBytes < SVG_PICTURE_LIMITS.bytes);
});

test("an oversized redraw is refused and logged, and malformed worker output never reaches moderation", async t => {
  const bot = "redraw-errors", { assets, objects, scanner } = await fixture(bot);
  const log = t.mock.method(console, "log", () => {});
  const scan = t.mock.method(scanner, "moderateImage");
  const tooBig = new BotImageAssets({ db, objects, camelRun: scanner, redraw: async () => { throw new PictureError("output"); } });
  await assert.rejects(tooBig.save(bot, OWNER, "card", png), { status: 400, code: "image_asset_output",
    message: "That picture is still over 3 MB at 1024 pixels a side. Use a simpler one." });
  assert.deepEqual(takeLimitHits().filter(hit => hit.bot === bot),
    [{ limit: "image_asset_output", bot, owner: OWNER, value: IMAGE_ASSET_LIMITS.storedBytes, n: 1 }]);
  assert.deepEqual(log.mock.calls.map(call => JSON.parse(call.arguments[0])).filter(line => line.type === "picture_refused"),
    [{ type: "picture_refused", bot, asset: "card", user: OWNER, reason: "image_asset_output" }]);
  const picture: RedrawnAsset = { bytes: storedPng, width: 1, height: 2, format: "png" };
  for (const patch of [{ format: "gif" }, { format: "jpg" }, { width: 2 }, { bytes: Buffer.alloc(IMAGE_ASSET_LIMITS.storedBytes + 1) }]) {
    const broken = new BotImageAssets({ db, objects, camelRun: scanner, redraw: async () => ({ ...picture, ...patch } as RedrawnAsset) });
    await assert.rejects(broken.save(bot, EDITOR, "card", png), { status: 503, code: "picture_worker" });
  }
  assert.equal(scan.mock.callCount(), 0);
  assert.equal(objects.objects.size, 0);
  assert.deepEqual(await assets.names(bot), []);
});

test("five saves per person in a minute across bots, and a bad name costs no attempt", async t => {
  const bot = "attempts", { assets, scanner } = await fixture(bot);
  await makeBot("other-attempts");
  const scan = t.mock.method(scanner, "moderateImage");
  const log = t.mock.method(console, "log", () => {});
  await assert.rejects(assets.save(bot, OWNER, "BAD", png), { code: "image_asset_name" });
  for (let i = 0; i < 5; i++) await assets.save(bot, OWNER, "card", png);
  await assert.rejects(assets.save("other-attempts", OWNER, "card", png), { status: 429, code: "pictures_minute_limit" });
  assert.equal(scan.mock.callCount(), 5);
  assert.equal((await db.query("select 1 from page_picture_attempts where uploader = $1", [OWNER])).rowCount, 5);
  assert.deepEqual(log.mock.calls.map(call => JSON.parse(call.arguments[0])).filter(line => line.type === "picture_refused"), [
    { type: "picture_refused", bot, asset: null, user: OWNER, reason: "image_asset_name" },
    { type: "picture_refused", bot: "other-attempts", asset: "card", user: OWNER, reason: "pictures_minute_limit" },
  ]);
});

test("bans stop saves before the redraw and after the scan, and only the team can remove a banned bot's picture", async t => {
  const bot = "banned-cards", { assets, objects, scanner } = await fixture(bot);
  const ban = () => db.query("update app_bots set banned_at = now() where bot = $1", [bot]);
  const banned = { status: 403, code: "bot_banned" };
  const scan = t.mock.method(scanner, "moderateImage");
  await ban();
  await assert.rejects(assets.save(bot, OWNER, "card", png), banned);
  assert.equal(scan.mock.callCount(), 0);
  assert.equal((await db.query("select 1 from page_picture_attempts")).rowCount, 0);
  assert.equal(objects.objects.size, 0);

  await db.query("update app_bots set banned_at = null where bot = $1", [bot]);
  await assets.save(bot, OWNER, "card", jpeg);
  const [key] = objects.objects.keys();
  await assert.rejects(assets.save(bot, OWNER, "card", png, async () => { await ban(); }), banned);
  await assert.rejects(assets.remove(bot, "card", OWNER), banned);
  assert.deepEqual([...objects.objects.keys()], [key]);
  assert.equal((await assets.read(bot, "card"))?.contentType, "image/jpeg");
  await assets.remove(bot, "card", OTHER, { team: true, reason: "team review" });
  assert.deepEqual(await assets.names(bot), []);
  assert.equal(objects.objects.size, 0);
  const { rows } = await db.query("select person, detail from bot_changes where bot = $1 and kind = 'image_asset_removed'", [bot]);
  assert.deepEqual(rows, [{ person: OTHER, detail: { name: "card", team: true, reason: "team review" } }]);
});

test("removal commits before deleting the object and logs an object delete failure", async t => {
  const bot = "remove-offline", { assets, objects } = await fixture(bot);
  await assets.save(bot, OWNER, "card", png);
  const [key] = objects.objects.keys();
  const errors = t.mock.method(console, "error", () => {});
  t.mock.method(objects, "delete", async () => {
    assert.deepEqual(await assets.names(bot), []);
    throw new Error("offline");
  });
  await assets.remove(bot, "card", OWNER);
  assert.equal(await assets.read(bot, "card"), null);
  assert.deepEqual(errors.mock.calls.map(call => JSON.parse(call.arguments[0])),
    [{ type: "image_asset_object_delete_failed", bot, key, error: "offline" }]);
});

test("count and byte quotas exclude the asset being replaced and count limit hits", async () => {
  const bot = "full", { assets, objects } = await fixture(bot);
  await seed(bot, 50, png.length);
  await assert.rejects(assets.save(bot, OWNER, "card", png), { status: 429, code: "image_assets_limit",
    message: "full-bot has 50 saved images. Remove one first (remove_image_asset)." });
  assert.equal(objects.objects.size, 0);
  assert.equal((await assets.save(bot, OWNER, "seed-1", jpeg)).replaced, true);
  assert.equal((await assets.list(bot)).used, 50);

  const large = "large";
  await makeBot(large);
  await seed(large, 20, IMAGE_ASSET_LIMITS.uploadBytes);
  await db.query("update bot_image_assets set size_bytes = size_bytes - $2 where bot_id = $1 and name = 'seed-1'", [large, storedPng.length - 1]);
  await assert.rejects(assets.save(large, EDITOR, "card", png), { status: 429, code: "image_assets_limit",
    message: "large-bot's saved images use 100 MB. Remove one first (remove_image_asset)." });
  await db.query("update bot_image_assets set size_bytes = size_bytes - 1 where bot_id = $1 and name = 'seed-1'", [large]);
  const upload = await sharp(png).withMetadata().png().toBuffer();
  assert.ok(upload.length > storedPng.length);
  await assets.save(large, OWNER, "card", upload);
  assert.equal((await assets.save(large, OWNER, "card", png)).replaced, true);
  assert.equal((await assets.list(large)).bytes, IMAGE_ASSET_LIMITS.totalBytes);
  assert.deepEqual(takeLimitHits().filter(hit => hit.bot === bot || hit.bot === large), [
    { limit: "image_assets_count", bot, owner: OWNER, value: 50, n: 1 },
    { limit: "image_assets_bytes", bot: large, owner: EDITOR, value: IMAGE_ASSET_LIMITS.totalBytes, n: 1 },
  ]);
});

test("a save that loses the last slot after its scan removes the new object", async t => {
  const bot = "last-slot", { assets, objects } = await fixture(bot);
  await seed(bot, 49, png.length);
  const put = objects.put.bind(objects);
  t.mock.method(objects, "put", async (key: string, bytes: Uint8Array) => {
    await put(key, bytes);
    await assets.save(bot, EDITOR, "winner", jpeg);
  }, { times: 1 });
  await assert.rejects(assets.save(bot, OWNER, "card", png), { status: 429, code: "image_assets_limit" });
  assert.equal((await assets.names(bot)).length, 50);
  assert.equal(objects.objects.size, 1);
  assert.deepEqual((await assets.read(bot, "winner"))?.bytes, new Uint8Array(storedJpeg));
  assert.equal(await assets.read(bot, "card"), null);
});

test("a failed old-object cleanup leaves the replacement live", async t => {
  const bot = "replace", { assets, objects } = await fixture(bot);
  await assets.save(bot, OWNER, "card", png);
  const [oldKey] = objects.objects.keys();
  t.mock.method(objects, "delete", async () => { throw new Error("offline"); });
  const errors = t.mock.method(console, "error", () => {});
  assert.equal((await assets.save(bot, OWNER, "card", jpeg)).replaced, true);
  assert.deepEqual((await assets.read(bot, "card"))?.bytes, new Uint8Array(storedJpeg));
  assert.deepEqual(errors.mock.calls.map(call => JSON.parse(String(call.arguments[0]))),
    [{ type: "image_asset_old_object_delete_failed", bot, key: oldKey, error: "offline" }]);
});

test("reads return null for a missing or AccessDenied object and surface other errors", async t => {
  const bot = "reads", { assets, objects } = await fixture(bot);
  await assets.save(bot, OWNER, "card", png);
  const [key] = objects.objects.keys();
  await objects.delete(key);
  assert.equal(await assets.read(bot, "card"), null);
  const get = t.mock.method(objects, "get", async () => { throw Object.assign(new Error("hidden"), { name: "AccessDenied" }); });
  assert.equal(await assets.read(bot, "card"), null);
  get.mock.mockImplementation(async () => { throw new Error("offline"); });
  await assert.rejects(assets.read(bot, "card"), /offline/);
});

function botsWith(imageAssets?: BotImageAssets) {
  return new Bots({ db, imageAssets, admin: { directory: new PgBotDirectory(db) }, dispatcher: { destroy: async () => {} } } as unknown as BotsDeps);
}

test("saving without a redraw refuses before reading the picture or charging an attempt", async () => {
  const bot = "no-redraw", { objects } = await fixture(bot);
  const assets = new BotImageAssets({ db, objects });
  await assert.rejects(assets.save(bot, OWNER, "card", new Uint8Array()), {
    status: 503, code: "image_assets_off", message: "Saving card pictures isn't available right now.",
  });
  assert.equal((await db.query("select 1 from page_picture_attempts where uploader = $1", [OWNER])).rowCount, 0);
  assert.deepEqual(await assets.names(bot), []);
  assert.equal(objects.objects.size, 0);
});

test("removeAll and bot deletion can retry and delete the bot's objects without a redraw", async t => {
  const bot = "cleanup", { assets: writer, objects } = await fixture(bot);
  const other = "delete-me";
  await makeBot(other);
  await writer.save(bot, OWNER, "card", png);
  await writer.save(bot, OWNER, "logo", jpeg);
  await writer.save(other, OWNER, "card", jpeg);
  const assets = new BotImageAssets({ db, objects });
  assert.equal(await assets.removeAll(bot), 2);
  assert.equal(await assets.removeAll(bot), 0);
  assert.deepEqual(await assets.names(bot), []);
  assert.equal(objects.objects.size, 1);
  const bots = botsWith(assets);
  const del = t.mock.method(objects, "delete", async () => { throw new Error("storage offline"); });
  await assert.rejects(bots.remove(OWNER, other, "page"), /storage offline/);
  assert.deepEqual(await assets.names(other), ["card"]);
  assert.equal((await db.query("select 1 from app_bots where bot = $1", [other])).rowCount, 1);
  del.mock.restore();
  await bots.remove(OWNER, other, "page");
  assert.equal((await db.query("select 1 from app_bots where bot = $1", [other])).rowCount, 0);
  assert.deepEqual(await assets.names(other), []);
  assert.equal(objects.objects.size, 0);

  await seed(bot, 1, 100);
  await botsWith().remove(OWNER, bot, "page");
  assert.deepEqual(await assets.names(bot), []);
});

test("a save cannot leave an object behind once bot deletion has begun", async () => {
  const bot = "deleting", { assets, objects } = await fixture(bot);
  await db.query("update app_bots set deleting_at = now() where bot = $1", [bot]);
  await assert.rejects(assets.save(bot, OWNER, "card", png), { status: 404, message: "No such bot" });
  assert.deepEqual(await assets.names(bot), []);
  assert.equal(objects.objects.size, 0);
});

test("owners and editors manage images from their own workspaces, and managers can list their bot's images", async () => {
  const bot = "builder-cards", { assets, objects } = await fixture(bot);
  const second = "builder-second";
  await makeBot(second);
  await db.query("insert into bot_shares (bot) values ($1)", [bot]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot, EDITOR]);
  await db.query(`insert into builder_agents (owner, agent, setup, runtime, v2_agent)
    select person, 'agent-' || person, '', 'v2', 'agent-' || person from unnest($1::text[]) person`, [[OWNER, EDITOR, OTHER]]);
  const reads: string[] = [];
  const config: BuilderConfig = {
    db, bots: botsWith(assets), auth: {} as never, credits: {} as never, publicUrl: "https://bots.example", templates: false,
    v2Tenant: { tenantId: "test", apiKey: "test", url: "https://camelrun.example/v2" },
    camelRun: { url: "https://camelrun.example", apiKey: "test", fetch: async input => {
      const url = new URL(String(input));
      const agent = /^\/v2\/agents\/agent-(owner|editor)$/.exec(url.pathname);
      if (agent) return Response.json({ repoId: agent[1], branch: "main" });
      const repo = /^\/v2\/repos\/(owner|editor)\/files$/.exec(url.pathname)?.[1];
      assert.ok(repo, url.pathname);
      reads.push(repo);
      assert.equal(url.searchParams.get("limit"), String(IMAGE_ASSET_LIMITS.uploadBytes + 1));
      if (url.searchParams.get("path") === "huge.png") return Response.json({ size: IMAGE_ASSET_LIMITS.uploadBytes + 1 });
      assert.equal(url.searchParams.get("path"), "uploads/card");
      const file = repo === OWNER ? png : jpeg;
      return Response.json({ size: file.length, base64: file.toString("base64"), commit: "first" });
    } },
  };
  const tools = new Builder({ ...config, imageAssets: assets }).toolset();
  const context = (person: string): ToolContext => {
    const unexpected = async (): Promise<never> => { throw new Error("Unexpected user input"); };
    return { identity: { tenant: "test", subject: person, user: person, agent: "agent-" + person, context: { builder: "user" } },
      signal: new AbortController().signal, idempotencyKey: "key", callId: "call", progress: () => {},
      confirm: unexpected, ask: unexpected, requireUrl: unexpected };
  };
  const owner = context(OWNER), editor = context(EDITOR), outsider = context(OTHER);
  const input = { bot, name: "card", path: "/workspace/uploads/card" };
  const found = { id: bot, name: bot + "-bot" };
  const saved = (bytes: Buffer, width: number, height: number) => ({ name: "card", width, height, sizeBytes: bytes.length, reference: "asset:card" });
  const save = async (who: ToolContext, args = input) =>
    await tools.save_image_asset.execute(args, who) as { next: string; note?: string };
  const list = async (who: ToolContext, target = bot) => tools.list_image_assets.execute({ bot: target }, who);
  const remove = async (who: ToolContext) => tools.remove_image_asset.execute({ bot, name: "card" }, who);

  for (const path of ["card", "/bot/card", "/workspace/../bot/card"]) {
    await assert.rejects(save(owner, { ...input, path }), { message: "Pass a file under /workspace: the person's attachment or a drawing." });
  }
  await assert.rejects(save(outsider), /No bot .* among this person's bots/);
  const withoutRedraw = new Builder({ ...config, imageAssets: new BotImageAssets({ db, objects }) }).toolset();
  await assert.rejects(async () => withoutRedraw.save_image_asset.execute(input, owner), { status: 503, code: "image_assets_off" });
  assert.deepEqual(await assets.names(bot), []);
  assert.deepEqual(reads, []);
  await assert.rejects(save(owner, { ...input, path: "/workspace/huge.png" }), { message: "That picture is over 5 MB. Use a smaller one, or draw_picture a new one." });
  await assert.rejects(save(owner, { ...input, name: "BAD" }), { code: "image_asset_name", message: "A saved image's name is lowercase letters, digits, - and _ (up to 40 characters, starting with a letter or digit), like card or badge-gold." });

  const { next, note, ...ownerSave } = await save(owner);
  assert.match(next, /asset:card/);
  assert.equal(note, "Stored at 1 by 2 to stay under 3 MB. Cards still draw it at 2 by 3.");
  assert.deepEqual(ownerSave, { bot: found, ...saved(storedPng, 2, 3) });
  assert.deepEqual(await list(editor), { bot: found, assets: [saved(storedPng, 2, 3)], used: 1, max: 50 });
  const { next: editorNext, ...editorSave } = await save(editor);
  assert.match(editorNext, /asset:card/);
  assert.deepEqual(editorSave, { bot: found, ...saved(storedJpeg, 3, 2), replaced: true });
  assert.deepEqual(reads, [OWNER, OWNER, OWNER, EDITOR]);
  const expected = { bot: found, assets: [saved(storedJpeg, 3, 2)], used: 1, max: 50 };
  assert.deepEqual(await list(owner), expected);
  await assert.rejects(list(outsider), /No bot .* among this person's bots/);
  await assert.rejects(remove(outsider), /No bot .* among this person's bots/);
  assert.deepEqual(await assets.read(bot, "card"), { bytes: new Uint8Array(storedJpeg), contentType: "image/jpeg", width: 3, height: 2 });

  await db.query("insert into bot_managers (bot, agent, v2_agent) values ($1, 'manager', 'manager')", [bot]);
  await db.query(`insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state)
    values ('brief',$1,'manager',$2,'agent-owner','run','notice','test','test','sent')`, [bot, OWNER]);
  const manager: ToolContext = { ...owner, identity: { ...owner.identity!, agent: "manager", requestId: "run", context: { builder: "manager", bot } } };
  assert.deepEqual(await list(manager), expected);
  await assert.rejects(list(manager, second), /your own bot only/);
  await assert.rejects(save(manager), /not a camel-builder chat/);
  await assert.rejects(remove(manager), /not a camel-builder chat/);
  assert.deepEqual(WORKER_TOOLS.filter(name => name.includes("image_asset")), ["list_image_assets"]);
  assert.deepEqual(HEAL_TOOLS.filter(name => name.includes("image_asset")), []);

  assert.deepEqual(await remove(editor), { bot: found, removed: "card" });
  await save(editor);
  assert.deepEqual(await remove(owner), { bot: found, removed: "card" });
  assert.equal(objects.objects.size, 0);
  const off = new Builder(config).toolset();
  for (const call of [
    () => off.save_image_asset.execute(input, owner), () => off.list_image_assets.execute({ bot }, owner),
    () => off.remove_image_asset.execute({ bot, name: "card" }, owner),
  ]) await assert.rejects(async () => call(), { message: "Saved images aren't available here." });
});

test("access is checked again after the scan, and a read follows a replacement that swapped the object", async t => {
  const bot = "rechecked", { assets, objects, scanner } = await fixture(bot);
  const order: string[] = [];
  const moderate = scanner.moderateImage;
  t.mock.method(scanner, "moderateImage", async (...args: Parameters<typeof moderate>) => {
    order.push("scan");
    return moderate(...args);
  });
  const removed = new Error("The person no longer works on it");
  await assert.rejects(assets.save(bot, EDITOR, "card", png, async () => { order.push("authorize"); throw removed; }), removed);
  assert.deepEqual(order, ["scan", "authorize"]);
  assert.deepEqual(await assets.names(bot), []);
  assert.equal(objects.objects.size, 0);

  await assets.save(bot, OWNER, "card", png);
  const first = [...objects.objects.keys()][0]!;
  // The render read the row before the replacement committed; the old object is gone when it reads storage.
  const get = objects.get.bind(objects);
  let swapped = false;
  t.mock.method(objects, "get", async (key: string) => {
    if (key === first && !swapped) {
      swapped = true;
      await assets.save(bot, OWNER, "card", jpeg);
    }
    return get(key);
  });
  const read = await assets.read(bot, "card");
  assert.equal(read?.contentType, "image/jpeg");
  assert.deepEqual(Buffer.from(read!.bytes), storedJpeg);
});

test("the draw size keeps the upload's dimensions in the stored picture's orientation", async () => {
  const bot = "turned", { objects } = await fixture(bot);
  // A 2 by 3 upload stored turned and smaller, 2 by 1: the canvas to keep measuring in is 3 by 2.
  const turned = await sharp({ create: { width: 2, height: 1, channels: 4, background: "#abcd" } }).png().toBuffer();
  const scanner = { moderateImage: async () => pictureModeration() };
  const assets = new BotImageAssets({ db, objects, camelRun: scanner,
    redraw: async () => ({ bytes: turned, width: 2, height: 1, format: "png" }) });
  const saved = await assets.save(bot, OWNER, "card", png);
  assert.deepEqual([saved.width, saved.height, saved.drawWidth, saved.drawHeight], [2, 1, 3, 2]);
  const [listed] = (await assets.list(bot)).assets;
  assert.deepEqual([listed.drawWidth, listed.drawHeight], [3, 2]);
});

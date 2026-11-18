import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PagePictures, newPictureId, pictureKey, type PictureScope } from "../src/api/page-pictures.ts";
import { PageRoutes } from "../src/api/page-routes.ts";
import { pagePictureIds, pagePicturePaths } from "../src/api/page-picture-paths.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { PreviewFiles } from "../src/app/preview-files.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, SendLimiter } from "../src/discord/host.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { attachPictures } from "../src/discord/pictures.ts";
import { FILE_LIMITS } from "../src/discord/files.ts";
import { toDiscordMessage } from "../src/discord/validate.ts";
import { opsHandler } from "../src/ops/api.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { MemoryObjectStore } from "../src/storage/object-store.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";
import type { MessageEvent } from "../src/types.ts";
import { FakeRest } from "./discord/fakes.ts";
import { pictureModeration } from "./fixtures/picture-moderation.ts";
import { testDatabase } from "./storage-helpers.ts";

const G = "100000000000000001", H = "100000000000000002", C = "200000000000000001", D = "200000000000000002";
const U = "300000000000000001", APP = "500000000000000001";
const scope: PictureScope = { bot: "pictures", guild: G, preview: false };
const session = { id: "picture-session", user: { id: U, name: "Owner", avatarUrl: null } };
const event = (): MessageEvent => ({ kind: "message", bot: scope.bot, guild: G, channel: C,
  user: { id: U, name: "Owner" }, at: Date.now(), message: { id: "600000000000000001", content: "hi", mentionsBot: false } });
const tree = (...c: PageNode[]): PageTree => ({ v: 1, id: "index", title: { lit: "Pictures" }, access: "member", refresh: "off",
  sourceHash: "pictures", configKeys: [], methods: ["save"], data: [{ name: "read", args: {} }], root: { t: "Page", c } });

async function fixture() {
  const { pool } = await testDatabase(), db = pool(), objects = new MemoryObjectStore(), signed: string[] = [];
  await db.query("insert into users (id, name) values ($1, 'Owner')", [U]);
  await db.query("insert into discord_bots (bot, name) values ('pictures', 'Pictures'), ('other', 'Other')");
  await db.query("insert into app_bots (bot, owner) values ('pictures',$1), ('other',$1)", [U]);
  const pictures = new PagePictures({ db, objects, host: "pictures.example", sign: async key => {
    signed.push(key); return `https://pictures.example/${key}?signed=yes`;
  }, redraw: async () => { throw new Error("not uploading"); } });
  const bytes = new Uint8Array([1, 2, 3]);
  const seed = async (where = scope) => {
    const id = newPictureId(), moderation = pictureModeration();
    await db.query(`insert into page_pictures (id, bot_id, guild_id, preview, uploader, bytes, width, height, format, sha256,
      moderation_id, moderation_model, moderation_sexual, moderation_result)
      values ($1,$2,$3,$4,$5,3,1,1,'png',$6,$7,$8,$9,$10)`,
    [id, where.bot, where.guild, where.preview, U, "a".repeat(64), moderation.id, moderation.model, moderation.category_scores.sexual, moderation]);
    await objects.put(pictureKey({ id, bot_id: where.bot, guild_id: where.guild, preview: where.preview, format: "png" }), bytes);
    return id;
  };
  return { db, objects, pictures, signed, seed, bytes };
}

function serving(pictures?: PagePictures) {
  const state = { pages: [] as PageTree[], result: null as unknown, events: [] as any[] };
  const bots = { setPageAuthorizer() {}, worked: async () => {},
    pageBuild: async (_user: string, _bot: string, preview: boolean) => ({ version: 1, ...(preview ? { generation: 1, savedHash: "saved" } : {}),
      manifest: { ui: { methods: { save: { access: "member" } }, data: { read: { access: "member" } } } },
      pages: state.pages, config: {}, guild: { id: G, name: "Test server" } }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: any) => {
      state.events.push(event); return { ok: true, result: event.op === "method" ? event.args : state.result };
    },
  };
  const access = { memberGuilds: async () => [{ id: G }], pageRights: async () => ({ rights: "owner", guild: { id: G, name: "Server" }, version: 1 }) };
  const routes = new PageRoutes(bots as any, access as any, pictures);
  let n = 0;
  const call = (args: Record<string, unknown>, preview = false) => routes.call(session, scope.bot,
    { guild: preview ? H : G, preview, version: 1, id: `picture-call-${++n}`, method: "save", args });
  const read = (preview = false) => routes.data(session, scope.bot,
    { guild: preview ? H : G, preview, version: 1, fetches: [{ name: "read", args: {} }] });
  return { state, routes, call, read };
}

test("picture calls check bot, server, removal and preview rows before dispatch, including row fields", async () => {
  const w = await fixture(), live = await w.seed(), preview = await w.seed({ ...scope, preview: true });
  const invalid = [await w.seed({ ...scope, bot: "other" }), await w.seed({ ...scope, guild: H }), newPictureId(), "not a picture"];
  const gone = await w.seed(); await w.pictures.removeById(gone, "operator"); invalid.push(gone);
  const s = serving(w.pictures), field: PageNode = { t: "Field", p: { name: { lit: "image" }, type: { lit: "picture" } } };
  s.state.pages = [tree({ t: "Form", p: { action: { lit: "save" } }, c: [field,
    { t: "FieldList", p: { name: { lit: "rows" } }, c: [field] }] })];
  for (const id of [...invalid, preview]) await assert.rejects(s.call({ image: id, rows: [] }),
    (error: any) => error.code === "field_invalid" && error.message === "Pick a picture again." && error.field === "image");
  await assert.rejects(s.call({ rows: [{ image: invalid[0] }] }), (error: any) => error.field === "rows.0.image");
  assert.equal(s.state.events.length, 0);
  await s.call({ image: live, rows: [{ image: live }] });
  for (const value of ["", null, undefined]) await s.call({ image: value, rows: [] });
  await assert.rejects(s.call({ image: live, rows: [] }, true), (error: any) => error.code === "field_invalid");
  for (const where of [{ ...scope, guild: H, preview: true }, { ...scope, bot: "other", preview: true }]) {
    await assert.rejects(s.call({ image: await w.seed(where), rows: [] }, true), (error: any) => error.code === "field_invalid");
  }
  await s.call({ image: preview, rows: [] }, true);
  assert.equal(s.state.events.at(-1).guild, G, "the authorized test server wins over the browser's guild");
  const off = serving(); off.state.pages = s.state.pages;
  await assert.rejects(off.call({ image: live, rows: [] }), (error: any) => error.code === "field_invalid");
});

test("answers sign only image positions in the authorized bot/server; preview and disabled tree metadata", async () => {
  const w = await fixture(), image = await w.seed(), message = await w.seed(), textOnly = await w.seed();
  const otherBot = await w.seed({ ...scope, bot: "other" }), otherServer = await w.seed({ ...scope, guild: H });
  const preview = await w.seed({ ...scope, preview: true }), removed = await w.seed();
  await w.pictures.removeById(removed, "operator");
  const s = serving(w.pictures);
  s.state.pages = [tree({ t: "Image", p: { src: { data: 0, path: ["image"] } } },
    { t: "Message", p: { of: { data: 0, path: ["message"] } } },
    { t: "Message", p: { of: { data: 0, path: ["layout"] } } },
    { t: "List", p: { of: { data: 0, path: ["rows"] } }, row: { t: "Image", p: { src: { row: ["image"] } } } })];
  s.state.result = { image, message: { content: textOnly, embeds: [{ image: { url: message }, thumbnail: { url: otherBot },
    author: { name: "Name", icon_url: message }, footer: { text: "Footer", iconUrl: message } }] }, layout: { layout: [{ type: "gallery", items: [{ url: otherServer }, { url: removed }, { url: preview }] }] }, rows: [{ image }], hidden: textOnly };
  const [answer] = await s.read(); assert.ok(answer.ok);
  assert.deepEqual(Object.keys(answer.pictures!).sort(), [image, message].sort());
  assert.equal(w.signed.length, 2);
  assert.equal(answer.value.image, image, "the separate map preserves stored ids");
  await w.pictures.removeById(message, "operator");
  const [afterRemoval] = await s.read(); assert.ok(afterRemoval.ok);
  assert.deepEqual(Object.keys(afterRemoval.pictures!), [image], "a prior answer never caches a removed picture");
  w.signed.length = 0;
  const [testAnswer] = await s.read(true); assert.ok(testAnswer.ok);
  assert.deepEqual(Object.keys(testAnswer.pictures!), [preview]);
  assert.equal(w.signed.length, 1);
  const shown = await s.routes.tree(session, scope.bot, "index", { guild: G, preview: false }, 4);
  assert.equal(shown.pictureHost, "pictures.example"); assert.equal(shown.pictures, true);
  const off = serving(); off.state.pages = s.state.pages;
  const disabled = await off.routes.tree(session, scope.bot, "index", { guild: G, preview: false }, 4);
  assert.equal(disabled.pictures, false); assert.equal(disabled.pictureHost, undefined);
});

test("image paths follow nested rows and Windows without treating text or arbitrary strings as images", () => {
  const id = newPictureId(), hidden = newPictureId();
  const page = tree({ t: "List", p: { of: { data: 0, path: ["rows"] }, opens: { lit: "detail" } } },
    { t: "Window", p: { id: { lit: "detail" } }, row: { t: "List", p: { of: { row: ["children"] } },
      row: { t: "Message", p: { of: { row: ["post"] } } } } });
  assert.deepEqual([...pagePictureIds({ rows: [{ children: [{ post: { content: hidden, embeds: [{ footer: { text: hidden, iconUrl: id } }] } }] }] }, pagePicturePaths([page]))], [id]);
});

test("attachment resolution handles author and footer icons before message validation", async () => {
  const w = await fixture(), id = await w.seed(), foreign = await w.seed({ ...scope, guild: H }), gone = newPictureId();
  const warnings: string[] = [], reads: string[] = [];
  const pictures = { read: async (where: PictureScope, wanted: unknown) => {
    reads.push(String(wanted)); return w.pictures.read(where, wanted);
  } };
  const message = { embeds: [
    { author: { name: "Author", icon_url: id }, footer: { text: "Footer", iconUrl: id } },
    { author: { name: "Author", iconUrl: id }, footer: { text: "Footer", icon_url: id } },
    { author: { name: "Other", iconUrl: foreign }, footer: { text: "Gone", icon_url: gone } },
  ] };
  const built = await attachPictures(message, pictures, scope, line => warnings.push(line)) as typeof message & { files: unknown[] };
  const url = `attachment://${id}.png`;
  assert.deepEqual(built.embeds, [
    { author: { name: "Author", icon_url: url }, footer: { text: "Footer", iconUrl: url } },
    { author: { name: "Author", iconUrl: url }, footer: { text: "Footer", icon_url: url } },
    { author: { name: "Other" }, footer: { text: "Gone" } },
  ]);
  assert.equal(built.files.length, 1);
  assert.deepEqual(reads, [id, foreign, gone]);
  assert.deepEqual(warnings, ["A picture was removed."]);
  assert.equal(message.embeds[0].author.icon_url, id);
});

test("send, edit, reply and dm attach only this event's pictures and read storage again for every post", async () => {
  const w = await fixture(), id = await w.seed(), otherBot = await w.seed({ ...scope, bot: "other" }), otherServer = await w.seed({ ...scope, guild: H });
  const preview = await w.seed({ ...scope, preview: true });
  const reads: string[] = [], get = w.objects.get.bind(w.objects);
  w.objects.get = async key => { reads.push(key); return get(key); };
  const fake = await new FakeRest().start();
  try {
    fake.handler = req => req.path === "/users/@me/channels" ? { body: { id: D } }
      : req.path.startsWith(`/guilds/${G}/members/`) ? { body: { user: { id: U, username: "Owner" }, roles: [] } }
      : req.method === "GET" && req.path.startsWith("/channels/") ? { body: { id: C, guild_id: G, type: 0 } } : undefined;
    const directory = new MemoryBotDirectory(); await directory.upsertBot({ id: scope.bot, name: "pictures" });
    await directory.bind(scope.bot, G, [C]); await directory.recordChoice(scope.bot, U, Date.now());
    const logs: string[] = [], e = event();
    const host = new DiscordBotHost({ pictures: w.pictures, rest: new DiscordRest({ token: "test", baseUrl: fake.url }),
      ownApp: true, applicationId: APP, directory, limiter: new SendLimiter(), event: e, capabilities: { messages: true }, log: line => logs.push(line) });
    const message = { content: "Hello", embeds: [{ image: { url: id }, thumbnail: { url: otherBot },
      author: { name: "Author", icon_url: id }, footer: { text: "Footer", iconUrl: id } },
      { image: { url: otherServer } }, { image: { url: preview } }, { image: { url: newPictureId() } }] };
    const sent = await host.send(C, message);
    await host.edit(C, sent.id, message); await host.reply(e, message); await host.dm(U, message);
    const posts = fake.requests.filter(req => req.path.includes("/messages") && req.method !== "GET");
    assert.equal(posts.length, 4);
    assert.deepEqual(reads, Array(4).fill(`p/${scope.bot}/${G}/${id}.png`), "every send reads storage; foreign ids never do");
    for (const post of posts) {
      assert.deepEqual(post.files?.map(file => file.name), [`${id}.png`]);
      assert.deepEqual(post.files?.[0].data, Buffer.from(w.bytes));
      assert.equal(post.body.embeds[0].image.url, `attachment://${id}.png`);
      assert.equal(post.body.embeds[0].author.icon_url, `attachment://${id}.png`);
      assert.equal(post.body.embeds[0].footer.icon_url, `attachment://${id}.png`);
      assert.equal(post.body.embeds[0].thumbnail, undefined);
      assert.equal(post.body.embeds.length, 1);
    }
    assert.equal(message.embeds[0].image.url, id, "the caller's object is unchanged");
    await w.pictures.removeById(id, "operator");
    await host.send(C, { content: "Still goes", embeds: [{ image: { url: id } }] });
    const last = fake.requests.at(-1)!;
    assert.equal(last.body.content, "Still goes"); assert.equal(last.files, undefined);
    assert.ok(logs.includes("A picture was removed."));
  } finally { await fake.stop(); }
});

test("layout media, empty values and combined attachment limits use the same posting hook", async () => {
  const w = await fixture(), id = await w.seed(), gone = newPictureId(), logs: string[] = [];
  const message = { layout: [{ type: "container", components: [
    { type: "section", text: "Keep this text", accessory: { type: "thumbnail", url: gone } },
    { type: "gallery", items: [{ url: gone }, { url: id }] }, { type: "gallery", items: [{ url: "" }] },
  ] }] } as any;
  const built = await attachPictures(message, w.pictures, scope, line => logs.push(line));
  const payload = toDiscordMessage(built, { bot: scope.bot, allowEphemeral: false });
  assert.equal(payload.files?.length, 1); assert.deepEqual(logs, ["A picture was removed."]);
  assert.match(JSON.stringify(payload.components), /Keep this text/);
  assert.doesNotMatch(JSON.stringify(payload.components), new RegExp(gone));
  const empty = await attachPictures({ content: "No image", embeds: [{ image: { url: "" } }] }, w.pictures, scope, () => assert.fail("empty is not removed"));
  assert.equal(toDiscordMessage(empty, { bot: scope.bot, allowEphemeral: false }).files, undefined);
  const files = Array.from({ length: 10 }, (_, i) => ({ name: `file${i}.txt`, data: new Uint8Array([1]) }));
  await assert.rejects(attachPictures({ files, embeds: [{ image: { url: id } }] }, w.pictures, scope, () => {}), /limit is 10/);
  await assert.rejects(attachPictures({ files: [
    { name: "one.txt", data: new Uint8Array(FILE_LIMITS.bytes) },
    { name: "two.txt", data: new Uint8Array(FILE_LIMITS.totalBytes - FILE_LIMITS.bytes) },
  ], embeds: [{ image: { url: id } }] }, w.pictures, scope, () => {}), /in all/);
  const hits = takeLimitHits().map(hit => hit.limit);
  assert.ok(hits.includes("picture_attachment_count"));
  assert.ok(hits.includes("picture_attachment_bytes"));
});

test("preview pictures attach to recorded messages and reuse signed test-channel file links", async () => {
  const w = await fixture(), id = await w.seed({ ...scope, preview: true }), live = await w.seed();
  const logs: string[] = [], e = event(), host = new RecordingDiscordHost(e, { manifest: { messages: true }, pictures: w.pictures, warn: line => logs.push(line) });
  const sent = await host.send(C, { content: "Test", embeds: [{ image: { url: id }, thumbnail: { url: live } }] });
  await host.edit(C, sent.id, { embeds: [{ image: { url: id } }] });
  await host.reply(e, { embeds: [{ image: { url: id } }] });
  await host.dm(U, { embeds: [{ image: { url: id } }] });
  const previewFiles = new PreviewFiles({ db: w.db, objects: w.objects, publicUrl: "https://bots.example", secret: "test-secret" });
  await host.keep(async file => (await previewFiles.put(scope.bot, 1, file)).url);
  const actions = host.actions.filter(action => "message" in action);
  assert.equal(actions.length, 4);
  for (const action of actions) {
    assert.ok("message" in action);
    assert.equal(action.message.embeds?.[0].image?.url, `attachment://${id}.png`);
    assert.equal(action.message.files?.[0].name, `${id}.png`);
    const url = new URL(action.message.files![0].url!);
    assert.ok(url.searchParams.has("hm")); assert.ok(url.searchParams.has("ex"));
    assert.equal((await previewFiles.serve(url.pathname.split("/").at(-1)!, url.searchParams, async () => null)).status, 200);
  }
  assert.deepEqual(logs, ["A picture was removed."]);
});

test("operator pictures lists rows only; remove deletes storage and audits the row; no block commands", async () => {
  const w = await fixture(), id = await w.seed(), handler = opsHandler({ db: w.db, pictures: w.pictures, token: "operator-test" });
  const request = (path: string, body?: unknown, token = "operator-test") => handler(new Request(`https://bots.example/ops/${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  assert.equal((await request("pictures?target=pictures", undefined, "reader"))!.status, 401);
  assert.equal((await request("picture/remove", { id }, "reader"))!.status, 401);
  for (const target of [scope.bot, G, U, "Owner"]) {
    const result = await (await request(`pictures?target=${target}`))!.json();
    assert.equal(result.pictures[0].id, id); assert.equal(result.pictures[0].url, undefined);
  }
  assert.deepEqual(w.signed, []);
  assert.equal((await request("picture/remove", { id, author: "Illiana", reason: "Requested removal" }))!.status, 200);
  const row = (await w.db.query("select * from page_pictures where id = $1", [id])).rows[0];
  assert.ok(row.removed_at); assert.equal(row.removed_by, "Illiana"); assert.equal(row.removed_reason, "Requested removal");
  assert.equal(await w.objects.get(pictureKey(row)), undefined);
  assert.equal((await request("picture/block", { id }))!.status, 404);
  assert.equal((await request("picture/unblock", { id }))!.status, 404);
});

test("ops CLI pictures and picture remove use the operator routes and preserve the removal reason", async () => {
  const w = await fixture(), id = await w.seed(), fake = await new FakeRest().start();
  const testHome = await mkdtemp(join(tmpdir(), "picture-ops-cli-"));
  try {
    const handler = opsHandler({ db: w.db, pictures: w.pictures, token: "test-operator" });
    fake.handler = async req => {
      const response = await handler(new Request(`https://bots.example${req.path}`, { method: req.method,
        headers: { authorization: String(req.headers.authorization), "content-type": "application/json" },
        ...(req.method === "GET" ? {} : { body: JSON.stringify(req.body) }),
      }));
      return { status: response?.status ?? 404, body: response ? await response.json() : {} };
    };
    await mkdir(join(testHome, ".config", "camel-bots"), { recursive: true });
    await writeFile(join(testHome, ".config", "camel-bots", "ops-token"), "test-operator", { mode: 0o600 });
    // Redirect only this child's homedir function; never touch a developer's credential file or HOME.
    const preload = join(testHome, "home.cjs");
    await writeFile(preload, 'require("node:os").homedir = () => process.env.PICTURE_OPS_TEST_HOME; require("node:module").syncBuiltinESMExports();');
    const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath,
      ["--require", preload, "--experimental-strip-types", "--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../scripts/ops.ts", import.meta.url)), ...args],
      { env: { ...process.env, PICTURE_OPS_TEST_HOME: testHome, OPS_URL: fake.url } })).stdout;
    assert.equal(JSON.parse(await cli("pictures", G, "--json")).pictures[0].id, id);
    assert.match(await cli("pictures", "pictures"), new RegExp(id));
    assert.deepEqual(JSON.parse(await cli("picture", "remove", id, "Please", "remove", "--as", "Illiana", "--json")), { id, removed: true });
    const row = (await w.db.query("select removed_by, removed_reason from page_pictures where id = $1", [id])).rows[0];
    assert.deepEqual(row, { removed_by: "Illiana", removed_reason: "Please remove" });
    await assert.rejects(cli("picture", "block", id), /usage:/);
  } finally { await fake.stop(); await rm(testHome, { recursive: true, force: true }); }
});

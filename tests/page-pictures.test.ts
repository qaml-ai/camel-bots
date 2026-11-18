import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import sharp from "sharp";
import { createApi } from "../src/api/api.ts";
import { Bots, PREVIEW_GUILD } from "../src/api/bots.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { checkPictureId, findPicture, newPictureId, PagePictures, pictureKey, PICTURE_RETENTION_MS, type PictureRow, type PictureScope } from "../src/api/page-pictures.ts";
import { PICTURE_LIMITS, PICTURE_WORDS, PictureError } from "../src/runtime/picture.ts";
import { MemoryObjectStore } from "../src/storage/object-store.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { pictureModeration } from "./fixtures/picture-moderation.ts";
import { testDatabase } from "./storage-helpers.ts";

const G = "100000000000000001", H = "100000000000000002";
const U = "300000000000000001", E = "300000000000000002", M = "300000000000000003", MEMBER = "300000000000000004";
const scope: PictureScope = { bot: "pictures", guild: G, preview: false };

async function fixture(configured = true, now?: Date) {
  const { pool } = await testDatabase({ now }), db = pool();
  await db.query("insert into users (id, name) select u, u from unnest($1::text[]) u", [[U, E, M, MEMBER]]);
  await db.query("insert into discord_bots (bot, name) values ('pictures', 'Welcome Bot'), ('other', 'Other Bot')");
  await db.query("insert into app_bots (bot, owner) values ('pictures',$1), ('other',$1)", [U]);
  await db.query("insert into discord_bindings (bot, guild) values ('pictures',$1), ('pictures',$2), ('other',$1)", [G, H]);
  await db.query("insert into bot_shares (bot) values ('pictures')");
  await db.query("insert into bot_collaborators (bot, person) values ('pictures',$1)", [E]);
  const bytes = await sharp({ create: { width: 2, height: 3, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toBuffer();
  const objects = new MemoryObjectStore();
  const state = { user: U as string | null, manages: true, inServer: true, moderate: (async () => Response.json(pictureModeration())) as typeof fetch,
    previewGuild: PREVIEW_GUILD, redrawError: undefined as PictureError | undefined, signed: [] as string[] };
  const auth = { session: async () => state.user ? { id: `session-${state.user}`, user: { id: state.user, name: state.user, avatarUrl: null } } : null,
    accessToken: async () => "test", discord: async () => state.inServer ? [{ id: G, name: "Server", permissions: state.user === M && state.manages ? "32" : "0" }] : [] };
  const bots = new Bots({ db, dispatcher: {}, rest: {}, copies: { read: async () => state.previewGuild === PREVIEW_GUILD
    ? null : { copy: { guild: state.previewGuild, server: { name: "Copied server" } } } } } as any);
  const access = new GuildAccess({ db, auth: auth as any, targets: bots });
  const pictures = new PagePictures({ db, objects, host: "pictures.s3.us-west-2.amazonaws.com", scanTimeoutMs: 5,
    sign: async (key, type, seconds) => { state.signed.push(key); assert.equal(seconds, 600); assert.equal(type, "image/jpeg"); return `https://pictures.s3.us-west-2.amazonaws.com/${key}?expires=600`; },
    redraw: async () => { if (state.redrawError) throw state.redrawError; return { bytes, width: 2, height: 3, format: "jpg" }; }, camelRun: configured ? new CamelRun({ url: "https://camelrun.example", apiKey: "test", fetch: (url, init) => state.moderate(url, init) }) : undefined });
  const api = (options: { pagesEnabled?: boolean; off?: boolean } = {}) => createApi({ publicUrl: "https://example.test", auth, bots,
    guildAccess: access, pagePictures: options.off ? undefined : pictures, pagesEnabled: options.pagesEnabled } as any);
  const request = async (method: string, suffix = "", options: { guild?: string; bot?: string; body?: Uint8Array; type?: string; pagesEnabled?: boolean; off?: boolean } = {}) => {
    const response = (await api(options)(new Request(`https://example.test/api/servers/${options.guild ?? G}/bots/${options.bot ?? "pictures"}/pictures${suffix}`,
      { method, headers: { "x-requested-with": "fetch", "content-type": options.type ?? "image/jpeg" },
        ...(method === "POST" ? { body: Buffer.from(options.body ?? bytes) } : {}) })))!;
    return { status: response.status, body: await response.json() as any };
  };
  const seed = async (n: number, options: { scope?: PictureScope; user?: string; ago?: string; removed?: boolean; bytes?: number } = {}) => {
    const where = options.scope ?? scope, ids = Array.from({ length: n }, newPictureId);
    await db.query(`insert into page_pictures (id, bot_id, guild_id, preview, uploader, bytes, width, height, format, sha256, created_at, removed_at,
      moderation_id, moderation_model, moderation_sexual, moderation_result)
      select id, $2, $3, $4, $5, $6, 2, 3, 'jpg', $7, now() - $8::interval, case when $9 then now() else null end, $10, $11, $12, $13::jsonb from unnest($1::text[]) id`,
      [ids, where.bot, where.guild, where.preview, options.user ?? U, options.bytes ?? bytes.length,
        createHash("sha256").update(bytes).digest("hex"), options.ago ?? "2 days", options.removed ?? false,
        pictureModeration().id, pictureModeration().model, pictureModeration().category_scores.sexual, pictureModeration()]);
    for (const id of ids) await objects.put(pictureKey({ id, bot_id: where.bot, guild_id: where.guild, preview: where.preview, format: "jpg" }), bytes);
    return ids;
  };
  return { db, objects, bytes, state, access, bots, pictures, request, seed };
}

test("uploads scan the redrawn bytes and keep moderation fields and other categories on the row", async () => {
  const w = await fixture();
  const moderation = pictureModeration({ id: "mod_saved_picture", model: "image-moderation-saved", flagged: true,
    categories: { sexual: false, "sexual/minors": true, violence: true },
    category_scores: { sexual: 0.19, "sexual/minors": 1, violence: 0.99 } });
  let calls = 0;
  w.state.moderate = async (url, init) => {
    calls++;
    assert.equal(String(url), "https://camelrun.example/v1/moderations/images");
    assert.equal(new Headers(init?.headers).get("content-type"), "image/jpeg");
    assert.deepEqual(init?.body, new Uint8Array(w.bytes));
    return Response.json(moderation);
  };
  // The fixture redraws this original PNG input to its fixed JPEG before moderation or storage.
  const uploaded = await w.request("POST", "", { type: "image/png", body: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) });
  assert.equal(uploaded.status, 200);
  assert.equal(calls, 1);
  const row = await findPicture(w.db, scope, uploaded.body.id);
  assert.ok(row);
  assert.deepEqual([row.moderation_id, row.moderation_model, Number(row.moderation_sexual), row.moderation_result],
    [moderation.id, moderation.model, 0.19, moderation]);
  assert.deepEqual(await w.objects.get(pictureKey(row)), new Uint8Array(w.bytes));
});

test("without camelRun configured the route fails closed without storing anything", async () => {
  const w = await fixture(false);
  const result = await w.request("POST");
  assert.deepEqual([result.status, result.body.error], [503, {
    code: "picture_check_unavailable", message: "Couldn't check this picture. Try again in a few minutes.",
  }]);
  assert.equal(w.objects.objects.size, 0);
  assert.equal((await w.db.query("select 1 from page_pictures")).rowCount, 0);
  assert.deepEqual(w.state.signed, []);
});

test("picture routes: owner, editor and link-added server manager; never members or another server", async () => {
  const w = await fixture();
  const [existing] = await w.seed(1);
  for (const user of [U, E]) {
    w.state.user = user;
    w.state.inServer = false;
    for (const method of ["GET", "POST", "DELETE"]) {
      const result = await w.request(method, method === "DELETE" ? `/${existing}` : "");
      assert.equal(result.status, 403);
      assert.equal(result.body.error.code, "not_in_server");
    }
  }
  assert.deepEqual(w.state.signed, []);
  assert.ok(await findPicture(w.db, scope, existing));
  await w.pictures.remove(scope, existing, U);
  w.state.inServer = true;
  for (const user of [U, E, M]) {
    w.state.user = user;
    assert.equal((await w.request("GET")).status, 200);
    assert.equal((await w.request("POST")).status, 200);
  }
  await w.db.query("insert into bot_public_servers (bot, guild) values ('pictures',$1)", [G]);
  w.state.user = M;
  const uploaded = await w.request("POST");
  assert.equal(uploaded.status, 200);
  assert.match(uploaded.body.id, /^pic_[a-z2-7]{26}$/);
  const listed = await w.request("GET");
  assert.equal(listed.body.used, 4); assert.equal(listed.body.max, 50);
  assert.equal(listed.body.pictures[0].id, uploaded.body.id);
  assert.ok(listed.body.pictures.every((p: any) => p.bytes === w.bytes.length && p.at && p.url));
  for (const method of ["GET", "POST", "DELETE"]) {
    const path = method === "DELETE" ? `/${uploaded.body.id}` : "";
    assert.equal((await w.request(method, path, { guild: H })).status, 403);
    w.state.user = MEMBER;
    const denied = await w.request(method, path);
    assert.deepEqual([denied.status, denied.body.error.message], [403, "You can't open this in that server."]);
    w.state.user = M;
  }
  // The owner does not become a manager merely by owning a bot in a link-added server.
  w.state.user = U;
  assert.equal((await w.request("GET")).status, 403);
  w.state.user = M;
  assert.equal((await w.request("DELETE", `/${uploaded.body.id}`)).status, 200);
  assert.equal([...w.objects.objects.keys()].some(key => key.includes(uploaded.body.id)), false);
  const { rows: changes } = await w.db.query("select kind, person, detail from bot_changes where detail->>'id' = $1 order by id", [uploaded.body.id]);
  assert.deepEqual(changes.map(row => [row.kind, row.person, row.detail.id]), [["picture_uploaded", M, uploaded.body.id], ["picture_removed", M, uploaded.body.id]]);
});

test("preview belongs to the owner/editor's selected test server and never mixes live pictures", async () => {
  const w = await fixture();
  const live = await w.request("POST");
  for (const user of [U, E]) {
    w.state.user = user;
    const uploaded = await w.request("POST", "?preview=true", { guild: PREVIEW_GUILD });
    assert.equal(uploaded.status, 200);
    assert.match(uploaded.body.url, /\/pv\//);
    assert.deepEqual(await w.pictures.signIds(scope, [uploaded.body.id]), {});
  }
  assert.equal((await w.request("GET", "?preview=true", { guild: G })).status, 404);
  const list = await w.request("GET", "?preview=true", { guild: PREVIEW_GUILD });
  assert.equal(list.body.pictures.length, 2);
  assert.equal(list.body.pictures.some((p: any) => p.id === live.body.id), false);
  w.state.user = M;
  for (const method of ["GET", "POST", "DELETE"]) {
    assert.equal((await w.request(method, `${method === "DELETE" ? `/${list.body.pictures[0].id}` : ""}?preview=true`, { guild: PREVIEW_GUILD })).status, 404);
  }
});

test("route gating and every processing refusal leave no object or row", async () => {
  const w = await fixture();
  for (const method of ["POST", "GET", "DELETE"]) {
    const suffix = method === "DELETE" ? `/${newPictureId()}` : "";
    const off = await w.request(method, suffix, { off: true });
    assert.deepEqual(off.body.error, { code: "pictures_off", message: "Picture upload isn't on yet." });
    assert.equal(off.status, 503);
    assert.equal((await w.request(method, suffix, { pagesEnabled: false })).body.error.code, "pages_off");
    w.state.user = null; assert.equal((await w.request(method, suffix)).status, 401); w.state.user = U;
  }
  for (const options of [{ type: "image/svg+xml" }, { body: Buffer.from("not a picture") }]) {
    const result = await w.request("POST", "", options);
    assert.deepEqual([result.status, result.body.error.message], [400, PICTURE_WORDS.type]);
  }
  const large = await w.request("POST", "", { body: new Uint8Array(PICTURE_LIMITS.inputBytes + 1) });
  assert.deepEqual([large.status, large.body.error.message], [413, PICTURE_WORDS.input]);
  for (const error of ["pixels", "corrupt", "output", "busy", "worker"] as const) {
    w.state.redrawError = new PictureError(error);
    const result = await w.request("POST");
    assert.equal(result.body.error.message, PICTURE_WORDS[error]);
    assert.equal(result.status, ["busy", "worker"].includes(error) ? 503 : 400);
  }
  w.state.redrawError = undefined;
  for (const moderate of [
    ...[404, 429, 500].map(status => async () => new Response("unavailable", { status })),
    async () => Response.json({}), async () => { throw new Error("failed"); },
    async () => Response.json(pictureModeration({ category_scores: { sexual: -0.1 } })),
    async () => Response.json(pictureModeration({ id: "" })),
  ]) {
    w.state.moderate = moderate;
    const result = await w.request("POST");
    assert.deepEqual([result.status, result.body.error], [503, {
      code: "picture_check_unavailable", message: "Couldn't check this picture. Try again in a few minutes.",
    }]);
  }
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    w.state.moderate = () => new Promise(() => {});
    assert.deepEqual((await w.request("POST")).body.error, {
      code: "picture_check_unavailable", message: "Couldn't check this picture. Try again in a few minutes.",
    });
  } finally { clearInterval(keepAlive); }
  for (const moderation of [pictureModeration({ categories: { sexual: true } }), pictureModeration({ category_scores: { sexual: 0.2 } })]) {
    w.state.moderate = async () => Response.json(moderation);
    const result = await w.request("POST");
    assert.deepEqual([result.status, result.body.error], [400, { code: "picture_refused", message: "This picture can't be used here." }]);
  }
  assert.equal(w.objects.objects.size, 0);
  assert.equal((await w.db.query("select * from page_pictures")).rowCount, 0);
  assert.equal(w.state.signed.length, 0);
  const hits = takeLimitHits().map(hit => hit.limit);
  for (const limit of ["picture_input", "picture_pixels", "picture_output", "picture_busy", "picture_worker", "picture_scan"]) assert.ok(hits.includes(limit));
});

test("rights are checked again after scanning", async () => {
  const w = await fixture();
  for (const user of [U, E, M]) {
    w.state.user = user; w.state.inServer = true; w.state.manages = true;
    w.state.moderate = async () => {
      if (user === M) w.state.manages = false;
      else w.state.inServer = false;
      return Response.json(pictureModeration());
    };
    const result = await w.request("POST");
    assert.equal(result.status, 403);
    assert.equal(result.body.error.code, user === M ? "not_a_manager" : "not_in_server");
  }
  assert.equal(w.objects.objects.size, 0);
  assert.equal((await w.db.query("select 1 from page_pictures")).rowCount, 0);
  assert.deepEqual(w.state.signed, []);
});

test("switching test servers during scanning does not store a picture in the old server", async () => {
  const w = await fixture();
  w.state.moderate = async () => { w.state.previewGuild = H; return Response.json(pictureModeration()); };
  assert.equal((await w.request("POST", "?preview=true", { guild: PREVIEW_GUILD })).status, 404);
  assert.equal(w.objects.objects.size, 0);
  assert.equal((await w.db.query("select 1 from page_pictures")).rowCount, 0);
  assert.deepEqual(w.state.signed, []);
});

test("server count and bytes, removed pictures and concurrent last slot", async () => {
  const w = await fixture();
  // 50 * the maximum 2 MB is also the 100 MB byte ceiling.
  const ids = await w.seed(50, { bytes: PICTURE_LIMITS.outputBytes });
  const result = await w.request("POST");
  assert.deepEqual([result.status, result.body.error.message], [429, "This server has 50 pictures for Welcome Bot. Remove one first."]);
  await w.pictures.remove(scope, ids[0], U);
  const concurrent = await Promise.all([w.request("POST"), w.request("POST")]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 429]);
  assert.equal((await w.pictures.list(scope)).used, 50);
  assert.ok((await w.db.query("select sum(bytes) as used from page_pictures where removed_at is null")).rows[0].used <= 100 * 1024 * 1024);
  const hits = takeLimitHits().map(hit => hit.limit);
  assert.ok(hits.includes("pictures_server_count"));
});

test("preview quota counts and lists only its own test server, including after switching copied servers", async () => {
  const w = await fixture();
  const otherPreview = { ...scope, guild: H, preview: true }, ownPreview = { ...scope, guild: PREVIEW_GUILD, preview: true };
  const otherIds = await w.seed(50, { scope: otherPreview, bytes: PICTURE_LIMITS.outputBytes });
  // Another test server at both limits uses none of this one's slots or bytes.
  let listed = await w.request("GET", "?preview=true", { guild: PREVIEW_GUILD });
  assert.deepEqual([listed.body.used, listed.body.pictures.length], [0, 0]);
  const uploaded = await w.request("POST", "?preview=true", { guild: PREVIEW_GUILD });
  assert.equal(uploaded.status, 200);
  listed = await w.request("GET", "?preview=true", { guild: PREVIEW_GUILD });
  assert.equal(listed.body.used, 1);
  assert.deepEqual(listed.body.pictures.map((p: any) => p.id), [uploaded.body.id]);
  assert.deepEqual(await w.pictures.signIds(ownPreview, otherIds), {});

  w.state.previewGuild = H;
  assert.equal((await w.request("GET", "?preview=true", { guild: PREVIEW_GUILD })).status, 404);
  listed = await w.request("GET", "?preview=true", { guild: H });
  assert.equal(listed.body.used, 50);
  assert.deepEqual(new Set(listed.body.pictures.map((p: any) => p.id)), new Set(otherIds));
  const full = await w.request("POST", "?preview=true", { guild: H });
  assert.equal(full.status, 429);
  assert.equal(full.body.error.message, "This server has 50 pictures for Welcome Bot. Remove one first.");
  assert.equal((await w.request("DELETE", `/${otherIds[0]}?preview=true`, { guild: H })).status, 200);
  // Different people compete for one slot: the scope lock must serialize their writes.
  const concurrent = await Promise.allSettled([U, E].map(user => w.pictures.upload(otherPreview, user, w.bytes, async () => {})));
  assert.equal(concurrent.filter(r => r.status === "fulfilled").length, 1);
  assert.ok(concurrent.some(r => r.status === "rejected" && r.reason.code === "pictures_server_limit"));
  listed = await w.request("GET", "?preview=true", { guild: H });
  assert.deepEqual([listed.body.used, listed.body.pictures.length], [50, 50]);

  w.state.previewGuild = PREVIEW_GUILD;
  listed = await w.request("GET", "?preview=true", { guild: PREVIEW_GUILD });
  assert.deepEqual([listed.body.used, listed.body.pictures.length], [1, 1]);
  assert.ok(takeLimitHits().some(hit => hit.limit === "pictures_preview"));
});

test("person's rolling hour spans bots and includes removed uploads; no daily cap", async () => {
  const w = await fixture();
  await w.seed(29, { scope: { ...scope, bot: "other" }, ago: "1 minute", removed: true });
  const concurrent = await Promise.all([w.request("POST"), w.request("POST", "", { bot: "other" })]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 429]);
  const hourly = concurrent.find(r => r.status === 429)!;
  assert.deepEqual(hourly.body.error, { code: "pictures_hour_limit", message: "You've uploaded a lot of pictures. Try again in an hour.", retryAfter: 3600 });
  await w.db.query("update page_pictures set created_at = now() - interval '2 hours'");
  await w.seed(170, { scope: { ...scope, bot: "other" }, ago: "2 hours", removed: true });
  assert.equal((await w.request("POST")).status, 200);
  const hits = takeLimitHits().map(hit => hit.limit);
  assert.ok(hits.includes("pictures_person_hour"));
});

test("foreign, missing and removed ids are never valid, signed or read; removal does not block reupload", async () => {
  const w = await fixture();
  const [own] = await w.seed(1), [otherBot] = await w.seed(1, { scope: { ...scope, bot: "other" } }),
    [otherGuild] = await w.seed(1, { scope: { ...scope, guild: H } }), [preview] = await w.seed(1, { scope: { ...scope, preview: true } });
  await checkPictureId(w.db, scope, own);
  for (const id of [otherBot, otherGuild, preview, newPictureId()]) {
    await assert.rejects(checkPictureId(w.db, scope, id), { code: "field_invalid", message: "Pick a picture again." });
    assert.equal(await w.pictures.read(scope, id), null);
    assert.deepEqual(await w.pictures.signIds(scope, [id]), {});
    assert.equal((await w.request("DELETE", `/${id}`)).status, 404);
  }
  assert.equal(Object.keys(await w.pictures.signIds(scope, [own, otherBot, own])).length, 1);
  await w.pictures.removeById(own, U, "test removal");
  assert.equal(await findPicture(w.db, scope, own), null);
  assert.equal(await w.pictures.read(scope, own), null);
  assert.deepEqual(await w.pictures.signIds(scope, [own]), {});
  assert.equal((await w.request("POST")).status, 200);
});

test("cleanup uses exact departure, rejoin, bot deletion and preview age; failed deletes retry", async () => {
  // Match SQL and JS precision: a real now() has microseconds that pg's Date truncates.
  const now = new Date(), w = await fixture(true, now);
  const [live] = await w.seed(1), [other] = await w.seed(1, { scope: { ...scope, bot: "other" } }),
    [preview] = await w.seed(1, { scope: { ...scope, guild: PREVIEW_GUILD, preview: true }, ago: "30 days" });
  assert.equal(await w.pictures.cleanup(now), 1);
  assert.equal((await w.db.query("select 1 from page_pictures where id = $1", [preview])).rowCount, 0);
  await w.db.query("delete from discord_bindings where bot = 'pictures' and guild = $1", [G]);
  let row = (await w.db.query<PictureRow>("select * from page_pictures where id = $1", [live])).rows[0];
  assert.ok(row.detached_at);
  assert.equal(await w.pictures.cleanup(new Date(row.detached_at!.getTime() + PICTURE_RETENTION_MS - 1)), 0);
  await w.db.query("insert into discord_bindings (bot, guild) values ('pictures',$1)", [G]);
  row = (await w.db.query<PictureRow>("select * from page_pictures where id = $1", [live])).rows[0];
  assert.equal(row.detached_at, null);
  assert.equal(await w.pictures.cleanup(new Date(Date.now() + 40 * 24 * 3600_000)), 0);
  // Losing the app, not only its channel binding, starts the same clock.
  await w.db.query("insert into discord_guilds (guild, name, installed) values ($1,'Server',false)", [G]);
  row = (await w.db.query<PictureRow>("select * from page_pictures where id = $1", [live])).rows[0];
  assert.ok(row.detached_at);
  await w.db.query("update discord_guilds set installed = true where guild = $1", [G]);
  assert.equal((await w.db.query<PictureRow>("select * from page_pictures where id = $1", [live])).rows[0].detached_at, null);
  await w.db.query("delete from app_bots where bot = 'pictures'");
  row = (await w.db.query<PictureRow>("select * from page_pictures where id = $1", [live])).rows[0];
  const deleteAt = new Date(row.detached_at!.getTime() + PICTURE_RETENTION_MS);
  const remove = w.objects.delete.bind(w.objects);
  w.objects.delete = async () => { throw new Error("S3 down"); };
  await assert.rejects(w.pictures.cleanup(deleteAt), /S3 down/);
  assert.equal((await w.db.query("select 1 from page_pictures where id = $1", [live])).rowCount, 1);
  w.objects.delete = remove;
  assert.equal(await w.pictures.cleanup(deleteAt), 1);
  assert.ok(await findPicture(w.db, { ...scope, bot: "other" }, other));
  assert.equal(w.objects.objects.has(pictureKey(row)), false);
});

test("previews expire at 30 days and cleanup stops deleting when its lease is lost", async () => {
  const w = await fixture();
  const ids = await w.seed(2, { scope: { ...scope, preview: true } });
  const createdAt = new Date("2026-01-01T00:00:00.000Z");
  await w.db.query("update page_pictures set created_at = $1 where id = any($2::text[])", [createdAt, ids]);
  const deadline = createdAt.getTime() + PICTURE_RETENTION_MS;
  assert.equal(await w.pictures.cleanup(new Date(deadline - 1)), 0);
  let held = true;
  const remove = w.objects.delete.bind(w.objects);
  w.objects.delete = async key => { await remove(key); held = false; };
  assert.equal(await w.pictures.cleanup(new Date(deadline), () => held), 1);
  assert.equal((await w.db.query("select 1 from page_pictures")).rowCount, 1);
  assert.equal(w.objects.objects.size, 1);
  w.objects.delete = remove;
  assert.equal(await w.pictures.cleanup(new Date(deadline)), 1);
  assert.equal(w.objects.objects.size, 0);
});

test("a failed object write leaves no picture; a failed removal leaves a retryable row", async () => {
  const w = await fixture();
  const put = w.objects.put.bind(w.objects);
  w.objects.put = async (key, bytes) => { await put(key, bytes); throw new Error("write failed"); };
  await assert.rejects(w.pictures.upload(scope, U, w.bytes, async () => {}), /write failed/);
  assert.equal(w.objects.objects.size, 0);
  assert.equal((await w.db.query("select 1 from page_pictures")).rowCount, 0);
  w.objects.put = put;
  const [id] = await w.seed(1);
  w.objects.delete = async () => { throw new Error("delete failed"); };
  await assert.rejects(w.pictures.remove(scope, id, U), /delete failed/);
  assert.ok(await findPicture(w.db, scope, id));
});

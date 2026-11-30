import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import sharp from "sharp";
import { createApi } from "../src/api/api.ts";
import { Bots, PREVIEW_GUILD } from "../src/api/bots.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { transaction } from "../src/db.ts";
import { checkPictureId, findPicture, newPictureId, PagePictures, pictureKey, PICTURE_RETENTION_MS, PICTURE_REMOVAL_RETENTION_MS, type PictureRow, type PictureScope } from "../src/api/page-pictures.ts";
import { PICTURE_LIMITS, PICTURE_WORDS, PictureError } from "../src/runtime/picture.ts";
import { MemoryObjectStore } from "../src/storage/object-store.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { pictureModeration } from "./fixtures/picture-moderation.ts";
import { testDatabase } from "./storage-helpers.ts";

const G = "100000000000000001", H = "100000000000000002";
const U = "300000000000000001", E = "300000000000000002", M = "300000000000000003", MEMBER = "300000000000000004";
const scope: PictureScope = { bot: "pictures", guild: G, preview: false };

async function fixture(configured = true, now?: Date, scanTimeoutMs = 5) {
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
  const pictures = new PagePictures({ db, objects, host: "pictures.s3.us-west-2.amazonaws.com", scanTimeoutMs,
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

test("page picture sizes include only requested live rows in the event scope", async () => {
  const { pictures, seed } = await fixture();
  const [a, b] = await seed(3, { bytes: 123 });
  const ids = [a, b, ...await seed(1, { removed: true }), ...await seed(1, { scope: { ...scope, bot: "other" } }),
    ...await seed(1, { scope: { ...scope, guild: H } }), ...await seed(1, { scope: { ...scope, preview: true } })];
  const size = { bytes: 123, width: 2, height: 3 };
  assert.deepEqual(await pictures.sizes(scope, ids), new Map([[a, size], [b, size]]));
});

test("uploads scan the redrawn bytes and keep moderation fields and other categories on the row", async () => {
  const w = await fixture();
  const moderation = pictureModeration({ id: "mod_saved_picture", model: "image-moderation-saved", flagged: true,
    categories: { sexual: false, "sexual/minors": true, violence: true },
    category_scores: { sexual: 0.19, "sexual/minors": 1, violence: 0.99 } });
  let calls = 0;
  w.state.moderate = async (url, init) => {
    calls++;
    assert.equal(String(url), "https://camelrun.example/v2/moderations/images");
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

test("blocked and closed servers refuse picture upload, list and delete for non-owners", async () => {
  for (const blocked of [true, false]) {
    const w = await fixture(true, undefined, 1000), [id] = await w.seed(1);
    w.state.user = M;
    if (blocked) {
      await w.db.query("insert into bot_public_servers (bot, guild) values ('pictures',$1)", [G]);
      await w.db.query("insert into bot_public_links (bot, code, made_by, blocked_at) values ('pictures','pictures-test',$1,now())", [U]);
    } else {
      const app = "500000000000000001";
      await w.db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1,$2,$1,'pictures','test','test','ready')", [app, U]);
      await w.db.query("update discord_bots set app = $1 where bot = 'pictures'", [app]);
      await w.db.query("insert into app_guilds (app, guild, name, installed, owner_id) values ($1,$2,'Server',true,$3)", [app, G, M]);
      // Closed managers can open generated Settings, but cannot manage pictures even with a server field.
      await w.db.query("insert into bot_versions (bot, version, script, manifest) values ('pictures',1,'',$1)",
        [{ config: { enabled: { type: "boolean", label: "Enabled", scope: "guild", default: true } } }]);
      await w.db.query("insert into bot_releases (bot, version) values ('pictures',1)");
      const session = { id: "manager", user: { id: M, name: "Manager", avatarUrl: null } };
      assert.equal((await w.access.pageRights(session, "pictures", G)).closed, true);
    }
    for (const method of ["POST", "GET", "DELETE"]) {
      const denied = await w.request(method, method === "DELETE" ? `/${id}` : "");
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error.code, "page_forbidden");
    }
    assert.deepEqual(w.state.signed, []);
    assert.ok(await findPicture(w.db, scope, id));
    if (blocked) {
      await w.db.query("update bot_public_links set blocked_at = null where bot = 'pictures'");
      assert.equal((await w.request("GET")).status, 200);
      w.state.moderate = async () => {
        await w.db.query("update bot_public_links set blocked_at = now() where bot = 'pictures'");
        return Response.json(pictureModeration());
      };
      assert.equal((await w.request("POST")).status, 403, "rights are fresh after scanning too");
    } else {
      for (const user of [U, E]) {
        w.state.user = user;
        assert.equal((await w.request("GET")).status, 200, "owners and editors keep their membership rules");
      }
    }
  }
});

test("route gating and every processing refusal leave no object or row", async () => {
  const w = await fixture();
  const attempt = async (options: Parameters<typeof w.request>[2] = {}) => {
    // Each refusal needs to reach its own check, outside the preceding attempts' minute window.
    await w.db.query("update page_picture_attempts set attempted_at = clock_timestamp() - interval '2 minutes'");
    return w.request("POST", "", options);
  };
  for (const method of ["POST", "GET", "DELETE"]) {
    const suffix = method === "DELETE" ? `/${newPictureId()}` : "";
    const off = await w.request(method, suffix, { off: true });
    assert.deepEqual(off.body.error, { code: "pictures_off", message: "Picture upload isn't on yet." });
    assert.equal(off.status, 503);
    assert.equal((await w.request(method, suffix, { pagesEnabled: false })).body.error.code, "pages_off");
    w.state.user = null; assert.equal((await w.request(method, suffix)).status, 401); w.state.user = U;
  }
  for (const options of [{ type: "image/svg+xml" }, { body: Buffer.from("not a picture") }]) {
    const result = await attempt(options);
    assert.deepEqual([result.status, result.body.error.message], [400, PICTURE_WORDS.type]);
  }
  const large = await attempt({ body: new Uint8Array(PICTURE_LIMITS.inputBytes + 1) });
  assert.deepEqual([large.status, large.body.error.message], [413, PICTURE_WORDS.input]);
  for (const error of ["pixels", "corrupt", "output", "busy", "worker"] as const) {
    w.state.redrawError = new PictureError(error);
    const result = await attempt();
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
    const result = await attempt();
    assert.deepEqual([result.status, result.body.error], [503, {
      code: "picture_check_unavailable", message: "Couldn't check this picture. Try again in a few minutes.",
    }]);
  }
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    w.state.moderate = () => new Promise(() => {});
    assert.deepEqual((await attempt()).body.error, {
      code: "picture_check_unavailable", message: "Couldn't check this picture. Try again in a few minutes.",
    });
  } finally { clearInterval(keepAlive); }
  for (const moderation of [pictureModeration({ categories: { sexual: true } }), pictureModeration({ category_scores: { sexual: 0.2 } })]) {
    w.state.moderate = async () => Response.json(moderation);
    const result = await attempt();
    assert.deepEqual([result.status, result.body.error], [400, { code: "picture_refused", message: "This picture can't be used here." }]);
  }
  assert.equal(w.objects.objects.size, 0);
  assert.equal((await w.db.query("select * from page_pictures")).rowCount, 0);
  assert.equal(w.state.signed.length, 0);
  assert.equal((await w.db.query("select count(*)::int as n from page_picture_attempts")).rows[0].n, 18,
    "type, size, decoder, worker, scan unavailable/timeout/refused all keep an attempt");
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
  assert.equal(w.objects.objects.size, 50, "the upload that lost the last slot leaves no object");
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
  assert.equal(w.objects.objects.size, 51, "only the 50 copied-server pictures and the one original-server picture remain");
  listed = await w.request("GET", "?preview=true", { guild: H });
  assert.deepEqual([listed.body.used, listed.body.pictures.length], [50, 50]);

  w.state.previewGuild = PREVIEW_GUILD;
  listed = await w.request("GET", "?preview=true", { guild: PREVIEW_GUILD });
  assert.deepEqual([listed.body.used, listed.body.pictures.length], [1, 1]);
  assert.ok(takeLimitHits().some(hit => hit.limit === "pictures_preview"));
});

test("person's rolling hour counts attempts across bots; stored and removed rows no longer decide it", async () => {
  const w = await fixture();
  await w.seed(40, { scope: { ...scope, bot: "other" }, ago: "1 minute", removed: true });
  await w.db.query("insert into page_picture_attempts (uploader, attempted_at) select $1, clock_timestamp() - interval '2 minutes' from generate_series(1,29)", [U]);
  const concurrent = await Promise.all([w.request("POST"), w.request("POST", "", { bot: "other" })]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 429]);
  const hourly = concurrent.find(r => r.status === 429)!;
  assert.deepEqual(hourly.body.error, { code: "pictures_hour_limit", message: "You've uploaded a lot of pictures. Try again in an hour.", retryAfter: 3600 });
  assert.equal((await w.db.query("select count(*)::int as n from page_picture_attempts")).rows[0].n, 30);
  await w.db.query("update page_picture_attempts set attempted_at = now() - interval '2 hours'");
  await w.seed(170, { scope: { ...scope, bot: "other" }, ago: "2 hours", removed: true });
  assert.equal((await w.request("POST")).status, 200);
  const hits = takeLimitHits().map(hit => hit.limit);
  assert.ok(hits.includes("pictures_person_hour"));
});

test("five uploads a minute pass sequentially or in parallel; the sixth waits until the minute expires", async () => {
  for (const parallel of [false, true]) {
    const w = await fixture(true, undefined, 1000);
    const results: Awaited<ReturnType<typeof w.request>>[] = [];
    if (parallel) results.push(...await Promise.all(Array.from({ length: 6 }, () => w.request("POST"))));
    else for (let i = 0; i < 6; i++) results.push(await w.request("POST"));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 200, 200, 200, 200, 429]);
    assert.deepEqual(results.find(result => result.status === 429)!.body.error, { code: "pictures_minute_limit",
      message: "You've uploaded a lot of pictures. Try again in a minute.", retryAfter: 60 });
    assert.equal((await w.db.query("select count(*)::int as n from page_picture_attempts")).rows[0].n, 5);
    assert.equal((await w.db.query("select 1 from page_pictures")).rowCount, 5);
    assert.ok(takeLimitHits().some(hit => hit.limit === "pictures_person_minute" && hit.owner === U && hit.value === 5));
    await w.db.query("update page_picture_attempts set attempted_at = clock_timestamp() - interval '2 minutes'");
    assert.equal((await w.request("POST")).status, 200);
    assert.equal((await w.db.query("select count(*)::int as n from page_picture_attempts")).rows[0].n, 6);
  }
});

test("parallel refused uploads across bots, servers and previews admit only five attempts before decoding", async () => {
  const w = await fixture();
  const requests = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => w.pictures.upload({
    ...scope, bot: i % 2 ? "other" : "pictures", guild: i % 2 ? H : G, preview: i % 3 === 0,
  }, U, Buffer.from("not a picture"), async () => {})));
  const reasons = requests.map(result => { assert.equal(result.status, "rejected"); return result.reason.code; });
  assert.equal(reasons.filter(reason => reason === "picture_type").length, 5);
  assert.equal(reasons.filter(reason => reason === "pictures_minute_limit").length, 5);
  assert.equal((await w.db.query("select count(*)::int as n from page_picture_attempts")).rows[0].n, 5);
  assert.equal((await w.db.query("select 1 from page_pictures")).rowCount, 0);
  assert.ok(takeLimitHits().some(hit => hit.limit === "pictures_person_minute" && hit.owner === U && hit.n === 5));
  // Another person has a separate allowance.
  await assert.rejects(w.pictures.upload(scope, E, Buffer.from("not a picture"), async () => {}), { code: "picture_type" });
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

test("unchanged shared and own-app presence skips its function; a change calls it once per scope", async () => {
  for (const ownApp of [false, true]) {
    const w = await fixture(), app = "500000000000000001";
    await w.db.query("insert into discord_guilds (guild, name, installed) values ($1,'Server',true)", [G]);
    if (ownApp) {
      await w.db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1,$2,$1,'pictures','test','test','ready')", [app, U]);
      await w.db.query("update discord_bots set app = $1 where bot = 'pictures'", [app]);
      await w.db.query("insert into app_guilds (app, guild, name, installed) values ($1,$2,'Server',true)", [app, G]);
    }
    const [id] = await w.seed(1);
    await w.seed(1, { scope: { ...scope, preview: true } });
    // Record calls to the real migrated function, including calls that would find nothing to update.
    await w.db.query("create table picture_presence_calls (bot text, guild text)");
    const { rows: [{ prosrc }] } = await w.db.query<{ prosrc: string }>(
      "select prosrc from pg_proc where oid = 'page_pictures_presence(text,text)'::regprocedure");
    await w.db.query(`create or replace function page_pictures_presence(wanted_bot text, wanted_guild text)
      returns void language sql as $test$ insert into picture_presence_calls values (wanted_bot, wanted_guild); ${prosrc} $test$`);
    const calls = async () => (await w.db.query("delete from picture_presence_calls returning bot, guild")).rows;
    const rows = async () => (await w.db.query<{ id: string; xmin: string; detached_at: Date | null }>(
      "select id, xmin::text, detached_at from page_pictures order by id")).rows;
    const installed = async (present: boolean) => ownApp
      ? w.db.query("update app_guilds set installed = $1 where app = $2 and guild = $3", [present, app, G])
      : w.db.query("update discord_guilds set installed = $1 where guild = $2", [present, G]);
    const unchanged = async (present: boolean) => {
      const before = await rows();
      await installed(present);
      if (ownApp) await w.db.query(`insert into app_guilds (app, guild, name, installed) values ($1,$2,'Server',$3)
        on conflict (app, guild) do update set installed = excluded.installed`, [app, G, present]);
      else await w.db.query(`insert into discord_guilds (guild, name, installed) values ($1,'Server',$2)
        on conflict (guild) do update set installed = excluded.installed`, [G, present]);
      await w.db.query("update discord_bindings set guild = guild where bot = 'pictures' and guild = $1", [G]);
      await w.db.query("update discord_bindings set all_channels = not all_channels where bot = 'pictures' and guild = $1", [G]);
      await w.db.query("update discord_bots set app = app where bot = 'pictures'");
      assert.deepEqual(await calls(), [], "unchanged watched columns and unrelated updates do no presence work");
      await w.db.query("select page_pictures_presence($1,$2)", [scope.bot, G]);
      assert.deepEqual(await calls(), [{ bot: scope.bot, guild: G }]);
      assert.deepEqual(await rows(), before, "same presence keeps xmin, including an already detached row");
    };
    const before = await rows();
    await unchanged(true);
    await installed(false);
    assert.deepEqual(await calls(), [{ bot: null, guild: G }]);
    const departed = await rows();
    assert.ok(departed.find(row => row.id === id)!.detached_at);
    assert.notEqual(departed.find(row => row.id === id)!.xmin, before.find(row => row.id === id)!.xmin);
    assert.deepEqual(departed.filter(row => row.id !== id), before.filter(row => row.id !== id), "previews stay untouched");
    await unchanged(false);
    await installed(true);
    assert.deepEqual(await calls(), [{ bot: null, guild: G }]);
    const rejoined = await rows();
    assert.equal(rejoined.find(row => row.id === id)!.detached_at, null);
    assert.notEqual(rejoined.find(row => row.id === id)!.xmin, departed.find(row => row.id === id)!.xmin);
    await unchanged(true);
    if (ownApp) {
      await w.db.query("update discord_bots set app = null where bot = 'pictures'");
      assert.deepEqual(await calls(), [{ bot: scope.bot, guild: null }]);
    }
    await w.db.query("update discord_bindings set guild = 'another-server' where bot = 'pictures' and guild = $1", [G]);
    assert.deepEqual(await calls(), [{ bot: scope.bot, guild: G }, { bot: scope.bot, guild: "another-server" }]);
  }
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

test("second removal keeps the first audit and removed rows last 90 days, even after departure", async () => {
  const now = new Date("2026-11-01T00:00:00.000Z"), w = await fixture(true, now);
  const ids = [...(await w.seed(1)), ...(await w.seed(1, { scope: { ...scope, bot: "other" } })),
    ...(await w.seed(1, { scope: { ...scope, preview: true }, ago: "31 days" }))];
  for (const [index, id] of ids.entries()) {
    const reason = index === 0 ? null : "first reason";
    await w.pictures.removeById(id, M, reason);
    const first = (await w.db.query<PictureRow>("select * from page_pictures where id = $1", [id])).rows[0];
    await w.pictures.removeById(id, "operator", "second reason");
    const second = (await w.db.query<PictureRow>("select * from page_pictures where id = $1", [id])).rows[0];
    assert.deepEqual([second.removed_at, second.removed_by, second.removed_reason], [first.removed_at, M, reason]);
    assert.equal(await w.objects.get(pictureKey(first)), undefined);
    assert.equal((await w.db.query("select 1 from bot_changes where kind = 'picture_removed' and detail->>'id' = $1", [id])).rowCount, 1);
  }
  await w.db.query("update page_pictures set removed_at = $1", [now]);
  await w.db.query("delete from app_bots where bot = 'pictures'");
  assert.equal(await w.pictures.cleanup(new Date(now.getTime() + PICTURE_RETENTION_MS)), 0);
  assert.equal(await w.pictures.cleanup(new Date(now.getTime() + PICTURE_REMOVAL_RETENTION_MS - 1)), 0);
  assert.equal(await w.pictures.cleanup(new Date(now.getTime() + PICTURE_REMOVAL_RETENTION_MS)), 3,
    "removal expiry also applies to still-installed bots and previews");
});

test("daily cleanup removes expired attempts and retains the current rolling hour", async () => {
  const now = new Date("2026-11-01T00:00:00.000Z"), w = await fixture(true, now);
  await w.db.query("insert into page_picture_attempts (uploader, attempted_at) values ($1,$2),($1,$3)",
    [U, new Date(now.getTime() - 3600_000), new Date(now.getTime() - 3600_000 + 1)]);
  assert.equal(await w.pictures.cleanup(now, () => false), 0);
  assert.equal((await w.db.query("select 1 from page_picture_attempts")).rowCount, 2);
  assert.equal(await w.pictures.cleanup(now), 0);
  assert.equal((await w.db.query("select 1 from page_picture_attempts")).rowCount, 1);
});

test("object upload holds no quota or installation locks, then refuses a departure and removes the object", async () => {
  for (const ownApp of [false, true]) {
    const w = await fixture(true, undefined, 1000), app = "500000000000000001";
    await w.db.query("insert into discord_guilds (guild, name, installed) values ($1,'Server',true)", [G]);
    if (ownApp) {
      await w.db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1,$2,$1,'pictures','test','test','ready')", [app, U]);
      await w.db.query("update discord_bots set app = $1 where bot = 'pictures'", [app]);
      await w.db.query("insert into app_guilds (app, guild, name, installed) values ($1,$2,'Server',true)", [app, G]);
    }
    const put = w.objects.put.bind(w.objects);
    let puts = 0;
    w.objects.put = async (key, bytes) => {
      puts++;
      await put(key, bytes);
      assert.equal((await w.db.query("select 1 from page_pictures")).rowCount, 0);
      // A separate connection can take every upload lock while S3 is still in flight.
      await transaction(w.db, async sql => {
        for (const lock of [`pictures:user:${U}`, `pictures:scope:${scope.bot}:false:${G}`]) {
          assert.equal((await sql.query("select pg_try_advisory_xact_lock(hashtext($1)) as held", [lock])).rows[0].held, true);
        }
        await sql.query("select bot from app_bots where bot = $1 for update nowait", [scope.bot]);
        await sql.query("select bot from discord_bots where bot = $1 for update nowait", [scope.bot]);
        await sql.query("select bot from discord_bindings where bot = $1 for update nowait", [scope.bot]);
        await sql.query("select guild from discord_guilds where guild = $1 for update nowait", [G]);
        if (ownApp) {
          await sql.query("select guild from app_guilds where app = $1 and guild = $2 for update nowait", [app, G]);
          await sql.query("update app_guilds set installed = false where app = $1 and guild = $2", [app, G]);
        } else await sql.query("update discord_guilds set installed = false where guild = $1", [G]);
      });
    };
    await assert.rejects(w.pictures.upload(scope, U, w.bytes, async () => {}), { code: "not_found" });
    assert.equal(puts, 1);
    assert.equal(w.objects.objects.size, 0);
    assert.equal((await w.db.query("select 1 from page_pictures")).rowCount, 0);
  }
});

test("a failed insert rolls back before deleting the uploaded object", async () => {
  const w = await fixture(true, undefined, 1000);
  await w.db.query("alter table page_pictures add constraint refuse_insert check (false)");
  const remove = w.objects.delete.bind(w.objects);
  let deletes = 0;
  w.objects.delete = async key => {
    deletes++;
    assert.equal(w.objects.objects.size, 1);
    await transaction(w.db, async sql => {
      for (const lock of [`pictures:user:${U}`, `pictures:scope:${scope.bot}:false:${G}`]) {
        assert.equal((await sql.query("select pg_try_advisory_xact_lock(hashtext($1)) as held", [lock])).rows[0].held, true);
      }
      await sql.query("select bot from discord_bots where bot = $1 for update nowait", [scope.bot]);
    });
    await remove(key);
  };
  await assert.rejects(w.pictures.upload(scope, U, w.bytes, async () => {}), { code: "23514" });
  assert.equal(deletes, 1);
  assert.equal(w.objects.objects.size, 0);
  assert.equal((await w.db.query("select 1 from page_pictures")).rowCount, 0);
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

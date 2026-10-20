// The camelAI community card (src/api/community-card.ts): who gets it and in which bucket, and, on a real node
// (Postgres, Discord and camelRun faked), /api/me's communityCard and POST /api/me/community-card, kept once each.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { COMMUNITY_CARD_DAYS, communityBucket, communityCardOf } from "../src/api/community-card.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-20T12:00:00Z");

test("the bucket: the same for an id every time, about half each, and not the id's own order", () => {
  assert.equal(communityBucket("300000000000000051"), "shown");
  assert.equal(communityBucket("300000000000000052"), "holdout");
  for (let i = 0; i < 50; i++) assert.equal(communityBucket(`id-${i}`), communityBucket(`id-${i}`));
  const ids = Array.from({ length: 10_000 }, (_, i) => String(300000000000000000n + BigInt(i) * 7919n));
  const shown = ids.filter(id => communityBucket(id) === "shown").length;
  assert.ok(shown > 4_700 && shown < 5_300, `${shown} of 10,000 shown`);
  // Neither half is the ids' even or odd ones (or any other split by the id's last digit).
  for (const digit of "0123456789") {
    const some = ids.filter(id => id.endsWith(digit));
    const share = some.filter(id => communityBucket(id) === "shown").length / some.length;
    assert.ok(share > 0.4 && share < 0.6, `ids ending ${digit}: ${share}`);
  }
});

test("who has the card: a first live bot within its days, not closed; the bucket either way", () => {
  const live = (daysAgo: number) => ({ bot: "bot_a", at: new Date(NOW - daysAgo * DAY).toISOString() });
  assert.equal(communityCardOf("300000000000000051", null, null, NOW), null);
  assert.deepEqual(communityCardOf("300000000000000051", live(0), null, NOW), { botId: "bot_a", bucket: "shown" });
  assert.deepEqual(communityCardOf("300000000000000052", live(1), null, NOW), { botId: "bot_a", bucket: "holdout" });
  assert.deepEqual(communityCardOf("300000000000000051", live(COMMUNITY_CARD_DAYS - 0.01), null, NOW), { botId: "bot_a", bucket: "shown" });
  assert.equal(communityCardOf("300000000000000051", live(COMMUNITY_CARD_DAYS + 0.01), null, NOW), null);
  assert.equal(communityCardOf("300000000000000051", live(0), "joined", NOW), null);
  assert.equal(communityCardOf("300000000000000051", live(0), "dismissed", NOW), null);
  // As Postgres' json says a time.
  assert.deepEqual(communityCardOf("300000000000000051", { bot: "bot_a", at: "2026-10-19T12:00:00.123456+00:00" }, null, NOW), { botId: "bot_a", bucket: "shown" });
});

const APP = "500000000000000001";
const publicUrl = "https://bots.example";
const USERS: Record<string, { id: string; username: string; global_name: string; avatar: null }> = {
  // ana's bucket is shown, bo's holdout (communityBucket); cy's is shown.
  ana: { id: "300000000000000051", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000052", username: "bo", global_name: "Bo", avatar: null },
  cy: { id: "300000000000000054", username: "cy", global_name: "Cy", avatar: null },
};

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, expires_in: 3600 } };
  const signedIn = Object.keys(USERS).find(name => req.headers.authorization === `Bearer token-${name}`);
  if (req.path === "/users/@me" && signedIn) return { body: USERS[signedIn] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "community-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  ops: { watch: false },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});
const base = node.url;

const signIn = async (name: string) => {
  const start = await fetch(`${base}/auth/discord`, { redirect: "manual", headers: { "sec-fetch-site": "same-origin" } });
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const callback = await fetch(`${base}/auth/discord/callback?code=${name}:${state}&state=${state}`, { redirect: "manual" });
  assert.equal(callback.status, 302);
  return callback.headers.get("set-cookie")!.split(";")[0];
};
const call = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};
const card = async (cookie: string) => (await call(cookie, "GET", "/api/me")).body.communityCard;
const send = (cookie: string, action: string) => call(cookie, "POST", "/api/me/community-card", { action });
/** A bot of `name`'s, with a first version `daysAgo` (none: a draft). */
const bot = async (name: string, id: string, daysAgo?: number) => {
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [id, USERS[name].id]);
  if (daysAgo !== undefined) {
    await db.query("insert into bot_versions (bot, version, script, manifest, created_at) values ($1, 1, '', '{}', now() - make_interval(secs => $2))", [id, daysAgo * 86_400]);
  }
};
const row = async (name: string) => (await db.query("select bot, bucket, eligible_at is not null as eligible, shown_at is not null as shown, closed from community_cards where user_id = $1", [USERS[name].id])).rows[0] ?? null;
/**
 * The community_card_* ops events for `name`, by kind, once there are `count`. They are written after, never waited for,
 * so two from one request (eligible and shown) can land in either order.
 */
const events = async (name: string, count: number) => {
  for (let tries = 0; tries < 250; tries++) {
    const { rows } = await db.query("select kind, detail from ops_events where kind like 'community_card_%' and subject = $1 order by kind", [USERS[name].id]);
    if (rows.length >= count) return rows;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`${count} community card events weren't recorded for ${name}`);
};

test("the shown bucket: the card for the first bot to go live, each action kept once, and gone for good once dismissed", async () => {
  const ana = await signIn("ana");
  // No bot, or only a draft: no card, and nothing is recorded.
  assert.equal(await card(ana), null);
  await bot("ana", "bot_ana_draft");
  assert.equal(await card(ana), null);
  assert.equal((await send(ana, "eligible")).status, 204);
  assert.equal(await row("ana"), null);

  // Two live bots: the card is on the first to go live.
  await bot("ana", "bot_ana_second", 0.5);
  await bot("ana", "bot_ana_first", 1);
  assert.deepEqual(await card(ana), { botId: "bot_ana_first", bucket: "shown" });

  // shown first (the page sends them without waiting): it makes the row, and records eligible too.
  assert.equal((await send(ana, "shown")).status, 204);
  assert.equal((await send(ana, "eligible")).status, 204);
  assert.equal((await send(ana, "shown")).status, 204);
  assert.deepEqual(await row("ana"), { bot: "bot_ana_first", bucket: "shown", eligible: true, shown: true, closed: null });
  const detail = { bucket: "shown", bot: "bot_ana_first" };
  assert.deepEqual(await events("ana", 2), [{ kind: "community_card_eligible", detail }, { kind: "community_card_shown", detail }]);

  // ×: closed for good; Join after it changes nothing.
  assert.equal((await send(ana, "dismissed")).status, 204);
  assert.equal((await send(ana, "join_clicked")).status, 204);
  assert.equal(await card(ana), null);
  assert.equal((await row("ana")).closed, "dismissed");
  await events("ana", 3);
  // A moment for any event that shouldn't be there: none is (Join came after the ×).
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual((await events("ana", 3)).map(event => event.kind), ["community_card_dismissed", "community_card_eligible", "community_card_shown"]);
  // PATCH /api/me answers the card too (it's still closed).
  assert.equal((await call(ana, "PATCH", "/api/me", { notifyOffline: false })).body.communityCard, null);
});

test("the holdout: eligible is recorded, never shown or closed; Join closes it in the shown bucket", async () => {
  const bo = await signIn("bo");
  await bot("bo", "bot_bo", 0.1);
  assert.deepEqual(await card(bo), { botId: "bot_bo", bucket: "holdout" });
  for (const action of ["shown", "join_clicked", "dismissed"]) assert.equal((await send(bo, action)).status, 204);
  assert.equal(await row("bo"), null);
  await send(bo, "eligible");
  await send(bo, "eligible");
  assert.deepEqual(await row("bo"), { bot: "bot_bo", bucket: "holdout", eligible: true, shown: false, closed: null });
  assert.deepEqual(await events("bo", 1), [{ kind: "community_card_eligible", detail: { bucket: "holdout", bot: "bot_bo" } }]);
  assert.deepEqual(await card(bo), { botId: "bot_bo", bucket: "holdout" });

  const cy = await signIn("cy");
  await bot("cy", "bot_cy", 0.1);
  await send(cy, "eligible");
  await send(cy, "join_clicked");
  assert.equal((await row("cy")).closed, "joined");
  assert.equal(await card(cy), null);
  assert.deepEqual((await events("cy", 2)).map(event => event.kind), ["community_card_eligible", "community_card_join_clicked"]);
  assert.equal((await send(cy, "nope")).status, 400);
});

test(`past ${COMMUNITY_CARD_DAYS} days since the first bot went live: no card, even for a newer bot`, async () => {
  await db.query("delete from app_bots where owner = $1", [USERS.bo.id]);
  await db.query("delete from community_cards where user_id = $1", [USERS.bo.id]);
  const bo = await signIn("bo");
  await bot("bo", "bot_bo_old", COMMUNITY_CARD_DAYS + 1);
  await bot("bo", "bot_bo_new", 0.1);
  assert.equal(await card(bo), null);
});

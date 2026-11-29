// Twitch for bots (src/app/twitch.ts) over Postgres, with Twitch faked at its HTTP boundary: follows from releases and
// ctx.twitch.follow, one EventSub subscription per channel and event however many bots hear it, the signed webhook
// (challenge, notification, revocation), the limits, the cached and rate-limited reads, and the hourly audit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HostError } from "../src/discord/index.ts";
import { Twitch, TwitchApi, manifestTwitch, previewTwitchEvent, twitchFromEnv, twitchLogin, verifyTwitch } from "../src/app/twitch.ts";
import type { BotManifest, TwitchEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";
import { CALLBACK, FakeTwitch, SECRET, signed } from "./twitch-fake.ts";

async function world(limits: ConstructorParameters<typeof Twitch>[0]["limits"] = {}) {
  const { pool } = await testDatabase();
  const db = pool();
  const fake = new FakeTwitch();
  const dispatched: Array<{ key: string; events: TwitchEvent[] }> = [];
  const api = new TwitchApi({ clientId: "client-id", clientSecret: "client-secret", apiBase: "https://api.twitch.test/helix", authBase: "https://id.twitch.test/oauth2", fetch: fake.fetch });
  const twitch = new Twitch({ db, api, node: "n1", callbackUrl: CALLBACK, eventsubSecret: SECRET, dispatch: async (key, events) => { dispatched.push({ key, events }); }, limits });
  await db.query("insert into users (id, name) values ('ana', 'Ana'), ('bo', 'Bo')");
  /** A bot of `owner`'s released with `manifest`, its follows synced as a release does. */
  const release = async (bot: string, manifest: BotManifest, owner = "ana") => {
    await db.query("insert into app_bots (bot, owner) values ($1, $2) on conflict do nothing", [bot, owner]);
    await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', $2) on conflict (bot, version) do update set manifest = excluded.manifest", [bot, JSON.stringify(manifest)]);
    await db.query("insert into bot_releases (bot, version) values ($1, 1) on conflict do nothing", [bot]);
    await twitch.sync(bot, manifest);
  };
  return { db, fake, twitch, dispatched, release };
}

test("settings: all three or off, and logins as people write them", () => {
  assert.deepEqual(twitchFromEnv({}), { off: "unset" });
  assert.match((twitchFromEnv({ TWITCH_CLIENT_ID: "x" }) as { off: string }).off, /go together/);
  assert.match((twitchFromEnv({ TWITCH_CLIENT_ID: "x", TWITCH_CLIENT_SECRET: "y", TWITCH_EVENTSUB_SECRET: "short" }) as { off: string }).off, /10 to 100/);
  assert.deepEqual(twitchFromEnv({ TWITCH_CLIENT_ID: " x ", TWITCH_CLIENT_SECRET: "y", TWITCH_EVENTSUB_SECRET: SECRET }), { clientId: "x", clientSecret: "y", eventsubSecret: SECRET });
  for (const given of ["Shroud", "@shroud", "https://www.twitch.tv/shroud", "twitch.tv/shroud/videos", " shroud "]) assert.equal(twitchLogin(given.startsWith("twitch.tv") ? `https://${given}` : given), "shroud", given);
  assert.throws(() => twitchLogin("not a login"), HostError);
  assert.throws(() => twitchLogin(7), HostError);
  assert.deepEqual(manifestTwitch({ twitch: { channels: ["A", "a", "b"] } }), { channels: ["a", "b"], events: ["online"] });
  assert.equal(manifestTwitch({}), null);
  const event = previewTwitchEvent("b1", "camelai", "online");
  assert.equal(event.stream?.title, "Testing my camel bot");
  assert.equal(previewTwitchEvent("b1", "camelai", "offline").stream, undefined);
});

test("the webhook's signature: HMAC-SHA256 of id, time and body under the secret", async () => {
  const request = signed("notification", { a: 1 }, { id: "m1", at: "2026-10-29T10:00:00Z" });
  const body = await request.clone().text();
  assert.equal(verifyTwitch(SECRET, request.headers, body), true);
  assert.equal(verifyTwitch(SECRET, request.headers, body + " "), false);
  assert.equal(verifyTwitch("another-secret-0123", request.headers, body), false);
  assert.equal(verifyTwitch(SECRET, new Headers(), body), false);
});

test("bots' channels become one subscription per channel and event, verified by Twitch's challenge; what nobody hears goes", async () => {
  const { db, fake, twitch, release } = await world();
  fake.user("shroud", "1001");
  fake.user("pokimane", "1002");
  await release("alerts", { twitch: { channels: ["shroud", "pokimane", "ghostname"] } });
  await release("both", { twitch: { channels: ["Shroud"], events: ["online", "offline"] } }, "bo");
  const first = await twitch.reconcile();
  assert.deepEqual(first, { created: 3, deleted: 0, resolved: 2, full: false });
  // shroud's online once for both bots, its offline for the one that wants it; a login Twitch doesn't know, none.
  assert.deepEqual(fake.wanted(), ["stream.offline:1001", "stream.online:1001", "stream.online:1002"]);
  assert.deepEqual(await twitch.following("alerts"), [
    { login: "ghostname", from: "manifest", status: "not_found" }, { login: "pokimane", from: "manifest", status: "pending" }, { login: "shroud", from: "manifest", status: "pending" },
  ].sort((a, b) => a.login.localeCompare(b.login)));
  // Twitch's challenge: answered with it, and the subscription is live.
  const sub = fake.subscriptions.find(one => one.type === "stream.online" && one.condition.broadcaster_user_id === "1001")!;
  const challenge = await twitch.webhook(signed("webhook_callback_verification", { challenge: "pogchamp-123", subscription: sub }));
  assert.equal(challenge.status, 200);
  assert.equal(await challenge.text(), "pogchamp-123");
  assert.equal(challenge.headers.get("content-type"), "text/plain");
  assert.deepEqual((await twitch.following("alerts")).find(one => one.login === "shroud"), { login: "shroud", from: "manifest", status: "listening" });
  // Nothing changed: nothing to do.
  assert.deepEqual(await twitch.reconcile(), { created: 0, deleted: 0, resolved: 0, full: false });
  // A release without pokimane, and one without `twitch` at all: their subscriptions go (shroud's online stays, for alerts).
  await release("alerts", { twitch: { channels: ["shroud"] } });
  await twitch.sync("both", {});
  assert.deepEqual(await twitch.reconcile(), { created: 0, deleted: 2, resolved: 0, full: false });
  assert.deepEqual(fake.wanted(), ["stream.online:1001"]);
  assert.deepEqual((await db.query("select type, broadcaster_id from twitch_subscriptions")).rows, [{ type: "stream.online", broadcaster_id: "1001" }]);
  // Lease is released once n1's reconcile finishes, so a fresh Worker invocation (`n2`) can reconcile immediately
  // without waiting 2 minutes — while overlapping/concurrent reconciles remain strictly serialized!
  const { rows: leaseAfter } = await db.query("select node from twitch_lease where id = 1");
  assert.equal(leaseAfter.length, 0, "reconcile() must release twitch_lease in finally");
  const other = new Twitch({ db, api: new TwitchApi({ clientId: "client-id", clientSecret: "client-secret", apiBase: "https://api.twitch.test/helix", authBase: "https://id.twitch.test/oauth2", fetch: fake.fetch }), node: "n2", callbackUrl: CALLBACK, eventsubSecret: SECRET, dispatch: async () => {} });
  assert.deepEqual(await other.reconcile(), { created: 0, deleted: 0, resolved: 0, full: false });
});

test("twitch_lease serializes concurrent Worker reconciles, releases immediately on completion, and never deletes another owner's lease", async () => {
  const { db, fake, release } = await world();
  fake.user("shroud", "1001");
  fake.user("pokimane", "1002");
  await release("alerts", { twitch: { channels: ["shroud"] } });

  let releaseFirstFetch!: () => void;
  const firstFetchGate = new Promise<void>(resolve => { releaseFirstFetch = resolve; });
  let enteredFirstFetch!: () => void;
  const firstFetchEntered = new Promise<void>(resolve => { enteredFirstFetch = resolve; });
  let gatedOnce = false;
  const gatedFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!gatedOnce && url.includes("/helix/users")) {
      gatedOnce = true;
      enteredFirstFetch();
      await firstFetchGate;
    }
    return fake.fetch(input, init);
  };

  const w1 = new Twitch({
    db,
    api: new TwitchApi({ clientId: "client-id", clientSecret: "client-secret", apiBase: "https://api.twitch.test/helix", authBase: "https://id.twitch.test/oauth2", fetch: gatedFetch }),
    node: "cf-worker:uuid-1",
    callbackUrl: CALLBACK,
    eventsubSecret: SECRET,
    dispatch: async () => {},
  });
  const w2 = new Twitch({
    db,
    api: new TwitchApi({ clientId: "client-id", clientSecret: "client-secret", apiBase: "https://api.twitch.test/helix", authBase: "https://id.twitch.test/oauth2", fetch: fake.fetch }),
    node: "cf-worker:uuid-2",
    callbackUrl: CALLBACK,
    eventsubSecret: SECRET,
    dispatch: async () => {},
  });

  // 1) While w1 is actively reconciling, concurrent w2 sees twitch_lease held and returns null.
  const run1 = w1.reconcile({ audit: false });
  await firstFetchEntered;
  assert.equal(await w2.reconcile({ audit: false }), null, "concurrent reconcile on another Worker must stay serialized");

  // 2) Once w1 finishes, twitch_lease is released in finally so follow-triggered w2 runs immediately!
  releaseFirstFetch();
  assert.deepEqual(await run1, { created: 1, deleted: 0, resolved: 1, full: false });
  assert.equal((await db.query("select 1 from twitch_lease where id = 1")).rowCount, 0);

  await release("alerts", { twitch: { channels: ["shroud", "pokimane"] } });
  assert.deepEqual(await w2.reconcile({ audit: false }), { created: 1, deleted: 0, resolved: 1, full: false }, "subsequent unique-owner Worker must not be blocked for 2 minutes");

  // 3) If w1's lease expired and w2 took it over, w1's finally (`where id = 1 and node = $1`) must NOT delete w2's lease!
  let releaseStale!: () => void;
  const staleGate = new Promise<void>(resolve => { releaseStale = resolve; });
  let enteredStale!: () => void;
  const staleEntered = new Promise<void>(resolve => { enteredStale = resolve; });
  let stalePaused = false;
  const staleFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!stalePaused && url.includes("/helix/eventsub/subscriptions")) {
      stalePaused = true;
      enteredStale();
      await staleGate;
    }
    return fake.fetch(input, init);
  };
  const wStale = new Twitch({
    db,
    api: new TwitchApi({ clientId: "client-id", clientSecret: "client-secret", apiBase: "https://api.twitch.test/helix", authBase: "https://id.twitch.test/oauth2", fetch: staleFetch }),
    node: "cf-worker:uuid-stale",
    callbackUrl: CALLBACK,
    eventsubSecret: SECRET,
    dispatch: async () => {},
  });
  const staleRun = wStale.reconcile({ audit: true });
  await staleEntered;
  await db.query("update twitch_lease set node = 'cf-worker:uuid-newer', until = now() + interval '2 minutes' where id = 1");
  releaseStale();
  await staleRun;
  const { rows: [held] } = await db.query<{ node: string }>("select node from twitch_lease where id = 1");
  assert.equal(held?.node, "cf-worker:uuid-newer", "stale Worker finally must not delete another Worker's twitch_lease");
});

test("a notification is one inbox row with an event per bot that hears it; forged, stale and repeated messages run nothing new", async () => {
  const { fake, twitch, dispatched, release } = await world();
  fake.user("shroud", "1001");
  await release("alerts", { twitch: { channels: ["shroud"] } });
  await release("both", { twitch: { channels: ["shroud"], events: ["online", "offline"] } }, "bo");
  await release("other", { twitch: { channels: ["pokimane"] } });
  await twitch.reconcile();
  const online = { subscription: { id: "sub-1", type: "stream.online", status: "enabled", condition: { broadcaster_user_id: "1001" } }, event: { id: "9001", broadcaster_user_id: "1001", broadcaster_user_login: "shroud", broadcaster_user_name: "shroud", type: "live", started_at: "2026-10-29T10:00:00Z" } };
  const response = await twitch.webhook(signed("notification", online, { id: "m-online" }));
  assert.equal(response.status, 204);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]!.key, "twitch:m-online");
  assert.deepEqual(dispatched[0]!.events.map(event => event.bot), ["alerts", "both"]);
  const [event] = dispatched[0]!.events;
  assert.equal(event!.action, "online");
  assert.deepEqual(event!.streamer, { id: "1001", login: "shroud", name: "shroud", url: "https://www.twitch.tv/shroud", avatar: "https://img/shroud.png" });
  assert.equal(event!.stream!.title, "shroud streams");
  assert.equal(event!.stream!.game, "Chess");
  assert.equal(event!.stream!.startedAt, Date.parse("2026-10-29T10:00:00Z"));
  assert.match(event!.stream!.thumbnail, /^https:\/\/static-cdn\.jtvnw\.net\/previews-ttv\/live_user_shroud-1280x720\.jpg\?t=\d+$/);
  // Offline: only the bot that wants it.
  const offline = { subscription: { id: "sub-2", type: "stream.offline", status: "enabled", condition: { broadcaster_user_id: "1001" } }, event: { broadcaster_user_id: "1001", broadcaster_user_login: "shroud", broadcaster_user_name: "shroud" } };
  await twitch.webhook(signed("notification", offline, { id: "m-offline" }));
  assert.deepEqual(dispatched[1]!.events.map(one => [one.bot, one.action, one.stream]), [["both", "offline", undefined]]);
  // Forged (another secret), and stale (Twitch's retries past 10 minutes, or a replay): nothing runs.
  assert.equal((await twitch.webhook(signed("notification", online, { secret: "not-the-secret-123" }))).status, 403);
  assert.equal((await twitch.webhook(signed("notification", online, { at: new Date(Date.now() - 11 * 60_000).toISOString() }))).status, 204);
  assert.equal(dispatched.length, 2);
  assert.equal((await twitch.webhook(new Request(CALLBACK))).status, 405);
});

test("a revocation drops the subscription; a channel that's gone waits for a new lookup, the rest are made again", async () => {
  const { db, fake, twitch, release } = await world();
  fake.user("shroud", "1001");
  fake.user("pokimane", "1002");
  await release("alerts", { twitch: { channels: ["shroud", "pokimane"] } });
  await twitch.reconcile();
  const shroud = fake.subscriptions.find(sub => sub.condition.broadcaster_user_id === "1001")!;
  const poki = fake.subscriptions.find(sub => sub.condition.broadcaster_user_id === "1002")!;
  fake.subscriptions = fake.subscriptions.filter(sub => sub !== shroud && sub !== poki);
  assert.equal((await twitch.webhook(signed("revocation", { subscription: { ...shroud, status: "user_removed" } }))).status, 204);
  assert.equal((await twitch.webhook(signed("revocation", { subscription: { ...poki, status: "notification_failures_exceeded" } }))).status, 204);
  assert.equal((await db.query("select count(*)::int as n from twitch_subscriptions")).rows[0].n, 0);
  fake.users.delete("shroud");
  // pokimane's is made again; shroud's channel is gone until a lookup finds it (a day on).
  assert.deepEqual(await twitch.reconcile(), { created: 1, deleted: 0, resolved: 0, full: false });
  assert.deepEqual(fake.wanted(), ["stream.online:1002"]);
  assert.deepEqual((await twitch.following("alerts")).map(one => [one.login, one.status]), [["pokimane", "pending"], ["shroud", "not_found"]]);
});

test("ctx.twitch.follow and unfollow: the manifest's events, real channels only, and the bot's and its owner's limits", async () => {
  const { twitch, fake, release } = await world({ channelsPerBot: 3, channelsPerOwner: 4 });
  for (const [login, id] of [["a", "1"], ["b", "2"], ["c", "3"], ["d", "4"], ["e", "5"]] as const) fake.user(login, id);
  const manifest: BotManifest = { twitch: { channels: ["a"], events: ["online", "offline"] } };
  await release("ping", manifest);
  await assert.rejects(twitch.follow("ping", {}, "b"), /needs `twitch` in the manifest/);
  assert.deepEqual(await twitch.follow("ping", manifest, "https://twitch.tv/B"), { followed: true });
  assert.deepEqual(await twitch.follow("ping", manifest, "b"), { followed: false });
  assert.deepEqual(await twitch.follow("ping", manifest, "a"), { followed: false });
  await assert.rejects(twitch.follow("ping", manifest, "nobody"), /there's no Twitch channel "nobody"/);
  assert.deepEqual(await twitch.follow("ping", manifest, "c"), { followed: true });
  await assert.rejects(twitch.follow("ping", manifest, "d"), /a bot hears 3 Twitch channels at most, and this one would hear 4/);
  await release("ping2", { twitch: {} });
  assert.deepEqual(await twitch.follow("ping2", { twitch: {} }, "d"), { followed: true });
  await assert.rejects(twitch.follow("ping2", { twitch: {} }, "e"), /one person's bots hear 4 Twitch channels at most together/);
  // Another owner's bot isn't counted with ana's.
  await release("bos", { twitch: { channels: ["e"] } }, "bo");
  // A followed channel takes the manifest's events, and a release keeps it (with the new manifest's).
  assert.deepEqual((await twitch.following("ping")).map(one => [one.login, one.from]), [["a", "manifest"], ["b", "follow"], ["c", "follow"]]);
  await twitch.reconcile();
  assert.ok(fake.wanted().includes("stream.offline:2"));
  await assert.rejects(twitch.unfollow("ping", "a"), /in the manifest's twitch.channels/);
  assert.deepEqual(await twitch.unfollow("ping", "b"), { unfollowed: true });
  assert.deepEqual(await twitch.unfollow("ping", "b"), { unfollowed: false });
  // A release whose manifest would put the bot past its limit is refused, saying why.
  await assert.rejects(release("ping", { twitch: { channels: ["a", "b", "d"] } }), /a bot hears 3 Twitch channels at most, and this one would hear 4 \(its manifest has 3\)/);
});

test("other people's servers and DMs share half of one bot's follows", async () => {
  const { twitch, fake, release } = await world({ channelsPerBot: 4, channelsOthersPerBot: 2 });
  const manifest = { twitch: {} }, others = async () => true;
  for (const [n, login] of ["a", "b", "c", "d", "e"].entries()) fake.user(login, String(n + 1));
  await release("one", manifest);
  await release("two", manifest);
  await twitch.follow("two", manifest, "a", others);
  await twitch.follow("one", manifest, "a", others);
  await twitch.follow("one", manifest, "b", others);
  await assert.rejects(twitch.follow("one", manifest, "c", others), (error: Error) => {
    assert.equal(error.message, "Twitch limit reached for other people (their servers and DMs). For them, a bot hears 2 Twitch channels at most, half of its 4, so the owner's own servers always have room. This follow would make 3. Unfollow some of theirs first.");
    assert.match(error.message, /a bot hears \d+ Twitch channels/);
    assert.match(error.message, /Twitch channels at most/);
    return true;
  });
  for (const login of ["c", "d"]) assert.deepEqual(await twitch.follow("one", manifest, login), { followed: true });
  await assert.rejects(twitch.follow("one", manifest, "e"), /a bot hears 4 Twitch channels at most/);
});

test("other people's servers and DMs share half the owner's follows, even when two bots ask for the last place", async () => {
  const { twitch, fake, release } = await world({ channelsPerBot: 6, channelsOthersPerBot: 3, channelsPerOwner: 6, channelsOthersPerOwner: 3 });
  const manifest = { twitch: {} }, others = async () => true;
  for (const [n, login] of ["a", "b", "c", "d", "e", "f"].entries()) fake.user(login, String(n + 1));
  await release("one", manifest);
  await release("two", manifest);
  await twitch.follow("one", manifest, "a", others);
  await twitch.follow("two", manifest, "a", others);
  const race = await Promise.allSettled(["one", "two"].map(bot => twitch.follow(bot, manifest, "b", others)));
  assert.equal(race.filter(result => result.status === "fulfilled" && result.value.followed).length, 1);
  const refused = race.find(result => result.status === "rejected");
  assert.ok(refused?.status === "rejected");
  assert.equal(refused.reason.message, "Twitch limit reached for other people (their servers and DMs). For them, one person's bots hear 3 Twitch channels at most together, half of the owner's 6, so the owner's own servers always have room. This follow would make 4. Unfollow some of theirs first.");
  assert.match(refused.reason.message, /person's bots hear/);
  assert.match(refused.reason.message, /Twitch channels at most/);

  for (const login of ["c", "d", "e"]) assert.deepEqual(await twitch.follow("one", manifest, login), { followed: true });
  await assert.rejects(twitch.follow("two", manifest, "f"), /one person's bots hear 6 Twitch channels at most together/);
});

test("an owner re-follow or a manifest takes a follow out of other people's share", async () => {
  const { db, twitch, fake, release } = await world({ channelsPerBot: 6, channelsOthersPerBot: 3, channelsPerOwner: 4, channelsOthersPerOwner: 2 });
  const manifest = { twitch: {} }, others = async () => true;
  for (const [n, login] of ["a", "b", "c", "d"].entries()) fake.user(login, String(n + 1));
  await release("one", manifest);
  await twitch.follow("one", manifest, "a", others);
  await twitch.follow("one", manifest, "b", others);
  const failed = async () => { throw new Error("server lookup failed"); };
  await assert.rejects(twitch.follow("one", manifest, "a", failed), /server lookup failed/);
  await assert.rejects(twitch.follow("one", manifest, "c", others), /person's bots hear 2/);
  assert.deepEqual(await twitch.follow("one", manifest, "a"), { followed: false });
  assert.deepEqual(await twitch.follow("one", manifest, "a", others), { followed: false });
  assert.deepEqual(await twitch.follow("one", manifest, "c", others), { followed: true });
  await release("one", { twitch: { channels: ["b"] } });
  assert.deepEqual(await twitch.follow("one", manifest, "b", others), { followed: false });
  assert.deepEqual(await twitch.follow("one", manifest, "d", others), { followed: true });
  assert.deepEqual((await db.query("select login, others, source from twitch_follows order by login")).rows, [
    { login: "a", others: false, source: "dynamic" }, { login: "b", others: false, source: "manifest" },
    { login: "c", others: true, source: "dynamic" }, { login: "d", others: true, source: "dynamic" },
  ]);
});

test("reads: Twitch's answers shaped for bots, cached, at most readsPerMinute calls a bot, and none while Twitch's budget is low", async () => {
  const { twitch, fake } = await world({ readsPerMinute: 4 });
  fake.user("shroud", "1001");
  const channel = await twitch.channel("b1", "shroud");
  assert.deepEqual(channel, {
    id: "1001", login: "shroud", name: "SHROUD", url: "https://www.twitch.tv/shroud", avatar: "https://img/shroud.png", description: "", broadcasterType: "affiliate",
    createdAt: Date.parse("2020-01-01T00:00:00Z"), title: "shroud streams", game: "Chess", tags: ["en"], language: "en",
  });
  assert.equal(await twitch.channel("b1", "nobody"), null);
  const stream = await twitch.stream("b1", "shroud");
  assert.equal(stream!.viewers, 42);
  assert.match(stream!.thumbnail, /^https:\/\/thumb\/live_user_x-1280x720\.jpg\?t=\d+$/);
  // Four calls to Twitch (shroud, his channel, nobody, his stream): cached ones are free, a fifth is refused.
  const helix = () => fake.calls.filter(call => call.includes("/helix/")).length;
  assert.equal(helix(), 4);
  await twitch.channel("b1", "shroud");
  assert.equal(helix(), 4);
  await assert.rejects(twitch.clips("b1", "shroud"), /slow down: a bot can make 4 Twitch reads/);
  // Another bot has its own.
  assert.deepEqual(await twitch.clips("b2", "shroud", { days: 30, limit: 3 }), [{ id: "c1", url: "https://clips.twitch.tv/c1", title: "clutch", creator: "ana", views: 9, createdAt: Date.parse("2026-10-28T00:00:00Z"), thumbnail: "https://thumb/c1.jpg", seconds: 30 }]);
  assert.match(fake.calls.find(call => call.includes("/helix/clips"))!, /first=3/);
  assert.deepEqual((await twitch.videos("b2", "shroud", { type: "archive" }))[0], { id: "v1", url: "https://www.twitch.tv/videos/v1", title: "past", type: "archive", createdAt: Date.parse("2026-10-27T00:00:00Z"), seconds: 3723, views: 5, thumbnail: "https://thumb/v1-1280x720.jpg" });
  await assert.rejects(twitch.videos("b2", "shroud", { type: "live" }), /type is all, archive/);
  await assert.rejects(twitch.clips("b2", "shroud", { limit: 50 }), /limit is a whole number from 1 to 20/);
  // Twitch's budget nearly spent: reads wait (what is cached still answers).
  fake.remaining = 20;
  await twitch.stream("b3", "pokimane").catch(() => {});
  await assert.rejects(twitch.stream("b3", "someone"), /Twitch is busy for camel right now/);
  assert.equal((await twitch.channel("b3", "shroud"))!.login, "shroud");
});

test("a fresh Worker reconciles without listing subscriptions until the hourly audit", async () => {
  const { fake, twitch } = await world();
  const listed = () => fake.calls.filter(call => call.startsWith("GET /helix/eventsub/subscriptions")).length;
  assert.deepEqual(await twitch.reconcile({ audit: false }), { created: 0, deleted: 0, resolved: 0, full: false });
  assert.equal(listed(), 0);
  await twitch.reconcile({ audit: true });
  assert.equal(listed(), 1);
});

test("the hourly audit: Twitch's list is the truth: failed, unwanted and duplicate subscriptions go, a wanted one the table lost comes back", async () => {
  const { db, fake, twitch, release } = await world();
  fake.user("shroud", "1001");
  fake.user("pokimane", "1002");
  await release("alerts", { twitch: { channels: ["shroud", "pokimane"] } });
  const old = new Date(Date.now() - 3600_000).toISOString();
  fake.subscriptions = [
    // Wanted, made before the table knew it: kept and adopted.
    { id: "kept", status: "enabled", type: "stream.online", condition: { broadcaster_user_id: "1001" }, transport: { method: "webhook", callback: CALLBACK }, created_at: old },
    // A second of the same: dropped.
    { id: "dupe", status: "enabled", type: "stream.online", condition: { broadcaster_user_id: "1001" }, transport: { method: "webhook", callback: CALLBACK }, created_at: old },
    // Twitch never got our answer to its challenge: dropped, and made again.
    { id: "failed", status: "webhook_callback_verification_failed", type: "stream.online", condition: { broadcaster_user_id: "1002" }, transport: { method: "webhook", callback: CALLBACK }, created_at: old },
    // Nobody hears it: dropped.
    { id: "unwanted", status: "enabled", type: "stream.offline", condition: { broadcaster_user_id: "1001" }, transport: { method: "webhook", callback: CALLBACK }, created_at: old },
    // Another deploy's (staging's callback): never touched.
    { id: "staging", status: "enabled", type: "stream.online", condition: { broadcaster_user_id: "9" }, transport: { method: "webhook", callback: "https://staging.example/webhooks/twitch" }, created_at: old },
  ];
  await db.query("insert into twitch_subscriptions (id, type, broadcaster_id, status) values ('lost', 'stream.online', '1002', 'enabled')");
  assert.deepEqual(await twitch.reconcile(), { created: 1, deleted: 0, resolved: 2, full: false });
  assert.deepEqual(fake.subscriptions.map(sub => sub.id).sort(), ["kept", "staging", "sub-1"]);
  assert.deepEqual((await db.query("select id, type, broadcaster_id from twitch_subscriptions order by broadcaster_id")).rows, [
    { id: "kept", type: "stream.online", broadcaster_id: "1001" }, { id: "sub-1", type: "stream.online", broadcaster_id: "1002" },
  ]);
});

test("Twitch's app budget of subscriptions used up: the pass stops and says so", async () => {
  const { fake, twitch, release } = await world();
  fake.user("shroud", "1001");
  fake.user("pokimane", "1002");
  await release("alerts", { twitch: { channels: ["shroud", "pokimane"] } });
  fake.full = true;
  assert.deepEqual(await twitch.reconcile(), { created: 0, deleted: 0, resolved: 2, full: true });
  assert.equal(fake.calls.filter(call => call.startsWith("POST /helix/eventsub")).length, 1);
});

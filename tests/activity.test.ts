import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { Activities, ACTIVITY_EXCHANGES_IN_FLIGHT, ACTIVITY_REFUSED_CODES_PER_MINUTE, RefusedCodes, sweepActivities } from "../src/api/activity.ts";
import { createApi } from "../src/api/api.ts";
import { Auth } from "../src/api/auth.ts";
import type { Bots } from "../src/api/bots.ts";
import type { Builder } from "../src/api/builder.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { ApiError } from "../src/api/http.ts";
import { compilePages } from "../src/api/pages.ts";
import { Bans } from "../src/app/bans.ts";
import { createActivityLaunch } from "../src/discord/activity-launch.ts";
import { CommandType, InteractionType, type RawInteraction } from "../src/discord/api.ts";
import { AppUnavailable, DiscordApps } from "../src/discord/apps.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { CLASS_ACTOR_MAX, CLASS_INVALID_MAX, discordRoom, noteDiscordResponse, resetDiscordGuard, takeDiscordResponses } from "../src/discord/invalid-requests.ts";
import { DiscordApiError, type DiscordRest } from "../src/discord/rest.ts";
import { LocalTokenVault } from "../src/discord/vault.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { ACTIVITY_MINE_MAX, type ActivitySessionResponse } from "../src/shared/activity.ts";
import type { BotManifest, PageEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001", OWN = "500000000000000002", UNKNOWN = "500000000000000003";
const G = "100000000000000001", SINGLE = "100000000000000002", EMPTY = "100000000000000003", ELSE = "100000000000000004";
const CHANNEL = "200000000000000001", OTHER_CHANNEL = "200000000000000002";
const OWNER = "300000000000000001", MEMBER = "300000000000000002", JOINER = "300000000000000003";
const ALPHA = "b0000000000000002", ZEBRA = "b0000000000000001", ADMIN = "b0000000000000003";
const OWN_BOT = "b0000000000000004", OTHER = "b0000000000000005";
const alphaBot = { id: ALPHA, name: "Alpha", avatarUrl: null, avatarEmoji: "🦊", avatarColor: "#884422", rights: "member" };
const origin = "https://example.test", apiBase = "https://discord.example.test/api/v10", now = Date.parse("2026-11-20T12:00:12Z");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const data = { version: 1, fetches: [{ name: "rows", args: {} }] };
const call = { version: 1, id: "member-join-1", method: "join", args: {} };
const appError = { stage: "render", reason: "error", page: "bot" };
const pages: Array<[string, unknown?]> = [["/pages"], ["/pages/index"], ["/pages/data", data], ["/pages/call", call]];
const pickerLists = {
  channels: [{ id: CHANNEL, name: "general", kind: "text" as const, category: null }],
  threads: [{ id: OTHER_CHANNEL, name: "Introductions", parent: CHANNEL }],
  roles: [{ id: "400000000000000001", name: "Helper", color: 0x884422 }],
  emojis: [{ id: "600000000000000001", name: "wave", animated: true }],
  members: [{ id: JOINER, name: "Jo", username: "joiner", avatar: null }],
};
type PickerKind = keyof typeof pickerLists;
const pickerKinds = Object.keys(pickerLists) as PickerKind[];
const pickerPath = (kind: PickerKind, guild = G, bot = ALPHA, q = "Jo") =>
  `/servers/${guild}/bots/${bot}/${kind}` + (kind === "members" ? `?q=${encodeURIComponent(q)}` : "");
const pickerRoutes: Array<[string]> = pickerKinds.map(kind => [pickerPath(kind)]);
const routes: Array<[string, unknown?]> = [["/bots"], ["/bot", { bot: ALPHA }], ...pages, ...pickerRoutes];
const image = (key = "") => `/pages/img?u=https://other.example.test/p.png&k=${key}`;
type Answer = { status: number; value: any; retry: string | null };
function fails(answer: Answer, status: number, code: string, words?: string) {
  assert.equal(answer.status, status);
  assert.equal(answer.value.error.code, code);
  if (words) assert.equal(answer.value.error.message, words);
}
const badCode = (r: Answer) => fails(r, 401, "activity_code", "Couldn't sign you in through Discord. Open it again.");
const wrongInstance = (r: Answer) => fails(r, 403, "activity_instance", "You're not in this Activity. Open it again.");
const unauthenticated = (r: Answer) => fails(r, 401, "unauthenticated", "Open this again in Discord.");

test("a full refusal map forgets the oldest address to admit the next one", () => {
  const codes = new RefusedCodes(2);
  for (let i = 0; i < 20; i++) {
    assert.ok(codes.reserve("192.0.2.1", now));
    assert.ok(codes.reserve("192.0.2.2", now));
  }
  assert.equal(codes.reserve("192.0.2.1", now), false);
  assert.ok(codes.reserve("192.0.2.3", now));
  assert.equal(codes.reserve("192.0.2.2", now), false);
  assert.ok(codes.reserve("192.0.2.1", now));
});

test("a late refund leaves the new minute's reservations alone", () => {
  const codes = new RefusedCodes(), ip = "192.0.2.1", next = now + 60_000;
  assert.ok(codes.reserve(ip, now));
  for (let i = 0; i < 20; i++) assert.ok(codes.reserve(ip, next));
  codes.refund(ip, now);
  assert.equal(codes.reserve(ip, next), false);
});

test("Discord Activity sessions, bot selection and page routes", async t => {
  const { pool } = await testDatabase({ now: new Date(now) }), db = pool();
  const vault = new LocalTokenVault(randomBytes(32));
  const secret = randomBytes(32).toString("hex"), ownSecret = randomBytes(32).toString("hex");
  const ownSealed = await vault.seal(`${OWN}:client-secret`, ownSecret);
  const apps = new DiscordApps({ db, vault, publicUrl: origin, sharedApplicationId: APP });
  const manifest: BotManifest = { storage: "server", ui: { data: { rows: { access: "member", input: { type: "object" } } },
    methods: { join: { access: "member", input: { type: "object" } } } } };
  const compiled = compilePages({
    "ui/index.tsx": 'import { Page, Text, Button, bot } from "@camel/ui"; export default <Page title="Members" access="member"><Text>{bot.data("rows")}</Text><Button label="Join" action={bot.method("join")} /></Page>;',
    "ui/admin.tsx": 'import { Page, Text } from "@camel/ui"; export default <Page title="Admin" access="guildAdmin"><Text>Admin</Text></Page>;',
    "ui/img.tsx": 'import { Page, Text } from "@camel/ui"; export default <Page title="Pictures" access="member"><Text>Pictures</Text></Page>;',
  }, manifest);
  assert.deepEqual(compiled.problems, []);
  await db.query("insert into users (id, name) values ($1, 'Owner'), ($2, 'Member'), ($3, 'Joiner')", [OWNER, MEMBER, JOINER]);
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, avatar, public_key, token, status, client_secret)
    values ($1,$3,$1,'Shared',null,'test','test','ready',null), ($2,$3,$2,'Own','bot-avatar','test','test','ready',$4)`, [APP, OWN, OWNER, ownSealed]);
  await db.query("insert into app_guilds (app, guild, name, installed, owner_id) values ($1,$2,'Installed own server',true,$3)", [OWN, G, OWNER]);
  for (const guild of [G, SINGLE, EMPTY, ELSE]) await db.query("insert into discord_guilds (guild, name, installed) values ($1,'Installed server',true)", [guild]);
  for (const [bot, name, installations] of [
    [ZEBRA, "Zebra", [G]], [ALPHA, "Alpha", [G, SINGLE]], [ADMIN, "Staff", [G, EMPTY]],
    [OWN_BOT, "Own bot", [G]], [OTHER, "Elsewhere", [ELSE]],
  ] as const) {
    await db.query("insert into discord_bots (bot, name, app) values ($1,$2,$3)", [bot, name, bot === OWN_BOT ? OWN : null]);
    await db.query("insert into app_bots (bot, owner) values ($1,$2)", [bot, OWNER]);
    const trees = bot === ADMIN ? compiled.pages.filter(p => p.id === "admin") : compiled.pages;
    await db.query("insert into bot_versions (bot, version, script, manifest, pages) values ($1,1,'',$2,$3)", [bot, JSON.stringify(manifest), JSON.stringify(trees)]);
    await db.query("insert into bot_releases (bot, version) values ($1,1)", [bot]);
    for (const guild of installations) await db.query("insert into discord_bindings (bot, guild) values ($1,$2)", [bot, guild]);
  }
  await db.query("update app_bots set avatar_emoji = $2, avatar_color = $3 where bot = $1", [ALPHA, alphaBot.avatarEmoji, alphaBot.avatarColor]);
  t.beforeEach(async () => {
    await db.query("truncate activity_launches, activity_sessions, activity_instances");
    await db.query("update discord_apps set status = 'ready', activity_seen_at = null, client_secret = case when application_id = $1 then $2 end", [OWN, ownSealed]);
  });
  t.afterEach(() => { resetDiscordGuard(); takeDiscordResponses(); });

  function fixture(options: { pagesEnabled?: boolean; activity?: boolean; access?: boolean; builder?: Builder } = {}) {
    const people = [MEMBER, JOINER, OWNER].map(id => ({
      id, code: randomBytes(20).toString("hex"), ownCode: randomBytes(20).toString("hex"),
      token: randomBytes(24).toString("hex"), revoked: false, name: `Display ${id.slice(-1)}`,
      guilds: [G, SINGLE, EMPTY, ELSE].map(id => ({ id, name: "Viewer's server", icon: "guild-icon", permissions: "0" })),
    }));
    const instance = (app = APP, id = "voice:1", guild: string | null = G) => ({ application_id: app, instance_id: id, launch_id: "launch",
      location: { id: CHANNEL, kind: guild === null ? "pc" : "gc", channel_id: CHANNEL, ...(guild === null ? {} : { guild_id: guild }) },
      users: people.map(p => p.id) });
    const instances = new Map<string, ReturnType<typeof instance>>();
    function place(app = APP, id = "voice:1", guild: string | null = G) {
      const answer = instance(app, id, guild);
      instances.set(`${app}/${id}`, answer);
      return answer;
    }
    place(); place(OWN);
    const state = { now, exchanges: 0, instanceReads: 0, guildReads: 0, meReads: 0, cookies: 0, scope: "identify guilds", expires: 7200,
      guildFailure: null as ApiError | null, instanceFailure: null as Error | null, instanceWait: null as Promise<void> | null,
      exchangeReply: null as (() => Response | Promise<Response>) | null,
      beforeAuthorize: null as (() => Promise<unknown>) | null,
      builds: [] as Array<{ bot: string; guild: string | null; preview: boolean }>, runs: [] as PageEvent[], wait: 0 };
    let authorize!: Parameters<Bots["setPageAuthorizer"]>[0];
    const bots = {
      setPageAuthorizer(fn: typeof authorize) { authorize = fn; }, pageRevision: async () => ({ version: 1 }),
      pageBuild: async (_user: string, bot: string, preview: boolean, guild: string | null) => {
        state.builds.push({ bot, guild, preview });
        return { version: 1, manifest, pages: bot === ADMIN ? compiled.pages.filter(p => p.id === "admin") : compiled.pages, config: {}, guild: { id: guild, name: "Server" } };
      },
      runPage: async (bot: string, user: string, _build: unknown, event: PageEvent) => {
        assert.equal(bot, event.bot); assert.equal(user, event.call.user.id);
        state.runs.push(event);
        await state.beforeAuthorize?.();
        await authorize(event, state.wait);
        return { ok: true, result: event.op === "method" ? "joined" : "rows" };
      },
    } as unknown as Bots;
    const calls: Array<[kind: PickerKind, guild: string, bot: string, q?: string]> = [];
    const targets = {
      calls,
      async configChannels(guild: string, bot: string) { calls.push(["channels", guild, bot]); return pickerLists.channels; },
      async configThreads(guild: string, bot: string) { calls.push(["threads", guild, bot]); return pickerLists.threads; },
      async configRoles(guild: string, bot: string) { calls.push(["roles", guild, bot]); return pickerLists.roles; },
      async pickerEmojis(guild: string, bot: string) { calls.push(["emojis", guild, bot]); return pickerLists.emojis; },
      async configMembers(guild: string, bot: string, q: string) { calls.push(["members", guild, bot, q]); return pickerLists.members; },
      async checkLiveConfigTargets() {},
    };
    const auth = Object.assign(new Auth({ db, publicUrl: origin, clientId: APP, clientSecret: secret, sessionSecret: secret, apiBase }), {
      session: async () => { state.cookies++; return { id: "web-session", user: { id: MEMBER, name: people[0].name, avatarUrl: null } }; },
      accessToken: async () => people[0].token,
      discord: async (token: string, path: string, options?: Parameters<Auth["discord"]>[2]) => {
        const person = people.find(p => p.token === token);
        assert.ok(person);
        if (path === "/users/@me") {
          assert.ok(options?.issued);
          assert.equal(options.issued.who, "activity-exchange");
          assert.ok(options.issued.actor === null || options.issued.actor === OWN);
          state.meReads++;
          return { id: person.id, username: "username", global_name: person.name, avatar: "person-avatar", locale: "fr" };
        }
        assert.equal(path, "/users/@me/guilds"); state.guildReads++;
        assert.deepEqual(options, { actor: person.id });
        if (person.revoked) throw new ApiError(401, "unauthenticated", "Discord no longer accepts this sign-in: sign in again");
        if (state.guildFailure) throw state.guildFailure;
        return structuredClone(person.guilds);
      },
    });
    const api = createApi({ publicUrl: origin, bots, auth, apps, builder: options.builder, publicLinks: { page: async () => ({ bot: ALPHA }) }, now: () => state.now, discord: { clientId: APP, clientSecret: secret, apiBase },
      pagesEnabled: options.pagesEnabled, pageImageHost: "images.example.test", guildAccess: options.access === false ? undefined : new GuildAccess({ db, auth, targets }),
      activity: options.activity === false ? undefined : { db, vault, secret,
        fetch: async (url: string, init: RequestInit) => {
          state.exchanges++;
          assert.equal(String(url), apiBase + "/oauth2/token"); assert.equal(init.method, "POST");
          assert.equal(new Headers(init.headers).get("content-type"), "application/x-www-form-urlencoded");
          assert.ok(init.body instanceof URLSearchParams);
          const form = init.body;
          assert.deepEqual([...form.keys()].sort(), ["client_id", "client_secret", "code", "grant_type"]);
          assert.equal(form.get("grant_type"), "authorization_code");
          const app = form.get("client_id");
          assert.ok(app === APP || app === OWN);
          assert.ok(form.get("client_secret") === (app === APP ? secret : ownSecret));
          const code = form.get("code");
          const person = people.find(p => p.code === code || p.ownCode === code);
          if (!person) return Response.json({ error: "invalid_grant" }, { status: 400 });
          assert.ok(code === (app === OWN ? person.ownCode : person.code));
          if (state.exchangeReply) return state.exchangeReply();
          return Response.json({ access_token: person.token, expires_in: state.expires, scope: state.scope });
        },
        rest: async (app: string) => ({ request: async (method: string, path: string) => {
          state.instanceReads++;
          assert.equal(method, "GET"); const prefix = `/applications/${app}/activity-instances/`;
          assert.ok(path.startsWith(prefix));
          if (state.instanceWait) await state.instanceWait;
          if (state.instanceFailure) throw state.instanceFailure;
          const answer = instances.get(`${app}/${path.slice(prefix.length)}`);
          if (!answer) throw new DiscordApiError(method, path, 404, {});
          return structuredClone(answer);
        } }),
      },
    } as any);
    async function request(path: string, input?: unknown, session?: string, headers: Record<string, string> = {}): Promise<Answer> {
      const response = await api(new Request(origin + (path.startsWith("/api/") ? path : "/activity/api" + path), {
        method: input === undefined ? "GET" : "POST", body: input === undefined ? undefined : JSON.stringify(input),
        headers: { "content-type": "application/json", cookie: "session=web-session", origin: "https://500000000000000001.discordsays.com",
          ...(session ? { authorization: `Bearer ${session}` } : {}), ...headers },
      }));
      assert.ok(response);
      return { status: response.status, value: response.status === 204 ? null : await response.json(), retry: response.headers.get("retry-after") };
    }
    function start(app = APP, id = "voice:1", user = MEMBER) {
      const person = people.find(p => p.id === user)!;
      return request("/session", { app, instance: id, code: app === OWN ? person.ownCode : person.code });
    }
    async function open(app = APP, id = "voice:1", user = MEMBER): Promise<ActivitySessionResponse> {
      const result = await start(app, id, user);
      assert.equal(result.status, 200, result.value.error?.code);
      return result.value;
    }
    return { state, people, targets, instances, place, start, open, request, authorize: (e: PageEvent, ms: number) => authorize(e, ms) };
  }
  const press = (bot: string, options: { channel?: string; user?: string; age?: number; guild?: string; app?: string } = {}) =>
    db.query(`insert into activity_launches (app, guild, channel, user_id, bot, page, at)
      values ($1,$2,$3,$4,$5,'img',now() - $6 * interval '1 minute')`, [options.app ?? APP, options.guild ?? G, options.channel ?? CHANNEL, options.user ?? MEMBER, bot, options.age ?? 0]);
  const joined = (bot: string, page: string | null) => db.query("insert into activity_instances (app, instance, bot, page, guild, channel, set_by) values ($1,'voice:1',$2,$3,$4,$5,$6)", [APP, bot, page, G, CHANNEL, JOINER]);
  const instances = async () => (await db.query("select app, bot, page, set_by from activity_instances order by app, instance")).rows;
  async function openPickerAsManager(f: ReturnType<typeof fixture>) {
    f.people.find(person => person.id === JOINER)!.guilds.find(guild => guild.id === G)!.permissions = "32";
    await press(ALPHA, { user: JOINER });
    const session = await f.open(APP, "voice:1", JOINER);
    assert.equal(session.bot?.id, ALPHA);
    return session.session;
  }

  for (const kind of ["unknown", "not ready", "no secret"]) await t.test(`a wrong app (${kind}) is refused before exchange`, async () => {
    const f = fixture();
    if (kind === "not ready") await db.query("update discord_apps set status = 'needs_token' where application_id = $1", [OWN]);
    if (kind === "no secret") await apps.dropClientSecret(OWN);
    badCode(await f.start(kind === "unknown" ? UNKNOWN : OWN));
    assert.equal(f.state.exchanges, 0); assert.equal(f.state.instanceReads, 0);
  });
  await t.test("a spent code cannot open a session", async () => {
    const f = fixture();
    badCode(await f.request("/session", { app: APP, code: randomBytes(15).toString("hex"), instance: "voice:1" }));
    f.state.exchangeReply = () => new Response(null, { status: 403 });
    badCode(await f.start());
    assert.equal(f.state.exchanges, 2);
    assert.equal(f.state.meReads, 0);
  });
  for (const scope of ["identify", "guilds", "identify guilds.members.read"]) await t.test(`insufficient scopes (${scope}) stop before the user read`, async () => {
    const f = fixture(); f.state.scope = scope;
    fails(await f.start(), 403, "activity_scopes"); assert.equal(f.state.meReads, 0);
  });
  for (const kind of ["missing", "another app", "another instance", "no participant"]) await t.test(`the instance is refused when Discord says ${kind}`, async () => {
    const f = fixture(), place = f.place();
    if (kind === "missing") f.instances.clear();
    if (kind === "another app") place.application_id = OWN;
    if (kind === "another instance") place.instance_id = "other";
    if (kind === "no participant") place.users = [JOINER];
    wrongInstance(await f.start()); assert.equal(f.state.guildReads, 0);
    if (kind !== "missing") {
      f.place();
      assert.equal((await f.start()).status, 200); assert.equal(f.state.instanceReads, 2);
    }
  });
  await t.test("a dot segment cannot redirect the bot's instance request", async () => {
    const f = fixture();
    for (const id of [".", ".."]) wrongInstance(await f.start(APP, id));
    assert.equal(f.state.instanceReads, 0);
  });
  await t.test("invalid_client clears an own secret and reports a shared configuration failure", async () => {
    const f = fixture();
    f.state.exchangeReply = () => Response.json({ error: "invalid_client" }, { status: 401 });
    badCode(await f.start(OWN)); assert.ok(!await apps.clientSecret(OWN));
    const unavailable = await f.start();
    fails(unavailable, 503, "discord_unavailable"); assert.equal(unavailable.retry, "5");
  });
  await t.test("a token endpoint 429 holds every app before decryption until Discord's wait ends", async t => {
    t.mock.method(console, "log", () => {});
    const f = fixture();
    const secrets = t.mock.method(apps, "clientSecret");
    takeDiscordResponses();
    f.state.exchangeReply = () => Response.json({ retry_after: 3.1 }, { status: 429 });
    const limited = await f.start(OWN); fails(limited, 429, "rate_limited"); assert.equal(limited.retry, "4");
    f.state.exchangeReply = null;
    for (const app of [OWN, APP]) {
      const held = await f.start(app); fails(held, 429, "rate_limited"); assert.equal(held.retry, "4");
    }
    assert.equal(secrets.mock.callCount(), 1); assert.equal(f.state.exchanges, 1);
    f.state.now += 3100;
    assert.equal((await f.start(APP)).status, 200); assert.equal(f.state.exchanges, 2);
    const counts = takeDiscordResponses();
    assert.equal(counts.responses, 2); assert.equal(counts.limited, 1);
    assert.deepEqual(counts.routes, { "POST /oauth2/token": 1 });

    // The 429, the two local holds and the 2xx all left the address its full allowance.
    f.state.exchangeReply = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    for (let i = 0; i < 20; i++) badCode(await f.start());
    fails(await f.start(), 429, "activity_busy");
  });
  await t.test("a missing own secret, outages and timeouts leave the address its full allowance", async t => {
    t.mock.method(console, "log", () => {});
    t.mock.method(apps, "clientSecret", async () => null);
    const f = fixture();
    badCode(await f.start(OWN));
    assert.equal(f.state.exchanges, 0);
    f.state.exchangeReply = () => new Response(null, { status: 503 });
    for (let i = 0; i < 25; i++) fails(await f.start(), 503, "discord_unavailable");
    f.state.exchangeReply = () => { throw new DOMException("Timed out", "TimeoutError"); };
    for (let i = 0; i < 25; i++) fails(await f.start(), 503, "discord_unavailable");
    assert.equal(f.state.exchanges, 50);
    f.state.exchangeReply = () => new Response(null, { status: 400 });
    for (let i = 0; i < 20; i++) badCode(await f.start());
    fails(await f.start(), 429, "activity_busy");
    assert.equal(f.state.exchanges, 70);
  });
  await t.test("OAuth waits, bad JSON and outages give bounded retry answers", async () => {
    const g = fixture();
    g.state.exchangeReply = () => new Response(null, { status: 429, headers: { "retry-after": "9" } });
    assert.equal((await g.start()).retry, "9");
    const h = fixture();
    h.state.exchangeReply = () => new Response(null, { status: 429, headers: { "retry-after": "3600" } });
    assert.equal((await h.start()).retry, "60", "a hold lasts at most a minute");
    for (const reply of [() => new Response("{"), () => Response.json({}, { status: 502 }), () => { throw new Error("network"); }]) {
      const f = fixture();
      f.state.exchangeReply = reply;
      const answer = await f.start(); fails(answer, 503, "discord_unavailable"); assert.equal(answer.retry, "5");
    }
  });
  await t.test("instance failures fail closed and an own app can stop being ready", async () => {
    const f = fixture(); f.state.instanceFailure = new DiscordApiError("GET", "/instance", 429, {});
    const answer = await f.start(); fails(answer, 503, "discord_unavailable"); assert.equal(answer.retry, "5");
    f.state.instanceFailure = new AppUnavailable(OWN, "disabled"); badCode(await f.start(OWN));
  });
  await t.test("a DM opens without sealing a token or storing a session", async t => {
    const f = fixture(); f.place(OWN, "dm", null);
    const seal = t.mock.method(vault, "seal");
    const r = await f.request("/session", { app: OWN, instance: "dm", code: f.people[0].ownCode, guild: G, channel: OTHER_CHANNEL, bot: ALPHA });
    assert.equal(r.status, 200); assert.equal(r.value.guild, null); assert.equal(r.value.bot, null); assert.equal(r.value.empty, "dm");
    assert.equal(r.value.noBots, null);
    assert.equal(r.value.user.id, MEMBER); assert.ok(r.value.accessToken === f.people[0].token);
    assert.ok(/^[a-f0-9]{64}$/.test(r.value.session)); assert.equal(r.value.expiresAt, new Date(now + 3600_000).toISOString());
    assert.equal(seal.mock.callCount(), 0);
    assert.equal((await db.query("select 1 from activity_sessions")).rowCount, 0);
    assert.equal((await db.query("select 1 from discord_apps where application_id = $1 and activity_seen_at is not null", [OWN])).rowCount, 1);
    for (const [path, input] of routes) unauthenticated(await f.request(path, input, r.value.session));
    assert.deepEqual(f.targets.calls, []);
    assert.equal(f.state.guildReads, 0); assert.deepEqual(await instances(), []);
  });
  await t.test("a press wins over an existing instance and never replaces the first choice", async () => {
    const f = fixture(); await joined(ZEBRA, "index"); await press(ALPHA);
    const first = await f.open(); assert.deepEqual(first.bot, alphaBot); assert.equal(first.page, "img");
    const joiner = await f.open(APP, "voice:1", JOINER); assert.equal(joiner.bot?.id, ZEBRA); assert.equal(joiner.page, "index");
    assert.deepEqual(await instances(), [{ app: APP, bot: ZEBRA, page: "index", set_by: JOINER }]);
  });
  for (const [label, settings] of [["expired", { age: 6 }], ["another channel", { channel: OTHER_CHANNEL }], ["another user", { user: JOINER }],
    ["another server", { guild: ELSE }], ["another app", { app: OWN }]] as const) await t.test(`a press for ${label} is ignored`, async () => {
    const f = fixture(); await joined(ZEBRA, "index"); await press(ALPHA, settings);
    const session = await f.open(); assert.equal(session.bot?.id, ZEBRA); assert.equal(session.page, "index");
  });
  await t.test("an inaccessible latest press skips to the instance", async () => {
    const f = fixture(); await joined(ZEBRA, "index"); await press(ALPHA, { age: 1 }); await press(ADMIN);
    const session = await f.open(); assert.equal(session.bot?.id, ZEBRA); assert.equal(session.page, "index");
  });
  await t.test("a first press sets the bot and page for joiners", async () => {
    const f = fixture(); await press(ZEBRA);
    const session = await f.open(); assert.equal(session.bot?.id, ZEBRA); assert.equal(session.page, "img");
    assert.deepEqual(await instances(), [{ app: APP, bot: ZEBRA, page: "img", set_by: MEMBER }]);
    await press(ALPHA, { user: JOINER });
    assert.equal((await f.open(APP, "voice:1", JOINER)).bot?.id, ALPHA);
    assert.deepEqual(await instances(), [{ app: APP, bot: ZEBRA, page: "img", set_by: MEMBER }]);
  });
  await t.test("a press the interactions endpoint answers records its app's real id, and the next session opens that bot and page", async t => {
    t.mock.method(console, "log", () => {});
    t.after(async () => { await db.query("update discord_apps set entry_point_command = null where application_id = $1", [OWN]); });
    // src/discord/activity-launch.ts as node.ts makes it: the shared app is config.discord.applicationId, as the session's clientId.
    const directory = new MemoryBotDirectory();
    for (const [id, name] of [[ZEBRA, "zebra"], [ALPHA, "alpha"]] as const) {
      await directory.createBot({ id, name });
      await directory.bind(id, G, [CHANNEL]);
    }
    const rest = { get: async (path: string) => {
      assert.equal(path, `/applications/${APP}/commands`);
      return [{ type: CommandType.PRIMARY_ENTRY_POINT }];
    } } as unknown as DiscordRest;
    const launch = createActivityLaunch({ db, rest, directory, sharedApp: APP, publicUrl: origin });
    const pressed = (app: string, button: string): RawInteraction => ({
      id: "600000000000000001", application_id: app, type: InteractionType.MESSAGE_COMPONENT, token: "t", guild_id: G, channel_id: CHANNEL,
      member: { user: { id: MEMBER, username: "member" } }, data: { component_type: 2, custom_id: button },
    });
    const launched = async (response: Response | null) => assert.deepEqual(await response?.json(), { type: 12 });
    const launches = async () => (await db.query("select app, bot, page from activity_launches order by app")).rows;

    // Two bots in the server: without the press, this member gets the picker.
    await launched(await launch.shared(pressed(APP, `act:${ALPHA}:img`)));
    assert.deepEqual(await launches(), [{ app: APP, bot: ALPHA, page: "img" }]);
    const f = fixture(), shared = await f.open();
    assert.deepEqual(shared.bot, alphaBot); assert.equal(shared.page, "img");
    assert.deepEqual(await instances(), [{ app: APP, bot: ALPHA, page: "img", set_by: MEMBER }]);

    // An own app's press: its page, not the own app's default first page.
    await db.query("update discord_apps set entry_point_command = 'Launch' where application_id = $1", [OWN]);
    await launched(await launch.own(pressed(OWN, `act:${OWN_BOT}:index`), { id: OWN, bot: { id: OWN_BOT, name: "own-bot", app: OWN } }));
    assert.deepEqual(await launches(), [{ app: APP, bot: ALPHA, page: "img" }, { app: OWN, bot: OWN_BOT, page: "index" }]);
    const own = await f.open(OWN);
    assert.equal(own.bot?.id, OWN_BOT); assert.equal(own.page, "index");
  });
  await t.test("an own app settles on its one bot and its Discord avatar", async () => {
    const f = fixture(), r = await f.open(OWN);
    assert.deepEqual(r.bot, { id: OWN_BOT, name: "Own bot", avatarUrl: `https://cdn.discordapp.com/avatars/${OWN}/bot-avatar.png?size=256`,
      avatarEmoji: "🤖", avatarColor: null, rights: "member" });
    assert.equal(r.page, null); assert.deepEqual(await instances(), [{ app: OWN, bot: OWN_BOT, page: null, set_by: MEMBER }]);
    assert.deepEqual((await f.request("/bots", undefined, r.session)).value.bots, [r.bot]);
  });
  await t.test("an inaccessible instance bot is skipped and a single openable bot settles", async () => {
    const f = fixture(); f.place(APP, "voice:1", SINGLE);
    await joined(OTHER, "img");
    const r = await f.open(); assert.equal(r.bot?.id, ALPHA); assert.equal(r.page, null); assert.equal(r.empty, null);
    assert.equal(r.noBots, null);
    f.place(APP, "new", SINGLE); await f.open(APP, "new");
    assert.ok((await instances()).some(row => row.bot === ALPHA && row.page === null && row.set_by === MEMBER));
  });
  await t.test("two openable bots give a sorted picker and page reads wait for a choice", async () => {
    const f = fixture(), r = await f.open(); assert.equal(r.bot, null); assert.equal(r.empty, null);
    assert.equal(r.noBots, null);
    const list = await f.request("/bots", undefined, r.session);
    assert.deepEqual(list.value.bots, [alphaBot, { id: ZEBRA, name: "Zebra", avatarUrl: null, avatarEmoji: "🤖", avatarColor: null, rights: "member" }]);
    for (const [path, input] of [...pages, ...pickerRoutes]) fails(await f.request(path, input, r.session), 409, "activity_no_bot", "Pick a bot first.");
    assert.deepEqual(f.targets.calls, []);
    assert.deepEqual(await instances(), []);
  });
  await t.test("no released member page gives no_bots", async () => {
    const f = fixture(); f.place(APP, "empty", EMPTY);
    const r = await f.open(APP, "empty"); assert.equal(r.bot, null); assert.equal(r.empty, "no_bots");
    assert.deepEqual(r.noBots, { manages: false, mine: [] });
    assert.deepEqual((await f.request("/bots", undefined, r.session)).value, { bots: [] });
  });
  await t.test("a missing guild entry or failed guild read gives no management rights", async () => {
    const f = fixture(); f.place(APP, "empty", "100000000000000005");
    f.people[0].guilds[0].permissions = "32";
    assert.deepEqual((await f.open(APP, "empty")).noBots, { manages: false, mine: [] });
    f.state.guildFailure = new ApiError(503, "discord_unavailable", "Discord is unavailable", undefined, 5);
    assert.deepEqual((await f.open(APP, "empty")).noBots, { manages: false, mine: [] });
  });
  await t.test("only the owner and editor see their own app's bot without a page", async t => {
    const f = fixture();
    await db.query("insert into bot_versions (bot, version, script, manifest) values ($1,3,'','{}')", [OWN_BOT]);
    t.after(async () => {
      await db.query("update bot_releases set version = 1 where bot = $1", [OWN_BOT]);
      await db.query("delete from bot_versions where bot = $1 and version = 3", [OWN_BOT]);
      await db.query("delete from bot_shares where bot = $1", [OWN_BOT]);
    });
    await db.query("update bot_releases set version = 3 where bot = $1", [OWN_BOT]);
    await db.query("insert into bot_shares (bot) values ($1)", [OWN_BOT]);
    await db.query("insert into bot_collaborators (bot, person) values ($1,$2)", [OWN_BOT, JOINER]);

    f.people[0].guilds.find(guild => guild.id === G)!.permissions = "32";
    const manager = await f.open(OWN);
    assert.equal(manager.empty, "no_bots"); assert.deepEqual(manager.noBots, { manages: true, mine: [] });
    assert.equal(f.state.guildReads, 1);
    for (const user of [OWNER, JOINER]) {
      const r = await f.open(OWN, "voice:1", user);
      assert.equal(r.empty, "no_bots"); assert.equal(r.bot, null);
      assert.deepEqual(r.noBots, { manages: false, mine: [{ id: OWN_BOT, name: "Own bot", rights: "owner",
        avatarUrl: `https://cdn.discordapp.com/avatars/${OWN}/bot-avatar.png?size=256`, avatarEmoji: "🤖", avatarColor: null }] });
      assert.deepEqual((await f.request("/bots", undefined, r.session)).value, { bots: [] });
      fails(await f.request("/bot", { bot: OWN_BOT }, r.session), 403, "page_forbidden");
    }
  });
  await t.test("unreleased bots are capped after sorting and counted in the session log", async t => {
    const lines: string[] = []; t.mock.method(console, "log", (line: string) => lines.push(line));
    const f = fixture(); f.place(APP, "empty", EMPTY);
    const drafts = Array.from({ length: ACTIVITY_MINE_MAX + 1 }, (_, i) => ({
      id: `draft-${i}`, name: `Draft ${String(ACTIVITY_MINE_MAX - i).padStart(2, "0")}`,
    }));
    const ids = drafts.map(bot => bot.id);
    t.after(async () => {
      await db.query("delete from discord_bots where bot = any($1)", [ids]);
      await db.query("delete from app_bots where bot = any($1)", [ids]);
    });
    for (const { id, name } of drafts) {
      await db.query("insert into discord_bots (bot, name) values ($1,$2)", [id, name]);
      await db.query("insert into app_bots (bot, owner) values ($1,$2)", [id, MEMBER]);
      await db.query("insert into discord_bindings (bot, guild) values ($1,$2)", [id, EMPTY]);
    }
    const r = await f.open(APP, "empty");
    assert.equal(r.empty, "no_bots");
    assert.deepEqual(r.noBots?.mine.map(bot => bot.name), drafts.map(bot => bot.name).reverse().slice(0, ACTIVITY_MINE_MAX));
    const started = lines.map(line => JSON.parse(line)).find(l => l.type === "activity_session_started");
    assert.deepEqual(started, { type: "activity_session_started", app: APP, bot: null, rights: null, empty: "no_bots",
      via: null, installed: drafts.length + 1, mine: ACTIVITY_MINE_MAX, manages: false });
  });
  await t.test("owner pages can open without Discord's server list and use the installed name", async () => {
    const f = fixture(); f.place(APP, "empty", EMPTY);
    f.state.guildFailure = new ApiError(503, "discord_unavailable", "Discord is unavailable", undefined, 5);
    const r = await f.open(APP, "empty", OWNER);
    assert.equal(r.bot?.id, ADMIN); assert.equal(r.bot?.rights, "owner");
    assert.deepEqual(r.guild, { id: EMPTY, name: "Installed server", iconUrl: null });
  });
  await t.test("an unavailable Discord rights check cannot settle on a bot", async () => {
    const f = fixture(); f.state.guildFailure = new ApiError(429, "rate_limited", "Slow down", undefined, 7);
    const r = await f.start(); fails(r, 429, "page_unavailable"); assert.equal(r.retry, "7");
    assert.equal((await db.query("select 1 from activity_sessions")).rowCount, 0); assert.deepEqual(await instances(), []);
  });
  await t.test("a bot choice checks access first and reuses an instance read for two seconds", async t => {
    let time = now; t.mock.method(Date, "now", () => time);
    const f = fixture(), r = await f.open();
    time += 2001;
    for (const bot of [OTHER, OWN_BOT, ADMIN]) fails(await f.request("/bot", { bot }, r.session), 403, "page_forbidden", "You no longer have access");
    assert.equal(f.state.instanceReads, 1);
    const choice = await f.request("/bot", { bot: ALPHA }, r.session);
    assert.equal(f.state.instanceReads, 2);
    assert.deepEqual(choice.value, { bot: alphaBot, page: null });
    assert.deepEqual(await instances(), [{ app: APP, bot: ALPHA, page: null, set_by: MEMBER }]);
    assert.deepEqual((await db.query("select bot, page from activity_sessions")).rows, [{ bot: ALPHA, page: null }]);
    time += 1999;
    assert.equal((await f.request("/bot", { bot: ZEBRA }, r.session)).status, 200);
    assert.equal(f.state.instanceReads, 2);
    time += 2;
    assert.equal((await f.request("/bot", { bot: ZEBRA }, r.session)).status, 200);
    assert.equal(f.state.instanceReads, 3);
    assert.equal((await instances())[0].bot, ALPHA);
  });
  await t.test("a person's eleventh choice waits until the next minute across sessions", async () => {
    const f = fixture(), first = await f.open(), second = await f.open(), other = await f.open(APP, "voice:1", JOINER);
    const choose = (session: string) => f.request("/bot", { bot: ALPHA }, session);
    takeLimitHits();
    for (let i = 0; i < 10; i++) assert.equal((await choose(first.session)).status, 200);
    const reads = f.state.instanceReads, limited = await choose(second.session);
    fails(limited, 429, "activity_rate_limited", "Too many changes. Wait a minute, then try again.");
    assert.equal(limited.retry, "48"); assert.equal(f.state.instanceReads, reads);
    assert.deepEqual(takeLimitHits(), [{ limit: "activity_choices", bot: null, owner: MEMBER, value: 10, n: 1 }]);
    assert.equal((await choose(other.session)).status, 200);
    f.state.now += 48_000;
    assert.equal((await choose(second.session)).status, 200);
  });
  await t.test("someone who left can't choose a bot, or set the instance's bot for joiners", async t => {
    let time = now; t.mock.method(Date, "now", () => time);
    const f = fixture(), place = f.place(), r = await f.open(), other = await f.open(APP, "voice:1", JOINER);
    assert.equal(r.bot, null);
    place.users = [JOINER]; time += 2001;
    fails(await f.request("/bot", { bot: ALPHA }, r.session), 403, "activity_left", "You're no longer in this Activity. Open it again.");
    assert.deepEqual(await instances(), []);
    assert.deepEqual((await db.query("select user_id from activity_sessions")).rows, [{ user_id: JOINER }]);
    unauthenticated(await f.request("/bots", undefined, r.session));
    assert.equal((await f.request("/bot", { bot: ALPHA }, other.session)).status, 200);
  });
  await t.test("a banned account can't start a session, and a ban ends the ones it has", async t => {
    t.after(async () => { await db.query("update users set banned_at = null, ban_reason = null, banned_by = null, rewards_blocked_at = null where id = $1", [JOINER]); });
    const f = fixture(); f.place(APP, "one", SINGLE);
    const { session } = await f.open(APP, "one", JOINER);
    assert.equal((await f.request("/pages", undefined, session)).status, 200);
    await new Bans({ db }).banUser(JOINER, { by: "operator", via: "ops-api", reason: "test" });
    unauthenticated(await f.request("/pages", undefined, session));
    const reads = f.state.instanceReads;
    fails(await f.start(APP, "one", JOINER), 403, "account_banned", "This account can't use camelBots.");
    assert.equal(f.state.instanceReads, reads, "refused before the instance is read");
    assert.equal((await f.start(APP, "one", MEMBER)).status, 200, "others are not affected");
  });
  await t.test("a ban refuses a session that survived it, including a dispatched method and images", async t => {
    const f = fixture(); f.place(APP, "one", SINGLE);
    const { session } = await f.open(APP, "one");
    const key = (await f.request("/pages", undefined, session)).value.imageKey;
    t.after(async () => { await db.query("update users set banned_at = null where id = $1", [MEMBER]); });
    f.state.beforeAuthorize = () => db.query("update users set banned_at = now() where id = $1", [MEMBER]);
    fails(await f.request("/pages/call", call, session), 403, "account_banned");
    for (const [path, input] of pages) fails(await f.request(path, input, session), 403, "account_banned");
    fails(await f.request(image(key)), 403, "account_banned");
    assert.equal(f.state.runs.length, 1);
  });
  await t.test("switching bots refuses a method dispatched for the previous choice", async () => {
    const f = fixture(); await press(ALPHA);
    const { session } = await f.open();
    f.state.beforeAuthorize = async () => { assert.equal((await f.request("/bot", { bot: ZEBRA }, session)).status, 200); };
    unauthenticated(await f.request("/pages/call", call, session));
    assert.equal(f.state.runs[0].bot, ALPHA);
    f.state.beforeAuthorize = null;
    assert.equal((await f.request("/pages/call", call, session)).status, 200);
    assert.equal(f.state.runs[1].bot, ZEBRA);
  });
  await t.test("a bot moved off its app cannot serve an existing session", async t => {
    const f = fixture(), { session } = await f.open(OWN);
    t.after(async () => { await db.query("update discord_bots set app = $1 where bot = $2", [OWN, OWN_BOT]); });
    f.state.beforeAuthorize = () => db.query("update discord_bots set app = null where bot = $1", [OWN_BOT]);
    unauthenticated(await f.request("/pages/call", call, session));
    const builds = f.state.builds.length;
    for (const [path, input] of pages) fails(await f.request(path, input, session), 403, "page_forbidden");
    assert.equal(f.state.builds.length, builds);
  });
  await t.test("a closed manager can open generated Settings in a stranger's own-app server", async t => {
    const closed: BotManifest = { storage: "bot", config: { title: { type: "text", label: "Title", default: "" } } };
    await db.query("insert into bot_versions (bot, version, script, manifest, pages) values ($1,2,'',$2,$3)",
      [OWN_BOT, JSON.stringify(closed), JSON.stringify(compiled.pages.map(p => ({ ...p, access: "owner" })))]);
    t.after(async () => {
      await db.query("update app_guilds set owner_id = $1 where app = $2", [OWNER, OWN]);
      await db.query("update bot_releases set version = 1 where bot = $1", [OWN_BOT]);
      await db.query("delete from bot_versions where bot = $1 and version = 2", [OWN_BOT]);
    });
    await db.query("update app_guilds set owner_id = $1 where app = $2", [JOINER, OWN]);
    await db.query("update bot_releases set version = 2 where bot = $1", [OWN_BOT]);
    const f = fixture(); f.people[0].guilds[0].permissions = "32";
    const r = await f.open(OWN); assert.equal(r.bot?.id, OWN_BOT); assert.equal(r.bot?.rights, "manager");
  });
  for (const kind of pickerKinds) await t.test(`a server manager can browse ${kind} for the Activity's bot`, async () => {
    const f = fixture(), session = await openPickerAsManager(f);
    const r = await f.request(pickerPath(kind), undefined, session);
    assert.equal(r.status, 200); assert.deepEqual(r.value, { [kind]: pickerLists[kind] });
    assert.deepEqual(f.targets.calls, [kind === "members" ? [kind, G, ALPHA, "Jo"] : [kind, G, ALPHA]]);
    assert.equal(f.state.cookies, 0);
  });
  await t.test("the bot's owner can browse channels while in the Activity's server", async () => {
    const f = fixture(); await press(ALPHA, { user: OWNER });
    const { session } = await f.open(APP, "voice:1", OWNER);
    const channels = () => f.request(pickerPath("channels"), undefined, session);
    const r = await channels();
    assert.equal(r.status, 200); assert.deepEqual(r.value, { channels: pickerLists.channels });
    const owner = f.people.find(person => person.id === OWNER)!;
    owner.guilds = owner.guilds.filter(guild => guild.id !== G);
    fails(await channels(), 403, "not_in_server");
    assert.deepEqual(f.targets.calls, [["channels", G, ALPHA]]);
  });
  await t.test("each picker refuses a different server or bot", async () => {
    const f = fixture(), session = await openPickerAsManager(f);
    for (const kind of pickerKinds) {
      fails(await f.request(pickerPath(kind, SINGLE, ALPHA), undefined, session), 400, "invalid_request", "This Activity is for another server.");
      fails(await f.request(pickerPath(kind, G, ZEBRA), undefined, session), 400, "invalid_request", "This Activity shows another bot.");
    }
    assert.deepEqual(f.targets.calls, []);
  });
  await t.test("a server member cannot browse any admin picker", async () => {
    const f = fixture(); await press(ALPHA);
    const { session } = await f.open();
    for (const [path] of pickerRoutes) fails(await f.request(path, undefined, session), 403, "not_a_manager", "You can't open this in that server.");
    assert.deepEqual(f.targets.calls, []);
  });
  await t.test("member searches take 1 to 100 characters", async () => {
    const f = fixture(), session = await openPickerAsManager(f);
    const search = (q: string) => f.request(pickerPath("members", G, ALPHA, q), undefined, session);
    for (const q of ["", "x".repeat(101)]) fails(await search(q), 400, "invalid_request", "Type 1 to 100 characters to find someone.");
    const queries = ["x", "x".repeat(100)];
    for (const q of queries) assert.equal((await search(q)).status, 200);
    assert.deepEqual(f.targets.calls, queries.map(q => ["members", G, ALPHA, q]));
  });
  await t.test("member searches and emojis share the viewer's page budget for the bot", async t => {
    t.mock.method(Date, "now", () => now);
    const f = fixture(), session = await openPickerAsManager(f);
    const search = () => f.request(pickerPath("members"), undefined, session);
    for (let i = 0; i < 60; i++) assert.equal((await search()).status, 200);
    fails(await search(), 429, "page_rate_limited");
    fails(await f.request(pickerPath("emojis"), undefined, session), 429, "page_rate_limited");
    assert.equal(f.targets.calls.length, 60);
  });
  await t.test("web pickers return the same listings with the manager's cookie", async () => {
    const f = fixture(); f.people[0].guilds[0].permissions = "32";
    for (const kind of pickerKinds) {
      const r = await f.request("/api" + pickerPath(kind));
      assert.equal(r.status, 200); assert.deepEqual(r.value, { [kind]: pickerLists[kind] });
    }
    assert.deepEqual(f.targets.calls, pickerKinds.map(kind => kind === "members" ? [kind, G, ALPHA, "Jo"] : [kind, G, ALPHA]));
    assert.equal(f.state.cookies, pickerKinds.length);
  });
  await t.test("page reads and writes refuse a different server, preview and view-as", async () => {
    const f = fixture(); f.place(APP, "one", SINGLE); const { session } = await f.open(APP, "one");
    for (const [path, input] of pages) {
      fails(await f.request(path + "?guild=" + ELSE, input, session), 400, "invalid_request", "This Activity is for another server.");
      for (const query of ["?preview=true", "?as=owner"]) fails(await f.request(path + query, input, session), 400, "invalid_request");
      if (input) {
        for (const extra of [{ guild: ELSE }, { preview: true }, { as: "owner" }, { as: null }]) {
          fails(await f.request(path, { ...input, ...extra }, session), 400, "invalid_request");
        }
      }
    }
    assert.equal(f.state.runs.length, 0); assert.equal(f.state.builds.length, 0);
  });
  await t.test("page answers match the member door and the call carries Discord's user, location and current rights", async () => {
    const f = fixture(); f.place(APP, "one", SINGLE);
    const me = f.people[0], r = await f.open(APP, "one");
    assert.deepEqual(r.guild, { id: SINGLE, name: "Viewer's server", iconUrl: `https://cdn.discordapp.com/icons/${SINGLE}/guild-icon.png?size=256` });
    assert.deepEqual(r.user, { id: MEMBER, name: me.name, avatarUrl: `https://cdn.discordapp.com/avatars/${MEMBER}/person-avatar.png?size=256`, locale: "fr" });
    const list = await f.request("/pages", undefined, r.session), tree = await f.request("/pages/index?kit=5", undefined, r.session);
    assert.equal(list.status, 200); assert.equal(tree.status, 200);
    assert.equal(f.state.guildReads, 1, "page reads reuse the snapshot taken at sign-in");
    assert.deepEqual(list.value.pages, (await f.request(`/api/public-bots/dashboard1/pages?guild=${SINGLE}`)).value);
    const { imageKey, ...view } = tree.value; assert.ok(imageKey);
    assert.ok(list.value.imageKey === imageKey);
    assert.deepEqual(view, (await f.request(`/api/public-bots/dashboard1/pages/index?guild=${SINGLE}&kit=5`)).value);
    assert.equal(view.imageHost, "images.example.test");
    assert.deepEqual((await f.request("/pages/data", { ...data, guild: null }, r.session)).value, [{ ok: true, value: "rows" }]);
    me.guilds.find(entry => entry.id === SINGLE)!.permissions = "32";
    assert.deepEqual((await f.request("/pages/call", { ...call, guild: SINGLE, bot: ZEBRA, user: OWNER, rights: "owner", channel: OTHER_CHANNEL }, r.session)).value, { ok: true, result: "joined" });
    assert.ok(f.state.builds.length >= 4);
    assert.ok(f.state.builds.every(b => b.bot === ALPHA && b.guild === SINGLE && b.preview === false));
    assert.deepEqual(f.state.runs.map(e => [e.op, e.bot, e.guild, e.call.surface]), [["data", ALPHA, SINGLE, "activity"], ["method", ALPHA, SINGLE, "activity"]]);
    const e = f.state.runs.at(-1)!;
    assert.equal(e.channel, CHANNEL); assert.equal(e.call.channel, CHANNEL); assert.equal(e.call.instance, "one"); assert.equal(e.call.preview, false);
    assert.equal(e.call.rights, "manager"); assert.deepEqual(e.call.user, { id: MEMBER, name: me.name });
  });
  await t.test("writes share instance reads, renew after 15 seconds and fail closed after leaving", async t => {
    let time = now; t.mock.method(Date, "now", () => time);
    const f = fixture(), place = f.place(APP, "one", SINGLE), { session } = await f.open(APP, "one");
    const write = () => f.request("/pages/call", call, session);
    for (let i = 0; i < 2; i++) assert.equal((await write()).status, 200);
    assert.equal(f.state.instanceReads, 1, "the session seeded the instance cache");
    time += 15_001;
    // Hold the Discord answer until both HTTP calls have reached the membership check.
    let release!: () => void, entered = 0;
    f.state.instanceWait = new Promise(resolve => { release = resolve; });
    const check = Activities.prototype.checkInstance;
    const spy = t.mock.method(Activities.prototype, "checkInstance", function(this: Activities, ...args: Parameters<typeof check>) {
      const pending = check.apply(this, args);
      if (++entered === 2) release();
      return pending;
    });
    assert.deepEqual((await Promise.all([write().finally(release), write().finally(release)])).map(a => a.status), [200, 200]);
    assert.equal(entered, 2);
    spy.mock.restore(); f.state.instanceWait = null;
    assert.equal(f.state.instanceReads, 2);
    place.users = []; time += 15_000;
    fails(await write(), 403, "activity_left", "You're no longer in this Activity. Open it again.");
    assert.equal(f.state.instanceReads, 3); assert.equal(f.state.runs.length, 4);
    unauthenticated(await f.request("/pages", undefined, session));
    place.users = [MEMBER];
    unauthenticated(await write()); assert.equal(f.state.instanceReads, 3);
    assert.equal((await f.start(APP, "one")).status, 200); assert.equal(f.state.instanceReads, 4);
  });
  await t.test("a Discord 404 ends everyone's sessions for that app and instance and stops instance reads for a minute", async t => {
    let time = now; t.mock.method(Date, "now", () => time);
    const f = fixture(); await press(ALPHA);
    const member = await f.open(), joiner = await f.open(APP, "voice:1", JOINER), own = await f.open(OWN);
    f.place(APP, "two", SINGLE); const other = await f.open(APP, "two");
    f.instances.delete(`${APP}/voice:1`); time += 15_000;
    const reads = f.state.instanceReads;
    fails(await f.request("/pages/call", call, member.session), 403, "activity_left");
    assert.equal(f.state.instanceReads, reads + 1);
    assert.deepEqual((await db.query("select app, instance from activity_sessions order by app")).rows, [{ app: APP, instance: "two" }, { app: OWN, instance: "voice:1" }]);
    for (let i = 0; i < 5; i++) unauthenticated(await f.request("/pages/call", call, i % 2 ? member.session : joiner.session));
    assert.equal((await f.request("/pages", undefined, own.session)).status, 200);
    assert.equal((await f.request("/pages", undefined, other.session)).status, 200);
    time += 60_000 - 1;
    wrongInstance(await f.start());
    assert.equal(f.state.instanceReads, reads + 1);
    time++;
    wrongInstance(await f.start());
    assert.equal(f.state.instanceReads, reads + 2);
  });
  await t.test("a 404 during session start also ends the session whose insert was still pending", async t => {
    let time = now; t.mock.method(Date, "now", () => time);
    const f = fixture(); f.place(APP, "one", SINGLE);
    const { session } = await f.open(APP, "one");
    const seal = vault.seal.bind(vault);
    t.mock.method(vault, "seal", async (...args: Parameters<typeof seal>) => {
      f.instances.delete(`${APP}/one`);
      time += 2001;
      fails(await f.request("/bot", { bot: ALPHA }, session), 403, "activity_left");
      return seal(...args);
    });
    wrongInstance(await f.start(APP, "one", JOINER));
    assert.equal((await db.query("select 1 from activity_sessions")).rowCount, 0);
  });
  for (const kind of ["different channel", "different server", "unavailable"]) await t.test(`the write check refuses an instance that is ${kind}`, async t => {
    let time = now; t.mock.method(Date, "now", () => time);
    const f = fixture(), place = f.place(APP, "one", SINGLE), { session } = await f.open(APP, "one");
    if (kind === "different channel") place.location.channel_id = OTHER_CHANNEL;
    if (kind === "different server") place.location.guild_id = G;
    if (kind === "unavailable") f.state.instanceFailure = new Error("network");
    time += 16_000;
    const answer = await f.request("/pages/call", call, session);
    if (kind === "unavailable") { fails(answer, 503, "page_unavailable", "Couldn't check this Activity. Try again shortly."); assert.equal(answer.retry, "5"); }
    else {
      fails(answer, 403, "activity_left");
      unauthenticated(await f.request("/pages", undefined, session));
    }
    assert.equal(f.state.runs.length, 0);
  });
  await t.test("the image key only opens its session's image route, and img is also a page", async () => {
    const f = fixture(); f.place(APP, "one", SINGLE); const { session } = await f.open(APP, "one");
    const tree = await f.request("/pages/img", undefined, session);
    assert.equal(tree.status, 200); assert.equal(tree.value.tree.id, "img");
    const key: string = tree.value.imageKey;
    const [id, mac] = key.split(".");
    assert.ok(/^[a-f0-9]{64}\.[A-Za-z0-9_-]{43}$/.test(key)); assert.ok(!key.includes(session)); assert.ok(id === hash(session));
    fails(await f.request(image(key)), 400, "invalid_request", "Choose an allowed HTTPS image URL");
    unauthenticated(await f.request("/pages/img?k=" + key));
    const other = await f.open(APP, "one", JOINER), changed = (mac[0] === "A" ? "B" : "A") + mac.slice(1);
    for (const bad of [session, hash(other.session) + "." + mac, id + "." + changed, ""]) unauthenticated(await f.request(image(bad), undefined, session));
  });
  await t.test("expiry takes effect on every request including images", async () => {
    const f = fixture(); await press(ALPHA); const { session } = await f.open();
    const key = (await f.request("/pages/index", undefined, session)).value.imageKey;
    f.state.beforeAuthorize = () => db.query("update activity_sessions set expires_at = now() - interval '1 second'");
    unauthenticated(await f.request("/pages/call", call, session));
    assert.equal(f.state.runs.length, 1);
    for (const [path, input] of routes) unauthenticated(await f.request(path, input, session));
    unauthenticated(await f.request(image(key))); assert.equal(f.state.cookies, 0);
    assert.deepEqual(f.targets.calls, []);
  });
  await t.test("missing, malformed and unknown bearers fail even with a signed-in web cookie", async () => {
    const f = fixture();
    for (const session of [undefined, "short", "x".repeat(64), randomBytes(32).toString("hex")]) {
      for (const [path, input] of routes) unauthenticated(await f.request(path, input, session));
      unauthenticated(await f.request(image(), undefined, session));
    }
    const { session } = await f.open();
    unauthenticated(await f.request("/bots", undefined, undefined, { authorization: session }));
    assert.equal((await f.request("/bot", { bot: ALPHA }, session)).status, 200);
    assert.equal(f.state.cookies, 0, "Activity POSTs need no CSRF header and never resolve the cookie");
    assert.deepEqual(f.targets.calls, []);
  });
  await t.test("Activity errors name the person only with a live bearer", async () => {
    const f = fixture(), live = await f.open(), expired = await f.open();
    await db.query("update activity_sessions set expires_at = now() where id = $1", [hash(expired.session)]);
    f.place(APP, "dm", null); const dm = await f.open(APP, "dm");
    for (const [error, bearer] of [["live", live.session], ["missing", undefined], ["bad", "malformed"], ["expired", expired.session], ["dm", dm.session]] as const) {
      assert.equal((await f.request("/app-error", { ...appError, error }, bearer)).status, 204);
    }
    fails(await f.request("/app-error", { ...appError, stage: "invalid" }, live.session), 400, "invalid_request");
    assert.equal(f.state.cookies, 0);
    // The response can arrive before the event is written.
    for (let tries = 0; tries < 250; tries++) {
      const { rows } = await db.query(`select subject, detail->>'surface' as surface, detail->>'error' as error
        from ops_events where kind = 'app_error' order by detail->>'error'`);
      if (rows.length >= 5) {
        assert.deepEqual(rows, [
          { error: "bad", subject: null, surface: "activity" }, { error: "dm", subject: null, surface: "activity" }, { error: "expired", subject: null, surface: "activity" },
          { error: "live", subject: MEMBER, surface: "activity" }, { error: "missing", subject: null, surface: "activity" },
        ]);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail("Missing Activity error reports.");
  });
  await t.test("Activity error reports share a limit across one person's sessions", async () => {
    const f = fixture(), first = await f.open(), second = await f.open(), other = await f.open(APP, "voice:1", JOINER);
    for (let i = 0; i < 10; i++) assert.equal((await f.request("/app-error", appError, first.session)).status, 204);
    const limited = await f.request("/app-error", appError, second.session);
    fails(limited, 429, "app_error_limited", "Too many at once. Try again in a minute."); assert.equal(limited.retry, "48");
    assert.equal((await f.request("/app-error", appError, other.session)).status, 204);
  });
  await t.test("DM and anonymous Activity errors share the web limit for that address", async () => {
    const f = fixture(); f.place(APP, "dm", null); const dm = await f.open(APP, "dm");
    assert.equal((await f.request("/api/app-error", appError, undefined, { origin, "x-requested-with": "fetch" })).status, 204);
    for (let i = 0; i < 9; i++) assert.equal((await f.request("/app-error", appError, dm.session)).status, 204);
    fails(await f.request("/app-error", appError, "malformed"), 429, "app_error_limited");
    assert.equal((await f.request("/app-error", appError, dm.session, { "cf-connecting-ip": "192.0.2.2" })).status, 204);
  });
  await t.test("only the hash and a context-sealed Discord token are stored, and expiry respects Discord's lifetime", async () => {
    const checked: string[] = [];
    const f = fixture({ builder: { activityReady: async (app: string) => { checked.push(app); return false; } } as Builder });
    f.state.expires = 125;
    const r = await f.open(OWN), id = hash(r.session);
    assert.ok(/^[0-9a-f]{64}$/.test(r.session)); assert.ok(r.accessToken === f.people[0].token);
    assert.equal(r.expiresAt, new Date(now + 125_000).toISOString());
    const { rows: [row] } = await db.query("select * from activity_sessions where id = $1", [id]);
    assert.ok(row && row.id === id); assert.ok(!JSON.stringify(row).includes(r.session));
    assert.ok(row.discord_token !== r.accessToken); assert.ok(await vault.open("activity:" + id, row.discord_token) === r.accessToken);
    await assert.rejects(vault.open("activity:" + hash("elsewhere"), row.discord_token));
    assert.equal(row.user_name, r.user.name); assert.equal(row.expires_at.toISOString(), r.expiresAt);
    assert.deepEqual([row.app, row.guild, row.channel, row.instance, row.bot, row.page], [OWN, G, CHANNEL, "voice:1", OWN_BOT, null]);
    f.state.expires = 7200; const shared = await f.open();
    assert.equal(shared.expiresAt, new Date(now + 3600_000).toISOString());
    assert.deepEqual((await db.query("select application_id, activity_seen_at is not null as seen from discord_apps order by application_id")).rows,
      [{ application_id: APP, seen: false }, { application_id: OWN, seen: true }]);
    assert.deepEqual(checked, [OWN]);
  });
  await t.test("stored Discord tokens open only for fresh guild reads", async t => {
    const opens = t.mock.method(vault, "open");
    const f = fixture(); f.place(APP, "one", SINGLE);
    const { session } = await f.open(APP, "one");
    const tree = await f.request("/pages/index", undefined, session);
    assert.equal(tree.status, 200);
    assert.equal((await f.request("/bots", undefined, session)).status, 200);
    fails(await f.request(image(tree.value.imageKey)), 400, "invalid_request");
    assert.equal(opens.mock.callCount(), 0);
    assert.equal((await f.request("/pages/call", call, session)).status, 200);
    assert.equal(opens.mock.callCount(), 1);
  });
  await t.test("the first guild read with a revoked token ends that session", async t => {
    let time = now; t.mock.method(Date, "now", () => time);
    const f = fixture(); f.place(APP, "one", SINGLE);
    const { session } = await f.open(APP, "one"), other = await f.open(APP, "one", JOINER);
    f.people[0].revoked = true;
    time += 30_000; // The sign-in's guild snapshot has expired.
    const reads = f.state.guildReads;
    const page = () => f.request("/pages/index", undefined, session);
    unauthenticated(await page());
    assert.equal(f.state.guildReads, reads + 1);
    assert.deepEqual((await db.query("select user_id from activity_sessions")).rows, [{ user_id: JOINER }]);
    time += 30_000;
    for (let i = 0; i < 5; i++) unauthenticated(await page());
    assert.equal(f.state.guildReads, reads + 1);
    assert.equal((await f.request("/pages", undefined, other.session)).status, 200);
  });
  await t.test("session and choice logs describe the outcome and omit every credential", async t => {
    const lines: string[] = [];
    for (const level of ["log", "info", "error"] as const) t.mock.method(console, level, (...values: unknown[]) => lines.push(values.join(" ")));
    const f = fixture(); await press(ZEBRA);
    const r = await f.open();
    assert.equal((await f.request("/bot", { bot: ALPHA }, r.session)).status, 200);
    const bad = randomBytes(18).toString("hex");
    f.state.exchangeReply = () => Response.json({ error: "invalid_grant", error_description: bad + f.people[0].token + ownSecret }, { status: 400 });
    fails(await f.start(OWN), 401, "activity_code");
    for (const value of [f.people[0].code, f.people[0].ownCode, f.people[0].token, secret, ownSecret, r.session, bad]) assert.ok(lines.every(line => !line.includes(value)), "a log contained a credential");
    const logs = lines.map(line => JSON.parse(line));
    assert.deepEqual(logs.filter(l => l.type === "activity_session_started"), [{ type: "activity_session_started", app: APP, bot: ZEBRA, rights: "member", empty: null, via: "launch" }]);
    assert.deepEqual(logs.find(l => l.type === "activity_session_failed"), { type: "activity_session_failed", app: OWN, stage: "exchange", reason: "activity_code" });
    assert.deepEqual(logs.find(l => l.type === "activity_bot_chosen"), { type: "activity_bot_chosen", app: APP, bot: ALPHA, rights: "member" });
  });
  await t.test("the session log keeps distinct Discord HTTPS ancestor origins in order", async t => {
    const lines: string[] = []; t.mock.method(console, "log", (line: string) => lines.push(line));
    const f = fixture(); f.place(APP, "dm", null);
    const start = (ancestors: string[]) => f.request("/session", { app: APP, instance: "dm", code: f.people[0].code, ancestors });
    const origins = ["https://discord.com", `https://${APP}.discordsays.com`];
    assert.equal((await start([origins[0], origins[0], origins[1]])).status, 200);
    const started = lines.map(line => JSON.parse(line)).find(l => l.type === "activity_session_started");
    assert.deepEqual(started.ancestors, origins); assert.equal(started.empty, "dm");
    fails(await start(Array(6).fill(origins[0])), 400, "invalid_request");
    fails(await start(["x".repeat(201)]), 400, "invalid_request");
    for (const ancestor of ["https://discord.com/path", "file://", "http://localhost:8080", "https://discordsays.com.evil.test", "https://evil.test"]) {
      fails(await start([ancestor]), 400, "invalid_request");
    }
    assert.equal(f.state.exchanges, 1);
  });
  await t.test("the eleventh session for one person waits until the next minute", async t => {
    const logs: string[] = []; t.mock.method(console, "log", (line: string) => logs.push(line));
    const f = fixture(); f.place(APP, "dm", null);
    for (let i = 0; i < 10; i++) assert.equal((await f.start(APP, "dm")).status, 200);
    const r = await f.start(APP, "dm");
    fails(r, 429, "activity_rate_limited", "Too many tries. Wait a minute, then open it again."); assert.equal(r.retry, "48");
    assert.equal(f.state.meReads, 11); assert.equal(f.state.instanceReads, 10);
    assert.ok(logs.some(line => JSON.parse(line).limit === "activity_sessions_user"));
    assert.equal((await f.start(APP, "dm", JOINER)).status, 200);
  });
  await t.test("accepted codes are refunded and the session route shares its 600 tries across a /64", async t => {
    t.mock.method(console, "log", () => {});
    const secrets = t.mock.method(apps, "clientSecret");
    const f = fixture(), spent = randomBytes(15).toString("hex");
    f.place(APP, "dm", null);
    let attempts = 0;
    const attempt = (ip: string, app = APP, code = spent) => {
      attempts++;
      return f.request("/session", { app, code, instance: "dm" }, undefined, { "cf-connecting-ip": ip });
    };
    const ip = "2001:db8::1";
    for (const app of [APP, OWN, UNKNOWN]) for (const code of ["a".repeat(19), "a".repeat(65), "-".repeat(30)]) {
      fails(await attempt(ip, app, code), 400, "invalid_request");
    }
    badCode(await attempt(ip, UNKNOWN));
    assert.equal(f.state.exchanges, 0); assert.equal(secrets.mock.callCount(), 0);
    assert.equal(ACTIVITY_REFUSED_CODES_PER_MINUTE, 20);
    takeLimitHits();
    for (let i = 0; i < 21; i++) assert.equal((await attempt(ip, APP, f.people[i % 3].code)).status, 200);
    for (let i = 0; i < 20; i++) badCode(await attempt(ip));
    const busy = (r: Answer) => {
      fails(r, 429, "activity_busy", "Lots of people are opening this right now. Try again shortly."); assert.equal(r.retry, "48");
    };
    busy(await attempt(ip, OWN));
    assert.equal(f.state.exchanges, 41);
    assert.deepEqual(takeLimitHits(), [{ limit: "activity_refused_codes", bot: null, owner: null, value: 20, n: 1 }]);
    assert.equal(secrets.mock.callCount(), 0);
    while (attempts < 600) busy(await attempt(ip));
    const r = await attempt("2001:0db8:0:0::2");
    fails(r, 429, "activity_rate_limited", "Too many tries. Wait a minute, then open it again."); assert.equal(r.retry, "48");
    assert.ok(takeLimitHits().some(hit => hit.limit === "activity_sessions_address"));
    assert.equal((await attempt("2001:db8:0:1::1", APP, f.people[0].code)).status, 200); assert.equal(f.state.exchanges, 42);
    f.state.now += 48_000;
    badCode(await attempt(ip)); assert.equal(f.state.exchanges, 43);
  });
  await t.test("30 simultaneous sign-ins from one address send at most 20 exchanges", async t => {
    t.mock.method(console, "log", () => {});
    const f = fixture();
    f.state.exchangeReply = async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    };
    const answers = await Promise.all(Array.from({ length: 30 }, () => f.start()));
    assert.equal(f.state.exchanges, 20);
    assert.equal(answers.filter(r => r.status === 401).length, 20);
    for (const r of answers) {
      if (r.status === 401) badCode(r);
      else fails(r, 429, "activity_busy");
    }
  });
  await t.test("only 20 exchanges can be in flight across different addresses", async t => {
    t.mock.method(console, "log", () => {});
    const f = fixture();
    assert.equal(ACTIVITY_EXCHANGES_IN_FLIGHT, 20);
    f.state.exchangeReply = async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return new Response(null, { status: 400 });
    };
    const attempt = (i: number) => f.request("/session", { app: APP, code: f.people[0].code, instance: "voice:1" }, undefined,
      { "cf-connecting-ip": `2001:db8:0:${i}::1` });
    const answers = await Promise.all(Array.from({ length: 21 }, (_, i) => attempt(i)));
    assert.equal(f.state.exchanges, 20);
    const held = answers.findIndex(r => r.status === 429);
    assert.ok(held >= 0);
    for (const [i, r] of answers.entries()) {
      if (i !== held) badCode(r);
      else {
        fails(r, 429, "activity_busy", "Too many people are opening this right now. Try again in a minute.");
        assert.equal(r.retry, "60");
      }
    }
    f.state.exchangeReply = null;
    assert.equal((await attempt(held)).status, 200);
    // The held exchange never went out. This address can still spend all 20 slots.
    f.state.exchangeReply = () => new Response(null, { status: 400 });
    for (let i = 0; i < 20; i++) badCode(await attempt(held));
    assert.equal(f.state.exchanges, 41);
  });
  await t.test("an own app's in-flight exchanges hold that app while the shared app goes on", async t => {
    t.mock.method(console, "log", () => {});
    const f = fixture(), cap = CLASS_ACTOR_MAX["activity-exchange"];
    let release!: () => void, ownObserved!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ownReady = new Promise<void>(resolve => { ownObserved = resolve; });
    let observed = 0;
    // Each own start either reaches the gate or answers before Discord is called.
    const observe = () => { if (++observed === cap + 1) ownObserved(); };
    const reply = async () => {
      await gate;
      return new Response(null, { status: 400 });
    };
    f.state.exchangeReply = () => { observe(); return reply(); };
    const attempt = (app: string, code: string, i: number) => f.request("/session", { app, code, instance: "voice:1" }, undefined,
      { "cf-connecting-ip": `2001:db8:0:${i}::1` });
    const early: Answer[] = [];
    const attempts = Array.from({ length: cap + 1 }, (_, i) => attempt(OWN, f.people[0].ownCode, i)
      .then(answer => { early.push(answer); return answer; }).finally(observe));
    const ownSettled = Promise.allSettled(attempts);
    try {
      await ownReady;
      assert.equal(f.state.exchanges, cap);
      assert.equal(early.length, 1);
      fails(early[0], 429, "activity_busy");

      f.state.exchangeReply = () => new Response(null, { status: 400 });
      badCode(await attempt(APP, f.people[0].code, cap + 1));
      assert.equal(f.state.exchanges, cap + 1);
    } finally {
      release();
      await ownSettled;
    }
    const answers = await Promise.all(attempts);
    assert.equal(answers.filter(answer => answer.status === 429).length, 1);
    for (const answer of answers) if (answer.status !== 429) badCode(answer);
  });
  await t.test("the exchange guard holds sign-ins before fetch and refunds the reservation", async t => {
    t.mock.method(console, "log", () => {});
    const f = fixture(), route = "POST /oauth2/token";
    const classCap = CLASS_INVALID_MAX["activity-exchange"], addressCap = ACTIVITY_REFUSED_CODES_PER_MINUTE;
    const attempt = (ip: string) => f.request("/session", { app: APP, code: f.people[0].code, instance: "voice:1" }, undefined, { "cf-connecting-ip": ip });
    const classHeld = (r: Answer) => {
      fails(r, 429, "activity_busy", "Too many people are opening this right now. Try again in a minute.");
      assert.equal(r.retry, "60");
    };
    const ip = "203.0.113.1";
    for (let i = 0; i < classCap; i++) noteDiscordResponse(401, null, route, "activity-exchange");
    classHeld(await attempt(ip));
    assert.equal(f.state.exchanges, 0);
    assert.equal(takeDiscordResponses().botHeld, 1);
    assert.doesNotThrow(() => discordRoom("GET /channels/1", "somebot", false));

    resetDiscordGuard();
    f.state.exchangeReply = () => new Response(null, { status: 401 });
    for (let i = 0; i < addressCap; i++) badCode(await attempt(ip));
    fails(await attempt(ip), 429, "activity_busy", "Lots of people are opening this right now. Try again shortly.");
    assert.equal(f.state.exchanges, addressCap);
    assert.equal(takeDiscordResponses().unauthorized, f.state.exchanges);
    // Those real answers count toward the class too, so a different address is held once the class fills.
    for (let i = addressCap; i < classCap; i++) noteDiscordResponse(401, null, route, "activity-exchange");
    classHeld(await attempt("203.0.113.2"));
    assert.equal(f.state.exchanges, addressCap);
    assert.equal(takeDiscordResponses().botHeld, 1);
  });
  await t.test("IPv6 refusals share a /64 and include an own app's invalid client", async () => {
    const f = fixture(), spent = randomBytes(15).toString("hex");
    const attempt = (ip: string, app = APP, code = spent) => f.request("/session", { app, code, instance: "voice:1" }, undefined, { "cf-connecting-ip": ip });
    for (let i = 0; i < 19; i++) badCode(await attempt("2001:db8::1"));
    f.state.exchangeReply = () => Response.json({ error: "invalid_client" }, { status: 401 });
    badCode(await attempt("2001:0DB8:0:0:abcd::2", OWN, f.people[0].ownCode));
    fails(await attempt("2001:db8::3"), 429, "activity_busy");
    assert.equal(f.state.exchanges, 20);
    f.state.exchangeReply = null;
    assert.equal((await attempt("2001:db8:0:1::1", APP, f.people[0].code)).status, 200);
  });
  for (const kind of ["pages off", "no Activity config", "no guild access"]) await t.test(`${kind} applies to all Activity endpoints`, async () => {
    const f = fixture({ pagesEnabled: kind !== "pages off", activity: kind !== "no Activity config", access: kind !== "no guild access" });
    for (const [path, input] of [["/session", {}], ["/app-error", {}], ...routes, [image()]] as Array<[string, unknown?]>) {
      const r = await f.request(path, input);
      if (kind === "pages off") fails(r, 404, "pages_off"); else fails(r, 503, "activity_unavailable");
    }
    assert.equal(f.state.exchanges, 0); assert.equal(f.state.cookies, 0);
    assert.deepEqual(f.targets.calls, []);
  });
  await t.test("a queued method resolves its Activity session hash for the same live user only", async () => {
    const f = fixture(); f.place(APP, "one", SINGLE); f.state.wait = 3_001;
    const { session } = await f.open(APP, "one"); assert.equal((await f.request("/pages/call", call, session)).status, 200);
    const event = f.state.runs[0];
    assert.ok(event.pageAuth?.session === hash("activity:" + hash(session)));
    assert.equal(f.state.guildReads, 3, "settling, a fresh method read, and the queued authorizer");
    await f.open(APP, "one", JOINER);
    const other = structuredClone(event); other.call.user = { id: JOINER, name: "Joiner" };
    await assert.rejects(f.authorize(other, 3_001), { status: 401, code: "unauthenticated" });
    await db.query("update activity_sessions set expires_at = now() where id = $1", [hash(session)]);
    await assert.rejects(f.authorize(event, 3_001), { status: 401, code: "unauthenticated" });
  });
  await t.test("the sweep removes expired sessions. Launches and unused instances stay for a day.", async () => {
    const f = fixture(); f.place(APP, "voice:1", SINGLE); await f.open(); await f.open(OWN);
    await db.query("update activity_sessions set expires_at = case when app = $1 then now() else now() - interval '1 second' end", [APP]);
    await db.query("update activity_instances set at = now() - interval '25 hours'");
    await db.query("insert into activity_instances (app, instance, bot, guild, channel, set_by, at) values ($1,'orphan',$2,$3,$4,$5,now() - interval '1 day')", [APP, ALPHA, SINGLE, CHANNEL, MEMBER]);
    await press(ALPHA, { age: 1441 }); await press(ZEBRA, { age: 1440 });
    assert.deepEqual(await sweepActivities(db), { sessions: 1, launches: 1, instances: 1 });
    assert.deepEqual((await db.query("select app from activity_sessions")).rows, [{ app: APP }]);
    assert.deepEqual((await db.query("select bot from activity_launches")).rows, [{ bot: ZEBRA }]);
    assert.deepEqual((await db.query("select app, instance from activity_instances order by instance")).rows, [{ app: APP, instance: "orphan" }, { app: APP, instance: "voice:1" }]);
    assert.deepEqual(await sweepActivities(db), { sessions: 0, launches: 0, instances: 0 });
  });
});

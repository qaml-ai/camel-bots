import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Auth, Session } from "../src/api/auth.ts";
import type { Bots } from "../src/api/bots.ts";
import { GuildAccess, type GuildViewer } from "../src/api/guild-access.ts";
import { ApiError } from "../src/api/http.ts";
import { PageRoutes } from "../src/api/page-routes.ts";
import { compilePages } from "../src/api/pages.ts";
import type { Db } from "../src/db.ts";
import type { BotManifest, PageEvent } from "../src/types.ts";

const user = { id: "300000000000000001", name: "Viewer", avatarUrl: null };
const session: Session = { id: "abc", user };
const server = { id: "100000000000000001", name: "Server", icon: null, permissions: "0" };
const activity = { instance: "i-123-gc-1-2", channel: "200000000000000001" };
const scope = { preview: false, guild: server.id, version: 1 };
const call = { ...scope, method: "join", id: "join-call-1", args: {} };
const hash = (key: string) => createHash("sha256").update(key).digest("hex");

function fixture() {
  const state = { sessions: 0, activityReads: 0, steps: [] as string[], joined: true, failure: null as ApiError | null };
  const db = { query: async (sql: string, values: string[]) => {
    if (sql.includes("from sessions")) {
      assert.deepEqual(values, [user.id]);
      state.sessions++;
      return { rows: [{ id: session.id }] };
    }
    if (sql.includes("select o.owner, r.version")) return { rows: [{ owner: "owner", version: 1, other: false, per_server: true, blocked: false, stranger: false, config: null }] };
    if (sql.includes("left join bot_shares")) return { rows: [] };
    if (sql.includes("select b.guild as id")) return { rows: [server] };
    assert.fail("Unexpected page rights query");
  } } as unknown as Db;
  const auth = {
    accessToken: async (web: Session) => { assert.deepEqual(web, session); state.steps.push("accessToken"); return "fixture"; },
    discord: async (value: string, path: string) => {
      assert.ok(value === "fixture"); assert.equal(path, "/users/@me/guilds");
      state.steps.push("discord"); return [server];
    },
  } as unknown as Auth;
  const viewer: GuildViewer = { key: "activity:abc", user, activity, guilds: async () => {
    state.activityReads++;
    if (state.failure) throw state.failure;
    return state.joined ? [server] : [];
  } };
  return { access: new GuildAccess({ db, auth }), state, viewer };
}

test("web viewers use the session's current Discord token and Activity viewers pass through", async () => {
  const { access, state, viewer } = fixture();
  const web = access.viewer(session);
  assert.equal(web.key, session.id);
  assert.equal(web.user, user);
  assert.deepEqual(state.steps, []);
  assert.deepEqual(await web.guilds(), [server]);
  assert.deepEqual(await web.guilds(), [server]);
  assert.deepEqual(state.steps, ["accessToken", "discord", "accessToken", "discord"]);
  assert.equal(access.viewer(viewer), viewer);
});

test("Activity rights follow membership and a rate limit lasts only for that viewer's key", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { access, state, viewer } = fixture();
  const rights = () => access.pageRights(viewer, "bot", server.id);
  assert.equal((await rights()).rights, "member");
  state.joined = false;
  await assert.rejects(rights(), { status: 403, code: "page_forbidden" });
  const failure = state.failure = new ApiError(429, "rate_limited", "Retry later", undefined, 7);
  await assert.rejects(rights(), error => error === failure);
  state.failure = null;
  state.joined = true;
  now += 6999;
  await assert.rejects(access.pageRights({ ...viewer }, "bot", server.id), error => error === failure);
  assert.equal(state.activityReads, 3);
  assert.deepEqual(state.steps, []);
  assert.equal((await access.pageRights(session, "bot", server.id)).rights, "member");
  assert.deepEqual(state.steps, ["accessToken", "discord"]);
  now++;
  assert.equal((await rights()).rights, "member");
  assert.equal(state.activityReads, 4);
});

function pageFixture() {
  const f = fixture();
  const manifest: BotManifest = { ui: { data: { title: { access: "member", input: { type: "object" } } },
    methods: { join: { access: "member", input: { type: "object" } } } } };
  const pages = compilePages({ "ui/index.tsx": 'import { Page, Stat, Button, bot } from "@camel/ui"; export default <Page title={bot.data("title").text} access="member"><Stat label="Host" value="300000000000000002" format="user" /><Button label="Join" action={bot.method("join")} /></Page>;' }, manifest);
  assert.deepEqual(pages.problems, []);
  const events: PageEvent[] = [];
  let authorize!: Parameters<Bots["setPageAuthorizer"]>[0];
  const bots = {
    setPageAuthorizer(fn: typeof authorize) { authorize = fn; },
    pageRevision: async () => ({ version: 1 }),
    pageBuild: async () => ({ version: 1, manifest, pages: pages.pages, config: {}, guild: server }),
    pageMember: async (event: PageEvent) => { events.push(event); return "Host"; },
    runPage: async (_bot: string, _user: string, _build: unknown, event: PageEvent) => {
      events.push(event);
      return { ok: true, result: { text: "Members" } };
    },
  } as unknown as Bots;
  const routes = new PageRoutes(bots, f.access);
  return { ...f, routes, events, authorize };
}

for (const surface of ["activity", "web"] as const) test(`page list, tree, data and method carry the ${surface} viewer`, async () => {
  const { routes, viewer, events } = pageFixture();
  const source = surface === "activity" ? viewer : session;
  assert.equal((await routes.list(source, "bot", scope))[0].title, "Members");
  assert.equal((await routes.tree(source, "bot", "index", scope, 1)).tree.id, "index");
  assert.deepEqual(await routes.data(source, "bot", { ...scope, fetches: [{ name: "title", args: {} }] }), [{ ok: true, value: { text: "Members" } }]);
  assert.equal((await routes.call(source, "bot", call)).ok, true);
  assert.deepEqual(events.map(event => event.name), ["title", "user", "title", "join"]);
  for (const event of events) {
    assert.equal(event.call.surface, surface);
    assert.equal(event.call.instance, surface === "activity" ? activity.instance : null);
    assert.equal(event.call.channel, surface === "activity" ? activity.channel : null);
    assert.equal(event.channel, event.call.channel);
    if (event.name !== "user") assert.equal(event.pageAuth?.session, hash(surface === "activity" ? viewer.key : session.id));
  }
});

test("Activity reads share a snapshot, and a live method refreshes only its own viewer", async () => {
  const { routes, viewer, state } = pageFixture();
  assert.deepEqual(await routes.viewerGuilds(viewer), [server]);
  assert.equal((await routes.viewerRights(viewer, "bot", server.id)).rights, "member");
  await routes.list(viewer, "bot", scope);
  assert.equal(state.activityReads, 1);
  assert.deepEqual(await routes.viewerGuilds(session), [server]);
  state.joined = false;
  await assert.rejects(routes.call(viewer, "bot", call), { status: 403, code: "page_forbidden" });
  assert.equal(state.activityReads, 2);
  assert.deepEqual(await routes.viewerGuilds(session), [server]);
  assert.deepEqual(state.steps, ["accessToken", "discord"]);
});

test("a queued Activity method resolves its session hash and checks current membership", async () => {
  const { routes, viewer, events, authorize, state } = pageFixture();
  await routes.call(viewer, "bot", call);
  const [event] = events;
  await assert.rejects(authorize(event, 0), { status: 401, code: "unauthenticated", message: "Open this again in Discord." });
  let resolved = 0, reads = 0, joined = true;
  routes.setActivityViewers(async (key, who, bot) => {
    assert.equal(key, hash(viewer.key)); assert.deepEqual(who, user); assert.equal(bot, event.bot);
    resolved++;
    return { ...viewer, guilds: async () => {
      reads++;
      return joined ? [server, { ...server, id: "100000000000000002" }] : [];
    } };
  });
  await authorize(event, 3000);
  assert.equal(resolved, 1); assert.equal(reads, 0);
  await authorize(event, 3001);
  assert.deepEqual(event.pageAuth?.guilds, [server]);
  joined = false;
  await assert.rejects(authorize(event, 3001), { status: 403, code: "page_forbidden" });
  assert.equal(resolved, 3); assert.equal(reads, 2);
  assert.equal(state.activityReads, 1);
  assert.equal(state.sessions, 0); assert.deepEqual(state.steps, []);
});

test("a queued web method still resolves its hash through web sessions", async () => {
  const { routes, events, authorize, state } = pageFixture();
  routes.setActivityViewers(async () => assert.fail("A web call used the Activity resolver"));
  await routes.call(session, "bot", call);
  await authorize(events[0], 0);
  await authorize(events[0], 3000);
  assert.equal(state.sessions, 0);
  await authorize(events[0], 3001);
  assert.equal(state.sessions, 1);
  assert.deepEqual(state.steps, ["accessToken", "discord", "accessToken", "discord"]);
  assert.equal(events[0].call.rights, "member");
});

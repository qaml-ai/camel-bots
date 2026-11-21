import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { createNode } from "../src/app/index.ts";
import { Bots } from "../src/api/bots.ts";
import { createApi } from "../src/api/api.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { ApiError } from "../src/api/http.ts";
import { PageGuard } from "../src/api/page-routes.ts";
import { pageImage } from "../src/api/page-image.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const G = "100000000000000001", U = "300000000000000001", M = "300000000000000002";
const source = `export const manifest = { config: { secret: { type: "text", label: "Secret", default: "private" } } };
export const ui = {
 data: {
  big: { async run() { return "x".repeat(70000); } },
  rows: { access: "member", async run(_, ctx) { return ctx.sql.query("select v from notes"); } },
  secret: { async run() { return "secret"; } },
  admin: { access: "guildAdmin", async run() { return "admin"; } },
  sneaky: { async run(_, ctx) { await ctx.sql.exec("insert into notes(v) values ('bad')"); } },
  people: { access: "member", input: { type: "object", properties: { q: { type: "string" }, page: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1, maximum: 100 }, role: { type: "string" } } },
   async run(args) { return { rows: [{ member: "300000000000000002", asked: args }], ...(args.q ? {} : { total: 41 }) }; } },
  closed: { access: "member", async run(_, ctx, call) { call.refuse("Only this server's staff can see this."); } }
 },
 methods: {
  add: { access: "guildAdmin", async run(_, ctx, call) { await ctx.sql.exec("create table if not exists notes(id integer primary key, v text)"); await ctx.sql.exec("insert into notes(v) values (?)", call.rights); return call; } },
  join: { access: "member", async run(_, ctx) { return "joined"; } },
  gate: { access: "member", async run(_, ctx, call) { await ctx.sql.exec("insert into notes(v) values ('gate')"); call.refuse("You need Ban Members " + Math.random().toString(36).slice(2)); } },
  boom: { access: "member", async run(_, ctx) { await ctx.sql.exec("insert into notes(v) values ('boom')"); throw new Error("crash-text-7731"); } }
 }
}; export default { async message() {} };`;
const page = `import { Page, Text, Button, Section, Settings, bot, config } from "@camel/ui";
export default (<Page title="Shared" access="member"><Text>{bot.data("rows")}</Text><Section><Text>{bot.data("secret")}{config.secret}</Text><Text>{bot.data("admin")}</Text><Button action={bot.method("add")} label="Add"/><Settings/></Section><Button action={bot.method("join")} label="Join"/></Page>);`;

// Reads reuse a session's Discord server list for 30 s (PageRoutes). These tests change who the viewer is and what they
// may do between requests, so each request starts after that window.
let skew = 0;
const realNow = Date.now;
const lapse = () => { skew += 31_000; };
function skewedClock(t: { after: (fn: () => void) => void }) {
  Date.now = () => realNow() + skew;
  t.after(() => { Date.now = realNow; });
}

test("HTTP pages: access matrix, pruning, read-only runs, dedupe, preview and fresh permissions", { skip: !existsSync(v8ExecBinary()) && !process.env.CI, timeout: 120_000 }, async t => {
  skewedClock(t);
  const rest = await new FakeRest().start();
  rest.handler = req => /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 2 });
  const node = await createNode({ node: "page-api", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false } });
  t.after(async () => { await node.crash(); v8.close(); await rest.stop(); });
  await node.directory.upsertBot({ id: "pages", name: "pages", description: "Pages" });
  await node.directory.bind("pages", G, ["200000000000000001"]);
  await node.db.query("insert into users(id,name) values ($1,'Owner'),($2,'Manager')", [U, M]);
  await node.db.query("insert into app_bots(bot,owner) values ('pages',$1)", [U]);
  await node.db.query("insert into sessions(id,user_id,discord_tokens,expires_at) values ('test-session',$1,'fake',now() + interval '1 hour')", [M]);
  let files = { "bot.ts": source, "ui/index.tsx": page,
    // A method runs only as a page offers it, and a read as a page fetches it: these are the buttons that refuse and
    // crash, and the reads that write, answer too much and refuse. A fetch takes only the names its page sends: the
    // people list's search, filter and pages.
    "ui/cases.tsx": 'import { Page, Text, Button, Table, bot } from "@camel/ui"; export default <Page title="Cases" access="member"><Text>Cases</Text><Button action={bot.method("gate")} label="Gate"/><Button action={bot.method("boom")} label="Boom"/>'
      + '<Text>{bot.data("sneaky")}</Text><Text>{bot.data("big")}</Text><Text>{bot.data("closed")}</Text>'
      + '<Table of={bot.data("people").rows} paged limit={25} search="Search" filters={[{ name: "role", label: "Role", choices: [{ label: "Anyone", value: "any" }, { label: "Mods", value: "mods" }] }]} columns={[{ key: "member", label: "Member" }]} /></Page>;' };
  const bots = new Bots({ db: node.db, pool: v8, versions: node.versions, dispatcher: node.dispatcher, rest: {}, drafts: { read: async () => ({ files, problems: [], ignored: [] }) } } as any);
  const build = await bots.bundle("pages", files);
  assert.ok(build.ok);
  // Simulate a release from before page ordering: cases was stored before index, by path.
  const storedPages = [...build.pages].sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(storedPages.map(tree => tree.id), ["cases", "index"]);
  const { version } = await node.versions.create("pages", build.script, build.manifest, { pages: storedPages });
  await node.release("pages", version);
  let who = U, member = true, manager = false, removeAt = Infinity, asks = 0, discordError = 0;
  const auth = { session: async () => ({ id: "test-session", user: { id: who, name: "Viewer" } }), accessToken: async () => "fake",
    discord: async () => { asks++; if (discordError) throw new ApiError(discordError, "discord_error", "Try again", undefined, 5); return member && !(asks >= removeAt) ? [{ id: G, name: "Server", permissions: manager ? "32" : "0" }, { id: "100000000000000099", name: "Unrelated", permissions: "32" }] : []; } };
  const access = new GuildAccess({ db: node.db, auth: auth as any });
  const api = createApi({ publicUrl: "https://example.test", bots, auth, guildAccess: access } as any);
  const authorize = node.dispatcher.authorizePage!;
  node.dispatcher.authorizePage = async (event, waitMs) => {
    assert.ok((event.pageAuth!.guilds ?? []).every(guild => guild.id === G), "internal events include only the selected server");
    return authorize(event, waitMs);
  };
  const request = async (path: string, input?: unknown) => {
    lapse();
    const res = (await api(new Request(`https://example.test/api/bots/pages/pages${path}`, input ? { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "fetch" }, body: JSON.stringify(input) } : {})))!;
    return { status: res.status, value: await res.json() as any };
  };
  const scope = { guild: G, preview: false, version };
  for (const inServer of [false, true]) { member = inServer; assert.equal((await request(`?guild=${G}`)).status, 200); }
  member = true;
  assert.deepEqual((await request(`?guild=${G}`)).value.map((tree: { id: string }) => tree.id), ["index", "cases"]);
  assert.deepEqual((await node.versions.get("pages", version))!.pages!.map(tree => tree.id), ["cases", "index"], "serving does not reorder the stored version");
  const call = (id: string, method = "add", extra = {}) => request("/call", { ...scope, id, method, args: {}, ...extra });
  const read = (name: string, extra = {}) => request("/data", { ...scope, fetches: [{ name, args: {} }], ...extra });
  const first = await call("owner-add-1");
  assert.equal(first.status, 200, JSON.stringify(first));
  assert.equal(first.value.result.rights, "owner");
  await call("owner-add-1");
  assert.deepEqual((await read("rows")).value[0].value, [{ v: "owner" }]);
  assert.match((await read("sneaky")).value[0].error.message, /data handlers only read/);
  assert.equal((await read("rows")).value[0].value.length, 1);
  assert.match((await read("big")).value[0].error.message, /at most 64000/);
  // A numbered list: its search text, page, rows a page and filter are plain args of its fetch. They reach the
  // handler as sent and its answer comes back whole: { rows, total }, or { rows } from a handler that does not count.
  const Q = "zebra-search-5521", ROLE = "night-shift-88";
  const list = async (args: object) => (await request("/data", { ...scope, fetches: [{ name: "people", args }] })).value[0];
  /** Every line the node logs while `work` runs, and of those the page calls': which handler, as whom, how it ended. */
  const logged = async (work: () => Promise<void>) => {
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(level => t.mock.method(console, level, (...parts: unknown[]) => { lines.push(parts.map(String).join(" ")); }));
    try { await work(); } finally { for (const spy of spies) spy.mock.restore(); }
    return lines;
  };
  const pageCalls = (lines: string[]) => lines.filter(line => line.includes('"type":"page_call"')).map(line => JSON.parse(line)).map(line => [line.method, line.rights, line.outcome]);
  const said = await logged(async () => {
    const asked = { q: Q, page: 2, limit: 25, role: ROLE };
    assert.deepEqual(await list(asked), { ok: true, value: { rows: [{ member: M, asked }] } });
    assert.deepEqual(await list({ page: 1, limit: 10 }), { ok: true, value: { rows: [{ member: M, asked: { page: 1, limit: 10 } }], total: 41 } });
    // What the handler's `input` does not take is refused before the handler runs. The owner is told which arg.
    for (const [args, problem] of [[{ q: 7 }, "$.q: expected text"], [{ page: "2" }, "$.page: expected a finite integer"], [{ page: 1.5 }, "$.page: expected a finite integer"],
      [{ page: 0 }, "$.page: use at least 1"], [{ limit: 500 }, "$.limit: use at most 100"]] as const) {
      assert.deepEqual(await list(args), { ok: false, error: { status: 400, code: "request", message: `The data's args: ${problem}` } }, JSON.stringify(args));
    }
    // A name no part of a page sends is the page API's to refuse, as a missing handler, before the bot is asked.
    assert.deepEqual(await list({ q: Q, sort: ROLE }), { ok: false, error: { status: 403, code: "page_forbidden", message: "You no longer have access" } });
  });
  // The whole way through a node, no log line holds the search text or the filter's value: the page call's line says
  // which handler, as whom and how it ended. Nothing kept in Postgres holds them either.
  assert.deepEqual(said.filter(line => line.includes(Q) || line.includes(ROLE)), []);
  assert.deepEqual(pageCalls(said), [...Array.from({ length: 2 }, () => ["people", "owner", "ok"]), ...Array.from({ length: 5 }, () => ["people", "owner", "request"])]);
  const { rows: [kept] } = await node.db.query(`select
    (select count(*)::int from bot_events e where e::text ~ $1) as events,
    (select count(*)::int from bot_event_payloads p where p::text ~ $1) as payloads,
    (select count(*)::int from bot_logs l where l::text ~ $1) as logs`, [`${Q}|${ROLE}`]);
  assert.deepEqual(kept, { events: 0, payloads: 0, logs: 0 });
  // A crash's text is the owner's to read.
  assert.match((await call("owner-boom-1", "boom")).value.error.message, /crash-text-7731/);
  assert.equal((await call("stale-call-1", "add", { version: version + 1 })).status, 409);
  who = M; manager = true;
  assert.equal((await call("manager-add-1")).value.result.rights, "manager");
  const adminTree = await request(`/index?guild=${G}`);
  assert.match(JSON.stringify(adminTree.value), /admin/);
  assert.doesNotMatch(JSON.stringify(adminTree.value), /private/);
  manager = false;
  const tree = await request(`/index?guild=${G}`);
  assert.equal(tree.status, 200);
  assert.doesNotMatch(JSON.stringify(tree.value), /secret|admin|Settings|"add"/);
  assert.equal((await call("member-add-1")).status, 403);
  assert.equal((await call("member-join-1", "join")).status, 200);
  assert.equal((await read("secret")).value[0].error.status, 403);
  // A member's list fetch is theirs to make. What `input` refuses is the general line for them: the reason is the owner's.
  assert.deepEqual((await list({ q: Q, page: 3, limit: 25 })).value, { rows: [{ member: M, asked: { q: Q, page: 3, limit: 25 } }] });
  assert.deepEqual(await list({ page: "2" }), { ok: false, error: { status: 400, code: "request", message: "Couldn't load this. Try again." } });
  // The bot's own no (call.refuse) is words for whoever pressed: 400 refused with the bot's line for a member too,
  // the same again for a retry of that call id, and inside the fetch's own answer for a data handler.
  const NO = "You need Ban Members", SHUT = "Only this server's staff can see this.";
  const refusals = await logged(async () => {
    const first = await call("member-gate-1", "gate");
    assert.equal(first.status, 400);
    assert.equal(first.value.error.code, "refused");
    assert.match(first.value.error.message, /^You need Ban Members [a-z0-9]+$/);
    // A rerun chooses new words; only replaying the saved refusal gives this exact answer.
    assert.deepEqual(await call("member-gate-1", "gate"), first);
    assert.deepEqual((await read("closed")).value[0], { ok: false, error: { status: 400, code: "refused", message: SHUT } });
  });
  // No log line holds the words, and a refusal is no event: nothing for an alert, an error rate or self-heal to count.
  assert.deepEqual(refusals.filter(line => line.includes(NO) || line.includes(SHUT)), []);
  assert.deepEqual(pageCalls(refusals), [["gate", "member", "refused"], ["gate", "member", "refused"], ["closed", "member", "refused"]]);
  const { rows: [quiet] } = await node.db.query("select count(*)::int as n from bot_events e where e.name in ('gate', 'closed') or e.reason = 'refused' or e::text ~ 'Ban Members|staff can see'");
  assert.equal(quiet.n, 0);
  // A crash beside it is still the general line for a member. Neither kept what its method wrote first.
  assert.deepEqual(await call("member-boom-1", "boom"), { status: 400, value: { error: { code: "code", message: "Couldn't load this. Try again." } } });
  assert.deepEqual((await read("rows")).value[0].value.map((row: { v: string }) => row.v).sort(), ["manager", "owner"]);
  member = false;
  assert.equal((await request(`?guild=${G}`)).status, 403);
  member = true; manager = true; asks = 0; removeAt = Infinity;
  assert.equal((await call("shared-answer-add")).status, 200);
  assert.equal(asks, 1, "methods refresh once before loading, and short turns reuse that answer");
  asks = 0; removeAt = 1;
  assert.equal((await call("removed-before-dispatch")).status, 403);
  assert.equal(asks, 1);
  removeAt = Infinity;
  const database = await (node.dispatcher as any).options.store.open("pages");
  for (const [id, turn, demote] of [["removed-queued-add", 1, false], ["removed-second-wait", 2, true]] as const) {
    await t.test(id, async () => {
      const begin = database.beginEvent.bind(database);
      let turns = 0;
      asks = 0; member = true; manager = true;
      database.beginEvent = async (...args: any[]) => {
        if (++turns !== turn) return begin(...args);
        // Hold a real turn ahead of this call, including the post-claim barrier in the second case.
        await begin("interactive");
        const queued = begin(...args);
        await new Promise(resolve => setTimeout(resolve, 3_100));
        if (demote) manager = false;
        else member = false;
        database.abortEvent();
        return queued;
      };
      try {
        assert.equal((await call(id)).status, 403);
        assert.equal(asks, 2, "a long queue wait refreshes Discord again");
      } finally {
        database.beginEvent = begin;
        member = true; manager = true;
      }
    });
  }
  asks = 0;
  const batch = await request("/data", { ...scope, fetches: [{ name: "rows", args: {} }, { name: "admin", args: {} }] });
  assert.ok(batch.value.every((result: any) => result.ok));
  assert.equal(asks, 1, "the whole batch shares one Discord answer");
  for (const status of [429, 503]) {
    discordError = status;
    const failed = await read("rows");
    assert.equal(failed.value[0].error.code, "page_unavailable");
    assert.equal(failed.value[0].error.status, status);
  }
  discordError = 0;
  assert.equal((await request("?preview=true")).status, 404);
  who = U;
  const preview = await request("/index?preview=true");
  assert.equal(preview.status, 200);
  const previewScope = { preview: true, guild: null, version: preview.value.version };
  assert.equal((await call("preview-add-1", "add", previewScope)).status, 200);
  assert.deepEqual((await read("rows", previewScope)).value[0].value, [{ v: "owner" }]);
  assert.equal((await read("rows")).value[0].value.length, 3);
  files = { ...files, "ui/index.tsx": page + "\n" };
  assert.equal((await call("preview-stale-1", "add", previewScope)).status, 409);
  // A shared bot's collaborator (src/api/sharing.ts) counts as its owner on its pages, in a server they aren't in and
  // in preview; once removed, neither.
  const C = "300000000000000003";
  await node.db.query("insert into users(id,name) values ($1,'Collaborator')", [C]);
  await node.db.query("insert into bot_shares(bot) values ('pages')");
  await node.db.query("insert into bot_collaborators(bot,person) values ('pages',$1)", [C]);
  who = C; member = false; manager = false;
  assert.equal((await request(`?guild=${G}`)).status, 200);
  assert.equal((await call("collaborator-add-1")).value.result.rights, "owner");
  const theirs = await request("/index?preview=true");
  assert.equal(theirs.status, 200);
  const theirScope = { preview: true, guild: null, version: theirs.value.version };
  assert.equal((await call("collaborator-preview-1", "add", theirScope)).status, 200);
  // In an other server, ownership and editing alone cannot make web-origin events there.
  await node.db.query("insert into bot_public_servers (bot, guild) values ('pages', $1)", [G]);
  for (const person of [U, C]) {
    who = person; member = true; manager = false;
    assert.equal((await call(`public-denied-${person}`)).status, 403);
    manager = true;
    const allowed = await call(`public-manager-${person}`);
    assert.equal(allowed.status, 200, JSON.stringify(allowed));
    assert.equal(allowed.value.result.rights, "manager");
  }
  await node.db.query("delete from bot_public_servers where bot = 'pages'");
  who = C; member = false; manager = false;
  await node.db.query("delete from bot_collaborators where bot = 'pages' and person = $1", [C]);
  assert.equal((await request("/index?preview=true")).status, 404);
  assert.equal((await call("removed-preview-1", "add", theirScope)).status, 404);
  assert.equal((await request(`?guild=${G}`)).status, 403);
  who = U; member = true;
  const disabled = createApi({ publicUrl: "https://example.test", bots, auth, guildAccess: access, pagesEnabled: false } as any);
  assert.equal((await disabled(new Request(`https://example.test/api/bots/pages/pages?guild=${G}`)))?.status, 404);
  assert.equal((await request("/call", { ...scope, id: "x", method: "add", args: {} })).status, 400);
  const guarded = createApi({ publicUrl: "https://example.test", bots, auth, guildAccess: access } as any);
  const burst = await Promise.all(Array.from({ length: 3 }, () => guarded(new Request("https://example.test/api/bots/pages/pages/data", {
    method: "POST", headers: { "content-type": "application/json", "x-requested-with": "fetch" },
    body: JSON.stringify({ ...scope, fetches: Array.from({ length: 30 }, () => ({ name: "absent", args: {} })) }),
  }))));
  assert.equal(burst[2]?.status, 429);
  assert.ok((await burst[2]!.json()).error.retryAfterMs > 0);

});

const viewSource = `export const manifest = { config: { greeting: { type: "text", label: "Greeting", default: "hi" } } };
export const ui = {
 data: {
  everyone: { access: "member", async run() { return "for everyone"; } },
  admin: { access: "guildAdmin", async run() { return "admin only"; } },
  mine: { async run() { return "owner only"; } }
 },
 methods: {
  join: { access: "member", async run(_, ctx, call) { return call; } },
  manage: { access: "guildAdmin", async run(_, ctx, call) { return call; } },
  own: { async run(_, ctx, call) { return call; } }
 }
}; export default { async message() {} };`;
const viewPages = {
  "ui/index.tsx": `import { Page, Text, Button, Section, Settings, bot } from "@camel/ui";
export default (<Page title="Everyone" access="member"><Text>{bot.data("everyone")}</Text><Section><Text>{bot.data("admin")}</Text><Button action={bot.method("manage")} label="Manage"/><Settings/></Section><Text>{bot.data("mine")}</Text><Button action={bot.method("own")} label="Own"/><Button action={bot.method("join")} label="Join"/></Page>);`,
  "ui/admins.tsx": `import { Page, Text, bot } from "@camel/ui";
export default (<Page title="Admins" access="guildAdmin" activity><Text>{bot.data("admin")}</Text></Page>);`,
  "ui/mine.tsx": `import { Page, Text, bot } from "@camel/ui";
export default (<Page title="Mine"><Text>{bot.data("mine")}</Text></Page>);`,
};

test("HTTP pages: access on every summary, and the owner's preview as its admin or member", { skip: !existsSync(v8ExecBinary()) && !process.env.CI, timeout: 120_000 }, async t => {
  const rest = await new FakeRest().start();
  rest.handler = req => /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 2 });
  const node = await createNode({ node: "page-view-as", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false } });
  t.after(async () => { await node.crash(); v8.close(); await rest.stop(); });
  await node.directory.upsertBot({ id: "pages", name: "pages", description: "Pages" });
  await node.directory.bind("pages", G, ["200000000000000001"]);
  await node.db.query("insert into users(id,name) values ($1,'Owner'),($2,'Manager')", [U, M]);
  await node.db.query("insert into app_bots(bot,owner) values ('pages',$1)", [U]);
  await node.db.query("insert into sessions(id,user_id,discord_tokens,expires_at) values ('test-session',$1,'fake',now() + interval '1 hour')", [M]);
  let files: Record<string, string> = { "bot.ts": viewSource, ...viewPages };
  const bots = new Bots({ db: node.db, pool: v8, versions: node.versions, dispatcher: node.dispatcher, rest: {}, drafts: { read: async () => ({ files, problems: [], ignored: [] }) } } as any);
  const build = await bots.bundle("pages", files);
  assert.ok(build.ok);
  const { version } = await node.versions.create("pages", build.script, build.manifest, { pages: build.pages });
  await node.release("pages", version);
  let who = U;
  const auth = { session: async () => ({ id: "test-session", user: { id: who, name: "Viewer" } }), accessToken: async () => "fake",
    discord: async () => [{ id: G, name: "Server", permissions: "32" }] };
  const api = createApi({ publicUrl: "https://example.test", bots, auth, guildAccess: new GuildAccess({ db: node.db, auth: auth as any }) } as any);
  const request = async (path: string, input?: unknown) => {
    const res = (await api(new Request(`https://example.test/api/bots/pages/pages${path}`, input ? { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "fetch" }, body: JSON.stringify(input) } : {})))!;
    return { status: res.status, value: await res.json() as any };
  };
  const accessOf = (pages: Array<{ id: string; access: string }>) => Object.fromEntries(pages.map(page => [page.id, page.access]));
  const everyPage = { admins: "guildAdmin", index: "member", mine: "owner" };

  // Every summary says who its page is for, live and in the preview; none of these is the generated page.
  const live = await request(`?guild=${G}`);
  assert.equal(live.status, 200, JSON.stringify(live));
  assert.deepEqual(accessOf(live.value), everyPage);
  assert.ok(live.value.every((page: object) => !("generated" in page)));
  const mine = await request("?preview=true");
  assert.deepEqual(accessOf(mine.value), everyPage);
  // The list comes sorted: ui/index.tsx first though "admins" is before it by path, then the rest by path.
  for (const list of [live.value, mine.value]) {
    assert.deepEqual(list.map((page: { id: string }) => page.id), ["index", "admins", "mine"]);
    const marked = list.filter((page: object) => "activity" in page);
    assert.deepEqual(marked.map((page: { id: string; activity: boolean }) => [page.id, page.activity]), [["admins", true]]);
  }

  // Without `as`, and as the owner, the preview is what it was.
  assert.deepEqual((await request("?preview=true&as=owner")).value, mine.value);
  const whole = await request("/index?preview=true");
  assert.deepEqual((await request("/index?preview=true&as=owner")).value, whole.value);
  for (const part of [/"mine"/, /"own"/, /"admin"/, /"manage"/, /Settings/]) assert.match(JSON.stringify(whole.value.tree), part);

  // A tab says which kit it draws with `kit`. No page here needs one, so it changes nothing.
  assert.deepEqual((await request("/index?preview=true&kit=2")).value, whole.value);
  // The same pages marked as needing kit 2: a tab that asks without `kit` (one from before kits) is told to reload,
  // first on the page, in the draft and in a server; a tab that says its kit gets the page as it is.
  // Pages that need another kit come from other source, so they carry another sourceHash: the server keeps what one
  // version's pages show, by each page's source.
  const pageBuild = bots.pageBuild.bind(bots);
  (bots as any).pageBuild = async (...given: Parameters<typeof pageBuild>) => {
    const built: any = await pageBuild(...given);
    return { ...built, pages: built.pages?.map((tree: { sourceHash: string }) => ({ ...tree, kit: 2, sourceHash: `${tree.sourceHash}-kit2` })) };
  };
  const reloadLine = { t: "Text", p: {}, c: [{ lit: "Reload this tab to see the whole page." }] };
  for (const where of ["preview=true", `guild=${G}`]) {
    const old = (await request(`/index?${where}`)).value.tree, current = (await request(`/index?${where}&kit=2`)).value.tree;
    assert.equal(current.kit, 2);
    assert.doesNotMatch(JSON.stringify(current), /Reload this tab/);
    assert.deepEqual(old.root.c, [reloadLine, ...current.root.c], where);
    assert.deepEqual({ ...old, root: current.root }, current, "nothing else of the tree changes");
  }
  (bots as any).pageBuild = pageBuild;

  // As the admin: no owner-only page, and no owner-only part of a page.
  assert.deepEqual(accessOf((await request("?preview=true&as=admin")).value), { admins: "guildAdmin", index: "member" });
  assert.equal((await request("/mine?preview=true&as=admin")).status, 404);
  const asAdmin = await request("/index?preview=true&as=admin");
  assert.equal(asAdmin.status, 200, JSON.stringify(asAdmin));
  for (const part of [/"admin"/, /"manage"/, /Settings/, /"join"/]) assert.match(JSON.stringify(asAdmin.value.tree), part);
  assert.doesNotMatch(JSON.stringify(asAdmin.value.tree), /"mine"|"own"/);

  // As the member: no admin or owner page, and no admin-only part of a page.
  assert.deepEqual(accessOf((await request("?preview=true&as=member")).value), { index: "member" });
  for (const page of ["admins", "mine"]) assert.equal((await request(`/${page}?preview=true&as=member`)).status, 404);
  const asMember = await request("/index?preview=true&as=member");
  assert.equal(asMember.status, 200, JSON.stringify(asMember));
  for (const part of [/"everyone"/, /"join"/]) assert.match(JSON.stringify(asMember.value.tree), part);
  assert.doesNotMatch(JSON.stringify(asMember.value.tree), /"admin"|"manage"|"mine"|"own"|Settings|greeting/);
  assert.equal(asMember.value.version, whole.value.version, "the draft is the same one, whoever looks");

  // Data and methods run with the narrower rights: an admin's as the owner themself, a member's as the test server's Sam.
  const previewed = (as: string | undefined, rest: object) => ({ preview: true, guild: null, version: whole.value.version, ...(as ? { as } : {}), ...rest });
  const read = async (as: string | undefined, name: string) => (await request("/data", previewed(as, { fetches: [{ name, args: {} }] }))).value[0];
  const call = (as: string | undefined, id: string, method: string) => request("/call", previewed(as, { id, method, args: {} }));
  assert.equal((await read("member", "everyone")).value, "for everyone");
  assert.equal((await read("member", "admin")).error.status, 403);
  assert.equal((await read("member", "mine")).error.status, 403);
  assert.equal((await read("admin", "admin")).value, "admin only");
  assert.equal((await read("admin", "mine")).error.status, 403);
  assert.equal((await read(undefined, "mine")).value, "owner only");
  const joined = await call("member", "as-member-join", "join");
  assert.equal(joined.status, 200, JSON.stringify(joined));
  assert.deepEqual([joined.value.result.rights, joined.value.result.user.name, joined.value.result.preview], ["member", "Sam", true]);
  assert.equal((await call("member", "as-member-manage", "manage")).status, 403);
  assert.equal((await call("member", "as-member-own", "own")).status, 403);
  const managed = await call("admin", "as-admin-manage", "manage");
  assert.equal(managed.status, 200, JSON.stringify(managed));
  assert.deepEqual([managed.value.result.rights, managed.value.result.user.id], ["manager", U]);
  assert.equal((await call("admin", "as-admin-own", "own")).status, 403);
  const owned = await call(undefined, "as-owner-own", "own");
  assert.deepEqual([owned.value.result.rights, owned.value.result.user.id], ["owner", U]);

  // Another value is a 400, in the query and in the body.
  assert.equal((await request("?preview=true&as=visitor")).status, 400);
  assert.equal((await request("/index?preview=true&as=")).status, 400);
  assert.equal((await request("/data", previewed("visitor", { fetches: [{ name: "everyone", args: {} }] }))).status, 400);
  assert.equal((await call("visitor", "as-visitor-join", "join")).status, 400);

  // The live routes never take it, for the owner either.
  assert.equal((await request(`?guild=${G}&as=member`)).status, 400);
  assert.equal((await request(`/index?guild=${G}&as=admin`)).status, 400);
  assert.equal((await request("/data", { guild: G, preview: false, version, as: "member", fetches: [{ name: "everyone", args: {} }] })).status, 400);
  assert.equal((await request("/call", { guild: G, preview: false, version, as: "member", id: "as-live-join", method: "join", args: {} })).status, 400);

  // Someone who isn't the owner is refused the preview as before, whatever `as` says. Their live view is their own.
  who = M;
  for (const as of ["owner", "admin", "member"]) {
    assert.equal((await request(`?preview=true&as=${as}`)).status, 404);
    assert.equal((await request(`/index?preview=true&as=${as}`)).status, 404);
    assert.equal((await call(as, `as-${as}-stranger`, "join")).status, 404);
    assert.equal((await read(as, "everyone")).error.status, 404);
  }
  assert.deepEqual(accessOf((await request(`?guild=${G}`)).value), { admins: "guildAdmin", index: "member" });
  who = U;

  // Every summary carries its page's change id: the one the page itself answers, whoever looks, live and in the preview.
  const hashOf = (pages: Array<{ id: string; sourceHash: string }>) => Object.fromEntries(pages.map(page => [page.id, page.sourceHash]));
  const hashes = hashOf(mine.value);
  assert.equal(hashes.index, whole.value.tree.sourceHash);
  assert.equal(new Set(Object.values(hashes)).size, 3, "each page has its own");
  assert.deepEqual(hashOf(live.value), hashes, "the release is this draft");
  assert.equal(hashOf((await request("?preview=true&as=member")).value).index, asMember.value.tree.sourceHash);
  assert.equal(asMember.value.tree.sourceHash, hashes.index);
  // It is new when the page's file changes, and only that page's.
  files = { ...files, "ui/index.tsx": `${viewPages["ui/index.tsx"]}\n` };
  const edited = hashOf((await request("?preview=true")).value);
  assert.notEqual(edited.index, hashes.index);
  assert.equal(edited.index, (await request("/index?preview=true")).value.tree.sourceHash);
  assert.deepEqual({ ...edited, index: hashes.index }, hashes);
  assert.deepEqual(hashOf((await request(`?guild=${G}`)).value), hashes, "the servers' pages are still the release's");

  // A bot with no page of its own: the generated Settings page says so, in the draft and once released.
  files = { "bot.ts": viewSource };
  const generatedHash = (await request("/index?preview=true")).value.tree.sourceHash;
  assert.notEqual(generatedHash, edited.index);
  const settingsOnly = [{ id: "index", title: "Settings", access: "guildAdmin", sourceHash: generatedHash, generated: true }];
  assert.deepEqual((await request("?preview=true")).value, settingsOnly);
  assert.deepEqual((await request("?preview=true&as=admin")).value, settingsOnly);
  assert.deepEqual((await request("?preview=true&as=member")).value, []);
  const plain = await bots.bundle("pages", files);
  assert.ok(plain.ok);
  await node.release("pages", (await node.versions.create("pages", plain.script, plain.manifest, { pages: plain.pages })).version);
  assert.deepEqual((await request(`?guild=${G}`)).value, settingsOnly);
});

const SAID = "ledger row 4217 is not a number";
const saidSource = `export const manifest = { config: { greeting: { type: "text", label: "Greeting", default: "hi" } } };
export const ui = {
 data: {
  everyone: { access: "member", async run() { return "for everyone"; } },
  season: { access: "guildAdmin", async run() { return { name: "Season 4" }; } },
  boom: { access: "member", async run() { throw new Error("${SAID}"); } }
 },
 methods: {
  join: { access: "member", async run(_, ctx, call) { return call; } },
  manage: { access: "guildAdmin", async run(_, ctx, call) { return call; } },
  own: { async run(_, ctx, call) { return call; } },
  explode: { access: "member", async run() { throw new Error("${SAID}"); } }
 }
}; export default { async message() {} };`;
const saidPages = {
  "ui/index.tsx": `import { Page, Text, Button, bot } from "@camel/ui";
export default (<Page title="Everyone" access="member"><Text>{bot.data("everyone")}</Text><Button action={bot.method("own")} label="Own"/><Button action={bot.method("manage")} label="Manage"/><Button action={bot.method("join")} label="Join"/><Button action={bot.method("explode")} label="Explode"/><Text>{bot.data("boom")}</Text></Page>);`,
  // For members, with a title read from data only an admin may read.
  "ui/season.tsx": `import { Page, Text, bot } from "@camel/ui";
export default (<Page title={bot.data("season").name} access="member"><Text>{bot.data("everyone")}</Text></Page>);`,
};

test("HTTP pages: what a handler said stays with the bot's people, and who may look at a preview as someone else", { skip: !existsSync(v8ExecBinary()) && !process.env.CI, timeout: 120_000 }, async t => {
  skewedClock(t);
  const rest = await new FakeRest().start();
  rest.handler = req => /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 2 });
  const node = await createNode({ node: "page-said", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false } });
  t.after(async () => { await node.crash(); v8.close(); await rest.stop(); });
  // The owner, a person of the bot's server, an editor of the shared bot, and someone with no tie to it at all.
  const C = "300000000000000003", STRANGER = "300000000000000004";
  await node.directory.upsertBot({ id: "pages", name: "pages", description: "Pages" });
  await node.directory.bind("pages", G, ["200000000000000001"]);
  await node.db.query("insert into users(id,name) values ($1,'Owner'),($2,'Manager'),($3,'Editor')", [U, M, C]);
  await node.db.query("insert into app_bots(bot,owner) values ('pages',$1)", [U]);
  await node.db.query("insert into sessions(id,user_id,discord_tokens,expires_at) values ('test-session',$1,'fake',now() + interval '1 hour')", [M]);
  const files = { "bot.ts": saidSource, ...saidPages };
  const bots = new Bots({ db: node.db, pool: v8, versions: node.versions, dispatcher: node.dispatcher, rest: {}, drafts: { read: async () => ({ files, problems: [], ignored: [] }) } } as any);
  const build = await bots.bundle("pages", files);
  assert.ok(build.ok);
  const { version } = await node.versions.create("pages", build.script, build.manifest, { pages: build.pages });
  await node.release("pages", version);
  let who = U, manager = true;
  const auth = { session: async () => ({ id: "test-session", user: { id: who, name: "Viewer" } }), accessToken: async () => "fake",
    discord: async () => who === STRANGER ? [] : [{ id: G, name: "Server", permissions: manager ? "32" : "0" }] };
  const api = createApi({ publicUrl: "https://example.test", bots, auth, guildAccess: new GuildAccess({ db: node.db, auth: auth as any }) } as any);
  const request = async (path: string, input?: unknown) => {
    lapse();
    const res = (await api(new Request(`https://example.test/api/bots/pages/pages${path}`, input ? { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "fetch" }, body: JSON.stringify(input) } : {})))!;
    return { status: res.status, value: await res.json() as any };
  };
  const live = { guild: G, preview: false, version };
  const draft = { guild: null, preview: true, version: (await request("/index?preview=true")).value.version as number };
  const call = (scope: object, id: string, method: string) => request("/call", { ...scope, id, method, args: {} });

  // A data handler and a method that throw. What the code said is for the people who work on the bot, looking as
  // themselves. Anyone else gets the plain sentence, and nothing of what the code said anywhere in the answer.
  const said = new RegExp(SAID), plain = "Couldn't load this. Try again.";
  let presses = 0;
  const failing = async (scope: object) => {
    const read = await request("/data", { ...scope, fetches: [{ name: "boom", args: {} }] });
    const pressed = await call(scope, `said-explode-${++presses}`, "explode");
    assert.deepEqual([read.status, read.value[0]?.ok, pressed.status], [200, false, 400], JSON.stringify([read, pressed]));
    return { messages: [read.value[0].error.message, pressed.value.error.message] as string[], whole: JSON.stringify([read.value, pressed.value]) };
  };
  const hidden = async (scope: object) => {
    const answer = await failing(scope);
    assert.deepEqual(answer.messages, [plain, plain]);
    assert.doesNotMatch(answer.whole, said);
  };
  for (const scope of [live, draft]) for (const message of (await failing(scope)).messages) assert.match(message, said);
  await hidden({ ...draft, as: "admin" });
  await hidden({ ...draft, as: "member" });
  who = M;
  for (manager of [true, false]) await hidden(live);
  manager = true;

  // A member's list leaves out a page whose title is read from data they may not read: the whole page is pruned, so
  // its title's handler never runs for them. An admin's list has it, with the title.
  const titles = async (query: string) => Object.fromEntries(((await request(query)).value as Array<{ id: string; title: string }>).map(page => [page.id, page.title]));
  const all = { index: "Everyone", season: "Season 4" };
  assert.deepEqual(await titles(`?guild=${G}`), all);
  manager = false;
  assert.deepEqual(await titles(`?guild=${G}`), { index: "Everyone" });
  assert.equal((await request(`/season?guild=${G}`)).status, 404);
  manager = true; who = U;
  assert.deepEqual(await titles("?preview=true&as=admin"), all);
  assert.deepEqual(await titles("?preview=true&as=member"), { index: "Everyone" });

  // Someone with no tie to the bot is refused its preview with `as` exactly as without it.
  who = STRANGER;
  const refused = await request("?preview=true");
  assert.equal(refused.status, 404);
  for (const as of ["owner", "admin", "member"]) {
    assert.deepEqual(await request(`?preview=true&as=${as}`), refused);
    assert.deepEqual(await request(`/index?preview=true&as=${as}`), refused);
    assert.deepEqual(await call({ ...draft, as }, `stranger-join-${as}`, "join"), refused);
    assert.equal((await request("/data", { ...draft, as, fetches: [{ name: "everyone", args: {} }] })).value[0].error.status, 404);
  }

  // A shared bot's editor works on the bot (`bots.worked`), so the preview is theirs to look at as an admin or as a
  // member too, with those narrower rights. As themselves they have the owner's.
  await node.db.query("insert into bot_shares(bot) values ('pages')");
  await node.db.query("insert into bot_collaborators(bot,person) values ('pages',$1)", [C]);
  who = C;
  const asAdmin = await request("/index?preview=true&as=admin");
  assert.equal(asAdmin.status, 200, JSON.stringify(asAdmin));
  assert.doesNotMatch(JSON.stringify(asAdmin.value.tree), /"own"/);
  assert.match(JSON.stringify((await request("/index?preview=true")).value.tree), /"own"/);
  const managed = await call({ ...draft, as: "admin" }, "editor-admin-manage", "manage");
  assert.deepEqual([managed.status, managed.value.result?.rights, managed.value.result?.user.id], [200, "manager", C], JSON.stringify(managed));
  assert.equal((await call({ ...draft, as: "admin" }, "editor-admin-own", "own")).status, 403);
  const joined = await call({ ...draft, as: "member" }, "editor-member-join", "join");
  assert.deepEqual([joined.status, joined.value.result?.rights, joined.value.result?.user.name], [200, "member", "Sam"], JSON.stringify(joined));
  assert.equal((await call({ ...draft, as: "member" }, "editor-member-manage", "manage")).status, 403);
  assert.equal((await call(draft, "editor-own-own", "own")).value.result.rights, "owner");
  for (const message of (await failing(draft)).messages) assert.match(message, said);
  await hidden({ ...draft, as: "admin" });

  // The owner loses the bot after reading its preview. A press as an admin is refused before anything is run...
  who = U;
  assert.equal((await request("/index?preview=true&as=admin")).status, 200);
  await node.db.query("update app_bots set owner = $1 where bot = 'pages'", [M]);
  assert.equal((await call({ ...draft, as: "admin" }, "lost-before-press", "manage")).status, 404);
  await node.db.query("update app_bots set owner = $1 where bot = 'pages'", [U]);
  // ...and one that was let in while they still had it is refused when its turn comes: the check there is on the
  // person who pressed, not on the admin they looked as.
  const authorize = node.dispatcher.authorizePage!;
  node.dispatcher.authorizePage = async (event, waitMs) => {
    await node.db.query("update app_bots set owner = $1 where bot = 'pages'", [M]);
    return authorize(event, waitMs);
  };
  const late = await call({ ...draft, as: "admin" }, "lost-while-queued", "manage");
  assert.deepEqual([late.status, late.value.error?.code], [403, "page_forbidden"], JSON.stringify(late));
  node.dispatcher.authorizePage = authorize;
});

test("viewer guard has a 60 burst and 300/min refill, with separate bots and viewers", () => {
  const guard = new PageGuard();
  for (let i = 0; i < 60; i++) guard.take("b", "u", 1, 1000);
  assert.throws(() => guard.take("b", "u", 1, 1000), (e: any) => e.status === 429 && e.retryAfter === 1);
  guard.take("b", "v", 60, 1000); guard.take("c", "u", 60, 1000);
  guard.take("b", "u", 1, 1200);
  assert.throws(() => guard.take("b", "u", 1, 1200));
  guard.take("b", "u", 60, 13200);
});

test("image proxy exact hosts, sniffing, bounds and no credential forwarding", async () => {
  const png = Buffer.from([137,80,78,71,13,10,26,10]);
  let called = 0;
  const fetcher = (async (_url: unknown, init: RequestInit) => { called++; assert.equal(init.credentials, "omit"); assert.equal(init.redirect, "error"); assert.deepEqual(init.headers, { accept: "image/*" }); return new Response(png, { headers: { "content-type": "image/wrong", "set-cookie": "secret" } }); }) as typeof fetch;
  const req = (url: string) => new Request(`https://example.test/api/pages/img?u=${encodeURIComponent(url)}`, { headers: { cookie: "secret", authorization: "secret" } });
  for (const host of ["cdn.discordapp.com", "media.discordapp.net", "images.example.test"]) {
    const res = await pageImage(req(`https://${host}/x`), "images.example.test", fetcher);
    assert.equal(res.headers.get("cache-control"), "private, max-age=300");
    assert.equal(res.headers.get("content-type"), "image/png"); assert.equal(res.headers.get("set-cookie"), null);
  }
  for (const url of ["http://cdn.discordapp.com/a", "https://cdn.discordapp.com.evil.test/a", "https://user:pass@cdn.discordapp.com/a", "https://127.0.0.1/a", "https://cdn.discordapp.com:8443/a"]) await assert.rejects(pageImage(req(url), undefined, fetcher));
  assert.equal(called, 3);
  for (const res of [new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }), new Response(png, { headers: { "content-type": "text/html" } }), new Response(png, { headers: { "content-type": "image/png", "content-length": "6000000" } }), new Response(new Uint8Array(5 * 1024 * 1024 + 1), { headers: { "content-type": "image/png" } })]) {
    await assert.rejects(pageImage(req("https://cdn.discordapp.com/a"), undefined, (async () => res) as typeof fetch));
  }
});

test("image proxy: Discord avatars and emoji images stay private for a day, other images for five minutes", async () => {
  const png = Buffer.from([137,80,78,71,13,10,26,10]);
  const fetcher = (async () => new Response(png, { headers: { "content-type": "image/png" } })) as typeof fetch;
  const kept = async (url: string) => (await pageImage(new Request(`https://example.test/api/pages/img?u=${encodeURIComponent(url)}`), "images.example.test", fetcher)).headers.get("cache-control");
  const hash = "1f0e3dad99908345f7439f8ffabdffc4";
  // A person's avatar (still or moving), theirs in one server, and a default one: the three Discord gives a bot.
  for (const url of [
    `https://cdn.discordapp.com/avatars/${M}/${hash}.png?size=64`,
    `https://cdn.discordapp.com/avatars/${M}/a_${hash}.gif`,
    `https://cdn.discordapp.com/avatars/${M}/${hash}.webp?size=64`,
    `https://cdn.discordapp.com/avatars/${M}/${hash}.jpg`,
    `https://cdn.discordapp.com/guilds/${G}/users/${M}/avatars/${hash}.png?size=64`,
    "https://cdn.discordapp.com/embed/avatars/3.png",
    ...["png", "webp", "gif", "jpg", "avif"].map(ext => `https://cdn.discordapp.com/emojis/${M}.${ext}?size=64`),
  ]) assert.equal(await kept(url), "private, max-age=86400", url);
  // Another allowed host, another kind of picture, or a path that only looks like one: as before.
  for (const url of [
    `https://media.discordapp.net/avatars/${M}/${hash}.png`,
    `https://images.example.test/avatars/${M}/${hash}.png`,
    `https://cdn.discordapp.com/attachments/${G}/${M}/photo.png`,
    `https://cdn.discordapp.com/icons/${G}/${hash}.png`,
    `https://cdn.discordapp.com/avatars/${M}/${hash}.avif`,
    `https://cdn.discordapp.com/avatars/${M}/${hash}.png/more.png`,
    `https://cdn.discordapp.com/x/avatars/${M}/${hash}.png`,
    `https://cdn.discordapp.com/avatars/${M}/..%2f${hash}.png`,
    `https://cdn.discordapp.com/avatars/${hash}.png`,
    "https://cdn.discordapp.com/embed/avatars/3.gif",
    `https://media.discordapp.net/emojis/${M}.png`,
    `https://images.example.test/emojis/${M}.png`,
    `https://cdn.discordapp.com/emojis/${M}.png/more.png`,
    `https://cdn.discordapp.com/x/emojis/${M}.png`,
  ]) assert.equal(await kept(url), "private, max-age=300", url);
});

test("user formatting resolves table fields on the server, caps lookups and keeps missing ids", async () => {
  const { formatPageUsers, formatPageTreeUsers } = await import("../src/api/page-users.ts");
  const { compilePages } = await import("../src/api/pages.ts");
  const tree = compilePages({ "ui/index.tsx": 'import { Page, Table, Stat, bot } from "@camel/ui"; export default (<Page title="People"><Stat label="Owner" value="300000000000000001" format="user"/><Table of={bot.data("people")} columns={[{ key: "id", label: "Person", format: "user" }]}/></Page>);' }, { ui: { data: { people: { access: "owner", input: { type: "object" } } }, methods: {} } } as any).pages[0];
  assert.ok(tree);
  const names = new Map<string, Promise<string>>();
  let asks = 0;
  const lookup = async (id: string) => { asks++; return id === U ? "Ana" : null; };
  const shown = await formatPageTreeUsers(tree, {}, names, lookup);
  assert.match(JSON.stringify(shown), /@Ana/);
  const rows = Array.from({ length: 110 }, (_, i) => ({ id: String(BigInt(U) + BigInt(i)) }));
  const result = await formatPageUsers([tree], "people", rows, names, lookup) as typeof rows;
  assert.equal(result[0].id, "@Ana");
  assert.equal(result[1].id, rows[1].id);
  assert.equal(asks, 100);
  assert.equal(rows[0].id, U, "formatting never mutates the handler result");
});


test("image proxy requires sign-in and charges the viewer before fetching", async () => {
  let signed = false;
  const api = createApi({ publicUrl: "https://example.test", auth: { session: async () => signed ? { id: "s", user: { id: U } } : null }, bots: {} } as any);
  const req = () => new Request("https://example.test/api/pages/img?u=invalid");
  assert.equal((await api(req()))?.status, 401);
  signed = true;
  for (let i = 0; i < 60; i++) assert.equal((await api(req()))?.status, 400);
  assert.equal((await api(req()))?.status, 429);
});

test("image proxy caps concurrent fetches and releases slots after failure", async () => {
  const { MAX_PAGE_IMAGES } = await import("../src/api/page-image.ts");
  const req = new Request("https://example.test/api/pages/img?u=https://cdn.discordapp.com/a");
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const fetcher = (async () => { await wait; throw new Error("fetch failed"); }) as typeof fetch;
  const pending = Array.from({ length: MAX_PAGE_IMAGES }, () => pageImage(req, undefined, fetcher).catch(() => {}));
  await assert.rejects(pageImage(req, undefined, fetcher), (e: any) => e.status === 503);
  release(); await Promise.all(pending);
  await assert.rejects(pageImage(req, undefined, fetcher), /fetch failed/);
});


test("image proxy limits each viewer to four concurrent fetches within the node cap", async () => {
  const req = new Request("https://example.test/api/pages/img?u=https://cdn.discordapp.com/a");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fetcher = (async () => { await gate; throw new Error("failed"); }) as typeof fetch;
  const pending = Array.from({ length: 4 }, () => pageImage(req, undefined, fetcher, U).catch(() => {}));
  await assert.rejects(pageImage(req, undefined, fetcher, U), (error: any) => error.status === 429 && error.retryAfter === 1);
  pending.push(pageImage(req, undefined, fetcher, M).catch(() => {}));
  release(); await Promise.all(pending);
  await assert.rejects(pageImage(req, undefined, fetcher, U), /failed/);
});

test("kit 3 picks and Message mentions cross the real page executor with injected trees", { skip: !existsSync(v8ExecBinary()) && !process.env.CI, timeout: 120_000 }, async t => {
  const { DiscordRest } = await import("../src/discord/rest.ts");
  const C = "200000000000000001", R = "800000000000000001";
  const rest = await new FakeRest().start();
  rest.handler = req => {
    if (req.path === `/guilds/${G}/channels`) return { body: [{ id: C, name: "general", type: 0, permission_overwrites: [] }] };
    // @everyone (the server's id) has View Channel, so a member sees #general's name.
    if (req.path === `/guilds/${G}/roles`) return { body: [{ id: G, name: "@everyone", permissions: String(1 << 10) }, { id: R, name: "Helpers", color: 42, permissions: "0" }] };
    if (req.path === `/guilds/${G}/members/${M}`) return { body: { user: { id: M, username: "alex" }, nick: "Alex", roles: [] } };
    if (req.path.startsWith(`/guilds/${G}/members/`)) return { status: 404, body: { code: 10007, message: "Unknown Member" } };
    return /\/commands$/.test(req.path) ? { body: [] } : undefined;
  };
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 1 });
  const node = await createNode({ node: "page-kit3", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false } });
  t.after(async () => { await node.crash(); v8.close(); await rest.stop(); });
  await node.directory.upsertBot({ id: "kit3", name: "kit3", description: "Pages" });
  await node.directory.bind("kit3", G, [C]);
  await node.db.query("insert into users(id,name) values ($1,'Owner'),($2,'Alex')", [U, M]);
  await node.db.query("insert into app_bots(bot,owner) values ('kit3',$1)", [U]);
  await node.db.query("insert into sessions(id,user_id,discord_tokens,expires_at) values ($1,$2,'fake',now() + interval '1 hour'),($3,$4,'fake',now() + interval '1 hour')", [`test-session-${U}`, U, `test-session-${M}`, M]);
  const files = { "bot.ts": `export default { async message() {} };
export const ui = {
 methods: { save: { access: "member", input: { type: "object", properties: { channel: { type: "string" }, role: { type: "string" }, person: { type: "string" }, date: { type: "string" } } }, async run(args) { return args; } } },
 data: { message: { access: "member", async run() { return { content: "<@${M}> <@&${R}> <#${C}>" }; } } }
};` };
  const bots = new Bots({ db: node.db, pool: v8, versions: node.versions, dispatcher: node.dispatcher,
    rest: new DiscordRest({ token: "bot-token", baseUrl: rest.url, maxRetries: 0 }), admin: { directory: node.directory },
    drafts: { read: async () => ({ files, problems: [], ignored: [] }) } } as any);
  const build = await bots.bundle("kit3", files);
  assert.ok(build.ok);
  const pages: import("../src/shared/pages/tree.ts").PageTree[] = [{ v: 1, kit: 3, id: "index", title: { lit: "Test" }, access: "member", refresh: "off",
    data: [{ name: "message", args: {} }], methods: ["save"], configKeys: [], sourceHash: "kit3", root: { t: "Page", c: [
      { t: "Message" as import("../src/shared/pages/tree.ts").PageNodeType, p: { of: { data: 0, path: [] } } },
      { t: "Form", p: { action: { lit: "save" } }, c: [
        ...["channel", "role", "date"].map(type => ({ t: "Field" as const, p: { name: { lit: type }, type: { lit: type } } })),
        { t: "Field", p: { name: { lit: "person" }, type: { lit: "member" } } },
      ] },
    ] } }];
  const { version } = await node.versions.create("kit3", build.script, build.manifest, { pages });
  await node.release("kit3", version);
  const pageBuild = bots.pageBuild.bind(bots);
  bots.pageBuild = async (...args) => ({ ...await pageBuild(...args), pages });
  const run = bots.runPage.bind(bots);
  let methods = 0;
  bots.runPage = async (...args) => { if (args[3].op === "method") methods++; return run(...args); };
  let who = U;
  const auth = { session: async () => ({ id: `test-session-${who}`, user: { id: who, name: who === U ? "Owner" : "Alex" } }), accessToken: async () => "fake",
    discord: async () => [{ id: G, name: "Test", permissions: "0" }] };
  const api = createApi({ publicUrl: "https://example.test", bots, auth, guildAccess: new GuildAccess({ db: node.db, auth: auth as any, targets: bots }) } as any);
  const request = async (path: string, body?: object) => {
    const response = (await api(new Request(`https://example.test/api/bots/kit3/pages${path}`, body ? { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "fetch" }, body: JSON.stringify(body) } : {})))!;
    return { status: response.status, body: await response.json() as any };
  };
  const scope = { guild: G, preview: false, version };
  let sequence = 0;
  const call = (args: object, where: object = scope) => request("/call", { ...where, id: `real-kit3-${++sequence}`, method: "save", args });
  for (const args of [{ channel: R }, { role: C }, { person: R }, { date: "2026-02-30" }]) {
    const response = await call(args);
    assert.deepEqual([response.status, response.body.error.code, response.body.error.field], [400, "field_invalid", Object.keys(args)[0]]);
  }
  assert.equal(methods, 0);
  const args = { channel: C, role: R, person: M, date: "2026-11-12" };
  assert.deepEqual(await call(args), { status: 200, body: { ok: true, result: args } });
  assert.equal(methods, 1);
  who = M;
  assert.equal((await call({ channel: C })).status, 403);
  assert.equal(methods, 1);
  const data = await request("/data", { ...scope, fetches: [{ name: "message", args: {} }] });
  assert.deepEqual(data.body[0].mentions, { users: { [M]: "Alex" }, roles: { [R]: { name: "Helpers", color: 42 } }, channels: { [C]: "general" } });
  who = U;
  const preview = { guild: null, preview: true, version: (await request("/index?preview=true&kit=3")).body.version };
  const targets = await bots.previewConfigTargets(U, "kit3");
  const previewArgs = { channel: targets.channels[0].id, role: targets.roles[0].id, person: U, date: "2026-11-12" };
  assert.deepEqual(await call(previewArgs, preview), { status: 200, body: { ok: true, result: previewArgs } });
});

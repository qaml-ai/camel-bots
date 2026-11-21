import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Auth } from "../src/api/auth.ts";
import { Bots } from "../src/api/bots.ts";
import { PageRoutes, pageKit } from "../src/api/page-routes.ts";
import { compilePages } from "../src/api/pages.ts";
import { ApiError } from "../src/api/http.ts";
import { GuildAccess } from "../src/api/guild-access.ts";

for (const method of ["pageRights", "authorize"] as const) test(`${method} does not reveal an installation, including when Discord fails; owners and editors retain 404`, async t => {
  const guild = "100000000000000001", absent = "100000000000000002";
  let asks = 0, installedReads = 0, publicReads = 0, manager = false, closedMember = false, discordError: ApiError | null = null;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const access = new GuildAccess({
    db: { query: async (sql: string, values: string[]) => {
      if (sql.includes("select o.owner")) {
        assert.match(sql, /exists\(select 1 from bot_public_servers where bot = \$1 and guild = \$2\) as other/);
        assert.match(sql, /from \(select 1\) x left join app_bots/);
        if (method === "pageRights") {
          assert.match(sql, /coalesce\(v\.manifest->>'storage' = 'server', false\) as per_server/);
          assert.match(sql, /exists\(select 1 from bot_public_links where bot = \$1 and blocked_at is not null\) as blocked/);
          assert.match(sql, /select o.owner, r.version/);
          assert.match(sql, /left join bot_releases r on r.bot = \$1 left join bot_versions v on v.bot = r.bot and v.version = r.version/);
          assert.match(sql, /left join app_guilds a on a\.app = d\.app and a\.guild = \$2/);
          assert.match(sql, /d\.app is not null and not \(coalesce\(a\.owner_id = b\.owner, false\)/);
          assert.match(sql, /c\.bot = b\.bot and c\.person = a\.owner_id/);
          assert.match(sql, /v\.manifest->'config' from bot_releases r join bot_versions v.*as config/);
        }
        publicReads++;
        return { rows: [{ owner: values[0] === "missing" ? null : "owner", other: false, stranger: closedMember, per_server: false, blocked: false, version: values[0] === "missing" ? null : 1, config: {} }] };
      }
      if (sql.includes("select b.guild")) {
        installedReads++;
        assert.match(sql, /b.guild = \$2/);
        return { rows: values[1] === guild ? [{ id: guild, name: "Server" }] : [] };
      }
      if (sql.includes("bot_collaborators")) return { rows: values[1] === "missing" ? [] : [{ owner: "owner", shared: true, collaborator: values[0] === "editor" }] };
      assert.fail(`Unexpected query: ${sql}`);
    } } as any,
    auth: { accessToken: async () => "fake", discord: async (_token: string, path: string) => {
      assert.equal(path, "/users/@me/guilds");
      asks++;
      if (discordError) throw discordError;
      return manager ? [{ id: guild, permissions: "32" }, { id: absent, permissions: "32" }]
        : closedMember ? [{ id: guild, permissions: "0" }] : [];
    } } as any,
  });
  const denied = async (bot: string, guild: string, user = "stranger") => {
    const before = publicReads;
    let result: { status: number; code: string; message: string } | undefined;
    await assert.rejects(access[method]({ id: user, user: { id: user, name: user, avatarUrl: null } }, bot, guild), error => {
      assert.ok(error instanceof ApiError);
      result = { status: error.status, code: error.code, message: error.message };
      return true;
    });
    assert.equal(publicReads, before + 1, "the public-server lookup runs once, including for absent bots and installations");
    return result!;
  };
  const expected = method === "pageRights"
    ? { status: 403, code: "page_forbidden", message: "You no longer have access" }
    : { status: 403, code: "not_a_manager", message: "You can't open this in that server." };
  assert.deepEqual(await denied("bot", guild), expected);
  assert.equal(asks, 1);
  assert.deepEqual(await denied("bot", absent), expected);
  assert.equal(asks, 2, "an absent installation makes the same Discord call");
  assert.deepEqual(await denied("missing", guild), expected);
  assert.equal(asks, 3);
  if (method === "pageRights") {
    closedMember = true;
    const before = asks;
    for (const [bot, server] of [["bot", guild], ["bot", absent], ["missing", guild]]) {
      assert.deepEqual(await denied(bot, server), expected);
    }
    assert.equal(asks, before + 3, "closed members do the same query and Discord work as absent bots and installations");
    manager = true;
    assert.deepEqual(await denied("bot", guild), expected, "closed managers without server fields have no page");
    closedMember = false; manager = false;
  }
  for (const status of [401, 429, 503]) {
    now += 31_000;
    discordError = new ApiError(status, "discord_error", "Discord refused", undefined, 7);
    asks = 0;
    const before = installedReads;
    const expected = { status, code: discordError.code, message: discordError.message };
    assert.deepEqual(await denied("bot", guild), expected);
    assert.equal(asks, 1);
    assert.deepEqual(await denied("bot", absent), expected);
    assert.equal(asks, 1, "the same failure covers installed and absent servers");
    assert.deepEqual(await denied("missing", guild), expected);
    assert.equal(asks, 1);
    assert.equal(installedReads, before, "Discord failures happen before any installation lookup");
    for (const user of ["owner", "editor"]) {
      assert.deepEqual(await denied("bot", absent, user), { status: 404, code: "not_found", message: "No such bot in that server" });
      const allowed = await access[method]({ id: user, user: { id: user, name: user, avatarUrl: null } }, "bot", guild);
      assert.equal("actor" in allowed ? allowed.actor.rights : allowed.rights, "owner");
      if ("version" in allowed) assert.equal(allowed.version, 1);
    }
    assert.equal(asks, 1, "owners and editors skip Discord in owner servers, present or absent");
  }
  now += 31_000;
  discordError = null; manager = true;
  const managerAbsent = method === "authorize" ? { status: 404, code: "not_found", message: "No such bot in that server" } : expected;
  assert.deepEqual(await denied("bot", absent), managerAbsent);
  assert.deepEqual(await denied("missing", guild), managerAbsent);
});

test("memberPageRights still queries ownership and the release for absent bots and empty candidates", async () => {
  const seen: string[] = [];
  const access = new GuildAccess({ db: { query: async (sql: string, values: unknown[]) => {
    seen.push(sql);
    assert.deepEqual(values, ["missing", []]);
    if (/from bot_public_servers where bot = \$1 and guild = any\(\$2\)/.test(sql)) return { rows: [] };
    assert.match(sql, /unnest\(\$2::text\[\]\)/);
    assert.match(sql, /a\.app = d\.app and a\.guild = g\.guild/);
    assert.match(sql, /c\.person = a\.owner_id/);
    assert.match(sql, /v\.manifest->'config' from bot_releases r join bot_versions v.*as config/);
    assert.match(sql, /v\.manifest->>'storage' = 'server'/);
    return { rows: [] };
  } } as any, auth: {} as any });
  for (let i = 1; i <= 2; i++) {
    assert.deepEqual([...await access.memberPageRights("missing", [])], []);
    assert.equal(seen.length, 2 * i, "P7b's public-server read and P8's ownership read, fresh, even with no candidates");
  }
});

test("member and manager lookups share only failures, including access-token failures, with bounded expiry", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const session = { id: "session", user: { id: "user", name: "User", avatarUrl: null } };
  const guilds = [{ id: "100000000000000001", name: "Server", icon: null, permissions: "32" }];
  for (const source of ["discord", "accessToken"] as const) {
    for (const [status, retryAfter, seconds] of [[401, 7, 30], [429, 10, 10], [503, 7, 7], [429, undefined, 5], [503, undefined, 5], [429, 120, 60], [503, 120, 60]] as const) {
      const failure = new ApiError(status, "discord_unavailable", "Offline", undefined, retryAfter);
      let failing = true, tokens = 0, asks = 0;
      const access = new GuildAccess({ db: {} as any, auth: {
        accessToken: async () => { tokens++; if (failing && source === "accessToken") throw failure; return "fake"; },
        discord: async () => { asks++; if (failing) throw failure; return guilds; },
      } as any });
      const rejectBoth = async () => {
        for (const method of ["memberGuilds", "managedGuilds"] as const) for (const requireDiscord of [false, true]) {
          await assert.rejects(access[method](session, { requireDiscord }), error => error === failure);
        }
      };
      await rejectBoth();
      assert.equal(tokens, 1); assert.equal(asks, source === "discord" ? 1 : 0);
      now += seconds * 1000 - 1;
      await rejectBoth();
      assert.equal(tokens, 1, "cached failures skip token refresh too");
      assert.equal(asks, source === "discord" ? 1 : 0);
      now++;
      await rejectBoth();
      assert.equal(tokens, 2); assert.equal(asks, source === "discord" ? 2 : 0);
      failing = false;
      assert.deepEqual(await access.memberGuilds({ ...session, id: "other-session" }), guilds);
      await rejectBoth();
      now += seconds * 1000;
      for (const method of ["memberGuilds", "managedGuilds"] as const) assert.deepEqual(await access[method](session), guilds);
      assert.equal(tokens, 5, "sessions are separate and successful answers are not cached");
      assert.equal(asks, source === "discord" ? 5 : 3);
    }
  }
});

test("empty page data requests spend one token and never create a name cache entry", async t => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const routes = new PageRoutes({ setPageAuthorizer() {} } as any, {} as any);
  const session = { id: "session", user: { id: "viewer", name: "Viewer", avatarUrl: null } };
  const input = { guild: null, preview: false, version: 1, fetches: [] };
  await assert.rejects(routes.data(session, "bot", { ...input, as: "member" }), (error: any) => error.status === 400);
  for (let i = 0; i < 60; i++) assert.deepEqual(await routes.data(session, "bot", input), []);
  assert.equal((routes as any).names.size, 0);
  await assert.rejects(routes.data(session, "bot", input), (error: any) => error.status === 429 && error.code === "page_rate_limited");
});

test("concurrent session access shares a rotating refresh and retries after failure", async () => {
  let stored: string;
  const auth = new Auth({ publicUrl: "https://example.test", clientId: "test", clientSecret: "test", sessionSecret: "x".repeat(32),
    db: { query: async (sql: string, values: unknown[]) => {
      if (sql.startsWith("update")) stored = values[1] as string;
      return { rows: [{ discord_tokens: stored }] };
    } } } as any) as any;
  stored = auth.encrypt({ access: "old", refresh: "rotating", expiresAt: 0 });
  let asks = 0;
  auth.token = async () => { asks++; await new Promise(resolve => setImmediate(resolve)); return { access: "new", refresh: "rotated", expiresAt: Date.now() + 3600_000 }; };
  const session = { id: "session", user: { id: "u1" } };
  assert.deepEqual(await Promise.all(Array.from({ length: 10 }, () => auth.accessToken(session))), Array(10).fill("new"));
  assert.equal(asks, 1);
  stored = auth.encrypt({ access: "old", refresh: "rotated", expiresAt: 0 });
  auth.token = async () => { throw new Error("offline"); };
  await assert.rejects(auth.accessToken(session), /offline/);
  auth.token = async () => ({ access: "retry", expiresAt: Date.now() + 3600_000 });
  assert.equal(await auth.accessToken(session), "retry");
});

test("preview returns the chosen server and its in-turn check never reads or bundles source", async () => {
  const bots = Object.create(Bots.prototype) as any;
  bots.deps = { drafts: { read: async () => ({ files: {}, problems: [] }) }, db: { query: async () => ({ rows: [] }) } };
  // Its owner's, or a shared bot's collaborator's (worked: src/api/sharing.ts).
  bots.owned = bots.worked = async () => ({ previewGeneration: 7 });
  bots.configGuildChoices = async () => ({ guilds: [{ id: "100000000000000001", name: "First" }, { id: "100000000000000002", name: "Chosen" }] });
  bots.bundle = async () => ({ ok: true, manifest: {}, script: "" });
  const build = await bots.pageBuild("owner", "bot", true, "100000000000000002");
  assert.equal(build.guild.id, "100000000000000002");
  let authorize: any;
  bots.setPageAuthorizer = (fn: any) => { authorize = fn; };
  bots.pageRevision = async () => ({ generation: 7, savedHash: "hash" });
  bots.deps.drafts.read = () => { throw new Error("must not read draft"); };
  bots.bundle = () => { throw new Error("must not bundle"); };
  new PageRoutes(bots, {} as any);
  const event = { bot: "bot", op: "method", call: { preview: true, user: { id: "owner" } }, pageAuth: { generation: 7, savedHash: "hash", session: "hash", access: "owner" } };
  await authorize(event);
  bots.pageRevision = async () => ({ generation: 7, savedHash: "changed" });
  await assert.rejects(authorize(event), (e: any) => e instanceof ApiError && e.code === "version_changed");
});

test("page lists share the user-name lookup map across dynamic titles", async () => {
  const { compilePages } = await import("../src/api/pages.ts");
  const manifest = { ui: { data: { person: { access: "owner", input: { type: "object" } } }, methods: {} } } as any;
  const source = 'import { Page, Stat, bot } from "@camel/ui"; export default <Page title={bot.data("person").id}><Stat label="Person" value={bot.data("person").id} format="user"/></Page>;';
  const pages = compilePages({ "ui/a.tsx": source, "ui/b.tsx": source }, manifest).pages;
  let lookups = 0;
  const bots = {
    setPageAuthorizer() {}, owned: async () => {}, worked: async () => {},
    pageBuild: async () => ({ version: 1, generation: 0, savedHash: null, manifest, pages, config: {}, guild: { id: "100000000000000001", name: "Test" } }),
    pageRevision: async () => ({ generation: 0, savedHash: null }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: any) => {
      assert.notEqual(event.pageAuth.session, "raw-session");
      return { ok: true, result: { id: "300000000000000001" } };
    },
    pageMember: async () => { lookups++; return "Ana"; },
  };
  const routes = new PageRoutes(bots as any, {} as any);
  const listed = await routes.list({ id: "raw-session", user: { id: "300000000000000001", name: "Owner", avatarUrl: null } }, "bot", { guild: null, preview: true });
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.map(page => page.title), ["@Ana", "@Ana"]);
  assert.equal(lookups, 1);
});

/** The page routes over a bot whose page calls answer `next.outcome`: its owner's preview, where `as` narrows the rights. */
function answeringRoutes() {
  const manifest = { ui: {
    data: { closed: { access: "member", input: { type: "object" } }, people: { access: "member", input: { type: "object",
      properties: { q: { type: "string" }, page: { type: "integer" }, limit: { type: "integer" }, role: { type: "string" } } } } },
    methods: { gate: { access: "member", input: { type: "object" } } },
  } } as any;
  // A method runs only as a page offers it, and a read as a page fetches it: the draft's one page has the button that
  // calls `gate` and reads `closed`. A fetch takes only the names its page sends: the people list's search, filter and pages.
  const compiled = compilePages({ "ui/index.tsx": 'import { Page, Button, Table, Text, bot } from "@camel/ui"; export default <Page title="Gate" access="member"><Button action={bot.method("gate")} label="Go" /><Text>{bot.data("closed")}</Text>'
    + '<Table of={bot.data("people").rows} paged limit={25} search="Search" filters={[{ name: "role", label: "Role", choices: [{ label: "Anyone", value: "any" }, { label: "Mods", value: "mods" }] }]} columns={[{ key: "name", label: "Name" }]} /></Page>;' }, manifest);
  assert.deepEqual(compiled.problems, []);
  const pages = compiled.pages;
  const next: { outcome: unknown } = { outcome: null };
  const events: any[] = [];
  const bots = {
    setPageAuthorizer() {}, owned: async () => {}, worked: async () => {},
    pageBuild: async () => ({ version: 1, generation: 0, savedHash: null, manifest, pages, config: {}, guild: { id: "100000000000000001", name: "Test" } }),
    pageRevision: async () => ({ generation: 0, savedHash: null }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: any) => { events.push(event); return next.outcome; },
    pageMember: async () => null,
  };
  const routes = new PageRoutes(bots as any, {} as any);
  const session = { id: "raw-session", user: { id: "300000000000000001", name: "Owner", avatarUrl: null } };
  let calls = 0;
  const scope = (as?: "admin" | "member") => ({ guild: null, preview: true, version: 1, ...(as ? { as } : {}) });
  /** What a pressed button gets: the thrown error's status, code and message. */
  const press = async (as?: "admin" | "member") => {
    try { await routes.call(session, "bot", { ...scope(as), id: `refusal-call-${++calls}`, method: "gate", args: {} }); }
    catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return { status: error.status, code: error.code, message: error.message };
    }
    return null;
  };
  /** What one data fetch gets. */
  const fetch = async (as?: "admin" | "member", name = "closed", args: Record<string, unknown> = {}) =>
    (await routes.data(session, "bot", { ...scope(as), fetches: [{ name, args }] }))[0];
  return { next, events, press, fetch };
}
/** Every line the server logs while `work` runs. */
async function logged(t: TestContext, work: () => Promise<void>) {
  const lines: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map(level => t.mock.method(console, level, (...said: unknown[]) => { lines.push(said.map(String).join(" ")); }));
  try { await work(); }
  finally { for (const spy of spies) spy.mock.restore(); }
  return lines;
}
const GENERAL = "Couldn't load this. Try again.";

test("a refusal (call.refuse) reaches the owner, an admin and a member as the bot's words: 400 refused, for a method and for a data fetch", async () => {
  const { next, press, fetch } = answeringRoutes();
  const words = "You need Ban Members";
  next.outcome = { ok: false, reason: "refused", error: words, wallMs: 1, logs: [] };
  for (const as of [undefined, "admin", "member"] as const) {
    assert.deepEqual(await press(as), { status: 400, code: "refused", message: words }, `a method, as ${as ?? "owner"}`);
    assert.deepEqual(await fetch(as), { ok: false, error: { status: 400, code: "refused", message: words } }, `a data fetch, as ${as ?? "owner"}`);
  }
});

test("a crash beside it is still the owner's alone: a member and an admin get the general line, whatever the bot's text says", async () => {
  const { next, press, fetch } = answeringRoutes();
  for (const text of ["SECRET-ROW-17 is not a row\n    at run (bot.js:3:9)", "refused\nYou need Ban Members", "call.refuse: You need Ban Members"]) {
    next.outcome = { ok: false, reason: "code", error: text, wallMs: 1, logs: [] };
    assert.deepEqual(await press(), { status: 400, code: "code", message: text });
    assert.deepEqual(await fetch(), { ok: false, error: { status: 400, code: "code", message: text } });
    for (const as of ["admin", "member"] as const) {
      assert.deepEqual(await press(as), { status: 400, code: "code", message: GENERAL }, `a method, as ${as}`);
      assert.deepEqual(await fetch(as), { ok: false, error: { status: 400, code: "code", message: GENERAL } }, `a data fetch, as ${as}`);
    }
  }
});

test("the words are cleaned once more where they leave, and refused without words is a failure like any other", async () => {
  const { next, press, fetch } = answeringRoutes();
  // Not what a host answers (it cleans first): the route does not count on that.
  const override = String.fromCodePoint(0x202e), bell = String.fromCodePoint(7);
  next.outcome = { ok: false, reason: "refused", error: `  ${override}Not${bell}\nyet ${"x".repeat(400)}`, wallMs: 1, logs: [] };
  const expected = `Not yet ${"x".repeat(191)}…`;
  assert.equal([...expected].length, 200);
  assert.deepEqual(await press("member"), { status: 400, code: "refused", message: expected });
  assert.deepEqual(await fetch("member"), { ok: false, error: { status: 400, code: "refused", message: expected } });
  for (const error of [undefined, "", ` \n${override} `, 7, { words: "You need Ban Members" }]) {
    next.outcome = { ok: false, reason: "refused", error, wallMs: 1, logs: [] };
    assert.deepEqual(await press("member"), { status: 400, code: "code", message: GENERAL }, JSON.stringify(error));
    assert.deepEqual(await fetch("member"), { ok: false, error: { status: 400, code: "code", message: GENERAL } }, JSON.stringify(error));
  }
});

test("a call stopped by the bot's busy action window (page_calls_queued: tests/page-action-share.test.ts) is the page's busy answer to everyone: 429, asked again once the share has room", async () => {
  const { next, press, fetch } = answeringRoutes();
  const error = "Error: slow down: the bot's own Discord actions come first. Try again in a few seconds\n    at run (bot.js:3:9)";
  // The dispatcher's wait until the share (or the viewer's slice) has room again: 6.4 s here.
  next.outcome = { ok: false, reason: "page_calls_queued", error, retryAfterMs: 6400, wallMs: 1, logs: [] };
  // The owner's detail is the handler's error, as for a crash, others get the general line. A fetch asks once more by
  // itself after that wait (web/src/pages/discord/bot/page/use-page.ts); a method never does.
  assert.deepEqual(await press(), { status: 429, code: "page_calls_queued", message: error });
  assert.deepEqual(await fetch(), { ok: false, error: { status: 429, code: "page_calls_queued", message: error, retryAfterMs: 6400 } });
  for (const as of ["admin", "member"] as const) {
    assert.deepEqual(await press(as), { status: 429, code: "page_calls_queued", message: GENERAL }, `a method, as ${as}`);
    assert.deepEqual(await fetch(as), { ok: false, error: { status: 429, code: "page_calls_queued", message: GENERAL, retryAfterMs: 6400 } }, `a data fetch, as ${as}`);
  }
  // A full page queue's (no wait of its own): a second, as before.
  next.outcome = { ok: false, reason: "page_calls_queued", error: "Too many page calls are waiting; try again shortly", wallMs: 1, logs: [] };
  assert.deepEqual(await fetch("member"), { ok: false, error: { status: 429, code: "page_calls_queued", message: GENERAL, retryAfterMs: 1000 } });
});

test("no log line holds a refusal's words or a list's search text: the page call's line says who, what and how it ended", async t => {
  const { next, events, press, fetch } = answeringRoutes();
  const words = "Only the host can add notes", q = "zebra-search-9921";
  const lines = await logged(t, async () => {
    next.outcome = { ok: false, reason: "refused", error: words, wallMs: 1, logs: [] };
    assert.equal((await press("member"))?.message, words);
    assert.equal((await fetch("member", "people", { q, page: 2, limit: 25 }) as any).error.message, words);
    next.outcome = { ok: true, result: { rows: [], total: 0 }, wallMs: 1, logs: [] };
    assert.deepEqual(await fetch("member", "people", { q, page: 2, limit: 25, role: "mods" }), { ok: true, value: { rows: [], total: 0 } });
  });
  // The search text went to the handler as it was sent.
  assert.deepEqual(events.at(-1).args, { q, page: 2, limit: 25, role: "mods" });
  const calls = lines.flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }).filter(line => line.type === "page_call");
  assert.deepEqual(calls.map(line => [line.method, line.rights, line.outcome]), [["gate", "member", "refused"], ["people", "member", "refused"], ["people", "member", "ok"]]);
  for (const line of lines) {
    assert.ok(!line.includes(words) && !line.includes("Only the host"), line);
    assert.ok(!line.includes(q) && !line.includes("mods"), line);
  }
});

test("a tab from before kits is told to reload on a page that needs a kit: one Text line first, for that tab and that page only", async () => {
  const { compilePages } = await import("../src/api/pages.ts");
  const manifest = { ui: { data: {}, methods: {} } } as any;
  const compiled = compilePages({ "ui/index.tsx": 'import { Page, Section, Text } from "@camel/ui"; export default <Page title="Cases" access="member"><Text>Open cases</Text><Section><Text>None today</Text></Section></Page>;' }, manifest).pages;
  // A draft's version follows its files, so pages marked with another kit come as another version (`mark`): the server
  // keeps what one version's pages show.
  let pages = compiled, version = 1;
  const mark = (kit: number) => { pages = compiled.map(tree => ({ ...tree, kit })); version++; };
  const bots = {
    setPageAuthorizer() {}, owned: async () => {}, worked: async () => {},
    pageBuild: async () => ({ version, generation: 0, savedHash: null, manifest, pages, config: {}, guild: { id: "100000000000000001", name: "Test" } }),
    pageRevision: async () => ({ generation: 0, savedHash: null }),
    pageMember: async () => null,
  };
  const routes = new PageRoutes(bots as any, {} as any);
  const session = { id: "raw-session", user: { id: "300000000000000001", name: "Owner", avatarUrl: null } };
  const shown = async (query = "", as?: "member") => (await routes.tree(session, "bot", "index", { guild: null, preview: true, ...(as ? { as } : {}) }, pageKit(new Request(`https://example.test/page${query}`)))).tree;
  // A page from before kits says no kit, and no tab is told anything.
  const plain = await shown("");
  assert.equal(plain.root.c?.length, 2);
  assert.deepEqual(await shown("?kit=2"), plain);
  assert.doesNotMatch(JSON.stringify(plain), /Reload/);
  // The same page marked as needing kit 2: a tab that says no kit gets the line, first; one that says its kit does not.
  mark(2);
  const line = { t: "Text", p: {}, c: [{ lit: "Reload this tab to see the whole page." }] };
  for (const as of [undefined, "member"] as const) {
    for (const query of ["", "?kit=1", "?kit=", "?kit=abc", "?kit=0", "?kit=-1", "?kit=1.5", "?kit=Infinity"]) {
      const old = await shown(query, as);
      assert.deepEqual(old.root.c, [line, ...plain.root.c!], query);
      assert.deepEqual({ ...old, root: plain.root }, { ...plain, kit: 2 }, "nothing else of the tree changes");
    }
    assert.deepEqual(await shown("?kit=2", as), { ...plain, kit: 2 });
  }
  // The response checks above guard the line's placement; pruning already copies the stored nodes.
  // A kit 2 tab draws its own line for a newer kit. The server only tells tabs from before kits.
  mark(3);
  assert.deepEqual((await shown("?kit=1")).root.c, [line, ...plain.root.c!]);
  assert.deepEqual(await shown("?kit=2"), { ...plain, kit: 3 });
  assert.deepEqual(await shown("?kit=3"), { ...plain, kit: 3 });
  // A kit of 1 is the first kit: nothing to reload for.
  mark(1);
  assert.doesNotMatch(JSON.stringify(await shown("")), /Reload/);
});

test("server bot list hides pages whose only content is pruned", async () => {
  const { GuildAccess } = await import("../src/api/guild-access.ts");
  const { compilePages } = await import("../src/api/pages.ts");
  const manifest = { ui: { data: { secret: { access: "owner", input: { type: "object" } } }, methods: {} } } as any;
  const pages = compilePages({ "ui/index.tsx": 'import { Page, Text, bot } from "@camel/ui"; export default <Page title="Private" access="guildAdmin"><Text>{bot.data("secret")}</Text></Page>;' }, manifest).pages;
  const access = new GuildAccess({
    db: { query: async (sql: string) => ({ rows: sql.includes("from bot_public_servers s") ? [] : sql.includes("select distinct")
      ? [{ bot: "bot", owner: "owner", guildName: "Test" }]
      : [{ bot: "bot", name: "Bot", avatar_emoji: null, config: {}, pages, ui: manifest.ui }] }) } as any,
    auth: { accessToken: async () => "fake", discord: async () => [{ id: "100000000000000001", permissions: "32" }] } as any,
  });
  const result = await access.bots({ id: "s", user: { id: "manager", name: "Manager", avatarUrl: null } }, "100000000000000001");
  assert.equal(result.bots[0].hasPage, false);
});

test("executor maps unavailable authorization to a retryable result", async () => {
  const { Dispatcher } = await import("../src/app/dispatcher.ts");
  const dispatcher = Object.create(Dispatcher.prototype) as any;
  for (const status of [429, 503]) {
    dispatcher.authorizePage = async () => { throw new ApiError(status, "discord_unavailable", "Try again"); };
    assert.equal((await dispatcher.pageAuthorization({ pageAuth: {} })).reason, "page_unavailable");
  }
});

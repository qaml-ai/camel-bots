import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createApi } from "../src/api/api.ts";
import type { Auth, Session } from "../src/api/auth.ts";
import type { Bots } from "../src/api/bots.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { ApiError } from "../src/api/http.ts";
import { PageRoutes } from "../src/api/page-routes.ts";
import { compilePages } from "../src/api/pages.ts";
import { PublicLinks } from "../src/api/public-links.ts";
import type { BotManifest, PageEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const BOT = "b0123456789abcdef", CODE = "dashboard1", origin = "https://example.test";
const OWNER = "300000000000000001", EDITOR = "300000000000000002", MEMBER = "300000000000000003";
const G = "100000000000000001", SECOND = "100000000000000002", THIRD = "100000000000000003";
const HIDDEN = "100000000000000004", PUBLIC = "100000000000000005", UNRELATED = "100000000000000006";
const manifest: BotManifest = { storage: "server", ui: {
  data: { rows: { access: "member", input: { type: "object" } }, admin: { access: "guildAdmin", input: { type: "object" } }, secret: { access: "owner", input: { type: "object" } } },
  methods: { join: { access: "member", input: { type: "object" } } },
} };
const source = 'import { Page, Text, Button, bot } from "@camel/ui"; export default <Page title="Members" access="member"><Text>{bot.data("rows")}</Text><Text>{bot.data("admin")}</Text><Text>{bot.data("secret")}</Text><Button label="Join" action={bot.method("join")} /></Page>;';

test("public dashboards: shared servers, authorization, cached reads and fresh writes", async t => {
  const { pool } = await testDatabase(), db = pool();
  const compiled = compilePages({ "ui/index.tsx": source,
    "ui/admin.tsx": 'import { Page, Text } from "@camel/ui"; export default <Page title="Admin" access="guildAdmin"><Text>Admin</Text></Page>;',
  }, manifest);
  assert.deepEqual(compiled.problems, []);
  await db.query("insert into users (id, name) values ($1, 'Owner'), ($2, 'Editor'), ($3, 'Member')", [OWNER, EDITOR, MEMBER]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'mochi')", [BOT]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [BOT, OWNER]);
  await db.query("insert into bot_versions (bot, version, script, manifest, pages) values ($1, 1, '', $2, $3)", [BOT, JSON.stringify(manifest), JSON.stringify(compiled.pages)]);
  await db.query("insert into bot_releases (bot, version) values ($1, 1)", [BOT]);
  await db.query('insert into bot_public_links (bot, code, "on", made_by) values ($1, $2, true, $3)', [BOT, CODE, OWNER]);
  await db.query("insert into bot_shares (bot) values ($1)", [BOT]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [BOT, EDITOR]);
  const installations = [G, SECOND, THIRD, HIDDEN, PUBLIC, ...Array.from({ length: 25 }, (_, i) => String(BigInt(G) + 100n + BigInt(i)))];
  for (const guild of installations) {
    await db.query("insert into discord_bindings (bot, guild) values ($1, $2)", [BOT, guild]);
    await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Not the viewer name', true)", [guild]);
  }
  await db.query("insert into bot_public_servers (bot, guild) values ($1, $2)", [BOT, PUBLIC]);

  const fixture = (options: { pagesEnabled?: boolean; configured?: boolean } = {}) => {
    const state = { user: MEMBER as string | null, session: "session", tokens: true, error: null as ApiError | null,
      guilds: [{ id: G, name: "Zebra", icon: "guild-icon", permissions: "0" }] as Array<{ id: string; name: string; icon?: string | null; permissions: string }>,
      asks: 0, builds: 0, runs: 0 };
    let authorize!: Parameters<Bots["setPageAuthorizer"]>[0];
    const bots = {
      setPageAuthorizer(fn: typeof authorize) { authorize = fn; },
      pageRevision: async () => ({ version: 1 }),
      pageBuild: async (_user: string, bot: string, preview: boolean, guild: string | null) => {
        state.builds++;
        assert.equal(bot, BOT); assert.equal(preview, false);
        return { version: 1, manifest, pages: compiled.pages, config: {}, guild: { id: guild!, name: "Server" } };
      },
      runPage: async (bot: string, _user: string, _build: unknown, event: PageEvent) => {
        state.runs++;
        assert.equal(bot, BOT);
        assert.ok((event.pageAuth!.guilds ?? []).every(guild => guild.id === event.guild));
        await authorize(event, 0);
        return { ok: true, result: { guild: event.call.guild.id, rights: event.call.rights } };
      },
    } as unknown as Bots;
    const auth = {
      session: async (): Promise<Session | null> => state.user ? { id: state.session, user: { id: state.user, name: "Viewer", avatarUrl: null } } : null,
      accessToken: async () => { if (!state.tokens) throw new ApiError(403, "discord_required", "This account signed in with a password: sign in with Discord to use your Discord servers"); return "fake"; },
      discord: async () => { state.asks++; if (state.error) throw state.error; return state.guilds.map(guild => ({ ...guild })); },
      seal: () => "fake-claim",
    } as unknown as Auth;
    const access = new GuildAccess({ db, auth });
    const links = new PublicLinks({ db, bots, publicUrl: origin });
    const api = createApi({ publicUrl: origin, bots, auth, publicLinks: links, guildAccess: options.configured === false ? undefined : access, pagesEnabled: options.pagesEnabled, pageImageHost: "images.example.test" } as any);
    const apiRequest = async (path: string, input?: unknown, headers: Record<string, string> = { "x-requested-with": "fetch", origin }) => {
      const response = (await api(new Request(`${origin}${path}`, {
        method: input === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...headers },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      })))!;
      return { status: response.status, value: await response.json(), retryAfter: response.headers.get("retry-after") };
    };
    const request = (path: string, input?: unknown, code = CODE, headers?: Record<string, string>) => apiRequest(`/api/public-bots/${code}${path}`, input, headers);
    return { state, api, bots, links, access, request, apiRequest };
  };
  const data = { guild: G, version: 1, fetches: [{ name: "rows", args: {} }] };
  const call = { guild: G, version: 1, id: "member-join-1", method: "join", args: {} };
  const routes: Array<[string, unknown?]> = [["/dashboard"], [`/pages?guild=${G}`], [`/pages/index?guild=${G}`], ["/pages/data", data], ["/pages/call", call]];
  // Own-app pages can resolve a one-database release; Camel-app links stop at link_off before page authorization.
  const useOwnApp = async (t: TestContext) => {
    const app = "500000000000000001";
    await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'mochi', 'test', 'test', 'ready')", [app, OWNER]);
    t.after(async () => {
      await db.query("update discord_bots set app = null where bot = $1", [BOT]);
      await db.query("delete from discord_apps where application_id = $1", [app]);
    });
    await db.query("update discord_bots set app = $2 where bot = $1", [BOT, app]);
  };

  await t.test("sign-in precedes link resolution, and dead links precede Discord and page reads", async () => {
    const f = fixture();
    f.state.user = null;
    const page = f.links.page.bind(f.links);
    f.links.page = async () => { assert.fail("signed-out requests must not resolve the link"); };
    for (const [path, input] of routes) assert.equal((await f.request(path, input)).status, 401);
    f.links.page = page;
    f.state.user = MEMBER;
    for (const code of ["missing", "bad-code"]) for (const [path, input] of routes) {
      const response = await f.request(path, input, code);
      assert.equal(response.status, 404); assert.equal(response.value.error.code, "link_off");
    }
    await db.query('update bot_public_links set "on" = false where bot = $1', [BOT]);
    try { assert.equal((await f.request("/dashboard")).value.error.code, "link_off"); }
    finally { await db.query('update bot_public_links set "on" = true where bot = $1', [BOT]); }
    assert.equal(f.state.asks, 0); assert.equal(f.state.builds, 0);
    const unconfigured = createApi({ publicUrl: origin, auth: { session: async () => null }, bots: {} } as any);
    assert.equal((await unconfigured(new Request(`${origin}/api/public-bots/${CODE}/dashboard`)))?.status, 401);
  });

  await t.test("the public bot projects the released pages as one boolean", async () => {
    const f = fixture(); f.state.user = null;
    const response = await f.request("");
    assert.equal(response.status, 200); assert.equal(response.value.dashboard, true);
    assert.ok(!JSON.stringify(response.value).includes(BOT));
    assert.equal(f.state.asks, 0);
  });

  await t.test("shared dashboards and About share both page levels by release; code resolution skips pages", async t => {
    await db.query("insert into bot_versions (bot, version, script, manifest, pages) values ($1, 100, '', $2, $3), ($1, 101, '', $2, $4)",
      [BOT, JSON.stringify(manifest), JSON.stringify(compiled.pages), JSON.stringify(compiled.pages.filter(page => page.id === "admin"))]);
    const f = fixture(), query = db.query.bind(db);
    let pageReads = 0, version = 100;
    const spy = t.mock.method(db, "query", ((sql: string, ...args: unknown[]) => {
      if (/\bpages\b/.test(sql)) {
        assert.equal(sql, "select pages, blob_key, (script is not null) as inline, manifest from bot_versions where bot = $1 and version = $2");
        assert.deepEqual(args[0], [BOT, version]);
        pageReads++;
      }
      return (query as Function)(sql, ...args);
    }) as typeof db.query);
    try {
      for (const path of [`/pages?guild=${G}`, `/pages/index?guild=${G}`]) assert.equal((await f.request(path)).status, 200);
      assert.equal(pageReads, 0, "link resolution does not read trees");
      await db.query("update bot_releases set version = $2 where bot = $1", [BOT, version]);
      for (let i = 0; i < 2; i++) {
        const response = await f.request("/dashboard");
        assert.equal(response.status, 200);
        assert.deepEqual(response.value.servers.map((server: { rights: string }) => server.rights), ["member"]);
        assert.equal(pageReads, 1, "two shared reads load pages once");
      }
      for (let i = 0; i < 2; i++) {
        const response = await f.request("");
        assert.equal(response.status, 200); assert.equal(response.value.dashboard, true);
        assert.equal(pageReads, 1, "About reuses the shared-server cache");
      }
      version = 101;
      await db.query("update bot_releases set version = $2 where bot = $1", [BOT, version]);
      assert.equal((await f.request("")).value.dashboard, true);
      assert.equal(pageReads, 2, "a new release loads pages again");
      for (let i = 0; i < 2; i++) assert.deepEqual((await f.request("/dashboard")).value.servers, []);
      assert.equal(pageReads, 2, "the shared list reuses About's member level too");
      f.state.session = "manager-session"; f.state.guilds[0].permissions = "32";
      assert.equal((await f.request("/dashboard")).value.servers[0].rights, "manager");
      assert.equal(pageReads, 2);
      for (const options of [{ pagesEnabled: false }, { configured: false }]) {
        const disabled = await fixture(options).request("");
        assert.equal(disabled.status, 200); assert.equal(disabled.value.dashboard, false);
      }
      assert.equal(pageReads, 2, "disabled pages do not read trees");
    } finally {
      spy.mock.restore();
      await db.query("update bot_releases set version = 1 where bot = $1", [BOT]);
      await db.query("delete from bot_versions where bot = $1 and version in (100, 101)", [BOT]);
    }
  });

  await t.test("shared servers need a released page at the viewer's level in owner and link-added servers", async () => {
    const adminPages = compiled.pages.filter(page => page.id === "admin");
    const serverConfig: BotManifest["config"] = { greeting: { type: "text", label: "Greeting", default: "Hello" } };
    const generated = compilePages({}, { ...manifest, config: serverConfig }).pages;
    const pruned = compilePages({ "ui/index.tsx": 'import { Page, Text, bot } from "@camel/ui"; export default <Page title="Admin data" access="member"><Text>{bot.data("admin")}</Text></Page>;' }, manifest);
    assert.deepEqual(pruned.problems, []);
    const cases = [
      { pages: adminPages, config: {}, manager: true },
      { pages: pruned.pages, config: {}, manager: true },
      { pages: compiled.pages.map(page => ({ ...page, access: "owner" as const })), config: {}, manager: false },
      { pages: generated, config: serverConfig, manager: true },
      { pages: generated, config: {}, manager: false },
      { pages: null, config: serverConfig, manager: true },
    ];
    // The saved version has member pages, but only the release may supply the server list.
    await db.query("insert into bot_versions (bot, version, script, manifest, pages) values ($1, 200, '', $2, $3)", [BOT, JSON.stringify(manifest), JSON.stringify(compiled.pages)]);
    const versions = [200];
    try {
      for (const entry of cases) {
        const version = 10 + versions.length;
        await db.query("insert into bot_versions (bot, version, script, pages, manifest) values ($1, $2, '', $3, $4)",
          [BOT, version, entry.pages === null ? null : JSON.stringify(entry.pages), JSON.stringify({ ...manifest, config: entry.config })]);
        versions.push(version);
        await db.query("update bot_releases set version = $2 where bot = $1", [BOT, version]);
        for (const permissions of ["0", "32"]) {
          const f = fixture();
          f.state.guilds = [G, PUBLIC].map(id => ({ id, name: id, permissions }));
          const listed = permissions === "32" && entry.manager;
          assert.deepEqual((await f.request("/dashboard")).value, { owner: false, botId: listed ? BOT : null,
            servers: listed ? [G, PUBLIC].map(id => ({ id, name: id, iconUrl: null, rights: "manager" })) : [] });
        }
      }
      const f = fixture();
      f.state.guilds = [G, PUBLIC].map(id => ({ id, name: id, permissions: "0" }));
      assert.deepEqual((await f.request("/dashboard")).value.servers, []);
      await db.query("update bot_releases set version = 200 where bot = $1", [BOT]);
      assert.deepEqual((await f.request("/dashboard")).value, { owner: false, botId: null,
        servers: [G, PUBLIC].map(id => ({ id, name: id, iconUrl: null, rights: "member" })) });
    } finally {
      await db.query("update bot_releases set version = 1 where bot = $1", [BOT]);
      await db.query("delete from bot_versions where bot = $1 and version = any($2)", [BOT, versions]);
    }
  });

  await t.test("shared lists skip availability when no server is allowed, even with a cached release", async t => {
    await fixture().access.pageAvailability(BOT);
    const shared = async (guilds: string[], permissions = "0") => {
      const f = fixture();
      f.state.guilds = guilds.map(id => ({ id, name: id, permissions }));
      t.mock.method(f.access, "pageAvailability", async () => { assert.fail("no allowed server must skip availability entirely"); });
      const pages = new PageRoutes(f.bots, f.access);
      const session = { id: f.state.session, user: { id: MEMBER, name: "Member", avatarUrl: null } };
      assert.deepEqual(await pages.shared(session, BOT), { owner: false, botId: null, servers: [] });
    };
    await shared([]);
    await shared([UNRELATED]);
    await db.query("update bot_public_links set blocked_at = now() where bot = $1", [BOT]);
    try { for (const permissions of ["0", "32"]) await shared([PUBLIC], permissions); }
    finally { await db.query("update bot_public_links set blocked_at = null where bot = $1", [BOT]); }
  });

  await t.test("intersection only, names from Discord, sorted by name then id; no bot id for members", async () => {
    const f = fixture();
    f.state.guilds.push(
      { id: THIRD, name: "Alpha", permissions: "0" }, { id: SECOND, name: "Alpha", permissions: "0" },
      { id: PUBLIC, name: "Public", permissions: "0" }, { id: UNRELATED, name: "Unrelated", permissions: "32" },
    );
    const response = await f.request("/dashboard");
    assert.equal(response.status, 200);
    assert.deepEqual(response.value, { owner: false, botId: null, servers: [
      { id: SECOND, name: "Alpha", iconUrl: null, rights: "member" },
      { id: THIRD, name: "Alpha", iconUrl: null, rights: "member" },
      { id: PUBLIC, name: "Public", iconUrl: null, rights: "member" },
      { id: G, name: "Zebra", iconUrl: `https://cdn.discordapp.com/icons/${G}/guild-icon.png?size=256`, rights: "member" },
    ] });
    for (const hidden of [BOT, HIDDEN, UNRELATED, "Not the viewer name"]) assert.ok(!JSON.stringify(response.value).includes(hidden), hidden);
    for (const [path, input] of routes.slice(1)) {
      const response = await f.request(path, input);
      assert.equal(response.status, 200);
      assert.ok(!JSON.stringify(response.value).includes(BOT));
      assert.ok(!JSON.stringify(response.value).includes(HIDDEN));
    }
  });

  await t.test("owners and editors get their bot id without asking Discord", async () => {
    for (const user of [OWNER, EDITOR]) {
      const f = fixture(); f.state.user = user; f.state.tokens = false;
      f.state.error = new ApiError(503, "offline", "Offline");
      const response = await f.request("/dashboard");
      assert.equal(response.status, 200);
      assert.deepEqual(response.value, { owner: true, botId: BOT, servers: [] });
      assert.equal(f.state.asks, 0);
    }
  });

  await t.test("owners and editors still load and call their own server's pages with a cached Discord failure", async t => {
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    for (const user of [OWNER, EDITOR]) {
      const f = fixture(); f.state.user = user;
      f.state.error = new ApiError(401, "unauthenticated", "Sign in again");
      assert.equal((await f.request(`/pages?guild=${PUBLIC}`)).status, 401);
      assert.equal(f.state.asks, 1);
      assert.equal((await f.request(`/pages?guild=${G}`)).status, 200);
      assert.equal((await f.request(`/pages/index?guild=${G}`)).status, 200);
      // Data keeps the rejected page snapshot: run() must tolerate it when building the owner's proof.
      const rows = await f.request("/pages/data", data);
      assert.equal(rows.status, 200);
      assert.deepEqual(rows.value, [{ ok: true, value: { guild: G, rights: "owner" } }]);
      const joined = await f.request("/pages/call", call);
      assert.equal(joined.status, 200);
      assert.deepEqual(joined.value, { ok: true, result: { guild: G, rights: "owner" } });
      assert.equal(f.state.runs, 2);
      assert.equal((await f.request(`/pages?guild=${PUBLIC}`)).status, 401);
      assert.equal(f.state.asks, 1, "owner methods leave GuildAccess's failure cache intact");
    }
  });

  await t.test("shared-server rights use one installation read and one public-server query", async t => {
    const f = fixture(), query = db.query.bind(db);
    await f.access.pageAvailability(BOT);
    let installedReads = 0, publicReads = 0, pageReads = 0;
    t.mock.method(f.access, "pageRights", async () => { assert.fail("shared servers must not check one page at a time"); });
    f.state.guilds.push({ id: SECOND, name: "Second", permissions: "32" }, { id: PUBLIC, name: "Public", permissions: "32" }, { id: UNRELATED, name: "Elsewhere", permissions: "32" });
    t.mock.method(db, "query", ((sql: string, ...args: unknown[]) => {
      if (sql.includes("select b.guild")) {
        installedReads++;
        assert.match(sql, /b.guild = any\(\$2\)/);
        assert.deepEqual(args[0], [BOT, [G, SECOND, PUBLIC, UNRELATED]]);
      }
      if (/from bot_public_servers/.test(sql)) {
        publicReads++;
        assert.match(sql, /guild = any\(\$2\)/);
        assert.match(sql, /coalesce\(\(select v\.manifest->>'storage' = 'server'\s+from bot_releases r join bot_versions v on v\.bot = r\.bot and v\.version = r\.version where r\.bot = \$1\), false\) as per_server/);
        assert.match(sql, /exists\(select 1 from bot_public_links where bot = \$1 and blocked_at is not null\) as blocked/);
        assert.deepEqual(args[0], [BOT, [G, SECOND, PUBLIC]]);
      }
      if (/\bpages\b/.test(sql)) pageReads++;
      return (query as Function)(sql, ...args);
    }) as typeof db.query);
    const response = await f.request("/dashboard");
    assert.equal(response.status, 200);
    assert.deepEqual(response.value.servers.map((server: { id: string; rights: string }) => [server.id, server.rights]), [[PUBLIC, "manager"], [SECOND, "manager"], [G, "member"]]);
    assert.equal(installedReads, 1);
    assert.equal(publicReads, 1);
    assert.equal(pageReads, 0, "the release is already cached");
    assert.equal(f.state.asks, 1);
  });

  await t.test("page and settings authorization read only the requested installation among 30 servers", async t => {
    const f = fixture(), query = db.query.bind(db);
    const session = { id: "session", user: { id: MEMBER, name: "Member", avatarUrl: null } };
    const readGuilds: string[] = [];
    t.mock.method(db, "query", ((sql: string, ...args: unknown[]) => {
      if (sql.includes("select b.guild")) {
        assert.match(sql, /b.guild = \$2/);
        const values = args[0] as string[];
        assert.equal(values[0], BOT);
        readGuilds.push(values[1]);
      }
      return (query as Function)(sql, ...args);
    }) as typeof db.query);
    for (const [user, permissions] of [[MEMBER, "0"], [MEMBER, "32"], [OWNER, "0"], [EDITOR, "0"]]) {
      session.user.id = user;
      f.state.guilds = [G, PUBLIC, UNRELATED].map(id => ({ id, name: "Discord name", permissions }));
      const owner = user !== MEMBER, manager = permissions === "32";
      for (const guild of [G, PUBLIC, UNRELATED]) {
        for (const method of ["pageRights", "authorize"] as const) {
          const before = readGuilds.length;
          const allowed = guild !== UNRELATED && (method === "pageRights" || manager || (guild === G && owner));
          if (allowed) {
            const response = await f.access[method](session, BOT, guild);
            assert.equal("actor" in response ? response.actor.rights : response.rights,
              owner && guild === G ? "owner" : manager ? "manager" : "member");
            assert.equal("actor" in response ? response.guildName : response.guild.name, "Not the viewer name");
          } else {
            const status = guild === UNRELATED && (owner || (method === "authorize" && manager)) ? 404 : 403;
            const code = status === 404 ? "not_found" : method === "authorize" ? "not_a_manager" : "page_forbidden";
            await assert.rejects(f.access[method](session, BOT, guild), (error: any) => error.status === status && error.code === code);
          }
          assert.deepEqual(readGuilds.slice(before), [guild]);
        }
      }
    }
  });

  await t.test("the shared-server guard charges denied candidates too, between one and 60 tokens", async t => {
    await useOwnApp(t);
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = fixture();
    f.state.guilds.push({ id: PUBLIC, name: "Public", permissions: "0" });
    // G is the owner's own server (its owner_id), so a one-database member is admitted there.
    await db.query("insert into app_guilds (app, guild, name, installed, owner_id) values ('500000000000000001', $1, 'G', true, $2) on conflict (app, guild) do update set owner_id = excluded.owner_id", [G, OWNER]);
    await db.query("update bot_versions set manifest = $2 where bot = $1 and version = 1", [BOT, JSON.stringify({ ...manifest, storage: "bot" })]);
    try {
      for (let i = 0; i < 30; i++) {
        const response = await f.request("/dashboard");
        assert.equal(response.status, 200);
        assert.deepEqual(response.value.servers.map((server: { id: string }) => server.id), [G]);
      }
      assert.equal((await f.request("/dashboard")).value.error.code, "page_rate_limited");
    } finally {
      await db.query("update bot_versions set manifest = $2 where bot = $1 and version = 1", [BOT, JSON.stringify(manifest)]);
    }
    const empty = fixture(); empty.state.guilds = [];
    for (let i = 0; i < 60; i++) assert.equal((await empty.request("/dashboard")).status, 200);
    assert.equal((await empty.request("/dashboard")).value.error.code, "page_rate_limited");
    const many = fixture();
    many.state.guilds = Array.from({ length: 61 }, (_, i) => ({ id: String(BigInt(G) + 100n + BigInt(i)), name: `Server ${i}`, permissions: "0" }));
    t.mock.method(many.access, "installedGuilds", async () => many.state.guilds);
    const first = await many.request("/dashboard");
    assert.equal(first.status, 200, "more than 60 candidates still fits the burst");
    assert.equal(first.value.servers.length, 61);
    assert.equal((await many.request("/dashboard")).value.error.code, "page_rate_limited");
  });

  await t.test("shared-server requests take a guard token before ownership, Discord or installation reads", async t => {
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    for (const kind of ["owner", "member", "discord-failure"] as const) {
      const f = fixture();
      if (kind === "owner") f.state.user = OWNER;
      if (kind === "discord-failure") f.state.error = new ApiError(401, "unauthenticated", "Sign in again");
      for (let i = 0; i < 60; i++) assert.equal((await f.request("/dashboard")).status, kind === "discord-failure" ? 401 : 200);
      t.mock.method(f.access, "pageOwner", async () => { assert.fail("an exhausted guard must precede the ownership read"); });
      t.mock.method(f.access, "memberGuilds", async () => { assert.fail("an exhausted guard must precede Discord"); });
      t.mock.method(f.access, "installedGuilds", async () => { assert.fail("an exhausted guard must precede installation reads"); });
      const denied = await f.request("/dashboard");
      assert.equal(denied.status, 429); assert.equal(denied.value.error.code, "page_rate_limited");
    }
  });

  await t.test("public-link servers admit members on per-server releases and prune their pages", async () => {
    const f = fixture();
    f.state.guilds = [{ id: PUBLIC, name: "Public", permissions: "0" }];
    assert.deepEqual((await f.request("/dashboard")).value, { owner: false, botId: null, servers: [
      { id: PUBLIC, name: "Public", iconUrl: null, rights: "member" },
    ] });
    const pages = await f.request(`/pages?guild=${PUBLIC}`);
    assert.equal(pages.status, 200);
    assert.deepEqual(pages.value.map((page: { id: string; access: string }) => [page.id, page.access]), [["index", "member"]]);
    const tree = await f.request(`/pages/index?guild=${PUBLIC}`);
    assert.equal(tree.status, 200);
    assert.doesNotMatch(JSON.stringify(tree.value), /admin|secret/);
    assert.deepEqual(tree.value.tree.data.map((fetch: { name: string }) => fetch.name), ["rows"]);
    const joined = await f.request("/pages/call", { ...call, guild: PUBLIC });
    assert.equal(joined.status, 200);
    assert.deepEqual(joined.value, { ok: true, result: { guild: PUBLIC, rights: "member" } });
    f.state.session = "manager-session"; f.state.guilds[0].permissions = "32";
    assert.deepEqual((await f.request("/dashboard")).value, { owner: false, botId: BOT, servers: [
      { id: PUBLIC, name: "Public", iconUrl: null, rights: "manager" },
    ] });
    assert.equal((await f.request(`/pages?guild=${PUBLIC}`)).status, 200);
  });

  await t.test("one-database releases refuse public-link members like absent installations, even with a per-server saved version", async t => {
    await useOwnApp(t);
    await db.query("insert into bot_versions (bot, version, script, manifest, pages) values ($1, 2, '', $2, $3)", [BOT, JSON.stringify(manifest), JSON.stringify(compiled.pages)]);
    try {
      for (const storage of ["bot", undefined]) {
        const f = fixture();
        f.state.guilds = [{ id: PUBLIC, name: "Public", permissions: "0" }, { id: UNRELATED, name: "Absent", permissions: "0" }];
        await db.query("update bot_versions set manifest = $2 where bot = $1 and version = 1", [BOT, JSON.stringify({ ...manifest, storage })]);
        assert.deepEqual((await f.request("/dashboard")).value, { owner: false, botId: null, servers: [] });
        const denied = await f.request(`/pages?guild=${PUBLIC}`);
        assert.equal(denied.status, 403);
        assert.deepEqual(denied.value, { error: { code: "page_forbidden", message: "You no longer have access" } });
        assert.deepEqual(await f.request(`/pages?guild=${UNRELATED}`), denied);
        assert.deepEqual(await f.request("/pages/call", { ...call, guild: PUBLIC }), denied);
        assert.equal(f.state.builds, 0); assert.equal(f.state.runs, 0);
        f.state.session = "manager-session"; f.state.guilds[0].permissions = "32";
        assert.deepEqual((await f.request("/dashboard")).value, { owner: false, botId: BOT, servers: [
          { id: PUBLIC, name: "Public", iconUrl: null, rights: "manager" },
        ] });
        assert.equal((await f.request(`/pages?guild=${PUBLIC}`)).status, 200);
      }
    } finally {
      await db.query("update bot_versions set manifest = $2 where bot = $1 and version = 1", [BOT, JSON.stringify(manifest)]);
      await db.query("delete from bot_versions where bot = $1 and version = 2", [BOT]);
    }
  });

  await t.test("the dispatch authorizer reads released storage fresh after the route check", async t => {
    await useOwnApp(t);
    const f = fixture(), runPage = f.bots.runPage.bind(f.bots);
    f.state.guilds = [{ id: PUBLIC, name: "Public", permissions: "0" }];
    assert.equal((await f.request(`/pages?guild=${PUBLIC}`)).status, 200);
    t.mock.method(f.bots, "runPage", async (...args: Parameters<Bots["runPage"]>) => {
      assert.equal(args[3].call.rights, "member", "the route admitted the member before storage changed");
      await db.query("update bot_versions set manifest = $2 where bot = $1 and version = 1", [BOT, JSON.stringify({ ...manifest, storage: "bot" })]);
      return runPage(...args);
    });
    try {
      const denied = await f.request("/pages/call", { ...call, guild: PUBLIC });
      assert.equal(denied.status, 403);
      assert.equal(denied.value.error.code, "page_forbidden");
      assert.equal(f.state.runs, 1, "the dispatch authorizer refused the admitted call");
      assert.deepEqual((await f.request("/dashboard")).value.servers, [], "storage is not cached with Discord membership");
    } finally {
      await db.query("update bot_versions set manifest = $2 where bot = $1 and version = 1", [BOT, JSON.stringify(manifest)]);
    }
  });

  await t.test("a blocked link denies members and managers on every bot page route; unblocking restores access", async () => {
    try {
      for (const permissions of ["0", "32"]) {
        const f = fixture(), pages = new PageRoutes(f.bots, f.access);
        const session = { id: f.state.session, user: { id: MEMBER, name: "Member", avatarUrl: null } };
        f.state.guilds = [PUBLIC, UNRELATED].map(id => ({ id, name: id, permissions }));
        const shared = await pages.shared(session, BOT);
        assert.equal(shared.servers.length, 1);
        const request = (guild: string, route: string) => {
          const suffix = route === "list" ? `?guild=${guild}` : route === "tree" ? `/index?guild=${guild}` : `/${route}`;
          const input = route === "data" ? { ...data, guild, preview: false } : route === "call" ? { ...call, guild, preview: false } : undefined;
          return f.apiRequest(`/api/bots/${BOT}/pages${suffix}`, input);
        };
        await db.query("update bot_public_links set blocked_at = now() where bot = $1", [BOT]);
        const builds = f.state.builds, runs = f.state.runs;
        for (const route of ["list", "tree", "data", "call"]) {
          const denied = await request(PUBLIC, route);
          assert.deepEqual(denied, await request(UNRELATED, route));
          if (route === "data") {
            assert.equal(denied.status, 200);
            assert.deepEqual(denied.value, [{ ok: false, error: { status: 403, code: "page_forbidden", message: "You no longer have access" } }]);
          } else {
            assert.equal(denied.status, 403);
            assert.deepEqual(denied.value, { error: { code: "page_forbidden", message: "You no longer have access" } });
          }
        }
        assert.equal(f.state.builds, builds); assert.equal(f.state.runs, runs);
        assert.deepEqual(await pages.shared(session, BOT), { owner: false, botId: null, servers: [] });
        assert.equal((await f.request(`/pages?guild=${PUBLIC}`)).value.error.code, "link_off");
        for (const user of [OWNER, EDITOR]) {
          f.state.user = user;
          assert.equal((await request(G, "list")).status, 200, "owners keep pages in owner servers");
          assert.equal((await request(PUBLIC, "list")).status, 403, "owners have no bypass in link-added servers");
        }
        f.state.user = MEMBER;
        await db.query("update bot_public_links set blocked_at = null where bot = $1", [BOT]);
        assert.deepEqual(await pages.shared(session, BOT), shared, "the block is never cached with Discord membership");
        for (const route of ["list", "tree", "data", "call"]) {
          const restored = await request(PUBLIC, route);
          assert.equal(restored.status, 200);
          if (route === "data") assert.equal(restored.value[0].ok, true);
        }
        await db.query('update bot_public_links set "on" = false where bot = $1', [BOT]);
        assert.deepEqual(await pages.shared(session, BOT), shared);
        assert.equal((await request(PUBLIC, "list")).status, 200, "turning off a link keeps installed pages available");
        await db.query('update bot_public_links set "on" = true where bot = $1', [BOT]);
      }
    } finally {
      await db.query('update bot_public_links set blocked_at = null, "on" = true where bot = $1', [BOT]);
    }
  });

  await t.test("server bot lists hide blocked link-added pages and keep owner-server pages", async t => {
    const f = fixture(), query = db.query.bind(db);
    f.state.guilds = [G, PUBLIC].map(id => ({ id, name: id, permissions: "32" }));
    let publicReads = 0;
    t.mock.method(db, "query", ((sql: string, ...args: unknown[]) => {
      if (sql.includes("from bot_public_servers")) {
        publicReads++;
        assert.match(sql, /select s\.bot, l\.blocked_at is not null as blocked/);
        assert.match(sql, /left join bot_public_links l on l\.bot = s\.bot where s\.guild = \$1/);
      }
      return (query as Function)(sql, ...args);
    }) as typeof db.query);
    const check = async (guild: string, hasPage: boolean, rights: "owner" | "manager") => {
      const before = publicReads;
      const response = await f.apiRequest(`/api/servers/${guild}/bots`);
      assert.equal(response.status, 200);
      assert.equal(publicReads, before + 1, "one public-server lookup also reads the block");
      assert.deepEqual(response.value.bots.map((bot: { id: string; hasPage: boolean; rights: string }) =>
        [bot.id, bot.hasPage, bot.rights]), [[BOT, hasPage, rights]]);
    };
    try {
      for (const blocked of [false, true, false]) {
        await db.query("update bot_public_links set blocked_at = $2 where bot = $1", [BOT, blocked ? new Date() : null]);
        for (const user of [MEMBER, OWNER]) {
          f.state.user = user;
          await check(PUBLIC, !blocked, "manager");
          await check(G, true, user === OWNER ? "owner" : "manager");
        }
      }
    } finally {
      await db.query("update bot_public_links set blocked_at = null where bot = $1", [BOT]);
    }
  });

  await t.test("the dispatch authorizer reads a new link block after the route check", async t => {
    const f = fixture(), runPage = f.bots.runPage.bind(f.bots);
    f.state.guilds = [{ id: PUBLIC, name: "Public", permissions: "32" }];
    t.mock.method(f.bots, "runPage", async (...args: Parameters<Bots["runPage"]>) => {
      assert.equal(args[3].call.rights, "manager");
      await db.query("update bot_public_links set blocked_at = now() where bot = $1", [BOT]);
      return runPage(...args);
    });
    try {
      const denied = await f.request("/pages/call", { ...call, guild: PUBLIC });
      assert.equal(denied.status, 403);
      assert.deepEqual(denied.value, { error: { code: "page_forbidden", message: "You no longer have access" } });
      assert.equal(f.state.runs, 1);
    } finally {
      await db.query("update bot_public_links set blocked_at = null where bot = $1", [BOT]);
    }
  });

  await t.test("live page loads refuse a release changed after the rights read", async t => {
    const f = fixture(), pageBuild = f.bots.pageBuild.bind(f.bots);
    f.state.guilds = [{ id: PUBLIC, name: "Public", permissions: "0" }];
    await db.query("insert into bot_versions (bot, version, script, manifest, pages) values ($1, 2, '', $2, $3)", [BOT, JSON.stringify({ ...manifest, storage: "bot" }), JSON.stringify(compiled.pages)]);
    t.mock.method(f.bots, "pageBuild", async (...args: Parameters<Bots["pageBuild"]>) => {
      await db.query("update bot_releases set version = 2 where bot = $1", [BOT]);
      const { rows: [release] } = await db.query<{ version: number; manifest: BotManifest }>("select r.version, v.manifest from bot_releases r join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1", [BOT]);
      return { ...await pageBuild(...args), ...release };
    });
    try {
      for (const path of ["", "/index"]) {
        await db.query("update bot_releases set version = 1 where bot = $1", [BOT]);
        const response = await f.request(`/pages${path}?guild=${PUBLIC}`);
        assert.equal(response.status, 409);
        assert.deepEqual(response.value, { error: { code: "version_changed", message: "This page was updated. Reload" } });
      }
      assert.equal(f.state.builds, 2); assert.equal(f.state.runs, 0);
    } finally {
      await db.query("update bot_releases set version = 1 where bot = $1", [BOT]);
      await db.query("delete from bot_versions where bot = $1 and version = 2", [BOT]);
    }
  });

  await t.test("no Discord tokens refuses the dashboard, while page membership stays empty", async () => {
    for (const first of ["dashboard", "page"]) {
      const f = fixture(); f.state.tokens = false;
      if (first === "page") assert.equal((await f.request(`/pages?guild=${G}`)).value.error.code, "page_forbidden");
      const response = await f.request("/dashboard");
      assert.equal(response.status, 403);
      assert.deepEqual(response.value.error, { code: "discord_required", message: "This account signed in with a password: sign in with Discord to use your Discord servers" });
      const page = await f.request(`/pages?guild=${G}`);
      assert.equal(page.status, 403); assert.equal(page.value.error.code, "page_forbidden");
      assert.deepEqual(await f.access.memberGuilds({ id: "session", user: { id: MEMBER, name: "Member", avatarUrl: null } }), []);
      assert.equal(f.state.asks, 0);
    }
    const f = fixture();
    f.state.session = "other-session"; f.state.tokens = true;
    f.state.guilds = [{ id: UNRELATED, name: "Elsewhere", permissions: "32" }];
    assert.deepEqual((await f.request("/dashboard")).value, { owner: false, botId: null, servers: [] });
  });

  await t.test("Discord failures are cached per session until their bounded retry window", async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    for (const [status, retryAfter, seconds] of [[401, 7, 30], [429, 7, 7], [503, 7, 7], [429, undefined, 5], [503, undefined, 5], [429, 120, 60], [503, 120, 60]] as const) {
      const f = fixture(); f.state.error = new ApiError(status, "discord_unavailable", "Offline", undefined, retryAfter);
      const code = status === 401 ? "discord_unavailable" : "page_unavailable";
      const header = String(status === 401 ? retryAfter : retryAfter ?? 5);
      for (const path of ["/dashboard", `/pages?guild=${G}`, `/pages/index?guild=${G}`]) {
        const response = await f.request(path);
        assert.equal(response.status, status); assert.equal(response.value.error.code, code);
        assert.equal(response.retryAfter, header);
      }
      assert.equal(f.state.asks, 1);
      now += seconds * 1000 - 1;
      assert.equal((await f.request("/dashboard")).status, status);
      assert.equal(f.state.asks, 1, "the failure lasts the whole window");
      now++;
      assert.equal((await f.request(`/pages?guild=${G}`)).status, status);
      assert.equal(f.state.asks, 2, "the failure expires at the retry deadline");
      f.state.error = null;
      assert.equal((await f.request("/dashboard")).status, status, "the replacement failure is cached too");
      f.state.session = "another-session";
      assert.equal((await f.request("/dashboard")).status, 200);
      assert.equal(f.state.asks, 3, "a different session has its own cache");
      f.state.session = "session";
      now += seconds * 1000;
      assert.equal((await f.request("/dashboard")).status, 200);
      assert.equal(f.state.asks, 4, "an expired failure can recover");
      f.state.error = new ApiError(status, "discord_unavailable", "Offline", undefined, retryAfter);
      const write = await f.request("/pages/call", call);
      assert.equal(write.status, status); assert.equal(write.value.error.code, code);
      assert.equal(write.retryAfter, header); assert.equal(f.state.runs, 0);
      assert.equal(f.state.asks, 5, "a method deletes the cached success before dispatch");
    }
  });

  await t.test("revoked and rate-limited sessions share one Discord failure across pages, settings, pickers and server bots", async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const paths = [
      "/api/guilds", `/api/guilds/${G}/channels`,
      `/api/public-bots/${CODE}/pages?guild=${G}`,
      ...["settings", "channels", "roles"].map(route => `/api/servers/${G}/bots/${BOT}/${route}`),
      `/api/servers/${G}/bots`,
    ];
    for (const [status, retryAfter, seconds] of [[401, undefined, 30], [429, 10, 10], [503, 7, 7]] as const) {
      // Each route must populate the same failure cache, whichever is called first.
      for (let first = 0; first < paths.length; first++) {
        const f = fixture();
        f.state.error = new ApiError(status, "discord_unavailable", "Offline", undefined, retryAfter);
        const ordered = [...paths.slice(first), ...paths.slice(0, first)];
        const requestAll = async () => {
          for (const path of ordered) {
            const response = await f.apiRequest(path);
            assert.equal(response.status, status, path);
            assert.equal(response.value.error.code, status !== 401 && path.includes("/pages?") ? "page_unavailable" : "discord_unavailable", path);
          }
        };
        for (let i = 0; i < 3; i++) await requestAll();
        assert.equal(f.state.asks, 1);
        now += seconds * 1000 - 1;
        await requestAll();
        assert.equal(f.state.asks, 1, "all routes reuse the failure throughout its window");
        now += status === 401 ? 1_001 : 1;
        await requestAll();
        assert.equal(f.state.asks, 2, "one more Discord call after 31 seconds for 401, or Retry-After for 429/503");
      }
    }
  });

  await t.test("settings and pickers give strangers identical denials for installed and absent servers; managers retain 404", async () => {
    const f = fixture();
    f.state.guilds = [{ id: SECOND, name: "Managed elsewhere", permissions: "32" }];
    for (const route of ["settings", "channels", "roles"]) {
      const installed = await f.apiRequest(`/api/servers/${G}/bots/${BOT}/${route}`);
      const absent = await f.apiRequest(`/api/servers/${UNRELATED}/bots/${BOT}/${route}`);
      const missing = await f.apiRequest(`/api/servers/${G}/bots/missing/${route}`);
      assert.equal(installed.status, 403);
      assert.deepEqual(installed.value, { error: { code: "not_a_manager", message: "You can't open this in that server." } });
      assert.deepEqual(absent, installed); assert.deepEqual(missing, installed);
      const manager = await f.apiRequest(`/api/servers/${SECOND}/bots/missing/${route}`);
      assert.equal(manager.status, 404);
      assert.deepEqual(manager.value, { error: { code: "not_found", message: "No such bot in that server" } });
    }
    const installed = await f.apiRequest(`/api/servers/${G}/bots`);
    const absent = await f.apiRequest(`/api/servers/${UNRELATED}/bots`);
    assert.equal(installed.status, 403);
    assert.deepEqual(installed.value, { error: { code: "not_a_manager", message: "You can't open this in that server." } });
    assert.deepEqual(absent, installed);
  });

  await t.test("one guild list per session per 30 seconds across dashboard, tree and data; methods refresh", async t => {
    const f = fixture(); let now = Date.now();
    t.mock.method(Date, "now", () => now);
    assert.equal((await f.request("/dashboard")).status, 200);
    assert.equal((await f.request(`/pages?guild=${G}`)).status, 200);
    const tree = await f.request(`/pages/index?guild=${G}`);
    assert.equal(tree.status, 200); assert.equal(tree.value.tree.id, "index");
    assert.equal(tree.value.imageHost, "images.example.test");
    const rows = await f.request("/pages/data", data);
    assert.deepEqual(rows.value, [{ ok: true, value: { guild: G, rights: "member" } }]);
    assert.equal(f.state.asks, 1);
    now += 29_999;
    assert.equal((await f.request("/dashboard")).status, 200); assert.equal(f.state.asks, 1);
    now++;
    assert.equal((await f.request("/dashboard")).status, 200); assert.equal(f.state.asks, 2);
    assert.equal((await f.request("/pages/call", call)).status, 200); assert.equal(f.state.asks, 3);
    f.state.guilds = [];
    assert.equal((await f.request(`/pages?guild=${G}`)).status, 200, "reads may lag a kick");
    const runs = f.state.runs;
    assert.equal((await f.request("/pages/call", call)).status, 403, "even a repeated call id checks fresh");
    assert.equal(f.state.asks, 4); assert.equal(f.state.runs, runs, "revoked writes never dispatch");
    assert.equal((await f.request(`/pages?guild=${G}`)).status, 403, "the refreshed membership replaces the old one");
    f.state.guilds = [{ id: G, name: "Zebra", permissions: "0" }];
    f.state.session = "second-session";
    assert.equal((await f.request("/dashboard")).status, 200); assert.equal(f.state.asks, 5);
  });

  await t.test("empty data batches still exhaust the 60-request burst without loading names or pages", async t => {
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = fixture(), empty = { ...data, fetches: [] };
    for (const extra of [{ preview: true }, { as: "member" }]) assert.equal((await f.request("/pages/data", { ...empty, ...extra })).status, 400);
    for (let i = 0; i < 60; i++) {
      const response = await f.request("/pages/data", empty);
      assert.equal(response.status, 200); assert.deepEqual(response.value, []);
    }
    const denied = await f.request("/pages/data", empty);
    assert.equal(denied.status, 429); assert.equal(denied.value.error.code, "page_rate_limited");
    assert.equal(f.state.asks, 0); assert.equal(f.state.builds, 0); assert.equal(f.state.runs, 0);
  });

  await t.test("public page scopes refuse preview and any as; preview false is accepted", async () => {
    const f = fixture();
    for (const suffix of ["preview=true", "as=", "as=member", "preview=false&as=owner"]) {
      assert.equal((await f.request(`/pages?guild=${G}&${suffix}`)).status, 400);
      assert.equal((await f.request(`/pages/index?guild=${G}&${suffix}`)).status, 400);
      assert.equal((await f.request(`/pages/data?${suffix}`, data)).status, 400);
      assert.equal((await f.request(`/pages/call?${suffix}`, call)).status, 400);
    }
    for (const extra of [{ preview: true }, { as: "" }, { as: "member" }, { as: null }, { as: false }]) {
      assert.equal((await f.request("/pages/data", { ...data, ...extra })).status, 400);
      assert.equal((await f.request("/pages/call", { ...call, ...extra })).status, 400);
    }
    assert.equal(f.state.asks, 0); assert.equal(f.state.builds, 0);
    assert.equal((await f.request(`/pages?guild=${G}&preview=false`)).status, 200);
    assert.equal((await f.request("/pages/data", { ...data, preview: false })).status, 200);
    assert.equal((await f.request("/pages/call", { ...call, preview: false })).status, 200);
  });

  await t.test("pages off is checked after sign-in and the code, and POSTs retain generic CSRF", async () => {
    const f = fixture({ pagesEnabled: false });
    for (const [path, input] of routes) {
      const response = await f.request(path, input);
      assert.equal(response.status, 404); assert.equal(response.value.error.code, "pages_off");
    }
    assert.equal((await f.request("/dashboard", undefined, "missing")).value.error.code, "link_off");
    f.state.user = null;
    assert.equal((await f.request("/dashboard")).status, 401);
    assert.equal(f.state.asks, 0); assert.equal(f.state.builds, 0);
    const unconfigured = fixture({ configured: false });
    const unavailable = await unconfigured.request("/dashboard");
    assert.equal(unavailable.status, 503); assert.equal(unavailable.value.error.code, "pages_unavailable");
    const enabled = fixture();
    const refusedHeaders: Record<string, string>[] = [{}, { "x-requested-with": "fetch", origin: "https://elsewhere.test" }];
    for (const [path, input] of routes.slice(3)) for (const headers of refusedHeaders) {
      const response = await enabled.request(path, input, CODE, headers);
      assert.equal(response.status, 403); assert.equal(response.value.error.code, "csrf");
    }
    assert.equal(enabled.state.asks, 0);
  });

  await t.test("dashboard pages serve the SPA and Discord gets the About preview", async () => {
    const f = fixture();
    assert.equal(await f.api(new Request(`${origin}/b/${CODE}/dashboard`)), null);
    const preview = (await f.api(new Request(`${origin}/b/${CODE}/dashboard`, { headers: { "user-agent": "Discordbot/2.0" } })))!;
    assert.equal(preview.status, 200); assert.match(await preview.text(), /og:title.*mochi/);
    assert.equal(f.state.asks, 0);
  });
});

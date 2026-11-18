import assert from "node:assert/strict";
import { test } from "node:test";
import { createApi } from "../src/api/api.ts";
import type { Auth, Session } from "../src/api/auth.ts";
import type { Bots } from "../src/api/bots.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { compilePages } from "../src/api/pages.ts";
import { PublicLinks } from "../src/api/public-links.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import type { BotManifest, PageEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const OWNER = "300000000000000001", EDITOR = "300000000000000002", VIEWER = "300000000000000003";
const origin = "https://example.test";
const forbidden = { error: { code: "page_forbidden", message: "You no longer have access" } };
const dataForbidden = [{ ok: false, error: { status: 403, ...forbidden.error } }];
const serverConfig: NonNullable<BotManifest["config"]> = {
  enabled: { type: "boolean", label: "Enabled", default: true },
  privateName: { type: "text", label: "Private", default: "Owner's value", scope: "bot" },
};
const ui: NonNullable<BotManifest["ui"]> = {
  data: { rows: { access: "member", input: { type: "object" } }, secret: { access: "owner", input: { type: "object" } } },
  methods: { join: { access: "member", input: { type: "object" } }, admin: { access: "guildAdmin", input: { type: "object" } } },
};
const files = {
  "ui/index.tsx": 'import { Page, Text, Button, bot } from "@camel/ui"; export default <Page title="Custom" access="member"><Text>{bot.data("rows")}</Text><Text>{bot.data("secret")}</Text><Button label="Join" action={bot.method("join")} /></Page>;',
  "ui/admin.tsx": 'import { Page, Text, Button, bot } from "@camel/ui"; export default <Page title="Admin" access="guildAdmin"><Text>Custom admin page</Text><Button label="Manage" action={bot.method("admin")} /></Page>;',
  "ui/owner.tsx": 'import { Page, Text } from "@camel/ui"; export default <Page title="Owner" access="owner"><Text>Private page</Text></Page>;',
};

test("own-app pages in servers owned by other people", async t => {
  const { pool } = await testDatabase(), db = pool();
  await db.query("insert into users (id, name) values ($1, 'Owner'), ($2, 'Editor'), ($3, 'Viewer')", [OWNER, EDITOR, VIEWER]);
  let serial = 0;
  async function fixture(options: { storage?: "bot" | "server"; config?: BotManifest["config"] } = {}) {
    const n = ++serial, bot = `b${n.toString(16).padStart(15, "0")}`, code = `stranger${n}`;
    const app = String(500000000000000000n + BigInt(n));
    const [own, stranger, absent] = [1, 2, 3].map(i => String(100000000000000000n + BigInt(n * 10 + i)));
    const manifest: BotManifest = { storage: options.storage ?? "bot", config: options.config ?? serverConfig, ui };
    const compiled = compilePages(files, manifest);
    assert.deepEqual(compiled.problems, []);
    await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'mochi', 'test', 'test', 'ready')", [app, OWNER]);
    await db.query("insert into discord_bots (bot, name, app) values ($1, $2, $3)", [bot, `mochi${n}`, app]);
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, OWNER]);
    await db.query("insert into bot_shares (bot) values ($1)", [bot]);
    await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot, EDITOR]);
    await db.query("insert into bot_versions (bot, version, script, manifest, pages) values ($1, 1, '', $2, $3)", [bot, JSON.stringify(manifest), JSON.stringify(compiled.pages)]);
    await db.query("insert into bot_releases (bot, version) values ($1, 1)", [bot]);
    await db.query('insert into bot_public_links (bot, code, "on", made_by) values ($1, $2, false, $3)', [bot, code, OWNER]);
    for (const guild of [own, stranger]) {
      await db.query("insert into discord_bindings (bot, guild) values ($1, $2)", [bot, guild]);
      await db.query("insert into app_guilds (app, guild, name, installed, owner_id) values ($1, $2, 'Server', true, $3)", [app, guild, guild === own ? OWNER : VIEWER]);
    }
    const state = {
      user: VIEWER, session: 0, asks: 0, builds: 0, dispatches: 0, runs: 0, waitMs: 0,
      guilds: [{ id: own, name: "Own", permissions: "0" }, { id: stranger, name: "Stranger", permissions: "32" }, { id: absent, name: "Absent", permissions: "0" }],
      afterBuild: undefined as (() => Promise<void>) | undefined,
      beforeDispatch: undefined as (() => Promise<void>) | undefined,
    };
    let authorize!: Parameters<Bots["setPageAuthorizer"]>[0];
    const bots = {
      setPageAuthorizer(fn: typeof authorize) { authorize = fn; },
      pageRevision: async () => ({ version: 1 }),
      pageBuild: async (_user: string, id: string, preview: boolean, guild: string) => {
        assert.equal(id, bot); assert.equal(preview, false);
        state.builds++;
        const { rows: [build] } = await db.query("select version, manifest, pages from bot_versions where bot = $1 and version = 1", [bot]);
        await state.afterBuild?.();
        return { ...build, config: { enabled: true, privateName: "Owner's value" }, guild: { id: guild, name: "Server" } };
      },
      runPage: async (_bot: string, _user: string, _build: unknown, event: PageEvent) => {
        state.dispatches++;
        await state.beforeDispatch?.();
        await authorize(event, state.waitMs);
        state.runs++;
        return { ok: true, result: { guild: event.call.guild.id, rights: event.call.rights } };
      },
    } as unknown as Bots;
    const session = (): Session => ({ id: `session-${n}-${state.session}`, user: { id: state.user, name: "Viewer", avatarUrl: null } });
    const auth = { session: async () => session(), accessToken: async () => "fake",
      discord: async () => { state.asks++; return state.guilds.map(guild => ({ ...guild })); },
    } as unknown as Auth;
    const access = new GuildAccess({ db, auth });
    const links = new PublicLinks({ db, bots, publicUrl: origin });
    const api = createApi({ publicUrl: origin, bots, auth, publicLinks: links, guildAccess: access } as any);
    const request = async (path: string, input?: unknown, method = input === undefined ? "GET" : "POST") => {
      const response = (await api(new Request(`${origin}${path}`, { method,
        headers: { "content-type": "application/json", "x-requested-with": "fetch", origin },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      })))!;
      return { status: response.status, value: await response.json() };
    };
    const page = (path: string, input?: unknown) => request(`/api/public-bots/${code}${path}`, input);
    const list = (guild = stranger) => page(`/pages?guild=${guild}`);
    const data = (guild = stranger, name = "rows") => page("/pages/data", { guild, version: 1, fetches: [{ name, args: {} }] });
    const call = (guild = stranger, method = "join") => page("/pages/call", { guild, version: 1, id: "stranger-call-1", method, args: {} });
    const settings = `/api/servers/${stranger}/bots/${bot}/settings`;
    const setOwner = (owner: string | null) => db.query("update app_guilds set owner_id = $3 where app = $1 and guild = $2", [app, stranger, owner]);
    const setManifest = (next: BotManifest) => db.query("update bot_versions set manifest = $2 where bot = $1 and version = 1", [bot, JSON.stringify(next)]);
    const viewer = (user: string, permissions = "32") => {
      state.user = user; state.session++;
      state.guilds = state.guilds.map(guild => ({ ...guild, permissions }));
    };
    return { bot, app, own, stranger, absent, manifest, state, session, access, request, page, list, data, call, settings, setOwner, setManifest, viewer };
  }
  const pageIds = (response: { status: number; value: Array<{ id: string }> }) => {
    assert.equal(response.status, 200);
    return response.value.map(page => page.id);
  };

  await t.test("one database gives a stranger's manager only generated Settings and its member the absent body", async () => {
    const f = await fixture();
    const pages = await f.list();
    assert.equal(pages.status, 200);
    assert.deepEqual(pages.value.map(({ id, title, access, generated }: any) => ({ id, title, access, generated })), [
      { id: "index", title: "Settings", access: "guildAdmin", generated: true },
    ]);
    const tree = await f.page(`/pages/index?guild=${f.stranger}`);
    assert.equal(tree.status, 200);
    assert.deepEqual(tree.value.tree.data, []);
    assert.deepEqual(tree.value.tree.methods, []);
    assert.deepEqual(tree.value.tree.configKeys, []);
    assert.deepEqual(tree.value.config, {});
    assert.doesNotMatch(JSON.stringify(tree.value), /Custom|privateName|Owner's value|secret|join/);
    assert.equal((await f.page(`/pages/admin?guild=${f.stranger}`)).status, 404);
    for (const name of ["rows", "secret", "forged"]) assert.deepEqual((await f.data(f.stranger, name)).value, dataForbidden);
    for (const name of ["join", "admin", "forged"]) assert.deepEqual(await f.call(f.stranger, name), { status: 403, value: forbidden });
    assert.equal(f.state.dispatches, 0); assert.equal(f.state.runs, 0);
    const settings = await f.request(f.settings);
    assert.equal(settings.status, 200);
    assert.deepEqual(Object.keys(settings.value.schema), ["enabled"]);
    assert.equal((await f.request(f.settings, { revision: settings.value.revision, baseRevision: settings.value.baseRevision,
      schemaVersion: settings.value.schemaVersion, values: { enabled: false } }, "PATCH")).status, 200);
    assert.deepEqual(pageIds(await f.list(f.own)), ["index"], "members in the maker's server keep their custom page");
    assert.equal((await f.call(f.own)).status, 200);
    f.viewer(VIEWER, "32");
    assert.deepEqual(pageIds(await f.list(f.own)), ["index", "admin"]);
    f.viewer(VIEWER, "0");
    const builds = f.state.builds;
    const denied = await f.list();
    assert.deepEqual(denied, { status: 403, value: forbidden });
    assert.deepEqual(await f.list(f.absent), denied);
    assert.deepEqual(await f.request(`/api/bots/missing/pages?guild=${f.stranger}`), denied);
    f.state.guilds = []; f.state.session++;
    assert.deepEqual(await f.list(), denied);
    assert.equal(f.state.builds, builds, "denied viewers never load pages");
  });

  await t.test("per-server storage keeps custom pages, data and methods for managers and members", async () => {
    const f = await fixture({ storage: "server" });
    assert.deepEqual(pageIds(await f.list()), ["index", "admin"]);
    assert.equal((await f.data()).value[0].ok, true);
    assert.equal((await f.call()).status, 200);
    // The admin page offers `admin`, so a manager's call runs, and a member's below is the access check's refusal.
    assert.deepEqual(await f.call(f.stranger, "admin"), { status: 200, value: { ok: true, result: { guild: f.stranger, rights: "manager" } } });
    f.viewer(VIEWER, "0");
    assert.deepEqual(pageIds(await f.list()), ["index"]);
    assert.deepEqual((await f.call()).value, { ok: true, result: { guild: f.stranger, rights: "member" } });
    assert.equal((await f.data()).value[0].ok, true);
    assert.deepEqual(await f.call(f.stranger, "admin"), { status: 403, value: forbidden });
  });

  await t.test("ownership is fresh: null and missing fail closed, an editor's server counts as the maker's", async () => {
    const f = await fixture();
    for (const owner of [null, EDITOR, VIEWER, OWNER]) {
      await f.setOwner(owner);
      const closed = owner === null || owner === VIEWER;
      assert.equal((await f.access.pageRights(f.session(), f.bot, f.stranger)).closed, closed);
      assert.deepEqual(pageIds(await f.list()), closed ? ["index"] : ["index", "admin"]);
    }
    await db.query("delete from app_guilds where app = $1 and guild = $2", [f.app, f.stranger]);
    assert.equal((await f.list()).value[0].generated, true);
    f.viewer(VIEWER, "0");
    assert.deepEqual(await f.list(), { status: 403, value: forbidden });
    // A row for a different app cannot give this app the maker's server ownership.
    const other = await fixture();
    await db.query("insert into app_guilds (app, guild, name, installed, owner_id) values ($1, $2, 'Other app', true, $3)", [other.app, f.stranger, OWNER]);
    assert.deepEqual(await f.list(), { status: 403, value: forbidden });
    // Moving back to Camel's app is the maker's choice to keep the bot there: its bindings stay, and a bound server is the maker's by Camel's-app rule.
    await new PgBotDirectory(db).setApp(f.bot, null);
    assert.equal((await db.query("select 1 from discord_bindings where bot = $1 and guild = $2", [f.bot, f.stranger])).rowCount, 1);
    assert.deepEqual(pageIds(await f.request(`/api/bots/${f.bot}/pages?guild=${f.stranger}`)), ["index"], "Camel's app never classifies a server as a stranger's");
  });

  await t.test("owners and editors keep full pages and methods in a stranger's server without Discord membership", async () => {
    const f = await fixture();
    f.state.guilds = [];
    for (const user of [OWNER, EDITOR]) {
      f.viewer(user);
      assert.deepEqual(pageIds(await f.list()), ["index", "admin", "owner"]);
      assert.deepEqual((await f.call()).value, { ok: true, result: { guild: f.stranger, rights: "owner" } });
      assert.equal((await f.data(f.stranger, "secret")).value[0].ok, true);
    }
    assert.equal(f.state.asks, 0); assert.equal(f.state.runs, 4);
  });

  await t.test("a transfer or storage change after load or at dispatch refuses data and methods before bot code", async () => {
    for (const when of ["afterBuild", "beforeDispatch"] as const) for (const change of ["owner", "storage"] as const) for (const op of ["data", "call"] as const) {
      const f = await fixture({ storage: change === "storage" ? "server" : "bot" });
      if (change === "owner") await f.setOwner(OWNER);
      f.state[when] = async () => {
        if (change === "owner") await f.setOwner(VIEWER);
        else await f.setManifest({ ...f.manifest, storage: "bot" });
      };
      const response = await f[op]();
      if (op === "data") assert.deepEqual(response.value, dataForbidden);
      else assert.deepEqual(response, { status: 403, value: forbidden });
      assert.equal(f.state.dispatches, when === "beforeDispatch" ? 1 : 0, `${when}, ${change}, ${op}`);
      assert.equal(f.state.runs, 0, `${when}, ${change}, ${op}: no bot code runs`);
    }
  });

  await t.test("queued data uses the request's guild snapshot; queued methods ask Discord again", async () => {
    const f = await fixture();
    await db.query("insert into sessions (id, user_id, discord_tokens, expires_at) values ($1, $2, 'test', now() + interval '1 hour')", [f.session().id, VIEWER]);
    f.state.waitMs = 3_001;
    let asksAtDispatch = 0;
    f.state.beforeDispatch = async () => { asksAtDispatch = f.state.asks; };
    assert.equal((await f.data(f.own)).value[0].ok, true);
    assert.ok(asksAtDispatch > 0, "the request obtained its snapshot from Discord");
    assert.equal(f.state.asks, asksAtDispatch, "data never asks Discord inside the event lane");
    assert.equal((await f.call(f.own)).status, 200);
    assert.equal(f.state.asks, asksAtDispatch + 1, "a method refreshes after waiting more than three seconds");
    assert.equal(f.state.runs, 2);
  });

  await t.test("shared servers and hasPage count only server fields for closed managers, using released config", async t => {
    const f = await fixture();
    const logs: Array<{ type: string; stage: string; shared: number; closed: number }> = [];
    t.mock.method(console, "log", (line: string) => { logs.push(JSON.parse(line)); });
    const dashboardLog = () => logs.filter(line => line.type === "public_link" && line.stage === "dashboard").at(-1)!;
    f.state.guilds = [{ id: f.stranger, name: "Stranger", permissions: "32" }];
    const shared = () => f.page("/dashboard");
    const listed = async () => (await f.request(`/api/servers/${f.stranger}/bots`)).value.bots[0];
    assert.deepEqual((await shared()).value, { owner: false, botId: f.bot, servers: [
      { id: f.stranger, name: "Stranger", iconUrl: null, rights: "manager" },
    ] });
    assert.equal(dashboardLog().shared, 1);
    assert.equal(dashboardLog().closed, 1);
    assert.equal((await listed()).hasPage, true);
    // A newer saved declaration cannot open a released bot's page.
    await db.query("insert into bot_versions (bot, version, script, manifest, pages) values ($1, 2, '', $2, '[]')", [f.bot, JSON.stringify(f.manifest)]);
    for (const config of [{}, { privateName: serverConfig.privateName }] as Array<NonNullable<BotManifest["config"]>>) {
      await f.setManifest({ ...f.manifest, storage: undefined, config });
      assert.deepEqual((await shared()).value, { owner: false, botId: null, servers: [] });
      assert.equal(dashboardLog().closed, 1, "every candidate closed for the viewer counts, listed or not");
      assert.equal((await listed()).hasPage, false);
      assert.deepEqual(await f.list(), { status: 403, value: forbidden });
      assert.equal((await f.request(f.settings)).status, 200, "settings rights are unchanged");
    }
    f.viewer(OWNER);
    assert.equal((await listed()).hasPage, true, "the owner's custom pages still count");
    f.viewer(EDITOR);
    assert.equal((await listed()).hasPage, true, "an editor's existing custom page listing stays open");
    f.viewer(VIEWER);
    await f.setManifest({ ...f.manifest, storage: "server", config: {} });
    assert.equal((await listed()).hasPage, true);
    assert.equal((await shared()).value.botId, f.bot);
    assert.equal(dashboardLog().closed, 0, "per-server pages stay open");
    await f.setManifest(f.manifest);
    f.viewer(VIEWER, "0");
    assert.deepEqual((await shared()).value.servers, []);
    await f.setOwner(EDITOR);
    assert.deepEqual((await shared()).value.servers.map((server: any) => [server.id, server.rights]), [[f.stranger, "member"]]);
  });

  await t.test("memberPageRights batches each server's ownership, released storage and config in one fresh query", async t => {
    const f = await fixture(), query = db.query.bind(db);
    const guilds = [{ id: f.own, permissions: "0" }, { id: f.stranger, permissions: "32" }];
    let reads = 0;
    t.mock.method(db, "query", ((sql: string, ...args: unknown[]) => {
      if (sql.includes("unnest($2::text[])")) {
        reads++;
        assert.deepEqual(args[0], [f.bot, [f.own, f.stranger]]);
      }
      return (query as Function)(sql, ...args);
    }) as typeof db.query);
    assert.deepEqual([...await f.access.memberPageRights(f.bot, guilds)], [
      [f.own, { rights: "member", closed: false }], [f.stranger, { rights: "manager", closed: true }],
    ]);
    assert.equal(reads, 1);
    await f.setOwner(EDITOR);
    guilds[1].permissions = "0";
    assert.deepEqual([...await f.access.memberPageRights(f.bot, guilds)], [
      [f.own, { rights: "member", closed: false }], [f.stranger, { rights: "member", closed: false }],
    ]);
    assert.equal(reads, 2);
    await f.setOwner(null);
    assert.deepEqual([...await f.access.memberPageRights(f.bot, guilds)], [[f.own, { rights: "member", closed: false }]]);
    assert.equal(reads, 3);
  });

  await t.test("link-added servers keep P7b's rule: managers are not closed, even on one database", async () => {
    const f = await fixture();
    // Someone else owns it, so only the link-added row keeps it open.
    await f.setOwner(VIEWER);
    await db.query("insert into bot_public_servers (bot, guild) values ($1, $2)", [f.bot, f.stranger]);
    for (const user of [VIEWER, OWNER, EDITOR]) {
      f.viewer(user);
      assert.notEqual((await f.list()).value[0].generated, true);
      assert.equal((await f.request(f.settings)).status, 200);
    }
  });

  await t.test("camelBot leaving keeps an own-app bot first added by link; Camel's-app bots added by link leave", async () => {
    const f = await fixture();
    // A bot still on Camel's app, added to the same server by its link, with an add still waiting there.
    const camel = `b${(++serial).toString(16).padStart(15, "0")}`, camelCode = `camel${serial}`;
    await db.query("insert into discord_bots (bot, name) values ($1, $2)", [camel, `tofu${serial}`]);
    await db.query("insert into app_bots (bot, owner) values ($1, $2)", [camel, OWNER]);
    await db.query("insert into bot_public_links (bot, code, made_by) values ($1, $2, $3)", [camel, camelCode, OWNER]);
    await db.query("insert into discord_bindings (bot, guild) values ($1, $2)", [camel, f.stranger]);
    await db.query("insert into bot_public_adds (code, guild, expires) values ($1, $2, $3)", [camelCode, f.stranger, Date.now() + 60_000]);
    // The own-app bot was added there by link before it moved to its own app; the move kept these rows.
    for (const bot of [f.bot, camel]) await db.query("insert into bot_public_servers (bot, guild) values ($1, $2)", [bot, f.stranger]);
    await new PgBotDirectory(db).guildRemoved(f.stranger, true);
    const here = async (table: string, bot: string) => (await db.query(`select 1 from ${table} where bot = $1 and guild = $2`, [bot, f.stranger])).rowCount;
    // Its own app is still in that server, so it keeps its channels and what the server's managers agreed to.
    assert.equal((await db.query("select installed from app_guilds where app = $1 and guild = $2", [f.app, f.stranger])).rows[0].installed, true);
    assert.equal(await here("discord_bindings", f.bot), 1);
    assert.equal(await here("bot_public_servers", f.bot), 1);
    assert.equal((await db.query("select 1 from discord_bindings where bot = $1 and guild = $2", [f.bot, f.own])).rowCount, 1);
    // The bot on Camel's app left with camelBot, and so did the add waiting for camelBot there.
    assert.equal(await here("discord_bindings", camel), 0);
    assert.equal(await here("bot_public_servers", camel), 0);
    assert.equal((await db.query("select 1 from bot_public_adds where guild = $1", [f.stranger])).rowCount, 0);
  });
});

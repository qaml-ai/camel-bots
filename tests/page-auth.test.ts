import assert from "node:assert/strict";
import { test } from "node:test";
import { Auth } from "../src/api/auth.ts";
import { Bots } from "../src/api/bots.ts";
import { PageRoutes } from "../src/api/page-routes.ts";
import { ApiError } from "../src/api/http.ts";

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
  const session = { id: "session" };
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

test("server bot list hides pages whose only content is pruned", async () => {
  const { GuildAccess } = await import("../src/api/guild-access.ts");
  const { compilePages } = await import("../src/api/pages.ts");
  const manifest = { ui: { data: { secret: { access: "owner", input: { type: "object" } } }, methods: {} } } as any;
  const pages = compilePages({ "ui/index.tsx": 'import { Page, Text, bot } from "@camel/ui"; export default <Page title="Private" access="guildAdmin"><Text>{bot.data("secret")}</Text></Page>;' }, manifest).pages;
  const access = new GuildAccess({
    db: { query: async (sql: string) => ({ rows: sql.includes("select distinct")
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

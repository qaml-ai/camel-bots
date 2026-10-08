// Clearing out the per-bot builder agents (src/api/legacy-builders.ts, scripts/drop-bot-builders.ts) in a tenant that
// environments share, against the fake camelRun, from a dev environment's view and from production's: this
// environment's per-bot agents go; orphans only from production, other environments only by host (and not while their
// agents are alive); bots' draft volumes, per-user agents and other definitions stay; a dry run changes nothing; a run
// again does nothing more; a failure is reported, the rest still goes, and the script exits 1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { AgentRuntime, type DefinitionInput } from "@camelai/run";
import { PRODUCTION_URL, definitionKey, legacyAgentKey, legacyDefinitionKey, userAgentKey } from "../src/api/builder.ts";
import { mountDraft } from "../src/api/drafts.ts";
import { dropLegacyAgents, normalizeHost, type LegacyCleanupOptions, type LegacyItem } from "../src/api/legacy-builders.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { TEST_DATABASE_URL, testDatabase } from "./storage-helpers.ts";

const DEV = "https://bots.example";
const TUNNEL = "abc.trycloudflare.com";
const USER = "300000000000000001";
const botId = () => `b${randomBytes(8).toString("hex")}`;

/**
 * A tenant as environments share it, seen from `perspective`: this environment's builder definitions and agents (one
 * bot in this database with a per-bot agent and its draft mounted, another without; an orphan made from this
 * environment's per-bot definition), a dev tunnel's, a third environment's (production, or from production a dev
 * one), and an agent and definition that aren't builders. From production, its per-bot definition's tools point at the
 * tunnel, as a dev node could leave the shared key before keys were per environment.
 */
async function tenant(t: { after(fn: () => Promise<unknown>): void }, perspective: "dev" | "production") {
  const self = perspective === "production" ? PRODUCTION_URL : DEV;
  const aliases = perspective === "production" ? ["https://bots-next.camelai.com"] : ["https://alias.example"];
  const third = perspective === "production" ? DEV : PRODUCTION_URL;
  const tunnel = `https://${TUNNEL}`;
  const camelRun = await fakeCamelRun();
  t.after(() => camelRun.close());
  const runtime = new AgentRuntime({ url: camelRun.url, apiKey: camelRun.apiKey });
  const { pool, schema } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ($1, 'Ana')", [USER]);
  const [mine, without, orphan, tunnelBot, thirdBot] = [botId(), botId(), botId(), botId(), botId()];
  for (const bot of [mine, without]) await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, USER]);

  const define = (key: string, name: string, base: string) =>
    runtime.upsertDefinition(key, { name, systemPrompt: "You build bots.", mcpServers: [{ name: "bot", url: `${base}/builder/mcp`, auth: { type: "runtime" }, exposure: "direct" }] } as DefinitionInput);
  const definitions = {
    legacy: await define(legacyDefinitionKey(self), "camel-bots builder", perspective === "production" ? tunnel : self),
    builder: await define(definitionKey(self), "camel-builder", self),
    tunnelLegacy: await define(legacyDefinitionKey(tunnel), "camel-bots builder", tunnel),
    tunnelBuilder: await define(definitionKey(tunnel), "camel-builder", tunnel),
    thirdLegacy: await define(legacyDefinitionKey(third), "camel-bots builder", third),
    thirdBuilder: await define(definitionKey(third), "camel-builder", third),
    support: await define("support-desk", "support desk", "https://support.example"),
  };
  const agent = async (key: string, definition: string, context: Record<string, unknown>) =>
    (await runtime.upsertAgent(key, { definition, subject: USER, context })).session.id;
  const agents = {
    mine: await agent(legacyAgentKey(mine), definitions.legacy.id, { bot: mine }),
    orphan: await agent(legacyAgentKey(orphan), definitions.legacy.id, { bot: orphan }),
    tunnelLegacy: await agent(legacyAgentKey(tunnelBot), definitions.tunnelLegacy.id, { bot: tunnelBot }),
    thirdLegacy: await agent(legacyAgentKey(thirdBot), definitions.thirdLegacy.id, { bot: thirdBot }),
    user: await agent(userAgentKey(self, USER), definitions.builder.id, { builder: "user" }),
    tunnelUser: await agent(userAgentKey(tunnel, USER), definitions.tunnelBuilder.id, { builder: "user" }),
    thirdUser: await agent(userAgentKey(third, USER), definitions.thirdBuilder.id, { builder: "user" }),
    support: await agent("support-desk-1", definitions.support.id, {}),
  };
  const draft = await runtime.createVolume({ name: `draft ${mine}` });
  await mountDraft(runtime, agents.mine, draft);
  await mountDraft(runtime, agents.user, draft);
  await db.query("update app_bots set draft_volume = $2 where bot = $1", [mine, draft.id]);

  const drop = (options: LegacyCleanupOptions = {}) => dropLegacyAgents(
    { db, runtime, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, publicUrl: self, publicAliases: aliases }, options);
  const live = () => new Set([...camelRun.agents.values()].map(entry => entry.id));
  const defined = () => new Set([...camelRun.definitions.values()].map(entry => entry.id));
  /** What a run changed in camelRun: its calls other than reads. */
  const changes = async (run: () => Promise<unknown>) => {
    const before = camelRun.calls.length;
    await run();
    return camelRun.calls.slice(before).filter(call => call.method !== "GET").map(call => `${call.method} ${call.path}`);
  };
  /** The script, run as production runs it (its environment as the node's), against this tenant. */
  const script = async (...args: string[]) => {
    const database = new URL(TEST_DATABASE_URL);
    database.searchParams.set("options", `-c search_path=${schema}`);
    const env = { ...process.env, DATABASE_URL: database.toString(), CAMELRUN_API_KEY: camelRun.apiKey, CAMELRUN_URL: camelRun.url, PUBLIC_URL: self, PUBLIC_ALIASES: aliases.join(",") };
    const lines = (text: string) => text.split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return line; } });
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "scripts/drop-bot-builders.ts", ...args], { env, encoding: "utf8" });
      return { code: 0, out: lines(stdout), err: lines(stderr) };
    } catch (error) {
      const failed = error as { code: number; stdout: string; stderr: string };
      return { code: failed.code, out: lines(failed.stdout), err: lines(failed.stderr) };
    }
  };
  return { camelRun, runtime, mine, orphan, definitions, agents, draft, drop, live, defined, changes, script };
}

const ids = (items: Array<{ id: string }>) => items.map(item => item.id).sort();

test("hosts as typed: a URL, a trailing dot, the default port, any case; not a flag or a word", () => {
  for (const [typed, host] of [
    ["abc.example", "abc.example"], ["https://ABC.example/", "abc.example"], ["abc.example.", "abc.example"], ["abc.example:443", "abc.example"],
    ["abc.example.:8443", "abc.example:8443"], ["http://localhost:8080", "localhost:8080"],
  ]) assert.equal(normalizeHost(typed!), host, typed);
  for (const typed of ["--dry-run", "-abc.example", "not a host", "", "https://"]) assert.equal(normalizeHost(typed), null, typed);
});

test("from a dev environment: a dry run lists every builder definition and this environment's per-bot agents, and changes nothing", async t => {
  const world = await tenant(t, "dev");
  const items: LegacyItem[] = [];
  let report!: Awaited<ReturnType<typeof world.drop>>;
  assert.deepEqual(await world.changes(async () => { report = await world.drop({ dryRun: true, onItem: item => items.push(item) }); }), []);
  assert.deepEqual(report.agents.map(({ id, bot, status, running, connected }) => ({ id, bot, status, running, connected })),
    [{ id: world.agents.mine, bot: world.mine, status: "would delete", running: false, connected: false }]);
  assert.deepEqual([report.orphans, report.others, report.failed], [[], [], []]);
  // Its per-bot definition stays while an orphan is made from it.
  assert.deepEqual(report.definitions.map(({ id, status, agents }) => ({ id, status, agents })), [{ id: world.definitions.legacy.id, status: "kept", agents: 1 }]);
  const listed = Object.fromEntries(report.builders.map(builder => [builder.id, [builder.host, builder.agents, builder.ours, builder.candidate]]));
  assert.deepEqual(listed, {
    [world.definitions.legacy.id]: ["bots.example", 2, true, true],
    [world.definitions.builder.id]: ["bots.example", 1, true, false],
    [world.definitions.tunnelLegacy.id]: [TUNNEL, 1, false, false],
    [world.definitions.tunnelBuilder.id]: [TUNNEL, 1, false, false],
    [world.definitions.thirdLegacy.id]: ["bots.camelai.com", 1, false, false],
    [world.definitions.thirdBuilder.id]: ["bots.camelai.com", 1, false, false],
  });
  assert.deepEqual(items.filter(item => item.kind === "builder").length, 6, "every builder definition is printed");
  assert.deepEqual(report.hosts, [TUNNEL], "production's host is never offered");
  // Orphans only from production: from here they would include production's own.
  await assert.rejects(world.drop({ orphans: true, dryRun: true }), /only from production/);
});

test("only this database's bots' per-bot agents go: drafts, per-user agents and the rest stay, and a second run does nothing", async t => {
  const world = await tenant(t, "dev");
  const report = await world.drop();
  assert.deepEqual([report.agents.map(agent => [agent.id, agent.status]), report.failed], [[[world.agents.mine, "deleted"]], []]);
  const live = world.live();
  assert.ok(!live.has(world.agents.mine));
  for (const name of ["orphan", "tunnelLegacy", "thirdLegacy", "user", "tunnelUser", "thirdUser", "support"] as const) assert.ok(live.has(world.agents[name]), name);
  // The bot's draft volume stays, still mounted in its owner's camel-builder.
  assert.ok(world.camelRun.volumes.has(world.draft.id));
  assert.deepEqual((await world.runtime.mounts(world.agents.user)).map(mount => mount.path).sort(), ["/bot", "/workspace"]);
  assert.equal(world.defined().size, 7, "its definition stays while an orphan is made from it");
  let again!: Awaited<ReturnType<typeof world.drop>>;
  assert.deepEqual(await world.changes(async () => { again = await world.drop(); }), []);
  assert.deepEqual([again.agents, again.failed], [[], []]);
});

test("from production, its per-bot definition is its own wherever its tools point; orphans go, then that definition", async t => {
  const world = await tenant(t, "production");
  const listed = await world.drop({ dryRun: true });
  const legacy = listed.builders.find(builder => builder.id === world.definitions.legacy.id)!;
  assert.deepEqual([legacy.host, legacy.ours, legacy.candidate], [TUNNEL, true, true], "made production's agents: production's, though its tools are at the tunnel");
  assert.deepEqual(listed.hosts, [TUNNEL, "bots.example"].sort());
  // Orphans, each labelled with where its definition's tools are now (not whose it is).
  let orphans!: Awaited<ReturnType<typeof world.drop>>;
  assert.deepEqual(await world.changes(async () => { orphans = await world.drop({ orphans: true, dryRun: true }); }), []);
  assert.deepEqual(orphans.orphans.map(({ id, host }) => [id, host]).sort(), [
    [world.agents.orphan, TUNNEL], [world.agents.tunnelLegacy, TUNNEL], [world.agents.thirdLegacy, "bots.example"],
  ].sort());
  assert.deepEqual(orphans.definitions.map(({ id, status }) => [id, status]), [[world.definitions.legacy.id, "would delete"]]);

  const report = await world.drop({ orphans: true });
  assert.deepEqual([ids(report.orphans), report.failed], [ids(orphans.orphans), []]);
  const live = world.live();
  for (const name of ["mine", "orphan", "tunnelLegacy", "thirdLegacy"] as const) assert.ok(!live.has(world.agents[name]), name);
  for (const name of ["user", "tunnelUser", "thirdUser", "support"] as const) assert.ok(live.has(world.agents[name]), name);
  const defined = world.defined();
  assert.ok(!defined.has(world.definitions.legacy.id));
  for (const name of ["builder", "tunnelLegacy", "tunnelBuilder", "thirdLegacy", "thirdBuilder", "support"] as const) assert.ok(defined.has(world.definitions[name].id), name);
  assert.ok(world.camelRun.volumes.has(world.draft.id));
  assert.deepEqual(await world.changes(() => world.drop({ orphans: true })), []);
});

test("another environment only by its host, never this one's or production's, and not while its agents are alive", async t => {
  const world = await tenant(t, "production");
  for (const host of [PRODUCTION_URL, "bots.camelai.com.", "https://bots-next.camelai.com", "anything.camelai.com", "camelai.com:443"]) {
    await assert.rejects(world.drop({ otherHosts: [host], dryRun: true }), /never cleared as another environment/, host);
  }
  for (const host of ["--dry-run", "not a host"]) await assert.rejects(world.drop({ otherHosts: [host], dryRun: true }), /Not a host/, host);
  // The tunnel's: its per-user agent and what its own definitions made, never production's definition that points there.
  world.camelRun.agent(world.agents.tunnelUser)!.connected = true;
  let listed!: Awaited<ReturnType<typeof world.drop>>;
  assert.deepEqual(await world.changes(async () => { listed = await world.drop({ otherHosts: [`https://${TUNNEL}/`], dryRun: true }); }), []);
  assert.deepEqual(listed.others.map(({ id, connected }) => [id, connected]).sort(), [[world.agents.tunnelUser, true], [world.agents.tunnelLegacy, false]].sort());
  assert.deepEqual(listed.definitions.map(({ id, status }) => [id, status]).sort(), [
    [world.definitions.legacy.id, "kept"], [world.definitions.tunnelLegacy.id, "would delete"], [world.definitions.tunnelBuilder.id, "would delete"],
  ].sort());
  // A tunnel whose agents are connected or running is someone's current work: refused, unless forced.
  await assert.rejects(world.drop({ otherHosts: [TUNNEL] }), /running or connected/);
  assert.equal(world.live().size, 8);
  const report = await world.drop({ otherHosts: [`${TUNNEL}.`], force: true });
  assert.deepEqual([ids(report.others), report.failed], [ids(listed.others), []]);
  const live = world.live();
  for (const name of ["mine", "tunnelUser", "tunnelLegacy"] as const) assert.ok(!live.has(world.agents[name]), name);
  for (const name of ["orphan", "thirdLegacy", "user", "thirdUser", "support"] as const) assert.ok(live.has(world.agents[name]), name);
  const defined = world.defined();
  for (const name of ["legacy", "builder", "thirdLegacy", "thirdBuilder", "support"] as const) assert.ok(defined.has(world.definitions[name].id), name);
  const later = await world.drop({ dryRun: true });
  assert.deepEqual(later.hosts, ["bots.example"], "a host cleared is offered no more");
  // Its per-bot definition is still production's (by its key), though none of its own agents are left to show it.
  const legacy = later.builders.find(builder => builder.id === world.definitions.legacy.id)!;
  assert.deepEqual([legacy.host, legacy.agents, legacy.ours, legacy.candidate], [TUNNEL, 1, true, true]);
});

test("the script: a failure is reported and the rest still goes, counting only what went; it exits 1, and a run again finishes", async t => {
  const world = await tenant(t, "dev");
  world.camelRun.fail("DELETE", new RegExp(`^/v1/agents/${world.agents.mine}$`));
  const failed = await world.script();
  assert.equal(failed.code, 1);
  const summary = failed.out.find(line => line.type === "drop_bot_builders");
  assert.deepEqual([summary.agents, summary.failed, summary.definitions, summary.kept], [0, 1, 0, 1]);
  assert.deepEqual(failed.err.filter(line => line.kind === "agent").map(line => [line.id, line.status]), [[world.agents.mine, "failed"]]);
  assert.equal(failed.out.filter(line => line.kind === "builder").length, 6);
  assert.ok(world.live().has(world.agents.mine));

  const dry = await world.script("--dry-run");
  assert.deepEqual([dry.code, dry.out.find(line => line.type === "drop_bot_builders").agents], [0, 1]);
  const again = await world.script();
  assert.deepEqual([again.code, again.out.find(line => line.type === "drop_bot_builders").agents], [0, 1]);
  assert.ok(!world.live().has(world.agents.mine));
  assert.equal((await world.script("--orphans")).code, 1, "orphans are refused here: not production");
});

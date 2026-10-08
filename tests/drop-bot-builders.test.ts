// Clearing out the per-bot builder agents (src/api/legacy-builders.ts, scripts/drop-bot-builders.ts) in a tenant that
// environments share, against the fake camelRun: this environment's per-bot agents go; orphans and other environments
// only when asked; bots' draft volumes, per-user agents and other definitions stay; a dry run deletes nothing; running it
// again does nothing more.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { AgentRuntime, type DefinitionInput } from "@camelai/run";
import { PRODUCTION_URL, definitionKey, legacyAgentKey, legacyDefinitionKey, userAgentKey } from "../src/api/builder.ts";
import { mountDraft } from "../src/api/drafts.ts";
import { dropLegacyAgents, type LegacyCleanupOptions } from "../src/api/legacy-builders.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

const PUBLIC_URL = "https://bots.example";
const TUNNEL = "abc.trycloudflare.com";
const USER = "300000000000000001";
const botId = () => `b${randomBytes(8).toString("hex")}`;

/**
 * A tenant as environments share it: this one's (bots.example, alias.example), a dev tunnel's and production's builder
 * definitions, per-bot and per-user agents of each, and an agent and definition that aren't builders at all. One bot in
 * this database has a per-bot agent with its draft mounted (as camel-builder has it too); another has none any more.
 */
async function tenant(t: { after(fn: () => Promise<unknown>): void }) {
  const camelRun = await fakeCamelRun();
  t.after(() => camelRun.close());
  const runtime = new AgentRuntime({ url: camelRun.url, apiKey: camelRun.apiKey });
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ($1, 'Ana')", [USER]);
  const [mine, without, orphan, tunnelBot, productionBot] = [botId(), botId(), botId(), botId(), botId()];
  for (const bot of [mine, without]) await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, USER]);

  const define = (key: string, name: string, base: string) =>
    runtime.upsertDefinition(key, { name, systemPrompt: "You build bots.", mcpServers: [{ name: "bot", url: `${base}/builder/mcp`, auth: { type: "runtime" }, exposure: "direct" }] } as DefinitionInput);
  const tunnel = `https://${TUNNEL}`;
  const definitions = {
    legacy: await define(legacyDefinitionKey(PUBLIC_URL), "camel-bots builder", PUBLIC_URL),
    builder: await define(definitionKey(PUBLIC_URL), "camel-builder", PUBLIC_URL),
    tunnelLegacy: await define(legacyDefinitionKey(tunnel), "camel-bots builder", tunnel),
    tunnelBuilder: await define(definitionKey(tunnel), "camel-builder", tunnel),
    productionLegacy: await define(legacyDefinitionKey(PRODUCTION_URL), "camel-bots builder", PRODUCTION_URL),
    productionBuilder: await define(definitionKey(PRODUCTION_URL), "camel-builder", PRODUCTION_URL),
    support: await define("support-desk", "support desk", "https://support.example"),
  };
  const agent = async (key: string, definition: string, context: Record<string, unknown>) =>
    (await runtime.upsertAgent(key, { definition, subject: USER, context })).session.id;
  const agents = {
    mine: await agent(legacyAgentKey(mine), definitions.legacy.id, { bot: mine }),
    orphan: await agent(legacyAgentKey(orphan), definitions.legacy.id, { bot: orphan }),
    tunnelLegacy: await agent(legacyAgentKey(tunnelBot), definitions.tunnelLegacy.id, { bot: tunnelBot }),
    productionLegacy: await agent(legacyAgentKey(productionBot), definitions.productionLegacy.id, { bot: productionBot }),
    user: await agent(userAgentKey(PUBLIC_URL, USER), definitions.builder.id, { builder: "user" }),
    tunnelUser: await agent(userAgentKey(tunnel, USER), definitions.tunnelBuilder.id, { builder: "user" }),
    productionUser: await agent(userAgentKey(PRODUCTION_URL, USER), definitions.productionBuilder.id, { builder: "user" }),
    support: await agent("support-desk-1", definitions.support.id, {}),
  };
  const draft = await runtime.createVolume({ name: `draft ${mine}` });
  await mountDraft(runtime, agents.mine, draft);
  await mountDraft(runtime, agents.user, draft);
  await db.query("update app_bots set draft_volume = $2 where bot = $1", [mine, draft.id]);

  const drop = (options: LegacyCleanupOptions = {}) => dropLegacyAgents(
    { db, runtime, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, publicUrl: PUBLIC_URL, publicAliases: ["https://alias.example"] }, options);
  const live = () => new Set([...camelRun.agents.values()].map(entry => entry.id));
  const defined = () => new Set([...camelRun.definitions.values()].map(entry => entry.id));
  /** What a run changed in camelRun: its calls other than reads. */
  const changes = async (run: () => Promise<unknown>) => {
    const before = camelRun.calls.length;
    await run();
    return camelRun.calls.slice(before).filter(call => call.method !== "GET").map(call => `${call.method} ${call.path}`);
  };
  return { camelRun, runtime, mine, orphan, tunnelBot, productionBot, definitions, agents, draft, drop, live, defined, changes };
}

test("a dry run lists this environment's per-bot agents, and changes nothing", async t => {
  const world = await tenant(t);
  let report!: Awaited<ReturnType<typeof world.drop>>;
  assert.deepEqual(await world.changes(async () => { report = await world.drop({ dryRun: true }); }), []);
  assert.deepEqual(report.agents, [{ bot: world.mine, key: legacyAgentKey(world.mine), id: world.agents.mine }]);
  assert.deepEqual([report.orphans, report.others, report.definitions, report.failed], [[], [], [], []]);
  // Its definition stays while an orphan is made from it; the other hosts that could be named, but production's.
  assert.deepEqual(report.kept, [{ id: world.definitions.legacy.id, name: "camel-bots builder", host: "bots.example", agents: 1 }]);
  assert.deepEqual(report.hosts, [TUNNEL]);
  assert.equal(world.live().size, 8);
  assert.equal(world.defined().size, 7);
});

test("only this database's bots' per-bot agents go: drafts, per-user agents and the rest stay, and a second run does nothing", async t => {
  const world = await tenant(t);
  const report = await world.drop();
  assert.deepEqual([report.agents.map(agent => agent.id), report.failed], [[world.agents.mine], []]);
  const live = world.live();
  assert.ok(!live.has(world.agents.mine));
  for (const name of ["orphan", "tunnelLegacy", "productionLegacy", "user", "tunnelUser", "productionUser", "support"] as const) assert.ok(live.has(world.agents[name]), name);
  // The bot's draft volume stays, still mounted in its owner's camel-builder.
  assert.ok(world.camelRun.volumes.has(world.draft.id));
  assert.deepEqual((await world.runtime.mounts(world.agents.user)).map(mount => mount.path).sort(), ["/bot", "/workspace"]);
  assert.equal(world.defined().size, 7, "its definition stays while an orphan is made from it");

  let again!: Awaited<ReturnType<typeof world.drop>>;
  assert.deepEqual(await world.changes(async () => { again = await world.drop(); }), []);
  assert.deepEqual([again.agents, again.definitions, again.failed], [[], [], []]);
});

test("orphans only when asked, each with its definition's host; then this environment's per-bot definition goes", async t => {
  const world = await tenant(t);
  const listed = await world.drop({ orphans: true, dryRun: true });
  const orphans = (report: typeof listed) => report.orphans.map(({ id, host }) => [id, host]).sort();
  assert.deepEqual(orphans(listed), [
    [world.agents.orphan, "bots.example"], [world.agents.tunnelLegacy, TUNNEL], [world.agents.productionLegacy, "bots.camelai.com"],
  ].sort());
  assert.deepEqual(listed.definitions, [{ id: world.definitions.legacy.id, name: "camel-bots builder", host: "bots.example" }]);
  assert.equal(world.live().size, 8);

  const report = await world.drop({ orphans: true });
  assert.deepEqual([orphans(report), report.failed], [orphans(listed), []]);
  const live = world.live();
  for (const name of ["mine", "orphan", "tunnelLegacy", "productionLegacy"] as const) assert.ok(!live.has(world.agents[name]), name);
  for (const name of ["user", "tunnelUser", "productionUser", "support"] as const) assert.ok(live.has(world.agents[name]), name);
  // Its own per-bot definition goes; every other environment's definition, and camel-builder's, stay.
  const defined = world.defined();
  assert.ok(!defined.has(world.definitions.legacy.id));
  for (const name of ["builder", "tunnelLegacy", "tunnelBuilder", "productionLegacy", "productionBuilder", "support"] as const) assert.ok(defined.has(world.definitions[name].id), name);
  assert.ok(world.camelRun.volumes.has(world.draft.id));
  assert.deepEqual(await world.changes(() => world.drop({ orphans: true })), []);
});

test("another environment's agents and definitions only by its host, never this one's or production's", async t => {
  const world = await tenant(t);
  for (const host of ["bots.example", "https://alias.example", "bots.camelai.com", "https://bots.camelai.com/"]) {
    await assert.rejects(world.drop({ otherHosts: [host] }), /never cleared as another environment/, host);
  }
  await assert.rejects(world.drop({ otherHosts: ["not a host"] }), /Not a host/);
  const report = await world.drop({ otherHosts: [`https://${TUNNEL}/`] });
  assert.deepEqual(report.others.map(({ host, id }) => [host, id]).sort(), [[TUNNEL, world.agents.tunnelUser], [TUNNEL, world.agents.tunnelLegacy]].sort());
  assert.deepEqual(report.definitions.map(definition => definition.id).sort(), [world.definitions.tunnelLegacy.id, world.definitions.tunnelBuilder.id].sort());
  const live = world.live();
  for (const name of ["mine", "tunnelUser", "tunnelLegacy"] as const) assert.ok(!live.has(world.agents[name]), name);
  for (const name of ["orphan", "productionLegacy", "user", "productionUser", "support"] as const) assert.ok(live.has(world.agents[name]), name);
  const defined = world.defined();
  for (const name of ["legacy", "builder", "productionLegacy", "productionBuilder", "support"] as const) assert.ok(defined.has(world.definitions[name].id), name);
  assert.deepEqual((await world.drop({ otherHosts: [TUNNEL], dryRun: true })).others, []);
  assert.deepEqual((await world.drop({ dryRun: true })).hosts, [], "a host cleared is listed no more");
});

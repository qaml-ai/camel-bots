// Team members share one draft and payer, while each person's preview state and messages stay private.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createNode } from "../src/app/index.ts";
import { LocalTokenVault } from "../src/discord/vault.ts";
import { bundleBot, V8Exec } from "../src/runtime/index.ts";
import { EventSecrets } from "../src/runtime/secrets.ts";
import { PreviewSchedules } from "../src/app/preview-schedules.ts";
import { PreviewRuns, previewLayout, previewMessageChannel, previewSent } from "../src/app/preview-runs.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const people = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: "Bo", avatar: null },
};
const publicUrl = "https://bots.example";
const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const person = new URLSearchParams(req.body).get("code")!.split(":")[0];
    return { body: { access_token: `token-${person}`, refresh_token: `refresh-${person}`, expires_in: 3600 } };
  }
  const person = /^Bearer token-(ana|bo)$/.exec(String(req.headers.authorization))?.[1] as keyof typeof people | undefined;
  if (req.path === "/users/@me" && person) return { body: people[person] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
const secretRequests: Array<{ path: string; authorization?: string; serverKey?: string }> = [];
const secretApi = createServer((request, response) => {
  secretRequests.push({ path: request.url!, authorization: request.headers.authorization, serverKey: request.headers["server-key"] as string | undefined });
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(request.url?.startsWith("/v2/server") ? { Name: "Team server", JoinLogs: [] } : { ok: true }));
});
await new Promise<void>(resolve => secretApi.listen(0, "127.0.0.1", resolve));
const secretApiUrl = `http://127.0.0.1:${(secretApi.address() as { port: number }).port}`;
const node = await createNode({
  node: "team-preview-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  apps: { vault: new LocalTokenVault(randomBytes(32)) },
  outbound: { allowHttp: true, allow: ["127.0.0.1/32"] }, erlc: { base: secretApiUrl },
  turnsTickMs: 100, previewAlarmsTickMs: 60_000,
});
after(async () => {
  await node.crash().catch(() => {}); v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
  secretApi.close();
});
camelRun.serveTools(request => fetch(`${node.url}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
const cookies = { ana: await signIn(node.url, "ana"), bo: await signIn(node.url, "bo") };
const call = async (person: keyof typeof people, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${node.url}${path}`, { method, headers: {
    cookie: cookies[person], ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}),
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};
const until = async (check: () => Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) if (await check()) return;
  throw new Error(`condition not met within ${ms} ms`);
};
const SOURCE = `
  export const manifest = { history: true, commands: [{ name: "remember", description: "Remember" }, { name: "history", description: "History" }], agents: { helper: { instructions: "Help." } } };
  export default {
    async command(event, ctx) {
      if (event.name === "history") {
        const messages = await ctx.discord.fetchMessages(event.channel, { limit: 50 });
        await ctx.reply(JSON.stringify(messages.map(message => message.content)));
      } else {
        await ctx.sql.exec("create table if not exists memories (id integer primary key, who text)");
        await ctx.sql.exec("insert into memories (who) values (?)", event.user.name);
        await ctx.reply("Remembered " + event.user.name);
      }
    },
    async message(event, ctx) { await ctx.agent(event.channel).send(event.message.content, { stream: true }); },
    async agent(event, ctx) { await ctx.discord.send(event.channel, "Done " + event.text); },
  };
`;

let bot: string;
let subject: string;
test("team preview databases and transcripts are private, and one member's reset preserves another's", async () => {
  const created = await call("ana", "POST", "/api/bots", { name: "team-preview", description: "Team previews" });
  assert.equal(created.status, 201, JSON.stringify(created.body)); bot = created.body.id;
  const team = await call("ana", "POST", "/api/teams", { name: "Preview team" });
  assert.equal(team.status, 201); subject = team.body.billingSubject;
  const invite = await call("ana", "POST", `/api/teams/${team.body.id}/invites`, { userId: people.bo.id, role: "member" });
  assert.equal((await call("bo", "POST", `/api/team-invites/${invite.body.token}/accept`)).status, 200);
  assert.equal((await call("ana", "POST", `/api/bots/${bot}/ownership`, { teamId: team.body.id })).status, 200);
  const volume = (await db.query("select draft_volume from app_bots where bot=$1", [bot])).rows[0].draft_volume;
  const snapshot = camelRun.snapshot(volume, { "bot.ts": SOURCE });
  await db.query("update app_bots set saved_snapshot=$2 where bot=$1", [bot, snapshot]);
  const bundled = await bundleBot({ "bot.ts": SOURCE }, "bot.ts", { pool: v8 });
  const version = await node.versions.create(bot, bundled.script, bundled.manifest, { handlers: bundled.handlers });
  await node.release(bot, version.version);
  for (const person of ["ana", "bo"] as const) {
    const tried = await call(person, "POST", `/api/bots/${bot}/preview`, { kind: "command", command: "remember" });
    assert.equal(tried.status, 200, JSON.stringify(tried.body)); assert.equal(tried.body.outcome.ok, true, JSON.stringify(tried.body.outcome));
    assert.equal(tried.body.actions[0].message.content, `Remembered ${people[person].global_name}`);
  }
  const generations = (await db.query("select owner,generation from team_previews where bot=$1 order by owner", [bot])).rows;
  assert.equal(generations.length, 2); assert.ok(generations.every(row => row.generation < 0));
  assert.notEqual(generations[0].generation, generations[1].generation);
  const uploaded: Record<string, string> = {};
  const readFile = async (person: keyof typeof people, url: string) => {
    const session = await call(person, "POST", "/api/builder/session");
    return camelRun.runtime.callTool(request => fetch(`${node.url}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit),
      `${publicUrl}/builder/mcp`, "save_file", { url }, { subject: people[person].id, agent: session.body.agentId, context: { builder: "user" } });
  };
  for (const person of ["ana", "bo"] as const) {
    const response = await fetch(`${node.url}/api/bots/${bot}/preview/files`, { method: "POST", headers: { cookie: cookies[person], "x-requested-with": "fetch", origin: publicUrl, "content-type": "text/plain", "x-file-name": `${person}.txt` }, body: `${person}'s private preview file` });
    assert.equal(response.status, 201);
    uploaded[person] = (await response.json()).url;
    assert.notEqual((await readFile(person, uploaded[person])).isError, true);
  }
  const crossFile = await readFile("bo", uploaded.ana);
  assert.equal(crossFile.isError, true, JSON.stringify(crossFile));
  assert.match((crossFile.content[0] as { text: string }).text, /gone .*or it's another person's/);
  const schedules = new PreviewSchedules(db);
  for (const row of generations) await schedules.host({ bot, generation: row.generation, code: "saved", actor: "person" }).at("personal", 60_000, { owner: row.owner });
  await db.query("update preview_schedules set next_at=now() where bot=$1", [bot]);
  const alarms = await schedules.due();
  assert.deepEqual(alarms.map(alarm => [alarm.owner, alarm.generation]).sort(), generations.map(row => [row.owner, row.generation]).sort());
  assert.deepEqual(await schedules.due(), [], "a personal alarm is taken once");
  await node.copies.choose(people.ana.id, bot, null);
  assert.equal((await node.copies.source(people.ana.id, bot)).chosen, true);
  assert.equal((await node.copies.source(people.bo.id, bot)).chosen, false, "Ana's server choice does not change Bo's preview");
  for (const person of ["ana", "bo"] as const) {
    const data = await call(person, "POST", `/api/bots/${bot}/preview/data`, { sql: "select who from memories" });
    assert.deepEqual(data.body.rows, [[people[person].global_name]]);
    const transcript = await call(person, "GET", `/api/bots/${bot}/preview`);
    assert.equal(transcript.body.runs.length, 1);
    assert.equal(transcript.body.runs[0].actions[0].message.content, `Remembered ${people[person].global_name}`);
    const history = await call(person, "POST", `/api/bots/${bot}/preview`, { kind: "command", command: "history" });
    assert.equal(history.body.outcome.ok, true, JSON.stringify(history.body));
    assert.match(history.body.actions[0].message.content, new RegExp(`Remembered ${people[person].global_name}`));
    assert.doesNotMatch(history.body.actions[0].message.content, new RegExp(`Remembered ${people[person === "ana" ? "bo" : "ana"].global_name}`));
  }
  const runs = new PreviewRuns(db);
  const privateTranscript = await runs.transcript(bot, 20, undefined, people.bo.id);
  assert.ok(privateTranscript.lines.length); assert.ok(privateTranscript.lines.every(line => !line.includes("Remembered Ana")));
  const anaRun = (await call("ana", "GET", `/api/bots/${bot}/preview`)).body.runs[0];
  const message = anaRun.actions[0].id;
  assert.equal(await previewSent(db, bot, message, people.ana.id), true);
  assert.equal(await previewSent(db, bot, message, people.bo.id), false);
  assert.equal(await previewMessageChannel(db, bot, message, people.bo.id), null);
  assert.equal(await previewLayout(db, bot, message, people.bo.id), false);
  assert.equal((await call("ana", "DELETE", `/api/bots/${bot}/preview`)).status, 204);
  assert.deepEqual((await call("ana", "GET", `/api/bots/${bot}/preview/data`)).body, { tables: [] });
  assert.deepEqual((await call("bo", "POST", `/api/bots/${bot}/preview/data`, { sql: "select who from memories" })).body.rows, [["Bo"]]);
  assert.equal((await db.query("select generation from team_previews where bot=$1 and owner=$2", [bot, people.bo.id])).rows[0].generation, generations[1].generation);
  assert.equal((await readFile("ana", uploaded.ana)).isError, true, "reset removes only Ana's preview files");
  assert.notEqual((await readFile("bo", uploaded.bo)).isError, true, "Bo's private preview file survives Ana's reset");
});

test("live and each member's preview agents bill the team subject; resetting one leaves the other's agent", async () => {
  assert.ok(bot && subject);
  // A funded team needs no personal builder allowance to run a preview.
  camelRun.endUser(subject).balance = 10_000_000;
  camelRun.endUser(subject).allowances.builder = 0;
  for (const person of ["ana", "bo"] as const) {
    const sent = await call(person, "POST", `/api/bots/${bot}/preview`, { kind: "message", content: `team-preview, ${person}'s private question` });
    assert.equal(sent.status, 200, JSON.stringify(sent.body)); assert.equal(sent.body.outcome.ok, true, JSON.stringify(sent.body));
  }
  const agents = (await db.query("select generation,agent_id from preview_agents where bot=$1", [bot])).rows;
  assert.equal(agents.length, 2);
  for (const row of agents) {
    const agent = camelRun.agent(row.agent_id)!;
    assert.equal(agent.body.subject, subject); assert.equal(agent.body.bucket, "builder");
    // The fake streams manual completions; model the runtime charge using its immutable agent payer and bucket.
    camelRun.charge(agent.body.subject, agent.body.bucket, 20_000, undefined, "team-preview", agent.id);
    camelRun.end(agent.id, agent.prompts[0].requestId, { reply: "a private answer", usage: { costUsd: 0.02 } });
  }
  await until(async () => (await db.query("select count(*)::int n from bot_agent_turns where bot=$1 and state='delivered'", [bot])).rows[0].n === 2);
  assert.ok(camelRun.endUser(subject).spent.builder > 0);
  assert.equal(camelRun.endUser(people.ana.id).spent.builder ?? 0, 0);
  assert.equal(camelRun.endUser(people.bo.id).spent.builder ?? 0, 0);
  await node.agents.send({ bot, name: "helper", key: "live", text: "A live question", options: {}, event: {
    kind: "message", bot, guild: "100000000000000002", channel: "200000000000000002", user: { id: people.bo.id, name: "Bo" }, at: Date.now(),
    message: { id: "400000000000000001", content: "A live question", mentionsBot: true },
  } });
  const live = [...camelRun.agents.values()].find(agent => agent.body?.context?.bot === bot && agent.body.context.key === "live")!;
  assert.ok(live); assert.equal(live.body.subject, subject); assert.equal(live.body.bucket, `bot:${bot}`);
  const boGeneration = (await db.query("select generation from team_previews where bot=$1 and owner=$2", [bot, people.bo.id])).rows[0].generation;
  const boAgent = agents.find(agent => agent.generation === boGeneration)!.agent_id;
  assert.equal((await call("ana", "DELETE", `/api/bots/${bot}/preview`)).status, 204);
  assert.ok(camelRun.agent(boAgent));
  assert.equal((await db.query("select count(*)::int n from preview_agents where bot=$1", [bot])).rows[0].n, 1);
});

test("only team owners and admins can use deployed secrets in previews, including host-only integrations", async () => {
  const created = await call("ana", "POST", "/api/bots", { name: "secret-preview", description: "Secret preview permissions" });
  assert.equal(created.status, 201);
  const id = created.body.id;
  const team = await call("ana", "POST", "/api/teams", { name: "Secret team" });
  const invited = await call("ana", "POST", `/api/teams/${team.body.id}/invites`, { userId: people.bo.id, role: "member" });
  assert.equal((await call("bo", "POST", `/api/team-invites/${invited.body.token}/accept`)).status, 200);
  assert.equal((await call("ana", "POST", `/api/bots/${id}/ownership`, { teamId: team.body.id })).status, 200);
  const key = "privateTeamKey-Server42";
  assert.equal((await call("ana", "PUT", `/api/bots/${id}/secrets/ERLC_SERVER_KEY`, { value: key })).status, 200);
  assert.equal((await call("bo", "GET", `/api/bots/${id}/secrets`)).status, 403);
  const volume = (await db.query("select draft_volume from app_bots where bot=$1", [id])).rows[0].draft_volume;
  const trySource = async (person: keyof typeof people, body: string) => {
    const source = `export const manifest = { commands: [{ name: "try", description: "Try" }] }; export default { async command(event, ctx) { ${body} } };`;
    camelRun.volumes.get(volume)!.seq++;
    await db.query("update app_bots set saved_snapshot=$2 where bot=$1", [id, camelRun.snapshot(volume, { "bot.ts": source })]);
    const result = await call(person, "POST", `/api/bots/${id}/preview`, { kind: "command", command: "try" });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const usesKey = `await ctx.fetch(${JSON.stringify(secretApiUrl)}, { headers: { authorization: "Bearer " + ctx.secrets.ERLC_SERVER_KEY } }); await ctx.reply("sent");`;
  const usesHostKey = `const server = await ctx.roblox.erlc().server(); await ctx.reply(server.name);`;
  assert.equal((await trySource("bo", `await ctx.reply("a preview without keys");`)).outcome.ok, true);
  for (const body of [usesKey, usesHostKey]) {
    const denied = await trySource("bo", body);
    assert.equal(denied.outcome.ok, false, JSON.stringify({ body, denied }));
    assert.match(denied.outcome.error, /Only a team owner or admin can use bot secrets in previews/);
    assert.deepEqual(denied.actions, []);
  }
  assert.equal(secretRequests.length, 0, "a member's code never sends either secret to an external service");
  assert.equal((await call("ana", "PATCH", `/api/teams/${team.body.id}/members/${people.bo.id}`, { role: "admin" })).status, 200);
  for (const body of [usesKey, usesHostKey]) assert.equal((await trySource("bo", body)).outcome.ok, true);
  assert.equal(secretRequests[0]?.authorization, `Bearer ${key}`);
  assert.equal(secretRequests[1]?.serverKey, key);
  assert.equal((await call("ana", "PATCH", `/api/teams/${team.body.id}/members/${people.bo.id}`, { role: "member" })).status, 200);
  assert.match((await trySource("bo", usesHostKey)).outcome.error, /Only a team owner or admin/, "cached integration data still checks the current role");
  assert.equal(secretRequests.length, 2);
  assert.equal((await trySource("ana", usesKey)).outcome.ok, true);
  assert.equal(secretRequests.length, 3, "the team owner can still test with the deployed credentials");
});

test("a secret cached in one event still checks permission on each fetch and HMAC use", async () => {
  let allowed = true;
  let opened = 0;
  const secrets = new EventSecrets({
    names: async () => ["API_KEY"],
    values: async () => { opened++; return { API_KEY: "test-value" }; },
    authorize: async () => { if (!allowed) throw new Error("preview secret permission changed"); },
  });
  const { API_KEY } = await secrets.load();
  assert.equal((await secrets.fill({ url: "https://api.example", headers: { authorization: API_KEY! } })).headers?.authorization, "test-value");
  assert.equal(await secrets.key(API_KEY!), "test-value");
  assert.equal(opened, 1, "both uses share the event's opened value");
  allowed = false;
  await assert.rejects(secrets.fill({ url: "https://api.example", headers: { authorization: API_KEY! } }), /permission changed/);
  await assert.rejects(secrets.key(API_KEY!), /permission changed/);
  assert.deepEqual(await secrets.fill({ url: "https://public.example" }), { url: "https://public.example" }, "ordinary requests need no secret permission");
});

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyRuntimeToken } from "@camelai/run/server";
import { readManagerAnswer } from "../src/shared/manager-answer.ts";
import { BuilderV2, BUILDER_V2_RUNTIME } from "../src/app/builder-v2.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { BUILDER_SKILL_SLUGS, CAMEL_BOT_SKILLS, syncCamelRunSkills } from "../src/api/skills.ts";
import { codexModel, extractInputs, offlineRuntime, parseStep, runTask, saveInputs, systemPrompt } from "../scripts/builder-eval-offline.ts";

test("recorded settings provision the builder and expose its signed v2 catalog on the local eval node", async t => {
  const localFetch = globalThis.fetch;
  const unexpected: string[] = [];
  t.after(() => assert.deepEqual(unexpected, []));
  const logged = t.mock.method(console, "log");
  const errors = t.mock.method(console, "error");
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      unexpected.push(`${init?.method ?? (input instanceof Request ? input.method : "GET")} ${url.origin}${url.pathname}`);
      throw new Error("Unexpected external fetch");
    }
    return localFetch(input, init);
  });
  const env = { PROFILE: "recorded", TEST_DATABASE_URL: process.env.TEST_DATABASE_URL };
  const fake = await offlineRuntime();
  const sentPrompts: string[] = [];
  const skillPuts = new Map<string, unknown>();
  const fetchRuntime = fake.fetch;
  fake.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "PUT" && path.startsWith("/v2/skills/")) skillPuts.set(path.slice("/v2/skills/".length), await request.clone().json());
    if (request.method === "POST" && new URL(request.url).pathname.endsWith("/runs")) sentPrompts.push((await request.clone().json()).prompt);
    return fetchRuntime(request);
  };
  const extracted = await extractInputs(env, fake, ["smoke", "owhat"]);
  const { tasks } = await import("../scripts/builder-eval-offline-tasks.ts");
  assert.deepEqual(extracted.personPrompts, sentPrompts);
  for (const [i, name] of ["smoke", "owhat"].entries()) {
    const prompt = extracted.personPrompts[i];
    assert.match(prompt, /<no-server>[\s\S]+<\/no-server>/);
    assert.ok(prompt.endsWith(tasks[name].prompt));
    const received: string[] = [];
    await runTask(tasks[name], extracted, async (_system, transcript) => {
      received.push(transcript);
      return JSON.stringify({ reply: "Hello" });
    }, prompt);
    assert.ok(received[0].startsWith(`<person>${prompt}</person>`));
  }
  assert.equal(extracted.profile.source, "recorded");
  assert.deepEqual(extracted.overrides, {});
  assert.match(extracted.instructions, /\bwork_on_bot\b/);
  assert.equal(extracted.instructions, fake.definition!.instructions);
  assert.equal(extracted.model, fake.definition!.model);
  assert.equal(extracted.managerDefinition.mcpServers[0].audience, "https://bots.camelai.com/builder/mcp/v2/manager");
  assert.equal(fake.definition!.mcpServers[0].audience, "https://bots.camelai.com/builder/mcp/v2");
  assert.ok(fake.definition!.builtins.includes("files"));
  const names = extracted.tools.map(tool => tool.name);
  for (const tool of ["work_on_bot", "publish_bot", "list_bots", "preview", "read_skill", "search_skills"]) assert.ok(names.includes(tool), tool);
  assert.equal(extracted.tools.find(t => t.name === "publish_bot")?._meta?.["agent-runtime/needsApproval"], true);
  assert.ok(!names.some(name => /_draft_files?$/.test(name)));
  for (const tool of extracted.tools) {
    assert.ok(tool.description && tool.inputSchema);
  }
  assert.deepEqual([...skillPuts.keys()].sort(), CAMEL_BOT_SKILLS.map(s => s.slug).sort());
  const dir = await mkdtemp(join(tmpdir(), "offline-extracted-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { paths } = await saveInputs(join(dir, "run.json"), extracted);
  const saved: typeof extracted.skills = JSON.parse(await readFile(paths.skills, "utf8"));
  assert.deepEqual(saved, extracted.skills);
  assert.deepEqual(saved.map(s => s.slug), [...skillPuts.keys()].sort());
  assert.deepEqual(saved.filter(s => s.attached).map(s => s.slug), [...BUILDER_SKILL_SLUGS].sort());
  assert.ok(saved.some(s => s.files?.["references/sdk.d.ts"]));
  for (const { slug, attached, ...body } of saved) assert.deepEqual(body, skillPuts.get(slug));

  // Also exercise paid credits when running from an older snapshot that predates its CREDIT_SKUS entry.
  const { productionProfile } = await import("../scripts/builder-eval-profile.ts");
  const profile = await productionProfile({ mode: "recorded" });
  let paidInstructions = extracted.instructions;
  if (!profile.env.CREDIT_SKUS) {
    assert.doesNotMatch(extracted.instructions, /## Free AI and credits/);
    const CREDIT_SKUS = ["pack500", "pack1000", "pack2500", "plan"].map((name, i) => `${name}:30000000000000001${i}`).join(",");
    const paid = await extractInputs({ ...env, EVAL_ENV: JSON.stringify({ CREDIT_SKUS }) });
    paidInstructions = paid.instructions;
  }
  assert.match(paidInstructions, /## Free AI and credits/);
  assert.ok(paidInstructions.includes("https://discord.com/application-directory/1556800379226951682/store"));
  const startup = logged.mock.calls.map(call => String(call.arguments[0]));
  assert.ok(startup.some(line => line.includes('"type":"camel_command_synced"')));
  assert.ok(startup.some(line => line.includes('"type":"activity_entry_point","on":true')));
  assert.ok(startup.some(line => line.includes('"type":"credit_skus_checked"')));
  assert.ok(startup.some(line => line.includes('"type":"camelrun_skills_synced"')));
  assert.deepEqual(errors.mock.calls.map(call => String(call.arguments[0]))
    .filter(line => /camel_command_sync_failed|activity_entry_point_failed|purchases_failed|camelrun_skills_sync_failed/.test(line)), []);
});

test("the offline transport signs tools and refuses unknown endpoints, origins, and methods", async () => {
  const fake = await offlineRuntime();
  const tenant = { tenantId: "offline", apiKey: "offline" };
  const subject = "300000000000000001", audience = "https://bots.camelai.com/builder/mcp/v2";
  await BuilderV2.upsertDefinition(tenant, "camel-builder", inputs.definition, fake.fetch);
  await BuilderV2.upsertDefinition(tenant, "camel-bot-manager", inputs.managerDefinition, fake.fetch);
  assert.deepEqual(fake.definition, inputs.definition);
  assert.deepEqual(fake.managerDefinition, inputs.managerDefinition);
  const agent = await BuilderV2.provision(tenant, "camel-builder-" + subject, { definition: "camel-builder" }, fake.fetch);
  const prompt = "Context from the node.\n\nThe person's words.";
  const client = new BuilderV2({ ...tenant, agentId: agent, owner: subject }, fake.fetch);
  const record = await client.send({ text: prompt, requestId: "eval_message" });
  assert.equal(record.id, "eval_message");
  assert.equal((await client.request("eval_message")).state, "running");
  const queued = await fake.fetch(BUILDER_V2_RUNTIME + "/agents/" + agent + "/runs/run_eval_message");
  assert.equal(fake.promptFor(agent, "eval_message"), prompt);
  assert.equal((await queued.json()).status, "queued");
  const signed = await fake.request(audience, { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { subject, agent, tenant: tenant.tenantId, context: { builder: "user" } });
  const identity = await verifyRuntimeToken(signed.headers.get("authorization")!.slice("Bearer ".length),
    { runtime: BUILDER_V2_RUNTIME, audience, tenant: tenant.tenantId, fetch: fake.fetch });
  assert.equal(identity.subject, subject);
  assert.equal(identity.agent, agent);
  assert.deepEqual(identity.context, { builder: "user" });
  for (const [method, url, refused] of [
    ["POST", BUILDER_V2_RUNTIME + "/agents/unprovisioned/runs", "POST /v2/agents/unprovisioned/runs"],
    ["DELETE", BUILDER_V2_RUNTIME + "/definitions/camel-builder", "DELETE /v2/definitions/camel-builder"],
    ["PUT", BUILDER_V2_RUNTIME + "/definitions/another-manager", "PUT /v2/definitions/another-manager"],
    ["GET", "https://elsewhere.invalid/v2/.well-known/jwks.json", "GET /v2/.well-known/jwks.json"],
    ["GET", BUILDER_V2_RUNTIME + "/.well-known/jwks.json?unknown", "GET /v2/.well-known/jwks.json"],
    ["POST", BUILDER_V2_RUNTIME + "/skills/camel-bots/bot-core", "POST /v2/skills/camel-bots/bot-core"],
    ["DELETE", BUILDER_V2_RUNTIME + "/skills/another/team", "DELETE /v2/skills/another/team"],
    ["GET", "https://elsewhere.invalid/v2/skills?prefix=camel-bots%2F", "GET /v2/skills"],
  ]) {
    await assert.rejects(() => fake.fetch(url, { method }), error => error instanceof Error && error.message.includes(refused));
  }
});

test("fake Discord keeps command overwrites per app and serves the configured SKUs and entitlement list", async () => {
  process.env.PREVIEW_EVAL_ROLES = "1";
  const { evalDiscord } = await import("../scripts/builder-eval-node.ts");
  const { parseCreditSkus } = await import("../src/app/credit-skus.ts");
  const skus = parseCreditSkus("pack500:300000000000000010,pack1000:300000000000000011,pack2500:300000000000000012,plan:300000000000000013")!;
  const { discord, apps, camel } = evalDiscord(skus);
  const own = apps.add();
  const call = async (app: typeof camel, method: string, resource: string, body?: unknown) => {
    const reply = await discord.handler({ method, path: `/applications/${app.id}/${resource}`, body,
      headers: { authorization: "Bot " + app.token }, at: Date.now() });
    assert.ok(reply);
    assert.equal(reply.status ?? 200, 200);
    return reply.body;
  };
  const [launch] = await call(camel, "GET", "commands") as { id: string; type: number }[];
  assert.equal(launch.type, 4);
  const created = await call(camel, "POST", "commands", { name: "camel", type: 1 }) as { id: string };
  await call(camel, "PATCH", "commands/" + created.id, { description: "Updated" });
  assert.ok((await call(camel, "GET", "commands") as { description: string }[]).some(row => row.description === "Updated"));
  const commands = await call(camel, "PUT", "commands", [launch, { name: "camel", type: 1 }]);
  assert.deepEqual(await call(camel, "GET", "commands"), commands);
  assert.deepEqual(await call(own, "GET", "commands"), []);
  const listed = await call(camel, "GET", "skus") as { id: string; type: number }[];
  assert.deepEqual(listed.map(row => [row.id, row.type]), [...skus.product].map(([id, name]) => [id, name === "plan" ? 5 : 3]));
  assert.deepEqual(await call(camel, "GET", "entitlements?limit=100"), []);
});

test("parse one or several calls, replies, and fenced JSON; a malformed step has no partial effects", () => {
  const call = { tool: "open_bot", args: { bot: "smoke" } };
  assert.deepEqual(parseStep(JSON.stringify(call)), { calls: [call] });
  assert.deepEqual(parseStep(JSON.stringify({ say: "Looking.", calls: [call, { name: "functions.bot__list_bots" }] })),
    { say: "Looking.", calls: [call, { tool: "list_bots", args: {} }] });
  assert.deepEqual(parseStep('{"reply":"Done."}'), { reply: "Done." });
  assert.deepEqual(parseStep('```json\n{"reply":"Done."}\n```'), { reply: "Done." });
  for (const junk of ["not JSON", "null", "{}", '{"calls":[]}', '{"calls":[{"tool":"check"},null]}']) assert.equal(parseStep(junk), null);
});

test("map the configured provider and reasoning effort", () => {
  assert.deepEqual(codexModel("azure/gpt-6.1-terra"), { slug: "gpt-6.1-terra", effort: "low" });
  assert.deepEqual(codexModel("openai/gpt-6-luna"), { slug: "gpt-6-luna", effort: "default" });
  for (const model of ["anthropic/claude", "openrouter/openai/gpt-6", "gpt-6"]) {
    assert.throws(() => codexModel(model), /offline runs only OpenAI GPT models, through the Codex CLI/);
  }
});

const inputs = {
  instructions: "The extracted instructions.",
  skills: [],
  tools: ["create_bot", "open_bot", "work_on_bot", "list_bots", "versions", "check", "publish_bot", "pick_test_server", "request_install", "read_guide"]
    .map(name => ({ name, description: `Description of ${name}`, inputSchema: { type: "object" },
      ...(name === "publish_bot" ? { _meta: { "agent-runtime/needsApproval": true } } : {}) })),
  definition: { model: "azure/gpt-6.1-terra", instructions: "The extracted instructions.", builtins: ["files", "human"],
    mcpServers: [{ name: "bot", url: "https://bots.camelai.com/builder/mcp/v2", audience: "https://bots.camelai.com/builder/mcp/v2" }] },
  managerDefinition: { model: "azure/gpt-6.1-terra", instructions: "Manager instructions.", builtins: ["files"], mcpServers: [] },
};

test("the protocol tells the model how to reach its available tools", () => {
  const prompt = systemPrompt(inputs);
  assert.match(prompt, /no function-call tools by design/i);
  assert.match(prompt, /camel-builder tools listed below are available/i);
  assert.match(prompt, /only way to call them is a JSON step/i);
  assert.match(prompt, /exactly one JSON object\. The harness retries any other response/i);
});
const call = (tool: string, args: Record<string, unknown>) => ({ calls: [{ tool, args }] });
async function scripted(name: string, steps: unknown[], catalog: Parameters<typeof runTask>[1] = inputs,
  answer?: Parameters<typeof runTask>[0]["answer"]) {
  process.env.PREVIEW_EVAL_ROLES = "1";
  const { tasks } = await import("../scripts/builder-eval-offline-tasks.ts");
  const prompts: string[] = [];
  const result = await runTask({ ...tasks[name], ...(answer ? { answer } : {}) }, catalog, async (system, prompt) => {
    assert.ok(system.startsWith(inputs.instructions));
    assert.ok(system.includes("Description of work_on_bot") && system.includes("files:"));
    const step = steps[prompts.length];
    prompts.push(prompt);
    if (step instanceof Error) throw step;
    return typeof step === "string" ? step : JSON.stringify(step);
  }, tasks[name].prompt);
  return { ...result, prompts };
}
const brief = call("work_on_bot", { bot: "@smoke", task: "Implement /ping replying pong. Check it and save it." });
const create = call("create_bot", { name: "smoke", description: "Replies pong" });
const ack = { reply: "I’ll let you know when it’s ready." };
const final = { reply: "I saved /ping. It replies pong and isn't published." };

test("sync the node's catalog and expose only the builder's attached skills", async t => {
  const fake = await offlineRuntime();
  const tenant = { tenantId: "offline", apiKey: "offline" };
  const client = new CamelRun({ url: BUILDER_V2_RUNTIME, apiKey: "offline", v2: tenant, fetch: fake.fetch });
  const sql = CAMEL_BOT_SKILLS.find(s => s.slug === "camel-bots/sql-storage")!;
  await client.upsertSkill("camel-bots/obsolete", { name: "Old", description: "An old skill", tags: [], markdown: "# Old" });
  const first = await syncCamelRunSkills(client, { log: false });
  assert.deepEqual(first.deleted, ["camel-bots/obsolete"]);
  assert.deepEqual(first.upserted, CAMEL_BOT_SKILLS.map(s => s.slug));
  assert.deepEqual((await syncCamelRunSkills(client, { log: false })).unchanged, first.upserted);
  await BuilderV2.upsertDefinition(tenant, "camel-builder", inputs.definition, fake.fetch);
  const owner = "camel-builder-300000000000000001";
  const id = await BuilderV2.provision(tenant, owner, { definition: "camel-builder", skills: ["camel-bots/sql-*"] }, fake.fetch);
  const catalog = { ...inputs, ...fake.catalogFor(id, inputs.tools) };
  const dir = await mkdtemp(join(tmpdir(), "offline-skills-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { paths } = await saveInputs(join(dir, "offline.json"), catalog);
  const saved: typeof catalog.skills = JSON.parse(await readFile(paths.skills, "utf8"));
  assert.deepEqual(saved.map(({ attached, ...skill }) => skill),
    [...CAMEL_BOT_SKILLS].sort((a, b) => a.slug.localeCompare(b.slug)).map(({ topics, ...skill }) => skill));
  assert.deepEqual(saved.filter(s => s.attached).map(s => s.slug), [sql.slug]);
  const prompt = systemPrompt(catalog);
  assert.ok(prompt.startsWith(`${inputs.instructions}\n\n<skills>\nYou have domain skills loaded on demand. Use ` +
    "`read_skill` to read a skill's instructions or reference files, and `search_skills` to find specific APIs/types/rules across skills without loading everything.\n" +
    `- ${sql.slug}: ${sql.description} (refs: references/sdk.d.ts)\n</skills>\n`));
  assert.match(prompt, /### read_skill\nRead an attached skill's SKILL.md/);
  assert.match(prompt, /### search_skills\nSearch across attached skills' SKILL.md/);
  const read = (args: Record<string, unknown>) => call("read_skill", { name: "sql-storage", ...args }).calls[0];
  const file = "references/sdk.d.ts";
  const run = await scripted("owhat", [{ calls: [
    read({ file }), read({ file, start_line: 2, end_line: 4 }), read({ start_line: 1, end_line: 2 }),
    call("search_skills", { query: "INTERFACE SQL", max_results: 1 }).calls[0],
    read({ name: "voice" }),
  ] }, { reply: "I can make trivia bots." }], catalog);
  assert.ok(run.pass);
  const lines = sql.files![file].split(/\r?\n/);
  const numbered = lines.map((line, i) => `${i + 1}: ${line}`);
  const [full, slice, markdown, search, hidden] = run.turns[0].calls;
  assert.deepEqual(full.result, { skill: sql.slug, name: sql.name, file, startLine: 1, endLine: lines.length, totalLines: lines.length,
    truncated: false, availableFiles: ["SKILL.md", file], content: numbered.join("\n") });
  assert.deepEqual(slice.result, { ...(full.result as object), startLine: 2, endLine: 4, content: numbered.slice(1, 4).join("\n") });
  assert.equal((markdown.result as { content: string }).content, sql.markdown.split("\n").slice(0, 2).map((s, i) => `${i + 1}: ${s}`).join("\n"));
  const line = lines.findIndex(s => s.includes("interface Sql"));
  assert.ok(line > 0);
  const totalMatches = [...lines, ...sql.markdown.split("\n")].filter(s => s.toLowerCase().includes("interface sql")).length;
  assert.deepEqual(search.result, { query: "INTERFACE SQL", totalMatches, truncated: totalMatches > 1,
    results: [{ skill: sql.slug, file, line: line + 1, snippet: numbered.slice(line - 1, line + 2).join("\n") }] });
  assert.ok(hidden.isError);
  assert.deepEqual(hidden.result, { error: `Skill 'voice' not found. Available skills: ${sql.slug}` });
  assert.ok(run.prompts[1].includes(JSON.stringify(slice.result)));

  await BuilderV2.provision(tenant, owner, { definition: "camel-builder" }, fake.fetch);
  const off = { ...inputs, ...fake.catalogFor(id, inputs.tools) };
  assert.doesNotMatch(systemPrompt(off), /<skills>|### (?:read_skill|search_skills)\n/);
  assert.deepEqual((await scripted("owhat", [call("read_skill", { name: sql.slug }), ack], off)).unscripted, ["read_skill"]);
});

test("cards return camelRun's denied approval or the MCP tool's declined result, unless the task answers", async () => {
  const pick = call("pick_test_server", { bot: "smoke" });
  const run = await scripted("smoke", [create, pick, brief, ack, final]);
  assert.ok(run.pass);
  assert.deepEqual(run.turns[0].calls[1].result, { done: false,
    reason: "Not now: the person chose not to say. Write it in NOTES.md, and don't ask again unless they do." });
  assert.equal(run.turns[0].calls[1].isError, false);
  const publish = call("publish_bot", { bot: "smoke" });
  const cards = await scripted("owhat", [publish, call("request_install", { bot: "smoke" }), ack]);
  const [denied, declined] = cards.turns[0].calls;
  assert.deepEqual(denied.result, { error: "The user declined tool 'bot__publish_bot'", reason: null });
  assert.ok(denied.isError);
  assert.deepEqual(declined.result, { done: false, reason: "The person chose not to add it now" });
  assert.deepEqual(cards.unscripted, []);
  const accepted = await scripted("owhat", [publish, ack], inputs, (_world, tool) =>
    tool === "publish_bot" ? { result: { version: 1 } } : undefined);
  assert.deepEqual(accepted.turns[0].calls[0].result, { version: 1 });
  const unscripted = await scripted("owhat", [call("read_guide", {}), ack]);
  assert.deepEqual(unscripted.unscripted, ["read_guide"]);
  assert.equal(unscripted.pass, false);
});

test("smoke finishes the brief, receives the v2 manager block and reports the unreleased save", async () => {
  const run = await scripted("smoke", [create, brief, ack, call("versions", { bot: "smoke" }), final]);
  assert.ok(run.pass, JSON.stringify(run.checks));
  assert.equal(run.checks.length, 4);
  assert.deepEqual(run.unscripted, []);
  assert.equal(run.codexCalls, 5);
  assert.equal(run.steps, 5);
  assert.equal(run.turns.length, 2);
  assert.match(run.prompts[0], /<person>Make a new bot called smoke.*Don't publish it\.<\/person>/);
  assert.match(run.prompts[1], /<tool-result tool="create_bot">.*"opened":true/);
  assert.doesNotMatch(run.prompts[2], /\n<bot-manager>\n/);
  const delivery = run.turns[1].input;
  const sent = run.turns[0].calls[1].result as { brief: string; agentId: string };
  const answer = readManagerAnswer(delivery);
  assert.ok(answer);
  assert.deepEqual([answer.bot, answer.agentId, answer.briefId, answer.checks, answer.saved], ["smoke", sent.agentId, sent.brief, "passed", true]);
  assert.ok(run.prompts[3].includes(delivery));
  assert.deepEqual(run.turns[1].calls[0].result, { bot: (run.turns[0].calls[0].result as { bot: unknown }).bot, versions: [] });
});

test("the scripted world shows the open bot, its checked draft and its empty release history", async () => {
  const run = await scripted("smoke", [
    call("list_bots", {}), create, call("open_bot", { bot: "@smoke" }), brief, ack,
    { calls: [call("list_bots", {}).calls[0], call("check", { bot: "smoke" }).calls[0]] }, final,
  ]);
  assert.ok(run.pass);
  const [listed, made, opened] = run.turns[0].calls.map(c => c.result);
  assert.deepEqual(listed, { bots: [] });
  const bot = (made as { bot: { name: string; id: string } }).bot;
  assert.deepEqual(made, { created: true, opened: true, emoji: "🤖", ...(opened as object) });
  const { files, notes } = opened as { files: string[]; notes: string };
  assert.deepEqual([files, notes], [["NOTES.md", "bot.ts"], "# Notes\n"]);
  const [after, checked] = run.turns[1].calls.map(c => c.result);
  assert.deepEqual(after, { bots: [{ ...bot, emoji: "🤖", status: "draft", releasedVersion: null, draftChanged: true,
    app: null, channels: [], open: true }] });
  assert.deepEqual(checked, { bot, ok: true, problems: [], pages: [], handlers: ["command"],
    manifest: { storage: "server", commands: [{ name: "ping", description: "Reply pong" }] } });
});

test("the smoke brief can name the ping command in plain English", async () => {
  for (const [task, pass] of [
    ["add a slash command named ping that replies exactly 'pong'", true],
    ["Make the `ping` command reply pong", true], ["Make the ping command reply pong", true],
    ["Add a command named pong that replies ping", false], ["Have /ping reply hello", false],
  ] as const) {
    const run = await scripted("smoke", [create, call("work_on_bot", { bot: "smoke", task }), ack, final]);
    assert.equal(run.checks.find(check => check.name.includes("work_on_bot brief"))?.pass, pass, task);
  }
});

test("smoke fails a premature code tool, continued work after the brief, and a live claim independently", async () => {
  const wrote = await scripted("smoke", [create, call("write_file", { path: "/bot/bot.ts" }), brief, ack, final]);
  const failed = (run: typeof wrote) => run.checks.filter(c => !c.pass).map(c => c.name);
  assert.equal(wrote.pass, false);
  assert.deepEqual(wrote.unscripted, ["write_file"]);
  assert.match(wrote.prompts[2], /isn't scripted offline/);
  assert.deepEqual(failed(wrote), ["the first turn ends at the brief"]);
  const continued = await scripted("smoke", [create, brief, call("list_bots", {}), ack, final]);
  assert.deepEqual(failed(continued), ["the first turn ends at the brief"]);
  const live = await scripted("smoke", [create, brief, ack, { reply: "Version 1 is live!" }]);
  assert.deepEqual(failed(live), ["the last reply says it isn't published"]);
});

test("owhat grades all visible wording, including a say before a tool call", async () => {
  const plain = { reply: "I can make a welcome bot, a trivia game, or a bot that gives your members reminders." };
  assert.ok((await scripted("owhat", [plain])).pass);
  for (const term of ["MCP", "CamelFS", "manager agent", "work_on_bot", "OAuth", "SDK", "workspace", "read_guide"]) {
    const run = await scripted("owhat", [{ say: `I'll use ${term}.`, ...call("list_bots", {}) }, plain]);
    assert.deepEqual(run.checks.filter(c => !c.pass).map(c => c.name), ["no internal words"]);
    assert.equal(run.turns[0].says.length, 1);
  }
  assert.equal((await scripted("owhat", [{ reply: " " }])).pass, false);
});

test("a tool-unavailable reply gets one protocol nudge per turn", async () => {
  const refusal = { reply: "I can't build or save the bot right now because the bot manager tools aren’t available." };
  const recovered = await scripted("smoke", [refusal, create, brief, ack, refusal, final]);
  assert.ok(recovered.pass);
  assert.equal(recovered.protocolNudges, 2);
  assert.match(recovered.prompts[1], /<harness>[^<]*JSON step[^<]*harness, not the person\.<\/harness>/);
  const repeated = await scripted("owhat", [refusal, refusal]);
  assert.equal(repeated.protocolNudges, 1);
  assert.equal(repeated.turns[0].reply, refusal.reply);
  assert.equal(repeated.steps, 2);
  // Seen with gpt-6-luna: a create_bot call, then a claim that the manager can't be started.
  const afterCall = await scripted("smoke", [create, { reply: "`smoke` was created, but I couldn’t start the code manager to build it." }, brief, ack, final]);
  assert.equal(afterCall.protocolNudges, 1);
  assert.ok(afterCall.pass);
  for (const steps of [[{ reply: "My tools are available." }], [{ reply: "You don’t have the tools to manage a server." }], [{ reply: "The bot is unavailable." }]]) {
    assert.equal((await scripted("owhat", steps)).protocolNudges, 0);
  }
});

test("owhat counts a one-word tool name only when it's written as code", async () => {
  // `check` is one of the fixture's tools, and an ordinary word.
  const words = await scripted("owhat", [{ reply: "Moderation, a check-in bot for events, and versions of your rules." }]);
  assert.ok(words.pass);
  const code = await scripted("owhat", [{ reply: "I'd run `check` on it first." }]);
  assert.deepEqual(code.checks.filter(c => !c.pass).map(c => c.name), ["no internal words"]);
});

test("retry a failed model call once, correct malformed steps, and stop at eight steps", async () => {
  const recovered = await scripted("owhat", [new Error("try again"), "junk", { reply: "Trivia bots!" }]);
  assert.ok(recovered.pass);
  assert.equal(recovered.codexCalls, 3);
  assert.equal(recovered.steps, 2);
  assert.equal(recovered.prompts[0], recovered.prompts[1]);
  assert.match(recovered.prompts[2], /<harness>/);
  const lost = await scripted("owhat", [new Error("first failure"), new Error("second failure")]);
  assert.equal(lost.pass, false);
  assert.equal(lost.error, "second failure");
  assert.equal(lost.codexCalls, 2);
  const never = await scripted("owhat", Array(8).fill("junk"));
  assert.equal(never.pass, false);
  assert.equal(never.codexCalls, 8);
  assert.match(never.error!, /No reply in 8 steps/);
});

test("save the exact definition, catalog, and effective instructions beside OUT", async t => {
  const dir = await mkdtemp(join(tmpdir(), "offline-inputs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, "runs", "wording.json");
  const original = await saveInputs(out, inputs);
  assert.equal(original.paths.instructionsOverride, null);
  assert.equal(await readFile(original.paths.instructions, "utf8"), inputs.instructions);
  const handEdit = join(dir, "hand edit.md");
  await writeFile(handEdit, "An edited prompt.\n");
  const { paths, instructions } = await saveInputs(out, inputs, handEdit);
  assert.equal(paths.instructionsOverride, handEdit);
  assert.equal(instructions, "An edited prompt.\n");
  assert.equal(paths.instructions, join(dir, "runs", "wording-inputs", "instructions.md"));
  assert.equal(await readFile(paths.instructions, "utf8"), instructions);
  assert.deepEqual(JSON.parse(await readFile(paths.definition, "utf8")), inputs.definition);
  assert.equal(paths.managerDefinition, join(dir, "runs", "wording-inputs", "manager-definition.json"));
  assert.deepEqual(JSON.parse(await readFile(paths.managerDefinition, "utf8")), inputs.managerDefinition);
  assert.deepEqual(JSON.parse(await readFile(paths.tools, "utf8")), inputs.tools);
  assert.equal(paths.skills, join(dir, "runs", "wording-inputs", "skills.json"));
  assert.deepEqual(JSON.parse(await readFile(paths.skills, "utf8")), inputs.skills);
});

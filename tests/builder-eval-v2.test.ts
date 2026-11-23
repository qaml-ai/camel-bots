import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changeModel, cleanupRun, followTurn, guardTenant, historySince, loadEvalTenant, runFollowups, settle, settleWhenThere, sweepTenant, turnHistory, type BriefState } from "../scripts/builder-eval-v2.ts";
import { factsOf } from "../scripts/builder-eval-grade.ts";

const tenant = { tenantId: "fake-tenant", apiKey: "fake-key" };
const identity = { path: "/me", response: { tenantId: tenant.tenantId, name: "camel-bots-eval" } };
const owner = "300000000000000001", agentId = "agt_builder", key = "eval-chat";
const options = () => ({ tenant, owner, agentId, key, deadline: Date.now() + 15_000 });
const brief = { id: "mb_1", bot: "smoke", agent: "manager", request: "mb_1", notice: "mb_1_answer" };
const turnOptions = () => ({
  ...options(), builderAgent: agentId, clientId: key,
  briefsFor: async (ids: string[]) => ids.includes("first") ? [brief] : [],
  briefState: async (id: string): Promise<BriefState> => ({ state: "delivered", status: "done", reason: null,
    v2_run_id: "run_" + id, created_at: new Date(1_000), ended_at: new Date(5_000) }),
  openManagers: async (): Promise<string[]> => assert.fail("Unexpected timeout"),
  stopOpenBriefs: async (): Promise<string[]> => assert.fail("Unexpected timeout"),
});
// `repeat`: a run still pending, which a follower may poll any number of times (at least once) before what comes next.
type Step = { path: string; response?: unknown; method?: string; body?: unknown; status?: number; repeat?: boolean };
function script(...steps: Step[]) {
  const served = new Set<Step>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.slice(3) + url.search;
    assert.equal(url.origin, "https://run.camelai.com");
    assert.ok(url.pathname.startsWith("/v2/"));
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + tenant.apiKey);
    if (steps[0]?.repeat && served.has(steps[0]) && (path !== steps[0].path || (init?.method ?? "GET") !== (steps[0].method ?? "GET"))) steps.shift();
    const step = steps[0];
    assert.ok(step, `Unexpected ${init?.method} ${path}`);
    assert.equal(path, step.path);
    assert.equal(init?.method, step.method ?? "GET");
    if (step.body !== undefined) assert.deepEqual(JSON.parse(String(init?.body)), step.body);
    if (step.repeat) served.add(step); else steps.shift();
    return Response.json(step.response ?? {}, { status: step.status ?? 200 });
  };
  return { fetch, done: () => assert.deepEqual(steps.filter(step => !(step.repeat && served.has(step))), []) };
}

const lookup = (agent: string, key: string) => `/agents/${agent}/runs/${key}?by=idempotency-key`;
function run(id: string, idempotencyKey: string, costUsd = 0, extra: Record<string, unknown> = {}) {
  return { id, idempotencyKey, startedAt: 10, status: "completed", text: id, output: null, inputs: [],
    batchedInto: null, error: null, usage: { inputTokens: 10, outputTokens: 5, costUsd, vmMs: 4 }, ...extra };
}

test("loadEvalTenant reads JSON or a private file, with the session command for a missing key", async t => {
  const dir = await mkdtemp(join(tmpdir(), "fake-eval-tenant-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "tenant");
  await assert.rejects(loadEvalTenant({ EVAL_V2_TENANT_FILE: file }), /scripts\/eval-session.sh start/);
  await writeFile(file, JSON.stringify(tenant), { mode: 0o600 });
  assert.deepEqual(await loadEvalTenant({ EVAL_V2_TENANT_FILE: file }), tenant);
  assert.deepEqual(await loadEvalTenant({ EVAL_V2_TENANT: JSON.stringify(tenant) }), tenant);
  await assert.rejects(loadEvalTenant({ EVAL_V2_TENANT: "secret-looking-invalid-json" }), error =>
    error instanceof Error && !error.message.includes("secret-looking"));
  for (const field of ["tenantId", "apiKey"]) {
    for (const value of [" leading", "inter nal", "trailing\n", "tab\t", "carriage\rreturn", "del\x7f", "non-ascii-é"]) {
      await assert.rejects(loadEvalTenant({ EVAL_V2_TENANT: JSON.stringify({ ...tenant, [field]: value }) }),
        { message: "Invalid BUILDER_V2_TENANT configuration" });
    }
  }
});

test("guardTenant requires the configured name and id, and always refuses production", async () => {
  for (const [name, tenantId, expectedName, allowed] of [
    ["camel-bots-eval", tenant.tenantId, "camel-bots-eval", true],
    ["other", tenant.tenantId, "camel-bots-eval", false],
    ["camel-bots", tenant.tenantId, "camel-bots", false],
    ["camel-bots-eval", "other-id", "camel-bots-eval", false],
  ] as const) {
    const fake = script({ path: "/me", response: { name, tenantId } });
    const guard = guardTenant(tenant, { expectedName, fetch: fake.fetch });
    if (allowed) await guard;
    else await assert.rejects(guard, /Refusing tenant/);
    fake.done();
  }
});

test("settle follows queued and running states and answers only this run's pending inputs as its owner", async () => {
  const path = lookup(agentId, key);
  const inputs = [
    { kind: "approval", prompt: { tool: "camel_bots__publish", message: "Publish?" } },
    { kind: "approval", prompt: { tool: "bot__delete", message: "Delete?" } },
    { kind: "question", prompt: { question: "Which?" } },
    { kind: "question", prompt: { elicitation: { mode: "url", url: "https://eval.test/done" }, message: "Finish setup" } },
    { kind: "question", prompt: { elicitation: { mode: "url", url: "https://eval.test/open" }, message: "Open setup" } },
  ].map((input, i) => ({ ...input, id: String(i), toolCallId: `tool${i}`, status: "pending", expiresAt: Date.now() + 60_000 }));
  const waiting = run("r1", key, 0, { status: "input_required", inputs });
  const finished = run("r1", key, 0.42);
  const fake = script(
    ...["queued", "running"].map(status => ({ path, response: { ...waiting, status } })),
    { path, response: waiting },
    { path: `/agents/${agentId}/inputs`, response: { runs: [run("another", "other", 0, { inputs: [inputs[0]] }), waiting] } },
    ...inputs.map((input, i) => ({ method: "POST", path: `/agents/${agentId}/inputs/${input.id}`,
      body: { approved: [0, 3].includes(i), actor: owner, wait: false },
      ...(i === 3 ? { status: 409, response: { error: { code: "input_already_resolved" } } }
        : { response: { ...waiting, inputs: [{ ...input, status: "answered" }] } }) })),
    { path, response: finished },
  );
  const result = await settle({ ...options(), fetch: fake.fetch, answers: { tools: ["publish"], url: input => input.detail.url?.endsWith("/done") === true } });
  assert.equal(result.runId, "r1");
  assert.deepEqual(result.run?.usage, finished.usage);
  assert.equal(result.record?.id, key);
  assert.equal(result.inputs, 5);
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.log.map(row => [row.kind, row.tool, row.url, row.message, row.action]), [
    ["approval", "publish", null, "Publish?", "accept"], ["approval", "delete", null, "Delete?", "decline"],
    ["question", "", null, "Which?", "cancel"], ["url", "", "https://eval.test/done", "Finish setup", "accept"],
    ["url", "", "https://eval.test/open", "Open setup", "decline"],
  ]);
  fake.done();
});

test("settle follows batchedInto by run id, including a completed follower", async () => {
  const fake = script(
    { path: lookup(agentId, key), response: run("follower", key, 0, { batchedInto: "primary" }) },
    { path: `/agents/${agentId}/runs/primary`, response: run("primary", "original", 2) },
  );
  const result = await settle({ ...options(), fetch: fake.fetch });
  assert.equal(result.runId, "primary");
  assert.equal(result.record?.id, key);
  assert.equal(result.run?.usage.costUsd, 2);
  fake.done();
});

test("all three spend-limit errors are reported as budget stops", async () => {
  for (const code of ["spend_limit_exceeded", "run_spend_limit_exceeded", "insufficient_credits"]) {
    const fake = script({ path: lookup(agentId, key), response: run("failed", key, 1, { status: "failed", error: { code, message: "Budget reached" } }) });
    const result = await settle({ ...options(), fetch: fake.fetch });
    assert.equal(result.stopped, "spend_limit");
    assert.equal(result.timedOut, false);
    fake.done();
  }
});

test("the deadline aborts the active agent and returns the last observed run", async () => {
  const fake = script({ path: lookup(agentId, key), response: run("r1", key, 1, { status: "running" }), repeat: true },
    { method: "POST", path: `/agents/${agentId}/abort`, body: {} });
  const result = await settle({ ...options(), deadline: Date.now() + 30, fetch: fake.fetch });
  assert.equal(result.timedOut, true);
  assert.equal(result.runId, "r1");
  fake.done();
});

test("settleWhenThere retries run_not_found and surfaces other errors", async () => {
  const path = lookup(agentId, key);
  const fake = script({ path, status: 404, response: { error: { code: "run_not_found" } } }, { path, response: run("late", key) });
  assert.equal((await settleWhenThere({ ...options(), fetch: fake.fetch })).runId, "late");
  fake.done();
  const missingAgent = script({ path, status: 404, response: { error: { code: "agent_not_found" } } });
  await assert.rejects(settleWhenThere({ ...options(), fetch: missingAgent.fetch }), /agent_not_found/);
  missingAgent.done();
});

test("a polling GET retries one transport error or 5xx, and writes are sent once", async () => {
  for (const fail of [() => { throw new TypeError("fetch failed"); }, () => new Response("", { status: 503 })]) {
    let calls = 0;
    const result = await settle({ ...options(), fetch: async () => ++calls === 1 ? fail() : Response.json(run("r1", key)) });
    assert.equal(result.runId, "r1");
    assert.equal(calls, 2);
  }
  let reads = 0;
  await assert.rejects(settle({ ...options(), fetch: async () => { reads++; return new Response("", { status: 502 }); } }), /HTTP 502/);
  assert.equal(reads, 2);
  let writes = 0;
  await assert.rejects(changeModel({ tenant, fetch: async () => { writes++; throw new TypeError("fetch failed"); } }, agentId, "a", "b"), /fetch failed/);
  assert.equal(writes, 1);
});

test("each polling attempt keeps its own timeout within the turn deadline", async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => timeout(ms === 30_000 ? 5 : ms));
  let calls = 0;
  const result = await settle({ ...options(), fetch: async (_url, init) => {
    if (++calls === 1) {
      const { setTimeout: pause } = await import("node:timers/promises");
      await pause(100, undefined, { signal: init?.signal ?? undefined });
      assert.fail("The per-request deadline did not abort the GET");
    }
    return Response.json(run("recovered", key));
  } });
  assert.equal(calls, 2);
  assert.equal(result.runId, "recovered");
});

test("a brief refused before POST /runs reports the credit stop and still follows the notice", async () => {
  const reason = "camel-builder's free AI for today is used up. It comes back at midnight UTC.";
  const fake = script(
    { path: lookup(agentId, key), response: run("first", key) },
    { path: lookup(agentId, brief.notice), response: run("answer", brief.notice) },
  );
  const result = await followTurn({ ...turnOptions(), deadline: Date.now() + 500, fetch: fake.fetch,
    briefState: async () => ({ state: "ended", status: "failed", v2_run_id: null, reason, created_at: new Date(1_000), ended_at: new Date(1_500) }),
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.stopped, "spend_limit");
  assert.deepEqual(result.replies, ["first", "answer"]);
  const [b] = result.briefs;
  assert.deepEqual([b.briefState, b.status, b.runId, b.reason, b.seconds, b.stopped], ["ended", "failed", null, reason, 0.5, "spend_limit"]);
  fake.done();
});

test("a missing manager run can end during polling and its notice is followed", async () => {
  const reason = "They no longer work on this bot.";
  const fake = script(
    { path: lookup(agentId, key), response: run("first", key) },
    { path: lookup(brief.agent, brief.request), status: 404, response: { error: { code: "run_not_found" } } },
    { path: lookup(agentId, brief.notice), response: run("answer", brief.notice) },
  );
  let reads = 0;
  const result = await followTurn({ ...turnOptions(), deadline: Date.now() + 4_000, fetch: fake.fetch,
    briefState: async () => ++reads === 1
      ? { state: "pending", status: "queued", v2_run_id: null, reason: null, created_at: new Date(10), ended_at: null }
      : { state: "delivered", status: "stopped", v2_run_id: null, reason, created_at: new Date(10), ended_at: new Date(100) },
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.stopped, undefined);
  assert.equal(result.briefs[0].reason, reason);
  assert.deepEqual(result.replies, ["first", "answer"]);
  fake.done();
});

test("an undelivered brief with no run skips both lookups", async () => {
  const fake = script({ path: lookup(agentId, key), response: run("first", key) });
  const result = await followTurn({ ...turnOptions(), deadline: Date.now() + 500, fetch: fake.fetch,
    briefState: async () => ({ state: "undelivered", status: "failed", v2_run_id: null, reason: "camelRun never took this brief.",
      created_at: new Date(10), ended_at: new Date(100) }),
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.briefs[0].briefState, "undelivered");
  assert.deepEqual(result.replies, ["first"]);
  fake.done();
});

test("delivery can fail while waiting for a missing notice after a real manager run", async () => {
  const fake = script(
    { path: lookup(agentId, key), response: run("first", key) },
    { path: lookup(brief.agent, brief.request), response: run("manager1", brief.request) },
    { path: lookup(agentId, brief.notice), status: 404, response: { error: { code: "run_not_found" } } },
  );
  let reads = 0;
  const result = await followTurn({ ...turnOptions(), deadline: Date.now() + 4_000, fetch: fake.fetch,
    briefState: async () => ({ state: ++reads <= 2 ? "ended" : "undelivered", status: "done", v2_run_id: "manager1",
      reason: null, created_at: new Date(10), ended_at: new Date(100) }),
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.briefs[0].briefState, "undelivered");
  assert.deepEqual(result.replies, ["first"]);
  fake.done();
});

test("an input_required manager's approval is answered as the person before following the notice", async () => {
  const input = { id: "card", kind: "approval", prompt: { tool: "bot__save", message: "Save?" }, toolCallId: "t", status: "pending", expiresAt: Date.now() + 60_000 };
  const waiting = run("manager1", brief.request, 0, { status: "input_required", inputs: [input] });
  const path = lookup(brief.agent, brief.request);
  const fake = script(
    { path: lookup(agentId, key), response: run("first", key) }, { path, response: waiting },
    { path: "/agents/manager/inputs", response: { runs: [waiting] } },
    { path: "/agents/manager/inputs/card", method: "POST", body: { approved: true, actor: owner, wait: false },
      response: { ...waiting, inputs: [{ ...input, status: "answered" }] } },
    { path, response: run("manager1", brief.request) }, { path: lookup(agentId, brief.notice), response: run("answer", brief.notice) },
  );
  const result = await followTurn({ ...turnOptions(), fetch: fake.fetch, answers: { tools: ["save"] } });
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.replies, ["first", "answer"]);
  assert.deepEqual(result.inputLog.map(i => [i.tool, i.action]), [["save", "accept"]]);
  fake.done();
});

test("a timeout aborts the builder and all open managers and skips follow-ups", async () => {
  for (const at of ["builder", "manager", "notice"]) {
    let stops = 0;
    const abort = (id: string) => ({ method: "POST", path: `/agents/${id}/abort`, body: {} });
    const pending = { status: "running" };
    const fake = script(
      { path: lookup(agentId, key), response: run("first", key, 0, at === "builder" ? pending : {}), repeat: at === "builder" },
      ...(at === "builder" ? [] : [{ path: lookup(brief.agent, brief.request), response: run("manager1", brief.request, 0, at === "manager" ? pending : {}), repeat: at === "manager" }]),
      ...(at === "notice" ? [{ path: lookup(agentId, brief.notice), status: 404, response: { error: { code: "run_not_found" } }, repeat: true }] : []),
      abort(agentId), ...(at === "notice" ? [] : [abort(brief.agent)]), abort("unvisited"),
    );
    const result = await followTurn({ ...turnOptions(), deadline: Date.now() + 80, fetch: fake.fetch,
      briefState: async () => ({ state: at === "notice" ? "ended" : "sent", status: at === "notice" ? "done" : "running",
        reason: null, v2_run_id: "manager1", created_at: new Date(1_000), ended_at: at === "notice" ? new Date(5_000) : null }),
      openManagers: async () => at === "notice" ? ["unvisited"] : [brief.agent, brief.agent, "unvisited"],
      stopOpenBriefs: async () => { stops++; return []; },
    });
    assert.equal(stops, 1, "the turn's open briefs are stopped once");
    assert.equal(result.timedOut, true);
    assert.deepEqual(result.replies, ["first"]);
    assert.equal(result.abortErrors, undefined);
    if (at === "manager") assert.equal(result.briefs[0].status, "running");
    const skipped = await runFollowups(result.timedOut, ["List my bots."], async () => assert.fail("sent a follow-up"), async () => assert.fail("changed model"));
    assert.equal(skipped, "Previous turn timed out.");
    fake.done();
  }
});

test("followTurn follows the answer's own brief and accounts for builder and manager runs separately", async () => {
  const steps = [
    [agentId, key, "builder1", 1], ["manager", "mb_1", "manager1", 2], [agentId, "mb_1_answer", "builder2", 3],
    ["manager", "mb_2", "manager2", 4], [agentId, "mb_2_answer", "builder3", 5],
  ] as const;
  const fake = script(...steps.map(([agent, k, id, cost]) => ({ path: lookup(agent, k), response: run(id, k, cost) })));
  const queried: string[][] = [];
  const result = await followTurn({ ...turnOptions(), fetch: fake.fetch, briefsFor: async ids => {
    queried.push(ids);
    const id = ids[0] === "builder1" ? "mb_1" : ids[0] === "builder2" ? "mb_2" : null;
    return id ? [{ id, bot: "smoke", agent: "manager", request: id, notice: id + "_answer" }] : [];
  } });
  assert.deepEqual(queried, [["builder1"], ["builder2"], ["builder3"]]);
  assert.deepEqual(result.replies, ["builder1", "builder2", "builder3"]);
  assert.deepEqual(result.briefs.map(b => [b.brief, b.manager, b.status, b.costUsd]), [["mb_1", "manager", "completed", 2], ["mb_2", "manager", "completed", 4]]);
  assert.equal(result.costUsd, 9);
  assert.equal(result.managersCostUsd, 6);
  assert.deepEqual(result.usage, { costUsd: 15, inputTokens: 50, outputTokens: 25, vmMs: 20 });
  assert.equal(result.totalCostUsd, 15);
  fake.done();

  const user = (seq: number, runId: string) => ({ seq, role: "user", createdAt: 20, runId, content: { text: "brief" } });
  const assistant = (seq: number, name: string, args: unknown) => ({ seq, role: "assistant", createdAt: 20, content: { toolCalls: [{ id: "t" + seq, name, args }] } });
  const histories = script(
    { path: `/agents/${agentId}/history?before=latest&limit=200`, response: {
      nextBefore: null, messages: [assistant(1, "bot__create_bot", { templates: ["dice"] })],
    } },
    { path: "/agents/manager/history?before=latest&limit=200", response: { nextBefore: null, messages: [
      user(1, "manager1"), assistant(2, "bot__preview", { kind: "command", as: "alex", command: "reset" }),
      assistant(3, "bot__read_guide", { topic: "activity" }), assistant(4, "bot__use_template", { templates: ["welcome"] }),
      user(5, "manager2"), assistant(6, "bot__preview", { kind: "schedule" }),
      { seq: 7, role: "tool", createdAt: 20, content: { toolName: "bot__save", text: JSON.stringify({ warnings: ["Missing channel"] }) } },
    ] } },
    { path: "/agents/manager/runs/manager1", response: run("manager1", "mb_1") },
    { path: "/agents/manager/runs/manager2", response: run("manager2", "mb_2") },
  );
  const { stats, facts, briefs } = await turnHistory({ ...options(), since: 10, followed: result, fetch: histories.fetch });
  assert.equal(stats.responses, 1);
  assert.equal(stats.toolCalls, 1);
  assert.deepEqual(stats.facts.templates, ["dice"]);
  assert.equal(stats.usage.costUsd, 9);
  assert.deepEqual(facts.templates, ["dice", "welcome"]);
  assert.deepEqual(facts.commandsAs, ["reset"]);
  assert.equal(facts.scheduleFires, 1);
  assert.equal(stats.activityReads.activity, true);
  assert.deepEqual(stats.checkWarnings, ["Missing channel"]);
  assert.deepEqual(briefs.map(b => [b.stats.toolCalls, b.stats.usage?.costUsd]), [[3, 2], [1, 4]]);
  histories.done();
});

test("historySince keeps oldest first, projects tool calls, includes the boundary, and stops paging", async () => {
  const row = (seq: number, createdAt: number, content: object) => ({ seq, createdAt, role: "assistant", content });
  const fake = script(
    { path: `/agents/${agentId}/history?before=latest&limit=200`, response: { nextBefore: 5, messages: [row(5, 50, { text: "done" })] } },
    { path: `/agents/${agentId}/history?before=5&limit=200`, response: { nextBefore: 2, messages: [
      row(2, 10, { text: "old" }), row(3, 20, { toolCalls: [{ id: "c", name: "camel_bots__preview", args: { kind: "schedule" } }] }), row(4, 30, { text: "ok" }),
    ] } },
  );
  const entries = await historySince({ ...options(), fetch: fake.fetch, since: 20 });
  assert.deepEqual(entries.map(e => e.index), [3, 4, 5]);
  assert.equal(factsOf(entries).scheduleFires, 1);
  fake.done();
});

test("cleanupRun deletes DB resources, workspaces and host-tagged leftovers, preserving another host", async () => {
  const host = "port1.eval.test", publicUrl = "https://" + host;
  const tag = createHash("sha256").update(host).digest("hex").slice(0, 8);
  const definitions = ["camel-builder-port1-eval-test", "camel-bot-manager-port1-eval-test"];
  const state = (id: string, repoId: string | null): Step => ({ path: "/agents/" + id, response: { id, repoId } });
  const del = (path: string): Step => ({ path, method: "DELETE" });
  const fake = script(
    identity,
    { path: "/agents", response: { agents: [
      { id: "orphan", key: `bot-manager-${tag}-bot` }, { id: "other", key: `bot-manager-deadbeef-${tag}` },
      { id: "unrelated", key: `personal-${tag}-agent` }, { id: "untagged", key: "cb-smoke-" + "0".repeat(32) },
    ] } },
    state("builder", "workspace"), del("/agents/builder"), state("manager", "draft"), del("/agents/manager"),
    state("bot", "bot-workspace"), del("/agents/bot"), state("preview", null), del("/agents/preview"),
    state("orphan", "orphan-workspace"), del("/agents/orphan"),
    { path: "/repos", response: { repos: [{ repoId: "orphan-draft", name: `bot-${tag}-lost` }, { repoId: "other-draft", name: `elsewhere-${tag}` }] } },
    ...["draft", "workspace", "bot-workspace", "orphan-workspace", "orphan-draft"].map(id => del("/repos/" + id)),
    { path: "/definitions", response: { definitions: [
      { slug: `cb-bot-test-${tag}` }, { slug: "camel-builder-port1-eval-test-other" }, { slug: `cb-bot-${tag}-other` },
    ] } },
    ...definitions.map(s => del("/definitions/" + s)), del(`/definitions/cb-bot-test-${tag}`),
  );
  const result = await cleanupRun({ tenant, publicUrl, ids: { agents: ["builder", "manager", "bot", "preview"], repos: ["draft"] }, fetch: fake.fetch });
  assert.deepEqual(result, { deleted: { agents: 5, repos: 5, definitions: 3 }, failed: [] });
  fake.done();
});

test("cleanupRun checks the tenant before touching any run resources", async () => {
  const fake = script({ path: "/me", response: { name: "camel-bots", tenantId: tenant.tenantId } });
  await assert.rejects(cleanupRun({ tenant, expectedName: "camel-bots", publicUrl: "https://eval.test",
    ids: { agents: ["builder"], repos: ["draft"] }, fetch: fake.fetch }), /Refusing tenant/);
  fake.done();
});

test("batched builder notices contribute one reply, one cost and one follow-up query", async () => {
  const row = (id: string) => ({ id, request: id, bot: id, agent: "agt_" + id, notice: id + "_answer" });
  const briefs = [row("a"), row("b")];
  const primary = run("answer", "a_answer", 0.25, { status: "failed", error: { code: "insufficient_credits", message: "No credits" } });
  const fake = script(
    { path: lookup(agentId, key), response: run("first", key, 1) },
    { path: lookup("agt_a", "a"), response: run("ma", "a", 2) },
    { path: lookup(agentId, "a_answer"), response: primary },
    { path: lookup("agt_b", "b"), response: run("mb", "b", 3) },
    { path: lookup(agentId, "b_answer"), response: run("batched", "b_answer", 0, { batchedInto: "answer" }) },
    { path: `/agents/${agentId}/runs/answer`, response: primary },
  );
  const queried: string[][] = [];
  const result = await followTurn({ ...turnOptions(), fetch: fake.fetch,
    briefsFor: async ids => { queried.push(ids); return ids.includes("first") ? briefs : []; } });
  assert.deepEqual(queried, [["first"], ["answer"]]);
  assert.deepEqual(result.replies, ["first", "answer"]);
  assert.equal(result.stopped, "spend_limit");
  assert.deepEqual(result.briefs.map(b => b.seconds), [4, 4]);
  assert.equal(result.totalCostUsd, 6.25);
  fake.done();
});

test("age sweep finds a tagged orphan without its definition and preserves a newer agent's dependencies", async () => {
  for (const yes of [false, true]) {
    const now = Date.now(), old = now - 10 * 3_600_000;
    const fake = script(
      identity,
      { path: "/agents", response: { agents: [
        { id: "recent", key: "camel-builder-abadcafe-123", repoId: "used", createdAt: old, updatedAt: now },
        { id: "busy", key: "bot-manager-abadcafe-bot", definition: "camel-builder-another-host", updatedAt: old, running: true },
        { id: "old-bot", key: "cb-smoke-" + "a".repeat(32), updatedAt: old },
        { id: "unrelated", key: "cb-smoke-" + "a".repeat(31), updatedAt: old },
      ] } },
      { path: "/agents/old-bot", response: { id: "old-bot", repoId: "used" } },
      ...(yes ? [{ method: "DELETE", path: "/agents/old-bot" }] : []),
      { path: "/repos", response: { repos: [
        { repoId: "lost", name: "bot-deadbeef-old", createdAt: old }, { repoId: "used", name: "bot-abadcafe-current", createdAt: old },
        { repoId: "unrelated", name: "unrelated", createdAt: old },
      ] } },
      ...(yes ? [{ method: "DELETE", path: "/repos/lost" }] : []),
      { path: "/definitions", response: { definitions: [{ slug: "camel-builder-another-host", createdAt: old }] } },
    );
    const lines: string[] = [];
    const result = await sweepTenant({ tenant, fetch: fake.fetch, olderThanHours: 2, yes, log: line => lines.push(line) });
    assert.deepEqual(result, { deleted: { agents: 1, repos: 1, definitions: 0 }, failed: [] });
    if (!yes) assert.deepEqual(lines.filter(l => l.startsWith("Would delete")), ["Would delete agents/old-bot", "Would delete repos/lost"]);
    fake.done();
  }
});

test("a capped age sweep deletes only known old agents and reports the retained resources", async () => {
  const agents = Array.from({ length: 199 }, (_, i) => ({ id: String(i), key: "unrelated" }));
  const fake = script(identity,
    { path: "/agents", response: { agents: [...agents, { id: "old", key: "bot-manager-abadcafe-old", updatedAt: 1 }] } },
    { path: "/agents/old", response: { id: "old", repoId: "workspace" } }, { method: "DELETE", path: "/agents/old" },
    { path: "/repos", response: { repos: [{ repoId: "draft", name: "bot-abadcafe-old", createdAt: 1 }] } },
    { path: "/definitions", response: { definitions: [{ slug: "camel-builder-old-host", updatedAt: 1 }] } },
  );
  const result = await sweepTenant({ tenant, fetch: fake.fetch, olderThanHours: 24, yes: true });
  assert.deepEqual(result.deleted, { agents: 1, repos: 0, definitions: 0 });
  for (const text of ["200-agent", "repos/workspace", "repos/draft", "definitions/camel-builder-old-host"]) {
    assert.ok(result.failed.some(message => message.includes(text)), text);
  }
  fake.done();
});

test("a destructive sweep needs an explicit scope even when PUBLIC_URL is set", async () => {
  await assert.rejects(promisify(execFile)(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning",
    "--import", "data:text/javascript,globalThis.fetch = () => { throw new Error('Unexpected fetch') }",
    fileURLToPath(new URL("../scripts/builder-eval-v2.ts", import.meta.url)), "sweep", "--yes"], {
    env: { EVAL_V2_TENANT: JSON.stringify(tenant), PUBLIC_URL: "https://eval.invalid" },
  }), (error: Error & { stderr?: string }) => /requires --host or --older-than/.test(error.stderr ?? ""));
});

test("the tunnel streams only the two MCP paths and keeps each request's query and headers", { timeout: 5000 }, async t => {
  process.env.PREVIEW_EVAL_ROLES = "1";
  const { createMcpProxy } = await import("../scripts/builder-eval-node.ts");
  async function listen(server: Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); server.closeAllConnections(); });
    return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  }
  const received: unknown[] = [];
  const base = await listen(createServer((req, res) => {
    received.push([req.method, req.url, req.headers.authorization]);
    res.writeHead(201, { "content-type": "text/event-stream", "x-mcp": "stream" });
    req.on("data", chunk => res.write(`data: ${chunk}\n\n`));
    req.on("end", () => res.end());
  }));
  const proxy = await listen(createMcpProxy(base));
  for (const path of ["/builder/mcp/v2", "/builder/mcp/v2/manager"]) {
    const req = request(proxy + path + "?cursor=a%2Fb", { method: "POST", headers: { authorization: "Bearer fixture" }, signal: t.signal });
    const response = once(req, "response");
    req.write("first");
    const [res] = await response;
    assert.equal(res.statusCode, 201);
    assert.equal(res.headers["content-type"], "text/event-stream");
    assert.equal(res.headers["x-mcp"], "stream");
    const chunks = res[Symbol.asyncIterator]();
    assert.equal(String((await chunks.next()).value), "data: first\n\n");
    req.end("second");
    assert.equal(String((await chunks.next()).value), "data: second\n\n");
    assert.equal((await chunks.next()).done, true);
  }
  for (const path of ["/api/auth/discord", "/auth/discord/callback", "/api/builder/chat", "/", "/builder/mcp/v2/manager/"]) {
    assert.equal((await fetch(proxy + path)).status, 404, path);
  }
  // Bots' own agents' tools and signed preview files reach the node too; anything near them doesn't.
  const { tunnelled } = await import("../scripts/builder-eval-node.ts");
  assert.ok(tunnelled("POST", "/agents/mcp/b1234567890abcdef"));
  assert.ok(tunnelled("GET", "/preview-files/pf_" + "a".repeat(32)));
  for (const [method, path] of [["POST", "/preview-files/pf_" + "a".repeat(32)], ["GET", "/preview-files/pf_x"], ["POST", "/agents/mcp/a/b"], ["POST", "/agents/mcp/"]]) {
    assert.equal(tunnelled(method, path), false, `${method} ${path}`);
  }
  assert.deepEqual(received, [["POST", "/builder/mcp/v2?cursor=a%2Fb", "Bearer fixture"],
    ["POST", "/builder/mcp/v2/manager?cursor=a%2Fb", "Bearer fixture"]]);
});

test("the harness entry point refuses a production identity before starting a node", async () => {
  const fake = `globalThis.fetch = async (url, init) => {
    if (String(url) !== "https://run.camelai.com/v2/me" || init.method !== "GET") throw new Error("Unscripted request");
    return Response.json({ tenantId: "fake-tenant", name: "camel-bots" });
  }`;
  await assert.rejects(promisify(execFile)(process.execPath, [
    "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--import", "data:text/javascript," + encodeURIComponent(fake),
    fileURLToPath(new URL("../scripts/builder-eval.ts", import.meta.url)),
  ], { env: { PROFILE: "recorded", TASKS: "smoke", PUBLIC_URL: "https://test.invalid", PORT: "0", OUT: "unused",
    EVAL_V2_TENANT: JSON.stringify(tenant), EVAL_TENANT: "camel-bots", CAMELRUN_API_KEY: "retired-fake-key" } }),
  (error: Error & { stderr?: string }) => {
    assert.match(error.stderr ?? "", /CAMELRUN_API_KEY is retired/);
    assert.match(error.stderr ?? "", /Refusing tenant/);
    assert.doesNotMatch(error.stderr ?? "", /fake-key/);
    return true;
  });
});

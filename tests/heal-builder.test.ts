import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { Bots } from "../src/api/bots.ts";
import { Builder } from "../src/api/builder.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { BuilderHealer, builderHealPrompt, failHealPublish, healPublishAttempt, recordHealPublish } from "../src/ops/heal-builder.ts";
import { Healer, pickCandidates, type HealPick, type HealerOptions } from "../src/ops/healer.ts";
import { failureSignature, healSignature } from "../src/ops/heal-verdict.ts";
import { healCandidates } from "../src/ops/heal.ts";
import { redactSecrets } from "../src/ops/events.ts";
import { captureBuilderSpend } from "../src/ops/spend.ts";
import { Versions } from "../src/app/versions.ts";
import { Schedules } from "../src/app/schedules.ts";
import { transaction } from "../src/db.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const error = "Error: invalid message: content too long";
const pick: HealPick = { signature: failureSignature("b-heal", "validation:invalid_message", error), candidate: {
  bot: "b-heal", name: "helper", owner: "owner", ownerName: "Owner", kind: "validation:invalid_message", class: "validation",
  version: 1, liveVersion: 1, count: 2, captured: 0, lastAt: new Date().toISOString(), example: error,
  eligible: true, reasons: [], ownerIdleMin: 60, eventIds: [],
} };

beforeEach(async () => {
  await db.query("delete from heal_attempts; delete from builder_sends; delete from ops_events; delete from bot_events; delete from bot_schedule_pauses; delete from bot_releases; delete from bot_versions; delete from app_bots; delete from discord_bots; delete from builder_agents; delete from users");
  await db.query("insert into users (id, name) values ('owner', 'Owner')");
  await db.query("insert into discord_bots (bot, name, manifest) values ('b-heal', 'helper', '{}')");
  await db.query("insert into app_bots (bot, owner, saved_hash, updated_at) values ('b-heal', 'owner', 'live-hash', now() - interval '2 hours')");
  await db.query("insert into bot_versions (bot, version, script, manifest, source_hash, created_at) values ('b-heal', 1, '', '{}', 'live-hash', now() - interval '2 hours')");
  await db.query("insert into bot_releases (bot, version) values ('b-heal', 1)");
  await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ('owner', 'builder-owner', 'test', 'v2', 'builder-owner')");
  const { rows } = await db.query(`insert into bot_events (bot, version, kind, name, ok, error, reason, wall_ms, node, at)
    select 'b-heal', 1, 'command', 'hello', false, $1, 'code', 1, 'test', now() - interval '1 hour' from generate_series(1,2) returning id::text`, [error]);
  pick.candidate.eventIds = rows.map(row => row.id);
});

/** Real admission and owner lock, faking only camelRun's state, volume and credit APIs. */
function setup() {
  let busy = false, workerBusy = false, unsaved = false, pending = false, spent = 0, unreadable = false;
  let fixedFiles = { "bot.ts": "fixed" } as Record<string, string>, checkOk = true;
  const bots = Object.create(Bots.prototype) as Bots;
  Object.assign(bots, { deps: { db, versions: { released: async () => (await db.query("select version from bot_releases where bot = 'b-heal'")).rows[0] },
    drafts: { version: async () => ({ "bot.ts": "broken" }), saved: async () => ({ files: fixedFiles }) } },
    checkDraft: async () => ({ ok: checkOk }),
  });
  const credits: Array<[string, string[]]> = [];
  const builder = Object.create(Builder.prototype) as Builder;
  Object.assign(builder, {
    config: { db, bots, camelRun: { url: "https://camelrun.invalid", apiKey: "test" }, credits: { async today(owner: string, buckets: string[]) {
      credits.push([owner, buckets]);
      if (unreadable) throw new Error("credit unavailable");
      return { id: owner, available: 0, today: { buckets: [{ bucket: "builder", allowance: 10_000_000, allowanceSpent: spent * 1e6, paidSpent: 0, allowanceLeft: (10 - spent) * 1e6 }] } };
    } } },
    limits: { dailyUsd: 10, messages: 50, windowMs: 60_000 },
    ownerQueues: new Map(), v2ByOwner: new Map(), v2ByAgent: new Map(),
    managers: { busy: async () => false }, workers: { busy: async (agent: string) => agent === "active-worker" ? workerBusy : busy }, drafts: { unsaved: async () => unsaved },
    v2ForAgent: async () => ({ busy: async () => busy }),
    ensureAgent: async () => "builder-owner", pendingInputs: async () => pending ? [{ id: "question" }] : [],
    // budget's accounting reads are irrelevant here; admission uses the real credits.today path below.
    budget: async () => { if (unreadable) throw new Error("credit unavailable"); return { dailyUsd: 10, spentUsd: spent }; },
  });
  const prompts: any[] = [], answers: any[] = [];
  let record: any = null;
  let inputs: any[] = [];
  builder.pendingInputs = async () => pending ? [{ id: "question" }] as any : inputs;
  builder.answerInput = async (...args: any[]) => { answers.push(args); inputs = []; return {} as any; };
  const runtime = {
    prompt: async (agent: string, input: any) => { prompts.push({ agent, ...input }); return {} as any; },
    requestOrNull: async (_agent: string, request: string) => record && { id: request, ...record },
  };
  const live = new BuilderHealer(db, builder, runtime);
  return { live, builder, bots, prompts, answers, credits,
    fixedFiles: (v: Record<string, string>) => { fixedFiles = v; }, checkOk: (v: boolean) => { checkOk = v; },
    busy: (v: boolean) => { busy = v; }, workerBusy: (v: boolean) => { workerBusy = v; }, unsaved: (v: boolean) => { unsaved = v; }, pending: (v: boolean) => { pending = v; },
    spent: (v: number) => { spent = v; }, unreadable: (v: boolean) => { unreadable = v; },
    record: (v: any) => { record = v; }, inputs: (v: any[]) => { inputs = v; },
  };
}

for (const reason of ["active bot", "recent chat", "running turn", "pending input", "unsaved draft", "near budget", "over budget", "budget unreadable", "changed version", "missing owner", "rate limit", "saved unreleased work"] as const) {
  test(`live healing skips ${reason} without consuming the signature`, async () => {
    const f = setup();
    if (reason === "saved unreleased work") await db.query("update app_bots set saved_hash = 'unreleased'");
    if (reason === "active bot") await db.query("update app_bots set updated_at = now()");
    if (reason === "recent chat") await db.query("insert into builder_sends (owner) values ('owner')");
    if (reason === "running turn") f.busy(true);
    if (reason === "pending input") f.pending(true);
    if (reason === "unsaved draft") f.unsaved(true);
    if (reason === "near budget") f.spent(9.1);
    if (reason === "over budget") f.spent(10);
    if (reason === "budget unreadable") f.unreadable(true);
    if (reason === "changed version") {
      await db.query("insert into bot_versions (bot, version, script, manifest) values ('b-heal', 2, '', '{}')");
      await db.query("update bot_releases set version = 2");
    }
    if (reason === "rate limit") await db.query("insert into builder_sends (owner, at) select 'owner', now() - interval '31 minutes' from generate_series(1,50)");
    if (reason === "rate limit") Object.assign(f.builder.limits, { windowMs: 3600_000 });
    const attempt = await f.live.start(reason === "missing owner" ? { ...pick, candidate: { ...pick.candidate, owner: null } } : pick);
    assert.equal(attempt, null);
    assert.equal(f.prompts.length, 0);
    assert.equal((await db.query("select count(*)::int as n from heal_attempts")).rows[0].n, 0);
    // It can try in a later round after activity / budget has changed.
  });
}

test("eligible live turn uses owner's builder admission and budget, visible history, once per signature and bot per day", async () => {
  const f = setup();
  const id = await f.live.start(pick);
  assert.ok(id);
  assert.equal(f.prompts[0].agent, "builder-owner");
  assert.equal(f.prompts[0].from.id, "owner");
  assert.equal(f.prompts[0].history, undefined);
  assert.equal(f.prompts[0].bucket, undefined, "agent's owner builder bucket is inherited");
  assert.equal(f.prompts[0].spendLimit, undefined, "no heal cap or bypass");
  assert.deepEqual(f.credits, [["owner", ["builder"]]]);
  assert.equal((await db.query("select count(*)::int n from builder_sends where owner = 'owner'")).rows[0].n, 1);
  assert.equal(await f.live.start(pick), null);
  assert.equal(await f.live.start({ ...pick, signature: "another-signature" }), null);
  assert.equal(f.prompts.length, 1);
});

test("prompt includes failure metadata and ordinary verification, publish and undo; never error text or payload", () => {
  const text = builderHealPrompt({ ...pick, candidate: { ...pick.candidate, example: "PRIVATE USER CONTENT" } }, "2026-10-23T00:00:00Z", [{ kind: "command", name: "hello" }]);
  for (const expected of [pick.signature, "2 events since 2026-10-23", '"command"', '"hello"', "check and preview", "replay", "publish_bot", '"undo"', "automatically resumes", "do not publish"]) assert.ok(text.includes(expected), expected);
  assert.ok(!text.includes("PRIVATE USER CONTENT"));
});

test("reconciles declined / failed turns and records cost only once", async () => {
  for (const failed of [false, true]) {
    await db.query("delete from heal_attempts; delete from builder_sends");
    const f = setup();
    const id = await f.live.start(pick);
    f.record({ state: "completed", status: failed ? "failed" : "completed", outcome: { result: { reply: "Cannot verify confidently.", usage: { costUsd: 0.12 }, ...(failed ? { error: "stopped" } : {}) } } });
    await f.live.reconcile();
    await f.live.reconcile();
    const { rows: [row] } = await db.query("select * from heal_attempts where id = $1", [id]);
    assert.equal(row.state, failed ? "failed" : "declined");
    assert.equal(Number(row.cost_usd), 0.12);
  }
});

test("only this turn's target publish is accepted; normal publish recorded, schedule resumed, then live traffic verifies", async () => {
  const f = setup();
  const id = await f.live.start(pick);
  const request = f.prompts[0].requestId;
  f.record({ state: "completed", status: "input_required", outcome: { result: { usage: { costUsd: 0.1 } } } });
  f.inputs([{ id: "publish", agent: "builder-owner", requestId: request, kind: "approval", detail: { source: "bot", tool: "bot__publish_bot", arguments: { bot: "b-heal" } } }]);
  await f.live.reconcile();
  assert.equal(f.answers[0][2].action, "accept");
  assert.equal(f.answers[0][3].id, "owner");
  await recordHealPublish(db, "builder-owner", "unrelated-request", "b-heal", 2);
  assert.equal((await db.query("select fixed_version from heal_attempts where id = $1", [id])).rows[0].fixed_version, null);
  await db.query("insert into bot_schedule_pauses (bot, name, reason, signature, failures) values ('b-heal', 'refresh', 'invalid message', $1, 50)", [pick.signature]);
  // Normal publishing uses Schedules.replace in its release transaction; no healing-specific release operation.
  await transaction(db, sql => new Schedules(db).sync("b-heal", {}, sql));
  assert.ok((await db.query("select resumed_at from bot_schedule_pauses")).rows[0].resumed_at);
  await db.query("insert into bot_versions (bot, version, script, manifest, parent_version) values ('b-heal', 2, '', '{}', 1)");
  await recordHealPublish(db, "builder-owner", request, "b-heal", 2);
  f.record({ state: "completed", status: "completed", outcome: { result: { reply: 'Fixed message length; say "undo" to roll back.', usage: { costUsd: 0.3 } } } });
  await f.live.reconcile();
  let row = (await db.query("select * from heal_attempts where id = $1", [id])).rows[0];
  assert.equal(row.state, "published");
  assert.equal(Number(row.cost_usd), 0.3);
  assert.equal(row.fixed_version, 2);
  await db.query("update heal_attempts set finished_at = now() - interval '2 hours' where id = $1", [id]);
  await f.live.reconcile();
  assert.equal((await db.query("select state from heal_attempts where id = $1", [id])).rows[0].state, "published", "silence is not evidence");
  await db.query("insert into bot_events (bot, version, kind, name, ok, wall_ms, node) values ('b-heal', 2, 'command', 'hello', true, 1, 'test')");
  await f.live.reconcile();
  assert.equal((await db.query("select state from heal_attempts where id = $1", [id])).rows[0].state, "fixed");
});

test("unrelated approvals and a publish after owner activity are declined", async () => {
  for (const kind of ["wrong bot", "rollback", "owner active"]) {
    await db.query("delete from heal_attempts; delete from builder_sends");
    const f = setup();
    await f.live.start(pick);
    const requestId = f.prompts[0].requestId;
    if (kind === "owner active") await db.query("insert into builder_sends (owner) values ('owner')");
    f.record({ state: "completed", status: "input_required" });
    f.inputs([{ id: "input", requestId, kind: "approval", detail: { source: "bot", tool: kind === "rollback" ? "bot__rollback_bot" : "bot__publish_bot", arguments: { bot: kind === "wrong bot" ? "someone-else" : "b-heal" } } }]);
    await f.live.reconcile();
    assert.equal(f.answers[0][2].action, "decline");
  }
});

for (const status of [200, 400, 403, 404, 409, 422, 500]) {
  test(`heal approval uses the owner's identity over REST; answer status ${status}`, async () => {
    const f = setup();
    await db.query("update builder_agents set runtime = 'v2', v2_agent = 'builder-owner' where owner = 'owner'");
    const id = await f.live.start(pick);
    const requestId = f.prompts[0].requestId;
    const input = { id: "publish", requestId, kind: "approval", detail: { source: "bot", tool: "publish_bot", arguments: { bot: "b-heal" } } };
    f.record({ state: "completed", status: "input_required" });
    f.inputs([input]);
    const calls: unknown[] = [];
    const refusal = "This person may not answer this input";
    Object.assign(f.builder, {
      config: { db, bots: f.bots, v2Tenant: { tenantId: "test", apiKey: "test-key", url: "https://camelrun.invalid/v2" }, camelRun: {
        url: "https://camelrun.invalid", apiKey: "test-key",
        fetch: async (inputUrl: string | URL, init: RequestInit) => {
          const url = new URL(String(inputUrl));
          assert.equal(url.pathname, "/v2/agents/builder-owner/inputs/publish");
          assert.equal(init.method, "POST");
          const body = JSON.parse(String(init.body));
          calls.push(body);
          assert.deepEqual(body, { approved: true, actor: "owner", wait: false });
          assert.equal(body.actor, f.prompts[0].from.id, "the input audience and answer name the same owner");
          return Response.json(status === 200 ? {
            id: requestId, idempotencyKey: requestId, startedAt: Date.now(),
            inputs: [{ id: "publish", kind: "approval", prompt: { tool: "publish_bot", args: { bot: "b-heal" } }, status: "answered", expiresAt: Date.now() + 60_000 }],
          } : { error: refusal }, { status });
        },
      } },
    });
    f.builder.v2ForAgent = Builder.prototype.v2ForAgent;
    f.builder.answerInput = Builder.prototype.answerInput;
    const errors: unknown[] = [];
    const originalError = console.error;
    console.error = (...args) => { errors.push(args); };
    try {
      await f.live.reconcile();
      if (status === 200) {
        const row = (await db.query("select state, request_id from heal_attempts where id = $1", [id])).rows[0];
        assert.deepEqual(row, { state: "prompted", request_id: requestId });
      } else {
        await f.live.reconcile();
        const row = (await db.query("select state, reason, finished_at, request_id from heal_attempts where id = $1", [id])).rows[0];
        assert.equal(row.request_id, requestId, "a refused answer does not advance the request");
        if (status < 500) {
          assert.equal(row.state, "failed");
          assert.ok(row.finished_at);
          assert.match(row.reason, new RegExp(`${status}: ${refusal}`));
          assert.equal(calls.length, 1, "terminal refusal is not sent again");
          assert.equal(errors.length, 0, "terminal refusal does not log heal_follow_failed");
          assert.deepEqual(await f.builder.pendingInputs("builder-owner"), [input], "approval remains pending for the owner");
          assert.equal((await db.query("select count(*)::int n from ops_events where kind = 'heal_declined'")).rows[0].n, 1);
        } else {
          assert.equal(row.state, "prompted");
          assert.equal(row.finished_at, null);
          assert.equal(calls.length, 2, "server failures remain retryable");
          assert.equal(errors.length, 2);
        }
      }
    } finally { console.error = originalError; }
  });
}

test("a recurring signature marks the published attempt failed", async () => {
  const f = setup();
  const id = await f.live.start(pick);
  await db.query("insert into bot_versions (bot, version, script, manifest, parent_version) values ('b-heal', 2, '', '{}', 1)");
  await recordHealPublish(db, "builder-owner", f.prompts[0].requestId, "b-heal", 2);
  f.record({ state: "completed", status: "completed" });
  await f.live.reconcile();
  await db.query("insert into bot_events (bot, version, kind, name, ok, error, reason, wall_ms, node) values ('b-heal', 2, 'command', 'hello', false, $1, 'code', 1, 'test')", [error]);
  await f.live.reconcile();
  assert.equal((await db.query("select state from heal_attempts where id = $1", [id])).rows[0].state, "failed");
});

test("on ignores shadow spend cap and scratch worker, but keeps candidate and per-round rules", async () => {
  const f = setup();
  const healer = new Healer({ db, mode: "on", builder: f.live, limits: { dailyUsd: 0 },
    scratch: async () => { throw new Error("must not run scratch worker"); },
  } as unknown as HealerOptions);
  try { assert.equal((await healer.round()).attempted, 1); }
  finally { await healer.close(); }
});


test("a resumed normal builder admission still refuses exhausted owner credits", async () => {
  const f = setup();
  f.spent(10);
  f.builder.budget = async () => ({ dailyUsd: 10, spentUsd: 0, previewsUsd: 0 });
  assert.equal(await f.live.start(pick), null);
  assert.equal(f.prompts.length, 0);
  assert.deepEqual(f.credits, [["owner", ["builder"]]]);
});

test("a restart follows an accepted prompt after its response was lost, without sending again", async () => {
  const f = setup();
  let sent = 0;
  const first = new BuilderHealer(db, f.builder, {
    prompt: async () => { sent++; throw new Error("connection lost"); }, requestOrNull: async () => null,
  });
  const id = await first.start(pick);
  assert.ok(id);
  f.record({ state: "completed", status: "completed", outcome: { result: { reply: "Cannot verify", usage: { costUsd: 0.2 } } } });
  await f.live.reconcile();
  assert.equal(sent, 1);
  assert.equal((await db.query("select state from heal_attempts where id = $1", [id])).rows[0].state, "declined");
});

for (const guard of ["large diff", "failed check", "changed base"] as const) {
  test(`live publish refuses ${guard} and leaves the live version alone`, async () => {
    const f = setup();
    const id = await f.live.start(pick);
    if (guard === "large diff") f.fixedFiles({ "bot.ts": Array.from({ length: 201 }, (_, i) => `line ${i}`).join("\n") });
    if (guard === "failed check") f.checkOk(false);
    if (guard === "changed base") {
      await db.query("insert into bot_versions (bot, version, script, manifest) values ('b-heal', 2, '', '{}')");
      await db.query("update bot_releases set version = 2");
    }
    f.record({ state: "completed", status: "input_required" });
    f.inputs([{ id: "publish", requestId: f.prompts[0].requestId, kind: "approval", detail: { source: "bot", tool: "publish_bot", arguments: { bot: "b-heal" } } }]);
    await f.live.reconcile();
    assert.equal(f.answers[0][2].action, "decline");
    if (guard !== "changed base") {
      const row = (await db.query("select state, reason from heal_attempts where id = $1", [id])).rows[0];
      assert.equal(row.state, "failed");
      assert.match(row.reason, /diff-size|check failed/);
      assert.equal((await db.query("select version from bot_releases")).rows[0].version, 1);
      assert.equal((await db.query("select count(*)::int n from ops_events where kind = 'heal_declined'")).rows[0].n, 1);
    }
  });
}

test("owner activity between the idle check and prompt is noticed, but the heal's own send is not", async () => {
  const f = setup();
  const id = await f.live.start(pick);
  await db.query("insert into builder_sends (owner, at) select 'owner', idle_checked_at + interval '1 millisecond' from heal_attempts where id = $1", [id]);
  f.record({ state: "completed", status: "input_required" });
  f.inputs([{ id: "publish", requestId: f.prompts[0].requestId, kind: "approval", detail: { source: "bot", tool: "publish_bot", arguments: { bot: "b-heal" } } }]);
  await f.live.reconcile();
  assert.equal(f.answers[0][2].action, "decline");
  assert.equal((await db.query("select count(*)::int n from builder_sends where source = 'heal'")).rows[0].n, 1);
  assert.equal((await db.query("select count(*)::int n from ops_events where kind = 'builder_send'")).rows[0].n, 0);
});

for (const state of ["declined", "failed"]) {
  test(`${state} suppresses the same kind for seven days, until the live version changes`, async () => {
    const f = setup();
    const id = await f.live.start(pick);
    await db.query("update heal_attempts set state = $2, started_at = now() - interval '2 days', finished_at = now() - interval '2 days' where id = $1", [id, state]);
    await db.query("delete from builder_sends");
    assert.equal(await f.live.start({ ...pick, signature: "different-error" }), null);
    await db.query("update heal_attempts set finished_at = now() - interval '8 days' where id = $1", [id]);
    assert.ok(await f.live.start(pick), "same signature can retry after seven days");
    await db.query("update heal_attempts set state = $2, started_at = now(), finished_at = now() where id = $1", [id, state]);
    await db.query("delete from builder_sends");
    await db.query("insert into bot_versions (bot, version, script, manifest, source_hash) values ('b-heal', 2, '', '{}', 'live-hash')");
    await db.query("update bot_releases set version = 2");
    assert.ok(await f.live.start({ ...pick, candidate: { ...pick.candidate, version: 2 } }));
  });
}

for (const status of ["input_required", "completed", "running"]) {
  test(`a day-old prompted request with ${status} and no outcome is declined`, async () => {
    const f = setup();
    const id = await f.live.start(pick);
    await db.query("update heal_attempts set started_at = now() - interval '25 hours' where id = $1", [id]);
    f.record({ state: status === "running" ? "running" : "completed", status });
    await f.live.reconcile();
    const row = (await db.query("select state, reason from heal_attempts where id = $1", [id])).rows[0];
    assert.deepEqual(row, { state: "declined", reason: "no outcome" });
  });
}

test("a shadow signature does not consume the live signature or daily attempt", async () => {
  const f = setup();
  await db.query("insert into heal_attempts (bot, version, class, kind, signature, mode) values ('b-heal', 1, 'validation', $1, $2, 'shadow')", [pick.candidate.kind, pick.signature]);
  const healer = new Healer({ db, mode: "on", builder: f.live } as unknown as HealerOptions);
  try { assert.equal((await healer.round()).attempted, 1); }
  finally { await healer.close(); }
  assert.equal((await db.query("select count(*)::int n from heal_attempts")).rows[0].n, 2);
});

test("reconciliation cannot undo a recorded publish even if its parent is unexpected", async () => {
  const f = setup();
  const id = await f.live.start(pick);
  await db.query("insert into bot_versions (bot, version, script, manifest, parent_version) values ('b-heal', 3, '', '{}', 2)");
  await recordHealPublish(db, "builder-owner", f.prompts[0].requestId, "b-heal", 3);
  await f.live.reconcile();
  const row = (await db.query("select state, reason from heal_attempts where id = $1", [id])).rows[0];
  assert.equal(row.state, "published");
  assert.equal(row.reason, "Builder published a new version");
});

test("recurrence uses the same redaction and clipping as candidate signatures", async () => {
  const f = setup();
  const error = "Invalid message " + "long ".repeat(60) + "different suffix";
  const id = await f.live.start({ ...pick, signature: healSignature("b-heal", pick.candidate.kind, error) });
  await db.query("insert into bot_versions (bot, version, script, manifest, parent_version) values ('b-heal', 2, '', '{}', 1)");
  await recordHealPublish(db, "builder-owner", f.prompts[0].requestId, "b-heal", 2);
  f.record({ state: "completed", status: "completed" });
  await f.live.reconcile();
  await db.query("insert into bot_events (bot, version, kind, ok, error, reason, wall_ms, node) values ('b-heal', 2, 'command', false, $1, 'code', 1, 'test')", [error]);
  await f.live.reconcile();
  assert.equal((await db.query("select state from heal_attempts where id = $1", [id])).rows[0].state, "failed");
});

test("prompt names only author-controlled handlers", () => {
  const prompt = builderHealPrompt(pick, "today", [{ kind: "reaction", name: "private emoji" }, { kind: "interaction", name: "private id" }, { kind: "schedule", name: "refresh" }]);
  assert.ok(!prompt.includes("private"));
  assert.ok(prompt.includes("refresh"));
});

for (const guard of ["large diff", "failed check"]) {
  test(`release rechecks ${guard} before creating or publishing a heal version`, async () => {
    const f = setup();
    assert.equal(await f.bots.checkHealPublish("b-heal", 1), null);
    if (guard === "large diff") f.fixedFiles({ "bot.ts": "changed\n".repeat(201) });
    else f.checkOk(false);
    // The fake has no create or release methods: reaching either is also a failure.
    await assert.rejects(f.bots.release("b-heal", undefined, "owner", 1), /diff-size limit|check failed/);
    assert.equal((await db.query("select version from bot_releases")).rows[0].version, 1);
    assert.equal((await db.query("select count(*)::int n from bot_versions")).rows[0].n, 1);
  });
}

test("an owner message during the slow idle reads prevents the prompt", async () => {
  const f = setup();
  f.builder.budget = async () => {
    await db.query("insert into builder_sends (owner) values ('owner')");
    return { dailyUsd: 10, spentUsd: 0, previewsUsd: 0 };
  };
  assert.equal(await f.live.start(pick), null);
  assert.equal(f.prompts.length, 0);
  assert.equal((await db.query("select count(*)::int n from heal_attempts")).rows[0].n, 0);
});

test("idle and budget skips do not ensure a builder", async () => {
  const f = setup();
  let ensured = 0;
  f.builder.ensureAgent = async () => { ensured++; return "builder-owner"; };
  f.busy(true);
  assert.equal(await f.live.start(pick), null);
  f.busy(false);
  f.spent(9.9);
  assert.equal(await f.live.start(pick), null);
  assert.equal(ensured, 0);
});


test("URL-query candidates and observation use the same signature", async () => {
  const raw = "fetch failed: https://api.example.com/v1/x?key=abc 500";
  const redacted = redactSecrets(raw);
  assert.equal(redacted, "fetch failed: https://api.example.com/v1/x?[query removed] 500");
  assert.equal(redactSecrets(redacted), redacted);
  await db.query("update bot_events set error = $1", [raw]);
  const { candidates } = await healCandidates(db, 86400);
  // Fetch failures are not automatically eligible; exercise selection independently of that policy.
  const [selected] = pickCandidates(candidates.map(c => ({ ...c, eligible: true })), new Set(), new Set());
  assert.equal(selected.signature, healSignature("b-heal", selected.candidate.kind, raw));
  const f = setup();
  const id = await f.live.start(selected);
  assert.ok(id);
  await db.query("insert into bot_versions (bot, version, script, manifest, parent_version) values ('b-heal', 2, '', '{}', 1)");
  await recordHealPublish(db, "builder-owner", f.prompts[0].requestId, "b-heal", 2);
  f.record({ state: "completed", status: "completed" });
  await f.live.reconcile();
  await db.query("insert into bot_events (bot, version, kind, ok, error, reason, wall_ms, node) values ('b-heal', 2, 'command', false, $1, 'code', 1, 'test')", [raw]);
  await f.live.reconcile();
  assert.equal((await db.query("select state from heal_attempts where id = $1", [id])).rows[0].state, "failed");
});

for (const outcome of ["completed", "failed", "missing"] as const) {
  test(`a publish after reconciliation reads the row survives a ${outcome} request`, async () => {
    const f = setup();
    const id = await f.live.start(pick);
    await db.query("update heal_attempts set started_at = now() - interval '2 hours' where id = $1", [id]);
    await db.query("insert into bot_versions (bot, version, script, manifest, parent_version) values ('b-heal', 2, '', '{}', 1)");
    const live = new BuilderHealer(db, f.builder, {
      prompt: async () => ({} as any),
      requestOrNull: async () => {
        await recordHealPublish(db, "builder-owner", f.prompts[0].requestId, "b-heal", 2);
        return outcome === "missing" ? null : { state: "completed", status: outcome } as any;
      },
    });
    await live.reconcile();
    await failHealPublish(db, id!, "b-heal", "late failure");
    const row = (await db.query("select * from heal_attempts where id = $1", [id])).rows[0];
    assert.equal(row.state, "published");
    assert.equal(row.fixed_version, 2);
    assert.ok(row.finished_at);
  });
}

test("the watcher captures builder spend when only a heal turn was sent", async () => {
  const f = setup();
  await f.live.start(pick);
  await db.query("update builder_agents set spend_day = (now() at time zone 'utc')::date, spend_agent = agent, spend_before = 0");
  assert.deepEqual(await captureBuilderSpend(db, async () => 0.25), { closed: 0, read: 1, failed: 0 });
  assert.equal(Number((await db.query("select usd from builder_spend_daily where owner = 'owner'")).rows[0].usd), 0.25);
});

test("heal release conditionally updates only the expected live base", async () => {
  const versions = new Versions(db);
  await db.query("insert into bot_versions (bot, version, script, manifest, parent_version) values ('b-heal', 2, '', '{}', 1), ('b-heal', 3, '', '{}', 1)");
  await transaction(db, sql => versions.release("b-heal", 2, sql, 1));
  await assert.rejects(transaction(db, async sql => {
    await versions.release("b-heal", 3, sql, 1);
    await new Schedules(db).sync("b-heal", {}, sql);
  }), /heal base is no longer live/);
  assert.equal((await versions.released("b-heal"))?.version, 2);
});

test("v2 builder: healWhenIdle checks v2 busy state & pending inputs, prompts via v2, approves publish_bot without double-counting cost, and resolves native run id", async () => {
  await db.query("update builder_agents set runtime = 'v2', v2_agent = 'v2-owner' where owner = 'owner'");
  let activeRunId: string | null = null;
  let lastRun: any = null;
  let pendingInputs: any[] = [];
  const startedRuns: Array<{ idempotencyKey: string; prompt: string }> = [];
  const answeredInputs: Array<{ id: string; approved: boolean; actor: string }> = [];
  const runsByKey = new Map<string, any>();
  const runsById = new Map<string, any>();

  const v2Fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method === "GET" && url.pathname === "/v2/agents/v2-owner") {
      return Response.json({ id: "v2-owner", repoId: "repo-1", branch: "main", activeRunId, lastRun });
    }
    if (method === "GET" && url.pathname === "/v2/agents/v2-owner/inputs") {
      return Response.json({ runs: pendingInputs.length ? [{ id: lastRun?.id ?? "run-v2-1", agentId: "v2-owner", idempotencyKey: lastRun?.idempotencyKey ?? "other-req", startedAt: Date.now(), status: "input_required", text: "", output: null, batchedInto: null, inputs: pendingInputs, usage: { costUsd: 0.1 }, error: null }] : [] });
    }
    if (method === "POST" && url.pathname === "/v2/agents/v2-owner/runs") {
      const body = JSON.parse(String(init?.body));
      startedRuns.push({ idempotencyKey: body.idempotencyKey, prompt: body.prompt });
      const run = {
        id: "run-v2-1", agentId: "v2-owner", idempotencyKey: body.idempotencyKey,
        startedAt: Date.now(), status: "running", text: "", output: null, batchedInto: null,
        inputs: [], usage: { costUsd: 0 }, error: null,
      };
      lastRun = run;
      activeRunId = run.id;
      runsByKey.set(body.idempotencyKey, run);
      runsById.set(run.id, run);
      return Response.json(run);
    }
    if (method === "GET" && url.pathname.startsWith("/v2/agents/v2-owner/runs/")) {
      const key = decodeURIComponent(url.pathname.slice("/v2/agents/v2-owner/runs/".length));
      const run = url.searchParams.get("by") === "idempotency-key" ? runsByKey.get(key) : runsById.get(key);
      if (!run) return Response.json({ error: { code: "run_not_found", message: "not found" } }, { status: 404 });
      return Response.json(run);
    }
    if (method === "POST" && url.pathname.startsWith("/v2/agents/v2-owner/inputs/")) {
      const inputId = decodeURIComponent(url.pathname.slice("/v2/agents/v2-owner/inputs/".length));
      const body = JSON.parse(String(init?.body));
      answeredInputs.push({ id: inputId, approved: body.approved, actor: body.actor });
      const answered = pendingInputs.find(i => i.id === inputId);
      pendingInputs = pendingInputs.filter(i => i.id !== inputId);
      const updated = { ...answered, status: body.approved ? "answered" : "denied" };
      lastRun = { ...lastRun, status: "running", inputs: [updated] };
      runsByKey.set(lastRun.idempotencyKey, lastRun);
      runsById.set(lastRun.id, lastRun);
      return Response.json(lastRun);
    }
    throw new Error(`Unexpected v2 fetch: ${method} ${url.toString()}`);
  }) as typeof fetch;

  const f = setup();
  Object.assign((f.builder as any).config, {
    v2Tenant: { tenantId: "tenant-v2", apiKey: "v2-secret" },
    camelRun: { url: "https://camelrun.invalid", apiKey: "v1-unused", fetch: v2Fetch },
  });
  f.builder.v2ForAgent = Builder.prototype.v2ForAgent;
  f.builder.pendingInputs = Builder.prototype.pendingInputs;
  f.builder.answerInput = Builder.prototype.answerInput;
  const runtime = new CamelRun({
    url: "https://camelrun.invalid",
    apiKey: "v1-unused",
    fetch: v2Fetch,
    builderV2: agent => f.builder.v2ForAgent(agent),
  });
  const live = new BuilderHealer(db, f.builder, runtime);

  // 1. Skips when v2 builder has an active run
  activeRunId = "run-busy";
  assert.equal(await live.start(pick), null);
  assert.equal(startedRuns.length, 0);
  activeRunId = null;

  // 2. Skips when v2 builder has a pending input
  pendingInputs = [{ id: "in-old", toolCallId: "tc-0", kind: "question", prompt: { question: "hi?" }, status: "pending", expiresAt: Date.now() + 60_000 }];
  assert.equal(await live.start(pick), null);
  assert.equal(startedRuns.length, 0);
  pendingInputs = [];

  // 3. Starts heal turn on idle v2 builder
  const id = await live.start(pick);
  assert.ok(id);
  assert.equal(startedRuns.length, 1);
  const requestId = startedRuns[0]!.idempotencyKey;

  // 4. Unrelated approval on v2 (without detail.source) is declined; target publish_bot is accepted, keeping same request_id
  pendingInputs = [
    { id: "in-rollback", toolCallId: "tc-1", kind: "approval", prompt: { tool: "camel_bots__rollback_bot", args: { bot: "b-heal" } }, status: "pending", expiresAt: Date.now() + 60_000 },
    { id: "in-publish", toolCallId: "tc-2", kind: "approval", prompt: { tool: "camel_bots__publish_bot", args: { bot: "b-heal" } }, status: "pending", expiresAt: Date.now() + 60_000 },
  ];
  lastRun = { ...lastRun, status: "input_required", inputs: pendingInputs, usage: { costUsd: 0.1 } };
  runsByKey.set(requestId, lastRun);
  runsById.set(lastRun.id, lastRun);

  await live.reconcile();
  assert.deepEqual(answeredInputs, [
    { id: "in-rollback", approved: false, actor: "owner" },
    { id: "in-publish", approved: true, actor: "owner" },
  ]);
  const afterApproval = (await db.query("select state, request_id, cost_usd, request_cost_usd from heal_attempts where id = $1", [id])).rows[0];
  assert.equal(afterApproval.state, "prompted");
  assert.equal(afterApproval.request_id, requestId, "v2 keeps the same idempotencyKey after answering input");
  assert.equal(Number(afterApproval.cost_usd), 0.1);
  assert.equal(Number(afterApproval.request_cost_usd), 0.1);

  // 5. Resolving native v2 run.id -> idempotencyKey matches healPublishAttempt & recordHealPublish
  const resolvedKey = await (f.builder as any).healRequestId(
    { tenant: "tenant-v2", agent: "v2-owner", subject: "owner", user: "owner", requestId: "run-v2-1", context: { builder: "user" } },
    { owner: "owner", agent: "builder-owner", v2: true },
    "b-heal",
  );
  assert.equal(resolvedKey, requestId);
  const matched = await healPublishAttempt(db, "builder-owner", resolvedKey, "b-heal");
  assert.equal(matched?.id, id);
  await db.query("insert into bot_versions (bot, version, script, manifest, parent_version) values ('b-heal', 2, '', '{}', 1)");
  await recordHealPublish(db, "builder-owner", resolvedKey, "b-heal", 2);

  // 6. Resumed v2 run completes with cumulative cost 0.30 -> cost_usd is 0.30 (not 0.40!) and traffic verifies fixed
  lastRun = { ...lastRun, status: "completed", text: 'Fixed; say "undo" to roll back.', usage: { costUsd: 0.3 } };
  runsByKey.set(requestId, lastRun);
  runsById.set(lastRun.id, lastRun);
  await live.reconcile();
  const published = (await db.query("select state, fixed_version, cost_usd, finished_at from heal_attempts where id = $1", [id])).rows[0];
  assert.equal(published.state, "published");
  assert.equal(published.fixed_version, 2);
  assert.equal(Number(published.cost_usd), 0.3);
  assert.ok(published.finished_at);

  await db.query("update heal_attempts set finished_at = now() - interval '2 hours' where id = $1", [id]);
  await db.query("insert into bot_events (bot, version, kind, name, ok, wall_ms, node) values ('b-heal', 2, 'command', 'hello', true, 1, 'test')");
  await live.reconcile();
  assert.equal((await db.query("select state from heal_attempts where id = $1", [id])).rows[0].state, "fixed");
});

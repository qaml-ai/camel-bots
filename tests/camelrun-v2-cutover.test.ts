// Phase 3C verification: CamelRun v2 cutover across CamelRun client, setupTriage, PromptCategorizer,
// opsCamelRun builderV2 history delegation, and local credit checks on voice-v2.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CamelRun } from "../src/app/camelrun.ts";
import { BUILDER_V2_RUNTIME, BuilderV2 } from "../src/app/builder-v2.ts";
import { setupTriage } from "../src/ops/triage-agent.ts";
import { VoiceService } from "../src/app/voice-v2/service.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { testDatabase } from "./storage-helpers.ts";

test("CamelRun routes all runtime operations to /v2/* with v2 tenant credentials and zero /v1/* calls", async () => {
  const seen: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const raw = typeof init?.body === "string" ? init.body : undefined;
    seen.push({ method, url, auth: headers.get("authorization"), body: raw ? JSON.parse(raw) : undefined });
    const path = new URL(url).pathname;
    if (path === "/v2/me") return Response.json({ tenantId: "t_v2", tenant: "t_v2" });
    if (path === "/v2/models") return Response.json([{ id: "anthropic/claude-sonnet-5-5", available: true }]);
    if (path === "/v2/usage") return Response.json({ days: [{ day: "2026-11-21", model: "openai/gpt-6", kind: "response", cost: 1.25 }] });
    if (path === "/v2/billing") return Response.json({ balanceUsd: 42, monthlyCapUsd: 100, busyAgents: { busy: 3, limit: 50 } });
    if (path === "/v2/voices/search") return Response.json({ voices: [{ provider: "elevenlabs", id: "v1", name: "Nova", description: null, labels: {}, previewUrl: null, category: null, publicOwnerId: null }] });
    if (path === "/v2/moderations/images") return Response.json({ id: "mod_1", model: "omni-moderation-latest", flagged: false, categories: {}, category_scores: {} });
    if (path === "/v2/speech") {
      const wav = new Uint8Array(64);
      return new Response(wav, { status: 200, headers: { "content-type": "audio/wav" } });
    }
    if (path === "/v2/agents/agt_1/runs" && method === "POST") {
      return Response.json({ id: "run_1", idempotencyKey: "req_1", agentId: "agt_1", status: "queued" });
    }
    if (path === "/v2/agents/agt_1/runs/req_1" && method === "GET") {
      return Response.json({ id: "run_1", idempotencyKey: "req_1", agentId: "agt_1", status: "completed", text: "ok", usage: { costUsd: 0.02 } });
    }
    if (path === "/v2/agents/agt_1/history" && method === "GET") {
      return Response.json({
        messages: [{ seq: 1, role: "user", createdAt: 1000, content: { text: "hello" } }, { seq: 2, role: "assistant", createdAt: 1001, content: { text: "hi" } }],
        nextBefore: null,
      });
    }
    if (path === "/v2/agents/agt_1" && method === "GET") return Response.json({ id: "agt_1", spendLimitUsd: 5 });
    if (path === "/v2/agents/agt_1/spend-limit" && method === "PATCH") return Response.json({ id: "agt_1", spendLimitUsd: 10 });
    if (path === "/v2/agents/agt_1/abort" && method === "POST") return Response.json({ aborted: true });
    if (path === "/v2/agents/agt_1" && method === "DELETE") return Response.json({ deleted: true });
    return new Response("not found", { status: 404 });
  };

  const client = new CamelRun({
    url: "https://legacy-v1.invalid",
    apiKey: "legacy-key",
    v2: { tenantId: "t_v2", apiKey: "v2-secret-key" },
    fetch: fetcher,
  });

  assert.equal(await client.tenant(), "t_v2");
  assert.equal((await client.models()).length, 1);
  assert.equal((await client.usage(7))[0]!.cost, 1.25);
  assert.deepEqual(await client.busyAgents(), { busy: 3, limit: 50 });
  assert.equal((await client.searchVoices({ provider: "elevenlabs", q: "nova" })).voices[0]!.id, "v1");
  const mod = await client.moderateImage(new Uint8Array([1, 2, 3]), "image/png", AbortSignal.timeout(5_000)) as { flagged: boolean };
  assert.equal(mod.flagged, false);
  const spoken = await client.speech({ text: "hello world", voice: "alloy" });
  assert.equal(spoken.contentType, "audio/wav");
  await spoken.audio.cancel();
  const promptRec = await client.prompt("agt_1", { text: "hi", requestId: "req_1", spendLimit: { usd: 0.5 } });
  assert.equal(promptRec.state, "running");
  const reqRec = await client.request("agt_1", "req_1", 0);
  assert.equal(reqRec.outcome?.result?.reply, "ok");
  const page = await client.history("agt_1", 20);
  assert.equal(page?.entries.length, 2);
  assert.equal(page?.entries[0]!.message.content, "hello");
  await client.setSpendLimit("agt_1", 10);
  await client.abort("agt_1");
  await client.deleteAgent("agt_1");

  assert.ok(seen.length >= 13);
  for (const call of seen) {
    assert.ok(new URL(call.url).pathname.startsWith("/v2/"), `Expected /v2/ path, got ${call.url}`);
    assert.equal(call.auth, "Bearer v2-secret-key");
    assert.ok(call.url.startsWith(BUILDER_V2_RUNTIME.replace(/\/v2$/, "")));
  }

  // Retired v1 end-user credit calls refuse cleanly with 410.
  await assert.rejects(() => client.endUser("u1", ["builder"]), (error: any) => error.status === 410 && error.code === "end_user_credits_retired");
});

test("CamelRun.history delegates through builderV2 for /ops/builder/<user>", async () => {
  const seen: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    seen.push(url);
    return Response.json({
      messages: [
        { seq: 1, role: "user", createdAt: 1000, content: { text: "make a ping bot" } },
        { seq: 2, role: "assistant", createdAt: 2000, content: { text: "working on it" } },
      ],
      nextBefore: null,
    });
  };
  const v2 = new BuilderV2({ owner: "u1", tenantId: "t_v2", apiKey: "v2-key", agentId: "agt_builder_1", legacyAgentId: "client_old_1" }, fetcher);
  const opsCamelRun = new CamelRun({
    url: "https://legacy.invalid",
    apiKey: "legacy-key",
    v2: { tenantId: "t_v2", apiKey: "v2-key" },
    builderV2: async agent => agent === "client_old_1" ? v2 : undefined,
    fetch: fetcher,
  });

  const page = await opsCamelRun.history("client_old_1", 50);
  assert.equal(page?.entries.length, 2);
  assert.equal(seen.length, 1);
  assert.ok(seen[0]!.includes("/v2/agents/agt_builder_1/history"));
});

test("setupTriage provisions definitions, agents, spend limits, and schedules over /v2/* idempotently", async () => {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const defs = new Map<string, any>();
  const agents = new Map<string, any>();
  let schedules: Array<{ id: string; prompt: string; intervalSeconds: number }> = [];
  let schedSeq = 1;

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body });

    if (method === "GET" && url.pathname === "/v2/me") return Response.json({ tenantId: "tenant_v2", tenant: "tenant_v2" });
    const defMatch = /^\/v2\/definitions\/([^/]+)$/.exec(url.pathname);
    if (defMatch) {
      const slug = decodeURIComponent(defMatch[1]!);
      if (method === "GET") return defs.has(slug) ? Response.json(defs.get(slug)) : new Response("not found", { status: 404 });
      if (method === "PUT") {
        const prev = defs.get(slug);
        const rev = prev ? prev.revision + (JSON.stringify(prev.body) === JSON.stringify(body) ? 0 : 1) : 1;
        const stored = { slug, id: slug, revision: rev, ...body, body };
        defs.set(slug, stored);
        return Response.json(stored);
      }
    }
    const agtMatch = /^\/v2\/agents\/([^/]+)$/.exec(url.pathname);
    if (agtMatch) {
      const key = decodeURIComponent(agtMatch[1]!);
      if (method === "GET") return agents.has(key) ? Response.json(agents.get(key)) : new Response("not found", { status: 404 });
      if (method === "PUT") {
        const existing = agents.get(key);
        const stored = existing
          ? { ...existing, definition: body.definition }
          : { id: `agt_${key}`, key, definition: body.definition, spendLimitUsd: body.spendLimitUsd ?? 0 };
        agents.set(key, stored);
        return Response.json(stored);
      }
    }
    const spendMatch = /^\/v2\/agents\/([^/]+)\/spend-limit$/.exec(url.pathname);
    if (spendMatch && method === "PATCH") {
      const target = [...agents.values()].find(a => a.id === decodeURIComponent(spendMatch[1]!));
      if (!target) return new Response("not found", { status: 404 });
      target.spendLimitUsd = body.spendLimitUsd;
      return Response.json({ id: target.id, spendLimitUsd: target.spendLimitUsd });
    }
    const schedMatch = /^\/v2\/agents\/([^/]+)\/schedules(?:\/([^/]+))?$/.exec(url.pathname);
    if (schedMatch) {
      if (method === "GET") return Response.json({ schedules });
      if (method === "POST") {
        const created = { id: `sch_${schedSeq++}`, prompt: body.prompt, intervalSeconds: body.intervalSeconds };
        schedules.push(created);
        return Response.json(created, { status: 201 });
      }
      if (method === "DELETE") {
        schedules = schedules.filter(s => s.id !== schedMatch[2]);
        return Response.json({ deleted: true });
      }
    }
    return new Response("not found", { status: 404 });
  };

  const opts = { camelRun: { url: "https://api.camel.run", apiKey: "v2-key", fetch: fetcher }, publicUrl: "https://staging.bots.camelai.com" };
  const first = await setupTriage(opts);
  assert.equal(first.tenant, "tenant_v2");
  assert.equal(first.agent.created, true);
  assert.equal(first.agent.spendLimit, "set");
  assert.deepEqual(first.schedules.map(s => s.did), ["created", "created", "created"]);

  const second = await setupTriage(opts);
  assert.equal(second.agent.created, false);
  assert.equal(second.agent.spendLimit, "kept");
  assert.deepEqual(second.schedules.map(s => s.did), ["kept", "kept", "kept"]);

  for (const call of calls) assert.ok(call.path.startsWith("/v2/"), `Expected /v2/ path, got ${call.path}`);
});

test("VoiceService.joinGateway refuses call start when local end-user credits are exhausted", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const owner = "777000000000000001";
  const bot = "b_voice_credit_test";
  await db.query("insert into users (id, name) values ($1, 'Voice Owner') on conflict do nothing", [owner]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'VoiceBot') on conflict do nothing", [bot]);
  await db.query("insert into app_bots (bot, owner, voice_v2) values ($1, $2, true) on conflict do nothing", [bot, owner]);

  const credits = new EndUserCredits({
    db,
    camelRun: { url: "https://api.camel.run", apiKey: "unused" },
    builderDailyUsd: 2,
    botDailyUsd: 0.1,
    decideDailyUsd: 0.1,
    triageDailyUsd: 10,
    local: true,
  });
  await credits.configure();
  // Exhaust today's bot allowance completely.
  await credits.debit(owner, `bot:${bot}`, 0.1, "voice-test-exhaust");

  let createCallCalled = false;
  const service = new VoiceService({
    db,
    node: "test-node",
    internalSecret: "secret",
    directory: {} as never,
    restOf: async () => ({}) as never,
    released: async () => null,
    accept: async () => true,
    credits,
    camelRun: { createVoiceCall: async () => { createCallCalled = true; return { id: "vc_1" }; } } as never,
    objects: {} as never,
    outbound: {} as never,
  });

  await assert.rejects(
    () => service.joinGateway(
      { botUserId: "999", rest: {} as never, command: () => true } as never,
      {
        op: "join",
        app: "app1",
        guild: "111222333444555666",
        bot,
        channel: "222333444555666777",
        speak: true,
        subject: owner,
        bucket: `bot:${bot}`,
        realtime: { agent: "agt_voice_1" },
        options: { voice: "alloy" },
      } as never,
      "Joining voice",
    ),
    /today's AI budget/i,
  );
  assert.equal(createCallCalled, false, "must refuse before creating a CamelRun voice session");
});

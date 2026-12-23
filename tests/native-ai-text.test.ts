import assert from "node:assert/strict";
import { test } from "node:test";
import { AI_TOO_SLOW, CamelRunAi, HEAL_BUDGET_USED, previewSpent } from "../src/app/ai.ts";
import { migrate } from "../src/db.ts";
import { testDatabase } from "./storage-helpers.ts";

test("ctx.ai routes live, preview, heal, image, audio, and other-model calls to v2, meters them, and never replays failed POSTs", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  await db.query("insert into users (id, name) values ('preview', 'Preview')");
  const calls: Array<{ method: string; path: string; authorization: string | null; body: Record<string, unknown> | null }> = [];
  const keys: string[] = [];
  let nativeFailure = false;
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET" && url.href === "https://fixture.invalid/image.png") {
      calls.push({ method: "GET", path, authorization: request.headers.get("authorization"), body: null });
      return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } });
    }
    if (request.method === "GET" && url.href === "https://cdn.discordapp.com/attachments/1/2/voice.ogg") {
      return new Response(new Uint8Array([79, 103, 103, 83]), { status: 200, headers: { "content-type": "audio/ogg" } });
    }
    if (path === "/v2/transcriptions") {
      calls.push({ method: request.method, path, authorization: request.headers.get("authorization"), body: null });
      return Response.json({ text: "Hello from voice", language: "en", durationSeconds: 12, costUsd: 0.01 });
    }
    const body = await request.json() as Record<string, unknown>;
    calls.push({ method: request.method, path, authorization: request.headers.get("authorization"), body });
    if (path === "/v2/runs/text") {
      const key = request.headers.get("idempotency-key");
      assert.ok(key && /[0-9a-f-]{36}/.test(key));
      keys.push(key);
      if (nativeFailure) return Response.json({ error: { message: "served by another node" } }, { status: 503 });
      return Response.json({ text: '{"ok":true}', output: { ok: true }, usage: { costUsd: 0.25 }, error: null });
    }
    return Response.json({ id: "run_fixture", status: "completed", text: "old", usage: { costUsd: 0.05 }, error: null });
  };
  const options = { db, url: "https://legacy.invalid", apiKey: "legacy-key", dailyUsd: 1,
    nativeTextApiKey: "native-key", model: "azure/gpt-6.1-terra", fallbackModel: "azure/gpt-6-luna",
    fetch: fetcher };
  const ai = new CamelRunAi(options);

  // Live Terra call includes the configured model and meters to bot_ai_spend.
  assert.deepEqual(await ai.run("bot", { messages: [
    { role: "user", content: "one" }, { role: "assistant", content: "two" },
  ], system: "Be brief", json: true }), { text: '{"ok":true}', json: { ok: true } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { method: "POST", path: "/v2/runs/text", authorization: "Bearer native-key", body: {
    model: "azure/gpt-6.1-terra",
    input: "User: one\n\nAssistant: two", instructions: "Be brief",
    outputSchema: { type: "object", additionalProperties: true }, timeoutMs: 25000,
  } });
  assert.equal(Number((await db.query("select usd from bot_ai_spend where bot = 'bot'")).rows[0].usd), 0.25);

  // Out-of-credit bot refused before calling v2.
  await db.query("insert into bot_credit_out (bot, subject, day) values ('blocked', 'bot:blocked', (now() at time zone 'utc')::date)");
  await assert.rejects(ai.run("blocked", { prompt: "refused here" }), { limit: "day" });
  assert.equal(calls.length, 1);

  // retryHandoffs never replays a failed POST (without fallbackModel: 1 POST; with fallbackModel: primary + 1 fallback, distinct keys).
  nativeFailure = true;
  const noFallback = new CamelRunAi({ ...options, fallbackModel: undefined });
  await assert.rejects(noFallback.run("bot", { prompt: "refused in v2" }), /AI request failed/);
  assert.deepEqual(calls.slice(1).map(call => call.path), ["/v2/runs/text"]);
  assert.equal(new Set(keys).size, 2);

  await assert.rejects(ai.run("bot", { prompt: "refused in v2 with fallback" }), /AI request failed/);
  assert.deepEqual(calls.slice(2).map(call => ({ path: call.path, model: call.body?.model })), [
    { path: "/v2/runs/text", model: "azure/gpt-6.1-terra" },
    { path: "/v2/runs/text", model: "azure/gpt-6-luna" },
  ]);
  assert.equal(new Set(keys).size, 4);
  assert.equal(Number((await db.query("select usd from bot_ai_spend where bot = 'bot'")).rows[0].usd), 0.25);
  nativeFailure = false;

  // Preview call routes to v2, records builder_preview_spend and spent callback, never touches bot_ai_spend.
  const previewHeard: number[] = [];
  await ai.run({ bot: "bot", preview: { owner: "preview" }, spent: usd => previewHeard.push(usd) }, { prompt: "preview" });
  assert.deepEqual(calls.at(-1), {
    method: "POST", path: "/v2/runs/text", authorization: "Bearer native-key",
    body: { model: "azure/gpt-6.1-terra", input: "preview", timeoutMs: 25000 },
  });
  assert.deepEqual(previewHeard, [0.25]);
  assert.equal(await previewSpent(db, "preview"), 0.25);
  assert.equal(Number((await db.query("select usd from bot_ai_spend where bot = 'bot'")).rows[0].usd), 0.25);

  // Heal call routes to v2, reports spend, and refuses when budget is exhausted.
  const healHeard: number[] = [];
  await ai.run({ bot: "bot", heal: { left: () => 0.5 }, spent: usd => healHeard.push(usd) }, { prompt: "heal" });
  assert.deepEqual(calls.at(-1), {
    method: "POST", path: "/v2/runs/text", authorization: "Bearer native-key",
    body: { model: "azure/gpt-6.1-terra", input: "heal", timeoutMs: 25000 },
  });
  assert.deepEqual(healHeard, [0.25]);
  await assert.rejects(ai.run({ bot: "bot", heal: { left: () => 0 } }, { prompt: "heal empty" }), { message: HEAL_BUDGET_USED });

  // Image attachments (both inline bytes and URL attachments) route to v2 as base64 { mediaType, data }.
  const beforeImages = calls.length;
  await ai.run("bot", {
    prompt: "photo",
    images: [
      { data: new Uint8Array([1, 2, 3]), name: "inline.png", contentType: "image/png" },
      { url: "https://fixture.invalid/image.png", name: "image-1.png" },
    ],
  });
  assert.equal(calls[beforeImages].method, "GET");
  assert.equal(calls[beforeImages].path, "/image.png");
  assert.deepEqual(calls[beforeImages + 1], {
    method: "POST", path: "/v2/runs/text", authorization: "Bearer native-key",
    body: {
      input: "photo",
      model: "azure/gpt-6.1-terra", timeoutMs: 25000,
      images: [
        { mediaType: "image/png", data: Buffer.from([1, 2, 3]).toString("base64") },
        { mediaType: "image/png", data: Buffer.from([137, 80, 78, 71]).toString("base64") },
      ],
    },
  });

  // Audio transcript ctx.ai transcribes via v2 and routes the combined prompt to v2.
  const beforeAudio = calls.length;
  await ai.run("bot", { prompt: "Summarize", audio: [{ url: "https://cdn.discordapp.com/attachments/1/2/voice.ogg", name: "voice.ogg" }] });
  assert.equal(calls[beforeAudio].path, "/v2/transcriptions");
  assert.deepEqual(calls[beforeAudio + 1], {
    method: "POST", path: "/v2/runs/text", authorization: "Bearer native-key",
    body: {
      input: "[Audio voice.ogg (0:12, en), transcript:\nHello from voice\n]\n\nSummarize",
      model: "azure/gpt-6.1-terra", timeoutMs: 25000,
    },
  });

  // Explicit non-default model routes to v2 with `model` in body, and timeoutMs > 60000 is clamped to 60000.
  await new CamelRunAi({ ...options, model: "azure/gpt-6-luna", timeoutMs: 90_000 }).run("bot", { prompt: "other model" });
  assert.deepEqual(calls.at(-1), {
    method: "POST", path: "/v2/runs/text", authorization: "Bearer native-key",
    body: { input: "other model", timeoutMs: 60000, model: "azure/gpt-6-luna" },
  });

  // Without nativeTextApiKey, calls still route to /v2/runs/text using apiKey.
  await new CamelRunAi({ ...options, nativeTextApiKey: undefined }).run("bot", { prompt: "fallback key" });
  assert.deepEqual([calls.at(-1)!.path, calls.at(-1)!.authorization], ["/v2/runs/text", "Bearer legacy-key"]);
});

test("ctx.ai retries on fallback model via v2 /v2/runs/text when primary fails with a retryable error", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  const calls: Array<{ path: string; body: Record<string, unknown>; key: string | null }> = [];
  const replies: Array<{ status: number; body: Record<string, unknown> }> = [
    { status: 503, body: { error: { message: "provider overloaded" } } },
    { status: 200, body: { text: "fallback ok", usage: { costUsd: 0.12 }, error: null } },
    { status: 200, body: { text: "", usage: { costUsd: 0.03 }, error: { code: "model_error", message: "429 Too Many Requests" } } },
    { status: 200, body: { text: '{"ok":true}', output: { ok: true }, usage: { costUsd: 0.07 }, error: null } },
  ];
  const ai = new CamelRunAi({
    db, url: "https://legacy.invalid", apiKey: "legacy-key", dailyUsd: 1,
    nativeTextApiKey: "native-key", model: "azure/gpt-6-luna", fallbackModel: "azure/gpt-6.1-terra",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const body = await request.json() as Record<string, unknown>;
      calls.push({ path: new URL(request.url).pathname, body, key: request.headers.get("idempotency-key") });
      const reply = replies.shift()!;
      return Response.json(reply.body, { status: reply.status });
    },
  });

  const errors = console.error;
  console.error = () => {};
  try {
    // 503 on primary -> fallback model succeeds on /v2/runs/text.
    assert.deepEqual(await ai.run("bot", { prompt: "hello" }), { text: "fallback ok" });
    // Retryable model_error on primary -> fallback model succeeds with JSON mode; both costs recorded.
    assert.deepEqual(await ai.run("bot", { prompt: "json please", json: true }), { text: '{"ok":true}', json: { ok: true } });
  } finally {
    console.error = errors;
  }

  assert.deepEqual(calls.map(c => ({ path: c.path, model: c.body.model })), [
    { path: "/v2/runs/text", model: "azure/gpt-6-luna" },
    { path: "/v2/runs/text", model: "azure/gpt-6.1-terra" },
    { path: "/v2/runs/text", model: "azure/gpt-6-luna" },
    { path: "/v2/runs/text", model: "azure/gpt-6.1-terra" },
  ]);
  assert.equal(new Set(calls.map(c => c.key)).size, 4);
  assert.ok(Math.abs(Number((await db.query("select usd from bot_ai_spend where bot = 'bot'")).rows[0].usd) - 0.22) < 1e-9);
});

test("ctx.ai bounds a native request and its response body by the original deadline", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  let sent = 0;
  const ai = new CamelRunAi({
    db, url: "https://legacy.invalid", apiKey: "legacy-key", dailyUsd: 1, nativeTextApiKey: "native-key",
    model: "azure/gpt-6.1-terra", fallbackModel: "azure/gpt-6-luna",
    fetch: async input => {
      assert.ok(input instanceof Request);
      assert.equal(new URL(input.url).pathname, "/v2/runs/text");
      assert.equal((await input.json() as { timeoutMs: number }).timeoutMs, 1_000);
      sent++;
      return new Response(new ReadableStream({ start(controller) {
        const timer = setTimeout(() => controller.error(new Error("The native deadline did not abort")), 2_000);
        input.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          controller.error(input.signal.reason);
        }, { once: true });
      } }));
    },
  });
  await assert.rejects(ai.run("bot", { prompt: "slow" }, { deadline: Date.now() + 1_800 }), { message: AI_TOO_SLOW });
  assert.equal(sent, 1);
  assert.equal((await db.query("select count(*)::int as count from bot_ai_spend")).rows[0].count, 0);
});

test("ctx.ai uses Workers-compatible redirect: manual and rejects 3xx redirects", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  const redirects: string[] = [];
  const ai = new CamelRunAi({
    db, url: "https://legacy.invalid", apiKey: "legacy-key", dailyUsd: 1, nativeTextApiKey: "native-key",
    model: "azure/gpt-6.1-terra",
    fetch: async (input, init) => {
      const redirect = input instanceof Request ? input.redirect : init?.redirect;
      redirects.push(String(redirect));
      return new Response(null, { status: 302, headers: { location: "https://evil.invalid/" } });
    },
  });
  const errors = console.error;
  console.error = () => {};
  try {
    await assert.rejects(ai.run("bot", { prompt: "redirect test" }), /AI request failed/);
  } finally {
    console.error = errors;
  }
  assert.deepEqual(redirects, ["manual"]);
});

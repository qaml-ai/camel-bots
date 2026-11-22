import assert from "node:assert/strict";
import { test } from "node:test";
import { AI_TOO_SLOW, CamelRunAi } from "../src/app/ai.ts";
import { retryHandoffs } from "../src/app/camelrun.ts";
import { migrate } from "../src/db.ts";
import { testDatabase } from "./storage-helpers.ts";

test("ctx.ai moves only eligible text to v2, meters it, and never replays failed POSTs", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await migrate(db);
  await db.query("insert into users (id, name) values ('preview', 'Preview')");
  const calls: Array<{ path: string; authorization: string | null; body: Record<string, unknown> }> = [];
  const keys: string[] = [];
  let nativeFailure = false;
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const body = await request.json() as Record<string, unknown>;
    calls.push({ path, authorization: request.headers.get("authorization"), body });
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
    fetch: retryHandoffs(fetcher, { baseMs: 1 }) };
  const ai = new CamelRunAi(options);
  assert.deepEqual(await ai.run("bot", { messages: [
    { role: "user", content: "one" }, { role: "assistant", content: "two" },
  ], system: "Be brief", json: true }), { text: '{"ok":true}', json: { ok: true } });
  assert.deepEqual(calls, [{ path: "/v2/runs/text", authorization: "Bearer native-key", body: {
    input: "User: one\n\nAssistant: two", instructions: "Be brief",
    outputSchema: { type: "object", additionalProperties: true }, timeoutMs: 25000,
  } }]);
  assert.equal(Number((await db.query("select usd from bot_ai_spend where bot = 'bot'")).rows[0].usd), 0.25);

  await db.query("insert into bot_credit_out (bot, subject, day) values ('blocked', 'bot:blocked', (now() at time zone 'utc')::date)");
  await assert.rejects(ai.run("blocked", { prompt: "refused here" }), { limit: "day" });
  assert.equal(calls.length, 1);

  nativeFailure = true;
  await assert.rejects(ai.run("bot", { prompt: "refused in v2" }), /AI request failed/);
  assert.deepEqual(calls.map(call => call.path), ["/v2/runs/text", "/v2/runs/text"]);
  assert.equal(new Set(keys).size, 2);
  assert.equal(Number((await db.query("select usd from bot_ai_spend where bot = 'bot'")).rows[0].usd), 0.25);

  await ai.run({ bot: "bot", preview: { owner: "preview" } }, { prompt: "preview" });
  await ai.run("bot", { prompt: "photo", images: [{ url: "https://fixture.invalid/image.png", name: "image-1.png" }] });
  await new CamelRunAi({ ...options, model: "azure/gpt-6-luna" }).run("bot", { prompt: "other model" });
  await new CamelRunAi({ ...options, nativeTextApiKey: undefined }).run("bot", { prompt: "disabled" });
  assert.deepEqual(calls.slice(2).map(call => [call.path, call.authorization]), Array(4).fill(["/v1/runs", "Bearer legacy-key"]));
  assert.deepEqual(calls[3].body.input, [
    { type: "text", text: "photo" }, { type: "file", url: "https://fixture.invalid/image.png", name: "image-1.png", contentType: "image/png" },
  ]);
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

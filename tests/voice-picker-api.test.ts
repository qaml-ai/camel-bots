// A bot's voice (src/shared/voices.ts, migrations/097): its Voice setting through the web API (camel-builder's
// update_bot: tests/builder-tools.test.ts), and a voice's preview (POST /api/bots/:id/voice/preview): its owner's only, a short line, camelRun's
// POST /v1/speech in that voice on the owner's camel-builder day, never cached, 30 an hour. A real node on Postgres,
// Discord faked at its HTTP boundary, camelRun at its API (tests/camelrun.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { DEFAULT_VOICE, VOICE_PREVIEW_LIMITS, botVoice } from "../src/shared/voices.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";

test("a bot's voice: its setting, and previews: its owner's, a short line, in that voice, 30 an hour", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new V8Exec({ prespawn: 1 });
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  discord.handler = async req => {
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds" && user) return { body: [] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const db = pool();
  node = await createNode({
    node: "voice-picker-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    voice: { webhookSecret: `whsec_${Buffer.from("voice picker").toString("base64")}` },
  });
  const base = node.url;
  const signIn = async (user: keyof typeof USERS) => {
    const state = new URL((await fetch(`${base}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
    return (await fetch(`${base}/auth/discord/callback?code=${user}:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
  };
  const [ana, bo] = [await signIn("ana"), await signIn("bo")];
  const send = (cookie: string | null, method: string, path: string, json?: unknown) => fetch(`${base}${path}`, {
    method, headers: { ...(cookie ? { cookie } : {}), ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  const api = async (cookie: string | null, method: string, path: string, json?: unknown) => {
    const response = await send(cookie, method, path, json);
    return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? await response.json() : await response.arrayBuffer() as any };
  };

  // A new bot speaks in the default voice; its owner picks another, which the list and the bot show.
  const made = await api(ana, "POST", "/api/bots", { name: "mochi-bot", description: "Talks" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const bot = made.body.id as string;
  assert.equal(made.body.voice, DEFAULT_VOICE);
  const picked = await api(ana, "PATCH", `/api/bots/${bot}`, { voice: "george" });
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  assert.equal(picked.body.voice, "george");
  assert.equal((await api(ana, "GET", "/api/bots")).body.find((entry: { id: string }) => entry.id === bot).voice, "george");
  assert.equal((await db.query("select voice from app_bots where bot = $1", [bot])).rows[0].voice, "george");
  // Only a voice of the list; another change leaves it as it is; someone else's bot isn't found.
  const unknown = await api(ana, "PATCH", `/api/bots/${bot}`, { voice: "darth" });
  assert.deepEqual([unknown.status, unknown.body.error.code], [400, "invalid_request"]);
  assert.match(unknown.body.error.message, /voice: one of rachel, aria/);
  assert.equal((await api(ana, "PATCH", `/api/bots/${bot}`, { description: "Talks a lot" })).body.voice, "george");
  assert.equal((await api(bo, "PATCH", `/api/bots/${bot}`, { voice: "aria" })).status, 404);
  // Realtime voice (beta): off for a new bot, its owner's switch, and only a boolean.
  assert.equal(made.body.realtimeVoice, false);
  const realtime = await api(ana, "PATCH", `/api/bots/${bot}`, { realtimeVoice: true });
  assert.equal(realtime.status, 200, JSON.stringify(realtime.body));
  assert.equal(realtime.body.realtimeVoice, true);
  assert.equal((await db.query("select realtime_voice from app_bots where bot = $1", [bot])).rows[0].realtime_voice, true);
  assert.equal((await api(ana, "PATCH", `/api/bots/${bot}`, { description: "Talks fast" })).body.realtimeVoice, true, "another change leaves it on");
  assert.equal((await api(ana, "PATCH", `/api/bots/${bot}`, { realtimeVoice: "yes" })).status, 400);
  assert.equal((await api(bo, "PATCH", `/api/bots/${bot}`, { realtimeVoice: false })).status, 404);
  assert.equal((await api(ana, "PATCH", `/api/bots/${bot}`, { realtimeVoice: false })).body.realtimeVoice, false);
  // A voice dropped from the list since reads as the default.
  await db.query("update app_bots set voice = 'gone' where bot = $1", [bot]);
  assert.equal((await api(ana, "GET", `/api/bots/${bot}`)).body.voice, DEFAULT_VOICE);
  await db.query("update app_bots set voice = 'george' where bot = $1", [bot]);

  // A preview: WAV as camelRun made it, never cached, from the owner's camel-builder day, in George's voice for each
  // provider (ElevenLabs first, OpenAI's fable for the fallback), saying a line with the bot's name.
  const speeches = () => camelRun.calls.filter(call => call.method === "POST" && call.path === "/v1/speech");
  const heard = await send(ana, "POST", `/api/bots/${bot}/voice/preview`, { voice: "george" });
  assert.equal(heard.status, 200);
  assert.equal(heard.headers.get("content-type"), "audio/wav");
  assert.equal(heard.headers.get("cache-control"), "no-store");
  assert.equal(Buffer.from(await heard.arrayBuffer()).subarray(0, 4).toString(), "RIFF");
  const george = botVoice("george")!;
  assert.deepEqual(speeches().at(-1)!.body, {
    format: "wav", text: "Hi, I'm mochi bot. This is how I sound in a voice call.", voice: "fable",
    speech: { voices: { elevenlabs: george.elevenlabs, openai: "fable" } }, subject: USERS.ana.id, bucket: "builder", context: { bot, preview: true },
  });
  // Its own line, trimmed; any voice of the list, not only the bot's.
  assert.equal((await send(ana, "POST", `/api/bots/${bot}/voice/preview`, { voice: "aria", text: "  Roll for initiative!  " })).status, 200);
  assert.deepEqual([speeches().at(-1)!.body.text, speeches().at(-1)!.body.voice], ["Roll for initiative!", "coral"]);

  // Refused before camelRun is asked: signed out, someone else's bot, a voice not in the list, a line over 120.
  const asked = speeches().length;
  assert.equal((await api(null, "POST", `/api/bots/${bot}/voice/preview`, { voice: "george" })).status, 401);
  assert.equal((await api(bo, "POST", `/api/bots/${bot}/voice/preview`, { voice: "george" })).status, 404);
  assert.equal((await api(ana, "POST", `/api/bots/${bot}/voice/preview`, { voice: "darth" })).status, 400);
  assert.equal((await api(ana, "POST", `/api/bots/${bot}/voice/preview`, { voice: "george", text: "x".repeat(VOICE_PREVIEW_LIMITS.textChars + 1) })).status, 400);
  assert.equal((await api(ana, "POST", `/api/bots/${bot}/voice/preview`, { voice: "george", text: "x".repeat(VOICE_PREVIEW_LIMITS.textChars) })).status, 200);
  assert.equal(speeches().length, asked + 1);

  // camelRun can't: a 502 that says why (no /v1/speech yet; the builder budget used up).
  camelRun.fail("POST", /^\/v1\/speech$/, 404);
  const missing = await api(ana, "POST", `/api/bots/${bot}/voice/preview`, { voice: "george" });
  assert.deepEqual([missing.status, missing.body.error.code, missing.body.error.message], [502, "voice_preview_failed", "Voice previews aren't available yet"]);
  camelRun.fail("POST", /^\/v1\/speech$/, 402);
  assert.match((await api(ana, "POST", `/api/bots/${bot}/voice/preview`, { voice: "george" })).body.error.message, /camel-builder budget for today is used up/);

  // 30 an hour a user (asked ones count, failed ones too), across their bots; then a 429 that says when.
  const used = Number((await db.query("select count(*)::int as n from voice_previews where owner = $1", [USERS.ana.id])).rows[0].n);
  assert.equal(used, 5);
  for (let n = used; n < VOICE_PREVIEW_LIMITS.perHour; n++) assert.equal((await send(ana, "POST", `/api/bots/${bot}/voice/preview`, { voice: "lily" })).status, 200);
  const limited = await send(ana, "POST", `/api/bots/${bot}/voice/preview`, { voice: "lily" });
  assert.equal(limited.status, 429);
  const refusal = (await limited.json()) as { error: { code: string; retryAfter: number } };
  assert.equal(refusal.error.code, "voice_preview_limit");
  assert.ok(refusal.error.retryAfter > 3_000 && refusal.error.retryAfter <= 3_600, String(refusal.error.retryAfter));
  // Bo's own previews aren't Ana's; an hour on, Ana's come back.
  const bobs = (await api(bo, "POST", "/api/bots", { name: "bobot", description: "Bo's" })).body.id;
  assert.equal((await send(bo, "POST", `/api/bots/${bobs}/voice/preview`, { voice: "rachel" })).status, 200);
  await db.query("update voice_previews set at = at - interval '61 minutes' where owner = $1", [USERS.ana.id]);
  assert.equal((await send(ana, "POST", `/api/bots/${bot}/voice/preview`, { voice: "lily" })).status, 200);
  assert.equal(Number((await db.query("select count(*)::int as n from voice_previews where owner = $1", [USERS.ana.id])).rows[0].n), 1, "older ones are deleted");
});

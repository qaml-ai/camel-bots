// The web app's dictation (POST /api/dictation): for anyone signed in, on the platform (no end user, no bucket, no
// budget), up to a recording's limit, and neither its audio nor its words logged. A real node on Postgres, Discord faked
// at its HTTP boundary, camelRun at its API (tests/camelrun.ts), its transcription answered here.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { DICTATION_LIMITS } from "../src/shared/dictation.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const publicUrl = "https://bots.example";
const SAID = "Welcome new members and give them a role.";

test("dictation: signed in only, on the platform, up to a recording's limit, and nothing logged", { skip, timeout: 120_000 }, async () => {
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
    if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: "token-ana", refresh_token: "refresh-ana", expires_in: 3600 } };
    if (req.path === "/users/@me") return { body: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null } };
    if (req.path === "/users/@me/guilds") return { body: [] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const asked: FormData[] = [];
  let answer: { status: number; body: unknown } = { status: 200, body: { text: SAID, language: "en", durationSeconds: 3, model: "openai/gpt-transcribe", costUsd: 0.000225 } };
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).endsWith("/v1/transcriptions")) return camelRun.fetch(url as string, init);
    asked.push(await new Request(url, init).formData());
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const { pool } = await testDatabase();
  node = await createNode({
    node: "dictation-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: fetcher },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  });
  const cookie = await signInAt(node.url, "ana");
  const send = (body: Uint8Array, headers: Record<string, string> = { cookie, "x-requested-with": "fetch", origin: publicUrl }) =>
    fetch(`${node!.url}/api/dictation`, { method: "POST", body: body as BodyInit, headers: { "content-type": "audio/wav", ...headers } });

  // Past the megabyte other routes take: a recording of a few minutes.
  const audio = new Uint8Array(2 << 20).fill(7);
  const logged: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = (...args) => { logged.push(args.join(" ")); };
  console.error = (...args) => { logged.push(args.join(" ")); };
  let said: Response, failed: Response;
  try {
    said = await send(audio);
    answer = { status: 502, body: { error: `OpenAI failed on "${SAID}"`, code: "TRANSCRIPTION_FAILED" } };
    failed = await send(audio);
  } finally {
    console.log = log;
    console.error = error;
  }
  assert.equal(said.status, 200);
  assert.deepEqual(await said.json(), { text: SAID });
  // Its bytes as they were, and nobody it's charged to: the platform's.
  const form = asked[0]!;
  assert.deepEqual(Buffer.from(await (form.get("file") as Blob).arrayBuffer()), Buffer.from(audio));
  assert.equal(form.get("subject"), null);
  assert.equal(form.get("bucket"), null);
  assert.match(String(form.get("prompt")), /Discord/);

  assert.equal(failed.status, 502);
  const refused = await failed.json() as { error: { code: string; message: string } };
  assert.equal(refused.error.code, "dictation_failed");
  assert.ok(!refused.error.message.includes(SAID));
  // A count, a size and a time; never its words.
  assert.equal(logged.filter(line => line.includes(SAID)).length, 0, logged.join("\n"));
  assert.equal(logged.filter(line => line.includes('"type":"dictation"')).length, 1);
  assert.equal(logged.filter(line => line.includes('"type":"dictation_failed"')).length, 1);

  // Signed out, from another site, empty and too long never reach camelRun.
  const before = asked.length;
  assert.equal((await send(audio, { "x-requested-with": "fetch", origin: publicUrl })).status, 401);
  assert.equal((await send(audio, { cookie, "x-requested-with": "fetch", origin: "https://elsewhere.example" })).status, 403);
  assert.equal((await send(audio, { cookie })).status, 403);
  assert.equal((await send(new Uint8Array(0))).status, 400);
  assert.equal((await send(new Uint8Array(DICTATION_LIMITS.bytes + 1))).status, 413);
  assert.equal(asked.length, before);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { testDatabase } from "./storage-helpers.ts";
import { detect } from "../src/ops/watcher.ts";
import { opsEvent } from "../src/ops/events.ts";
import { ServerCommandWorker } from "../src/discord/server-command-sync.ts";
import { PreviewRuns } from "../src/app/preview-runs.ts";
import { Schedules } from "../src/app/schedules.ts";
import { CamelRunAi } from "../src/app/ai.ts";
import { ElevenLabsPeer } from "../src/app/voice-v2/elevenlabs-peer.ts";
import { sanitizeDiagnostic } from "../src/app/voice-v2/media/diagnostic.ts";
import { BotJourney } from "../src/journey/journey.ts";
import { Erlc } from "../src/app/erlc.ts";
import { ErlcFeed } from "../src/app/erlc-feed.ts";

const { pool } = await testDatabase();
const db = pool();

test("detect() isolates failing checks so one error never blinds the rest of the watcher", async () => {
  await db.query("insert into ops_events (kind, subject, detail) values ('http_5xx', null, '{\"route\":\"/api/x\"}'), ('http_5xx', null, '{\"route\":\"/api/x\"}'), ('http_5xx', null, '{\"route\":\"/api/x\"}'), ('http_5xx', null, '{\"route\":\"/api/x\"}'), ('http_5xx', null, '{\"route\":\"/api/x\"}')");
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args) => errors.push(String(args[0]));
  const wrappedDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (sql: string, params?: unknown[]) => {
          if (typeof sql === "string" && sql.includes("from bot_releases r left join bot_versions v")) {
            return Promise.reject(new Error("canceling statement due to statement timeout"));
          }
          return target.query(sql as never, params as never);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  try {
    const findings = await detect(wrappedDb);
    assert.ok(findings.some(f => f.check === "http_5xx"), "other checks still produce findings when silentBots times out");
    assert.ok(errors.some(line => line.includes("ops_check_failed") && line.includes("silent_bots")));
  } finally {
    console.error = origError;
    await db.query("delete from ops_events where kind = 'http_5xx'");
  }
});

test("ServerCommandWorker and PreviewRuns avoid nextval() and still produce strictly monotonic ids", async () => {
  const queries: string[] = [];
  const spyDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (sql: string, params?: unknown[]) => {
          if (typeof sql === "string") queries.push(sql);
          return target.query(sql as never, params as never);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  await db.query("insert into server_command_syncs (app_id, guild_id, revision, due_at) values ('app1', 'g1', 1, now() - interval '1 second') on conflict (app_id, guild_id) do update set due_at = now() - interval '1 second', attempts = 0");
  const synced: string[] = [];
  const worker = new ServerCommandWorker(spyDb, async (app, guild) => { synced.push(`${app}:${guild}`); });
  assert.equal(await worker.runDue(), 1);
  assert.deepEqual(synced, ["app1:g1"]);
  assert.ok(!queries.some(sql => /nextval\s*\(\s*'server_command_sync_claim'/i.test(sql)), "no nextval for server_command_sync_claim");
  const { rows: [job] } = await db.query("select claim, due_at from server_command_syncs where app_id = 'app1' and guild_id = 'g1'");
  assert.ok(BigInt(job.claim) > 0n);
  assert.equal(job.due_at, null);

  await db.query("insert into users (id, name) values ('u-prev', 'Prev') on conflict do nothing");
  await db.query("insert into discord_bots (bot, name, manifest) values ('b-prev', 'prev', '{}') on conflict do nothing");
  await db.query("insert into app_bots (bot, owner) values ('b-prev', 'u-prev') on conflict do nothing");
  queries.length = 0;
  const runs = new PreviewRuns(spyDb);
  const seq = await runs.start({ bot: "b-prev", owner: "u-prev", actor: "person", code: "draft", request: { kind: "message", content: "hi" } });
  const r0 = await runs.get("b-prev", seq);
  await runs.progress("b-prev", seq, [{ type: "reply", id: "1", message: { content: "working" } }]);
  const r1 = await runs.get("b-prev", seq);
  const r2 = await runs.finish("b-prev", seq, { ok: true, wallMs: 10, logs: [] }, [{ type: "reply", id: "1", message: { content: "done" } }]);
  const r3 = await runs.reset("b-prev", "u-prev", "person");
  assert.ok(r0!.rev > 0 && r1!.rev > r0!.rev && r2.rev > r1!.rev && r3.rev > r2.rev);
  assert.ok(!queries.some(sql => /nextval\s*\(\s*'preview_runs_rev'/i.test(sql)), "no nextval for preview_runs_rev");
  await db.query("delete from preview_runs where bot = 'b-prev'; delete from server_command_syncs where app_id = 'app1' and guild_id = 'g1'");
});

test("ElevenLabsPeer falls back when overrides are rejected and supports pcm_16000 output audio", async t => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const receivedFrames: any[][] = [];
  let attempt = 0;
  server.on("connection", socket => {
    const frames: any[] = [];
    receivedFrames.push(frames);
    const current = ++attempt;
    socket.on("message", raw => {
      const frame = JSON.parse(String(raw));
      frames.push(frame);
      if (frames.length === 1 && frame.type === "conversation_initiation_client_data") {
        if (current === 1 && frame.conversation_config_override) {
          socket.close(1008, "Override for field 'tts.voice_id' is not allowed by config");
          return;
        }
        socket.send(JSON.stringify({
          type: "conversation_initiation_metadata",
          conversation_initiation_metadata_event: {
            user_input_audio_format: "pcm_16000",
            agent_output_audio_format: "pcm_16000",
          },
        }));
      }
    });
  });
  await once(server, "listening");
  t.after(async () => {
    for (const s of server.clients) s.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const port = (server.address() as { port: number }).port;
  const pcmOut: Uint8Array[] = [];
  const logs: Array<{ type: string; fields: Record<string, unknown> }> = [];
  const lostReasons: string[] = [];
  const peer = new ElevenLabsPeer(
    { signedUrl: `ws://127.0.0.1:${port}/conv?agent_signature=SECRET123`, voiceId: "v_123", language: "en" },
    frame => pcmOut.push(frame),
    () => {},
    reason => lostReasons.push(reason),
    (type, fields) => logs.push({ type, fields }),
  );
  t.after(() => peer.close());
  await peer.connect();
  assert.equal(receivedFrames.length, 2, "retried once without conversation_config_override");
  assert.ok(receivedFrames[0][0].conversation_config_override, "first attempt sent override");
  assert.equal(receivedFrames[1][0].conversation_config_override, undefined, "fallback omitted override");
  assert.equal(lostReasons.length, 0, "fallback did not emit lost()");
  assert.ok(logs.some(entry => entry.type === "voice_elevenlabs_override_fallback"));
  assert.ok(!JSON.stringify(logs).includes("SECRET123"), "signed URL credentials never logged");

  // Send 16 kHz output audio (320 samples = 640 bytes = 20 ms) and verify it upsamples to ~24 kHz (~480 samples = ~960 bytes).
  const pcm16k = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) pcm16k.writeInt16LE(Math.round(8_000 * Math.sin(i * 0.2)), i * 2);
  for (const s of server.clients) {
    if (s.readyState === s.OPEN) s.send(JSON.stringify({ type: "audio", audio_event: { audio_base_64: pcm16k.toString("base64") } }));
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  const totalBytes = pcmOut.reduce((sum, buf) => sum + buf.byteLength, 0);
  assert.ok(totalBytes >= 900 && totalBytes <= 1020, `expected ~960 bytes at 24kHz, got ${totalBytes}`);
});

test("sanitizeDiagnostic redacts signed URLs and bearer tokens while keeping error details", () => {
  const clean = sanitizeDiagnostic(new Error("connect failed wss://api.elevenlabs.io/v1/conv?signature=topsecret&token=abc Bearer sk-1234567890abcdef"));
  assert.match(clean, /connect failed/);
  assert.match(clean, /wss:\/\/api\.elevenlabs\.io\/v1\/conv\?\[redacted\]/);
  assert.ok(!clean.includes("topsecret"));
  assert.ok(!clean.includes("sk-1234567890abcdef"));
});

test("CamelRunAi.decide rejects empty/whitespace string state locally without hitting CamelRun or logging decide_failed", async () => {
  let fetched = 0;
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args) => errors.push(String(args[0]));
  const ai = new CamelRunAi({
    db, url: "https://run.invalid", apiKey: "test", dailyUsd: 1,
    fetch: (async () => { fetched++; return Response.json({}); }) as typeof fetch,
  });
  try {
    await assert.rejects(
      ai.decide("b-empty", { state: "", questions: { spam: { type: "noul", instructions: "spam?" } } }),
      { name: "HostError", message: "ctx.decide: input must be a non-empty string" },
    );
    await assert.rejects(
      ai.decide("b-empty", { state: "   \n\t ", questions: { spam: { type: "noul", instructions: "spam?" } } }),
      { name: "HostError", message: "ctx.decide: input must be a non-empty string" },
    );
    await assert.rejects(
      ai.decide("b-empty", { items: [{ state: "ok", questions: { q: { type: "noul", instructions: "ok?" } } }, { state: "", questions: { q: { type: "noul", instructions: "ok?" } } }] }),
      { name: "HostError", message: "ctx.decide: input must be a non-empty string" },
    );
    assert.equal(fetched, 0, "no upstream HTTP call made");
    assert.equal(errors.filter(line => line.includes("decide_failed")).length, 0, "no decide_failed log emitted");
  } finally {
    console.error = origError;
  }
});

test("paused bot repeating schedules advance next_at without enqueueing events", async () => {
  await db.query("insert into users (id, name) values ('u-sched', 'Sched') on conflict do nothing");
  await db.query("insert into discord_bots (bot, name, manifest) values ('b-sched-paused', 'paused', '{}') on conflict do nothing");
  await db.query("insert into app_bots (bot, owner, paused) values ('b-sched-paused', 'u-sched', true) on conflict (bot) do update set paused = true");
  const schedules = new Schedules(db);
  await schedules.sync("b-sched-paused", { schedules: [{ name: "tick", every: 60_000 }] });
  await db.query("update bot_schedules set next_at = now() - interval '1 minute' where bot = 'b-sched-paused'");
  const due = await schedules.claimDue();
  assert.deepEqual(due.filter(e => e.bot === "b-sched-paused"), [], "paused bot repeating schedule is not enqueued");
  const { rows: [row] } = await db.query("select next_at > now() as advanced from bot_schedules where bot = 'b-sched-paused' and name = 'tick'");
  assert.equal(row.advanced, true, "next_at advanced cleanly");
  await db.query("delete from bot_schedules where bot = 'b-sched-paused'");
});

test("opsEvent strips NUL bytes before JSONB insert and BotJourney.safely logs the error message", async () => {
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args) => errors.push(String(args[0]));
  try {
    await opsEvent(db, "http_5xx", "sub\0ject", { route: "/api/\0bad", nested: { text: "a\0b" } });
    assert.equal(errors.filter(line => line.includes("ops_event_failed")).length, 0, "no ops_event_failed on NUL byte");
    const { rows } = await db.query("select subject, detail from ops_events where kind = 'http_5xx' and subject = 'subject' order by id desc limit 1");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].detail, { route: "/api/bad", nested: { text: "ab" } });

    const secret = `whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`;
    const journey = new BotJourney({ db, publicUrl: "https://bots.camelai.com", salesUrl: "https://camelai.com", salesSecret: secret, internalUsers: [] });
    await journey.safely(async () => { throw new Error("resolver HTTP 503"); });
    const logged = errors.find(line => line.includes("bot_journey_failed"));
    assert.ok(logged, "logged bot_journey_failed");
    assert.equal(JSON.parse(logged!).error, "resolver HTTP 503");
  } finally {
    console.error = origError;
    await db.query("delete from ops_events where kind = 'http_5xx' and subject = 'subject'");
  }
});

test("ErlcFeed detaches stale server feeds when no bot hearing the server still has its key", async () => {
  await db.query("delete from erlc_servers; delete from erlc_feeds");
  await db.query("insert into users (id, name) values ('u-erlc', 'E') on conflict do nothing");
  await db.query("insert into discord_bots (bot, name, manifest) values ('b-erlc-gone', 'e', '{\"erlc\":{}}') on conflict (bot) do update set manifest = '{\"erlc\":{}}'");
  await db.query("insert into app_bots (bot, owner, paused) values ('b-erlc-gone', 'u-erlc', false) on conflict (bot) do update set paused = false");
  await db.query("insert into bot_versions (bot, version, script, manifest, handlers) values ('b-erlc-gone', 1, '', '{\"erlc\":{}}', '{erlc}') on conflict do nothing");
  await db.query("insert into bot_releases (bot, version) values ('b-erlc-gone', 1) on conflict do nothing");
  await db.query("insert into discord_bindings (guild, bot, channels) values ('900000000000000099', 'b-erlc-gone', '{}') on conflict do nothing");

  let secretValue: string | undefined = "priv123-DeadServerXYZ";
  const erlc = new Erlc({ base: "https://prc.test", apiKey: "app", fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch });
  const feed = new ErlcFeed({ db, erlc, secret: async () => secretValue, deliver: async () => {} });
  await feed.sync();
  assert.equal((await db.query("select count(*)::int as n from erlc_servers where server = 'DeadServerXYZ'")).rows[0].n, 1);

  // Owner removes the secret after sync (and key cache expires / fresh worker polls): polling detaches the stale feed and removes the orphaned server row.
  secretValue = undefined;
  const freshFeed = new ErlcFeed({ db, erlc, secret: async () => secretValue, deliver: async () => {} });
  await db.query("update erlc_servers set next_at = now() - interval '1 second' where server = 'DeadServerXYZ'");
  await freshFeed.tick();
  assert.equal((await db.query("select count(*)::int as n from erlc_servers where server = 'DeadServerXYZ'")).rows[0].n, 0);
  const { rows: [feedRow] } = await db.query("select server from erlc_feeds where bot = 'b-erlc-gone'");
  assert.equal(feedRow.server, null);
  await db.query("delete from erlc_servers; delete from erlc_feeds");
});

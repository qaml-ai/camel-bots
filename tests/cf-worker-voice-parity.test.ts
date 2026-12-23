import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createWorkerVoice, type WorkerVoiceController } from "../cloudflare-worker/src/worker-voice.ts";
import { createWorkerNode, type WorkerEnv } from "../cloudflare-worker/src/worker-node.ts";
import { EndUserCredits } from "../src/app/credits.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { bundleBot, LocalWorkerdExec } from "../src/runtime/index.ts";
import { WorkerdBotStore } from "../src/storage/index.ts";
import { R2ObjectStore, type R2BucketLike } from "../src/storage/r2-object-store.ts";
import { VoiceStates } from "../src/discord/server-events.ts";
import type { BotEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();

const SHARED_APP = "555555555555555555";
const WEBHOOK_SECRET = "voice-parity-webhook-secret";

await db.query("insert into users (id, name) values ('owner-parity', 'Owner Parity') on conflict (id) do nothing");

function createMemoryR2(onPut?: (key: string) => void) {
  const objects = new Map<string, Uint8Array>();
  const bucket: R2BucketLike = {
    async put(key, value) {
      onPut?.(key);
      objects.set(key, Uint8Array.from(value));
    },
    async get(key) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      return {
        key,
        uploaded: new Date(),
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        },
      };
    },
    async delete(key) {
      objects.delete(key);
    },
    async list(opts) {
      const prefix = opts?.prefix ?? "";
      const matched = [...objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((key) => ({ key, uploaded: new Date() }));
      return { objects: matched, truncated: false };
    },
  };
  return { bucket, store: new R2ObjectStore(bucket), objects };
}

async function seedBot(opts: {
  id: string;
  name: string;
  guild: string;
  manifest: Record<string, unknown>;
}) {
  await db.query("insert into app_bots (bot, owner) values ($1, 'owner-parity') on conflict (bot) do nothing", [opts.id]);
  await db.query(
    "insert into discord_bots (bot, name, app, manifest) values ($1, $2, null, $3) on conflict (bot) do update set name = excluded.name, manifest = excluded.manifest",
    [opts.id, opts.name, JSON.stringify(opts.manifest)],
  );
  await db.query(
    "insert into bot_versions (bot, version, script, manifest) values ($1, 1, 'export default {}', $2) on conflict (bot, version) do update set manifest = excluded.manifest",
    [opts.id, JSON.stringify(opts.manifest)],
  );
  await db.query(
    "insert into bot_releases (bot, version) values ($1, 1) on conflict (bot) do update set version = 1",
    [opts.id],
  );
  await db.query(
    "insert into discord_bindings (bot, guild, channels) values ($1, $2, '{}') on conflict (bot, guild) do nothing",
    [opts.id, opts.guild],
  );
}

let sessionSeq = 0;

function makeHarness(opts: {
  guildChannelMap: Record<string, { guild_id: string; type?: number; name?: string }>;
  onGatewayCommand?: () => Response;
  onCamelRunEnd?: () => Promise<Response>;
  onVoiceRpc?: (op: string, body: any) => Response | Promise<Response> | undefined;
  onVoiceStart?: (body: any) => Response | Promise<Response> | undefined;
  onGatewayOccupants?: (body: { guild: string; channel: string; applicationId?: string }) => { complete: boolean; occupants?: Array<{ userId: string; channelId?: string; name?: string; bot?: boolean }> } | null;
  onR2Put?: (key: string) => void;
  dbOverride?: typeof db;
  credits?: EndUserCredits;
}) {
  const voiceOps: Array<{ method: string; path: string; body: any }> = [];
  const postedMessages: Array<{ path: string; body: any }> = [];
  const gatewayCommands: Array<{ body: any }> = [];
  const camelRunCreates: Array<Record<string, unknown>> = [];
  const camelRunUpdates: Array<{ session: string; body: Record<string, unknown> }> = [];
  const camelRunEnds: Array<{ session: string; reason: string }> = [];
  const acceptedEvents: Array<{ key: string; events: BotEvent[] }> = [];
  const { store: blobsStore, objects } = createMemoryR2(opts.onR2Put);

  const env: WorkerEnv = {
    INTERNAL_SECRET: "int-sec",
    CAMELRUN_WEBHOOK_SECRET: WEBHOOK_SECRET,
    DISCORD_APPLICATION_ID: SHARED_APP,
    GATEWAY_CONTROL: {
      idFromName: (name: string) => ({ toString: () => name }),
      get: () => ({
        async fetch(input, init) {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const pathname = new URL(url).pathname;
          const parsedBody = JSON.parse(String(init?.body ?? "{}"));
          if (pathname === "/voice/occupants") {
            const snap = opts.onGatewayOccupants?.(parsedBody);
            if (!snap) return Response.json({ ok: true, complete: false });
            return Response.json({ ok: true, ...snap });
          }
          gatewayCommands.push({ body: parsedBody });
          return opts.onGatewayCommand?.() ?? Response.json({ ok: true });
        },
      }),
    },
  };

  const voiceService = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      const body = req.method === "POST" ? await req.json() : null;
      voiceOps.push({ method: req.method, path, body });
      if (path === "/voice/v2/sessions" && req.method === "POST") {
        const customStart = await opts.onVoiceStart?.(body);
        if (customStart) return customStart;
        return Response.json({ ok: true, activeCalls: 1 });
      }
      if (path === "/voice/v2/rpc") {
        const op = body?.command?.op;
        const custom = await opts.onVoiceRpc?.(op, body);
        if (custom) return custom;
        if (op === "offer") return Response.json({ result: "v=0\r\no=fake\r\n" });
        if (op === "wait_connect") return Response.json({ result: { sessionId: `disc_${sessionSeq}` } });
        return Response.json({ result: { ok: true } });
      }
      return Response.json({ ok: true });
    },
  };

  const camelRun = new CamelRun({
    url: "https://camelrun.test",
    apiKey: "test-key",
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url).pathname;
      const endMatch = /^\/v2\/voice\/calls\/([^/]+)\/end$/.exec(pathname);
      if (endMatch) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { reason: string };
        camelRunEnds.push({ session: decodeURIComponent(endMatch[1]!), reason: parsed.reason });
        return opts.onCamelRunEnd?.() ?? Response.json({ ok: true });
      }
      const patchMatch = /^\/v2\/voice\/calls\/([^/]+)$/.exec(pathname);
      if (patchMatch && init?.method === "PATCH") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        camelRunUpdates.push({ session: decodeURIComponent(patchMatch[1]!), body: parsed });
        return Response.json({ id: decodeURIComponent(patchMatch[1]!) });
      }
      if (pathname === "/v2/voice/calls" && init?.method === "POST") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        camelRunCreates.push(parsed);
        const id = `vc_parity_${++sessionSeq}`;
        return Response.json({ id, connect: { sdpAnswer: "v=0\r\no=ans\r\n" } });
      }
      return Response.json({ ok: true });
    },
  });

  const activeDb = opts.dbOverride ?? db;
  const directory = new PgBotDirectory(activeDb);
  const controller: WorkerVoiceController = createWorkerVoice({
    voiceService,
    env,
    db: activeDb,
    credits: opts.credits,
    directory,
    restOf: async () => ({
      async get(path: string) {
        const chMatch = /^\/channels\/(\d+)$/.exec(path);
        if (chMatch) {
          const ch = opts.guildChannelMap[chMatch[1]!];
          if (!ch) return null as never;
          return { id: chMatch[1]!, guild_id: ch.guild_id, type: ch.type ?? 2, name: ch.name ?? "Voice", permission_overwrites: [] } as never;
        }
        if (path === "/users/@me") return { id: "999999999999999999" } as never;
        if (path.endsWith("/roles")) {
          const guild = path.split("/")[2]!;
          return [{ id: guild, permissions: String(1n << 3n) }] as never;
        }
        if (path.includes("/members/")) return { roles: [] } as never;
        return {} as never;
      },
      async post(path: string, init?: { body?: unknown }) {
        postedMessages.push({ path, body: init?.body });
        return { id: `msg-${postedMessages.length}` } as never;
      },
    }),
    camelRun,
    publicUrl: "https://bots.camelai.com",
    sharedAppId: SHARED_APP,
    blobsStore,
    agents: {
      async voiceAgent(bot: string) {
        return { agent: `agent_${bot}`, instructions: "Be helpful." };
      },
    } as never,
    accept: async (key, events) => {
      acceptedEvents.push({ key, events });
    },
    nodeName: "cf-worker",
  });

  return {
    controller,
    voiceOps,
    postedMessages,
    gatewayCommands,
    camelRunCreates,
    camelRunUpdates,
    camelRunEnds,
    acceptedEvents,
    blobsStore,
    objects,
  };
}

function signedWebhook(event: Record<string, unknown>): Request {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${body}`).digest("hex");
  return new Request("https://bots.camelai.com/webhooks/camelrun", {
    method: "POST",
    headers: { "content-type": "application/json", "x-camelrun-signature": `t=${t},v1=${sig}` },
    body,
  });
}

test("voice.say returns the monthly payer's words and reset before asking the voice service for speech", async t => {
  const bot = "voice-credit";
  const guild = "810000000000000099";
  const channel = "820000000000000099";
  await seedBot({ id: bot, name: "Voice credit", guild, manifest: { listen: true, speak: true } });
  await db.query(`insert into voice_calls (app, guild, bot, channel, state, session, node, v2, speak)
    values ($1, $2, $3, $4, 'live', 'vc_credit', 'cf-worker', true, true)`, [SHARED_APP, guild, bot, channel]);
  const credits = new EndUserCredits({ db, camelRun: { url: "https://camelrun.test", apiKey: "k" }, botDailyUsd: 1,
    builderDailyUsd: 1, triageDailyUsd: 1, monthlyFreeTier: "team", team: ["owner-parity"] });
  t.mock.method(credits, "refusal", async (endUser: string, bucket: string) => ({ endUser, bucket, reason: "balance", message: "Out of credit" }));
  t.mock.method(Date, "now", () => Date.UTC(2026, 10, 17, 18));
  const { controller, voiceOps } = makeHarness({ guildChannelMap: {}, credits });
  await assert.rejects(controller.say(bot, guild, "hi"), {
    name: "HostError", limit: "day", backAt: Date.UTC(2026, 11, 1),
    message: "This bot's owner has used this month's free AI for their bots. It comes back on December 1, or as soon as they buy credits.",
  });
  assert.equal(voiceOps.length, 0);
  await db.query("delete from voice_calls where bot = $1", [bot]);
});

test("P0 #9: maybeAutoJoinVoice seeds initial occupant snapshot into voice-worker + camelRun, and people callback updates camelRun speakers", async () => {
  const guild = "810000000000000001";
  const channel = "820000000000000001";
  await seedBot({
    id: "parity-occupants-bot",
    name: "Occupants Bot",
    guild,
    manifest: { listen: true, speak: true, autoJoin: true },
  });

  const { controller, voiceOps, camelRunCreates, camelRunUpdates } = makeHarness({
    guildChannelMap: { [channel]: { guild_id: guild } },
  });

  const joined = await controller.maybeAutoJoinVoice(SHARED_APP, {
    guild_id: guild,
    channel_id: channel,
    user_id: "830000000000000001",
    member: { nick: "Alice Nick", user: { id: "830000000000000001", username: "alice", bot: false } },
  });
  assert.equal(joined, true);

  const startOp = voiceOps.find((op) => op.path === "/voice/v2/sessions");
  assert.ok(startOp);
  assert.deepEqual(startOp.body.occupants, [
    { userId: "830000000000000001", channelId: channel, name: "Alice Nick", bot: false },
  ]);
  assert.equal(startOp.body.occupantsComplete, false, "partial auto-join without DO VoiceStates snapshot must set occupantsComplete=false");
  assert.deepEqual(startOp.body.settings.speakers, { "830000000000000001": "Alice Nick" });
  assert.deepEqual(camelRunCreates[0]?.speakers, { "830000000000000001": "Alice Nick" });

  // People callback from voice-worker forwards updated speaker names to camelRun.
  const { rows: [call] } = await db.query<{ session: string }>(
    "select session from voice_calls where app = $1 and guild = $2",
    [SHARED_APP, guild],
  );
  await controller.handleCallback({
    type: "people",
    session: call!.session,
    app: SHARED_APP,
    guild,
    payload: { speakers: { "830000000000000001": "Alice Nick", "830000000000000002": "Bob" }, ignore: ["830000000000000099"] },
  });
  assert.deepEqual(camelRunUpdates, [
    {
      session: call!.session,
      body: { speakers: { "830000000000000001": "Alice Nick", "830000000000000002": "Bob" } },
    },
  ]);
});

test("P0 #10: recordStart posts consent notice, writes DB, sends op:'recordStart', recordStop + callback upload Ogg files to R2, and sweepRecordings cleans expired rows/objects", async () => {
  const guild = "810000000000000002";
  const channel = "820000000000000002";
  await seedBot({
    id: "parity-rec-bot",
    name: "Recorder Bot",
    guild,
    manifest: { listen: true, speak: true, recordVoice: true },
  });

  const oggBytes = Buffer.from("OggS-fake-opus-audio-payload");
  let failRecordStart = false;
  const { controller, voiceOps, postedMessages, acceptedEvents, objects } = makeHarness({
    guildChannelMap: { [channel]: { guild_id: guild } },
    onVoiceRpc: (op) => {
      if (op === "recordStart" && failRecordStart) {
        return Response.json({ error: "worker busy" }, { status: 409 });
      }
      if (op === "recordStop") {
        return Response.json({
          result: {
            seconds: 12.5,
            reason: "stopped",
            files: [
              {
                name: "recording.ogg",
                contentType: "audio/ogg",
                bytes: oggBytes.byteLength,
                seconds: 12.5,
                data: { voiceBytes: oggBytes.toString("base64") },
              },
            ],
          },
        });
      }
      return undefined;
    },
  });

  await controller.join("parity-rec-bot", channel, { speak: true, records: true });

  // 1) Invalid options rejected cleanly before posting consent or calling voice-worker.
  await assert.rejects(() => controller.recordStart("parity-rec-bot", guild, { tracks: "bogus" }), /mixed/);

  // 2) Failed voiceRpc rolls back voice_recordings and voice_calls.recording cleanly.
  failRecordStart = true;
  await assert.rejects(() => controller.recordStart("parity-rec-bot", guild, { tracks: "mixed", maxMinutes: 10 }));
  failRecordStart = false;
  assert.equal((await db.query("select 1 from voice_recordings where bot = 'parity-rec-bot'")).rowCount, 0);

  // 3) Successful recordStart posts Discord consent notice, inserts voice_recordings, and sends op:'recordStart' (NOT 'startRecording').
  const messagesBefore = postedMessages.length;
  const started = await controller.recordStart("parity-rec-bot", guild, { tracks: "mixed", maxMinutes: 15 });
  assert.match(started.id, /^v2r_/);
  assert.equal(started.tracks, "mixed");
  assert.equal(started.maxMinutes, 15);
  assert.equal(postedMessages.length, messagesBefore + 1);
  assert.match(String(postedMessages.at(-1)!.body.content), /is recording this voice channel now/);

  const recordStartRpc = voiceOps.filter((op) => op.path === "/voice/v2/rpc" && op.body?.command?.op === "recordStart").at(-1);
  assert.ok(recordStartRpc, "Must send op:'recordStart' (not 'startRecording') to voice-worker");
  assert.equal(recordStartRpc.body.command.tracks, "mixed");
  assert.equal(recordStartRpc.body.command.maxMinutes, 15);
  assert.equal(typeof recordStartRpc.body.command.startedAt, "number");
  assert.equal(typeof recordStartRpc.body.command.maxBytes, "number");
  assert.equal(
    voiceOps.some((op) => op.body?.command?.op === "startRecording"),
    false,
    "Must never send legacy 'startRecording' op to voice-worker",
  );

  // Duplicate recordStart while already recording is refused.
  await assert.rejects(() => controller.recordStart("parity-rec-bot", guild, {}), /already/);

  // 4) recordStop uploads Ogg track + manifest.json to R2 and updates voice_recordings to state='ready'.
  const stopped = await controller.recordStop("parity-rec-bot", guild);
  assert.equal(stopped.id, started.id);
  assert.equal(stopped.endedBy, "stopped");
  assert.equal(stopped.seconds, 12.5);
  assert.equal(stopped.files.length, 1);
  assert.equal(stopped.files[0]!.name, "recording.ogg");
  assert.ok(objects.has(`voice-v2/${started.id}/recording.ogg`), "Ogg track must be uploaded to R2");
  assert.ok(objects.has(`voice-v2/${started.id}/manifest.json`), "manifest.json must be uploaded to R2");

  const fetchedManifest = await controller.recording("parity-rec-bot", started.id);
  assert.equal(fetchedManifest.id, started.id);
  const fetchedFile = await controller.recordingFile("parity-rec-bot", started.id, "recording.ogg", 1024 * 1024);
  assert.deepEqual(Buffer.from(fetchedFile), oggBytes);

  // 5) Automatic cap callback (`type: "recording"`) saves to R2 and dispatches `recording` bot event!
  const started2 = await controller.recordStart("parity-rec-bot", guild, { tracks: "speakers", maxMinutes: 5 });
  const { rows: [callRow] } = await db.query<{ session: string }>(
    "select session from voice_calls where app = $1 and guild = $2",
    [SHARED_APP, guild],
  );
  const speakerOgg = Buffer.from("OggS-speaker-track");
  await controller.handleCallback({
    type: "recording",
    session: callRow!.session,
    app: SHARED_APP,
    guild,
    payload: {
      seconds: 300,
      reason: "max_duration",
      files: [
        {
          name: "u1.ogg",
          contentType: "audio/ogg",
          bytes: speakerOgg.byteLength,
          seconds: 300,
          speakerId: "u1",
          data: { voiceBytes: speakerOgg.toString("base64") },
        },
      ],
    },
  });
  assert.ok(objects.has(`voice-v2/${started2.id}/u1.ogg`));
  assert.ok(objects.has(`voice-v2/${started2.id}/manifest.json`));
  const recEvent = acceptedEvents.find((e) => e.key === `voice:recording:${started2.id}`);
  assert.ok(recEvent, "Automatic recording completion must emit recording bot event");
  assert.equal(recEvent.events[0]!.kind, "recording");
  assert.equal((recEvent.events[0] as { recording: { endedBy: string } }).recording.endedBy, "maxMinutes");

  // 6) sweepRecordings() deletes ONLY expired v2r_* recordings and their R2 objects!
  await db.query("update voice_recordings set expires_at = now() - interval '1 hour' where id = $1", [started.id]);
  const sweptCount = await controller.sweepRecordings();
  assert.equal(sweptCount, 1);
  assert.equal(objects.has(`voice-v2/${started.id}/recording.ogg`), false, "Expired recording Ogg must be deleted from R2");
  assert.equal(objects.has(`voice-v2/${started.id}/manifest.json`), false, "Expired manifest must be deleted from R2");
  assert.equal((await db.query("select 1 from voice_recordings where id = $1", [started.id])).rowCount, 0);
  assert.ok(objects.has(`voice-v2/${started2.id}/u1.ogg`), "Unexpired recording must remain in R2");
  assert.equal((await db.query("select 1 from voice_recordings where id = $1", [started2.id])).rowCount, 1);
});

test("leave_call disconnects before camelRun can flush transcript notes to the calling agent", async t => {
  const bot = "leave-tool";
  const guild = "810000000000000091";
  const channel = "820000000000000091";
  const session = "vc_leave_tool";
  const workerd = new LocalWorkerdExec();
  const store = new WorkerdBotStore({ db, client: () => workerd.client() });
  const work: Promise<unknown>[] = [];
  const steps: unknown[] = [];
  let release!: () => void;
  const toolReturned = new Promise<void>(resolve => { release = resolve; });
  const node = createWorkerNode({
    DISCORD_APPLICATION_ID: SHARED_APP,
    GATEWAY_CONTROL: {
      idFromName: name => ({ toString: () => name }),
      get: () => ({ async fetch(_input, init) {
        steps.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      } }),
    },
    VOICE_SERVICE: {
      async fetch(_input, init) {
        steps.push(JSON.parse(String(init?.body)));
        return Response.json({ result: { left: true } });
      },
    },
  }, {
    db, store, pool: workerd, mode: "dispatch",
    background: (promise, label) => { if (label === "voice_end") work.push(promise); },
    fetch: async (input, init) => {
      steps.push([new URL(String(input)).pathname, JSON.parse(String(init?.body))]);
      // VoiceCallDO.endCall awaits appendPassiveNote. Pi places this write after the tool round.
      await toolReturned;
      return Response.json({ id: session, state: "ended" });
    },
  });
  t.after(async () => {
    release();
    await Promise.all(work);
    await node.close();
    await store.close();
    workerd.close();
  });
  const { script, manifest } = await bundleBot({ "bot.ts": `
    export const manifest = { listen: true };
    export const tools = {
      leave_call: { description: "Leave", input: { type: "object" }, run: (_, ctx) => ctx.voice.leave() },
    };
    export default { speech() {} };` }, "bot.ts", { pool: workerd });
  await seedBot({ id: bot, name: "Leave Tool", guild, manifest: { ...manifest } });
  await db.query("update bot_versions set script = $2 where bot = $1", [bot, script]);
  await db.query("insert into voice_calls(app, guild, bot, channel, session, state, v2, node) values ($1,$2,$3,$4,$5,'live',true,'cf-worker')",
    [SHARED_APP, guild, bot, channel, session]);

  const result = await node.dispatcher!.dispatch({
    kind: "tool", name: "leave_call", bot, guild, channel: null, user: null, at: Date.now(), args: {},
    call: { id: "leave", agent: { name: "helper", key: `voice-${guild}` }, turn: null },
  });
  assert.ok(result.ran, JSON.stringify(result));
  assert.ok(result.outcome.ok, result.outcome.error);
  t.diagnostic(`leave_call returned in ${result.outcome.wallMs}ms while /end was blocked`);
  assert.ok(result.outcome.wallMs < 5_000, `leave_call took ${result.outcome.wallMs}ms`);
  assert.deepEqual(result.outcome.result, { left: true });
  assert.deepEqual(steps, [
    [`/v2/voice/calls/${session}/end`, { reason: "requested" }],
    { session, app: SHARED_APP, guild, command: { op: "leave", reason: "requested" } },
    { op: 4, d: { guild_id: guild, channel_id: null, self_mute: false, self_deaf: false } },
  ]);
  assert.equal(work.length, 1);
  assert.deepEqual(await node.voiceController!.list(bot), []);
  assert.deepEqual((await db.query("select state from voice_calls where session = $1", [session])).rows, [{ state: "leaving" }]);
  release();
  await Promise.all(work);
  assert.equal((await db.query("select 1 from voice_calls where session = $1", [session])).rowCount, 0);
});

test("a refused Discord disconnect cannot report success or lose the call needed to retry", async () => {
  const bot = "leave-retry";
  const guild = "810000000000000092";
  let online = false;
  const { controller, gatewayCommands } = makeHarness({
    guildChannelMap: {},
    onGatewayCommand: () => Response.json({ ok: online }, { status: online ? 200 : 503 }),
  });
  await db.query("insert into voice_calls(app, guild, bot, channel, session, state, v2) values ($1,$2,$3,'820000000000000092','vc_leave_retry','live',true)",
    [SHARED_APP, guild, bot]);
  await assert.rejects(controller.leave(bot, guild), /gateway/i);
  const webhook = signedWebhook({ type: "voice.session.ended", data: { session: "vc_leave_retry", reason: "requested" } });
  assert.equal((await controller.handleWebhook(webhook)).status, 503, "a raced end webhook must retry the disconnect too");
  assert.deepEqual((await db.query("select reason from voice_sessions_ended where session = 'vc_leave_retry'")).rows, [{ reason: "requested" }]);
  online = true;
  assert.deepEqual(await controller.leave(bot, guild), { left: true });
  assert.deepEqual(gatewayCommands.map(c => c.body.d.channel_id), [null, null, null]);
  assert.deepEqual(await controller.leave(bot, guild), { left: false });
});

test("an end webhook racing a tool's pending /end cannot disconnect a replacement call", async t => {
  const bot = "leave-race";
  const guild = "810000000000000093";
  const session = "vc_leave_race";
  const work: Promise<unknown>[] = [];
  let release!: (response: Response) => void;
  const ending = new Promise<Response>(resolve => { release = resolve; });
  t.after(async () => { release(Response.json({})); await Promise.all(work); });
  const { controller, voiceOps, gatewayCommands } = makeHarness({
    guildChannelMap: {}, onCamelRunEnd: () => ending,
  });
  const insert = (id: string) => db.query(
    "insert into voice_calls(app, guild, bot, channel, session, state, v2, node) values ($1,$2,$3,'820000000000000093',$4,'live',true,'cf-worker')",
    [SHARED_APP, guild, bot, id]);
  await insert(session);
  assert.deepEqual(await controller.leave(bot, guild, { background: p => work.push(p) }), { left: true });
  const webhook = signedWebhook({ type: "voice.session.ended", data: { session, reason: "requested" } });
  assert.equal((await controller.handleWebhook(webhook)).status, 204);
  await insert("vc_replacement");
  release(Response.json({ id: session, state: "ended" }));
  await Promise.all(work);
  assert.equal(voiceOps.length, 1);
  assert.equal(gatewayCommands.length, 1);
  assert.deepEqual((await db.query("select session from voice_calls where bot = $1", [bot])).rows, [{ session: "vc_replacement" }]);
});

test("an old end webhook that was closing media when the bot rejoined cannot disconnect the new call", async () => {
  const bot = "leave-overlap";
  const guild = "810000000000000095";
  const session = "vc_leave_overlap";
  const insert = (id: string) => db.query(
    "insert into voice_calls(app, guild, bot, channel, session, state, v2, node) values ($1,$2,$3,'820000000000000095',$4,'live',true,'cf-worker')",
    [SHARED_APP, guild, bot, id]);
  const { controller, gatewayCommands } = makeHarness({
    guildChannelMap: {},
    onVoiceRpc: async (op, body) => {
      if (op === "leave" && body.command.ended) {
        const work: Promise<unknown>[] = [];
        await controller.leave(bot, guild, { background: p => work.push(p) });
        await Promise.all(work);
        await insert("vc_after_overlap");
        return Response.json({ result: { left: false } });
      }
      return Response.json({ result: { left: true } });
    },
  });
  await insert(session);
  const webhook = signedWebhook({ type: "voice.session.ended", data: { session, reason: "requested" } });
  assert.equal((await controller.handleWebhook(webhook)).status, 204);
  assert.deepEqual((await db.query("select session from voice_calls where bot = $1", [bot])).rows, [{ session: "vc_after_overlap" }]);
  assert.equal(gatewayCommands.length, 1);
});

test("a failed background end stays retryable without listing the bot in voice or disconnecting twice", async () => {
  const bot = "leave-end-retry";
  const guild = "810000000000000094";
  const session = "vc_leave_end_retry";
  const work: Promise<unknown>[] = [];
  let failed = true;
  const { controller, gatewayCommands, camelRunEnds } = makeHarness({
    guildChannelMap: {},
    onCamelRunEnd: async () => Response.json({}, { status: failed ? 503 : 200 }),
  });
  await db.query("insert into voice_calls(app, guild, bot, channel, session, state, v2, node) values ($1,$2,$3,'820000000000000094',$4,'live',true,'cf-worker')",
    [SHARED_APP, guild, bot, session]);
  assert.deepEqual(await controller.leave(bot, guild, { background: p => work.push(p) }), { left: true });
  await Promise.all(work);
  assert.deepEqual(await controller.list(bot), []);
  await controller.handleCallback({ type: "lost", session, app: SHARED_APP, guild, payload: { reason: "kicked" } });
  assert.equal(gatewayCommands.length, 1);
  failed = false;
  assert.deepEqual(await controller.leave(bot, guild), { left: false });
  assert.deepEqual(camelRunEnds, [{ session, reason: "requested" }, { session, reason: "requested" }]);
  assert.equal(gatewayCommands.length, 1);
  assert.equal((await db.query("select 1 from voice_calls where session = $1", [session])).rowCount, 0);
});

test("voice.leave durably queues the recording without waiting for another turn on the same bot", { timeout: 10_000 }, async (t) => {
  const bot = "leave-recording";
  const guild = "810000000000000090";
  const channel = "820000000000000090";
  const session = "vc_leave_recording";
  const id = "v2r_leave_recording";
  await db.query("insert into voice_calls(app, guild, bot, channel, session, state, v2, recording) values ($1,$2,$3,$4,$5,'live',true,$6)",
    [SHARED_APP, guild, bot, channel, session, id]);
  await db.query("insert into voice_recordings(id, bot, guild, channel, session, tracks, max_minutes) values ($1,$2,$3,$4,$5,'mixed',5)",
    [id, bot, guild, channel, session]);
  const work: Promise<unknown>[] = [];
  const deliveries: string[] = [];
  let leftGateway = false;
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  const node = createWorkerNode({
    DISCORD_APPLICATION_ID: SHARED_APP,
    BLOBS: createMemoryR2().bucket,
    GATEWAY_CONTROL: {
      idFromName: name => ({ toString: () => name }),
      get: () => ({ async fetch(_input, init) {
        leftGateway = JSON.parse(String(init?.body)).d.channel_id === null;
        return Response.json({ ok: true });
      } }),
    },
    VOICE_SERVICE: {
      async fetch() {
        return Response.json({ result: { left: true, recording: { seconds: 10, files: [] } } });
      },
    },
  }, {
    db, mode: "dispatch",
    fetch: async () => Response.json({ ok: true }),
    background: promise => work.push(promise),
    onDispatchEvent: async (_event, key) => {
      deliveries.push(key);
      // A tool calling leave holds the bot's turn until leave returns.
      await turn;
    },
  });
  t.after(async () => { release(); await Promise.all(work); await node.close(); });
  assert.deepEqual(await node.voiceController!.leave(bot, guild), { left: true });
  assert.ok(leftGateway);
  assert.ok(work.length, "the invocation owns the pending recording dispatch");
  const key = `voice:recording:${id}`;
  const { rows: [pending] } = await db.query("select events, done_at from event_inbox where key = $1", [key]);
  assert.equal(pending.done_at, null);
  assert.equal(pending.events[0].bot, bot);
  assert.equal(pending.events[0].recording.endedBy, "callEnded");
  assert.equal((await db.query("select 1 from voice_calls where session = $1", [session])).rowCount, 0);
  release();
  await Promise.all(work);
  assert.deepEqual(deliveries, [key]);
  assert.equal((await db.query("select 1 from event_inbox where key = $1 and done_at is not null", [key])).rowCount, 1);
});

test("P0 #10: released() stops recording/leaves/rejoins on manifest changes and identified() ends live calls with reason='credentials'", async () => {
  const guild1 = "810000000000000003";
  const chan1 = "820000000000000003";
  const guild2 = "810000000000000004";
  const chan2 = "820000000000000004";
  await seedBot({
    id: "parity-rel-bot",
    name: "Release Bot",
    guild: guild1,
    manifest: { listen: true, speak: true, recordVoice: true },
  });
  await db.query(
    "insert into discord_bindings (bot, guild, channels) values ('parity-rel-bot', $1, '{}') on conflict (bot, guild) do nothing",
    [guild2],
  );

  const oggBytes = Buffer.from("OggS-rel-rec");
  const { controller, camelRunEnds } = makeHarness({
    guildChannelMap: {
      [chan1]: { guild_id: guild1 },
      [chan2]: { guild_id: guild2 },
    },
    onVoiceRpc: (op) => {
      if (op === "recordStop") {
        return Response.json({
          result: {
            seconds: 2,
            reason: "stopped",
            files: [{ name: "recording.ogg", bytes: oggBytes.byteLength, seconds: 2, data: { voiceBytes: oggBytes.toString("base64") } }],
          },
        });
      }
      return undefined;
    },
  });

  await controller.join("parity-rel-bot", chan1, { speak: true, records: true });
  await controller.recordStart("parity-rel-bot", guild1, {});

  // Removing recordVoice + toggling speak=false stops recording and rejoins muted!
  await controller.released("parity-rel-bot", { listen: true, speak: false, recordVoice: false });
  const { rows: afterRel } = await db.query<{ speak: boolean; recording: string | null }>(
    "select speak, recording from voice_calls where app = $1 and guild = $2",
    [SHARED_APP, guild1],
  );
  assert.deepEqual(afterRel, [{ speak: false, recording: null }]);

  // identified() ends calls in matching guilds with reason='credentials' and NO auto-join hold!
  await controller.join("parity-rel-bot", chan2, { speak: false });
  camelRunEnds.splice(0);
  await controller.identified(SHARED_APP, (g) => g === guild2);
  assert.equal(camelRunEnds.length, 1);
  assert.equal(camelRunEnds[0]!.reason, "credentials");
  assert.equal((await db.query("select 1 from voice_calls where app = $1 and guild = $2", [SHARED_APP, guild2])).rowCount, 0);
  assert.equal((await db.query("select 1 from voice_calls where app = $1 and guild = $2", [SHARED_APP, guild1])).rowCount, 1);
  assert.equal(
    (await db.query("select 1 from voice_auto_join_holds where bot = 'parity-rel-bot' and guild = $1", [guild2])).rowCount,
    0,
    "identified() gateway reset must not write an auto-join hold",
  );

  // Removing listen leaves the remaining call cleanly.
  await controller.released("parity-rel-bot", { listen: false });
  assert.equal((await db.query("select 1 from voice_calls where bot = 'parity-rel-bot'")).rowCount, 0);
});

test("P1 #17: handleCallback('lost') and handleWebhook('voice.session.ended') do NOT swallow Postgres delete failures, and >90m live cf-worker calls are swept while active webhooks touch updated_at", async () => {
  const guildErr = "810000000000000005";
  const chanErr = "820000000000000005";
  const guildOld = "810000000000000006";
  const chanOld = "820000000000000006";
  const guildFresh = "810000000000000007";
  const chanFresh = "820000000000000007";

  await seedBot({ id: "parity-err-bot", name: "Err Bot", guild: guildErr, manifest: { listen: true, speak: true, autoJoin: true } });
  await seedBot({ id: "parity-old-bot", name: "Old Bot", guild: guildOld, manifest: { listen: true, speak: true, autoJoin: true } });
  await seedBot({ id: "parity-fresh-bot", name: "Fresh Bot", guild: guildFresh, manifest: { listen: true, speak: true, autoJoin: true } });

  let failDeleteCalls = false;
  const flakyDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return async (...args: unknown[]) => {
          const sql = typeof args[0] === "string" ? args[0] : "";
          if (failDeleteCalls && sql.toLowerCase().includes("delete from voice_calls")) {
            throw new Error("simulated Postgres delete timeout");
          }
          return Reflect.apply(target.query, target, args);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  const { controller, camelRunEnds } = makeHarness({
    guildChannelMap: {
      [chanErr]: { guild_id: guildErr },
      [chanOld]: { guild_id: guildOld },
      [chanFresh]: { guild_id: guildFresh },
    },
    dbOverride: flakyDb,
  });

  // 1) handleCallback('lost') rethrows on delete failure instead of swallowing!
  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2)
     values ($1, $2, 'parity-err-bot', $3, 'live', 'vc_del_fail_lost', 'cf-worker', true)`,
    [SHARED_APP, guildErr, chanErr],
  );
  failDeleteCalls = true;
  await assert.rejects(
    () =>
      controller.handleCallback({
        type: "lost",
        session: "vc_del_fail_lost",
        app: SHARED_APP,
        guild: guildErr,
        payload: { reason: "idle" },
      }),
    /simulated Postgres delete timeout/,
  );

  // 2) handleWebhook('voice.session.ended') returns HTTP 500 on delete failure so CamelRun retries!
  const failedWh = await controller.handleWebhook(
    signedWebhook({
      id: "evt_del_fail_1",
      type: "voice.session.ended",
      data: {
        session: "vc_del_fail_lost",
        provider: "openai",
        reason: "requested",
        metadata: { botId: "parity-err-bot", guild: guildErr },
        costUsd: 0,
      },
    }),
  );
  assert.equal(failedWh.status, 500, "voice.session.ended must return 500 if deleting voice_calls fails");

  // Once Postgres recovers, retry succeeds (204) and deletes the row!
  failDeleteCalls = false;
  const okWh = await controller.handleWebhook(
    signedWebhook({
      id: "evt_del_fail_2",
      type: "voice.session.ended",
      data: {
        session: "vc_del_fail_lost",
        provider: "openai",
        reason: "requested",
        metadata: { botId: "parity-err-bot", guild: guildErr },
        costUsd: 0,
      },
    }),
  );
  assert.equal(okWh.status, 204);
  assert.equal((await db.query("select 1 from voice_calls where session = 'vc_del_fail_lost'")).rowCount, 0);

  // 3) 90-minute live-call age backstop: a 100-minute-old live cf-worker call IS swept, while a 45-minute-old one is protected!
  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2, updated_at)
     values
       ($1, $2, 'parity-old-bot', $3, 'live', 'vc_aged_100m', 'cf-worker', true, now() - interval '100 minutes'),
       ($1, $4, 'parity-fresh-bot', $5, 'live', 'vc_aged_45m', 'cf-worker', true, now() - interval '45 minutes')`,
    [SHARED_APP, guildOld, chanOld, guildFresh, chanFresh],
  );

  assert.deepEqual(await controller.list("parity-old-bot"), [], "100m-old live cf-worker row must be treated as stale");
  assert.equal((await controller.list("parity-fresh-bot")).length, 1, "45m-old live cf-worker row must remain protected");

  // Active usage.recorded webhook touches updated_at on the 45m-old live call!
  const beforeTouch = (
    await db.query<{ updated_at: Date }>("select updated_at from voice_calls where session = 'vc_aged_45m'")
  ).rows[0]!.updated_at.getTime();
  const usageRes = await controller.handleWebhook(
    signedWebhook({
      id: "evt_touch_1",
      type: "usage.recorded",
      data: {
        session: "vc_aged_45m",
        provider: "openai",
        metadata: { botId: "parity-fresh-bot", guild: guildFresh },
        cost: { usd: 0.01 },
      },
    }),
  );
  assert.equal(usageRes.status, 204);
  const afterTouch = (
    await db.query<{ updated_at: Date }>("select updated_at from voice_calls where session = 'vc_aged_45m'")
  ).rows[0]!.updated_at.getTime();
  assert.ok(afterTouch > beforeTouch + 60_000, "Active turn webhook must refresh voice_calls.updated_at");

  // Auto-join sweeps the 100m-old live cf-worker row and ends its stranded CamelRun session!
  const rejoined = await controller.maybeAutoJoinVoice(SHARED_APP, {
    guild_id: guildOld,
    channel_id: chanOld,
    user_id: "830000000000000010",
    member: { user: { id: "830000000000000010", username: "Zoe", bot: false } },
  });
  assert.equal(rejoined, true);
  assert.ok(
    camelRunEnds.some((e) => e.session === "vc_aged_100m" && e.reason === "error"),
    "Sweeping aged live cf-worker call must end its stranded CamelRun session",
  );
});

test("Finding 2: maybeAutoJoinVoice reconciles fresh DO VoiceStates snapshot AFTER voice_calls insert + session start, capturing mid-autojoin users before marking occupantsComplete=true", async () => {
  const guildSeeded = "810000000000000010";
  const chanSeeded = "820000000000000010";
  await seedBot({
    id: "parity-complete-occ-bot",
    name: "Complete Occ Bot",
    guild: guildSeeded,
    manifest: { listen: true, speak: true, autoJoin: true },
  });

  // VoiceStates returns null before GUILD_CREATE, and complete [Alice, Bob] after GUILD_CREATE + Bob join.
  const voiceStates = new VoiceStates();
  assert.equal(voiceStates.channelOccupants(guildSeeded, chanSeeded), null, "unseeded guild must return null");
  voiceStates.observe("GUILD_CREATE", {
    id: guildSeeded,
    members: [{ nick: "Alice", user: { id: "830000000000000011", username: "alice", bot: false } }],
    voice_states: [{ user_id: "830000000000000011", channel_id: chanSeeded }],
  });
  voiceStates.observe("VOICE_STATE_UPDATE", {
    guild_id: guildSeeded,
    channel_id: chanSeeded,
    user_id: "830000000000000012",
    member: { nick: "Bob", user: { id: "830000000000000012", username: "bob", bot: false } },
  });
  const preInsertSnapshot = voiceStates.channelOccupants(guildSeeded, chanSeeded);
  assert.ok(Array.isArray(preInsertSnapshot));
  assert.equal(preInsertSnapshot.length, 2);

  let callRowExistedAtReconcile = false;
  let sessionStartedAtReconcile = false;

  const { controller, voiceOps, camelRunCreates } = makeHarness({
    guildChannelMap: { [chanSeeded]: { guild_id: guildSeeded } },
    onVoiceStart: () => {
      // Simulate Charlie joining DURING autojoin (after T=0 snapshot, before post-insert reconciliation)!
      voiceStates.observe("VOICE_STATE_UPDATE", {
        guild_id: guildSeeded,
        channel_id: chanSeeded,
        user_id: "830000000000000013",
        member: { nick: "Charlie", user: { id: "830000000000000013", username: "charlie", bot: false } },
      });
      return undefined;
    },
    onGatewayOccupants: ({ guild, channel }) => {
      sessionStartedAtReconcile = voiceOps.some((op) => op.path === "/voice/v2/sessions");
      const fresh = voiceStates.channelOccupants(guild, channel);
      return fresh ? { complete: true, occupants: fresh } : { complete: false };
    },
  });

  // Also verify voice_calls row is already committed when /voice/occupants runs.
  const origQuery = db.query.bind(db);
  const { rows: beforeRows } = await origQuery("select 1 from voice_calls where app = $1 and guild = $2", [SHARED_APP, guildSeeded]);
  assert.equal(beforeRows.length, 0);

  const joined = await controller.maybeAutoJoinVoice(
    SHARED_APP,
    {
      guild_id: guildSeeded,
      channel_id: chanSeeded,
      user_id: "830000000000000012",
      member: { nick: "Bob", user: { id: "830000000000000012", username: "bob", bot: false } },
    },
    { occupants: preInsertSnapshot, occupantsComplete: true },
  );
  assert.equal(joined, true);
  callRowExistedAtReconcile = (
    await db.query("select 1 from voice_calls where app = $1 and guild = $2", [SHARED_APP, guildSeeded])
  ).rowCount === 1;
  assert.equal(callRowExistedAtReconcile, true);
  assert.equal(sessionStartedAtReconcile, true, "post-insert snapshot query must run AFTER /voice/v2/sessions registers the session");

  const startOp = voiceOps.find((op) => op.path === "/voice/v2/sessions");
  assert.ok(startOp);
  assert.equal(startOp.body.occupantsComplete, false, "pre-insert autojoin snapshot must NEVER be marked occupantsComplete=true at session start");

  const syncOp = voiceOps.find((op) => op.path === "/voice/v2/rpc" && op.body?.command?.op === "sync_occupants");
  assert.ok(syncOp, "autojoin must reconcile fresh post-insert occupants via sync_occupants RPC");
  assert.equal(syncOp.body.command.occupantsComplete, true);
  assert.deepEqual(
    syncOp.body.command.occupants.map((o: { userId: string; name?: string }) => ({ userId: o.userId, name: o.name })),
    [
      { userId: "830000000000000011", name: "Alice" },
      { userId: "830000000000000012", name: "Bob" },
      { userId: "830000000000000013", name: "Charlie" },
    ],
    "reconciled snapshot must include Charlie who joined during autojoin awaits",
  );
  assert.deepEqual(camelRunCreates[0]?.speakers, {
    "830000000000000011": "Alice",
    "830000000000000012": "Bob",
    "830000000000000013": "Charlie",
  });

  // Unseeded guild (DO returns complete: false) must keep occupantsComplete=false and skip sync_occupants even if
  // caller passed pre-insert occupants!
  const guildUnseeded = "810000000000000019";
  const chanUnseeded = "820000000000000019";
  await seedBot({
    id: "parity-unseeded-occ-bot",
    name: "Unseeded Occ Bot",
    guild: guildUnseeded,
    manifest: { listen: true, speak: true, autoJoin: true },
  });
  const unseeded = makeHarness({
    guildChannelMap: { [chanUnseeded]: { guild_id: guildUnseeded } },
    onGatewayOccupants: () => ({ complete: false }),
  });
  const joinedUnseeded = await unseeded.controller.maybeAutoJoinVoice(
    SHARED_APP,
    {
      guild_id: guildUnseeded,
      channel_id: chanUnseeded,
      user_id: "830000000000000012",
      member: { nick: "Bob", user: { id: "830000000000000012", username: "bob", bot: false } },
    },
    { occupants: preInsertSnapshot, occupantsComplete: true },
  );
  assert.equal(joinedUnseeded, true);
  assert.equal(unseeded.voiceOps.find((op) => op.path === "/voice/v2/sessions")?.body.occupantsComplete, false);
  assert.equal(
    unseeded.voiceOps.find((op) => op.path === "/voice/v2/rpc" && op.body?.command?.op === "sync_occupants"),
    undefined,
    "unseeded gateway DO must not mark occupantsComplete=true",
  );
});

test("Finding 3: failed recording upload sets durable expires_at before R2 writes so sweepRecordings cleans partial R2 objects", async () => {
  const guild = "810000000000000011";
  const channel = "820000000000000011";
  await seedBot({
    id: "parity-rec-fail-bot",
    name: "Rec Fail Bot",
    guild,
    manifest: { listen: true, speak: true, recordVoice: true },
  });

  const ogg1 = Buffer.from("OggS-part-1");
  const ogg2 = Buffer.from("OggS-part-2");
  const { controller, objects } = makeHarness({
    guildChannelMap: { [channel]: { guild_id: guild } },
    onR2Put: (key) => {
      if (key.endsWith("/u2.ogg")) throw new Error("simulated R2 mid-upload failure");
    },
    onVoiceRpc: (op) => {
      if (op === "recordStop") {
        return Response.json({
          result: {
            seconds: 9,
            reason: "stopped",
            files: [
              { name: "u1.ogg", bytes: ogg1.byteLength, seconds: 9, speakerId: "u1", data: { voiceBytes: ogg1.toString("base64") } },
              { name: "u2.ogg", bytes: ogg2.byteLength, seconds: 9, speakerId: "u2", data: { voiceBytes: ogg2.toString("base64") } },
            ],
          },
        });
      }
      return undefined;
    },
  });

  await controller.join("parity-rec-fail-bot", channel, { speak: true, records: true });
  const started = await controller.recordStart("parity-rec-fail-bot", guild, { tracks: "speakers", maxMinutes: 10 });

  // expires_at must already be populated at insert time!
  const { rows: [atStart] } = await db.query<{ state: string; expires_at: Date | null }>(
    "select state, expires_at from voice_recordings where id = $1",
    [started.id],
  );
  assert.equal(atStart?.state, "recording");
  assert.ok(atStart?.expires_at instanceof Date, "recordStart must persist a non-null expires_at deadline");

  // Mid-upload failure leaves partial R2 object (u1.ogg) and marks row state='failed' with non-null expires_at!
  await assert.rejects(() => controller.recordStop("parity-rec-fail-bot", guild), /simulated R2 mid-upload failure/);
  assert.ok(objects.has(`voice-v2/${started.id}/u1.ogg`), "first track was uploaded before failure");
  assert.equal(objects.has(`voice-v2/${started.id}/u2.ogg`), false);

  const { rows: [afterFail] } = await db.query<{ state: string; expires_at: Date | null }>(
    "select state, expires_at from voice_recordings where id = $1",
    [started.id],
  );
  assert.equal(afterFail?.state, "failed");
  assert.ok(afterFail?.expires_at instanceof Date, "failed recording must retain non-null expires_at for 30-day sweep");

  // Also verify markRecordingFailed backfills expires_at even if a legacy row had expires_at = NULL.
  await db.query("update voice_recordings set state = 'recording', expires_at = null where id = $1", [started.id]);
  const { rows: [call] } = await db.query<{ session: string }>(
    "select session from voice_calls where app = $1 and guild = $2",
    [SHARED_APP, guild],
  );
  await assert.rejects(
    () =>
      controller.handleCallback({
        type: "recording",
        session: call!.session,
        app: SHARED_APP,
        guild,
        payload: {
          seconds: 9,
          reason: "max_duration",
          files: [
            { name: "u1.ogg", bytes: ogg1.byteLength, seconds: 9, data: { voiceBytes: ogg1.toString("base64") } },
            { name: "u2.ogg", bytes: ogg2.byteLength, seconds: 9, data: { voiceBytes: ogg2.toString("base64") } },
          ],
        },
      }),
    /simulated R2 mid-upload failure/,
  );
  const { rows: [afterCbFail] } = await db.query<{ state: string; expires_at: Date | null }>(
    "select state, expires_at from voice_recordings where id = $1",
    [started.id],
  );
  assert.equal(afterCbFail?.state, "failed");
  assert.ok(afterCbFail?.expires_at instanceof Date, "saveRecording/markRecordingFailed must set expires_at before R2 writes");

  // Once expires_at passes, sweepRecordings() deletes the partial R2 objects and the failed row!
  await db.query("update voice_recordings set expires_at = now() - interval '1 hour' where id = $1", [started.id]);
  const swept = await controller.sweepRecordings();
  assert.equal(swept, 1);
  assert.equal(objects.has(`voice-v2/${started.id}/u1.ogg`), false, "partial R2 object must be deleted by sweepRecordings");
  assert.equal((await db.query("select 1 from voice_recordings where id = $1", [started.id])).rowCount, 0);
});

test("Finding 4: delayed pending_* lost callback from an old join cannot delete a newer join's claim in voice_calls", async () => {
  const guild = "810000000000000012";
  const channel = "820000000000000012";
  await seedBot({
    id: "parity-pending-race-bot",
    name: "Pending Race Bot",
    guild,
    manifest: { listen: true, speak: true },
  });

  let releaseSecondJoin!: () => void;
  const secondJoinGate = new Promise<void>((resolve) => { releaseSecondJoin = resolve; });
  let enteredSecondStart!: () => void;
  const secondStartEntered = new Promise<void>((resolve) => { enteredSecondStart = resolve; });

  const seenPendingTokens: string[] = [];
  let startCount = 0;
  const { controller, gatewayCommands } = makeHarness({
    guildChannelMap: { [channel]: { guild_id: guild } },
    onVoiceStart: async (body) => {
      startCount++;
      seenPendingTokens.push(String(body.session));
      if (startCount === 1) {
        // First join fails after claiming a pending_<uuid> token.
        return Response.json({ error: "transient voice start error" }, { status: 500 });
      }
      // Second join pauses while state='joining' and session=pending_<uuid-2>.
      enteredSecondStart();
      await secondJoinGate;
      return Response.json({ ok: true, activeCalls: 1 });
    },
  });

  // 1) First join fails and cleans up its own pending token.
  await assert.rejects(() => controller.join("parity-pending-race-bot", channel, { speak: true }));
  assert.equal(seenPendingTokens.length, 1);
  const oldPending = seenPendingTokens[0]!;
  assert.match(oldPending, /^pending_/);

  // 2) Second join claims (app, guild) with a NEW pending_<uuid> stored directly in voice_calls.session!
  const secondJoinPromise = controller.join("parity-pending-race-bot", channel, { speak: true });
  await secondStartEntered;
  assert.equal(seenPendingTokens.length, 2);
  const newPending = seenPendingTokens[1]!;
  assert.match(newPending, /^pending_/);
  assert.notEqual(newPending, oldPending);

  const { rows: [joiningRow] } = await db.query<{ state: string; session: string | null }>(
    "select state, session from voice_calls where app = $1 and guild = $2",
    [SHARED_APP, guild],
  );
  assert.deepEqual(joiningRow, { state: "joining", session: newPending });

  // 3) Delayed `lost` callback for the OLD pending token arrives while the new join is still `joining`!
  const gwBefore = gatewayCommands.length;
  await controller.handleCallback({
    type: "lost",
    session: oldPending,
    app: SHARED_APP,
    guild,
    payload: { reason: "Voice worker exited (1)" },
  });

  // Must NOT delete the newer join's row and must NOT leave the gateway channel!
  const { rows: [stillJoining] } = await db.query<{ state: string; session: string | null }>(
    "select state, session from voice_calls where app = $1 and guild = $2",
    [SHARED_APP, guild],
  );
  assert.deepEqual(stillJoining, { state: "joining", session: newPending }, "old pending_* lost callback must not delete newer join's claim");
  assert.equal(gatewayCommands.length, gwBefore, "old pending_* lost callback must not send gateway leave");

  // 4) Second join finishes and transitions cleanly to state='live'!
  releaseSecondJoin();
  await secondJoinPromise;
  const { rows: [liveRow] } = await db.query<{ state: string; session: string | null }>(
    "select state, session from voice_calls where app = $1 and guild = $2",
    [SHARED_APP, guild],
  );
  assert.equal(liveRow?.state, "live");
  assert.match(String(liveRow?.session), /^vc_parity_/);
});

test("handleCallback('turn') ignores stale sessions so late turns are never attributed to a newer bot in the same guild", async () => {
  const guild = "444000444000444006";
  const channel = "555000555000555006";
  await seedBot({
    id: "parity-turn-bot-a",
    name: "Turn Bot A",
    guild,
    manifest: { voice: { speak: true } },
  });
  await seedBot({
    id: "parity-turn-bot-b",
    name: "Turn Bot B",
    guild,
    manifest: { voice: { speak: true } },
  });

  const { controller } = makeHarness({
    guildChannelMap: { [channel]: { guild_id: guild } },
  });

  // Bot B currently owns the live voice call on (SHARED_APP, guild).
  await controller.join("parity-turn-bot-b", channel, { speak: true });
  const { rows: [liveRow] } = await db.query<{ session: string }>(
    "select session from voice_calls where app = $1 and guild = $2",
    [SHARED_APP, guild],
  );
  const currentSession = liveRow!.session;
  const staleSession = "vc_stale_bot_a_session";
  const staleTurnId = "turn-stale-from-bot-a";
  const liveTurnId = "turn-live-from-bot-b";
  const now = Date.now();

  // 1) A late `turn` callback for an earlier session on the same (app, guild) must be ignored!
  await controller.handleCallback({
    type: "turn",
    session: staleSession,
    app: SHARED_APP,
    guild,
    payload: { id: staleTurnId, speechEndAt: now - 500, askedAt: now - 400, firstAudioAt: now - 100 },
  });
  const { rows: staleRows } = await db.query<{ id: string; bot: string }>(
    "select id, bot from voice_turns where id = $1",
    [staleTurnId],
  );
  assert.equal(staleRows.length, 0, "late turn callback for mismatched session must not be recorded under newer bot");

  // 2) A matching `turn` callback for the current live session is recorded under Bot B.
  await controller.handleCallback({
    type: "turn",
    session: currentSession,
    app: SHARED_APP,
    guild,
    payload: { id: liveTurnId, speechEndAt: now - 300, askedAt: now - 200, firstAudioAt: now - 50 },
  });
  const { rows: liveRows } = await db.query<{ id: string; bot: string; session: string }>(
    "select id, bot, session from voice_turns where id = $1",
    [liveTurnId],
  );
  assert.deepEqual(liveRows, [{ id: liveTurnId, bot: "parity-turn-bot-b", session: currentSession }]);
});

test("plain voice.join reconciles occupants after its call row and container session exist", async () => {
  const bot = "parity-manual-occupants";
  const guild = "810000000000000021";
  const channel = "820000000000000021";
  const alice = "830000000000000021";
  const bob = "830000000000000022";
  await seedBot({ id: bot, name: "Manual Occupants", guild, manifest: { listen: true, speak: true } });

  const states = new VoiceStates();
  states.observe("GUILD_CREATE", {
    id: guild,
    members: [{ user: { id: alice, username: "Alice", bot: false } }],
    voice_states: [{ user_id: alice, channel_id: channel }],
  });
  let sessionStarted = false;
  let snapshotReads = 0;
  const { controller, voiceOps, camelRunCreates } = makeHarness({
    guildChannelMap: { [channel]: { guild_id: guild } },
    onVoiceStart: async (body) => {
      const { rows: [call] } = await db.query<{ state: string; session: string }>(
        "select state, session from voice_calls where app = $1 and guild = $2",
        [SHARED_APP, guild],
      );
      assert.deepEqual(call, { state: "joining", session: body.session });
      // A second person joins while the container is starting. A snapshot taken before the call claim loses them.
      states.observe("VOICE_STATE_UPDATE", {
        guild_id: guild,
        channel_id: channel,
        user_id: bob,
        member: { user: { id: bob, username: "Bob", bot: false } },
      });
      sessionStarted = true;
      return Response.json({ ok: true, activeCalls: 1 });
    },
    onGatewayOccupants: (request) => {
      assert.equal(sessionStarted, true, "the container must receive intervening gateway updates before snapshot reconciliation");
      assert.deepEqual(request, { guild, channel });
      snapshotReads++;
      return { complete: true, occupants: states.channelOccupants(guild, channel)! };
    },
  });

  await controller.join(bot, channel, { speak: true });

  assert.equal(snapshotReads, 1, "plain joins need the same authoritative snapshot as auto-joins");
  assert.equal(voiceOps.find((op) => op.path === "/voice/v2/sessions")?.body.occupantsComplete, false);
  const sync = voiceOps.find((op) => op.path === "/voice/v2/rpc" && op.body?.command?.op === "sync_occupants");
  assert.ok(sync, "complete occupancy must reach the container so the empty-channel timer can run");
  assert.equal(sync.body.command.occupantsComplete, true);
  assert.deepEqual(sync.body.command.occupants, states.channelOccupants(guild, channel));
  assert.deepEqual(camelRunCreates[0]?.speakers, { [alice]: "Alice", [bob]: "Bob" });
});

test("plain voice.join distinguishes a complete empty channel from an unknown occupant list", async (t) => {
  for (const complete of [true, false]) {
    await t.test(complete ? "empty snapshot enables the empty timer" : "unknown snapshot stays incomplete", async () => {
      const suffix = complete ? "023" : "024";
      const bot = `parity-manual-empty-${suffix}`;
      const guild = `810000000000000${suffix}`;
      const channel = `820000000000000${suffix}`;
      await seedBot({ id: bot, name: `Manual Empty ${suffix}`, guild, manifest: { listen: true } });
      let snapshotReads = 0;
      const { controller, voiceOps } = makeHarness({
        guildChannelMap: { [channel]: { guild_id: guild } },
        onGatewayOccupants: () => {
          snapshotReads++;
          return { complete, occupants: [] };
        },
      });

      await controller.join(bot, channel, {});

      assert.equal(snapshotReads, 1);
      assert.equal(voiceOps.find((op) => op.path === "/voice/v2/sessions")?.body.occupantsComplete, false);
      const sync = voiceOps.find((op) => op.path === "/voice/v2/rpc" && op.body?.command?.op === "sync_occupants");
      if (complete) {
        assert.ok(sync, "an empty authoritative snapshot is sufficient to enable empty-channel detection");
        assert.deepEqual(sync.body.command, { op: "sync_occupants", occupants: [], occupantsComplete: true });
      } else {
        assert.equal(sync, undefined, "an unknown channel must not be treated as empty");
      }
    });
  }
});

test("join occupancy diagnostics report only counts and the successfully synchronized snapshot", async (t) => {
  const cases = [
    { name: "complete", complete: true, empty: false, syncFails: false, humans: 2 },
    { name: "empty", complete: true, empty: true, syncFails: false, humans: 0 },
    { name: "partial", complete: false, empty: false, syncFails: false, humans: 1 },
    { name: "sync failure", complete: true, empty: false, syncFails: true, humans: 2 },
  ];
  for (const [index, scenario] of cases.entries()) {
    await t.test(scenario.name, async (t) => {
      const suffix = String(27 + index).padStart(3, "0");
      const bot = `parity-occupancy-diagnostic-${suffix}`;
      const guild = `810000000000000${suffix}`;
      const channel = `820000000000000${suffix}`;
      const alice = "830000000000000027";
      const occupants = scenario.empty ? [] : [
        { userId: alice, channelId: channel, name: "Private human name", bot: false },
        { userId: alice, channelId: channel, name: "Private human name", bot: false },
        { userId: "830000000000000028", channelId: channel }, // unnamed humans still count
        { userId: "999999999999999999", channelId: channel }, // this bot, even without bot: true
        { userId: "830000000000000029", channelId: channel, bot: true },
        { userId: "830000000000000030", channelId: "820000000000000031", bot: false },
      ];
      const logs: Record<string, unknown>[] = [];
      t.mock.method(console, "log", (message: string) => {
        const parsed = JSON.parse(message);
        if (parsed.type === "voice_v2_join_occupants") logs.push(parsed);
      });
      const errors = t.mock.method(console, "error", () => {});
      await seedBot({ id: bot, name: "Occupancy diagnostic", guild, manifest: { listen: true } });
      const { controller, voiceOps } = makeHarness({
        guildChannelMap: { [channel]: { guild_id: guild } },
        onGatewayOccupants: () => scenario.complete ? { complete: true, occupants } : null,
        onVoiceRpc: (op) => scenario.syncFails && op === "sync_occupants"
          ? Response.json({ error: "sync rejected" }, { status: 503 })
          : undefined,
      });

      await controller.join(bot, channel, { occupants: [null, { userId: alice, channelId: channel }] } as never);

      const session = voiceOps.find((op) => op.body?.command?.op === "identify")!.body.command.session;
      assert.deepEqual(logs, [{
        type: "voice_v2_join_occupants", bot, guild, session,
        snapshotComplete: scenario.complete && !scenario.syncFails,
        humanCount: scenario.humans,
      }], "one log identifies the real call without exposing occupant IDs or names");
      assert.equal(errors.mock.calls.length, scenario.syncFails ? 1 : 0);
      if (scenario.syncFails) {
        assert.equal(JSON.parse(errors.mock.calls[0]!.arguments[0] as string).type, "voice_v2_sync_occupants_failed");
      }
    });
  }
});

test("empty and idle callbacks preserve their end reason through CamelRun, gateway leave and rejoin holds", async (t) => {
  for (const reason of ["empty", "idle"]) {
    await t.test(reason, async () => {
      const suffix = reason === "empty" ? "025" : "026";
      const bot = `parity-end-${reason}`;
      const guild = `810000000000000${suffix}`;
      const channel = `820000000000000${suffix}`;
      await seedBot({ id: bot, name: `End ${reason}`, guild, manifest: { listen: true } });
      const { controller, camelRunEnds, gatewayCommands } = makeHarness({
        guildChannelMap: { [channel]: { guild_id: guild } },
      });
      await controller.join(bot, channel, {});
      const { rows: [call] } = await db.query<{ session: string }>(
        "select session from voice_calls where app = $1 and guild = $2",
        [SHARED_APP, guild],
      );
      const commandsBefore = gatewayCommands.length;

      assert.deepEqual(await controller.handleCallback({
        type: "lost", session: call!.session, app: SHARED_APP, guild, payload: { reason },
      }), { ok: true });

      assert.deepEqual(camelRunEnds, [{ session: call!.session, reason }]);
      assert.equal(gatewayCommands.length, commandsBefore + 1);
      assert.deepEqual(gatewayCommands.at(-1)?.body.d, {
        guild_id: guild, channel_id: null, self_mute: false, self_deaf: false,
      });
      assert.equal((await db.query("select 1 from voice_calls where session = $1", [call!.session])).rowCount, 0);
      const { rows: idleHolds } = await db.query<{ channel: string; reason: string }>(
        "select channel, reason from voice_idle_holds where bot = $1 and guild = $2", [bot, guild],
      );
      assert.deepEqual(idleHolds, [{ channel, reason }]);
      const { rows: autoHolds } = await db.query<{ reason: string }>(
        "select reason from voice_auto_join_holds where bot = $1 and guild = $2 and until > now()", [bot, guild],
      );
      assert.deepEqual(autoHolds, [{ reason }]);
    });
  }
});

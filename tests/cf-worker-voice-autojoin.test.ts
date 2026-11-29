import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  createWorkerVoice,
  handleWorkerRequest,
  joinsByItself,
  type WorkerEnv,
} from "../cloudflare-worker/src/index.ts";
import { CamelRun } from "../src/app/camelrun.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();

const SHARED_APP = "555555555555555555";
const BYO_APP = "666666666666666666";
const WEBHOOK_SECRET = "voice-autojoin-webhook-secret";

await db.query("insert into users (id, name) values ('owner-1', 'Owner 1')");

async function seedBot(opts: {
  id: string;
  name: string;
  guild: string;
  channel?: string;
  app?: string | null;
  manifest: Record<string, unknown>;
}) {
  await db.query("insert into app_bots (bot, owner) values ($1, 'owner-1') on conflict (bot) do nothing", [opts.id]);
  if (opts.app) {
    await db.query(
      `insert into discord_apps (application_id, owner, name, token, public_key, status, bot_user_id)
       values ($1, 'owner-1', $2, 'enc', 'pk', 'ready', $1)
       on conflict (application_id) do nothing`,
      [opts.app, opts.name],
    );
  }
  await db.query(
    "insert into discord_bots (bot, name, app, manifest) values ($1, $2, $3, $4) on conflict (bot) do update set manifest = excluded.manifest, app = excluded.app",
    [opts.id, opts.name, opts.app ?? null, JSON.stringify(opts.manifest)],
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
    "insert into discord_bindings (bot, guild, channels) values ($1, $2, $3) on conflict (bot, guild) do update set channels = excluded.channels",
    [opts.id, opts.guild, opts.channel ? [opts.channel] : []],
  );
}

let globalSessionCounter = 0;

function makeHarness(options: {
  guildChannelMap: Record<string, { guild_id: string; type?: number; name?: string }>;
  agentForBot?: (bot: string) => { agent: string; instructions: string } | null;
  failVoiceStart?: () => boolean;
  onOrder?: (step: string) => void;
}) {
  const voiceOps: Array<{ method: string; path: string; body: any }> = [];
  const gatewayCommands: Array<{ pool: string; body: any }> = [];
  const camelRunEnds: Array<{ session: string; reason: string }> = [];

  const env: WorkerEnv = {
    INTERNAL_SECRET: "int-sec",
    CAMELRUN_WEBHOOK_SECRET: WEBHOOK_SECRET,
    DISCORD_APPLICATION_ID: SHARED_APP,
    SHARED_GATEWAY: {
      idFromName: (name: string) => ({ toString: () => name }),
      get: (id) => ({
        async fetch(_input, init) {
          gatewayCommands.push({ pool: id.toString(), body: JSON.parse(String(init?.body ?? "{}")) });
          return Response.json({ ok: true });
        },
      }),
    },
    APP_GATEWAY_POOL: {
      idFromName: (name: string) => ({ toString: () => name }),
      get: (id) => ({
        async fetch(_input, init) {
          gatewayCommands.push({ pool: id.toString(), body: JSON.parse(String(init?.body ?? "{}")) });
          return Response.json({ ok: true });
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
        if (options.failVoiceStart?.()) {
          return Response.json({ error: "container unavailable" }, { status: 503 });
        }
        return Response.json({ ok: true, activeCalls: 1 });
      }
      if (path === "/voice/v2/rpc") {
        const op = body?.command?.op;
        if (op === "leave") options.onOrder?.("voice_rpc_leave");
        if (op === "offer") return Response.json({ result: "v=0\r\no=fake-offer\r\n" });
        if (op === "wait_connect") return Response.json({ result: { sessionId: `disc_sess_${globalSessionCounter}` } });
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
      const endMatch = /\/v2\/voice\/calls\/([^/]+)\/end$/.exec(new URL(url).pathname);
      if (endMatch) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { reason: string };
        options.onOrder?.(`camelrun_end:${parsed.reason}`);
        camelRunEnds.push({ session: decodeURIComponent(endMatch[1]!), reason: parsed.reason });
        return Response.json({ ok: true });
      }
      if (new URL(url).pathname === "/v2/voice/calls" && init?.method === "POST") {
        const id = `vc_auto_${++globalSessionCounter}`;
        return Response.json({ id, connect: { sdpAnswer: "v=0\r\no=fake-answer\r\n" } });
      }
      return Response.json({ ok: true });
    },
  });

  const directory = new PgBotDirectory(db);
  const controller = createWorkerVoice({
    voiceService,
    env,
    db,
    directory,
    restOf: async () => ({
      async get(path: string) {
        const chMatch = /^\/channels\/(\d+)$/.exec(path);
        if (chMatch) {
          const ch = options.guildChannelMap[chMatch[1]!];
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
      async post() {
        return { id: "msg-1" } as never;
      },
    }),
    camelRun,
    publicUrl: "https://bots.camelai.com",
    sharedAppId: SHARED_APP,
    agents: {
      async voiceAgent(bot: string) {
        if (options.agentForBot) return options.agentForBot(bot);
        return { agent: `agent_${bot}`, instructions: "Be helpful." };
      },
    } as never,
    nodeName: "cf-worker",
  });

  return { controller, voiceOps, gatewayCommands, camelRunEnds, env, voiceService };
}

test("joinsByItself matches listen + boolean or channel-list autoJoin", () => {
  assert.equal(joinsByItself(null, "100"), false);
  assert.equal(joinsByItself({ autoJoin: true }, "100"), false);
  assert.equal(joinsByItself({ listen: true }, "100"), false);
  assert.equal(joinsByItself({ listen: true, autoJoin: false }, "100"), false);
  assert.equal(joinsByItself({ listen: true, autoJoin: true }, "100"), true);
  assert.equal(joinsByItself({ listen: true, autoJoin: ["100", "200"] }, "100"), true);
  assert.equal(joinsByItself({ listen: true, autoJoin: ["100", "200"] }, "300"), false);
});

test("human VOICE_STATE_UPDATE clears voice_idle_holds and auto-joins shared and BYO bots, ignoring bots/leaves", async () => {
  const guildShared = "100000000000000101";
  const chanShared = "200000000000000101";
  const guildByo = "100000000000000102";
  const chanByo = "200000000000000102";
  const chanOther = "200000000000000103";

  await seedBot({
    id: "auto-shared",
    name: "Auto Shared",
    guild: guildShared,
    manifest: { listen: true, speak: true, autoJoin: true },
  });
  await seedBot({
    id: "auto-byo",
    name: "Auto BYO",
    guild: guildByo,
    app: BYO_APP,
    manifest: { listen: true, speak: false, autoJoin: [chanByo] },
  });

  await db.query(
    "insert into voice_idle_holds (bot, guild, channel, reason) values ('auto-shared', $1, $2, 'idle')",
    [guildShared, chanShared],
  );

  const { controller, gatewayCommands, voiceOps } = makeHarness({
    guildChannelMap: {
      [chanShared]: { guild_id: guildShared },
      [chanByo]: { guild_id: guildByo },
      [chanOther]: { guild_id: guildByo },
    },
  });

  // Bot user or leave event must neither clear idle holds nor auto-join.
  assert.equal(
    await controller.maybeAutoJoinVoice(SHARED_APP, {
      guild_id: guildShared,
      channel_id: chanShared,
      user_id: "300000000000000001",
      member: { user: { id: "300000000000000001", bot: true } },
    }),
    false,
  );
  assert.equal(
    await controller.maybeAutoJoinVoice(SHARED_APP, {
      guild_id: guildShared,
      channel_id: null,
      user_id: "300000000000000002",
      member: { user: { id: "300000000000000002", bot: false } },
    }),
    false,
  );
  assert.equal(
    (await db.query("select 1 from voice_idle_holds where guild = $1 and channel = $2", [guildShared, chanShared])).rowCount,
    1,
    "bot/leave updates must not clear idle holds",
  );

  // Human joins shared guild channel -> clears idle hold & joins!
  assert.equal(
    await controller.maybeAutoJoinVoice(SHARED_APP, {
      guild_id: guildShared,
      channel_id: chanShared,
      user_id: "300000000000000002",
      member: { user: { id: "300000000000000002", bot: false } },
    }),
    true,
  );
  assert.equal(
    (await db.query("select 1 from voice_idle_holds where guild = $1 and channel = $2", [guildShared, chanShared])).rowCount,
    0,
    "human join must clear voice_idle_holds",
  );
  const { rows: sharedCalls } = await db.query<{ bot: string; state: string; channel: string }>(
    "select bot, state, channel from voice_calls where app = $1 and guild = $2",
    [SHARED_APP, guildShared],
  );
  assert.deepEqual(sharedCalls, [{ bot: "auto-shared", state: "live", channel: chanShared }]);

  // Mute/deaf toggle while already live must exit immediately without starting another join.
  const opsBefore = voiceOps.length;
  assert.equal(
    await controller.maybeAutoJoinVoice(SHARED_APP, {
      guild_id: guildShared,
      channel_id: chanShared,
      user_id: "300000000000000002",
      self_mute: true,
      member: { user: { id: "300000000000000002", bot: false } },
    }),
    false,
  );
  assert.equal(voiceOps.length, opsBefore);

  // BYO app: wrong channel doesn't join, configured channel joins via APP_GATEWAY_POOL.
  assert.equal(
    await controller.maybeAutoJoinVoice(BYO_APP, {
      guild_id: guildByo,
      channel_id: chanOther,
      user_id: "300000000000000002",
      member: { user: { id: "300000000000000002", bot: false } },
    }),
    false,
  );
  assert.equal(
    await controller.maybeAutoJoinVoice(BYO_APP, {
      guild_id: guildByo,
      channel_id: chanByo,
      user_id: "300000000000000002",
      member: { user: { id: "300000000000000002", bot: false } },
    }),
    true,
  );
  assert.ok(gatewayCommands.some((c) => c.pool.startsWith("app-pool-") && c.body.applicationId === BYO_APP));
});

test("leave() notifies camelRun BEFORE closing media worker and records 'left' hold blocking mute-toggle re-joins", async () => {
  const guild = "100000000000000201";
  const channel = "200000000000000201";
  await seedBot({
    id: "auto-hold-leave",
    name: "Auto Hold Leave",
    guild,
    manifest: { listen: true, speak: true, autoJoin: true },
  });

  const order: string[] = [];
  const { controller } = makeHarness({
    guildChannelMap: { [channel]: { guild_id: guild } },
    onOrder: (step) => order.push(step),
  });

  assert.equal(
    await controller.maybeAutoJoinVoice(SHARED_APP, {
      guild_id: guild,
      channel_id: channel,
      user_id: "300000000000000010",
      member: { user: { id: "300000000000000010", bot: false } },
    }),
    true,
  );

  const left = await controller.leave("auto-hold-leave", guild);
  assert.deepEqual(left, { left: true });
  assert.deepEqual(
    order,
    ["camelrun_end:requested", "voice_rpc_leave"],
    "camelRun must receive reason='requested' before WebRTC/WS peer closes",
  );

  const { rows: holds } = await db.query<{ reason: string }>(
    "select reason from voice_auto_join_holds where bot = 'auto-hold-leave' and guild = $1 and until > now()",
    [guild],
  );
  assert.deepEqual(holds, [{ reason: "left" }]);

  // Mute toggle while held must NOT re-join.
  assert.equal(
    await controller.maybeAutoJoinVoice(SHARED_APP, {
      guild_id: guild,
      channel_id: channel,
      user_id: "300000000000000010",
      self_mute: true,
      member: { user: { id: "300000000000000010", bot: false } },
    }),
    false,
  );
  assert.equal((await db.query("select 1 from voice_calls where app = $1 and guild = $2", [SHARED_APP, guild])).rowCount, 0);
});

test("failed auto-join records 'failed' hold and bot_logs warning; voice.session.ended idle/empty records holds; kicked records hold", async () => {
  const guildFail = "100000000000000301";
  const chanFail = "200000000000000301";
  await seedBot({
    id: "auto-fail-bot",
    name: "Auto Fail",
    guild: guildFail,
    manifest: { listen: true, speak: true, autoJoin: true },
  });

  const { controller, camelRunEnds } = makeHarness({
    guildChannelMap: { [chanFail]: { guild_id: guildFail } },
    agentForBot: (bot) => (bot === "auto-fail-bot" ? null : { agent: `agent_${bot}`, instructions: "Hi" }),
  });

  assert.equal(
    await controller.maybeAutoJoinVoice(SHARED_APP, {
      guild_id: guildFail,
      channel_id: chanFail,
      user_id: "300000000000000020",
      member: { user: { id: "300000000000000020", bot: false } },
    }),
    false,
  );
  const { rows: failHolds } = await db.query<{ reason: string }>(
    "select reason from voice_auto_join_holds where bot = 'auto-fail-bot' and guild = $1 and until > now()",
    [guildFail],
  );
  assert.deepEqual(failHolds, [{ reason: "failed" }]);
  const { rows: logs } = await db.query<{ level: string; message: string }>(
    "select level, message from bot_logs where bot = 'auto-fail-bot'",
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.level, "warn");
  assert.match(logs[0]!.message, /couldn't join voice channel/);

  // voice.session.ended with reason = 'idle' records both voice_idle_holds and voice_auto_join_holds.
  const guildIdle = "100000000000000302";
  const chanIdle = "200000000000000302";
  await seedBot({
    id: "auto-idle-bot",
    name: "Auto Idle",
    guild: guildIdle,
    manifest: { listen: true, speak: true, autoJoin: true },
  });
  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2)
     values ($1, $2, 'auto-idle-bot', $3, 'live', 'vc_idle_wh_1', 'cf-worker', true)`,
    [SHARED_APP, guildIdle, chanIdle],
  );
  const body = JSON.stringify({
    id: "evt_idle_1",
    type: "voice.session.ended",
    data: {
      session: "vc_idle_wh_1",
      provider: "openai",
      reason: "idle",
      metadata: { botId: "auto-idle-bot", guild: guildIdle },
      costUsd: 0,
    },
  });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${body}`).digest("hex");
  const whRes = await controller.handleWebhook(
    new Request("https://bots.camelai.com/webhooks/camelrun", {
      method: "POST",
      headers: { "content-type": "application/json", "x-camelrun-signature": `t=${t},v1=${sig}` },
      body,
    }),
  );
  assert.equal(whRes.status, 204);
  assert.deepEqual(
    (await db.query("select reason from voice_idle_holds where bot = 'auto-idle-bot' and guild = $1", [guildIdle])).rows,
    [{ reason: "idle" }],
  );
  assert.deepEqual(
    (await db.query("select reason from voice_auto_join_holds where bot = 'auto-idle-bot' and guild = $1", [guildIdle])).rows,
    [{ reason: "idle" }],
  );

  // lost callback normalizes arbitrary worker error strings to 'error' and records 'kicked' hold.
  const guildKick = "100000000000000303";
  const chanKick = "200000000000000303";
  await seedBot({
    id: "auto-kick-bot",
    name: "Auto Kick",
    guild: guildKick,
    manifest: { listen: true, speak: true, autoJoin: true },
  });
  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2)
     values ($1, $2, 'auto-kick-bot', $3, 'live', 'vc_raw_err_1', 'cf-worker', true)`,
    [SHARED_APP, guildKick, chanKick],
  );
  await controller.handleCallback({
    type: "lost",
    session: "vc_raw_err_1",
    app: SHARED_APP,
    guild: guildKick,
    payload: { reason: "Voice worker exited (1)" },
  });
  assert.deepEqual(camelRunEnds, [{ session: "vc_raw_err_1", reason: "error" }]);
  assert.equal((await db.query("select 1 from voice_calls where session = 'vc_raw_err_1'")).rowCount, 0);

  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2)
     values ($1, $2, 'auto-kick-bot', $3, 'live', 'vc_kick_1', 'cf-worker', true)`,
    [SHARED_APP, guildKick, chanKick],
  );
  await controller.handleCallback({
    type: "lost",
    session: "vc_kick_1",
    app: SHARED_APP,
    guild: guildKick,
    payload: { reason: "kicked" },
  });
  assert.deepEqual(
    (await db.query("select reason from voice_auto_join_holds where bot = 'auto-kick-bot' and guild = $1", [guildKick])).rows,
    [{ reason: "kicked" }],
  );

  // Pending (pre-identify) lost callback skips camelRun.endVoiceCall and cleans up ONLY its matching joining row.
  const endsBeforePending = camelRunEnds.length;
  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2)
     values ($1, $2, 'auto-kick-bot', $3, 'joining', 'pending_dead_1', 'cf-worker', true)`,
    [SHARED_APP, guildKick, chanKick],
  );
  // A delayed callback for a DIFFERENT pending attempt must NOT delete this joining row.
  await controller.handleCallback({
    type: "lost",
    session: "pending_old_other",
    app: SHARED_APP,
    guild: guildKick,
    payload: { reason: "Voice worker exited (1)" },
  });
  assert.equal((await db.query("select 1 from voice_calls where app = $1 and guild = $2 and session = 'pending_dead_1'", [SHARED_APP, guildKick])).rowCount, 1);

  // Callback for the matching pending token cleans up its own joining row without calling camelRun.endVoiceCall.
  await controller.handleCallback({
    type: "lost",
    session: "pending_dead_1",
    app: SHARED_APP,
    guild: guildKick,
    payload: { reason: "Voice worker exited (1)" },
  });
  assert.equal(camelRunEnds.length, endsBeforePending, "pending_ session must not call camelRun.endVoiceCall");
  assert.equal((await db.query("select 1 from voice_calls where app = $1 and guild = $2", [SHARED_APP, guildKick])).rowCount, 0);
});

test("stale pre-cutover EC2 rows and stuck joining rows (>2m) are swept while live cf-worker and active-lease nodes stay protected", async () => {
  const guildLegacyLive = "100000000000000401";
  const chanLegacyLive = "200000000000000401";
  const guildStuckJoin = "100000000000000402";
  const chanStuckJoin = "200000000000000402";
  const guildFreshJoin = "100000000000000403";
  const chanFreshJoin = "200000000000000403";
  const guildLiveWorker = "100000000000000404";
  const chanLiveWorker = "200000000000000404";
  const guildLiveOther = "100000000000000405";
  const chanLiveOther = "200000000000000405";

  for (const [id, guild] of [
    ["bot-legacy-live", guildLegacyLive],
    ["bot-stuck-join", guildStuckJoin],
    ["bot-fresh-join", guildFreshJoin],
    ["bot-live-worker", guildLiveWorker],
    ["bot-live-other", guildLiveOther],
  ] as const) {
    await seedBot({ id, name: id, guild, manifest: { listen: true, speak: true, autoJoin: true } });
  }

  // Active heartbeat for both cf-worker (from unrelated inbox requests) and a live hybrid node.
  await db.query(
    `insert into nodes (node, session, expires_at) values
      ('cf-worker', 'sess-cf', now() + interval '5 minutes'),
      ('live-ec2-node', 'sess-live', now() + interval '5 minutes'),
      ('ip-10-78-dead-1', 'sess-dead', now() - interval '2 days')
     on conflict (node) do update set expires_at = excluded.expires_at`,
  );

  // 1. Dead EC2 live row (even v2 = false) -> stale, must be swept!
  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2, updated_at)
     values ($1, $2, 'bot-legacy-live', $3, 'live', 'vc_old_ec2', 'ip-10-78-dead-1', false, now() - interval '3 days')`,
    [SHARED_APP, guildLegacyLive, chanLegacyLive],
  );
  // 2. Stuck cf-worker joining row (>2 min old, even though cf-worker has a live lease in nodes) -> stale, must be swept & ended!
  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2, updated_at)
     values ($1, $2, 'bot-stuck-join', $3, 'joining', 'vc_stuck_join_1', 'cf-worker', true, now() - interval '3 minutes')`,
    [SHARED_APP, guildStuckJoin, chanStuckJoin],
  );
  // 3. Fresh cf-worker joining row (10s old) -> NOT stale!
  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2, updated_at)
     values ($1, $2, 'bot-fresh-join', $3, 'joining', null, 'cf-worker', true, now() - interval '10 seconds')`,
    [SHARED_APP, guildFreshJoin, chanFreshJoin],
  );
  // 4. Real live cf-worker call (15 min old) -> NOT stale!
  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2, updated_at)
     values ($1, $2, 'bot-live-worker', $3, 'live', 'vc_live_worker_1', 'cf-worker', true, now() - interval '15 minutes')`,
    [SHARED_APP, guildLiveWorker, chanLiveWorker],
  );
  // 5. Live call on a node with an active lease in nodes -> NOT stale!
  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2, updated_at)
     values ($1, $2, 'bot-live-other', $3, 'live', 'vc_live_other_1', 'live-ec2-node', true, now() - interval '15 minutes')`,
    [SHARED_APP, guildLiveOther, chanLiveOther],
  );

  const { controller, camelRunEnds } = makeHarness({
    guildChannelMap: {
      [chanLegacyLive]: { guild_id: guildLegacyLive },
      [chanStuckJoin]: { guild_id: guildStuckJoin },
      [chanFreshJoin]: { guild_id: guildFreshJoin },
      [chanLiveWorker]: { guild_id: guildLiveWorker },
      [chanLiveOther]: { guild_id: guildLiveOther },
    },
  });

  // list() hides dead legacy EC2 row, keeps live cf-worker row.
  assert.deepEqual(await controller.list("bot-legacy-live"), []);
  assert.equal((await controller.list("bot-live-worker")).length, 1);

  // Dead EC2 live row is swept by auto-join!
  assert.equal(
    await controller.maybeAutoJoinVoice(SHARED_APP, {
      guild_id: guildLegacyLive,
      channel_id: chanLegacyLive,
      user_id: "300000000000000030",
      member: { user: { id: "300000000000000030", bot: false } },
    }),
    true,
  );
  const { rows: legacyAfter } = await db.query<{ node: string; state: string }>(
    "select node, state from voice_calls where app = $1 and guild = $2",
    [SHARED_APP, guildLegacyLive],
  );
  assert.deepEqual(legacyAfter, [{ node: "cf-worker", state: "live" }]);

  // Stuck cf-worker joining row (>2 min) is swept AND its stranded session is ended!
  assert.equal(
    await controller.maybeAutoJoinVoice(SHARED_APP, {
      guild_id: guildStuckJoin,
      channel_id: chanStuckJoin,
      user_id: "300000000000000030",
      member: { user: { id: "300000000000000030", bot: false } },
    }),
    true,
  );
  assert.ok(camelRunEnds.some((e) => e.session === "vc_stuck_join_1" && e.reason === "error"));

  // Fresh joining row, live cf-worker row, and active-lease node row are all protected!
  for (const [guild, channel] of [
    [guildFreshJoin, chanFreshJoin],
    [guildLiveWorker, chanLiveWorker],
    [guildLiveOther, chanLiveOther],
  ] as const) {
    assert.equal(
      await controller.maybeAutoJoinVoice(SHARED_APP, {
        guild_id: guild,
        channel_id: channel,
        user_id: "300000000000000030",
        member: { user: { id: "300000000000000030", bot: false } },
      }),
      false,
    );
  }
  assert.equal(
    (await db.query<{ session: string }>("select session from voice_calls where app = $1 and guild = $2", [SHARED_APP, guildLiveWorker])).rows[0]?.session,
    "vc_live_worker_1",
  );
  assert.equal(
    (await db.query<{ session: string }>("select session from voice_calls where app = $1 and guild = $2", [SHARED_APP, guildLiveOther])).rows[0]?.session,
    "vc_live_other_1",
  );
});

test("handleGatewayDispatch clears voice_idle_holds and tracks auto-join inside RequestScope/ctx.waitUntil before closing DB", async () => {
  const guild = "100000000000000501";
  const channel = "200000000000000501";
  await seedBot({
    id: "auto-dispatch-bot",
    name: "Auto Dispatch",
    guild,
    manifest: { listen: true, speak: true, autoJoin: true },
  });
  await db.query(
    "insert into voice_idle_holds (bot, guild, channel, reason) values ('auto-dispatch-bot', $1, $2, 'empty')",
    [guild, channel],
  );
  // Seed a dead EC2 row so we verify dispatch does NOT forward to VOICE_SERVICE for stale rows AND triggers auto-join.
  await db.query(
    `insert into voice_calls (app, guild, bot, channel, state, session, node, v2, updated_at)
     values ($1, $2, 'auto-dispatch-bot', $3, 'live', 'vc_dead_ec2_disp', 'ip-10-78-dead-2', true, now() - interval '2 days')`,
    [SHARED_APP, guild, channel],
  );

  const voiceServicePaths: string[] = [];
  const waited: Promise<unknown>[] = [];
  const env: WorkerEnv = {
    INTERNAL_SECRET: "disp-sec",
    DISCORD_APPLICATION_ID: SHARED_APP,
    DISCORD_TOKEN: "fake-token",
    DISCORD_API_BASE: "https://discord.test/api/v10",
    VOICE_SERVICE: {
      async fetch(input, init) {
        const req = input instanceof Request ? input : new Request(input, init);
        voiceServicePaths.push(new URL(req.url).pathname);
        return Response.json({ ok: true });
      },
    },
  };

  // Intercept global fetch only for the discord.test URL to make rest.get fail quickly (no network),
  // verifying that waitUntil drains auto-join cleanly (clearing voice_idle_holds and writing a failed hold)
  // without leaving floating DB promises.
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://discord.test/")) {
      return Response.json({ message: "Unknown Channel" }, { status: 404 });
    }
    return origFetch(input, init);
  }) as typeof globalThis.fetch;

  try {
    const req = new Request("https://bots.camelai.com/_internal/gateway/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "disp-sec" },
      body: JSON.stringify({
        source: "shared",
        shardId: 0,
        type: "VOICE_STATE_UPDATE",
        receivedAt: Date.now(),
        data: {
          guild_id: guild,
          channel_id: channel,
          user_id: "300000000000000050",
          member: { user: { id: "300000000000000050", bot: false } },
        },
      }),
    });

    const res = await handleWorkerRequest(
      req,
      env,
      { waitUntil: (p) => { waited.push(p); } },
      { db },
    );
    assert.equal(res.status, 200);
    assert.ok(waited.length > 0, "background auto-join must be registered on ctx.waitUntil");
    await Promise.all(waited);

    assert.equal(
      voiceServicePaths.includes("/voice/v2/gateway-event"),
      false,
      "stale EC2 voice_calls row must not forward VOICE_STATE_UPDATE to VOICE_SERVICE",
    );
    assert.equal(
      (await db.query("select 1 from voice_idle_holds where guild = $1 and channel = $2", [guild, channel])).rowCount,
      0,
      "human VOICE_STATE_UPDATE through handleGatewayDispatch must clear voice_idle_holds",
    );
    assert.deepEqual(
      (await db.query("select reason from voice_auto_join_holds where bot = 'auto-dispatch-bot' and guild = $1", [guild])).rows,
      [{ reason: "failed" }],
      "failed auto-join attempt must complete inside waitUntil and record a 'failed' hold",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("consent refusal in join() and maybeAutoJoinVoice preserves reason='consent' without overwriting to 'failed'", async () => {
  const guild = "100000000000000601";
  const channel = "200000000000000601";
  await seedBot({
    id: "auto-consent-bot",
    name: "Auto Consent",
    guild,
    manifest: { listen: true, speak: true, autoJoin: true },
  });
  // Public server with no voice permissions granted: direct join() refuses consent and holds reason='consent'.
  await db.query("insert into bot_public_servers (bot, guild) values ('auto-consent-bot', $1)", [guild]);

  const { controller } = makeHarness({
    guildChannelMap: { [channel]: { guild_id: guild } },
  });

  await assert.rejects(
    () => controller.join("auto-consent-bot", channel, { speak: true }),
    /hasn't allowed/,
  );
  assert.deepEqual(
    (await db.query("select reason from voice_auto_join_holds where bot = 'auto-consent-bot' and guild = $1", [guild])).rows,
    [{ reason: "consent" }],
  );
  assert.equal(
    (await db.query("select count(*)::int as n from bot_logs where bot = 'auto-consent-bot'")).rows[0].n,
    1,
    "consent refusal must log once",
  );
});

test("concurrent maybeAutoJoinVoice calls in the same isolate dedupe to a single join", async () => {
  const guild = "100000000000000701";
  const channel = "200000000000000701";
  await seedBot({
    id: "auto-race-bot",
    name: "Auto Race",
    guild,
    manifest: { listen: true, speak: true, autoJoin: true },
  });

  const { controller, voiceOps } = makeHarness({
    guildChannelMap: { [channel]: { guild_id: guild } },
  });

  const payload = {
    guild_id: guild,
    channel_id: channel,
    user_id: "300000000000000070",
    member: { user: { id: "300000000000000070", bot: false } },
  };
  const [a, b] = await Promise.all([
    controller.maybeAutoJoinVoice(SHARED_APP, payload),
    controller.maybeAutoJoinVoice(SHARED_APP, payload),
  ]);
  assert.deepEqual([a, b].sort(), [false, true]);
  assert.equal(
    voiceOps.filter((op) => op.path === "/voice/v2/sessions").length,
    1,
    "concurrent human VOICE_STATE_UPDATE events in the same isolate must only start one session",
  );
  assert.equal(
    (await db.query("select 1 from voice_auto_join_holds where bot = 'auto-race-bot' and guild = $1", [guild])).rowCount,
    0,
    "benign concurrent race must not write a failed hold",
  );
});

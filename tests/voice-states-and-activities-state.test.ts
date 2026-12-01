import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  GatewayOp,
  WS_OPEN,
  type DurableObjectStorageLike,
  type GatewayDispatchEnvelope,
  type GatewayPayload,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from "../cloudflare-worker/src/gateway-protocol.ts";
import {
  GatewayBucketEngine,
  appSpecFromPoolSpec,
  sharedSpecFromConfig,
} from "../cloudflare-worker/src/gateway-engine.ts";
import { GatewayControlDO } from "../cloudflare-worker/src/gateway-control-do.ts";
import { handleWorkerRequest, type WorkerEnv } from "../cloudflare-worker/src/worker-node.ts";
import { createApi, createApiState } from "../src/api/api.ts";
import { notFound } from "../src/api/http.ts";
import { PREVIEW_FILE_LIMITS } from "../src/app/preview-files.ts";
import { DICTATION_LIMITS } from "../src/shared/dictation.ts";
import { Auth } from "../src/api/auth.ts";
import { ClientLimit, createClientLimitState } from "../src/api/client-limit.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { compilePages } from "../src/api/pages.ts";
import type { Bots } from "../src/api/bots.ts";
import { DiscordApps } from "../src/discord/apps.ts";
import { resetDiscordGuard, takeDiscordResponses } from "../src/discord/invalid-requests.ts";
import { DiscordApiError } from "../src/discord/rest.ts";
import { VoiceStates, type RawVoiceState } from "../src/discord/server-events.ts";
import { LocalTokenVault } from "../src/discord/vault.ts";
import type { BotEvent, BotManifest, PageEvent, VoiceEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";

class MemoryStorage implements DurableObjectStorageLike {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }
  async put<T = unknown>(key: string, value: T): Promise<void> {
    this.data.set(key, value);
  }
  async delete(key: string | string[]): Promise<boolean | number> {
    if (Array.isArray(key)) {
      let count = 0;
      for (const k of key) if (this.data.delete(k)) count++;
      return count;
    }
    return this.data.delete(key);
  }
  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.alarm = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
  }
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
}

class FakeWebSocket implements WebSocketLike {
  readyState = WS_OPEN;
  readonly sent: GatewayPayload[] = [];
  readonly #listeners = new Map<string, Array<(event: unknown) => void>>();
  send(data: string): void {
    this.sent.push(JSON.parse(data) as GatewayPayload);
  }
  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.#emit("close", { code, reason } satisfies WebSocketCloseEventLike);
  }
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: WebSocketMessageEventLike) => void): void;
  addEventListener(type: "close", listener: (event: WebSocketCloseEventLike) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(type: string, listener: (...args: any[]) => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener as (event: unknown) => void);
    this.#listeners.set(type, list);
  }
  receive(payload: GatewayPayload): void {
    this.#emit("message", { data: JSON.stringify(payload) } satisfies WebSocketMessageEventLike);
  }
  #emit(type: string, event: unknown): void {
    for (const fn of this.#listeners.get(type) ?? []) fn(event);
  }
}

const GUILD = "100000000000000001";
const LOUNGE = "200000000000000011";
const GAMES = "200000000000000012";
const BO = "300000000000000002";
const ANA = "300000000000000001";
const SHARED_APP = "500000000000000001";
const OWN_APP = "600000000000000001";
const OWN_BOT_USER = "600000000000000009";

function voiceState(userId: string, channelId: string | null, extra: Record<string, unknown> = {}): RawVoiceState & Record<string, unknown> {
  return {
    guild_id: GUILD,
    channel_id: channelId,
    user_id: userId,
    self_mute: false,
    self_deaf: false,
    self_video: false,
    member: { user: { id: userId, username: userId === BO ? "bo" : "ana", global_name: userId === BO ? "Bo" : "Ana" } },
    ...extra,
  };
}

describe("P0 #8: VoiceStates tracking across GatewayBucketEngine, GatewayControlDO, and worker-node dispatch", () => {
  it("VoiceStates seeds from GUILD_CREATE, ignores mute/deafen/camera toggles, tracks moves & leaves, and clears on READY", () => {
    const voice = new VoiceStates();
    voice.observe("GUILD_CREATE", {
      id: GUILD,
      voice_states: [{ user_id: BO, channel_id: LOUNGE }],
    });

    // Mute, deafen, camera toggles in the same channel -> null (NO event)
    assert.equal(voice.observe("VOICE_STATE_UPDATE", voiceState(BO, LOUNGE, { self_mute: true })), null);
    assert.equal(voice.observe("VOICE_STATE_UPDATE", voiceState(BO, LOUNGE, { self_deaf: true, self_video: true })), null);

    // Move LOUNGE -> GAMES
    const moved = voice.observe("VOICE_STATE_UPDATE", voiceState(BO, GAMES));
    assert.equal(moved?.from, LOUNGE);
    assert.equal(moved?.to, GAMES);

    // Leave GAMES -> null
    const left = voice.observe("VOICE_STATE_UPDATE", voiceState(BO, null));
    assert.equal(left?.from, GAMES);
    assert.equal(left?.to, null);

    // Fresh join -> from undefined, to LOUNGE
    const joined = voice.observe("VOICE_STATE_UPDATE", voiceState(ANA, LOUNGE));
    assert.equal(joined?.from, undefined);
    assert.equal(joined?.to, LOUNGE);

    // READY clears listed guild; clear() clears everything
    voice.observe("READY", { guilds: [{ id: GUILD }] });
    const afterReady = voice.observe("VOICE_STATE_UPDATE", voiceState(ANA, LOUNGE));
    assert.equal(afterReady?.from, undefined);
    assert.equal(afterReady?.to, LOUNGE);

    voice.clear();
    const afterClear = voice.observe("VOICE_STATE_UPDATE", voiceState(ANA, LOUNGE));
    assert.equal(afterClear?.from, undefined);
    assert.equal(afterClear?.to, LOUNGE);
  });

  it("GatewayBucketEngine (shared) tracks GUILD_CREATE voice_states before trimming and annotates VOICE_STATE_UPDATE envelopes", async () => {
    const sockets: FakeWebSocket[] = [];
    const dispatches: GatewayDispatchEnvelope[] = [];
    const pending: Promise<unknown>[] = [];

    const engine = new GatewayBucketEngine({
      bucketName: "shared-shard-0",
      kind: "shared",
      bucketIndex: 0,
      bucketCount: 1,
      useInternalTimers: false,
      jitter: false,
      connectWaveDelayMs: 0,
      waitUntil: (p) => { pending.push(p); },
      createWebSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      onDispatch: (envelope) => {
        dispatches.push(envelope);
      },
    });

    await engine.reconcile([sharedSpecFromConfig({ shardId: 0, totalShards: 1, token: "bot-token" })]);
    const ws1 = sockets[0]!;
    ws1.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    ws1.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "sess-1", resume_gateway_url: "wss://resume.discord.gg", user: { id: SHARED_APP } } });
    ws1.receive({
      op: GatewayOp.DISPATCH,
      s: 2,
      t: "GUILD_CREATE",
      d: {
        id: GUILD,
        name: "Voice Guild",
        voice_states: [{ user_id: BO, channel_id: LOUNGE }],
        members: [{ user: { id: BO } }],
      },
    });

    // 1. Mute/unmute/deafen/camera toggles for BO (already in LOUNGE from GUILD_CREATE) -> voiceChange: null
    ws1.receive({ op: GatewayOp.DISPATCH, s: 3, t: "VOICE_STATE_UPDATE", d: voiceState(BO, LOUNGE, { self_mute: true }) });
    ws1.receive({ op: GatewayOp.DISPATCH, s: 4, t: "VOICE_STATE_UPDATE", d: voiceState(BO, LOUNGE, { self_deaf: true, self_video: true }) });
    // 2. Move BO LOUNGE -> GAMES
    ws1.receive({ op: GatewayOp.DISPATCH, s: 5, t: "VOICE_STATE_UPDATE", d: voiceState(BO, GAMES) });
    // 3. Leave BO GAMES -> null
    ws1.receive({ op: GatewayOp.DISPATCH, s: 6, t: "VOICE_STATE_UPDATE", d: voiceState(BO, null) });
    // 4. Fresh join ANA -> LOUNGE
    ws1.receive({ op: GatewayOp.DISPATCH, s: 7, t: "VOICE_STATE_UPDATE", d: voiceState(ANA, LOUNGE) });

    await Promise.all(pending);

    // GUILD_CREATE envelope was trimmed (voice_states stripped), yet VoiceStates observed it beforehand!
    const gc = dispatches.find((e) => e.type === "GUILD_CREATE");
    assert.ok(gc);
    assert.equal("voice_states" in (gc.data as Record<string, unknown>), false);

    const voiceEnvelopes = dispatches.filter((e) => e.type === "VOICE_STATE_UPDATE");
    assert.equal(voiceEnvelopes.length, 5);

    assert.equal(voiceEnvelopes[0]!.voiceObserved, true);
    assert.equal(voiceEnvelopes[0]!.voiceChange, null, "mute must produce voiceChange: null");
    assert.equal(voiceEnvelopes[1]!.voiceObserved, true);
    assert.equal(voiceEnvelopes[1]!.voiceChange, null, "deafen/camera must produce voiceChange: null");

    assert.equal(voiceEnvelopes[2]!.voiceObserved, true);
    assert.equal(voiceEnvelopes[2]!.voiceChange?.from, LOUNGE);
    assert.equal(voiceEnvelopes[2]!.voiceChange?.to, GAMES);

    assert.equal(voiceEnvelopes[3]!.voiceObserved, true);
    assert.equal(voiceEnvelopes[3]!.voiceChange?.from, GAMES);
    assert.equal(voiceEnvelopes[3]!.voiceChange?.to, null);

    assert.equal(voiceEnvelopes[4]!.voiceObserved, true);
    assert.equal(voiceEnvelopes[4]!.voiceChange?.from, undefined);
    assert.equal(voiceEnvelopes[4]!.voiceChange?.to, LOUNGE);

    // RESUMED keeps VoiceStates intact: ANA muting in LOUNGE still produces null
    ws1.receive({ op: GatewayOp.DISPATCH, s: 8, t: "RESUMED", d: {} });
    ws1.receive({ op: GatewayOp.DISPATCH, s: 9, t: "VOICE_STATE_UPDATE", d: voiceState(ANA, LOUNGE, { self_mute: true }) });

    // Fresh READY clears stale VoiceStates: ANA updating in LOUNGE without GUILD_CREATE is observed fresh
    ws1.receive({ op: GatewayOp.DISPATCH, s: 10, t: "READY", d: { session_id: "sess-2", resume_gateway_url: "wss://resume.discord.gg", user: { id: SHARED_APP } } });
    ws1.receive({ op: GatewayOp.DISPATCH, s: 11, t: "VOICE_STATE_UPDATE", d: voiceState(ANA, LOUNGE) });

    await Promise.all(pending);
    const afterVoice = dispatches.filter((e) => e.type === "VOICE_STATE_UPDATE");
    assert.equal(afterVoice[5]!.voiceChange, null, "RESUMED preserves voice occupancy");
    assert.deepEqual(
      afterVoice[5]!.channelOccupants?.map((o) => o.userId),
      [ANA],
      "seeded guild attaches complete channelOccupants snapshot on VOICE_STATE_UPDATE",
    );
    assert.equal(afterVoice[6]!.voiceChange?.from, undefined, "fresh READY clears stale voice occupancy");
    assert.equal(afterVoice[6]!.voiceChange?.to, LOUNGE);
    assert.equal(afterVoice[6]!.channelOccupants, undefined, "unseeded guild after READY must omit channelOccupants");
  });

  it("GatewayBucketEngine (app) tracks per-app VoiceStates cleanly across GUILD_CREATE, toggles, moves, leaves, and READY", async () => {
    const sockets: FakeWebSocket[] = [];
    const dispatches: GatewayDispatchEnvelope[] = [];
    const pending: Promise<unknown>[] = [];

    const engine = new GatewayBucketEngine({
      bucketName: "app-bucket-0",
      kind: "app",
      bucketIndex: 0,
      bucketCount: 1,
      useInternalTimers: false,
      jitter: false,
      connectWaveDelayMs: 0,
      waitUntil: (p) => { pending.push(p); },
      createWebSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      onDispatch: (envelope) => {
        dispatches.push(envelope);
      },
    });

    await engine.reconcile([appSpecFromPoolSpec({ applicationId: OWN_APP, token: "app-tok", generation: 1, botUserId: OWN_BOT_USER })]);
    const ws = sockets[0]!;
    ws.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    ws.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "app-s1", resume_gateway_url: "wss://resume.discord.gg", user: { id: OWN_BOT_USER } } });
    ws.receive({
      op: GatewayOp.DISPATCH,
      s: 2,
      t: "GUILD_CREATE",
      d: { id: GUILD, name: "App Guild", voice_states: [{ user_id: BO, channel_id: LOUNGE }] },
    });

    ws.receive({ op: GatewayOp.DISPATCH, s: 3, t: "VOICE_STATE_UPDATE", d: voiceState(BO, LOUNGE, { self_mute: true }) });
    ws.receive({ op: GatewayOp.DISPATCH, s: 4, t: "VOICE_STATE_UPDATE", d: voiceState(BO, GAMES) });
    ws.receive({ op: GatewayOp.DISPATCH, s: 5, t: "VOICE_STATE_UPDATE", d: voiceState(BO, null) });
    ws.receive({ op: GatewayOp.DISPATCH, s: 6, t: "VOICE_STATE_UPDATE", d: voiceState(ANA, LOUNGE) });

    await Promise.all(pending);

    const voiceEnvelopes = dispatches.filter((e) => e.type === "VOICE_STATE_UPDATE");
    assert.equal(voiceEnvelopes.length, 4);
    assert.equal(voiceEnvelopes[0]!.voiceObserved, true);
    assert.equal(voiceEnvelopes[0]!.voiceChange, null);
    assert.equal(voiceEnvelopes[1]!.voiceChange?.from, LOUNGE);
    assert.equal(voiceEnvelopes[1]!.voiceChange?.to, GAMES);
    assert.equal(voiceEnvelopes[2]!.voiceChange?.from, GAMES);
    assert.equal(voiceEnvelopes[2]!.voiceChange?.to, null);
    assert.equal(voiceEnvelopes[3]!.voiceChange?.from, undefined);
    assert.equal(voiceEnvelopes[3]!.voiceChange?.to, LOUNGE);
    assert.deepEqual(
      voiceEnvelopes[3]!.channelOccupants?.map((o) => o.userId),
      [ANA],
      "GatewayBucketEngine attaches complete channelOccupants when guild is seeded by GUILD_CREATE",
    );
    assert.deepEqual(
      engine.channelOccupants(`app:${OWN_APP}`, GUILD, LOUNGE).occupants?.map((o) => o.userId),
      [ANA],
      "GatewayBucketEngine.channelOccupants returns live reconciled snapshot",
    );
  });

  it("GatewayControlDO exposes POST /voice/occupants from persisted chunked VoiceStates checkpoints for both shared and BYO apps", async () => {
    const sharedStorage = new MemoryStorage();
    const sharedDo = new GatewayControlDO(
      { storage: sharedStorage, waitUntil: () => {}, id: { name: "shared-shard-0" } },
      { INTERNAL_SECRET: "sec-occ", DISCORD_TOKEN: "tok" },
    );

    // Before GUILD_CREATE checkpoint: complete=false
    const unseededRes = await sharedDo.fetch(
      new Request("https://gateway.internal/voice/occupants", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-occ" },
        body: JSON.stringify({ guild: GUILD, channel: LOUNGE }),
      }),
    );
    assert.equal(unseededRes.status, 200);
    assert.deepEqual(await unseededRes.json(), { ok: true, complete: false, occupants: null });

    // Persist a shared engine checkpoint after GUILD_CREATE + VOICE_STATE_UPDATE
    let sharedWs!: FakeWebSocket;
    const sharedEngine = new GatewayBucketEngine({
      bucketName: "shared-shard-0",
      kind: "shared",
      useInternalTimers: false,
      jitter: false,
      connectWaveDelayMs: 0,
      createWebSocket: () => (sharedWs = new FakeWebSocket()),
      onDispatch: () => {},
    });
    await sharedEngine.reconcile([sharedSpecFromConfig({ shardId: 0, totalShards: 1, token: "tok" })]);
    sharedWs.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    sharedWs.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "s-occ", resume_gateway_url: "wss://resume.discord.gg" } });
    sharedWs.receive({
      op: GatewayOp.DISPATCH,
      s: 2,
      t: "GUILD_CREATE",
      d: { id: GUILD, name: "Occ Guild", voice_states: [{ user_id: ANA, channel_id: LOUNGE }] },
    });
    sharedWs.receive({
      op: GatewayOp.DISPATCH,
      s: 3,
      t: "VOICE_STATE_UPDATE",
      d: voiceState(BO, LOUNGE),
    });
    const cp = await sharedEngine.rotateForNextStep();
    const cpRes = await sharedDo.fetch(
      new Request("https://gateway.internal/checkpoint", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-occ" },
        body: JSON.stringify({ workflowGeneration: 0, checkpoint: cp }),
      }),
    );
    assert.equal(cpRes.status, 200);

    const seededRes = await sharedDo.fetch(
      new Request("https://gateway.internal/voice/occupants", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-occ" },
        body: JSON.stringify({ guild: GUILD, channel: LOUNGE }),
      }),
    );
    assert.equal(seededRes.status, 200);
    const seededBody = (await seededRes.json()) as { ok: boolean; complete: boolean; occupants: Array<{ userId: string }> };
    assert.equal(seededBody.ok, true);
    assert.equal(seededBody.complete, true);
    assert.deepEqual(seededBody.occupants.map((o) => o.userId), [ANA, BO]);

    // BYO app bucket /voice/occupants
    const appStorage = new MemoryStorage();
    const appDo = new GatewayControlDO(
      { storage: appStorage, waitUntil: () => {}, id: { name: "app-bucket-0" } },
      { INTERNAL_SECRET: "sec-occ" },
    );
    let appWs!: FakeWebSocket;
    const appEngine = new GatewayBucketEngine({
      bucketName: "app-bucket-0",
      kind: "app",
      useInternalTimers: false,
      jitter: false,
      connectWaveDelayMs: 0,
      createWebSocket: () => (appWs = new FakeWebSocket()),
      onDispatch: () => {},
    });
    await appEngine.reconcile([appSpecFromPoolSpec({ applicationId: OWN_APP, token: "app-tok", generation: 1, botUserId: OWN_BOT_USER })]);
    appWs.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
    appWs.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: "as-occ", resume_gateway_url: "wss://resume.discord.gg", user: { id: OWN_BOT_USER } } });
    appWs.receive({
      op: GatewayOp.DISPATCH,
      s: 2,
      t: "GUILD_CREATE",
      d: { id: GUILD, name: "App Occ Guild", voice_states: [{ user_id: BO, channel_id: LOUNGE }] },
    });
    const appCp = await appEngine.rotateForNextStep();
    await appDo.fetch(
      new Request("https://gateway.internal/checkpoint", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-occ" },
        body: JSON.stringify({ workflowGeneration: 0, checkpoint: appCp }),
      }),
    );
    const appRes = await appDo.fetch(
      new Request("https://gateway.internal/voice/occupants", {
        method: "POST",
        headers: { "content-type": "application/json", "x-internal-secret": "sec-occ" },
        body: JSON.stringify({ applicationId: OWN_APP, guild: GUILD, channel: LOUNGE }),
      }),
    );
    assert.equal(appRes.status, 200);
    const appBody = (await appRes.json()) as { ok: boolean; complete: boolean; occupants: Array<{ userId: string }> };
    assert.equal(appBody.ok, true);
    assert.equal(appBody.complete, true);
    assert.deepEqual(appBody.occupants.map((o) => o.userId), [BO]);
  });

  it("handleWorkerRequest routes DO-observed VOICE_STATE_UPDATE envelopes accurately for shared and BYO apps (no spurious joins)", async () => {
    const { pool } = await testDatabase();
    const db = pool();
    await db.query("insert into users (id, name) values ('owner-1', 'Owner')");
    await db.query(
      `insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status)
       values ($1, 'owner-1', $2, 'Own App', 'pk', 'tok', 'ready')`,
      [OWN_APP, OWN_BOT_USER],
    );
    await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Voice Guild', true)", [GUILD]);
    const voiceManifest: BotManifest = { voice: true };
    await db.query(
      "insert into discord_bots (bot, name, app, manifest) values ('shared-voice-bot', 'SharedVoice', null, $1), ('own-voice-bot', 'OwnVoice', $2, $1)",
      [JSON.stringify(voiceManifest), OWN_APP],
    );
    await db.query("insert into app_bots (bot, owner) values ('shared-voice-bot', 'owner-1'), ('own-voice-bot', 'owner-1')");
    await db.query(
      "insert into bot_versions (bot, version, script, manifest) values ('shared-voice-bot', 1, '', $1), ('own-voice-bot', 1, '', $1)",
      [JSON.stringify(voiceManifest)],
    );
    await db.query("insert into bot_releases (bot, version) values ('shared-voice-bot', 1), ('own-voice-bot', 1)");
    await db.query(
      "insert into discord_bindings (bot, guild, channels, all_channels) values ('shared-voice-bot', $1, '{}', true), ('own-voice-bot', $1, '{}', true)",
      [GUILD],
    );

    const env: WorkerEnv = {
      INTERNAL_SECRET: "sec-voice",
      DISCORD_APPLICATION_ID: SHARED_APP,
      DISCORD_TOKEN: "tok",
    };

    const runDispatchSequence = async (source: "shared" | "app") => {
      const sockets: FakeWebSocket[] = [];
      const envelopes: GatewayDispatchEnvelope[] = [];
      const pending: Promise<unknown>[] = [];

      const engine = new GatewayBucketEngine({
        bucketName: source === "shared" ? "shared-shard-0" : "app-bucket-0",
        kind: source,
        bucketIndex: 0,
        bucketCount: 1,
        useInternalTimers: false,
        jitter: false,
        connectWaveDelayMs: 0,
        waitUntil: (p) => { pending.push(p); },
        createWebSocket: () => { const ws = new FakeWebSocket(); sockets.push(ws); return ws; },
        onDispatch: (e) => { envelopes.push(JSON.parse(JSON.stringify(e)) as GatewayDispatchEnvelope); },
      });
      await engine.reconcile(
        source === "shared"
          ? [sharedSpecFromConfig({ shardId: 0, totalShards: 1, token: "t" })]
          : [appSpecFromPoolSpec({ applicationId: OWN_APP, token: "t", generation: 1, botUserId: OWN_BOT_USER })],
      );

      const ws = sockets[0]!;
      ws.receive({ op: GatewayOp.HELLO, d: { heartbeat_interval: 41_250 } });
      ws.receive({ op: GatewayOp.DISPATCH, s: 1, t: "READY", d: { session_id: `${source}-s1`, resume_gateway_url: "wss://resume.discord.gg", user: { id: source === "shared" ? SHARED_APP : OWN_BOT_USER } } });
      ws.receive({ op: GatewayOp.DISPATCH, s: 2, t: "GUILD_CREATE", d: { id: GUILD, name: "Voice Guild", voice_states: [{ user_id: BO, channel_id: LOUNGE }] } });
      ws.receive({ op: GatewayOp.DISPATCH, s: 3, t: "VOICE_STATE_UPDATE", d: voiceState(BO, LOUNGE, { self_mute: true }) });
      ws.receive({ op: GatewayOp.DISPATCH, s: 4, t: "VOICE_STATE_UPDATE", d: voiceState(BO, LOUNGE, { self_deaf: true, self_video: true }) });
      ws.receive({ op: GatewayOp.DISPATCH, s: 5, t: "VOICE_STATE_UPDATE", d: voiceState(BO, GAMES) });
      ws.receive({ op: GatewayOp.DISPATCH, s: 6, t: "VOICE_STATE_UPDATE", d: voiceState(BO, null) });
      ws.receive({ op: GatewayOp.DISPATCH, s: 7, t: "VOICE_STATE_UPDATE", d: voiceState(ANA, LOUNGE) });
      await Promise.all(pending);

      const emitted: VoiceEvent[] = [];
      for (const envelope of envelopes.filter((e) => e.type === "VOICE_STATE_UPDATE")) {
        const res = await handleWorkerRequest(
          new Request("https://bots.camelai.com/_internal/gateway/dispatch", {
            method: "POST",
            headers: { "content-type": "application/json", "x-internal-secret": "sec-voice" },
            body: JSON.stringify(envelope),
          }),
          env,
          undefined,
          {
            db,
            apiState: createApiState(),
            onDispatchEvent: async (ev: BotEvent) => {
              if (ev.kind === "voice") emitted.push(ev);
            },
          },
        );
        assert.equal(res.status, 200);
      }
      return emitted;
    };

    const sharedEvents = await runDispatchSequence("shared");
    assert.deepEqual(
      sharedEvents.map((e) => [e.bot, e.action, e.user.id, e.from, e.channel]),
      [
        ["shared-voice-bot", "move", BO, LOUNGE, GAMES],
        ["shared-voice-bot", "leave", BO, GAMES, null],
        ["shared-voice-bot", "join", ANA, undefined, LOUNGE],
      ],
      "shared gateway: mute/deafen/camera emit nothing; move & leave preserve from; join is clean",
    );

    const appEvents = await runDispatchSequence("app");
    assert.deepEqual(
      appEvents.map((e) => [e.bot, e.action, e.user.id, e.from, e.channel]),
      [
        ["own-voice-bot", "move", BO, LOUNGE, GAMES],
        ["own-voice-bot", "leave", BO, GAMES, null],
        ["own-voice-bot", "join", ANA, undefined, LOUNGE],
      ],
      "BYO app gateway: mute/deafen/camera emit nothing; move & leave preserve from; join is clean",
    );
  });
});

describe("P1 #23: Cross-request Activities & ClientLimit isolate state persistence", () => {
  afterEach(() => {
    resetDiscordGuard();
    takeDiscordResponses();
  });

  it("createApiState() uses lazy key generation (no crypto at module global scope) and persists ClientLimit across separate createApi() calls", async () => {
    const apiState = createApiState();
    assert.equal(apiState.reportLimit.key, null, "no randomBytes at module top level");
    assert.equal(apiState.appErrors.key, null, "no randomBytes at module top level");
    assert.equal(apiState.activities.refusedCodes.key, null, "no randomBytes at module top level");
    assert.equal("pending" in apiState.activities, false, "no Promises in shared ActivitiesState");
    assert.equal("exchangesInFlight" in apiState.activities, false, "no in-flight counters in shared ActivitiesState");

    let now = Date.UTC(2026, 10, 29, 12, 0, 10);
    const reports: string[] = [];

    const makeFreshApi = () =>
      createApi({
        publicUrl: "https://bots.camelai.com",
        now: () => now,
        state: apiState,
        discord: { clientId: SHARED_APP, clientSecret: "secret" },
        bots: {} as Bots,
        ideas: {} as never,
        directory: {} as never,
        auth: {
          session: async () => null,
        } as unknown as Auth,
        publicLinks: {
          report: async (code: string) => {
            reports.push(code);
          },
        } as never,
      });

    // Public report limit is 5/min per IP — each call instantiates a BRAND NEW createApi() sharing apiState!
    for (let i = 0; i < 5; i++) {
      const res = await makeFreshApi()(
        new Request("https://bots.camelai.com/api/public-bots/abc123/report", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-requested-with": "camel",
            "cf-connecting-ip": "203.0.113.42",
          },
          body: JSON.stringify({ reason: "spam", detail: "test" }),
        }),
      );
      assert.equal(res?.status, 204, `report ${i + 1} should pass`);
    }
    assert.equal(reports.length, 5);
    assert.ok(Buffer.isBuffer(apiState.reportLimit.key), "key lazily created on first request");

    const blockedReport = await makeFreshApi()(
      new Request("https://bots.camelai.com/api/public-bots/abc123/report", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-requested-with": "camel",
          "cf-connecting-ip": "203.0.113.42",
        },
        body: JSON.stringify({ reason: "spam", detail: "test" }),
      }),
    );
    assert.equal(blockedReport?.status, 429);
    const blockedBody = (await blockedReport!.json()) as { error: { code: string } };
    assert.equal(blockedBody.error.code, "public_report_limited");

    // Next minute resets the shared sliding-window counter cleanly
    now += 60_000;
    const afterMinute = await makeFreshApi()(
      new Request("https://bots.camelai.com/api/public-bots/abc123/report", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-requested-with": "camel",
          "cf-connecting-ip": "203.0.113.42",
        },
        body: JSON.stringify({ reason: "spam", detail: "test" }),
      }),
    );
    assert.equal(afterMinute?.status, 204);

    // Direct ClientLimit with shared state across separate instances
    const limitState = createClientLimitState();
    const l1 = new ClientLimit(2, () => now, limitState);
    const l2 = new ClientLimit(2, () => now, limitState);
    assert.equal(l1.take("client-a"), true);
    assert.equal(l2.take("client-a"), true);
    assert.equal(new ClientLimit(2, () => now, limitState).take("client-a"), false);
  });

  it("Activities persists exchangesHeldUntil, refusedCodes, instances cache, and ended cache across separate createApi() calls", async () => {
    const startNow = Date.UTC(2026, 10, 29, 13, 0, 0);
    const { pool } = await testDatabase({ now: new Date(startNow) });
    const db = pool();
    const vault = new LocalTokenVault(randomBytes(32));
    const secret = randomBytes(32).toString("hex");
    const origin = "https://bots.camelai.com";
    const apiBase = "https://discord.example.test/api/v10";
    const apps = new DiscordApps({ db, vault, publicUrl: origin, sharedApplicationId: SHARED_APP });

    const manifest: BotManifest = {
      storage: "server",
      ui: {
        data: { rows: { access: "member", input: { type: "object" } } },
        methods: { join: { access: "member", input: { type: "object" } } },
      },
    };
    const compiled = compilePages(
      {
        "ui/index.tsx":
          'import { Page, Text, Button, bot } from "@camel/ui"; export default <Page title="Home" access="member"><Text>{bot.data("rows")}</Text><Button label="Join" action={bot.method("join")} /></Page>;',
      },
      manifest,
    );
    assert.deepEqual(compiled.problems, []);

    await db.query("insert into users (id, name) values ($1, 'Member')", [ANA]);
    await db.query(
      `insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status)
       values ($1, $2, $1, 'Shared', 'pk', 'tok', 'ready')`,
      [SHARED_APP, ANA],
    );
    await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Act Guild', true)", [GUILD]);
    await db.query("insert into discord_bots (bot, name, app) values ('act-bot-1', 'ActBot', null)");
    await db.query("insert into app_bots (bot, owner) values ('act-bot-1', $1)", [ANA]);
    await db.query("insert into bot_versions (bot, version, script, manifest, pages) values ('act-bot-1', 1, '', $1, $2)", [
      JSON.stringify(manifest),
      JSON.stringify(compiled.pages),
    ]);
    await db.query("insert into bot_releases (bot, version) values ('act-bot-1', 1)");
    await db.query("insert into discord_bindings (bot, guild) values ('act-bot-1', $1)", [GUILD]);

    const apiState = createApiState();
    let now = startNow;
    let exchangeCalls = 0;
    let instanceReads = 0;
    let exchangeReply: (() => Response) | null = null;
    let instanceReply: (() => unknown) | null = null;
    const goodCode = randomBytes(20).toString("hex");
    const accessToken = randomBytes(24).toString("hex");

    const makeFreshApi = () => {
      let authorize!: Parameters<Bots["setPageAuthorizer"]>[0];
      const bots = {
        setPageAuthorizer(fn: typeof authorize) { authorize = fn; },
        pageRevision: async () => ({ version: 1 }),
        pageBuild: async (_user: string, _bot: string, _preview: boolean, guild: string | null) => ({
          version: 1,
          manifest,
          pages: compiled.pages,
          config: {},
          guild: { id: guild, name: "Act Guild" },
        }),
        runPage: async (_bot: string, _user: string, _build: unknown, event: PageEvent) => {
          await authorize(event, 0);
          return { ok: true, result: "ok" };
        },
      } as unknown as Bots;

      const auth = Object.assign(new Auth({ db, publicUrl: origin, clientId: SHARED_APP, clientSecret: secret, sessionSecret: secret, apiBase }), {
        session: async () => null,
        discord: async <T>(_token: string, path: string): Promise<T> => {
          if (path === "/users/@me") {
            return { id: ANA, username: "ana", global_name: "Ana", avatar: null, locale: "en-US" } as T;
          }
          return [{ id: GUILD, name: "Act Guild", icon: null, permissions: "0" }] as T;
        },
      });

      return createApi({
        publicUrl: origin,
        now: () => now,
        state: apiState,
        bots,
        auth,
        apps,
        directory: {} as never,
        ideas: {} as never,
        discord: { clientId: SHARED_APP, clientSecret: secret, apiBase },
        guildAccess: new GuildAccess({ db, auth, targets: {} as never }),
        activity: {
          db,
          vault,
          secret,
          fetch: async () => {
            exchangeCalls++;
            if (exchangeReply) return exchangeReply();
            return Response.json({ access_token: accessToken, expires_in: 7200, scope: "identify guilds" });
          },
          rest: async () => ({
            request: async <T = unknown>(_method: string, _path: string): Promise<T> => {
              instanceReads++;
              if (instanceReply) return instanceReply() as T;
              return {
                application_id: SHARED_APP,
                instance_id: "inst-1",
                users: [ANA],
                location: { guild_id: GUILD, channel_id: LOUNGE },
              } as T;
            },
          }),
        },
      });
    };

    const callFresh = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const api = makeFreshApi();
      const res = await api(
        new Request(origin + path, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.7", ...headers },
          body: JSON.stringify(body),
        }),
      );
      assert.ok(res);
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };

    // 1. exchangesHeldUntil persists across fresh createApi() invocations
    exchangeReply = () => Response.json({ retry_after: 5 }, { status: 429 });
    const r1 = await callFresh("/activity/api/session", { app: SHARED_APP, code: goodCode, instance: "inst-1" });
    assert.equal(r1.status, 429);
    assert.equal(r1.body.error.code, "rate_limited");
    assert.equal(exchangeCalls, 1);

    // Brand-new createApi() MUST immediately honor exchangesHeldUntil WITHOUT calling fetch!
    exchangeReply = null;
    const r2 = await callFresh("/activity/api/session", { app: SHARED_APP, code: goodCode, instance: "inst-1" });
    assert.equal(r2.status, 429);
    assert.equal(r2.body.error.code, "rate_limited");
    assert.equal(exchangeCalls, 1, "must NOT hit Discord OAuth while held");

    // Advance past hold -> next fresh createApi() succeeds and opens a session!
    now += 5_100;
    const r3 = await callFresh("/activity/api/session", { app: SHARED_APP, code: goodCode, instance: "inst-1" });
    assert.equal(r3.status, 200);
    assert.equal(exchangeCalls, 2);
    assert.equal(instanceReads, 1);
    const bearer = r3.body.session as string;
    assert.ok(bearer);

    // 2. instances cache persists across fresh createApi() invocations!
    // Opening the session cached inst-1 in apiState.activities.instances.
    // Calling /activity/api/pages/call on TWO separate fresh createApi() calls must reuse that cache (zero extra Discord REST reads!).
    const call1 = await callFresh(
      "/activity/api/pages/call",
      { version: 1, id: "activity-call-1", method: "join", args: {} },
      { authorization: `Bearer ${bearer}` },
    );
    assert.equal(call1.status, 200);
    assert.equal(instanceReads, 1, "first page call on fresh createApi() must hit cached instance");

    const call2 = await callFresh(
      "/activity/api/pages/call",
      { version: 1, id: "activity-call-2", method: "join", args: {} },
      { authorization: `Bearer ${bearer}` },
    );
    assert.equal(call2.status, 200);
    assert.equal(instanceReads, 1, "second page call on fresh createApi() must still hit cached instance");

    // 3. ended cache persists across fresh createApi() invocations!
    instanceReply = () => {
      throw new DiscordApiError("GET", `/applications/${SHARED_APP}/activity-instances/inst-gone`, 404, {});
    };
    const gone1 = await callFresh("/activity/api/session", { app: SHARED_APP, code: goodCode, instance: "inst-gone" });
    assert.equal(gone1.status, 403);
    assert.equal(gone1.body.error.code, "activity_instance");
    assert.equal(instanceReads, 2);

    const gone2 = await callFresh("/activity/api/session", { app: SHARED_APP, code: goodCode, instance: "inst-gone" });
    assert.equal(gone2.status, 403);
    assert.equal(gone2.body.error.code, "activity_instance");
    assert.equal(instanceReads, 2, "404 ended cache persists across fresh createApi() calls");

    // 4. refusedCodes persists across 20 separate createApi() calls, blocking the 21st!
    instanceReply = null;
    exchangeReply = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    const callsBefore = exchangeCalls;
    for (let i = 0; i < 20; i++) {
      const bad = await callFresh(
        "/activity/api/session",
        { app: SHARED_APP, code: randomBytes(20).toString("hex"), instance: "inst-1" },
        { "cf-connecting-ip": "198.51.100.99" },
      );
      assert.equal(bad.status, 401);
      assert.equal(bad.body.error.code, "activity_code");
    }
    assert.equal(exchangeCalls, callsBefore + 20);

    const throttled = await callFresh(
      "/activity/api/session",
      { app: SHARED_APP, code: randomBytes(20).toString("hex"), instance: "inst-1" },
      { "cf-connecting-ip": "198.51.100.99" },
    );
    assert.equal(throttled.status, 429);
    assert.equal(throttled.body.error.code, "activity_busy");
    assert.equal(exchangeCalls, callsBefore + 20, "21st bad code refused locally before calling Discord");
  });

  it("GET /api/bots/:id/live re-checks access and session validity periodically and caps concurrent streams per user", async () => {
    const apiState = createApiState();
    let now = Date.UTC(2026, 10, 30, 0, 0, 0);
    let sessionAlive = true;
    let hasAccess = true;
    let workedChecks = 0;

    const makeApi = () =>
      createApi({
        publicUrl: "https://bots.camelai.com",
        now: () => now,
        state: apiState,
        live: { pollMs: 10, accessCheckMs: 50, maxMs: 60_000, maxPerUser: 2 },
        discord: { clientId: SHARED_APP, clientSecret: "secret" },
        ideas: {} as never,
        directory: {} as never,
        auth: {
          session: async () =>
            sessionAlive
              ? { id: "sess-1", user: { id: "user-live-1", name: "Ana", avatarUrl: null } }
              : null,
        } as unknown as Auth,
        bots: {
          worked: async () => {
            workedChecks++;
            if (!hasAccess) throw notFound("No such bot");
            return { bot: "bot-1", previewGeneration: 1, owner: "user-live-1" };
          },
          latestIds: async () => ({ event: 0, log: 0 }),
          after: async () => ({ events: [], logs: [] }),
        } as unknown as Bots,
      });

    const openLive = () =>
      makeApi()(new Request("https://bots.camelai.com/api/bots/bot-1/live"));

    // 1. Concurrent per-user cap (maxPerUser=2) persists across separate createApi() calls.
    const r1 = (await openLive())!;
    const r2 = (await openLive())!;
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const r3 = (await openLive())!;
    assert.equal(r3.status, 429);
    assert.equal((await r3.json() as { error: { code: string } }).error.code, "too_many_live_streams");

    // Cancelling one stream frees its slot immediately.
    await r2.body!.cancel();
    const r4 = (await openLive())!;
    assert.equal(r4.status, 200);
    await r4.body!.cancel();

    // 2. Revoking bot access closes an open stream cleanly on the next periodic access re-check.
    const reader1 = r1.body!.getReader();
    const firstChunk = await reader1.read();
    assert.equal(firstChunk.done, false);
    assert.match(new TextDecoder().decode(firstChunk.value), /: live/);

    const checksBefore = workedChecks;
    hasAccess = false;
    now += 100; // advance past accessCheckMs (50ms)
    for (let i = 0; i < 20; i++) {
      const next = await reader1.read();
      if (next.done) break;
    }
    assert.ok(workedChecks > checksBefore, "live stream must re-check bots.worked periodically");
    assert.equal((await reader1.read()).done, true, "stream must close cleanly once access is revoked");
    assert.equal(apiState.liveStreams.get("user-live-1"), undefined, "closed stream must release its concurrency slot");

    // 3. Banning / invalidating the user's session also closes an open stream cleanly.
    hasAccess = true;
    const r5 = (await openLive())!;
    assert.equal(r5.status, 200);
    const reader5 = r5.body!.getReader();
    assert.equal((await reader5.read()).done, false);
    sessionAlive = false;
    now += 100;
    for (let i = 0; i < 20; i++) {
      const next = await reader5.read();
      if (next.done) break;
    }
    assert.equal((await reader5.read()).done, true, "stream must close cleanly once session is revoked/banned");
    assert.equal(apiState.liveStreams.get("user-live-1"), undefined);
  });

  it("upload & dictation routes reject malformed x-file-name with 400, bound streaming body sizes with 413, and rate-limit dictation", async () => {
    const apiState = createApiState();
    const now = Date.UTC(2026, 10, 30, 1, 0, 0);
    let dictateCalls = 0;

    const makeApi = () =>
      createApi({
        publicUrl: "https://bots.camelai.com",
        now: () => now,
        state: apiState,
        discord: { clientId: SHARED_APP, clientSecret: "secret" },
        ideas: {} as never,
        directory: {} as never,
        auth: {
          session: async () => ({ id: "sess-up", user: { id: "user-up-1", name: "Ana", avatarUrl: null } }),
        } as unknown as Auth,
        bots: {
          worked: async () => ({ bot: "bot-1", previewGeneration: 1, owner: "user-up-1" }),
          uploadPreviewFile: async () => { throw new Error("should not be reached"); },
        } as unknown as Bots,
        builder: {
          uploadFile: async () => { throw new Error("should not be reached"); },
        } as never,
        dictate: async () => {
          dictateCalls++;
          return { text: "ok", seconds: 1 };
        },
      });

    const csrf = { "x-requested-with": "fetch", origin: "https://bots.camelai.com" };

    // 1. Malformed x-file-name returns 400 (never unhandled 500 URIError).
    const badPreviewName = (await makeApi()(new Request("https://bots.camelai.com/api/bots/bot-1/preview/files", {
      method: "POST",
      headers: { ...csrf, "x-file-name": "%E0%A4%A" },
      body: new Uint8Array([1, 2, 3]),
    })))!;
    assert.equal(badPreviewName.status, 400);

    const badBuilderName = (await makeApi()(new Request("https://bots.camelai.com/api/builder/files", {
      method: "POST",
      headers: { ...csrf, "x-file-name": "%ZZ" },
      body: new Uint8Array([1, 2, 3]),
    })))!;
    assert.equal(badBuilderName.status, 400);

    // 2. Oversized chunked stream (no Content-Length) is aborted with 413 before full buffering.
    const makeChunkedOver = (limitBytes: number) => {
      let chunksEmitted = 0;
      const chunk = new Uint8Array(1024 * 1024);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksEmitted++;
          if (chunksEmitted * chunk.byteLength > limitBytes + 4 * 1024 * 1024) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
      });
      return { stream, getChunksEmitted: () => chunksEmitted };
    };

    const bigPreview = makeChunkedOver(PREVIEW_FILE_LIMITS.bytes);
    const previewTooLarge = (await makeApi()(new Request("https://bots.camelai.com/api/bots/bot-1/preview/files", {
      method: "POST",
      headers: { ...csrf, "x-file-name": "huge.bin" },
      body: bigPreview.stream,
      duplex: "half",
    } as RequestInit)))!;
    assert.equal(previewTooLarge.status, 413);
    assert.ok(bigPreview.getChunksEmitted() <= 22, `expected early abort, emitted ${bigPreview.getChunksEmitted()} chunks`);

    // Content-Length header check rejects oversized dictation immediately with 413.
    const dictTooLarge = (await makeApi()(new Request("https://bots.camelai.com/api/dictation", {
      method: "POST",
      headers: { ...csrf, "content-type": "audio/wav", "content-length": String(DICTATION_LIMITS.bytes + 1) },
      body: new Uint8Array([1]),
    })))!;
    assert.equal(dictTooLarge.status, 413);

    // 3. Per-user dictation rate limit (20/min) persists across createApi() calls via apiState.dictations.
    // Note: dictTooLarge above consumed 1 slot before its 413 check, so 19 more succeed and the next returns 429.
    for (let i = 0; i < 19; i++) {
      const okRes = (await makeApi()(new Request("https://bots.camelai.com/api/dictation", {
        method: "POST",
        headers: { ...csrf, "content-type": "audio/wav" },
        body: new Uint8Array([1, 2, 3, 4]),
      })))!;
      assert.equal(okRes.status, 200, `dictation ${i + 1} should pass`);
    }
    assert.equal(dictateCalls, 19);
    const rateLimited = (await makeApi()(new Request("https://bots.camelai.com/api/dictation", {
      method: "POST",
      headers: { ...csrf, "content-type": "audio/wav" },
      body: new Uint8Array([1, 2, 3, 4]),
    })))!;
    assert.equal(rateLimited.status, 429);
    assert.equal((await rateLimited.json() as { error: { code: string } }).error.code, "rate_limited");
    assert.equal(dictateCalls, 19);
  });
});

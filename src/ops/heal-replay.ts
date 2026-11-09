import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { constants, gzip } from "node:zlib";
import type { BotEvent, BotHost, BotManifest, BotVersion, Json } from "../types.ts";
import { HostError } from "../discord/index.ts";
import { RecordingDiscordHost } from "../app/preview.ts";
import { toolLimits } from "../app/dispatcher.ts";
import { runEvent, type CodeExecutor } from "../runtime/index.ts";
import { DEFAULT_LIMITS, type SqliteWorkers } from "../storage/index.ts";
import type { RestoreInput } from "../storage/local-db.ts";
import { GENESIS } from "../storage/log.ts";
import { classifyFailure, kindKey } from "./heal.ts";
import type { ReplayRun } from "./heal-verdict.ts";

/**
 * Self-healing's replay (docs/operations/self-heal.md): a bundle run against stored event payloads
 * (bot_event_payloads: failed events and sampled successes), as a preview runs one, with nothing reaching anyone:
 * - Discord is the preview's RecordingDiscordHost: what the bot sends is checked as the live host checks it (sizes,
 *   embeds, layouts, which is how a validation failure reproduces) and recorded, never sent. Any channel is accepted.
 * - Its data is a copy of the bot's database (Dispatcher.exportDatabase, read on its owner), opened in a scratch
 *   directory on a SQLite worker thread (`workers`), as a live bot's is, so a slow statement never stalls the node's
 *   main thread; each event runs in its own transaction, rolled back after it, so each starts from the same copy.
 *   A bot with per-server storage (`storage: "server"`) runs each event as live does (src/app/event-stores.ts): against
 *   a copy of its server's database (`server`; an empty one for a server without) with the shared copy as ctx.shared,
 *   or against the shared copy when the event has no server.
 * - The version's migrations (`manifest.migrations`, `sharedMigrations`) are applied to each database before the
 *   handler, as live, inside the event's transaction: a migration that fails is the event's failure, and none is kept.
 * - ctx.ai and ctx.decide are real (an AI timeout reproduces only so), paid by the attempt (`ai`, `decide`); without
 *   them, they fail.
 * - ctx.fetch: GET and HEAD go out through the outbound policy (`fetch`); any other method gets an empty 200 and does
 *   nothing. Game-server status, schedules, agent turns, voice, images and transcription do nothing (each says so,
 *   the same on both versions, so a difference between them is the fix's).
 */
export interface ReplayInput {
  bot: string;
  script: string;
  manifest: BotManifest;
  /** Events as captured (capturePayload), by their bot_events id. */
  events: Array<{ id: string; payload: Json }>;
  /** The bot's database (its shared one, with per-server storage), as an SQLite file; null runs against an empty one. */
  database: Uint8Array | null;
  /**
   * With per-server storage: a server's database by guild id, asked for when an event of that server is reached (again
   * when a later event comes back to it: one server's copy is open at a time); null, or no reader, starts it empty.
   */
  server?: (guild: string) => Promise<Uint8Array | null>;
  /** Where the copy is opened: SQLite worker threads (the healer's own). */
  workers: SqliteWorkers;
  pool?: CodeExecutor;
  ai?: BotHost["ai"];
  /** ctx.decide, real as ctx.ai is, paid by the attempt; without it, it fails. */
  decide?: BotHost["decide"];
  fetch?: BotHost["fetch"];
  /** The bot's secrets, for the GET and HEAD its code sends them in. */
  secrets?: BotHost["secrets"];
  /** Stops between events. */
  signal?: AbortSignal;
}

/**
 * A captured payload as an event again: an interaction's token is a placeholder (the recording host never uses it). A
 * payload cut at capture (`truncated`) can't be replayed: null.
 */
export function eventOf(payload: Json): BotEvent | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || "truncated" in payload || typeof payload.kind !== "string") return null;
  const event = { ...payload } as Record<string, unknown>;
  if (event.interaction && typeof event.interaction === "object") event.interaction = { ...(event.interaction as object), token: "replay" };
  return event as unknown as BotEvent;
}

const firstLine = (text: string | undefined) => (text ?? "").split("\n")[0].slice(0, 300);

const gzipped = promisify(gzip);

/** Each event run once on the script, in order: whether it passed, and when not, its class:kind and error. */
export async function replayEvents(input: ReplayInput): Promise<ReplayRun[]> {
  const dir = await mkdtemp(join(tmpdir(), "camel-bots-heal-"));
  const { manifest } = input;
  const perServer = manifest.storage === "server";
  // A copy opened on a worker: "" is the bot's own (the shared one, with per-server storage), open throughout; a
  // server's is open only while consecutive events are its own, so one server's data is held at a time.
  const copy = async (guild: string): Promise<Slot> => {
    const slot = input.workers.pin(guild ? `heal-${input.bot}--g${guild}` : `heal-${input.bot}`, () => {});
    try {
      const data = guild ? await input.server?.(guild) ?? null : input.database;
      const restore: RestoreInput = data
        ? { snapshot: { gzipped: await gzipped(data, { level: constants.Z_BEST_SPEED }), sha256: createHash("sha256").update(data).digest("hex"), seq: 0, hash: GENESIS, key: "heal-replay" }, rows: [] }
        : { rows: [] };
      await slot.call("restore", join(dir, guild ? `g${guild}.sqlite` : "bot.sqlite"), DEFAULT_LIMITS, restore);
      return slot;
    } catch (error) { await slot.release().catch(() => {}); throw error; }
  };
  let main: Slot | undefined, open: { guild: string; slot: Slot } | undefined;
  const close = async () => {
    const was = open;
    open = undefined;
    if (!was) return;
    await was.slot.release().catch(() => {});
    for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(join(dir, `g${was.guild}.sqlite${suffix}`), { force: true });
  };
  // EventStores.migrate's rule: a database without a server gets the shared list with per-server storage, else the
  // bot's; a bot with one database and no `migrations` gets none (nor the table that records them).
  const migrate = async (slot: Slot, shared: boolean) => {
    const migrations = shared && perServer ? manifest.sharedMigrations : manifest.migrations;
    if (migrations === undefined && !perServer) return;
    await slot.call("migrate", migrations ?? []);
  };
  try {
    main = await copy("");
    const shared = main;
    const version: BotVersion = { bot: input.bot, version: 0, script: input.script, manifest, createdAt: Date.now() };
    const runs: ReplayRun[] = [];
    for (const { id, payload } of input.events) {
      if (input.signal?.aborted) break;
      const event = eventOf(payload);
      if (!event) continue;
      const guild = perServer && typeof event.guild === "string" && /^[0-9]+$/.test(event.guild) ? event.guild : "";
      if (open && open.guild !== guild) await close();
      if (guild && !open) open = { guild, slot: await copy(guild) };
      const slot = guild ? open!.slot : shared;
      const both = guild ? [slot, shared] : [shared];
      try {
        for (const each of both) await each.call("begin");
        const started = Date.now();
        let failed: { where: string; error: Error } | undefined;
        for (const each of both) {
          if (failed) break;
          try { await migrate(each, each === shared); }
          catch (error) { failed = { where: each === shared ? (perServer ? "shared" : "bot") : guild, error: error as Error }; }
        }
        if (failed) {
          // As the dispatcher records a MigrationError: the event failed with reason "code", before its handler ran.
          const error = `Database migration failed (${failed.where}): Storage migration failed: ${failed.error.message}`;
          runs.push({ event: id, ok: false, kind: kindKey(classifyFailure("code", error)), error: firstLine(error), wallMs: Date.now() - started });
          continue;
        }
        const host = replayHost(input, event, slot, guild ? shared : undefined);
        const outcome = await runEvent({ version, event, host, ...(input.pool ? { pool: input.pool } : {}), ...(event.kind === "tool" ? { limits: toolLimits(manifest, event.name) } : {}) });
        runs.push(outcome.ok ? { event: id, ok: true, wallMs: outcome.wallMs }
          : { event: id, ok: false, kind: kindKey(classifyFailure(outcome.reason, outcome.error)), error: firstLine(outcome.error ?? outcome.reason), wallMs: outcome.wallMs });
      } finally { for (const each of both) await each.call("abort").catch(() => {}); }
    }
    return runs;
  } finally {
    await close();
    await main?.release().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

type Slot = ReturnType<SqliteWorkers["pin"]>;

const sqlOf = (slot: Slot): BotHost["sql"] => ({
  exec: (sql, params) => slot.call("exec", sql, params),
  query: (sql, params) => slot.call("query", sql, params),
  begin: () => slot.call("beginTransaction"),
  commit: depth => slot.call("commitTransaction", depth),
  rollback: depth => slot.call("rollbackTransaction", depth),
});

const off = (what: string) => async () => { throw new HostError(`${what} does nothing in a self-healing replay`); };

/** `shared`: the bot-wide copy, when the event runs in a server's (per-server storage). */
function replayHost(input: ReplayInput, event: BotEvent, slot: Slot, shared?: Slot): BotHost {
  const discord = new RecordingDiscordHost(event, { manifest: input.manifest, live: async () => true });
  return {
    discord,
    sql: sqlOf(slot),
    ...(shared ? { shared: { sql: sqlOf(shared) } } : {}),
    fetch: async (url, init) => {
      const method = (init.method ?? "GET").toUpperCase();
      if ((method === "GET" || method === "HEAD") && input.fetch) return input.fetch(url, init);
      return { status: 200, headers: {}, body: "" };
    },
    games: { status: off("ctx.games.status") },
    ai: input.ai ?? off("ctx.ai"),
    transcribe: off("ctx.transcribe"),
    images: { generate: off("ctx.images.generate") },
    decide: input.decide ?? off("ctx.decide"),
    schedule: { every: async () => {}, at: async () => {}, cancel: async () => {} },
    agent: { send: async () => ({ turn: "replay" }), stop: async () => {}, reset: async () => {} },
    log: () => {},
    ...(input.secrets ? { secrets: input.secrets } : {}),
  };
}

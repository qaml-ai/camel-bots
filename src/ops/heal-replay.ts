import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotEvent, BotHost, BotManifest, BotVersion, Json } from "../types.ts";
import { HostError } from "../discord/index.ts";
import { RecordingDiscordHost } from "../app/preview.ts";
import { toolLimits } from "../app/dispatcher.ts";
import {
  runEvent,
  workerdExec,
  type CodeExecutor,
  type WorkerdClient,
} from "../runtime/index.ts";
import {
  WorkerdBotDatabase,
  importLocalSqliteBytes,
} from "../storage/index.ts";
import { classifyFailure, kindKey } from "./heal.ts";
import type { ReplayRun } from "./heal-verdict.ts";

/**
 * Self-healing's replay (docs/operations/self-heal.md): a bundle run against stored event payloads
 * (bot_event_payloads: failed events and sampled successes), as a preview runs one, with nothing reaching anyone:
 * - Discord is the preview's RecordingDiscordHost: what the bot sends is checked as the live host checks it (sizes,
 *   embeds, layouts, which is how a validation failure reproduces) and recorded, never sent. Any channel is accepted.
 * - Its data is a copy of the bot's database (Dispatcher.exportDatabase), loaded into an ephemeral `BotShardDO` shard;
 *   each event runs in dry-run staged mode and aborts after it, so each starts from the same baseline copy.
 *   A bot with per-server storage (`storage: "server"`) runs each event as live does (src/app/event-stores.ts): against
 *   a copy of its server's database (`server`; an empty one for a server without) with the shared copy as ctx.shared,
 *   or against the shared copy when the event has no server.
 * - The version's migrations (`manifest.migrations`, `sharedMigrations`) are applied to each database before the
 *   handler, as live, inside the event's dry-run transaction: a migration that fails is the event's failure, and none is kept.
 * - ctx.ai and ctx.decide are real (an AI timeout reproduces only so), paid by the attempt (`ai`, `decide`); without
 *   them, they fail.
 * - ctx.fetch: GET and HEAD go out through the outbound policy (`fetch`); any other method gets an empty 200 and does
 *   nothing. Game-server status, schedules, agent turns, voice, image generation and transcription do nothing (each says so,
 *   the same on both versions, so a difference between them is the fix's).
 * - renderSvg draws a gray placeholder for saved images and server pictures.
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
  pool?: CodeExecutor;
  /** Optional workerd client for ephemeral replay shards (defaults to `pool.client()` or `workerdExec().client()`). */
  client?: WorkerdClient;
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

/** Split a SQL migration script into statements outside strings, quoted names, comments, and trigger BEGIN...END blocks. */
function splitStatements(script: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let depth = 0;
  let hasContent = false;
  let i = 0;
  while (i < script.length) {
    const ch = script[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "-" && script[i + 1] === "-") {
      const end = script.indexOf("\n", i);
      i = end < 0 ? script.length : end + 1;
      continue;
    }
    if (ch === "/" && script[i + 1] === "*") {
      const end = script.indexOf("*/", i + 2);
      i = end < 0 ? script.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      hasContent = true;
      const close = ch === "[" ? "]" : ch;
      let end = i + 1;
      for (;;) {
        end = script.indexOf(close, end);
        if (end < 0) { end = script.length; break; }
        if (close !== "]" && script[end + 1] === close) { end += 2; continue; }
        end++;
        break;
      }
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      hasContent = true;
      let end = i + 1;
      while (end < script.length && /[A-Za-z0-9_$]/.test(script[end]!)) end++;
      const word = script.slice(i, end).toUpperCase();
      if (word === "BEGIN" || word === "CASE") depth++;
      else if (word === "END") depth = Math.max(0, depth - 1);
      i = end;
      continue;
    }
    if (ch === ";" && depth === 0) {
      if (hasContent) {
        const stmt = script.slice(start, i).trim();
        if (stmt) statements.push(stmt);
      }
      i++;
      start = i;
      hasContent = false;
      continue;
    }
    hasContent = true;
    i++;
  }
  if (hasContent) {
    const tail = script.slice(start).trim();
    if (tail) statements.push(tail);
  }
  return statements;
}

const migrationHash = (sql: string) => createHash("sha256").update(sql).digest("hex");

async function resolveClient(input: ReplayInput): Promise<WorkerdClient> {
  if (input.client) return input.client;
  const pool = input.pool as (CodeExecutor & { client?: () => Promise<WorkerdClient> }) | undefined;
  if (pool && typeof pool.client === "function") return pool.client();
  return workerdExec().client();
}

interface ReplayShard {
  shardId: string;
  db: WorkerdBotDatabase;
  appliedChecksums: string[];
}

/** Each event run once on the script, in order: whether it passed, and when not, its class:kind and error. */
export async function replayEvents(input: ReplayInput): Promise<ReplayRun[]> {
  const dir = await mkdtemp(join(tmpdir(), "camel-bots-heal-"));
  const client = await resolveClient(input);
  const { manifest } = input;
  const perServer = manifest.storage === "server";
  const createdShards = new Set<string>();

  const loadAppliedChecksums = async (shardId: string): Promise<string[]> => {
    const exists = await client.shardSql(
      shardId,
      [{ sql: "select 1 as ok from sqlite_schema where type = 'table' and name = '_camel_migrations'", kind: "query" }],
      true,
    );
    if (!exists.results?.[0]?.rows?.length) return [];
    const rows = await client.shardSql(
      shardId,
      [{ sql: "select id, checksum from _camel_migrations order by id asc", kind: "query" }],
      true,
    );
    return (rows.results?.[0]?.rows ?? []).map((r) => String(r.checksum ?? ""));
  };

  const openCopy = async (guild: string): Promise<ReplayShard> => {
    const shardId = `heal-${randomUUID()}${guild ? `--g${guild}` : ""}`;
    createdShards.add(shardId);
    const data = guild ? await input.server?.(guild) ?? null : input.database;
    if (data) {
      await importLocalSqliteBytes(data, join(dir, guild ? `g${guild}.sqlite` : "bot.sqlite"), client, shardId);
    }
    const appliedChecksums = await loadAppliedChecksums(shardId);
    const db = new WorkerdBotDatabase(shardId, client);
    return { shardId, db, appliedChecksums };
  };

  let main: ReplayShard | undefined;
  let open: { guild: string; shard: ReplayShard } | undefined;

  const closeGuild = async () => {
    const was = open;
    open = undefined;
    if (!was) return;
    await was.shard.db.close().catch(() => {});
    createdShards.delete(was.shard.shardId);
    await client.wipeShard(was.shard.shardId).catch(() => {});
  };

  // EventStores.migrate's rule: apply any pending migrations inside the dry-run event transaction
  // so a failed migration reproduces cleanly and nothing mutates the baseline shard.
  const applyDryMigrations = async (shard: ReplayShard, shared: boolean) => {
    const migrations = shared && perServer ? manifest.sharedMigrations : manifest.migrations;
    if (migrations === undefined && !perServer) return;
    const list = migrations ?? [];
    if (list.length < shard.appliedChecksums.length) {
      throw new Error(`Storage migration failed: Migrations are append-only (${shard.appliedChecksums.length} applied, ${list.length} provided)`);
    }
    for (let i = 0; i < shard.appliedChecksums.length; i++) {
      if (migrationHash(list[i]!) !== shard.appliedChecksums[i]) {
        throw new Error(`Storage migration failed: Migration ${i + 1} changed after it was applied`);
      }
    }
    for (let i = shard.appliedChecksums.length; i < list.length; i++) {
      for (const stmt of splitStatements(list[i]!)) {
        await shard.db.exec(stmt);
      }
    }
  };

  try {
    main = await openCopy("");
    const shared = main;
    const version: BotVersion = { bot: input.bot, version: 0, script: input.script, manifest, createdAt: Date.now() };
    const runs: ReplayRun[] = [];
    for (const { id, payload } of input.events) {
      if (input.signal?.aborted) break;
      const event = eventOf(payload);
      if (!event) continue;
      const guild = perServer && typeof event.guild === "string" && /^[0-9]+$/.test(event.guild) ? event.guild : "";
      if (open && open.guild !== guild) await closeGuild();
      if (guild && !open) open = { guild, shard: await openCopy(guild) };
      const primary = guild ? open!.shard : shared;
      const both = guild ? [primary, shared] : [shared];
      try {
        for (const each of both) await each.db.beginEvent();
        const started = Date.now();
        let failed: { where: string; error: Error } | undefined;
        for (const each of both) {
          if (failed) break;
          try { await applyDryMigrations(each, each === shared); }
          catch (error) { failed = { where: each === shared ? (perServer ? "shared" : "bot") : guild, error: error as Error }; }
        }
        if (failed) {
          const msg = failed.error.message.startsWith("Storage migration failed:")
            ? failed.error.message
            : `Storage migration failed: ${failed.error.message}`;
          const error = `Database migration failed (${failed.where}): ${msg}`;
          runs.push({ event: id, ok: false, kind: kindKey(classifyFailure("code", error)), error: firstLine(error), wallMs: Date.now() - started });
          continue;
        }
        const host = replayHost(input, event, primary.db, guild ? shared.db : undefined);
        const outcome = await runEvent({ version, event, host, ...(input.pool ? { pool: input.pool } : {}), ...(event.kind === "tool" ? { limits: toolLimits(manifest, event.name) } : {}) });
        runs.push(outcome.ok ? { event: id, ok: true, wallMs: outcome.wallMs }
          : { event: id, ok: false, kind: kindKey(classifyFailure(outcome.reason, outcome.error)), error: firstLine(outcome.error ?? outcome.reason), wallMs: outcome.wallMs });
      } finally {
        for (const each of both) each.db.abortEvent();
      }
    }
    return runs;
  } finally {
    await closeGuild();
    await main?.db.close().catch(() => {});
    for (const shardId of createdShards) {
      await client.wipeShard(shardId).catch(() => {});
    }
    await rm(dir, { recursive: true, force: true });
  }
}

const off = (what: string) => async () => { throw new HostError(`${what} does nothing in a self-healing replay`); };

const REPLAY_PICTURE = {
  bytes: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNoaOkDAAMaAZMGJ77KAAAAAElFTkSuQmCC", "base64"),
  contentType: "image/png",
} as const;

/** `shared`: the bot-wide copy, when the event runs in a server's (per-server storage). */
function replayHost(input: ReplayInput, event: BotEvent, db: WorkerdBotDatabase, shared?: WorkerdBotDatabase): BotHost {
  const discord = new RecordingDiscordHost(event, { manifest: input.manifest, live: async () => true });
  return {
    discord,
    sql: db.sql,
    ...(shared ? { shared: { sql: shared.sql } } : {}),
    fetch: async (url, init) => {
      const method = (init.method ?? "GET").toUpperCase();
      if ((method === "GET" || method === "HEAD") && input.fetch) return input.fetch(url, init);
      return { status: 200, headers: {}, body: "" };
    },
    games: { status: off("ctx.games.status") },
    ai: input.ai ?? off("ctx.ai"),
    transcribe: off("ctx.transcribe"),
    // No takeFetch: a replay downloads no avatars, so its cards draw the default ones.
    images: {
      generate: off("ctx.images.generate"),
      asset: async () => REPLAY_PICTURE, assetNames: async () => [], picture: async () => REPLAY_PICTURE,
    },
    decide: input.decide ?? off("ctx.decide"),
    schedule: { every: async () => {}, at: async () => {}, cancel: async () => {} },
    agent: { send: async () => ({ turn: "replay" }), stop: async () => {}, reset: async () => {} },
    log: () => {},
    ...(input.secrets ? { secrets: input.secrets } : {}),
  };
}

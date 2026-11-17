/**
 * Gateway state shared between nodes through Postgres (migrations/007_gateway_state.sql):
 *
 * - Sessions handed off on drain. A draining node closes each shard with a resumable code and saves its session
 *   (session id, last sequence, resume URL); the next node to start that shard takes the row and RESUMEs, so Discord
 *   replays what was sent in between instead of it being lost. A row is taken once, and only used while fresh.
 * - Dispatched events, claimed by key before camel-builder's DM handler runs, so a replayed event or one received by
 *   two overlapping sessions (a deploy that starts the new gateway before stopping the old) runs once. Bots' events go
 *   through the inbox instead (src/app/inbox.ts), which retries them too.
 */

import type { Db } from "../db.ts";

export interface GatewaySession {
  sessionId: string;
  seq: number;
  resumeUrl: string;
}

export interface GatewaySessionStore {
  /** Take (and remove) the saved session for a shard, if one was saved within `maxAgeMs`. */
  take(key: string, shard: number, total: number, maxAgeMs: number): Promise<GatewaySession | null>;
  save(key: string, shard: number, total: number, session: GatewaySession): Promise<void>;
}

export interface GatewayEventClaims {
  /** True for the first claim of `key`; false for any later one. */
  claim(key: string): Promise<boolean>;
}

export class PgGatewayState implements GatewaySessionStore, GatewayEventClaims {
  readonly #db: Db;
  constructor(db: Db) {
    this.#db = db;
  }

  async take(key: string, shard: number, total: number, maxAgeMs: number): Promise<GatewaySession | null> {
    const { rows } = await this.#db.query<{ session_id: string; seq: string; resume_url: string; age_ms: number }>(
      `delete from discord_gateway_sessions where key = $1 and shard = $2 and total = $3
       returning session_id, seq, resume_url, extract(epoch from now() - saved_at) * 1000 as age_ms`,
      [key, shard, total],
    );
    const row = rows[0];
    if (!row || Number(row.age_ms) > maxAgeMs) return null;
    return { sessionId: row.session_id, seq: Number(row.seq), resumeUrl: row.resume_url };
  }

  async save(key: string, shard: number, total: number, session: GatewaySession): Promise<void> {
    await this.#db.query(
      `insert into discord_gateway_sessions (key, shard, total, session_id, seq, resume_url) values ($1, $2, $3, $4, $5, $6)
       on conflict (key, shard, total) do update
         set session_id = excluded.session_id, seq = excluded.seq, resume_url = excluded.resume_url, saved_at = now()`,
      [key, shard, total, session.sessionId, session.seq, session.resumeUrl],
    );
  }

  async claim(key: string): Promise<boolean> {
    const { rowCount } = await this.#db.query("insert into discord_gateway_events (key) values ($1) on conflict do nothing", [key]);
    return rowCount === 1;
  }

  /** A held builder DM explicitly refused during an app stop is still waiting in dm_held. */
  async releaseClaim(key: string): Promise<void> {
    await this.#db.query("delete from discord_gateway_events where key = $1", [key]);
  }

  /**
   * Forget claims older than `ms` (Discord replays a resumed session's events within minutes), and sessions saved that
   * long ago that no node took (one per app and token, otherwise: a handoff nobody resumed).
   */
  async prune(ms: number): Promise<void> {
    await this.#db.query("delete from discord_gateway_events where claimed_at < now() - make_interval(secs => $1)", [ms / 1000]);
    await this.#db.query("delete from discord_gateway_sessions where saved_at < now() - make_interval(secs => $1)", [ms / 1000]);
  }
}

/** In memory, for tests and single-process use. */
export class MemoryGatewayState implements GatewaySessionStore, GatewayEventClaims {
  readonly sessions = new Map<string, GatewaySession & { savedAt: number }>();
  readonly claimed = new Set<string>();

  async take(key: string, shard: number, total: number, maxAgeMs: number): Promise<GatewaySession | null> {
    const id = `${key}/${shard}/${total}`;
    const row = this.sessions.get(id);
    this.sessions.delete(id);
    if (!row || Date.now() - row.savedAt > maxAgeMs) return null;
    return { sessionId: row.sessionId, seq: row.seq, resumeUrl: row.resumeUrl };
  }

  async save(key: string, shard: number, total: number, session: GatewaySession): Promise<void> {
    this.sessions.set(`${key}/${shard}/${total}`, { ...session, savedAt: Date.now() });
  }

  async claim(key: string): Promise<boolean> {
    if (this.claimed.has(key)) return false;
    this.claimed.add(key);
    return true;
  }
}

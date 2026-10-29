import type { Db } from "../db.ts";
import type { Snowflake } from "../types.ts";

/**
 * Roblox accounts linked to Discord accounts (roblox_links, migrations/139): one per Discord user, made on camel's link
 * page by the person themselves (src/api/roblox-link.ts: Discord's sign-in, then Roblox's or a profile code), kept
 * until they unlink it there, and read by bots (ctx.roblox.linked) in servers they share with them.
 */
export interface RobloxLink {
  /** The Roblox account's id. */
  id: number;
  name: string;
  displayName: string;
  /** How they proved it: Roblox's sign-in (`oauth`), or a code in its profile (`profile`). */
  via: "oauth" | "profile";
  /** ISO time. */
  linkedAt: string;
}

type Row = { roblox_user: string; roblox_name: string; display_name: string; via: "oauth" | "profile"; linked_at: Date };
const link = (row: Row): RobloxLink => ({ id: Number(row.roblox_user), name: row.roblox_name, displayName: row.display_name, via: row.via, linkedAt: row.linked_at.toISOString() });

export class RobloxLinks {
  readonly #db: Db;
  constructor(db: Db) { this.#db = db; }

  async get(user: Snowflake): Promise<RobloxLink | null> {
    const { rows: [row] } = await this.#db.query<Row>("select roblox_user, roblox_name, display_name, via, linked_at from roblox_links where discord_user = $1", [user]);
    return row ? link(row) : null;
  }

  /** Link (or link again, replacing the one they had). */
  async set(user: Snowflake, account: { id: number; name: string; displayName: string }, via: RobloxLink["via"]): Promise<RobloxLink> {
    const { rows: [row] } = await this.#db.query<Row>(`
      insert into roblox_links (discord_user, roblox_user, roblox_name, display_name, via) values ($1, $2, $3, $4, $5)
      on conflict (discord_user) do update set roblox_user = excluded.roblox_user, roblox_name = excluded.roblox_name,
        display_name = excluded.display_name, via = excluded.via, linked_at = now()
      returning roblox_user, roblox_name, display_name, via, linked_at`, [user, account.id, account.name, account.displayName, via]);
    return link(row!);
  }

  /** Unlink: whether there was one. */
  async remove(user: Snowflake): Promise<boolean> {
    const { rowCount } = await this.#db.query("delete from roblox_links where discord_user = $1", [user]);
    return (rowCount ?? 0) > 0;
  }
}

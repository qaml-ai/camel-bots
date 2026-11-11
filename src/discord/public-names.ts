import type { Sql } from "../db.ts";
import { camelLookingName, PUBLIC_RESERVED_NAMES, reservedDisplayName, PUBLIC_NAME_RESERVED } from "../api/public-links.ts";
import { OWN_APP_PUBLIC_NAME_RESERVED } from "../shared/known-names.ts";
import { ApiError } from "../api/http.ts";
import { limitHit } from "../ops/limit-hits.ts";

/** Called under lockPublicBot, in the same transaction as the name change. Both visible names share one budget. */
export async function publicRename(sql: Sql, bot: string, before: string, name: string, display = false): Promise<void> {
  const others = (await sql.query("select 1 from bot_public_servers where bot = $1 limit 1", [bot])).rowCount;
  const on = others || (await sql.query('select 1 from bot_public_links where bot = $1 and "on"', [bot])).rowCount;
  if (on && (display ? reservedDisplayName(name) : PUBLIC_RESERVED_NAMES.has(name.toLowerCase()))) throw new ApiError(409, "name_reserved", PUBLIC_NAME_RESERVED);
  // While its link is on Camel's app, no camel-looking name (S4's rule, after the link is on). Its own app's page has its own.
  if (on && camelLookingName(name) && !(await sql.query<{ app: string | null }>("select app from discord_bots where bot = $1", [bot])).rows[0]?.app) {
    throw new ApiError(409, "name_reserved", OWN_APP_PUBLIC_NAME_RESERVED);
  }
  if (!others) return;
  const { rows: recent } = await sql.query("select at from bot_public_renames where bot = $1 and at > now() - interval '1 hour' order by at", [bot]);
  if (recent.length >= 2) {
    const minutes = Math.max(1, Math.ceil((recent[recent.length - 2].at.getTime() + 3_600_000 - Date.now()) / 60_000));
    limitHit("public_rename", bot, null, 2);
    throw new ApiError(429, "public_rename", `${before} is in other servers, so its name can change twice an hour. Try again in ${minutes} minutes.`);
  }
  await sql.query("delete from bot_public_renames where bot = $1 and at <= now() - interval '1 hour'", [bot]);
  await sql.query("insert into bot_public_renames (bot) values ($1)", [bot]);
}

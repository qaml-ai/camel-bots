import type { Db, Sql } from "../db.ts";
import { ApiError } from "../api/http.ts";

type Query = Pick<Db, "query"> | Pick<Sql, "query">;
export const OWN_APP_REQUIRED = "Connect your own Discord application before publishing or adding this bot to a server. Open Apps → Connect app, or ask the builder to guide you through setup. Keep the bot token in the secure setup form, never in chat.";
export const ownAppRequiredError = () => new ApiError(409, "own_app_required", OWN_APP_REQUIRED);

/** Persisted at creation: removing an app or a published version cannot opt a new bot back into the shared app. */
export async function requiresOwnApp(db: Query, bot: string): Promise<boolean> {
  return !!(await db.query("select own_app_required from app_bots where bot = $1", [bot])).rows[0]?.own_app_required;
}

/** Legacy bots stay editable. New drafts can be built and previewed, but cannot run without their own app. */
export async function assertOwnAppConnected(db: Query, bot: string): Promise<void> {
  const { rows } = await db.query(`select 1 from app_bots a left join discord_bots d on d.bot = a.bot
    where a.bot = $1 and a.own_app_required and d.app is null`, [bot]);
  if (rows.length) throw ownAppRequiredError();
}

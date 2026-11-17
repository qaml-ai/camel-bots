import { transaction, type Db } from "../db.ts";
import { ApiError } from "../api/http.ts";
import { lockPublicBot } from "../discord/public-consent.ts";
import { findBots } from "./queries.ts";

/** The change and its audit row commit together. Keep an existing owner pause through unblock. */
export async function setBotBlock(db: Db, wanted: string, reason: string | null, by: string, via: "operator" | "mcp") {
  if (reason !== null && !reason.trim()) throw new ApiError(400, "invalid_reason", "Give a block reason");
  const ids = await findBots(db, wanted);
  if (!ids.length) throw new ApiError(404, "not_found", "No bot with that name or id");
  const bot = ids.includes(wanted) ? wanted : ids[0]!;
  if (bot !== wanted && ids.length > 1) throw new ApiError(409, "ambiguous", "Several bots have that name. Use the bot id.");
  return transaction(db, async sql => {
    await lockPublicBot(sql, bot);
    const { rows: [row] } = await sql.query("select team_block_reason from app_bots where bot = $1 for update", [bot]);
    if (!row) throw new ApiError(404, "not_found", "Bot not found");
    if (reason === null ? row.team_block_reason === null : row.team_block_reason !== null) {
      throw new ApiError(409, "unchanged", reason === null ? "The bot has no team block" : "The team already blocked this bot");
    }
    if (reason === null) {
      await sql.query(`update app_bots set paused = paused_before_block, paused_before_block = null, team_block_at = null,
        team_block_by = null, team_block_reason = null, updated_at = now() where bot = $1`, [bot]);
    } else {
      await sql.query(`update app_bots set paused_before_block = paused, paused = true, team_block_at = now(),
        team_block_by = $2, team_block_reason = $3, updated_at = now() where bot = $1`, [bot, by, reason.trim()]);
    }
    await sql.query("insert into bot_changes (bot, person, via, kind, detail) values ($1,$2,$3,$4,$5)",
      [bot, by, via, reason === null ? "team_unblocked" : "team_blocked", JSON.stringify({ reason: reason?.trim() ?? row.team_block_reason })]);
    return { bot, blocked: reason !== null };
  });
}

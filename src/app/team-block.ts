import type { Sql } from "../db.ts";
import { ApiError } from "../api/http.ts";

export const teamBlockMessage = (reason: string) =>
  `Stopped by the camelBots team: ${reason.replace(/\.+$/, "")}. Write to support@camelai.com if you think this is a mistake.`;

export async function requireUnblocked(sql: Pick<Sql, "query">, bot: string) {
  const { rows: [row] } = await sql.query("select team_block_reason from app_bots where bot = $1", [bot]);
  if (row?.team_block_reason) throw new ApiError(409, "team_blocked", teamBlockMessage(row.team_block_reason));
}

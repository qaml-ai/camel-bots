// Welcome's table: the role pickers posted, by server and message, with the roles each offers (ids, JSON) and whether
// one or many may be picked, so a click knows what it may give.
import type { Ctx } from "camel-bots";

export const MIGRATIONS = [
  "create table if not exists welcome_panels (guild_id text not null, message_id text not null, channel_id text not null, panel text not null, choice text not null, roles text not null, primary key (guild_id, message_id))",
];

export interface Panel {
  message_id: string;
  /** Its id in config.ts's ROLE_PANELS. */
  panel: string;
  choice: "multiple" | "single";
  roles: string[];
}

export async function savePanel(ctx: Ctx, guild: string, channel: string, panel: Panel): Promise<void> {
  await ctx.sql.exec(
    "insert into welcome_panels (guild_id, message_id, channel_id, panel, choice, roles) values (?, ?, ?, ?, ?, ?) on conflict (guild_id, message_id) do update set roles = excluded.roles, choice = excluded.choice",
    guild, panel.message_id, channel, panel.panel, panel.choice, JSON.stringify(panel.roles),
  );
}

/** The role picker a message is, or null. */
export async function getPanel(ctx: Ctx, guild: string, message: string): Promise<Panel | null> {
  const [row] = await ctx.sql.query<{ message_id: string; panel: string; choice: string; roles: string }>(
    "select message_id, panel, choice, roles from welcome_panels where guild_id = ? and message_id = ?", guild, message);
  if (!row) return null;
  let roles: string[] = [];
  try { roles = JSON.parse(row.roles); } catch { /* none */ }
  return { message_id: row.message_id, panel: row.panel, choice: row.choice === "single" ? "single" : "multiple", roles };
}

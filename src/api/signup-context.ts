import type { Db } from "../db.ts";
import { Permissions } from "../discord/api.ts";
import { TEAM_SQL } from "../ops/queries.ts";

/**
 * Say over a whole server, which the web asks for since it adds bots to any of its channels: Manage Server, or
 * Administrator, which /users/@me/guilds doesn't expand into the other bits (its `permissions` are the user's roles',
 * "excludes overwrites and implicit permissions"). `/camel add` takes Manage Channels too, for the channel it's run in.
 */
export const MANAGES_SERVER = Permissions.ADMINISTRATOR | Permissions.MANAGE_GUILD;

/** A server as GET /users/@me/guilds lists it for the person. */
export interface ListedGuild { id: string; owner?: boolean; permissions?: string }

/** Whether the person manages the server (owner, Administrator or Manage Server): GET /api/guilds lists those alone. */
export const managesGuild = (guild: ListedGuild) => !!guild.owner || (BigInt(guild.permissions ?? "0") & MANAGES_SERVER) !== 0n;

/**
 * What a new account's servers say about where it came from (migrations/112_signup_context.sql), read once, when a web
 * sign-in makes it (Auth.finish): whether they manage any server (`managesGuild`), and which of their servers one of
 * our apps is in with a camel bot of someone outside `team` (OPS_MCP_USERS, and operator-made accounts): camelBot with
 * such a bot in one of its channels, or a ready own app running one. Only those servers' ids are kept, never their other
 * servers. One statement: either both are written, or neither (unknown). Returns how many servers matched.
 */
export async function recordSignupContext(db: Db, team: string[], user: string, guilds: ListedGuild[]): Promise<{ managesAServer: boolean; servers: number }> {
  const managesAServer = guilds.some(managesGuild);
  const { rows: [row] } = await db.query(`
    with ours as (
      select g.guild from discord_guilds g
      where g.installed and g.guild = any($2::text[]) and exists (
        select 1 from discord_bindings b join discord_bots d using (bot) join app_bots o using (bot)
        where b.guild = g.guild and d.app is null and not ${TEAM_SQL("o.owner")})
      union
      select g.guild from app_guilds g join discord_apps a on a.application_id = g.app and a.status = 'ready'
      where g.installed and g.guild = any($2::text[]) and exists (
        select 1 from discord_bots d join app_bots o using (bot) where d.app = g.app and not ${TEAM_SQL("o.owner")})
    ),
    saved as (insert into signup_servers (user_id, guild_id) select $3, guild from ours on conflict do nothing returning guild_id)
    update users set manages_a_server = $4 where id = $3 returning (select count(*)::int from saved) as servers`,
    [team, guilds.map(guild => guild.id), user, managesAServer]);
  return { managesAServer, servers: row?.servers ?? 0 };
}

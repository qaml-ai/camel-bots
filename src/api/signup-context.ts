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

/**
 * The country `request` came from, as Cloudflare says it (CF-IPCountry; production is behind Cloudflare, and the load
 * balancer takes connections from Cloudflare alone, infra/terraform/alb.tf): an ISO 3166-1 alpha-2 code, uppercase
 * (users.country, migrations/124_user_country_locale.sql). Null without one, for XX (Cloudflare doesn't know) and for
 * anything else that isn't two letters (T1, Tor). Only the code is kept, never the address.
 */
export function countryOf(request: Request): string | null {
  const code = request.headers.get("cf-ipcountry")?.trim().toUpperCase() ?? "";
  return /^[A-Z]{2}$/.test(code) && code !== "XX" ? code : null;
}

/**
 * The language of someone's Discord app as Discord says it (`locale` on GET /users/@me and on an interaction: en-US,
 * en-GB, pt-BR, es-419, zh-CN, fr), for users.locale; null for anything that doesn't look like one.
 */
export function discordLocale(value: unknown): string | null {
  return typeof value === "string" && value.length <= 10 && /^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$/.test(value) ? value : null;
}

const languageNames = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });

/**
 * A users.locale (Discord's: en-US, es-ES, es-419, pt-BR, zh-CN, zh-TW, sv-SE, fr, no…) as the BCP 47 tag camelRun's
 * agent `language` takes: the same tag, region kept, in canonical case. Discord's codes are BCP 47 already; one that is
 * not, or names no language, is null (no language: the agent follows the conversation).
 */
export function localeLanguage(locale: unknown): string | null {
  if (typeof locale !== "string" || !locale || locale.length > 35) return null;
  try {
    const [tag] = Intl.getCanonicalLocales(locale.replace(/_/g, "-"));
    return tag && languageNames.of(new Intl.Locale(tag).language) ? tag : null;
  } catch { return null; }
}

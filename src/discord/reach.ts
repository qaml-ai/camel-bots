/**
 * Whether messages can reach an own-app bot where its owner expects them, when slash commands (HTTP interactions) still
 * work and so hide it:
 *
 * - `missingIn`: what the app's role lacks in a channel (View Channel: Discord sends it none of the channel's messages;
 *   Read Message History: its replies fail; Send Messages), from the server's roles, the app's member and the
 *   channel's overwrites (https://discord.com/developers/docs/topics/permissions#permission-overwrites).
 * - `recordUnheard`: its owner wrote in a channel the app sees but the bot isn't added to (app-gateways.ts `unheard`),
 *   so the bot heard nothing there. Ids and a time only, never the message.
 */

import type { Db } from "../db.ts";
import type { Snowflake } from "../types.ts";
import { Permissions } from "./api.ts";

export interface RawRole {
  id: Snowflake;
  permissions: string;
}

export interface RawOverwrite {
  id: Snowflake;
  /** 0: a role, 1: a member. */
  type: number;
  allow: string;
  deny: string;
}

/** What a bot needs in each channel it's added to, by the name Discord's channel settings show. */
export const NEEDED: ReadonlyArray<readonly [bigint, string]> = [
  [Permissions.VIEW_CHANNEL, "View Channel"],
  [Permissions.SEND_MESSAGES, "Send Messages"],
  [Permissions.READ_MESSAGE_HISTORY, "Read Message History"],
];

/** The member's permissions in a channel: the server's roles (`guild` is @everyone's id), then the channel's overwrites. */
export function channelPermissions(guild: Snowflake, roles: RawRole[], member: { id: Snowflake; roles: Snowflake[] }, overwrites: RawOverwrite[]): bigint {
  const of = (id: Snowflake) => BigInt(roles.find((role) => role.id === id)?.permissions ?? "0");
  let allowed = of(guild);
  for (const role of member.roles) allowed |= of(role);
  if (allowed & Permissions.ADMINISTRATOR) return ~0n;
  const apply = (deny: bigint, allow: bigint) => {
    allowed = (allowed & ~deny) | allow;
  };
  const everyone = overwrites.find((entry) => entry.type === 0 && entry.id === guild);
  if (everyone) apply(BigInt(everyone.deny), BigInt(everyone.allow));
  let deny = 0n;
  let allow = 0n;
  for (const entry of overwrites) {
    if (entry.type !== 0 || !member.roles.includes(entry.id)) continue;
    deny |= BigInt(entry.deny);
    allow |= BigInt(entry.allow);
  }
  apply(deny, allow);
  const own = overwrites.find((entry) => entry.type === 1 && entry.id === member.id);
  if (own) apply(BigInt(own.deny), BigInt(own.allow));
  return allowed;
}

/** The names of what `permissions` lacks of `NEEDED` (all of them without View Channel, which the others need). */
export function missingIn(permissions: bigint): string[] {
  if (!(permissions & Permissions.VIEW_CHANNEL)) return NEEDED.map(([, name]) => name);
  return NEEDED.filter(([bit]) => !(permissions & bit)).map(([, name]) => name);
}

/**
 * What a voice bot's app lacks in a server to join its voice channels, by Discord's names: Connect (with `listen`) and
 * Speak (with `speak`), from the server's roles and its member (a channel's overwrites can still deny them there; the
 * join says so). An app joined before the bot's version asked for them has neither until someone grants them.
 */
export function voiceMissing(guild: Snowflake, roles: RawRole[], member: { id: Snowflake; roles: Snowflake[] }, manifest: { listen?: boolean; speak?: boolean } | null | undefined): string[] {
  if (manifest?.listen !== true) return [];
  const allowed = channelPermissions(guild, roles, member, []);
  const needed: Array<readonly [bigint, string]> = [[Permissions.CONNECT, "Connect"], ...(manifest.speak === true ? [[Permissions.SPEAK, "Speak"] as const] : [])];
  return needed.filter(([bit]) => !(allowed & bit)).map(([, name]) => name);
}

/** How long an unheard channel is kept (it's shown for a day). */
const KEEP = "7 days";

export async function recordUnheard(db: Db, bot: string, guild: Snowflake, channel: Snowflake): Promise<void> {
  await db.query(`
    insert into bot_unheard_channels (bot, channel, guild) values ($1, $2, $3)
    on conflict (bot, channel) do update set last_at = now(), guild = excluded.guild`, [bot, channel, guild]);
  await db.query(`delete from bot_unheard_channels where last_at < now() - interval '${KEEP}'`);
}

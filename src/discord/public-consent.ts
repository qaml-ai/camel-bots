import type { Db, Sql } from "../db.ts";
import { botPermissions, BOT_PERMISSIONS } from "./install.ts";
import { HostError } from "./manage.ts";

/** Public adds and removals serialize with owner bindings, on the transaction doing the writes. */
export async function lockPublicBot(sql: Sql, bot: string): Promise<void> {
  await sql.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`public-link:${bot}`]);
}

export const PUBLIC_CAPABILITIES = {
  moderation: "ban, kick and time out members", roles: "manage roles", channels: "make channels and threads",
  messages: "delete messages", manageChannels: "manage channels", manageRoles: "manage roles", audit: "read the audit log",
  invites: "read invites", listen: "listen in voice channels", speak: "speak in voice channels", joinServers: "add people to servers",
  mentionEveryone: "mention everyone", moveMembers: "move members in voice", manageExpressions: "manage emojis and stickers",
  pins: "pin messages", scheduledEvents: "make scheduled events", manageEvents: "manage scheduled events",
} as const;
export type PublicCapability = keyof typeof PUBLIC_CAPABILITIES;
export interface PublicConsent { name: string; url: string | null; servers: Map<string, bigint>; lookup?: (guild: string) => Promise<bigint | undefined> }
const caches = new WeakMap<Db, Map<string, { expires: number; value: Promise<PublicConsent> }>>();
export function invalidatePublicServers(db: Db, bot?: string) {
  if (bot) caches.get(db)?.delete(bot);
  else caches.get(db)?.clear();
}
/** One snapshot per event; process reads last at most 30 seconds, including empty results. */
export async function publicServers(db: Db, bot: string, publicUrl: string): Promise<PublicConsent> {
  let cache = caches.get(db);
  if (!cache) caches.set(db, cache = new Map());
  const now = Date.now(), hit = cache.get(bot);
  if (hit && hit.expires > now) return snapshot(await hit.value, db, bot);
  for (const [key, row] of cache) if (row.expires <= now) cache.delete(key);
  const value = db.query(`select d.name, case when l."on" then l.code end as code, s.guild, s.permissions from discord_bots d
    left join bot_public_links l using (bot) left join bot_public_servers s using (bot) where d.bot = $1`, [bot]).then(({ rows }) => ({
    name: rows[0]?.name ?? "this bot", url: rows[0]?.code ? new URL(`/b/${rows[0].code}/add`, publicUrl).toString() : null,
    servers: new Map<string, bigint>(rows.filter(r => r.guild).map(r => [r.guild, BigInt(r.permissions)])),
  }));
  cache.set(bot, { expires: now + 30_000, value });
  void value.catch(() => { if (cache.get(bot)?.value === value) cache.delete(bot); });
  return snapshot(await value, db, bot);
}
function snapshot(value: PublicConsent, db: Db, bot: string): PublicConsent {
  return { ...value, servers: new Map(value.servers), lookup: async guild => {
    const { rows: [row] } = await db.query("select permissions from bot_public_servers where bot = $1 and guild = $2", [bot, guild]);
    return row ? BigInt(row.permissions) : undefined;
  } };
}

/** A miss in another node's snapshot may be a new public binding. Never cache an absent row. */
export async function publicPermissions(consent: PublicConsent | undefined, guild: string | null | undefined): Promise<bigint | undefined> {
  if (!consent || !guild) return;
  const permissions = consent.servers.get(guild) ?? await consent.lookup?.(guild);
  if (permissions !== undefined) consent.servers.set(guild, permissions);
  return permissions;
}

export async function requirePublicCapability(consent: PublicConsent | undefined, guild: string | null | undefined, capability: string | string[]) {
  if (!guild || !consent) return;
  const permissions = await publicPermissions(consent, guild);
  if (permissions === undefined) return;
  const any = Array.isArray(capability) ? capability : [capability];
  const allowed = (name: string) => {
    if (!(name in PUBLIC_CAPABILITIES)) return true;
    const bits = botPermissions({ [name]: true }) & ~BOT_PERMISSIONS;
    return (permissions & bits) === bits;
  };
  if (any.some(allowed)) return;
  const what = PUBLIC_CAPABILITIES[any[0] as PublicCapability];
  // Its link is how a server's managers grant more; without one on, its owner can turn it on again.
  throw new HostError(consent.url
    ? `This server hasn't allowed ${consent.name} to ${what}. Someone who manages the server can allow it here: ${consent.url}?guild=${guild}`
    : `This server hasn't allowed ${consent.name} to ${what}. Its link is off, so nobody can allow it there for now.`);
}

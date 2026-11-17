import type { Db, Sql } from "../db.ts";
import type { BotManifest } from "../types.ts";
import { botPermissions, BOT_PERMISSIONS } from "./install.ts";
import { HostError } from "./manage.ts";

/** Public adds, releases, renames and removals serialize on the transaction doing the writes. */
export async function lockPublicBot(sql: Pick<Sql, "query">, bot: string): Promise<void> {
  await sql.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`public-link:${bot}`]);
}

export const PUBLIC_CAPABILITIES = {
  moderation: "ban, kick and time out members", roles: "manage roles", channels: "make channels and threads",
  messages: "delete messages and DM people who use the bot", manageChannels: "manage channels", manageRoles: "manage roles", audit: "read the audit log",
  invites: "read invites", listen: "listen in voice channels", speak: "speak in voice channels", joinServers: "add people to servers",
  mentionEveryone: "mention everyone", moveMembers: "move members in voice", manageExpressions: "manage emojis and stickers",
  pins: "pin messages", scheduledEvents: "make scheduled events", manageEvents: "manage scheduled events",
  history: "read message history", members: "see the member list", presence: "see member statuses", recordVoice: "record voice",
  reactions: "see reactions", edits: "see message edits and deletions", voice: "see voice channel activity", boosts: "see server boosts",
  playAudio: "play audio in voice", mentionRoles: "mention roles", robloxRanks: "change Roblox ranks", erlcCommands: "run ER:LC commands",
} as const;
export type PublicCapability = keyof typeof PUBLIC_CAPABILITIES;
export const declaredCapabilities = (manifest: BotManifest | null | undefined): PublicCapability[] =>
  (Object.keys(PUBLIC_CAPABILITIES) as PublicCapability[]).filter(name => manifest?.[name] === true);
export const capabilityPhrases = (names: readonly string[]) => names.filter(name => name in PUBLIC_CAPABILITIES)
  .map(name => { const words = PUBLIC_CAPABILITIES[name as PublicCapability]; return words[0]!.toUpperCase() + words.slice(1); });
/** Only the names on the sealed agreement, with every extra permission that name requires. */
export function grantedCapabilities(names: readonly string[], permissions: bigint): PublicCapability[] {
  return names.filter((name): name is PublicCapability => {
    if (!(name in PUBLIC_CAPABILITIES)) return false;
    const bits = botPermissions({ [name]: true }) & ~BOT_PERMISSIONS;
    return (permissions & bits) === bits;
  });
}
export interface PublicConsent {
  name: string; url: string | null; servers: Map<string, bigint>;
  capabilities?: Map<string, Set<string>>;
  load?: () => Promise<void>;
  describe?: () => Promise<void>;
}
/** Kept for callers that change bindings. Consent is scoped to one host/event, never cached across events. */
export function invalidatePublicServers(_db: Db, _bot?: string) {}
/** Lazy: one query at the first gated call; an empty result avoids every channel-to-guild lookup. */
export async function publicServers(db: Db, bot: string, publicUrl: string): Promise<PublicConsent> {
  let loaded: Promise<void> | undefined, described: Promise<void> | undefined;
  const consent: PublicConsent = { name: "this bot", url: null, servers: new Map(), capabilities: new Map(),
    load: () => loaded ??= (async () => {
      const { rows } = await db.query("select guild, capabilities, permissions from bot_public_servers where bot = $1", [bot]);
      for (const row of rows) {
        consent.servers.set(row.guild, BigInt(row.permissions));
        consent.capabilities!.set(row.guild, new Set(row.capabilities));
      }
    })(),
    describe: () => described ??= (async () => {
      const { rows: [row] } = await db.query('select d.name, case when l."on" and l.blocked_at is null then l.code end as code from discord_bots d left join bot_public_links l using (bot) where d.bot = $1', [bot]);
      consent.name = row?.name ?? "this bot";
      consent.url = row?.code ? new URL(`/b/${row.code}/add`, publicUrl).toString() : null;
    })(),
  };
  return consent;
}
export async function hasPublicServers(consent: PublicConsent | undefined): Promise<boolean> {
  await consent?.load?.();
  return !!consent?.servers.size;
}
export async function publicPermissions(consent: PublicConsent | undefined, guild: string | null | undefined): Promise<bigint | undefined> {
  if (!consent || !guild) return;
  await consent.load?.();
  return consent.servers.get(guild);
}
export async function requirePublicCapability(consent: PublicConsent | undefined, guild: string | null | undefined, capability: string | string[]) {
  if (await publicPermissions(consent, guild) === undefined) return;
  const any = Array.isArray(capability) ? capability : [capability];
  if (any.some(name => consent!.capabilities?.get(guild!)?.has(name))) return;
  await consent!.describe?.();
  const what = PUBLIC_CAPABILITIES[any[0] as PublicCapability] ?? "use that capability";
  throw new HostError(consent!.url
    ? `This server hasn't allowed ${consent!.name} to ${what}. Someone who manages the server can allow it here: ${consent!.url}?guild=${guild}`
    : `This server hasn't allowed ${consent!.name} to ${what}. Its link is off, so nobody can allow it there for now.`);
}

export async function publicStorageProblem(sql: Pick<Sql, "query"> | Db, bot: string, manifest: BotManifest): Promise<string | null> {
  if (manifest.storage === "server") return null;
  const { rows: [row] } = await sql.query("select name from discord_bots where bot = $1 and exists (select 1 from bot_public_servers where bot = $1)", [bot]);
  return row ? `${row.name} is in other servers, so each server must keep its own data. Keep each server's data separate.` : null;
}

/**
 * Per-server bot profiles on the shared camel app (docs/discord-ui.md, "Server profile"; migrations/053).
 *
 * Every camel bot on the shared app is the same Discord bot user, so in a server they all share one guild member: one
 * nick, avatar, banner and bio, which the app sets for itself with Modify Current Member
 * (PATCH /guilds/{guild}/members/@me; `nick` needs Change Nickname, the rest no permission; Discord added `avatar`,
 * `banner` and `bio` on 2025-09-10). So a profile is a bot's, but what Discord shows is per server, by one automatic
 * rule: the profile of the first bot added there that has one (its identity bot), else camel's own. There is no way to
 * pick another: to show a later bot's look, the earlier one's profile is cleared or that bot leaves the server. Replies,
 * edits and its messages' author in that server show it; the app's name in the command picker and the APP tag don't.
 *
 * Changes are applied through a queue in Postgres (`guild_bot_profiles`): anything that can change what a server
 * should show (a profile saved or cleared, a bot added, removed, renamed or moved) marks the server due, and
 * every node's worker claims due servers (skip locked), works out what it should show, and sends Discord only the
 * fields that differ from what it last applied. A 429 waits Discord's retry_after; a 5xx or a timeout backs off; a
 * refusal (403, 404, 400) is recorded for the bot page and camel-builder, and tried again on the next change. Without
 * Change Nickname, everything but the name is applied (`partial`), and the name is tried again when camel's roles or
 * their permissions there change (retryRefusedName, from the gateway), as when someone grants it.
 *
 * When a bot was added to a server (discord_bindings.created_at) isn't known (added_known false) for servers it was
 * added to before those times were kept and recorded nowhere else (migrations/074): those sort first, and no date is
 * said. created_at itself is never null, so code from before that migration reads it as it did.
 *
 * The bio Discord gets ends with the made-with line (src/shared/made-with.ts), added when it is sent: a profile keeps the bio as
 * its owner wrote it. A server whose look was set before the line, or that shows an earlier line, is queued once when a
 * node starts (`backfill`). Which line is per server: the About me line test's in its test servers while it is on
 * (src/discord/bio-test.ts), the usual one everywhere else. While paid credits are on (`madeWithOff`), a server whose
 * identity bot goes without the line (src/discord/made-with-off.ts: one its owner's plan covers, or paid for) gets none, test or
 * not; a change to that is queued like any other (queueBotGuilds, from src/app/made-with-off.ts).
 */

import { createHash } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import { lockPublicBot } from "./public-consent.ts";
import { publicRename } from "./public-names.ts";
import type { Snowflake } from "../types.ts";
import { newNameRefusal } from "../shared/known-names.ts";
import { botPermissions, grantUrl } from "./install.ts";
import { ABOUT_ME_MAX, aboutMeForDiscord, aboutMeTooLong, fitAboutMe, ownAboutMe } from "../shared/made-with.ts";
import { BIO_TEST, madeWithLineFor, recordBioTest } from "./bio-test.ts";
import { LINE_OFF_SQL } from "./made-with-off.ts";
import { DiscordApiError, DiscordTimeoutError, RateLimitedError, type DiscordRest } from "./rest.ts";

export const PROFILE_LIMITS = Object.freeze({
  /** Discord's nick: 1-32 characters. */
  name: 32,
  /** A member bio, as a user's "About me" in a server: Discord's 190 characters, less the made-with line. */
  bio: ABOUT_ME_MAX.camelApp,
  /** Each image, decoded: a data URI of it stays under the server's 1 MB body limit (as own apps' images do). */
  imageBytes: 700 * 1024,
});

/** How long after a change its server waits before applying it, so changes made together go in one request. */
const DEBOUNCE = "2 seconds";
/** How long a claimed server is held by one worker before another may take it again. */
const LEASE = "2 minutes";
/** Retries after a 5xx or a timeout, backing off from 30 s. */
const MAX_ATTEMPTS = 6;
const BACKOFF_MS = 30_000;
/** When a node's backfill looks again, after the one at its start: the release before has stopped by then. */
const SECOND_LOOK_MS = 10 * 60_000;

export type ImageKind = "avatar" | "banner";
const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif" };

/** A profile change; `null` clears a field, absent leaves it. Images are data URIs (PNG, JPEG or GIF). */
export interface ProfileInput {
  displayName?: string | null;
  bio?: string | null;
  avatar?: string | null;
  banner?: string | null;
}

export interface BotProfileView {
  displayName: string | null;
  bio: string | null;
  avatarUrl: string | null;
  bannerUrl: string | null;
  updatedAt: string;
}

/** What a server's member shows: the nick and bio as text, images by their hash. All null: camel's own. */
export interface MemberProfile {
  nick: string | null;
  avatar: string | null;
  banner: string | null;
  bio: string | null;
}
const FIELDS = ["nick", "avatar", "banner", "bio"] as const;
export const DEFAULT_MEMBER: Readonly<MemberProfile> = Object.freeze({ nick: null, avatar: null, banner: null, bio: null });

export class ProfileError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "ProfileError";
    this.code = code;
    this.status = status;
  }
}

/** What an image's bytes say it is, of the types Discord takes: image/png, image/jpeg or image/gif (else null). */
export function imageType(bytes: Uint8Array): string | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  return null;
}

/** An image data URI as Discord takes it (PNG, JPEG or GIF, as its bytes say too), at most PROFILE_LIMITS.imageBytes. */
export function parseImage(dataUri: string, field: ImageKind): { bytes: Buffer; type: string; hash: string } {
  const match = /^data:image\/(png|jpeg|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUri);
  if (!match) throw new ProfileError("invalid_image", 400, `The ${field} must be a PNG, JPEG or GIF image`);
  const bytes = Buffer.from(match[2]!, "base64");
  if (bytes.byteLength > PROFILE_LIMITS.imageBytes) throw new ProfileError("image_too_large", 413, `The ${field} must be at most ${PROFILE_LIMITS.imageBytes / 1024} KB`);
  const real = imageType(bytes)?.slice("image/".length);
  if (real !== match[1]) throw new ProfileError("invalid_image", 400, `The ${field} isn't the ${match[1].toUpperCase()} image it says it is`);
  return { bytes, type: IMAGE_TYPES[real]!, hash: createHash("sha256").update(bytes).digest("hex").slice(0, 32) };
}

/**
 * A display name or bio, trimmed (empty: none), within its limit. A display name can't newly be a known one (a popular
 * bot's, Discord's or camel's own: src/shared/known-names.ts); `current`, the one the profile has, stays however it's written. A
 * bio is the person's own text, without the made-with line when they typed it (Camel adds it when it's sent). A picture
 * that copies camel's mark or another bot's isn't detected: profiles record who set them, for review.
 */
export function cleanText(value: string | null, field: "displayName" | "bio", current?: string | null): string | null {
  // A name is one line; a bio keeps its line breaks, without the made-with line when the person typed it (Camel adds it).
  const text = (field === "bio" ? ownAboutMe(value)?.replace(/[^\S\n]+/g, " ").replace(/\n{3,}/g, "\n\n") : value?.replace(/\s+/g, " "))?.trim() || null;
  if (text === null) return null;
  const limit = field === "bio" ? PROFILE_LIMITS.bio : PROFILE_LIMITS.name;
  if ([...text].length > limit) throw new ProfileError("invalid_request", 400, field === "bio" ? aboutMeTooLong("camelApp", text) : `The display name must be at most ${limit} characters`);
  const known = field === "displayName" ? newNameRefusal(text, current) : null;
  if (known) throw new ProfileError("known_name", 400, known.text);
  return text;
}

/** Where a bot's profile image is served (public: Discord shows it to everyone in its servers anyway). */
export const pictureUrl = (bot: string, hash: string | null) => hash ? `/bot-pictures/${bot}/${hash}` : null;
export const PICTURE_PATH = /^\/bot-pictures\/(b[0-9a-f]{16})\/([0-9a-f]{32})$/;

/** One camel bot in a server, as its identity is worked out. */
export interface ServerBot {
  bot: string;
  name: string;
  /** When it was first added there; null: not known, before such times were kept (migrations/074), so before any known one. */
  boundAt: Date | null;
  /** When the bot was made: which of two added at unknown times counts as first (the older bot). */
  madeAt?: Date;
  hasProfile: boolean;
}

/** Oldest there first: unknown add times first, then by time; ties by the older bot, then by id. */
export function byAdded(a: ServerBot, b: ServerBot): number {
  const time = (entry: ServerBot) => entry.boundAt?.getTime() ?? -Infinity;
  const made = (entry: ServerBot) => entry.madeAt?.getTime() ?? 0;
  return (time(a) - time(b) || 0) || made(a) - made(b) || a.bot.localeCompare(b.bot);
}

/** The server's identity bot: the first one added there that has a profile (byAdded), else none. */
export function identityOf(bots: ServerBot[]): ServerBot | null {
  return [...bots].filter(entry => entry.hasProfile).sort(byAdded)[0] ?? null;
}

/**
 * The other bot whose look a server shows once `bot` has a look of its own, or null: its own look would show. It's
 * the one the rule (byAdded) ranks first among the bots there with a look, this one counted as having one: with a
 * look already, what shows now; without, another bot with a look that the rule puts ahead of it, an unknown add time
 * included (it sorts first, as identityOf picks).
 */
export function lookAhead(bots: ServerBot[], bot: string): ServerBot | null {
  if (!bots.some(entry => entry.bot === bot)) return null;
  const first = identityOf(bots.map(entry => entry.bot === bot ? { ...entry, hasProfile: true } : entry));
  return first && first.bot !== bot ? first : null;
}

/**
 * Mark servers due: what they show is worked out again shortly. A server already due keeps its time when it waits for
 * Discord (a backoff, a rate limit: it has an error) or a worker holds it (attempts); one only waiting (the backfill's
 * later time) is due now as any change is.
 */
export async function queueGuilds(sql: Sql | Db, guilds: Snowflake[]): Promise<void> {
  if (!guilds.length) return;
  await sql.query(`
    insert into guild_bot_profiles (guild, seq, due_at) select guild, 1, now() + interval '${DEBOUNCE}' from unnest($1::text[]) as g (guild)
    on conflict (guild) do update set seq = guild_bot_profiles.seq + 1, due_at = case
      when guild_bot_profiles.error is null and guild_bot_profiles.attempts = 0 then least(coalesce(guild_bot_profiles.due_at, now() + interval '${DEBOUNCE}'), now() + interval '${DEBOUNCE}')
      else coalesce(guild_bot_profiles.due_at, now() + interval '${DEBOUNCE}') end`,
    [[...new Set(guilds)]]);
}

/**
 * camel's roles in a server, or a role's permissions, may have changed: where Discord refused its name, try it again.
 * `role`: a role that now has Change Nickname (or Administrator), tried when camel has it (or it is @everyone, or
 * camel's roles aren't known); `roles`: camel's roles now (its own member update), tried when they differ from the
 * ones it had when refused; neither (the gateway's GUILD_CREATE, after events may have been missed): tried.
 */
export async function retryRefusedName(sql: Sql | Db, guild: Snowflake, change: { role: Snowflake } | { roles: Snowflake[] } | null): Promise<void> {
  const role = change && "role" in change ? change.role : null;
  const roles = change && "roles" in change ? [...new Set(change.roles)].sort() : null;
  await sql.query(`
    update guild_bot_profiles set seq = seq + 1, due_at = coalesce(due_at, now() + interval '${DEBOUNCE}'), refused_roles = coalesce($3::text[], refused_roles)
    where guild = $1 and nick_refused and case
      when $2::text is not null then refused_roles is null or $2 = any (refused_roles) or $2 = guild
      when $3::text[] is not null then refused_roles is null or not (refused_roles @> $3::text[] and $3::text[] @> refused_roles)
      else true end`,
    [guild, role, roles]);
}

/**
 * What the shared app's role in a server should allow: what every camel bot there on the shared app asks for (and
 * `also`'s), each as its newest version does (botPermissions, Change Nickname with it). A link that grants permissions
 * asks for all of them, since Discord sets the role to exactly what is ticked: one bot's alone would take away what
 * the others need (a moderation bot's Kick Members, say).
 */
export async function sharedAppPermissions(sql: Sql | Db, guild: Snowflake, also: string[] = [], except: string[] = [], releasedOnly = false): Promise<bigint> {
  const { rows } = await sql.query<{ manifest: Parameters<typeof botPermissions>[0] }>(`
    select distinct on (bot) manifest from bot_versions
    where (bot in (select g.bot from discord_bindings g join discord_bots d using (bot) where g.guild = $1 and d.app is null) or bot = any ($2::text[]))
      and bot <> all($3::text[]) and (not $4 or exists (select 1 from bot_releases r where r.bot = bot_versions.bot and r.version = bot_versions.version)) order by bot, version desc`, [guild, also, except, releasedOnly]);
  return rows.reduce((all, row) => all | botPermissions(row.manifest, { sharedApp: true }), botPermissions(null, { sharedApp: true }));
}

/** The servers a bot is in (on any app: one that just moved off the shared app leaves its servers' identity). */
export async function queueBotGuilds(sql: Sql | Db, bot: string): Promise<void> {
  const { rows } = await sql.query<{ guild: string }>("select guild from discord_bindings where bot = $1", [bot]);
  await queueGuilds(sql, rows.map(row => row.guild));
}

/** The app left a server: its member, and so its profile, is gone; a new install starts from camel's own. */
export async function forgetApplied(sql: Sql | Db, guild: Snowflake): Promise<void> {
  await sql.query("update guild_bot_profiles set applied = null, applied_bot = null, applied_at = null where guild = $1", [guild]);
}

export interface ServerStatus {
  guildId: string;
  guildName: string | null;
  /** The bot whose profile the server shows (or should), null for camel's own. */
  identity: { id: string; name: string; emoji: string; mine: boolean; picture?: string | null } | null;
  /** The other camel bots there, whoever owns them. */
  others: Array<{ id: string; name: string; emoji: string; mine: boolean; picture?: string | null }>;
  /** Why: the `first` bot added there with a look (on `identityAddedAt`), or `none` there has one (camel's own). */
  reason: "first" | "none";
  /** When the identity bot was added there; null: not known (added before such times were kept). */
  identityAddedAt: string | null;
  /** The reason in words, for camel-builder: "it was added here before any other bot with a look". */
  why: string;
  /** When the bot asked about isn't the one shown: why, and what would change it. */
  notShown: string | null;
  /**
   * Once this bot has a look of its own, the other bot whose look still shows here (lookAhead): the rule puts it
   * first. Null: this bot's own would show.
   */
  withLook: { id: string; name: string } | null;
  /**
   * applied: Discord shows it; pending: on its way; failed: Discord refused (`error`); partial: Discord shows all of it
   * but the name, since camel lacks Change Nickname there (`error` says so, `grantUrl` grants it; then it's tried again).
   */
  state: "applied" | "pending" | "failed" | "partial";
  error: string | null;
  appliedAt: string | null;
  /** When Discord asked us to wait (a rate limit), when it is tried again. */
  retryAt: string | null;
  /** partial: the link that grants camel what every camel bot there asks for, Change Nickname with it, for someone who manages it. */
  grantUrl: string | null;
}

/**
 * A server's bot's picture, for its row: its look's picture (what Discord shows, public anyway), else, for the
 * viewer's own bot, its uploaded picture in Camel; null: its emoji.
 */
function pictureOf(entry: { bot: string; owner: string; pictureHash: string | null; profile: Record<string, any> | null }, viewer: string): string | null {
  return pictureUrl(entry.bot, entry.profile?.avatar_hash ?? null) ?? (entry.owner === viewer ? pictureUrl(entry.bot, entry.pictureHash) : null);
}

/** Names in a list, as people say them: "a", "a and b", "a, b and c". */
const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** What a partial server's `error` says: what of `member` (what it should show) is updated, and what the name needs. */
export function nameRefused(member: MemberProfile): string {
  const parts = [member.avatar && "picture", member.banner && "banner", member.bio && "About me"].filter((part): part is string => !!part);
  const done = parts.length ? `${listed(parts).replace(/^./, first => first.toUpperCase())} updated here, name not yet.` : "Name not updated here yet.";
  return `${done} Someone who manages this server needs to let camelBot change its nickname. Then the name updates on its own.`;
}

interface Claimed { guild: string; seq: string; attempts: number; applied: MemberProfile | null }

/** camel's roles in what Discord answered a member PATCH with (null when it didn't say). */
const rolesOf = (member: unknown): string[] | null => {
  const roles = (member as { roles?: unknown } | null)?.roles;
  return Array.isArray(roles) && roles.every(role => typeof role === "string") ? [...new Set(roles as string[])].sort() : null;
};

export interface ServerProfilesOptions {
  db: Db;
  /** The shared app's REST client. */
  rest: DiscordRest;
  /** The shared app's id, for a partial server's grantUrl (none without it). */
  appId?: Snowflake;
  /** How often due servers are looked for (5 s). */
  tickMs?: number;
  /** Servers applied at once per tick. */
  batch?: number;
  /** The About me line test (src/discord/bio-test.ts): its servers' looks end with its line. Off unless true. */
  bioTest?: boolean;
  /**
   * Paid credits are on (docs/paid-credits.md): a bot that goes without the made-with line (src/discord/made-with-off.ts)
   * shows its About me without it, in every server it is the look of. Off unless true: every look has the line.
   */
  madeWithOff?: boolean;
}

export class ServerProfiles {
  readonly #db: Db;
  readonly #rest: DiscordRest;
  readonly #appId: Snowflake | null;
  readonly #tickMs: number;
  readonly #batch: number;
  /** The About me line test: BIO_TEST, until settleBioTest finds it stopped for good. */
  #bioTest: boolean;
  readonly #madeWithOff: boolean;
  #timer: ReturnType<typeof setInterval> | undefined;
  #secondLook: ReturnType<typeof setTimeout> | undefined;
  #running: Promise<number> | null = null;

  constructor(options: ServerProfilesOptions) {
    this.#db = options.db;
    this.#rest = options.rest;
    this.#appId = options.appId ?? null;
    this.#tickMs = options.tickMs ?? 5_000;
    this.#batch = options.batch ?? 5;
    this.#bioTest = options.bioTest === true;
    this.#madeWithOff = options.madeWithOff === true;
  }

  /** The made-with line `guild`'s looks end with (madeWithLineFor). */
  lineFor(guild: Snowflake): string {
    return madeWithLineFor(guild, this.#bioTest);
  }

  /**
   * The About me line test's start or stop, recorded as this node starts (recordBioTest), and gone by: a test stopped
   * for good stays off here, even with BIO_TEST on (an old task restarting in the rollout that turned it off). Whether
   * it is on here.
   */
  async settleBioTest(): Promise<boolean> {
    const on = await recordBioTest(this.#db, this.#bioTest);
    if (this.#bioTest && !on) console.log(JSON.stringify({ type: "bio_test_stopped", salt: BIO_TEST.salt }));
    this.#bioTest = on;
    return on;
  }

  start(): void {
    if (!this.#timer) {
      const backfill = (options?: { delayMs?: number }) =>
        void this.backfill(options).catch(error => console.error(JSON.stringify({ type: "server_profiles_backfill_failed", error: (error as Error).message })));
      // The About me line test first (a stopped one stays off), then the backfill against each server's own line.
      void this.settleBioTest()
        .catch(error => console.error(JSON.stringify({ type: "bio_test_record_failed", error: (error as Error).message })))
        .finally(() => backfill());
      // And once more, after the deploy's overlap: a server a node of the release before applied meanwhile (a change
      // there then) shows the line that release added. Due at once; a settled server isn't queued again.
      this.#secondLook = setTimeout(() => backfill({ delayMs: 0 }), SECOND_LOOK_MS);
      this.#secondLook.unref();
    }
    this.#timer ??= setInterval(() => {
      void this.runDue().catch(error => console.error(JSON.stringify({ type: "server_profiles_failed", error: (error as Error).message })));
    }, this.#tickMs);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    clearTimeout(this.#secondLook);
    this.#timer = undefined;
  }

  // The profile.

  async get(bot: string): Promise<BotProfileView | null> {
    const { rows } = await this.#db.query("select display_name, bio, avatar_hash, banner_hash, updated_at from bot_profiles where bot = $1", [bot]);
    const row = rows[0];
    if (!row) return null;
    return {
      displayName: row.display_name, bio: row.bio === null ? null : ownAboutMe(row.bio) || null, avatarUrl: pictureUrl(bot, row.avatar_hash), bannerUrl: pictureUrl(bot, row.banner_hash),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  /**
   * Change a bot's profile (its owner's to call: `by` is recorded, for moderation), and queue its servers. Checked
   * before anything is saved.
   */
  async save(bot: string, by: string, input: ProfileInput): Promise<BotProfileView | null> {
    await transaction(this.#db, async sql => {
      await lockPublicBot(sql, bot);
      // The name it has stays, even a known one (sent again with the rest of the form, or saved before the list had it).
      const current = input.displayName === undefined ? undefined
        : (await sql.query<{ display_name: string | null }>("select display_name from bot_profiles where bot = $1", [bot])).rows[0]?.display_name ?? null;
      const displayName = input.displayName === undefined ? undefined : cleanText(input.displayName, "displayName", current);
      if (displayName !== undefined && displayName !== current) {
        const name = (await sql.query("select name from discord_bots where bot = $1", [bot])).rows[0].name;
        await publicRename(sql, bot, current ?? name, displayName ?? name, true);
      }
      const bio = input.bio === undefined ? undefined : cleanText(input.bio, "bio");
      const avatar = input.avatar === undefined ? undefined : input.avatar === null ? null : parseImage(input.avatar, "avatar");
      const banner = input.banner === undefined ? undefined : input.banner === null ? null : parseImage(input.banner, "banner");
      const set = (value: unknown) => value === undefined ? 0 : 1;
      await sql.query(`
        insert into bot_profiles (bot, display_name, bio, avatar, avatar_type, avatar_hash, banner, banner_type, banner_hash, set_by)
        values ($1, $3, $5, $7, $8, $9, $11, $12, $13, $14)
        on conflict (bot) do update set
          display_name = case when $2 = 1 then excluded.display_name else bot_profiles.display_name end,
          bio = case when $4 = 1 then excluded.bio else bot_profiles.bio end,
          avatar = case when $6 = 1 then excluded.avatar else bot_profiles.avatar end,
          avatar_type = case when $6 = 1 then excluded.avatar_type else bot_profiles.avatar_type end,
          avatar_hash = case when $6 = 1 then excluded.avatar_hash else bot_profiles.avatar_hash end,
          banner = case when $10 = 1 then excluded.banner else bot_profiles.banner end,
          banner_type = case when $10 = 1 then excluded.banner_type else bot_profiles.banner_type end,
          banner_hash = case when $10 = 1 then excluded.banner_hash else bot_profiles.banner_hash end,
          set_by = excluded.set_by, updated_at = now()`,
        [bot, set(displayName), displayName ?? null, set(bio), bio ?? null,
          set(avatar), avatar?.bytes ?? null, avatar?.type ?? null, avatar?.hash ?? null,
          set(banner), banner?.bytes ?? null, banner?.type ?? null, banner?.hash ?? null, by]);
      await queueBotGuilds(sql, bot);
    });
    return this.get(bot);
  }

  /** Back to no profile: its servers show camel's own (or another bot's there). */
  async clear(bot: string): Promise<void> {
    await transaction(this.#db, async sql => {
      await lockPublicBot(sql, bot);
      const { rows: [row] } = await sql.query("select d.name, p.display_name from discord_bots d left join bot_profiles p using (bot) where d.bot = $1", [bot]);
      if (row?.display_name && row.display_name !== row.name) await publicRename(sql, bot, row.display_name, row.name, true);
      await sql.query("delete from bot_profiles where bot = $1", [bot]);
      await queueBotGuilds(sql, bot);
    });
  }

  /** A profile image's bytes, by the hash its URL names (null once replaced). */
  async picture(bot: string, hash: string): Promise<{ bytes: Buffer; type: string } | null> {
    const { rows } = await this.#db.query(`
      select case when avatar_hash = $2 then avatar else banner end as bytes, case when avatar_hash = $2 then avatar_type else banner_type end as type
      from bot_profiles where bot = $1 and (avatar_hash = $2 or banner_hash = $2)`, [bot, hash]);
    return rows[0] ? { bytes: rows[0].bytes, type: rows[0].type } : null;
  }

  // Servers.

  /** The shared app's camel bots in a server, oldest there first (byAdded). */
  async #serverBots(sql: Sql | Db, guild: Snowflake): Promise<Array<ServerBot & { owner: string; emoji: string; pictureHash: string | null; profile: Record<string, any> | null; lineOff: boolean }>> {
    const { rows } = await sql.query(`
      select g.bot, d.name, case when g.added_known then g.created_at end as created_at, a.created_at as made_at, a.owner, a.avatar_emoji, a.picture_hash, p.display_name, p.bio, p.avatar_hash, p.banner_hash, p.bot is not null as has_profile,
        ${this.#madeWithOff ? LINE_OFF_SQL("g.bot", "a.owner") : "false"} as line_off
      from discord_bindings g join discord_bots d using (bot) join app_bots a using (bot) left join bot_profiles p using (bot)
      where g.guild = $1 and d.app is null`, [guild]);
    return rows.map(row => ({
      bot: row.bot, name: row.name, boundAt: row.created_at, madeAt: row.made_at, hasProfile: row.has_profile, owner: row.owner, emoji: row.avatar_emoji, pictureHash: row.picture_hash ?? null,
      profile: row.has_profile ? row : null, lineOff: row.line_off === true,
    })).sort(byAdded);
  }

  /**
   * What a server should show now: its identity bot and that bot's profile as the member's (camel's own without one).
   * Its bio ends with the server's made-with line (lineFor), the line alone when it has none; a bot that goes without
   * the line (`madeWithOff`) has its own text alone there, in a test server too: it is out of the About me line test.
   */
  async desired(guild: Snowflake): Promise<{ bot: string | null; member: MemberProfile }> {
    const bots = await this.#serverBots(this.#db, guild);
    const identity = identityOf(bots);
    const found = identity && bots.find(entry => entry.bot === identity.bot)!;
    if (!found?.profile) return { bot: found?.bot ?? null, member: { ...DEFAULT_MEMBER } };
    const profile = found.profile;
    return { bot: found.bot, member: { nick: profile.display_name ?? found.name, avatar: profile.avatar_hash, banner: profile.banner_hash, bio: aboutMeForDiscord(profile.bio, "camelApp", found.lineOff ? { line: false } : { madeWith: this.lineFor(guild) }) } };
  }

  /** Each server a bot is in on the shared app: who it shows, the other camel bots there, and how applying went. */
  async servers(bot: string, viewer: string): Promise<ServerStatus[]> {
    const { rows: guilds } = await this.#db.query(`
      select g.guild, gu.name as guild_name, p.applied, p.applied_bot, p.applied_at, p.error, p.due_at, coalesce(p.nick_refused, false) as nick_refused
      from discord_bindings g join discord_bots d using (bot) left join discord_guilds gu on gu.guild = g.guild left join guild_bot_profiles p on p.guild = g.guild
      where g.bot = $1 and d.app is null order by case when g.added_known then g.created_at end nulls first, g.guild`, [bot]);
    const out: ServerStatus[] = [];
    for (const row of guilds) {
      const bots = await this.#serverBots(this.#db, row.guild);
      const identity = identityOf(bots);
      const shown = identity && bots.find(entry => entry.bot === identity.bot)!;
      const { member } = await this.desired(row.guild);
      const applied: MemberProfile = { ...DEFAULT_MEMBER, ...(row.applied ?? {}) };
      // With or without the made-with line, or with an earlier one, the bio is the same: one applied by a release
      // before the line or before it changed (or after a rollback to one) isn't left showing as on its way.
      const same = (field: typeof FIELDS[number]) => field === "bio" ? (ownAboutMe(applied.bio) || null) === (ownAboutMe(member.bio) || null) : applied[field] === member[field];
      const done = FIELDS.every(same);
      // Discord refused the name, everything else is as it should be, nothing more is on its way, and nothing failed
      // since (a later error shows as itself).
      const partial = !done && row.nick_refused && !row.due_at && !row.error && FIELDS.every(field => field === "nick" || same(field));
      const waiting = row.due_at && row.error && new Date(row.due_at).getTime() > Date.now();
      const addedAt = shown?.boundAt ? new Date(shown.boundAt).toISOString() : null;
      const ahead = lookAhead(bots, bot);
      // Every camel bot's permissions there, this one's with them: granting one bot's alone would take the others' away.
      const grant = partial && this.#appId ? grantUrl(this.#appId, row.guild, await sharedAppPermissions(this.#db, row.guild, [bot])) : null;
      out.push({
        guildId: row.guild, guildName: row.guild_name ?? null,
        reason: shown ? "first" : "none", identityAddedAt: addedAt,
        why: shown ? "it was added here before any other bot with a look" : "camelBot's own look: no bot here has one yet",
        notShown: shown && shown.bot !== bot
          ? `This bot shows as ${shown.name} here, because ${shown.name} was added here first. To show this bot's look here, ${shown.owner === viewer
            ? `remove ${shown.name}'s look (that changes ${shown.name} in all its servers), or remove ${shown.name} from this server`
            : `${shown.name}'s owner can remove its look, or someone who manages this server can remove ${shown.name}`}. Or connect your own Discord app for this bot.`
          : null,
        identity: shown ? { id: shown.bot, name: shown.name, emoji: shown.emoji, mine: shown.owner === viewer, picture: pictureOf(shown, viewer) } : null,
        withLook: ahead ? { id: ahead.bot, name: ahead.name } : null,
        others: bots.filter(entry => entry.bot !== shown?.bot).map(entry => ({ id: entry.bot, name: entry.name, emoji: entry.emoji, mine: entry.owner === viewer, picture: pictureOf(entry, viewer) })),
        state: done && !row.error ? "applied" : partial ? "partial" : row.error && !row.due_at ? "failed" : "pending",
        error: partial ? nameRefused(member) : row.error ?? null,
        appliedAt: row.applied_at ? new Date(row.applied_at).toISOString() : null,
        retryAt: waiting ? new Date(row.due_at).toISOString() : null,
        grantUrl: grant,
      });
    }
    return out;
  }

  /**
   * Queue the servers whose look Discord shows without their made-with line (lineFor, per server): those camel is in
   * with a bot's look whose bio, as applied, doesn't end with it (set before the line, never applied, ending with an
   * earlier line, or with the usual line where the About me line test's goes, or the reverse once the test is off) and
   * that differ from what they should show now. Not one already due or held, nor one that refused (tried again at its
   * next change). Run when a node starts (and once more 10 minutes later), so they're all sent once after the deploy
   * that brought the line or changed it, or the start that turned the test on or off; after that it finds none: what's
   * applied then ends with each server's own line, so a restart queues nothing. Due in `delayMs` (5 minutes): by then a
   * node still running the code before this one has stopped (a deploy starts the new task first), so this code applies
   * them; a change meanwhile is applied at once (queueGuilds). Returns how many it queued.
   *
   * First, a bio saved before the line that no longer fits (up to 190 characters then) is cut to fit, ending in "…",
   * and kept so: the profile shows what Discord shows, and saving it never fails on the bio it has. With paid credits
   * on, a server with a bot that goes without the line is compared whole, so its look matches what was paid for.
   */
  async backfill({ delayMs = 5 * 60_000 }: { delayMs?: number } = {}): Promise<number> {
    const { rows: long } = await this.#db.query<{ bot: string; bio: string }>("select bot, bio from bot_profiles where char_length(bio) > $1", [ABOUT_ME_MAX.camelApp]);
    for (const row of long) await this.#db.query("update bot_profiles set bio = $2 where bot = $1 and bio = $3", [row.bot, fitAboutMe(row.bio, "camelApp"), row.bio]);
    if (long.length) console.log(JSON.stringify({ type: "server_profiles_bios_fitted", bios: long.length }));
    const { rows } = await this.#db.query<{ guild: string; applied: MemberProfile | null; line_off: boolean }>(`
      select g.guild, (array_agg(q.applied))[1] as applied, ${this.#madeWithOff ? `bool_or(${LINE_OFF_SQL("g.bot", "a.owner")})` : "false"} as line_off
      from discord_bindings g join discord_bots d using (bot) left join app_bots a using (bot) join bot_profiles p using (bot) join discord_guilds gu on gu.guild = g.guild and gu.installed
        left join guild_bot_profiles q on q.guild = g.guild
      where d.app is null and q.due_at is null and q.error is null
      group by g.guild`);
    const due: Snowflake[] = [];
    for (const row of rows) {
      // Each server against its own line: one ending with it is settled, whatever else differs (a name Discord refused
      // is tried again when camel's roles change: retryRefusedName). One where a bot goes without the line (paid
      // credits) is looked at whole: a change to that whose queueing was lost (a node stopped between) is sent too.
      if (!row.line_off && (row.applied?.bio ?? "").endsWith(this.lineFor(row.guild))) continue;
      const { member } = await this.desired(row.guild);
      const applied: MemberProfile = { ...DEFAULT_MEMBER, ...(row.applied ?? {}) };
      if (FIELDS.some(field => applied[field] !== member[field])) due.push(row.guild);
    }
    if (!due.length) return 0;
    await this.#db.query(`
      insert into guild_bot_profiles (guild, seq, due_at) select guild, 1, now() + make_interval(secs => $2) from unnest($1::text[]) as g (guild)
      on conflict (guild) do update set seq = guild_bot_profiles.seq + 1, due_at = coalesce(guild_bot_profiles.due_at, excluded.due_at)`,
      [due, delayMs / 1000]);
    console.log(JSON.stringify({ type: "server_profiles_backfill", servers: due.length, dueInMs: delayMs }));
    return due.length;
  }

  // The worker.

  /** Apply the due servers (up to a batch); returns how many it took. One run at a time per process. */
  runDue(): Promise<number> {
    this.#running ??= this.#runDue().finally(() => { this.#running = null; });
    return this.#running;
  }

  async #runDue(): Promise<number> {
    const { rows } = await this.#db.query<Claimed>(`
      update guild_bot_profiles g set due_at = now() + interval '${LEASE}', attempts = g.attempts + 1
      from (select guild from guild_bot_profiles where due_at <= now() order by due_at limit $1 for update skip locked) due
      where g.guild = due.guild returning g.guild, g.seq, g.attempts, g.applied`, [this.#batch]);
    await Promise.all(rows.map(row => this.#apply(row).catch(error => {
      console.error(JSON.stringify({ type: "server_profile_apply_failed", guild: row.guild, error: (error as Error).message }));
      return this.#finish(row, { error: "Something went wrong applying the profile; it will be tried again", retryMs: BACKOFF_MS });
    })));
    return rows.length;
  }

  async #apply(claimed: Claimed): Promise<void> {
    const { guild } = claimed;
    const { bot, member } = await this.desired(guild);
    const applied: MemberProfile = { ...DEFAULT_MEMBER, ...(claimed.applied ?? {}) };
    const changed = FIELDS.filter(field => applied[field] !== member[field]);
    if (!changed.length) return this.#finish(claimed, { bot, applied: member });
    const body: Record<string, string | null> = {};
    for (const field of changed) body[field] = field === "avatar" || field === "banner" ? await this.#dataUri(bot!, member[field]) : member[field];
    const send = (patch: Record<string, string | null>) =>
      this.#rest.patch(`/guilds/${guild}/members/@me`, { body: patch, retries: 0, reason: bot ? `camel bot ${bot}'s profile` : "camel's own profile" });
    try {
      await send(body);
      return this.#finish(claimed, { bot, applied: member });
    } catch (error) {
      // Without Change Nickname, the rest still goes: everything but the name (partial), which is tried again when
      // camel's roles there change (retryRefusedName). A name alone refused leaves nothing else to send.
      if (error instanceof DiscordApiError && error.status === 403 && error.code !== 50001 && "nick" in body) {
        const { nick: _, ...rest } = body;
        const kept = { ...member, nick: applied.nick };
        if (!Object.keys(rest).length) return this.#finish(claimed, { bot, applied: kept, nickRefused: true });
        try {
          const now = await send(rest);
          return this.#finish(claimed, { bot, applied: kept, nickRefused: true, roles: rolesOf(now) });
        } catch (again) {
          return this.#failed(claimed, again);
        }
      }
      return this.#failed(claimed, error);
    }
  }

  async #dataUri(bot: string, hash: string | null): Promise<string | null> {
    if (!hash) return null;
    const found = await this.picture(bot, hash);
    if (!found) throw new Error(`profile image ${hash} of ${bot} is gone`);
    return `data:${found.type};base64,${found.bytes.toString("base64")}`;
  }

  #failed(claimed: Claimed, error: unknown): Promise<void> {
    if (error instanceof RateLimitedError) {
      const minutes = Math.ceil(error.retryAfterMs / 60_000);
      return this.#finish(claimed, { error: `Discord is limiting profile changes in this server; trying again in ${minutes} minute${minutes === 1 ? "" : "s"}`, retryMs: error.retryAfterMs + 1_000, keepAttempts: true });
    }
    if (error instanceof DiscordApiError && error.status < 500) {
      const said = typeof (error.body as { message?: unknown } | null)?.message === "string" ? (error.body as { message: string }).message : `${error.status}`;
      const words = error.status === 404 || error.code === 50001 ? "camelBot isn't in this server anymore"
        : error.status === 403 ? `Discord didn't let camelBot change its profile in this server (${said})`
        : `Discord didn't take the profile (${said})`;
      return this.#finish(claimed, { error: words });
    }
    const transient = error instanceof DiscordTimeoutError || error instanceof DiscordApiError || error instanceof TypeError;
    if (transient && claimed.attempts < MAX_ATTEMPTS) {
      return this.#finish(claimed, { error: "Discord didn't answer; trying again", retryMs: BACKOFF_MS * 2 ** (claimed.attempts - 1), keepAttempts: true });
    }
    return this.#finish(claimed, { error: `Discord didn't answer${transient ? ` after ${claimed.attempts} tries` : ""}: ${(error as Error).message}` });
  }

  /**
   * Record how it went. `applied`: what Discord shows now (and whose); `nickRefused`: all of it but the name, which
   * Discord refused (camel's `roles` then, when it said them). `retryMs`: due again then; else done, unless a change
   * came in meanwhile (seq moved), which is applied at once.
   */
  async #finish(claimed: Claimed, outcome: { bot?: string | null; applied?: MemberProfile; nickRefused?: boolean; roles?: string[] | null; error?: string; retryMs?: number; keepAttempts?: boolean }): Promise<void> {
    if (outcome.error) console.log(JSON.stringify({ type: "server_profile_error", guild: claimed.guild, error: outcome.error }));
    if (outcome.nickRefused) console.log(JSON.stringify({ type: "server_profile_name_refused", guild: claimed.guild }));
    await this.#db.query(`
      update guild_bot_profiles set
        applied = coalesce($3::jsonb, applied), applied_bot = case when $3::jsonb is null then applied_bot else $4 end,
        applied_at = case when $3::jsonb is null then applied_at else now() end,
        nick_refused = case when $3::jsonb is null then nick_refused else $8 end,
        refused_roles = case when $3::jsonb is null then refused_roles when $8 then coalesce($9::text[], refused_roles) end,
        error = $5, error_at = case when $5::text is null then null else now() end,
        attempts = case when $7 then attempts else 0 end,
        due_at = case when $6::double precision is not null then now() + make_interval(secs => $6::double precision / 1000) when seq = $2 then null else now() end
      where guild = $1`,
      [claimed.guild, claimed.seq, outcome.applied ? JSON.stringify(outcome.applied) : null, outcome.bot ?? null, outcome.error ?? null,
        outcome.retryMs === undefined ? null : Math.ceil(outcome.retryMs), outcome.keepAttempts === true, outcome.nickRefused === true, outcome.roles ?? null]);
  }
}

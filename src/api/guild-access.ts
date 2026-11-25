import { createHash } from "node:crypto";
import type { PageTree } from "../shared/pages/tree.ts";
import { BotConfig, configGuild, configGuilds, configGuildsAmong, installedBots, liveConfigDeclaration, type ConfigActor } from "../app/bot-config.ts";
import type { Db } from "../db.ts";
import { isServerField, type BotConfigView, type ConfigPatch, type ConfigSchema } from "../shared/bot-config.ts";
import type { Auth, Session, User } from "./auth.ts";
import type { Bots, ConfigChannel, ConfigRole, ConfigMember, ConfigEmoji, ConfigThread } from "./bots.ts";
import { ApiError, badRequest, notFound } from "./http.ts";
import { managesGuild, type ListedGuild } from "./signup-context.ts";
import { botAccess } from "./sharing.ts";
import { recordChange } from "./bot-changes.ts";
import { hasPageAt, releasedPageAvailability } from "./pages.ts";
import { getVersionBlobStore, loadVersionPages } from "../app/version-blobs.ts";
import { strangerOwnerSql } from "../discord/stranger-guilds.ts";

/**
 * Who asks about a server's pages and settings: a web session, or an Activity session (src/api/activity.ts), which
 * reads the person's servers with its own sealed Discord token. One code path for both.
 */
export interface GuildViewer {
  /** What Discord failures here, and PageRoutes' server snapshots, are kept under: a web session's id, or `activity:<id>`. */
  key: string;
  user: User;
  /** The person's servers now, from Discord's /users/@me/guilds with their own token. Never cached by the viewer. */
  guilds: () => Promise<Array<ListedGuild & { name: string; icon: string | null }>>;
  /** An Activity's instance and channel: page calls then carry `surface: "activity"` with them. Absent on the web. */
  activity?: { instance: string; channel: string | null };
}
export type Viewer = Session | GuildViewer;

/**
 * Who may see and edit a bot's settings for one server (docs/design/bot-config.md, "Who can see and edit"):
 * - `owner`: the bot's owner or editors, in or out of an owner server; in other servers they must be managers;
 * - `manager`: the server's owner, an Administrator or Manage Server (`managesGuild`), as Discord says now, while the bot
 *   is installed there (configGuilds' rule: the shared app or the bot's own app is in the server);
 * - `none`: anyone else, including a session with no Discord tokens (a password or MCP sign-in) that doesn't own it.
 */
export type GuildRights = "owner" | "manager" | "none";

/** A bot in a server, as that server's managers see it: never its code, logs, secrets, billing or other servers. */
export interface ServerBot { id: string; name: string; avatarEmoji: string | null; rights: "owner" | "manager"; hasPage: boolean }

const GUILD_ID = /^\d{15,21}$/;
/** Seconds to wait before asking again when Discord could not say what the person manages. */
const RETRY_AFTER_S = 5;

type PageRights = { rights: "owner" | "manager" | "member" | "none"; closed: boolean };
const hasServerFields = (config: ConfigSchema | null) => Object.values(config ?? {}).some(isServerField);
/**
 * Extra columns of the page-rights reads, each a scalar subselect so the reads keep their shape: whether the bot's own
 * app's row for the server names neither its owner nor an editor as owner_id (a missing row or null fails closed; Camel's
 * app is never a stranger's), and the released config. `bot` and `guild` are SQL expressions, never user input.
 */
export const strangerSql = (bot: string, guild: string) => `coalesce((select d.app is not null and ${strangerOwnerSql("b.bot", "b.owner", "a.owner_id")}
  from app_bots b join discord_bots d on d.bot = b.bot left join app_guilds a on a.app = d.app and a.guild = ${guild}
  where b.bot = ${bot}), false) as stranger`;
const PER_SERVER_SQL = `coalesce((select v.manifest->>'storage' = 'server' from bot_releases r join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1), false) as per_server`;
const releasedConfigSql = (bot: string) => `(select v.manifest->'config' from bot_releases r join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = ${bot}) as config`;

/**
 * Page rights after checking installation: blocked links refuse everyone in link-added servers. On one database, a
 * manager in a stranger's own-app server (not a link-added one: those keep P7b's rule) is `closed`: generated Settings only.
 */
function pageRightsFor(owner: boolean, other: boolean, member: ListedGuild | undefined, perServer: boolean, blocked: boolean, stranger: boolean): PageRights {
  if (owner && !other) return { rights: "owner", closed: false };
  if (other && blocked) return { rights: "none", closed: false };
  if (!member) return { rights: "none", closed: false };
  if (managesGuild(member)) return { rights: "manager", closed: stranger && !other && !perServer };
  return { rights: (other || stranger) && !perServer ? "none" : "member", closed: false };
}

/** What channel and role settings need of Bots: the listings (as the bot's app sees them) and the save-time check. */
export type ConfigTargets = Pick<Bots, "configChannels" | "configThreads" | "configRoles" | "pickerEmojis" | "configMembers" | "checkLiveConfigTargets">;

export class GuildAccess {
  private readonly db: Db;
  private readonly auth: Pick<Auth, "accessToken" | "discord">;
  private readonly targets: ConfigTargets | undefined;
  private readonly discordFailures = new Map<string, { expiresAt: number; error: ApiError }>();
  constructor(deps: { db: Db; auth: Pick<Auth, "accessToken" | "discord">; targets?: ConfigTargets }) {
    this.db = deps.db;
    this.auth = deps.auth;
    this.targets = deps.targets;
  }

  /** A web session as a viewer (its guilds are read as before: the session's token, refreshed by Auth); a viewer as itself. */
  viewer(viewer: Viewer): GuildViewer {
    if (typeof (viewer as GuildViewer).guilds === "function") return viewer as GuildViewer;
    const session = viewer as Session;
    return { key: session.id, user: session.user,
      guilds: async () => this.auth.discord(await this.auth.accessToken(session), "/users/@me/guilds", { actor: session.user.id }) };
  }

  /** The servers the person is in now (any member), from the same Discord call as `managedGuilds`, failing closed the same way. */
  async memberGuilds(session: Viewer, options: { requireDiscord?: boolean } = {}): Promise<Array<ListedGuild & { name?: string; icon?: string | null }>> {
    return this.discordGuilds(session, options.requireDiscord);
  }

  /** Only failures are kept here, shared by pages, settings and pickers for the same session. */
  private async discordGuilds(input: Viewer, requireDiscord = false): Promise<Array<ListedGuild & { name: string; icon: string | null }>> {
    const viewer = this.viewer(input);
    const now = Date.now();
    for (const [id, entry] of this.discordFailures) if (now >= entry.expiresAt) this.discordFailures.delete(id);
    const cached = this.discordFailures.get(viewer.key);
    if (cached) throw cached.error;
    try {
      return await viewer.guilds();
    } catch (error) {
      if (error instanceof ApiError && error.code === "discord_required") {
        if (requireDiscord) throw error;
        return [];
      }
      const failure = failClosed(error);
      const seconds = failure.status === 401 ? 30 : Math.min(60, failure.retryAfter ?? RETRY_AFTER_S);
      this.discordFailures.set(viewer.key, { expiresAt: Date.now() + seconds * 1000, error: failure });
      throw failure;
    }
  }

  /** Resolve a page's session hash locally; raw session ids never travel with internal events. */
  async pageGuildsFromHash(session: Session): Promise<ListedGuild[]> {
    const { rows } = await this.db.query<{ id: string }>("select id from sessions where user_id = $1 and expires_at > now()", [session.user.id]);
    const found = rows.find(row => createHash("sha256").update(row.id).digest("hex") === session.id);
    if (!found) throw new ApiError(401, "unauthenticated", "Sign in again");
    return this.memberGuilds({ ...session, id: found.id });
  }

  /** Whether the person is in `guild` now, as Discord says; false when Discord can't say (only ever a message's detail). */
  async inServer(session: Viewer, guild: string): Promise<boolean> {
    try { return (await this.memberGuilds(session)).some(entry => entry.id === guild); }
    catch { return false; }
  }

  /**
   * Whether the person may browse `guild`'s channels and roles for `bot`'s settings (docs/design/bot-config.md, "Guild
   * pickers"): its managers there, and its owner only while a member of that server, as Discord says now. An owner
   * outside it can still save the other fields, or an id they paste (checked at save). 403 not_in_server otherwise.
   */
  private async pickerAccess(session: Viewer, guild: string, bot: string): Promise<ConfigTargets> {
    // Decided 2026-11-08: a manager lists every channel the bot can see there, private ones too (names only), as MEE6's and Carl-bot's dashboards do.
    const { actor } = await this.authorize(session, bot, guild);
    if (!this.targets) throw new ApiError(503, "server_settings_unavailable", "Channel and role lists are not configured on this server");
    if (actor.rights === "owner" && !(await this.memberGuilds(session)).some(entry => entry.id === guild)) {
      throw new ApiError(403, "not_in_server", "Join that server in Discord to browse its channels and roles. You can still paste an id; it's checked when you save.");
    }
    return this.targets;
  }

  /** `guild`'s channels a channel setting of `bot` may offer, for its owner (in that server) or its managers. */
  async channels(session: Viewer, guild: string, bot: string): Promise<{ channels: ConfigChannel[] }> {
    return { channels: await (await this.pickerAccess(session, guild, bot)).configChannels(guild, bot) };
  }

  /** `guild`'s active threads a page's channel field of `bot` that takes threads may offer, each with its parent channel, as `channels`. */
  async threads(session: Viewer, guild: string, bot: string): Promise<{ threads: ConfigThread[] }> {
    return { threads: await (await this.pickerAccess(session, guild, bot)).configThreads(guild, bot) };
  }

  /** `guild`'s roles a role setting of `bot` may offer (no @everyone, no managed roles), as `channels`. */
  async roles(session: Viewer, guild: string, bot: string): Promise<{ roles: ConfigRole[] }> {
    return { roles: await (await this.pickerAccess(session, guild, bot)).configRoles(guild, bot) };
  }

  /** Pictures keep picker membership checks; non-owners also need an open, unblocked manager page. */
  async pictureAccess(session: Viewer, guild: string, bot: string): Promise<void> {
    await this.pickerAccess(session, guild, bot);
    if (!await this.pageOwner(session, bot)) {
      const { rights, closed } = await this.pageRights(session, bot, guild);
      if (rights !== "manager" || closed) throw new ApiError(403, "page_forbidden", "You no longer have access");
    }
  }

  /** Server emojis, with the same rights as the role picker. */
  async emojis(session: Viewer, guild: string, bot: string): Promise<{ emojis: ConfigEmoji[] }> {
    // PageRoutes charged this request already, even when the shared copy answers it without a Discord read.
    return { emojis: await (await this.pickerAccess(session, guild, bot)).pickerEmojis(guild, bot, [], () => {}) };
  }

  /** People in the server, with the same access check as the settings' channel picker. */
  async members(session: Viewer, guild: string, bot: string, q: string): Promise<{ members: ConfigMember[] }> {
    const targets = await this.pickerAccess(session, guild, bot);
    if (q.length < 1 || q.length > 100) throw badRequest("Type 1 to 100 characters to find someone.");
    return { members: await targets.configMembers(guild, bot, q) };
  }

  /**
   * The servers the person manages now, from Discord's /users/@me/guilds (Auth.discord shares one call between
   * concurrent asks; successful answers are not kept here). A session with no Discord tokens manages none. Discord
   * failing fails closed: 503 (or Discord's 429) with Retry-After, or 401 when it no longer accepts the sign-in.
   * Failures last per session for 30 seconds (401) or Retry-After (five seconds if absent, at most 60).
   * `requireDiscord` preserves Auth's discord_required error for routes that require a Discord sign-in.
   */
  async managedGuilds(session: Viewer, options: { requireDiscord?: boolean } = {}): Promise<Array<ListedGuild & { name: string; icon: string | null }>> {
    return (await this.discordGuilds(session, options.requireDiscord)).filter(managesGuild);
  }

  /** Owners and editors use the full dashboard, even when they belong to none of the bot's servers. */
  async pageOwner(session: Viewer, bot: string): Promise<boolean> {
    return !!await botAccess(this.db, session.user.id, bot);
  }

  installedGuilds(bot: string, guildIds: string[]) { return configGuildsAmong(this.db, bot, guildIds); }

  /** Read the current version; About and the shared-server list cache both levels for that release. */
  async pageAvailability(bot: string) {
    const { rows: [release] } = await this.db.query<{ version: number }>("select version from bot_releases where bot = $1", [bot]);
    return releasedPageAvailability(this.db, bot, release?.version ?? null);
  }

  /** A non-owner's page rights for candidates already intersected with `installedGuilds`, from two reads (also for absent bots). */
  async memberPageRights(bot: string, guilds: ListedGuild[]): Promise<Map<string, { rights: "manager" | "member"; closed: boolean }> & { hidden: number }> {
    // P7b's read, as it was: the link-added servers among the candidates, with the release's storage and the link's block.
    const { rows } = await this.db.query<{ guild: string; per_server: boolean; blocked: boolean }>(`
      select guild, coalesce((select v.manifest->>'storage' = 'server'
        from bot_releases r join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = $1), false) as per_server,
        exists(select 1 from bot_public_links where bot = $1 and blocked_at is not null) as blocked
      from bot_public_servers where bot = $1 and guild = any($2)`, [bot, guilds.map(guild => guild.id)]);
    const others = new Map(rows.map(row => [row.guild, row]));
    // P8's: for every candidate whether its owner is the bot's owner or an editor, with the release's storage and config.
    const { rows: owned } = await this.db.query<{ guild: string; per_server: boolean; stranger: boolean; config: ConfigSchema | null }>(`
      select g.guild, ${PER_SERVER_SQL}, ${strangerSql("$1", "g.guild")}, ${releasedConfigSql("$1")}
      from unnest($2::text[]) g(guild)`, [bot, guilds.map(guild => guild.id)]);
    const byGuild = new Map(owned.map(row => [row.guild, row]));
    const allowed = Object.assign(new Map<string, { rights: "manager" | "member"; closed: boolean }>(), { hidden: 0 });
    for (const guild of guilds) {
      const row = byGuild.get(guild.id);
      if (!row) continue;
      const other = others.get(guild.id);
      // Closed for this viewer, members included: a stranger's server of a one-database bot (the dashboard log's `closed`).
      if (row.stranger && !other && !row.per_server) allowed.hidden++;
      const { rights, closed } = pageRightsFor(false, !!other, guild, other?.per_server ?? row.per_server, other?.blocked ?? false, row.stranger);
      if (closed && !hasServerFields(row.config)) continue;
      if (rights === "manager" || rights === "member") allowed.set(guild.id, { rights, closed });
    }
    return allowed;
  }

  /** Unblocked public-link servers admit members only on per-server bots, and managers. Owner servers also admit members. */
  async pageRights(session: Viewer, bot: string, guild: string, snapshot?: () => Promise<ListedGuild[]>) {
    if (!GUILD_ID.test(guild)) throw badRequest("Choose a valid server");
    // Membership, the block and released storage/version are read fresh, even when the bot or installation is absent.
    const { rows: [row] } = await this.db.query<{ owner: string | null; other: boolean; per_server: boolean; blocked: boolean; version: number | null; stranger: boolean; config: ConfigSchema | null }>(`
      select o.owner, r.version, exists(select 1 from bot_public_servers where bot = $1 and guild = $2) as other,
        coalesce(v.manifest->>'storage' = 'server', false) as per_server,
        exists(select 1 from bot_public_links where bot = $1 and blocked_at is not null) as blocked,
        ${strangerSql("$1", "$2")}, ${releasedConfigSql("$1")}
      from (select 1) x left join app_bots o on o.bot = $1
      left join bot_releases r on r.bot = $1 left join bot_versions v on v.bot = r.bot and v.version = r.version`, [bot, guild]);
    const owner = row?.owner === session.user.id || !!(row?.owner && await this.pageOwner(session, bot));
    // Ask Discord before looking at installation: a failed sign-in or Discord outage must not reveal it either.
    let guilds = owner ? undefined : await (snapshot ? snapshot() : this.memberGuilds(session));
    const choice = row?.owner ? await configGuild(this.db, bot, guild) : null;
    if (!row?.owner || !choice) {
      if (owner) throw notFound("No such bot in that server");
      // A stranger cannot tell an absent installation from a server they are not in.
      throw new ApiError(403, "page_forbidden", "You no longer have access");
    }
    const other = row.other;
    if (owner && other) guilds = await (snapshot ? snapshot() : this.memberGuilds(session));
    const { rights, closed } = pageRightsFor(owner, other, guilds?.find(entry => entry.id === guild), row.per_server, row.blocked, row.stranger);
    if (rights === "none" || (closed && !hasServerFields(row.config))) throw new ApiError(403, "page_forbidden", "You no longer have access");
    return { rights, guild: choice, version: row.version, closed };
  }

  /** Rights while the bot is installed there. Owners and editors bypass Discord only in owner servers. */
  async rights(session: Viewer, bot: string, guild: string): Promise<GuildRights> {
    const { rows: [row] } = await this.db.query<{ owner: string }>("select owner from app_bots where bot = $1", [bot]);
    if (!row) return "none";
    return this.#rightsAmong(session, row.owner, await configGuilds(this.db, bot), guild, bot);
  }

  /** `rights` with the owner and installation list the caller already read. */
  async #rightsAmong(session: Viewer, owner: string, installed: Array<{ id: string }>, guild: string, bot?: string): Promise<GuildRights> {
    if (!installed.some(choice => choice.id === guild)) return "none";
    // A shared bot's collaborators count as its owners here (src/api/sharing.ts).
    const other = bot && (await this.db.query("select 1 from bot_public_servers where bot = $1 and guild = $2", [bot, guild])).rowCount;
    if (!other && (owner === session.user.id || (bot && await botAccess(this.db, session.user.id, bot)))) return "owner";
    return (await this.managedGuilds(session)).some(managed => managed.id === guild) ? "manager" : "none";
  }

  /**
   * The actor for a read or write of `bot`'s settings in `guild`, checked now (each write calls this again, outside its
   * transaction). Owners, editors and that server's managers get 404 when it isn't installed there. Non-owners and
   * non-editors read Discord first; everyone without those rights gets the same 403 for an absent installation or
   * insufficient rights.
   */
  async authorize(session: Viewer, bot: string, guild: string): Promise<{ actor: ConfigActor; guildName: string }> {
    if (!GUILD_ID.test(guild)) throw badRequest("Choose a valid server");
    const { rows: [row] } = await this.db.query<{ owner: string | null; other: boolean }>(`
      select o.owner, exists(select 1 from bot_public_servers where bot = $1 and guild = $2) as other
      from (select 1) x left join app_bots o on o.bot = $1`, [bot, guild]);
    const owner = row?.owner === session.user.id || !!(row?.owner && await this.pageOwner(session, bot));
    const managed = owner ? undefined : await this.managedGuilds(session);
    const choice = row?.owner ? await configGuild(this.db, bot, guild) : null;
    const forbidden = () => new ApiError(403, "not_a_manager", "You can't open this in that server.");
    if (!row?.owner || !choice) throw owner || managed?.some(entry => entry.id === guild) ? notFound("No such bot in that server") : forbidden();
    const other = row.other;
    const rights = owner && !other ? "owner" : (managed ?? await this.managedGuilds(session)).some(entry => entry.id === guild) ? "manager" : "none";
    if (rights === "none") throw forbidden();
    return { actor: { kind: "camel", id: session.user.id, rights }, guildName: choice.name };
  }

  /**
   * The bots installed in `guild` that the person may configure there: every one when they manage the server, else
   * those they own. 403 not_a_manager when that is none and they don't manage it.
   */
  async bots(session: Viewer, guild: string): Promise<{ guild: { id: string; name: string }; bots: ServerBot[] }> {
    if (!GUILD_ID.test(guild)) throw badRequest("Choose a valid server");
    const installed = await installedBots(this.db, guild);
    const others = new Map((await this.db.query<{ bot: string; blocked: boolean }>(`
      select s.bot, l.blocked_at is not null as blocked from bot_public_servers s
      left join bot_public_links l on l.bot = s.bot where s.guild = $1`, [guild])).rows.map(row => [row.bot, row.blocked]));
    const owned = installed.filter(entry => entry.owner === session.user.id && !others.has(entry.bot));
    // Discord is asked unless every bot there is theirs anyway; it names the server when no bot is installed.
    const managing = owned.length === installed.length && owned.length > 0 ? undefined : (await this.managedGuilds(session)).find(managed => managed.id === guild);
    const visible = managing ? installed : owned;
    if (!managing && !visible.length) throw new ApiError(403, "not_a_manager", "You can't open this in that server.");
    const { rows } = await this.db.query<{ bot: string; name: string; avatar_emoji: string | null; config: ConfigSchema | null; pages: PageTree[] | null; blob_key: string | null; inline: boolean; ui: import("../shared/bot-ui.ts").BotUi | null; stranger: boolean; per_server: boolean; collaborator: boolean }>(`
      select o.bot, d.name, o.avatar_emoji, v.manifest->'config' as config, v.pages, v.blob_key, (v.script is not null) as inline, v.manifest->'ui' as ui,
        ${strangerSql("o.bot", "$2")}, coalesce(v.manifest->>'storage' = 'server', false) as per_server,
        exists(select 1 from bot_collaborators c where c.bot = o.bot and c.person = $3) as collaborator
      from app_bots o join discord_bots d on d.bot = o.bot
      left join bot_releases r on r.bot = o.bot left join bot_versions v on v.bot = r.bot and v.version = r.version
      where o.bot = any($1) order by d.name, o.bot`, [visible.map(entry => entry.bot), guild, session.user.id]);
    const objects = getVersionBlobStore(this.db);
    return {
      guild: { id: guild, name: installed[0]?.guildName ?? managing?.name ?? guild },
      bots: await Promise.all(rows.map(async row => {
        const owner = owned.some(entry => entry.bot === row.bot);
        // Closed (a stranger's server, one database): only the generated Settings page, which needs server fields.
        const closed = !owner && !row.collaborator && !others.has(row.bot) && row.stranger && !row.per_server;
        const pages = !closed && !others.get(row.bot) ? await loadVersionPages(objects, row) : row.pages;
        return {
          id: row.bot, name: row.name, avatarEmoji: row.avatar_emoji,
          rights: owner ? "owner" as const : "manager" as const,
          hasPage: closed ? hasServerFields(row.config) : !others.get(row.bot) && hasPageAt(pages, row.ui, row.config, owner ? "owner" : "guildAdmin"),
        };
      })),
    };
  }

  /** `bot`'s released settings for `guild`: its server fields only, with their inherited values and sources. */
  async settings(session: Viewer, guild: string, bot: string): Promise<BotConfigView> {
    const { guildName } = await this.authorize(session, bot, guild);
    const declaration = await liveConfigDeclaration(this.db, bot);
    return { ...await new BotConfig(this.db).read(bot, "live", declaration.schema, declaration.version, guild), guilds: [{ id: guild, name: guildName }] };
  }

  /**
   * Save `guild`'s server fields of `bot`. Rights are checked again here, before the transaction (no Discord call holds
   * a lock); BotConfig.update rechecks the installation under the bot's lock. A bot-only field is a 400.
   */
  async setSettings(session: Viewer, guild: string, bot: string, patch: ConfigPatch): Promise<BotConfigView> {
    const { actor, guildName } = await this.authorize(session, bot, guild);
    // Channel and role ids are checked with Discord here, before the transaction (no Discord call holds its lock).
    // A refusal names a channel only to someone who may browse that server's channels (a manager, or an owner in it).
    await this.targets?.checkLiveConfigTargets(bot, guild, patch, async () => actor.rights === "manager" || await this.inServer(session, guild));
    const saved = await new BotConfig(this.db).update({ bot, actor, scope: "live", patch, guild, declaration: sql => liveConfigDeclaration(sql, bot) });
    // A server manager's change too (rights "manager"): the bot's owner or editors are "owner".
    await recordChange(this.db, bot, session.user.id, "settings", { guild, fields: Object.keys(patch.values), ...(patch.resetAll ? { reset: true } : {}), rights: actor.rights });
    return { ...saved, guilds: [{ id: guild, name: guildName }] };
  }
}

/** Discord couldn't say who manages what: never treated as "allowed". Its 429, 503 and 401 pass; anything else is a 503. */
function failClosed(error: unknown): ApiError {
  if (error instanceof ApiError && [401, 429, 503].includes(error.status)) return error;
  return new ApiError(503, "discord_unavailable", "Couldn't check your Discord permissions; try again shortly", undefined, RETRY_AFTER_S);
}

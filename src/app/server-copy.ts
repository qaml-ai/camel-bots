import { COMMAND_PERMISSIONS, type ChannelInfo, type CommandPermission, type GuildRole, type ServerInfo, type Snowflake } from "../types.ts";
import { ApiError, notFound } from "../api/http.ts";
import { workedBy } from "../api/sharing.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import { appInstallUrl, type DiscordApps } from "../discord/apps.ts";
import type { BotDirectory } from "../discord/directory.ts";
import { highestAppRole, sortedRoles, unviewableChannels, visibleChannels, type RawChannel, type RawRole } from "../discord/host.ts";
import { BOT_PERMISSIONS, SHARED_APP_PERMISSIONS, grantUrl } from "../discord/install.ts";
import { serverInfo, type RawGuild } from "../discord/manage.ts";
import { DiscordApiError, type DiscordRest } from "../discord/rest.ts";
import type { PreviewServer } from "./preview-server.ts";

/**
 * Test channels that copy a real server (docs/test-server-copy.md): which server a bot's test channel copies, and the
 * copy itself, read through the bot's app with the live host's own calls and mappers, so a preview sees what the live
 * bot would. Copies are kept 30 seconds per app and server on a node, never stored.
 */

/** How long a node keeps a copy before reading the server again. */
export const COPY_TTL_MS = 30_000;
const COPY_REQUEST = { retries: 0, maxWaitMs: () => 2000 };

/** What a test channel copies of a real server. */
export interface ServerCopy {
  guild: Snowflake;
  /** As live getServer gives it. */
  server: ServerInfo;
  /** As live listChannels gives them: the channels the app can view. */
  channels: ChannelInfo[];
  /** As live listRoles gives them: highest first, @everyone last. */
  roles: GuildRole[];
  /** The app's own highest role, as live botRole gives it; null when it has none. */
  botRole: { id: Snowflake; name: string; position: number } | null;
  /** The person's own roles there; null when they aren't in it. */
  ownerRoles: Snowflake[] | null;
  /** When it was read (ms). */
  readAt: number;
}

/** Which server a bot's test channel copies. `chosen`: the person picked it, rather than it being worked out. */
export type CopySource =
  | { kind: "copy"; guild: Snowflake; name: string; iconUrl: string | null; chosen: boolean }
  /**
   * `problem`: a copy that couldn't be made, in words for the person ("camelBot isn't in Cozy Corner anymore"), and
   * `tried`, the same as facts for words in the person's language: the server, the app, and why it couldn't be copied.
   */
  | { kind: "made-up"; chosen: boolean; problem?: string; tried?: { name: string; app: string; gone: boolean; notManager?: true } };

/** A server the person could copy: `ready` when the bot's app is in it, else `addUrl`, Discord's screen to add it. */
export interface CopyChoice { guild: Snowflake; name: string; iconUrl: string | null; ready: boolean; addUrl?: string }

export interface ServerCopies {
  /** Which server the bot's test channel copies: the person's pick, else worked out (docs/test-server-copy.md). */
  source(owner: string, bot: string): Promise<CopySource>;
  /** The copy for a preview run, or null for the made-up server (then `source` says why, when a copy failed). */
  read(owner: string, bot: string): Promise<{ source: CopySource; copy: ServerCopy | null }>;
  /**
   * Pick a server (null: the made-up server). Refuses one the bot's app isn't in. Drops what earlier tests made of the
   * old server (PreviewServer.drop, the current generation); the test database stays.
   */
  choose(owner: string, bot: string, guild: Snowflake | null): Promise<CopySource>;
  /** Servers the person's bots are in that the bot's app is in too, most used first: camel-builder's question offers them. */
  known(owner: string, bot: string): Promise<CopyChoice[]>;
  /** The servers the person manages (from their sign-in), each ready or with its add link: the web picker's. */
  choices(owner: string, bot: string, managed: ReadonlyArray<{ id: string; name: string; icon: string | null }>): Promise<CopyChoice[]>;
}

export function copyPermissions(copy: ServerCopy, roles: readonly Snowflake[], user: Snowflake): CommandPermission[] {
  const permissions = new Set(copy.roles.filter(role => role.id === copy.guild || roles.includes(role.id)).flatMap(role => role.permissions));
  return user === copy.server.owner || permissions.has("administrator")
    ? [...COMMAND_PERMISSIONS] : COMMAND_PERMISSIONS.filter(permission => permissions.has(permission));
}

export class NotAddedError extends ApiError {
  readonly addUrl: string;
  constructor(message: string, addUrl: string) {
    super(409, "not_added", message);
    this.addUrl = addUrl;
  }
}

export interface ServerCopiesOptions {
  db: Db;
  directory: Pick<BotDirectory, "bot" | "botGuilds">;
  rest: DiscordRest;
  apps?: Pick<DiscordApps, "client">;
  sharedAppId: Snowflake;
  server: PreviewServer;
  now?: () => number;
}

type GuildCopy = Omit<ServerCopy, "ownerRoles">;
type Client = { rest: DiscordRest; botUserId?: Snowflake };
type Cached<T> = { until: number; pending: Promise<T> };
type OwnedBot = { app: Snowflake | null; generation: number; owner: string };
const absent = (error: unknown) => error instanceof DiscordApiError && (error.status === 403 || error.status === 404);

/** The persisted choice and its automatic fallback, read without Discord or a second database connection. */
export async function previewCopySelection(sql: Pick<Sql, "query">, owner: string, bot: string, lock = false): Promise<{ app: string | null; guild: string | null; chosen: boolean } | null> {
  const { rows: [row] } = await sql.query<{ app: string | null; guild: string | null; chosen: boolean }>(`
    select d.app, p.bot is not null as chosen,
      case when p.bot is not null then p.guild
        when cardinality(own.guilds) > 0 then case when cardinality(own.guilds) = 1 then own.guilds[1] end
        else case when cardinality(others.guilds) = 1 then others.guilds[1] end end as guild
    from app_bots a join discord_bots d on d.bot = a.bot left join preview_copies p on p.bot = a.bot
    cross join lateral (select array_agg(g.guild order by g.guild) as guilds from discord_bindings g where g.bot = a.bot and not exists (select 1 from bot_public_servers s where s.bot = g.bot and s.guild = g.guild)) own
    cross join lateral (select array_agg(distinct g.guild order by g.guild) as guilds
      from discord_bindings g join app_bots sibling on sibling.bot = g.bot join discord_bots sd on sd.bot = sibling.bot
      where sibling.owner = a.owner and sibling.bot <> a.bot and sd.app is not distinct from d.app
        and not exists (select 1 from bot_public_servers s where s.bot = g.bot and s.guild = g.guild)) others
    where a.bot = $1 and ${workedBy("a", "$2")} ${lock ? "for share of d" : ""}`, [bot, owner]);
  return row ?? null;
}

// A member read or an unusable app must not be mistaken for an app that left the server.
class GuildReadError extends Error {
  constructor(cause: unknown) { super("Server copy read failed", { cause }); }
}

export class PgServerCopies implements ServerCopies {
  readonly #options: ServerCopiesOptions;
  readonly #now: () => number;
  readonly #guilds = new Map<string, Cached<GuildCopy>>();
  readonly #members = new Map<string, Cached<Snowflake[] | null>>();
  #me: Promise<Snowflake> | undefined;

  constructor(options: ServerCopiesOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  async source(owner: string, bot: string): Promise<CopySource> {
    return (await this.read(owner, bot)).source;
  }

  async read(owner: string, bot: string): Promise<{ source: CopySource; copy: ServerCopy | null }> {
    let app: Snowflake | null = null, guild: Snowflake | null = null, chosen = false;
    try {
      const owned = await this.#owned(owner, bot);
      if (!owned) return { source: { kind: "made-up", chosen }, copy: null };
      app = owned.app;
      ({ guild, chosen } = await this.#resolve(owned.owner, bot, app));
      if (guild === null) return { source: { kind: "made-up", chosen }, copy: null };
      const other = (await this.#options.db.query("select 1 from bot_public_servers where bot = $1 and guild = $2", [bot, guild])).rowCount;
      const bound = !other && (await this.#options.directory.botGuilds(bot)).includes(guild);
      if (!bound) {
        const { rows } = app === null
          ? await this.#options.db.query<{ installed: boolean }>("select installed from discord_guilds where guild = $1", [guild])
          : await this.#options.db.query<{ installed: boolean }>("select installed from app_guilds where app = $1 and guild = $2", [app, guild]);
        if (rows[0]?.installed === false) {
          const names = await this.#names(app, guild);
          return { source: { kind: "made-up", chosen, problem: `${names.app} isn't in ${names.guild} anymore`, tried: { name: names.guild, app: names.app, gone: true } }, copy: null };
        }
      }
      const key = `${app ?? "shared"}:${guild}`;
      let pending: Promise<Client> | undefined;
      const client = () => pending ??= this.#client(app);
      // A cached gone server needs no member read either.
      const base = await this.#cached(this.#guilds, key, () => this.#copy(guild!, client));
      const ownerRoles = await this.#cached(this.#members, `${key}:${owner}`, async () => {
        const { rest } = await client();
        try {
          return (await rest.get<{ roles?: Snowflake[] }>(`/guilds/${guild}/members/${owner}`, COPY_REQUEST)).roles ?? [];
        } catch (error) {
          if (error instanceof DiscordApiError && (error.status === 404 || error.code === 10007 || error.code === 10013)) return null;
          throw error;
        }
      });
      const copy = { ...base, ownerRoles };
      if (chosen && !bound && !copyPermissions(copy, ownerRoles ?? [], owner).some(permission => permission === "manageServer" || permission === "administrator")) {
        const names = await this.#names(app, guild);
        return { source: { kind: "made-up", chosen, problem: `You don't manage ${copy.server.name} anymore`, tried: { name: copy.server.name, app: names.app, gone: false, notManager: true } }, copy: null };
      }
      return {
        source: { kind: "copy", guild, name: base.server.name, iconUrl: base.server.icon, chosen },
        copy,
      };
    } catch (failure) {
      const error = failure instanceof GuildReadError ? failure.cause : failure;
      const gone = failure instanceof GuildReadError && absent(error);
      const log = gone ? console.warn : console.error;
      log(JSON.stringify({
        type: "server_copy_failed", bot, guild, app,
        status: error instanceof DiscordApiError ? error.status : null,
        code: error instanceof DiscordApiError ? error.code ?? null : null,
      }));
      const names = await this.#names(app, guild).catch(() => ({ guild: "that server", app: "camelBot" }));
      const problem = gone ? `${names.app} isn't in ${names.guild} anymore` : `Couldn't copy ${names.guild} just now`;
      return { source: { kind: "made-up", chosen, problem, tried: { name: names.guild, app: names.app, gone } }, copy: null };
    }
  }

  async choose(owner: string, bot: string, guild: Snowflake | null): Promise<CopySource> {
    const owned = await this.#owned(owner, bot);
    if (!owned) throw notFound("No such bot");
    if (guild !== null && (await this.#options.db.query("select 1 from bot_public_servers where bot = $1 and guild = $2", [bot, guild])).rowCount) {
      throw new ApiError(403, "other_server", "An other server cannot be used as a test-server copy");
    }
    if (guild !== null && !await this.#present(bot, owned.app, guild)) {
      const names = await this.#names(owned.app, guild);
      throw new NotAddedError(`${names.app} isn't in ${names.guild} yet`, this.#addUrl(owned.app, guild));
    }
    await transaction(this.#options.db, async sql => {
      // Configuration saves take this same per-bot lock. Network checks above never hold it.
      const { rows: [current] } = await sql.query<{ preview_generation: number }>(
        `select preview_generation from app_bots b where bot = $1 and ${workedBy("b", "$2")} for update`, [bot, owner]);
      if (!current) throw notFound("No such bot");
      const before = await previewCopySelection(sql, owner, bot, true);
      if (!before || current.preview_generation !== owned.generation || before.app !== owned.app) {
        throw new ApiError(409, "preview_changed", "The bot or its test data changed. Reload the test server choices and try again.");
      }
      if (guild && (await sql.query("select 1 from bot_public_servers where bot = $1 and guild = $2", [bot, guild])).rowCount) throw new ApiError(403, "other_server", "An other server cannot be used as a test-server copy");
      await sql.query(`insert into preview_copies (bot, guild) values ($1, $2)
        on conflict (bot) do update set guild = excluded.guild, chosen_at = now()`, [bot, guild]);
      if (before.guild !== guild) await sql.query("delete from preview_server where bot = $1 and generation = $2", [bot, owned.generation]);
    });
    return this.source(owner, bot);
  }

  async known(owner: string, bot: string): Promise<CopyChoice[]> {
    const owned = await this.#owned(owner, bot);
    if (!owned) return [];
    const { rows } = await this.#options.db.query<{ guild: string; name: string }>(`
      with used as (
        select b.guild, count(*) as bots from discord_bindings b join app_bots a on a.bot = b.bot
        join discord_bots d on d.bot = b.bot
        where a.owner = $1 and d.app is not distinct from $2::text
          and not exists (select 1 from bot_public_servers s where s.bot = b.bot and s.guild = b.guild) group by b.guild
      ), candidates as (
        select guild from used union select guild from app_guilds where app = $2 and installed
      )
      select c.guild, coalesce(a.name, d.name) as name from candidates c
      left join used u on u.guild = c.guild
      left join app_guilds a on a.guild = c.guild and a.app = $2
      left join discord_guilds d on d.guild = c.guild
      where coalesce(a.name, d.name) is not null
      order by coalesce(u.bots, 0) desc, coalesce(a.name, d.name), c.guild`, [owned.owner, owned.app]);
    const ready = await this.#ready(bot, owned.app, rows.map(row => row.guild));
    return rows.filter(row => ready.has(row.guild)).map(row => ({ ...row, iconUrl: null, ready: true }));
  }

  async choices(owner: string, bot: string, managed: ReadonlyArray<{ id: string; name: string; icon: string | null }>): Promise<CopyChoice[]> {
    const owned = await this.#owned(owner, bot);
    if (!owned) return [];
    const { rows: others } = await this.#options.db.query("select guild from bot_public_servers where bot = $1", [bot]);
    const choices = managed.filter(server => !others.some(row => row.guild === server.id));
    const ready = await this.#ready(bot, owned.app, choices.map(server => server.id));
    return choices.map(({ id, name, icon }) => ({
      guild: id, name, iconUrl: icon ? `https://cdn.discordapp.com/icons/${id}/${icon}.png?size=256` : null,
      ready: ready.has(id), ...(!ready.has(id) ? { addUrl: this.#addUrl(owned.app, id) } : {}),
    }));
  }

  /**
   * The bot, for someone who works on it (its owner, or a shared bot's collaborator: src/api/sharing.ts), with whose it
   * is (`owner`: its servers' fallbacks are its owner's bots'); null for anyone else. The person acting stays the one
   * whose roles and Manage Server the copy reads.
   */
  async #owned(person: string, bot: string): Promise<OwnedBot | null> {
    const { rows } = await this.#options.db.query<{ preview_generation: number; owner: string }>(
      `select preview_generation, owner from app_bots b where bot = $1 and ${workedBy("b", "$2")}`, [bot, person]);
    if (!rows[0]) return null;
    return { app: (await this.#options.directory.bot(bot))?.app ?? null, generation: rows[0].preview_generation, owner: rows[0].owner };
  }

  async #resolve(owner: string, bot: string, app: Snowflake | null): Promise<{ guild: Snowflake | null; chosen: boolean }> {
    const { rows } = await this.#options.db.query<{ guild: string | null }>("select guild from preview_copies where bot = $1", [bot]);
    if (rows[0]) return { guild: rows[0].guild, chosen: true };
    const { rows: othersHere } = await this.#options.db.query("select guild from bot_public_servers where bot = $1", [bot]);
    const bound = (await this.#options.directory.botGuilds(bot)).filter(guild => !othersHere.some(row => row.guild === guild));
    if (bound.length) return { guild: bound.length === 1 ? bound[0]! : null, chosen: false };
    const others = await this.#options.db.query<{ guild: string }>(`
      select distinct b.guild from discord_bindings b
      join app_bots a on a.bot = b.bot join discord_bots d on d.bot = b.bot
      where a.owner = $1 and a.bot <> $2 and d.app is not distinct from $3::text
        and not exists (select 1 from bot_public_servers s where s.bot = b.bot and s.guild = b.guild)`, [owner, bot, app]);
    return { guild: others.rows.length === 1 ? others.rows[0]!.guild : null, chosen: false };
  }

  async #client(app: Snowflake | null): Promise<Client> {
    if (app === null) return { rest: this.#options.rest };
    if (!this.#options.apps) throw new Error("Own apps are unavailable");
    return this.#options.apps.client(app);
  }

  #sharedUser(): Promise<Snowflake> {
    if (!this.#me) {
      const pending = this.#options.rest.get<{ id: Snowflake }>("/users/@me", COPY_REQUEST).then(user => user.id);
      this.#me = pending;
      void pending.catch(() => { if (this.#me === pending) this.#me = undefined; });
    }
    return this.#me;
  }

  async #copy(guild: Snowflake, client: () => Promise<Client>): Promise<GuildCopy> {
    const { rest, botUserId } = await client();
    try {
      const reads = [
        rest.get<RawGuild>(`/guilds/${guild}`, { ...COPY_REQUEST, query: { with_counts: "true" } }),
        rest.get<RawChannel[]>(`/guilds/${guild}/channels`, COPY_REQUEST),
        rest.get<RawRole[]>(`/guilds/${guild}/roles`, COPY_REQUEST),
        (async () => {
          const me = botUserId ?? await this.#sharedUser();
          const member = await rest.get<{ roles?: Snowflake[] }>(`/guilds/${guild}/members/${me}`, COPY_REQUEST);
          return { me, memberRoles: member.roles ?? [] };
        })(),
      ] as const;
      await Promise.allSettled(reads);
      const [raw, channels, roles, access] = await Promise.all(reads);
      const hidden = await unviewableChannels(guild, channels, async () => ({ ...access, roles }));
      return {
        guild, server: serverInfo(raw), channels: visibleChannels(guild, channels, hidden), roles: sortedRoles(roles),
        botRole: highestAppRole(guild, roles, access.memberRoles), readAt: this.#now(),
      };
    } catch (error) { throw new GuildReadError(error); }
  }

  #cached<T>(cache: Map<string, Cached<T>>, key: string, read: () => Promise<T>): Promise<T> {
    const now = this.#now();
    for (const [id, entry] of cache) if (entry.until <= now) cache.delete(id);
    const held = cache.get(key);
    if (held) return held.pending;
    const entry: Cached<T> = { until: Infinity, pending: read() };
    cache.set(key, entry);
    void entry.pending.then(() => { entry.until = this.#now() + COPY_TTL_MS; }, error => {
      if (error instanceof GuildReadError && absent(error.cause)) entry.until = this.#now() + COPY_TTL_MS;
      else if (cache.get(key) === entry) cache.delete(key);
    });
    return entry.pending;
  }

  async #ready(bot: string, app: Snowflake | null, guilds: string[]): Promise<Set<string>> {
    const [bound, { rows }] = await Promise.all([
      this.#options.directory.botGuilds(bot),
      app === null
        ? this.#options.db.query<{ guild: string }>("select guild from discord_guilds where installed and guild = any($1::text[])", [guilds])
        : this.#options.db.query<{ guild: string }>("select guild from app_guilds where app = $1 and installed and guild = any($2::text[])", [app, guilds]),
    ]);
    const { rows: others } = await this.#options.db.query("select guild from bot_public_servers where bot = $1", [bot]);
    return new Set([...bound, ...rows.map(row => row.guild)].filter(guild => !others.some(row => row.guild === guild)));
  }

  async #present(bot: string, app: Snowflake | null, guild: Snowflake): Promise<boolean> {
    if ((await this.#options.db.query("select 1 from bot_public_servers where bot = $1 and guild = $2", [bot, guild])).rowCount) return false;
    if ((await this.#ready(bot, app, [guild])).has(guild)) return true;
    try {
      const { rest } = await this.#client(app);
      try { await rest.get(`/guilds/${guild}`, COPY_REQUEST); }
      catch (error) { return !absent(error); }
    } catch { /* Let a temporarily unusable app try again when the copy is read. */ }
    return true;
  }

  #addUrl(app: Snowflake | null, guild: Snowflake): string {
    return app === null ? grantUrl(this.#options.sharedAppId, guild, BOT_PERMISSIONS | SHARED_APP_PERMISSIONS) : appInstallUrl(app, guild);
  }

  async #names(app: Snowflake | null, guild: Snowflake | null): Promise<{ guild: string; app: string }> {
    const [server, application] = await Promise.all([
      app === null
        ? this.#options.db.query<{ name: string }>("select name from discord_guilds where guild = $1", [guild])
        : this.#options.db.query<{ name: string }>("select name from app_guilds where app = $1 and guild = $2", [app, guild]),
      app === null ? Promise.resolve({ rows: [] }) : this.#options.db.query<{ name: string }>("select name from discord_apps where application_id = $1", [app]),
    ]);
    return { guild: server.rows[0]?.name ?? "that server", app: application.rows[0]?.name ?? "camelBot" };
  }
}

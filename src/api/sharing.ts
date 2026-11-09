import { createHash, randomBytes } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import { ApiError, notFound } from "./http.ts";

/**
 * Shared bots (migrations/202611082035_shared_bots.sql). Any bot's owner can share it and invite people to work on it
 * with its invite link; those who join are its collaborators. A shared bot has one manager agent
 * (src/api/bot-managers.ts), the only writer of its draft: each person's camel-builder sends it their changes as briefs.
 * A bot nobody shared is as it always was: only its owner, and their camel-builder writes its code.
 *
 * Who may do what (botAccess, read from the tables as they are now on every check):
 * - the owner and collaborators: ask for changes (briefs), preview, release and roll back, change the bot's settings,
 *   add it to servers and channels, read its code, versions, logs and test channel;
 * - the owner only (OWNER_ONLY): unshare it, make or revoke its invite link, remove collaborators, delete the bot, and
 *   change its Discord app, its token or its secrets (and their names are never shown to collaborators);
 * - a collaborator may leave (remove themselves).
 */

export type BotRole = "owner" | "collaborator";
/** A person's access to a bot: whose it is, and whether they own it or collaborate on it (shared bots only). */
export interface BotAccess { bot: string; owner: string; role: BotRole; shared: boolean }

/** What only a shared bot's owner may do. */
export const OWNER_ONLY = ["unshare", "invite", "revoke_invite", "remove_collaborator", "delete", "app", "token", "secrets"] as const;
export type OwnerOnly = typeof OWNER_ONLY[number];

/** An invite link's life: a week by default, 30 days at most. */
export const INVITE_DAYS = { default: 7, max: 30 } as const;
/** The web app's page for an invite link: `<publicUrl>/join/<token>`. */
export const INVITE_PATH = "/join/";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * SQL for "the person may work on this bot": it is theirs, or it is shared and they are one of its collaborators
 * (bot_collaborators rows go with bot_shares'). `bots`: the app_bots row's alias; `person`: an SQL expression.
 */
export const workedBy = (bots: string, person: string) =>
  `(${bots}.owner = ${person} or exists (select 1 from bot_collaborators c where c.bot = ${bots}.bot and c.person = ${person}))`;

/** The person's access to `bot` now, or null when they may not work on it (or it doesn't exist). */
export async function botAccess(db: Db | Sql, person: string, bot: string): Promise<BotAccess | null> {
  const { rows: [row] } = await db.query<{ owner: string; shared: boolean; collaborator: boolean }>(`
    select b.owner, s.bot is not null as shared,
      exists (select 1 from bot_collaborators c where c.bot = b.bot and c.person = $1) as collaborator
    from app_bots b left join bot_shares s using (bot) where b.bot = $2`, [person, bot]);
  if (!row) return null;
  if (row.owner === person) return { bot, owner: row.owner, role: "owner", shared: row.shared };
  return row.collaborator ? { bot, owner: row.owner, role: "collaborator", shared: true } : null;
}

/** Whether `person` works on any shared bot (owns one, or collaborates on one). */
export async function worksOnShared(db: Db | Sql, person: string): Promise<boolean> {
  const { rowCount } = await db.query(`
    select 1 from bot_shares s join app_bots b using (bot) where b.owner = $1
    union all select 1 from bot_collaborators where person = $1 limit 1`, [person]);
  return !!rowCount;
}

/** A refusal of what only the owner may do: 403 owner_only, saying who can. */
export const ownerOnly = (what: string) => new ApiError(403, "owner_only", `Only the bot's owner can ${what}`);

/** What a shared bot's page shows of its sharing, to its owner and its collaborators. */
export interface SharingView {
  bot: string;
  shared: boolean;
  role: BotRole;
  owner: { id: string; name: string | null };
  collaborators: Array<{ id: string; name: string | null; avatarUrl: string | null; joinedAt: string }>;
  /** The live invite link's dates (never its token, which is shown once): the owner's only. */
  invite: { id: string; createdAt: string; expiresAt: string; joined: number } | null;
}

/**
 * What changes around a bot as its sharing changes, outside these tables (Builder: the people's /bot mounts, the
 * manager agent's runs). Each is called after the change committed; a failure is logged, never the request's.
 */
export interface SharingHooks {
  /** The bot was shared: its owner's camel-builder no longer writes its draft. */
  shared?(bot: string, owner: string): Promise<void>;
  /** The bot was unshared: these collaborators left it, its manager agent stops, and its owner's camel-builder writes it again. */
  unshared?(bot: string, owner: string, removed: readonly string[]): Promise<void>;
  /** One person left the bot (removed, or they left). */
  removed?(bot: string, person: string): Promise<void>;
}

export class Sharing {
  private readonly db: Db;
  private readonly publicUrl: string;
  hooks: SharingHooks;

  constructor(options: { db: Db; publicUrl: string; hooks?: SharingHooks }) {
    this.db = options.db;
    this.publicUrl = options.publicUrl;
    this.hooks = options.hooks ?? {};
  }

  /** The person's access to the bot, or 404 for anyone who may not work on it (the bot existing or not). */
  async access(person: string, bot: string, sql: Db | Sql = this.db): Promise<BotAccess> {
    const access = await botAccess(sql, person, bot);
    if (!access) throw notFound("No such bot");
    return access;
  }

  /** The owner's access, or 403 owner_only for a collaborator (404 for anyone else). */
  private async owner(person: string, bot: string, what: string, sql: Db | Sql = this.db): Promise<BotAccess> {
    const access = await this.access(person, bot, sql);
    if (access.role !== "owner") throw ownerOnly(what);
    return access;
  }

  /** GET /api/bots/:id/sharing. */
  async view(person: string, bot: string): Promise<SharingView> {
    const access = await this.access(person, bot);
    const [{ rows: [owner] }, { rows: collaborators }, { rows: [invite] }] = await Promise.all([
      this.db.query("select id, name from users where id = $1", [access.owner]),
      this.db.query(`select c.person, u.name, u.avatar_url, c.joined_at from bot_collaborators c left join users u on u.id = c.person
        where c.bot = $1 order by c.joined_at, c.person`, [bot]),
      access.role === "owner"
        ? this.db.query("select id, created_at, expires_at, joined from bot_invites where bot = $1 and revoked_at is null and expires_at > now() order by created_at desc limit 1", [bot])
        : Promise.resolve({ rows: [] as any[] }),
    ]);
    return {
      bot, shared: access.shared, role: access.role, owner: { id: access.owner, name: owner?.name ?? null },
      collaborators: collaborators.map(row => ({ id: row.person, name: row.name ?? null, avatarUrl: row.avatar_url ?? null, joinedAt: row.joined_at.toISOString() })),
      invite: invite ? { id: invite.id, createdAt: invite.created_at.toISOString(), expiresAt: invite.expires_at.toISOString(), joined: invite.joined } : null,
    };
  }

  /** Share the bot (its owner): from now on its manager agent writes its draft. Sharing it again changes nothing. */
  async share(person: string, bot: string): Promise<SharingView> {
    const made = await transaction(this.db, async sql => {
      await this.owner(person, bot, "share it", sql);
      return !!(await sql.query("insert into bot_shares (bot) values ($1) on conflict do nothing", [bot])).rowCount;
    });
    if (made) {
      console.log(JSON.stringify({ type: "bot_shared", bot, owner: person }));
      await this.hooks.shared?.(bot, person).catch(error => console.error(JSON.stringify({ type: "bot_shared_hook_failed", bot, error: (error as Error).message })));
    }
    return this.view(person, bot);
  }

  /**
   * Unshare the bot (its owner): its collaborators and invite link go, its manager agent stops, and its owner's
   * camel-builder writes its code again. Its draft, saved code and versions stay as they are.
   */
  async unshare(person: string, bot: string): Promise<SharingView> {
    const removed = await transaction(this.db, async sql => {
      await this.owner(person, bot, "unshare it", sql);
      const { rows } = await sql.query<{ person: string }>("select person from bot_collaborators where bot = $1", [bot]);
      const { rowCount } = await sql.query("delete from bot_shares where bot = $1", [bot]);
      return rowCount ? rows.map(row => row.person) : null;
    });
    if (removed) {
      console.log(JSON.stringify({ type: "bot_unshared", bot, owner: person, collaborators: removed.length }));
      await this.hooks.unshared?.(bot, person, removed).catch(error => console.error(JSON.stringify({ type: "bot_unshared_hook_failed", bot, error: (error as Error).message })));
    }
    return this.view(person, bot);
  }

  /**
   * A new invite link for the bot (its owner; the bot shared first if it isn't): 32 random bytes, returned only here
   * and kept as their SHA-256, for `days` (INVITE_DAYS). The link before it stops working.
   */
  async invite(person: string, bot: string, days: number = INVITE_DAYS.default): Promise<{ url: string; expiresAt: string }> {
    if (!Number.isInteger(days) || days < 1 || days > INVITE_DAYS.max) throw new ApiError(400, "invalid_request", `days: 1 to ${INVITE_DAYS.max}`);
    await this.owner(person, bot, "invite people");
    await this.share(person, bot);
    const token = randomBytes(32).toString("base64url");
    const { rows: [row] } = await transaction(this.db, async sql => {
      await this.owner(person, bot, "invite people", sql);
      await sql.query("update bot_invites set revoked_at = now() where bot = $1 and revoked_at is null", [bot]);
      return sql.query<{ expires_at: Date }>(`insert into bot_invites (id, bot, token_hash, created_by, expires_at)
        values ($1, $2, $3, $4, now() + make_interval(days => $5)) returning expires_at`, [`inv_${randomBytes(12).toString("hex")}`, bot, tokenHash(token), person, days]);
    });
    console.log(JSON.stringify({ type: "bot_invite_made", bot, owner: person, days }));
    return { url: new URL(`${INVITE_PATH}${token}`, this.publicUrl).toString(), expiresAt: row!.expires_at.toISOString() };
  }

  /** Revoke the bot's invite link (its owner): nobody new can join with it. People who joined stay. */
  async revokeInvite(person: string, bot: string): Promise<SharingView> {
    await this.owner(person, bot, "revoke its invite link");
    await this.db.query("update bot_invites set revoked_at = now() where bot = $1 and revoked_at is null", [bot]);
    return this.view(person, bot);
  }

  /** A live invite link's row, or 404 (unknown, expired, revoked, or its bot unshared since): the same answer for all. */
  private async live(token: string, sql: Db | Sql = this.db) {
    if (!TOKEN.test(token)) throw notFound("This invite link doesn't work: it expired or was revoked. Ask the bot's owner for a new one.");
    const { rows: [row] } = await sql.query<{ id: string; bot: string; owner: string; expires_at: Date }>(`
      select i.id, i.bot, b.owner, i.expires_at from bot_invites i join app_bots b using (bot) join bot_shares s using (bot)
      where i.token_hash = $1 and i.revoked_at is null and i.expires_at > now()`, [tokenHash(token)]);
    if (!row) throw notFound("This invite link doesn't work: it expired or was revoked. Ask the bot's owner for a new one.");
    return row;
  }

  /** GET /api/bot-invites/:token: what the link is for, before joining. `person`: who is signed in (whether they are in already). */
  async invitation(token: string, person?: string) {
    const row = await this.live(token);
    const { rows: [bot] } = await this.db.query(`select d.name, b.avatar_emoji, u.name as owner_name from app_bots b join discord_bots d using (bot)
      left join users u on u.id = b.owner where b.bot = $1`, [row.bot]);
    const access = person ? await botAccess(this.db, person, row.bot) : null;
    return {
      bot: { id: row.bot, name: bot.name as string, avatarEmoji: (bot.avatar_emoji as string | null) ?? null },
      owner: { name: (bot.owner_name as string | null) ?? null }, expiresAt: row.expires_at.toISOString(), joined: !!access,
    };
  }

  /** Join a shared bot with its invite link, as the person signed in. Joining again, or its owner, changes nothing. */
  async join(person: string, token: string): Promise<SharingView> {
    const { bot, joined } = await transaction(this.db, async sql => {
      const row = await this.live(token, sql);
      if (row.owner === person) return { bot: row.bot, joined: false };
      const { rowCount } = await sql.query("insert into bot_collaborators (bot, person) values ($1, $2) on conflict do nothing", [row.bot, person]);
      if (rowCount) await sql.query("update bot_invites set joined = joined + 1 where id = $1", [row.id]);
      return { bot: row.bot, joined: !!rowCount };
    });
    if (joined) console.log(JSON.stringify({ type: "bot_joined", bot, person }));
    return this.view(person, bot);
  }

  /** Remove a collaborator: the owner removes anyone, a collaborator only themselves (leaving). */
  async remove(person: string, bot: string, who: string): Promise<void> {
    const access = await this.access(person, bot);
    if (access.role !== "owner" && who !== person) throw ownerOnly("remove people from it");
    const { rowCount } = await this.db.query("delete from bot_collaborators where bot = $1 and person = $2", [bot, who]);
    if (!rowCount) throw notFound("They aren't working on this bot");
    console.log(JSON.stringify({ type: "bot_collaborator_removed", bot, person: who, by: person }));
    await this.hooks.removed?.(bot, who).catch(error => console.error(JSON.stringify({ type: "bot_removed_hook_failed", bot, error: (error as Error).message })));
  }
}

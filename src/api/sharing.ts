import type { TierGates } from "../app/tier-gates.ts";
import { LINE_OFF_SQL } from "../discord/made-with-off.ts";
import { createHash, randomBytes } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import { ApiError, notFound } from "./http.ts";
import { BotTransfers, type EditorTransferPreview, type LastTransfer, type Transfer } from "./bot-transfers.ts";
import { pictureUrl } from "../discord/server-profiles.ts";
import { hasTransferSchema } from "../app/transfer-schema.ts";
import { currentVia, recordChange } from "./bot-changes.ts";
import { accountBanned, accountBannedError, assertBotNotBanned } from "../app/bans.ts";

/**
 * Shared bots: an owner invites editors by Discord username. Each link works once, for that signed-in username;
 * the first join shares the bot. Editors are collaborators in the code. A shared bot has one manager agent
 * (src/api/bot-managers.ts) for background briefs. Authorized camel-builders may also edit its draft directly.
 * An unshared bot has the same manager, with only its owner able to send briefs.
 *
 * Who may do what (botAccess, read from the tables as they are now on every check):
 * - the owner and collaborators: edit directly or ask for changes (briefs), preview, release and roll back, change the bot's settings,
 *   add it to servers and channels, read its code, versions, logs and test channel;
 * - the owner only (OWNER_ONLY): unshare it, make or cancel named invites, remove collaborators, delete the bot, and
 *   transfer ownership, manage its Discord app, token, secrets, webhooks, public link and texts, export the bot or change its made-with line;
 * - a collaborator may leave, list the secrets they set and remove those secrets.
 */

export type BotRole = "owner" | "collaborator";
/** A person's access to a bot: whose it is, and whether they own it or collaborate on it (shared bots only). */
export interface BotAccess { bot: string; owner: string; role: BotRole; shared: boolean }

/** What only a bot's owner may do, shared yet or not. */
export const OWNER_ONLY = ["unshare", "invite", "cancel_invite", "remove_collaborator", "delete", "app", "token", "secrets", "transfer"] as const;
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

/** A refusal of what only the owner may do: 403 owner_only, saying who can. */
export const ownerOnly = (what: string) => new ApiError(403, "owner_only", `Only the bot's owner can ${what}`);

/**
 * An unused invite's dates and username, never its token (shown only when made). `ended`: it expired within the last
 * INVITE_DAYS.default days, kept so the owner sees it ran out and can make a new one.
 */
export interface PendingInvite { id: string; username: string; createdAt: string; expiresAt: string; ended: boolean }

/** What a bot's page shows of its sharing and pending invites, even before the first editor joins. */
export interface SharingView {
  madeWithHidden?: boolean;
  transferAvailableAt?: string | null;
  bot: string;
  shared: boolean;
  role: BotRole;
  owner: { id: string; name: string | null; username: string | null; avatarUrl: string | null };
  collaborators: Array<{ id: string; name: string | null; username: string | null; avatarUrl: string | null; joinedAt: string; secrets?: number } & Partial<EditorTransferPreview>>;
  /** Pending invites, oldest first: the owner's only; empty for collaborators. */
  invites: PendingInvite[];
  transfer: Transfer | null;
  lastTransfer: LastTransfer | null;
}

/** The bot as the invite shows it to the named person: its picture is public (`/bot-pictures/…`, as Discord loads it). */
type InvitationBot = { id: string; name: string; avatarEmoji: string | null; avatarColor: string | null; picture: string | null };
export type InvitationView =
  | { status: "ok"; bot: InvitationBot; owner: { name: string | null }; username: string; expiresAt: string }
  | { status: "joined"; bot: InvitationBot }
  | { status: "yours"; bot: InvitationBot; username: string }
  | { status: "not_for_you"; you: string | null }
  | { status: "used" | "ended" };

const ended = () => notFound("This invite has ended. Ask whoever sent it for a new one.");

/**
 * What changes around a bot as its sharing changes, outside these tables (Builder: the people's /bot mounts, the
 * manager agent's runs). Each is called after the change committed; a failure is logged, never the request's.
 */
export interface SharingHooks {
  /** The bot was shared: reconcile its owner's read-only draft mount. */
  shared?(bot: string, owner: string): Promise<void>;
  /** The bot was unshared: these collaborators and their briefs lose access; its owner keeps the manager. */
  unshared?(bot: string, owner: string, removed: readonly string[]): Promise<void>;
  /** One person left the bot (removed, or they left). */
  removed?(bot: string, person: string): Promise<void>;
}

// The collaborator-delete trigger also runs for cascades. Give it the actor and reason for this transaction.
async function editorRemoval(sql: Sql, person: string | null, why: "editor_left" | "editor_removed" | "editor_banned" | "unshared") {
  await sql.query("select set_config('camel.editor_removal', $1, true)", [JSON.stringify({ person, why, via: currentVia() })]);
}

export class Sharing {
  private readonly db: Db;
  private readonly publicUrl: string;
  private readonly tierGates?: TierGates;
  hooks: SharingHooks;
  readonly transfers: BotTransfers;

  constructor(options: ConstructorParameters<typeof BotTransfers>[0] & { publicUrl: string; hooks?: SharingHooks; tierGates?: TierGates }) {
    this.db = options.db;
    this.tierGates = options.tierGates;
    this.transfers = new BotTransfers(options);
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
    // Sharing mutations lock the bot before its invites, so replacing, joining and unsharing cannot race.
    if (sql !== this.db && !(await sql.query("select bot from app_bots where bot = $1 and owner = $2 for update", [bot, person])).rowCount) {
      await this.access(person, bot, sql);
      throw ownerOnly(what);
    }
    const access = await this.access(person, bot, sql);
    if (access.role !== "owner") throw ownerOnly(what);
    return access;
  }

  /** The people working on the bot and the owner's pending named invites, whether shared yet or not. */
  async view(person: string, bot: string): Promise<SharingView> {
    const access = await this.access(person, bot);
    const tracksSetter = await hasTransferSchema(this.db);
    const [{ rows: [owner] }, { rows: collaborators }, { rows: invites }, { transfer, lastTransfer, previews, availableAt }] = await Promise.all([
      this.db.query(`select id, name, username, avatar_url
        ${access.role === "owner" ? `, ${LINE_OFF_SQL("$2", "users.id")} as made_with_hidden` : ""}
        from users where id = $1`, access.role === "owner" ? [access.owner, bot] : [access.owner]),
      this.db.query(`select c.person, u.name, u.username, u.avatar_url, c.joined_at,
        case when b.owner = $2 or c.person = $2 then ${tracksSetter
          ? "(select count(*)::int from bot_secrets s where s.bot = c.bot and s.set_by = c.person)" : "0"} end as secrets
        from bot_collaborators c join app_bots b using (bot) left join users u on u.id = c.person
        where c.bot = $1 order by c.joined_at, c.person`, [bot, person]),
      access.role === "owner"
        ? this.db.query(`select id, for_username, created_at, expires_at, expires_at <= now() as ended from bot_invites
          where bot = $1 and revoked_at is null and used_at is null and for_username is not null
            and expires_at > now() - make_interval(days => $2) order by created_at, id`, [bot, INVITE_DAYS.default])
        : Promise.resolve({ rows: [] as any[] }),
      this.transfers.sharingView(person, bot, access.role === "owner"),
    ]);
    return {
      ...(access.role === "owner" ? { madeWithHidden: owner?.made_with_hidden === true } : {}),
      bot, transfer, lastTransfer, ...(access.role === "owner" && availableAt ? { transferAvailableAt: availableAt } : {}), shared: access.shared, role: access.role, owner: { id: access.owner, name: owner?.name ?? null, username: owner?.username ?? null, avatarUrl: owner?.avatar_url ?? null },
      collaborators: collaborators.map(row => ({ id: row.person, name: row.name ?? null, username: row.username ?? null, avatarUrl: row.avatar_url ?? null,
        joinedAt: row.joined_at.toISOString(), ...(row.secrets !== null && { secrets: row.secrets }), ...previews?.get(row.person) })),
      invites: invites.map(row => ({ id: row.id, username: row.for_username, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(), ended: row.ended })),
    };
  }

  /** Share the bot (its owner): from now on its manager agent writes its draft. Sharing it again changes nothing. */
  async share(person: string, bot: string): Promise<SharingView> {
    const made = await transaction(this.db, async sql => {
      await this.owner(person, bot, "share it", sql);
      await assertBotNotBanned(sql, bot);
      return !!(await sql.query("insert into bot_shares (bot) values ($1) on conflict do nothing", [bot])).rowCount;
    });
    if (made) {
      console.log(JSON.stringify({ type: "bot_shared", bot, owner: person }));
      await recordChange(this.db, bot, person, "shared");
      await this.hooks.shared?.(bot, person).catch(error => console.error(JSON.stringify({ type: "bot_shared_hook_failed", bot, error: (error as Error).message })));
    }
    return this.view(person, bot);
  }

  /**
   * Unshare the bot (its owner): its collaborators leave and pending invites are revoked; its manager stays.
   * Its draft, saved code and versions stay as they are.
   * `no_editors`: the startup reconcile, only if it is still shared without editors when the bot lock is taken.
   */
  async unshare(person: string, bot: string, why?: "no_editors"): Promise<SharingView> {
    const { removed, revoked } = await transaction(this.db, async sql => {
      const access = await this.owner(person, bot, "unshare it", sql);
      const { rows } = await sql.query<{ person: string }>("select person from bot_collaborators where bot = $1", [bot]);
      // Recheck under the same bot lock as join: an editor may have joined since the reconcile's scan.
      if (why === "no_editors" && (!access.shared || rows.length)) return { removed: null, revoked: [] };
      const { rows: revoked } = await sql.query<{ id: string }>("update bot_invites set revoked_at = now() where bot = $1 and revoked_at is null and used_at is null returning id", [bot]);
      await editorRemoval(sql, person, "unshared");
      const { rowCount } = await sql.query("delete from bot_shares where bot = $1", [bot]);
      return { removed: rowCount ? rows.map(row => row.person) : null, revoked };
    });
    if (removed) {
      console.log(JSON.stringify({ type: "bot_unshared", bot, owner: person, collaborators: removed.length, ...(why ? { why } : {}) }));
      await recordChange(this.db, bot, person, "unshared", { editors: removed.length, ...(why ? { why } : {}) });
      await this.hooks.unshared?.(bot, person, removed).catch(error => console.error(JSON.stringify({ type: "bot_unshared_hook_failed", bot, error: (error as Error).message })));
    } else {
      for (const invite of revoked) await recordChange(this.db, bot, person, "invite_cancelled", { invite: invite.id });
    }
    return this.view(person, bot);
  }

  /** Retire shares made before sharing began at the first editor's join. Called once after Builder wires its hooks. */
  async reconcile(): Promise<void> {
    const { rows } = await this.db.query<{ bot: string; owner: string }>(`select s.bot, b.owner from bot_shares s join app_bots b using (bot)
      where not exists (select 1 from bot_collaborators c where c.bot = s.bot)`);
    for (const { bot, owner } of rows) {
      // Several nodes may scan the same bot: unshare deletes in a transaction and fires hooks/logs only if it deleted
      // the share. Its locked recheck also preserves a join that committed after this scan.
      await this.unshare(owner, bot, "no_editors").catch(error => console.error(JSON.stringify({ type: "bot_unshare_reconcile_failed", bot, error: (error as Error).message })));
    }
  }

  /**
   * Invite one Discord username (its owner), without sharing the bot yet. Only that username's earlier pending
   * invite is revoked. The link is 32 random bytes, returned only here, kept as SHA-256, for `days` (INVITE_DAYS).
   */
  async invite(person: string, bot: string, input: { username: string; days?: number }): Promise<{ url: string; expiresAt: string; invite: PendingInvite }> {
    const days = input.days ?? INVITE_DAYS.default;
    const token = randomBytes(32).toString("base64url");
    const invite = await transaction(this.db, async sql => {
      await this.owner(person, bot, "add editors", sql);
      await assertBotNotBanned(sql, bot);
      const username = input.username.trim().replace(/^@/, "").toLowerCase();
      if (!/^(?!.*\.\.)[a-z0-9_.]{2,32}$/.test(username)) throw new ApiError(400, "invalid_username", "That doesn't look like a Discord username. It's the @name on their profile, with no spaces.");
      if (!Number.isInteger(days) || days < 1 || days > INVITE_DAYS.max) throw new ApiError(400, "invalid_request", `days: 1 to ${INVITE_DAYS.max}`);
      if ((await this.username(person, sql))?.toLowerCase() === username) throw new ApiError(400, "invalid_username", "That's your username. Type theirs.");
      const { rowCount } = await sql.query(`select 1 from bot_collaborators c join users u on u.id = c.person
        where c.bot = $1 and lower(u.username) = $2`, [bot, username]);
      if (rowCount) throw new ApiError(409, "already_editor", `@${username} is already an editor.`);
      if (this.tierGates?.covered(person)) {
        const { rows: [seats] } = await sql.query(`select
          (select count(*) from bot_collaborators where bot = $1)::int +
          count(distinct for_username) filter (where for_username <> $2)::int as used,
          count(*) filter (where for_username = $2) > 0 as replacing
          from bot_invites where bot = $1 and revoked_at is null and used_at is null and expires_at > now()`, [bot, username]);
        if (!seats.replacing) await this.tierGates.assertCanInviteCollaborator(person, bot, seats.used, sql);
      }
      await sql.query(`update bot_invites set revoked_at = now()
        where bot = $1 and for_username = $2 and revoked_at is null and used_at is null`, [bot, username]);
      const { rows: [row] } = await sql.query<{ id: string; created_at: Date; expires_at: Date }>(`
        insert into bot_invites (id, bot, token_hash, created_by, for_username, expires_at)
        values ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) returning id, created_at, expires_at`,
      [`inv_${randomBytes(12).toString("hex")}`, bot, tokenHash(token), person, username, days]);
      return { id: row!.id, username, createdAt: row!.created_at.toISOString(), expiresAt: row!.expires_at.toISOString(), ended: false };
    });
    console.log(JSON.stringify({ type: "bot_invite_made", bot, owner: person, days }));
    await recordChange(this.db, bot, person, "invite_made", { invite: invite.id, username: invite.username, days });
    return { url: new URL(`${INVITE_PATH}${token}`, this.publicUrl).toString(), expiresAt: invite.expiresAt, invite };
  }

  /** Cancel one unused invite (its owner), live or ended: it leaves the list. Other invites and people who joined stay. */
  async cancelInvite(person: string, bot: string, inviteId: string): Promise<SharingView> {
    await transaction(this.db, async sql => {
      await this.owner(person, bot, "cancel invites", sql);
      const { rowCount } = await sql.query(`update bot_invites set revoked_at = now()
        where bot = $1 and id = $2 and revoked_at is null and used_at is null`, [bot, inviteId]);
      if (!rowCount) throw notFound("No such invite");
    });
    await recordChange(this.db, bot, person, "invite_cancelled", { invite: inviteId });
    return this.view(person, bot);
  }

  /** The person's Discord username, refreshed at sign-in and before an HTTP join; null when none is saved yet. */
  private async username(person: string, sql: Db | Sql = this.db): Promise<string | null> {
    const { rows: [row] } = await sql.query<{ username: string | null }>("select username from users where id = $1", [person]);
    return row?.username ?? null;
  }

  /** Look up an invite without requiring a shared bot. Keep ended and used rows so callers can explain their state. */
  private async live(token: string, sql: Db | Sql = this.db, lock = false) {
    if (!TOKEN.test(token)) return null;
    const { rows: [row] } = await sql.query<{
      id: string; bot: string; owner: string; for_username: string | null; expires_at: Date;
      revoked_at: Date | null; used_at: Date | null; expired: boolean;
    }>(`select i.id, i.bot, b.owner, i.for_username, i.expires_at, i.revoked_at, i.used_at, i.expires_at <= now() as expired
      from bot_invites i join app_bots b using (bot) where i.token_hash = $1 ${lock ? "for update of i" : ""}`, [tokenHash(token)]);
    return row ?? null;
  }

  /** Preview a link for the signed-in person. Anyone but the named person learns nothing: no bot, no username, no state. */
  async invitation(token: string, person: string): Promise<InvitationView> {
    const row = await this.live(token);
    if (!row?.for_username) return { status: "ended" };
    const access = await botAccess(this.db, person, row.bot);
    if (!access) {
      // Anyone but the named person hears only that it isn't theirs: not who it's for, nor whether it was used or ended
      // (which would read as "ask for a new one").
      const you = await this.username(person);
      if (you?.toLowerCase() !== row.for_username) return { status: "not_for_you", you };
    }
    if (access?.role !== "collaborator") {
      if (row.used_at) return { status: "used" };
      if (row.revoked_at || row.expired) return { status: "ended" };
    }
    const { rows: [details] } = await this.db.query(`select d.name, b.avatar_emoji, b.avatar_color, b.picture_hash, u.name as owner_name
      from app_bots b join discord_bots d using (bot) left join users u on u.id = b.owner where b.bot = $1`, [row.bot]);
    const bot = {
      id: row.bot, name: details.name as string, avatarEmoji: (details.avatar_emoji as string | null) ?? null,
      avatarColor: (details.avatar_color as string | null) ?? null, picture: pictureUrl(row.bot, (details.picture_hash as string | null) ?? null),
    };
    if (access?.role === "owner") return { status: "yours", bot, username: row.for_username };
    if (access) return { status: "joined", bot };
    return { status: "ok", bot, owner: { name: (details.owner_name as string | null) ?? null }, username: row.for_username, expiresAt: row.expires_at.toISOString() };
  }

  /** Join once, as the named username. The first join shares the bot; its owner and current editors change nothing. */
  async join(person: string, token: string): Promise<SharingView> {
    const { bot, owner, invite, joined, made } = await transaction(this.db, async sql => {
      // Neither a banned person nor a banned bot (src/app/bans.ts).
      if (await accountBanned(sql, person)) throw accountBannedError();
      const found = await this.live(token, sql);
      if (!found) throw ended();
      // Use the same lock order as the owner's mutations, then lock and re-read the invite before consuming it.
      await sql.query("select bot from app_bots where bot = $1 for update", [found.bot]);
      const row = await this.live(token, sql, true);
      if (!row?.for_username) throw ended();
      await assertBotNotBanned(sql, row.bot);
      const result = { bot: row.bot, owner: row.owner, invite: row.id, joined: false, made: false };
      if (await botAccess(sql, person, row.bot)) return result;
      const you = await this.username(person, sql);
      if (you?.toLowerCase() !== row.for_username) throw new ApiError(403, "not_for_you", you
        ? `This invite is for a different Discord account. You're signed in as @${you}.`
        : "We couldn't check your Discord account. Sign out and back in, then open this link again.");
      if (row.used_at) throw new ApiError(410, "invite_used", "This invite was already used. Each one works once.");
      if (row.revoked_at || row.expired) throw ended();
      const { rowCount } = await sql.query("insert into bot_shares (bot) values ($1) on conflict do nothing", [row.bot]);
      await sql.query("insert into bot_collaborators (bot, person) values ($1, $2)", [row.bot, person]);
      await sql.query("update bot_invites set used_by = $2, used_at = now(), joined = 1 where id = $1", [row.id, person]);
      return { ...result, joined: true, made: !!rowCount };
    });
    if (made) {
      console.log(JSON.stringify({ type: "bot_shared", bot, owner }));
      // Turned on by this person's join, the first, of the owner's invite.
      await recordChange(this.db, bot, person, "shared", { firstJoin: true });
      await this.hooks.shared?.(bot, owner).catch(error => console.error(JSON.stringify({ type: "bot_shared_hook_failed", bot, error: (error as Error).message })));
    }
    if (joined) {
      console.log(JSON.stringify({ type: "bot_joined", bot, person, invite }));
      await recordChange(this.db, bot, person, "editor_joined", { invite });
    }
    return this.view(person, bot);
  }

  /** Remove a collaborator: the owner removes anyone, a collaborator only themselves (leaving). */
  async remove(person: string, bot: string, who: string): Promise<void> {
    // The last editor leaving unshares the bot, as the first one joining shared it: only its owner may send new briefs
    // to the same manager. Pending invites stay; the next join shares it again.
    const { owner, unshared } = await transaction(this.db, async sql => {
      const locked = await sql.query(`select bot from app_bots b where bot = $1 and (owner = $2 or ($2 = $3 and ${workedBy("b", "$2")})) for update`, [bot, person, who]);
      const access = await this.access(person, bot, sql);
      if (access.role !== "owner" && who !== person) throw ownerOnly("remove people from it");
      if (!locked.rowCount) throw notFound("No such bot");
      await editorRemoval(sql, person, who === person ? "editor_left" : "editor_removed");
      const { rowCount } = await sql.query("delete from bot_collaborators where bot = $1 and person = $2", [bot, who]);
      if (!rowCount) throw notFound("They aren't working on this bot");
      const { rowCount: left } = await sql.query("select 1 from bot_collaborators where bot = $1 limit 1", [bot]);
      const unshared = !left && !!(await sql.query("delete from bot_shares where bot = $1", [bot])).rowCount;
      return { owner: access.owner, unshared };
    });
    await this.afterRemove(bot, owner, who, person, who === person ? "editor_left" : "editor_removed", who === person ? null : { editor: who }, unshared);
  }

  /**
   * Take a person off a bot as the camelBots team (src/app/bans.ts, when their account is banned), as remove does: the
   * last editor leaving unshares it. Nothing changes when they aren't on it.
   */
  async removeByTeam(bot: string, person: string): Promise<void> {
    const done = await transaction(this.db, async sql => {
      const { rows: [row] } = await sql.query<{ owner: string }>("select owner from app_bots where bot = $1 for update", [bot]);
      if (!row) return null;
      await editorRemoval(sql, null, "editor_banned");
      const { rowCount } = await sql.query("delete from bot_collaborators where bot = $1 and person = $2", [bot, person]);
      if (!rowCount) return null;
      const { rowCount: left } = await sql.query("select 1 from bot_collaborators where bot = $1 limit 1", [bot]);
      const unshared = !left && !!(await sql.query("delete from bot_shares where bot = $1", [bot])).rowCount;
      return { owner: row.owner, unshared };
    });
    if (done) await this.afterRemove(bot, done.owner, person, null, "editor_removed", { editor: person, byTeam: true }, done.unshared);
  }

  /** After a person left a bot (committed): its change rows (`by`: who removed them, null for the team) and the hooks. */
  private async afterRemove(bot: string, owner: string, who: string, by: string | null, kind: "editor_left" | "editor_removed", detail: Record<string, unknown> | null, unshared: boolean) {
    console.log(JSON.stringify({ type: "bot_collaborator_removed", bot, person: who, by: by ?? "team" }));
    await recordChange(this.db, bot, by, kind, detail);
    await this.hooks.removed?.(bot, who).catch(error => console.error(JSON.stringify({ type: "bot_removed_hook_failed", bot, error: (error as Error).message })));
    if (unshared) {
      console.log(JSON.stringify({ type: "bot_unshared", bot, owner, collaborators: 0, why: "last_editor_left" }));
      await recordChange(this.db, bot, by, "unshared", { lastEditorLeft: true });
      await this.hooks.unshared?.(bot, owner, []).catch(error => console.error(JSON.stringify({ type: "bot_unshared_hook_failed", bot, error: (error as Error).message })));
    }
  }
}

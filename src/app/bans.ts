/**
 * Bans by the camelBots team (docs/operations/bans.md, migrations/202611171744_bans.sql). Only the team bans, through
 * the operator API (POST /ops/ban, /ops/unban), scripts/ops.ts and the ops MCP's `ban` tool.
 *
 * A banned bot is paused (app_bots.paused), so every check that keeps a paused bot from running keeps it off: events,
 * schedules, voice, feeds, webhooks, DMs and agents. No new check is added on those paths. What would turn it back on
 * refuses it instead (assertBotNotBanned): resuming it, releasing, publishing and rolling back, sharing it and its
 * editor links, its public link, and adding it to servers. Banning it turns its public link off and blocks it, and
 * takes it out of every server it is in (its commands leave the shared app's servers).
 *
 * A banned account (users.banned_at) loses its sessions and its MCP (ChatGPT) grants and tokens, and every bot it owns
 * is banned. It can't sign in with Discord, build with camel-builder (web, DMs, MCP) or make an account again (by DM
 * or /camel create); it is taken off other people's bots as an editor; its earned credits stop (rewards_blocked_at),
 * its creator membership ends and its referral code is turned off. Paid credits are not touched. A Discord id with no
 * account yet can be banned too: the bans table says so, and the account is never made.
 *
 * Unbanning clears banned_at and keeps the history. A bot stays paused and out of its servers: its owner resumes it.
 * Unbanning an account unbans the bots banned with it (not those banned on their own) and turns its referral code and
 * earned credits back on when the ban turned them off. Its creator membership and editor places don't come back.
 */
import { hasTransferSchema } from "./transfer-schema.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import { ApiError } from "../api/http.ts";
import { isSnowflake } from "../discord/api.ts";
import { recordChange } from "../api/bot-changes.ts";

/** Why something that would turn a banned bot back on is refused. */
export const BOT_BANNED_REFUSAL = "This bot is banned by the camelBots team, so it stays off.";
/** What a banned account sees, wherever it is refused. */
export const ACCOUNT_BANNED = "This account can't use camelBots.";

export const botBannedError = () => new ApiError(403, "bot_banned", BOT_BANNED_REFUSAL);
export const accountBannedError = () => new ApiError(403, "account_banned", ACCOUNT_BANNED);

type Query = Pick<Db, "query"> | Pick<Sql, "query">;

/** Whether the bot is banned now. A bot that doesn't exist isn't. */
export async function botBanned(db: Query, bot: string): Promise<boolean> {
  const { rows } = await db.query("select banned_at from app_bots where bot = $1", [bot]);
  return !!rows[0]?.banned_at;
}

/** Throws bot_banned (403) when the bot is banned. */
export async function assertBotNotBanned(db: Query, bot: string): Promise<void> {
  if (await botBanned(db, bot)) throw botBannedError();
}

/**
 * Whether the account (a user id: a Discord id, or a password account's) is banned now: its users row says so, or, for
 * an account not made yet, its latest ban in `bans` is a ban.
 */
export async function accountBanned(db: Query, user: string): Promise<boolean> {
  const { rows: [row] } = await db.query(`
    select coalesce((select banned_at is not null from users where id = $1),
      (select action = 'ban' from bans where kind = 'user' and target = $1 order by id desc limit 1), false) as banned`, [user]);
  return row?.banned === true;
}

/** Throws account_banned (403) when the account is banned. */
export async function assertAccountNotBanned(db: Query, user: string): Promise<void> {
  if (await accountBanned(db, user)) throw accountBannedError();
}

export interface BanBy {
  /** Who: an operator's Discord id (the ops MCP), or "operator" (the operator API's token). */
  by: string;
  /** How: "ops-api" or "ops-mcp". */
  via: string;
  reason?: string;
}

export interface BansDeps {
  db: Db;
  /** Turn its public link off and block it (src/api/public-links.ts turnOff, as "team", removing it from others' servers). */
  publicLinkOff?: (bot: string, reason: string) => Promise<unknown>;
  /** Take the bot out of one server, its commands too (src/api/bots.ts unbindServer). */
  unbindServer?: (bot: string, guild: string) => Promise<void>;
  /** Leave the bot's voice call in a server, if it is in one. */
  leaveVoice?: (bot: string, guild: string) => Promise<unknown>;
  /** Take a person off a shared bot they edit (src/api/sharing.ts), as the team. */
  removeEditor?: (bot: string, person: string) => Promise<void>;
  /** End a creator membership (src/app/creators.ts remove). */
  removeCreator?: (user: string, reason: string, author: string) => Promise<unknown>;
  /** Stop the account's camel-builder turn, if one is running. */
  stopBuilder?: (user: string) => Promise<unknown>;
  node?: string;
}

/** A step after the ban's own transaction that failed: the ban holds; the step can be retried by banning again. */
export interface BanProblem { step: string; target: string; error: string }

export interface BotBanResult {
  bot: string; owner: string; banned_at: string | null; already: boolean;
  servers: string[]; publicLink: "off" | "failed" | "skipped"; problems: BanProblem[];
}
export interface AccountBanResult {
  user: string; exists: boolean; banned_at: string | null; already: boolean;
  sessions: number; grants: number; bots: BotBanResult[]; editorOf: string[]; creator: "removed" | "none" | "failed";
  problems: BanProblem[];
}

const reasonOf = (by: BanBy) => (by.reason ?? "").trim().slice(0, 1000);
const iso = (value: Date | string | null | undefined) => value ? new Date(value).toISOString() : null;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

export class Bans {
  readonly deps: BansDeps;
  constructor(deps: BansDeps) { this.deps = deps; }

  /**
   * Ban a bot: paused and banned in one statement, then its public link off and blocked and the bot out of every
   * server. `account`: banned with its owner's account (unbanning that account unbans it). Banning a banned bot again
   * redoes the steps after it (a retry), and a direct ban of one banned with its account keeps it banned after an
   * account unban.
   */
  async banBot(bot: string, by: BanBy, account?: string): Promise<BotBanResult> {
    const { db } = this.deps;
    const reason = reasonOf(by);
    const row = await transaction(db, async sql => {
      const { rows: [before] } = await sql.query("select owner, banned_at from app_bots where bot = $1 for update", [bot]);
      if (!before) throw new ApiError(404, "not_found", `No bot ${bot}`);
      const { rows: [last] } = await sql.query("select account from bans where kind = 'bot' and target = $1 and action = 'ban' order by id desc limit 1", [bot]);
      const already = !!before.banned_at;
      // A new row when it is new, or when a direct ban replaces one that came with the account.
      const record = !already || (account === undefined && last?.account != null);
      const { rows: [after] } = await sql.query(`
        update app_bots set paused = true, banned_at = coalesce(banned_at, now()),
          ban_reason = case when $2 then $3 else ban_reason end, banned_by = case when $2 then $4 else banned_by end, updated_at = now()
        where bot = $1 returning banned_at`, [bot, record, reason, by.by]);
      if (await hasTransferSchema(db, sql)) await sql.query("update bot_transfers set ended_at = now(), outcome = 'cancelled' where bot = $1 and ended_at is null", [bot]);
      if (record) await sql.query("insert into bans (kind, target, action, reason, by, via, account) values ('bot', $1, 'ban', $2, $3, $4, $5)",
        [bot, reason, by.by, by.via, account ?? null]);
      return { owner: before.owner as string, banned_at: after.banned_at as Date, already, record };
    });
    if (row.record) await recordChange(db, bot, null, "banned", { byTeam: true, by: by.by, ...(reason ? { reason } : {}) });
    const problems: BanProblem[] = [];
    let publicLink: BotBanResult["publicLink"] = "skipped";
    if (this.deps.publicLinkOff) {
      try { await this.deps.publicLinkOff(bot, reason || "banned"); publicLink = "off"; }
      catch (error) { publicLink = "failed"; problems.push({ step: "public_link", target: bot, error: message(error) }); }
    }
    const { rows: bindings } = await db.query("select guild from discord_bindings where bot = $1 order by guild", [bot]);
    const servers: string[] = [];
    for (const { guild } of bindings) {
      try {
        await this.deps.leaveVoice?.(bot, guild);
      } catch (error) { problems.push({ step: "voice", target: guild, error: message(error) }); }
      if (!this.deps.unbindServer) continue;
      try {
        await this.deps.unbindServer(bot, guild);
        servers.push(guild);
        await recordChange(db, bot, null, "channel_removed", { guild, all: true, banned: true });
      } catch (error) { problems.push({ step: "unbind", target: guild, error: message(error) }); }
    }
    // A retry adds the servers it left to those the first try did; its problems replace the last try's.
    if (servers.length || problems.length) await db.query(`update bans set detail = coalesce(detail, '{}'::jsonb) - 'problems'
        || jsonb_build_object('servers', coalesce(detail -> 'servers', '[]'::jsonb) || $2::jsonb) || $3::jsonb
      where id = (select id from bans where kind = 'bot' and target = $1 order by id desc limit 1)`,
      [bot, JSON.stringify(servers), JSON.stringify(problems.length ? { problems: problems.map(p => p.step) } : {})]);
    console.log(JSON.stringify({ type: "bot_banned", bot, by: by.by, via: by.via, account: account ?? null, already: row.already, servers: servers.length, problems: problems.length }));
    return { bot, owner: row.owner, banned_at: iso(row.banned_at), already: row.already, servers, publicLink, problems };
  }

  /** Lift a bot's ban. It stays paused, out of its servers and with its public link off and blocked: its owner resumes it. */
  async unbanBot(bot: string, by: BanBy, account?: string): Promise<{ bot: string; unbanned: boolean }> {
    const { db } = this.deps;
    const reason = reasonOf(by);
    const unbanned = await transaction(db, async sql => {
      const { rows: [before] } = await sql.query("select banned_at from app_bots where bot = $1 for update", [bot]);
      if (!before) throw new ApiError(404, "not_found", `No bot ${bot}`);
      if (!before.banned_at) return false;
      await sql.query("update app_bots set banned_at = null, ban_reason = null, banned_by = null, updated_at = now() where bot = $1", [bot]);
      await sql.query("insert into bans (kind, target, action, reason, by, via, account) values ('bot', $1, 'unban', $2, $3, $4, $5)", [bot, reason, by.by, by.via, account ?? null]);
      return true;
    });
    if (unbanned) await recordChange(db, bot, null, "unbanned", { byTeam: true, by: by.by, ...(reason ? { reason } : {}) });
    console.log(JSON.stringify({ type: "bot_unbanned", bot, by: by.by, via: by.via, unbanned }));
    return { bot, unbanned };
  }

  /**
   * Ban an account (`user`: its id; a Discord id with no account yet is banned before it is made). Its sessions and
   * MCP grants go in the same transaction as the ban; then its bots are banned, it is taken off others' bots and its
   * creator membership ends. Banning a banned account again redoes every step (a retry).
   */
  async banUser(user: string, by: BanBy): Promise<AccountBanResult> {
    const { db } = this.deps;
    const reason = reasonOf(by);
    const done = await transaction(db, async sql => {
      const { rows: [before] } = await sql.query("select banned_at from users where id = $1 for update", [user]);
      if (!before && !isSnowflake(user)) throw new ApiError(404, "not_found", `No account ${user}: only a Discord id can be banned before its account is made`);
      const { rows: [last] } = await sql.query("select action from bans where kind = 'user' and target = $1 order by id desc limit 1", [user]);
      const already = before ? !!before.banned_at : last?.action === "ban";
      let bannedAt: Date | null = before?.banned_at ?? null;
      if (before) {
        // rewards_blocked_at takes the ban's time only when it was not blocked already: unbanning undoes only that.
        const { rows: [after] } = await sql.query(`
          update users set banned_at = coalesce(banned_at, now()), ban_reason = case when banned_at is null then $2 else ban_reason end,
            banned_by = case when banned_at is null then $3 else banned_by end, rewards_blocked_at = coalesce(rewards_blocked_at, now()), updated_at = now()
          where id = $1 returning banned_at`, [user, reason, by.by]);
        bannedAt = after.banned_at;
        await sql.query("update referral_codes set disabled_at = $2 where user_id = $1 and disabled_at is null", [user, bannedAt]);
        if (await hasTransferSchema(db, sql)) await sql.query("update bot_transfers set ended_at = now(), outcome = 'cancelled' where $1 in (from_owner, to_person) and ended_at is null", [user]);
        await sql.query("update bot_invites set revoked_at = now() where created_by = $1 and revoked_at is null and used_at is null", [user]);
      }
      const sessions = (await sql.query("delete from sessions where user_id = $1", [user])).rowCount ?? 0;
      // Discord Activity sessions too (src/api/activity.ts): new ones are refused at sign-in, as on the web.
      await sql.query("delete from activity_sessions where user_id = $1", [user]);
      // Their tokens go with their grants (mcp_tokens.grant_id cascades).
      const grants = (await sql.query("delete from mcp_grants where owner = $1", [user])).rowCount ?? 0;
      if (!already) await sql.query("insert into bans (kind, target, action, reason, by, via) values ('user', $1, 'ban', $2, $3, $4)", [user, reason, by.by, by.via]);
      return { exists: !!before, already, bannedAt, sessions, grants };
    });
    const problems: BanProblem[] = [];
    const step = async (name: string, target: string, work: () => Promise<unknown>) => {
      try { await work(); return true; }
      catch (error) { problems.push({ step: name, target, error: message(error) }); return false; }
    };
    await step("builder", user, async () => { await this.deps.stopBuilder?.(user); });
    const bots: BotBanResult[] = [];
    const { rows: owned } = await db.query("select bot from app_bots where owner = $1 order by created_at", [user]);
    const transferred = await hasTransferSchema(db) ? (await db.query<{ bot: string }>(`
      select distinct t.bot from bot_transfers t join app_bots b using (bot)
      where t.from_owner = $1 and t.outcome = 'accepted' and t.ended_at >= now() - interval '30 days'
        and b.owner <> $1 order by t.bot`, [user])).rows : [];
    for (const { bot } of [...owned, ...transferred]) {
      await step("bot", bot, async () => {
        const result = await this.banBot(bot, by, user);
        bots.push(result);
        problems.push(...result.problems);
      });
    }
    const editorOf: string[] = [];
    const { rows: editing } = await db.query("select bot from bot_collaborators where person = $1 order by bot", [user]);
    for (const { bot } of editing) {
      const removed = await step("editor", bot, async () => {
        if (this.deps.removeEditor) await this.deps.removeEditor(bot, user);
        else await db.query("delete from bot_collaborators where bot = $1 and person = $2", [bot, user]);
      });
      if (removed) editorOf.push(bot);
    }
    let creator: AccountBanResult["creator"] = "none";
    const { rows: [membership] } = await db.query("select status from creators where user_id = $1", [user]);
    if (membership && membership.status !== "removed" && membership.status !== "declined") {
      creator = await step("creator", user, async () => {
        if (this.deps.removeCreator) await this.deps.removeCreator(user, reason || "banned", by.by);
        else throw new Error("creators unavailable");
      }) ? "removed" : "failed";
    }
    if (bots.length || editorOf.length || creator !== "none" || problems.length) {
      await db.query("update bans set detail = coalesce(detail, '{}'::jsonb) || $2::jsonb where id = (select id from bans where kind = 'user' and target = $1 order by id desc limit 1)",
        [user, JSON.stringify({ bots: bots.map(b => b.bot), transferred: transferred.map(b => b.bot), editorOf, creator, ...(problems.length ? { problems: problems.map(p => `${p.step}:${p.target}`) } : {}) })]);
    }
    console.log(JSON.stringify({ type: "account_banned", user, by: by.by, via: by.via, already: done.already, exists: done.exists, bots: bots.length, editorOf: editorOf.length, problems: problems.length }));
    return { user, exists: done.exists, banned_at: iso(done.bannedAt), already: done.already, sessions: done.sessions, grants: done.grants, bots, editorOf, creator, problems };
  }

  /**
   * Lift an account's ban: it may sign in and build again. The bots banned with it are unbanned (they stay paused);
   * its referral code and earned credits come back when the ban turned them off.
   */
  async unbanUser(user: string, by: BanBy): Promise<{ user: string; unbanned: boolean; bots: string[] }> {
    const { db } = this.deps;
    const reason = reasonOf(by);
    const unbanned = await transaction(db, async sql => {
      const { rows: [before] } = await sql.query("select banned_at from users where id = $1 for update", [user]);
      const { rows: [last] } = await sql.query("select action from bans where kind = 'user' and target = $1 order by id desc limit 1", [user]);
      if (!before && last?.action !== "ban") throw new ApiError(404, "not_found", `No banned account ${user}`);
      if (before && !before.banned_at && last?.action !== "ban") return false;
      if (before?.banned_at) {
        await sql.query("update referral_codes set disabled_at = null where user_id = $1 and disabled_at = $2", [user, before.banned_at]);
        await sql.query(`update users set rewards_blocked_at = case when rewards_blocked_at = banned_at then null else rewards_blocked_at end,
          banned_at = null, ban_reason = null, banned_by = null, updated_at = now() where id = $1`, [user]);
      }
      await sql.query("insert into bans (kind, target, action, reason, by, via) values ('user', $1, 'unban', $2, $3, $4)", [user, reason, by.by, by.via]);
      return true;
    });
    const bots: string[] = [];
    if (unbanned) {
      // Only the bots whose latest ban came with this account.
      const { rows } = await db.query(`select b.bot from app_bots b where b.banned_at is not null
        and not exists (select 1 from users u where u.id = b.owner and u.banned_at is not null)
        and (select account from bans x where x.kind = 'bot' and x.target = b.bot and x.action = 'ban' order by x.id desc limit 1) = $1`, [user]);
      for (const { bot } of rows) if ((await this.unbanBot(bot, by, user)).unbanned) bots.push(bot);
    }
    console.log(JSON.stringify({ type: "account_unbanned", user, by: by.by, via: by.via, unbanned, bots: bots.length }));
    return { user, unbanned, bots };
  }

  /** Who and what is banned now (accounts not made yet too), and the latest bans and unbans. */
  async list(limit = 50) {
    const { db } = this.deps;
    const [{ rows: users }, { rows: pending }, { rows: bots }, { rows: history }] = await Promise.all([
      db.query("select id, name, banned_at, ban_reason, banned_by from users where banned_at is not null order by banned_at desc"),
      db.query(`select distinct on (target) target as id, action, reason as ban_reason, by as banned_by, at as banned_at from bans
        where kind = 'user' and not exists (select 1 from users u where u.id = bans.target) order by bans.target, bans.id desc`),
      db.query(`select b.bot, d.name, b.owner, b.paused, b.banned_at, b.ban_reason, b.banned_by from app_bots b left join discord_bots d using (bot)
        where b.banned_at is not null order by b.banned_at desc`),
      db.query("select id, kind, target, action, reason, by, via, account, detail, at from bans order by id desc limit $1", [Math.min(Math.max(limit, 1), 500)]),
    ]);
    return {
      users: [...users.map(u => ({ ...u, exists: true })), ...pending.filter(p => p.action === "ban").map(({ action: _, ...p }) => ({ ...p, name: null, exists: false }))],
      bots, history,
    };
  }
}

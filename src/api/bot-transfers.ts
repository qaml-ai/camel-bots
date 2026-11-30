import { LIVE_BOT_SQL, lockLiveBots, type TierGates } from "../app/tier-gates.ts";
import { tierLimits, type PlanTier } from "../shared/tiers.ts";
import { creditsOfCostUsd } from "../shared/paywall.ts";
import { botBucket, decideBucket } from "../app/credits.ts";
import { LOCAL_CREDIT_TENANT } from "../app/local-end-user-credits.ts";
import { VerdictCache } from "../discord/verdict-cache.ts";
import { hasTransferSchema, lockOwnerNotice } from "../app/transfer-schema.ts";
import { randomUUID } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import { lockAppOwner, MAX_APPS_PER_OWNER, type DiscordApps } from "../discord/apps.ts";
import { FEED_LIMITS } from "../app/feed-parser.ts";
import { lockFeedAdmission } from "../app/feeds.ts";
import { lockTwitchOwner, TWITCH_LIMITS } from "../app/twitch.ts";
import { WEBHOOK_LIMITS, webhookToken } from "../app/webhooks.ts";
import { LINE_OFF_SQL } from "../discord/made-with-off.ts";
import { staleVoiceJoin } from "../app/voice-v2/join-claim.ts";
import { lockMadeWithOwner, transferMadeWith, transferMadeWithReturns, tryLockMadeWithOwner } from "../app/made-with-off.ts";
import { lockBotDays } from "../ops/activity.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { ApiError, notFound } from "./http.ts";
import { botAccess, ownerOnly } from "./sharing.ts";
import { currentVia, type BotChangeKind } from "./bot-changes.ts";

const teamViews = new VerdictCache<boolean | null>(60_000);
const teamKey = (app: string, owner: string, person: string) => JSON.stringify([app, owner, person]);
const discordUnavailable = () => new ApiError(409, "discord_unavailable", "Discord didn't answer. Try again in a minute.");
const problems = {
  too_soon: "Wait seven days after a transfer before sending another.",
  plan_live_bots: "The editor's plan has no room for another live bot. They can pause a bot or upgrade, then accept.",
  plan_apps: "The editor's plan has no room for another Discord app of their own. They can remove one or upgrade, then accept.",
  over_apps: "The editor would have too many Discord apps. Remove an unused app first.",
  name_taken: "The editor already owns a bot with this name. Rename one of the bots first.",
  over_feeds: "The editor's bots would have too many feeds. Remove some feeds first (100 in total, including up to 50 for other people).",
  over_twitch: "The editor's bots would follow too many Twitch channels. Unfollow some channels first (300 in total, including up to 150 for other people).",
  over_webhooks: "The editor's bots would have more than 100 webhooks. Remove some webhooks first.",
  not_on_app_team: "Discord must confirm the editor owns the app or is a team admin or developer. Check the app’s team in the Discord Developer Portal and its token, then try again.",
  voice_live: "End the bot’s voice call before accepting the transfer.",
  made_with_renewing: "A payment for the bot’s Made with camelAI setting is in progress. Try again shortly.",
} as const;
type ProblemCode = keyof typeof problems;
type PlanProblem = { code: "plan_live_bots" | "plan_apps"; count: number; limit: number; adds: 1; tier: PlanTier };
export type TransferProblem = { code: ProblemCode } | PlanProblem | { code: ProblemCode; count: number; limit: number; adds: number; scope?: "all" | "others" };
const ownerProblems = <C extends ProblemCode>(blocked: { code: C }[]) => blocked.map(({ code }) => ({ code }));
type Person = { id: string; name: string | null; username: string | null; avatarUrl: string | null };
type Direction = "outgoing" | "incoming";
type TransferFacts = { credits7d: number; secrets: number; senderSecrets: number; appName: string | null; madeWithReturns?: boolean; madeWithHidden?: boolean };
export type Transfer = { id: string; direction: Direction; from: Person; to: Person; createdAt: string; expiresAt: string; problems: TransferProblem[]; facts: TransferFacts };
export type LastTransfer = { outcome: "accepted" | "declined" | "cancelled" | "expired"; from: Person; to: Person; endedAt: string };
export type EditorTransferPreview = { transferProblems: { code: "name_taken" | "not_on_app_team" }[] };
export type TransferSummary = { direction: Direction; person: Pick<Person, "id" | "name">; expiresAt: string };

const notDeleting = "(b.deleting_at is null or b.deleting_at <= now() - interval '15 minutes')";

/** Both page views must agree about who can still act on this offer. b is its app_bots row. */
export const liveTransfer = `t.ended_at is null and t.expires_at > now() and t.from_owner = b.owner and b.banned_at is null and ${notDeleting}
  and exists (select 1 from bot_collaborators c where c.bot = t.bot and c.person = t.to_person)
  and not exists (select 1 from users u where u.id in (t.from_owner, t.to_person) and u.banned_at is not null)`;

type Bot = { bot: string; owner: string; name: string; app: string | null; app_ready: boolean; banned_at: Date | null };
const appReady = `exists (select 1 from discord_apps a where a.application_id = d.app and a.status = 'ready')`;
const botBlockers = `exists (select 1 from voice_calls c where c.bot = $1 and not (${staleVoiceJoin})) as voice,
  exists (select 1 from made_with_off where bot = $1 and renewing_from is not null) as renewing`;
const nameTaken = `exists (select 1 from app_bots other join discord_bots named using (bot)
  where other.owner = c.person and lower(named.name) = lower(d.name))`;
const ended = () => new ApiError(409, "transfer_ended", "This transfer has ended or is for another account.");
const banned = () => new ApiError(409, "banned", "A banned bot or account cannot take part in a transfer.");
function refused(problem: TransferProblem) {
  const error = new ApiError(409, problem.code, problems[problem.code]);
  if ("count" in problem) {
    const { code: _, ...details } = problem;
    error.details = details;
  }
  return error;
}
const notEditor = () => new ApiError(409, "not_editor", "Add this account as an editor first.");

async function change(sql: Sql, bot: string, person: string, kind: BotChangeKind, detail: Record<string, string>) {
  // The ownership audit commits with the swap, including each invite it revokes.
  await sql.query("insert into bot_changes (bot, person, via, kind, detail) values ($1,$2,$3,$4,$5)",
    [bot, person, kind === "transfer_sent" ? "web" : currentVia(), kind, detail]);
}

export class BotTransfers {
  readonly db: Db;
  readonly apps?: Pick<DiscordApps, "onTransferTeam">;
  readonly tierGates?: TierGates;
  readonly afterAccept?: (bot: string) => Promise<void>;
  constructor(options: { db: Db; tierGates?: TierGates; apps?: Pick<DiscordApps, "onTransferTeam">; afterAccept?: (bot: string) => Promise<void> }) {
    this.db = options.db;
    this.tierGates = options.tierGates;
    this.apps = options.apps;
    this.afterAccept = options.afterAccept;
  }

  private async lockBot(sql: Sql, bot: string) {
    const { rows: [b] } = await sql.query<Pick<Bot, "bot" | "owner" | "banned_at">>(`select bot, owner, banned_at from app_bots b where bot = $1 and ${notDeleting} for update`, [bot]);
    if (!b) return null;
    const { rows: [d] } = await sql.query<Pick<Bot, "name" | "app" | "app_ready">>(`select name, app, ${appReady} as app_ready from discord_bots d where bot = $1
      and not exists (select 1 from deleted_bots where bot = $1 and deleted_at > now() - interval '15 minutes') for share`, [bot]);
    return d ? { ...b, ...d } : null;
  }

  private async requireOwner(person: string, bot: string) {
    const access = await botAccess(this.db, person, bot);
    if (!access) throw notFound("No such bot");
    if (access.role !== "owner") throw ownerOnly("transfer ownership");
  }

  private async lockedOwner(sql: Sql, person: string, bot: string) {
    const b = await this.lockBot(sql, bot);
    if (!b) throw notFound("No such bot");
    if (b.owner !== person) throw ownerOnly("transfer ownership");
    return b;
  }

  private async attempt(bot: string, person: string, bucket: string, max: number) {
    const { rowCount } = await this.db.query(`insert into bot_transfer_limits as l (bot, bucket) values ($1,$2)
      on conflict (bot, bucket) do update set
        attempts = case when l.started_at <= now() - interval '1 minute' then 1 else l.attempts + 1 end,
        started_at = case when l.started_at <= now() - interval '1 minute' then now() else l.started_at end
      where l.attempts < $3 or l.started_at <= now() - interval '1 minute'`, [bot, bucket, max]);
    if (!rowCount) {
      limitHit("bot_transfer_attempts", bot, person, max);
      throw new ApiError(429, "rate_limited", "Too many transfer attempts. Try again in a minute.", undefined, 60);
    }
  }

  private async requireSchema() {
    if (!await hasTransferSchema(this.db)) throw new ApiError(503, "transfers_unavailable", "Ownership transfers are temporarily unavailable. Try again later.");
  }

  private cachedTeam(b: Bot, to: string) {
    if (!b.app) return true;
    return b.app_ready ? teamViews.get(teamKey(b.app, b.owner, to)) : undefined;
  }

  private async checkTeam(b: Bot, to: string, fresh = false) {
    if (!b.app) return true;
    if (!b.app_ready || !this.apps) return undefined;
    const key = teamKey(b.app, b.owner, to);
    const cached = teamViews.get(key);
    if (!fresh && cached !== undefined) return cached ?? undefined;
    let allowed: boolean | undefined;
    try { allowed = await this.apps.onTransferTeam(this.db, b.app, b.owner, to, b.bot); }
    catch { /* Cache the failure too, so repeated attempts give Discord time to recover. */ }
    teamViews.set(key, allowed ?? null);
    return allowed;
  }

  private async availableAt(sql: Db | Sql, bot: string, owner: string): Promise<string | null> {
    const { rows: [row] } = await sql.query(`select ended_at + interval '7 days' as available
      from bot_transfers t join app_bots b using (bot) where t.bot = $1 and b.owner = $2
      and outcome = 'accepted' and ended_at > now() - interval '7 days' order by ended_at desc limit 1`, [bot, owner]);
    return row?.available.toISOString() ?? null;
  }

  private async lockLimits(sql: Sql, b: Bot, to: string) {
    // As on release: Twitch, webhook owners (also serialize bans), then feed admission.
    // A follow that started under the old owner must also finish before the count.
    const people = [b.owner, to].sort();
    if (b.app) await lockAppOwner(sql, to);
    for (const person of people) await lockTwitchOwner(sql, person);
    const { rows } = await sql.query("select banned_at from users where id = any($1) order by id for update", [people]);
    if (b.banned_at || rows.some(row => row.banned_at)) throw ended();
    await lockFeedAdmission(sql);
  }

  private async planProblems(sql: Db | Sql, b: Bot, to: string): Promise<PlanProblem[]> {
    if (!this.tierGates?.covered(to)) return [];
    const { rows: [usage] } = await sql.query(`select
      exists (select 1 from app_bots b where b.bot = $1 and ${LIVE_BOT_SQL}) as live,
      (select count(*)::int from app_bots b where b.owner = $2 and b.bot <> $1 and ${LIVE_BOT_SQL}) as bots,
      (select count(*)::int from discord_apps where owner = $2 and application_id <> $3 and status <> 'deleted') as apps`, [b.bot, to, b.app]);
    if (!usage.live && !b.app) return [];
    const tier = await this.tierGates.tierOf(to, { sql });
    const { maxLiveBots, maxByobApps } = tierLimits(tier);
    const blocked: PlanProblem[] = [];
    if (usage.live && usage.bots + 1 > maxLiveBots) blocked.push({ code: "plan_live_bots", count: usage.bots, limit: maxLiveBots, adds: 1, tier });
    if (b.app && usage.apps + 1 > maxByobApps) blocked.push({ code: "plan_apps", count: usage.apps, limit: maxByobApps, adds: 1, tier });
    return blocked;
  }

  private async blockers(sql: Db | Sql, b: Bot, to: string, team: boolean | undefined): Promise<TransferProblem[]> {
    const { rows: [r] } = await sql.query(`with bots as (select bot from app_bots where owner = $2 or bot = $1)
      select exists (select 1 from bots join discord_bots using (bot) where bot <> $1 and lower(name) = lower($3)) as same_name,
        ${botBlockers}, f.*, t.*, h.*, a.*
      from (select count(*)::int feeds, (count(*) filter (where bot = $1))::int bot_feeds,
          (count(*) filter (where others))::int other_feeds, (count(*) filter (where bot = $1 and others))::int bot_other_feeds
          from bots join bot_feeds using (bot)) f,
        (select count(*)::int twitch, (count(*) filter (where bot = $1))::int bot_twitch,
          (count(*) filter (where others))::int other_twitch, (count(*) filter (where bot = $1 and others))::int bot_other_twitch
          from bots join twitch_follows using (bot)) t,
        (select count(*)::int hooks, (count(*) filter (where bot = $1))::int bot_hooks from bots join bot_webhooks using (bot)) h,
        (select count(*)::int apps, (count(*) filter (where application_id = $4))::int bot_apps
          from discord_apps where (owner = $2 or application_id = $4) and status <> 'deleted') a`,
      [b.bot, to, b.name, b.app]);
    const blocked: TransferProblem[] = await this.planProblems(sql, b, to);
    const cap = (code: ProblemCode, count: number, limit: number, adds: number, scope?: "all" | "others") => {
      if (count > limit) blocked.push({ code, count, limit, adds, ...(scope && { scope }) });
      return count > limit;
    };
    if (r.same_name) blocked.push({ code: "name_taken" });
    if (!cap("over_feeds", r.feeds, FEED_LIMITS.perOwner, r.bot_feeds, "all")) cap("over_feeds", r.other_feeds, FEED_LIMITS.othersPerOwner, r.bot_other_feeds, "others");
    if (!cap("over_twitch", r.twitch, TWITCH_LIMITS.channelsPerOwner, r.bot_twitch, "all")) cap("over_twitch", r.other_twitch, TWITCH_LIMITS.channelsOthersPerOwner, r.bot_other_twitch, "others");
    cap("over_webhooks", r.hooks, WEBHOOK_LIMITS.perOwner, r.bot_hooks);
    if (b.app) cap("over_apps", r.apps, MAX_APPS_PER_OWNER, r.bot_apps);
    if (team === false) blocked.push({ code: "not_on_app_team" });
    if (r.voice) blocked.push({ code: "voice_live" });
    if (r.renewing) blocked.push({ code: "made_with_renewing" });
    return blocked;
  }

  private async assertCanAccept(sql: Db | Sql, b: Bot, to: string, team?: boolean) {
    const [problem] = await this.blockers(sql, b, to, team);
    if (!problem) return;
    if ("tier" in problem) {
      return this.tierGates!.check(problem.code === "plan_live_bots" ? "bot" : "byob", to, b.bot, problem.tier, problem.count, problem.adds, sql);
    }
    throw refused(problem);
  }

  private async pending(sql: Db | Sql, bot: string, person: string) {
    const utcMidnightMs = "(extract(epoch from date_trunc('day', now(), 'UTC')) * 1000)::bigint";
    const { rows: [row] } = await sql.query(`select t.id, t.created_at, t.expires_at, b.bot, b.owner, b.banned_at, d.app, d.name, ${appReady} as app_ready,
      (select coalesce(sum(l.raw), 0) / 1e6 from end_user_ledger l
        where l.tenant = $3 and l.kind = 'usage' and l.end_user in (b.owner, 'bot:' || b.bot) and l.bucket in ($4, $5)
          and l.created_at >= ${utcMidnightMs} - 6 * 86400000 and l.created_at < ${utcMidnightMs} + 86400000) as charged_usd,
      counts.secrets, counts.sender_secrets,
      (select a.name from discord_apps a where a.application_id = d.app) as app_name,
      case when $2 = b.owner then ${LINE_OFF_SQL("t.bot", "b.owner")}
        else ${transferMadeWithReturns("t.bot", "t.to_person")} end as made_with,
      json_build_object('id', f.id, 'name', f.name, 'username', f.username, 'avatarUrl', f.avatar_url) as sender,
      json_build_object('id', p.id, 'name', p.name, 'username', p.username, 'avatarUrl', p.avatar_url) as recipient
      from bot_transfers t join app_bots b using (bot) join discord_bots d using (bot)
      join users f on f.id = t.from_owner join users p on p.id = t.to_person
      cross join lateral (select count(*)::int as secrets, (count(*) filter (where s.set_by = t.from_owner))::int as sender_secrets
        from bot_secrets s where s.bot = t.bot) counts
      where t.bot = $1 and $2 in (t.from_owner, t.to_person) and ${liveTransfer}`, [bot, person, LOCAL_CREDIT_TENANT, botBucket(bot), decideBucket(bot)]);
    if (!row) return null;
    const b: Bot = { bot, owner: row.owner, name: row.name, app: row.app, app_ready: row.app_ready, banned_at: row.banned_at };
    const transfer: Transfer = { id: row.id, direction: person === row.owner ? "outgoing" : "incoming",
      from: row.sender, to: row.recipient, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(), problems: [],
      facts: { credits7d: Math.round(creditsOfCostUsd(Number(row.charged_usd))), secrets: row.secrets, senderSecrets: row.sender_secrets,
        appName: row.app_name, ...(person === row.owner ? { madeWithHidden: row.made_with } : { madeWithReturns: row.made_with }) } };
    return { b, transfer };
  }

  async view(person: string, bot: string): Promise<Transfer | null> {
    return (await this.sharingView(person, bot, false)).transfer;
  }

  private async lastTransfer(bot: string, person: string): Promise<LastTransfer | null> {
    // An open offer sorts first by its future expiry. Filter by viewer only after choosing the latest offer.
    const { rows: [row] } = await this.db.query(`select coalesce(t.outcome, 'expired') as outcome, t.ended,
      json_build_object('id', t.from_owner, 'name', f.name, 'username', f.username, 'avatarUrl', f.avatar_url) as sender,
      json_build_object('id', t.to_person, 'name', p.name, 'username', p.username, 'avatarUrl', p.avatar_url) as recipient
      from (select from_owner, to_person, outcome, coalesce(ended_at, expires_at) as ended
        from bot_transfers where bot = $1 order by ended desc, created_at desc, id desc limit 1) t
      left join users f on f.id = t.from_owner left join users p on p.id = t.to_person
      where t.ended between now() - interval '7 days' and now() and $2 in (t.from_owner, t.to_person)`, [bot, person]);
    return row ? { outcome: row.outcome, from: row.sender, to: row.recipient, endedAt: row.ended.toISOString() } : null;
  }

  async sharingView(person: string, bot: string, previewEditors: boolean) {
    if (!await hasTransferSchema(this.db)) return { transfer: null, lastTransfer: null, previews: undefined, availableAt: null };
    const [found, lastTransfer, previews, availableAt] = await Promise.all([
      this.pending(this.db, bot, person),
      this.lastTransfer(bot, person),
      previewEditors ? this.editorPreviews(person, bot) : undefined,
      previewEditors ? this.availableAt(this.db, bot, person) : null,
    ]);
    if (found) {
      const { b, transfer } = found;
      const blocked = await this.blockers(this.db, b, transfer.to.id, this.cachedTeam(b, transfer.to.id) ?? undefined);
      transfer.problems = transfer.direction === "outgoing" ? ownerProblems(blocked) : blocked;
    }
    return { transfer: found?.transfer ?? null, lastTransfer: found ? null : lastTransfer, previews, availableAt };
  }

  /** The sharing page uses one database query for all editors and never contacts Discord. */
  private async editorPreviews(owner: string, bot: string): Promise<Map<string, EditorTransferPreview>> {
    const { rows } = await this.db.query<Bot & { person: string; same_name: boolean }>(`
      select b.bot, b.owner, d.app, ${appReady} as app_ready, c.person,
        ${nameTaken} as same_name
      from app_bots b join discord_bots d using (bot) join bot_collaborators c using (bot)
      join users sender on sender.id = b.owner join users editor on editor.id = c.person
      where b.bot = $1 and b.owner = $2 and ${notDeleting} and b.banned_at is null and sender.banned_at is null and editor.banned_at is null`, [bot, owner]);
    return new Map(rows.map(row => {
      const transferProblems: EditorTransferPreview["transferProblems"] = [];
      if (row.same_name) transferProblems.push({ code: "name_taken" });
      if (this.cachedTeam(row, row.person) === false) transferProblems.push({ code: "not_on_app_team" });
      return [row.person, { transferProblems }];
    }));
  }

  async check(person: string, bot: string, to: string | null) {
    await this.requireOwner(person, bot);
    await this.requireSchema();
    if (!to) throw new ApiError(400, "invalid_request", "Choose an editor with the to query parameter.");
    await this.attempt(bot, person, "check:" + person, 30);
    const { rows: [b] } = await this.db.query<Bot & { account_banned: boolean; same_name: boolean; voice: boolean; renewing: boolean }>(`
      select b.bot, b.owner, b.banned_at, d.name, d.app, ${appReady} as app_ready,
        (editor.banned_at is not null or sender.banned_at is not null) as account_banned,
        ${nameTaken} as same_name, ${botBlockers}
      from app_bots b join discord_bots d using (bot) join bot_collaborators c using (bot)
      join users editor on editor.id = c.person join users sender on sender.id = b.owner
      where b.bot = $1 and b.owner = $2 and c.person = $3 and ${notDeleting}`, [bot, person, to]);
    if (!b) throw notFound("No such editor on this bot.");
    if (b.banned_at || b.account_banned) throw banned();
    const problems: { code: "name_taken" | "not_on_app_team" | "voice_live" | "made_with_renewing" | "too_soon" }[] = [];
    if (b.same_name) problems.push({ code: "name_taken" });
    if (await this.checkTeam(b, to) === false) problems.push({ code: "not_on_app_team" });
    if (b.voice) problems.push({ code: "voice_live" });
    if (b.renewing) problems.push({ code: "made_with_renewing" });
    if (await this.availableAt(this.db, bot, person)) problems.push({ code: "too_soon" });
    return { problems: [...problems, ...ownerProblems(await this.planProblems(this.db, b, to))] };
  }

  async send(person: string, bot: string, to: string, confirm: string): Promise<Transfer> {
    await this.requireSchema();
    await this.requireOwner(person, bot);
    const offer = (checked?: { app: string; team: boolean }) => transaction<Transfer | { lookup: Bot }>(this.db, async sql => {
      const b = await this.lockedOwner(sql, person, bot);
      const { rows: [editor] } = await sql.query(`select u.username, u.banned_at from bot_collaborators c join users u on u.id = c.person
        where c.bot = $1 and c.person = $2`, [bot, to]);
      if (to === person || !editor) throw notEditor();
      if (b.banned_at || editor.banned_at || (await sql.query("select 1 from users where id = $1 and banned_at is not null", [person])).rowCount) throw banned();
      const normalize = (name: string) => name.trim().replace(/^@/, "").toLowerCase();
      if (normalize(confirm) !== normalize(editor.username || b.name)) throw new ApiError(400, "confirm_mismatch",
        editor.username ? "Type the editor’s Discord username to confirm." : "Type the bot’s name to confirm.");
      const availableAt = await this.availableAt(sql, bot, person);
      if (availableAt) throw refused({ code: "too_soon" });
      if (await this.pending(sql, bot, person)) throw new ApiError(409, "transfer_exists", "Cancel the waiting transfer before sending another one.");
      if ((await sql.query("select 1 from bot_transfers where bot = $1 and created_at > now() - interval '24 hours' offset 4 limit 1", [bot])).rowCount) {
        limitHit("bot_transfers", bot, person, 5);
        throw new ApiError(409, "rate_limited", "This bot has sent five transfers in the last 24 hours. Try again tomorrow.");
      }
      // Look up uncached team membership outside the bot lock, only for an otherwise valid send.
      let team: boolean | undefined;
      if (b.app) {
        if (!this.apps || !b.app_ready) throw discordUnavailable();
        team = checked?.app === b.app ? checked.team : this.cachedTeam(b, to) ?? undefined;
        if (team === undefined) return { lookup: b };
      }
      const blocked = ownerProblems(await this.blockers(sql, b, to, team));
      await sql.query("update bot_transfers set ended_at = least(now(), expires_at), outcome = 'expired' where bot = $1 and ended_at is null", [bot]);
      await sql.query("insert into bot_transfers (id, bot, from_owner, to_person) values ($1,$2,$3,$4)", [randomUUID(), bot, person, to]);
      await change(sql, bot, person, "transfer_sent", { editor: to });
      const found = await this.pending(sql, bot, person);
      if (!found) throw banned(); // An account ban can commit during the unlocked limit check.
      return { ...found.transfer, problems: blocked };
    });
    let result = await offer();
    while ("lookup" in result) {
      const b = result.lookup;
      const team = await this.checkTeam(b, to);
      if (team === undefined) throw discordUnavailable();
      result = await offer({ app: b.app!, team });
    }
    return result;
  }

  async cancel(person: string, bot: string) {
    await this.requireSchema();
    await this.requireOwner(person, bot);
    await transaction(this.db, async sql => {
      await this.lockedOwner(sql, person, bot);
      const found = await this.pending(sql, bot, person);
      if (!found) throw notFound("There is no waiting transfer to cancel.");
      const cancelled = await sql.query("update bot_transfers set ended_at = now(), outcome = 'cancelled' where id = $1 and ended_at is null and expires_at > clock_timestamp()", [found.transfer.id]);
      if (!cancelled.rowCount) throw notFound("There is no waiting transfer to cancel.");
      await change(sql, bot, person, "transfer_cancelled", { editor: found.transfer.to.id });
    });
  }

  async respond(person: string, bot: string, id: string, accept: boolean) {
    await this.requireSchema();
    if (!await botAccess(this.db, person, bot)) throw ended();
    const before = await this.pending(this.db, bot, person);
    const alreadyAccepted = async (sql: Db | Sql) => !!(await sql.query(`select 1 from bot_transfers t join app_bots b using (bot)
      where t.bot = $1 and t.id = $2 and t.to_person = $3 and b.owner = $3 and t.outcome = 'accepted'`, [bot, id, person])).rowCount;
    const incoming = before?.transfer.id === id && before.transfer.direction === "incoming";
    if (!incoming && !(accept && await alreadyAccepted(this.db))) throw ended();
    let team: boolean | undefined;
    if (accept) {
      await this.attempt(bot, person, "accept:" + id, 10);
      if (incoming) {
        await this.assertCanAccept(this.db, before.b, person);
        team = await this.checkTeam(before.b, person, true);
        // A simultaneous accept can move the app before Discord's token lookup finishes.
        if (team !== true && !await alreadyAccepted(this.db)) {
          if (team === undefined) throw discordUnavailable();
          throw refused({ code: "not_on_app_team" });
        }
      }
    }
    const respond = () => transaction(this.db, async sql => {
      if (!incoming) return; // Idempotent accept. Run the post-commit hooks again.
      if (accept) await lockOwnerNotice(sql, bot);
      const b = await this.lockBot(sql, bot);
      if (!b) throw ended();
      if (accept && b.owner === person && await alreadyAccepted(sql)) return;
      const found = await this.pending(sql, bot, person);
      if (!found || found.transfer.id !== id || found.transfer.direction !== "incoming") throw ended();
      if (!accept) {
        const declined = await sql.query("update bot_transfers set ended_at = now(), outcome = 'declined' where id = $1 and ended_at is null and expires_at > clock_timestamp()", [id]);
        if (!declined.rowCount) throw ended();
        await change(sql, bot, person, "transfer_declined", { editor: b.owner });
        return;
      }

      if (!before || before.b.app !== b.app || before.b.owner !== b.owner) throw ended();
      if (b.app && !b.app_ready) throw discordUnavailable();
      // A plan starting under its owner lock may need this bot's FK lock to fill a place.
      // Release the bot before waiting for a busy plan, then read the offer and its rules again.
      for (const owner of [b.owner, person].sort()) {
        if (!await tryLockMadeWithOwner(sql, owner)) return owner;
      }
      if (this.tierGates?.covered(person)) await lockLiveBots(sql, person);
      await lockBotDays(sql);
      // Reward scans take this cursor before locking users to credit the owner at the time of the event.
      await sql.query("select event_id from credit_rewards_cursor where singleton for update");
      await this.lockLimits(sql, b, person);
      await sql.query("select bot from made_with_off where bot = $1 for update", [bot]);
      await this.assertCanAccept(sql, b, person, team);
      // Close the offer before removing the collaborator, which also ends any open offer.
      const accepted = await sql.query(`update bot_transfers set ended_at = clock_timestamp(), outcome = 'accepted'
        where id = $1 and ended_at is null and expires_at > clock_timestamp() returning id`, [id]);
      if (!accepted.rowCount) throw ended();
      await transferMadeWith(sql, bot, person);
      await sql.query("update app_bots set owner = $2, updated_at = now() where bot = $1", [bot, person]);
      await sql.query("delete from bot_collaborators where bot = $1 and person = $2", [bot, person]);
      await sql.query("insert into bot_collaborators (bot, person) values ($1,$2)", [bot, b.owner]);
      const { rows: invites } = await sql.query(`update bot_invites set revoked_at = now() where bot = $1 and created_by = $2
        and revoked_at is null and used_at is null returning id`, [bot, b.owner]);
      for (const invite of invites) await change(sql, bot, b.owner, "invite_cancelled", { invite: invite.id, transfer: id });
      // Rotate every webhook token so the outgoing owner's retained webhook URLs stop working immediately.
      const { rows: hooks } = await sql.query<{ name: string }>("select name from bot_webhooks where bot = $1 for update", [bot]);
      for (const hook of hooks) {
        await sql.query("update bot_webhooks set token = $3 where bot = $1 and name = $2", [bot, hook.name, webhookToken()]);
      }
      await sql.query("delete from bot_credit_out where bot = $1", [bot]);
      // A live turn already in flight may settle against the new owner.
      await sql.query("update bot_lifetimes set owner = $2 where bot = $1", [bot, person]);
      await sql.query("update template_updates set owner = $2 where bot = $1 and notified_at is null", [bot, person]);
      // Drop unfinished delivery claims so the current owner can claim the queued notice.
      await sql.query(`delete from permission_notices where bot = $1 and user_id <> $2
        and result = 'pending' and kind <> 'public_add_queue'`, [bot, person]);
      if (b.app) {
        const moved = await sql.query("update discord_apps set owner = $2 where application_id = $1 and owner = $3 and status = 'ready'", [b.app, person, b.owner]);
        if (!moved.rowCount) throw discordUnavailable();
        await sql.query("update app_incidents set owner = $2 where app = $1 and resolved_at is null", [b.app, person]);
      }
      await change(sql, bot, person, "owner_changed", { editor: b.owner, from: b.owner, to: person });
    });
    for (let waiting = await respond(); waiting !== undefined; waiting = await respond()) {
      await transaction(this.db, sql => lockMadeWithOwner(sql, waiting));
    }
    if (accept) {
      try { await this.afterAccept?.(bot); }
      catch (error) { console.error(JSON.stringify({ type: "bot_transfer_hook_failed", bot, error: (error as Error).message })); }
    }
  }
}

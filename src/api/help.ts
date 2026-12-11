import { randomInt, randomUUID } from "node:crypto";
import type { z } from "zod";
import { transaction, type Db, type Sql } from "../db.ts";
import { redactOpsTokens, scrub } from "../ops/events.ts";
import { ERROR_KIND_SQL, SIGNUP_SOURCE_SQL, USAGE_SQL } from "../ops/queries.ts";
import { activeOwnerTier, creatorLimitsOnSql } from "../app/creator-sql.ts";
import { isFounder } from "../app/founders.ts";
import { BUILDER_BUCKET, type EndUserCredits } from "../app/credits.ts";
import { lotsOf } from "../app/camelrun.ts";
import { CREDIT_MICRO_USD } from "../app/credit-skus.ts";
import { LOCAL_CREDIT_TENANT, MONTHLY_POOL_KEY, PLAN_LOT_KEY, utcDay, utcMonthStart } from "../app/local-end-user-credits.ts";
import { helpBilling } from "./help-billing.ts";
import type { HelpApp, HelpBotsSummary, HelpBrief, HelpCreditLot, HelpHeal, HelpSignal, HelpUsage } from "./help-emails.ts";
import type { Bots } from "./bots.ts";
import type { Builder } from "./builder.ts";
import { emailOf } from "./contact-email.ts";
import { helpConfirmationEmail, helpInternalEmail, type HelpContext, type HelpRow } from "./help-emails.ts";
import { ApiError, tooMany } from "./http.ts";
import { camelBotsFrom, type Mailer } from "./mail.ts";
import type { HelpRequest, HelpSent as HelpSentSchema } from "./schemas.ts";
import { limitHit } from "../ops/limit-hits.ts";

/**
 * Get help (POST /api/help): a request to the camel bots team from the web app's ? button. Stored first, as an issue
 * report of kind 'help' (so ops reply, the reports tool and the digest see it) whose id is the public HR-XXXX, with
 * what the app knows about the user and the bot attached here, never taken from the request: who they are, the bot
 * (only when it is theirs), its errors, their recent reports and their AI usage. Then emailed, in the background:
 *  - to the team (HELP_TO) always, with all of that and how to reply; `[NO EMAIL]` when the user has no email;
 *  - when the user has an email (the effective one, src/api/contact-email.ts), a confirmation to the team with them
 *    CC'd and replies to the team, so the conversation is one thread.
 * A request is stored once per requestId (the page's, reused when it sends again: the same request answers again, a
 * changed one is refused), and at most HELP_PER_HOUR an hour.
 * What is unsent is in the row, so it goes whatever happens to the node that stored it: every node looks as it starts
 * and every intervalMs (`start`), and with each request, and a request sent again looks too. Each try claims the row,
 * so one node sends each email; a node that stops mid-send leaves its claim to expire, and another takes it over. A
 * node sends and writes only while the claim (email_claim) is still its own, so one that stalled past it does neither.
 * An email that fails is logged (`help_email_failed`, no addresses) and tried again later, by whichever node looks
 * first: 1, 5, 15 and 30 minutes on, then hourly (RETRY_MS), about 6 hours in all (EMAIL_ATTEMPTS). Past that it is
 * logged once as `help_email_given_up`, and only the digest lists the request. Without a mailer the request is only
 * stored (`help_email_skipped`).
 */
export const HELP_PER_HOUR = 60;
/** Where requests go without HELP_TO. */
export const HELP_TO_DEFAULT = "support@camelai.com";
/** Tries at a request's emails: the first and 9 more, RETRY_MS apart, so a mail outage of about 6 hours loses none. */
const EMAIL_ATTEMPTS = 10;
/**
 * How long a node holds a request it is sending: no other sends it meanwhile, and one that stops lets it go then. A
 * request's worst case is both its emails timing out (2 × EMAIL_TIMEOUT_MS = 30 s) and their writes: 2 minutes is four
 * times that, and the claim is renewed before each email besides.
 */
const EMAIL_CLAIM = "2 minutes";
const EMAIL_TIMEOUT_MS = 15_000;
/** The requests a round sends at most, each claimed only as its turn comes; the next round takes the rest. */
const ROUND_MAX = 10;
/** The wait after each failed try, the last repeating: soon for a blip, then hourly (1+5+15+30+5×60 min = 5 h 51). */
const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];
const INTERVAL_MS = 60_000;
/** A help row with an email still to send: the team's, or the confirmation when there is an address for it. */
const UNSENT_SQL = "(emailed_at is null or (reply_email is not null and confirm_emailed_at is null))";
/** How long the request waits for today's AI usage (camelRun) before going without it. */
const USAGE_WAIT_MS = 3_000;
const SUMMARY_MAX = 200;
/** HR- ids: no 0/O, 1/I/L or U, so they read back over chat. */
const ID_CHARACTERS = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const ID_TRIES = 5;

export type HelpInput = z.infer<typeof HelpRequest>;
export type HelpSent = z.infer<typeof HelpSentSchema>;

export interface HelpConfig {
  db: Db;
  bots: Pick<Bots, "get">;
  /** The owner's AI budget for the current period. */
  builder?: Pick<Builder, "budget">;
  credits?: Pick<EndUserCredits, "get" | "isMonthlyCovered">;
  /** Absent (or no `from`): requests are only stored. */
  mailer?: Mailer;
  /** The sender's address (ISSUE_REPORT_FROM): mail is from `camel bots <from>`. */
  from?: string;
  /** The team's inbox (HELP_TO; comma separated): To and Reply-To of both emails. */
  to: string;
  /** The app's URL: pages elsewhere aren't kept, and the ops link is under it. */
  publicUrl: string;
  release?: { version: string; sha: string | null };
  node?: string;
  /** The wait after each failed try, the last repeating (RETRY_MS): no node takes it again before. */
  retryMs?: number[];
  /** How often `start` looks for unsent emails (60 s). */
  intervalMs?: number;
  /** Optional durable delivery trigger (e.g. Cloudflare Queue enqueue) replacing fire-and-forget `void this.deliver()`. */
  onDeliver?: () => Promise<void> | void;
}

/** A new request's id: HR- and 4 characters (HR-7KQ2). */
export const helpId = () => `HR-${Array.from({ length: 4 }, () => ID_CHARACTERS[randomInt(ID_CHARACTERS.length)]).join("")}`;

/** The description's first line with words in it, as its summary: SUMMARY_MAX characters at most. */
export function firstLine(text: string): string {
  const line = (text.split(/\r?\n/).find(part => part.trim()) ?? "").replace(/\s+/g, " ").trim();
  return line.length <= SUMMARY_MAX ? line : `${line.slice(0, SUMMARY_MAX - 1).trimEnd()}…`;
}

/** A user agent as the team reads it ("Chrome 141 on macOS"); one it doesn't know, clipped to 120 characters. */
export function browserOf(ua: string | null | undefined): string | null {
  if (!ua) return null;
  const browsers: Array<[string, RegExp]> = [
    ["Edge", /Edg(?:e|A|iOS)?\/(\d+)/], ["Opera", /OPR\/(\d+)/], ["Samsung Internet", /SamsungBrowser\/(\d+)/],
    ["Firefox", /(?:Firefox|FxiOS)\/(\d+)/], ["Chrome", /(?:Chrome|CriOS)\/(\d+)/], ["Safari", /Version\/(\d+)[\d.]* (?:Mobile\/\S+ )?Safari\//],
  ];
  const browser = browsers.map(([name, pattern]) => [name, pattern.exec(ua)?.[1]] as const).find(([, version]) => version);
  const os = /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /CrOS/.test(ua) ? "ChromeOS"
    : /Windows/.test(ua) ? "Windows" : /Macintosh|Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : null;
  return browser && os ? `${browser[0]} ${browser[1]} on ${os}` : ua.slice(0, 120);
}

const iso = (value: Date | null | undefined) => value ? value.toISOString() : null;
const detail = (value: string | null | undefined) => value ? scrub(value, 200) : null;
const formatSignalDetail = (kind: string, raw: unknown): string | null => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return detail(raw != null ? String(raw) : null);
  const obj = raw as Record<string, unknown>;
  const str = (key: string) => typeof obj[key] === "string" && obj[key].trim() ? obj[key].trim() : null;
  if (kind === "paywall_shown") {
    const trigger = str("trigger"), placement = str("placement");
    if (trigger) return detail(placement ? `trigger=${trigger} (${placement})` : `trigger=${trigger}`);
  } else if (kind === "paywall_buy") {
    const product = str("product"), trigger = str("trigger");
    if (product) return detail(trigger ? `product=${product} (${trigger})` : `product=${product}`);
  } else if (kind === "app_error") {
    const msg = str("message") ?? str("error");
    if (msg) return detail(msg);
  } else if (kind === "sqlite_cap_observed") {
    const metric = str("metric") ?? str("kind") ?? str("limit"), msg = str("message");
    if (metric) return detail(msg ? `${metric}: ${msg}` : metric);
  }
  const msg = str("message") ?? str("error") ?? str("reason");
  if (msg) return detail(msg);
  return detail(JSON.stringify(obj));
};
const appColumns = "a.application_id, a.name as app_name, a.status, a.status_detail, a.gateway_state, a.gateway_detail, a.commands_problem";
interface AppHealthRow {
  application_id: string; app_name: string; status: string; status_detail: string | null;
  gateway_state: string | null; gateway_detail: string | null; commands_problem: string | null;
}
const helpApp = (row: AppHealthRow): HelpApp => ({
  id: row.application_id, name: row.app_name, status: row.status, statusDetail: detail(row.status_detail),
  gateway: row.gateway_state, gatewayDetail: detail(row.gateway_detail), commandsProblem: detail(row.commands_problem),
});

/** `promise`, or a failure after `ms`. */
const within = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms); })])
    .finally(() => clearTimeout(timer));
};

export class Help {
  private readonly config: HelpConfig;
  private readonly to: string[];
  private readonly origin: string;
  private timer?: ReturnType<typeof setInterval>;
  /** The emails being sent now (tests wait for them). */
  private sending = Promise.resolve();
  /** Whether a round waits behind the one under way: it sends whatever is unsent when it starts, so one is enough. */
  private queued = false;

  constructor(config: HelpConfig) {
    this.config = config;
    this.to = config.to.split(",").map(address => address.trim()).filter(Boolean);
    this.origin = new URL(config.publicUrl).origin;
  }

  /** Whether requests are emailed, or only stored. */
  get emailing(): boolean {
    return Boolean(this.config.mailer && this.config.from && this.to.length);
  }

  /**
   * Store a request (or find the one its requestId stored: 409 when it asked something else), then start its emails.
   * 429 past HELP_PER_HOUR.
   */
  async submit(owner: string, input: HelpInput, request: { userAgent?: string | null } = {}): Promise<HelpSent> {
    const { db } = this.config;
    const known = await replayOf(db, owner, input);
    if (known) return this.again(known);
    // Refused before the context is read (a dozen queries and camelRun); checked again under the lock below.
    await underLimit(db, owner);
    const context = redactContext(await this.gather(owner, input, request.userAgent));
    const details = redactOpsTokens(input.description.trim());
    const summary = firstLine(details);
    const stored = await transaction(db, async (sql): Promise<Replay> => {
      // One at a time per user, so the replay and the count hold until the insert.
      await sql.query("select pg_advisory_xact_lock(hashtext('help:' || coalesce(current_schema(), '')), hashtext($1))", [owner]);
      const again = await replayOf(sql, owner, input);
      if (again) return again;
      await underLimit(sql, owner);
      // Where the team replies: the effective email now, kept with the request.
      const { rows: [user] } = await sql.query("select email, contact_email from users where id = $1", [owner]);
      const reply = emailOf(user);
      // A new id until one is free (4 characters: a clash is rare, but not never).
      for (let tries = 0; tries < ID_TRIES; tries++) {
        const id = helpId();
        const { rowCount } = await sql.query(`
          insert into issue_reports (id, owner, kind, summary, details, context, client_key, reply_email, reply_email_source)
          values ($1, $2, 'help', $3, $4, $5, $6, $7, $8) on conflict (id) do nothing`,
        [id, owner, summary, details, JSON.stringify(context), input.requestId, reply?.address ?? null, reply?.source ?? null]);
        if (rowCount) return { sent: { id, replyEmail: reply?.address ?? null, created: true }, unsent: true };
      }
      throw new Error(`No free help request id in ${ID_TRIES} tries`);
    });
    if (!stored.sent.created) return this.again(stored);
    const { sent } = stored;
    console.log(JSON.stringify({ type: "help_request", report: sent.id, user: owner, topic: input.topic, blocking: input.blocking, bot: context.bot?.id ?? null, replyEmail: sent.replyEmail !== null }));
    if (this.emailing) await this.triggerDeliver();
    else console.log(JSON.stringify({ type: "help_email_skipped", report: sent.id }));
    return sent;
  }

  /** A request sent again: its emails, if any is unsent (its node stopped before they went, say), go now. */
  private async again({ sent, unsent }: Replay): Promise<HelpSent> {
    if (unsent && this.emailing) await this.triggerDeliver();
    return sent;
  }

  private async triggerDeliver(): Promise<void> {
    if (this.config.onDeliver) {
      try {
        await this.config.onDeliver();
        return;
      } catch (error) {
        console.error(JSON.stringify({ type: "help_email_enqueue_failed", error: scrub(error, 200) }));
      }
    }
    void this.deliver();
  }

  /**
   * Send what is unsent now, then every intervalMs, on every node: requests whose node stopped (or whose email failed)
   * before their emails went. The claims keep each email to one node.
   */
  start() {
    if (!this.emailing || this.timer) return;
    void this.deliver();
    this.timer = setInterval(() => void this.deliver(), this.config.intervalMs ?? INTERVAL_MS);
    this.timer.unref();
  }

  /** Send what is unsent, in the background; never throws. */
  deliver(): Promise<void> {
    if (this.queued) return this.sending;
    this.queued = true;
    return this.sending = this.sending.then(() => { this.queued = false; return this.sendPending(); }).catch(error =>
      console.error(JSON.stringify({ type: "help_email_failed", error: scrub(error, 200) })));
  }

  /** The emails started so far, finished. */
  settled(): Promise<void> {
    return this.sending;
  }

  close() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private async sendPending() {
    const { db, mailer, from } = this.config;
    if (!mailer || !from || !this.to.length) return;
    // One request at a time, each claimed only as its turn comes: claims taken for a whole round could run out behind
    // the emails before them, and another node take over what this one still means to send. Each once a round at most.
    const tried: string[] = [];
    while (tried.length < ROUND_MAX) {
      // Claimed, so two nodes don't send the same one (a claim past its time, or a failure's wait over, is free again);
      // each claim is a try (of whichever email is still unsent), with an email_claim of its own.
      const claim = randomUUID();
      const { rows: [row] } = await db.query<Claimed>(`
        update issue_reports set email_attempts = email_attempts + 1, email_claimed_until = now() + interval '${EMAIL_CLAIM}', email_claim = $1
        where id in (
          select id from issue_reports
          where kind = 'help' and email_attempts < ${EMAIL_ATTEMPTS} and (email_claimed_until is null or email_claimed_until < now())
            and ${UNSENT_SQL} and id <> all($2::text[])
          order by created_at limit 1 for update skip locked)
        returning id, summary, details, context, created_at, reply_email, reply_email_source, emailed_at, confirm_emailed_at, email_attempts`,
      [claim, tried]);
      if (!row) return;
      tried.push(row.id);
      await this.sendRequest(row, claim, mailer, from);
    }
  }

  /** A claimed request's unsent emails. Each is sent, and each write made, only while the claim is still `claim`. */
  private async sendRequest(row: Claimed, claim: string, mailer: Mailer, from: string) {
    const { db } = this.config;
    // `set` written, if the claim is still this one: one that ran out (this node stalled, say) may be another node's
    // now, and the row's state with it.
    const ours = async (set: string, ...values: unknown[]) =>
      (await db.query(`update issue_reports set ${set} where id = $1 and email_claim = $2`, [row.id, claim, ...values])).rowCount === 1;
    // Before each email: still ours, and held for the claim's time again, well past the email's EMAIL_TIMEOUT_MS.
    const hold = () => ours(`email_claimed_until = now() + interval '${EMAIL_CLAIM}'`);
    const tags = { product: "camel-bots-help", help_request: row.id };
    const sender = camelBotsFrom(from);
    let mail: "internal" | "confirmation" = "internal";
    try {
      if (!row.emailed_at) {
        if (!await hold()) return;
        await mailer.send({ to: this.to, replyTo: this.to, from: sender, tags, ...helpInternalEmail(row) }, AbortSignal.timeout(EMAIL_TIMEOUT_MS));
        if (!await ours("emailed_at = now()")) return;
      }
      if (row.reply_email && !row.confirm_emailed_at) {
        mail = "confirmation";
        if (!await hold()) return;
        const copied = this.to.some(address => address.toLowerCase() === row.reply_email!.toLowerCase());
        await mailer.send({ to: this.to, ...(copied ? {} : { cc: [row.reply_email] }), replyTo: this.to, from: sender, tags, ...helpConfirmationEmail(row, this.config.publicUrl) }, AbortSignal.timeout(EMAIL_TIMEOUT_MS));
        if (!await ours("confirm_emailed_at = now()")) return;
      }
      await ours("email_claimed_until = null, email_claim = null, email_error = null");
    } catch (error) {
      // No addresses in the log (scrub removes them); the row keeps the error.
      console.error(JSON.stringify({ type: "help_email_failed", report: row.id, mail, attempt: row.email_attempts, error: scrub(error, 200) }));
      if (row.email_attempts >= EMAIL_ATTEMPTS) {
        console.error(JSON.stringify({ type: "help_email_given_up", report: row.id, mail, attempts: row.email_attempts, error: scrub(error, 200) }));
      }
      // Held for its wait on every node, so the rounds don't spend its tries at once.
      const waits = this.config.retryMs ?? RETRY_MS;
      await ours("email_claimed_until = now() + make_interval(secs => $4), email_claim = null, email_error = $3",
        `${mail}: ${(error as Error).message}`.slice(0, 500), waits[Math.min(row.email_attempts, waits.length) - 1] / 1000);
    }
  }

  /**
   * What the team sees beside the request, read now, each part at once. A part whose lookup fails is named in
   * `unavailable` and shown as unknown, not as empty.
   */
  private async gather(owner: string, input: HelpInput, userAgent: string | null | undefined): Promise<HelpContext> {
    const unavailable: string[] = [];
    const part = async <T>(name: string, read: () => Promise<T>): Promise<T | null> => {
      try { return await read(); } catch (error) {
        unavailable.push(name);
        console.error(JSON.stringify({ type: "help_context_failed", part: name, error: scrub(error, 200) }));
        return null;
      }
    };
    const { credits, builder, db } = this.config;
    const selected = input.botId ? part("bot", () => this.bot(owner, input.botId!)) : Promise.resolve(null);
    const [who, bot, errors, reports, usage, billing, briefs, signals, heals] = await Promise.all([
      part("who", () => this.who(owner)),
      selected,
      input.botId ? part("errors", () => this.errors(owner, input.botId!)) : null,
      part("reports", () => this.reports(owner)),
      credits || builder ? part("usage", () => this.usage(owner)) : null,
      part("billing", () => helpBilling(db, owner)),
      selected.then(bot => part("briefs", () => this.briefs(owner, bot?.id))),
      selected.then(bot => part("signals", () => this.signals(owner, bot?.id))),
      selected.then(bot => bot ? part("heals", () => this.heals(bot.id)) : null),
    ]);
    if (bot && briefs) bot.briefs = briefs;
    if (bot && heals) bot.heals = heals;
    return {
      topic: input.topic, blocking: input.blocking, botId: input.botId,
      who: who ?? { id: owner, name: null, username: null, createdAt: null, lastSeenAt: null, builderAgent: null },
      bot, errors: bot ? errors : null, reports, usage, billing, signals, ...(!bot ? { recentBriefs: briefs } : {}),
      page: this.page(input.page), browser: browserOf(userAgent), screen: input.screen ?? null,
      release: this.config.release ?? null, node: this.config.node ?? null,
      unavailable: unavailable.sort(),
    };
  }

  /** A page of this app's, as its origin and path (no query or fragment); anything else isn't kept. */
  private page(page: string | undefined): string | null {
    if (!page) return null;
    try {
      const url = new URL(page);
      return url.origin === this.origin ? `${url.origin}${url.pathname}` : null;
    } catch { return null; }
  }

  private async who(owner: string): Promise<HelpContext["who"]> {
    const { db } = this.config;
    const [profile, messages, botsSummary, apps] = await Promise.all([
      db.query(`
        select u.name, u.username, u.created_at, u.last_seen_at, ${SIGNUP_SOURCE_SQL("u")} as source,
          coalesce(u.preferred_locale,u.locale) as locale, u.country, u.banned_at, u.ban_reason,
          coalesce(a.v2_agent,a.agent) as builder_agent, a.open_bot,
          c.status, c.code, c.active_until, ${creatorLimitsOnSql("c", "now()")} as active
        from users u left join builder_agents a on a.owner=u.id left join creators c on c.user_id=u.id where u.id=$1`, [owner]),
      db.query(`select coalesce(sum(messages),0) as total,
        coalesce(sum(messages) filter (where day >= (now() at time zone 'utc')::date - 6),0) as recent
        from builder_daily where owner=$1`, [owner]),
      this.botsSummary(owner),
      db.query<AppHealthRow>(`select ${appColumns} from discord_apps a where owner=$1 order by updated_at desc, application_id`, [owner]),
    ]);
    const user = profile.rows[0];
    return {
      id: owner, name: user?.name ?? null, username: user?.username ?? null, createdAt: iso(user?.created_at), lastSeenAt: iso(user?.last_seen_at),
      builderAgent: user?.builder_agent ?? null, openBot: user?.open_bot ?? null, signupSource: user?.source ?? null,
      locale: user?.locale ?? null, country: user?.country ?? null, founder: isFounder(owner),
      banned: user?.banned_at ? { at: iso(user.banned_at)!, reason: detail(user.ban_reason) } : null,
      creator: user?.status ? { status: user.status, code: user.code, activeUntil: iso(user.active_until), active: user.active } : null,
      builderMessages: { total: Number(messages.rows[0].total), last7d: Number(messages.rows[0].recent) },
      botsSummary, apps: apps.rows.map(helpApp),
    };
  }

  private async botsSummary(owner: string): Promise<HelpBotsSummary> {
    const { db } = this.config;
    const [counts, recent] = await Promise.all([
      db.query(`select count(*)::int as total,
        count(*) filter (where b.banned_at is null and r.version is not null and not b.paused)::int as live,
        count(*) filter (where b.banned_at is null and r.version is null and not b.paused)::int as draft,
        count(*) filter (where b.banned_at is null and b.paused)::int as paused,
        count(b.banned_at)::int as banned, (select count(*)::int from bot_collaborators where person=$1) as collab
        from app_bots b left join bot_releases r using (bot) where b.owner=$1`, [owner]),
      db.query(`select b.bot, d.name, d.app, b.paused, b.banned_at, r.version,
        (select count(*)::int from bot_events e where e.bot=b.bot and not e.ok and e.at > now()-interval '24 hours') as failed
        from (select bot, paused, banned_at, updated_at from app_bots where owner=$1 order by updated_at desc, bot limit 5) b
        join discord_bots d using (bot) left join bot_releases r using (bot) order by b.updated_at desc, b.bot`, [owner]),
    ]);
    const { total, live, draft, paused, banned, collab } = counts.rows[0];
    return { total, live, draft, paused, banned, collab, list: recent.rows.map(b => ({
      id: b.bot, name: b.name, status: b.banned_at ? "banned" : b.paused ? "paused" : b.version == null ? "draft" : "live",
      ownApp: !!b.app, failed24h: b.failed,
    })) };
  }

  /** The bot, when it is the user's (else null: a bot of someone else's, or a deleted one, is no bot at all here). */
  private async bot(owner: string, id: string): Promise<HelpContext["bot"]> {
    let view: Awaited<ReturnType<Bots["get"]>>;
    try { view = await this.config.bots.get(owner, id); } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
    if (!view) return null;
    const { db } = this.config;
    const [metadata, worker, counts, app] = await Promise.all([
      db.query(`select b.owner, b.paused, b.banned_at, b.ban_reason, b.own_app_required, b.voice, b.realtime_voice, b.page_made_at,
        r.version, r.released_at, v.manifest, jsonb_array_length(v.pages) > 0 as has_pages,
        (r.version is not null and b.saved_hash is not null and b.saved_hash is distinct from v.source_hash) as draft,
        exists(select 1 from bot_credit_out where bot=b.bot and day=(now() at time zone 'utc')::date) as credit_out,
        exists(select 1 from bot_public_links where bot=b.bot and "on" and blocked_at is null) as public,
        (select count(*)::int from bot_public_servers where bot=b.bot) as servers
        from app_bots b left join bot_releases r using(bot) left join bot_versions v on v.bot=b.bot and v.version=r.version
        where b.bot=$1 and (b.owner=$2 or exists(select 1 from bot_collaborators where bot=b.bot and person=$2))`, [id, owner]),
      db.query("select coalesce(v2_agent, agent) as agent from bot_managers where bot = $1", [id]),
      // As the operator API counts them (ops/queries.ts bot): used (quiet ones too) and failed.
      db.query(`
        select count(*) filter (where u.usage in ('used', 'quiet'))::int as used, count(*) filter (where u.usage = 'failed')::int as failed
        from bot_events e cross join lateral (select ${USAGE_SQL("e")} as usage) u where e.bot = $1 and e.at > now() - interval '24 hours'`, [id]),
      db.query<AppHealthRow>(`select ${appColumns} from discord_bots d join discord_apps a on a.application_id=d.app where d.bot=$1`, [id]),
    ]);
    const meta = metadata.rows[0];
    if (!meta) return null;
    const manifest = meta.manifest;
    const features = [
      (meta.voice || manifest?.voice || manifest?.listen || manifest?.speak || manifest?.playAudio || manifest?.recordVoice) && "voice",
      (meta.realtime_voice || manifest?.speak) && "realtime voice", (meta.has_pages || meta.page_made_at || manifest?.ui) && "web page",
      meta.public && `public link (${meta.servers} server${meta.servers === 1 ? "" : "s"})`, meta.own_app_required && "own-app required",
    ].filter((feature): feature is string => typeof feature === "string");
    const servers = new Map<string, { name: string; channels: string[]; allChannels?: true }>();
    for (const binding of view.bindings) {
      const server = servers.get(binding.guildId) ?? { name: String(binding.guildName ?? binding.guildId), channels: [] as string[] };
      if (binding.allChannels) server.allChannels = true;
      else server.channels.push(String(binding.channelName ?? binding.channelId));
      servers.set(binding.guildId, server);
    }
    return {
      id, name: view.name, emoji: view.avatarEmoji, status: view.status, servers: [...servers.values()],
      role: meta.owner === owner ? "owner" : "collaborator", ...(meta.owner !== owner ? { ownerId: meta.owner } : {}),
      paused: meta.paused, banned: meta.banned_at ? { at: iso(meta.banned_at)!, reason: detail(meta.ban_reason) } : null,
      creditOut: meta.credit_out, unreleasedDraft: meta.draft, features,
      ...(manifest ? { manifest: { commands: manifest.commands?.length ?? 0, schedules: manifest.schedules?.length ?? 0,
        agents: Object.keys(manifest.agents ?? {}).length, tools: manifest.tools?.length ?? 0 } } : {}),
      app: app.rows[0] ? helpApp(app.rows[0]) : null,
      release: meta.version != null ? { version: meta.version, at: iso(meta.released_at)! } : null,
      worker: worker.rows[0]?.agent ?? null,
      last24h: { used: counts.rows[0].used, failed: counts.rows[0].failed },
      ops: { url: `${this.origin}/ops`, command: `scripts/ops.ts bot ${id}` },
    };
  }

  /** The bot's failures in the last 24 hours (only when it is the user's): the 5 most common kinds, each with its latest. */
  private async errors(owner: string, bot: string): Promise<NonNullable<HelpContext["errors"]>> {
    const { rows } = await this.config.db.query(`
      select e.kind, coalesce(e.reason, 'error') as reason, ${ERROR_KIND_SQL("e.error")} as error_kind, count(*)::int as n, max(e.at) as last_at,
        (array_agg(e.error order by e.id desc))[1] as example
      from bot_events e
      where e.bot = $1 and not e.ok and e.at > now() - interval '24 hours' and exists (select 1 from app_bots b where b.bot = $1 and (b.owner = $2
        or exists(select 1 from bot_collaborators c where c.bot=b.bot and c.person=$2)))
      group by 1, 2, 3 order by n desc, last_at desc limit 5`, [bot, owner]);
    return rows.map(row => ({
      kind: row.kind, reason: row.reason, error: scrub(row.error_kind, 200), count: row.n, lastAt: iso(row.last_at)!,
      example: row.example ? scrub(row.example, 200) : null,
    }));
  }

  private async usage(owner: string): Promise<HelpUsage> {
    const { db, credits, builder } = this.config;
    if (!credits) {
      const { spentUsd, dailyUsd, period } = await within(builder!.budget(owner), USAGE_WAIT_MS);
      return { spentUsd, dailyUsd, period };
    }
    const now = Date.now(), day = utcDay(now), monthly = credits.isMonthlyCovered(owner);
    const [user, spend, runs, out] = await within(Promise.all([
      credits.get(owner, [BUILDER_BUCKET], now),
      db.query(`select sum(allowance_spent) as all_free, sum(paid_spent) as all_paid,
        sum(allowance_spent) filter (where day >= $4::date) as period_free,
        sum(paid_spent) filter (where day >= $4::date and bucket=$3) as builder_paid,
        sum(paid_spent) filter (where day >= $4::date and bucket like 'bot:%') as bots_paid
        from end_user_days where tenant=$1 and end_user=$2 and (bucket=$3 or bucket like 'bot:%') and day <= $5::date`,
      [LOCAL_CREDIT_TENANT, owner, BUILDER_BUCKET, monthly ? utcMonthStart(day) : day, day]),
      db.query("select count(*)::int as n, min(created_at) as oldest from end_user_v2_runs where end_user=$1", [owner]),
      db.query("select count(*)::int as n from bot_credit_out where subject=$1 and day=$2::date", [owner, day]),
    ]), USAGE_WAIT_MS);
    const bucket = user.today.buckets.find(b => b.bucket === BUILDER_BUCKET);
    if (!bucket) throw new Error("Missing builder credit bucket");
    const pool = bucket.pool?.key === MONTHLY_POOL_KEY ? bucket.pool : user.today.pools?.find(p => p.key === MONTHLY_POOL_KEY);
    const totals = spend.rows[0];
    const allowance = monthly ? pool?.allowance ?? bucket.allowance : bucket.allowance;
    const founder = isFounder(owner);
    const tier = monthly && !founder && allowance === 0 ? await activeOwnerTier(db, owner, new Date(now)) : "free";
    const lots: HelpCreditLot[] = lotsOf(user).map(lot => ({
      kind: !lot.expiresAt ? "bought" : PLAN_LOT_KEY.test(lot.key ?? "") ? "plan" : /^(entry:|lot:)?welcome:/.test(lot.key ?? "") ? "welcome" : "expiring",
      credits: lot.remaining / CREDIT_MICRO_USD, expiresAt: lot.expiresAt ? new Date(lot.expiresAt).toISOString() : null,
    }));
    return {
      ...(monthly ? { period: "month" as const } : {}), founder, planReplacedFree: tier !== "free", ...(tier !== "free" ? { tier } : {}),
      dailyUsd: allowance / 1e6, spentUsd: (monthly ? pool?.allowanceSpent ?? Number(totals.period_free) : bucket.allowanceSpent) / 1e6,
      allowanceLeftUsd: (pool?.allowanceLeft ?? bucket.allowanceLeft) / 1e6,
      paidSpentUsd: (Number(totals.builder_paid) + Number(totals.bots_paid)) / 1e6,
      builderPaidUsd: Number(totals.builder_paid) / 1e6, botsPaidUsd: Number(totals.bots_paid) / 1e6,
      allTimeFreeUsd: Number(totals.all_free) / 1e6, allTimePaidUsd: Number(totals.all_paid) / 1e6,
      balanceCredits: user.balance / CREDIT_MICRO_USD, lots,
      inFlightRuns: { count: runs.rows[0].n, oldestAt: iso(runs.rows[0].oldest) }, botsOutOfCredit: out.rows[0].n,
    };
  }

  private async briefs(owner: string, bot?: string): Promise<HelpBrief[]> {
    const { rows } = await this.config.db.query(`
      select bot, id, status, state, created_at, error, released_version from manager_briefs
      where ${bot ? "bot=$1" : "bot=any(array(select bot from app_bots where owner=$1))"}
      order by created_at desc, id desc limit 3`, [bot ?? owner]);
    return rows.map(b => ({ bot: b.bot, id: b.id, status: b.status, state: b.state, at: iso(b.created_at)!,
      error: detail(b.error), releasedVersion: b.released_version }));
  }

  private async heals(bot: string): Promise<HelpHeal[]> {
    const { rows } = await this.config.db.query(`select id, state, started_at, reason, summary from heal_attempts
      where bot=$1 and started_at > now()-interval '7 days' order by started_at desc, id desc limit 3`, [bot]);
    return rows.map(h => ({ id: String(h.id), state: h.state, at: iso(h.started_at)!, reason: detail(h.reason), summary: detail(h.summary) }));
  }

  private async signals(owner: string, bot?: string): Promise<HelpSignal[]> {
    const read = async (subject: string, kinds: string[]) => {
      const { rows } = await this.config.db.query(`select distinct on (kind) kind, at, detail, count(*) over (partition by kind)::int as n
        from ops_events where kind=any($1::text[]) and subject=$2 and at > now()-interval '7 days'
        order by kind, at desc, id desc`, [kinds, subject]);
      return rows.map(s => ({ kind: s.kind, count: s.n, lastAt: iso(s.at)!, detail: formatSignalDetail(s.kind, s.detail) }));
    };
    const [userSignals, botSignals] = await Promise.all([
      read(owner, ["builder_budget", "paywall_shown", "paywall_buy", "app_error", "v2_run_abandoned"]),
      bot ? read(bot, ["sqlite_cap_observed"]) : [],
    ]);
    return [...userSignals, ...botSignals];
  }

  /** The user's last five reports and help requests, and whether the team replied to each. */
  private async reports(owner: string): Promise<NonNullable<HelpContext["reports"]>> {
    const { rows } = await this.config.db.query(`
      select r.id, r.kind, r.summary, r.created_at, exists (select 1 from team_messages m where m.report = r.id) as replied
      from issue_reports r where r.owner = $1 and r.kind in ('bug', 'feedback', 'help') order by r.created_at desc, r.id desc limit 5`, [owner]);
    return rows.map(row => ({ id: row.id, kind: row.kind, summary: row.summary, at: iso(row.created_at)!, replied: row.replied }));
  }
}

/** A stored request, as its call answers, and whether an email of it is still to send. */
interface Replay { sent: HelpSent; unsent: boolean }

/** A request claimed for its emails: what they say, which went already, and the tries so far (this one too). */
type Claimed = HelpRow & { emailed_at: Date | null; confirm_emailed_at: Date | null; email_attempts: number };

/**
 * The request this user stored with `input.requestId` already, if any. One that asked something else (its topic, bot,
 * blocking or description) is refused: the page sends a changed request with a new requestId.
 */
async function replayOf(db: Db | Sql, owner: string, input: HelpInput): Promise<Replay | null> {
  const { rows: [row] } = await db.query(`select id, reply_email, details, context, ${UNSENT_SQL} as unsent from issue_reports where owner = $1 and client_key = $2`, [owner, input.requestId]);
  if (!row) return null;
  const asked = row.context as Partial<HelpContext>;
  const same = asked.topic === input.topic && asked.blocking === input.blocking && (asked.botId ?? null) === input.botId
    && redactOpsTokens(row.details ?? "") === redactOpsTokens(input.description.trim());
  if (!same) throw new ApiError(409, "request_changed", "This request changed since it was sent. Send it again as a new request.");
  return { sent: { id: row.id, replyEmail: row.reply_email, created: false }, unsent: row.unsent };
}

/** 429 when the user sent HELP_PER_HOUR in the last hour, until the oldest of them is an hour old. */
async function underLimit(db: Db | Sql, owner: string) {
  const { rows: [recent] } = await db.query(`
    select count(*)::int as n, extract(epoch from min(created_at) + interval '1 hour' - now()) as wait
    from issue_reports where owner = $1 and kind = 'help' and created_at > now() - interval '1 hour'`, [owner]);
  if (recent.n < HELP_PER_HOUR) return;
  const wait = Number(recent.wait);
  limitHit("help_requests", null, owner, HELP_PER_HOUR);
  throw tooMany("help_rate_limited", `You've sent a lot of requests in the last hour. Try again in ${Math.max(1, Math.ceil(wait / 60))} min, or ask in the camelAI Discord.`, wait);
}

/** Hide bot tokens and private editor invites in the context attached to the request. */
const redactContext = (context: HelpContext): HelpContext => JSON.parse(redactOpsTokens(JSON.stringify(context)));

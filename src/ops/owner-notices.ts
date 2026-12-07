import { lockOwnerNotice } from "../app/transfer-schema.ts";
import { FREE_TIER } from "../shared/free-tier.ts";
import { TIER_LIMITS, parseRolloutMode, tierCapacityEnforced, tierRank, type PlanTier, type TierRolloutMode } from "../shared/tiers.ts";
import { FOUNDER_IDS, isFounder } from "../app/founders.ts";
import { LOCAL_CREDIT_TENANT, FOUNDERS_AI_USD, utcMonthStart } from "../app/local-end-user-credits.ts";
import { OPS_MCP_USERS } from "./mcp.ts";
import { activeOwnerTier, dailyAllowanceSql, hasPurchasesSchema, monthlyAllowanceSql, monthlyCoveredSql } from "../app/creator-sql.ts";
import { REFERRAL_COPY } from "../shared/referral-copy.ts";
import { notAddedChannel } from "../discord/manage.ts";
import { escapeMarkdown } from "../discord/index.ts";
import { pauseFailingSchedules } from "./schedule-pauses.ts";
import { failureSignature } from "./failure-signature.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import { EFFECTIVE_EMAIL_SQL } from "../api/contact-email.ts";
import type { Mailer } from "../api/issue-reports.ts";
import { appHealth } from "../api/apps.ts";
import { camelBotsFrom } from "../api/mail.ts";
import { COLORS, button, callout, embed, heading, join, link, paragraph, statusPill, steps, strong, subheading, userEmail, type Content, type EmbedField } from "../api/user-email.ts";
import { BREAKER_DEFAULTS, stoppedActions, tripReason, type BreakerTrip } from "../discord/breaker.ts";
import { DM_CHATS_SQL } from "../discord/pg-directory.ts";
import { DiscordApiError, finalDmRefusal, type DiscordRest } from "../discord/rest.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import { clip } from "./events.ts";
import type { FirstUserNotices, PlannedTip } from "./first-user-notices.ts";
import { ownerBuyRow, premiumRefused, storeUrl, type PaidCredits } from "../app/credit-skus.ts";
import { readChangelog, type ChangelogEntry } from "../templates/changelog.ts";
import type { UpdateRow } from "../templates/update.ts";
import { creditsPageUrl, type CreditLedger } from "../app/credit-ledger.ts";

/**
 * Telling owners their own app's bot went offline (docs/operations/owner-notices.md). Every few minutes, on whichever
 * node holds the `ops:owner-notices` lease: an own app that runs a bot and is down (its token reset: needs_token; turned
 * off: disabled; its gateway offline or reconnecting) is an incident (app_incidents) until it is ready and connected
 * again. One deleted on Discord isn't: its owner deleted it, and the bot's page says to remove it (its incident, if
 * one was open, closes quietly). Once one has lasted `downMin`, its owner is told once: a DM from the shared camel app, and an email when we
 * have a verified address (their effective email: one they added and confirmed, else Discord's). When it recovers, whoever was told hears it's back. Every attempt is in owner_notices.
 *
 * Sending is on unless `send` is false (OWNER_NOTICES=off): off, incidents are still kept, and `plan` lists who would be
 * told now, by which channel (the operator API's /ops/notices; scripts/ops.ts notices).
 */
export const NOTICES_ACTOR = "ops:owner-notices";

/**
 * Owner notices' settings from the environment (src/app/main.ts): OWNER_NOTICES=off sends none; OWNER_TIPS=off sends
 * no first-real-users tips (src/ops/first-user-notices.ts), and the problem notices go on. MCP_WIN_BACK=on sends the
 * win-back to people who connected an MCP app and left (off until its words are approved).
 */
export const ownerNoticesFromEnv = (env: Record<string, string | undefined>) => ({ send: env.OWNER_NOTICES !== "off", tips: env.OWNER_TIPS !== "off", winBack: env.MCP_WIN_BACK === "on" });

/** Time left: rounded-up minutes, then rounded hours, then (from 48 hours) rounded days. */
function creditTime(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) {
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  if (ms < 48 * 3_600_000) {
    const hours = Math.round(ms / 3_600_000);
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  const days = Math.round(ms / 86_400_000);
  return `${days} ${days === 1 ? "day" : "days"}`;
}

export function formatUtcDate(ms: number): string {
  return new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(ms));
}

export function nextUtcMonthStartMs(now: number): number {
  const at = new Date(now);
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1);
}

export function creditsLowNotice(balance: number, runsOutAt: string, resetsAt: string, now = Date.now(),
  { monthly = false, freeAi = true, planRenewsAt }: { monthly?: boolean; freeAi?: boolean; planRenewsAt?: string | null } = {}): string {
  let text = `Your credits are running low. You have ${balance.toLocaleString("en-US")} left, and at this pace they run out in about ${creditTime(Date.parse(runsOutAt) - now)}.`;
  if (!monthly || freeAi) {
    const reset = Date.parse(resetsAt);
    const when = monthly && reset - now >= 86_400_000 ? `on ${formatUtcDate(reset)}` : `in ${creditTime(reset - now)}`;
    text += ` Free AI resets ${when}.`;
  } else if (planRenewsAt) {
    text += ` Your plan renews on ${formatUtcDate(Date.parse(planRenewsAt))}.`;
  }
  return `${text}\nTurn these DMs off in Settings > Notifications.`;
}

function lastCreditLowNotice(sql: Db | Sql, owner: string) {
  return sql.query<{ at: Date; cleared_at: Date | null }>(`select n.at, c.cleared_at from credit_low_notices n
    left join credit_low_checks c using (user_id) where n.user_id = $1 order by n.at desc limit 1`, [owner]).then(result => result.rows[0]);
}

export const NOTICE_LIMITS = Object.freeze({
  /** How long an app is down before its owner is told. */
  downMin: 10,
  /** Failed attempts per incident, kind and channel before giving up. */
  attempts: 3,
  /** An owner told their app went offline isn't told again about that app (a new incident) for this long. */
  quietHours: 6,
  /** Servers of camel's looked at for one owner when checking whether camel can DM them. */
  dmGuilds: 100,
});

export type DownReason = "needs_token" | "disabled" | "offline";
export type Channel = "dm" | "email";

/** An own app that runs a bot and is down now. */
export interface DownApp {
  app: string;
  appName: string;
  bot: string;
  botName: string;
  owner: string;
  reason: DownReason;
  since: Date;
  /** The gateway's reason, in words, when offline. */
  detail: string | null;
}

/** Every own app that runs a bot and is down now, and since when. */
export async function downApps(db: Db): Promise<DownApp[]> {
  const { rows } = await db.query(`
    select a.application_id, a.name, a.owner, a.status, a.updated_at, a.gateway_state, a.gateway_detail, a.gateway_since, d.bot, d.name as bot_name
    from discord_apps a join discord_bots d on d.app = a.application_id
    where a.status <> 'deleted' and (a.status <> 'ready' or a.gateway_state in ('offline', 'reconnecting'))`);
  return rows.map(row => {
    const reason: DownReason = row.status === "needs_token" ? "needs_token" : row.status === "disabled" ? "disabled" : "offline";
    return {
      app: row.application_id, appName: row.name, bot: row.bot, botName: row.bot_name, owner: row.owner, reason,
      since: reason === "offline" ? row.gateway_since ?? row.updated_at : row.updated_at,
      detail: reason === "offline" ? row.gateway_detail ?? null : null,
    };
  });
}

/** The link to an app's Bot page in the developer portal, where its token is reset. */
export const portalUrl = (app: string) => `https://discord.com/developers/applications/${app}/bot`;
/** The bot's page on camel bots with its token card open (web/src/router.tsx: `fix=token`). */
export const tokenPageUrl = (publicUrl: string, bot: string) => new URL(`/bots/${bot}?fix=token`, publicUrl).toString();
export const settingsLink = (publicUrl: string, bot: string) => new URL(`/bots/${encodeURIComponent(bot)}?tab=settings`, publicUrl).toString();

export function publicAddNotice(bot: { id: string; name: string }, server: string, members: number | null, publicUrl: string): Notice {
  const text = `${bot.name} was added to ${server} (${members === null ? "unknown" : members.toLocaleString("en-US")} members). See where it's used in its Settings.`;
  const href = settingsLink(publicUrl, bot.id);
  return { subject: `${bot.name} was added to ${server}`, text: `${escapeMarkdown(bot.name)} was added to ${escapeMarkdown(server)} (${members === null ? "unknown" : members.toLocaleString("en-US")} members). See where it's used in its Settings.\n${href}`,
    html: userEmail({ title: `${bot.name} was added to ${server}`, preheader: text, publicUrl,
      body: [paragraph(text), button("Settings", href)], footer: noticeFooter(bot.name, publicUrl) }) };
}


/** A notice: the same text for a DM and an email, the email's subject, and its HTML (src/api/user-email.ts). */
export interface Notice { subject: string; text: string; html: string }

/**
 * The opt-out every notice names: the account menu's "Tell me when a bot has a problem". It is users.notify_offline
 * (`notifyOffline` in /api/me), named from when it covered going offline only; it covers the moderation breaker's and
 * Missing Permissions notices too.
 */
export const OPT_OUT = "Tell me when a bot has a problem";

/** The email's footer under every notice: why they got it, and how to stop it. */
const noticeFooter = (botName: string, publicUrl: string): Content[] => [
  `You get this because you run @${botName} on camel bots.`,
  join("To stop these messages, open ", link(publicUrl, "camel bots"), `, click your avatar, and turn off \u201c${OPT_OUT}\u201d.`),
];
/** The bot's Discord app and how it is: an offline or back-online notice's embed (the headline names the bot). */
const appFields = (appName: string, status: string): EmbedField[] => [{ name: "Discord app", value: appName }, { name: "Status", value: status }];

/** What the owner is told when the app went down: one text for a DM and an email (the email adds a subject and HTML). */
export function offlineNotice(down: Pick<DownApp, "app" | "appName" | "bot" | "botName" | "reason" | "detail">, publicUrl: string): Notice {
  const page = new URL(`/bots/${down.bot}`, publicUrl).toString();
  const footer = `You get this because you run @${down.botName} on camel bots. To stop these messages, open ${publicUrl}, click your avatar, and turn off "${OPT_OUT}".`;
  const at = `@${down.botName}`;
  const email = (subject: string, preheader: string, body: string[]) =>
    userEmail({ title: subject, preheader, publicUrl, body: [statusPill("offline"), heading(`${at} is offline`), ...body], footer: noticeFooter(down.botName, publicUrl) });
  if (down.reason === "needs_token") {
    const subject = `@${down.botName} is offline: Discord reset ${down.appName}'s token`;
    return {
      subject,
      text: [
        `Your bot @${down.botName} is offline: Discord reset the bot token of your app ${down.appName}. That usually means the token was posted somewhere Discord scans (a Discord message, a public GitHub repo, a paste site), or someone clicked Reset Token.`,
        "",
        "To bring it back:",
        `1. Reset the token and copy the new one: ${portalUrl(down.app)}`,
        `2. Paste it securely on your bot's page: ${tokenPageUrl(publicUrl, down.bot)}`,
        "",
        "Never paste your token in Discord or in a chat.",
        "",
        footer,
      ].join("\n"),
      html: email(subject, `Discord reset the bot token of ${down.appName}. Two steps bring it back.`, [
        paragraph(join("Discord reset the bot token of your app ", strong(down.appName), ". That usually means the token was posted somewhere Discord scans (a Discord message, a public GitHub repo, a paste site), or someone clicked Reset Token.")),
        embed({ color: COLORS.red, fields: [appFields(down.appName, "Needs a new token")] }, 32),
        subheading("To bring it back", 14),
        steps([
          join(link(portalUrl(down.app), "Reset the token"), " on Discord\u2019s developer site and copy the new one."),
          "Paste it securely on your bot\u2019s page.",
        ]),
        button(tokenPageUrl(publicUrl, down.bot), "Give it a new token"),
        callout(COLORS.amber, join(strong("Keep it secret."), " Never paste your token in Discord or in a chat.")),
      ]),
    };
  }
  if (down.reason === "disabled") {
    const subject = `@${down.botName} is offline: ${down.appName} is turned off`;
    return {
      subject,
      text: [
        `Your bot @${down.botName} is offline: its Discord app ${down.appName} is turned off on camel bots.`,
        `Switch it to another app on its page: ${page}`,
        "",
        footer,
      ].join("\n"),
      html: email(subject, `Its Discord app ${down.appName} is turned off on camel bots.`, [
        paragraph(join("Its Discord app ", strong(down.appName), " is turned off on camel bots. Switch it to another app on its page.")),
        embed({ color: COLORS.red, fields: [appFields(down.appName, "Turned off")] }, 32),
        button(page, `Open ${down.botName}`),
      ]),
    };
  }
  const subject = `@${down.botName} is offline`;
  return {
    subject,
    text: [
      `Your bot @${down.botName} has been offline for a while: its Discord app ${down.appName} can't connect to Discord${down.detail ? ` (${down.detail})` : ""}. camel bots keeps reconnecting it.`,
      `Its page says what's wrong and what to do: ${page}`,
      "",
      footer,
    ].join("\n"),
    html: email(subject, `Its Discord app ${down.appName} can't connect to Discord. camel bots keeps reconnecting it.`, [
      paragraph(join("It has been offline for a while: its Discord app ", strong(down.appName), " can\u2019t connect to Discord. camel bots keeps reconnecting it.")),
      embed({ color: COLORS.red, fields: [appFields(down.appName, "Can\u2019t connect"), ...(down.detail ? [[{ name: "What Discord said", value: down.detail }]] : [])] }, 32),
      paragraph("Its page says what\u2019s wrong and what to do."),
      button(page, `Open ${down.botName}`),
    ]),
  };
}

/** What whoever was told hears once it's back. The email's button opens the bot's page. */
export function recoveredNotice(down: { bot: string; botName: string; appName: string }, publicUrl: string): Notice {
  const subject = `@${down.botName} is back online`;
  const page = new URL(`/bots/${down.bot}`, publicUrl).toString();
  return {
    subject,
    text: `Your bot @${down.botName} is back online (${down.appName}). Nothing more to do.\n\nTo stop these messages, open ${publicUrl}, click your avatar, and turn off "${OPT_OUT}".`,
    html: userEmail({
      title: subject, preheader: `It's connected to Discord again through ${down.appName}. Nothing more to do.`, publicUrl,
      body: [
        statusPill("online"),
        heading(`@${down.botName} is back online`),
        paragraph(join("It\u2019s connected to Discord again through its app ", strong(down.appName), ". Nothing more to do.")),
        embed({ color: COLORS.green, fields: [appFields(down.appName, "Online")] }, 32),
        button(page, `Open ${down.botName}`),
      ],
      footer: noticeFooter(down.botName, publicUrl),
    }),
  };
}

/**
 * What the owner of a bot whose moderation breaker tripped is told (src/discord/breaker.ts): once per trip, by DM and
 * email, one try each (moderation_breakers.notified_at and notice).
 */
export function breakerNotice(bot: { id: string; name: string }, trip: Pick<BreakerTrip, "kind" | "max" | "until" | "linkOff" | "scope">, publicUrl: string, windowMin = BREAKER_DEFAULTS.windowMin): Notice {
  const until = `${trip.until.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const subject = `@${bot.name}: its ${stoppedActions(!!trip.scope)} are stopped until ${until}`;
  const page = new URL(`/bots/${bot.id}`, publicUrl).toString();
  const linkOff = "Its link anyone can post is off now. You can turn it on again on its Share tab.";
  const capital = (words: string) => `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
  return {
    subject,
    text: [
      `Your bot @${bot.name} went past camel bots' limit: ${tripReason(trip, windowMin)}. Its ${stoppedActions(!!trip.scope)} are refused until ${until}. Everything else it does still works.`,
      "",
      ...(trip.linkOff ? [linkOff, ""] : []),
      ...(trip.scope ? ["This stop applies only in the server that tripped it.", ""] : []),
      `If a command or a loop went wrong, its logs show each action: ${page} (camel-builder can fix it). If you meant it, it works again after that time.`,
      "",
      `You get this because you run @${bot.name} on camel bots. To stop these messages, open ${publicUrl}, click your avatar, and turn off "${OPT_OUT}".`,
    ].join("\n"),
    html: userEmail({
      title: subject, preheader: `Its ${stoppedActions(!!trip.scope)} are refused until ${until}. Everything else it does still works.`, publicUrl,
      body: [
        statusPill("stopped"),
        ...(trip.linkOff ? [paragraph(linkOff)] : []),
        ...(trip.scope ? [paragraph("This stop applies only in the server that tripped it.")] : []),
        heading(`@${bot.name} went past its limit`),
        paragraph("camel bots paused some of its actions to protect your server from a runaway bot. Everything else it does still works."),
        embed({
          color: COLORS.amber,
          fields: [
            [{ name: "Why", value: capital(tripReason(trip, windowMin)) }],
            [{ name: `Refused until ${until}`, value: capital(stoppedActions(!!trip.scope)) }],
          ],
        }, 32),
        paragraph("If a command or a loop went wrong, its logs show each action, and camel-builder can fix it. If you meant it, it works again after that time."),
        button(page, `See ${bot.name}\u2019s logs`),
      ],
      footer: noticeFooter(bot.name, publicUrl),
    }),
  };
}

/**
 * When a bot's sends refused for Missing Permissions (Discord's 50013; the watcher's missing_permissions) are worth
 * telling its owner, and how often: like an app down, it must have lasted (`failures` in `windowMin`, the first
 * `persistMin` ago at least), and an owner hears about one bot at most once in `quietHours`, and about one channel at
 * most once in `channelDays`.
 */
export const PERMISSION_LIMITS = Object.freeze({
  windowMin: 60,
  failures: 3,
  persistMin: NOTICE_LIMITS.downMin,
  quietHours: NOTICE_LIMITS.quietHours,
  channelDays: 7,
  /** Channels named in one notice. */
  channels: 3,
  /**
   * A bot trying a channel it isn't added to: told from the first try in the last day. It won't pass by itself, as a
   * permission can, and a schedule that runs hourly or daily never had 3 in an hour.
   */
  notAddedWindowMin: 24 * 60,
});

/** One channel a bot's sends were refused in: its name and server's when known, and what it lacks there when known. */
export interface RefusedChannel {
  id: string;
  name: string | null;
  guildName: string | null;
  permission: string | null;
  refused: number;
}

/** A bot whose sends Discord refused for Missing Permissions lately, and where. */
export interface PermissionProblem {
  bot: string;
  botName: string;
  owner: string;
  /** Its own app's name (its role's); null on the shared camel app, whose role is camelBot. */
  appName: string | null;
  refused: number;
  firstAt: Date;
  lastAt: Date;
  /** Most refused first. */
  channels: RefusedChannel[];
  releasedAt?: Date;
}

/**
 * What a 50013 was for, from the call in Discord's error ("Discord POST /channels/N/messages failed: 403 (50013)
 * Missing Permissions"): the channel, and the permission that call needs, by the name Discord's channel settings show.
 */
export function refusedCall(error: string): { channel: string | null; permission: string | null } {
  const call = /Discord (?:\w+ )?(GET|POST|PUT|PATCH|DELETE) (\/\S+) failed/.exec(error);
  if (!call) return { channel: null, permission: /lacks the (.{1,60}?) permission/.exec(error)?.[1] ?? null };
  const [, method, route] = call;
  const channel = /^\/channels\/(\d{17,20})\//.exec(route)?.[1] ?? null;
  const permission = /\/reactions\//.test(route) ? "Add Reactions"
    : /\/threads(?:\/|$)/.test(route) ? "Create Public Threads"
    : /^\/channels\/\d+\/messages$/.test(route) && method === "POST" ? "Send Messages"
    : /^\/channels\/\d+\/messages(?:\/\d+|\/bulk-delete)$/.test(route) && (method === "DELETE" || method === "POST") ? "Manage Messages"
    : /^\/channels\/\d+\/pins\//.test(route) ? "Pin Messages"
    : null;
  return { channel, permission };
}

/** Bots whose sends were refused for Missing Permissions in the last `windowMin` (unpaused bots that have an owner), most refused first. */
export async function permissionProblems(db: Db, kind: "missing_permissions" | "not_added" = "missing_permissions"): Promise<PermissionProblem[]> {
  const windowMin = kind === "not_added" ? PERMISSION_LIMITS.notAddedWindowMin : PERMISSION_LIMITS.windowMin;
  const { rows } = await db.query(`
    select e.bot, d.name as bot_name, b.owner, a.name as app_name, e.channel, e.error, e.at, r.released_at
    from bot_events e join discord_bots d using (bot) join app_bots b using (bot) left join discord_apps a on a.application_id = d.app left join bot_releases r on r.bot = e.bot
    where e.at > now() - make_interval(mins => $1) and not e.ok and e.error like $2 and not b.paused
      and ($3 = 'missing_permissions' or (r.version = e.version and e.at >= r.released_at))
    order by e.id desc limit 5000`, [windowMin, kind === "not_added" ? "%isn't added to channel %" : "%(50013) Missing Permissions%", kind]);
  const bots = new Map<string, PermissionProblem>();
  for (const row of rows) {
    const tried = kind === "not_added" ? notAddedChannel(row.error) : null;
    if (kind === "not_added" && !tried) continue;
    const call = tried ? { channel: tried.channel, permission: null } : refusedCall(row.error);
    const problem: PermissionProblem = bots.get(row.bot) ?? { bot: row.bot, botName: row.bot_name, owner: row.owner, appName: row.app_name ?? null, refused: 0, firstAt: row.at, lastAt: row.at, channels: [], ...(row.released_at ? { releasedAt: row.released_at } : {}) };
    bots.set(row.bot, problem);
    problem.refused++;
    if (row.at < problem.firstAt) problem.firstAt = row.at;
    if (row.at > problem.lastAt) problem.lastAt = row.at;
    const id = call.channel ?? row.channel;
    if (!id) continue;
    const channel = problem.channels.find(entry => entry.id === id);
    if (channel) { channel.refused++; channel.permission ??= call.permission; }
    else problem.channels.push({ id, name: tried?.name ?? null, guildName: null, permission: call.permission, refused: 1 });
  }
  const ids = [...bots.values()].flatMap(problem => problem.channels.map(channel => channel.id));
  const { rows: names } = ids.length
    ? await db.query("select c.channel, c.name, c.guild, g.name as guild_name from bot_channels c left join discord_guilds g on g.guild = c.guild where c.channel = any($1)", [ids])
    : { rows: [] as Array<Record<string, any>> };
  for (const problem of bots.values()) {
    for (const channel of problem.channels) {
      const known = names.find(row => row.channel === channel.id);
      if (known) Object.assign(channel, { name: known.name ?? channel.name, guildName: known.guild_name ?? null });
    }
    if (kind === "not_added") {
      const { rows: bindings } = await db.query("select guild, channels, all_channels from discord_bindings where bot = $1", [problem.bot]);
      problem.channels = problem.channels.filter(channel => !bindings.some(binding => binding.channels.includes(channel.id)
        || (binding.all_channels && names.some(known => known.channel === channel.id && known.guild === binding.guild))));
    }
    problem.channels.sort((a, b) => b.refused - a.refused);
  }
  return [...bots.values()].filter(problem => kind !== "not_added" || problem.channels.length).sort((a, b) => b.refused - a.refused || a.bot.localeCompare(b.bot));
}

/** The same persisted placement/not_added failures the host reports to the bot's owner. */
export const notAddedProblems = (db: Db) => permissionProblems(db, "not_added");

export function notAddedNotice(problem: Pick<PermissionProblem, "bot" | "botName" | "channels">, publicUrl: string): Notice {
  const where = problem.channels.slice(0, PERMISSION_LIMITS.channels).map(channel => channel.name ? `#${channel.name}` : `channel ${channel.id}`).join(", ");
  const subject = `Add @${problem.botName} to ${where}`;
  const words = `Your bot @${problem.botName} tried to post in ${where}, but it isn't added there. Add it to that channel, or ask camel-builder to post in one of its own channels.`;
  const url = new URL(`/bots/${problem.bot}/add`, publicUrl).toString();
  return problemNotice(subject, words, problem.botName, url, "Add to channel", publicUrl);
}

export function schedulePauseNotice(problem: { bot: string; botName: string; name: string; signature: string; failures: number }, publicUrl: string): Notice {
  const subject = `@${problem.botName}: schedule ${problem.name} is paused`;
  const words = `Your bot @${problem.botName}'s schedule “${problem.name}” failed ${problem.failures} times in a day with “${failureSignature(problem.signature)}” and had no successful runs, so we paused that schedule. Your bot's other features keep working. Resume it on its page, or ask camel-builder to fix it. A new release resumes it too.`;
  const url = new URL(`/bots/${problem.bot}?fix=schedules`, publicUrl).toString();
  return problemNotice(subject, words, problem.botName, url, "Resume", publicUrl);
}

/** A bot's one-time alarms that never ran (Schedules.claimDue): how many, and up to 3 by name. */
export function droppedAlarmsNotice(problem: { bot: string; botName: string; names: string[] }, publicUrl: string): Notice {
  const count = problem.names.length;
  const alarms = count === 1 ? "1 alarm" : `${count} alarms`;
  const shown = problem.names.slice(0, 3).map(name => name.slice(0, 40)).join(", ");
  const subject = `@${problem.botName}: ${alarms} didn't run`;
  const words = `Your bot @${problem.botName} had ${count === 1 ? "1 one-time alarm" : `${count} one-time alarms`} that never ran (${shown}${count > 3 ? ", and more" : ""}), so ${count === 1 ? "it's" : "they're"} gone. ` +
    `This can happen when the bot is too busy to reach them, with its events queued for over an hour. Set ${count === 1 ? "it" : "them"} again, or ask camel-builder to make the bot do less in each event.`;
  return problemNotice(subject, words, problem.botName, new URL(`/bots/${problem.bot}`, publicUrl).toString(), "Open bot", publicUrl);
}

export const BOT_CAPACITY_WARNING = "bot_capacity_warning";
export const BOT_CAPACITY_LIMIT = "bot_capacity_limit";
type CapacityKind = typeof BOT_CAPACITY_WARNING | typeof BOT_CAPACITY_LIMIT;
type CapacityCap = "daily_write" | "daily_read" | "event_read" | "storage_bytes";
const CAPACITY_DAY = "coalesce(e.detail->>'day', to_char(e.at at time zone 'utc', 'YYYY-MM-DD'))";

const count = (n: number) => Math.round(n).toLocaleString("en-US");
const megabytes = (bytes: number) => `${count(bytes / (1024 * 1024))} MB`;

/** What the bot used against the cap, in words, when the observation recorded it. */
export function capacityUsage(cap: CapacityCap, tier: PlanTier, value?: number, limit?: number): string {
  if (!value || !limit) return "";
  const plan = TIER_LIMITS[tier].name;
  switch (cap) {
    case "daily_write": return `Today it saved ${count(value)} changes to its database; ${plan} allows ${count(limit)} a day.`;
    case "daily_read": return `Today it looked through ${count(value)} database records; ${plan} allows ${count(limit)} a day.`;
    case "event_read": return `One action looked through ${count(value)} database records; ${plan} allows ${count(limit)} in one action.`;
    case "storage_bytes": return `Its database holds ${megabytes(value)}; ${plan} allows ${megabytes(limit)}.`;
  }
}

export function botCapacityNotice(input: {
  bot: string; botName: string; cap: CapacityCap; level: "warning" | "limit"; tier: PlanTier; enforced?: boolean;
  /** The usage the observation recorded, and the cap. */
  value?: number; limit?: number;
}, publicUrl: string): Notice {
  const storage = input.cap === "storage_bytes";
  const perEvent = input.cap === "event_read";
  const warning = input.level === "warning";
  const plans = creditsPageUrl(publicUrl);
  const upgrade = {
    free: storage ? "Upgrade to camelBot Plus for 4× storage capacity." : "Upgrade to camelBot Plus for 5× capacity.",
    plus: storage ? "Upgrade to camelBot Pro for 4× storage capacity." : "Upgrade to camelBot Pro for up to 5× more capacity.",
    pro: "Ask camel-builder to optimize how your bot stores and reads data.",
  }[input.tier];
  const usage = capacityUsage(input.cap, input.tier, input.value, input.limit);
  const activity = storage ? "database storage capacity" : perEvent ? "per-event activity capacity" : "daily activity capacity";
  const capacity = storage ? activity : activity.replace("activity", "database activity");
  const bot = `@${input.botName}`;
  const subject = perEvent
    ? `${bot} ${warning ? "is nearing" : "hit"} its ${activity}`
    : `${bot} reached ${warning ? "80% of " : ""}its ${activity}`;
  const reached = `Your bot ${bot} reached ${warning ? 80 : 100}% of its ${capacity} (${TIER_LIMITS[input.tier].capacityLabel})`;
  const used = usage ? ` ${usage}` : "";
  let words = input.enforced ? `${reached}.${used} ${upgrade}` : `${reached}.${used}`;
  if (!warning && input.enforced) {
    const consequence = storage ? "new saves are paused until space is freed or capacity increases"
      : perEvent ? "a heavy action could not finish" : "new database actions are paused until midnight UTC";
    const kept = input.cap === "daily_write" ? " Everything it saved is kept, and it can still read it." : input.cap === "daily_read" ? " Everything it saved is kept." : "";
    words = `${reached}, so ${consequence}.${used}${kept} ${upgrade}`;
  } else if (!storage && !perEvent) {
    words += " It resets at midnight UTC.";
  }
  return problemNotice(subject, words, input.botName, new URL(`/bots/${input.bot}`, publicUrl).toString(), "Open bot", publicUrl,
    input.enforced && input.tier !== "pro" ? { url: plans, action: "See plans" } : undefined);
}

/** One free-AI notice per owner and allowance period, claimed under the owner's lock. */
export const FREE_AI_USED = "free_ai_used";

export const freeAiWords = (credits: number, time: string) =>
  credits > 0 ? "They're on your credits now."
    : `AI replies are off until it comes back in ${time}, or until you buy credits.`;

export function freeAiNotice(credits: number, store: string, publicUrl: string, referrals = false, now = Date.now(), options?: { monthly?: boolean }): Notice & { dm: string; plainDm: string } {
  const minutes = Math.max(1, Math.ceil((86_400_000 - now % 86_400_000) / 60_000));
  const time = minutes >= 60 ? `${Math.ceil(minutes / 60)}h` : `${minutes}m`;
  const title = options?.monthly ? "Your free AI for this month is used up." : "Your bots used today's free AI.";
  const words = !options?.monthly ? freeAiWords(credits, time) : credits > 0
    ? "Your bots and camel-builder are using your credits now."
    : `AI replies are off until your monthly allowance resets on ${formatUtcDate(nextUtcMonthStartMs(now))}, or until you buy credits.`;
  const invite = referrals ? `\n\n${REFERRAL_COPY.dayUsed}` : "";
  const stop = `To stop these messages, open ${publicUrl}, click your avatar, and turn off "${OPT_OUT}".`;
  const ledger = `Your credits and what used them: ${creditsPageUrl(publicUrl)}`;
  const first = `**${title}**\n${words}`;
  return {
    subject: title,
    text: `${first}\n\nBuy credits: ${store}\n${ledger}\n\n${stop}`,
    html: userEmail({ title, preheader: words, publicUrl, body: [heading(title), paragraph(words), button(store, "Buy credits")], footer: noticeFooter("your bots", publicUrl) }),
    dm: `${first}${invite}\n\n${ledger}\n\n${stop}`,
    plainDm: `${first}${invite}\n\nBuy credits: ${store}\n${ledger}\n\n${stop}`,
  };
}

export type TemplateUpdateNoticeKind = "applied" | "blocked" | "held" | "manifest-changed" | "draft-waiting" | "failed" | "too-big";

export function templateUpdateNotice(update: {
  kind: TemplateUpdateNoticeKind; bot: string; botName: string; fixes: ChangelogEntry[];
  files: string[]; from: number | null; to: number | null;
  /** "too-big": the limit the update would take the bot past (src/templates/fit.ts). */
  limit?: "size" | "forms";
}, publicUrl: string): Notice {
  const { kind, botName: bot, from, to } = update;
  const sum = [...update.fixes].sort((a, b) => Number(b.kind === "safety") - Number(a.kind === "safety")).map(fix => fix.summary).join(" ");
  const files = update.files.slice(0, 3).join(", ") + (update.files.length > 3 ? ` and ${update.files.length - 3} more` : "");
  const subject = kind === "applied" ? `@${bot} got a safety fix` : kind === "failed" ? `We couldn't update @${bot}`
    : kind === "draft-waiting" ? `A safety fix is ready for @${bot}` : `A safety fix is waiting for @${bot}`;
  const words = kind === "applied"
    ? `We updated your bot @${bot} with a safety fix. ${sum} We only changed parts of the bot you hadn't edited, checked the new version, and it is live now (version ${to}). If anything looks wrong, ask camel-builder to “undo the update on @${bot}” and it goes back to version ${from}.`
    : kind === "blocked"
      ? `There is a safety fix for your bot @${bot}. ${sum} We didn't apply it, because you've changed ${files}. We never overwrite your edits. Ask camel-builder to “update @${bot}” to see exactly what changes and merge it with your edits.`
      : kind === "held" || kind === "manifest-changed"
        ? `There is a safety fix for your bot @${bot}. ${sum} ${kind === "manifest-changed" ? "It changes what the bot is allowed to do, so we didn't apply it by ourselves." : "It comes with other updates, so we didn't apply it by ourselves."} Ask camel-builder to “update @${bot}” to see everything that changes and say yes.`
        : kind === "too-big"
          ? `There is a safety fix for your bot @${bot}. ${sum} ${update.limit === "forms" ? "With it, the bot would have more forms than a bot can have" : "With it, the bot would be too big to run"}, so it's waiting. Ask camel-builder to drop a module you don't use, then “update @${bot}”.`
        : kind === "draft-waiting"
          ? `There is a safety fix for your bot @${bot}. ${sum} Your bot has work in progress (changes you haven't published, or camel-builder has it open), so we haven't touched anything. Once that's done we'll apply it, or ask camel-builder to “update @${bot}”.`
          : `We tried to update your bot @${bot} with a safety fix, but the new version didn't pass our checks, so we left your bot exactly as it was. It keeps working as before. We've noted what went wrong and will look into it.`;
  return problemNotice(subject, words, bot, new URL(`/bots/${update.bot}`, publicUrl).toString(), "Open bot", publicUrl);
}

/** Names and error text are plain words, not Discord links or HTML. */
function problemNotice(subject: string, words: string, botName: string, url: string, action: string, publicUrl: string, also?: { url: string; action: string }): Notice {
  const more = also ? `\n${also.action}: ${also.url}` : "";
  return { subject, text: `${escapeMarkdown(words)}\n\n${action}: ${url}${more}\n\nTo stop these messages, open ${publicUrl}, click your avatar, and turn off "${OPT_OUT}".`,
    html: userEmail({ title: subject, preheader: words, publicUrl, body: [heading(subject), paragraph(words), button(url, action), ...(also ? [button(also.url, also.action)] : [])], footer: noticeFooter(botName, publicUrl) }) };
}

/** Whether a problem is due a notice: enough refusals, and the first long enough ago. */
export const permissionDue = (problem: PermissionProblem, now = Date.now()) =>
  problem.refused >= PERMISSION_LIMITS.failures && now - problem.firstAt.getTime() >= PERMISSION_LIMITS.persistMin * 60_000;

/** What to allow when a message send was refused (or Discord's route said nothing more specific). */
export const SEND_ALLOW = "View Channel and Send Messages, plus Embed Links and Attach Files if the bot sends embeds or files, and Send Messages in Threads if it posts in threads";

/** What a permission's refusal stops the bot doing, for the headline. */
const BLOCKED: Record<string, string> = { "Send Messages": "post", "Add Reactions": "react", "Create Public Threads": "make threads", "Manage Messages": "delete messages", "Pin Messages": "pin messages" };

/**
 * What the owner of a bot whose sends Discord refused for Missing Permissions is told: which channels (up to
 * PERMISSION_LIMITS.channels, by name when we know it), what its role lacks there, and where to allow it. One text for a
 * DM and an email (the email adds a subject and HTML).
 */
export function permissionNotice(problem: Pick<PermissionProblem, "bot" | "botName" | "appName" | "refused" | "channels">, publicUrl: string): Notice {
  const shown = problem.channels.slice(0, PERMISSION_LIMITS.channels);
  const more = problem.channels.length - shown.length;
  const place = (channel: RefusedChannel) => channel.name ? `#${channel.name}${channel.guildName ? ` (${channel.guildName})` : ""}` : `a channel (id ${channel.id})`;
  const locations = (markdown: boolean) => shown.map(channel => place(markdown ? { ...channel, name: channel.name && escapeMarkdown(channel.name), guildName: channel.guildName && escapeMarkdown(channel.guildName) } : channel)).join(shown.length === 2 && !more ? " and " : ", ");
  const places = (markdown: boolean) => shown.length ? `${locations(markdown)}${more ? ` and ${more} more channel${more === 1 ? "" : "s"}` : ""}` : "a channel";
  const where = places(false);
  const permission = shown.find(channel => channel.permission)?.permission ?? null;
  // A message refused may lack more than Send Messages (an embed, a file, a thread): name what goes with it.
  const allow = permission === "Send Messages" || !permission ? SEND_ALLOW : `View Channel and ${permission}`;
  const verb = (permission && BLOCKED[permission]) || "post";
  const role = problem.appName ?? "camelBot";
  const page = new URL(`/bots/${problem.bot}`, publicUrl).toString();
  const at = `@${problem.botName}`;
  const first = shown[0] ? (shown[0].name ? `#${shown[0].name}` : "a channel") : "a channel";
  const subject = `${at} can't ${verb} in ${first}: it's missing a permission`;
  const needs = permission ?? "a permission it doesn't have";
  const footer = `You get this because you run ${at} on camel bots. To stop these messages, open ${publicUrl}, click your avatar, and turn off "${OPT_OUT}".`;
  return {
    subject,
    text: [
      `Your bot ${at} can't ${verb} in ${places(true)}. Discord blocked it ${problem.refused} times in the last hour (Missing Permissions): its role, ${escapeMarkdown(role)}, needs ${needs} there.`,
      "",
      "To fix it, someone who manages that server:",
      "1. Opens the channel's settings > Permissions.",
      `2. Adds the ${escapeMarkdown(role)} role (or picks it) and allows ${allow}.`,
      "Its next messages go through; nothing to change in the bot.",
      "",
      `Its page lists its recent errors: ${page}`,
      "",
      footer,
    ].join("\n"),
    html: userEmail({
      title: subject, preheader: `Discord blocked it (Missing Permissions). Allow ${permission ?? "Send Messages"} for its role, ${role}, in that channel.`, publicUrl,
      body: [
        heading(`${at} can't ${verb} in ${first}`),
        paragraph(join("Discord blocked it ", strong(`${problem.refused} times`), " in the last hour (Missing Permissions): its role, ", strong(role), `, needs ${needs.replace("'", "’")} there.`)),
        embed({ color: COLORS.amber, fields: [[{ name: "Where", value: where }, { name: "Allow", value: allow }]] }, 32),
        subheading("To fix it, someone who manages that server", 14),
        steps([
          "Opens the channel’s settings > Permissions.",
          join("Adds the ", strong(role), ` role (or picks it) and allows ${allow}.`),
        ]),
        paragraph("Its next messages go through; nothing to change in the bot."),
        button(page, `See ${problem.botName}’s errors`),
      ],
      footer: noticeFooter(problem.botName, publicUrl),
    }),
  };
}

/** What to allow for a bot's role in a channel it can't view: what it needs to hear and answer there. */
export const VIEW_ALLOW = "View Channel, Send Messages and Read Message History";

/** One channel a bot is added to that its app can't view: its name and server's when known. */
export interface HiddenChannel {
  id: string;
  name: string | null;
  guildName: string | null;
}

/**
 * A bot added to channels its app can't view (discord_hidden_channels: its gateway sent them obfuscated,
 * src/discord/visibility.ts). It hears nothing there, and can't post, while its slash commands still work.
 */
export interface HiddenProblem {
  bot: string;
  botName: string;
  owner: string;
  /** Its own app's name (its role's); null on the shared camel app, whose role is camelBot. */
  appName: string | null;
  /** When the first of them was hidden from it. */
  since: Date;
  /** Hidden longest first. */
  channels: HiddenChannel[];
}

/**
 * Bots added to channels their app can't view (the watcher's `hidden_channels`), with their owner: unpaused bots on
 * an app that is ready (one that isn't has its own notice), longest hidden first.
 */
export async function hiddenProblems(db: Db): Promise<HiddenProblem[]> {
  const { rows } = await db.query(`
    select d.bot, d.name as bot_name, b.owner, a.name as app_name, h.channel, h.since, c.name as channel_name,
      coalesce(ag.name, g2.name) as guild_name
    from discord_hidden_channels h
      join discord_bots d on coalesce(d.app, '') = h.app
      join app_bots b on b.bot = d.bot
      join discord_bindings g on g.bot = d.bot and g.guild = h.guild and h.channel = any(g.channels)
      left join discord_apps a on a.application_id = d.app
      left join bot_channels c on c.channel = h.channel
      left join app_guilds ag on ag.app = d.app and ag.guild = h.guild
      left join discord_guilds g2 on g2.guild = h.guild
    where not b.paused and (d.app is null or a.status = 'ready')
    order by h.since, h.channel`);
  const bots = new Map<string, HiddenProblem>();
  for (const row of rows) {
    const problem: HiddenProblem = bots.get(row.bot) ?? { bot: row.bot, botName: row.bot_name, owner: row.owner, appName: row.app_name ?? null, since: row.since, channels: [] };
    bots.set(row.bot, problem);
    problem.channels.push({ id: row.channel, name: row.channel_name ?? null, guildName: row.guild_name ?? null });
  }
  return [...bots.values()];
}

/** Whether a bot's hidden channels are due a notice: the first hidden `persistMin` ago at least (it lasted). */
export const hiddenDue = (problem: HiddenProblem, now = Date.now()) => now - problem.since.getTime() >= PERMISSION_LIMITS.persistMin * 60_000;

/**
 * What the owner of a bot added to channels its app can't view is told: which channels (up to
 * PERMISSION_LIMITS.channels), that it hears nothing there, and how someone who manages the server lets its role in.
 * One text for a DM and an email (the email adds a subject and HTML), like `permissionNotice`.
 */
export function hiddenNotice(problem: Pick<HiddenProblem, "bot" | "botName" | "appName" | "channels">, publicUrl: string): Notice {
  const shown = problem.channels.slice(0, PERMISSION_LIMITS.channels);
  const more = problem.channels.length - shown.length;
  const place = (channel: HiddenChannel) => `${channel.name ? `#${channel.name}` : `a channel (id ${channel.id})`}${channel.guildName ? ` (${channel.guildName})` : ""}`;
  const places = (markdown: boolean) => `${shown.map(channel => place(markdown ? { ...channel, name: channel.name && escapeMarkdown(channel.name), guildName: channel.guildName && escapeMarkdown(channel.guildName) } : channel)).join(shown.length === 2 && !more ? " and " : ", ")}${more ? ` and ${more} more channel${more === 1 ? "" : "s"}` : ""}`;
  const where = places(false);
  const many = problem.channels.length > 1;
  const role = problem.appName ?? "camelBot";
  const page = new URL(`/bots/${problem.bot}`, publicUrl).toString();
  const at = `@${problem.botName}`;
  const first = shown[0]?.name ? `#${shown[0].name}` : "a channel";
  const subject = `${at} can't see ${first}: it's a private channel`;
  const footer = `You get this because you run ${at} on camel bots. To stop these messages, open ${publicUrl}, click your avatar, and turn off "${OPT_OUT}".`;
  const them = many ? "those channels" : "that channel";
  return {
    subject,
    text: [
      `Your bot ${at} is added to ${places(true)}, but its role, ${escapeMarkdown(role)}, isn't allowed to view ${them} (${many ? "they're" : "it's"} private). So it hears nothing there and can't post there; its slash commands still work.`,
      "",
      "To fix it, someone who manages that server:",
      `1. Opens ${many ? "each" : "the"} channel's settings > Permissions.`,
      `2. Adds the ${escapeMarkdown(role)} role (or picks it) and allows ${VIEW_ALLOW}.`,
      "It hears that channel from then on; nothing to change in the bot.",
      "",
      `Or, if it shouldn't be there, take ${them} off on its page: ${page}`,
      "",
      footer,
    ].join("\n"),
    html: userEmail({
      title: subject, preheader: `Its role, ${role}, can't view ${them}, so it hears nothing there. Allow View Channel for it.`, publicUrl,
      body: [
        heading(`${at} can\u2019t see ${first}`),
        paragraph(join("It\u2019s added there, but its role, ", strong(role), `, isn\u2019t allowed to view ${them} (${many ? "they\u2019re" : "it\u2019s"} private). So it hears nothing there and can\u2019t post there; its slash commands still work.`)),
        embed({ color: COLORS.amber, fields: [[{ name: "Where", value: where }, { name: "Allow", value: VIEW_ALLOW }]] }, 32),
        subheading("To fix it, someone who manages that server", 14),
        steps([
          `Opens ${many ? "each" : "the"} channel\u2019s settings > Permissions.`,
          join("Adds the ", strong(role), ` role (or picks it) and allows ${VIEW_ALLOW}.`),
        ]),
        paragraph(`It hears that channel from then on; nothing to change in the bot. Or, if it shouldn\u2019t be there, take ${them} off on its page.`),
        button(page, `Open ${problem.botName}`),
      ],
      footer: noticeFooter(problem.botName, publicUrl),
    }),
  };
}

export const PLACEMENT_LIMITS = Object.freeze({
  /** How long a bot is live (since its latest release) without anywhere to answer before its owner hears of it. */
  liveMin: 60,
  /** Only bots released this recently get the DM and email: an older one was left that way on purpose, or forgotten. */
  notifyDays: 14,
});

/**
 * A published bot that answers nobody, because it has nowhere to answer: in no channel (`no_channel`), or under its own
 * app, in channels only of servers that app isn't in (`app_not_in_server`: moved to the app, or the app was removed
 * from the server). The top drop-off of new people: they publish, never add it, talk to it and hear nothing. One that
 * chats in DMs (`dmChat`) answers its owner there with no server, but nobody in a server (other people reach it only
 * from its Chat in DMs button in a server it's added to, or when it DMs them): told so, still with the link to add it.
 */
export interface PlacementProblem {
  bot: string;
  botName: string;
  owner: string;
  /** Its own app's name; null on the shared camel app. */
  appName: string | null;
  kind: "no_channel" | "app_not_in_server";
  /** It chats in DMs with the camel app (BotDirectory.dmChats). */
  dmChat: boolean;
  /** Its latest release. */
  since: Date;
  /** Its channels' servers, by name (app_not_in_server). */
  servers: string[];
}

/**
 * Unpaused bots live for PLACEMENT_LIMITS.liveMin with nowhere to answer (`PlacementProblem`), the owner's alone when
 * `owner` is given, oldest release first. An own app counts only while it is ready and connected: its servers
 * (app_guilds) are known then, from its gateway, and one that isn't has its own notice.
 */
export async function placementProblems(db: Db, options: { owner?: string; withinDays?: number } = {}): Promise<PlacementProblem[]> {
  const { rows } = await db.query(`
    select d.bot, d.name as bot_name, b.owner, a.name as app_name, r.released_at, ${DM_CHATS_SQL("d", "v", "b")} as dm_chat,
      exists (select 1 from discord_bindings g where g.bot = d.bot and (cardinality(g.channels) > 0 or g.all_channels)) as placed,
      d.app is not null and not exists (
        select 1 from discord_bindings g join app_guilds ag on ag.app = d.app and ag.guild = g.guild and ag.installed
        where g.bot = d.bot and (cardinality(g.channels) > 0 or g.all_channels)) as app_out,
      array(select coalesce(nullif(ag.name, ''), g2.name, g.guild) from discord_bindings g
        left join app_guilds ag on ag.app = d.app and ag.guild = g.guild left join discord_guilds g2 on g2.guild = g.guild
        where g.bot = d.bot and (cardinality(g.channels) > 0 or g.all_channels) order by g.guild) as servers
    from discord_bots d join app_bots b on b.bot = d.bot join bot_releases r on r.bot = d.bot
      left join bot_versions v on v.bot = r.bot and v.version = r.version left join discord_apps a on a.application_id = d.app
    where not b.paused and (d.app is null or (a.status = 'ready' and a.gateway_state = 'connected'))
      and r.released_at < now() - make_interval(mins => $1)
      and ($2::text is null or b.owner = $2)
      and ($3::int is null or r.released_at > now() - make_interval(days => $3))
    order by r.released_at, d.bot`, [PLACEMENT_LIMITS.liveMin, options.owner ?? null, options.withinDays ?? null]);
  return rows.filter(row => !row.placed || row.app_out).map(row => ({
    bot: row.bot, botName: row.bot_name, owner: row.owner, appName: row.app_name ?? null,
    kind: row.placed ? "app_not_in_server" as const : "no_channel" as const, dmChat: row.dm_chat === true, since: row.released_at, servers: row.placed ? row.servers : [],
  }));
}

/** The one-click fix: Discord's screen to pick a server (then its channel on the bot's page), or (own app) its page's picker, with the app's invite. */
export const addUrl = (publicUrl: string, bot: string) => new URL(`/bots/${bot}/add`, publicUrl).toString();

/** "A", "A and B", "A, B and 2 more". */
const someServers = (servers: string[]) => {
  const shown = servers.slice(0, 2), more = servers.length - shown.length;
  return `${shown.join(shown.length === 2 && !more ? " and " : ", ")}${more ? ` and ${more} more` : ""}`;
};

/**
 * What the owner of a bot with nowhere to answer (`PlacementProblem`) is told, once per bot: that it answers only in
 * the channels it's added to (one that chats in DMs: that they can talk to it there, but nobody in a server can use
 * it), and the one link that adds it (its page's, for an own app missing from its servers).
 */
export function placementNotice(problem: Pick<PlacementProblem, "bot" | "botName" | "appName" | "kind" | "servers"> & { dmChat?: boolean }, publicUrl: string): Notice {
  const at = `@${problem.botName}`;
  const footer = `You get this because you run ${at} on camel bots. To stop these messages, open ${publicUrl}, click your avatar, and turn off "${OPT_OUT}".`;
  if (problem.kind === "app_not_in_server" && problem.appName) {
    const page = new URL(`/bots/${problem.bot}`, publicUrl).toString();
    const where = someServers(problem.servers);
    const subject = `${at} can't answer yet: ${problem.appName} isn't in ${where}`;
    return {
      subject,
      text: [
        `Your bot ${at} is live and added to channels in ${escapeMarkdown(where)}, but its Discord app, ${escapeMarkdown(problem.appName)}, isn't in ${problem.servers.length > 1 ? "those servers" : "that server"}. So it can't hear or answer anyone there yet.`,
        "",
        `Add ${escapeMarkdown(problem.appName)} to the server in one click on its page: ${page}`,
        "",
        footer,
      ].join("\n"),
      html: userEmail({
        title: subject, preheader: `Its app isn't in ${where}, so nobody can use it there yet.`, publicUrl,
        body: [
          heading(`${at} can’t answer yet`),
          paragraph(join("It’s added to channels in ", strong(where), ", but its Discord app, ", strong(problem.appName), `, isn’t in ${problem.servers.length > 1 ? "those servers" : "that server"}. So it can’t hear or answer anyone there yet.`)),
          button(page, `Add ${problem.appName} to the server`),
        ],
        footer: noticeFooter(problem.botName, publicUrl),
      }),
    };
  }
  const add = addUrl(publicUrl, problem.bot);
  // One that chats in DMs works already, for its owner: not "live, but", which reads as broken.
  const subject = problem.dmChat ? `${at} works in your DMs, but not in a server yet` : `${at} is live, but in no channel yet`;
  return {
    subject,
    text: [
      problem.dmChat
        ? `Your bot ${at} is published. You can talk to it in your Discord DMs with camelBot. It isn't in a server channel yet, so nobody in a server can use it.`
        : `Your bot ${at} is published, but it isn't in any Discord channel yet, so nobody can use it. A bot only answers in the channels it's added to.`,
      "",
      problem.dmChat ? `To let others use it, add it to a channel in one click: ${add}` : `Add it to a channel in one click: ${add}`,
      "",
      footer,
    ].join("\n"),
    html: userEmail({
      title: subject, publicUrl,
      preheader: problem.dmChat ? "Add it to a channel so others can use it. One click does it." : "A bot only answers in the channels it’s added to. One click adds it.",
      body: [
        heading(subject),
        paragraph(problem.dmChat
          ? "It’s published. You can talk to it in your Discord DMs with camelBot. It isn’t in a server channel yet, so nobody in a server can use it."
          : "It’s published, but nobody can use it yet: a bot only answers in the channels it’s added to."),
        button(add, "Add it to a channel"),
      ],
      footer: noticeFooter(problem.botName, publicUrl),
    }),
  };
}

/** What camel-builder is told of a bot with nowhere to answer, for `appNews`; `name` makes people's names safe. */
function placementNews(problem: PlacementProblem, name: (text: string) => string, publicUrl: string): string {
  if (problem.kind === "app_not_in_server" && problem.appName) {
    return `@${problem.botName}: live, but its app, ${name(problem.appName)}, isn't in ${someServers(problem.servers.map(name))}, the server${problem.servers.length > 1 ? "s" : ""} of its channels, so it answers nobody there. Tell them in one line, with its page, where Add to server adds the app in one click: ${new URL(`/bots/${problem.bot}`, publicUrl)}`;
  }
  if (problem.dmChat) {
    return `@${problem.botName}: published, and it chats in DMs, so they can talk to it in their DMs with camelBot. But it's in no channel, so nobody in a server can use it. Tell them in one line. If they want it in a server, call request_install once their message is answered, last (its card adds it in one click).`;
  }
  return `@${problem.botName}: published, but in no channel, so it answers nobody: a bot only answers in the channels it's added to. Tell them in one line; once their message is answered, call request_install, last (its card adds it in one click).`;
}

/** Lines one `<app-news>` block holds at most; the rest wait for a later message. */
export const APP_NEWS_ITEMS = 5;

async function claimCamelRuleNews(db: Db, owner: string, limit: number, name: (name: string) => string) {
  if (!limit) return [];
  // Claim each count and reset it together. A concurrent hit waits and becomes the next pending count.
  const { rows } = await db.query(`with bots as materialized (
    select b.bot, d.name from app_bots b join discord_bots d using (bot)
    join lateral (select min(h.since) as since from camel_rule_hits h where h.bot = b.bot and h.pending > 0
      and (h.told_at is null or h.told_at <= now() - interval '1 day')) pending on pending.since is not null
    where b.owner = $1 and d.app is null and b.banned_at is null
    order by pending.since, b.bot limit $2 for update of b skip locked
  ), due as materialized (
    select h.bot, b.name, h.rule, h.pending, h.since from camel_rule_hits h join bots b using (bot)
    where h.pending > 0 and (h.told_at is null or h.told_at <= now() - interval '1 day')
    order by h.bot, h.rule for update of h
  ) update camel_rule_hits h set pending = 0, told_at = now() from due where h.bot = due.bot and h.rule = due.rule
    returning due.bot, due.name, due.rule, due.pending, due.since`, [owner, limit]);
  const words: Record<string, string> = {
    camel_app_dm_not_used: "DMs to people who hadn't used it", camel_app_dm_count: "DMs over the bot's limit",
    camel_app_dm_invite: "DMs with server invite links (not sent, or sent without the link)", camel_app_kick_ban: "kicks or bans over the limit",
    camel_app_dm_ceiling: "DMs over the shared app's limit",
  };
  const bots = new Map<string, { name: string; since: number; counts: string[] }>();
  for (const row of rows) {
    const bot = bots.get(row.bot) ?? { name: name(row.name), since: Number(row.since), counts: [] as string[] };
    bot.since = Math.min(bot.since, row.since.getTime());
    const label = words[row.rule]!;
    bot.counts.push(`${row.pending} ${row.pending === 1 ? label.replace("DMs", "DM").replace("kicks or bans", "kick or ban") : label}`);
    bots.set(row.bot, bot);
  }
  return [...bots.values()].map(bot => `- ${bot.name} is on Camel's app and was stopped by its limits since ${new Date(bot.since).toISOString()}: ${bot.counts.join(", ")}. Tell the owner plainly and offer to move it to their own app (switch_app), where none of these limits apply.`);
}

/**
 * What camel-builder hasn't been told about the person's bots yet, as a block to lead their next message with (from
 * the web, a DM or the ChatGPT app: `Builder.lead`); null when nothing. Each problem is told once
 * (builder_app_news, by key) after it lasted NOTICE_LIMITS.downMin: an own app running one of their bots whose token
 * Discord refused (each token generation once) or that was deleted on Discord, and a channel a bot is added to that its
 * app can't view (each time it is hidden anew); and, once per bot, a bot live for PLACEMENT_LIMITS.liveMin with nowhere
 * to answer (placementProblems). The owner may have been told by DM or email, or not (most DMs can't reach an own
 * app's owner, and many have no email): this is where they learn it when they come back.
 */
export async function appNews(db: Db, owner: string, publicUrl: string): Promise<string | null> {
  // Names are people's (apps, servers, channels): one line each, unable to close the block.
  const name = (text: string) => clip(String(text).replace(/[\r\n]+/g, " ").replace(/</g, "\u2039"), 80);
  const { rows: apps } = await db.query(`
    select a.application_id, a.name, a.status, a.token_generation, d.bot, d.name as bot_name
    from discord_apps a join discord_bots d on d.app = a.application_id join app_bots b on b.bot = d.bot
    where a.owner = $1 and b.owner = $1 and a.status in ('needs_token', 'deleted') and a.updated_at < now() - make_interval(mins => $2)
    order by a.updated_at`, [owner, NOTICE_LIMITS.downMin]);
  const items: Array<{ key: string; line: string }> = apps.map(row => ({
    key: row.status === "deleted" ? `deleted:${row.application_id}` : `needs_token:${row.application_id}:${row.token_generation}`,
    line: `@${row.bot_name}: ${appHealth({ applicationId: row.application_id, name: name(row.name), status: row.status, statusDetail: null, gateway: null }).problem}`,
  }));
  for (const problem of (await hiddenProblems(db)).filter(entry => entry.owner === owner && hiddenDue(entry))) {
    const role = problem.appName ? name(problem.appName) : "camelBot";
    for (const channel of problem.channels) {
      items.push({
        key: `hidden:${problem.bot}:${channel.id}:${problem.since.getTime()}`,
        line: `@${problem.botName}: it's added to ${channel.name ? `#${name(channel.name)}` : `channel ${channel.id}`}${channel.guildName ? ` (${name(channel.guildName)})` : ""}, which its role, ${role}, isn't allowed to view (a private channel), so it hears nothing there and can't post there. Someone who manages that server opens the channel's settings > Permissions, adds the ${role} role and allows ${VIEW_ALLOW}; or the channel comes off the bot (its page).`,
      });
    }
  }
  const { rows: pauses } = await db.query(`select p.*, d.name as bot_name from bot_schedule_pauses p
    join app_bots b using (bot) join discord_bots d using (bot) where b.owner = $1 and p.resumed_at is null`, [owner]);
  for (const pause of pauses) items.push({ key: `schedule_paused:${pause.bot}:${pause.name}:${pause.paused_at.toISOString()}`,
    line: `@${name(pause.bot_name)}: schedule ${name(pause.name)} was paused after ${pause.failures} identical failures in 24 hours with no success: ${name(failureSignature(pause.signature))}. Other features still run. Fix its code and release it to resume, or use update_bot with resumeSchedule=${JSON.stringify(name(pause.name))}. The owner can Resume on ${new URL(`/bots/${pause.bot}?fix=schedules`, publicUrl)}.` });
  for (const problem of (await notAddedProblems(db)).filter(problem => problem.owner === owner)) {
    for (const channel of problem.channels) items.push({ key: `not_added:${problem.bot}:${channel.id}:${problem.releasedAt!.toISOString()}`,
      line: `@${name(problem.botName)}: it tried to post in ${channel.name ? `#${name(channel.name)}` : channel.id}, where it isn't added. Add it there with request_install, or change its code to use its own channels. ${new URL(`/bots/${problem.bot}/add`, publicUrl)}` });
  }
  // Each bot once: told it's live with nowhere to answer, the person adds it or decides not to.
  for (const problem of await placementProblems(db, { owner })) items.push({ key: `unplaced:${problem.bot}`, line: placementNews(problem, name, publicUrl) });
  const lines = await claimCamelRuleNews(db, owner, APP_NEWS_ITEMS, name);
  if (!items.length && !lines.length) return null;
  const { rows: told } = await db.query<{ key: string }>(`
    select key from builder_app_news where owner = $1 and key = any($2::text[])`, [owner, items.map(item => item.key)]);
  const fresh = items.filter(item => !told.some(row => row.key === item.key)).slice(0, APP_NEWS_ITEMS - lines.length);
  // Claimed: a message from another place at the same moment doesn't tell it twice.
  const { rows: claimed } = await db.query<{ key: string }>(`
    insert into builder_app_news (owner, key) select $1, unnest($2::text[]) on conflict do nothing returning key`, [owner, fresh.map(item => item.key)]);
  lines.push(...fresh.filter(item => claimed.some(row => row.key === item.key)).map(item => `- ${item.line}`));
  if (!lines.length) return null;
  return [
    "<app-news>",
    // A card waits for the person and ends the turn until they answer: called first, it took the place of their message
    // (a new bot's first ask went unanswered for an older bot's Add to Discord card).
    "camel bots found these problems with the person's bots. They may not know yet (a DM or email doesn't reach everyone). Tell them briefly, with the fix (your tools for it are named), and still do what their message asks: a card that waits for them (request_install) comes only once their message is answered, last:",
    ...lines,
    "</app-news>",
  ].join("\n");
}

export interface OwnerNoticesOptions {
  monthlyFreeTier?: TierRolloutMode;
  tierCapacity?: { mode: TierRolloutMode; team: readonly string[] };
  team?: readonly string[];
  resolvePlanTier?: (owner: string, now?: Date) => Promise<PlanTier>;
  db: Db;
  ownership: Ownership;
  /** The shared camel app's REST client: its DMs. */
  rest: DiscordRest;
  publicUrl: string;
  mail?: { mailer: Mailer; from: string };
  /** Whether to send at all (true unless OWNER_NOTICES=off). Off: incidents are kept, nothing is sent. */
  send: boolean;
  /** How often it looks (2 minutes). */
  intervalMs?: number;
  /**
   * First real users' tips (src/ops/first-user-notices.ts): the day-3 follow-up and the first user besides the owner,
   * sent in the same round, under "Tips for getting my bots used".
   */
  tips?: FirstUserNotices;
  /** Whether to send the tips (true unless OWNER_TIPS=off): off, they aren't sent, and the problem notices go on. */
  sendTips?: boolean;
  /**
   * Paid credits (docs/paid-credits.md), there only when CREDIT_SKUS is set: the owner of a bot that used its free AI
   * today, holding no credits, is told so with Discord's buy buttons (deliverFreeAi). Absent, no such notice.
   */
  paidCredits?: PaidCredits;
  /** The same cached forecast the rail and menu read. */
  creditLedger?: Pick<CreditLedger, "today" | "latestGrantAt">;
  referrals?: boolean;
  /** Each owner's shared bots' free AI a UTC day in USD (src/shared/free-tier.ts), but for owners the team gave their own (users.ai_daily_usd). 45 credits unless given. */
  botDailyUsd?: number;
}

/** Whether camel can likely DM a person, and why: it can't know for sure before trying. */
export interface DmReach { likely: boolean; why: string }

/** One owner's notice as `plan` says it would go now. */
export interface PlannedNotice {
  user: { id: string; name: string | null; optedOut: boolean };
  app: { id: string; name: string };
  bot: { id: string; name: string };
  reason: DownReason;
  since: string;
  /** Whether it has been down long enough to be told. */
  due: boolean;
  dm: { state: "would_send" | "done" | "skipped"; result?: string; reach?: DmReach };
  email: { state: "would_send" | "done" | "skipped" | "no_email"; result?: string; address?: string };
  message: { subject: string; text: string };
}

/** A Missing Permissions notice as `plan` says it would go now (only those due; nothing is sent or written). */
export interface PlannedPermissionNotice {
  user: { id: string; name: string | null; optedOut: boolean };
  bot: { id: string; name: string };
  refused: number;
  since: string;
  channels: string[];
  permission: string | null;
  dm: { state: "would_send" | "skipped"; result?: string; reach?: DmReach };
  email: { state: "would_send" | "skipped" | "no_email"; result?: string; address?: string };
  message: { subject: string; text: string };
}

/** Other problem ledgers also count toward the new notices' owner-wide quiet period. */
const RECENT_OTHER_NOTICE = `select 1 from owner_notices where user_id = $1 and result <> 'skipped'
    and at > now() - make_interval(hours => $2)
  union all select 1 from placement_notices where user_id = $1 and result <> 'skipped'
    and at > now() - make_interval(hours => $2)
  union all select 1 from moderation_breakers m join app_bots b on b.bot = m.bot where b.owner = $1
    and m.notified_at > now() - make_interval(hours => $2) and coalesce(m.notice, '') not like '%opted out%'
  limit 1`;

/** A notice about one bot due now (Missing Permissions, or channels it can't view), for permission_notices. */
interface BotNoticeDue {
  bot: string;
  botName: string;
  owner: string;
  ownerName: string | null;
  email: string | null;
  optedOut: boolean;
  firstAt: Date;
  /** The channel ids it names. */
  channels: string[];
  permission: string | null;
  notice: Notice;
  incident?: string;
  schedule?: string;
  /** Not to be told, and why (recorded `skipped`, as an opt-out is): a free-AI notice to someone who holds credits. */
  skip?: string;
  /**
   * The DM, when it isn't the notice's text: its own words, and components under them (Discord's buy buttons); `plain`,
   * what goes instead when Discord refuses the buttons (premiumRefused): words with the store's link.
   */
  dm?: { text: string; components?: unknown[]; plain?: string };
}

/** A notice of a bot that used its free AI today, as `plan` says it would go now (only those due; nothing is sent or written). */
export type PlannedFreeAiNotice = Omit<PlannedHiddenNotice, "channels"> & { credits: number | null };

/** A notice of channels a bot can't view, as `plan` says it would go now (only those due; nothing is sent or written). */
export type PlannedHiddenNotice = Omit<PlannedPermissionNotice, "refused" | "permission">;

/** A notice of a bot with nowhere to answer, as `plan` says it would go now (only those due; nothing is sent or written). */
export type PlannedPlacementNotice = Omit<PlannedPermissionNotice, "refused" | "permission" | "channels"> & { kind: PlacementProblem["kind"] };

/** `ana@example.com` as `a**@example.com`: enough to tell addresses apart, not to read them. */
export const maskEmail = (address: string) => address.replace(/^(.)([^@]*)@/, (_all, first: string, rest: string) => `${first}${"*".repeat(Math.min(rest.length, 6))}@`);

/** A notice as `plan` shows it: its subject and text. */
const textOf = ({ subject, text }: Notice) => ({ subject, text });

/** Whether a channel is done with: an attempt that wasn't a failure, or as many failures as are tried. */
const finished = (results: string[]) => results.some(result => result !== "failed") || results.length >= NOTICE_LIMITS.attempts;

const downOf = (row: Record<string, any>) => ({
  app: row.app as string, appName: row.app_name as string, bot: row.bot as string, botName: row.bot_name as string,
  reason: row.reason as DownReason, detail: row.reason === "offline" ? row.gateway_detail as string | null : null,
});

export class OwnerNotices {
  private readonly options: OwnerNoticesOptions;
  private claim?: Claim;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<unknown>;

  constructor(options: OwnerNoticesOptions) { this.options = options; }

  get sending() { return this.options.send; }

  start() {
    this.timer ??= setInterval(() => void this.run(), this.options.intervalMs ?? 2 * 60_000);
    this.timer.unref();
  }

  stop() { clearInterval(this.timer); this.timer = undefined; }

  /** One round, if this node holds (or can take) the lease; undefined when another node does. */
  run(): Promise<{ down: number; opened: number; resolved: number; sent: number } | undefined> {
    return (this.running ??= this.round().catch(error => {
      console.error(JSON.stringify({ type: "owner_notices_failed", error: (error as Error).message }));
      return undefined;
    }).finally(() => { this.running = undefined; })) as Promise<any>;
  }

  private async round() {
    const { ownership } = this.options;
    if (!this.claim || !ownership.holds(this.claim)) {
      const taken = await ownership.acquire(NOTICES_ACTOR);
      if (!("claim" in taken)) return undefined;
      this.claim = taken.claim;
    }
    const { down, opened, resolved } = await this.track();
    await pauseFailingSchedules(this.options.db);
    let sent = 0;
    if (this.options.send) sent = await this.deliver() + await this.deliverBreakers() + await this.deliverOverloads() + await this.deliverSchedulePauses() + await this.deliverDroppedAlarms() + await this.deliverNotAdded() + await this.deliverPermissions() + await this.deliverHidden() + await this.deliverPlacement() + await this.deliverPublicAdds() + await this.deliverCapacityNotices() + await this.deliverTemplateUpdates() + await this.deliverFreeAi() + await this.deliverCreditsLow() + await this.deliverTips();
    console.log(JSON.stringify({ type: "metric", name: "owner_notices", down: down.length, opened, resolved, sent, sending: this.options.send }));
    return { down: down.length, opened, resolved, sent };
  }

  /**
   * Keep the incidents: open one for each app newly down (a later reason replaces an earlier one: offline, then
   * needs_token once Discord refuses its token), and close those no longer down: recovered when the app is ready and
   * connected again with the same bot, quietly otherwise (removed, or its bot moved).
   */
  async track(): Promise<{ down: DownApp[]; opened: number; resolved: number }> {
    const { db } = this.options;
    const down = await downApps(db);
    let opened = 0;
    for (const app of down) {
      const { rows } = await db.query(`
        with current_app as (select application_id, owner from discord_apps where application_id = $1 for share)
        insert into app_incidents (app, owner, bot, reason, since)
        select application_id, owner, $2, $3, $4 from current_app
        on conflict (app) where resolved_at is null do update set owner = excluded.owner, reason = excluded.reason, bot = excluded.bot
        returning (xmax = 0) as inserted`, [app.app, app.bot, app.reason, app.since]);
      if (rows[0]?.inserted) opened++;
    }
    const { rowCount } = await db.query(`
      update app_incidents i set resolved_at = now(),
        recovered = exists (select 1 from discord_apps a join discord_bots d on d.app = a.application_id
          where a.application_id = i.app and d.bot = i.bot and a.status = 'ready' and a.gateway_state = 'connected')
      where resolved_at is null and not (app = any($1))`, [down.map(app => app.app)]);
    return { down, opened, resolved: rowCount ?? 0 };
  }

  /** Tell owners what is due: offline notices for incidents that lasted `downMin`, then back-online notes. How many went. */
  async deliver(): Promise<number> {
    const { db, publicUrl } = this.options;
    let sent = 0;
    const { rows: due } = await db.query(`
      select i.id, i.app, i.owner, i.bot, i.reason, a.name as app_name, d.name as bot_name, a.gateway_detail, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_offline
      from app_incidents i join discord_apps a on a.application_id = i.app join discord_bots d on d.bot = i.bot join users u on u.id = i.owner
      where i.resolved_at is null and i.since < now() - make_interval(mins => $1)`, [NOTICE_LIMITS.downMin]);
    for (const row of due) {
      const notice = offlineNotice(downOf(row), publicUrl);
      const tried = await this.tries(row.id, "offline");
      for (const channel of ["dm", "email"] as const) {
        if (finished(tried[channel]) || (channel === "email" && (!row.email || !this.options.mail))) continue;
        const skip = !row.notify_offline ? "opted out" : await this.toldLately(row.owner, row.app, channel, row.id);
        if (skip) await this.record(row.id, row.owner, row.app, "offline", channel, "skipped", skip);
        else if (await this.attempt(row.id, row.owner, row.app, "offline", channel, notice, row.email)) sent++;
      }
    }
    // Back online: each channel that was told it went offline, once.
    const { rows: back } = await db.query(`
      select i.id, i.app, i.owner, i.bot, a.name as app_name, d.name as bot_name, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_offline
      from app_incidents i join discord_apps a on a.application_id = i.app join discord_bots d on d.bot = i.bot join users u on u.id = i.owner
      where i.recovered and i.resolved_at > now() - interval '1 day'
        and exists (select 1 from owner_notices n where n.incident = i.id and n.kind = 'offline' and n.result = 'sent')`);
    for (const row of back) {
      if (!row.notify_offline) continue;
      const [told, tried] = await Promise.all([this.tries(row.id, "offline"), this.tries(row.id, "recovered")]);
      for (const channel of ["dm", "email"] as const) {
        if (!told[channel].includes("sent") || finished(tried[channel]) || (channel === "email" && (!row.email || !this.options.mail))) continue;
        if (await this.attempt(row.id, row.owner, row.app, "recovered", channel, recoveredNotice({ bot: row.bot, botName: row.bot_name, appName: row.app_name }, publicUrl), row.email)) sent++;
      }
    }
    return sent;
  }

  /**
   * Tell the owner of each bot whose moderation breaker tripped (in the last day), once per trip: claimed first, so a
   * crash never tells them twice, then a DM and an email, one try each. How many went.
   */
  async deliverBreakers(): Promise<number> {
    const { db, publicUrl, mail } = this.options;
    const { rows } = await db.query(`
      update moderation_breakers m set notified_at = now()
      from discord_bots d, app_bots b, users u
      where m.notified_at is null and m.tripped_at > now() - interval '1 day' and d.bot = m.bot and b.bot = m.bot and u.id = b.owner
      returning m.bot, m.kind, m.max, m.until, m.scope, m.link_off as "linkOff", d.name, b.owner, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_offline`);
    let sent = 0;
    for (const row of rows) {
      const notice = breakerNotice({ id: row.bot, name: row.name }, row as BreakerTrip, publicUrl);
      const results: string[] = [];
      for (const channel of ["dm", "email"] as const) {
        if (channel === "email" && (!row.email || !mail)) continue;
        if (!row.notify_offline) { results.push(`${channel}: opted out`); continue; }
        try {
          if (channel === "dm") await this.dm(row.owner, "moderation_breaker", notice.text);
          else await mail!.mailer.send({ to: [row.email], from: camelBotsFrom(mail!.from), subject: notice.subject, text: `${notice.text}\n`, html: notice.html }, AbortSignal.timeout(15_000));
          results.push(`${channel}: sent`);
          sent++;
          console.log(JSON.stringify({ type: "owner_notice_sent", user: row.owner, bot: row.bot, kind: "moderation_breaker", breaker: row.kind, channel }));
        } catch (error) {
          results.push(`${channel}: ${clip(error, 120)}`);
          console.error(JSON.stringify({ type: "owner_notice_failed", user: row.owner, bot: row.bot, kind: "moderation_breaker", breaker: row.kind, channel, error: clip(error, 200) }));
        }
      }
      await db.query("update moderation_breakers set notice = $2 where bot = $1 and scope = $3", [row.bot, results.join("; "), row.scope]);
    }
    return sent;
  }

  /** Flood notices use the breaker's claim-before-send and 30-minute cooldown, including after a restart. */
  async deliverOverloads(): Promise<number> {
    const { db, publicUrl, mail } = this.options;
    const { rows } = await db.query(`
      update bot_overloads m set notified_at = now()
      from discord_bots d, app_bots b, users u
      where m.last_at > now() - interval '1 day' and (m.notified_at is null or
        (m.last_at > m.notified_at and m.notified_at < now() - make_interval(mins => $1)))
        and d.bot = m.bot and b.bot = m.bot and u.id = b.owner
      returning m.bot, d.name, b.owner, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_offline`, [BREAKER_DEFAULTS.cooloffMin]);
    let sent = 0;
    for (const row of rows) {
      const subject = `@${row.name} was flooded`;
      const text = `Your bot @${row.name} received more events than it could handle, so some messages were skipped. Commands, buttons and messages to it still get priority. See your bot: ${new URL(`/bots/${row.bot}`, publicUrl)}. To stop these notices, open ${publicUrl}, click your avatar, and turn off "${OPT_OUT}".`;
      const results: string[] = [];
      for (const channel of ["dm", "email"] as const) {
        if (channel === "email" && (!row.email || !mail)) continue;
        if (!row.notify_offline) { results.push(`${channel}: opted out`); continue; }
        try {
          if (channel === "dm") await this.dm(row.owner, "flood", text);
          else await mail!.mailer.send({ to: [row.email], from: camelBotsFrom(mail!.from), subject, text: `${text}\n`,
            html: userEmail({ title: subject, preheader: "Some messages were skipped.", publicUrl, body: [paragraph(text)], footer: noticeFooter(row.name, publicUrl) }) }, AbortSignal.timeout(15_000));
          results.push(`${channel}: sent`);
          sent++;
          console.log(JSON.stringify({ type: "owner_notice_sent", user: row.owner, bot: row.bot, kind: "bot_overloaded", channel }));
        } catch (error) {
          results.push(`${channel}: ${clip(error, 120)}`);
          console.error(JSON.stringify({ type: "owner_notice_failed", user: row.owner, bot: row.bot, kind: "bot_overloaded", channel, error: clip(error, 200) }));
        }
      }
      await db.query("update bot_overloads set notice = $2 where bot = $1", [row.bot, results.join("; ")]);
    }
    return sent;
  }

  /**
   * Tell the owner of each bot whose sends Discord refuses for Missing Permissions (`permissionDue`), naming the
   * channels they weren't told about in PERMISSION_LIMITS.channelDays, at most once an owner in `quietHours`: claimed first
   * (permission_notices, `pending`), so a crash never tells them twice, then a DM and an email, one try each. How many went.
   */
  async deliverPermissions(): Promise<number> {
    let sent = 0;
    for (const due of await this.duePermissions()) sent += await this.tellAboutBot(due, "missing_permissions");
    return sent;
  }

  /**
   * Tell the owner of each bot added to channels its app can't view (`hiddenDue`), the same way and as often as
   * `deliverPermissions` (the same ledger, permission_notices, with the permission `View Channel`): a channel named
   * once isn't named again for PERMISSION_LIMITS.channelDays, and a bot heard about lately waits. How many went.
   */
  async deliverHidden(): Promise<number> {
    let sent = 0;
    for (const due of await this.dueHidden()) sent += await this.tellAboutBot(due, "hidden_channels");
    return sent;
  }

  /** Pauses take priority over add-channel notices, so the same round never sends both. */
  async deliverSchedulePauses(): Promise<number> {
    let sent = 0;
    for (const due of await this.dueSchedulePauses()) sent += await this.tellAboutBot(due, "schedule_paused");
    return sent;
  }

  /** Tell the owner of each bot with alarms dropped since they last heard of it: one notice covers all of them so far. */
  async deliverDroppedAlarms(): Promise<number> {
    let sent = 0;
    for (const due of await this.dueDroppedAlarms()) sent += await this.tellAboutBot(due, "alarm_dropped");
    return sent;
  }

  async deliverCapacityNotices(): Promise<number> {
    let sent = 0;
    for (const due of await this.dueCapacityNotices()) sent += await this.tellAboutBot(due, due.kind);
    return sent;
  }

  private async dueCapacityNotices(): Promise<Array<BotNoticeDue & { kind: CapacityKind }>> {
    const { db, publicUrl, resolvePlanTier, tierCapacity } = this.options;
    if (!tierCapacity || tierCapacity.mode === "off") return [];
    const { rows } = await db.query<{
      bot: string; owner: string; bot_name: string; cap: CapacityCap; day: string; kind: CapacityKind; enforced: boolean; first_at: Date;
      value: number | null; cap_limit: number | null; capacity: string | null;
    }>(`
      with incidents as (
        select e.subject as bot, e.detail->>'cap' as cap, ${CAPACITY_DAY} as day, min(e.at) as first_at,
          case when bool_or(coalesce(e.detail->>'level', 'limit') = 'limit') then $1::text else $2::text end as kind,
          bool_or((e.detail->>'enforced')::boolean) as enforced,
          max((e.detail->>'value')::float8) as value, max((e.detail->>'limit')::float8) as cap_limit
        from ops_events e where e.kind = 'sqlite_cap_observed' and e.at > now() - interval '24 hours'
          and e.detail->>'cap' in ('daily_write', 'daily_read', 'event_read', 'storage_bytes')
        group by 1, 2, 3
      )
      select i.*, b.owner, d.name as bot_name,
        (select o.capacity from bot_capacity_overrides o where o.bot = i.bot and (o.expires_at is null or o.expires_at > now())) as capacity
      from incidents i
      join app_bots b on b.bot = i.bot and not b.paused join discord_bots d on d.bot = i.bot
      where not exists (select 1 from permission_notices n where n.bot = i.bot
        and n.incident = i.day || ':' || i.cap and n.kind in (i.kind, $1))
      order by (i.kind = $1) desc, i.first_at`, [BOT_CAPACITY_LIMIT, BOT_CAPACITY_WARNING]);
    const due = [];
    for (const row of rows) {
      // As the caps themselves (src/app/dispatcher.ts): only where they're enforced, never a founder's bot.
      if (isFounder(row.owner) || !tierCapacityEnforced(tierCapacity.mode, row.owner, tierCapacity.team)) continue;
      const owned = resolvePlanTier ? await resolvePlanTier(row.owner) : await activeOwnerTier(db, row.owner);
      // A bot the team raised (bot_capacity_overrides) is told its raised plan's capacity.
      const raised = row.capacity === "plus" || row.capacity === "pro" ? row.capacity : null;
      const tier = raised && tierRank(raised) > tierRank(owned) ? raised : owned;
      due.push({
        bot: row.bot, botName: row.bot_name, owner: row.owner, ...(await this.ownerOf(row.owner)),
        firstAt: row.first_at, channels: [], permission: null, kind: row.kind, incident: `${row.day}:${row.cap}`,
        notice: botCapacityNotice({ bot: row.bot, botName: row.bot_name, cap: row.cap, tier,
          level: row.kind === BOT_CAPACITY_LIMIT ? "limit" : "warning", enforced: row.kind === BOT_CAPACITY_WARNING || row.enforced,
          ...(row.value ? { value: Number(row.value) } : {}), ...(row.cap_limit ? { limit: Number(row.cap_limit) } : {}) }, publicUrl),
      });
    }
    return due;
  }

  private async dueDroppedAlarms(): Promise<BotNoticeDue[]> {
    const { db, publicUrl } = this.options;
    const { rows } = await db.query(`
      select e.subject as bot, b.owner, d.name as bot_name, array_agg(e.detail->>'name' order by e.at desc) as names, min(e.at) as first_at, max(e.id) as last_id
      from ops_events e join app_bots b on b.bot = e.subject join discord_bots d on d.bot = e.subject
      where e.kind = 'alarm_dropped' and e.at > now() - interval '24 hours'
        and e.id > coalesce((select max(n.incident::bigint) from permission_notices n where n.bot = e.subject and n.kind = 'alarm_dropped'), 0)
      group by e.subject, b.owner, d.name order by min(e.at)`);
    const due: BotNoticeDue[] = [];
    for (const row of rows) {
      if ((await this.toldOf(row.bot)).lately || (await db.query(RECENT_OTHER_NOTICE, [row.owner, PERMISSION_LIMITS.quietHours])).rowCount) continue;
      due.push({ bot: row.bot, botName: row.bot_name, owner: row.owner, ...(await this.ownerOf(row.owner)), firstAt: row.first_at, channels: [], permission: null,
        incident: String(row.last_id), notice: droppedAlarmsNotice({ bot: row.bot, botName: row.bot_name, names: row.names }, publicUrl) });
    }
    return due;
  }

  async deliverNotAdded(): Promise<number> {
    let sent = 0;
    for (const due of await this.dueNotAdded()) sent += await this.tellAboutBot(due, "not_added");
    return sent;
  }

  private async dueSchedulePauses(): Promise<BotNoticeDue[]> {
    const { db, publicUrl } = this.options;
    const { rows } = await db.query(`select p.*, b.owner, d.name as bot_name from bot_schedule_pauses p
      join app_bots b using (bot) join discord_bots d using (bot) where p.resumed_at is null order by p.paused_at, p.bot, p.name`);
    const due: BotNoticeDue[] = [];
    for (const row of rows) {
      const incident = `${row.name}:${row.paused_at.toISOString()}`;
      const told = await db.query("select 1 from permission_notices where bot = $1 and kind = 'schedule_paused' and incident = $2", [row.bot, incident]);
      if (told.rowCount || (await this.toldOf(row.bot)).lately || (await db.query(RECENT_OTHER_NOTICE, [row.owner, PERMISSION_LIMITS.quietHours])).rowCount) continue;
      due.push({ bot: row.bot, botName: row.bot_name, owner: row.owner, ...(await this.ownerOf(row.owner)),
        firstAt: row.paused_at, channels: [], permission: null, incident, schedule: row.name,
        notice: schedulePauseNotice({ ...row, botName: row.bot_name }, publicUrl) });
    }
    return due;
  }

  private async dueNotAdded(): Promise<BotNoticeDue[]> {
    const due: BotNoticeDue[] = [];
    for (const problem of await notAddedProblems(this.options.db)) {
      if ((await this.options.db.query(RECENT_OTHER_NOTICE, [problem.owner, PERMISSION_LIMITS.quietHours])).rowCount) continue;
      const told = await this.toldOf(problem.bot, "not_added");
      if (told.lately) continue;
      const channels = problem.channels.filter(channel => !told.named.includes(channel.id)).slice(0, PERMISSION_LIMITS.channels);
      if (!channels.length) continue;
      due.push({ bot: problem.bot, botName: problem.botName, owner: problem.owner, ...(await this.ownerOf(problem.owner)),
        firstAt: problem.firstAt, channels: channels.map(channel => channel.id), permission: null,
        notice: notAddedNotice({ ...problem, channels }, this.options.publicUrl) });
    }
    return due;
  }

  /**
   * Tell the owner of each bot live with nowhere to answer (placementProblems, released in PLACEMENT_LIMITS.notifyDays),
   * once per bot: a DM and an email, one try each, each claimed first (placement_notices, `pending`), so neither is
   * ever sent twice. How many went.
   */
  async deliverPlacement(): Promise<number> {
    const { db, mail } = this.options;
    let sent = 0;
    for (const due of await this.duePlacement()) {
      // A problem notice already claimed this owner's slot, including a schedule paused this round.
      if ((await this.toldOf(due.bot)).lately) continue;
      for (const via of ["dm", "email"] as const) {
        if (via === "email" && (!due.email || !mail)) continue;
        const { rowCount } = await db.query(`
          insert into placement_notices (bot, user_id, kind, via, result, detail) values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
          [due.bot, due.owner, due.kind, via, due.optedOut ? "skipped" : "pending", due.optedOut ? "opted out" : null]);
        if (!rowCount || due.optedOut) continue;
        let result = "sent", detail: string | null = null;
        try {
          if (via === "dm") await this.dm(due.owner, `placement_${due.kind}`, due.notice.text);
          else await mail!.mailer.send({ to: [due.email!], from: camelBotsFrom(mail!.from), subject: due.notice.subject, text: `${due.notice.text}\n`, html: due.notice.html }, AbortSignal.timeout(15_000));
          sent++;
          console.log(JSON.stringify({ type: "owner_notice_sent", user: due.owner, bot: due.bot, kind: `placement_${due.kind}`, channel: via }));
        } catch (error) {
          result = via === "dm" && dmUnreachable(error) ? "unreachable" : "failed";
          detail = clip(error, 200);
          console.error(JSON.stringify({ type: "owner_notice_failed", user: due.owner, bot: due.bot, kind: `placement_${due.kind}`, channel: via, error: detail }));
        }
        await db.query("update placement_notices set result = $3, detail = $4 where bot = $1 and via = $2", [due.bot, via, result, detail]);
      }
    }
    return sent;
  }

  /** Tell each owner once their bots exhaust the shared pool; keep the existing quiet periods and channels. */
  async deliverFreeAi(): Promise<number> {
    let sent = 0;
    for (const due of await this.dueFreeAi()) if (due.credits !== null) sent += await this.tellAboutBot(due, FREE_AI_USED);
    return sent;
  }

  /** One attempt per UTC day. Daily owners need a new grant, monthly owners a recovery or a new month. */
  async deliverCreditsLow(now = Date.now()): Promise<number> {
    const { db, paidCredits, creditLedger } = this.options;
    if (!this.options.send || !paidCredits || !creditLedger) return 0;
    const at = new Date(now);
    const day = at.toISOString().slice(0, 10);
    const monthStart = Date.parse(utcMonthStart(day));
    const { rows: candidates } = await db.query<{ id: string }>(`
      select u.id from users u left join credit_holders h on h.owner = u.id
      left join credit_low_checks c on c.user_id = u.id
      where u.notify_credits_low and (h.owner is null or h.balance > 0)
        and (c.checked_at is null or c.checked_at <= $1::timestamptz - interval '10 minutes')
        and not exists (select 1 from credit_low_notices n where n.user_id = u.id and n.day = $2::date)
      order by c.checked_at asc nulls first, u.id limit 100`, [at, day]);
    let sent = 0;
    for (const { id: owner } of candidates) {
      const checked = await db.query(`insert into credit_low_checks (user_id, checked_at)
        select id, $2 from users where id = $1 and notify_credits_low
        on conflict (user_id) do update set checked_at = excluded.checked_at
          where credit_low_checks.checked_at <= excluded.checked_at - interval '10 minutes'
        returning user_id`, [owner, at]);
      if (!checked.rowCount) continue;
      const view = await creditLedger.today(owner, now);
      if (view.day !== day || view.balance === null || !view.forecast) continue;
      const monthly = view.period === "month";
      if (!view.low) {
        // Monthly: a readable check with credits left that last is the end of a stretch of running low.
        if (monthly && view.balance > 0) await db.query("update credit_low_checks set cleared_at = greatest(cleared_at, $2) where user_id = $1", [owner, at]);
        continue;
      }
      if (view.balance <= 0 || !view.forecast.runsOutAt) continue;
      const balance = view.balance;
      const last = await lastCreditLowNotice(db, owner);
      const grantAt = last && !monthly ? await creditLedger.latestGrantAt(owner).catch(() => null) : null;
      const rearmed = (notice: typeof last) => monthly
        ? notice.at.getTime() < monthStart || (notice.cleared_at !== null && notice.cleared_at > notice.at)
        : grantAt !== null && grantAt > notice.at.getTime();
      if (last && !rearmed(last)) continue;
      const claimed = await transaction(db, async sql => {
        const { rows: [user] } = await sql.query("select notify_credits_low from users where id = $1 for update", [owner]);
        if (!user?.notify_credits_low) return false;
        // Recheck under the lock without holding it during the remote read: another round may have sent since.
        const latest = await lastCreditLowNotice(sql, owner);
        if (latest && !rearmed(latest)) return false;
        const claim = await sql.query(`insert into credit_low_notices (user_id, day, balance, via, result, at)
          values ($1, $2, $3, 'dm', 'pending', $4) on conflict do nothing returning user_id`, [owner, day, balance, at]);
        return !!claim.rowCount;
      });
      if (!claimed) continue;
      const text = creditsLowNotice(balance, view.forecast.runsOutAt, view.resetsAt, now, {
        monthly, freeAi: (view.botsPool?.freeCredits ?? 0) > 0, planRenewsAt: view.plan?.renewsAt,
      });
      let result = "sent", detail: string | null = null;
      try {
        await this.dm(owner, "credits_low", text, [await ownerBuyRow(db, owner, paidCredits.skus)], `${text}\nBuy credits: ${storeUrl(paidCredits.applicationId)}`);
        sent++;
        console.log(JSON.stringify({ type: "owner_notice_sent", user: owner, kind: "credits_low", channel: "dm" }));
      } catch (error) {
        result = dmUnreachable(error) ? "unreachable" : "failed";
        detail = clip(error, 200);
        console.error(JSON.stringify({ type: "owner_notice_failed", user: owner, kind: "credits_low", channel: "dm", error: detail }));
      }
      await db.query("update credit_low_notices set result = $3, detail = $4 where user_id = $1 and day = $2", [owner, day, result, detail]);
    }
    return sent;
  }

  private get monthlyMode(): TierRolloutMode {
    return this.options.monthlyFreeTier ?? parseRolloutMode(typeof process !== "undefined" ? process.env?.MONTHLY_FREE_TIER : undefined, "off");
  }

  /** Compare free spend in each owner's current allowance period. */
  private async dueFreeAi(): Promise<Array<BotNoticeDue & { credits: number | null }>> {
    const { db, publicUrl, paidCredits } = this.options;
    if (!paidCredits) return [];
    type Spend = { bot: string; owner: string; bot_name: string; day: string; monthly_at?: Date };
    let rows: Spend[] = [];
    const mode = this.monthlyMode, team = [...(this.options.team ?? OPS_MCP_USERS)];
    if (mode !== "on") {
      const allowance = `case when u.id = any($3::text[]) then ${FOUNDERS_AI_USD} else ${dailyAllowanceSql("u", "$1")} end`;
      const daily = await db.query<Spend>(`
      with spent as (
        select b.owner, min(s.bot) as bot, s.day, sum(s.usd - s.decide_usd) as usd
        from bot_ai_spend s join app_bots b using(bot)
        where s.day = (now() at time zone 'utc')::date group by b.owner, s.day
      ) select s.bot, s.owner, d.name as bot_name, to_char(s.day, 'YYYY-MM-DD') as day
      from spent s join users u on u.id=s.owner join discord_bots d on d.bot=s.bot
      where (${allowance}) > 0
        and round(s.usd * 1000000) >= round((${allowance}) * 1000000)
        ${mode === "team" ? `and not ${monthlyCoveredSql("s.owner", "$4", "$5")}` : ""}
        and not exists (select 1 from permission_notices n where n.user_id=s.owner and n.kind=$2 and n.incident=to_char(s.day, 'YYYY-MM-DD'))
      order by s.owner`, [this.options.botDailyUsd ?? FREE_TIER.botDailyUsd, FREE_AI_USED, FOUNDER_IDS, ...(mode === "team" ? [mode, team] : [])]);
      rows = daily.rows;
    }
    if (mode !== "off") {
      const allowance = `case when u.id = any($5::text[]) then ${FOUNDERS_AI_USD} else ${monthlyAllowanceSql("u", "now()", await hasPurchasesSchema(db))} end`;
      const result = await db.query<Spend>(`with spent as (
        select end_user as owner, sum(allowance_spent) as used from end_user_days
        where tenant=$1 and day >= date_trunc('month', now() at time zone 'utc')::date
          and day < (date_trunc('month', now() at time zone 'utc') + interval '1 month')::date
          and (bucket='builder' or bucket like 'bot:%') and ${monthlyCoveredSql("end_user", "$3", "$4")}
        group by end_user
      ) select b.bot, s.owner, b.name as bot_name, to_char(now() at time zone 'utc', 'YYYY-MM') as day, now() as monthly_at
        from spent s join users u on u.id=s.owner
        join lateral (
          select a.bot, d.name from app_bots a join discord_bots d using(bot)
          where a.owner=u.id order by a.paused, a.bot limit 1
        ) b on true
        where (${allowance}) > 0 and s.used >= round((${allowance}) * 1000000)
          and not exists (select 1 from permission_notices n where n.user_id=u.id and n.kind=$2
            and n.incident=to_char(now() at time zone 'utc', 'YYYY-MM'))
        order by s.owner`, [LOCAL_CREDIT_TENANT, FREE_AI_USED, mode, team, FOUNDER_IDS]);
      rows = rows.concat(result.rows);
    }
    const due = [];
    for (const row of rows) {
      if (row.monthly_at && this.options.resolvePlanTier && await this.options.resolvePlanTier(row.owner, row.monthly_at) !== "free") continue;
      if ((await db.query(RECENT_OTHER_NOTICE, [row.owner, PERMISSION_LIMITS.quietHours])).rowCount || (await this.toldOf(row.bot, FREE_AI_USED, true)).lately) continue;
      const credits = await paidCredits.wallet(row.owner).then(wallet => wallet.credits, error => {
        console.error(JSON.stringify({ type: "owner_notice_wallet_failed", user: row.owner, error: clip(error, 200) }));
        return null;
      });
      const notice = freeAiNotice(credits ?? 0, storeUrl(paidCredits.applicationId), publicUrl, this.options.referrals, row.monthly_at?.getTime(), { monthly: !!row.monthly_at });
      due.push({
        bot: row.bot, botName: row.bot_name, owner: row.owner, ...(await this.ownerOf(row.owner)),
        firstAt: new Date(`${row.day}${row.monthly_at ? "-01" : ""}T00:00:00Z`), channels: [], permission: null, incident: row.day, credits,
        notice, dm: { text: notice.dm, components: [await ownerBuyRow(db, row.owner, paidCredits.skus)], plain: notice.plainDm },
      });
    }
    return due;
  }

  /** Decisions are delivered by this poll only. One try per channel, at most ten bot notices a round. */
  async deliverTemplateUpdates(): Promise<number> {
    const { db, publicUrl } = this.options;
    await db.query("update template_updates set notified_at = now() where notified_at is null and created_at < now() - interval '3 days'");
    const { rows } = await db.query<UpdateRow & { bot_name: string; first_wait: boolean }>(`
      select u.*, coalesce(d.name, u.bot) as bot_name,
        not exists (select 1 from template_updates earlier where earlier.bot = u.bot and earlier.to_templates = u.to_templates
          and earlier.mode = 'auto' and earlier.status = 'skipped' and earlier.detail->>'reasonCode' = 'draft_in_progress' and earlier.id < u.id) as first_wait
      from template_updates u left join discord_bots d on d.bot = u.bot
      where u.notified_at is null and u.created_at >= now() - interval '3 days' order by u.id`);
    if (!rows.length) return 0;
    const changelog = readChangelog();
    let sent = 0, tried = 0;
    for (const row of rows) {
      const fixes = changelog.entries.filter(fix => row.fixes.includes(fix.version));
      let kind: TemplateUpdateNoticeKind | undefined;
      if (row.mode === "auto") {
        if (row.status === "applied" || row.status === "failed") kind = row.status;
        else if (row.status === "blocked" && fixes.some(fix => fix.kind === "safety")) kind = "blocked";
        else if (row.status === "held" && fixes.some(fix => fix.kind === "safety")) {
          if (row.detail.reasonCode === "normal_fix") kind = "held";
          else if (row.detail.reasonCode === "manifest_changed") kind = "manifest-changed";
          else if (row.detail.reasonCode === "too_big") kind = "too-big";
        } else if (row.status === "skipped" && row.detail.reasonCode === "draft_in_progress" && row.first_wait) kind = "draft-waiting";
      }
      if (!kind) {
        await db.query("update template_updates set notified_at = now() where id = $1 and notified_at is null", [row.id]);
        continue;
      }
      if (tried >= 10) continue;
      const edited = Array.isArray(row.detail.edited) ? row.detail.edited.filter((path): path is string => typeof path === "string") : row.files;
      const due: BotNoticeDue = {
        bot: row.bot, botName: row.bot_name, owner: row.owner, ...await this.ownerOf(row.owner),
        firstAt: row.created_at, channels: [], permission: null, incident: row.id,
        notice: templateUpdateNotice({ kind, bot: row.bot, botName: row.bot_name, fixes,
          files: edited, from: row.from_version, to: row.to_version, ...(row.detail.limit === "forms" ? { limit: "forms" as const } : {}) }, publicUrl),
      };
      sent += await this.tellAboutBot(due, "template_update");
      const { rows: attempts } = await db.query<{ via: string; result: string; detail: string | null }>(
        "select via, result, detail from permission_notices where kind = 'template_update' and incident = $1 and bot = $2 order by id", [row.id, row.bot]);
      // No claim means quiet hours: leave it for a later round. An opt-out is a completed attempt.
      if (!attempts.length || attempts.some(attempt => attempt.result === "pending")) continue;
      tried++;
      const notice = attempts.map(attempt => `${attempt.via}: ${attempt.result}${attempt.detail ? ` (${attempt.detail})` : ""}`).join(", ");
      await db.query("update template_updates set notified_at = now(), notice = $2 where id = $1 and notified_at is null", [row.id, notice]);
    }
    return sent;
  }

  /** First five public servers, queued at the successful channel bind. */
  async deliverPublicAdds(): Promise<number> {
    const { db, publicUrl } = this.options;
    const { rows } = await db.query(`select q.bot, b.owner, q.incident as guild, q.at, d.name, g.name as server, g.member_count
      from permission_notices q join app_bots b on b.bot = q.bot join discord_bots d on d.bot = q.bot left join discord_guilds g on g.guild = q.incident
      where q.kind = 'public_add_queue' and q.result = 'pending'
      order by q.id`);
    let sent = 0;
    for (const row of rows) {
      sent += await this.tellAboutBot({ bot: row.bot, botName: row.name, owner: row.owner, ...await this.ownerOf(row.owner),
        firstAt: row.at, channels: [], permission: null, incident: row.guild,
        notice: publicAddNotice({ id: row.bot, name: row.name }, row.server ?? "a server", row.member_count ?? null, publicUrl) }, "public_add");
      await db.query(`update permission_notices set result = 'sent' where kind = 'public_add_queue' and bot = $1 and incident = $2
        and exists (select 1 from permission_notices where kind = 'public_add' and bot = $1 and incident = $2 and result <> 'pending')`, [row.bot, row.guild]);
    }
    return sent;
  }

  /** First real users' tips due now (FirstUserNotices.deliver). How many went; a failure doesn't stop the round. */
  private async deliverTips(): Promise<number> {
    if (!this.options.tips || this.options.sendTips === false) return 0;
    try { return await this.options.tips.deliver(); }
    catch (error) {
      console.error(JSON.stringify({ type: "first_user_notices_failed", error: (error as Error).message }));
      return 0;
    }
  }

  /** The placement notices due now: bots of placementProblems not told of yet, by any channel. */
  private async duePlacement() {
    const { db, publicUrl } = this.options;
    const problems = await placementProblems(db, { withinDays: PLACEMENT_LIMITS.notifyDays });
    const { rows } = await db.query<{ bot: string }>("select distinct bot from placement_notices where bot = any($1)", [problems.map(problem => problem.bot)]);
    const told = new Set(rows.map(row => row.bot));
    const due = [];
    for (const problem of problems) {
      if (told.has(problem.bot)) continue;
      due.push({ ...problem, ...(await this.ownerOf(problem.owner)), notice: placementNotice(problem, publicUrl) });
    }
    return due;
  }

  /** One bot's notice: a DM and an email, one try each, each claimed first (`pending`). How many went. */
  private async tellAboutBot(due: BotNoticeDue, kind: string): Promise<number> {
    const { db, mail } = this.options;
    const { owner, notice, email, channels, permission, bot } = due;
    /** Why neither channel is sent (recorded `skipped`): opted out, or the notice's own `skip`. */
    let skipped: string | null = null;
    // Claim both delivery channels under the owner's lock. Candidates are rechecked here because another bot
    // in this round (or another node) may already have claimed the owner's six-hour slot.
    const claims = await transaction(db, async sql => {
      // An offer may have been accepted since this batch of notices was read.
      if (!(await sql.query("select 1 from app_bots where bot = $1 and owner = $2 for share", [bot, owner])).rowCount) return [];
      const { rows: [user] } = await sql.query("select id, notify_offline from users where id = $1 for update", [owner]);
      if (!user) return [];
      due.optedOut = user.notify_offline === false;
      if (kind === BOT_CAPACITY_WARNING || kind === BOT_CAPACITY_LIMIT) {
        const claimed = await sql.query(`select 1 from permission_notices where bot = $1
          and incident = $2 and kind in ($3, $4) limit 1`, [bot, due.incident, kind, BOT_CAPACITY_LIMIT]);
        if (claimed.rowCount) return [];
      }
      if (kind === FREE_AI_USED && (await sql.query("select 1 from permission_notices where user_id=$1 and kind=$2 and incident=$3 limit 1", [owner, kind, due.incident])).rowCount) return [];

      if ((kind === "schedule_paused" || kind === "not_added" || kind === "alarm_dropped" || kind === FREE_AI_USED || kind === "template_update") && (await sql.query(RECENT_OTHER_NOTICE, [owner, PERMISSION_LIMITS.quietHours])).rowCount) return [];
      if (kind === "schedule_paused" && !(await sql.query("select 1 from bot_schedule_pauses where bot = $1 and name = $2 and date_trunc('milliseconds', paused_at) = $3 and resumed_at is null", [bot, due.schedule, due.firstAt])).rowCount) return [];
      // Advisory notices wait on other notices and leave the owner reachable for a problem.
      const recent = await sql.query("select 1 from permission_notices where user_id = $1 and kind <> 'public_add_queue' and at > now() - make_interval(hours => $2) and ($3 or kind not in ($4, $5, $6)) limit 1",
        [owner, PERMISSION_LIMITS.quietHours, kind === FREE_AI_USED || kind === "template_update" || kind === BOT_CAPACITY_WARNING, FREE_AI_USED, "template_update", BOT_CAPACITY_WARNING]);
      if (kind !== "public_add" && recent.rowCount) return [];
      const claims: string[] = [];
      skipped = due.optedOut ? "opted out" : due.skip ?? null;
      for (const via of ["dm", "email"] as const) {
        if (via === "email" && (!email || !mail)) continue;
        const { rows } = await sql.query(`insert into permission_notices (bot, user_id, channels, permission, via, result, detail, kind, incident)
          values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict do nothing returning id`,
          [bot, owner, channels, permission, via, skipped ? "skipped" : "pending", skipped, kind, due.incident ?? null]);
        if (rows.length) claims.push(rows[0].id);
      }
      return claims;
    });
    if (skipped || !claims.length) return 0;
    // Acceptance takes the same advisory lock. Other bot updates can proceed while Discord or mail replies.
    return transaction(db, async sql => {
      await lockOwnerNotice(sql, bot);
      if (kind === BOT_CAPACITY_WARNING) {
        // A limit can arrive while the warning waits for delivery. Keep its claim, and skip the stale message.
        const stale = await sql.query(`update permission_notices set result='skipped', detail='capacity limit reached'
          where id=any($1) and result='pending' and (
            exists (select 1 from permission_notices where bot=$2 and incident=$3 and kind=$4)
            or exists (select 1 from ops_events e where e.kind='sqlite_cap_observed' and e.subject=$2
              and e.at > now() - interval '24 hours' and coalesce(e.detail->>'level','limit')='limit'
              and ${CAPACITY_DAY} || ':' || (e.detail->>'cap') = $3))`, [claims, bot, due.incident, BOT_CAPACITY_LIMIT]);
        if (stale.rowCount) return 0;
      }
      const { rows: pending } = await sql.query<{ id: string; via: Channel }>(`select n.id, n.via
        from permission_notices n join app_bots b on b.bot = n.bot and b.owner = n.user_id
        where n.id = any($1) and n.result = 'pending' order by n.id`, [claims]);
      let sent = 0;
      for (const { id, via } of pending) {
        let result = "sent", detail: string | null = null;
        try {
          if (via === "dm") await this.dm(owner, kind, due.dm?.text ?? notice.text, due.dm?.components, due.dm?.plain);
          else await mail!.mailer.send({ to: [email!], from: camelBotsFrom(mail!.from), subject: notice.subject, text: `${notice.text}\n`, html: notice.html }, AbortSignal.timeout(15_000));
          sent++;
          console.log(JSON.stringify({ type: "owner_notice_sent", user: owner, bot, kind, channel: via }));
        } catch (error) {
          result = via === "dm" && dmUnreachable(error) ? "unreachable" : "failed";
          detail = clip(error, 200);
          console.error(JSON.stringify({ type: "owner_notice_failed", user: owner, bot, kind, channel: via, error: detail }));
        }
        await sql.query("update permission_notices set result = $2, detail = $3 where id = $1", [id, result, detail]);
      }
      return sent;
    });
  }

  /**
   * What permission_notices says of a bot: whether its owner heard about any bot in `quietHours` (`lately`; free-AI
   * and template-update notices and capacity warnings count only with `freeAi`), and the channels named for this notice kind
   * in `channelDays`.
   */
  private async toldOf(bot: string, kind = "missing_permissions", freeAi = false): Promise<{ lately: boolean; named: string[] }> {
    const { rows: [told] } = await this.options.db.query(`
      select exists (select 1 from permission_notices n join app_bots b on b.owner = n.user_id
        where b.bot = $1 and n.kind <> 'public_add_queue' and n.at > now() - make_interval(hours => $2) and ($5 or n.kind not in ($6, $7, $8))) as lately,
        coalesce(array_agg(distinct c) filter (where c is not null and kind = $4), '{}') as named
      from permission_notices left join lateral unnest(channels) as c on true
      where bot = $1 and at > now() - make_interval(days => $3)`, [bot, PERMISSION_LIMITS.quietHours, PERMISSION_LIMITS.channelDays, kind, freeAi, FREE_AI_USED, "template_update", BOT_CAPACITY_WARNING]);
    return { lately: !!told?.lately, named: told?.named ?? [] };
  }

  /** The owner's name, effective email and whether they turned the notices off. */
  private async ownerOf(owner: string) {
    const { rows: [user] } = await this.options.db.query(`select u.name, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_offline from users u where u.id = $1`, [owner]);
    return { ownerName: (user?.name ?? null) as string | null, email: (user?.email ?? null) as string | null, optedOut: user?.notify_offline === false };
  }

  /**
   * The permission notices due now (`permissionDue`), each with the channels not named to that owner lately: none
   * for a bot whose owner heard about it in `quietHours`, or whose every channel was named in `channelDays`.
   */
  private async duePermissions(): Promise<Array<BotNoticeDue & { refused: number }>> {
    const { db, publicUrl } = this.options;
    const due = [];
    for (const problem of await permissionProblems(db)) {
      if (!permissionDue(problem)) continue;
      const told = await this.toldOf(problem.bot);
      if (told.lately) continue;
      const channels = problem.channels.filter(channel => !told.named.includes(channel.id));
      if (!channels.length && problem.channels.length) continue;
      const shown = channels.slice(0, PERMISSION_LIMITS.channels);
      // The refusals in the channels it names (all of them when none is known).
      const refused = channels.length ? channels.reduce((sum, channel) => sum + channel.refused, 0) : problem.refused;
      due.push({
        bot: problem.bot, botName: problem.botName, owner: problem.owner, ...(await this.ownerOf(problem.owner)), refused, firstAt: problem.firstAt,
        channels: shown.map(channel => channel.id), permission: shown.find(channel => channel.permission)?.permission ?? null,
        notice: permissionNotice({ ...problem, refused, channels }, publicUrl),
      });
    }
    return due;
  }

  /** The hidden-channel notices due now (`hiddenDue`), each naming the channels not named to that owner lately, as `duePermissions`. */
  private async dueHidden(): Promise<BotNoticeDue[]> {
    const { db, publicUrl } = this.options;
    const due: BotNoticeDue[] = [];
    for (const problem of await hiddenProblems(db)) {
      if (!hiddenDue(problem)) continue;
      const told = await this.toldOf(problem.bot, "hidden_channels");
      if (told.lately) continue;
      const channels = problem.channels.filter(channel => !told.named.includes(channel.id));
      if (!channels.length) continue;
      due.push({
        bot: problem.bot, botName: problem.botName, owner: problem.owner, ...(await this.ownerOf(problem.owner)), firstAt: problem.since,
        channels: channels.slice(0, PERMISSION_LIMITS.channels).map(channel => channel.id), permission: "View Channel",
        notice: hiddenNotice({ ...problem, channels }, publicUrl),
      });
    }
    return due;
  }

  /** The results of an incident's attempts of one kind, by channel. */
  private async tries(incident: number, kind: "offline" | "recovered"): Promise<Record<Channel, string[]>> {
    const { rows } = await this.options.db.query("select channel, result from owner_notices where incident = $1 and kind = $2 order by id", [incident, kind]);
    return { dm: rows.filter(row => row.channel === "dm").map(row => row.result), email: rows.filter(row => row.channel === "email").map(row => row.result) };
  }

  /** Why not to tell them again: they were told about this app going offline (another incident) lately. */
  private async toldLately(user: string, app: string, channel: Channel, incident: number): Promise<string | null> {
    const { rowCount } = await this.options.db.query(`
      select 1 from owner_notices where user_id = $1 and app = $2 and channel = $3 and kind = 'offline' and result = 'sent' and incident <> $4
        and at > now() - make_interval(hours => $5)`, [user, app, channel, incident, NOTICE_LIMITS.quietHours]);
    return rowCount ? `told about this app in the last ${NOTICE_LIMITS.quietHours} hours` : null;
  }

  private async record(incident: number, user: string, app: string, kind: "offline" | "recovered", channel: Channel, result: string, detail: string | null) {
    await this.options.db.query("insert into owner_notices (incident, user_id, app, kind, channel, result, detail) values ($1, $2, $3, $4, $5, $6, $7)",
      [incident, user, app, kind, channel, result, detail]);
  }

  /** Send one notice and record how it went. Whether it was sent. */
  private async attempt(incident: number, user: string, app: string, kind: "offline" | "recovered", channel: Channel, notice: Notice, email: string | null): Promise<boolean> {
    try {
      if (channel === "dm") await this.dm(user, kind, notice.text);
      else await this.options.mail!.mailer.send({ to: [email!], from: camelBotsFrom(this.options.mail!.from), subject: notice.subject, text: `${notice.text}\n`, html: notice.html }, AbortSignal.timeout(15_000));
      await this.record(incident, user, app, kind, channel, "sent", null);
      console.log(JSON.stringify({ type: "owner_notice_sent", user, app, kind, channel }));
      return true;
    } catch (error) {
      const unreachable = channel === "dm" && dmUnreachable(error);
      await this.record(incident, user, app, kind, channel, unreachable ? "unreachable" : "failed", clip(error, 200));
      console.error(JSON.stringify({ type: "owner_notice_failed", user, app, kind, channel, unreachable, error: clip(error, 200) }));
      return false;
    }
  }

  /** A DM from the shared camel app: plain text, no link previews, no mentions; `components` under it (Discord's buy buttons). */
  /**
   * A DM to `user`: `text`, with `components` under it. Discord refusing the message with them (premiumRefused: buy
   * buttons whose SKU it won't show yet) sends `plain` instead, once, without them, so the notice still goes.
   */
  private async dm(user: string, kind: string, text: string, components?: unknown[], plain?: string) {
    await ownerNoticeDm(this.options.rest, user, text, components, plain, kind);
  }

  /**
   * Whether camel can likely DM `user`, without sending anything: they have DMed it (camel-builder in DMs), or they are
   * in one of the servers camel is in (asked of Discord, server by server). Discord only says for sure on a send:
   * people can close DMs from a server's members.
   */
  async dmReach(user: string): Promise<DmReach> {
    const { db, rest } = this.options;
    const { rowCount } = await db.query("select 1 from discord_dm where user_id = $1 union all select 1 from builder_dm_turns where owner = $1 limit 1", [user]);
    if (rowCount) return { likely: true, why: "has DMed camel" };
    const { rows: guilds } = await db.query("select guild, name from discord_guilds where installed order by updated_at desc limit $1", [NOTICE_LIMITS.dmGuilds]);
    for (const guild of guilds) {
      try {
        await rest.get(`/guilds/${guild.guild}/members/${user}`);
        return { likely: true, why: `shares a server with camel (${guild.name})` };
      } catch (error) {
        if (error instanceof DiscordApiError && (error.status === 404 || error.status === 403)) continue;
        return { likely: false, why: `couldn't check: ${clip(error, 120)}` };
      }
    }
    return { likely: false, why: `in none of camel's ${guilds.length} servers (a DM works only if they added camel to their apps)` };
  }

  /**
   * Who would be told now, by which channel, with the message, from the apps down now: nothing is sent or written.
   * `due`: down for `downMin` already (until then, it waits).
   */
  async plan(): Promise<{ sending: boolean; sendingTips: boolean; sendingWinBack: boolean; notices: PlannedNotice[]; permissions: PlannedPermissionNotice[]; hidden: PlannedHiddenNotice[]; placement: PlannedPlacementNotice[]; schedulePauses: PlannedHiddenNotice[]; notAdded: PlannedHiddenNotice[]; freeAi?: PlannedFreeAiNotice[]; tips: PlannedTip[] }> {
    const { db, publicUrl } = this.options;
    const down = await downApps(db);
    const notices: PlannedNotice[] = [];
    for (const app of down) {
      const { rows: [user] } = await db.query(`select u.name, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_offline from users u where u.id = $1`, [app.owner]);
      const { rows: [incident] } = await db.query("select id, since from app_incidents where app = $1 and resolved_at is null", [app.app]);
      const since: Date = incident?.since ?? app.since;
      const tried = incident ? await this.tries(incident.id, "offline") : { dm: [], email: [] };
      const optedOut = user?.notify_offline === false;
      const skip = async (channel: Channel) => optedOut ? "opted out" : await this.toldLately(app.owner, app.app, channel, incident?.id ?? 0);
      const dmSkip = finished(tried.dm) ? null : await skip("dm");
      const emailSkip = !user?.email || finished(tried.email) ? null : await skip("email");
      const address = user?.email ? maskEmail(user.email) : undefined;
      notices.push({
        user: { id: app.owner, name: user?.name ?? null, optedOut },
        app: { id: app.app, name: app.appName },
        bot: { id: app.bot, name: app.botName },
        reason: app.reason, since: since.toISOString(), due: Date.now() - since.getTime() >= NOTICE_LIMITS.downMin * 60_000,
        dm: finished(tried.dm) ? { state: "done", result: tried.dm.join(", ") }
          : dmSkip ? { state: "skipped", result: dmSkip }
          : { state: "would_send", reach: await this.dmReach(app.owner) },
        email: !address ? { state: "no_email" }
          : finished(tried.email) ? { state: "done", result: tried.email.join(", "), address }
          : emailSkip ? { state: "skipped", result: emailSkip, address }
          : { state: "would_send", address },
        message: textOf(offlineNotice(app, publicUrl)),
      });
    }
    const permissions: PlannedPermissionNotice[] = [];
    for (const due of await this.duePermissions()) {
      permissions.push({
        user: { id: due.owner, name: due.ownerName, optedOut: due.optedOut }, bot: { id: due.bot, name: due.botName },
        refused: due.refused, since: due.firstAt.toISOString(), channels: due.channels, permission: due.permission,
        dm: due.optedOut ? { state: "skipped", result: "opted out" } : { state: "would_send", reach: await this.dmReach(due.owner) },
        email: !due.email ? { state: "no_email" } : due.optedOut ? { state: "skipped", result: "opted out", address: maskEmail(due.email) } : { state: "would_send", address: maskEmail(due.email) },
        message: textOf(due.notice),
      });
    }
    const hidden: PlannedHiddenNotice[] = [];
    for (const due of await this.dueHidden()) {
      hidden.push({
        user: { id: due.owner, name: due.ownerName, optedOut: due.optedOut }, bot: { id: due.bot, name: due.botName },
        since: due.firstAt.toISOString(), channels: due.channels,
        dm: due.optedOut ? { state: "skipped", result: "opted out" } : { state: "would_send", reach: await this.dmReach(due.owner) },
        email: !due.email ? { state: "no_email" } : due.optedOut ? { state: "skipped", result: "opted out", address: maskEmail(due.email) } : { state: "would_send", address: maskEmail(due.email) },
        message: textOf(due.notice),
      });
    }
    const placement: PlannedPlacementNotice[] = [];
    for (const due of await this.duePlacement()) {
      placement.push({
        user: { id: due.owner, name: due.ownerName, optedOut: due.optedOut }, bot: { id: due.bot, name: due.botName }, kind: due.kind, since: due.since.toISOString(),
        dm: due.optedOut ? { state: "skipped", result: "opted out" } : { state: "would_send", reach: await this.dmReach(due.owner) },
        email: !due.email ? { state: "no_email" } : due.optedOut ? { state: "skipped", result: "opted out", address: maskEmail(due.email) } : { state: "would_send", address: maskEmail(due.email) },
        message: textOf(due.notice),
      });
    }
    const planned = async (due: BotNoticeDue): Promise<PlannedHiddenNotice> => ({
      user: { id: due.owner, name: due.ownerName, optedOut: due.optedOut }, bot: { id: due.bot, name: due.botName },
      since: due.firstAt.toISOString(), channels: due.channels,
      dm: due.optedOut ? { state: "skipped", result: "opted out" } : { state: "would_send", reach: await this.dmReach(due.owner) },
      email: !due.email ? { state: "no_email" } : due.optedOut ? { state: "skipped", result: "opted out", address: maskEmail(due.email) } : { state: "would_send", address: maskEmail(due.email) },
      message: textOf(due.notice),
    });
    const schedulePauses = await Promise.all((await this.dueSchedulePauses()).map(planned));
    const notAdded = await Promise.all((await this.dueNotAdded()).map(planned));
    // Paid credits on: bots that used their free AI today (an owner holding credits is skipped; one whose credits
    // couldn't be read waits).
    const freeAi = await Promise.all((await this.dueFreeAi()).map(async (due): Promise<PlannedFreeAiNotice> => {
      const skip = due.optedOut ? "opted out" : due.skip ?? (due.credits === null ? "couldn't read their credits: tried next round" : null);
      return {
        user: { id: due.owner, name: due.ownerName, optedOut: due.optedOut }, bot: { id: due.bot, name: due.botName }, since: due.firstAt.toISOString(), credits: due.credits,
        dm: skip ? { state: "skipped", result: skip } : { state: "would_send", reach: await this.dmReach(due.owner) },
        email: !due.email ? { state: "no_email" } : skip ? { state: "skipped", result: skip, address: maskEmail(due.email) } : { state: "would_send", address: maskEmail(due.email) },
        message: textOf(due.notice),
      };
    }));
    return { sending: this.options.send, sendingTips: this.options.send && this.options.sendTips !== false,
      sendingWinBack: this.options.send && this.options.sendTips !== false && this.options.tips?.options?.winBack === true, notices, permissions, hidden, placement, schedulePauses, notAdded,
      ...(this.options.paidCredits ? { freeAi } : {}), tips: await this.options.tips?.plan() ?? [] };
  }
}

/**
 * Discord refused delivery to this person. Their DMs are closed to camel (50007), they share no server with camel
 * and haven't added it to their apps (50278), or Discord limited DMs to them (340002). Recorded as `unreachable`.
 */
export const dmUnreachable = finalDmRefusal;

/** Discord's SUPPRESS_EMBEDS message flag: the links stay links, without previews. */
const SUPPRESS_EMBEDS = 1 << 2;

/** The shared camel app sends a private owner notice. */
export async function ownerNoticeDm(rest: DiscordRest, user: string, text: string, components?: unknown[], plain?: string, kind = "owner"): Promise<void> {
  const dmSource = { kind: "notice" as const, notice: kind, person: user };
  const channel = (await rest.post<{ id: string }>("/users/@me/channels", { dmSource, body: { recipient_id: user } })).id;
  const send = (content: string, rows?: unknown[]) =>
    rest.post(`/channels/${channel}/messages`, { dm: true, dmSource, body: { content, flags: SUPPRESS_EMBEDS, allowed_mentions: { parse: [] }, ...(rows?.length ? { components: rows } : {}) } });
  try {
    await send(text, components);
  } catch (error) {
    if (finalDmRefusal(error) || !components?.length || plain === undefined || !premiumRefused(error)) throw error;
    console.error(JSON.stringify({ type: "buy_buttons_refused", user, error: clip(error, 200) }));
    await send(plain);
  }
}

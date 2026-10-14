import type { Db } from "../db.ts";
import { EFFECTIVE_EMAIL_SQL } from "../api/contact-email.ts";
import type { Mailer } from "../api/issue-reports.ts";
import { camelBotsFrom } from "../api/mail.ts";
import { COLORS, button, callout, embed, heading, join, link, paragraph, statusPill, steps, strong, subheading, userEmail, type Content, type EmbedField } from "../api/user-email.ts";
import { BREAKER_DEFAULTS, stoppedActions, tripReason, type BreakerTrip } from "../discord/breaker.ts";
import { DiscordApiError, type DiscordRest } from "../discord/rest.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import { clip } from "./events.ts";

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
export function breakerNotice(bot: { id: string; name: string }, trip: Pick<BreakerTrip, "kind" | "max" | "until">, publicUrl: string, windowMin = BREAKER_DEFAULTS.windowMin): Notice {
  const until = `${trip.until.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const subject = `@${bot.name}: its ${stoppedActions()} are stopped until ${until}`;
  const page = new URL(`/bots/${bot.id}`, publicUrl).toString();
  const capital = (words: string) => `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
  return {
    subject,
    text: [
      `Your bot @${bot.name} went past camel bots' limit: ${tripReason(trip, windowMin)}. Its ${stoppedActions()} are refused until ${until}. Everything else it does still works.`,
      "",
      `If a command or a loop went wrong, its logs show each action: ${page} (camel-builder can fix it). If you meant it, it works again after that time.`,
      "",
      `You get this because you run @${bot.name} on camel bots. To stop these messages, open ${publicUrl}, click your avatar, and turn off "${OPT_OUT}".`,
    ].join("\n"),
    html: userEmail({
      title: subject, preheader: `Its ${stoppedActions()} are refused until ${until}. Everything else it does still works.`, publicUrl,
      body: [
        statusPill("stopped"),
        heading(`@${bot.name} went past its limit`),
        paragraph("camel bots paused some of its actions to protect your server from a runaway bot. Everything else it does still works."),
        embed({
          color: COLORS.amber,
          fields: [
            [{ name: "Why", value: capital(tripReason(trip, windowMin)) }],
            [{ name: `Refused until ${until}`, value: capital(stoppedActions()) }],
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
export async function permissionProblems(db: Db): Promise<PermissionProblem[]> {
  const { windowMin } = PERMISSION_LIMITS;
  const { rows } = await db.query(`
    select e.bot, d.name as bot_name, b.owner, a.name as app_name, e.channel, e.error, e.at
    from bot_events e join discord_bots d using (bot) join app_bots b using (bot) left join discord_apps a on a.application_id = d.app
    where e.at > now() - make_interval(mins => $1) and not e.ok and e.error like '%(50013) Missing Permissions%' and not b.paused
    order by e.id desc limit 5000`, [windowMin]);
  const bots = new Map<string, PermissionProblem>();
  for (const row of rows) {
    const call = refusedCall(row.error);
    const problem: PermissionProblem = bots.get(row.bot) ?? { bot: row.bot, botName: row.bot_name, owner: row.owner, appName: row.app_name ?? null, refused: 0, firstAt: row.at, lastAt: row.at, channels: [] };
    bots.set(row.bot, problem);
    problem.refused++;
    if (row.at < problem.firstAt) problem.firstAt = row.at;
    if (row.at > problem.lastAt) problem.lastAt = row.at;
    const id = call.channel ?? row.channel;
    if (!id) continue;
    const channel = problem.channels.find(entry => entry.id === id);
    if (channel) { channel.refused++; channel.permission ??= call.permission; }
    else problem.channels.push({ id, name: null, guildName: null, permission: call.permission, refused: 1 });
  }
  const ids = [...bots.values()].flatMap(problem => problem.channels.map(channel => channel.id));
  const { rows: names } = ids.length
    ? await db.query("select c.channel, c.name, g.name as guild_name from bot_channels c left join discord_guilds g on g.guild = c.guild where c.channel = any($1)", [ids])
    : { rows: [] as Array<Record<string, any>> };
  for (const problem of bots.values()) {
    for (const channel of problem.channels) {
      const known = names.find(row => row.channel === channel.id);
      if (known) Object.assign(channel, { name: known.name, guildName: known.guild_name ?? null });
    }
    problem.channels.sort((a, b) => b.refused - a.refused);
  }
  return [...bots.values()].sort((a, b) => b.refused - a.refused || a.bot.localeCompare(b.bot));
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
  const where = shown.length
    ? `${shown.map(place).join(shown.length === 2 && !more ? " and " : ", ")}${more ? ` and ${more} more channel${more === 1 ? "" : "s"}` : ""}`
    : "a channel";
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
      `Your bot ${at} can't ${verb} in ${where}. Discord blocked it ${problem.refused} times in the last hour (Missing Permissions): its role, ${role}, needs ${needs} there.`,
      "",
      "To fix it, someone who manages that server:",
      "1. Opens the channel's settings > Permissions.",
      `2. Adds the ${role} role (or picks it) and allows ${allow}.`,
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

export interface OwnerNoticesOptions {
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
    let sent = 0;
    if (this.options.send) sent = await this.deliver() + await this.deliverBreakers() + await this.deliverPermissions();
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
        insert into app_incidents (app, owner, bot, reason, since) values ($1, $2, $3, $4, $5)
        on conflict (app) where resolved_at is null do update set reason = excluded.reason, bot = excluded.bot
        returning (xmax = 0) as inserted`, [app.app, app.owner, app.bot, app.reason, app.since]);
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
      returning m.bot, m.kind, m.max, m.until, d.name, b.owner, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_offline`);
    let sent = 0;
    for (const row of rows) {
      const notice = breakerNotice({ id: row.bot, name: row.name }, row as BreakerTrip, publicUrl);
      const results: string[] = [];
      for (const channel of ["dm", "email"] as const) {
        if (channel === "email" && (!row.email || !mail)) continue;
        if (!row.notify_offline) { results.push(`${channel}: opted out`); continue; }
        try {
          if (channel === "dm") await this.dm(row.owner, notice.text);
          else await mail!.mailer.send({ to: [row.email], from: camelBotsFrom(mail!.from), subject: notice.subject, text: `${notice.text}\n`, html: notice.html }, AbortSignal.timeout(15_000));
          results.push(`${channel}: sent`);
          sent++;
          console.log(JSON.stringify({ type: "owner_notice_sent", user: row.owner, bot: row.bot, kind: "moderation_breaker", channel }));
        } catch (error) {
          results.push(`${channel}: ${clip(error, 120)}`);
          console.error(JSON.stringify({ type: "owner_notice_failed", user: row.owner, bot: row.bot, kind: "moderation_breaker", channel, error: clip(error, 200) }));
        }
      }
      await db.query("update moderation_breakers set notice = $2 where bot = $1", [row.bot, results.join("; ")]);
    }
    return sent;
  }

  /**
   * Tell the owner of each bot whose sends Discord refuses for Missing Permissions (`permissionDue`), naming the
   * channels they weren't told about in PERMISSION_LIMITS.channelDays, at most once a bot in `quietHours`: claimed first
   * (permission_notices, `pending`), so a crash never tells them twice, then a DM and an email, one try each. How many went.
   */
  async deliverPermissions(): Promise<number> {
    const { db, mail } = this.options;
    let sent = 0;
    for (const problem of await this.duePermissions()) {
      const { owner, notice, email, optedOut, channels } = problem;
      for (const via of ["dm", "email"] as const) {
        if (via === "email" && (!email || !mail)) continue;
        if (optedOut) { await this.recordPermission(problem.bot, owner, channels, problem.permission, via, "skipped", "opted out"); continue; }
        const id = await this.recordPermission(problem.bot, owner, channels, problem.permission, via, "pending", null);
        let result = "sent", detail: string | null = null;
        try {
          if (via === "dm") await this.dm(owner, notice.text);
          else await mail!.mailer.send({ to: [email!], from: camelBotsFrom(mail!.from), subject: notice.subject, text: `${notice.text}\n`, html: notice.html }, AbortSignal.timeout(15_000));
          sent++;
          console.log(JSON.stringify({ type: "owner_notice_sent", user: owner, bot: problem.bot, kind: "missing_permissions", channel: via }));
        } catch (error) {
          result = via === "dm" && error instanceof DiscordApiError && error.code === 50007 ? "unreachable" : "failed";
          detail = clip(error, 200);
          console.error(JSON.stringify({ type: "owner_notice_failed", user: owner, bot: problem.bot, kind: "missing_permissions", channel: via, error: detail }));
        }
        await db.query("update permission_notices set result = $2, detail = $3 where id = $1", [id, result, detail]);
      }
    }
    return sent;
  }

  /**
   * The permission notices due now (`permissionDue`), each with the channels not named to that owner lately: none
   * for a bot whose owner heard about it in `quietHours`, or whose every channel was named in `channelDays`.
   */
  private async duePermissions() {
    const { db, publicUrl } = this.options;
    const due = [];
    for (const problem of await permissionProblems(db)) {
      if (!permissionDue(problem)) continue;
      const { rows: [told] } = await db.query(`
        select bool_or(at > now() - make_interval(hours => $2)) as lately,
          coalesce(array_agg(distinct c) filter (where c is not null), '{}') as named
        from permission_notices left join lateral unnest(channels) as c on true
        where bot = $1 and at > now() - make_interval(days => $3)`, [problem.bot, PERMISSION_LIMITS.quietHours, PERMISSION_LIMITS.channelDays]);
      if (told?.lately) continue;
      const channels = problem.channels.filter(channel => !(told?.named ?? []).includes(channel.id));
      if (!channels.length && problem.channels.length) continue;
      const { rows: [user] } = await db.query(`select u.name, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_offline from users u where u.id = $1`, [problem.owner]);
      const shown = channels.slice(0, PERMISSION_LIMITS.channels);
      // The refusals in the channels it names (all of them when none is known).
      const refused = channels.length ? channels.reduce((sum, channel) => sum + channel.refused, 0) : problem.refused;
      due.push({
        bot: problem.bot, botName: problem.botName, owner: problem.owner, ownerName: (user?.name ?? null) as string | null, email: (user?.email ?? null) as string | null,
        optedOut: user?.notify_offline === false, refused, firstAt: problem.firstAt,
        channels: shown.map(channel => channel.id), permission: shown.find(channel => channel.permission)?.permission ?? null,
        notice: permissionNotice({ ...problem, refused, channels }, publicUrl),
      });
    }
    return due;
  }

  private async recordPermission(bot: string, user: string, channels: string[], permission: string | null, via: Channel, result: string, detail: string | null): Promise<number> {
    const { rows } = await this.options.db.query(
      "insert into permission_notices (bot, user_id, channels, permission, via, result, detail) values ($1, $2, $3, $4, $5, $6, $7) returning id",
      [bot, user, channels, permission, via, result, detail]);
    return rows[0].id;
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
      if (channel === "dm") await this.dm(user, notice.text);
      else await this.options.mail!.mailer.send({ to: [email!], from: camelBotsFrom(this.options.mail!.from), subject: notice.subject, text: `${notice.text}\n`, html: notice.html }, AbortSignal.timeout(15_000));
      await this.record(incident, user, app, kind, channel, "sent", null);
      console.log(JSON.stringify({ type: "owner_notice_sent", user, app, kind, channel }));
      return true;
    } catch (error) {
      // 50007: Discord won't let camel DM them (no shared server, DMs closed, or camel not added to their apps). Final.
      const unreachable = channel === "dm" && error instanceof DiscordApiError && error.code === 50007;
      await this.record(incident, user, app, kind, channel, unreachable ? "unreachable" : "failed", clip(error, 200));
      console.error(JSON.stringify({ type: "owner_notice_failed", user, app, kind, channel, unreachable, error: clip(error, 200) }));
      return false;
    }
  }

  /** A DM from the shared camel app: plain text, no link previews, no mentions. */
  private async dm(user: string, text: string) {
    const { rest } = this.options;
    const channel = (await rest.post<{ id: string }>("/users/@me/channels", { body: { recipient_id: user } })).id;
    await rest.post(`/channels/${channel}/messages`, { body: { content: text, flags: SUPPRESS_EMBEDS, allowed_mentions: { parse: [] } } });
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
  async plan(): Promise<{ sending: boolean; notices: PlannedNotice[]; permissions: PlannedPermissionNotice[] }> {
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
    return { sending: this.options.send, notices, permissions };
  }
}

/** Discord's SUPPRESS_EMBEDS message flag: the links stay links, without previews. */
const SUPPRESS_EMBEDS = 1 << 2;

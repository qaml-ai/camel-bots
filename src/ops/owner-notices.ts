import type { Db } from "../db.ts";
import type { Mailer } from "../api/issue-reports.ts";
import { DiscordApiError, type DiscordRest } from "../discord/rest.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import { clip } from "./events.ts";

/**
 * Telling owners their own app's bot went offline (docs/operations/owner-notices.md). Every few minutes, on whichever
 * node holds the `ops:owner-notices` lease: an own app that runs a bot and is down (its token reset: needs_token; turned
 * off: disabled; its gateway offline or reconnecting) is an incident (app_incidents) until it is ready and connected
 * again. Once one has lasted `downMin`, its owner is told once: a DM from the shared camel app, and an email when we
 * have their verified address. When it recovers, whoever was told hears it's back. Every attempt is in owner_notices.
 * The web app shows owners their open incidents too (`ownerProblems`), and that is recorded as the `app` channel: an
 * owner camel can't DM and has no email for is `unreached` (`incidentReach`) until they open the site.
 *
 * Sending is off unless `send` is set (OWNER_NOTICES=send): incidents are still kept, and `plan` lists who would be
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
  /** A DM Discord refused (`DM_REFUSED`) isn't tried again for this owner, for another incident, for this long. */
  refusedHours: 24,
  /** How long a problem that cleared stays in the web app, as back online, for an owner who saw it there. */
  backHours: 24,
});

/**
 * Discord's codes for "camel can't DM this person", final for an incident: 50007 (they closed DMs, or share no server
 * with camel), 50278 (no mutual guilds: what Discord says when they share no server with camel and haven't added it to
 * their apps), 10013 (no such user).
 */
export const DM_REFUSED: ReadonlySet<number> = new Set([50007, 50278, 10013]);

export type DownReason = "needs_token" | "disabled" | "offline";
export type Channel = "dm" | "email";
/** How an incident's owner was told: `app` is the web app showing it to them (`ownerProblems`). */
export type NoticeChannel = Channel | "app";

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
    where a.status <> 'ready' or a.gateway_state in ('offline', 'reconnecting')`);
  return rows.map(row => {
    const reason: DownReason = row.status === "needs_token" ? "needs_token" : row.status === "disabled" ? "disabled" : "offline";
    return {
      app: row.application_id, appName: row.name, bot: row.bot, botName: row.bot_name, owner: row.owner, reason,
      since: reason === "offline" ? row.gateway_since ?? row.updated_at : row.updated_at,
      detail: reason === "offline" ? row.gateway_detail ?? null : null,
    };
  });
}

/**
 * Whether an open incident's owner knows: `told` (a DM or an email went, or the web app showed it to them), `skipped`
 * (they turned the notices off, or were told about this app lately), `waiting` (not `downMin` yet, or a channel is
 * still being tried), or `unreached`: every channel there is settled and none went through (the DM refused, or failed
 * `attempts` times, and no email, or the email failed too). The web app reaches them still, once they open it.
 */
export type Reach = "told" | "skipped" | "waiting" | "unreached";

/** Each open incident's reach (`Reach`), from owner_notices. `mail`: whether emails go at all (without, no one has one). */
export async function incidentReach(db: Db, mail: boolean): Promise<Array<{ incident: number; owner: string; app: string; reach: Reach }>> {
  const { rows } = await db.query(`
    select i.id, i.owner, i.app, case
      when coalesce(bool_or(n.result = 'sent'), false) then 'told'
      when coalesce(bool_or(n.result = 'skipped'), false) then 'skipped'
      when i.since > now() - make_interval(mins => $1) then 'waiting'
      when (coalesce(bool_or(n.channel = 'dm' and n.result <> 'failed'), false) or count(*) filter (where n.channel = 'dm' and n.result = 'failed') >= $2)
        and (not $3 or u.email is null or coalesce(bool_or(n.channel = 'email' and n.result <> 'failed'), false) or count(*) filter (where n.channel = 'email' and n.result = 'failed') >= $2)
        then 'unreached'
      else 'waiting' end as reach
    from app_incidents i join users u on u.id = i.owner left join owner_notices n on n.incident = i.id and n.kind = 'offline'
    where i.resolved_at is null group by i.id, u.email order by i.id`, [NOTICE_LIMITS.downMin, NOTICE_LIMITS.attempts, mail]);
  return rows.map(row => ({ incident: Number(row.id), owner: row.owner, app: row.app, reach: row.reach }));
}

/** How many own apps are down (open incidents), and how many owners of them no notice reached (`unreached`). */
export async function reachSummary(db: Db, mail: boolean): Promise<{ down: number; unreached: number; unreachedOwners: number }> {
  const reach = await incidentReach(db, mail);
  const unreached = reach.filter(row => row.reach === "unreached");
  return { down: reach.length, unreached: unreached.length, unreachedOwners: new Set(unreached.map(row => row.owner)).size };
}

/** One of an owner's bots the web app tells them about (GET /api/me/problems): down now, or back after they saw it down. */
export interface OwnerProblem {
  /** The incident's id. */
  id: string;
  bot: { id: string; name: string };
  app: { id: string; name: string };
  reason: DownReason;
  since: string;
  /** The gateway's reason, in words, when offline. */
  detail: string | null;
  /** `back`: it cleared; dismissable from then on. */
  state: "down" | "back";
}

const problemsQuery = (where: string) => `
  select i.id, i.bot, i.app, i.reason, i.since, i.resolved_at, d.name as bot_name, a.name as app_name, a.gateway_detail,
    (a.status = 'ready' and a.gateway_state = 'connected') as live,
    exists (select 1 from owner_notices n where n.incident = i.id and n.channel = 'app' and n.kind = 'offline') as seen
  from app_incidents i join discord_apps a on a.application_id = i.app and a.owner = i.owner join discord_bots d on d.bot = i.bot and d.app = i.app
  where i.owner = $1 and (i.resolved_at is null or (i.recovered and i.resolved_at > now() - make_interval(hours => $2)))
    and not exists (select 1 from owner_notices n where n.incident = i.id and n.channel = 'app' and n.kind = 'recovered') ${where}
  order by i.since, i.id`;

const problemOf = (row: Record<string, any>): OwnerProblem & { seen: boolean } => ({
  id: String(row.id), bot: { id: row.bot, name: row.bot_name }, app: { id: row.app, name: row.app_name }, reason: row.reason,
  since: new Date(row.since).toISOString(), detail: row.reason === "offline" ? row.gateway_detail ?? null : null,
  state: row.resolved_at ? "back" : "down", seen: Boolean(row.seen),
});

/**
 * What the web app shows `owner` about their own bots: the incidents the notices keep, open ones as `down` (but for one
 * whose app is ready and connected again, which the next round closes), and those that cleared in the last `backHours`
 * after they saw them down, as `back` until they dismiss them. Only their own apps' (still theirs, still running that bot).
 * Showing one that's down is recorded (owner_notices, channel `app`): they know, so it isn't `unreached`.
 */
export async function ownerProblems(db: Db, owner: string): Promise<OwnerProblem[]> {
  const { rows } = await db.query(problemsQuery(""), [owner, NOTICE_LIMITS.backHours]);
  const problems = rows.filter(row => row.resolved_at || !row.live).map(problemOf).filter(problem => problem.state === "down" || problem.seen);
  const shown = problems.filter(problem => problem.state === "down" && !problem.seen);
  if (shown.length) {
    await db.query(`
      insert into owner_notices (incident, user_id, app, kind, channel, result)
      select id, $1, app, 'offline', 'app', 'sent' from app_incidents where id = any($2::bigint[])
        and not exists (select 1 from owner_notices n where n.incident = app_incidents.id and n.channel = 'app' and n.kind = 'offline')`,
      [owner, shown.map(problem => problem.id)]);
  }
  return problems.map(({ seen: _seen, ...problem }) => problem);
}

/** Dismiss one of `owner`'s problems: only once it's back (`down` while it isn't), and only theirs (`not_found`). */
export async function dismissProblem(db: Db, owner: string, id: string): Promise<"dismissed" | "down" | "not_found"> {
  if (!/^\d{1,18}$/.test(id)) return "not_found";
  const { rows: [row] } = await db.query(problemsQuery("and i.id = $3"), [owner, NOTICE_LIMITS.backHours, id]);
  if (!row || (!row.resolved_at && row.live)) return "not_found";
  const problem = problemOf(row);
  if (problem.state === "down") return "down";
  await db.query("insert into owner_notices (incident, user_id, app, kind, channel, result) values ($1, $2, $3, 'recovered', 'app', 'sent')", [id, owner, problem.app.id]);
  return "dismissed";
}

/** The link to an app's Bot page in the developer portal, where its token is reset. */
export const portalUrl = (app: string) => `https://discord.com/developers/applications/${app}/bot`;
/** The bot's page on camel bots with its token card open (web/src/router.tsx: `fix=token`). */
export const tokenPageUrl = (publicUrl: string, bot: string) => new URL(`/bots/${bot}?fix=token`, publicUrl).toString();

/** What the owner is told when the app went down: one text for a DM and an email (the email adds a subject). */
export function offlineNotice(down: Pick<DownApp, "app" | "appName" | "bot" | "botName" | "reason" | "detail">, publicUrl: string): { subject: string; text: string } {
  const page = new URL(`/bots/${down.bot}`, publicUrl).toString();
  const footer = `You get this because you run @${down.botName} on camel bots. To stop these messages, open ${publicUrl}, click your avatar, and turn off "Tell me when a bot goes offline".`;
  if (down.reason === "needs_token") {
    return {
      subject: `@${down.botName} is offline: Discord reset ${down.appName}'s token`,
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
    };
  }
  if (down.reason === "disabled") {
    return {
      subject: `@${down.botName} is offline: ${down.appName} is turned off`,
      text: [
        `Your bot @${down.botName} is offline: its Discord app ${down.appName} is turned off on camel bots.`,
        `Switch it to another app on its page: ${page}`,
        "",
        footer,
      ].join("\n"),
    };
  }
  return {
    subject: `@${down.botName} is offline`,
    text: [
      `Your bot @${down.botName} has been offline for a while: its Discord app ${down.appName} can't connect to Discord${down.detail ? ` (${down.detail})` : ""}. camel bots keeps reconnecting it.`,
      `Its page says what's wrong and what to do: ${page}`,
      "",
      footer,
    ].join("\n"),
  };
}

/** What whoever was told hears once it's back. */
export function recoveredNotice(down: { botName: string; appName: string }, publicUrl: string): { subject: string; text: string } {
  return {
    subject: `@${down.botName} is back online`,
    text: `Your bot @${down.botName} is back online (${down.appName}). Nothing more to do.\n\nTo stop these messages, open ${publicUrl}, click your avatar, and turn off "Tell me when a bot goes offline".`,
  };
}

export interface OwnerNoticesOptions {
  db: Db;
  ownership: Ownership;
  /** The shared camel app's REST client: its DMs. */
  rest: DiscordRest;
  publicUrl: string;
  mail?: { mailer: Mailer; from: string };
  /** Whether to send at all (OWNER_NOTICES=send). Off: incidents are kept, nothing is sent. */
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
  /** Whether the owner knows (`Reach`): `waiting` for an app down too briefly to have an incident yet. */
  reach: Reach;
  /** `detail`: what Discord said to the last DM, when it didn't go (its code: 50007, 50278). */
  dm: { state: "would_send" | "done" | "skipped"; result?: string; detail?: string; reach?: DmReach };
  email: { state: "would_send" | "done" | "skipped" | "no_email"; result?: string; address?: string };
  message: { subject: string; text: string };
}

/** `ana@example.com` as `a**@example.com`: enough to tell addresses apart, not to read them. */
export const maskEmail = (address: string) => address.replace(/^(.)([^@]*)@/, (_all, first: string, rest: string) => `${first}${"*".repeat(Math.min(rest.length, 6))}@`);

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
    if (this.options.send) sent = await this.deliver();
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
      select i.id, i.app, i.owner, i.bot, i.reason, a.name as app_name, d.name as bot_name, a.gateway_detail, u.email, u.notify_offline
      from app_incidents i join discord_apps a on a.application_id = i.app join discord_bots d on d.bot = i.bot join users u on u.id = i.owner
      where i.resolved_at is null and i.since < now() - make_interval(mins => $1)`, [NOTICE_LIMITS.downMin]);
    for (const row of due) {
      const notice = offlineNotice(downOf(row), publicUrl);
      const tried = await this.tries(row.id, "offline");
      for (const channel of ["dm", "email"] as const) {
        if (finished(tried[channel]) || (channel === "email" && (!row.email || !this.options.mail))) continue;
        const skip = !row.notify_offline ? "opted out" : await this.toldLately(row.owner, row.app, channel, row.id);
        const refused = !skip && channel === "dm" ? await this.refusedLately(row.owner, row.id) : null;
        if (skip) await this.record(row.id, row.owner, row.app, "offline", channel, "skipped", skip);
        else if (refused) await this.record(row.id, row.owner, row.app, "offline", channel, "unreachable", refused);
        else if (await this.attempt(row.id, row.owner, row.app, "offline", channel, notice, row.email)) sent++;
      }
    }
    // Back online: each channel that was told it went offline, once.
    const { rows: back } = await db.query(`
      select i.id, i.app, i.owner, a.name as app_name, d.name as bot_name, u.email, u.notify_offline
      from app_incidents i join discord_apps a on a.application_id = i.app join discord_bots d on d.bot = i.bot join users u on u.id = i.owner
      where i.recovered and i.resolved_at > now() - interval '1 day'
        and exists (select 1 from owner_notices n where n.incident = i.id and n.kind = 'offline' and n.result = 'sent')`);
    for (const row of back) {
      if (!row.notify_offline) continue;
      const [told, tried] = await Promise.all([this.tries(row.id, "offline"), this.tries(row.id, "recovered")]);
      for (const channel of ["dm", "email"] as const) {
        if (!told[channel].includes("sent") || finished(tried[channel]) || (channel === "email" && (!row.email || !this.options.mail))) continue;
        if (await this.attempt(row.id, row.owner, row.app, "recovered", channel, recoveredNotice({ botName: row.bot_name, appName: row.app_name }, publicUrl), row.email)) sent++;
      }
    }
    return sent;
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

  /** Why not to try a DM: Discord refused one to them (for another incident) lately, and none went through since. */
  private async refusedLately(user: string, incident: number): Promise<string | null> {
    const { rows: [last] } = await this.options.db.query(`
      select result, detail from owner_notices where user_id = $1 and channel = 'dm' and incident <> $2 and result in ('sent', 'unreachable')
        and at > now() - make_interval(hours => $3) order by id desc limit 1`, [user, incident, NOTICE_LIMITS.refusedHours]);
    return last?.result === "unreachable" ? clip(`not tried: Discord refused a DM to them in the last ${NOTICE_LIMITS.refusedHours} hours (${last.detail ?? "no detail"})`, 200) : null;
  }

  private async record(incident: number, user: string, app: string, kind: "offline" | "recovered", channel: Channel, result: string, detail: string | null) {
    await this.options.db.query("insert into owner_notices (incident, user_id, app, kind, channel, result, detail) values ($1, $2, $3, $4, $5, $6, $7)",
      [incident, user, app, kind, channel, result, detail]);
  }

  /** Send one notice and record how it went. Whether it was sent. */
  private async attempt(incident: number, user: string, app: string, kind: "offline" | "recovered", channel: Channel, notice: { subject: string; text: string }, email: string | null): Promise<boolean> {
    try {
      if (channel === "dm") await this.dm(user, notice.text);
      else await this.options.mail!.mailer.send({ to: [email!], from: this.options.mail!.from, subject: notice.subject, text: `${notice.text}\n` }, AbortSignal.timeout(15_000));
      await this.record(incident, user, app, kind, channel, "sent", null);
      console.log(JSON.stringify({ type: "owner_notice_sent", user, app, kind, channel }));
      return true;
    } catch (error) {
      // Discord won't let camel DM them (no shared server, DMs closed, or camel not added to their apps). Final.
      const unreachable = channel === "dm" && error instanceof DiscordApiError && error.code !== undefined && DM_REFUSED.has(error.code);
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
  async plan(): Promise<{ sending: boolean; notices: PlannedNotice[] }> {
    const { db, publicUrl } = this.options;
    const down = await downApps(db);
    const notices: PlannedNotice[] = [];
    const reach = new Map((await incidentReach(db, !!this.options.mail)).map(row => [row.incident, row.reach]));
    for (const app of down) {
      const { rows: [user] } = await db.query("select name, email, notify_offline from users where id = $1", [app.owner]);
      const { rows: [incident] } = await db.query("select id, since from app_incidents where app = $1 and resolved_at is null", [app.app]);
      const since: Date = incident?.since ?? app.since;
      const tried = incident ? await this.tries(incident.id, "offline") : { dm: [], email: [] };
      const optedOut = user?.notify_offline === false;
      const skip = async (channel: Channel) => optedOut ? "opted out" : await this.toldLately(app.owner, app.app, channel, incident?.id ?? 0);
      const dmSkip = finished(tried.dm) ? null : (await skip("dm")) ?? (incident ? await this.refusedLately(app.owner, incident.id) : null);
      const { rows: [lastDm] } = incident
        ? await db.query("select detail from owner_notices where incident = $1 and kind = 'offline' and channel = 'dm' and detail is not null order by id desc limit 1", [incident.id])
        : { rows: [] };
      const emailSkip = !user?.email || finished(tried.email) ? null : await skip("email");
      const address = user?.email ? maskEmail(user.email) : undefined;
      notices.push({
        user: { id: app.owner, name: user?.name ?? null, optedOut },
        app: { id: app.app, name: app.appName },
        bot: { id: app.bot, name: app.botName },
        reason: app.reason, since: since.toISOString(), due: Date.now() - since.getTime() >= NOTICE_LIMITS.downMin * 60_000,
        reach: (incident && reach.get(Number(incident.id))) || "waiting",
        dm: finished(tried.dm) ? { state: "done", result: tried.dm.join(", "), ...(lastDm ? { detail: lastDm.detail } : {}) }
          : dmSkip ? { state: "skipped", result: dmSkip }
          : { state: "would_send", reach: await this.dmReach(app.owner) },
        email: !address ? { state: "no_email" }
          : finished(tried.email) ? { state: "done", result: tried.email.join(", "), address }
          : emailSkip ? { state: "skipped", result: emailSkip, address }
          : { state: "would_send", address },
        message: offlineNotice(app, publicUrl),
      });
    }
    return { sending: this.options.send, notices };
  }
}

/** Discord's SUPPRESS_EMBEDS message flag: the links stay links, without previews. */
const SUPPRESS_EMBEDS = 1 << 2;

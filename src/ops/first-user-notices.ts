import { Agents } from "@camelai/run";
import type { Db } from "../db.ts";
import type { Snowflake } from "../types.ts";
import { EFFECTIVE_EMAIL_SQL } from "../api/contact-email.ts";
import type { Mailer } from "../api/issue-reports.ts";
import { camelBotsFrom } from "../api/mail.ts";
import { COLORS, button, callout, heading, join, link, paragraph, userEmail, type Content } from "../api/user-email.ts";
import { askUrl, commandText, type FirstUsers, type HelloBot, type HelloDraft } from "../api/first-users.ts";
import { DATA_POLICY } from "../app/camelrun.ts";
import { AI_RUN_RETENTION_S } from "../app/ai.ts";
import { BUILDER, ButtonStyle, ComponentType, MessageFlags, type DiscordRest } from "../discord/index.ts";
import { dmUnreachable, maskEmail, type Notice } from "./owner-notices.ts";
import { USAGE_SQL } from "./queries.ts";
import { clip, opsEvent } from "./events.ts";

/**
 * First real users' notices (docs/operations/owner-notices.md, "First real users"; migrations/119): owner notices of
 * their own kinds, sent by the owner notices' round, about a bot's first users (src/api/first-users.ts has its hello).
 *
 * - **follow_up**, the day-3 follow-up: the test arm only, once per bot ever. Three days after its go-live, when nobody
 *   but its owner has used it and its hello wasn't posted, at the hour its owner is usually active (`usualHour`):
 *   "About pip in Dice Goblins. pip's ready whenever your group is. Want it to say hi in #general?", with Post it, Not
 *   now and Stop these. A DM from camelBot, or an email when the DM doesn't go (its Post it opens camel-builder with
 *   the hello asked for).
 * - **first_user**, the first user besides the owner: everyone (not part of the A/B), for bots that went live after it
 *   shipped (`bot_go_lives.notices`). Each round reads the last minutes of bot_events by time; the first 'used' event by
 *   someone else is kept (`first_other_at`), and the owner is told at once, but not in their quiet hours (`quiet`):
 *   "Someone in Dice Goblins just used /pip roll. That's pip's first user besides you. Want to add something next, like
 *   advantage rolls?", the idea from one small, cheap model call on the bot's description and commands (`ideaOf`;
 *   without one, "Want to add something next?" with Open camel-builder). Its buttons ask camel-builder, in the DM (or the
 *   web chat, from an email).
 *
 * Both honor "Tips for getting my bots used" (users.notify_tips; their Stop these turns it off), never "Tell me when a
 * bot has a problem". Each is a first_user_notices row per bot, kind and channel, claimed `pending` before it's sent.
 */

export const TIPS_OPT_OUT = "Tips for getting my bots used";

export const FIRST_USER_LIMITS = Object.freeze({
  /** How long after its go-live a bot's follow-up is due (at its owner's usual hour from then). */
  followUpDays: 3,
  /** A follow-up not sent this long after it was due is left (missed). */
  followUpLateHours: 24,
  /** How far back each round reads bots' events for a first user besides the owner (the round is every 2 minutes). */
  scanMinutes: 30,
  /** A first user found more than this after the use isn't "just" one: kept, but not told (missed). */
  freshMinutes: 120,
  /** How far back an owner's activity says when they are usually active. */
  activityDays: 30,
  /** Hours this far from an owner's usual hour, or farther, are their quiet hours (9 of the 24). */
  quietHours: 8,
  /** The idea's model call. */
  idea: { usd: 0.01, seconds: 20, outputTokens: 400 },
});

const HOUR = 3_600_000;

/**
 * The UTC hour someone is usually active, from the hours of what they did (circular: 23 and 1 are near), or null with
 * nothing to go by.
 */
export function usualHour(hours: readonly number[]): number | null {
  if (!hours.length) return null;
  let x = 0, y = 0;
  for (const hour of hours) {
    const angle = (hour / 24) * 2 * Math.PI;
    x += Math.cos(angle);
    y += Math.sin(angle);
  }
  // Spread evenly (no hour stands out): the first one.
  if (Math.hypot(x, y) < 1e-9) return hours[0]!;
  return ((Math.round((Math.atan2(y, x) / (2 * Math.PI)) * 24) % 24) + 24) % 24;
}

/** Whether `hour` (UTC) is in the quiet hours of someone usually active at `usual`: FIRST_USER_LIMITS.quietHours away or more. */
export function quiet(hour: number, usual: number): boolean {
  const apart = Math.abs(hour - usual) % 24;
  return Math.min(apart, 24 - apart) >= FIRST_USER_LIMITS.quietHours;
}

/** When a bot's follow-up is due: the first time its owner's usual hour comes, on or after `followUpDays` after its go-live. */
export function followUpDue(liveAt: Date, usual: number): Date {
  const from = liveAt.getTime() + FIRST_USER_LIMITS.followUpDays * 24 * HOUR;
  let due = Math.ceil(from / HOUR) * HOUR;
  while (new Date(due).getUTCHours() !== usual) due += HOUR;
  return new Date(due);
}

/** A bot as the idea's model call sees it: its name, what its owner said it does, and its commands. */
export interface IdeaBot { name: string; description: string | null; commands: Array<{ name: string; description: string }> }

export const IDEA_INSTRUCTIONS = [
  "You suggest one small next feature for a Discord bot that someone made and that just got its first user.",
  "It must fit what the bot already does, be small enough to add in one step, and suit any server.",
  "Answer with the feature only: a short lowercase noun phrase of 2 to 5 words, with no punctuation, like: advantage rolls",
].join(" ");

/** What the idea's model call is given: the bot (its owner's words and its commands, as data). */
export function ideaInput(bot: IdeaBot): string {
  const commands = bot.commands.slice(0, 15).map(command => `- /${command.name}: ${clip(command.description, 100)}`).join("\n");
  return [`The bot: ${bot.name}`, `What it's for: ${clip(bot.description ?? "", 400) || "(not said)"}`, `Its commands:\n${commands || "(none)"}`].join("\n");
}

/** The idea in a model's answer, as a noun phrase of 2 to 5 words ("advantage rolls"); null when it isn't one. */
export function ideaOf(text: string | null | undefined): string | null {
  let idea = (text ?? "").trim().split("\n")[0]!.trim().replace(/^["'“”‘’`*]+|["'“”‘’`*.!?]+$/g, "").trim();
  idea = idea.replace(/^(?:add|adding)\s+/i, "").replace(/\s+/g, " ");
  if (!/^[\p{L}\p{N}][\p{L}\p{N} '’-]*$/u.test(idea) || idea.length > 40) return null;
  const words = idea.split(" ").length;
  if (words < 2 || words > 5) return null;
  return idea.charAt(0).toLowerCase() + idea.slice(1);
}

/**
 * The idea from camelRun: one small run on the bots' model (BOT_MODEL), on the server's own key (no one's budget), no
 * tools, its words checked by `ideaOf`; null when it fails or doesn't fit.
 */
export function camelRunIdeas(options: { url: string; apiKey: string; fetch?: typeof fetch; model?: string }): (bot: IdeaBot) => Promise<string | null> {
  const agents = new Agents({ url: options.url, apiKey: options.apiKey, ...(options.fetch ? { fetch: options.fetch } : {}) });
  const { usd, seconds, outputTokens } = FIRST_USER_LIMITS.idea;
  return async bot => {
    try {
      const run = await agents.run({
        input: ideaInput(bot), instructions: IDEA_INSTRUCTIONS, ...(options.model ? { model: options.model } : {}),
        codeMode: false, fileTools: false, maxOutputTokens: outputTokens, spendLimit: { usd }, runLimits: { maxSeconds: seconds },
        retentionSeconds: AI_RUN_RETENTION_S, name: "camelBots first-user idea", ...DATA_POLICY, throwOnError: false,
        signal: AbortSignal.timeout((seconds + 20) * 1000),
      });
      const costUsd = Number(run.usage?.costUsd ?? 0) + Number(run.usage?.subagentCostUsd ?? 0);
      const idea = run.error ? null : ideaOf(run.text);
      console.log(JSON.stringify({ type: "first_user_idea", bot: bot.name, ok: !!idea, costUsd, ...(run.error ? { error: run.error.code } : {}) }));
      return idea;
    } catch (error) {
      console.error(JSON.stringify({ type: "first_user_idea_failed", bot: bot.name, error: (error as Error).message }));
      return null;
    }
  };
}

/** "Someone in Dice Goblins just used /pip roll.": what the first user did, as its owner would put it. */
export function firstUseLine(bot: HelloBot, use: { kind: string; name: string | null; group?: string | null }, guild: string | null): string {
  const who = guild ? `Someone in ${guild}` : "Someone";
  const did = use.kind === "command" && use.name ? `used ${commandText(bot, { name: use.name, ...(use.group ? { group: use.group } : {}) })}`
    : use.kind === "interaction" ? `used one of ${bot.name}'s buttons`
    : `used ${bot.name}`;
  return `${who} just ${did}.`;
}

type Component = Record<string, unknown>;
const NONE = { parse: [] as string[] };
/** Text cut to `length` with "…", its lines kept. */
const cut = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text;
const row = (components: Component[]): Component => ({ type: ComponentType.ACTION_ROW, components });
const custom = (label: string, style: number, id: string): Component => ({ type: ComponentType.BUTTON, style, label: clip(label, 80), custom_id: id });
/** Text lines as one email paragraph, kept apart. */
const lines = (text: string): Content => join(...text.split("\n").flatMap((line, index) => index ? [{ html: "<br>" }, line] : [line]));

/** A notice: its DM (content and buttons) and its email. */
export interface TipNotice { dm: { content: string; components: Component[] }; email: Notice }

const tipsFooter = (bot: string, publicUrl: string, stop: string | null): Content[] => [
  `You get this because you made @${bot} on camel bots.`,
  stop ? join("Don't want these? ", link(stop, "Stop these tips"), ".")
    : join("To stop these, open ", link(publicUrl, "camel bots"), `, click your avatar, and turn off “${TIPS_OPT_OUT}”.`),
];

/** The day-3 follow-up, by DM (Post it, Not now, Stop these) and by email (Post it opens camel-builder, its hello asked for). */
export function followUpNotice(draft: HelloDraft, publicUrl: string, stop: string | null): TipNotice {
  const name = draft.bot.name;
  const about = `About ${name} in ${draft.guild.name}.`;
  const asks = `${name}'s ready whenever your group is. Want it to say hi in`;
  const post = askUrl(publicUrl, draft.bot.id, `say hi in #${draft.channel.name}`);
  const subject = `About ${name} in ${draft.guild.name}`;
  return {
    dm: {
      content: cut(`**${about}** ${asks} <#${draft.channel.id}>?\n${draft.text.split("\n").map(line => `> ${line}`).join("\n")}`, 2_000),
      components: [row([
        custom("Post it", ButtonStyle.success, `fu:f:p:${draft.bot.id}`),
        custom("Not now", ButtonStyle.secondary, `fu:f:n:${draft.bot.id}`),
        custom("Stop these", ButtonStyle.secondary, `fu:s:f:${draft.bot.id}`),
      ])],
    },
    email: {
      subject,
      text: [`${about} ${asks} #${draft.channel.name}?`, "", draft.text, "", `Post it: ${post}`, "", `You get this because you made @${name} on camel bots. ${stop ? `Stop these tips: ${stop}` : `To stop these, open ${publicUrl}, click your avatar, and turn off "${TIPS_OPT_OUT}".`}`].join("\n"),
      html: userEmail({
        title: subject, preheader: `${asks} #${draft.channel.name}?`, publicUrl,
        body: [heading(subject), paragraph(`${asks} #${draft.channel.name}?`), callout(COLORS.quote, lines(draft.text)), button(post, "Post it")],
        footer: tipsFooter(name, publicUrl, stop),
      }),
    },
  };
}

/** The first user besides the owner, by DM and by email: with an idea to add next, or (none) just camel-builder. */
export function firstUserNotice(bot: { id: string; name: string }, line: string, idea: string | null, publicUrl: string, stop: string | null): TipNotice {
  const first = `${line} That's ${bot.name}'s first user besides you.`;
  const next = idea ? `Want to add something next, like ${idea}?` : "Want to add something next?";
  const label = idea ? `Add ${idea}` : "Open camel-builder";
  const open = askUrl(publicUrl, bot.id, idea ? `add ${idea}` : "");
  const subject = `${bot.name} has its first user besides you`;
  return {
    dm: {
      content: `**${first}** ${next}`,
      components: [row([
        custom(label, ButtonStyle.primary, `fu:u:${idea ? "i" : "o"}:${bot.id}`),
        ...(idea ? [custom("Something else", ButtonStyle.secondary, `fu:u:o:${bot.id}`)] : []),
        custom("Stop these", ButtonStyle.secondary, `fu:s:u:${bot.id}`),
      ])],
    },
    email: {
      subject,
      text: [first, next, "", `${label}: ${open}`, ...(idea ? [`Something else: ${askUrl(publicUrl, bot.id, "")}`] : []), "", `You get this because you made @${bot.name} on camel bots. ${stop ? `Stop these tips: ${stop}` : `To stop these, open ${publicUrl}, click your avatar, and turn off "${TIPS_OPT_OUT}".`}`].join("\n"),
      html: userEmail({
        title: subject, preheader: next, publicUrl,
        body: [heading(subject), paragraph(first), paragraph(next), button(open, label), ...(idea ? [paragraph(link(askUrl(publicUrl, bot.id, ""), "Something else"))] : [])],
        footer: tipsFooter(bot.name, publicUrl, stop),
      }),
    },
  };
}

export interface FirstUserNoticesOptions {
  db: Db;
  /** The shared camel app's REST client: its DMs. */
  rest: DiscordRest;
  publicUrl: string;
  mail?: { mailer: Mailer; from: string };
  /** A bot's hello as it would be posted (FirstUsers.draft), for the follow-up. */
  hellos: Pick<FirstUsers, "draft">;
  /** One idea for a bot's next feature (camelRunIdeas); null: none. Without it, no idea is offered. */
  idea?: (bot: IdeaBot) => Promise<string | null>;
  /** The link in an email that stops these tips in one click, for an owner. */
  stopUrl?: (user: string) => string;
  /** Records a DM as camel-builder's (BotDirectory.recordSent), so a reply to it goes there. */
  recordSent?: (bot: string, channel: Snowflake, message: Snowflake) => Promise<void>;
}

export type TipKind = "follow_up" | "first_user";

/** A notice as `plan` says it would go now (nothing is sent or written). */
export interface PlannedTip {
  kind: TipKind;
  user: { id: string; name: string | null; optedOut: boolean };
  bot: { id: string; name: string };
  /** When it's due: now, or (the follow-up) at their usual hour; quiet: held for their quiet hours. */
  due: string;
  quiet?: boolean;
  email: string | null;
  message: { subject: string; text: string };
}

/** An owner's due notice, with what sending it needs. */
interface Due { bot: string; botName: string; owner: string; ownerName: string | null; email: string | null; optedOut: boolean }

export class FirstUserNotices {
  readonly options: FirstUserNoticesOptions;

  constructor(options: FirstUserNoticesOptions) { this.options = options; }

  /** One round: find first users besides the owners, then send what's due. How many went. */
  async deliver(now = new Date()): Promise<number> {
    await this.findFirstUsers(now);
    return await this.deliverFollowUps(now) + await this.deliverFirstUsers(now);
  }

  /**
   * Bots someone other than their owner used lately (bot_events by time), not known yet: the first such use since its
   * go-live is kept (first_other_at). One found long after it happened (the round was stopped) isn't "just" one: its
   * notice is missed.
   */
  async findFirstUsers(now = new Date()): Promise<number> {
    const { db } = this.options;
    const { rows } = await db.query(`
      with recent as (
        select distinct e.bot from bot_events e join bot_go_lives l on l.bot = e.bot
        where e.at > $1::timestamptz - make_interval(mins => $2) and not l.prior and l.first_other_at is null
          and e.at >= l.live_at and e.user_id <> l.owner and ${USAGE_SQL("e")} = 'used')
      select l.bot, l.owner, l.notices, f.id, f.at from recent r join bot_go_lives l on l.bot = r.bot
        cross join lateral (
          select e.id, e.at from bot_events e where e.bot = l.bot and e.at >= l.live_at and e.user_id <> l.owner and ${USAGE_SQL("e")} = 'used'
          order by e.at, e.id limit 1) f`, [now, FIRST_USER_LIMITS.scanMinutes]);
    for (const row of rows) {
      const { rowCount } = await db.query("update bot_go_lives set first_other_at = $2, first_other_event = $3 where bot = $1 and first_other_at is null", [row.bot, row.at, row.id]);
      if (!rowCount) continue;
      void opsEvent(db, "bot_first_other_user", row.bot, { owner: row.owner });
      if (row.notices && now.getTime() - (row.at as Date).getTime() > FIRST_USER_LIMITS.freshMinutes * 60_000) {
        await db.query(`insert into first_user_notices (bot, user_id, kind, via, result, detail) values ($1, $2, 'first_user', 'dm', 'missed', 'found late') on conflict do nothing`, [row.bot, row.owner]);
      }
    }
    return rows.length;
  }

  /** The owner's usual UTC hour, from their messages to camel-builder, sign-ins and their own use of their bots; else `fallback`. */
  async usualHourOf(owner: string, fallback: number, now = new Date()): Promise<number> {
    const { rows } = await this.options.db.query<{ hour: number }>(`
      select extract(hour from at at time zone 'utc')::int as hour from (
        select at from ops_events where kind = 'builder_send' and subject = $1 and at > $2::timestamptz - make_interval(days => $3)
        union all select created_at from sessions where user_id = $1 and created_at > $2::timestamptz - make_interval(days => $3)
        union all select e.at from bot_events e where e.bot in (select bot from app_bots where owner = $1) and e.user_id = $1
          and e.at > $2::timestamptz - make_interval(days => $3)
      ) activity`, [owner, now, FIRST_USER_LIMITS.activityDays]);
    return usualHour(rows.map(row => row.hour)) ?? fallback;
  }

  /** The follow-ups due now (the test arm's bots three days live, used by nobody but their owner, their hello not posted). */
  private async dueFollowUps(now: Date): Promise<Array<Due & { liveAt: Date; due: Date }>> {
    const { db } = this.options;
    const { rows } = await db.query(`
      select l.bot, d.name as bot_name, l.owner, l.live_at, u.name as owner_name, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_tips
      from bot_go_lives l join app_bots b on b.bot = l.bot and b.owner = l.owner join discord_bots d on d.bot = l.bot join users u on u.id = l.owner
      where l.arm = 'test' and not l.prior and l.posted_at is null and not b.paused
        and l.live_at <= $1::timestamptz - make_interval(days => $2) and l.live_at > $1::timestamptz - make_interval(days => $2) - make_interval(hours => $3)
        and not exists (select 1 from first_user_notices n where n.bot = l.bot and n.kind = 'follow_up')
        and not exists (select 1 from bot_events e where e.bot = l.bot and e.at >= l.live_at and e.user_id <> l.owner and ${USAGE_SQL("e")} = 'used')
      order by l.live_at`, [now, FIRST_USER_LIMITS.followUpDays, 24 + FIRST_USER_LIMITS.followUpLateHours]);
    const due = [];
    for (const row of rows) {
      const liveAt = row.live_at as Date;
      due.push({
        bot: row.bot, botName: row.bot_name, owner: row.owner, ownerName: row.owner_name ?? null, email: row.email ?? null, optedOut: row.notify_tips === false,
        liveAt, due: followUpDue(liveAt, await this.usualHourOf(row.owner, liveAt.getUTCHours(), now)),
      });
    }
    return due;
  }

  /** Send the follow-ups due now; one past its day is missed. How many went. */
  async deliverFollowUps(now = new Date()): Promise<number> {
    let sent = 0;
    for (const due of await this.dueFollowUps(now)) {
      if (due.due > now) continue;
      if (now.getTime() - due.due.getTime() > FIRST_USER_LIMITS.followUpLateHours * HOUR) {
        await this.mark(due, "follow_up", "missed", "past its day");
        continue;
      }
      let draft: HelloDraft;
      try { draft = await this.options.hellos.draft(due.owner, due.bot); }
      catch (error) {
        // No server to say hi in (removed from all of them): nothing to offer.
        await this.mark(due, "follow_up", "skipped", clip(error, 200));
        continue;
      }
      sent += await this.send(due, "follow_up", followUpNotice(draft, this.options.publicUrl, this.options.stopUrl?.(due.owner) ?? null), null);
    }
    return sent;
  }

  /** The first-user notices waiting to go: bots that went live after they shipped, first used by someone else, not told. */
  private async dueFirstUsers(now: Date): Promise<Array<Due & { line: string; liveHour: number; usual: number }>> {
    const { db } = this.options;
    const { rows } = await db.query(`
      select l.bot, d.name as bot_name, d.app, a.name as app_name, l.owner, l.live_at, u.name as owner_name, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_tips,
        e.kind, e.name as event_name, coalesce(nullif(ag.name, ''), g.name) as guild_name, v.manifest
      from bot_go_lives l join app_bots b on b.bot = l.bot and b.owner = l.owner join discord_bots d on d.bot = l.bot join users u on u.id = l.owner
        left join discord_apps a on a.application_id = d.app
        left join bot_events e on e.id = l.first_other_event
        left join app_guilds ag on ag.app = d.app and ag.guild = e.guild left join discord_guilds g on g.guild = e.guild
        left join bot_releases r on r.bot = l.bot left join bot_versions v on v.bot = r.bot and v.version = r.version
      where l.notices and l.first_other_at is not null and l.first_other_at > $1::timestamptz - interval '7 days'
        and not exists (select 1 from first_user_notices n where n.bot = l.bot and n.kind = 'first_user')
      order by l.first_other_at`, [now]);
    const due = [];
    for (const row of rows) {
      const hello: HelloBot = { name: row.bot_name, appName: row.app ? row.app_name : null };
      const group = (row.manifest?.commands ?? []).find((command: { name: string }) => command.name === row.event_name)?.group ?? null;
      due.push({
        bot: row.bot, botName: row.bot_name, owner: row.owner, ownerName: row.owner_name ?? null, email: row.email ?? null, optedOut: row.notify_tips === false,
        line: firstUseLine(hello, { kind: row.kind ?? "", name: row.event_name ?? null, group }, row.guild_name ?? null),
        liveHour: (row.live_at as Date).getUTCHours(), usual: await this.usualHourOf(row.owner, (row.live_at as Date).getUTCHours(), now),
      });
    }
    return due;
  }

  /** Send the first-user notices waiting, but in an owner's quiet hours (they wait for them to end). How many went. */
  async deliverFirstUsers(now = new Date()): Promise<number> {
    let sent = 0;
    for (const due of await this.dueFirstUsers(now)) {
      if (quiet(now.getUTCHours(), due.usual)) continue;
      if (due.optedOut) {
        await this.mark(due, "first_user", "skipped", "tips off");
        continue;
      }
      const idea = await this.ideaFor(due.bot);
      sent += await this.send(due, "first_user", firstUserNotice({ id: due.bot, name: due.botName }, due.line, idea, this.options.publicUrl, this.options.stopUrl?.(due.owner) ?? null), idea);
    }
    return sent;
  }

  /** The idea for a bot's next feature, from its description and live commands; null without one. */
  private async ideaFor(bot: string): Promise<string | null> {
    if (!this.options.idea) return null;
    const { rows: [row] } = await this.options.db.query(`
      select d.name, d.description, v.manifest from discord_bots d left join bot_releases r on r.bot = d.bot
        left join bot_versions v on v.bot = r.bot and v.version = r.version where d.bot = $1`, [bot]);
    if (!row) return null;
    const commands = ((row.manifest?.commands ?? []) as Array<{ name: string; description: string }>).map(({ name, description }) => ({ name, description }));
    return this.options.idea({ name: row.name, description: row.description ?? null, commands }).catch(() => null);
  }

  /** A notice settled without sending (skipped, missed), on its DM row: never tried again. */
  private async mark(due: Pick<Due, "bot" | "owner">, kind: TipKind, result: "skipped" | "missed", detail: string) {
    await this.options.db.query(`insert into first_user_notices (bot, user_id, kind, via, result, detail) values ($1, $2, $3, 'dm', $4, $5) on conflict do nothing`,
      [due.bot, due.owner, kind, result, detail]);
  }

  /**
   * One notice: a DM from camelBot, claimed first (`pending`), or, when it didn't go (Discord refused it, or it failed),
   * an email, claimed the same way. Opted out, a skipped row. How many went (0 or 1).
   */
  private async send(due: Due, kind: TipKind, notice: TipNotice, idea: string | null): Promise<number> {
    const { db, rest, mail } = this.options;
    if (due.optedOut) {
      await this.mark(due, kind, "skipped", "tips off");
      return 0;
    }
    const { rowCount } = await db.query(`
      insert into first_user_notices (bot, user_id, kind, via, result, idea) values ($1, $2, $3, 'dm', 'pending', $4) on conflict do nothing`, [due.bot, due.owner, kind, idea]);
    if (!rowCount) return 0;
    let result = "sent", detail: string | null = null, channel: string | null = null, message: string | null = null;
    try {
      channel = (await rest.post<{ id: Snowflake }>("/users/@me/channels", { body: { recipient_id: due.owner } })).id;
      message = (await rest.post<{ id: Snowflake }>(`/channels/${channel}/messages`, { body: { ...notice.dm, flags: MessageFlags.SUPPRESS_EMBEDS, allowed_mentions: NONE } })).id;
      await this.options.recordSent?.(BUILDER, channel, message).catch(() => {});
    } catch (error) {
      result = dmUnreachable(error) ? "unreachable" : "failed";
      detail = clip(error, 200);
      console.error(JSON.stringify({ type: "owner_notice_failed", user: due.owner, bot: due.bot, kind, channel: "dm", error: detail }));
    }
    await db.query("update first_user_notices set result = $4, detail = $5, dm_channel = $6, dm_message = $7 where bot = $1 and kind = $2 and via = $3",
      [due.bot, kind, "dm", result, detail, channel, message]);
    if (result === "sent") {
      console.log(JSON.stringify({ type: "owner_notice_sent", user: due.owner, bot: due.bot, kind, channel: "dm" }));
      void opsEvent(db, kind === "follow_up" ? "follow_up_sent" : "first_user_sent", due.bot, { owner: due.owner, via: "dm", ...(kind === "first_user" ? { idea: !!idea } : {}) });
      return 1;
    }
    if (!due.email || !mail) return 0;
    const claimed = await db.query(`
      insert into first_user_notices (bot, user_id, kind, via, result, idea) values ($1, $2, $3, 'email', 'pending', $4) on conflict do nothing`, [due.bot, due.owner, kind, idea]);
    if (!claimed.rowCount) return 0;
    let mailed = "sent", why: string | null = null;
    try {
      await mail.mailer.send({ to: [due.email], from: camelBotsFrom(mail.from), subject: notice.email.subject, text: `${notice.email.text}\n`, html: notice.email.html }, AbortSignal.timeout(15_000));
      console.log(JSON.stringify({ type: "owner_notice_sent", user: due.owner, bot: due.bot, kind, channel: "email" }));
      void opsEvent(db, kind === "follow_up" ? "follow_up_sent" : "first_user_sent", due.bot, { owner: due.owner, via: "email" });
    } catch (error) {
      mailed = "failed";
      why = clip(error, 200);
      console.error(JSON.stringify({ type: "owner_notice_failed", user: due.owner, bot: due.bot, kind, channel: "email", error: why }));
    }
    await db.query("update first_user_notices set result = $4, detail = $5 where bot = $1 and kind = $2 and via = $3", [due.bot, kind, "email", mailed, why]);
    return mailed === "sent" ? 1 : 0;
  }

  /** What would be sent now, and what waits (a follow-up's hour, quiet hours): nothing is sent or written. */
  async plan(now = new Date()): Promise<PlannedTip[]> {
    const { publicUrl, stopUrl } = this.options;
    const planned: PlannedTip[] = [];
    for (const due of await this.dueFollowUps(now)) {
      const draft = await this.options.hellos.draft(due.owner, due.bot).catch(() => null);
      if (!draft) continue;
      const { email } = followUpNotice(draft, publicUrl, stopUrl?.(due.owner) ?? null);
      planned.push({ kind: "follow_up", user: { id: due.owner, name: due.ownerName, optedOut: due.optedOut }, bot: { id: due.bot, name: due.botName }, due: due.due.toISOString(), email: due.email ? maskEmail(due.email) : null, message: { subject: email.subject, text: email.text } });
    }
    for (const due of await this.dueFirstUsers(now)) {
      const { email } = firstUserNotice({ id: due.bot, name: due.botName }, due.line, null, publicUrl, stopUrl?.(due.owner) ?? null);
      planned.push({ kind: "first_user", user: { id: due.owner, name: due.ownerName, optedOut: due.optedOut }, bot: { id: due.bot, name: due.botName }, due: now.toISOString(), quiet: quiet(now.getUTCHours(), due.usual), email: due.email ? maskEmail(due.email) : null, message: { subject: email.subject, text: email.text } });
    }
    return planned;
  }
}

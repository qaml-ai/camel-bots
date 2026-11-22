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
import { BUILDER_V2_RUNTIME, type BuilderV2Tenant } from "../app/builder-v2.ts";
import { BUILDER, ButtonStyle, ComponentType, MessageFlags, commandPath, escapeMarkdown, findCommand, openDm, type DiscordRest } from "../discord/index.ts";
import { dmUnreachable, maskEmail, type Notice } from "./owner-notices.ts";
import { clip, opsEvent } from "./events.ts";

/**
 * First real users' notices (docs/operations/owner-notices.md, "First real users"; migrations/119): owner notices of
 * their own kinds, sent by the owner notices' round, about a bot's first users (src/api/first-users.ts has its hello).
 *
 * - **follow_up**, the day-3 follow-up: the test arm only, once per bot ever. Three days after its go-live, when nobody
 *   but its owner has used it and its hello was neither posted nor copied, at the hour its owner is usually active
 *   (`usualHour`, worked out once: follow_up_due_at): "About pip in Dice Goblins. pip's ready whenever your group is.
 *   Want it to say hi in #general?", with Post it, Not now and Stop these. A DM from camelBot, or an email when the DM
 *   doesn't go (its Post it opens camel-builder with the hello asked for).
 * - **first_user**, the first user besides the owner: everyone (not part of the A/B), for bots that went live after it
 *   shipped (`bot_go_lives.notices`). Each round reads the last minutes of bot_events by time; the first 'used' event by
 *   someone else is kept (`first_other_at`), and the owner is told at once, but not in their quiet hours (`quiet`:
 *   first_user_due_at, worked out once): "Someone in Dice Goblins just used /pip roll. That's pip's first user besides
 *   you. Want to add something next, like custom welcome messages?", the idea from one small, cheap model call on the
 *   bot's description and commands (`ideaOf`; without one, "Want to add something next?"). Its idea's button opens
 *   camel-builder on the web with the idea typed in; Something else has camel-builder ask, in the DM.
 *
 * - **win_back**, for someone who connected an MCP app (the ChatGPT app) and left: their first bot, started on the
 *   consent page (mcp_first_builds, src/api/mcp.ts), is built (it has saved code), and since then no tool call came from
 *   the app and no message went to camel-builder anywhere. `winBackMinutes` after it started, once per account ever:
 *   "Your first bot, dice-roller, is built", with Open dice-roller (its page) and Stop these. Off unless `winBack`
 *   (MCP_WIN_BACK=on): `plan` lists them either way.
 *
 * One tip a day per owner at most (users.tips_at), the hello's DM card at go-live counted too: a follow-up then moves a
 * day, a first-user notice waits. Server and bot names are words in a DM, never Discord markdown. Both honor "Tips for
 * getting my bots used" (users.notify_tips; their Stop these turns it off), never "Tell me when a bot has a problem";
 * OWNER_TIPS=off stops sending them (OwnerNotices `sendTips`). Each is a first_user_notices row per bot, kind and
 * channel, claimed `pending` before it's sent.
 */

export const TIPS_OPT_OUT = "Tips for getting my bots used";

export const FIRST_USER_LIMITS = Object.freeze({
  /** How long after its go-live a bot's follow-up is due (at its owner's usual hour from then). */
  followUpDays: 3,
  /** A follow-up not sent this long after it was due is left (missed). */
  followUpLateHours: 24,
  /** A follow-up its owner's day cap holds moves a day, this many times at most; then it's capped. */
  followUpPushes: 2,
  /** How far back each round reads bots' events for a first user besides the owner (the round is every 2 minutes). */
  scanMinutes: 30,
  /** A first user found more than this after the use isn't "just" one: kept, but not told (missed). */
  freshMinutes: 120,
  /** A first user told this soon after the use "just used" the bot; later (held for quiet hours, or the day cap), "earlier". */
  justMinutes: 30,
  /** How far back an owner's activity says when they are usually active. */
  activityDays: 30,
  /** Hours this far from an owner's usual hour, or farther, are their quiet hours (9 of the 24). */
  quietHours: 8,
  /** One tip per owner in this many hours, by DM or email (the hello's DM card at go-live counts too). */
  capHours: 24,
  /** Idea calls a round at most: the rest wait for the next round, so the round's problem notices aren't held up. */
  ideasPerRound: 5,
  /** The idea's model call. */
  idea: { usd: 0.01, seconds: 20, outputTokens: 400 },
  /** How long after a consent-page build started its win-back may go, and until when (then it's left). */
  winBackMinutes: 30,
  winBackHours: 72,
});

const HOUR = 3_600_000;

/**
 * The UTC hour someone is usually active: the one most of what they did falls in (the hours in time order: a tie, the
 * latest's), or null with nothing to go by.
 */
export function usualHour(hours: readonly number[]): number | null {
  if (!hours.length) return null;
  const counts = new Map<number, number>();
  let usual = hours[0]!, most = 0;
  for (const hour of hours) {
    const count = (counts.get(hour) ?? 0) + 1;
    counts.set(hour, count);
    if (count >= most) [usual, most] = [hour, count];
  }
  return usual;
}

/** Whether `hour` (UTC) is in the quiet hours of someone usually active at `usual`: FIRST_USER_LIMITS.quietHours away or more. */
export function quiet(hour: number, usual: number): boolean {
  const apart = Math.abs(hour - usual) % 24;
  return Math.min(apart, 24 - apart) >= FIRST_USER_LIMITS.quietHours;
}

/** `at`, or when the quiet hours it falls in (of someone usually active at `usual`) end: the next hour that isn't. */
export function untilAwake(at: Date, usual: number): Date {
  if (!quiet(at.getUTCHours(), usual)) return at;
  let next = Math.ceil((at.getTime() + 1) / HOUR) * HOUR;
  while (quiet(new Date(next).getUTCHours(), usual)) next += HOUR;
  return new Date(next);
}

/** When a bot's follow-up is due: the first time its owner's usual hour comes, on or after `followUpDays` after its go-live. */
export function followUpDue(liveAt: Date, usual: number): Date {
  const from = liveAt.getTime() + FIRST_USER_LIMITS.followUpDays * 24 * HOUR;
  let due = Math.ceil(from / HOUR) * HOUR;
  while (new Date(due).getUTCHours() !== usual) due += HOUR;
  return new Date(due);
}

/** A bot as the idea's model call sees it: its name, what its owner said it does, and its commands. */
export interface IdeaBot { name: string; description: string | null; commands: Array<{ name: string; group?: string; description: string }> }

export const IDEA_INSTRUCTIONS = [
  "You suggest one small next feature for a Discord bot that someone made and that just got its first user.",
  "It must fit what the bot already does, be small enough to add in one step, and suit any server.",
  "Answer with the feature only: a short lowercase noun phrase of 2 to 5 words, with no punctuation, like: custom welcome messages",
].join(" ");

/** What the idea's model call is given: the bot (its owner's words and its commands, as data). */
export function ideaInput(bot: IdeaBot): string {
  const commands = bot.commands.slice(0, 15).map(command => `- /${commandPath(command)}: ${clip(command.description, 100)}`).join("\n");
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
export function camelRunIdeas(options: { url: string; apiKey: string; fetch?: typeof fetch; model?: string; v2?: BuilderV2Tenant | { url?: string; apiKey: string } }): (bot: IdeaBot) => Promise<string | null> {
  const agents = new Agents({ url: options.url, apiKey: options.apiKey, ...(options.fetch ? { fetch: options.fetch } : {}) });
  const { usd, seconds, outputTokens } = FIRST_USER_LIMITS.idea;
  return async bot => {
    try {
      if (options.v2) {
        const raw = "url" in options.v2 && options.v2.url ? options.v2.url.replace(/\/+$/, "") : BUILDER_V2_RUNTIME;
        const base = raw.endsWith("/v2") ? raw : `${raw}/v2`;
        const response = await (options.fetch ?? fetch)(`${base}/runs`, {
          method: "POST",
          headers: { authorization: `Bearer ${options.v2.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            input: ideaInput(bot),
            instructions: IDEA_INSTRUCTIONS,
            model: options.model || "azure/gpt-6.1-terra",
          }),
          signal: AbortSignal.timeout((seconds + 20) * 1000),
          redirect: "error",
        });
        const run = await response.json().catch(() => null) as {
          text?: string;
          usage?: { costUsd?: number } | null;
          error?: { code?: string; message?: string } | string | null;
        } | null;
        if (!response.ok || !run) {
          const errObj = run?.error && typeof run.error === "object" ? run.error : null;
          const msg = typeof errObj?.message === "string" ? errObj.message
            : typeof run?.error === "string" ? run.error
            : `HTTP ${response.status}`;
          throw new Error(msg);
        }
        const costUsd = Number(run.usage?.costUsd ?? 0);
        const errCode = run.error && typeof run.error === "object" ? run.error.code : typeof run.error === "string" ? run.error : undefined;
        const idea = run.error ? null : ideaOf(run.text);
        console.log(JSON.stringify({ type: "first_user_idea", bot: bot.name, ok: !!idea, costUsd, ...(errCode ? { error: errCode } : {}) }));
        return idea;
      }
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

/**
 * "Someone in Dice Goblins just used /pip roll.": what the first user did, as its owner would put it; not `just` (it
 * waited for their quiet hours, or their day), "Someone in Dice Goblins used /pip roll earlier.".
 */
export function firstUseLine(bot: HelloBot, use: { kind: string; name: string | null; group?: string | null }, guild: string | null, just = true): string {
  const who = guild ? `Someone in ${guild}` : "Someone";
  const did = use.kind === "command" && use.name ? `used ${commandText(bot, { name: use.name, ...(use.group ? { group: use.group } : {}) })}`
    : use.kind === "interaction" ? `used one of ${bot.name}'s buttons`
    : `used ${bot.name}`;
  return just ? `${who} just ${did}.` : `${who} ${did} earlier.`;
}

type Component = Record<string, unknown>;
const NONE = { parse: [] as string[] };
/** Text cut to `length` with "…", its lines kept. */
const cut = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text;
const row = (components: Component[]): Component => ({ type: ComponentType.ACTION_ROW, components });
const custom = (label: string, style: number, id: string): Component => ({ type: ComponentType.BUTTON, style, label: clip(label, 80), custom_id: id });
const linkButton = (label: string, url: string): Component => ({ type: ComponentType.BUTTON, style: ButtonStyle.link, label: clip(label, 80), url });
/** Text lines as one email paragraph, kept apart. */
const lines = (text: string): Content => join(...text.split("\n").flatMap((line, index) => index ? [{ html: "<br>" }, line] : [line]));

/** A notice: its DM (content and buttons) and its email. */
export interface TipNotice { dm: { content: string; components: Component[] }; email: Notice }

const tipsFooter = (bot: string, publicUrl: string, stop: string | null): Content[] => [
  `You get this because you made @${bot} on camel bots.`,
  stop ? join("Don't want these? ", link(stop, "Stop these tips"), ".")
    : join("To stop these, open ", link(publicUrl, "camel bots"), `, click your avatar, and turn off “${TIPS_OPT_OUT}”.`),
];

/**
 * The day-3 follow-up, by DM (Post it, Not now, Stop these) and by email (Post it opens camel-builder, its hello asked
 * for). The server's and bot's names in the DM are words, never markdown (a server named "[Claim Nitro](https://…)" is
 * no link from camelBot); the email's HTML escapes them.
 */
export function followUpNotice(draft: HelloDraft, publicUrl: string, stop: string | null): TipNotice {
  const name = draft.bot.name;
  const about = `About ${name} in ${draft.guild.name}.`;
  const asks = `${name}'s ready whenever your group is. Want it to say hi in`;
  const post = askUrl(publicUrl, draft.bot.id, `say hi in #${draft.channel.name}`);
  const subject = `About ${name} in ${draft.guild.name}`;
  return {
    dm: {
      content: cut(`**${escapeMarkdown(about)}** ${escapeMarkdown(asks)} <#${draft.channel.id}>?\n${draft.text.split("\n").map(line => `> ${line}`).join("\n")}`, 2_000),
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

/**
 * The first user besides the owner, by DM and by email: with an idea to add next (its button opens camel-builder on
 * the web with "@pip add …" typed in, not sent), or (none) camel-builder. Names in the DM are words, never markdown.
 */
export function firstUserNotice(bot: { id: string; name: string }, line: string, idea: string | null, publicUrl: string, stop: string | null): TipNotice {
  const first = `${line} That's ${bot.name}'s first user besides you.`;
  const next = idea ? `Want to add something next, like ${idea}?` : "Want to add something next?";
  const label = idea ? `Add ${idea}` : "Open camel-builder";
  const open = askUrl(publicUrl, bot.id, idea ? `add ${idea}` : "");
  const subject = `${bot.name} has its first user besides you`;
  return {
    dm: {
      content: `**${escapeMarkdown(first)}** ${escapeMarkdown(next)}`,
      components: [row([
        idea ? linkButton(label, open) : custom(label, ButtonStyle.primary, `fu:u:o:${bot.id}`),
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

/**
 * The win-back, by DM and by email: their first bot is built, and where to find it. Its name is a word in the DM, never
 * markdown.
 */
export function winBackNotice(bot: { id: string; name: string }, publicUrl: string, stop: string | null): TipNotice {
  const built = `Your first bot, ${bot.name}, is built.`;
  const said = "camel-builder made it from what you wrote when you connected camelBots. Try it, publish it and add it to your server from its page, or go back to the app you connected and pick up there.";
  const page = `${publicUrl}/bots/${bot.id}`;
  const label = `Open ${bot.name}`;
  return {
    dm: {
      content: `**${escapeMarkdown(built)}** ${escapeMarkdown(said)}`,
      components: [row([linkButton(label, page), custom("Stop these", ButtonStyle.secondary, `fu:s:w:${bot.id}`)])],
    },
    email: {
      subject: built,
      text: [built, said, "", `${label}: ${page}`, "", `You get this because you made @${bot.name} on camel bots. ${stop ? `Stop these tips: ${stop}` : `To stop these, open ${publicUrl}, click your avatar, and turn off "${TIPS_OPT_OUT}".`}`].join("\n"),
      html: userEmail({
        title: built, preheader: said, publicUrl,
        body: [heading(built), paragraph(said), button(page, label)],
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
  /** Whether to send the win-back (MCP_WIN_BACK=on); off by default, until its words are approved. */
  winBack?: boolean;
}

export type TipKind = "follow_up" | "first_user" | "win_back";

/** A notice as `plan` says it would go (nothing is sent or written). */
export interface PlannedTip {
  kind: TipKind;
  user: { id: string; name: string | null; optedOut: boolean };
  bot: { id: string; name: string };
  /** When it's due: now, or later (the follow-up's hour; the end of the owner's quiet hours, `quiet`). */
  due: string;
  quiet?: boolean;
  email: string | null;
  message: { subject: string; text: string };
}

/** An owner's due notice, with what sending it needs. */
interface Due { bot: string; botName: string; owner: string; ownerName: string | null; email: string | null; optedOut: boolean; due: Date }

/** The ops event a sent notice of each kind records. */
const SENT_EVENT = { follow_up: "follow_up_sent", first_user: "first_user_sent", win_back: "win_back_sent" } as const;

/** What sending a notice came to: sent (by DM or email), not sent (failed, or claimed elsewhere), skipped (tips off), capped. */
type Sent = "sent" | "not_sent" | "skipped" | "capped";

/** Predicate matching the partial index `bot_events_bot_used_user` (equivalent to `USAGE_SQL(e) = 'used'` with a user). */
const USED_USER_EVENT_SQL = (e: string) =>
  `${e}.ok and ${e}.user_id is not null and ${e}.kind not in ('agent', 'tool') and (${e}.kind in ('command', 'interaction') or ${e}.acted)`;

/** The first event id at or after `at` (SQL), a minute early: a bot's events since then are read from it (ids follow `at` closely). */
const idFrom = (at: string) => `coalesce((select id from bot_events where at >= ${at} - interval '1 minute' order by at limit 1), 0)`;

export class FirstUserNotices {
  readonly options: FirstUserNoticesOptions;

  constructor(options: FirstUserNoticesOptions) { this.options = options; }

  /** One round: find first users besides the owners, schedule follow-ups, then send what's due. How many went. */
  async deliver(now = new Date()): Promise<number> {
    await this.findFirstUsers(now);
    await this.scheduleFollowUps(now);
    return await this.deliverFollowUps(now) + await this.deliverFirstUsers(now) + await this.deliverWinBacks(now);
  }

  /**
   * Bots someone other than their owner used lately (bot_events by time), not known yet: the first such use since its
   * go-live is kept (first_other_at), and, for a bot whose owner is told, when (first_user_due_at): now, or when the
   * owner's quiet hours end. One found long after it happened (the round was stopped) isn't "just" one: its notice is
   * missed. Each bot's events are read from its go-live's id on, not from its first.
   */
  async findFirstUsers(now = new Date()): Promise<number> {
    const { db } = this.options;
    const { rows } = await db.query(`
      with recent as (
        select distinct e.bot from bot_events e join bot_go_lives l on l.bot = e.bot
        where e.at > $1::timestamptz - make_interval(mins => $2) and l.first_other_at is null and not l.prior
          and e.at >= l.live_at and e.user_id <> l.owner and ${USED_USER_EVENT_SQL("e")})
      select l.bot, l.owner, l.notices, l.live_at, f.id, f.at from recent r join bot_go_lives l on l.bot = r.bot
        cross join lateral (
          select e.id, e.at from bot_events e
          where e.bot = l.bot and e.id >= ${idFrom("l.live_at")} and e.at >= l.live_at and e.user_id <> l.owner and ${USED_USER_EVENT_SQL("e")}
          order by e.id limit 1) f`, [now, FIRST_USER_LIMITS.scanMinutes]);
    for (const row of rows) {
      const late = now.getTime() - (row.at as Date).getTime() > FIRST_USER_LIMITS.freshMinutes * 60_000;
      const due = row.notices && !late ? untilAwake(now, await this.usualHourOf(row.owner, (row.live_at as Date).getUTCHours(), now)) : null;
      const { rowCount } = await db.query("update bot_go_lives set first_other_at = $2, first_other_event = $3, first_user_due_at = $4 where bot = $1 and first_other_at is null", [row.bot, row.at, row.id, due]);
      if (!rowCount) continue;
      void opsEvent(db, "bot_first_other_user", row.bot, { owner: row.owner });
      if (row.notices && late) {
        await db.query(`insert into first_user_notices (bot, user_id, kind, via, result, detail) values ($1, $2, 'first_user', 'dm', 'missed', 'found late') on conflict do nothing`, [row.bot, row.owner]);
      }
    }
    return rows.length;
  }

  /**
   * The owner's usual UTC hour: the hour of the day they did the most in, over the last `activityDays` (their messages to
   * camel-builder, sign-ins, and their own use of their bots); a tie, the one of the latest; else `fallback`.
   */
  async usualHourOf(owner: string, fallback: number, now = new Date()): Promise<number> {
    const { rows } = await this.options.db.query<{ hour: number }>(`
      select extract(hour from at at time zone 'utc')::int as hour from (
        select at from ops_events where kind = 'builder_send' and subject = $1 and at > $2::timestamptz - make_interval(days => $3)
        union all select created_at from sessions where user_id = $1 and created_at > $2::timestamptz - make_interval(days => $3)
        union all select e.at from bot_events e where e.bot in (select bot from app_bots where owner = $1) and e.user_id = $1
          and e.at > $2::timestamptz - make_interval(days => $3)
      ) activity order by at`, [owner, now, FIRST_USER_LIMITS.activityDays]);
    return usualHour(rows.map(row => row.hour)) ?? fallback;
  }

  /**
   * The test arm's bots three days live, their hello neither posted nor copied: when each one's follow-up is due
   * (follow_up_due_at), worked out once, at its owner's usual hour then.
   */
  async scheduleFollowUps(now = new Date()): Promise<number> {
    const { db } = this.options;
    const { rows } = await db.query(`
      select l.bot, l.owner, l.live_at from bot_go_lives l
      where l.follow_up_due_at is null and l.arm = 'test' and not l.prior and l.posted_at is null and l.copied_at is null
        and l.live_at <= $1::timestamptz - make_interval(days => $2) and l.live_at > $1::timestamptz - make_interval(days => $2) - make_interval(hours => $3)`,
      [now, FIRST_USER_LIMITS.followUpDays, 24 + FIRST_USER_LIMITS.followUpLateHours]);
    for (const row of rows) {
      const liveAt = row.live_at as Date;
      const due = followUpDue(liveAt, await this.usualHourOf(row.owner, liveAt.getUTCHours(), now));
      await db.query("update bot_go_lives set follow_up_due_at = $2 where bot = $1 and follow_up_due_at is null", [row.bot, due]);
    }
    return rows.length;
  }

  /**
   * The follow-ups due by `until` (a bot used by nobody but its owner, its hello neither posted nor copied, not told yet).
   * Someone else's use is first_other_at, else (bots live before these notices) a read of its events from its go-live.
   */
  private async dueFollowUps(until: Date): Promise<Array<Due & { liveAt: Date }>> {
    const { rows } = await this.options.db.query(`
      select l.bot, d.name as bot_name, l.owner, l.live_at, l.follow_up_due_at, u.name as owner_name, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_tips
      from bot_go_lives l join app_bots b on b.bot = l.bot and b.owner = l.owner join discord_bots d on d.bot = l.bot join users u on u.id = l.owner
      where l.follow_up_due_at <= $1 and l.arm = 'test' and not l.prior and l.posted_at is null and l.copied_at is null and not b.paused
        and l.first_other_at is null
        and not exists (select 1 from first_user_notices n where n.bot = l.bot and n.kind = 'follow_up')
        and not exists (select 1 from bot_events e where e.bot = l.bot and e.id >= ${idFrom("l.live_at")} and e.at >= l.live_at and e.user_id <> l.owner and ${USED_USER_EVENT_SQL("e")})
      order by l.follow_up_due_at`, [until]);
    return rows.map(row => ({
      bot: row.bot, botName: row.bot_name, owner: row.owner, ownerName: row.owner_name ?? null, email: row.email ?? null, optedOut: row.notify_tips === false,
      liveAt: row.live_at as Date, due: row.follow_up_due_at as Date,
    }));
  }

  /**
   * Send the follow-ups due now; one past its day is missed. Its owner had a tip in the last day (`capHours`): it moves a
   * day, at the same hour, `followUpPushes` times at most, then it's capped. How many went.
   */
  async deliverFollowUps(now = new Date()): Promise<number> {
    const { db } = this.options;
    let sent = 0;
    for (const due of await this.dueFollowUps(now)) {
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
      const went = await this.send(due, "follow_up", followUpNotice(draft, this.options.publicUrl, this.options.stopUrl?.(due.owner) ?? null), null, now);
      if (went === "sent") sent++;
      if (went !== "capped") continue;
      const later = new Date(due.due.getTime() + 24 * HOUR);
      if (later.getTime() >= due.liveAt.getTime() + (FIRST_USER_LIMITS.followUpDays + FIRST_USER_LIMITS.followUpPushes + 1) * 24 * HOUR) {
        await this.mark(due, "follow_up", "capped", "another tip each day");
      } else {
        await db.query("update bot_go_lives set follow_up_due_at = $2 where bot = $1", [due.bot, later]);
      }
    }
    return sent;
  }

  /** The first-user notices due by `until`: bots that went live after they shipped, first used by someone else, not told. */
  private async dueFirstUsers(until: Date, now: Date): Promise<Array<Due & { line: string }>> {
    const { rows } = await this.options.db.query(`
      select l.bot, d.name as bot_name, d.app, a.name as app_name, l.owner, l.first_other_at, l.first_user_due_at, u.name as owner_name, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_tips,
        e.kind, e.name as event_name, coalesce(nullif(ag.name, ''), g.name) as guild_name, v.manifest
      from bot_go_lives l join app_bots b on b.bot = l.bot and b.owner = l.owner join discord_bots d on d.bot = l.bot join users u on u.id = l.owner
        left join discord_apps a on a.application_id = d.app
        left join bot_events e on e.id = l.first_other_event
        left join app_guilds ag on ag.app = d.app and ag.guild = e.guild left join discord_guilds g on g.guild = e.guild
        left join bot_releases r on r.bot = l.bot left join bot_versions v on v.bot = r.bot and v.version = r.version
      where l.notices and l.first_user_due_at <= $1 and l.first_other_at > $2::timestamptz - interval '7 days'
        and not exists (select 1 from first_user_notices n where n.bot = l.bot and n.kind = 'first_user')
      order by l.first_user_due_at`, [until, now]);
    return rows.map(row => {
      const hello: HelloBot = { name: row.bot_name, appName: row.app ? row.app_name : null };
      // A command's event is recorded by its group and name (`giveaway create`); before groups could share names, by name alone.
      const commands: Array<{ name: string; group?: string }> = row.manifest?.commands ?? [];
      const command = row.kind === "command" && row.event_name
        ? commands.find(entry => commandPath(entry) === row.event_name) ?? findCommand(commands, row.event_name, undefined, true) : undefined;
      const just = now.getTime() - (row.first_other_at as Date).getTime() <= FIRST_USER_LIMITS.justMinutes * 60_000;
      return {
        bot: row.bot, botName: row.bot_name, owner: row.owner, ownerName: row.owner_name ?? null, email: row.email ?? null, optedOut: row.notify_tips === false,
        due: row.first_user_due_at as Date, line: firstUseLine(hello, { kind: row.kind ?? "", name: command?.name ?? row.event_name ?? null, group: command?.group ?? null }, row.guild_name ?? null, just),
      };
    });
  }

  /**
   * Send the first-user notices due (held through an owner's quiet hours, they go once those end). One whose owner had
   * a tip in the last day (`capHours`) waits for the day to end, then says the bot was used "earlier". At most
   * `ideasPerRound` idea calls a round: the rest wait for the next (the round's problem notices come first). How many went.
   */
  async deliverFirstUsers(now = new Date()): Promise<number> {
    let sent = 0, ideas = 0;
    for (const due of await this.dueFirstUsers(now, now)) {
      if (due.optedOut) {
        await this.mark(due, "first_user", "skipped", "tips off");
        continue;
      }
      if (await this.capped(due.owner, now)) continue;
      if (this.options.idea && ideas >= FIRST_USER_LIMITS.ideasPerRound) continue;
      if (this.options.idea) ideas++;
      const idea = await this.ideaFor(due.bot);
      if (await this.send(due, "first_user", firstUserNotice({ id: due.bot, name: due.botName }, due.line, idea, this.options.publicUrl, this.options.stopUrl?.(due.owner) ?? null), idea, now) === "sent") sent++;
    }
    return sent;
  }

  /**
   * The win-backs due by `until`: a consent-page build (mcp_first_builds) that is built (saved code), never claimed by a
   * tool call, with no message to camel-builder since it started (ops_events builder_send, kept 14 days), and started
   * `winBackMinutes` before, within `winBackHours`.
   */
  private async dueWinBacks(until: Date, now: Date): Promise<Due[]> {
    const { rows } = await this.options.db.query(`
      select f.bot, d.name as bot_name, f.owner, f.started_at, u.name as owner_name, ${EFFECTIVE_EMAIL_SQL("u")} as email, u.notify_tips
      from mcp_first_builds f join app_bots b on b.bot = f.bot and b.owner = f.owner join discord_bots d on d.bot = f.bot join users u on u.id = f.owner
      where f.claimed_at is null and f.request_id is not null and (b.saved_snapshot is not null or b.repo_id is not null)
        and f.started_at <= $1::timestamptz - make_interval(mins => $3) and f.started_at > $2::timestamptz - make_interval(hours => $4)
        and not exists (select 1 from ops_events e where e.kind = 'builder_send' and e.subject = f.owner and e.at > f.started_at + interval '1 minute')
        and not exists (select 1 from first_user_notices n where n.bot = f.bot and n.kind = 'win_back')
      order by f.started_at`, [until, now, FIRST_USER_LIMITS.winBackMinutes, FIRST_USER_LIMITS.winBackHours]);
    return rows.map(row => ({
      bot: row.bot, botName: row.bot_name, owner: row.owner, ownerName: row.owner_name ?? null, email: row.email ?? null, optedOut: row.notify_tips === false,
      due: new Date((row.started_at as Date).getTime() + FIRST_USER_LIMITS.winBackMinutes * 60_000),
    }));
  }

  /** Send the win-backs due now, when `winBack` is on. One whose owner had a tip in the last day waits. How many went. */
  async deliverWinBacks(now = new Date()): Promise<number> {
    if (!this.options.winBack) return 0;
    let sent = 0;
    for (const due of await this.dueWinBacks(now, now)) {
      if (due.optedOut) {
        await this.mark(due, "win_back", "skipped", "tips off");
        continue;
      }
      if (await this.capped(due.owner, now)) continue;
      if (await this.send(due, "win_back", winBackNotice({ id: due.bot, name: due.botName }, this.options.publicUrl, this.options.stopUrl?.(due.owner) ?? null), null, now) === "sent") sent++;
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

  /**
   * Whether an owner had a tip in the last `capHours` (users.tips_at), or the hello's DM card at a bot's go-live
   * (first_users_owners.hello_dm_at, src/api/first-users.ts): one a day at most, by DM or email.
   */
  private async capped(owner: string, now: Date): Promise<boolean> {
    const { rowCount } = await this.options.db.query(`
      select 1 from users u where u.id = $1 and (u.tips_at > $2::timestamptz - make_interval(hours => $3)
        or exists (select 1 from first_users_owners o where o.user_id = u.id and o.hello_dm_at > $2::timestamptz - make_interval(hours => $3)))`,
      [owner, now, FIRST_USER_LIMITS.capHours]);
    return !!rowCount;
  }

  /** A notice settled without sending (skipped, missed, capped), on its DM row: never tried again. */
  private async mark(due: Pick<Due, "bot" | "owner">, kind: TipKind, result: "skipped" | "missed" | "capped", detail: string) {
    await this.options.db.query(`insert into first_user_notices (bot, user_id, kind, via, result, detail) values ($1, $2, $3, 'dm', $4, $5) on conflict do nothing`,
      [due.bot, due.owner, kind, result, detail]);
  }

  /**
   * One notice: claimed (`pending`), then its owner's day (users.tips_at, `capped`: none sent, nothing kept, so it can
   * go later), then a DM from camelBot, or, when Discord refused it (unreachable: one that failed otherwise, a timeout
   * say, may have gone), an email, claimed the same way, with a List-Unsubscribe header (its stop link: one click).
   * Opted out, a skipped row.
   */
  private async send(due: Due, kind: TipKind, notice: TipNotice, idea: string | null, now: Date): Promise<Sent> {
    const { db, rest, mail } = this.options;
    if (due.optedOut) {
      await this.mark(due, kind, "skipped", "tips off");
      return "skipped";
    }
    const { rowCount } = await db.query(`
      insert into first_user_notices (bot, user_id, kind, via, result, idea) values ($1, $2, $3, 'dm', 'pending', $4) on conflict do nothing`, [due.bot, due.owner, kind, idea]);
    if (!rowCount) return "not_sent";
    // One a day per owner: claimed on their row, so two bots' tips at once send one.
    const day = await db.query(`
      update users u set tips_at = $2 where u.id = $1 and (u.tips_at is null or u.tips_at <= $2::timestamptz - make_interval(hours => $3))
        and not exists (select 1 from first_users_owners o where o.user_id = u.id and o.hello_dm_at > $2::timestamptz - make_interval(hours => $3))`,
      [due.owner, now, FIRST_USER_LIMITS.capHours]);
    if (!day.rowCount) {
      await db.query("delete from first_user_notices where bot = $1 and kind = $2 and via = 'dm' and result = 'pending'", [due.bot, kind]);
      return "capped";
    }
    let result = "sent", detail: string | null = null, channel: string | null = null, message: string | null = null;
    try {
      const dmSource = { kind: "notice" as const, notice: kind, person: due.owner };
      channel = await openDm(rest, due.owner, dmSource);
      message = (await rest.post<{ id: Snowflake }>(`/channels/${channel}/messages`, { dm: true, dmSource, body: { ...notice.dm, flags: MessageFlags.SUPPRESS_EMBEDS, allowed_mentions: NONE } })).id;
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
      void opsEvent(db, SENT_EVENT[kind], due.bot, { owner: due.owner, via: "dm", ...(kind === "first_user" ? { idea: !!idea } : {}) });
      return "sent";
    }
    // By email only when Discord refused the DM: one that failed otherwise (a timeout) may have gone, and two would be one too many.
    if (result !== "unreachable" || !due.email || !mail) return "not_sent";
    const claimed = await db.query(`
      insert into first_user_notices (bot, user_id, kind, via, result, idea) values ($1, $2, $3, 'email', 'pending', $4) on conflict do nothing`, [due.bot, due.owner, kind, idea]);
    if (!claimed.rowCount) return "not_sent";
    const stop = this.options.stopUrl?.(due.owner);
    let mailed = "sent", why: string | null = null;
    try {
      await mail.mailer.send({
        to: [due.email], from: camelBotsFrom(mail.from), subject: notice.email.subject, text: `${notice.email.text}\n`, html: notice.email.html,
        ...(stop ? { headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } } : {}),
      }, AbortSignal.timeout(15_000));
      console.log(JSON.stringify({ type: "owner_notice_sent", user: due.owner, bot: due.bot, kind, channel: "email" }));
      void opsEvent(db, SENT_EVENT[kind], due.bot, { owner: due.owner, via: "email" });
    } catch (error) {
      mailed = "failed";
      why = clip(error, 200);
      console.error(JSON.stringify({ type: "owner_notice_failed", user: due.owner, bot: due.bot, kind, channel: "email", error: why }));
    }
    await db.query("update first_user_notices set result = $4, detail = $5 where bot = $1 and kind = $2 and via = $3", [due.bot, kind, "email", mailed, why]);
    return mailed === "sent" ? "sent" : "not_sent";
  }

  /** What goes in the next day, and when (a follow-up's hour, the end of quiet hours): nothing is sent or written. */
  async plan(now = new Date()): Promise<PlannedTip[]> {
    const { publicUrl, stopUrl } = this.options;
    const until = new Date(now.getTime() + 24 * HOUR);
    const planned: PlannedTip[] = [];
    for (const due of await this.dueFollowUps(until)) {
      const draft = await this.options.hellos.draft(due.owner, due.bot).catch(() => null);
      if (!draft) continue;
      const { email } = followUpNotice(draft, publicUrl, stopUrl?.(due.owner) ?? null);
      planned.push({ kind: "follow_up", user: { id: due.owner, name: due.ownerName, optedOut: due.optedOut }, bot: { id: due.bot, name: due.botName }, due: due.due.toISOString(), email: due.email ? maskEmail(due.email) : null, message: { subject: email.subject, text: email.text } });
    }
    for (const due of await this.dueFirstUsers(until, now)) {
      const { email } = firstUserNotice({ id: due.bot, name: due.botName }, due.line, null, publicUrl, stopUrl?.(due.owner) ?? null);
      planned.push({ kind: "first_user", user: { id: due.owner, name: due.ownerName, optedOut: due.optedOut }, bot: { id: due.bot, name: due.botName }, due: due.due.toISOString(), quiet: due.due > now, email: due.email ? maskEmail(due.email) : null, message: { subject: email.subject, text: email.text } });
    }
    // Listed whether or not they're sent (winBack), so the team sees who they'd reach first.
    for (const due of await this.dueWinBacks(until, now)) {
      const { email } = winBackNotice({ id: due.bot, name: due.botName }, publicUrl, stopUrl?.(due.owner) ?? null);
      planned.push({ kind: "win_back", user: { id: due.owner, name: due.ownerName, optedOut: due.optedOut }, bot: { id: due.bot, name: due.botName }, due: due.due.toISOString(), email: due.email ? maskEmail(due.email) : null, message: { subject: email.subject, text: email.text } });
    }
    return planned;
  }
}

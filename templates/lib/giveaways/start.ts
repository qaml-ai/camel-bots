// `giveaway start`: read and check the options, post the giveaway, then (only once the post is up) save it and set its
// one timer, the end, as a date. A typed time is read by when.ts in the server's time zone and echoed as a Discord
// timestamp, which shows in the staff member's own zone, so a mistake shows before anyone enters.
import type { CommandEvent, Ctx } from "camel-bots";
import { channelMention, escapeMarkdown, fitText, formatNumber, privately, type PostProblem } from "../core/index.ts";
import { LEVEL_RULE, LOG, ROLE_PINGS, MAX_ABOUT, MAX_DURATION, MAX_LEVEL, MAX_PRIZE, MAX_RUNNING, MAX_WINNERS, MIN_DURATION, TEXT } from "./config.ts";
import type { GiveawaySettings, GiveawaysCore } from "./settings.ts";
import { insertGiveaway, numbers, type Giveaway } from "./store.ts";
import { newSeed } from "./draw.ts";
import { readWhen } from "./when.ts";
import { editPost, retryPostLater } from "./finish.ts";
import { staffLog } from "./log.ts";
import { hasRoleLines, lengthWords, runningPost, startedReply } from "./views.ts";

/** When a typed `duration` ends ("3d", "2h", a date and time), or the sentence that says why it can't. */
export function readEnd(typed: string, now: number, zone: string): { at: number } | { refused: string } {
  // A bare number could be minutes or days (the parser would read it as a clock time): ask for the unit.
  if (/^\d+(\.\d+)?$/.test(typed)) return { refused: TEXT.bareNumber };
  const when = readWhen(typed, now, zone);
  if ("error" in when) {
    if (when.error === "past") return { refused: TEXT.passed };
    if (when.error === "far") return { refused: TEXT.tooLong(lengthWords(MAX_DURATION)) };
    // "Write the month as a word…": the parser's own words say how to fix it.
    return { refused: when.error === "month" ? when.text : TEXT.unreadable(fitText(typed, 100)) };
  }
  if (when.repeat) return { refused: TEXT.unreadable(fitText(typed, 100)) };
  if (when.at <= now) return { refused: TEXT.passed };
  if (when.at - now < MIN_DURATION) return { refused: TEXT.tooShort(lengthWords(MIN_DURATION)) };
  if (when.at - now > MAX_DURATION) return { refused: TEXT.tooLong(lengthWords(MAX_DURATION)) };
  return { at: when.at };
}

/** What a start takes, typed or picked: the prize, the about text, how many win, the role rule and the level rule. */
export interface StartOptions { prize: string; about: string; winners: number; role: string | null; level: number | null }
export type StartProblem = "prize" | "prizeLong" | "aboutLong" | "winners" | "everyone" | "noLeveling" | "level";

/** The options' problem, in the order staff fix them, or null. */
export function startProblem(core: GiveawaysCore, guild: string, o: StartOptions): { why: StartProblem; text: string } | null {
  if (!o.prize) return { why: "prize", text: TEXT.prizeBlank };
  if (o.prize.length > MAX_PRIZE) return { why: "prizeLong", text: TEXT.prizeLong(MAX_PRIZE) };
  if (o.about.length > MAX_ABOUT) return { why: "aboutLong", text: TEXT.aboutLong(formatNumber(MAX_ABOUT)) };
  if (!Number.isInteger(o.winners) || o.winners < 1 || o.winners > MAX_WINNERS) return { why: "winners", text: TEXT.winnersRange(MAX_WINNERS) };
  if (o.role === guild) return { why: "everyone", text: TEXT.everyone };
  if (o.level !== null && !core.module("leveling")) return { why: "noLeveling", text: TEXT.noLeveling };
  if (o.level !== null && (!Number.isInteger(o.level) || o.level < 1 || o.level > MAX_LEVEL)) return { why: "level", text: TEXT.levelRange(formatNumber(MAX_LEVEL)) };
  return null;
}

/** What the server's first giveaway tells its host about telling a role: how to set the ping, or to mention the role. */
function pingTip(s: GiveawaySettings, channel: string): string {
  if (!ROLE_PINGS) return TEXT.cantPing(channelMention(channel));
  return s.pingRole ? "" : TEXT.pingTip;
}

/**
 * A start, as the command makes it and the dashboard, once its options and end time are checked: room for one more
 * (MAX_RUNNING), the channel (`channelOf`, given the settings: the command's pick, the setting, or where it was used),
 * the post, and only once the post is up the giveaway saved, its end timer (a date), the role lines' edit and the log.
 */
export type Started =
  | { ok: true; g: Giveaway; s: GiveawaySettings }
  | { ok: false; why: "full" }
  | { ok: false; why: "post"; problem: PostProblem; text: string };

export async function startGiveaway(ctx: Ctx, core: GiveawaysCore, guild: string, host: { id: string; name: string }, options: StartOptions, endsAt: number, channelOf: (s: GiveawaySettings) => Promise<string>): Promise<Started> {
  const now = Date.now();
  const count = await numbers(ctx, guild);
  if (count.running >= MAX_RUNNING) return { ok: false, why: "full" };
  const s = await core.settings(guild);
  const channel = await channelOf(s);
  const g: Giveaway = {
    guild_id: guild, number: count.next, channel_id: channel, message_id: "", host_id: host.id, host_name: host.name,
    prize: options.prize, about: options.about, winners: options.winners, role_id: options.role, level: options.level ?? 0, ping_role: ROLE_PINGS ? s.pingRole : null,
    status: "running", starts_at: now, ends_at: endsAt, ended_at: null, ended_by: "", late_ms: 0, entries: 0, tickets: 0,
    shown_entries: 0, shown_at: now, seed: newSeed(), round: 0, step: "", tries: 0, redraws: 0, round_by: "", busy_since: 0,
  };
  // The first send leaves out the rules' role mentions (it would ping them); an edit adds them.
  const sent = await core.post({ guild, channel, purpose: "giveaway" }, runningPost(g, s, false));
  if (!sent.ok) return { ok: false, why: "post", problem: sent.problem, text: sent.text };
  g.message_id = sent.id;
  await insertGiveaway(ctx, g);
  // A deadline goes in as a Date: a number is a delay.
  await core.timers.set({ guild, kind: "end", key: String(g.number), when: new Date(g.ends_at) });
  // Discord said wait to that edit: the refresh timer makes it later (the post is up, just without its role lines).
  if (hasRoleLines(g, s) && (await editPost(ctx, core, g, runningPost(g, s))) === "busy") await retryPostLater(core, g);
  await staffLog(core, guild, s, [LOG.started(escapeMarkdown(host.name), g.number, channelMention(channel), escapeMarkdown(g.prize), g.winners, g.ends_at)]);
  return { ok: true, g, s };
}

export async function startCommand(event: CommandEvent, ctx: Ctx, core: GiveawaysCore, guild: string): Promise<void> {
  const say = async (text: string) => { await ctx.reply(privately(text)); };
  const option = (key: string) => (typeof event.options[key] === "string" ? String(event.options[key]).trim() : "");
  const options: StartOptions = {
    prize: option("prize"), about: option("about"),
    winners: typeof event.options.winners === "number" ? event.options.winners : 1,
    role: option("role") || null,
    level: LEVEL_RULE && typeof event.options.level === "number" ? event.options.level : null,
  };
  const problem = startProblem(core, guild, options);
  if (problem) return say(problem.text);
  const end = readEnd(option("duration"), Date.now(), await core.timezone(guild));
  if ("refused" in end) return say(end.refused);
  const started = await startGiveaway(ctx, core, guild, event.user, options, end.at, async s => option("channel") || s.channel || event.channel);
  if (!started.ok) return say(started.why === "full" ? TEXT.tooMany(MAX_RUNNING) : started.problem === "busy" ? TEXT.postBusy : TEXT.postFailed(started.text));
  const { g, s } = started;
  await ctx.reply(startedReply(g, g.number === 1 ? pingTip(s, g.channel_id) : ""));
}

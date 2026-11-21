// Call notes, off until a server's staff turn them on. While on, what people say is kept as text by call (voice_lines,
// 7 days), the call's chat is told at the start of every call (speech.ts), and 10 minutes after the call's last
// speech its summary is written once (ctx.ai, kept in voice_summaries) and posted in "Where call notes go"; anyone who
// spoke can read it with `voice notes`. Turning notes off deletes every line in that server. The summary's wording is
// PROMPT; the card's, copy.ts (NOTES).
import type { CommandEvent, Ctx, LayoutMessage, SpeechEvent } from "camel-bots";
import { card, fitText, privately, type Timer } from "../core/index.ts";
import { callIn, isBudget } from "./calls.ts";
import { LINES_MS, NOTES_AFTER_MS, NOTES_CHARS, SUMMARY_FRESH_MS } from "./config.ts";
import { NOTES, nextMidnight } from "./copy.ts";
import type { VoiceCore } from "./settings.ts";
import { getCall } from "./store.ts";

export const NOTES_TIMER = "notes";

/** What the summary is asked to be. */
const PROMPT = "You write short notes of a Discord voice call from its transcript, which is speech-to-text, so some words are wrong. " +
  'Answer with JSON: {"cameUp": [], "decided": [], "toDo": []}. cameUp: the main things talked about, one short line each, 6 at most. ' +
  'decided: what people agreed on. toDo: what someone said they would do, each with who ("Ana: book the room"). ' +
  "Leave a list empty when nothing fits it. Only what was said: no guesses, no advice. " +
  "Leave out anything private (health, self-harm, abuse) and anything that could identify or find someone (age, school, address, phone number, full name).";

/** A call record's summary as kept: its card's parts, and the last line it covers (a later line means it's written again). */
interface Summary { channel_id: string; ended_at: number; people: number; minutes: number; sections: string; posted: number; written_at: number }

/**
 * One thing said, kept (by when they stopped speaking, so the same speech delivered twice is kept once), and the
 * summary's timer moved to NOTES_AFTER_MS after it (when the call record started is its key).
 */
export async function keepLine(ctx: Ctx, core: VoiceCore, event: SpeechEvent, started: number): Promise<void> {
  await ctx.sql.exec(
    "insert into voice_lines (guild_id, at, user_id, started, name, channel_id, text) values (?, ?, ?, ?, ?, ?, ?) on conflict do nothing",
    event.guild, event.at, event.user.id, started, event.user.name, event.channel, fitText(event.text, 2_000),
  );
  await core.timers.set({ guild: event.guild, kind: NOTES_TIMER, key: String(started), when: NOTES_AFTER_MS });
}

/** Every line and summary in a server: notes turned off, or `voice forget`. */
export async function dropLines(ctx: Ctx, guild: string): Promise<void> {
  await ctx.sql.exec("delete from voice_lines where guild_id = ?", guild);
  await ctx.sql.exec("delete from voice_summaries where guild_id = ?", guild);
}

/**
 * What one person said, kept for call notes (`voice forget-me`, `voice ignore-me`): how many lines went. A summary of a
 * call they spoke in that is written but not posted yet (`voice notes` mid-call) holds what they said, so it goes
 * too, and is written again from what is left when it is due.
 */
export async function dropLinesOf(ctx: Ctx, guild: string, user: string): Promise<number> {
  await ctx.sql.exec(
    "delete from voice_summaries where guild_id = ? and posted = 0 and started in (select started from voice_lines where guild_id = ? and user_id = ?)", guild, guild, user);
  return (await ctx.sql.exec("delete from voice_lines where guild_id = ? and user_id = ?", guild, user)).changes;
}

/**
 * A call's summary: the one kept when no line came after it or it was written in the last SUMMARY_FRESH_MS (several
 * people asking mid-call), else written now (it throws when the day's AI budget is used).
 */
async function summaryOf(ctx: Ctx, guild: string, started: number): Promise<Summary | null> {
  const newest = await ctx.sql.query<{ at: number; user_id: string; name: string; text: string; channel_id: string }>(
    "select at, user_id, name, text, channel_id from voice_lines where guild_id = ? and started = ? order by at desc limit 2000", guild, started);
  const last = newest[0];
  if (!last) return null;
  const [kept] = await ctx.sql.query<Summary>("select * from voice_summaries where guild_id = ? and started = ?", guild, started);
  if (kept && (kept.ended_at >= last.at || Date.now() - kept.written_at < SUMMARY_FRESH_MS)) return kept;
  // The newest NOTES_CHARS of what was said, oldest first.
  const lines: typeof newest = [];
  let size = 0;
  for (const line of newest) {
    size += line.name.length + line.text.length + 3;
    if (size > NOTES_CHARS && lines.length) break;
    lines.unshift(line);
  }
  const answer = await ctx.ai({ system: PROMPT, prompt: lines.map(line => `${line.name}: ${line.text}`).join("\n"), json: true });
  const summary: Summary = {
    channel_id: last.channel_id, ended_at: last.at, people: new Set(newest.map(line => line.user_id)).size, posted: kept?.posted ?? 0,
    minutes: lines.length < newest.length ? Math.max(1, Math.round((last.at - lines[0]!.at) / 60_000)) : 0,
    sections: JSON.stringify(sectionsOf(answer)), written_at: Date.now(),
  };
  await ctx.sql.exec(
    `insert into voice_summaries (guild_id, started, channel_id, ended_at, people, minutes, sections, posted, written_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (guild_id, started) do update set ended_at = excluded.ended_at, people = excluded.people, minutes = excluded.minutes, sections = excluded.sections,
       written_at = excluded.written_at`,
    guild, started, summary.channel_id, summary.ended_at, summary.people, summary.minutes, summary.sections, summary.posted, summary.written_at,
  );
  return summary;
}

/** A zero-width space after each @, so a mention is shown as written. */
const unpinged = (text: string) => text.replace(/@/g, "@\u200b");

/** The model's answer under the headings that have something; its text when it wrote no JSON. */
function sectionsOf(answer: { text: string; json?: unknown }): string[] {
  const json = (answer.json ?? {}) as Record<string, unknown>;
  // Mentions shown as written, never pinging anyone (another module may turn role pings on for the bot).
  const items = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item.trim()).slice(0, 10).map(unpinged) : []);
  const section = (title: string, list: unknown[]) => (list.length ? `**${title}**\n${list.map(item => `- ${item}`).join("\n")}` : "");
  const sections = [section(NOTES.cameUp, items(json.cameUp)), section(NOTES.decided, items(json.decided)), section(NOTES.toDo, items(json.toDo))].filter(Boolean);
  return sections.length ? sections : [unpinged(fitText(answer.text.trim(), 1_000)) || NOTES.nothing];
}

function notesCard(summary: Summary, started: number, ephemeral: boolean): LayoutMessage {
  return card({
    title: NOTES.title(summary.channel_id), ephemeral, footer: NOTES.footer,
    text: [NOTES.when(started, summary.ended_at, summary.people, summary.minutes || null), ...(JSON.parse(summary.sections) as string[])],
  });
}

/** Whether the call record that started at `started` is still the one going on: camel is in its channel, in the call it began in. */
async function stillGoing(ctx: Ctx, guild: string, started: number): Promise<boolean> {
  const stored = await getCall(ctx, guild);
  if (stored?.started !== started || !stored.since) return false;
  const live = await callIn(ctx, guild);
  return live?.channel === stored.channel_id && live.since === stored.since;
}

/** NOTES_AFTER_MS after a call's last speech: still going, look again later; over, post its notes where staff chose. */
export async function notesTimer(timer: Timer, ctx: Ctx, core: VoiceCore): Promise<void> {
  const { guild, key } = timer;
  const started = Number(key);
  const again = (when: number | Date) => core.timers.set({ guild, kind: NOTES_TIMER, key, when });
  const settings = await core.settings(guild);
  if (!settings.notes || !settings.notesChannel) return;
  if (await stillGoing(ctx, guild, started)) return again(NOTES_AFTER_MS);
  let summary: Summary | null;
  try {
    summary = await summaryOf(ctx, guild, started);
  } catch (error) {
    // The day's AI budget is used: just after it starts again.
    if (isBudget(error)) return again(new Date(nextMidnight() + 5 * 60_000));
    throw error;
  }
  if (!summary || summary.posted) return;
  const sent = await core.post({ guild, channel: settings.notesChannel, purpose: "notes" }, notesCard(summary, started, false));
  // Marked posted only once it is: a post Discord refused was never seen, so the page doesn't show it (the notes
  // command still does). Discord or camel said wait: try again in a minute.
  if (sent.ok) await ctx.sql.exec("update voice_summaries set posted = 1 where guild_id = ? and started = ?", guild, started);
  else if (sent.problem === "busy") await again(60_000);
}

/** `voice notes`: the latest call's notes, for someone who spoke in it. */
export async function notesCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  if (!(await core.settings(guild)).notes) return ctx.reply(privately(NOTES.off));
  const [latest] = await ctx.sql.query<{ started: number | null }>("select max(started) as started from voice_lines where guild_id = ? and at >= ?", guild, Date.now() - LINES_MS);
  if (!latest?.started) return ctx.reply(privately(NOTES.none));
  const spoke = await ctx.sql.query("select 1 from voice_lines where guild_id = ? and started = ? and user_id = ? limit 1", guild, latest.started, event.user.id);
  if (!spoke.length) return ctx.reply(privately(NOTES.notThere));
  try {
    const summary = await summaryOf(ctx, guild, latest.started);
    return ctx.reply(summary ? notesCard(summary, latest.started, true) : privately(NOTES.none));
  } catch (error) {
    if (!isBudget(error)) throw error;
    return ctx.reply(privately(NOTES.later()));
  }
}

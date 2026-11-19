// Voice's dashboard. Reads never touch a note's words or call transcripts. Actions share the commands' functions.
import type { CommandPermission, Ctx, JsonSchema } from "camel-bots";
import { fitText, isBusy, joinList, localDate, type ModuleUi, type PageCaller } from "../core/index.ts";
import { callIn, leaveCall } from "./calls.ts";
import { AUTO_JOIN, LINES_MS, PEOPLE_MS, TALKS, TEXT_REPLIES } from "./config.ts";
import { PAGE } from "./copy.ts";
import { forgetMember, forgetServer } from "./forget.ts";
import { setListening } from "./ignore.ts";
import { CHARACTER, GAMES } from "./persona.ts";
import { SETTINGS, hiddenSettings, settingsChanged, type VoiceCore } from "./settings.ts";
import { getCall, ignoredOf, MODERATOR, SELF } from "./store.ts";

type Args = Record<string, unknown>;
const needs = ["manageServer"] as const;
const MINUTE = 60_000;
const cleanText = (text: string) => text.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069\u200b]/g, "");

/** Strip Discord notation, links and ids before cutting, so cutting cannot leave half a mention. */
function bare(text: string): string {
  return cleanText(text)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<@[^>]*>|<#[^>]*>|<t:[^>]*>|<\/[^>]*>|<a?:[^>]*>/gi, "")
    .replace(/https?:\/\/[^\s<>]+/gi, "")
    .replace(/\d{15,}/g, "")
    .replace(/<[^>]*>/g, "")
    .replace(/[<>]/g, "")
    .trim();
}
const nameOf = (text: string) => fitText(bare(bare(text).replace(/[*_~|\\`>]/g, "")), 80) || PAGE.someone;
const wordsOf = (text: string, max = 500) => fitText(bare(text.replace(/\*\*/g, "")), max);

/** Discord notation, links and long ids in saved words, each with the short word the page shows for it. */
const TOKEN = /<@&\d+>|<@!?\d+>|<#\d+>|<t:-?\d+(?::[a-zA-Z])?>|<\/[^:<>\s]+:\d+>|<a?:\w+:\d+>|\[[^\]\n]*\]\([^)\s]*\)|https?:\/\/[^\s<>]+|\b\d{15,}\b/gi;
function labelOf(token: string): string {
  if (token.startsWith("<@&")) return "@role";
  if (token.startsWith("<@")) return "@user";
  if (token.startsWith("<#")) return "#channel";
  if (token.startsWith("<t:")) return "[time]";
  if (token.startsWith("</")) return `/${/^<\/([^:]+):/.exec(token)![1]}`;
  if (token.startsWith("<")) return `:${/^<a?:(\w+):/.exec(token)![1]}:`;
  // A link shows its text in brackets, so ordinary words like "here" or "rules" never look like one.
  if (token.startsWith("[")) return `[${token.slice(1, token.indexOf("](")) || "link"}]`;
  return /^\d/.test(token) ? "[an ID]" : "[link]";
}
const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f​‎‏‪-‮⁦-⁩]/g;
/** Saved words as the edit field shows them, with where each token's short word sits in them. */
function shown(text: string): { text: string; spans: { token: string; label: string; start: number; end: number }[] } {
  const plain = text.replace(CONTROLS, ""), spans = [];
  let out = "", at = 0;
  for (const found of plain.matchAll(TOKEN)) {
    out += plain.slice(at, found.index);
    const label = labelOf(found[0]);
    spans.push({ token: found[0], label, start: out.length, end: out.length + label.length });
    out += label;
    at = found.index + found[0].length;
  }
  return { text: out + plain.slice(at), spans };
}
/** Saved words as the edit field shows them: tokens as their short words, line breaks kept, nothing else touched. */
const editable = (text: string) => fitText(shown(text).text, 1_000);
/**
 * Submitted words with the saved words' tokens put back. Words the person left alone (the start and the end) get their
 * tokens back exactly where they were. In the edited middle a token comes back only where its short word stands as a
 * whole word, once, and tokens with the same short word in their saved order; a short word anywhere else stays plain words, and nothing is invented.
 */
export function restoreMarkup(stored: string, submitted: string): string {
  submitted = submitted.replace(/\r\n?/g, "\n");
  if (submitted.trim() === editable(stored).trim()) return stored;
  const { text, spans } = shown(stored);
  if (!spans.length) return submitted;
  let head = 0;
  while (head < text.length && head < submitted.length && text[head] === submitted[head]) head++;
  let tail = 0;
  while (tail < text.length - head && tail < submitted.length - head && text[text.length - 1 - tail] === submitted[submitted.length - 1 - tail]) tail++;
  // An edit never starts or ends inside a token's short word: such a token is part of the edited middle.
  for (const span of spans) {
    if (span.start < head && head < span.end) head = span.start;
    if (span.start < text.length - tail && text.length - tail < span.end) tail = text.length - span.end;
  }
  const swaps: { start: number; end: number; token: string }[] = [];
  // The edited middle's tokens, one queue per short word in their saved order.
  const queues = new Map<string, string[]>();
  for (const span of spans) {
    // A token next to the edit stays only if the edit didn't make its short word part of a longer word.
    const wordy = (letter: string | undefined) => letter !== undefined && /[\p{L}\p{N}_]/u.test(letter);
    if (span.end <= head && !(span.end === head && wordy(submitted[head]))) swaps.push({ start: span.start, end: span.end, token: span.token });
    else if (span.start >= text.length - tail && !(span.start === text.length - tail && wordy(submitted[submitted.length - tail - 1]))) {
      const start = submitted.length - (text.length - span.start);
      swaps.push({ start, end: start + span.label.length, token: span.token });
    } else queues.set(span.label, [...queues.get(span.label) ?? [], span.token]);
  }
  // One scan left to right over every short word at once (the longest first where two start together), so two matches
  // never overlap: "[#channel]" is a link's word, and the "#channel" inside it is not a channel's. It reads the whole
  // submitted text from the edit's start to its end, so a word is whole only if the letters around the edit say so too.
  if (queues.size) {
    const labels = [...queues.keys()].sort((a, b) => b.length - a.length).map(label => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const word = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${labels.join("|")})(?![\\p{L}\\p{N}_])`, "gu");
    const stop = submitted.length - tail;
    word.lastIndex = head;
    for (let match = word.exec(submitted); match && match.index + match[0].length <= stop; match = word.exec(submitted)) {
      const token = queues.get(match[0])?.shift();
      if (token) swaps.push({ start: match.index, end: match.index + match[0].length, token });
    }
  }
  let result = "", at = 0;
  for (const swap of swaps.sort((a, b) => a.start - b.start)) { result += submitted.slice(at, swap.start) + swap.token; at = swap.end; }
  return result + submitted.slice(at);
}

/** Only pass our own words here, never an exception or Discord's answer. */
function resultWords(text: string): string {
  return wordsOf(text.replace(/(?:^|\n)-#\s*/g, " ").replace(/\n/g, " ").replace(/\\([\\`*_~|>#\[\]()-])/g, "$1"), 2_000) || PAGE.reload;
}
function refuse(who: PageCaller, text: string): never {
  const words = resultWords(text);
  return who.refuse(words.length <= 200 && words.endsWith(".") ? words : PAGE.reload);
}
const done = (text: string) => ({ done: resultWords(text) });

function pageOf(args: Args, most: number) {
  const whole = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
  const page = whole(args.page) ? Math.min(args.page as number, 1_000_000) : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : 10, most);
  return { limit, offset: (page - 1) * limit };
}
function memberArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) return refuse(who, PAGE.pickMember);
  return value;
}
function booleanArg(value: unknown, who: PageCaller): boolean {
  if (typeof value !== "boolean") return refuse(who, PAGE.reload);
  return value;
}
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;
const avatarOf = (id: string) => `https://cdn.discordapp.com/embed/avatars/${/^\d{15,21}$/.test(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`;

/** One permission read per distinct channel, at most ten. Fail closed, including after the budget is spent. */
function viewer(ctx: Ctx, who: PageCaller) {
  const held = new Map<string, Promise<CommandPermission[] | null>>();
  let channels: Promise<Map<string, string>> | undefined;
  const permissions = (channel: string) => {
    if (!held.has(channel)) {
      if (held.size >= 10) return Promise.resolve(null);
      held.set(channel, ctx.discord.memberPermissions(who.guild.id, who.user.id, channel).catch(() => null));
    }
    return held.get(channel)!;
  };
  return {
    async sees(channel: string) { return (await permissions(channel))?.includes("view") === true; },
    async name(channel: string): Promise<string | undefined> {
      if (!(await permissions(channel))?.includes("view")) return undefined;
      channels ??= ctx.discord.listChannels(who.guild.id).then(rows => new Map(rows.map(row => [row.id, row.name]))).catch(() => new Map());
      const name = (await channels).get(channel);
      return name ? nameOf(name) : undefined;
    },
  };
}

const autoJoin = AUTO_JOIN === true || (Array.isArray(AUTO_JOIN) && AUTO_JOIN.length > 0);
const identity = {
  name_title: nameOf(CHARACTER.name),
  who_line: wordsOf(PAGE.who(nameOf(CHARACTER.name), wordsOf(CHARACTER.oneLine, 300))),
  wake_line: TALKS ? wordsOf(PAGE.wake(joinList(CHARACTER.names.map(nameOf), "or") || nameOf(CHARACTER.name))) : PAGE.listensOnly,
  ...(TALKS && GAMES.length ? { games_line: wordsOf(PAGE.games(joinList(GAMES.map(nameOf)))) } : {}),
};
const emptyOverview = {
  ...identity, now: PAGE.notInCall, now_hint: autoJoin ? PAGE.joins : PAGE.askedToJoin, in_call: false,
  speakers: 0, remembered: 0, tuned_out: 0,
  text_replies: SETTINGS.textReplies.default, memory: SETTINGS.memory.default, hint: SETTINGS.hint.default,
  idle_leave: SETTINGS.idleLeave.default, server_notes: SETTINGS.serverNotes.default,
  notes_on: SETTINGS.notes.default, notes_off: !SETTINGS.notes.default,
  shows_text_replies: TEXT_REPLIES, shows_memory: true, memory_here: true, shows_form: TALKS, shows_idle_form: false, has_notes: false, forget_more: true,
  tuned_line: PAGE.tuned(0), join_line: PAGE.joinLine("/join"),
};

async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: VoiceCore) {
  const guild = who.guild.id, now = Date.now(), hidden = hiddenSettings(core);
  const memoryHere = !hidden.includes("memory"), settings = await core.settings(guild);
  const [counts] = await ctx.sql.query<{ speakers: number; self: number; moderators: number }>(
    `select count(distinct case when spoke_at >= ? then user_id end) as speakers,
       coalesce(sum(ignored = ?), 0) as self, coalesce(sum(ignored = ?), 0) as moderators
     from voice_people where guild_id = ?`, now - PEOPLE_MS, SELF, MODERATOR, guild);
  const [notes] = memoryHere ? await ctx.sql.query<{ n: number }>("select count(distinct user_id) as n from voice_notes where guild_id = ?", guild) : [];
  // Anything for Forget recent calls or Forget everything to clear: a call, a text chat, a summary, a game or someone who spoke.
  // (Never voice_lines: a read doesn't touch the transcripts, even to count them.)
  const [kept] = await ctx.sql.query<{ n: number }>(
    `select (select count(*) from voice_calls where guild_id = ?) + (select count(*) from voice_chats where guild_id = ?)
       + (select count(*) from voice_summaries where guild_id = ?) + (select count(*) from voice_game where guild_id = ?)
       + (select count(*) from voice_people where guild_id = ? and spoke_at > 0) as n`,
    guild, guild, guild, guild, guild);
  // A host that won't read the call list for a page leaves the live state out, never the whole overview.
  const live = await callIn(ctx, guild).catch(() => null), view = viewer(ctx, who);
  const stored = live ? await getCall(ctx, guild) : null;
  const [problem] = await core.problems(guild).catch(() => []);
  const callName = live ? await view.name(live.channel) : undefined;
  const notesName = settings.notesChannel ? await view.name(settings.notesChannel) : undefined;
  // A stored speaker count describes speech, not who is still connected to the channel.
  const [spoke] = live && stored?.channel_id === live.channel && stored.since === live.since
    ? await ctx.sql.query<{ n: number }>("select count(*) as n from voice_people where guild_id = ? and spoke_at >= ?", guild, stored.started) : [];
  return {
    ...emptyOverview,
    now: live ? PAGE.inCall : PAGE.notInCall,
    now_hint: live ? PAGE.since(Math.max(0, Math.floor((now - live.since) / MINUTE))) : emptyOverview.now_hint,
    in_call: live !== null,
    ...(live ? { call_line: PAGE.call(spoke?.n, Math.max(0, Math.floor((now - live.since) / MINUTE)), TALKS ? settings.idleLeave : 0),
      ...(await view.sees(live.channel) ? { call_channel: live.channel } : {}),
      ...(callName ? { call_channel_name: callName } : {}),
    } : {}),
    speakers: counts?.speakers ?? 0, remembered: notes?.n ?? 0,
    tuned_out: (counts?.self ?? 0) + (counts?.moderators ?? 0),
    text_replies: settings.textReplies, memory: settings.memory, hint: settings.hint,
    idle_leave: settings.idleLeave, server_notes: hidden.includes("serverNotes") ? "" : editable(settings.serverNotes),
    notes_on: settings.notes, notes_off: !settings.notes,
    shows_text_replies: !hidden.includes("textReplies"), shows_memory: memoryHere, memory_here: memoryHere,
    // The form saves both fields, so it shows only where neither is the character's or missing from a listen-only bot.
    shows_form: !hidden.includes("idleLeave") && !hidden.includes("serverNotes"),
    // With the character keeping the server's notes, the quiet time still has a place: a form of its own.
    shows_idle_form: !hidden.includes("idleLeave") && hidden.includes("serverNotes"),
    // Forget more shows whenever there is anything to forget; only the saved notes' own button needs notes.
    has_notes: (notes?.n ?? 0) > 0, forget_more: (notes?.n ?? 0) > 0 || (kept?.n ?? 0) > 0,
    ...(!memoryHere ? { character_line: PAGE.character } : {}),
    ...(settings.notes ? { notes_line: settings.notesChannel ? PAGE.notesTo(notesName) : PAGE.notesOnly } : {}),
    tuned_line: PAGE.tuned(counts?.self ?? 0), join_line: PAGE.joinLine(`/${core.command("join")}`),
    ...(problem && wordsOf(problem.text, 300) ? { problem_line: wordsOf(problem.text, 300), ...(problem.channel ? { problem_channel: problem.channel } : {}) } : {}),
  };
}

interface Summary { started: number; channel_id: string; ended_at: number; people: number; minutes: number }
/** Stored sections are at most three strings. Bad JSON has no sections; never fall back to a transcript. */
function summaryText(json: string): string {
  let value: unknown;
  try { value = JSON.parse(json); } catch { return ""; }
  if (!Array.isArray(value)) return "";
  // A full page stays below the 64,000-character result limit, even with JSON escaping.
  // A heading in bold, then each item on its own line (a hard line break), without the dashes the card used.
  return fitText(value.filter((part): part is string => typeof part === "string").slice(0, 3)
    .map(part => fitText(part.split(/\r?\n/).map((line, index) => {
      // The card's heading line stays bold (cleaned inside); every other line is plain words.
      const heading = index === 0 ? /^\*\*([^*]+)\*\*$/.exec(line.trim()) : null;
      return heading ? (wordsOf(heading[1]!, 100) ? `**${wordsOf(heading[1]!, 100)}**` : "") : wordsOf(line.replace(/^\s*-\s+/, ""), 1_000);
    }).filter(Boolean).join("  \n"), 1_000))
    .filter(Boolean).join("\n\n"), 2_500);
}

/** Whole calendar days between two moments in the server's time zone (a call at 10 PM, read at 9 AM, is yesterday's). */
function daysAgo(now: number, then: number, zone: string): number {
  const day = (at: number) => { const [year, month, date] = localDate(at, zone).split("-").map(Number); return Date.UTC(year!, month! - 1, date!) / 86_400_000; };
  return Math.max(0, Math.round(day(now) - day(then)));
}

async function calls(args: Args, who: PageCaller, ctx: Ctx, core: VoiceCore) {
  const { limit, offset } = pageOf(args, 10), view = viewer(ctx, who);
  // Without their sections: 200 summaries' texts would not fit one read. A page's few get theirs below.
  const summaries = await ctx.sql.query<Summary>(
    "select started, channel_id, ended_at, people, minutes from voice_summaries where guild_id = ? and ended_at >= ? and posted = 1 order by started desc limit 200",
    who.guild.id, Date.now() - LINES_MS);
  let hidden = false;
  const visible: Summary[] = [];
  for (const summary of summaries) {
    if (await view.sees(summary.channel_id)) visible.push(summary);
    else hidden = true;
  }
  const rows = [], zone = await core.timezone(who.guild.id), now = Date.now();
  for (const row of visible.slice(offset, offset + limit)) {
    const name = await view.name(row.channel_id);
    const [kept] = await ctx.sql.query<{ sections: string }>("select sections from voice_summaries where guild_id = ? and started = ?", who.guild.id, row.started);
    rows.push({ id: String(row.started), title: PAGE.callTitle(name),
      when_line: PAGE.when(daysAgo(now, row.started, zone), Math.max(0, Math.round((row.ended_at - row.started) / MINUTE))),
      people_line: PAGE.people(row.people), summary: summaryText(kept?.sections ?? ""),
    });
  }
  return { rows, total: visible.length, ...(hidden ? { hidden_line: PAGE.hidden } : {}) };
}

interface Person { user_id: string; name: string; notes?: number; saved_at?: number; at?: number }
async function people(args: Args, who: PageCaller, ctx: Ctx, core: VoiceCore) {
  if (args.view !== "memory" && args.view !== "tuned") return refuse(who, PAGE.reload);
  if (args.view === "memory" && hiddenSettings(core).includes("memory")) return { rows: [], total: 0 };
  if (args.q !== undefined && typeof args.q !== "string") return refuse(who, PAGE.reload);
  const q = typeof args.q === "string" ? args.q.trim().slice(0, 100) : "";
  const { limit, offset } = pageOf(args, 25), guild = who.guild.id;
  // The joined name is all we read from people. No note text and no self-tune-out rows or counts in this list.
  const memory = args.view === "memory";
  const [count] = memory
    ? await ctx.sql.query<{ n: number }>(`select count(*) as n from (select n.user_id, coalesce(nullif(p.name, ''), ?) as name
        from voice_notes n left join voice_people p on p.guild_id = ? and p.user_id = n.user_id
        where n.guild_id = ? and not exists (select 1 from voice_people s where s.guild_id = n.guild_id and s.user_id = n.user_id and s.ignored = ?)
        group by n.user_id) where name like ? escape '\\'`, PAGE.left, guild, guild, SELF, like(q))
    : await ctx.sql.query<{ n: number }>("select count(*) as n from voice_people where guild_id = ? and ignored = ? and name like ? escape '\\'", guild, MODERATOR, like(q));
  const found = memory
    ? await ctx.sql.query<Person>(`select * from (select n.user_id, coalesce(nullif(p.name, ''), ?) as name, count(*) as notes, max(n.at) as saved_at
        from voice_notes n left join voice_people p on p.guild_id = ? and p.user_id = n.user_id
        where n.guild_id = ? and not exists (select 1 from voice_people s where s.guild_id = n.guild_id and s.user_id = n.user_id and s.ignored = ?)
        group by n.user_id) where name like ? escape '\\' order by saved_at desc, user_id limit ? offset ?`, PAGE.left, guild, guild, SELF, like(q), limit, offset)
    : await ctx.sql.query<Person>("select user_id, name, ignored_at as at from voice_people where guild_id = ? and ignored = ? and name like ? escape '\\' order by ignored_at desc, user_id limit ? offset ?", guild, MODERATOR, like(q), limit, offset);
  return { rows: found.map(row => ({ id: row.user_id, user_id: row.user_id, name: nameOf(row.name), avatar: avatarOf(row.user_id),
    ...(args.view === "memory" ? { notes: row.notes ?? 0, saved_at: row.saved_at ?? 0 } : { at: row.at ?? 0 }),
  })), total: count?.n ?? 0 };
}

/** A picker has its own name: row args are never subjected to its membership check. */
function fieldArg(args: Args, name: string, who: PageCaller): unknown {
  if (args[name] !== undefined && args[`voice_${name}`] !== undefined) return refuse(who, PAGE.reload);
  return args[`voice_${name}`] ?? args[name];
}

/** core.checkSetting's answer: its clean value, or the person told why in its words (our own, ending in a period). */
function checked<T = never>(who: PageCaller, core: VoiceCore, key: keyof typeof SETTINGS, value: unknown): T {
  const check = core.checkSetting(key, value);
  if (check.ok) return check.value as T;
  const words = wordsOf(check.words, 190);
  return who.refuse(words ? (/[.!?]$/.test(words) ? words : `${words}.`) : PAGE.reload);
}

async function settings(args: Args, who: PageCaller, ctx: Ctx, core: VoiceCore) {
  const guild = who.guild.id, hidden = hiddenSettings(core);
  const key = args.key;
  if (key === "textReplies" || key === "memory" || key === "hint") {
    if (hidden.includes(key)) return refuse(who, PAGE.characterSetting);
    const on = checked(who, core, key, booleanArg(args.on, who));
    await core.setSetting(guild, key, on);
    await settingsChanged(guild, [key], ctx, core);
    return done(PAGE.changed(key, on === true));
  }
  if (key === "idle") {
    // The quiet time alone: the form of its own, shown when the character keeps the server's notes.
    if (hidden.includes("idleLeave")) return refuse(who, core.module("character") !== null ? PAGE.characterSetting : PAGE.listenOnlySetting);
    const idle = fieldArg(args, "idle_leave", who);
    if (typeof idle !== "number" || args.server_notes !== undefined) return refuse(who, PAGE.reload);
    await core.setSetting(guild, "idleLeave", checked(who, core, "idleLeave", Math.round(idle)));
    await settingsChanged(guild, ["idleLeave"], ctx, core);
    return done(PAGE.savedIdle);
  }
  if (key === "form") {
    if (hidden.includes("idleLeave") || hidden.includes("serverNotes")) return refuse(who, core.module("character") !== null ? PAGE.characterSetting : PAGE.listenOnlySetting);
    const idle = fieldArg(args, "idle_leave", who), notes = args.server_notes;
    if (typeof idle !== "number" || typeof notes !== "string") return refuse(who, PAGE.reload);
    // The field showed the saved words with short words for their channels, roles, times and links: they go back in, and
    // words left as shown are not rewritten, so saving only the quiet time never touches them.
    const saved = (await core.settings(guild)).serverNotes, restored = restoreMarkup(saved, notes);
    // Their links and mentions are longer than the short words the field counted: over the limit is told, never cut.
    if (restored !== saved && restored.trim().length > SETTINGS.serverNotes.max && notes.trim().length <= SETTINGS.serverNotes.max) return refuse(who, PAGE.notesTooLong);
    const quiet = checked(who, core, "idleLeave", Math.round(idle));
    await core.setSetting(guild, "idleLeave", quiet);
    // /settings trims text. writeSetting checks the saved value again.
    if (restored !== saved) await core.setSetting(guild, "serverNotes", checked<string>(who, core, "serverNotes", restored.trim()));
    await settingsChanged(guild, ["idleLeave", "serverNotes"], ctx, core);
    return done(PAGE.savedForm);
  }
  if (key !== "notes") return refuse(who, PAGE.reload);
  const on = booleanArg(args.enable, who);
  if (on) {
    // The channel is optional: without one, only its notes command shows summaries.
    const picked = fieldArg(args, "notes_channel", who);
    if (picked !== undefined && picked !== null && typeof picked !== "string") return refuse(who, PAGE.pickChannel);
    const channel = typeof picked === "string" && picked ? picked : null;
    // The channel must be this server's (core.checkSettingIn), even from a picker Field: a bot can have these methods
    // without the page, and then nothing else checks a hand-made call's ids. Checked before the caller's permissions.
    // A refused listing of the server's channels is words, not a fault; a wait (busy) is thrown, as core throws it.
    const inServer = await core.checkSettingIn(guild, "notesChannel", channel).catch(error => { if (isBusy(error)) throw error; return refuse(who, PAGE.channelRead); });
    if (!inServer.ok) {
      const words = wordsOf(inServer.words, 190);
      return refuse(who, words ? (/[.!?]$/.test(words) ? words : `${words}.`) : PAGE.reload);
    }
    const clean = inServer.value;
    if (channel) {
      const permissions = await ctx.discord.memberPermissions(guild, who.user.id, channel).catch(() => null);
      if (!permissions?.includes("view") || !permissions.includes("send")) return refuse(who, PAGE.channelPermission);
    }
    const enable = checked(who, core, "notes", true);
    await core.setSetting(guild, "notesChannel", clean);
    await core.setSetting(guild, "notes", enable);
    await settingsChanged(guild, ["notesChannel", "notes"], ctx, core);
    return done(PAGE.notesStarted(channel !== null));
  }
  await core.setSetting(guild, "notes", checked(who, core, "notes", false));
  await settingsChanged(guild, ["notes"], ctx, core);
  return done(PAGE.notesStopped);
}

async function leave(_args: Args, who: PageCaller, ctx: Ctx) {
  if (!await callIn(ctx, who.guild.id)) return refuse(who, PAGE.noCall);
  if (!await leaveCall(ctx, who.guild.id).catch(() => false)) return refuse(who, PAGE.leaveLater);
  return done(PAGE.leftCall);
}

async function forget(args: Args, who: PageCaller, ctx: Ctx, core: VoiceCore) {
  if ((args.what !== undefined) === (args.member !== undefined)) return refuse(who, PAGE.pickForget);
  const memoryHere = !hiddenSettings(core).includes("memory");
  if (args.member !== undefined) {
    const member = memberArg(args.member, who);
    if (!memoryHere) return refuse(who, PAGE.character);
    return done(PAGE.forgotMember(await forgetMember(ctx, core, who.guild.id, member)));
  }
  if (args.what !== "calls" && args.what !== "notes" && args.what !== "all") return refuse(who, PAGE.pickForget);
  // Leaving the call can be refused (camel says wait): nothing is left half forgotten, and it never shows camel's words.
  const words = await forgetServer(ctx, core, who.guild.id, args.what).catch(() => null);
  if (words === null) return refuse(who, PAGE.forgetLater);
  return done(PAGE.forgotServer(words, args.what, memoryHere));
}

async function listen(args: Args, who: PageCaller, ctx: Ctx, core: VoiceCore) {
  const member = memberArg(fieldArg(args, "member", who), who), on = booleanArg(args.on, who);
  if (member === who.user.id) return refuse(who, PAGE.notYourself);
  // A self tune-out is refused before asking Discord for their name. Only that person can undo it.
  if (await ignoredOf(ctx, who.guild.id, member) === SELF) return refuse(who, PAGE.theyAsked);
  // null: Discord refused the read. { found: null }: Discord says they aren't a member.
  const read = await core.member(who.guild.id, member).then(found => ({ found }), () => null);
  // Tuning someone out takes a real member: a hand-made call with any id would fill the ignore list with nobody. A read
  // Discord refused says so; only Discord's own "no such member" is "They aren't in the server."
  // Listening again still works for stored rows of people who left.
  if (!on && !read) return refuse(who, PAGE.memberRead);
  const person = read?.found ?? null;
  if (!on && !person) return refuse(who, PAGE.theyAreNotHere);
  const name = person ? nameOf(person.name) : PAGE.thatMember;
  const result = await setListening(ctx, core, who.guild.id, member, { name, stored: person?.name ?? "", bot: person?.bot ?? false }, on);
  if (result.refused) return refuse(who, result.words);
  return done(result.words);
}

// Typed, closed schemas keep typechecking small. Optional fields are absent, never null.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const choice = (...values: string[]): JsonSchema => ({ type: "string", enum: values });
const paging = { page: { type: "integer", maximum: 1_000_000 } as JsonSchema, limit: integer };
const member: JsonSchema = { type: "string", maxLength: 21 };
const overviewOutput: JsonSchema = object({
  ...fields(string, "now now_hint call_line call_channel call_channel_name name_title who_line wake_line games_line server_notes character_line notes_line tuned_line join_line problem_line problem_channel"),
  ...fields(integer, "speakers remembered tuned_out"), idle_leave: number,
  ...fields(boolean, "in_call text_replies memory hint notes_on notes_off shows_text_replies shows_memory memory_here shows_form shows_idle_form has_notes forget_more"),
}, Object.keys(emptyOverview).filter(key => key !== "games_line" && key !== "problem_line" && key !== "problem_channel"));
const callsOutput: JsonSchema = object({ rows: { type: "array", items: object({
  ...fields(string, "id title when_line people_line summary"),
}) }, total: integer, hidden_line: string }, ["rows", "total"]);
const peopleOutput: JsonSchema = object({ rows: { type: "array", items: object({
  ...fields(string, "id user_id name avatar"), notes: integer, saved_at: number, at: number,
}, ["id", "user_id", "name", "avatar"]) }, total: integer });
const settingsInput: JsonSchema = object({ key: choice("textReplies", "memory", "hint", "form", "idle", "notes"), on: boolean, enable: boolean,
  idle_leave: number, voice_idle_leave: number, server_notes: string, notes_channel: string, voice_notes_channel: string,
}, ["key"]);
const methodOutput: JsonSchema = object({ done: string });

export const voiceUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, output: overviewOutput, empty: emptyOverview, run: overview },
    calls: { needs, input: object(paging, []), output: callsOutput, empty: { rows: [], total: 0 }, run: calls },    people: { needs, input: object({ ...paging, view: choice("memory", "tuned"), q: string }, ["view"]), output: peopleOutput, empty: { rows: [], total: 0 }, run: people },
  },
  methods: {
    settings: { needs, input: settingsInput, output: methodOutput, run: settings },
    leave: { needs, output: methodOutput, run: leave },
    forget: { needs, input: object({ what: choice("calls", "notes", "all"), member }, []), output: methodOutput, run: forget },
    listen: { needs: ["manageServer", "timeout"], input: object({ member, voice_member: member, on: boolean }, ["on"]), output: methodOutput, run: listen },
  },
};

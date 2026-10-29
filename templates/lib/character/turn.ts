// What a turn says to the character: the bot's notes (⟦bot⟧ lines) first, then what people wrote. The content line goes
// in every turn (so the safety rule is never summarised away); the server's notes and each speaker's About line go when
// they're new to this conversation, changed, or over 2 hours old (`told`). People can't write a ⟦bot⟧ line: their ⟦ ⟧
// become [ ].
import type { Attachment, Ctx } from "camel-bots";
import { PICTURES } from "./config.ts";
import { BOT } from "./copy.ts";
import type { CharacterSettings } from "./settings.ts";
import { HOUR, MINUTE, jsonOf, linesOf, type Convo, type Person } from "./store.ts";
import { notesEverywhere } from "./memory.ts";
import { fillTemplate, fitText, plural } from "../core/index.ts";

/** One thing said in a turn: a person's message, or (`user` null) a bot line from say() or a join-in. */
export interface Heard {
  id: string | null;
  user: { id: string; name: string } | null;
  text: string;
  images: Attachment[];
  audio: Attachment[];
  /** The safety, picture and hush checks, once asked (name and follow-up checks ask them on arrival). */
  flags: Flags | null;
  at: number;
}
export interface Flags { crisis: number; picture: number; hush: number }

/** What the bot told this conversation, and when: `place` the server's notes (by hash), and each person's notes (by rev). */
type Told = Record<string, [number, number]>;

/** People's text as the character reads it: no ⟦bot⟧ marks, and `max` characters at most. */
export const clean = (text: string, max: number) => fitText(text.replace(/⟦/g, "[").replace(/⟧/g, "]"), max);

const TOLD_MS = 2 * HOUR;
const shortDate = (at: number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);

function hash(text: string): number {
  let value = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 0x01000193);
  return value >>> 0;
}

export function contentLine(settings: CharacterSettings): string {
  const content = settings.content === "kids" ? BOT.kids : BOT.teen;
  return PICTURES ? `${content} ${settings.pictures ? BOT.picturesOn : BOT.picturesOff}` : content;
}

/**
 * The ⟦bot⟧ lines about the server and the speakers that are due in this conversation (one notes query, only when an
 * About line is), and `convo.told` brought up to date. `people` are the speakers' rows (memory off: no About line).
 */
export async function contextLines(ctx: Ctx, convo: Convo, settings: CharacterSettings, people: readonly Person[], speakers: ReadonlyArray<{ id: string; name: string }>, now: number): Promise<string[]> {
  const told = Object.fromEntries(Object.entries(jsonOf<Told>(convo.told, {})).filter(([, [, at]]) => at > now - TOLD_MS)) as Told;
  const lines: string[] = [];
  const notes = settings.serverNotes.trim();
  if (notes && told.place?.[0] !== hash(notes)) {
    lines.push(fillTemplate(BOT.server, { notes: clean(notes, 1000) }));
    told.place = [hash(notes), now];
  }
  const due = settings.memory ? people.filter(person => !person.memory_off && told[person.user_id]?.[0] !== person.notes_rev) : [];
  const found = due.length ? await recentNotes(ctx, convo.guild_id, due.map(person => person.user_id)) : new Map<string, string[]>();
  for (const person of due) {
    told[person.user_id] = [person.notes_rev, now];
    const name = speakers.find(who => who.id === person.user_id)?.name ?? "them";
    const talked = person.days > 1 ? fillTemplate(BOT.talked, { days: plural(person.days, "day"), date: shortDate(person.first_at) }) : "";
    const theirs = found.get(person.user_id) ?? [];
    if (!theirs.length && !talked) continue;
    lines.push(fillTemplate(BOT.about, { name: clean(name, 80), notes: [...theirs.map(sentence), talked || BOT.firstDay].join(" ") }));
  }
  convo.told = JSON.stringify(told);
  return lines;
}

/** Each person's newest 10 notes, oldest of those first: in a server, that server's; in DMs, from every place. */
async function recentNotes(ctx: Ctx, guild: string, users: readonly string[]): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  const rows = guild
    ? await ctx.sql.query<{ user_id: string; text: string }>("select user_id, text from character_notes where guild_id = ? and user_id in (select value from json_each(?)) order by id desc", guild, JSON.stringify(users))
    : (await notesEverywhere(ctx, users[0]!, 10)).map(note => ({ user_id: users[0]!, text: note.text }));
  for (const row of rows) {
    const theirs = found.get(row.user_id) ?? [];
    if (theirs.length < 10) found.set(row.user_id, [...theirs, clean(row.text, 120)]);
  }
  for (const [user, texts] of found) found.set(user, texts.reverse());
  return found;
}

/** The channel's lines from the last 15 minutes that the character hasn't seen, without this turn's (6 at most). */
export function linesBefore(convo: Convo, exclude: ReadonlySet<string>, now: number, unseenOnly: boolean): string | null {
  const seen = unseenOnly && convo.seen_id ? BigInt(convo.seen_id) : null;
  const recent = linesOf(convo).filter(([id, , , at]) => at > now - 15 * MINUTE && !exclude.has(id) && (seen === null || BigInt(id) > seen));
  if (!recent.length) return null;
  return fillTemplate(BOT.before, { lines: recent.slice(-6).map(([, name, text]) => `${clean(name, 80)}: ${clean(text, 200)}`).join(" / ") });
}

/** What people (and bot lines) said, under the ⟦bot⟧ lines: one person's message as it is, several by name. */
export function saidText(said: readonly Heard[]): string {
  const people = said.filter(heard => heard.user);
  if (said.length === 1 && people.length === 1) return clean(said[0]!.text, 2000);
  const parts = said.map(heard => (heard.user ? `${clean(heard.user.name, 80)}: ${clean(heard.text, 2000)}` : heard.text));
  return fitText([...(people.length > 1 ? [BOT.batch] : []), ...parts].join("\n"), 6000);
}

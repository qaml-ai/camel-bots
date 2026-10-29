// What a turn says to the character: the bot's notes (⟦bot⟧ lines) first, then what people wrote. The content line goes
// in every turn (so the safety rule is never summarised away); the server's notes and each speaker's About line go when
// they're new to this conversation, changed, or over 2 hours old (`told`). People can't write a ⟦bot⟧ line: their ⟦ ⟧
// become [ ].
import type { Attachment, Ctx } from "camel-bots";
import { fillTemplate, fitText, plural } from "../core/index.ts";
import { PICTURES } from "./config.ts";
import { BOT } from "./copy.ts";
import type { CharacterSettings } from "./settings.ts";
import { HOUR, MINUTE, jsonOf, linesOf, type Convo, type Person } from "./store.ts";
import { notesForDms } from "./memory.ts";

/** One thing said in a turn: a person's message, or (`user` null) a bot line from say(). */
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

/** People's text as the character reads it: no ⟦bot⟧ marks, and `max` characters at most. */
export const clean = (text: string, max: number) => fitText(text.replace(/⟦/g, "[").replace(/⟧/g, "]"), max);

/** "3 Oct": a date the character reads. */
const shortDate = (at: number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** A short hash of a text (FNV-1a): whether it changed. */
export function hash(text: string): number {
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
  // What it was told over 2 hours ago may be summarised away by now: told again.
  const told: Record<string, [number, number]> = Object.fromEntries(Object.entries(jsonOf<Record<string, [number, number]>>(convo.told, {})).filter(([, [, at]]) => at > now - 2 * HOUR));
  const lines: string[] = [];
  const notes = settings.serverNotes.trim();
  if (notes && told.place?.[0] !== hash(notes)) {
    lines.push(fillTemplate(BOT.server, { notes: clean(notes, 1000) }));
    told.place = [hash(notes), now];
  }
  const due = settings.memory ? people.filter(person => !person.memory_off && told[person.user_id]?.[0] !== person.notes_rev) : [];
  const found = due.length ? await recentNotes(ctx, convo.guild_id, due.map(person => person.user_id)) : [];
  for (const person of due) {
    told[person.user_id] = [person.notes_rev, now];
    const theirs = found.filter(row => row.user_id === person.user_id).slice(0, 10).reverse().map(row => clean(row.text, 120).replace(/([^.!?…])$/, "$1."));
    if (!theirs.length && person.days <= 1) continue;
    const talked = person.days > 1 ? fillTemplate(BOT.talked, { days: plural(person.days, "day"), date: shortDate(person.first_at) }) : BOT.firstDay;
    const name = speakers.find(who => who.id === person.user_id)?.name ?? "them";
    lines.push(fillTemplate(BOT.about, { name: clean(name, 80), notes: [...theirs, talked].join(" ") }));
  }
  convo.told = JSON.stringify(told);
  return lines;
}

/** People's notes, newest first: in a server, that server's; in DMs, one person's from every place memory is on. */
async function recentNotes(ctx: Ctx, guild: string, users: readonly string[]): Promise<Array<{ user_id: string; text: string }>> {
  if (!guild) return (await notesForDms(ctx, users[0]!, 10)).map(note => ({ user_id: users[0]!, text: note.text }));
  return ctx.sql.query("select user_id, text from character_notes where guild_id = ? and user_id in (select value from json_each(?)) order by id desc", guild, JSON.stringify(users));
}

/** The channel's lines from the last 15 minutes (6 at most), without this turn's; `unseen`: only those it wasn't given. */
export function linesBefore(convo: Convo, exclude: ReadonlySet<string>, now: number, unseen: boolean): string[] {
  const seen = unseen && convo.seen_id ? BigInt(convo.seen_id) : 0n;
  const recent = linesOf(convo).filter(([id, , , at]) => at > now - 15 * MINUTE && !exclude.has(id) && BigInt(id) > seen);
  return recent.length ? [fillTemplate(BOT.before, { lines: recent.slice(-6).map(([, name, text]) => `${clean(name, 80)}: ${text}`).join(" / ") })] : [];
}

/**
 * What people (and bot lines) said, under the ⟦bot⟧ lines: one person's message as it is, several by name, the newest
 * kept when they pass 6,000 characters.
 */
export function saidText(said: readonly Heard[]): string {
  const people = said.filter(heard => heard.user);
  if (said.length === 1 && people.length === 1) return clean(said[0]!.text, 2000);
  const parts = said.map(heard => (heard.user ? `${clean(heard.user.name, 80)}: ${clean(heard.text, 2000)}` : heard.text));
  while (parts.length > 1 && parts.join("\n").length > 6000) parts.shift();
  return [...(people.length > 1 ? [BOT.batch] : []), ...parts].join("\n");
}

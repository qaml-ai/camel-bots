// Notes about people, the only file that reads or writes them. Alone, voice keeps them in voice_notes (30 a person,
// 200 characters each, behind the "Remembers when asked" setting). With ai-character in the bot they are the
// character's (its limits and its Memory switch), through the bus and its api, so what someone tells it in a call is
// known in text too, and the other way round: nothing to change here when the character joins the bot. Who asked is
// worked out first (people.ts), so a note is only ever about the person asking.
import type { Ctx } from "camel-bots";
import { fitText } from "../core/index.ts";
import { NOTE_CHARS, NOTES_PER_PERSON } from "./config.ts";
import { TOOL } from "./copy.ts";
import { nameKey } from "./people.ts";
import type { VoiceCore } from "./settings.ts";

export type Saved = { saved: true } | { saved: false; why: string };

/** Whether the character keeps the notes (ai-character is in the bot). */
export const characterNotes = (core: VoiceCore) => core.module("character") !== null;

export async function memoryOn(core: VoiceCore, guild: string, user: string): Promise<boolean> {
  const character = core.module("character");
  return character ? character.memoryOn(guild, user) : (await core.settings(guild)).memory;
}

export async function saveNote(ctx: Ctx, core: VoiceCore, guild: string, who: { id: string; name: string }, text: string): Promise<Saved> {
  if (characterNotes(core)) {
    const [answer] = await core.emit("character:remember", { guild, user: who.id, name: who.name, text, from: "voice" });
    return answer ?? { saved: false, why: TOOL.notSaved };
  }
  if (!(await core.settings(guild)).memory) return { saved: false, why: TOOL.memoryOff };
  await ctx.sql.exec(
    "insert into voice_notes (guild_id, user_id, id, text, at) select ?, ?, coalesce(max(id), 0) + 1, ?, ? from voice_notes where guild_id = ? and user_id = ?",
    guild, who.id, fitText(text, NOTE_CHARS), Date.now(), guild, who.id,
  );
  // NOTES_PER_PERSON at most: the oldest go.
  await ctx.sql.exec(
    "delete from voice_notes where guild_id = ? and user_id = ? and id not in (select id from voice_notes where guild_id = ? and user_id = ? order by id desc limit ?)",
    guild, who.id, guild, who.id, NOTES_PER_PERSON,
  );
  return { saved: true };
}

/** Their notes, newest first. `at` is when a note was last saved or read: a year after it, it goes (store.ts, cleanUp). */
export async function notesAbout(ctx: Ctx, core: VoiceCore, guild: string, user: string): Promise<string[]> {
  const character = core.module("character");
  if (character) return character.notesAbout(guild, user);
  await ctx.sql.exec("update voice_notes set at = ? where guild_id = ? and user_id = ?", Date.now(), guild, user);
  const rows = await ctx.sql.query<{ text: string }>("select text from voice_notes where guild_id = ? and user_id = ? order by id desc limit ?", guild, user, NOTES_PER_PERSON);
  return rows.map(row => row.text);
}

/** Forget their notes that contain `contains` (case and accents aside: "jose" forgets "José"), or all of them: how many went. */
export async function forgetNotes(ctx: Ctx, core: VoiceCore, guild: string, user: string, contains?: string): Promise<number> {
  if (characterNotes(core)) {
    const counts = await core.emit("character:forget", { guild, user, from: "voice", ...(contains ? { contains } : {}) });
    return counts.reduce((sum, count) => sum + count, 0);
  }
  if (!contains) return (await ctx.sql.exec("delete from voice_notes where guild_id = ? and user_id = ?", guild, user)).changes;
  // Matched here, not in SQL: SQLite's lower() knows only A to Z.
  const notes = await ctx.sql.query<{ id: number; text: string }>("select id, text from voice_notes where guild_id = ? and user_id = ?", guild, user);
  const matching = notes.filter(note => nameKey(note.text).includes(nameKey(contains)));
  for (const note of matching) await ctx.sql.exec("delete from voice_notes where guild_id = ? and user_id = ? and id = ?", guild, user, note.id);
  return matching.length;
}

/** Every note in the server (staff's `voice forget`): how many; null when the character keeps them (each person clears theirs). */
export async function forgetServerNotes(ctx: Ctx, core: VoiceCore, guild: string): Promise<number | null> {
  if (characterNotes(core)) return null;
  return (await ctx.sql.exec("delete from voice_notes where guild_id = ?", guild)).changes;
}

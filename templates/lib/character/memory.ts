// Notes about people: short facts a person said about themselves, per person and per place (a server, or "" for DMs),
// saved by the character's tools (and by voice-character through the bus), shown to their owner on the memories card.
// Notes from DMs never reach a server. A server's Memory setting, or a person's own Stop remembering me, stops saving
// and using them (the notes stay until cleared, or the sweep). Other modules use these through index.ts's `api` and
// the `character:remember` / `character:forget` listeners, never by importing this file.
import type { Ctx, ToolCall } from "camel-bots";
import type { ModuleTool } from "../core/index.ts";
import { fitText } from "../core/index.ts";
import { NOTE_LIMITS } from "./config.ts";
import type { CharacterCore, SETTINGS } from "./settings.ts";
import { turnSpeakers, utcDay } from "./store.ts";

export interface Note { guild_id: string; id: number; text: string; at: number }
export type Saved = { saved: true } | { saved: false; why: string };

/** Their notes in one place, or (`guild` null) from every place: newest first. */
export function notesOf(ctx: Ctx, guild: string | null, user: string): Promise<Note[]> {
  return guild === null
    ? ctx.sql.query<Note>("select guild_id, id, text, at from character_notes where user_id = ? order by at desc, id desc limit ?", user, NOTE_LIMITS.perPerson)
    : ctx.sql.query<Note>("select guild_id, id, text, at from character_notes where guild_id = ? and user_id = ? order by id desc limit ?", guild, user, NOTE_LIMITS.perPerson);
}

/**
 * The notes it may use in their DMs, newest first: from every place, but not a server that turned Memory off (its
 * memory_off_at, kept by settingsChanged) nor a place where they pressed Stop remembering me.
 */
export function notesForDms(ctx: Ctx, user: string, limit: number): Promise<Note[]> {
  return ctx.sql.query<Note>(
    `select n.guild_id, n.id, n.text, n.at from character_notes n where n.user_id = ?
and not exists (select 1 from character_servers s where s.guild_id = n.guild_id and s.memory_off_at is not null)
and not exists (select 1 from character_people p where p.guild_id = n.guild_id and p.user_id = n.user_id and p.memory_off = 1)
order by n.at desc, n.id desc limit ?`,
    user, limit,
  );
}

/** Why notes may not be kept about them here (the server's Memory, then their own choice), or null when they may. */
export async function whyNoMemory(ctx: Ctx, core: CharacterCore, guild: string, user: string, name = "This person"): Promise<string | null> {
  if (guild && !(await core.settings(guild)).memory) return "This server has memory turned off.";
  const [row] = await ctx.sql.query<{ memory_off: number }>("select memory_off from character_people where guild_id = ? and user_id = ?", guild, user);
  return row?.memory_off ? `${name} doesn't want notes kept.` : null;
}

/**
 * Their notes changed (in one place, or `guild` null: all): About lines carry them again (notes_rev). Their DM
 * conversation uses the notes of every place, so it is told again too.
 */
const bumpNotes = (ctx: Ctx, guild: string | null, user: string) =>
  ctx.sql.exec("update character_people set notes_rev = notes_rev + 1 where user_id = ? and (? is null or guild_id = ? or guild_id = '')", user, guild, guild);

/**
 * Forget every note kept in one server (`guild` is a server's id, never "" or null: DMs and other servers keep theirs).
 * About lines carry the notes again, here and in their DMs (on one database a DM uses every place's notes).
 */
export async function forgetServer(ctx: Ctx, guild: string): Promise<{ notes: number; people: number }> {
  if (!guild) throw new Error("forgetServer needs a server");
  const [kept] = await ctx.sql.query<{ notes: number; people: number }>(
    "select count(*) as notes, count(distinct user_id) as people from character_notes where guild_id = ?", guild,
  );
  if (!kept?.notes) return { notes: 0, people: 0 };
  await ctx.sql.exec("update character_people set notes_rev = notes_rev + 1 where (guild_id = ? or guild_id = '') and user_id in (select user_id from character_notes where guild_id = ?)", guild, guild);
  const { changes } = await ctx.sql.exec("delete from character_notes where guild_id = ?", guild);
  return { notes: changes, people: kept.people };
}

/** Save a note (not twice, the oldest going past the limit), unless memory is off for them here. */
export async function saveNote(ctx: Ctx, core: CharacterCore, guild: string, user: string, name: string, text: string): Promise<Saved> {
  const why = await whyNoMemory(ctx, core, guild, user, name);
  if (why) return { saved: false, why };
  // One line, its spaces tidied, NOTE_LIMITS.characters at most; the same words (case and spaces aside) aren't kept twice.
  const note = fitText(text.replace(/[⟦⟧]/g, "").replace(/\s+/g, " ").trim(), NOTE_LIMITS.characters);
  if (!note) return { saved: false, why: "That note is empty." };
  // The same words (case aside, in any language: compared here, since SQLite's lower() leaves "É" alone) aren't kept twice,
  // and nothing changed means nobody is told again.
  const kept = await ctx.sql.query<{ text: string }>("select text from character_notes where guild_id = ? and user_id = ?", guild, user);
  if (kept.some(row => row.text.toLowerCase() === note.toLowerCase())) return { saved: true };
  await ctx.sql.exec(
    "insert into character_notes (guild_id, user_id, id, text, at) select ?, ?, coalesce(max(id), 0) + 1, ?, ? from character_notes where guild_id = ? and user_id = ?",
    guild, user, note, Date.now(), guild, user,
  );
  await ctx.sql.exec(
    "delete from character_notes where guild_id = ? and user_id = ? and id <= (select id from character_notes where guild_id = ? and user_id = ? order by id desc limit 1 offset ?)",
    guild, user, guild, user, NOTE_LIMITS.perPerson,
  );
  await bumpNotes(ctx, guild, user);
  return { saved: true };
}

/**
 * Forget their notes in one place (or, `guild` null, every place): the note numbered `id` there (give the place with
 * it), those containing `contains`, or (both left out) all. How many went. The words are matched here, not in SQLite,
 * whose lower() leaves capitals outside English alone ("CAFÉ"); the notes then go by their place and number.
 */
export async function forgetNotes(ctx: Ctx, guild: string | null, user: string, contains?: string, id?: number): Promise<number> {
  const needle = contains?.trim().toLowerCase() ?? "";
  let changes: number;
  if (!needle && id === undefined) {
    ({ changes } = await ctx.sql.exec("delete from character_notes where user_id = ? and guild_id = coalesce(?, guild_id)", user, guild));
  } else {
    const found = await ctx.sql.query<{ guild_id: string; id: number; text: string }>(
      "select guild_id, id, text from character_notes where user_id = ? and guild_id = coalesce(?, guild_id)", user, guild);
    const gone = found.filter(note => (id === undefined || note.id === id) && note.text.toLowerCase().includes(needle));
    if (!gone.length) return 0;
    ({ changes } = await ctx.sql.exec(
      "delete from character_notes where user_id = ? and exists (select 1 from json_each(?) where json_extract(value, '$[0]') = character_notes.guild_id and json_extract(value, '$[1]') = character_notes.id)",
      user, JSON.stringify(gone.map(note => [note.guild_id, note.id])),
    ));
  }
  if (changes) await bumpNotes(ctx, guild, user);
  return changes;
}

/** Stop (or start again) keeping and using notes about them here. */
export async function setMemoryOff(ctx: Ctx, guild: string, user: string, off: boolean): Promise<void> {
  await ctx.sql.exec(
    `insert into character_people (guild_id, user_id, first_at, last_at, last_day, memory_off) values (?, ?, ?, ?, ?, ?)
on conflict (guild_id, user_id) do update set memory_off = excluded.memory_off`,
    guild, user, Date.now(), Date.now(), utcDay(Date.now()), off ? 1 : 0,
  );
  // Here, and in their DMs, which use the notes of every place that has memory on.
  await bumpNotes(ctx, guild, user);
}

// The agent's tools. `person` must be someone speaking in the calling turn (character_turns), so nobody can plant notes
// about someone else; a call from no turn of this module's (a voice call) may only be about its own user.

/** The speaker `person` names, or the error the model reads. */
async function speaker(ctx: Ctx, call: ToolCall, person: unknown): Promise<{ id: string; name: string } | { error: string }> {
  const speakers = call.turn ? await turnSpeakers(ctx, call.guild ?? "", call.turn) : null;
  const candidates = speakers ?? (call.user ? [call.user] : []);
  if (!candidates.length) return { error: "You can't tell who's speaking here, so you can't save notes." };
  const asked = String(person ?? "").trim().replace(/^@/, "").toLowerCase();
  const found = candidates.find(who => who.name.toLowerCase() === asked) ?? candidates.find(who => asked && who.name.toLowerCase().startsWith(asked));
  return found ?? { error: "You can only keep notes about people talking with you right now." };
}

const PERSON = { person: { type: "string", description: "Their name as shown in the conversation" } };
type Tool = ModuleTool<typeof SETTINGS>;

export const TOOLS: Record<"remember_note" | "forget_note" | "recall_notes", Tool> = {
  remember_note: {
    description: "Save a short note about someone who spoke in this conversation, from what they said about themselves: what to call them, what they love, their pets, their projects. A few words.",
    input: { type: "object", properties: { ...PERSON, note: { type: "string" } }, required: ["person", "note"] },
    async run(args: { person?: unknown; note?: unknown }, ctx, call, core) {
      const who = await speaker(ctx, call, args.person);
      if ("error" in who) return who;
      const saved = await saveNote(ctx, core, call.guild ?? "", who.id, who.name, String(args.note ?? ""));
      return saved.saved ? saved : { error: saved.why };
    },
  },
  forget_note: {
    description: "Forget a note about someone who spoke in this conversation, when they ask. Give the note's words, or all: true to forget everything about them.",
    input: { type: "object", properties: { ...PERSON, note: { type: "string" }, all: { type: "boolean" } }, required: ["person"] },
    async run(args: { person?: unknown; note?: unknown; all?: unknown }, ctx, call) {
      const who = await speaker(ctx, call, args.person);
      if ("error" in who) return who;
      const words = args.all === true ? "" : String(args.note ?? "").trim();
      if (args.all !== true && words.length < 3) return { error: "Give the note's words, or all: true." };
      // In DMs, what they told it anywhere (the DM uses it all); in a server, only there.
      return { forgotten: await forgetNotes(ctx, call.guild, who.id, words) };
    },
  },
  recall_notes: {
    description: "What you saved about someone who spoke in this conversation, and what this server's staff want you to know.",
    input: { type: "object", properties: PERSON },
    async run(args: { person?: unknown }, ctx, call, core) {
      const guild = call.guild ?? "";
      const server = guild ? (await core.settings(guild)).serverNotes : "";
      const who = await speaker(ctx, call, args.person);
      if ("error" in who) return { server, ...who };
      const why = await whyNoMemory(ctx, core, guild, who.id, who.name);
      // In DMs, what they said anywhere; in a server, only there.
      const notes = why ? [] : guild ? await notesOf(ctx, guild, who.id) : await notesForDms(ctx, who.id, NOTE_LIMITS.perPerson);
      return { person: who.name, notes: notes.map(note => note.text), server, ...(why ? { why } : {}) };
    },
  },
};

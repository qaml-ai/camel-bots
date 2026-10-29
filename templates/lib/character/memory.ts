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
import { turnSpeakers } from "./store.ts";

export interface Note { guild_id: string; id: number; text: string; at: number }
export type Saved = { saved: true } | { saved: false; why: string };

/** A note as kept: one line, spaces tidied, NOTE_LIMITS.characters at most. */
export const tidyNote = (text: string) => fitText(text.replace(/[⟦⟧]/g, "").replace(/\s+/g, " ").trim(), NOTE_LIMITS.characters);

/** Their notes in one place, newest first. */
export async function notesIn(ctx: Ctx, guild: string, user: string): Promise<Note[]> {
  return ctx.sql.query<Note>("select guild_id, id, text, at from character_notes where guild_id = ? and user_id = ? order by id desc limit ?", guild, user, NOTE_LIMITS.perPerson);
}

/** Their notes from every place (for their DMs, and their own card there), newest first. */
export async function notesEverywhere(ctx: Ctx, user: string, limit: number): Promise<Note[]> {
  return ctx.sql.query<Note>("select guild_id, id, text, at from character_notes where user_id = ? order by at desc, id desc limit ?", user, limit);
}

export async function notesAbout(ctx: Ctx, guild: string, user: string): Promise<string[]> {
  return (await notesIn(ctx, guild, user)).map(note => note.text);
}

/** Whether notes may be kept about them here: the server's Memory, then their own choice. */
export async function memoryOn(ctx: Ctx, core: CharacterCore, guild: string, user: string): Promise<boolean> {
  return (await whyNoMemory(ctx, core, guild, user, "")) === null;
}

async function whyNoMemory(ctx: Ctx, core: CharacterCore, guild: string, user: string, name: string): Promise<string | null> {
  if (guild && !(await core.settings(guild)).memory) return "This server has memory turned off.";
  const [row] = await ctx.sql.query<{ memory_off: number }>("select memory_off from character_people where guild_id = ? and user_id = ?", guild, user);
  return row?.memory_off ? `${name || "They"} doesn't want notes kept.` : null;
}

/** Their notes changed: About lines carry them again (store.ts's notes_rev). */
async function bumpNotes(ctx: Ctx, guild: string, user: string): Promise<void> {
  const now = Date.now();
  await ctx.sql.exec(
    `insert into character_people (guild_id, user_id, first_at, last_at, days, last_day, notes_rev) values (?, ?, ?, ?, 1, ?, 1)
     on conflict (guild_id, user_id) do update set notes_rev = character_people.notes_rev + 1`,
    guild, user, now, now, new Date(now).toISOString().slice(0, 10),
  );
}

/** Save a note (not twice, the oldest going past the limit), unless memory is off for them here. */
export async function saveNote(ctx: Ctx, core: CharacterCore, guild: string, user: string, name: string, text: string): Promise<Saved> {
  const why = await whyNoMemory(ctx, core, guild, user, name);
  if (why) return { saved: false, why };
  const note = tidyNote(text);
  if (!note) return { saved: false, why: "That note is empty." };
  await ctx.sql.exec(
    `insert into character_notes (guild_id, user_id, id, text, at)
     select ?, ?, (select coalesce(max(id), 0) + 1 from character_notes where guild_id = ? and user_id = ?), ?, ?
     where not exists (select 1 from character_notes where guild_id = ? and user_id = ? and lower(text) = lower(?))`,
    guild, user, guild, user, note, Date.now(), guild, user, note,
  );
  await ctx.sql.exec(
    "delete from character_notes where guild_id = ? and user_id = ? and id <= (select id from character_notes where guild_id = ? and user_id = ? order by id desc limit 1 offset ?)",
    guild, user, guild, user, NOTE_LIMITS.perPerson,
  );
  await bumpNotes(ctx, guild, user);
  return { saved: true };
}

/** Forget their notes here: those containing `contains`, or all. How many went. */
export async function forgetNotes(ctx: Ctx, guild: string, user: string, contains?: string): Promise<number> {
  const words = contains?.trim().toLowerCase() ?? "";
  const { changes } = words
    ? await ctx.sql.exec("delete from character_notes where guild_id = ? and user_id = ? and instr(lower(text), ?) > 0", guild, user, words)
    : await ctx.sql.exec("delete from character_notes where guild_id = ? and user_id = ?", guild, user);
  if (changes) await bumpNotes(ctx, guild, user);
  return changes;
}

export async function forgetNote(ctx: Ctx, guild: string, user: string, id: number): Promise<void> {
  const { changes } = await ctx.sql.exec("delete from character_notes where guild_id = ? and user_id = ? and id = ?", guild, user, id);
  if (changes) await bumpNotes(ctx, guild, user);
}

/** Forget everything about them in every place (their DMs' Forget everything). */
export async function forgetEverywhere(ctx: Ctx, user: string): Promise<void> {
  const places = await ctx.sql.query<{ guild_id: string }>("select distinct guild_id from character_notes where user_id = ?", user);
  await ctx.sql.exec("delete from character_notes where user_id = ?", user);
  for (const place of places) await bumpNotes(ctx, place.guild_id, user);
}

/** Stop (or start again) keeping and using notes about them here. */
export async function setMemoryOff(ctx: Ctx, guild: string, user: string, off: boolean): Promise<void> {
  const now = Date.now();
  await ctx.sql.exec(
    `insert into character_people (guild_id, user_id, first_at, last_at, days, last_day, memory_off) values (?, ?, ?, ?, 1, ?, ?)
     on conflict (guild_id, user_id) do update set memory_off = excluded.memory_off, notes_rev = character_people.notes_rev + 1`,
    guild, user, now, now, new Date(now).toISOString().slice(0, 10), off ? 1 : 0,
  );
}

// The agent's tools. `person` must be someone speaking in the calling turn (character_turns), so nobody can plant notes
// about someone else; a call from no turn of this module's (a voice call) may only be about its own user.

type Who = { id: string; name: string } | { error: string };

const ONLY_SPEAKERS = "You can only keep notes about people talking with you right now.";
const NOBODY = "You can't tell who's speaking here, so you can't save notes.";

async function speaker(ctx: Ctx, call: ToolCall, person: unknown): Promise<Who> {
  const guild = call.guild ?? "";
  const speakers = call.turn ? await turnSpeakers(ctx, guild, call.turn) : null;
  const candidates = speakers ?? (call.user ? [call.user] : []);
  if (!candidates.length) return { error: NOBODY };
  const asked = typeof person === "string" ? person.trim().replace(/^@/, "").toLowerCase() : "";
  if (!asked) return candidates.length === 1 ? candidates[0]! : { error: ONLY_SPEAKERS };
  const found = candidates.find(who => who.name.toLowerCase() === asked) ?? candidates.find(who => who.name.toLowerCase().startsWith(asked));
  return found ?? { error: ONLY_SPEAKERS };
}

type Tool = ModuleTool<typeof SETTINGS>;
const PERSON = { type: "string", description: "Their name as shown in the conversation" };

export const TOOLS: Record<"remember_note" | "forget_note" | "recall_notes", Tool> = {
  remember_note: {
    description: "Save a short note about someone who spoke in this conversation, from what they said about themselves: what to call them, what they love, their pets, their projects. A few words.",
    input: { type: "object", properties: { person: PERSON, note: { type: "string", description: "A few words" } }, required: ["person", "note"] },
    async run(args: { person?: unknown; note?: unknown }, ctx, call, core) {
      const who = await speaker(ctx, call, args.person);
      if ("error" in who) return who;
      const saved = await saveNote(ctx, core, call.guild ?? "", who.id, who.name, String(args.note ?? ""));
      return saved.saved ? saved : { error: saved.why };
    },
  },
  forget_note: {
    description: "Forget a note about someone who spoke in this conversation, when they ask. Give the note's words, or all: true to forget everything about them.",
    input: { type: "object", properties: { person: PERSON, note: { type: "string" }, all: { type: "boolean" } }, required: ["person"] },
    async run(args: { person?: unknown; note?: unknown; all?: unknown }, ctx, call) {
      const who = await speaker(ctx, call, args.person);
      if ("error" in who) return who;
      const words = typeof args.note === "string" ? args.note.trim() : "";
      if (args.all !== true && words.length < 3) return { error: "Give the note's words, or all: true." };
      return { forgotten: await forgetNotes(ctx, call.guild ?? "", who.id, args.all === true ? undefined : words) };
    },
  },
  recall_notes: {
    description: "What you saved about someone who spoke in this conversation, and what this server's staff want you to know.",
    input: { type: "object", properties: { person: PERSON } },
    async run(args: { person?: unknown }, ctx, call, core) {
      const guild = call.guild ?? "";
      const server = guild ? (await core.settings(guild)).serverNotes : "";
      const who = await speaker(ctx, call, args.person);
      if ("error" in who) return { server, ...who };
      if (!(await memoryOn(ctx, core, guild, who.id))) return { server, notes: [], note: `${who.name} doesn't want notes kept here.` };
      // In DMs, what they said anywhere; in a server, only there.
      const notes = guild ? await notesIn(ctx, guild, who.id) : await notesEverywhere(ctx, who.id, NOTE_LIMITS.perPerson);
      return { person: who.name, notes: notes.map(note => note.text), server };
    },
  },
};

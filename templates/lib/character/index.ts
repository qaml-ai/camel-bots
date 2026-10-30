// The AI character: a persona (persona.ts) that answers when talked to, answers everyone in chat channels, starts
// conversations there, joins in rarely, remembers people (who can see and clear it), chats in DMs, makes pictures, and
// keeps to its safety rules and daily limits. README.md says what to change where.
import type { AgentConfig } from "camel-bots";
import { defineModule, fillTemplate, formatNumber, joinList, plural, timestamp } from "../core/index.ts";
import { CONTEXT_TOKENS, DM_CHAT, EXTRA_TOOLS, HEAR_BOTS, NOTE_LIMITS, PICTURES, TURN_LIMITS, WEB, WELCOMES } from "./config.ts";
import { BOT } from "./copy.ts";
import { CHARACTER } from "./persona.ts";
import { INSTRUCTIONS } from "./instructions.ts";
import { SETTINGS } from "./settings.ts";
import { DAY, MIGRATIONS, nextMidnight, sweepTables, utcDay } from "./store.ts";
import { TOOLS, forgetNotes, notesForDms, notesOf, saveNote, whyNoMemory } from "./memory.ts";
import { AGENT, crisisTimer, drain, restingUntil, turnEnded } from "./converse.ts";
import { armStarter, listen } from "./listen.ts";
import { starterTimer } from "./starter.ts";
import { say } from "./say.ts";
import { clean } from "./turn.ts";
import { ID, dmClick, memoriesClick } from "./cards.ts";
import { COMMANDS, command } from "./commands.ts";

const CHARACTER_AGENT: AgentConfig = {
  instructions: INSTRUCTIONS,
  thinking: "off", // fast and cheap; measure before raising
  builtins: [...(WEB ? ["web" as const] : []), ...(PICTURES ? ["images" as const] : [])],
  // Explicit, so no other module's tool reaches it by accident.
  tools: ["remember_note", "forget_note", "recall_notes", ...EXTRA_TOOLS],
  limits: { maxSeconds: TURN_LIMITS.maxSeconds, maxUsd: TURN_LIMITS.maxUsd, contextTokens: CONTEXT_TOKENS },
};

export default defineModule({
  id: "character",
  title: "Character",
  description: `${CHARACTER.name}, an AI character: chat, memory, DMs and pictures.`,
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // The starter's daytime follows the server's time zone.
  timezone: true,
  // messageEvents "all": it answers every message in chat channels, hears its name anywhere and follow-ups, joins in,
  // and notes when people are around (NOTES.md says so). Most messages cost one query of its own (listen.ts).
  manifest: {
    messageEvents: "all",
    ...(DM_CHAT ? { dmChat: true } : {}),
    ...(HEAR_BOTS ? { hearBots: "camel" as const } : {}),
    agents: { [AGENT]: CHARACTER_AGENT },
    commands: COMMANDS,
  },
  tools: TOOLS,

  async message(event, ctx, core) {
    await listen(event, ctx, core);
  },

  command,

  async interaction(event, ctx, core) {
    if (event.customId === ID.dm || event.dmOpened) await dmClick(event, ctx);
    else await memoriesClick(event, ctx, core);
  },

  async agent(event, ctx, core) {
    await turnEnded(event, ctx, core);
  },

  async timer(timer, ctx, core) {
    if (timer.kind === "drain") await drain(ctx, core, timer.guild, timer.key);
    else if (timer.kind === "crisis") await crisisTimer(timer, ctx, core);
    else if (timer.kind === "starter") await starterTimer(timer, ctx, core);
  },

  async sweep(sweep, ctx) {
    await sweepTables(ctx, sweep.at, sweep.daily);
  },

  async settingsChanged(guild, changed, ctx, core) {
    const settings = await core.settings(guild);
    if (changed.includes("memory")) {
      // Off: notes stop being saved and used now, and the sweep deletes them 30 days later (unless it's on again).
      await ctx.sql.exec(
        `insert into character_servers (guild_id, day, memory_off_at) values (?, ?, ?)
         on conflict (guild_id) do update set memory_off_at = case when excluded.memory_off_at is null then null else coalesce(character_servers.memory_off_at, excluded.memory_off_at) end`,
        guild, utcDay(Date.now()), settings.memory ? null : Date.now(),
      );
      // A DM conversation uses the notes of every place that has Memory on: told again, for those with notes here.
      await ctx.sql.exec("update character_people set notes_rev = notes_rev + 1 where guild_id = '' and user_id in (select user_id from character_notes where guild_id = ?)", guild);
    }
    if (changed.includes("chatChannels") || changed.includes("starter")) await armStarter(core, ctx, guild, settings, null, Date.now());
  },

  hidden: () => (PICTURES ? [] : ["pictures"]),

  async panelText(guild, ctx, core) {
    const settings = await core.settings(guild);
    const weekAgo = Date.now() - 7 * DAY;
    const [today] = await ctx.sql.query<{ replies: number }>("select replies from character_servers where guild_id = ? and day = ?", guild, utcDay(Date.now()));
    const [week] = await ctx.sql.query<{ n: number; back: number | null }>("select count(*) as n, sum(first_at < ?) as back from character_people where guild_id = ? and last_at > ?", weekAgo, guild, weekAgo);
    const [kept] = await ctx.sql.query<{ n: number }>("select count(distinct user_id) as n from character_notes where guild_id = ?", guild);
    const people = week?.n ?? 0;
    const restingTill = await restingUntil(ctx, Date.now());
    return [
      ...(restingTill ? [`It is resting. Today's AI budget is used up, and it will be back ${timestamp(nextMidnight(Date.now()))}.`] : []),
      `It has answered ${plural(today?.replies ?? 0, "time")} here today, out of ${formatNumber(settings.dailyReplies)}.`,
      people ? `${plural(people, "person", "people")} talked with it this week. ${formatNumber(week?.back ?? 0)} of them had talked with it before.` : "Nobody talked with it this week.",
      `It keeps notes about ${plural(kept?.n ?? 0, "person", "people")} here.`,
    ].join("\n");
  },

  // What other modules read (core.module("character")): voice-character's notes and server facts.
  api: (ctx, core) => ({
    persona: { name: CHARACTER.name, names: CHARACTER.names, oneLine: CHARACTER.oneLine, spoken: CHARACTER.spoken, language: CHARACTER.language },
    // What it may use: none where the server turned Memory off or the person pressed Stop remembering me.
    notesAbout: async (guild, user) => {
      if (await whyNoMemory(ctx, core, guild, user)) return [];
      return (guild ? await notesOf(ctx, guild, user) : await notesForDms(ctx, user, NOTE_LIMITS.perPerson)).map(note => note.text);
    },
    serverNotes: async guild => (await core.settings(guild)).serverNotes,
    memoryOn: async (guild, user) => (await whyNoMemory(ctx, core, guild, user)) === null,
  }),

  on: {
    // voice-character saves and forgets notes about the person who asked, with these rules (memory.ts).
    "character:remember": (data, ctx, core) => saveNote(ctx, core, data.guild, data.user, data.name, data.text),
    // No `contains`: all of theirs here. A blank one forgets nothing.
    "character:forget": (data, ctx) => (data.contains !== undefined && !data.contains.trim() ? 0 : forgetNotes(ctx, data.guild, data.user, data.contains)),
    // With WELCOMES: one line in its voice under welcome's card (never during a raid).
    "welcome:welcomed": async (data, ctx, core) => {
      if (!WELCOMES || (await core.raid.get(data.guild))) return;
      const names = joinList(data.people.map(person => clean(person.name, 80)));
      await say(ctx, core, { guild: data.guild, channel: data.channel, prompt: fillTemplate(BOT.welcome, { names }), kind: "welcome" });
    },
  },
});

// What people see besides its chat: the memories card (theirs alone: every button acts on the clicker's own notes, so
// no staff check), the intro card staff post, and the DM greeting. Change their look here and their words in copy.ts.
import type { Ctx, InteractionEvent, LayoutMessage, Message, Row } from "camel-bots";
import { COLORS, card, fillTemplate, fitText, plural } from "../core/index.ts";
import { DM_CHAT, FAN_MADE, NAME_ANYWHERE, PICTURES } from "./config.ts";
import { SAY } from "./copy.ts";
import { CHARACTER } from "./persona.ts";
import type { CharacterCore } from "./settings.ts";
import { forgetNotes, notesOf, setMemoryOff, type Note } from "./memory.ts";
import { DAY, loadConvo, saveConvo, type Person } from "./store.ts";
import { AGENT } from "./converse.ts";
import { sendLine } from "./reply.ts";

export const ID = {
  dm: "character:dm", mem: "character:mem", keep: "character:keep", forget: "character:forget", all: "character:all",
  allYes: "character:all:yes", off: "character:off", on: "character:on", restart: "character:restart",
} as const;

const button = (customId: string, label: string, style: "primary" | "secondary" | "danger" = "secondary") => ({ type: "button" as const, customId, label, style });
export const rememberButton = () => button(ID.mem, SAY.rememberButton);
const chatInDms = () => ({ type: "button" as const, dm: true as const, customId: ID.dm, label: SAY.chatInDms, style: "primary" as const });

/** Someone's memories card: in a server, their notes there; in DMs (`guild` ""), from every place. `notice` goes above. */
export async function memoriesCard(ctx: Ctx, core: CharacterCore, guild: string, user: string, notice?: string): Promise<LayoutMessage> {
  if (guild && !(await core.settings(guild)).memory) return card({ title: SAY.memTitle, text: SAY.memServerOff, ephemeral: true });
  // Oldest first, in the list and the select alike.
  const notes = (await notesOf(ctx, guild || null, user)).reverse();
  const [person] = await ctx.sql.query<Person>("select * from character_people where guild_id = ? and user_id = ?", guild, user);
  const body = notesList(notes, guild);
  // A long date in each reader's own language ("October 3, 2026").
  const date = person ? `<t:${Math.floor(person.first_at / 1000)}:D>` : "";
  const talked = !person ? "" : person.days > 1 ? fillTemplate(SAY.memTalked, { days: plural(person.days, "day"), date }) : fillTemplate(SAY.memFirstDay, { date });
  const pick: Row | null = notes.length ? {
    type: "row", components: [{
      type: "select", customId: ID.forget, placeholder: SAY.forgetOne,
      options: notes.slice(0, 25).map(note => ({ label: fitText(note.text, 100), value: `${note.guild_id}:${note.id}` })),
    }],
  } : null;
  const buttons: Row = {
    type: "row", components: [
      ...(notes.length ? [button(ID.all, SAY.forgetAll, "danger")] : []),
      person?.memory_off ? button(ID.on, SAY.rememberAgain) : button(ID.off, SAY.stopRemembering),
      ...(guild ? [] : [button(ID.restart, SAY.startOver)]),
    ],
  };
  return card({
    title: SAY.memTitle, text: [...(notice ? [notice] : []), body, talked], rows: [pick, buttons],
    footer: guild ? SAY.memFooter : core.storage === "server" ? SAY.memDmScopedFooter : SAY.memDmFooter, ephemeral: true,
  });
}

/** The notes, numbered: in DMs in two groups, from the DMs and from servers. */
function notesList(notes: readonly Note[], guild: string): string {
  if (!notes.length) return SAY.memNone;
  const numbered = (items: readonly Note[]) => items.map((note, index) => `${index + 1}. ${note.text}`).join("\n");
  if (guild) return numbered(notes);
  const groups: Array<[string, Note[]]> = [[SAY.memFromDms, notes.filter(note => !note.guild_id)], [SAY.memFromServers, notes.filter(note => note.guild_id)]];
  return groups.filter(([, items]) => items.length).map(([title, items]) => `**${title}**\n${numbered(items)}`).join("\n\n");
}

/** The card's buttons and select, and the intro card's and DM greeting's "What do you remember about me?". */
export async function memoriesClick(event: InteractionEvent, ctx: Ctx, core: CharacterCore): Promise<void> {
  const guild = event.guild ?? "";
  const user = event.user.id;
  const id = event.customId;
  let notice: string | undefined;
  if (id === ID.all) {
    await show(event, ctx, card({
      text: SAY.confirmAll, color: COLORS.bad, ephemeral: true,
      rows: [{ type: "row", components: [button(ID.allYes, SAY.forgetAll, "danger"), button(ID.keep, SAY.keepIt)] }],
    }));
    return;
  }
  if (id === ID.allYes) {
    // In DMs, every place's notes, and the DM conversation starts over.
    await forgetNotes(ctx, guild || null, user);
    if (!guild) await startOver(ctx, "", `d:${user}`, event.channel);
    await show(event, ctx, card({ text: guild ? SAY.allDone : core.storage === "server" ? SAY.allDoneDmScoped : SAY.allDoneDm, color: COLORS.good, ephemeral: true }));
    return;
  }
  if (id === ID.forget) {
    const value = event.values?.[0] ?? "";
    const at = value.lastIndexOf(":");
    // In a server, only that server's notes; in DMs, any of theirs. Always the clicker's own.
    await forgetNotes(ctx, guild || value.slice(0, at), user, "", Number(value.slice(at + 1)));
    notice = SAY.forgotten;
  } else if (id === ID.off || id === ID.on) {
    await setMemoryOff(ctx, guild, user, id === ID.off);
    notice = id === ID.off ? SAY.memoryOff : SAY.memoryOn;
  } else if (id === ID.restart) {
    await startOver(ctx, "", `d:${user}`, event.channel);
    notice = SAY.dmStartedOver;
  }
  await show(event, ctx, await memoriesCard(ctx, core, guild, user, notice));
}

/** A new private card for "What do you remember about me?"; the card itself changes for its own buttons. */
async function show(event: InteractionEvent, ctx: Ctx, message: LayoutMessage): Promise<void> {
  const { ephemeral: _, ...edited } = message;
  if (event.message && event.customId !== ID.mem) await ctx.discord.edit(event.message.id, edited);
  else await sendLine(event.guild ?? "", () => ctx.reply(message));
}

/** Forget a conversation (its agent's history); people's notes stay. Its next message starts a new agent. */
export async function startOver(ctx: Ctx, guild: string, key: string, channel: string): Promise<void> {
  const convo = await loadConvo(ctx, guild, key, channel);
  Object.assign(convo, { started_at: Date.now(), turns: 0, told: "{}", busy_turn: null, busy_at: null, last_reply: null, last_reply_at: null, last_reply_to: null, has_agent: 0 });
  await saveConvo(ctx, convo);
  await ctx.sql.exec("delete from character_pending where guild_id = ? and key = ?", guild, key);
  await ctx.agent(key, AGENT).reset();
  console.log(`[character] started ${key} over (asked)`);
}

/** The Chat in DMs click: the greeting in their DM (camel app), or where to find it (an own app's plain button). */
export async function dmClick(event: InteractionEvent, ctx: Ctx): Promise<void> {
  if (!DM_CHAT) {
    await sendLine(event.guild ?? "", () => ctx.reply({ content: SAY.dmOff, ephemeral: true }));
    return;
  }
  if (!event.dmOpened) {
    await sendLine(event.guild ?? "", () => ctx.reply({ content: SAY.dmOwnApp, ephemeral: true }));
    return;
  }
  const sent = await sendLine("", () => ctx.discord.dm(event.user.id, {
    content: `${fillTemplate(CHARACTER.dmGreeting, { name: event.user.name })}\n${SAY.dmAi}`,
    components: [{ type: "row", components: [rememberButton()] }],
  }));
  if (!sent.ok) await sendLine(event.guild ?? "", () => ctx.reply({ content: /invite links/i.test(sent.words) ? SAY.dmCantSend : SAY.dmCantOpen, ephemeral: true }));
}

/** The intro card staff post in a channel: how to talk to it, and its buttons. */
export function introCard(chatChannel: boolean, pictures: boolean): Message {
  const word = CHARACTER.names[0] ?? CHARACTER.name.toLowerCase();
  const how = [
    fillTemplate(NAME_ANYWHERE ? SAY.introHow : SAY.introHowFirst, { word }),
    ...(chatChannel ? [SAY.introChat] : []),
    ...(PICTURES && pictures ? [SAY.introPictures] : []),
  ].join(" ");
  const line = CHARACTER.oneLine;
  return card({
    title: fillTemplate(SAY.introTitle, { name: CHARACTER.name }),
    text: [line.charAt(0).toUpperCase() + line.slice(1), how, FAN_MADE ? SAY.introFanMade : SAY.introAi],
    rows: [{ type: "row", components: [...(DM_CHAT ? [chatInDms()] : []), rememberButton()] }],
  });
}

/** How long `chat quiet` keeps it out of a channel's conversations, by choice. */
export const QUIET_FOR: Readonly<Record<string, { ms: number; words: string }>> = {
  "1h": { ms: DAY / 24, words: "1 hour" },
  "8h": { ms: DAY / 3, words: "8 hours" },
  "1d": { ms: DAY, words: "1 day" },
};

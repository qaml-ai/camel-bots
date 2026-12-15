// The voice agent's tools: what the call's voice asks its agent to do beyond talk. camel shows the voice model each
// tool's name and the first 160 characters of its description, so every description fits in 160. From a call camel
// gives a tool the server (`call.guild`) but not who asked or which channel; the memory tools take the asker's name
// from camel's request ("asked by Ana") and match it (people.ts).
import type { Ctx, ToolCall } from "camel-bots";
import type { ModuleTool } from "../core/index.ts";
import { callIn, leaveCall, postInCall, whyNotInCall } from "./calls.ts";
import { IN_CALL_MS, POST_CHARS, POST_COOLDOWN_MS } from "./config.ts";
import { TOOL } from "./copy.ts";
import { forgetNotes, memoryOn, notesAbout, saveNote } from "./memory.ts";
import { fromCall, whoAsked } from "./people.ts";
import { KEEP_SCORE_INPUT, keepScore } from "./scores.ts";
import type { VoiceCore, VoiceSettings } from "./settings.ts";
import { recentSpeakers } from "./store.ts";

type Args = Record<string, unknown>;

/** A tool for a server's call or chat: `run` gets the server, and a call without one is answered for it. */
const tool = (description: string, input: ModuleTool["input"], run: (args: Args, guild: string, ctx: Ctx, call: ToolCall, core: VoiceCore) => Promise<unknown>): ModuleTool<VoiceSettings> => ({
  description, input, run: (args: Args, ctx, call, core) => (call.guild ? run(args, call.guild, ctx, call, core) : { error: TOOL.noCall }),
});

const ASKER = { type: "string", description: "The name that follows \"asked by\" in the request" } as const;
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export const TOOLS = {
  server_info: tool("This server: its name, how many are online, who spoke in this call lately, the time there, and what staff say you should know (rules, events, jokes).",
    { type: "object", properties: {} },
    async (_args, guild, ctx, call, core) => {
      const server = await ctx.discord.getServer(guild);
      // Who is in the call is for the people in it: a text chat can be read by anyone.
      const spoke = (await whyNotInCall(ctx, guild, call)) === null ? (await recentSpeakers(ctx, guild, Date.now() - IN_CALL_MS)).map(person => person.name) : [];
      const character = core.module("character");
      const know = character ? await character.serverNotes(guild) : (await core.settings(guild)).serverNotes;
      const zone = await core.timezone(guild);
      const time = new Date().toLocaleString("en-US", { timeZone: zone, weekday: "long", hour: "numeric", minute: "2-digit" });
      return { name: server.name, members: server.members, online: server.online, spokeLately: spoke, timeThere: `${time} (${zone})`, whatToKnow: know || "Nothing written yet." };
    }),

  remember: tool("Save a short note about the person who asked, from what they said about themselves. Pass their name exactly as it follows \"asked by\".",
    { type: "object", properties: { asker: ASKER, note: { type: "string", maxLength: 200, description: "What to remember, in a few words" } }, required: ["asker", "note"] },
    async (args, guild, ctx, call, core) => {
      const who = await whoAsked(ctx, guild, call, args.asker);
      if (!who) return { saved: false, why: TOOL.whoAsked };
      return text(args.note) ? saveNote(ctx, core, guild, who, text(args.note)) : { saved: false, why: TOOL.sayWhat };
    }),

  recall: tool("Read what you saved about the person who asked. Pass their name exactly as it follows \"asked by\".",
    { type: "object", properties: { asker: ASKER }, required: ["asker"] },
    async (args, guild, ctx, call, core) => {
      const who = await whoAsked(ctx, guild, call, args.asker);
      if (!who) return { notes: [], why: TOOL.whoAsked };
      if (!(await memoryOn(core, guild, who.id))) return { notes: [], why: TOOL.memoryOff };
      return { name: who.name, notes: await notesAbout(ctx, core, guild, who.id) };
    }),

  forget: tool("Forget what you saved about the person who asked: one note (a few of its words), or all of it. Pass their name as it follows \"asked by\".",
    { type: "object", properties: { asker: ASKER, note: { type: "string", description: "A few words of the note to forget" }, all: { type: "boolean", description: "Forget everything saved about them" } }, required: ["asker"] },
    async (args, guild, ctx, call, core) => {
      if (!text(args.note) && args.all !== true) return { forgot: 0, why: TOOL.sayWhich };
      const who = await whoAsked(ctx, guild, call, args.asker);
      if (!who) return { forgot: 0, why: TOOL.whoAsked };
      return { forgot: await forgetNotes(ctx, core, guild, who.id, args.all === true ? undefined : text(args.note)) };
    }),

  post_in_chat: tool("Post links, lists, recipes or steps in the call's text chat. Long posts are split into messages. Then say you put it in the chat.",
    { type: "object", properties: { text: { type: "string", maxLength: POST_CHARS, description: `Markdown to post (up to ${POST_CHARS} characters). Long posts are split automatically.` } }, required: ["text"] },
    async (args, guild, ctx, call, core) => {
      if (!fromCall(call)) return { posted: false, why: TOOL.textChat };
      const here = await callIn(ctx, guild);
      if (!here) return { posted: false, why: TOOL.noCall };
      if (await core.cooldown(guild, "server", "post", POST_COOLDOWN_MS)) return { posted: false, why: TOOL.wait };
      // Mentions shown as written, never pinging anyone.
      return { posted: await postInCall(ctx, guild, here.channel, text(args.text).replace(/@/g, "@\u200b") || "…") };
    }),

  keep_score: tool("Keep score in a voice game: start it with its players, give or take points, read the scores, or end it and post the final scores.",
    KEEP_SCORE_INPUT, (args, guild, ctx, call) => keepScore(args, guild, ctx, call)),

  // From a text chat only someone in the call can send it away (as `voice leave` asks).
  leave_call: tool("Leave the voice call when people there ask you to go.",
    { type: "object", properties: {} }, async (_args, guild, ctx, call) => {
      const why = await whyNotInCall(ctx, guild, call);
      return why ? { left: false, why } : { left: await leaveCall(ctx, guild) };
    }),
};

/** The voice agent's tools (the manifest's): only these, so other modules' agents don't get them. */
export const TOOL_NAMES = Object.keys(TOOLS);

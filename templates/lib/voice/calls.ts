// Being in a call: `voice join` and `voice leave`, the quiet-call timer, and the helpers the rest share (its call in a
// server, tuning people out of it, posting in its chat). camel does the call itself: joining, its notice, leaving by
// itself and saying why.
import type { CommandEvent, Ctx, Message, ToolCall, VoiceCall } from "camel-bots";
import { isDayBudget, errorText, isBusy, LIMITS, privately, type Timer } from "../core/index.ts";
import { commandWords } from "./commands.ts";
import { BUSY_CALL_MS, CLOCK_SKEW_MS, GREET_EVERY_MS, GREET_ON_JOIN, JOIN_COOLDOWN_MS, QUIET_RETRY_MS, TALKS } from "./config.ts";
import { CALL, JOIN, resting, TOOL } from "./copy.ts";
import { fromCall } from "./people.ts";
import type { VoiceCore } from "./settings.ts";
import { endCall, getCall, ignoreList, ignoredOf, joinedCall, MODERATOR, queuePost } from "./store.ts";

export const QUIET_TIMER = "quiet";

/** camel's refusals that mean the bot is out of AI. */
export const isBudget = (error: unknown) => isDayBudget(error, /budget/i);

/** The bot's call in this server, as camel says (one per server), or null. */
export async function callIn(ctx: Ctx, guild: string): Promise<VoiceCall | null> {
  return (await ctx.voice.list()).find(call => call.guild === guild) ?? null;
}

/**
 * Why a tool call may not act on the server's call (send it away, change its game), or null when it may: it comes from the
 * call, or from a text chat by someone who is in the call's channel now and is not tuned out by a moderator. Anyone else
 * can only ask the people in it.
 */
export async function whyNotInCall(ctx: Ctx, guild: string, call: ToolCall): Promise<string | null> {
  if (fromCall(call)) return null;
  const here = await callIn(ctx, guild);
  if (!here) return TOOL.noCall;
  if (call.user && await ignoredOf(ctx, guild, call.user.id) === MODERATOR) return TOOL.tunedOut;
  return call.user && (await ctx.voice.channelOf(call.user.id, guild)) === here.channel ? null : TOOL.onlyInCall;
}

/**
 * Tune out everyone on the server's list in the call it's in now (`live`; none: nothing, so it never joins a call it
 * left): a join to its own channel, which adds them to the call's ignore list (camel never takes anyone off). With
 * `whenListed`, only if that person is on the list (not waiting for room). A refusal is logged and answered false: the
 * next call starts with the list anyway.
 */
export async function applyIgnore(ctx: Ctx, core: VoiceCore, live: VoiceCall | null, whenListed?: string): Promise<boolean> {
  if (!live) return true;
  const ignore = await ignoreList(ctx, live.guild);
  if (!ignore.length || (whenListed && !ignore.includes(whenListed))) return true;
  return ctx.voice.join(live.channel, { ignore }).then(() => true, error => {
    core.log("the call didn't take the ignore list:", errorText(error));
    return false;
  });
}

/** Count the invisible characters after @ too. Prefer a paragraph, line or word break, then a whole code point. */
function postPart(text: Message): [Message, string] {
  if (typeof text !== "string") return [text, ""];
  if (text.length <= LIMITS.content) return [{ content: text }, ""];
  const room = LIMITS.content - 100;
  for (const mark of ["\n\n", "\n", " "]) {
    const at = text.lastIndexOf(mark, room);
    if (at > 0) return [{ content: text.slice(0, at).trimEnd() }, text.slice(at).trimStart()];
  }
  // Keep a surrogate pair or a neutralized @ together.
  const end = /[@\ud800-\udbff]/.test(text[room - 1]!) ? room - 1 : room;
  return [{ content: text.slice(0, end) }, text.slice(end).trimStart()];
}

/**
 * A tool can send directly only in the bot's channels. Otherwise the next speech event can reply in the call.
 * Send one part at a time so a refusal leaves just the unsent suffix in one outbox slot. Text chats have no speech.
 */
export async function postInCall(ctx: Ctx, guild: string, channel: string, message: Message, via: "tool" | "speech" | "text" = "tool"): Promise<boolean | "soon"> {
  while (true) {
    const [part, rest] = postPart(message);
    try {
      if (via === "speech") await ctx.reply(part);
      else await ctx.discord.send(channel, part);
    } catch (error) {
      if (via === "text") return false;
      if (via === "speech" && !isBusy(error)) throw error;
      await queuePost(ctx, guild, channel, message, Date.now());
      return "soon";
    }
    if (!rest) return true;
    message = rest;
  }
}

export async function joinCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  const picked = typeof event.options.channel === "string" ? event.options.channel : null;
  const target = picked ?? await ctx.voice.channelOf(event.user.id, guild);
  if (!target) return ctx.reply(privately(JOIN.notInVoice));
  const here = await callIn(ctx, guild);
  if (here?.channel === target) return ctx.reply(privately(JOIN.already(target)));
  // Moving away from a call people are using would cut them off.
  const stored = here ? await getCall(ctx, guild) : null;
  if (here && stored?.channel_id === here.channel && Date.now() - stored.last_speech_at < BUSY_CALL_MS) return ctx.reply(privately(JOIN.elsewhere(here.channel)));
  // Joining and leaving over and over would say hello each time, on the shared AI budget.
  if (await core.cooldown(guild, event.user.id, "join", JOIN_COOLDOWN_MS)) return ctx.reply(privately(JOIN.tooSoon));
  const ignore = await ignoreList(ctx, guild);
  try {
    // No style or voice: calls it joins by itself take none, so every call sounds the same.
    await ctx.voice.join(picked ?? undefined, ignore.length ? { ignore } : undefined);
  } catch (error) {
    // camel refused: the call it was in (if any) goes on as it was.
    return ctx.reply(privately(isBudget(error) ? resting(error) : JOIN.refused(errorText(error))));
  }
  // In: the next speech starts a new call record (cleanup, the notes line), and the quiet clock starts now.
  const now = Date.now();
  const settings = await core.settings(guild);
  await joinedCall(ctx, guild, target, now);
  await armQuiet(core, guild, now, settings.idleLeave);
  if (here) return ctx.reply(JOIN.moved(target));
  // It can speak first now (ctx.voice.prompt): a hello in its own words, so people hear it arrive.
  // At most one hello every few minutes a server, whoever brings it in.
  if (TALKS && GREET_ON_JOIN && !(await core.cooldown(guild, "server", "greet", GREET_EVERY_MS))) {
    await ctx.voice.prompt(CALL.greeting, { guild }).catch(error => core.log("no greeting:", errorText(error)));
  }
  return ctx.reply(JOIN.joined(target, settings.notes, commandWords(core)));
}

export async function leaveCommand(event: CommandEvent, ctx: Ctx, core: VoiceCore, guild: string): Promise<unknown> {
  const here = await callIn(ctx, guild);
  if (!here) return ctx.reply(privately(JOIN.notInCall));
  // A moderator tuned them out of the calls: they don't send it away either.
  if (await ignoredOf(ctx, guild, event.user.id) === MODERATOR) return ctx.reply(privately(JOIN.tunedOut));
  if (await ctx.voice.channelOf(event.user.id, guild) !== here.channel) return ctx.reply(privately(JOIN.notYourCall));
  await leaveCall(ctx, guild);
  return ctx.reply(JOIN.bye(commandWords(core)));
}

/**
 * Leave the server's call (`voice leave`, a tool, `voice forget`, a quiet call): false when it wasn't in one. camel's
 * answer comes first: when it refuses (busy), this throws with the call's record as it was, and nobody is told it left.
 */
export async function leaveCall(ctx: Ctx, guild: string): Promise<boolean> {
  const { left } = await ctx.voice.leave(guild);
  await endCall(ctx, guild);
  return left;
}

/**
 * The quiet clock of the server's call, from `from` (when it joined, or a call's first speech): due when nobody will
 * have talked to it for "Leaves a quiet call after". A silent call makes no speech events, so this is what frees
 * the server's voice slot then, rather than camel's 30 minutes of silence. A listen-only bot has none.
 */
export async function armQuiet(core: VoiceCore, guild: string, from: number, idleLeave: number): Promise<void> {
  if (!TALKS || idleLeave <= 0) return;
  await core.timers.set({ guild, kind: QUIET_TIMER, key: "call", when: new Date(from + idleLeave), data: { from } });
}

/** The quiet clock ran out: someone talked to it since (set it again from then), or it leaves the call it's still in. */
export async function quietTimer(timer: Timer, ctx: Ctx, core: VoiceCore): Promise<void> {
  const { guild } = timer;
  const idleLeave = (await core.settings(guild)).idleLeave;
  const live = await callIn(ctx, guild);
  if (!TALKS || idleLeave <= 0 || !live) return;
  const stored = await getCall(ctx, guild);
  const from = Number((timer.data as { from?: number } | null)?.from ?? 0);
  // A clock of an earlier call (it left, and camel joined again by itself): this call's own runs from when it began. A
  // few seconds' leeway, since the call's start is camel's clock and `from` is this code's.
  if (live.since > from + CLOCK_SKEW_MS) return armQuiet(core, guild, live.since, idleLeave);
  const lastTalk = Math.max(from, stored?.channel_id === live.channel ? stored.last_addressed_at : 0);
  // Judged by when it was due (a preview fires timers early), not the clock.
  if (timer.due - lastTalk < idleLeave) return armQuiet(core, guild, lastTalk, idleLeave);
  // Out first, then say so, and only if it was in: camel saying wait throws (core runs the timer again, and nothing is
  // said), and run again after it left, it finds no call and says nothing twice. Any other refusal would fail the timer
  // five times and drop it, with the bot still in the call: it is logged and the timer is set again.
  const left = await leaveCall(ctx, guild).catch(error => {
    if (isBusy(error)) throw error;
    core.log("couldn't leave the quiet call:", errorText(error));
    return null;
  });
  if (left === null) return core.timers.set({ guild, kind: QUIET_TIMER, key: "call", when: QUIET_RETRY_MS, data: timer.data });
  if (left) await ctx.discord.send(live.channel, CALL.quiet(commandWords(core))).catch(() => undefined);
}

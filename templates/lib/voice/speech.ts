// What people say in a call, as camel's transcripts (the `speech` event, a few a minute). camel's voice has already
// answered aloud: this keeps and acts in text. It notes who spoke (for who asked), starts a call's record (the ignore
// list, the how-to and notes lines, cleanup), posts what tools left waiting, leaves a quiet call, keeps call notes, and
// posts the crisis line.
//
// The cheap path: a speech in a call going on costs two queries here (the person, the call), after core's two (its
// migration check, the settings), and no Discord or voice call. Only when the call's row is of another channel or a
// minute quiet does it ask camel (ctx.voice.list) whether this is a new call.
import type { Ctx, Message, SpeechEvent } from "camel-bots";
import { errorText, isBusy } from "../core/index.ts";
import { CRISIS_EVERY_MS, HINT_EVERY_MS, TALKS } from "./config.ts";
import { commandWords } from "./commands.ts";
import { CALL } from "./copy.ts";
import { applyIgnore, armQuiet, callIn, leaveCall } from "./calls.ts";
import { keepLine } from "./notes.ts";
import { isCrisis, mayBeCrisis } from "./safety.ts";
import type { VoiceCore } from "./settings.ts";
import { cleanUp, getCall, heard, queuePost, saveCall, takePosts, touchCall, type CallRow } from "./store.ts";

export async function onSpeech(event: SpeechEvent, ctx: Ctx, core: VoiceCore): Promise<void> {
  const { guild, channel, user } = event;
  const now = Date.now();
  const settings = await core.settings(guild);
  const person = await heard(ctx, guild, user, now);
  const touched = await touchCall(ctx, guild, channel, now, event.addressed);
  const call = touched?.since ? { row: touched, isNew: false } : await startOrResume(event, ctx, core, settings.idleLeave, now);
  // camel isn't in this channel (a speech that arrived after it left): nothing to keep, nothing to say.
  if (!call) return;
  const { row, isNew } = call;
  // Someone tuned out was heard: the call hasn't had the list yet (their first words after it joined by itself).
  if (person.ignored && !isNew) {
    const live = await callIn(ctx, guild);
    await applyIgnore(ctx, core, live?.channel === channel ? live : null, user.id);
  }

  // A line in the call's chat. When Discord says wait it is kept for the call's next speech (the crisis line for longer).
  const say = async (message: Message) => {
    try {
      await ctx.reply(message);
    } catch (error) {
      if (!isBusy(error)) throw error;
      await queuePost(ctx, guild, channel, message, now, message === CALL.crisis);
    }
  };

  // Posts a tool left for the chat, taken out now and said last: the lines below may queue posts of their own.
  const waiting = row.outbox ? await takePosts(ctx, guild, row, now) : [];

  // The helpline before every other line, so none of them being refused can lose it. Once an hour a person, and set as
  // given when it is only waiting for the next speech.
  if (!person.ignored && event.addressed && mayBeCrisis(event.text) && now - person.crisis_at >= CRISIS_EVERY_MS && await isCrisis(ctx, event.text)) {
    await say(CALL.crisis);
    await ctx.sql.exec("update voice_people set crisis_at = ? where guild_id = ? and user_id = ?", now, guild, user.id);
  }

  // The how-to line at a call's start, and the notes line at the start of every call while notes are on: one message.
  const hint = isNew && settings.hint && now - row.hint_at >= HINT_EVERY_MS;
  const notesLine = settings.notes && row.notes_line_started !== row.started;
  if (hint || notesLine) {
    await ctx.sql.exec("update voice_calls set hint_at = ?, notes_line_started = ? where guild_id = ?", hint ? now : row.hint_at, notesLine ? row.started : row.notes_line_started, guild);
    const words = commandWords(core);
    await say([hint ? CALL.hint(words) : "", notesLine ? CALL.notes(words) : ""].filter(Boolean).join("\n"));
  }
  for (const message of waiting) await say(message);

  // People talk, but nobody has talked to it for a while: it goes (a listen-only bot is never talked to). Out first,
  // then it says so, and only if it was in: this speech delivered again finds no call, and says nothing twice. When
  // camel refuses (busy) it is still in the call, so nothing is said, the speech counts as any other, and the next one
  // tries again.
  if (TALKS && !event.addressed && settings.idleLeave > 0 && now - row.last_addressed_at > settings.idleLeave) {
    const left = await leaveCall(ctx, guild).catch(error => { core.log("couldn't leave the quiet call:", errorText(error)); return null; });
    if (left !== null) {
      if (left) await ctx.reply(CALL.quiet(commandWords(core)));
      return;
    }
  }
  if (person.ignored) return;
  // Words that may mean they are in danger are never kept for the notes: the summary is posted for everyone to read.
  if (settings.notes && !mayBeCrisis(event.text)) await keepLine(ctx, core, event, row.started);
  // A typed trivia round running in this call's chat scores what is said too.
  if (core.module("trivia")) await core.emit("trivia:guess", { guild, channel, user: user.id, name: user.name, text: event.text, at: now, via: "voice" });
}

/**
 * The call's row after a quiet spell or in another channel, as camel says: null when it isn't in this channel (it
 * left, or moved); the same call going on (camel's `since` unchanged, in the same channel); or a new record, `started`
 * now (camel's `since` outlives a move, `started` does not), which starts its quiet clock, cleans up, and passes the
 * server's ignore list to the call.
 */
async function startOrResume(event: SpeechEvent, ctx: Ctx, core: VoiceCore, idleLeave: number, now: number): Promise<{ row: CallRow; isNew: boolean } | null> {
  const { guild, channel } = event;
  const live = await callIn(ctx, guild);
  if (!live || live.channel !== channel) return null;
  const stored = await getCall(ctx, guild);
  const going = stored?.since === live.since && stored.channel_id === channel ? stored : null;
  const row = await saveCall(ctx, guild, {
    channel_id: channel, since: live.since, started: going?.started ?? now, last_speech_at: now,
    last_addressed_at: event.addressed || !going ? now : going.last_addressed_at, notes_line_started: going?.notes_line_started ?? 0,
  });
  if (!going) {
    await cleanUp(ctx, guild, now);
    await applyIgnore(ctx, core, live);
    await armQuiet(core, guild, now, idleLeave);
  }
  return { row, isNew: !going };
}

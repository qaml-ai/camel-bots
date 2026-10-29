// What people say in a call, as camel's transcripts (the `speech` event, a few a minute). camel's voice has already
// answered aloud: this keeps and acts in text. It notes who spoke (for who asked), starts a call's record (the ignore
// list, the how-to and notes lines, cleanup), posts what tools left waiting, leaves a quiet call, keeps call notes, and
// posts the crisis line.
//
// The cheap path: a speech in a call going on costs two queries here (the person, the call), after core's two (its
// migration check, the settings), and no Discord or voice call. Only when the call's row is of another channel or a
// minute quiet does it ask camel (ctx.voice.list) whether this is a new call.
import type { Ctx, SpeechEvent } from "camel-bots";
import { CRISIS_EVERY_MS, HINT_EVERY_MS, TALKS } from "./config.ts";
import { commandWords } from "./commands.ts";
import { CALL } from "./copy.ts";
import { applyIgnore, callIn } from "./calls.ts";
import { keepLine } from "./notes.ts";
import { isCrisis, mayBeCrisis } from "./safety.ts";
import type { VoiceCore } from "./settings.ts";
import { cleanUp, endCall, getCall, heard, saveCall, takePosts, touchCall, type CallRow } from "./store.ts";

export async function onSpeech(event: SpeechEvent, ctx: Ctx, core: VoiceCore): Promise<void> {
  const { guild, channel, user } = event;
  const now = Date.now();
  const settings = await core.settings(guild);
  const person = await heard(ctx, guild, user, now);
  const touched = await touchCall(ctx, guild, channel, now, event.addressed);
  const { row, isNew } = touched?.since ? { row: touched, isNew: false } : await startOrResume(event, ctx, core, now);
  // Someone tuned out was heard: the call hasn't had the list yet (their first words after it joined by itself).
  if (person.ignored && !isNew) await applyIgnore(ctx, core, guild, channel, user.id);

  // The how-to line at a call's start, and the notes line at the start of every call while notes are on: one message.
  const hint = isNew && settings.hint && now - row.hint_at >= HINT_EVERY_MS;
  const notesLine = settings.notes && row.notes_line_since !== row.since;
  if (hint || notesLine) {
    await ctx.sql.exec("update voice_calls set hint_at = ?, notes_line_since = ? where guild_id = ?", hint ? now : row.hint_at, notesLine ? row.since : row.notes_line_since, guild);
    const words = commandWords(core);
    await ctx.reply([hint ? CALL.hint(words) : "", notesLine ? CALL.notes(words) : ""].filter(Boolean).join("\n"));
  }
  if (row.outbox) for (const message of await takePosts(ctx, guild, row, now)) await ctx.reply(message);

  // People talk, but nobody has talked to it for a while: it goes (a listen-only bot is never talked to).
  if (TALKS && !event.addressed && settings.idleLeave > 0 && now - row.last_addressed_at > settings.idleLeave) {
    await endCall(ctx, guild);
    await ctx.reply(CALL.quiet(commandWords(core)));
    await ctx.voice.leave(guild);
    return;
  }
  if (person.ignored) return;
  if (settings.notes) await keepLine(ctx, core, event, row.since, now);
  if (event.addressed && mayBeCrisis(event.text) && now - person.crisis_at >= CRISIS_EVERY_MS && await isCrisis(ctx, event.text)) {
    await ctx.sql.exec("update voice_people set crisis_at = ? where guild_id = ? and user_id = ?", now, guild, user.id);
    await ctx.reply(CALL.crisis);
  }
  // A typed trivia round running in this call's chat scores what is said too.
  if (core.module("trivia")) await core.emit("trivia:guess", { guild, channel, user: user.id, name: user.name, text: event.text, at: now, via: "voice" });
}

/**
 * The call's row after a quiet spell or in another channel: the same call going on (camel's `since` unchanged), or a
 * new one, which starts its record: cleanup, and the server's ignore list passed to the call.
 */
async function startOrResume(event: SpeechEvent, ctx: Ctx, core: VoiceCore, now: number): Promise<{ row: CallRow; isNew: boolean }> {
  const { guild, channel } = event;
  const live = await callIn(ctx, guild);
  const since = live?.channel === channel ? live.since : now;
  const stored = await getCall(ctx, guild);
  const going = stored?.since === since && stored.channel_id === channel ? stored : null;
  const row = await saveCall(ctx, guild, {
    channel_id: channel, since, last_speech_at: now, last_addressed_at: event.addressed ? now : going?.last_addressed_at ?? since, notes_line_since: going?.notes_line_since ?? 0,
  });
  if (!going) {
    await cleanUp(ctx, guild, now);
    await applyIgnore(ctx, core, guild, channel);
  }
  return { row, isNew: !going };
}

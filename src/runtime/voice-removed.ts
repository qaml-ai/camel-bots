/**
 * Voice calls are realtime (2026-10-19): camelRun's realtime brain, a speech-to-speech model, hears the call and answers
 * aloud as the bot's persona, asking its agent for anything beyond talk. ctx.voice.converse, which handed a turn to the
 * agent to answer, went with the text-to-speech path: bundling refuses code that calls it, and released code that still
 * does is told what to do instead (src/runtime/run.ts, voice_removed). ctx.voice.say came back on 2026-10-29: it says
 * given words in the call's voice (camelRun's POST …/say).
 */

/** Why the voice APIs that shaped a bot's own spoken answers are gone (bundle's refusals, the runtime's errors). */
export const REALTIME_ONLY = "voice calls are realtime now: a voice model hears the call and answers aloud itself, as the bot's persona (who it is, its first agent's instructions, ctx.voice.join's style), asking that agent for anything beyond talk";

/** Calls to voice APIs removed with realtime voice in a bot's code, each with what to do instead: ctx.voice.converse (the model asks the agent itself). */
export function removedVoiceCalls(script: string): string[] {
  return /\bvoice\s*\.\s*converse\s*\(/.test(script) ? [`ctx.voice.converse was removed: ${REALTIME_ONLY}. Delete the call; give the agent's instructions the persona`] : [];
}

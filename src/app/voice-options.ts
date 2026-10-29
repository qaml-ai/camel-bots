/**
 * How a bot is in a voice call (ctx.voice.join's options) and whether something said there was meant for it.
 *
 * - Options camelRun holds are given to its voice session as it starts (voice, bargeIn, silenceMs, language, prompt,
 *   ignoreUserIds): changing them takes leaving and joining again. Those camel holds (only, style) change with a join
 *   while in the call.
 * - Addressed (in a preview; live, camelRun's realtime brain decides): what someone said names the bot (its name, or
 *   the first word of a longer name, or one of its manifest's `wakeWords`, as a whole word, case and accents aside).
 */

import { HostError, isSnowflake } from "../discord/index.ts";
import type { BotEvent, Snowflake } from "../types.ts";

import { VoiceCharacterSchema } from "../runtime/voice-character.ts";
import { isVoiceName, VOICE_LIST, type VoiceCharacter } from "../shared/voices.ts";

export const VOICE_OPTION_LIMITS = Object.freeze({
  styleChars: 1_000, vocabulary: 50, vocabularyChars: 1_000, people: 50,
  pauseMs: { min: 200, max: 5_000 }, wakeWords: 10, wakeWordChars: 40,
});

/** ctx.voice.join's options, checked. */
export interface VoiceJoinOptions {
  voice?: string | VoiceCharacter;
  style?: string;
  bargeIn?: boolean;
  pauseMs?: number;
  language?: string;
  vocabulary?: string[];
  only?: Snowflake[];
  ignore?: Snowflake[];
}

/** ctx.voice.join's options as given by bot code: refused, saying why, when one is wrong. */
export function joinOptions(given: unknown): VoiceJoinOptions {
  if (given === undefined || given === null) return {};
  if (typeof given !== "object" || Array.isArray(given)) throw new HostError("ctx.voice.join's options are an object: { voice, style, bargeIn, pauseMs, language, vocabulary, only, ignore }");
  const input = given as Record<string, unknown>;
  const known = ["voice", "style", "bargeIn", "pauseMs", "language", "vocabulary", "only", "ignore"];
  const extra = Object.keys(input).find(key => !known.includes(key));
  if (extra) throw new HostError(`ctx.voice.join has no option ${extra}: ${known.join(", ")}${extra === "wakeWords" ? " (wake words are the manifest's `wakeWords`)" : ""}`);
  const out: VoiceJoinOptions = {};
  if (input.voice !== undefined) {
    if (typeof input.voice === "object" && input.voice !== null) {
      const parsed = VoiceCharacterSchema.safeParse(input.voice);
      if (!parsed.success) throw new HostError(parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "));
      out.voice = parsed.data;
    } else {
      if (!isVoiceName(input.voice)) throw new HostError(`voice is one of ${VOICE_LIST} (or one of OpenAI's: alloy, coral, marin…); the bot's Voice setting by default`);
      out.voice = input.voice;
    }
  }
  if (input.style !== undefined) {
    if (typeof input.style !== "string" || !input.style.trim() || input.style.length > VOICE_OPTION_LIMITS.styleChars) throw new HostError(`style says how the bot speaks (tone, pace, accent), ${VOICE_OPTION_LIMITS.styleChars} characters at most`);
    out.style = input.style.trim();
  }
  if (input.bargeIn !== undefined) {
    if (typeof input.bargeIn !== "boolean") throw new HostError("bargeIn is true or false");
    out.bargeIn = input.bargeIn;
  }
  if (input.pauseMs !== undefined) {
    const { min, max } = VOICE_OPTION_LIMITS.pauseMs;
    if (typeof input.pauseMs !== "number" || !Number.isInteger(input.pauseMs) || input.pauseMs < min || input.pauseMs > max) throw new HostError(`pauseMs is a whole number of ms from ${min} to ${max}`);
    out.pauseMs = input.pauseMs;
  }
  if (input.language !== undefined) {
    if (typeof input.language !== "string" || !/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i.test(input.language)) throw new HostError("language is an ISO 639-1 code such as en, or a locale such as pt-BR");
    out.language = input.language;
  }
  if (input.vocabulary !== undefined) {
    const words = input.vocabulary;
    if (!Array.isArray(words) || words.length > VOICE_OPTION_LIMITS.vocabulary || words.some(word => typeof word !== "string" || !word.trim() || word.length > 100)
      || words.join(", ").length > VOICE_OPTION_LIMITS.vocabularyChars) {
      throw new HostError(`vocabulary is up to ${VOICE_OPTION_LIMITS.vocabulary} words or names to expect, ${VOICE_OPTION_LIMITS.vocabularyChars} characters in all`);
    }
    out.vocabulary = words.map(word => (word as string).trim());
  }
  for (const key of ["only", "ignore"] as const) {
    if (input[key] === undefined) continue;
    const ids = input[key];
    if (!Array.isArray(ids) || ids.length > VOICE_OPTION_LIMITS.people || ids.some(id => !isSnowflake(id))) throw new HostError(`${key} is up to ${VOICE_OPTION_LIMITS.people} member${key === "only" ? " or role" : ""} ids`);
    out[key] = [...new Set(ids as Snowflake[])];
  }
  return out;
}

/** A word as it is compared: lower case, without accents or marks. */
const folded = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** The names that address a bot: its name, the first word of a longer one (3 letters at least), and its wake words. */
export function addressNames(name: string, wakeWords: string[] = []): string[] {
  const names = [name.trim(), ...wakeWords.map(word => word.trim())];
  const first = name.trim().split(/\s+/)[0] ?? "";
  if (first !== name.trim() && first.length >= 3) names.push(first);
  return [...new Set(names.filter(Boolean).map(folded))];
}

/** Whether `text` says one of `names` as whole words (case and accents aside). */
export function names(text: string, addressed: string[]): boolean {
  const said = ` ${folded(text).replace(/[^\p{L}\p{N}]+/gu, " ")} `;
  return addressed.some(name => {
    const words = name.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    return words !== "" && said.includes(` ${words} `);
  });
}

/** Which of the bot's names `text` says (its name, a longer name's first word, a wake word), if any. */
export function namedBy(text: string, name: string, wakeWords: string[] = []): string | undefined {
  return addressNames(name, wakeWords).find(candidate => names(text, [candidate]));
}

/** The transcription's hint for a call: the bot's names and the words it expects (camelRun's `prompt`, 1,000 characters at most). */
export function transcriptionPrompt(name: string, wakeWords: string[] = [], vocabulary: string[] = []): string {
  return [...new Set([name, ...wakeWords, ...vocabulary].map(word => word.trim()).filter(Boolean))].join(", ").slice(0, 1_000);
}

/**
 * Whether a person brought `event` about (a command, a button, a message, a reaction, their move in voice, their
 * speech): their bot's join isn't held by a call nobody used (`voice_idle_holds`; src/app/voice.ts). A schedule, an
 * alarm or an agent's turn isn't.
 */
export function personAsked(event: BotEvent): boolean {
  switch (event.kind) {
    case "command": case "interaction": case "reaction": case "speech": return true;
    case "message": return !event.message.fromBot;
    case "voice": return !event.member.bot;
    default: return false;
  }
}

/**
 * Recordings: how long one runs by default and at most (minutes), the audio it may hold (under the event's 48 MiB of
 * files, and transcription's 25 MB), how long camelRun keeps its files, and how often people coming into a recorded
 * channel are told.
 */
export const RECORDING = Object.freeze({ maxMinutes: { default: 60, max: 240 }, maxBytes: 24 * 1024 * 1024, retentionDays: 30, reminderMs: 60_000 });

/** ctx.voice.record.start's options: `tracks` (mixed, or a file each) and `maxMinutes`; `guild` is the host's. */
export function recordOptions(given: unknown): { tracks: "mixed" | "speakers"; maxMinutes: number } {
  if (given === undefined || given === null) return { tracks: "mixed", maxMinutes: RECORDING.maxMinutes.default };
  if (typeof given !== "object" || Array.isArray(given)) throw new HostError("ctx.voice.record.start takes { guild?, tracks?, maxMinutes? }");
  const { guild: _guild, tracks = "mixed", maxMinutes = RECORDING.maxMinutes.default, ...rest } = given as Record<string, unknown>;
  const extra = Object.keys(rest)[0];
  if (extra) throw new HostError(`ctx.voice.record.start has no option ${extra}: guild, tracks or maxMinutes`);
  if (tracks !== "mixed" && tracks !== "speakers") throw new HostError("tracks must be \"mixed\" (one file) or \"speakers\" (a file each)");
  if (typeof maxMinutes !== "number" || !Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > RECORDING.maxMinutes.max) {
    throw new HostError(`maxMinutes must be a whole number of minutes from 1 to ${RECORDING.maxMinutes.max}`);
  }
  return { tracks, maxMinutes };
}

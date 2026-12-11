/**
 * The automatic check: the listener joins, then the speaker joins and plays fixtures/three-phrases.ogg `CHECK_ROUNDS`
 * times (default 2); every utterance the listener hears from the speaker is matched against the phrase it should be.
 * Prints each utterance, CPU and memory every 10 s, and a summary with PASS or FAIL (and why).
 *
 *   VOICE_BOT_TOKEN=… SPEAKER_TOKEN=… GUILD=… CHANNEL=… [CAMELRUN_API_KEY=…] node --experimental-strip-types check.ts
 *
 * CHECK_HUMAN=1 skips the speaker: read the three phrases aloud yourself (they are printed) within CHECK_SECONDS (90).
 */

import { generateDependencyReport } from "@discordjs/voice";
import { camelRunFromEnv, listen, required, sampleUsage, type Utterance } from "./listen.ts";
import { FIXTURE_PHRASES, speaker } from "./speak.ts";

const words = (text: string) => text.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
/**
 * The share of the phrase's words the transcript has (order aside): 1 is all of them. Case and spacing don't count
 * ("Camel bots" is heard as "CamelBots"): a word counts when the transcript, without spaces, contains it.
 */
const recall = (phrase: string, text: string) => {
  const heard = words(text).join("");
  const expected = words(phrase);
  return expected.filter((word) => heard.includes(word)).length / expected.length;
};

console.error(generateDependencyReport());
const human = process.env.CHECK_HUMAN === "1";
const rounds = Number(process.env.CHECK_ROUNDS ?? 2);
const camelRun = camelRunFromEnv();
const log = (line: string) => console.error(`[check ${new Date().toISOString()}] ${line}`);
const utterances: Utterance[] = [];
const startedAt = Date.now();
const failures: string[] = [];

const listening = await listen({
  token: required("VOICE_BOT_TOKEN"), guild: required("GUILD"), channel: required("CHANNEL"), camelRun,
  format: process.env.VOICE_FORMAT === "wav" ? "wav" : "ogg", saveDir: process.env.VOICE_SAVE_DIR, debug: process.env.VOICE_DEBUG === "1", log,
  onUtterance: (utterance) => { utterances.push(utterance); console.log(JSON.stringify({ type: "utterance", ...utterance })); },
});
const stopUsage = sampleUsage(10_000, (line) => console.log(line), () => listening.stats);

let speakerId: string | null = null;
if (human) {
  log(`Read these aloud, one at a time, pausing between them (within ${process.env.CHECK_SECONDS ?? 90} s):\n  ${FIXTURE_PHRASES.join("\n  ")}`);
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.CHECK_SECONDS ?? 90) * 1000));
} else {
  const speaking = await speaker({ token: required("SPEAKER_TOKEN"), guild: required("GUILD"), channel: required("CHANNEL"), log });
  speakerId = speaking.gateway.userId;
  // Let the DAVE group settle with both in it before the first word.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  for (let round = 0; round < rounds; round++) {
    // A pause between rounds, as between the fixture's phrases: back to back, round 1's last phrase and round 2's
    // first would be one utterance (100 ms of silence frames between them).
    if (round > 0) await new Promise((resolve) => setTimeout(resolve, 2_500));
    console.log(JSON.stringify({ type: "played", round, ...(await speaking.play()) }));
  }
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  speaking.leave();
}
await Promise.allSettled([...listening.pending]);
stopUsage();

const fromSpeaker = speakerId ? utterances.filter((u) => u.user === speakerId) : utterances;
const expected = human ? FIXTURE_PHRASES.length : FIXTURE_PHRASES.length * rounds;
const scored = fromSpeaker.filter((u) => u.text !== undefined).map((u) => ({
  text: u.text!, best: Math.max(...FIXTURE_PHRASES.map((phrase) => recall(phrase, u.text!))), totalMs: u.totalMs!, transcribeMs: u.transcribeMs!,
}));
const median = (values: number[]) => values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] : null;

if (listening.stats.speakingStarts === 0) {
  failures.push(human
    ? "no audio packets at all: check the listener isn't server-deafened, and that UDP reaches it (it connected, so the handshake did)"
    : "no audio packets from the speaker: Discord may not forward a bot's audio to another bot (run CHECK_HUMAN=1 to tell), or UDP is blocked inbound");
} else if (fromSpeaker.length < expected) {
  failures.push(`heard ${fromSpeaker.length} utterances, expected ${expected} (each phrase one; see silenceWaitMs and streamErrors)`);
}
if (listening.stats.streamErrors > 0) failures.push(`${listening.stats.streamErrors} receive streams broke (DAVE decryption failures: ${listening.stats.decryptFailures})`);
if (camelRun && scored.some((s) => s.best < 0.8)) failures.push("a transcript has under 80% of its phrase's words");
if (camelRun && scored.length === 0 && fromSpeaker.length > 0) failures.push(`no transcripts: ${fromSpeaker.find((u) => u.error)?.error ?? "?"}`);

console.log(JSON.stringify({
  type: "summary", result: failures.length ? "FAIL" : "PASS", failures,
  heard: fromSpeaker.length, expected, transcribed: scored.length, recall: scored.map((s) => Math.round(s.best * 100) / 100),
  medianTranscribeMs: median(scored.map((s) => s.transcribeMs)), medianSpeechEndToTextMs: median(scored.map((s) => s.totalMs)),
  costUsd: fromSpeaker.reduce((sum, u) => sum + (u.costUsd ?? 0), 0), stats: listening.stats, seconds: Math.round((Date.now() - startedAt) / 1000),
}));
await listening.leave();
process.exit(failures.length ? 1 : 0);

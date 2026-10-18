/**
 * Testing a voice bot in its test channel (src/pages/bot/preview/voice-panel.tsx): what it said aloud, read off the
 * channel's notes; the browser's own speech recognition, to talk to it; and the browser's voice, to hear its answers.
 * Neither is camelRun's: the transcript and the voice are the browser's, close enough to try what the bot does.
 */

import type { PreviewCall, PreviewCallLine } from "@/api";

/** A note in the test channel saying what the bot said aloud: “🔊 Said aloud in voice channel Lounge…: “words””. */
export function spokenText(note: string): string | null {
  if (!note.startsWith("🔊")) return null;
  const quoted = /“([\s\S]*)”/.exec(note);
  return quoted ? quoted[1]! : null;
}

/** The entries of the channel that are the bot speaking: their ids and words, in order. */
export function spokenEntries(entries: ReadonlyArray<{ id: string; author: string; message: { content?: string | null } }>): Array<{ id: string; text: string }> {
  return entries.flatMap((entry) => {
    const text = entry.author === "system" ? spokenText(entry.message.content ?? "") : null;
    return text ? [{ id: entry.id, text }] : [];
  });
}

/** The call composer's rows as the API takes them: empty ones dropped, `after` only when given. */
export function callLines(rows: ReadonlyArray<{ who: "you" | "alex" | "sam"; says: string; after: string }>): PreviewCallLine[] {
  return rows.flatMap((row) => {
    const says = row.says.trim();
    if (!says) return [];
    const after = Number(row.after);
    return [{ says, ...(row.who === "you" ? {} : { as: row.who }), ...(row.after.trim() && Number.isFinite(after) && after >= 0 ? { after } : {}) }];
  });
}

/** A timeline step's latency, in words: "~2.1 s to first audio", or what is known. */
export function latencyText(step: PreviewCall["timeline"][number]): string | null {
  const estimate = step.estimate;
  if (!estimate) return null;
  if (estimate.firstAudioMs !== undefined) return `~${(estimate.firstAudioMs / 1000).toFixed(1)} s to first audio`;
  return `~${(estimate.pipelineMs / 1000).toFixed(1)} s until it starts answering, then its agent's first sentence`;
}

/** The browser's speech recognition, where it has one (Chrome, Edge, Safari). */
type Recognition = {
  lang: string; interimResults: boolean; continuous: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void; stop(): void; abort(): void;
};
type RecognitionConstructor = new () => Recognition;

function recognitionClass(): RecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const found = (window as unknown as { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor });
  return found.SpeechRecognition ?? found.webkitSpeechRecognition ?? null;
}

export const canListen = () => recognitionClass() !== null;
export const canSpeak = () => typeof window !== "undefined" && "speechSynthesis" in window;

/**
 * Listen once, while the button is held: `partial` with the words so far, `done` with what was said ("" when nothing).
 * Answers a stop, which ends listening (what was heard so far is still `done`).
 */
export function listenOnce(handlers: { partial(text: string): void; done(text: string): void; failed(message: string): void }, lang = navigator.language || "en-US"): () => void {
  const Recognition = recognitionClass();
  if (!Recognition) {
    handlers.failed("This browser can't listen: use Chrome, Edge or Safari, or type what you'd say.");
    return () => {};
  }
  const recognition = new Recognition();
  recognition.lang = lang;
  recognition.interimResults = true;
  recognition.continuous = true;
  let final = "", interim = "", ended = false;
  recognition.onresult = (event) => {
    interim = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i]!;
      if (result.isFinal) final += result[0]!.transcript;
      else interim += result[0]!.transcript;
    }
    handlers.partial(`${final}${interim}`.trim());
  };
  recognition.onerror = (event) => {
    if (event.error === "no-speech" || event.error === "aborted") return;
    handlers.failed(event.error === "not-allowed" ? "The microphone is blocked for this page: allow it in the address bar." : `Listening failed (${event.error}).`);
  };
  recognition.onend = () => {
    if (ended) return;
    ended = true;
    handlers.done(`${final}${interim}`.trim());
  };
  recognition.start();
  return () => recognition.stop();
}

/** Say `text` in the browser's voice (stopping what it was saying): an approximation of the bot's. */
export function speakAloud(text: string) {
  if (!canSpeak()) return;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
}

export function stopSpeaking() {
  if (canSpeak()) window.speechSynthesis.cancel();
}

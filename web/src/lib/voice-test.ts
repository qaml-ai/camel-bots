import { translate as translateText } from "@/i18n";
/**
 * Testing a voice bot's speech handler in its test channel (src/pages/bot/preview/voice-panel.tsx): the browser's own
 * speech recognition, to say what someone says. Not camelRun's: the transcript is the browser's, close enough to try
 * what the handler does. (A live call is camelRun's own: src/lib/voice-call.ts.)
 */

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
    handlers.failed(event.error === "not-allowed" ? "The microphone is blocked for this page: allow it in the address bar." : translateText("Listening failed ({value1}).", { value1: String(event.error) }));
  };
  recognition.onend = () => {
    if (ended) return;
    ended = true;
    handlers.done(`${final}${interim}`.trim());
  };
  recognition.start();
  return () => recognition.stop();
}

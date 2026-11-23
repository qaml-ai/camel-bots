import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { Loader2, Mic, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/api";
import { Tip } from "@/components/ui/tooltip";
import { canDictate, MAX_DICTATION_SECONDS, startRecording, type Recording } from "@/lib/dictation";
import { cn } from "@/lib/utils";

/**
 * Speak instead of typing: once to start, again to stop, and `onText` gets the words. Hidden where the browser can't
 * record; with no microphone, or none allowed, it says so and the field works as ever. It stops by itself at the most
 * a recording can be, and leaving the page drops a recording and stops the microphone.
 */
export function DictationButton({ onText, className }: { onText: (text: string) => void; className?: string }) {
  const { t: translateMessage } = useMessageTranslation();
  const [state, setState] = useState<"idle" | "starting" | "recording" | "hearing">("idle");
  const [elapsed, setElapsed] = useState(0);
  const recording = useRef<Recording | null>(null);
  const hearing = useRef<AbortController | null>(null);
  const gone = useRef(false);
  // The recording outlives renders: its words go to whoever is listening by the time they come back.
  const listener = useRef(onText);
  listener.current = onText;

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      recording.current?.cancel();
      hearing.current?.abort();
    };
  }, []);

  const stop = async () => {
    const taken = recording.current;
    if (!taken) return;
    recording.current = null;
    setState("hearing");
    const controller = new AbortController();
    hearing.current = controller;
    try {
      const audio = await taken.stop();
      const text = audio ? (await api.dictate(audio, { signal: controller.signal })).text.trim() : "";
      if (gone.current) return;
      if (text) listener.current(text);
      else toast.error(translateText("Didn't catch that. Try again."));
    } catch {
      if (!gone.current) toast.error(translateText("That didn't work. Try again, or type it."));
    }
    if (!gone.current) setState("idle");
  };

  useEffect(() => {
    if (state !== "recording") return;
    const started = Date.now();
    setElapsed(0);
    const timer = setInterval(() => {
      const seconds = (Date.now() - started) / 1000;
      setElapsed(seconds);
      if (seconds >= MAX_DICTATION_SECONDS) void stop();
    }, 250);
    return () => clearInterval(timer);
    // `stop` reads only refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  if (!canDictate()) return null;
  const start = async () => {
    setState("starting");
    try {
      const started = await startRecording();
      if (gone.current) return started.cancel();
      recording.current = started;
      setState("recording");
    } catch (error) {
      if (gone.current) return;
      setState("idle");
      const blocked = error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError");
      toast.error(blocked ? "Microphone blocked. Allow it in your browser, or type instead." : "Couldn't use a microphone. You can type instead.");
    }
  };

  const busy = state === "starting" || state === "hearing";
  return (
    <span className={cn("flex items-center gap-1.5", className)}>
      {/* Read out as it changes; the button's own label says what a press does. */}
      <span role="status" className="sr-only">
        {state === "recording" ? translateMessage("Recording") : state === "hearing" ? translateMessage("Writing down what you said") : ""}
      </span>
      {state === "recording" ? (
        <span aria-hidden className="flex items-center gap-1 rounded bg-muted px-1 text-xs text-destructive tabular-nums">
          <span className="size-2 animate-pulse rounded-full bg-destructive" />
          {Math.floor(elapsed / 60)}:{String(Math.floor(elapsed % 60)).padStart(2, "0")}
        </span>
      ) : null}
      {/* 32 px (36 on phones, with an invisible strip that makes the tap area 44), as the chips under the box. Never
          disabled, so the keyboard's focus stays on it while it works. */}
      <Tip text={state === "recording" ? translateMessage("Stop recording") : translateMessage("Speak instead of typing")}>
        <button
          type="button"
          aria-label={state === "recording" ? translateMessage("Stop recording") : translateMessage("Speak instead of typing")}
          aria-disabled={busy}
          onClick={() => {
            if (state === "idle") void start();
            else if (state === "recording") void stop();
          }}
          className={cn(
            "relative grid size-8 shrink-0 cursor-pointer place-items-center rounded-md transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:size-9 max-md:before:absolute max-md:before:-inset-1 max-md:before:content-['']",
            state === "recording" ? "bg-destructive/20 text-destructive hover:bg-destructive/30" : "text-muted-foreground hover:bg-white/[7%] hover:text-dc-strong",
            busy && "cursor-default hover:bg-transparent hover:text-muted-foreground",
          )}
        >
          {state === "recording" ? <Square aria-hidden className="size-3.5 fill-current" /> : busy ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <Mic aria-hidden className="size-4" />}
        </button>
      </Tip>
    </span>
  );
}

import { Mic, Play, Plus, Trash2, Volume2, VolumeX, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { PreviewCall, PreviewCallLine, PreviewPlace } from "@/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { callLines, canListen, canSpeak, latencyText, listenOnce, speakAloud, spokenEntries, stopSpeaking } from "@/lib/voice-test";
import { cn } from "@/lib/utils";
import type { PreviewEntry } from "./use-preview";

type Who = "you" | "alex" | "sam";
type Row = { who: Who; says: string; after: string };
const WHO: Record<Who, string> = { you: "You", alex: "Alex", sam: "Sam" };

/**
 * Voice channel Lounge, in a bot's test channel (a bot with `listen`): talk to it (hold the mic: your browser hears
 * you, and what it heard is said in voice), type what someone says, or play a whole call (people taking turns, as
 * camel-builder's preview_call does) and read its timeline: who spoke, whether the bot took it as meant for it and
 * why, what it said aloud, and roughly how soon it would start talking live. What the bot says aloud can be heard in
 * your browser's voice (not the bot's).
 */
export function VoicePanel({ me, entries, place, onSay, onCall, onClose }: {
  me: string;
  entries: readonly PreviewEntry[];
  place: PreviewPlace;
  onSay: (text: string, place: PreviewPlace) => void;
  onCall: (lines: PreviewCallLine[]) => Promise<PreviewCall | null>;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [heard, setHeard] = useState<string | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const [aloud, setAloud] = useState(canSpeak());
  const [rows, setRows] = useState<Row[]>([
    { who: "you", says: "", after: "" },
    { who: "alex", says: "", after: "" },
  ]);
  const [running, setRunning] = useState(false);
  const [call, setCall] = useState<PreviewCall | null>(null);
  const as = place.as === "alex" || place.as === "sam" ? place.as : undefined;
  const speaker = as ? WHO[as] : me;

  // What the bot says aloud from now on is read out in the browser's voice (not what it said before the panel opened).
  const spoken = spokenEntries(entries);
  const seen = useRef(new Set(spoken.map((entry) => entry.id)));
  useEffect(() => {
    for (const entry of spoken) {
      if (seen.current.has(entry.id)) continue;
      seen.current.add(entry.id);
      if (aloud) speakAloud(entry.text);
    }
  }, [spoken, aloud]);
  useEffect(() => () => { stop.current?.(); stopSpeaking(); }, []);

  const listen = () => {
    stopSpeaking();
    setHeard("");
    stop.current = listenOnce({
      partial: setHeard,
      done: (text) => {
        stop.current = null;
        setHeard(null);
        if (text) onSay(text, as ? { as } : {});
      },
      failed: (message) => {
        stop.current = null;
        setHeard(null);
        toast.error(message);
      },
    });
  };
  const release = () => stop.current?.();

  const run = async () => {
    const lines = callLines(rows);
    if (!lines.length) return void toast.error("Write what someone says first.");
    setRunning(true);
    setCall(null);
    try {
      setCall(await onCall(lines));
    } finally {
      setRunning(false);
    }
  };

  return (
    <section aria-label="Voice channel Lounge" className="flex max-h-[55vh] flex-col gap-3 overflow-y-auto border-t bg-[#111214] px-3 py-3 text-sm">
      <header className="flex items-center gap-2">
        <Volume2 aria-hidden className="size-4 text-muted-foreground" />
        <strong className="font-semibold text-dc-strong">Voice channel Lounge</strong>
        <span className="text-xs text-muted-foreground">a test call: nothing joins Discord</span>
        <span className="flex-1" />
        {canSpeak() ? (
          <Button variant="ghost" size="sm" aria-pressed={aloud} onClick={() => { setAloud(!aloud); if (aloud) stopSpeaking(); }} className="gap-1.5 px-2 text-xs text-muted-foreground">
            {aloud ? <Volume2 aria-hidden /> : <VolumeX aria-hidden />}
            {aloud ? "Reading answers aloud" : "Answers muted"}
          </Button>
        ) : null}
        <Button variant="ghost" size="icon-sm" aria-label="Close the voice channel" onClick={onClose}>
          <X />
        </Button>
      </header>

      <div className="flex items-center gap-2">
        {canListen() ? (
          <Button
            variant={heard !== null ? "blurple" : "grey"}
            size="sm"
            aria-label={`Hold to talk as ${speaker}`}
            onPointerDown={listen}
            onPointerUp={release}
            onPointerLeave={() => { if (stop.current) release(); }}
            onKeyDown={(event) => { if ((event.key === " " || event.key === "Enter") && !event.repeat && !stop.current) listen(); }}
            onKeyUp={(event) => { if (event.key === " " || event.key === "Enter") release(); }}
            className="gap-1.5"
          >
            <Mic aria-hidden />
            {heard !== null ? "Listening…" : "Hold to talk"}
          </Button>
        ) : null}
        <form
          className="flex min-w-0 flex-1 gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!typed.trim()) return;
            onSay(typed.trim(), as ? { as } : {});
            setTyped("");
          }}
        >
          <Input value={typed} onChange={(event) => setTyped(event.target.value)} placeholder={`Say in voice as ${speaker}…`} aria-label={`What ${speaker} says in voice`} className="h-8" />
          <Button type="submit" variant="grey" size="sm">Say</Button>
        </form>
      </div>
      {heard !== null ? <p aria-live="polite" className="text-xs text-muted-foreground">Heard so far: {heard || "…"}</p> : null}
      <p className="text-xs text-muted-foreground">
        {canListen() ? "Your browser transcribes what you say (not camelRun), and" : "Type what someone says:"} it reaches the bot as a speech event, as live. Pick who is talking with the circle in the message box.
      </p>

      <details className="rounded-md border border-input p-2" open={!!call}>
        <summary className="cursor-pointer font-semibold text-dc-strong">Play a call</summary>
        <p className="mt-1 text-xs text-muted-foreground">People take turns, as on Discord: someone the bot just answered is heard as talking to it without its name for a while (its followUpSeconds).</p>
        <ol className="mt-2 flex flex-col gap-1.5">
          {rows.map((row, index) => (
            <li key={index} className="flex items-center gap-1.5">
              <select
                aria-label={`Line ${index + 1}: who`}
                value={row.who}
                onChange={(event) => setRows(rows.map((other, i) => (i === index ? { ...other, who: event.target.value as Who } : other)))}
                className="h-8 rounded-md border border-input bg-transparent px-1.5 text-xs"
              >
                <option value="you">{me}</option>
                <option value="alex">Alex</option>
                <option value="sam">Sam</option>
              </select>
              <Input
                aria-label={`Line ${index + 1}: what they say`}
                value={row.says}
                placeholder={index === 0 ? "Mochi, what's the weather?" : "and tomorrow?"}
                onChange={(event) => setRows(rows.map((other, i) => (i === index ? { ...other, says: event.target.value } : other)))}
                className="h-8 min-w-0 flex-1"
              />
              <Input
                aria-label={`Line ${index + 1}: seconds of quiet before it`}
                value={row.after}
                placeholder="1 s"
                inputMode="decimal"
                onChange={(event) => setRows(rows.map((other, i) => (i === index ? { ...other, after: event.target.value } : other)))}
                className="h-8 w-14"
              />
              <Button variant="ghost" size="icon-sm" aria-label={`Remove line ${index + 1}`} onClick={() => setRows(rows.filter((_, i) => i !== index))} disabled={rows.length === 1}>
                <Trash2 />
              </Button>
            </li>
          ))}
        </ol>
        <div className="mt-2 flex gap-2">
          <Button variant="ghost" size="sm" onClick={() => setRows([...rows, { who: "you", says: "", after: "" }])} disabled={rows.length >= 10} className="gap-1.5">
            <Plus aria-hidden />
            Line
          </Button>
          <Button variant="blurple" size="sm" onClick={() => void run()} disabled={running} className="gap-1.5">
            <Play aria-hidden />
            {running ? "Playing…" : "Play the call"}
          </Button>
        </div>
        {call ? <Timeline call={call} /> : null}
      </details>
    </section>
  );
}

/** What happened in a call, line by line: camel's decision, what the bot said aloud and wrote, and how soon. */
export function Timeline({ call }: { call: PreviewCall }) {
  return (
    <div className="mt-3">
      <p className="text-xs font-semibold text-dc-strong">{call.summary}</p>
      <ol aria-label="The call's timeline" className="mt-1.5 flex flex-col gap-2">
        {call.timeline.map((step, index) => (
          <li key={index} className="rounded-md bg-dc-embed px-2.5 py-1.5">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-xs text-muted-foreground tabular-nums">{step.at.toFixed(1)} s</span>
              <strong className="text-dc-strong">{step.who}</strong>
              <span className="min-w-0">“{step.says}”</span>
            </div>
            <p className={cn("mt-0.5 text-xs", step.addressed ? "text-success" : "text-muted-foreground")}>
              {step.decision ?? (step.addressed ? "heard as addressed" : "heard as not addressed")}
              {step.delivered ? "" : " · live, it wouldn't reach the bot's code"}
            </p>
            {step.spoken.map((text, i) => (
              <p key={i} className="mt-0.5 flex gap-1.5 text-xs text-dc-text">
                <Volume2 aria-label="Said aloud" className="mt-px size-3.5 flex-none" />
                <span>{text}</span>
              </p>
            ))}
            {!step.spoken.length && step.written.length ? <p className="mt-0.5 text-xs text-muted-foreground">Wrote (not said aloud): {step.written[0]}</p> : null}
            {step.error ? <p className="mt-0.5 text-xs text-destructive">Failed: {step.error}</p> : null}
            {step.stillAnswering ? <p className="mt-0.5 text-xs text-muted-foreground">Its agent is still answering: see the channel.</p> : null}
            {latencyText(step) ? <p className="mt-0.5 text-xs text-muted-foreground">Live: {latencyText(step)} (estimate)</p> : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

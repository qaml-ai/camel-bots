import { useI18n as useMessageTranslation } from "@/i18n";
import { Mic, PhoneCall, PhoneOff, Volume2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, type PreviewPlace, type PreviewRun } from "@/api";
import { errorText } from "@/api/queries";
import { startCall } from "@/lib/voice-call";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { canListen, listenOnce } from "@/lib/voice-test";
import { cn } from "@/lib/utils";

import {T, useI18n} from "@/i18n";

const WHO = { alex: "Alex", sam: "Sam" } as const;

/**
 * Voice channel Lounge, in a bot's test channel (a bot with `listen`): start a live call to talk with it (its realtime
 * voice model, persona and agent, as in Discord), or say or type what someone says to run its speech handler on that
 * transcript (nothing is spoken: live, the voice model answers).
 */
export function VoicePanel({ botId, me, meId, place, onSay, onHeard, onClose }: {
  botId: string;
  me: string;
  meId: string;
  place: PreviewPlace;
  onSay: (text: string, place: PreviewPlace) => void;
  onHeard: (session: string, text: string) => Promise<PreviewRun | null>;
  onClose: () => void;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const [typed, setTyped] = useState("");
  const [heard, setHeard] = useState<string | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const as = place.as === "alex" || place.as === "sam" ? place.as : undefined;
  const speaker = as ? WHO[as] : me;
  useEffect(() => () => stop.current?.(), []);

  const listen = () => {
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

  return (
    <section aria-label={t("Voice channel Lounge")} className="flex max-h-[55vh] flex-col gap-3 overflow-y-auto border-t bg-[#111214] px-3 py-3 text-sm">
      <header className="flex items-center gap-2">
        <Volume2 aria-hidden className="size-4 text-muted-foreground" />
        <strong className="font-semibold text-dc-strong"><T source={"Voice channel Lounge"} /></strong>
        <span className="text-xs text-muted-foreground"><T source={"a test call: nothing joins Discord"} /></span>
        <span className="flex-1" />
        <Button variant="ghost" size="icon-sm" aria-label={t("Close the voice channel")} onClick={onClose}>
          <X />
        </Button>
      </header>

      <LiveCall botId={botId} meId={meId} onHeard={onHeard} />
      <div className="flex items-center gap-2">
        {canListen() ? (
          <Button
            variant={heard !== null ? "blurple" : "grey"}
            size="sm"
            aria-label={translateMessage("Hold to talk as {value1}", { value1: speaker })}
            onPointerDown={listen}
            onPointerUp={release}
            onPointerLeave={() => { if (stop.current) release(); }}
            onKeyDown={(event) => { if ((event.key === " " || event.key === "Enter") && !event.repeat && !stop.current) listen(); }}
            onKeyUp={(event) => { if (event.key === " " || event.key === "Enter") release(); }}
            className="gap-1.5"
          >
            <Mic aria-hidden />
            {heard !== null ? translateMessage("Listening…") : translateMessage("Hold to talk")}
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
          <Input value={typed} onChange={(event) => setTyped(event.target.value)} placeholder={translateMessage("Say in voice as {value1}…", { value1: speaker })} aria-label={translateMessage("What {value1} says in voice", { value1: speaker })} className="h-8" />
          <Button type="submit" variant="grey" size="sm"><T source={"Say"} /></Button>
        </form>
      </div>
      {heard !== null ? <p aria-live="polite" className="text-xs text-muted-foreground"><T source={"Heard so far:"} /> {heard || "…"}</p> : null}
      <p className="text-xs text-muted-foreground">
        {canListen() ? translateMessage("Your browser transcribes what you say (not camelRun), and") : translateMessage("Type what someone says:")}  <T source={"it reaches the bot&apos;s speech handler as a transcript, as live. Nothing is said back: to hear the bot, start a live call. Pick who is talking with the circle in the message box."} /> </p>
    </section>
  );
}

type Heard = { seq: number; text: string; transcriptMs?: number; decision?: string; error?: string; latencyMs?: number };

/**
 * A live call: the browser is the call, with camelRun's realtime voice model as in Discord (its listening, turn-taking,
 * the saved code's persona and first agent), answering in its own voice through the speakers. What it heard runs the
 * saved code's speech handler, when it has one, as a transcript.
 */
export function LiveCall({ botId, meId, onHeard }: { botId: string; meId: string; onHeard: (session: string, text: string) => Promise<PreviewRun | null> }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const [state, setState] = useState<"idle" | "connecting" | "live">("idle");
  const [heard, setHeard] = useState<Heard[]>([]);
  const [why, setWhy] = useState<string | null>(null);
  const call = useRef<{ session: string; stop: (why?: string) => void } | null>(null);
  useEffect(() => () => call.current?.stop(), []);

  const start = async () => {
    setState("connecting");
    setWhy(null);
    setHeard([]);
    try {
      const test = await api.startVoiceTest(botId, {});
      const started = await startCall(test.url, meId, (event) => {
        if (event.type === "ready") setState("live");
        if (event.type === "utterance") {
          setHeard((list) => [...list, { seq: event.seq, text: event.text, ...(event.transcriptMs !== undefined ? { transcriptMs: event.transcriptMs } : {}) }]);
          // Its speech handler's run, when it has one (without, the call refuses it: nothing to show).
          void onHeard(test.session, event.text).catch(() => null).then((run) => {
            const decision = run?.outcome?.logs.find((entry) => entry.message.startsWith("camel: heard as"))?.message.slice("camel: ".length);
            setHeard((list) => list.map((item) => (item.seq === event.seq ? { ...item, ...(decision ? { decision } : {}), ...(run?.outcome && !run.outcome.ok && run.outcome.error ? { error: run.outcome.error } : {}) } : item)));
          });
        }
        if (event.type === "speech" && event.state === "started" && event.latencyMs !== undefined) {
          const latencyMs = event.latencyMs;
          setHeard((list) => (list.length ? [...list.slice(0, -1), { ...list.at(-1)!, latencyMs }] : list));
        }
      }, (reason) => {
        call.current = null;
        setState("idle");
        setWhy(reason);
        void api.endVoiceTest(botId, test.session).catch(() => {});
      });
      call.current = { session: test.session, stop: started.stop };
      setState((now) => (now === "connecting" ? "live" : now));
    } catch (error) {
      setState("idle");
      setWhy(errorText(error));
    }
  };

  return (
    <div className="rounded-md border border-input p-2">
      <div className="flex flex-wrap items-center gap-2">
        {state === "idle" ? (
          <Button variant="blurple" size="sm" onClick={() => void start()} className="gap-1.5">
            <PhoneCall aria-hidden />
             <T source={"Start a live call"} /> </Button>
        ) : (
          <Button variant="danger" size="sm" onClick={() => call.current?.stop("hung up")} className="gap-1.5" disabled={state === "connecting"}>
            <PhoneOff aria-hidden />
            {state === "connecting" ? translateMessage("Connecting…") : translateMessage("Hang up")}
          </Button>
        )}
        <span className="text-xs text-muted-foreground">
          {state === "live" ? translateMessage("Live: talk to it. Its voice model hears you as in Discord and answers as the bot, asking its agent when it needs to.") : translateMessage("Talk to it for real: your microphone, its voice (a bot that only listens just transcribes). Headphones keep it from hearing itself.")}
        </span>
      </div>
      {why ? <p className="mt-1.5 text-xs text-muted-foreground">{why}</p> : null}
      {heard.length ? (
        <ol aria-label={t("What the live call heard")} className="mt-2 flex flex-col gap-1.5">
          {heard.map((item) => (
            <li key={item.seq} className="rounded-md bg-dc-embed px-2.5 py-1.5 text-xs">
              <p className="text-dc-text">“{item.text}”{item.transcriptMs !== undefined ? <span className="text-muted-foreground">  <T source={"· transcribed"} /> {item.transcriptMs}  <T source={"ms after you stopped"} /></span> : null}</p>
              {item.decision ? <p className={cn("mt-0.5", item.decision.startsWith("heard as addressed") ? "text-success" : "text-muted-foreground")}>{item.decision}</p> : null}
              {item.latencyMs !== undefined ? <p className="mt-0.5 flex gap-1.5 text-muted-foreground"><Volume2 aria-label={t("Answered aloud")} className="mt-px size-3.5 flex-none" /><T source={"answered aloud (first audio in"} /> {item.latencyMs}  <T source={"ms)"} /></p> : null}
              {item.error ? <p className="mt-0.5 text-destructive"><T source={"Failed:"} /> {item.error}</p> : null}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}

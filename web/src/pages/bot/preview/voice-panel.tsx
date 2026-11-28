import { useI18n as useMessageTranslation } from "@/i18n";
import { Mic, Volume2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { type PreviewPlace } from "@/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { canListen, listenOnce } from "@/lib/voice-test";

import {T, useI18n} from "@/i18n";

const WHO = { alex: "Alex", sam: "Sam" } as const;

/**
 * Voice channel Lounge, in a bot's test channel (a bot with `listen`): say or type what someone says to run its speech
 * handler on that transcript (nothing is spoken: live, the voice model answers).
 */
export function VoicePanel({ me, place, onSay, onClose }: {
  me: string;
  place: PreviewPlace;
  onSay: (text: string, place: PreviewPlace) => void;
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
        {canListen() ? translateMessage("Your browser transcribes what you say (not camelRun), and") : translateMessage("Type what someone says:")}  <T source={"it reaches the bot's speech handler as a transcript, as live. Nothing is said back: to hear the bot, start a live call. Pick who is talking with the circle in the message box."} /></p>
    </section>
  );
}

import { useI18n as useMessageTranslation } from "@/i18n";
import { Ban, ChevronRight, TriangleAlert, Wand2 } from "lucide-react";
import { useState } from "react";
import type { EventOutcome } from "@/api";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { clock } from "@/lib/time";
import { cn } from "@/lib/utils";

import { T } from "@/i18n";

const REASONS: Record<string, string> = {
  cpu: "It took too long to think (over its time limit).",
  wall: "It took too long to finish.",
  memory: "It used too much memory.",
  host: "Something on our side went wrong while it ran.",
  build: "Its code doesn't build right now, so it couldn't run.",
};

export function LogLines({ logs }: { logs: EventOutcome["logs"] }) {
  return (
    <ol className="space-y-0.5 overflow-x-auto rounded-md bg-black/5 p-2.5 font-mono text-xs dark:bg-black/30">
      {logs.map((log, index) => (
        <li key={index} className={cn("whitespace-pre-wrap", log.level === "error" ? "text-destructive" : log.level === "warn" ? "text-warning" : "text-dc-muted")}>
          <span className="opacity-60">{clock(log.at)} </span>
          {log.message}
        </li>
      ))}
    </ol>
  );
}

/**
 * Discord refusing someone a command they lack the permission for (#223): what should happen, so a quiet note, not the
 * bot's error. Its bot didn't run.
 */
export function OutcomeRefused({ outcome }: { outcome: EventOutcome }) {
  const { t: translateMessage } = useMessageTranslation();
  return (
    <div role="status" className="mt-1 flex max-w-[520px] gap-2 rounded-lg border border-dc-muted/30 bg-white/[0.03] p-3 text-sm text-dc-text">
      <Ban aria-hidden className="mt-0.5 size-4 shrink-0 text-dc-muted" />
      <p>{outcome.error ?? translateMessage("Discord refused this, as it would live. The bot didn't run.")}</p>
    </div>
  );
}

/** "Your bot hit an error on /roll: TypeError: …", with the logs behind "Show details". */
export function OutcomeError({ outcome, on, onFix }: { outcome: EventOutcome; on: string; onFix?: (text: string) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const [open, setOpen] = useState(false);
  const why = outcome.reason && REASONS[outcome.reason];
  return (
    <div role="alert" className="mt-1 max-w-[520px] rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
      <div className="flex gap-2">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1">
          <p className="text-dc-text">
             <T source={"Your bot hit an error on"} /> <strong>{on}</strong>
            {outcome.error ? <>: <span className="font-mono text-[13px] break-words">{outcome.error}</span></> : "."}
          </p>
          {why ? <p className="mt-1 text-dc-muted">{why}</p> : null}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {onFix ? (
              <Button size="xs" variant="outline" className="gap-1" onClick={() => onFix(`When I tried ${on} it failed with: ${outcome.error ?? "an error"}. Please fix it.`)}>
                <Wand2 />
                 <T source={"Ask the builder to fix it"} /> </Button>
            ) : null}
            {outcome.logs.length ? (
              <Collapsible open={open} onOpenChange={setOpen} className="contents">
                <CollapsibleTrigger className="inline-flex items-center gap-1 rounded text-xs text-dc-muted hover:text-dc-text">
                  <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
                  {open ? translateMessage("Hide details") : translateMessage("Show details")}
                </CollapsibleTrigger>
                <CollapsibleContent className="basis-full">
                  <LogLines logs={outcome.logs} />
                </CollapsibleContent>
              </Collapsible>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/** A quiet "2 log lines" under a reply that logged something. */
export function OutcomeLogs({ outcome }: { outcome: EventOutcome }) {
  const { t: translateMessage } = useMessageTranslation();
  const [open, setOpen] = useState(false);
  if (!outcome.logs.length) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mt-1">
      <CollapsibleTrigger className="inline-flex items-center gap-1 rounded text-xs text-dc-muted hover:text-dc-text">
        <ChevronRight className={cn("size-3 transition-transform", open && "rotate-90")} />
        {outcome.logs.length}  <T source={"log"} /> {outcome.logs.length === 1 ? translateMessage("line") : translateMessage("lines")} · {outcome.wallMs}  <T source={"ms"} /> </CollapsibleTrigger>
      <CollapsibleContent className="mt-1 max-w-[520px]">
        <LogLines logs={outcome.logs} />
      </CollapsibleContent>
    </Collapsible>
  );
}

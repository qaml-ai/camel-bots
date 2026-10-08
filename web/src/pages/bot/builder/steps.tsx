import type { ToolPart } from "@camelai/run/chat";
import { Check, ChevronRight, Loader2, X } from "lucide-react";
import { useState } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { stepLabel, stepsSummary } from "@/lib/steps";
import { cn } from "@/lib/utils";

function StepIcon({ state }: { state: ToolPart["state"] }) {
  if (state === "done") return <Check className="size-3.5 text-success" aria-label="done" />;
  if (state === "error") return <X className="size-3.5 text-destructive" aria-label="failed" />;
  return <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-label="working" />;
}

export function Steps({ parts, active }: { parts: ToolPart[]; active: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const expanded = open ?? active;
  const failed = parts.some((part) => part.state === "error");
  const last = parts.at(-1);
  return (
    <Collapsible open={expanded} onOpenChange={setOpen} className="rounded-xl border bg-muted/40">
      <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm text-muted-foreground hover:text-foreground">
        <ChevronRight className={cn("size-4 transition-transform", expanded && "rotate-90")} />
        {active && last ? (
          <span className="flex min-w-0 items-center gap-2 text-foreground">
            <StepIcon state={last.state} />
            <span className="truncate">{stepLabel(last)}…</span>
          </span>
        ) : (
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate">{stepsSummary(parts)}</span>
            {failed ? <X className="size-3.5 shrink-0 text-destructive" aria-label="one step failed" /> : <Check className="size-3.5 shrink-0 text-success" aria-label="all done" />}
          </span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ol className="space-y-1 px-3 pb-2.5 pl-9 text-sm">
          {parts.map((part) => (
            <li key={part.id} className="flex items-center gap-2">
              <span className={cn("truncate", part.state === "done" ? "text-muted-foreground" : "text-foreground")}>{stepLabel(part)}</span>
              <StepIcon state={part.state} />
            </li>
          ))}
        </ol>
      </CollapsibleContent>
    </Collapsible>
  );
}

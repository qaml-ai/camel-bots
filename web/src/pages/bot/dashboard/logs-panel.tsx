import { Search } from "lucide-react";
import { useMemo, useState } from "react";
import type { Bot, LogLine } from "@/api";
import { useLogs } from "@/api/queries";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { clock } from "@/lib/time";
import { cn } from "@/lib/utils";

const LEVELS = ["all", "info", "warn", "error"] as const;

export function LogsPanel({ bot }: { bot: Bot }) {
  const logs = useLogs(bot.id);
  const [level, setLevel] = useState<(typeof LEVELS)[number]>("all");
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (logs.data?.items ?? []).filter((line: LogLine) => (level === "all" || line.level === level) && (!needle || line.message.toLowerCase().includes(needle)));
  }, [logs.data, level, query]);

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input aria-label="Filter logs" placeholder="Filter logs" value={query} onChange={(event) => setQuery(event.target.value)} className="pl-9" />
        </div>
        <div role="group" aria-label="Level" className="flex rounded-lg bg-muted p-0.5">
          {LEVELS.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={level === item}
              onClick={() => setLevel(item)}
              className={cn("flex-1 rounded-md px-3 py-1 text-sm capitalize text-muted-foreground", level === item && "bg-background text-foreground shadow-sm")}
            >
              {item === "warn" ? "Warnings" : item === "error" ? "Errors" : item === "info" ? "Info" : "All"}
            </button>
          ))}
        </div>
      </div>
      {logs.isPending ? (
        <Skeleton className="h-64 rounded-xl" />
      ) : shown.length ? (
        <ol className="max-h-[60vh] overflow-auto rounded-xl border bg-card p-3 font-mono text-xs leading-6" aria-label="Logs">
          {shown.map((line) => (
            <li key={line.id} className="flex gap-3 whitespace-pre-wrap">
              <span className="shrink-0 text-muted-foreground tabular-nums">{clock(line.at)}</span>
              <span className={cn("w-11 shrink-0 uppercase", line.level === "error" ? "text-destructive" : line.level === "warn" ? "text-warning" : "text-muted-foreground")}>{line.level}</span>
              <span className="min-w-0 break-words">{line.message}</span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="rounded-xl border border-dashed p-10 text-center text-sm text-muted-foreground">{logs.data?.items.length ? "No logs match." : `${bot.name} hasn't logged anything yet.`}</p>
      )}
    </div>
  );
}

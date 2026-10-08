import type { Bot } from "@/api";
import { cn } from "@/lib/utils";

const styles: Record<Bot["status"], { dot: string; pill: string }> = {
  draft: { dot: "bg-muted-foreground/60", pill: "text-muted-foreground bg-muted" },
  live: { dot: "bg-success animate-pulse", pill: "text-success bg-success/10" },
  paused: { dot: "bg-warning", pill: "text-warning bg-warning/10" },
  error: { dot: "bg-destructive", pill: "text-destructive bg-destructive/10" },
};

export function statusText(bot: Pick<Bot, "status" | "bindings">): string {
  if (bot.status === "live") {
    const [first, ...rest] = bot.bindings;
    if (!first) return "Live";
    return `Live in #${first.channelName}${rest.length ? ` +${rest.length}` : ""}`;
  }
  return { draft: "Draft", paused: "Paused", error: "Error" }[bot.status];
}

export function StatusPill({ bot, className }: { bot: Pick<Bot, "status" | "bindings">; className?: string }) {
  const style = styles[bot.status];
  return (
    <span className={cn("inline-flex h-6 max-w-full items-center gap-1.5 rounded-full px-2.5 text-xs font-medium", style.pill, className)}>
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", style.dot)} />
      <span className="truncate">{statusText(bot)}</span>
    </span>
  );
}

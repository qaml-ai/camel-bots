import { CircleCheck, CircleX, MessageSquare, MousePointerClick, Slash, Timer } from "lucide-react";
import type { Activity, Bot } from "@/api";
import { useEvents } from "@/api/queries";
import { Skeleton } from "@/components/ui/skeleton";
import { ago, clock } from "@/lib/time";

const ICONS: Record<string, typeof Slash> = { command: Slash, message: MessageSquare, interaction: MousePointerClick, schedule: Timer };

/** "kit used /roll in #general", or as much of it as the event says. */
function Describe({ event, bot }: { event: Activity; bot: Bot }) {
  const who = event.user?.name;
  const where = event.channelName ? <span className="text-muted-foreground"> in #{event.channelName}</span> : null;
  const code = (text: string) => <span className="font-mono text-[13px]">{text}</span>;
  if (event.kind === "command")
    return <>{who ? <><span className="font-medium">{who}</span> <span className="text-muted-foreground">used</span> </> : null}{code(`/${bot.name}${event.name ? ` ${event.name}` : ""}`)}{where}</>;
  if (event.kind === "interaction")
    return <>{who ? <span className="font-medium">{who} </span> : null}<span className="text-muted-foreground">clicked</span> {event.name ? code(event.name) : "a button"}{where}</>;
  if (event.kind === "schedule") return <><span className="text-muted-foreground">Ran on schedule</span> {event.name ? code(event.name) : null}</>;
  return <>{who ? <><span className="font-medium">{who}</span> <span className="text-muted-foreground">sent a message</span></> : <span className="text-muted-foreground">A message</span>}{where}</>;
}

export function ActivityFeed({ bot }: { bot: Bot }) {
  const events = useEvents(bot.id);
  if (events.isPending) return <div className="space-y-2">{[0, 1, 2, 3].map((index) => <Skeleton key={index} className="h-12 rounded-lg" />)}</div>;
  const items = events.data?.items ?? [];
  if (!items.length)
    return (
      <div className="rounded-xl border border-dashed p-10 text-center">
        <p className="font-medium">Nothing yet</p>
        <p className="mt-1 text-sm text-muted-foreground">When people use {bot.name} in Discord, it shows up here as it happens.</p>
      </div>
    );
  return (
    <ol className="divide-y rounded-xl border bg-card" aria-label="Activity" aria-live="polite">
      {items.map((event) => {
        const Icon = ICONS[event.kind] ?? MessageSquare;
        return (
          <li key={event.id} className="flex items-center gap-3 px-4 py-3 text-sm motion-safe:animate-in motion-safe:fade-in">
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"><Icon className="size-4" /></span>
            <div className="min-w-0 flex-1">
              <div className="truncate"><Describe event={event} bot={bot} /></div>
              {event.error ? <div className="truncate font-mono text-xs text-destructive">{event.error}</div> : null}
            </div>
            <span className="hidden text-xs text-muted-foreground tabular-nums sm:inline">{event.wallMs} ms</span>
            {event.ok ? <CircleCheck className="size-4 shrink-0 text-success" aria-label="ok" /> : <CircleX className="size-4 shrink-0 text-destructive" aria-label="error" />}
            <time className="w-20 shrink-0 text-right text-xs text-muted-foreground" dateTime={new Date(event.at).toISOString()} title={clock(event.at)}>{ago(event.at)}</time>
          </li>
        );
      })}
    </ol>
  );
}

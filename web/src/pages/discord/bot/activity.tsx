import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Check, MessageSquare, MousePointerClick, Slash, Timer, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api, type Activity, type Bot, type LogLine } from "@/api";
import { useEvents } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { arrivalText, eventLine, fixAsk, problemsLabel, reachesBefore, shownEvents, wasIgnored } from "@/lib/activity";
import { ago, clock } from "@/lib/time";
import { cn } from "@/lib/utils";
import { buildInChat } from "../chat/chat-store";
import { small } from "./problems";

const ICONS: Record<string, typeof Slash> = { command: Slash, message: MessageSquare, interaction: MousePointerClick, schedule: Timer };

/**
 * What the bot did, newest first, live (docs/discord-ui.md). Problems (failed events) say what failed in plain words,
 * with "Ask camel-builder to fix" and the technical error behind Details. With any, a chip filters to them; with none,
 * there's no control at all. What it saw and ignored (a message it didn't reply to) is hidden unless its switch,
 * there only when there's some, shows it; the switch starts off on every visit, as the ops page's does.
 */
export function ActivityPanel({ bot }: { bot: Bot }) {
  const events = useEvents(bot.id);
  const navigate = useNavigate();
  const [only, setOnly] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const switchId = useId();
  const items = events.data?.items ?? [];
  const arrived = useArrivals(bot, items, !events.isPending, { problemsOnly: only && items.some((event) => !event.ok), showIgnored });
  // New rows are said once, in their own line; the list itself isn't read out again.
  const said = (
    <p role="status" className="sr-only">
      {arrived}
    </p>
  );
  const nothing = (
    <div className="grid gap-1 rounded-xl border border-dashed border-input p-8 text-center text-sm text-muted-foreground">
      <b className="font-semibold text-dc-strong">Nothing yet</b>
      <span>When people use {bot.name} in Discord, it shows up here as it happens.</span>
      {said}
    </div>
  );
  if (events.isPending) return <div className="grid gap-2">{[0, 1, 2].map((index) => <Skeleton key={index} className="h-13 rounded-xl" />)}</div>;
  if (!items.length) return nothing;
  const problems = items.filter((event) => !event.ok).length;
  const showing = only && problems > 0;
  const ignored = items.some(wasIgnored);
  const rows = shownEvents(items, { problemsOnly: showing, showIgnored });
  const fix = (event: Activity) => {
    // The chat with camel-builder, with "@mochi the roll command is failing, can you fix it?" in its message box.
    buildInChat({ id: bot.id, name: bot.name }, fixAsk(bot, event));
    void navigate({ to: "/" });
  };
  return (
    <section aria-label="Activity" className="grid grid-cols-[minmax(0,1fr)] gap-2.5">
      {problems > 0 || ignored ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {problems > 0 ? (
            <button
              type="button"
              aria-pressed={showing}
              title={showing ? "Show everything" : "Show only problems"}
              onClick={() => setOnly(!showing)}
              className={cn(
                "inline-flex h-6 items-center gap-1.5 rounded-full border px-2.5 text-[12.5px] font-semibold text-warning transition-colors hover:bg-warning/15 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                showing ? "border-warning/60 bg-warning/15" : "border-warning/35 bg-warning/[0.08]",
              )}
            >
              <TriangleAlert aria-hidden className="size-3.5" />
              {problemsLabel(problems, showing)}
              {showing ? <X aria-hidden className="size-3.5" /> : null}
            </button>
          ) : null}
          {ignored ? (
            <label htmlFor={switchId} className="ml-auto flex items-center gap-2 text-[13px] text-muted-foreground">
              <Switch id={switchId} checked={showIgnored} onCheckedChange={setShowIgnored} className="data-[state=checked]:bg-brand" />
              Show messages it didn't respond to
            </label>
          ) : null}
        </div>
      ) : null}
      {rows.length ? (
        <ol aria-label={showing ? "Problems" : "Everything it did"} className="rounded-xl border bg-card">
          {rows.map((event) => (
            <Row key={event.id} bot={bot} event={event} open={open === event.id} onOpen={() => setOpen(open === event.id ? null : event.id)} onFix={() => fix(event)} />
          ))}
        </ol>
      ) : (
        // Only what it ignored so far, hidden.
        nothing
      )}
      {rows.length ? said : null}
    </section>
  );
}

/**
 * What arrived since the panel showed, live, as words for screen readers (`arrivalText`): only what shows, so only
 * problems while only problems show, and nothing it ignored while that's hidden.
 */
function useArrivals(bot: Bot, items: Activity[], loaded: boolean, filter: { problemsOnly: boolean; showIgnored: boolean }): string {
  const seen = useRef<Set<string> | null>(null);
  const total = useRef(0);
  const [said, setSaid] = useState("");
  const newest = items[0]?.id ?? null;
  const latest = useRef({ bot, items, filter });
  latest.current = { bot, items, filter };
  useEffect(() => {
    if (!loaded) return;
    const { bot, items, filter } = latest.current;
    const { problemsOnly } = filter;
    // The rows it opened with aren't news.
    if (!seen.current) {
      seen.current = new Set(items.map((event) => event.id));
      return;
    }
    const fresh = items.filter((event) => !seen.current!.has(event.id));
    for (const event of fresh) seen.current.add(event.id);
    const told = shownEvents(fresh, filter);
    if (!told.length) return;
    total.current += told.length;
    setSaid(arrivalText(bot, told, fresh.length === items.length, total.current, problemsOnly));
  }, [newest, loaded]);
  return said;
}

function Row({ bot, event, open, onOpen, onFix }: { bot: Bot; event: Activity; open: boolean; onOpen: () => void; onFix: () => void }) {
  const Icon = ICONS[event.kind] ?? MessageSquare;
  const line = eventLine(bot, event);
  const details = useId();
  return (
    <li
      className={cn(
        // On phones the result and time wrap under the text.
        "flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-3.5 py-2.5 text-sm first:border-t-0 md:flex-nowrap",
        !event.ok && "shadow-[inset_2px_0_0_var(--warning)]",
      )}
    >
      <span aria-hidden className="grid size-8 flex-none place-items-center rounded-lg bg-muted text-muted-foreground">
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1 max-md:basis-[calc(100%-44px)]">
        <p className="[overflow-wrap:anywhere]">
          {line.who ? <b className="font-semibold text-dc-strong">{line.who} </b> : null}
          <span className={event.ok ? "text-muted-foreground" : "font-semibold text-dc-strong"}>{line.action}</span>
          {line.code ? (
            <>
              {" "}
              <code className="font-mono text-[13px] text-foreground">{line.code}</code>
            </>
          ) : null}
          {line.forWhom ? <span className="text-muted-foreground"> for {line.forWhom}</span> : null}
          {line.where ? <span className="text-muted-foreground"> in {line.where}</span> : null}
        </p>
        {event.ok ? null : (
          <>
            <div className="mt-1.5 flex flex-wrap items-center gap-2.5">
              <Button variant="grey" className={small} onClick={onFix}>
                Ask camel-builder to fix
              </Button>
              <button type="button" aria-expanded={open} aria-controls={open ? details : undefined} onClick={onOpen} className="rounded-sm text-[13px] text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
                Details
              </button>
            </div>
            {open ? <Details id={details} bot={bot} event={event} /> : null}
          </>
        )}
      </div>
      <span className={cn("flex-none", event.ok ? "text-success" : "text-warning")}>
        {event.ok ? <Check aria-label="Worked" className="size-3.5" /> : <TriangleAlert aria-label="Failed" className="size-3.5" />}
      </span>
      <time dateTime={new Date(event.at).toISOString()} title={clock(event.at)} className="flex-none text-right text-[13px] whitespace-nowrap text-muted-foreground max-md:ml-auto md:min-w-[72px]">
        {ago(event.at)}
      </time>
    </li>
  );
}

/** The technical side of a problem: its error, and what the bot logged while handling it. */
function Details({ id, bot, event }: { id: string; bot: Bot; event: Activity }) {
  // Its own key, outside the bot's (["bots", id, …]), so the bot's broad refreshes don't page through its logs again; and
  // asked again once at most.
  const logs = useQuery({ queryKey: ["event-logs", bot.id, event.id], queryFn: () => logsFor(bot.id, event), staleTime: 60_000, retry: 1 });
  const lines = logs.data ?? [];
  return (
    <div id={id} className="mt-1.5 grid gap-1.5 rounded-md bg-muted px-2 py-1.5 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
      {event.error ? <p className="text-foreground">{event.error}</p> : null}
      {logs.isPending ? (
        <p>Loading its logs…</p>
      ) : logs.isError ? (
        <p>Its logs didn't load.</p>
      ) : lines.length ? (
        <ol aria-label="Its logs" className="grid gap-0.5">
          {lines.map((line) => (
            <li key={line.id} className="whitespace-pre-wrap">
              <span className="tabular-nums">{clock(line.at)}</span> <span className={cn("uppercase", line.level === "error" ? "text-dc-red-text" : line.level === "warn" ? "text-warning" : "")}>{line.level}</span> {line.message}
            </li>
          ))}
        </ol>
      ) : (
        <p>No logs found in recent history.</p>
      )}
    </div>
  );
}

const LOG_PAGES = 10;

/**
 * An event's log lines, oldest first. The API has no filter by event, so its pages (newest first) are read back until
 * one reaches before the event, as far as `LOG_PAGES`; a bot keeps only its recent logs anyway.
 */
async function logsFor(botId: string, event: Activity): Promise<LogLine[]> {
  const lines: LogLine[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < LOG_PAGES; page++) {
    const { items, nextCursor } = await api.logs(botId, cursor);
    lines.push(...items.filter((line) => line.eventId === event.id));
    if (!nextCursor || reachesBefore(items, event.at)) break;
    cursor = nextCursor;
  }
  return lines.reverse();
}

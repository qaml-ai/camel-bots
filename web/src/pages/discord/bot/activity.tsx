import { useI18n as useMessageTranslation } from "@/i18n";
import { SharedActivity } from "./sharing";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Check, MessageSquare, Minus, MousePointerClick, Slash, Timer, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api, type Activity, type Bot, type LogLine } from "@/api";
import { useEvents } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { Switch } from "@/components/discord/controls";
import { arrivalText, emptyActivity, eventLine, fixAsk, problemsLabel, reachesBefore, shownEvents, wasIgnored } from "@/lib/activity";
import { ago, clock, fullTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { buildInChat } from "../chat/chat-store";
import { small } from "./problems";

import {T, useI18n} from "@/i18n";

const ICONS: Record<string, typeof Slash> = { command: Slash, message: MessageSquare, interaction: MousePointerClick, schedule: Timer };

/**
 * What the bot did, newest first, live (docs/discord-ui.md). Problems (failed events) say what failed in plain words,
 * with "Ask camel-builder to fix" and the technical error behind Details. With any, a chip filters to them; with none,
 * there's no control at all. What it saw and ignored (a message it didn't reply to) is left out of the list it loads
 * (?ignored=hide), so it never crowds out uses, unless its switch, there only when it ignored something, asks for every
 * event; the switch starts off on every visit, as the ops page's does, and goes while only problems show.
 */
export function ActivityPanel({ bot }: { bot: Bot }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const navigate = useNavigate();
  const [only, setOnly] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const events = useEvents(bot.id, { hideIgnored: !showIgnored });
  const [open, setOpen] = useState<string | null>(null);
  const switchId = useId();
  const items = events.data?.items ?? [];
  const problems = items.filter((event) => !event.ok).length;
  const showing = only && problems > 0;
  const ready = !events.isPending && !events.isPlaceholderData;
  const arrived = useArrivals(bot, items, ready, showIgnored ? "all" : "shown", { problemsOnly: showing, showIgnored });
  // Whether it ignored something this list leaves out (an older server leaves nothing out, and doesn't say).
  const hidden = !showIgnored && (events.data?.hidden === true || items.some(wasIgnored));
  const rows = shownEvents(items, { problemsOnly: showing, showIgnored });
  const empty = emptyActivity(bot, hidden);
  const fix = (event: Activity) => {
    // The chat with camel-builder, with "@mochi the roll command is failing, can you fix it?" in its message box.
    buildInChat({ id: bot.id, name: bot.name }, fixAsk(bot, event));
    void navigate({ to: "/" });
  };
  return (
    <>
      {/* New rows are said once, in this one line, which stays put whatever shows; the list itself isn't read out again. */}
      <p role="status" className="sr-only">
        {arrived}
      </p>
      {/* A shared bot: who asked its manager agent for what (src/api/sharing.ts). */}
      {bot.sharing ? <div className="mb-3"><SharedActivity bot={bot} /></div> : null}
      {events.isPending ? (
        <div className="grid gap-2">{[0, 1, 2].map((index) => <Skeleton key={index} className="h-13 rounded-xl" />)}</div>
      ) : (
        <section aria-label={t("Activity")} className="grid grid-cols-[minmax(0,1fr)] gap-2.5">
          {problems > 0 || (!showing && (hidden || showIgnored)) ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {problems > 0 ? (
                <Tip text={showing ? translateMessage("Show everything") : translateMessage("Show only problems")}>
                  <button
                    type="button"
                    aria-pressed={showing}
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
                </Tip>
              ) : null}
              {/* Only problems show: nothing it ignored is one, so the switch would do nothing. */}
              {!showing && (hidden || showIgnored) ? (
                // Right on a wide screen; on a phone, where it wraps under the problems chip, on the left.
                <label htmlFor={switchId} className="flex items-center gap-2 text-[13px] text-muted-foreground sm:ml-auto">
                  <Switch id={switchId} checked={showIgnored} onCheckedChange={setShowIgnored} />
                   <T source={"Show what it didn't respond to"} /></label>
              ) : null}
            </div>
          ) : null}
          {rows.length ? (
            <ol aria-label={showing ? translateMessage("Problems") : translateMessage("Everything it did")} className="rounded-xl border bg-card">
              {rows.map((event) => (
                <Row key={event.id} bot={bot} event={event} open={open === event.id} onOpen={() => setOpen(open === event.id ? null : event.id)} onFix={() => fix(event)} />
              ))}
            </ol>
          ) : (
            <div className="grid gap-1 rounded-xl border border-dashed border-input p-8 text-center text-sm text-muted-foreground">
              <b className="font-semibold text-dc-strong">{empty.title}</b>
              <span>{empty.text}</span>
            </div>
          )}
        </section>
      )}
    </>
  );
}

/**
 * What arrived since the panel showed, live, as words for screen readers (`arrivalText`): only what shows, so only
 * problems while only problems show, and nothing it ignored while that's hidden. The rows it opened with, and those the
 * switch brings (`view`, once its list has come: `ready`), aren't news.
 */
function useArrivals(bot: Bot, items: Activity[], ready: boolean, view: string, filter: { problemsOnly: boolean; showIgnored: boolean }): string {
  const seen = useRef<Set<string> | null>(null);
  const seenView = useRef<string | null>(null);
  const total = useRef(0);
  const [said, setSaid] = useState("");
  const newest = items[0]?.id ?? null;
  const latest = useRef({ bot, items, filter });
  latest.current = { bot, items, filter };
  useEffect(() => {
    if (!ready) return;
    const { bot, items, filter } = latest.current;
    if (!seen.current || seenView.current !== view) {
      seen.current = new Set([...(seen.current ?? []), ...items.map((event) => event.id)]);
      seenView.current = view;
      return;
    }
    const fresh = items.filter((event) => !seen.current!.has(event.id));
    for (const event of fresh) seen.current.add(event.id);
    const told = shownEvents(fresh, filter);
    if (!told.length) return;
    total.current += told.length;
    setSaid(arrivalText(bot, told, fresh.length === items.length, total.current, filter.problemsOnly));
  }, [newest, ready, view]);
  return said;
}

function Row({ bot, event, open, onOpen, onFix }: { bot: Bot; event: Activity; open: boolean; onOpen: () => void; onFix: () => void }) {
  const { t, locale } = useI18n();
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
          {line.forWhom ? <span className="text-muted-foreground">  <T source={"for"} /> {line.forWhom}</span> : null}
          {line.where ? <span className="text-muted-foreground">  <T source={"in"} /> {line.where}</span> : null}
        </p>
        {event.ok ? null : (
          <>
            <div className="mt-1.5 flex flex-wrap items-center gap-2.5">
              {/* Its words wrap rather than push a phone's page sideways (longer in other languages). */}
              <Button variant="grey" className={cn(small, "h-auto min-h-8 max-w-full py-1 text-left whitespace-normal pointer-coarse:h-auto pointer-coarse:min-h-10")} onClick={onFix}>
                 <T source={"Ask camel-builder to fix"} /></Button>
              <button type="button" aria-expanded={open} aria-controls={open ? details : undefined} onClick={onOpen} className="rounded-sm text-[13px] text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
                 <T source={"Details"} /></button>
            </div>
            {open ? <Details id={details} bot={bot} event={event} /> : null}
          </>
        )}
      </div>
      {/* What it ignored didn't work or fail: a neutral dash, not the green check. */}
      <span className={cn("flex-none", !event.ok ? "text-warning" : wasIgnored(event) ? "text-muted-foreground" : "text-success")}>
        {!event.ok ? (
          <TriangleAlert aria-label={t("Failed")} className="size-3.5" />
        ) : wasIgnored(event) ? (
          <Minus aria-label={t("Didn't respond")} className="size-3.5" />
        ) : (
          <Check aria-label={t("Worked")} className="size-3.5" />
        )}
      </span>
      <Tip text={fullTime(event.at, locale, true)} delay={300}>
        <time dateTime={new Date(event.at).toISOString()} className="flex-none text-right text-[13px] whitespace-nowrap text-muted-foreground max-md:ml-auto md:min-w-[72px]">
          {ago(event.at, Date.now(), locale)}
        </time>
      </Tip>
    </li>
  );
}

/** The technical side of a problem: its error, and what the bot logged while handling it. */
function Details({ id, bot, event }: { id: string; bot: Bot; event: Activity }) {
  const { t } = useI18n();
  // Its own key, outside the bot's (["bots", id, …]), so the bot's broad refreshes don't page through its logs again; and
  // asked again once at most.
  const logs = useQuery({ queryKey: ["event-logs", bot.id, event.id], queryFn: () => logsFor(bot.id, event), staleTime: 60_000, retry: 1 });
  const lines = logs.data ?? [];
  return (
    <div id={id} className="mt-1.5 grid gap-1.5 rounded-md bg-muted px-2 py-1.5 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
      {event.error ? <p className="text-foreground">{event.error}</p> : null}
      {logs.isPending ? (
        <p><T source={"Loading its logs…"} /></p>
      ) : logs.isError ? (
        <p><T source={"Its logs didn't load."} /></p>
      ) : lines.length ? (
        <ol aria-label={t("Its logs")} className="grid gap-0.5">
          {lines.map((line) => (
            <li key={line.id} className="whitespace-pre-wrap">
              <span className="tabular-nums">{clock(line.at)}</span> <span className={cn("uppercase", line.level === "error" ? "text-dc-red-text" : line.level === "warn" ? "text-warning" : "")}>{line.level}</span> {line.message}
            </li>
          ))}
        </ol>
      ) : (
        <p><T source={"No logs found in recent history."} /></p>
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

import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, History, Loader2 } from "lucide-react";
import { useRef, useState, type RefObject } from "react";
import { api, type Bot } from "@/api";
import type { BotHistoryChange, HistoryPerson } from "@/api/types";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { modalContent } from "@/components/discord/modal";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { byDay, historyEntries, personName, viaText, type HistoryEntry, type Part } from "@/lib/bot-history";
import { cn } from "@/lib/utils";
import { AppTag, Pill } from "../create/discord-bits";
import { Face, ModalX } from "./people";

/** Its own key, outside the bot's (["bots", id, …]), so the page's live refreshes don't page through it again. */
export const historyKey = (bot: string) => ["bot-history", bot] as const;

/**
 * "Who changed what", the Editors tab's last row: a layer deeper than its people, it opens the bot's history
 * (src/api/bot-changes.ts) in a modal. For its owner and editors, shared or not: someone who left still shows in it.
 * Its icon sits in the 32px column of the people's pictures above, so its words line up with their names.
 */
export function HistoryRow({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={button}
        type="button"
        onClick={() => setOpen(true)}
        className="flex min-h-14 w-full items-center gap-3 rounded-b-xl border-t px-4 py-2.5 text-left transition-colors hover:bg-white/[0.04] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:bg-white/[0.08]"
      >
        <span aria-hidden className="grid size-8 flex-none place-items-center text-dc-subtle">
          <History className="size-5" />
        </span>
        <span className="min-w-0 flex-1 text-base font-medium text-dc-strong">{t("Who changed what")}</span>
        <ChevronRight aria-hidden className="size-5 flex-none text-dc-subtle" />
      </button>
      <HistoryDialog bot={bot} open={open} onClose={() => setOpen(false)} returnFocus={button} />
    </>
  );
}

/**
 * Who changed what on the bot, newest first, in Discord's day dividers: one sentence a change, then when, who exactly
 * (their @username, so a display name can't pass for someone else's) and how. 50 at a time, older ones on asking (kept
 * 90 days). One height whatever it shows, so it doesn't jump as it loads. On a phone, a screen of its own with a back
 * arrow, as Discord mobile opens a row with a chevron.
 */
export function HistoryDialog({ bot, open, onClose, returnFocus }: { bot: Bot; open: boolean; onClose: () => void; returnFocus: RefObject<HTMLButtonElement | null> }) {
  const { t } = useI18n();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        className={cn(
          modalContent(true),
          // The list's one height (no jump as it loads); empty or failed, the size of what it says.
          "sm:h-[min(720px,calc(100dvh-80px))] sm:max-w-[600px] sm:has-[[data-short]]:h-auto",
          // On a phone, a screen of its own: in from the right, back out to the right, as Discord mobile's.
          "max-sm:duration-300 max-sm:ease-out max-sm:data-[state=open]:zoom-in-100 max-sm:data-[state=open]:fade-in-100 max-sm:data-[state=open]:slide-in-from-right max-sm:data-[state=closed]:zoom-out-100 max-sm:data-[state=closed]:fade-out-100 max-sm:data-[state=closed]:slide-out-to-right",
        )}
        // Back on the row that opened it (the tab's list may have re-rendered meanwhile).
        onCloseAutoFocus={(event) => {
          if (!returnFocus.current) return;
          event.preventDefault();
          returnFocus.current.focus();
        }}
      >
        {/* A phone's: Discord mobile's 56px bar, back on the left. */}
        <div className="flex h-14 flex-none items-center gap-1 border-b px-1.5 sm:hidden">
          <DialogClose className="grid size-11 place-items-center rounded-full text-dc-strong focus-visible:outline-2 focus-visible:outline-ring active:bg-white/10">
            <ChevronLeft aria-hidden className="size-6" />
            <span className="sr-only">{t("Back")}</span>
          </DialogClose>
          <DialogTitle className="truncate text-lg font-bold text-dc-strong">{t("Who changed what")}</DialogTitle>
        </div>
        <div className="flex-none border-b px-6 pt-[22px] pr-[56px] pb-4 max-sm:hidden">
          <h2 aria-hidden className="text-xl leading-tight font-semibold text-dc-strong">{t("Who changed what")}</h2>
          <DialogDescription className="mt-1.5 text-sm text-muted-foreground">{t("Changes to {name} in the last 90 days.", { name: bot.name })}</DialogDescription>
        </div>
        {/* Inside the content, so each opening asks again. */}
        {open ? <HistoryList bot={bot} /> : null}
        <div className="max-sm:hidden">
          <ModalX />
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Where the list scrolls: the modal's middle, its rows at Discord's chat scale. */
const scroller = "min-h-0 flex-1 overflow-y-auto px-4 pb-6 sm:px-6";
const centered = "grid flex-1 place-content-center justify-items-center gap-2 px-6 pb-10 text-center sm:min-h-[280px] sm:flex-none sm:pt-8";

function HistoryList({ bot }: { bot: Bot }) {
  const { t, locale } = useI18n();
  const history = useInfiniteQuery({
    queryKey: historyKey(bot.id),
    queryFn: ({ pageParam }) => api.botHistory(bot.id, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchOnWindowFocus: false,
    // Once more at most: a failure says so in seconds, with Try again, rather than loading on.
    retry: 1,
  });
  if (history.isPending) {
    return (
      <div className={scroller} aria-busy="true">
        <div className="flex items-center gap-2 pt-4 pb-1">
          <span className="h-px flex-1 bg-white/10" />
          <Skeleton className="h-3 w-16" />
          <span className="h-px flex-1 bg-white/10" />
        </div>
        {["w-4/5", "w-3/5", "w-2/3", "w-1/2"].map((width) => (
          <div key={width} className="flex items-start gap-4 py-2">
            <Skeleton className="size-10 flex-none rounded-full" />
            <div className="grid flex-1 gap-2 pt-1">
              <Skeleton className={cn("h-4", width)} />
              <Skeleton className="h-3 w-28" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (history.isError) {
    return (
      <div data-short className={centered}>
        <p className="text-base font-semibold text-dc-strong">{t("The changes didn't load")}</p>
        <p className="text-sm text-muted-foreground">{t("Check your connection, then try again.")}</p>
        <Button variant="grey" className="mt-2 h-10 min-w-32" onClick={() => history.refetch()}>{t("Try again")}</Button>
      </div>
    );
  }
  const changes = history.data.pages.flatMap((page) => page.items);
  if (!changes.length) {
    return (
      <div data-short className={centered}>
        <History aria-hidden className="mb-1 size-10 text-dc-subtle" />
        <p className="text-base font-semibold text-dc-strong">{t("No changes yet")}</p>
        <p className="max-w-80 text-sm text-balance text-muted-foreground">{t("When anyone changes {name}, you'll see who did it and when.", { name: bot.name })}</p>
      </div>
    );
  }
  const days = byDay(historyEntries(changes), Date.now(), locale);
  return (
    <div className={scroller}>
      {days.map((day) => (
        <section key={day.day} aria-label={day.label}>
          {/* Discord's divider between days of messages: a line with the date in it. */}
          <div aria-hidden className="flex items-center gap-2 pt-5 pb-1">
            <span className="h-px flex-1 bg-white/10" />
            <span className="text-xs font-semibold text-muted-foreground">{day.label}</span>
            <span className="h-px flex-1 bg-white/10" />
          </div>
          <ol className="grid">
            {day.entries.map((entry) => <Row key={entry.key} entry={entry} />)}
          </ol>
        </section>
      ))}
      {history.hasNextPage ? (
        <div className="flex justify-center pt-5">
          <Button variant="grey" className="h-10 min-w-40 max-sm:h-11 max-sm:w-full" aria-busy={history.isFetchingNextPage} disabled={history.isFetchingNextPage} onClick={() => history.fetchNextPage()}>
            {history.isFetchingNextPage ? <Loader2 aria-hidden className="animate-spin" /> : null}
            {t("Show older changes")}
          </Button>
        </div>
      ) : (
        <p className="pt-6 text-center text-xs text-muted-foreground">{t("That's everything from the last 90 days.")}</p>
      )}
    </div>
  );
}

/** A name in Discord's role colours, as the Editors tab's tags: its owner gold, an editor blurple, anyone else white. */
const roleColor = (person: HistoryPerson | null) =>
  person?.role === "owner" ? "text-gold" : person?.role === "editor" ? "text-dc-blurple-text" : "text-dc-strong";

function Row({ entry }: { entry: HistoryEntry }) {
  const { locale } = useI18n();
  const { change } = entry;
  const at = Date.parse(change.at);
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(at);
  const how = viaText(change.via, change.by, change.detail.byTeam === true);
  // Who exactly: their @username beside a display name (anyone can take a display name).
  const handle = change.by?.name && change.by.username ? `@${change.by.username}` : null;
  return (
    <li className="flex items-start gap-4 py-2">
      <Who change={change} />
      <div className="grid min-w-0 flex-1">
        <p className="text-base leading-[22px] text-dc-text [overflow-wrap:anywhere]">
          <Sentence parts={entry.parts} by={change.by} />
        </p>
        {/* What it changed, in Discord's quote: a 4px bar beside it, part of what it says, above when. */}
        {entry.note ? (
          <p className="mt-1 flex gap-3 text-sm text-dc-text">
            <span aria-hidden className="w-1 flex-none rounded-full bg-[#4e5058]" />
            <span className="min-w-0 py-px [overflow-wrap:anywhere]">{entry.note}</span>
          </p>
        ) : null}
        <p className={cn("text-xs leading-4 font-medium text-muted-foreground [overflow-wrap:anywhere]", entry.note ? "mt-1" : "mt-0.5")}>
          {/* Discord's black tooltip with the full date, as on a message's time (the day's section names it too). */}
          <Tooltip delayDuration={300}>
            <TooltipTrigger asChild>
              <time dateTime={change.at}>{time}</time>
            </TooltipTrigger>
            <TooltipContent className="rounded-lg bg-[#111214] px-3 py-2 text-sm font-medium text-dc-strong [&_svg]:bg-[#111214] [&_svg]:fill-[#111214]">
              {new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "short" }).format(at)}
            </TooltipContent>
          </Tooltip>
          {handle ? <> · {handle}</> : null}
          {how ? <> · {how}</> : null}
        </p>
      </div>
    </li>
  );
}

/** Their picture, or for what nobody made (Camel's automatic safety fixes), Camel's. */
function Who({ change }: { change: BotHistoryChange }) {
  if (!change.by) return <CamelAvatar className="size-10" />;
  const name = personName(change.by);
  return <Face id={change.by.username ?? name} name={name} url={change.by.avatarUrl} size="large" />;
}

/** A value short enough to keep on one line, as Discord never splits a name, a number or an emoji. */
const SHORT = 24;
/** A short last word: kept with what comes before it ("version 3", "to 🔎"). */
const tiny = (part: Part | undefined) => !!part && typeof part !== "string" && (part.emoji || part.text.length <= 4);

function Sentence({ parts, by }: { parts: Part[]; by: HistoryPerson | null }) {
  return (
    <>
      {parts.map((part, index) => {
        if (typeof part === "string") return tiny(parts[index + 1]) ? part.replace(/ $/, "\u00a0") : part;
        const keep = part.text.length <= SHORT && "whitespace-nowrap";
        if (part.code) return <code key={index} className={cn("rounded-[4px] border border-input bg-card px-[.2em] font-mono text-[85%] text-dc-strong", keep)}>{part.text}</code>;
        // Emoji at Discord's inline size.
        if (part.emoji) return <span key={index} className="inline-block align-bottom text-[1.375em] leading-[22px]">{part.text}</span>;
        // #channels and @usernames as Discord's mentions (not links: nothing to open here).
        if (part.mention) return <Pill key={index}>{part.text}</Pill>;
        if (part.app) {
          return (
            <span key={index} className="whitespace-nowrap">
              <b className="font-semibold text-dc-strong">{part.text}</b> <AppTag />
            </span>
          );
        }
        return <b key={index} className={cn(part.person ? cn("font-semibold", roleColor(by)) : "font-medium text-dc-strong", keep)}>{part.text}</b>;
      })}
    </>
  );
}

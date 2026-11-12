import { keepPreviousData, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, ChevronDown, Hash, LayoutDashboard, Lightbulb, Lock, Maximize2, Pencil, Plus } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { api, type Bot, type CheckResult, type Me } from "@/api";
import { pageErrorOf, type BotPageSummary, type BotPageView, type PageAs, type PageScope } from "@/api/pages";
import { errorText, keys, usePreviewServer } from "@/api/queries";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { faceOf } from "@/lib/rail";
import { cn } from "@/lib/utils";
import { DashboardFrame } from "../bot/page/frame";
import { fetchArgs, type DataState, type FetchOptions, type PageHost } from "../bot/page/host";
import { LoadError } from "../bot/page/page-tab";
import { PageView } from "../bot/page/render";
import { PageLoading, PageSettings } from "../bot/page/surface";
import { useUnsavedLeave } from "../bot/page/unsaved-guard";
import { usePageSource } from "../bot/page/use-page";
import { hiddenFrom, ViewingAsBar, viewAsPerson } from "../bot/page/view-as";
import { takeDashboardAsk, useDashboardAsk, useTrying } from "./chat-store";
import {
  brokenAsk, changedPages, dashboardShows, emptyColumns, fieldLabel, fixAsk, fixCount, fixLines, fixList, keepSeen, keepSide, onlyGenerated,
  pageChanges, seenOf, sideOf, suggestAsk, type Fix, type PageChange, type Shows, type Side,
} from "./dashboard-side";
import type { PageButton } from "./turn-pages";

/**
 * The preview window's Dashboard side (docs/design/pages.md): the draft's pages on the test server, drawn as the
 * dashboard draws them, next to the bot's test channel. The rules are in dashboard-side.ts; this file reads the pages
 * and draws them, with what only the builder sees around them: things to fix, "can't show", and the start card.
 */

/** camel-builder, as the preview window talks to it. */
export interface Builder {
  /**
   * Sends it a message as the person. Rejects when the send could not start (the person's language is saved first,
   * and that failed). A message the server refuses does not reject: it shows in the chat, with its own buttons.
   */
  send: (text: string) => Promise<void>;
  /** It can't take a message now: still connecting, or in the middle of a turn. */
  busy: boolean;
  working: boolean;
  /** How many times it has changed this bot in the chat so far (turn-pages.ts): it only goes up. */
  changes: number;
}

/**
 * How the draft's pages are asked for, every time (the list, a page, its data, a call): with no server. A preview
 * picks its own test server and answers 400 to a request that names one.
 */
const DRAFT: PageScope = { guild: null, preview: true };
/** The same, looked at as the test server's admin or its member ("View as"): it only ever shows less than the owner's. */
const draftAs = (as: PageAs): PageScope => (as === "owner" ? DRAFT : { ...DRAFT, as });
/** Every read of a bot's draft pages starts with this, whoever it is looked at as: the owner's own list is exactly it. */
const draftPages = (bot: string) => keys.pages(bot, DRAFT.guild, DRAFT.preview);

/** Reads of the draft's pages are asked for by this file alone: never again on their own (each one builds the draft). */
const QUIET = { staleTime: Infinity, refetchOnWindowFocus: false, retry: false } as const;
/** Pages read longer ago than this are read again when the Dashboard side opens. */
const OLD_MS = 30_000;

// The width the stylesheet's `max-[900px]:` stands for (under 900px): at exactly 900px the window is beside the chat.
const PHONE = "(max-width: 899.98px)";
const watchPhone = (listener: () => void) => {
  const query = globalThis.matchMedia?.(PHONE);
  query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
};
/** The chat's phone layout, where the preview window is over the chat or not shown at all. */
export const usePhone = () => useSyncExternalStore(watchPhone, () => globalThis.matchMedia?.(PHONE).matches ?? false, () => false);

/**
 * A bot's preview window: which side it is on, and its dashboard. The draft's pages are read when the Dashboard side
 * is open. On the channel side only their list is read, to tell whether one changed since the owner last looked (the
 * list has each page's change id), and only once there is something to compare: they opened the dashboard in this
 * browser before, or camel-builder just changed the bot. Nothing is read while it works, apart from the page that is
 * open.
 */
export function useDashboard(bot: Bot, builder: Builder, check: CheckResult | undefined) {
  const { t } = useI18n();
  const client = useQueryClient();
  const { working, changes } = builder;
  const [side, setSideState] = useState<Side>(() => sideOf(bot.id));
  const [picked, setPicked] = useState<string | null>(null);
  const [seen, setSeen] = useState(() => seenOf(bot.id));
  const [touched, setTouched] = useState(false);
  // "View as": who the owner looks at the pages as. Their own view to start with.
  const [as, setAs] = useState<PageAs>("owner");
  const scope = useMemo(() => draftAs(as), [as]);
  // On phones the window is hidden until it is opened over the chat: nothing is looked at, so nothing is read.
  const phone = usePhone();
  const trying = useTrying();
  const visible = !phone || trying;
  const open = side === "dashboard" && visible;
  const armed = seen !== null || touched;
  const setSide = useCallback((next: Side) => {
    keepSide(bot.id, next);
    setSideState(next);
  }, [bot.id]);

  // "Open Leaderboard" under a reply: this side, on that page. An ask for another bot than this panel's is dropped.
  const ask = useDashboardAsk();
  useEffect(() => {
    if (!ask) return;
    const taken = takeDashboardAsk(bot.id);
    if (!taken) return;
    setPicked(taken.page);
    setSide("dashboard");
  }, [ask, bot.id, setSide]);

  // The server the test channel copies, for its name over the pages. The pages themselves are never asked for by server.
  const server = usePreviewServer(bot.id);

  // The owner's own list: every page the draft has. It tells what changed since they looked, whoever they look as.
  const own = useQuery({
    queryKey: draftPages(bot.id),
    queryFn: () => api.botPages(bot.id, DRAFT),
    enabled: visible && (open || (armed && !working)),
    ...QUIET,
  });
  // The list as an admin or a member has it. The list before stays up while it loads, so the frame doesn't empty.
  const narrowed = useQuery({
    queryKey: keys.pages(bot.id, scope.guild, scope.preview, scope.as),
    queryFn: () => api.botPages(bot.id, scope),
    enabled: open && as !== "owner",
    placeholderData: keepPreviousData,
    ...QUIET,
  });
  const list = as === "owner" ? own : narrowed;
  // The list is the one asked for, not the one before it standing in: only then are its pages read.
  const settled = !!list.data && !list.isPlaceholderData;
  const pages = list.data;
  const shown = pages?.find((page) => page.id === picked)?.id ?? pages?.[0]?.id ?? null;
  // Pages are read on the Dashboard side alone: the open one and, in the owner's own view, the others (for what they
  // have to fix) once camel-builder rests. Looked at as an admin or a member, another page is read when it is opened.
  const views = useQueries({
    queries: (pages ?? []).map((page) => ({
      queryKey: keys.page(bot.id, page.id, scope.guild, scope.preview, scope.as),
      queryFn: () => api.botPage(bot.id, page.id, scope),
      enabled: open && settled && (page.id === shown || (as === "owner" && !working)),
      ...QUIET,
    })),
  });
  const index = pages ? pages.findIndex((page) => page.id === shown) : -1;
  const view = index >= 0 ? views[index] : undefined;

  // The draft moved under what was read. camel-builder's calls about a bot say so as they finish (use-user-chat.ts),
  // but a file it writes after its last call does not: when its turn ends, what was read before its last change is
  // read again.
  const turn = useRef<{ changes: number; at: number } | null>(null);
  useEffect(() => {
    if (working) {
      if (!turn.current) turn.current = { changes, at: 0 };
      else if (turn.current.changes !== changes) turn.current = { changes, at: Date.now() };
      return;
    }
    const ended = turn.current;
    turn.current = null;
    if (!ended) return;
    const at = ended.changes !== changes ? Date.now() : ended.at;
    if (!at) return;
    setTouched(true);
    void client.invalidateQueries({ queryKey: draftPages(bot.id), predicate: (query) => query.state.dataUpdatedAt < at }, { cancelRefetch: false });
  }, [working, changes, client, bot.id]);
  // The draft can also change from somewhere else (another editor, another tab): opening the side reads old pages again.
  useEffect(() => {
    if (!open) return;
    const old = Date.now() - OLD_MS;
    void client.invalidateQueries({ queryKey: draftPages(bot.id), predicate: (query) => query.state.dataUpdatedAt < old }, { cancelRefetch: false });
  }, [open, client, bot.id]);

  // Unseen changes: where the owner's pages stand now against where they stood when they last had this side open.
  const now = own.data ? pageChanges(own.data) : null;
  const signature = now ? JSON.stringify(now) : null;
  const [known, setKnown] = useState<PageChange[] | null>(null);
  const kept = useRef<string | null>(null);
  useEffect(() => {
    if (signature === null) return;
    const stand = JSON.parse(signature) as PageChange[];
    setKnown(stand);
    if (!open || kept.current === signature) return;
    kept.current = signature;
    keepSeen(bot.id, stand);
    setSeen(Object.fromEntries(stand.map((page) => [page.id, page.change])));
  }, [signature, open, bot.id]);
  const unseen = open || !known ? [] : changedPages(seen, known);

  // A bot with only the Settings page it was given: its files say whether it has a page of its own yet.
  const lone = onlyGenerated(pages);
  const files = useQuery({ queryKey: keys.files(bot.id), queryFn: () => api.files(bot.id), enabled: open && lone, refetchOnWindowFocus: false });

  const shows: Shows = dashboardShows({
    working,
    check,
    pages: { data: pages, error: list.error ? pageErrorOf(list.error) : null },
    view: { error: view?.error ? pageErrorOf(view.error) : null },
    files: files.data,
  }, t);
  // A start with no setting to show either: the start card stands alone, so "nothing here yet" is said once. These are
  // the settings the page under the card would read (the same key), so nothing is read twice.
  const starting = shows.kind === "pages" && shows.start;
  const config = useQuery({ queryKey: keys.config(bot.id, DRAFT.preview), queryFn: () => api.botConfig(bot.id, DRAFT.preview), enabled: open && starting, refetchOnWindowFocus: false });
  const startAlone = starting && as === "owner" && !config.isError && (!config.data || !Object.keys(config.data.schema).length);

  // What each page found missing as it was drawn: it counts while that build of the page is the one loaded.
  const [found, setFound] = useState<Record<string, { version: number; fixes: Fix[] }>>({});
  const onFound = useCallback((page: string, version: number, fixes: Fix[]) => {
    setFound((old) => {
      const before = old[page];
      if (before && before.version === version && JSON.stringify(before.fixes) === JSON.stringify(fixes)) return old;
      return { ...old, [page]: { version, fixes } };
    });
  }, []);
  const fixes = fixList(
    (pages ?? []).flatMap((page, at) => {
      const entry = found[page.id];
      return entry && views[at]?.data?.version === entry.version ? entry.fixes : [];
    }),
    views.flatMap((entry) => entry.data?.warnings ?? []),
    own.data ?? pages ?? [],
  );

  const reload = useCallback(() => void client.invalidateQueries({ queryKey: draftPages(bot.id) }), [client, bot.id]);
  const retry = () => {
    void list.refetch();
    for (const entry of views) if (entry.isError) void entry.refetch();
  };

  return {
    side,
    /** Switch sides. The Dashboard side opens on the page that changed, when one did. */
    choose: (next: Side) => {
      if (next === "dashboard" && unseen.length) setPicked(unseen[0]!);
      setSide(next);
    },
    unseen: unseen.length > 0,
    shows,
    pages,
    shown,
    show: setPicked,
    view,
    /** Who the pages are looked at as, how they are asked for as that person, and whether their list is in yet. */
    as,
    viewAs: setAs,
    /** What that person does not get, of the pages the owner has. The bar over the pages says so. */
    hides: hiddenFrom(as, own.data),
    scope,
    settled,
    server: server.data,
    fixes,
    onFound,
    reload,
    retry,
    /** The page "Open full size" opens; null while there is none to open. */
    fullSize: shows.kind === "pages" ? shown : null,
    /** A new bot with no setting either, in its owner's own view: the start card stands alone, no empty page under it. */
    startAlone,
  };
}
export type Dashboard = ReturnType<typeof useDashboard>;

const ring = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/**
 * How readily a thing in the window's top row gives way when the row is short (test-panel.tsx has the order): each a
 * million times more readily than the next, so one is cut down to its smallest before the next is cut at all. The
 * label of the side you are not on goes first, then the person "View as" names (`shrink-[1000000]`, view-as.tsx),
 * then the label of the side you are on.
 */
const FIRST = "shrink-[1000000000000]";
const LAST = "shrink";

/**
 * The window's two sides, in its top row: the test channel and the dashboard. A white dot: a page changed since you looked.
 *
 * Its two buttons stand in the row itself (the `nav` draws no box), so the row can cut the side you are not on, then
 * "View as", then the side you are on. Each label is cut with "…" and never below about four letters; where the row
 * is narrower than a width (`row` container queries, test-panel.tsx), the label of the side you are not on goes and
 * its icon stays in a whole pill, the label kept for screen readers and shown in a tip.
 */
export function SideSwitch({ channel, side, unseen, onSide }: { channel: string; side: Side; unseen: boolean; onSide: (side: Side) => void }) {
  const { t } = useI18n();
  const words = useRef<Partial<Record<Side, HTMLElement | null>>>({});
  const [tip, setTip] = useState<Side | null>(null);
  // The tip shows the label only while it is not all there: cut short, or gone to its icon (its box is then 1px wide).
  const cut = (value: Side) => {
    const box = words.current[value];
    return !!box && box.clientWidth < (box.firstElementChild?.scrollWidth ?? 0);
  };
  const face = (value: Side, icon: ReactNode, label: string, dot: boolean) => {
    const on = side === value;
    // The channel's name goes on the Dashboard side under 338px; "Dashboard" goes on the channel side under 428px,
    // where the lock, the budget, voice, Simulate and ⋯ leave the channel's name less room.
    const goes = on ? "" : value === "channel" ? "@max-[338px]/row:sr-only" : "@max-[428px]/row:sr-only";
    const even = on ? "" : value === "channel" ? "@max-[338px]/row:pr-2" : "@max-[428px]/row:pr-2";
    // The button is the tap area (taller on phones); the pill inside it is what shows, so the keyboard's ring goes around the pill.
    return (
      <Tooltip open={tip === value} onOpenChange={(open) => setTip(open && cut(value) ? value : null)}>
        <TooltipTrigger asChild>
          <button type="button" aria-current={on ? "page" : undefined} onClick={() => onSide(value)} className={cn("group/face flex h-7 items-center rounded-lg outline-none max-[900px]:h-10", on ? LAST : FIRST, value === "channel" ? "-ml-0.5" : "-ml-1 max-[900px]:ml-0")}>
            <span
              className={cn(
                "flex h-7 items-center gap-1.5 rounded-lg pr-2.5 pl-2 text-[15px] leading-5 font-semibold max-[900px]:h-8 [&_svg]:size-[18px] [&_svg]:flex-none",
                "group-focus-visible/face:outline-2 group-focus-visible/face:outline-offset-2 group-focus-visible/face:outline-ring",
                on ? "bg-dc-tile text-dc-strong [&_svg]:text-dc-subtle" : "text-muted-foreground group-hover/face:bg-white/5 group-hover/face:text-dc-text",
                even,
              )}
            >
              {icon}
              {/* Its smallest is about four letters, and the button's and the row's smallest follow from it. */}
              <span ref={(element) => { words.current[value] = element; }} className={cn("grid grid-cols-[minmax(4ch,max-content)]", goes)}>
                <span className="truncate">{label}</span>
              </span>
              {dot ? <span role="img" aria-label={t("Changed since you looked")} className="ml-px size-2 flex-none rounded-full bg-white" /> : null}
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent>{value === "channel" ? `#${label}` : label}</TooltipContent>
      </Tooltip>
    );
  };
  return (
    <nav aria-label={t("Preview")} className="contents">
      {face("channel", <Hash aria-hidden />, channel, false)}
      {face("dashboard", <LayoutDashboard aria-hidden />, t("Dashboard"), unseen)}
    </nav>
  );
}

/**
 * "Open full size", in the window's top row: the bot's dashboard on its own (/bots/$botId/dashboard), as the draft, on
 * `page`, looked at as the same person (`as`; the owner's own view is the address without it). Off while there is no
 * page to open.
 */
export function FullSize({ bot, page, as }: { bot: string; page: string | null; as: PageAs }) {
  const { t } = useI18n();
  const look = "grid size-8 flex-none place-items-center rounded-lg text-muted-foreground max-[900px]:hidden";
  const icon = <Maximize2 aria-hidden className="size-5" />;
  if (!page) return <span role="link" aria-disabled="true" aria-label={t("Open full size")} className={cn(look, "opacity-45")}>{icon}</span>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Link to="/bots/$botId/dashboard" params={{ botId: bot }} search={{ preview: true, page, ...(as !== "owner" ? { as } : {}) }} aria-label={t("Open full size")} className={cn(look, "hover:bg-white/5 hover:text-dc-strong", ring)}>{icon}</Link>
      </TooltipTrigger>
      <TooltipContent>{t("Open full size")}</TooltipContent>
    </Tooltip>
  );
}

/**
 * A button that sends camel-builder a message for the person: one at a time, and it says so when the send could not
 * start (`Builder.send`; a message the server refuses is the chat's to show). On phones a sent message gives the
 * window's place to the chat, so it is held back while a Settings block on the page has unsaved changes, like every
 * press that would take the page away (bot/page/unsaved-guard.tsx).
 */
function useAsk(builder: Builder, onSent: () => void) {
  const leave = useUnsavedLeave();
  const phone = usePhone();
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const inFlight = useRef(false);
  const send = async (text: string) => {
    if (inFlight.current || builder.busy) return;
    inFlight.current = true;
    setSending(true);
    setProblem(null);
    try {
      await builder.send(text);
      onSent();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };
  return { send: (text: string) => (phone ? leave(() => void send(text)) : void send(text)), off: builder.busy || sending, problem };
}

/**
 * The answers an empty table column is told from (emptyColumns): those fetched with the args the page was written
 * with. One data index is also fetched other ways: each page, search and filter of a list, and in a Window for the row
 * it was opened on. Those answers hold some of the rows only (a page two, one member's record, a search with no
 * matches), so a column empty there is not one the bot's data lacks, and one it lacks would go unseen while a search
 * finds nothing. An answer kept on screen while the next one loads (`stale`) can be another one's, and a fetch that was
 * not sent (its row has no such field) answered nothing.
 */
export function writtenAnswers(host: Pick<PageHost, "tree" | "config">, indexes: readonly number[], options: FetchOptions, states: ReadonlyMap<number, DataState>): Array<[number, unknown]> {
  const out: Array<[number, unknown]> = [];
  for (const index of indexes) {
    const state = states.get(index);
    if (state?.status !== "ready" || state.stale) continue;
    const fetch = host.tree.data[index];
    const written = fetchArgs(fetch, { config: host.config });
    if (written === null) continue;
    const sent = fetchArgs(fetch, { config: host.config, row: options.row }, options.args?.get(index));
    if (JSON.stringify(sent) === JSON.stringify(written)) out.push([index, state.value]);
  }
  return out;
}

/**
 * The page's host, noting the answers its parts get as they get them (writtenAnswers): what tells an empty table
 * column. The parts ask for their own data (so only what is on screen is fetched), with their own options (a Window's
 * row, a list's page and search); this passes those on, listens in, and asks for nothing itself.
 */
export function useWatched(base: PageHost, note: (index: number, value: unknown) => void): PageHost {
  return useMemo<PageHost>(() => ({
    ...base,
    useData: (indexes, options) => {
      const out = base.useData(indexes, options);
      useEffect(() => {
        for (const [index, value] of writtenAnswers(base, indexes, options ?? {}, out.states)) note(index, value);
      });
      return out;
    },
  }), [base, note]);
}

/**
 * A loaded page, drawn as `scope` says (the owner's own view, or as an admin or a member), telling what it found
 * missing: values its data does not have, and table columns left empty. Its Settings are the dashboard's own rows
 * (bot/page/surface.tsx), for the test server.
 */
function Surface({ bot, scope, page, title, view, reload, onFound, server }: {
  bot: Bot; scope: PageScope; page: string; title: string; view: BotPageView; reload: () => void; onFound: (page: string, version: number, fixes: Fix[]) => void;
  /** The server the test channel copies, for an emoji field's picker (kit 4). */
  server?: { name: string; iconUrl?: string | null };
}) {
  const [missing, setMissing] = useState<readonly string[]>([]);
  const reportMissing = useCallback((path: string) => setMissing((old) => (old.includes(path) ? old : [...old, path])), []);
  const renderSettings = useCallback((fields?: readonly string[]) => <PageSettings bot={bot} scope={scope} fields={fields} onSaved={reload} />, [bot, scope, reload]);
  // Looking as someone else, errors say what that person would read, not what the bot told its owner.
  const isOwner = !scope.as || scope.as === "owner";
  const base = usePageSource(bot.id, view, scope, { isOwner, renderSettings, reload, reportMissing, botName: bot.name, botFace: faceOf(bot), server });
  const [answers, setAnswers] = useState<ReadonlyMap<number, unknown>>(() => new Map());
  const note = useCallback((index: number, value: unknown) => setAnswers((old) => (old.has(index) && old.get(index) === value ? old : new Map(old).set(index, value))), []);
  const host = useWatched(base, note);
  const fixes = useMemo<Fix[]>(() => [
    ...missing.map((path): Fix => ({ kind: "field", page: title, label: fieldLabel(view.tree, path) })),
    ...emptyColumns(view.tree, answers).map((label): Fix => ({ kind: "column", page: title, label })),
  ], [missing, answers, view.tree, title]);
  // The things to fix belong to the owner's own view: looking as someone else reports none.
  useEffect(() => {
    if (isOwner) onFound(page, view.version, fixes);
  }, [onFound, isOwner, page, view.version, fixes]);
  return <PageView host={host} />;
}

/**
 * "Add a page", after the page tabs: starts the message to camel-builder for the person to finish. The frame sets it
 * apart from the tabs itself (the push to the end and the line before it), so this is the button alone.
 */
function AddPage({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" onClick={onClick} className={cn("flex h-7 flex-none items-center gap-1 rounded-md px-2 text-[13px] leading-5 font-medium whitespace-nowrap text-muted-foreground hover:bg-white/5 hover:text-dc-strong max-[900px]:h-10", ring)}>
      <Plus aria-hidden className="size-3.5" />
      {t("Add a page")}
    </button>
  );
}

/**
 * Things to fix, in one line above the page: how many, the list under "Details", and a button that asks camel-builder
 * to fix them all. Closed until asked. Where the line has no room, the button goes under it. The owner reads plain
 * words, one line a page for what could not be checked. camel-builder is sent every warning as the checker wrote it.
 */
function FixLine({ bot, fixes, builder, onSent }: { bot: Bot; fixes: readonly Fix[]; builder: Builder; onSent: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const list = useId();
  const ask = useAsk(builder, onSent);
  const lines = fixLines(fixes, bot.name, t);
  return (
    <section aria-label={t("Things to fix")} className="mx-3 mt-3 flex-none rounded-lg border border-warning/35 bg-warning/10 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 pr-[5px] pl-4">
        <button type="button" aria-expanded={open} aria-controls={list} onClick={() => setOpen(!open)} className={cn("flex min-h-[42px] min-w-0 flex-[1_1_auto] items-center gap-3 rounded-md py-[11px] text-left", ring)}>
          <AlertTriangle aria-hidden className="size-[18px] flex-none text-warning" />
          {/* The sentence is never cut: when it and the button do not fit on one line, the button goes under it. */}
          <span className="min-w-0 font-medium text-dc-strong">{fixCount(lines.length, t)}</span>
          <span className="flex flex-none items-center gap-1 text-[13px] leading-5 font-medium text-dc-text">
            {t("Details")}
            <ChevronDown aria-hidden className={cn("size-3.5 transition-transform", open && "rotate-180")} />
          </span>
        </button>
        <Button type="button" variant="blurple" size="sm" className="my-[5px] flex-none" disabled={ask.off} onClick={() => void ask.send(fixAsk(bot.name, fixes, t))}>
          {t("Ask camel-builder to fix")}
        </Button>
      </div>
      {ask.problem ? <p role="alert" className="px-4 pb-2 text-sm text-dc-red-text">{ask.problem}</p> : null}
      <ul id={list} hidden={!open} className="grid max-h-[40vh] gap-1.5 overflow-y-auto border-t border-warning/20 px-4 pt-2.5 pb-3 text-dc-text [scrollbar-width:thin]">
        {lines.map((words, at) => (
          <li key={at} className="relative pl-[30px] break-words before:absolute before:top-2 before:left-[7px] before:size-1 before:rounded-full before:bg-warning">
            {words.page ? <><b className="font-semibold text-dc-strong">{words.page}</b>{" "}</> : null}
            {words.text}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The draft has a problem, so no page of it can be drawn: what happened, a way to have it fixed, and the problem itself. */
function Broken({ bot, details, builder, onSent }: { bot: Bot; details: readonly string[]; builder: Builder; onSent: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const log = useId();
  const ask = useAsk(builder, onSent);
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto p-6">
      <div className="w-full max-w-[420px] text-center">
        <AlertTriangle aria-hidden className="mx-auto size-6 text-warning" />
        <h2 className="mt-3 text-base leading-[22px] font-semibold text-dc-strong">{t("Can't show the dashboard yet.")}</h2>
        <p className="mt-1 text-sm leading-5 text-muted-foreground">{t("The latest change has a problem. camel-builder can fix it.")}</p>
        <Button type="button" variant="blurple" className="mt-4" disabled={ask.off} onClick={() => void ask.send(brokenAsk(bot.name, details, t))}>
          {t("Ask camel-builder to fix")}
        </Button>
        {ask.problem ? <p role="alert" className="mt-2 text-sm text-dc-red-text">{ask.problem}</p> : null}
        {details.length ? (
          <div className="relative mt-2">
            <button type="button" aria-expanded={open} aria-controls={log} onClick={() => setOpen(!open)} className={cn("inline-flex h-8 items-center gap-1 rounded-lg pr-2 pl-2.5 text-[13px] leading-5 font-medium text-dc-text hover:bg-white/5 hover:text-dc-strong", ring)}>
              {t("Details")}
              <ChevronDown aria-hidden className={cn("size-3.5 transition-transform", open && "rotate-180")} />
            </button>
            <pre id={log} hidden={!open} className="absolute inset-x-0 top-[calc(100%+4px)] rounded-lg border bg-card px-3 py-2.5 text-left font-mono text-xs leading-[18px] break-words whitespace-pre-wrap text-dc-text">
              {details.join("\n")}
            </pre>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A bot whose dashboard has no page of its own yet: what pages are, and a way to start one. Nothing knows what would
 * suit a bot, so camel-builder is asked to suggest some.
 */
function StartCard({ bot, builder, onElse, onSent }: { bot: Bot; builder: Builder; onElse: () => void; onSent: () => void }) {
  const { t } = useI18n();
  const ask = useAsk(builder, onSent);
  // The button's own padding with a picture is even; here the picture's side is the tighter one.
  const button = "has-[>svg]:pr-4 has-[>svg]:pl-3 [&_svg]:text-dc-subtle";
  return (
    <section aria-label={t("Add pages")} className="rounded-lg border border-dashed border-input p-4">
      <h2 className="flex items-center gap-2 text-base leading-5 font-semibold text-dc-strong">
        <CamelAvatar className="size-5 flex-none" />
        {t("Add pages to {bot}'s dashboard", { bot: bot.name })}
      </h2>
      <p className="mt-1 text-[13px] leading-[18px] text-muted-foreground">{t("Pages your members and admins open on the web.")}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="button" variant="grey" className={button} disabled={ask.off} onClick={() => void ask.send(suggestAsk(bot.name, t))}>
          <Lightbulb aria-hidden />
          {t("Suggest some pages")}
        </Button>
        <Button type="button" variant="grey" className={button} onClick={onElse}>
          <Pencil aria-hidden />
          {t("Something else")}
        </Button>
      </div>
      {ask.problem ? <p role="alert" className="mt-2 text-sm text-dc-red-text">{ask.problem}</p> : null}
    </section>
  );
}

/**
 * The Dashboard side under the window's top row. `onAddPage` starts a message to camel-builder for the person to
 * finish; `onSent`: a message was sent for them (on phones, the window gives way to the chat).
 */
export function DashboardSide({ bot, me, builder, dash, onAddPage, onSent }: { bot: Bot; me: Me; builder: Builder; dash: Dashboard; onAddPage: () => void; onSent: () => void }) {
  const { t } = useI18n();
  const { shows, pages, shown, view, server, fixes, as, scope } = dash;
  // What would throw away a Settings block's unsaved changes is held back (the window's own guard, test-panel.tsx):
  // another page, the way back to the owner's own view and, on phones, where it gives the window's place to the
  // chat, the start of a message to camel-builder.
  const leave = useUnsavedLeave();
  const phone = usePhone();
  const addPage = phone ? () => leave(onAddPage) : onAddPage;
  if (shows.kind === "broken") return <Broken bot={bot} details={shows.details} builder={builder} onSent={onSent} />;
  if (shows.kind === "failed") return <div className="min-h-0 flex-1 p-4"><LoadError onRetry={dash.retry} /></div>;
  if (shows.kind === "loading" || !pages) return <div className="min-h-0 flex-1 p-4"><PageLoading /></div>;
  // The Settings page a bot gets without writing one is named in the reader's language, as everywhere it is listed.
  const titleOf = (page: BotPageSummary) => (page.generated ? t("Settings") : page.title);
  const open = pages.find((page) => page.id === shown);
  // Whoever the pages are looked at as, the person looking is the bot's owner or one of its editors.
  const viewer = viewAsPerson(as, me, t);
  const face = faceOf(bot);
  // The test server, named as the server it copies. It is only a name here: one server shows no menu.
  const place = { id: server?.copying?.guild ?? "test", name: server?.copying?.name ?? t("Test server"), iconUrl: server?.copying?.iconUrl ?? null };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Things to fix are the builder's own tool: viewing as someone else shows what that person sees. */}
      {fixes.length && as === "owner" ? <FixLine bot={bot} fixes={fixes} builder={builder} onSent={onSent} /> : null}
      <ViewingAsBar as={as} me={me} hides={dash.hides} phone="chat" onBack={() => leave(() => dash.viewAs("owner"))} />
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]">
        <DashboardFrame
          bot={{ name: bot.name, avatarUrl: face.picture, face }}
          pages={pages.map((page) => ({ id: page.id, title: titleOf(page), access: page.access }))}
          page={shown}
          onPage={(page) => (page === shown ? dash.show(page) : leave(() => dash.show(page)))}
          servers={[place]}
          server={place.id}
          viewer={as === "owner" && bot.sharing?.role === "collaborator" ? { ...viewer, role: t("Editor") } : viewer}
          // "Add a page" is the builder's own: viewing as someone else shows what that person sees.
          tabsEnd={as === "owner" ? <AddPage onClick={addPage} /> : undefined}
          note={<p className="flex items-center gap-1.5 text-xs leading-4 text-muted-foreground"><Lock aria-hidden className="size-3 flex-none" />{t("Test data. Only you see this.")}</p>}
          pagesOnTop
        >
          <div className="grid gap-6">
            {/* The start card is the builder's own, so it shows in their own view only. */}
            {shows.start && as === "owner" ? <StartCard bot={bot} builder={builder} onElse={addPage} onSent={onSent} /> : null}
            {/* A new bot with no setting either has the card alone: an empty Settings page under it would ask a second time. */}
            {dash.startAlone ? null
              : !dash.settled ? <PageLoading />
              : !open ? <p className="text-sm text-muted-foreground">{t("Nothing here yet.")}</p>
                : view?.data ? <Surface key={`${as}:${open.id}:${view.data.version}`} bot={bot} scope={scope} page={open.id} title={titleOf(open)} view={view.data} reload={dash.reload} onFound={dash.onFound} server={place} />
                  : view?.error && pageErrorOf(view.error).status !== 400 ? <LoadError onRetry={() => void view.refetch()} />
                    : <PageLoading />}
          </div>
        </DashboardFrame>
      </div>
    </div>
  );
}

/** How many pages one turn's buttons name at most: the rest are a tab away once the dashboard is open. */
const MOST_BUTTONS = 3;

/** One bot's "Open" buttons: the pages named that its draft still has, under the titles it has for them now. */
function BotPages({ bot, pages, working, onOpen }: { bot: string; pages: readonly string[]; working: boolean; onOpen: (bot: string, page: string) => void }) {
  const { t } = useI18n();
  const list = useQuery({ queryKey: draftPages(bot), queryFn: () => api.botPages(bot, DRAFT), enabled: !working, ...QUIET });
  const titled = pages.flatMap((page) => {
    const title = list.data?.find((entry) => entry.id === page)?.title;
    return title ? [{ page, title }] : [];
  });
  return (
    <>
      {titled.slice(0, MOST_BUTTONS).map(({ page, title }) => (
        // A long title never makes the chat scroll sideways: the button shrinks and its words are cut, whole in `title`.
        <Button key={`${bot}:${page}`} type="button" variant="grey" size="sm" title={title} className="max-w-full min-w-0 shrink has-[>svg]:pr-3 has-[>svg]:pl-2.5 [&_svg]:text-dc-subtle" onClick={() => onOpen(bot, page)}>
          <LayoutDashboard aria-hidden />
          <span className="min-w-0 truncate">{t("Open {page}", { page: title })}</span>
        </Button>
      ))}
    </>
  );
}

/**
 * "Open Leaderboard" under camel-builder's reply: the pages its turn changed (turn-pages.ts), each opening the preview
 * window's Dashboard side on that page. A page shows only once the draft's list has it, so a page that was written and
 * then removed, or one the draft can't build, gets no button.
 */
export function OpenPages({ buttons, working, onOpen }: { buttons: readonly PageButton[]; working: boolean; onOpen: (bot: string, page: string) => void }) {
  const bots = [...new Set(buttons.map((button) => button.bot))];
  return (
    <div className="mt-2 mb-0.5 ml-[72px] flex flex-wrap gap-2 pr-4 empty:hidden">
      {bots.map((bot) => <BotPages key={bot} bot={bot} pages={buttons.filter((button) => button.bot === bot).map((button) => button.page)} working={working} onOpen={onOpen} />)}
    </div>
  );
}

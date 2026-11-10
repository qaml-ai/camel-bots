import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChevronDown, Hash, LayoutDashboard, Lightbulb, Lock, Maximize2, Pencil, Plus } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { BotConfigView } from "@shared/bot-config";
import { api, type Bot, type CheckResult, type Me } from "@/api";
import { pageErrorOf, type BotPageView, type PageScope } from "@/api/pages";
import { errorText, keys, usePreviewServer } from "@/api/queries";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n";
import { faceOf } from "@/lib/rail";
import { cn } from "@/lib/utils";
import { ConfigForm } from "../bot/config";
import { DashboardFrame } from "../bot/page/frame";
import type { PageHost } from "../bot/page/host";
import { PageView } from "../bot/page/render";
import { usePageSource } from "../bot/page/use-page";
import { tookDashboardAsk, useDashboardAsk, useTrying } from "./chat-store";
import {
  brokenAsk, changedPages, dashboardShows, emptyColumns, fieldLabel, fixAsk, fixCount, fixList, fixWords, ideaAsk, isGeneratedPage, keepSeen, keepSide,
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
  /** Sends it a message as the person. Rejects when the message could not be sent. */
  send: (text: string) => Promise<void>;
  /** It can't take a message now: still connecting, or in the middle of a turn. */
  busy: boolean;
  working: boolean;
  /** How many times it has changed this bot in the chat so far (turn-pages.ts): it only goes up. */
  changes: number;
}

/**
 * How the draft's pages are asked for, every time (the list, a page, its data, a call, the settings form): with no
 * server. A preview picks its own test server and answers 400 to a request that names one.
 */
const DRAFT: PageScope = { guild: null, preview: true };
const draftPages = (bot: string) => keys.pages(bot, DRAFT.guild, DRAFT.preview);

/** Reads of the draft's pages are asked for by this file alone: never again on their own (each one builds the draft). */
const QUIET = { staleTime: Infinity, refetchOnWindowFocus: false, retry: false } as const;
/** Pages read longer ago than this are read again when the Dashboard side opens. */
const OLD_MS = 30_000;

const PHONE = "(max-width: 900px)";
const watchPhone = (listener: () => void) => {
  const query = globalThis.matchMedia?.(PHONE);
  query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
};
/** The chat's phone layout, where the preview window is over the chat or not shown at all. */
const usePhone = () => useSyncExternalStore(watchPhone, () => globalThis.matchMedia?.(PHONE).matches ?? false, () => false);

/**
 * A bot's preview window: which side it is on, and its dashboard. The draft's pages are read when the Dashboard side
 * is open. On the channel side they are read only to tell whether one changed since the owner last looked, and only
 * once there is something to compare: they opened the dashboard in this browser before, or camel-builder just changed
 * the bot. Nothing is read while it works, apart from the page that is open.
 */
export function useDashboard(bot: Bot, builder: Builder, check: CheckResult | undefined) {
  const { t } = useI18n();
  const client = useQueryClient();
  const { working, changes } = builder;
  const [side, setSideState] = useState<Side>(() => sideOf(bot.id));
  const [picked, setPicked] = useState<string | null>(null);
  const [seen, setSeen] = useState(() => seenOf(bot.id));
  const [touched, setTouched] = useState(false);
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

  // "Open Leaderboard" under a reply: this side, on that page.
  const asked = useDashboardAsk(bot.id);
  useEffect(() => {
    if (!asked) return;
    tookDashboardAsk();
    setPicked(asked);
    setSide("dashboard");
  }, [asked, setSide]);

  // The server the test channel copies, for its name over the pages. The pages themselves are never asked for by server.
  const server = usePreviewServer(bot.id);

  const list = useQuery({
    queryKey: draftPages(bot.id),
    queryFn: () => api.botPages(bot.id, DRAFT),
    enabled: visible && (open || (armed && !working)),
    ...QUIET,
  });
  const pages = list.data;
  const shown = pages?.find((page) => page.id === picked)?.id ?? pages?.[0]?.id ?? null;
  const views = useQueries({
    queries: (pages ?? []).map((page) => ({
      queryKey: keys.page(bot.id, page.id, DRAFT.guild, DRAFT.preview),
      queryFn: () => api.botPage(bot.id, page.id, DRAFT),
      enabled: visible && (open ? page.id === shown || !working : armed && !working),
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

  // Unseen changes: where the pages stand now against where they stood when the owner last had this side open.
  const now = pages ? pageChanges(pages, views.map((entry) => entry.data)) : null;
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
  const lone = pages?.length === 1 && pages[0]!.id === "index" && !!view?.data && isGeneratedPage(view.data.tree);
  const files = useQuery({ queryKey: [...keys.bot(bot.id), "files"], queryFn: () => api.files(bot.id), enabled: open && lone, refetchOnWindowFocus: false });

  const shows: Shows = dashboardShows({
    working,
    check,
    pages: { data: pages, error: list.error ? pageErrorOf(list.error) : null },
    view: { data: view?.data, error: view?.error ? pageErrorOf(view.error) : null },
    files: files.data,
  }, t);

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
    views,
    shown,
    show: setPicked,
    view,
    server: server.data,
    fixes,
    onFound,
    reload,
    retry,
    /** Where "Open full size" goes; null while there is no page to open. */
    fullSize: shows.kind === "pages" && shown ? `/bots/${bot.id}/dashboard?preview=true&page=${shown}` : null,
  };
}
export type Dashboard = ReturnType<typeof useDashboard>;

const ring = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** The window's two sides, in its top row: the test channel and the dashboard. A white dot: a page changed since you looked. */
export function SideSwitch({ channel, side, unseen, onSide }: { channel: string; side: Side; unseen: boolean; onSide: (side: Side) => void }) {
  const { t } = useI18n();
  const face = (value: Side, icon: ReactNode, label: string, dot: boolean) => {
    const on = side === value;
    // The button is the tap area (taller on phones); the pill inside it is what shows, so the keyboard's ring goes around the pill.
    return (
      <button type="button" aria-current={on ? "page" : undefined} onClick={() => onSide(value)} className={cn("group/face flex h-7 min-w-0 items-center rounded-lg outline-none max-[900px]:h-10", value === "dashboard" && "flex-none")}>
        <span
          className={cn(
            "flex h-7 min-w-0 items-center gap-1.5 rounded-lg pr-2.5 pl-2 text-[15px] leading-5 font-semibold max-[900px]:h-8 [&_svg]:size-[18px] [&_svg]:flex-none",
            "group-focus-visible/face:outline-2 group-focus-visible/face:outline-offset-2 group-focus-visible/face:outline-ring",
            on ? "bg-dc-tile text-dc-strong [&_svg]:text-dc-subtle" : "text-muted-foreground group-hover/face:bg-white/5 group-hover/face:text-dc-text",
          )}
        >
          {icon}
          <span className="truncate">{label}</span>
          {dot ? <span role="img" aria-label={t("Changed since you looked")} className="ml-px size-2 flex-none rounded-full bg-white" /> : null}
        </span>
      </button>
    );
  };
  return (
    <nav aria-label={t("Preview")} className="-ml-0.5 flex min-w-0 items-center gap-1">
      {face("channel", <Hash aria-hidden />, channel, false)}
      {face("dashboard", <LayoutDashboard aria-hidden />, t("Dashboard"), unseen)}
    </nav>
  );
}

/** "Open full size", in the window's top row: the page on its own, as the draft. Off while there is no page to open. */
export function FullSize({ href }: { href: string | null }) {
  const { t } = useI18n();
  const look = "grid size-8 flex-none place-items-center rounded-lg text-muted-foreground max-[900px]:hidden";
  const icon = <Maximize2 aria-hidden className="size-5" />;
  if (!href) return <span role="link" aria-disabled="true" aria-label={t("Open full size")} className={cn(look, "opacity-45")}>{icon}</span>;
  return <a href={href} aria-label={t("Open full size")} title={t("Open full size")} className={cn(look, "hover:bg-white/5 hover:text-dc-strong", ring)}>{icon}</a>;
}

/** A button that sends camel-builder a message for the person: one at a time, and it says so when it could not. */
function useAsk(builder: Builder, onSent: () => void) {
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
  return { send, off: builder.busy || sending, problem };
}

function Loading() {
  const { t } = useI18n();
  return <div aria-busy="true" className="grid gap-3"><span className="sr-only">{t("Loading…")}</span><Skeleton className="h-8 w-48" /><Skeleton className="h-24 w-full" /><Skeleton className="h-40 w-full" /></div>;
}

// LoadError, PageSettings and the page's host below are the owner tab's (bot/page/page-tab.tsx), which is being rewritten.
function LoadError({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  return <div role="alert" className="grid justify-items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
    <p>{t("Couldn't load this. Try again")}</p>
    <Button type="button" size="sm" variant="grey" onClick={onRetry}>{t("Retry")}</Button>
  </div>;
}

/** `<Settings>` in a page: the draft's settings form, asked for like its pages. */
function PageSettings({ bot, fields }: { bot: Bot; fields?: readonly string[] }) {
  const { t } = useI18n();
  const query = useQuery({ queryKey: keys.config(bot.id, DRAFT.preview, DRAFT.guild), queryFn: () => api.botConfig(bot.id, DRAFT.preview, DRAFT.guild), refetchOnWindowFocus: false });
  const noop = useCallback(() => {}, []);
  if (query.isError) return <LoadError onRetry={() => void query.refetch()} />;
  if (!query.data) return <div aria-busy="true"><span className="sr-only">{t("Loading…")}</span><Skeleton className="h-24 w-full" /></div>;
  const data: BotConfigView = fields ? { ...query.data, schema: Object.fromEntries(Object.entries(query.data.schema).filter(([key]) => fields.includes(key))) } : query.data;
  return <div className="rounded-lg border bg-card p-4"><ConfigForm bot={bot.id} preview={DRAFT.preview} data={data} onStateChange={noop} /></div>;
}

/**
 * The page's host, noting every answer its parts get as they get it: what tells an empty table column. The parts ask
 * for their own data (so only what is on screen is fetched); this listens in and asks for nothing itself.
 */
function useWatched(base: PageHost, note: (index: number, value: unknown) => void): PageHost {
  return useMemo<PageHost>(() => ({
    ...base,
    useData: (indexes) => {
      const out = base.useData(indexes);
      useEffect(() => {
        for (const [index, state] of out.states) if (state.status === "ready") note(index, state.value);
      });
      return out;
    },
  }), [base, note]);
}

/** A loaded page, drawn, telling what it found missing: values its data does not have, and table columns left empty. */
function Surface({ bot, page, title, view, reload, onFound }: {
  bot: Bot; page: string; title: string; view: BotPageView; reload: () => void; onFound: (page: string, version: number, fixes: Fix[]) => void;
}) {
  const [missing, setMissing] = useState<readonly string[]>([]);
  const reportMissing = useCallback((path: string) => setMissing((old) => (old.includes(path) ? old : [...old, path])), []);
  const renderSettings = useCallback((fields?: readonly string[]) => <PageSettings bot={bot} fields={fields} />, [bot]);
  const base = usePageSource(bot.id, view, DRAFT, { isOwner: true, renderSettings, reload, reportMissing });
  const [answers, setAnswers] = useState<ReadonlyMap<number, unknown>>(() => new Map());
  const note = useCallback((index: number, value: unknown) => setAnswers((old) => (old.has(index) && old.get(index) === value ? old : new Map(old).set(index, value))), []);
  const host = useWatched(base, note);
  const fixes = useMemo<Fix[]>(() => [
    ...missing.map((path): Fix => ({ kind: "field", page: title, label: fieldLabel(view.tree, path) })),
    ...emptyColumns(view.tree, answers).map((label): Fix => ({ kind: "column", page: title, label })),
  ], [missing, answers, view.tree, title]);
  useEffect(() => onFound(page, view.version, fixes), [onFound, page, view.version, fixes]);
  return <PageView host={host} />;
}

/** "Add a page", after the page tabs: starts the message to camel-builder for the person to finish. */
function AddPage({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return (
    <span className="ml-auto flex flex-none items-center gap-3 pl-2">
      <span aria-hidden className="h-4 w-px bg-input" />
      <button type="button" onClick={onClick} className={cn("flex h-7 items-center gap-1 rounded-md px-2 text-[13px] leading-5 font-medium whitespace-nowrap text-muted-foreground hover:bg-white/5 hover:text-dc-strong max-[900px]:h-10", ring)}>
        <Plus aria-hidden className="size-3.5" />
        {t("Add a page")}
      </button>
    </span>
  );
}

/**
 * Things to fix, in one line above the page: how many, the list under "Details", and a button that asks camel-builder
 * to fix them all. Closed until asked. Where the line has no room, the button goes under it.
 */
function FixLine({ bot, fixes, builder, onSent }: { bot: Bot; fixes: readonly Fix[]; builder: Builder; onSent: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const list = useId();
  const ask = useAsk(builder, onSent);
  return (
    <section aria-label={t("Things to fix")} className="mx-3 mt-3 flex-none rounded-lg border border-[#4a3a12] bg-[#16110a] text-sm">
      <div className="flex flex-wrap items-center gap-x-3 pr-[5px] pl-4">
        <button type="button" aria-expanded={open} aria-controls={list} onClick={() => setOpen(!open)} className={cn("flex h-[42px] min-w-0 flex-[1_1_260px] items-center gap-3 rounded-md text-left", ring)}>
          <AlertTriangle aria-hidden className="size-[18px] flex-none text-warning" />
          <span className="min-w-0 truncate font-medium text-dc-strong">{fixCount(fixes.length, t)}</span>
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
      <ul id={list} hidden={!open} className="grid max-h-[40vh] gap-1.5 overflow-y-auto border-t border-[rgb(240_178_50/0.16)] px-4 pt-2.5 pb-3 text-dc-text [scrollbar-width:thin]">
        {fixes.map((fix, at) => {
          const words = fixWords(fix, bot.name, t);
          return (
            <li key={at} className="relative pl-[30px] break-words before:absolute before:top-2 before:left-[7px] before:size-1 before:rounded-full before:bg-warning">
              {words.page ? <><b className="font-semibold text-dc-strong">{words.page}</b>{" "}</> : null}
              {words.text}
            </li>
          );
        })}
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
 * A bot whose dashboard has no page of its own yet: what pages are, and a way to start one. `ideas`: pages that would
 * suit this bot, one button each. With none, camel-builder is asked to suggest some.
 */
export function StartCard({ bot, ideas, builder, onElse, onSent }: { bot: Bot; ideas: readonly string[]; builder: Builder; onElse: () => void; onSent: () => void }) {
  const { t } = useI18n();
  const ask = useAsk(builder, onSent);
  // The button's own padding with a picture is even; here the picture's side is the tighter one.
  const button = "has-[>svg]:pr-4 has-[>svg]:pl-3 [&_svg]:text-dc-subtle";
  return (
    <section aria-label={t("Add pages")} className="rounded-lg border border-dashed border-[#3f4147] p-4">
      <h2 className="flex items-center gap-2 text-base leading-5 font-semibold text-dc-strong">
        <CamelAvatar className="size-5 flex-none" />
        {t("Add pages to {bot}'s dashboard", { bot: bot.name })}
      </h2>
      <p className="mt-1 text-[13px] leading-[18px] text-muted-foreground">{t("Pages your members and admins open on the web. Pick one to start.")}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        {ideas.map((idea) => (
          <Button key={idea} type="button" variant="grey" className={button} disabled={ask.off} onClick={() => void ask.send(ideaAsk(bot.name, idea, t))}>
            <Plus aria-hidden />
            {idea}
          </Button>
        ))}
        {ideas.length ? null : (
          <Button type="button" variant="grey" className={button} disabled={ask.off} onClick={() => void ask.send(suggestAsk(bot.name, t))}>
            <Lightbulb aria-hidden />
            {t("Suggest some pages")}
          </Button>
        )}
        <Button type="button" variant="grey" className={button} onClick={onElse}>
          <Pencil aria-hidden />
          {t("Something else")}
        </Button>
      </div>
      {ask.problem ? <p role="alert" className="mt-2 text-sm text-dc-red-text">{ask.problem}</p> : null}
    </section>
  );
}

/** Page ideas for the start card. None yet: nothing knows what would suit a bot, so the card asks camel-builder. */
const NO_IDEAS: readonly string[] = [];

/**
 * The Dashboard side under the window's top row. `onAddPage` starts a message to camel-builder for the person to
 * finish; `onSent`: a message was sent for them (on phones, the window gives way to the chat).
 */
export function DashboardSide({ bot, me, builder, dash, onAddPage, onSent }: { bot: Bot; me: Me; builder: Builder; dash: Dashboard; onAddPage: () => void; onSent: () => void }) {
  const { t } = useI18n();
  const { shows, pages, views, shown, view, server, fixes } = dash;
  if (shows.kind === "broken") return <Broken bot={bot} details={shows.details} builder={builder} onSent={onSent} />;
  if (shows.kind === "failed") return <div className="min-h-0 flex-1 p-4"><LoadError onRetry={dash.retry} /></div>;
  if (shows.kind === "loading" || !pages) return <div className="min-h-0 flex-1 p-4"><Loading /></div>;
  const title = pages.find((page) => page.id === shown)?.title ?? "";
  // The test server, named as the server it copies. It is only a name here: one server shows no menu.
  const place = { id: server?.copying?.guild ?? "test", name: server?.copying?.name ?? t("Test server"), iconUrl: server?.copying?.iconUrl ?? null };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {fixes.length ? <FixLine bot={bot} fixes={fixes} builder={builder} onSent={onSent} /> : null}
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]">
        <DashboardFrame
          bot={{ name: bot.name, avatarUrl: faceOf(bot).picture }}
          pages={pages.map((page, at) => ({ id: page.id, title: page.title, access: views[at]?.data?.tree.access }))}
          page={shown}
          onPage={dash.show}
          servers={[place]}
          server={place.id}
          viewer={{ name: me.name, avatarUrl: me.avatarUrl ?? null, role: bot.sharing?.role === "collaborator" ? t("Editor") : t("Owner") }}
          tabsEnd={<AddPage onClick={onAddPage} />}
          note={<p className="flex items-center gap-1.5 text-xs leading-4 text-muted-foreground"><Lock aria-hidden className="size-3 flex-none" />{t("Test data. Only you see this.")}</p>}
        >
          <div className="grid gap-6">
            {shows.start ? <StartCard bot={bot} ideas={NO_IDEAS} builder={builder} onElse={onAddPage} onSent={onSent} /> : null}
            {view?.data && shown ? <Surface key={`${shown}:${view.data.version}`} bot={bot} page={shown} title={title} view={view.data} reload={dash.reload} onFound={dash.onFound} />
              : view?.error && pageErrorOf(view.error).status !== 400 ? <LoadError onRetry={() => void view.refetch()} />
                : <Loading />}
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
        <Button key={`${bot}:${page}`} type="button" variant="grey" size="sm" className="has-[>svg]:pr-3 has-[>svg]:pl-2.5 [&_svg]:text-dc-subtle" onClick={() => onOpen(bot, page)}>
          <LayoutDashboard aria-hidden />
          {t("Open {page}", { page: title })}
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

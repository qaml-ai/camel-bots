import { Component, createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { ChevronRight, CircleAlert, Inbox, RefreshCw, Search, Siren, TriangleAlert } from "lucide-react";
import { Tabs as TabsPrimitive } from "radix-ui";
import { isPageNode, PAGE_KIT, PAGE_LIMITS, PAGE_MISSING_TEXT, resolvePath, resolveProp, resolveProps, resolveValue, type PageFormat, type PageNode, type PageProp, type PageResolver, type PageValue } from "@shared/pages";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { reloadTab, tabCanReload } from "@/lib/reload-tab";
import { cn } from "@/lib/utils";
import { ActionButton, BTN, ErrorDetails, FormBlock, formButtons, GREY } from "./actions";
import { DiscordLinkView, PersonView, TagView } from "./cells";
import { ChartView } from "./chart";
import { ControlsBar, controlsOf, firstState, listArgs, narrowed, Pager, SearchTimer, settle, useListState, withChoices, type Answer, type ListControls } from "./controls";
import { formatPageValue, imageUrl, isSomething, keyPath, knownZone, numberFormat, pageDate, plain } from "./format";
import { dataIndexes, dataIndexOf, describeValue, errorHeadline, fetchArgs, isVersionChanged, PageHostProvider, refusalOf, useFetchRow, usePageHost, WindowRowContext, type DataState, type ListState, type PageHost } from "./host";
import { Chevron, endButtons, FactsContext, Flow, isFact, isQuote, isSpoiler, LitRowContext, MessageBlock, messageLength, MessageRow, MetaLine, OpenHidden, PlainRow, rowLines, rowParts, rowShape, shapeClasses, textParts, YouTag, type RowShape } from "./message";
import { ProgressCell, ProgressLoading, ProgressView, textOf, unitOf, withUnit } from "./progress";
import { useRoom } from "./room";
import { isCondition, useShown } from "./shown";
/* ---- Kit 3: charts, fold, icons, message */
import { DiscordMessage, messageShape } from "./discord-message";
import { zoneWords } from "./field-date";
import { DiscordModal, ModalLoading, modalShape } from "./modal";
import { isLiveLine, LiveArgsContext } from "./form-preview";
import { PictureLinksScope, PicturesScope, usePictureLinks, usePictureSrc } from "./pictures";
import { Spoiler } from "./markdown-view";
import { DonutView } from "./donut";
import { Fold } from "./fold";
import { PageIcon, pageIconOf } from "./icons";
import { MentionsContext, MentionsScope, useMentions } from "./mentions";
import type { PageMentions, PagePictureLinks } from "@/api/pages";
import { isCut, Tip } from "./tip";
import { UnsavedGuarded, useUnsavedGuard } from "./unsaved-guard";
import { openerOf, RowWindow, useWindows, WindowLevelContext, windowLayout, windowsAfterClose, windowsAfterOpen, windowsAfterRows, windowsOf, WindowsContext, type Windows } from "./window";
/* ---- Kit 4: switch, reorder, role pills, markdown, tab counts */
import { ChannelMentions, channelWords, Markdown, MarkdownLine, RoleMentions, roleWords, wordsOfMarkdown } from "./markdown-view";
import { isControl } from "./message";
import { LiveLine, reorderSpec, useReorder, type Reorder } from "./reorder";
import { SwitchRow, SwitchView } from "./switch";

/**
 * The page renderer (docs/design/pages.md §4 and §7, and Kit 2): one trusted component per node type, in a fixed
 * switch. An unknown type renders nothing and logs. Every bot string is a React text child or an alt/aria attribute: no
 * HTML, no markdown, and no `style` or `className` from the tree. The only links are into Discord, made here from ids.
 *
 * The look is the dashboard block in index.css (`dash-*`). It lays out by the width the page has (a container),
 * never the window's: the same page is right in the full-size dashboard, the chat's preview window and on a phone.
 * A row and a table take their wide shapes from the card they are in.
 */

/** The row inside a List's or Table's template; null outside one. */
type Scope = { row: unknown } | null;
const NO_DATA: readonly unknown[] = [];

/**
 * Where a block sits. On the page, a table, list, chart or form is its own card. In a section's card it lies flush,
 * with no second border. In a list row or a table cell it is small and bare. In a row's window it is a part of the
 * window (no card in a card), in the window's footer a button among others, in an info box a line of it, and as a
 * fact's value the value under its label.
 */
type Place = "page" | "card" | "row" | "window" | "foot" | "info" | "fact";
const PlaceContext = createContext<Place>("page");
/** What lies flush in a card, edge to edge. Everything else gets the card's padding. */
const FLUSH: ReadonlySet<string> = new Set(["Table", "List", "Chart", "Form"]);
/** What draws its own tiles or cards, so a section holding one is a heading over them, not a card around them. */
const OWN_CARDS: ReadonlySet<string> = new Set(["Stat", "Section", "Tabs", "Settings"]);
/** Kit 4: a Switch is a Settings row where a block sits (the page, a card, a window), and the switch alone in a row. */
const switchPlace = (place: Place) => (place === "page" || place === "card" || place === "window" ? "setting" as const : "row" as const);
/**
 * Kit 4: Switches that follow each other, as one card of rows (spec 3), as Discord's settings lists are. On the page
 * they are a card of their own; in a section's card they lie flush in it, edge to edge (CardBlocks); inside a card's
 * padding and in a row's window they are rows with no card around them.
 */
function SwitchRows({ place, children }: { place: Place; children: ReactNode }) {
  if (place === "page") return <div className="dash-card dash-switches"><PlaceContext.Provider value="card">{children}</PlaceContext.Provider></div>;
  return <div className="dash-switches is-bare">{children}</div>;
}

/**
 * The kit this renderer draws (docs/design/pages.md, Kit 2). A tree that needs a newer one asks for a reload. It draws
 * kit 5's parts (a Form's `Submit`, a window opened over a window: `opensOver`).
 */
export const KIT = PAGE_KIT;

export function PageView({ host }: { host: PageHost }) {
  // The tips' provider is the page's own, so they work wherever a page is drawn. They wait as long as the app's.
  return <TooltipProvider delayDuration={300}><PageHostProvider value={host}><PageBoundary><PageRoot /></PageBoundary></PageHostProvider></TooltipProvider>;
}

/** A window as it was opened: its id, a copy of its row, the row's button, its key (`at`), and the list it came from. */
interface Opened { id: string; row: unknown; from: HTMLElement | null; at: number; mentions?: PageMentions; source?: unknown; pictures?: PagePictureLinks }

/**
 * The page and its Windows, for a copy of the row each was opened from. `at`, a count of openings, is the window's
 * key: each opening is a window of its own. It is not a row's key: the window keeps its copy of the row whatever its
 * list does under it. Kit 5 (spec 2): one opened from the page is the only one; one opened from a list in it
 * (`opensOver`) opens over it, which stays as it was under it (`windowsAfterOpen`); closing one closes it, and any over it.
 */
function PageRoot() {
  const host = usePageHost();
  const windows = useMemo(() => windowsOf(host.tree.root), [host.tree]);
  const [open, setOpen] = useState<Opened[]>([]);
  const made = useRef(0);
  const api = useMemo<Windows>(() => ({
    has: id => windows.has(id),
    open: (id, row, from, mentions, over = false, more = {}) => setOpen(old => windowsAfterOpen(old, { id, row, from, at: ++made.current, mentions, ...more }, over)),
    // Kit 5, round 3: a window's row follows its list (by its `id`), so its head says what its own save changed.
    follow: (source, rows, pictures) => setOpen(old => { const next = windowsAfterRows(old, source, rows, pictures); return next === old ? old : [...next]; }),
  }), [windows]);
  const shown = open.flatMap(opened => { const node = windows.get(opened.id); return node ? [{ opened, node }] : []; });
  // Kit 3: a page's Messages beyond its budget draw folded (MESSAGE_BUDGET), ranked once from the tree.
  const ranks = useMemo(() => rankMessages(host.tree.root), [host.tree]);
  // Kit 4: a page's markdown Texts beyond theirs draw as one line (MARKDOWN_BUDGET).
  const markdownRanks = useMemo(() => rankMessages(host.tree.root, isMarkdownText), [host.tree]);
  return <WindowsContext.Provider value={api}><MessageRanksContext.Provider value={ranks}><MarkdownRanksContext.Provider value={markdownRanks}>
    {/* Kit 4: the hidden line a list put in order by hand speaks through (reorder.tsx). A row's window has its own. */}
    <LiveLine><NodeView node={host.tree.root} scope={null} /></LiveLine>
    {/* The window's Messages that read its row get the names its list was answered with. Kit 5: one over another
        has an arrow back to it, and the one under it is not seen on a computer meanwhile. */}
    {shown.map(({ opened, node }, index) => <WindowLevelContext.Provider key={opened.at} value={index + 1}>
      <MentionsContext.Provider value={opened.mentions ?? {}}><PictureLinksScope links={opened.pictures}>
        <WindowView node={node} row={opened.row} from={opened.from} back={index ? windowTitle(shown[index - 1]!.node, host.config) : undefined} under={index < shown.length - 1}
          onClose={() => setOpen(old => windowsAfterClose(old, old.findIndex(one => one.at === opened.at)))} />
      </PictureLinksScope></MentionsContext.Provider>
    </WindowLevelContext.Provider>)}
  </MarkdownRanksContext.Provider></MessageRanksContext.Provider></WindowsContext.Provider>;
}

/**
 * A crash inside the page (docs/design/pages.md, Kit 2; spec 1.3): the page's own "Couldn't load this. Try again."
 * with Reload, told to the server the app's usual way. The rest of the app stays up.
 */
class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) {
    console.error(error);
    void Promise.all([import("@/lib/app-start"), import("@/api")]).then(([{ tellPageError }, { api }]) => tellPageError(error, api.appError)).catch(() => {});
  }
  render() { return this.state.failed ? <PageFailed reset={() => this.setState({ failed: false })} /> : this.props.children; }
}
function PageFailed({ reset }: { reset: () => void }) {
  const host = usePageHost();
  const { t } = host;
  return <div className="dash-page"><div className="dash-card"><div role="alert" className="dash-empty is-error">
    <span className="dash-empty-icon"><CircleAlert aria-hidden="true" /></span>
    <p className="dash-empty-title">{t("Couldn't load this. Try again.")}</p>
    <Button type="button" variant="grey" className={cn(BTN, GREY)} onClick={() => { if (host.reload) { host.reload(); reset(); } else reloadTab(); }}>
      <RefreshCw aria-hidden="true" />{t("Reload")}
    </Button>
  </div></div></div>;
}

/**
 * A tree this tab is too old for: one line above the page, and Reload loads the tab again (not only the page). Where
 * no reload can help (the Discord Activity, lib/reload-tab.ts), a card asking them to close it and open it again.
 */
function ReloadLine() {
  const { t } = usePageHost();
  if (!tabCanReload()) {
    return <div role="status" className="dash-card dash-updated"><div className="dash-empty">
      <span className="dash-empty-icon"><RefreshCw aria-hidden="true" /></span>
      <p className="dash-empty-title">{t("This screen was updated")}</p>
      <p className="dash-empty-note">{t("Close it and open it again to see the newest version.")}</p>
    </div></div>;
  }
  return <div role="status" className="dash-reload">
    <p className="dash-reload-text">{t("This page has parts this tab can't show yet. Reload the page.")}</p>
    <Button type="button" size="sm" variant="grey" className={cn(BTN, GREY)} onClick={reloadTab}>{t("Reload")}</Button>
  </div>;
}

/** A tile's line in full, while it is cut short. */
const whole = (main: string) => (line: HTMLElement) => isCut(line) ? { main } : null;
/** The same for words on up to two lines: cut at the end of the second. */
const wholeTall = (main: string) => (line: HTMLElement) => (isCut(line) || line.scrollHeight > line.clientHeight + 1 ? { main } : null);

function NodeView({ node, scope }: { node: PageNode; scope: Scope }) {
  const host = usePageHost();
  // A list with a search, filters or pages fetches by what a person set (controls.tsx), so it does its own loading.
  if ((node.t === "List" || node.t === "Table") && controlsOf(resolveProps(node, { data: NO_DATA, config: host.config, row: scope?.row }))) return <ControlledList node={node} scope={scope} />;
  const indexes = dataIndexes(node);
  return indexes.length ? <Bound node={node} scope={scope} indexes={indexes} /> : <Ready node={node} scope={scope} data={NO_DATA} />;
}

/** A node that reads data: our skeleton until it is in, an inline error if a fetch failed, else the node. */
function Bound({ node, scope, indexes }: { node: PageNode; scope: Scope; indexes: number[] }) {
  const host = usePageHost();
  // Kit 5: a live Text or Tag in a Form asks with what the form would send (form-preview.tsx), keeping its last
  // answer on screen while the next one comes.
  const live = useContext(LiveArgsContext);
  const row = useFetchRow();
  const { states, retry } = host.useData(indexes, live && isLiveLine(node) ? { ...row, args: new Map(indexes.map(index => [index, live])), keep: true } : row);
  const failed = indexes.map(index => states.get(index)).find((state): state is Extract<DataState, { status: "error" }> => state?.status === "error");
  if (failed) return <DataError node={node} error={failed.error} retry={retry} />;
  if (indexes.some(index => states.get(index)?.status !== "ready")) return <Loading node={node} />;
  const data: unknown[] = [];
  for (const index of indexes) data[index] = (states.get(index) as Extract<DataState, { status: "ready" }>).value;
  // Kit 3: the names the server sent with these answers, for a Message's mentions here or in its rows.
  // Kit 5: and the signed links for the server's pictures in them (pictures.tsx).
  return <MentionsScope states={states} indexes={indexes}><PicturesScope states={states} indexes={indexes}><Ready node={node} scope={scope} data={data} /></PicturesScope></MentionsScope>;
}

/** A card around a block that stands by itself on the page; nothing around it anywhere else. */
const carded = (place: Place, block: ReactNode) => (place === "page" ? <div className="dash-card">{block}</div> : block);
/** The card's padding around a stand-in for a block that would have lain flush in the card. */
const padded = (place: Place, node: PageNode, block: ReactNode) => (place === "card" && FLUSH.has(node.t) ? <div className="dash-card-body">{block}</div> : block);
const Skel = ({ width, height, className }: { width: number | string; height: number; className?: string }) => <span className={cn("dash-skel", className)} style={{ width, height }} />;

/**
 * A chart by itself on the page is a card with the chart's name as its heading. The heading stays whatever is inside:
 * the chart, nothing yet, an error or the loading shape. What is inside draws as "in a card", so never a second card.
 */
function ChartCard({ label, children }: { label?: string; children: ReactNode }) {
  const place = useContext(PlaceContext);
  if (place !== "page") return <>{children}</>;
  return <div className="dash-card">
    {label ? <div className="dash-card-head"><h3 className="dash-card-title">{label}</h3></div> : null}
    <PlaceContext.Provider value="card">{children}</PlaceContext.Provider>
  </div>;
}

/** What a node's props say before its data is in: the words written into the page and the settings. */
function usePropsSoFar(node: PageNode): Record<string, unknown> {
  return resolveProps(node, { data: NO_DATA, config: usePageHost().config, row: undefined });
}

const LOADING_WIDTHS = [152, 128, 144] as const;

/**
 * A table that is loading: its heading strip and one-line rows, each with a shape at the right for every number
 * column, at every width (a table is a table on a phone too, and scrolls sideways). A table of people has the picture
 * at the start of each row. As many rows as the table's `limit`, five at most.
 */
function TableLoading({ node, words }: { node: PageNode; words: ReactNode }) {
  const place = useContext(PlaceContext);
  const props = usePropsSoFar(node);
  const columns = columnsOf(props.columns);
  const numbered = props.numbered === true;
  const people = isPeople(columns, useOpens(props));
  const ends = columns.filter(column => column.align === "end");
  const rows = Math.min(5, limitOf(props.limit));
  const rank = numbered ? <Skel width={12} height={14} className="dash-skel-rank" /> : null;
  const room = useRef<HTMLDivElement>(null);
  useRoom(room);
  return carded(place, <div ref={room} className={cn("dash-table-loading", people && "is-people")} aria-busy="true">
    {words}
    <div className="dash-skel-head">
      {numbered ? <Skel width={12} height={10} className="dash-skel-rank" /> : null}
      <Skel width={48} height={10} />
      <span className="dash-skel-ends">{ends.map(column => <span key={column.key} className="dash-skel-end"><Skel width={40} height={10} /></span>)}</span>
    </div>
    {Array.from({ length: rows }, (_, index) => <div key={index} className="dash-skel-row">
      <div className="dash-skel-line">
        {rank}
        {people ? <Skel width={32} height={32} className="dash-skel-face" /> : null}
        <Skel width={LOADING_WIDTHS[index % 3]!} height={14} />
        <span className="dash-skel-ends">{ends.map(column => <span key={column.key} className="dash-skel-end"><Skel width={40} height={14} /></span>)}</span>
      </div>
    </div>)}
  </div>);
}

/** A loading row's line of words (20px), or of small print (16px), in the place its row's real line takes (index.css). */
const SkelLine = ({ width, small }: { width: number | string; small?: boolean }) => <span className={cn("dash-skel-words", small && "is-small")}><Skel width={width} height={small ? 10 : 14} className="my-[3px]" /></span>;
const LONG_WIDTHS = ["72%", "56%", "64%"] as const;

/**
 * A List's first load (C11): three still rows, the picture (when its rows start with a person) and lines of words
 * only. No blocks for a tag or buttons, no pulse. Not ten: these lists are short far more often than full. Each row
 * is drawn as its real row is, with the lines its template will have (`rowLines`), so it is as tall as the rows that
 * come: a message's 16px around its name, its words and its small print, not two bars in a 56px row.
 */
function ListLoading({ node, words, cards }: { node: PageNode; words?: ReactNode; cards?: 2 | 3 | 4 }) {
  const lines = rowLines(node.row);
  const room = useRef<HTMLDivElement>(null);
  useRoom(room);
  return <div ref={room} className={cn("dash-list", cards && `dash-cards dash-cards-${cards}`)} aria-busy="true">
    {words}
    {LOADING_WIDTHS.map((width, index) => lines.person
      ? <div key={width} className={cn("dash-item dash-msg is-loading", !lines.quote && "is-short")}>
        <div className="dash-msg-pic"><span className="dash-skel dash-skel-pic" /></div>
        <div className="dash-msg-body">
          <div className="dash-msg-head"><Skel width={Math.round(width * 0.6)} height={14} className="my-[3px]" /></div>
          {lines.words ? <SkelLine width={LONG_WIDTHS[index]!} /> : null}
          {lines.small ? <SkelLine width={Math.round(width * 1.4)} small /> : null}
        </div>
      </div>
      : <div key={width} className="dash-item is-loading">
        <div className="dash-row">
          <SkelLine width={width} />
          {lines.words ? <SkelLine width={LONG_WIDTHS[index]!} /> : null}
          {lines.small ? <SkelLine width={Math.round(width * 1.4)} small /> : null}
        </div>
      </div>)}
  </div>;
}

/** Quiet blocks in the shape of what is coming, so nothing on the page moves when it comes. */
function Loading({ node }: { node: PageNode }) {
  const { t } = usePageHost();
  const place = useContext(PlaceContext);
  const props = usePropsSoFar(node);
  const words = <p className="sr-only">{t("Loading…")}</p>;
  const cards = useContext(ListColumnsContext);
  // Kit 3: a Progress (progress.tsx). Read as a plain name until the tree's types have it.
  if ((node.t as string) === "Progress") return <ProgressLoading card={place === "page"} words={words} />;
  // Kit 3: a message's picture and lines; a closed fold's head.
  if (isMessageNode(node)) return messageCard(place, <div className="dash-dcm is-loading" aria-busy="true">
    {words}<span className="dash-skel dash-dcm-pic" /><span className="dash-skel-lines"><Skel width={120} height={14} className="my-[4px]" /><Skel width={280} height={14} className="my-[4px]" /><Skel width={200} height={14} className="my-[4px]" /></span>
  </div>);
  if ((node.t as string) === "Modal") return <div aria-busy="true">{words}<ModalLoading /></div>;
  if (isFold(node)) return <div className={cn("dash-fold is-loading", place === "row" ? "is-bare" : "is-boxed")} aria-busy="true">{words}<div className="dash-fold-head"><span className="dash-fold-words"><Skel width={160} height={14} className="my-[3px]" /></span></div></div>;
  if (node.t === "Chart" && props.kind === "donut") return <ChartCard label={asText(props.label)}><div className="dash-donut is-loading" aria-busy="true">
    {words}<div className="dash-donut-ring"><span className="dash-skel dash-skel-ring" /></div>
    <div className="dash-donut-legend">{LOADING_WIDTHS.map(width => <Skel key={width} width={Math.round(width * 0.8)} height={14} className="my-[5px]" />)}</div>
  </div></ChartCard>;
  if (node.t === "List" && (cardColumnsOf(node) ?? cards)) return <ListLoading node={node} words={words} cards={cardColumnsOf(node) ?? cards} />;
  // Kit 4: a Switch's row with its words (they are the page's own, or a setting), and a switch's grey shape.
  if (node.t === "Switch") {
    const shape = <span className="dash-skel dash-switch-skel" />;
    if (switchPlace(place) === "row") return <span className="dash-switch-alone" aria-busy="true">{words}{shape}</span>;
    const label = asText(props.label), hint = asText(props.hint);
    return <SwitchRow label={label ?? <Skel width={160} height={14} className="my-[3px]" />} hint={hint} busy>{shape}{words}</SwitchRow>;
  }
  switch (node.t) {
    case "Stat": {
      // A tile with a small line under its number is taller. One read from data counts as there until it says otherwise.
      const hint = node.p?.hint;
      const small = hint !== undefined && ("data" in hint || "row" in hint || Boolean(asText(props.hint)));
      return <div className="dash-stat is-loading" aria-busy="true"><Skel width={72} height={14} /><Skel width={56} height={24} />{small ? <Skel width={64} height={10} /> : null}{words}</div>;
    }
    case "Table": return <TableLoading node={node} words={words} />;
    case "List": return carded(place, <ListLoading node={node} words={words} />);
    case "Chart": return <ChartCard label={asText(props.label)}><div className="dash-chart" aria-busy="true">
      {words}
      <span className="dash-skel dash-skel-chart" />
      {/* More than one thing drawn: the line of names under the chart. */}
      {Array.isArray(props.y) && props.y.length > 1 ? <Skel width={120} height={10} className="dash-skel-legend" /> : null}
    </div></ChartCard>;
    case "Text": return <div aria-busy="true">{words}<Skel width={160} height={14} className="my-[3px]" /></div>;
    case "Button": return <div aria-busy="true">{words}<Skel width={96} height={32} /></div>;
    case "Person": return <div aria-busy="true" className="dash-person">{words}<span className="dash-skel dash-skel-pic is-small" /><Skel width={96} height={14} /></div>;
    case "Tag": return <div aria-busy="true">{words}<Skel width={56} height={20} className="dash-skel-tag" /></div>;
    case "DiscordLink": return <div aria-busy="true">{words}<Skel width={88} height={14} className="my-[3px]" /></div>;
    default: return padded(place, node, <div aria-busy="true">{words}<Skel width="100%" height={40} /></div>);
  }
}

type Failure = { status: number; code: string; message: string; runId?: string; retryAfterMs?: number };
/** What the owner reads one layer down about a failure: the bot's message and the run. Never a refusal's words twice. */
const detailOf = (error: Failure, host: PageHost) => (refusalOf(error) === null && host.isOwner && error.message ? `${error.message}${error.runId ? ` · ${host.t("Run {runId}", { runId: error.runId })}` : ""}` : "");

function DataError({ node, error, retry }: { node: PageNode; error: Failure; retry: () => void }) {
  const host = usePageHost();
  const { t } = host;
  const place = useContext(PlaceContext);
  const text = errorHeadline(error, t);
  // The owner's detail is for a crash. A refusal's words are the sentence itself.
  const detail = detailOf(error, host);
  // Sized by where it sits, like every dashboard button: 36px on a page or in a card, 32px in a row.
  const size = place === "row" ? "sm" : "default";
  const again = isVersionChanged(error) && host.reload ? <Button type="button" size={size} variant="grey" className={cn(BTN, GREY)} onClick={host.reload}><RefreshCw aria-hidden="true" />{t("Reload")}</Button>
    : error.status === 403 ? null : <Button type="button" size={size} variant="grey" className={cn(BTN, GREY)} onClick={retry}>{t("Retry")}</Button>;
  const label = asText(usePropsSoFar(node).label);
  // In place of a table, list or chart: the block's own space, as an empty one would have. Anything else: one line.
  if (place !== "row" && (node.t === "Table" || node.t === "List" || node.t === "Chart")) {
    const block = <div role="alert" className={cn("dash-empty is-error", node.t === "Chart" && "is-chart")}>
      <span className="dash-empty-icon"><CircleAlert aria-hidden="true" /></span>
      <p className="dash-empty-title">{text}</p>
      {again}
      {detail ? <ErrorDetails text={detail} /> : null}
    </div>;
    // A chart keeps its card and its heading, so two failed blocks never look the same.
    return node.t === "Chart" ? <ChartCard label={label}>{block}</ChartCard> : carded(place, block);
  }
  return padded(place, node, <div role="alert" className="dash-notice">
    <CircleAlert aria-hidden="true" />
    <div className="dash-notice-text">
      <p className="dash-notice-title">{text}</p>
    </div>
    {again}
    {detail ? <ErrorDetails text={detail} /> : null}
  </div>);
}

/** What a value reads that isn't there: a data or row field (not a setting, which a bot may leave unset). `when` is not asked. */
export function missingFields(node: PageNode, at: PageResolver, host: PageHost): string[] {
  const out: string[] = [];
  const check = (value: PageValue) => { if (("data" in value || "row" in value) && resolveValue(value, at) === undefined) out.push(describeValue(value, host.tree)); };
  for (const [name, prop] of Object.entries(node.p ?? {})) if (!("args" in prop) && name !== "of" && !isCondition(name)) check(prop);
  for (const child of node.c ?? []) if (!isPageNode(child)) check(child);
  return out;
}

const SIZE = { sm: "text-xs", md: "text-sm", lg: "text-base font-semibold text-dc-strong" } as const;
const TONE = { default: "", muted: "text-muted-foreground", success: "text-dc-green-text", warning: "text-warning", danger: "text-dc-red-soft" } as const;

const asText = (value: unknown) => (value === undefined || value === null ? undefined : plain(value));
/** The formats this renderer draws. Kit 4 adds markdown, and role and channel mentions, on Texts and columns. */
const FORMATS: readonly PageFormat[] = ["number", "percent", "date", "datetime", "relative", "duration", "user", "markdown", "role", "channel"];
const pick = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined => allowed.find(option => option === value);
const rowsOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const limitOf = (value: unknown) => Math.min(PAGE_LIMITS.rows, Math.max(1, typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : PAGE_LIMITS.rowsDefault));
/**
 * How many rows a List or Table shows: its `limit`, else 50. Kit 4 (code review finding 1): one put in order by hand
 * (`reorder`, which the compiler refuses with `limit`) shows up to 200, so its handles can move every row; past that it
 * has none (`reorderSpec` with the answer's whole count).
 */
const rowsShown = (node: PageNode, props: Record<string, unknown>) => (node.p?.reorder !== undefined && node.p?.limit === undefined && typeof props.reorder === "string" ? PAGE_LIMITS.rows : limitOf(props.limit));
const kidsOf = (node: PageNode): PageNode[] => (node.c ?? []).filter(isPageNode);
/** Kit 5: `disabled={!row.x}` (`disabledUnless`): faded while the value is nothing. The method still checks. */
const offUnless = (node: PageNode, props: Record<string, unknown>) => node.p?.disabledUnless !== undefined && !isSomething(props.disabledUnless);
/**
 * Kit 5: `highlight="isMe"` on a List or Table names a field of the row: a row where it is true is drawn highlighted
 * (the viewer's own on a leaderboard). null when the page names none.
 */
const highlightOf = (props: Record<string, unknown>) => (typeof props.highlight === "string" && props.highlight ? keyPath(props.highlight) : null);
const isLit = (path: ReturnType<typeof highlightOf>, row: unknown) => path !== null && resolvePath(row, path) === true;
const toneOfSection = (node: PageNode, props: Record<string, unknown>) => (node.p?.tone !== undefined ? pick(props.tone, ["danger", "warning"]) : undefined);

/* ---- Kit 3: charts, fold, icons, message. Read as plain values, so this builds before and after the tree's types. */
const litOf = (prop: PageProp | undefined): unknown => (prop && "lit" in prop ? prop.lit : undefined);
/** `<Section title fold>`: a fact never folds. */
const isFold = (node: PageNode) => node.t === "Section" && litOf(node.p?.fold) === true && node.p?.title !== undefined && node.p?.fact === undefined;
const isMessageNode = (node: PageNode) => (node.t as string) === "Message";
/**
 * How far a Text's wrapped lines hang when it starts with a list's mark ("1. ", "2) ", "- ", "• "): the mark's width,
 * in em of the words' size, so its next lines start under its words as a list's do. undefined for any other Text.
 */
function hangOf(text: string): string | undefined {
  const mark = /^(\d{1,3}[.)]|[-•*–]) +/.exec(text);
  if (!mark) return undefined;
  const widths: Record<string, number> = { ".": 0.28, ")": 0.32, " ": 0.27, "-": 0.42, "•": 0.42, "*": 0.45, "–": 0.55 };
  return `${[...mark[0]].reduce((sum, char) => sum + (widths[char] ?? 0.62), 0).toFixed(2)}em`;
}
/**
 * How many Messages a page draws whole (security review b2, finding 2): a List of 200 rows can hold Messages in its
 * template, and drawing hundreds of full messages would hold a viewer's tab. Past this many, counted in the page's
 * order across the whole page (a template's Messages once for each row its list may draw), a Message is folded to its
 * head and a line, opened on a press.
 */
export const MESSAGE_BUDGET = 40;
/**
 * Kit 4 (security review a2, finding 5): how many markdown Texts a page draws whole, counted as Messages are
 * (`rankMessages`, a template's once for each row its list may draw). Data a member wrote can hold a thousand spoilers
 * or time chips in one Text; past this many, a Text is one line cut by whole pieces (`MarkdownLine`, at most 160
 * pieces), its whole words in the tip.
 */
export const MARKDOWN_BUDGET = 100;
const isMarkdownText = (node: PageNode) => node.t === "Text" && litOf(node.p?.format) === "markdown" && node.p?.quote === undefined;
const MarkdownRanksContext = createContext<ReadonlyMap<PageNode, MessageRank>>(new Map());
type MessageRank = { at: number; perRow: number };
const MessageRanksContext = createContext<ReadonlyMap<PageNode, MessageRank>>(new Map());
/** The row of the List a part is drawn in: 0 outside one. */
const RowIndexContext = createContext(0);
/**
 * The most rows a Table or List draws, as it draws them (`limitOf`, `controlsOf`): its `limit`, which the compiler
 * writes as a number (a paged list's always), else 50; one that isn't a number counts as the most a list may hold.
 */
function rowsMost(node: PageNode): number {
  // Kit 4: a list put in order by hand shows every row, up to 200 (`rowsShown`).
  if (node.p?.limit === undefined) return node.p?.reorder !== undefined ? PAGE_LIMITS.rows : PAGE_LIMITS.rowsDefault;
  const limit = litOf(node.p?.limit);
  return typeof limit === "number" && Number.isFinite(limit) ? Math.min(PAGE_LIMITS.rows, Math.max(1, Math.floor(limit))) : PAGE_LIMITS.rows;
}
/**
 * Each Message's place in the page's order, and how many Messages its List's template holds (counted for each row).
 * A template's rows take their places before what follows the list (security review b3, finding 2): its first row's
 * Messages are walked, and the places of the rest of the rows its list may draw are kept for them. So the budget is
 * the whole page's, however many lists share it. The compiler refuses a list inside a template.
 */
function rankMessages(root: PageNode, isPart: (node: PageNode) => boolean = isMessageNode): Map<PageNode, MessageRank> {
  const out = new Map<PageNode, MessageRank>();
  let next = 0;
  const count = (node: PageNode | undefined): number => (!node ? 0 : (isPart(node) ? 1 : 0) + kidsOf(node).reduce((sum, kid) => sum + count(kid), 0) + count(node.row));
  const walk = (node: PageNode | undefined, perRow: number) => {
    if (!node) return;
    if (isPart(node)) out.set(node, { at: next++, perRow });
    for (const kid of kidsOf(node)) walk(kid, perRow);
    if (!node.row) return;
    // A Window's content is drawn once, for the row it was opened from.
    if (node.t === "Window") { walk(node.row, perRow); return; }
    const each = count(node.row);
    walk(node.row, Math.max(perRow, each));
    next += (rowsMost(node) - 1) * each;
  };
  walk(root, 0);
  return out;
}
/** A Message by itself on the page sits in a card, as a message sits in its channel. */
const messageCard = (place: Place, block: ReactNode) => (place === "page" ? <div className="dash-card dash-dcm-card">{block}</div> : block);
/**
 * A List whose rows are cards (`columns={2|3}`), or one that is the only thing in a `<Section columns>`: that Section
 * is a grid of its rows, not one cell holding the whole list.
 */
const cardColumnsOf = (node: PageNode): 2 | 3 | undefined => {
  const columns = node.t === "List" ? litOf(node.p?.columns) : undefined;
  return columns === 2 || columns === 3 ? columns : undefined;
};
const ListColumnsContext = createContext<2 | 3 | 4 | undefined>(undefined);

/** How many tiles go across when the page has the room: what the section asked for, else what divides them evenly. */
const tilesAcross = (count: number, asked?: 2 | 3 | 4) => asked ?? (count <= 2 ? 2 : count % 3 === 0 && count % 4 !== 0 ? 3 : 4);

/** What a run of parts in a block is: a message (written as one, 13.5), or one part that shows. `at`: where it was written, its key. */
type Piece = { message: PageNode[]; at: number } | { one: PageNode; at: number };

/**
 * A node's children, in order, without those `when` hides (spec 7.2). Parts that follow each other gather: Stats into
 * one row of tiles, Buttons onto one line that wraps (7.3), facts into one row that wraps (7.7). A Person with `time`
 * and a quote right after it is a message (13.5), decided from the tree as written so nothing jumps while data loads.
 * `one`: a `<Section columns={1}>` around facts, each its own row.
 */
function Blocks({ nodes, scope, across, one }: { nodes: readonly PageNode[]; scope: Scope; across?: 2 | 3 | 4; one?: boolean }) {
  const shown = new Set(useShown(nodes, scope?.row));
  const place = useContext(PlaceContext);
  const draw = (node: PageNode, key: number) => <NodeView key={key} node={node} scope={scope} />;
  const pieces: Piece[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const length = messageLength(nodes, i);
    if (length) {
      const parts = nodes.slice(i, i + length).filter(part => shown.has(part));
      if (parts[0]?.t === "Person") pieces.push({ message: parts, at: i });
      else for (const part of parts) pieces.push({ one: part, at: nodes.indexOf(part) });
      i += length - 1;
    } else if (shown.has(nodes[i]!)) pieces.push({ one: nodes[i]!, at: i });
  }
  // Keys are where a part was written, so one that appears or hides never moves its neighbours' state.
  const key = (node: PageNode) => nodes.indexOf(node);
  const out: ReactNode[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!;
    if ("message" in piece) { out.push(<MessageBlock key={piece.at} parts={piece.message} row={scope?.row} draw={draw} />); continue; }
    const node = piece.one;
    const run = (same: (next: PageNode) => boolean) => {
      let end = i;
      while (end < pieces.length && "one" in pieces[end]! && same((pieces[end] as { one: PageNode }).one)) end++;
      const parts = pieces.slice(i, end).map(item => (item as { one: PageNode }).one);
      i = end - 1;
      return parts;
    };
    const at = piece.at;
    if (node.t === "Stat") { const stats = run(next => next.t === "Stat"); out.push(<TilesRow key={at} stats={stats} keys={stats.map(key)} scope={scope} across={across} />); continue; }
    if (node.t === "Button") { const buttons = run(next => next.t === "Button"); out.push(<div key={at} className="dash-btns">{buttons.map(button => draw(button, key(button)))}</div>); continue; }
    // Kit 3: Progress bars that follow each other on the page share one card.
    if ((node.t as string) === "Progress" && place === "page") {
      const bars = run(next => (next.t as string) === "Progress");
      out.push(<div key={at} className="dash-card dash-progress-card"><PlaceContext.Provider value="card">{bars.map(bar => draw(bar, key(bar)))}</PlaceContext.Provider></div>);
      continue;
    }
    if (isFact(node)) { const facts = run(isFact); out.push(<FactsRow key={at} facts={facts} keys={facts.map(key)} scope={scope} one={one} />); continue; }
    // Kit 4: Switches that follow each other are one card of rows.
    if (node.t === "Switch" && switchPlace(place) === "setting") {
      const switches = run(next => next.t === "Switch");
      out.push(<SwitchRows key={at} place={place}>{switches.map(one => draw(one, key(one)))}</SwitchRows>);
      continue;
    }
    out.push(draw(node, at));
  }
  // An info box shown by `when` says so once when it appears, politely, and never takes the focus (spec 7.6).
  for (const node of nodes) if (node.t === "Section" && node.p?.tone !== undefined && (node.p?.when !== undefined || node.p?.unless !== undefined)) out.push(<LiveTitle key={`live-${nodes.indexOf(node)}`} node={node} shown={shown.has(node)} />);
  return <>{out}</>;
}

/** The words a screen reader hears when an info box appears: its title, once. Always there, so the change is heard. */
function LiveTitle({ node, shown }: { node: PageNode; shown: boolean }) {
  const host = usePageHost();
  const title = asText(resolveProps(node, { data: NO_DATA, config: host.config }).title);
  return <p className="sr-only" aria-live="polite">{shown ? title ?? "" : ""}</p>;
}

/**
 * Stats that follow each other: one row of tiles. When every tile in it has failed (K9, spec 7.5), one message across
 * the row, as tall as a tile, with one Retry that asks again for every failed fetch of the row; the bot's words once
 * when every tile was refused with the same ones. While it asks again the tiles show their loading shape.
 */
function TilesRow({ stats, keys, scope, across }: { stats: PageNode[]; keys: number[]; scope: Scope; across?: 2 | 3 | 4 }) {
  const count = stats.length, n = tilesAcross(count, across);
  // One or two tiles would each stretch across half the page, so they keep the width of three across. A section
  // that asks for two across and holds one or two tiles means the same thing: it has no third to give room to.
  const className = cn("dash-stats", n > 2 && `dash-stats-${n}`, n === 2 && count <= 2 && "dash-stats-few");
  const all = useAllFailed(stats);
  const grid = useRef<HTMLDivElement>(null);
  useFitTiles(grid);
  if (all) return <div className={className}><RowFailed {...all} tall /></div>;
  return <div ref={grid} className={className}>{stats.map((stat, k) => <NodeView key={keys[k]} node={stat} scope={scope} />)}</div>;
}

/**
 * Kit 3: the numbers of a row of tiles, one size across the row (the design critic, round 2). A number and its unit
 * stay on one line ("2,500,000 coins"): when one of the row's doesn't fit its tile, every number of that row gets
 * smaller together, down to 20px (or the tiles' own size, when that is less, as in a window); one that still doesn't
 * fit is said shorter ("2.5M coins") when it is a number, and only past that does its unit go under it.
 */
function fitTiles(grid: HTMLElement) {
  const tiles = [...grid.children].filter((el): el is HTMLElement => el instanceof HTMLElement && el.classList.contains("dash-stat"));
  const valueOf = (tile: HTMLElement) => tile.querySelector<HTMLElement>(":scope > .dash-stat-value");
  for (const tile of tiles) { tile.classList.remove("is-short", "is-wrapped"); valueOf(tile)?.style.removeProperty("font-size"); }
  // Kit 4: every value is 6 characters or fewer ("812", "1,240"), unit and all: three such tiles fit across a phone.
  const words = (tile: HTMLElement) => [...(valueOf(tile)?.querySelectorAll(":scope > .dash-stat-num:not(.is-short), :scope > .dash-stat-unit") ?? [])].map(part => part.textContent ?? "").join(" ").trim();
  const short = tiles.length > 0 && !tiles.some(tile => tile.classList.contains("is-loading")) && tiles.every(tile => { const text = words(tile); return text.length > 0 && [...text].length <= 6; });
  if (short !== ("short" in grid.dataset)) { if (short) grid.dataset.short = ""; else delete grid.dataset.short; }
  // Probe re-run: three across only while every label still fits its two lines; a label that would be cut there
  // ("Actions this…" on a phone) keeps the tiles two across, where it fits.
  if (short && tiles.some(tile => { const label = tile.querySelector<HTMLElement>(".dash-stat-label"); return !!label && label.scrollHeight > label.clientHeight + 1; })) delete grid.dataset.short;
  const measure = () => tiles.flatMap(tile => {
    const value = valueOf(tile);
    if (!value) return [];
    const style = getComputedStyle(value);
    // What the line needs: its number and unit side by side (a hidden form, or the one only a screen reader reads, takes none).
    const parts = [...value.children].filter(kid => kid.getClientRects().length > 0 && getComputedStyle(kid).position !== "absolute");
    // Widths as laid out (offsetWidth), not as drawn: a window still zooming in draws everything a little smaller.
    const need = parts.reduce((sum, kid) => sum + (kid instanceof HTMLElement ? kid.offsetWidth : 0), 0) + (parseFloat(style.columnGap) || 0) * Math.max(0, parts.length - 1) + 1.5;
    const base = parseFloat(style.fontSize) || 28;
    return [{ tile, value, base, least: Math.min(20, base), room: value.clientWidth, need, top: Math.round(tile.offsetTop) }];
  });
  for (const at of measure()) if (at.need * at.least / at.base > at.room && at.tile.querySelector(".dash-stat-num.is-short")) at.tile.classList.add("is-short");
  const rows = new Map<number, ReturnType<typeof measure>>();
  for (const at of measure()) rows.set(at.top, [...(rows.get(at.top) ?? []), at]);
  for (const row of rows.values()) {
    const scale = Math.min(1, ...row.map(at => (at.need > 0 ? at.room / at.need : 1)));
    if (scale >= 1) continue;
    for (const at of row) {
      const size = Math.max(at.least, Math.floor(at.base * scale * 2) / 2);
      at.value.style.fontSize = `${size}px`;
      if (at.need * size / at.base > at.room) at.tile.classList.add("is-wrapped");
    }
  }
}

/**
 * Fits a row of tiles' numbers as it draws, whenever a tile's words change (each tile loads its own data and draws
 * again by itself, not with the row), when the row's width changes, and once the page's fonts are in. A tile's words
 * changing is seen before the browser paints them, so a number never shows cut for a moment. Fitting changes only
 * sizes and classes, which these don't watch.
 */
function useFitTiles(grid: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const at = grid.current;
    if (!at) return;
    let width = at.clientWidth, live = true;
    const fit = () => { if (live) fitTiles(at); };
    fit();
    void document.fonts?.ready.then(fit);
    const words = typeof MutationObserver === "undefined" ? null : new MutationObserver(fit);
    words?.observe(at, { childList: true, subtree: true, characterData: true });
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => { if (at.clientWidth !== width) { width = at.clientWidth; fit(); } });
    sizes?.observe(at);
    return () => { live = false; words?.disconnect(); sizes?.disconnect(); };
  });
}

/**
 * Whether every one of these parts has a failed fetch: then one message says it for all of them (K9, and the same for
 * facts). Its words: the bot's, when every failure was its no in the same words; else ours.
 */
function useAllFailed(parts: readonly PageNode[]): { error: Failure; retry: () => void } | null {
  const host = usePageHost();
  const each = parts.map(part => [...new Set([...dataIndexes(part), ...kidsOf(part).flatMap(kid => dataIndexes(kid))])]);
  const indexes = [...new Set(each.flat())].sort((a, b) => a - b);
  const { states, retry } = host.useData(indexes, useFetchRow());
  if (parts.length < 2 || each.some(list => !list.length)) return null;
  const errors = each.map(list => list.map(index => states.get(index)).find((state): state is Extract<DataState, { status: "error" }> => state?.status === "error")?.error);
  if (errors.some(error => !error)) return null;
  const words = errors.map(error => refusalOf(error!));
  const same = words.every(said => said !== null && said === words[0]);
  return { error: same ? errors[0]! : errors.find(error => refusalOf(error!) === null) ?? { status: 500, code: "failed", message: "" }, retry };
}
function RowFailed({ error, retry, tall }: { error: Failure; retry: () => void; tall?: boolean }) {
  const host = usePageHost();
  const { t } = host;
  const detail = detailOf(error, host);
  return <div role="alert" className={cn("dash-notice dash-row-failed", tall && "is-tall")}>
    <CircleAlert aria-hidden="true" />
    <div className="dash-notice-text"><p className="dash-notice-title">{errorHeadline(error, t)}</p></div>
    {error.status === 403 ? null : <Button type="button" variant="grey" className={cn(BTN, GREY)} onClick={retry}>{t("Retry")}</Button>}
    {detail ? <ErrorDetails text={detail} /> : null}
  </div>;
}

/**
 * Facts that follow each other (spec 7.7): one row that wraps, each at least 140px; in a `<Section columns={1}>` each
 * its own row. When every fact in the row failed, one message for them all.
 */
function FactsRow({ facts, keys, scope, one }: { facts: PageNode[]; keys: number[]; scope: Scope; one?: boolean }) {
  const all = useAllFailed(facts);
  if (all) return <RowFailed {...all} />;
  return <dl className={cn("dash-facts", one && "is-one")}><FactsContext.Provider value={true}>{facts.map((fact, k) => <NodeView key={keys[k]} node={fact} scope={scope} />)}</FactsContext.Provider></dl>;
}

/**
 * A fact: its title as a small label, its one part 4px under it. No card, no heading, the same everywhere: on the
 * page, in a card, in a row and in a window. The label is there at once; the part shows its own loading line.
 */
function FactView({ node, props, scope }: { node: PageNode; props: Record<string, unknown>; scope: Scope }) {
  const inRow = useContext(FactsContext);
  const fact = <div className="dash-fact">
    <dt className="dash-fact-label">{asText(props.title) ?? ""}</dt>
    <dd className="dash-fact-value"><PlaceContext.Provider value="fact"><FactsContext.Provider value={false}><NodeView node={kidsOf(node)[0]!} scope={scope} /></FactsContext.Provider></PlaceContext.Provider></dd>
  </div>;
  return inRow ? fact : <dl className="dash-facts">{fact}</dl>;
}

/** A card's inside: tables, lists, charts and forms edge to edge, everything else together in the card's padding. */
function CardBlocks({ nodes, scope }: { nodes: readonly PageNode[]; scope: Scope }) {
  const shown = new Set(useShown(nodes, scope?.row));
  const out: ReactNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (FLUSH.has(node.t)) { if (shown.has(node)) out.push(<NodeView key={i} node={node} scope={scope} />); continue; }
    // Kit 4: Switches that follow each other lie flush in the card, a row each, hairlines between.
    if (node.t === "Switch") {
      let end = i;
      while (nodes[end]?.t === "Switch") end++;
      const switches = nodes.slice(i, end).filter(one => shown.has(one));
      if (switches.length) out.push(<div key={i} className="dash-switches">{switches.map(one => <NodeView key={nodes.indexOf(one)} node={one} scope={scope} />)}</div>);
      i = end - 1;
      continue;
    }
    let end = i;
    while (nodes[end] && !FLUSH.has(nodes[end]!.t) && nodes[end]!.t !== "Switch") end++;
    const group = nodes.slice(i, end);
    if (group.some(part => shown.has(part))) out.push(<div key={i} className="dash-card-body"><Blocks nodes={group} scope={scope} /></div>);
    i = end - 1;
  }
  return <PlaceContext.Provider value="card">{out}</PlaceContext.Provider>;
}

/**
 * In a Section with a title, a Button that is its first part and is followed by a List or a Table rides on the
 * title's line, at its right end ("Add a note" over a member's record). Anywhere else a Button sits where it is written.
 */
const ridesTitle = (kids: readonly PageNode[]) => kids[0]?.t === "Button" && (kids[1]?.t === "List" || kids[1]?.t === "Table");

function SectionBlock({ node, props, scope }: { node: PageNode; props: Record<string, unknown>; scope: Scope }) {
  const place = useContext(PlaceContext);
  // A fact is looked at first, so it is drawn one way wherever it sits.
  if (isFact(node)) return <FactView node={node} props={props} scope={scope} />;
  const title = asText(props.title), description = asText(props.description);
  const kids = kidsOf(node);
  // Every hook before the fold's return: its title can come from data or the row and turn empty or back, which must
  // never change how many hooks this calls. A fold reads its parts' `when` only once it opens (in its body); one with
  // no title is drawn as a plain Section, so its parts' are read here.
  const folds = isFold(node) && Boolean(title);
  const shown = new Set(useShown(folds ? [] : kids, scope?.row));
  // Kit 3: a fold (closed until opened; a List's row is a FAQ's question), and an icon before a title.
  if (folds && title) return <Fold title={title} description={description} icon={node.p?.icon !== undefined ? props.icon : undefined} bare={place === "row"}
    body={() => (place === "row" ? <div className="dash-row"><RowFlow parts={kids} scope={scope} /></div> : <CardBlocks nodes={kids} scope={scope} />)} />;
  const icon = node.p?.icon !== undefined ? <PageIcon name={props.icon} className="dash-title-icon" /> : null;
  const heading = (className: string) => <h3 className={cn(className, icon && "has-icon")}>{icon}{title}</h3>;
  // Kit 4: four across too, two where the room is narrow (index.css).
  const columns = props.columns === 2 || props.columns === 3 || props.columns === 4 ? props.columns : undefined;
  const one = props.columns === 1;
  const tone = toneOfSection(node, props);
  if (tone && place !== "row") return <InfoBox node={node} tone={tone} title={title} description={description} scope={scope} />;
  // Inside a list row or a table cell: a small heading over its lines, which follow a row's rules.
  if (place === "row") return <section className="dash-row" aria-label={title}>
    {title ? heading("dash-row-title") : null}
    {description ? <p className="dash-sub">{description}</p> : null}
    <RowFlow parts={kids} scope={scope} />
  </section>;
  const rides = Boolean(title) && ridesTitle(kids);
  const rest = rides ? kids.slice(1) : kids;
  // The button that rides the title keeps its `when`.
  const ride = rides && shown.has(kids[0]!) ? <span className="dash-head-act"><NodeView node={kids[0]!} scope={scope} /></span> : null;
  /** A columns Section's parts, each in its cell: those that show, keyed where they were written. */
  const cells = (parts: readonly PageNode[]) => parts.map(kid => (shown.has(kid) ? <NodeView key={kids.indexOf(kid)} node={kid} scope={scope} /> : null));
  // In a row's window: a titled Section is a heading over its parts, never a card in a card.
  if (place === "window") {
    // Kit 4: tiles alone in a columns Section are one row of tiles (TilesRow, by the window's width), not a cell each.
    const cellsOf = columns && !(rest.length > 0 && rest.every(kid => kid.t === "Stat")) ? columns : undefined;
    if (!title && !description) return <div className={cn("dash-win-stack", cellsOf && `dash-cols dash-cols-${cellsOf}`)}>{cellsOf ? cells(rest) : <Blocks nodes={rest} scope={scope} across={columns} one={one} />}</div>;
    return <section className="dash-win-section" aria-label={title}>
      <div className="dash-win-section-head">
        {title ? heading("dash-win-section-title") : null}
        {ride}
      </div>
      {description ? <p className="dash-sub">{description}</p> : null}
      {/* A titled Section in here is a question over its words (an appeal's), not a second label (index.css). */}
      <div className="dash-win-section-body"><Blocks nodes={rest} scope={scope} across={columns} one={one} /></div>
    </section>;
  }
  if (place !== "page") return <section className="dash-row" aria-label={title}>
    {title || ride ? <div className="dash-row-head">{title ? heading("dash-row-title") : null}{ride}</div> : null}
    {description ? <p className="dash-sub">{description}</p> : null}
    <Blocks nodes={rest} scope={scope} across={columns} one={one} />
  </section>;
  // A titled section is a card, unless it has columns or holds things that are cards or tiles themselves. A fact is
  // not a card: a section holding facts stays one.
  if (title && !columns && !kids.some(kid => (OWN_CARDS.has(kid.t) && !isFact(kid)) || cardColumnsOf(kid))) return <section className="dash-card" aria-label={title}>
    <div className="dash-card-head">
      <div className="dash-card-words">
        {heading("dash-card-title")}
        {description ? <p className="dash-card-note">{description}</p> : null}
      </div>
      {ride}
    </div>
    <CardBlocks nodes={rest} scope={scope} />
  </section>;
  const tiles = kids.length > 0 && kids.every(kid => kid.t === "Stat");
  return <section className="dash-stack" aria-label={title}>
    {title || description ? <div className="dash-stack-head">
      {title ? heading("dash-card-title") : null}
      {description ? <p className="dash-card-note">{description}</p> : null}
    </div> : null}
    {/* A List alone in a `<Section columns>` is that many columns of its rows as cards, not one cell with the list. */}
    {columns && !tiles && kids.every(kid => kid.t === "List")
      ? <ListColumnsContext.Provider value={columns}><Blocks nodes={kids} scope={scope} /></ListColumnsContext.Provider>
      : columns && !tiles
        ? <div className={`dash-cols dash-cols-${columns}`}>{cells(kids)}</div>
        : <Blocks nodes={kids} scope={scope} across={columns} one={one} />}
  </section>;
}

/** A row's parts by the row's rules (message.tsx), without those `when` hides. */
function RowFlow({ parts, scope }: { parts: readonly PageNode[]; scope: Scope }) {
  const shown = useShown(parts, scope?.row);
  return <Flow parts={shown} written={parts} row={scope?.row} draw={(part, key) => <NodeView key={key} node={part} scope={scope} />} />;
}

/**
 * `<Section tone="danger" | "warning">` (spec 7.6): Discord's info box. A faint fill and an edge in the tone's
 * colour, a bare icon at the top left, the title, its lines, and its Buttons on their own line under them (red stays
 * red). For a screen reader it is a group named by its title.
 */
function InfoBox({ node, tone, title, description, scope }: { node: PageNode; tone: "danger" | "warning"; title?: string; description?: string; scope: Scope }) {
  const parts = useShown(kidsOf(node), scope?.row).filter(part => part.t === "Text" || part.t === "DiscordLink" || part.t === "Button");
  const words = parts.filter(part => part.t !== "Button"), buttons = parts.filter(part => part.t === "Button");
  if (!title && !description && !parts.length) return null;
  const Icon = tone === "danger" ? Siren : TriangleAlert;
  return <section role="group" aria-label={title} className={cn("dash-info", `is-${tone}`)}>
    <Icon aria-hidden="true" className="dash-info-icon" />
    <div className="dash-info-text">
      {title ? <h3 className="dash-info-title">{title}</h3> : null}
      {description ? <p className="dash-info-desc">{description}</p> : null}
      <PlaceContext.Provider value="info">{words.map(part => <NodeView key={kidsOf(node).indexOf(part)} node={part} scope={scope} />)}</PlaceContext.Provider>
    </div>
    {buttons.length ? <div className="dash-info-acts"><PlaceContext.Provider value="info">{buttons.map(part => <NodeView key={kidsOf(node).indexOf(part)} node={part} scope={scope} />)}</PlaceContext.Provider></div> : null}
  </section>;
}

function Ready({ node, scope, data }: { node: PageNode; scope: Scope; data: readonly unknown[] }) {
  const host = usePageHost();
  const { t, locale } = host;
  const place = useContext(PlaceContext);
  const at: PageResolver = { data, config: host.config, row: scope?.row };
  const props = resolveProps(node, at);
  const missing = host.preview ? missingFields(node, at, host).join("\n") : "";
  useEffect(() => {
    if (missing) for (const path of missing.split("\n")) host.reportMissing?.(path);
  }, [missing, host]);
  const format = pick<PageFormat>(props.format, FORMATS);
  const listColumns = useContext(ListColumnsContext);
  const messageRanks = useContext(MessageRanksContext), markdownRanks = useContext(MarkdownRanksContext), rowIndex = useContext(RowIndexContext);
  // Kit 3: a Progress (progress.tsx). On the page by itself it is a card; after another one, they share one (Blocks).
  if ((node.t as string) === "Progress") return <ProgressView value={props.value} max={props.max} label={textOf(props.label)} hint={textOf(props.hint)} tone={props.tone} format={format} unit={unitOf(props.unit)} icon={props.icon}
    locale={locale} t={t} card={place === "page"} row={place === "row"} />;
  // Kit 3: a bot's message, drawn as Discord draws it.
  if (isMessageNode(node)) {
    const shape = messageShape(props.of);
    // Its `time`: when it is or was sent. A value that isn't a time is now, as with none.
    const sent = node.p?.time !== undefined ? pageDate(props.time)?.getTime() ?? null : null;
    // Past the page's budget, folded until pressed.
    const rank = messageRanks.get(node);
    const folded = rank !== undefined && rank.at + rowIndex * rank.perRow >= MESSAGE_BUDGET;
    return shape ? messageCard(place, <DiscordMessage shape={shape} at={sent} folded={folded} />) : <Empty />;
  }
  // Kit 5: a Discord form, drawn as Discord draws one (modal.tsx). Inside a Form, a live one is its preview's.
  if ((node.t as string) === "Modal") {
    const shape = modalShape(props.of);
    return shape ? <DiscordModal shape={shape} /> : <Empty />;
  }
  switch (node.t) {
    case "Page": {
      const title = asText(props.title);
      return <div className="dash-page">
        {(host.tree.kit ?? 1) > KIT ? <ReloadLine /> : null}
        {title ? <div className="dash-head"><h2 className="dash-title">{title}</h2></div> : null}
        <Blocks nodes={kidsOf(node)} scope={scope} />
      </div>;
    }
    case "Section": return <SectionBlock node={node} props={props} scope={scope} />;
    case "Text": {
      const tone = TONE[pick(props.tone, ["default", "muted", "success", "warning", "danger"]) ?? "default"];
      // Kit 5: its times on the clock it names (`zone`), else the viewer's.
      const zone = knownZone(props.zone);
      const text = (node.c ?? []).map(child => (isPageNode(child) ? "" : formatPageValue(resolveValue(child, at), format, locale, undefined, zone))).join("");
      // Kit 3: words hidden until pressed (`<Text spoiler>`), as Discord's ||spoiler||, with or without `quote`.
      const veil = (words: ReactNode) => (isSpoiler(node) ? <Spoiler>{words}</Spoiler> : words);
      // Someone's words: the quote's bar, the words whole outside a row, in their own direction (spec 9.2).
      if (node.p?.quote !== undefined) return text ? <blockquote dir="auto" className={cn("dash-quote is-whole", tone)}>{veil(text)}</blockquote> : null;
      // Kit 4: Discord's markdown, drawn as a message's words are (markdown-view.tsx), at the Text's size and tone;
      // past the page's budget, one line (MARKDOWN_BUDGET).
      if (format === "markdown") {
        if (!text) return null;
        const size = SIZE[place === "fact" ? "md" : pick(props.size, ["sm", "md", "lg"]) ?? "md"];
        const rank = markdownRanks.get(node);
        if (rank !== undefined && rank.at + rowIndex * rank.perRow >= MARKDOWN_BUDGET) return <p className={cn("dash-text-md is-line", size, tone)}><MarkdownLine source={text} /></p>;
        return <div className={cn("dash-text-md", size, tone)}><Markdown source={text} page /></div>;
      }
      // Kit 3: a line that starts with a list's mark ("1. ", "- ") hangs its wrapped lines under its words.
      const hang = hangOf(text);
      // A fact's value keeps its tone and its format; its size is the fact's. Each value in a box of its own direction.
      return <p className={cn("whitespace-pre-wrap break-words", SIZE[place === "fact" ? "md" : pick(props.size, ["sm", "md", "lg"]) ?? "md"], tone, hang && "dash-hang")}
        style={hang ? { "--hang": hang } as CSSProperties : undefined}>{veil(textParts(node.c, at, format, locale, zone))}</p>;
    }
    case "Stat": {
      const label = asText(props.label) ?? "", value = formatPageValue(props.value, format, locale, undefined, knownZone(props.zone)), hint = asText(props.hint);
      // Kit 3: the words after the number ("2,500 coins"), when there is a number.
      const unit = asText(props.unit)?.trim() && value && value !== "—" ? asText(props.unit)!.trim() : undefined;
      // Its shorter form ("2.5M"), for a tile too narrow for the whole number even at its smallest (`fitTiles`).
      const short = typeof props.value === "number" && Math.abs(props.value) >= 10_000 && (format === "number" || format === undefined)
        ? numberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(props.value) : undefined;
      // The label wraps to two lines (the tiles of a row keep their numbers on one line, index.css), and past two it
      // and the small line are cut with "…"; pointing at one then shows the whole of it, in the app's own tip. The
      // number is never cut: the row's numbers get smaller together, then it is said shorter (`fitTiles`).
      return <div className="dash-stat">
        <div className={cn("dash-stat-top", pageIconOf(props.icon) && "has-icon")}>
          <PageIcon name={props.icon} />
          <Tip text={wholeTall(label)}><div className="dash-stat-label">{label}</div></Tip>
        </div>
        <div className="dash-stat-value">
          <span className="dash-stat-num">{value}</span>
          {short && short.length < value.length ? <span aria-hidden="true" className="dash-stat-num is-short">{short}</span> : null}
          {unit ? <> <span className="dash-stat-unit">{unit}</span></> : null}
        </div>
        {hint ? <Tip text={whole(hint)}><div className="dash-stat-hint">{hint}</div></Tip> : null}
      </div>;
    }
    case "Table": {
      const all = rowsOf(props.of), rows = all.slice(0, rowsShown(node, props));
      if (!rows.length) return <Empty text={asText(props.empty)} />;
      return carded(place, <TableRows node={node} props={props} rows={rows} total={all.length} />);
    }
    case "List": {
      const all = rowsOf(props.of), rows = all.slice(0, rowsShown(node, props));
      if (!rows.length) return <Empty text={asText(props.empty)} />;
      // Kit 3: rows as cards are cards themselves, with no card around them.
      return cardColumnsOf(node) || listColumns ? <ListRows node={node} props={props} rows={rows} total={all.length} /> : carded(place, <ListRows node={node} props={props} rows={rows} total={all.length} />);
    }
    case "Chart": {
      const rows = rowsOf(props.of);
      const y = typeof props.y === "string" ? props.y : Array.isArray(props.y) ? props.y.filter((key): key is string => typeof key === "string") : [];
      const label = asText(props.label);
      const x = typeof props.x === "string" ? props.x : "";
      // Kit 3: the words for each series (`names={{ wins: "Wins" }}`), else its field's name.
      const names = props.names && typeof props.names === "object" && !Array.isArray(props.names) ? props.names as Record<string, unknown> : {};
      const nameOf = (key: string) => (typeof names[key] === "string" && names[key] ? names[key] as string : key);
      // By itself on the page, a chart's name is its card's heading, with points to draw or without.
      return <ChartCard label={label}>
        {!rows.length ? <Empty text={asText(props.empty)} chart />
          : props.kind === "donut" ? <DonutView rows={rows} x={x} y={typeof y === "string" ? y : y[0] ?? ""} label={label} format={format} locale={locale} fallbackLabel={t("Chart")} t={t} />
            : <ChartView rows={rows} kind={props.kind === "line" ? "line" : "bar"} x={x} y={y} label={label} format={format} locale={locale} fallbackLabel={t("Chart")}
              stacked={props.stacked === true} totalLabel={t("Total")} nameOf={nameOf} />}
      </ChartCard>;
    }
    case "Form": return <FormBlock node={node} at={at} props={props} place={place === "page" || place === "row" ? place : "card"} draw={part => <NodeView node={part} scope={scope} />} />;
    case "Field": return null; // Only inside a Form or a Button (actions.tsx draws it).
    case "Button": {
      if (typeof props.action !== "string") return null;
      return <ActionButton node={node} at={at} method={props.action} label={asText(props.label) ?? props.action} args={props.args && typeof props.args === "object" ? props.args as Record<string, unknown> : {}}
        confirm={asText(props.confirm) || undefined} tone={props.tone === "danger" ? "danger" : "default"} place={place} disabled={isSomething(props.disabled) || offUnless(node, props)} />;
    }
    // Kit 4: an on/off that saves when pressed (switch.tsx).
    case "Switch": return <SwitchView props={props} place={switchPlace(place)} />;
    case "Tabs": return <TabsBlock tabs={kidsOf(node).filter(child => child.t === "Tab")} scope={scope} at={at} />;
    case "Tab": return <Blocks nodes={kidsOf(node)} scope={scope} />;
    case "Image": return <ImageBlock src={props.src} alt={asText(props.alt) ?? ""} width={props.width} height={props.height} />;
    case "Settings": return <Fragment>{host.renderSettings(Array.isArray(props.fields) ? props.fields.filter((key): key is string => typeof key === "string") : undefined)}</Fragment>;
    case "Person": return <PersonView name={props.name} avatar={props.avatar} detail={props.detail} time={node.p?.time ? props.time ?? null : undefined} size={place === "fact" ? "fact" : "part"} />;
    case "Tag": return <TagView text={props.text} tone={props.tone} />;
    case "DiscordLink": return <LinkPart node={node} props={props} />;
    // Opened from a row (window.tsx), never drawn where it is written.
    case "Window": return null;
    default:
      console.warn("Unknown page component", (node as { t?: unknown }).t);
      return null;
  }
}

/**
 * The words for nothing here as Discord's empty states draw them: the first sentence is the title, the rest a quieter
 * note under it. Sentences are found by the browser's own rules (`Intl.Segmenter`), so "。" ends one in Japanese and
 * "e.g. " ends none. One sentence, or no way to tell, and it is all the title.
 */
export function emptyWords(text: string, locale: string): { title: string; note?: string } {
  try {
    const [first] = new Intl.Segmenter(locale, { granularity: "sentence" }).segment(text);
    const note = first ? text.slice(first.index + first.segment.length).trim() : "";
    return first && note ? { title: first.segment.trim(), note } : { title: text };
  } catch {
    return { title: text };
  }
}

/** `chart`: in place of a chart, so as tall as one. */
function Empty({ text, chart }: { text?: string; chart?: boolean }) {
  const { t, locale } = usePageHost();
  const place = useContext(PlaceContext);
  const words = text || t("Nothing here yet.");
  if (place === "row") return <p className="dash-sub">{words}</p>;
  const { title, note } = emptyWords(words, locale);
  return carded(place, <div className={cn("dash-empty", chart && "is-chart")}>
    <span className="dash-empty-icon"><Inbox aria-hidden="true" /></span>
    <p className="dash-empty-title">{title}</p>
    {note ? <p className="dash-empty-note">{note}</p> : null}
  </div>);
}

/**
 * `<DiscordLink>`. The mark of a mention is the kind of id the page wrote (a channel, or a person), never the name's
 * own first letter.
 */
function LinkPart({ node, props }: { node: PageNode; props: Record<string, unknown> }) {
  const named = node.p?.name !== undefined;
  return <DiscordLinkView to={{ channel: props.channel, message: props.message, user: props.user }} label={props.label} name={named ? props.name ?? "" : undefined}
    kind={node.p?.channel !== undefined ? "channel" : "user"} />;
}

/**
 * A column: a field of the row, and (kit 2) what kind of cell it is: a person (`avatar` names the picture's field), a
 * label (`tag` names its tone's), or a link into Discord (`channel`, and `message`, name the ids' fields). One kind.
 */
interface Column {
  key: string; label: string; format?: PageFormat; align: "start" | "end"; avatar?: string; tag?: string; channel?: string; message?: string;
  /** Kit 3: a bar of `key` over this field (the most), and words after a value ("2,500 coins"). */
  progress?: string; unit?: string;
  /** Kit 5: the clock a date or time column is shown on, named after its label ("Last post · New York time"). */
  zone?: string;
}
const fieldName = (value: unknown) => (typeof value === "string" && value ? value : undefined);
/** The formats a column's `zone` is for: a time, shown on that zone's clock. */
const ZONED: ReadonlySet<string> = new Set(["date", "datetime", "relative"]);
/**
 * A Table's columns. Kit 5: `zones`, the Table's `columnZones` resolved (`{ "<column's place as written>": zone }`):
 * a time column's clock, when it is one the browser knows; else the viewer's own, as an older tab shows it.
 */
function columnsOf(value: unknown, zones?: unknown): Column[] {
  if (!Array.isArray(value)) return [];
  const zoneAt = (index: number) => (zones && typeof zones === "object" && !Array.isArray(zones) && Object.hasOwn(zones, String(index)) ? knownZone((zones as Record<string, unknown>)[String(index)]) : undefined);
  return value.flatMap((column: unknown, index: number) => {
    if (!column || typeof column !== "object") return [];
    const c = column as Record<string, unknown>;
    if (typeof c.key !== "string") return [];
    const avatar = fieldName(c.avatar), tag = avatar ? undefined : fieldName(c.tag), channel = avatar || tag ? undefined : fieldName(c.channel);
    const progress = avatar || tag || channel ? undefined : fieldName(c.progress);
    const format = avatar || tag || channel || progress ? undefined : pick<PageFormat>(c.format, FORMATS);
    // A unit follows a number or a bar, never a time, a person or a label.
    const unit = avatar || tag || channel || (format && format !== "number" && format !== "percent") ? undefined : unitOf(c.unit);
    const zone = format && ZONED.has(format) ? zoneAt(index) : undefined;
    return [{ key: c.key, label: typeof c.label === "string" ? c.label : c.key, format,
      align: c.align === "end" ? "end" as const : "start" as const, avatar, tag, channel, message: channel ? fieldName(c.message) : undefined,
      ...(progress ? { progress } : {}), ...(unit ? { unit } : {}), ...(zone ? { zone } : {}) }];
  });
}


/** Kit 4: a column of plain words, which may wrap narrower than its 240px when the table is tight (index.css). */
const isTextColumn = (column: Column) => !column.avatar && !column.tag && !column.channel && !column.progress && column.align !== "end" && (!column.format || column.format === "user");

/**
 * A table of people (decisions critic 1, item 3): its rows open a window and its first column is a person. Its heading
 * row is the boards' People one (36px).
 */
const isPeople = (columns: readonly Column[], opens: string | null) => opens !== null && Boolean(columns[0]?.avatar);

/**
 * What a cell shows: the field as text, or the cell's kind. Words wrap inside their own 240px, never narrower than
 * their longest word, so a table too wide for its card scrolls rather than squeezing a column. `first`: the row's
 * pinned first cell, its words two lines at most and whole on hover once cut (probe re-run R3).
 */
function Cell({ column, row, locale, first = false }: { column: Column; row: unknown; locale: string; first?: boolean }) {
  const { t } = usePageHost();
  const field = (name: string) => resolvePath(row, keyPath(name));
  if (column.avatar) return <PersonView name={field(column.key)} avatar={field(column.avatar)} size="cell" />;
  // A label or a link with nothing to show is a quiet dash, as any empty cell, never a hole.
  const empty = (value: unknown) => value === undefined || value === null || value === "";
  if ((column.tag || column.channel) && empty(field(column.key))) return <span className="dash-cell-none">{PAGE_MISSING_TEXT}</span>;
  if (column.tag) return <TagView text={field(column.key)} tone={field(column.tag)} />;
  if (column.channel) return <DiscordLinkView to={{ channel: field(column.channel), message: column.message ? field(column.message) : undefined }} name={field(column.key) ?? ""} kind="channel" />;
  // Kit 3: a bar, and a unit after a value.
  if (column.progress) return <ProgressCell value={field(column.key)} max={field(column.progress)} unit={column.unit} label={column.label} locale={locale} t={t} />;
  // Kit 4: Discord's markdown on one line, cut with "…"; a role as Discord's mention of it.
  if (column.format === "markdown") return <MarkdownLine source={formatPageValue(field(column.key), column.format, locale)} />;
  if (column.format === "role") return <span className="dash-cell-text"><RoleMentions value={field(column.key)} fallback={formatPageValue(field(column.key), column.format, locale)} /></span>;
  // Kit 4: a channel id as Discord's #channel mention, named by the server ("No Access" where this viewer can't see it).
  if (column.format === "channel") return <span className="dash-cell-text"><ChannelMentions value={field(column.key)} fallback={formatPageValue(field(column.key), column.format, locale)} /></span>;
  const words = formatPageValue(field(column.key), column.format, locale, undefined, column.zone);
  const shown = <span className="dash-cell-text">{withUnit(words, column.unit)}</span>;
  return first ? <Tip text={wholeTall(column.unit && words !== PAGE_MISSING_TEXT ? `${words} ${column.unit}` : words)}>{shown}</Tip> : shown;
}

/** Kit 4: a cell's words as a screen reader hears them, for the name of its row's handle ("Move @Moderators"). */
function cellWords(column: Column | undefined, row: unknown, locale: string, mentions: PageMentions, deleted: string, locked: string): string {
  if (!column) return "";
  const value = resolvePath(row, keyPath(column.key));
  const words = formatPageValue(value, column.format, locale, undefined, column.zone);
  if (column.format === "role") return roleWords(value, mentions.roles, deleted) ?? words;
  if (column.format === "channel") return channelWords(value, mentions.channels, locked) ?? words;
  if (column.format === "markdown") return wordsOfMarkdown(words);
  return words === PAGE_MISSING_TEXT ? "" : words;
}

/**
 * A list's or table's Window, when the tree this tab got has it: then its rows open it. Kit 5: `over`, it opens over
 * the window the list is in (`openerOf`).
 */
function useOpener(props: Record<string, unknown>): { id: string; over: boolean } | null {
  const windows = useWindows();
  return openerOf(props, useContext(WindowLevelContext), windows.has);
}
const useOpens = (props: Record<string, unknown>): string | null => useOpener(props)?.id ?? null;
/**
 * A row's press opens its window, unless it was on something of its own in the row (a button, a link, a field). The
 * row's own button (its name, or its first part) is the one the keyboard reaches; it gets the focus back.
 */
/** Kit 5, round 3: the List or Table whose rows are drawn here, so a window opened from one follows it. */
const RowSourceContext = createContext<unknown>(undefined);
/** A list's rows as they are now, for the windows opened from them (window.tsx, `follow`). */
function useFollowRows(source: PageNode, rows: readonly unknown[]) {
  const windows = useWindows();
  const pictures = usePictureLinks();
  useEffect(() => { windows.follow?.(source, rows, pictures); }, [windows, source, rows, pictures]);
}

function useRowPress(opens: string | null, row: unknown, over = false) {
  const windows = useWindows();
  const mentions = useMentions();
  const source = useContext(RowSourceContext);
  const pictures = usePictureLinks();
  if (!opens) return undefined;
  return (event: MouseEvent<HTMLElement>) => {
    // A press inside a window opened from the row (a confirm, a note) reaches the row through React's portal: not ours.
    if (!event.currentTarget.contains(event.target as Node)) return;
    const target = event.target as Element;
    const own = target.closest("a, button, input, select, textarea, label, [role=switch], [role=combobox], [role=radio]");
    if (own && !own.classList.contains("dash-open")) return;
    windows.open(opens, row, event.currentTarget.querySelector<HTMLElement>(".dash-open"), mentions, over, { source, pictures });
  };
}

/**
 * The React keys of a List's or a Table's rows (decisions critic 1, item 2): who each row is, never where it sits, so
 * what a row holds (a Form's typed words, a Button's lost call's id) stays with that row when the list pages, reorders
 * or loses a row. The key is the row's `id` field when that is a string or a number, else the row's JSON; `"1"` and `1`
 * stay apart. An `id` that more than one row of the list has (a maker's slip: ids that repeat) says nothing about who
 * a row is, so each of those rows is keyed by its id and its JSON (security round two, item 1): a row that comes in
 * above with the same id never takes another's key, and with it what that row holds. Only rows that are the same in
 * every field are told apart by their place: the second gets its count after the key (`#2`). No key ends in `#` and
 * digits otherwise, and JSON never holds a raw U+0000, so a key never meets another row's. A row whose key changes
 * (another page's row, a row with no id or a repeated one whose fields changed) is a new row and starts fresh.
 */
export function rowKeys(rows: readonly unknown[]): string[] {
  const idOf = (row: unknown): string | null => {
    const id = row !== null && typeof row === "object" && !Array.isArray(row) ? (row as { id?: unknown }).id : undefined;
    return typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) ? `id:${JSON.stringify(id)}` : null;
  };
  const ids = rows.map(idOf);
  const times = new Map<string, number>();
  for (const id of ids) if (id !== null) times.set(id, (times.get(id) ?? 0) + 1);
  const seen = new Map<string, number>();
  return rows.map((row, at) => {
    const id = ids[at];
    const json = JSON.stringify(row) ?? "";
    const key = id === null ? `row:${json}` : times.get(id)! > 1 ? `${id}\u0000${json}` : id;
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count === 1 ? key : `${key}#${count}`;
  });
}

/**
 * A table (the founder's call, 2026-11-11): a real table at every width, its heading row on top. When its columns
 * don't fit its card (a phone, the chat's narrow window) it scrolls sideways, each column at its own size, and its
 * first column (with the row's number) stays pinned at the left (index.css), so a row still says whose it is. Once it
 * has scrolled, the pinned edge gets a hairline and a soft shadow (`data-scrolled`). A row that opens a window is
 * pressed anywhere, and ends on a chevron when it shows no Button: in a column of its own, or in its empty actions
 * cell. The actions column is reached by scrolling, at the row's end.
 */
function TableRows({ node, props, rows, total = rows.length, dim, controlled = false }: { node: PageNode; props: Record<string, unknown>; rows: unknown[]; total?: number; dim?: boolean; controlled?: boolean }) {
  const { t, locale } = usePageHost();
  const mentions = useMentions();
  const columns = columnsOf(props.columns, props.columnZones);
  const numbered = props.numbered === true;
  const opener = useOpener(props), opens = opener?.id ?? null;
  // Kit 4: put in order by hand (reorder.tsx), each row named for its handle by its first column.
  const reorder = useReorder({ rows, keys: rowKeys(rows), spec: reorderSpec(props, rows, controlled, total),
    nameOf: (row, at) => cellWords(columns[0], row, locale, mentions, t("deleted-role"), t("No Access")) || t("Row {at}", { at: at + 1 }) });
  const keys = reorder.keys;
  const room = useRef<HTMLDivElement>(null);
  useRoom(room);
  useScrollMarks(room);
  const pin = (at: number) => (at === 0 ? "dash-pin dash-pin-end" : undefined);
  const lit = highlightOf(props);
  // Kit 4: an actions column of Switches or Buttons only is pinned to the right edge with room (index.css).
  const pinRight = Boolean(node.row) && rowParts(node.row).length > 0 && rowParts(node.row).every(isControl);
  useFollowRows(node, rows);
  return <RowSourceContext.Provider value={node}><div ref={element => { room.current = element; reorder.setFrame(element); }} className={cn("dash-table-wrap", dim && "is-stale", reorder.on && "has-grip", pinRight && "has-pin-right")} aria-busy={dim || undefined} onScroll={event => markScrolled(event.currentTarget, true)}>
    <table role="table" className={cn("dash-table", isPeople(columns, opens) && "is-people", opens && "is-opens")}>
      <thead role="rowgroup">
        <tr role="row">
          {reorder.on ? <th role="columnheader" scope="col" className="dash-grip-cell dash-pin"><span className="sr-only">{t("Move")}</span></th> : null}
          {numbered ? <th role="columnheader" scope="col" className="dash-rank dash-pin">#</th> : null}
          {columns.map((column, at) => <th key={column.key} role="columnheader" scope="col" className={cn(pin(at), column.align === "end" && "dash-num", column.tag && "dash-tag-col", column.progress && "dash-progress-col", column.format === "markdown" && at > 0 && "dash-md-col", isTextColumn(column) && "dash-text-col") || undefined}>{column.label}{column.zone && column.format !== "relative" ? <span className="dash-th-zone"> · {zoneWords(column.zone, locale, t)}</span> : null}</th>)}
          {node.row ? <th role="columnheader" scope="col" className={cn("dash-table-act", pinRight && "dash-pin-right")}><span className="sr-only">{t("Actions")}</span></th>
            : opens ? <th role="columnheader" scope="col" className="dash-table-go"><span className="sr-only">{t("Open")}</span></th> : null}
        </tr>
      </thead>
      <tbody role="rowgroup" ref={reorder.setBody}>
        {reorder.rows.map((row, index) => <RowIndexContext.Provider key={keys[index]} value={index}><TableRow node={node} row={row} index={index} columns={columns} numbered={numbered} opens={opens} over={opener?.over} locale={locale} reorder={reorder} pinRight={pinRight} lit={isLit(lit, row)} /></RowIndexContext.Provider>)}
      </tbody>
    </table>
    {/* A thin bar over the table's foot that shows how far along it is, while it is pointed at or scrolled (index.css). */}
    <div className="dash-table-bar" aria-hidden="true"><span className="dash-table-thumb" onPointerDown={dragThumb} /></div>
  </div></RowSourceContext.Provider>;
}
/** Each table's "stop showing the bar" timer, after its last scroll. */
const scrollTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
/**
 * A table scrolled sideways shows where its pinned column ends (`data-scrolled`), one with more off to the right fades
 * at its right edge (`data-more`), and its thumb follows the scroll (`data-scrolling` for a moment after each scroll,
 * index.css). Read as it is drawn, on every scroll, and when the table or its card changes size, so the fade is there
 * at rest. The row's number is pinned with the first column: that column sits just after it (`--dash-pin-left`).
 */
export function markScrolled(wrap: HTMLElement, scrolled = false) {
  // Kit 4: as it is drawn or changes size (not as it scrolls), markdown columns give up width before the table scrolls.
  if (!scrolled) { fitMarkdownColumns(wrap); fitMentionCells(wrap); }
  const at = Math.abs(wrap.scrollLeft);
  const mark = (name: "scrolled" | "more" | "scrolling" | "pinRight", on: boolean) => {
    if (on === (name in wrap.dataset)) return;
    if (on) wrap.dataset[name] = "";
    else delete wrap.dataset[name];
  };
  mark("scrolled", at > 1);
  // Round 5 (the probe): what is off to the right only the last column's own room after its words (a row's switch
  // 16px from the edge on a phone) cuts nothing: no fade over it.
  const last = wrap.querySelector<HTMLElement>(":scope > table > tbody > tr > td:last-child");
  const slack = last && typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(last).paddingRight) || 0 : 0;
  mark("more", at + wrap.clientWidth < wrap.scrollWidth - 1 - slack);
  // Kit 4: an actions column of Switches or Buttons only is pinned at the right with 480px of room. Kit 5, round 3
  // (critic 1, item 3): on a phone too, but only while the columns between it and the pinned first column keep half
  // the table's width at least, so a date or a zone in them is never cut under it; else it scrolls with the rest
  // (`data-pin-right`, index.css).
  const act = wrap.querySelector<HTMLElement>(":scope > table > tbody > tr > td.dash-pin-right");
  mark("pinRight", act !== null && (wrap.clientWidth >= 480 || wrap.clientWidth - act.offsetWidth - pinnedWidth(wrap) >= wrap.clientWidth / 2));
  const rank = wrap.querySelector<HTMLElement>(":scope > table > thead th.dash-rank");
  const left = rank ? `${rank.offsetWidth}px` : "";
  if (wrap.style.getPropertyValue("--dash-pin-left") !== left) wrap.style.setProperty("--dash-pin-left", left);
  const thumb = wrap.querySelector<HTMLElement>(":scope > .dash-table-bar > .dash-table-thumb");
  if (thumb && wrap.scrollWidth > 0) {
    thumb.style.width = `${(wrap.clientWidth / wrap.scrollWidth) * 100}%`;
    thumb.style.left = `${(at / wrap.scrollWidth) * 100}%`;
  }
  if (!scrolled) return;
  mark("scrolling", true);
  clearTimeout(scrollTimers.get(wrap));
  scrollTimers.set(wrap, setTimeout(() => mark("scrolling", false), 900));
}
/** How much of a table's left is pinned: its grip, its rank and its first column, as wide as they are drawn. */
function pinnedWidth(wrap: HTMLElement): number {
  const first = wrap.querySelector<HTMLElement>(":scope > table > tbody > tr > td.dash-pin-end");
  return first ? first.offsetLeft + first.offsetWidth : 0;
}

/**
 * Kit 5, round 3 (critic 1, item 7): a column of words that are all short (each one line of 160px at most, "Invite
 * links", "#general") keeps them on one line when the table is tight, so the columns of long words ("Message") get
 * the width and short ones stay narrow. Measured at rest (each cell at its own width up to 240px), and marked on its
 * cells (`data-short`, index.css). The first column has its own rule (two lines at most).
 */
const SHORT_WORDS = 160;
export function markShortColumns(wrap: HTMLElement) {
  // Elements only (a test's stand-in table has none to mark).
  const element = (at: unknown): at is HTMLElement => typeof at === "object" && at !== null && "classList" in at && "children" in at;
  const heads = [...wrap.querySelectorAll<HTMLElement>(":scope > table > thead > tr > th")].filter(element);
  const rows = [...wrap.querySelectorAll<HTMLElement>(":scope > table > tbody > tr")].filter(element);
  heads.forEach((head, at) => {
    const cells = rows.map(row => row.children[at]).filter(element);
    const words = cells.map(cell => cell.querySelector<HTMLElement>(".dash-cell-text"));
    const short = head.classList.contains("dash-text-col") && !head.classList.contains("dash-pin-end") && cells.length > 0
      && words.every(one => !one || one.getBoundingClientRect().width <= SHORT_WORDS);
    for (const cell of [head, ...cells]) {
      if (short === ("short" in cell.dataset)) continue;
      if (short) cell.dataset.short = "";
      else delete cell.dataset.short;
    }
  });
}

/**
 * Round 5 (critic 2, item 7): a mention in a cell (a role with a long name) takes its cell's free width before it is
 * cut with "…": the table is laid out with it at 240px at most, then it may have the whole cell it got
 * (`--dash-cell-room`, index.css). Never more, so it never pushes the table past its width.
 */
export function fitMentionCells(wrap: HTMLElement) {
  const texts = [...wrap.querySelectorAll<HTMLElement>(":scope > table > tbody > tr > td .dash-cell-text")].filter(text => text.querySelector(":scope > .dash-dcm-mention"));
  if (!texts.length) return;
  for (const text of texts) { text.style.removeProperty("--dash-cell-room"); delete text.dataset.wide; }
  const rooms = texts.map(text => {
    const cell = text.closest("td");
    if (!cell) return 0;
    const style = getComputedStyle(cell);
    return cell.clientWidth - parseFloat(style.paddingLeft || "0") - parseFloat(style.paddingRight || "0");
  });
  texts.forEach((text, at) => {
    if (!(rooms[at]! > 240)) return;
    text.style.setProperty("--dash-cell-room", `${Math.floor(rooms[at]!)}px`);
    text.dataset.wide = "";
  });
}

/** Round 5: the short columns' one line taken back (`markShortColumns`); whether any had it. */
export function clearShort(wrap: HTMLElement): boolean {
  // Elements only (a test's stand-in table has none to clear).
  const marked = [...wrap.querySelectorAll<HTMLElement>(":scope > table [data-short]")].filter(cell => typeof cell.dataset === "object" && "short" in cell.dataset);
  for (const cell of marked) delete cell.dataset.short;
  return marked.length > 0;
}

/**
 * The least width of a tight table's pinned first column, in px of words (probe re-run R3), measured on first-cell
 * names in English, French and Japanese at 14px: at 128 a three-word name is one line ("Weekly game night" 126px,
 * "毎週のゲームナイト" 128) and names up to about 190px take two ("Rappel des règles du serveur"); at 112 that one
 * takes three, and 120 is the least for two. A column whose words are shorter keeps their width.
 */
const PIN_LEAST = 128;

/**
 * Kit 4: a table uses its width before it scrolls (probe re-run R1). Each time it is drawn or changes size, from the
 * start:
 * 1. Every column as wide as its words want: markdown columns uncapped, plain words wrapping at 240px.
 * 2. Too wide for its box: markdown columns at 240px, their cap then raised to the narrowest one's own column when
 *    that fits, so no line is cut short of its column's edge (`--dash-md-max`).
 * 3. Still too wide: tight (`data-tight`, index.css, from 480px of room). Plain words wrap down to their longest word,
 *    a label column is only as wide as its widest label, and cells keep 8px after their words. The pinned first
 *    column keeps its words' one-line width up to PIN_LEAST (`--dash-pin-least`), two lines at most.
 * 4. Still too wide: markdown columns down to 160px.
 * 5. Still too wide: not tight after all (words squeezed a word a line and the table scrolling anyway is the worst of
 *    both), and the table scrolls, its first column pinned. A phone (under 480px of room) always scrolls.
 */
export function fitMarkdownColumns(wrap: HTMLElement) {
  const heads = [...wrap.querySelectorAll<HTMLElement>(":scope > table > thead th.dash-md-col")];
  const texts = wrap.querySelector(":scope > table > thead :is(th.dash-text-col, th.dash-tag-col)") !== null;
  if (!heads.length && !texts) return;
  const set = (most: number | null) => { if (most === null) wrap.style.setProperty("--dash-md-max", "none"); else wrap.style.setProperty("--dash-md-max", `${most}px`); };
  const over = () => wrap.scrollWidth - wrap.clientWidth;
  /** With 240 fitting and room left, the cap goes up to the narrowest markdown column's words' room. */
  const raise = () => {
    const room = Math.min(...heads.map(head => { const style = getComputedStyle(head); return head.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight); }));
    if (room > 240) set(Math.floor(room));
  };
  delete wrap.dataset.tight;
  set(null);
  if (texts) markShortColumns(wrap);
  // Probe re-run R3: tight, the pinned first column keeps its words' one-line width, up to PIN_LEAST, so the middle
  // columns scroll before it is squeezed to a word a line. Measured here, at rest, where its words are one line.
  if (texts) {
    const pinned = [...wrap.querySelectorAll<HTMLElement>(":scope > table > tbody > tr > td.dash-pin-end .dash-cell-text")];
    const widest = Math.max(0, ...pinned.map(words => words.getBoundingClientRect().width));
    wrap.style.setProperty("--dash-pin-least", `${Math.ceil(Math.min(widest, PIN_LEAST))}px`);
  }
  if (over() <= 0) return;
  if (heads.length) {
    set(240);
    if (over() <= 0) { raise(); return; }
  }
  if (texts) {
    wrap.dataset.tight = "";
    if (over() <= 0) { if (heads.length) raise(); return; }
    // Round 5 (critic 2, the kit 4 regressions): short words keep one line only while the table still fits its width.
    // When it doesn't, they wrap as before kit 5 ("Self-promotion"), before the table scrolls sideways.
    if (clearShort(wrap) && over() <= 0) { if (heads.length) raise(); return; }
  }
  if (heads.length) {
    const most = Math.max(160, 240 - Math.ceil(over() / heads.length));
    set(most);
    if (over() > 0 && most > 160) set(160);
  }
  if (texts && over() > 0) delete wrap.dataset.tight;
  // Kit 5 (§5): a short table (three columns at most, a ticket's questions and answers) with a phone's room wraps its
  // words to fit before it scrolls (`data-tight="narrow"`, index.css), when that is enough. A wider one scrolls.
  const columns = wrap.querySelectorAll(":scope > table > thead th:not(.dash-rank, .dash-table-act, .dash-table-go, .dash-grip-cell)").length;
  if (texts && over() > 0 && wrap.clientWidth < 480 && columns <= 3) {
    wrap.dataset.tight = "narrow";
    if (over() > 0) delete wrap.dataset.tight;
  }
}

/** The thumb dragged with a pointer scrolls the table, as a scrollbar's does. */
function dragThumb(event: PointerEvent<HTMLElement>) {
  const thumb = event.currentTarget, wrap = thumb.closest<HTMLElement>(".dash-table-wrap");
  if (!wrap || event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  const from = event.clientX, start = wrap.scrollLeft, scale = wrap.scrollWidth / wrap.clientWidth;
  thumb.setPointerCapture(event.pointerId);
  const move = (next: globalThis.PointerEvent) => { wrap.scrollLeft = start + (next.clientX - from) * scale; };
  const end = () => { thumb.removeEventListener("pointermove", move); thumb.removeEventListener("pointerup", end); thumb.removeEventListener("pointercancel", end); };
  thumb.addEventListener("pointermove", move);
  thumb.addEventListener("pointerup", end);
  thumb.addEventListener("pointercancel", end);
}
function useScrollMarks(at: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const wrap = at.current;
    if (!wrap) return;
    markScrolled(wrap);
    // Once more after the first paint and once the fonts are in: the words' widths can change the table's.
    const frame = requestAnimationFrame(() => markScrolled(wrap));
    void document.fonts?.ready.then(() => markScrolled(wrap));
    if (typeof ResizeObserver === "undefined") return () => cancelAnimationFrame(frame);
    const observer = new ResizeObserver(() => markScrolled(wrap));
    observer.observe(wrap);
    if (wrap.firstElementChild) observer.observe(wrap.firstElementChild);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  }, [at]);
}
function TableRow({ node, row, index, columns, numbered, opens, over, locale, reorder, pinRight, lit = false }: { node: PageNode; row: unknown; index: number; columns: Column[]; numbered: boolean; opens: string | null; over?: boolean; locale: string; reorder: Reorder; pinRight: boolean; lit?: boolean }) {
  const host = usePageHost();
  const { t } = host;
  const press = useRowPress(opens, row, over);
  // The actions column's template keeps its `when` (`(row) => <Button when={row.can_ban} />`). A row that opens a window
  // with nothing in that cell ends on the chevron in its place.
  const acts = useShown(node.row ? [node.row] : [], row).length > 0;
  const go = opens !== null && !acts;
  const own = reorder.rowProps(index);
  // Round 5 (critic 2, item 10): its "You" tag after its name: the first column of people, else of words, else the first.
  const youAt = !lit ? -1 : [columns.findIndex(column => column.avatar), columns.findIndex(isTextColumn), 0].find(at => at >= 0)!;
  // Kit 5: the viewer's own row (`highlight`) is lit, and is the list's current one for a screen reader.
  return <tr role="row" {...own} className={cn(opens && "is-opens", lit && "is-lit", own.className)} aria-current={lit || undefined} onClick={press}>
    {reorder.on ? <td role="cell" className="dash-grip-cell dash-pin">{reorder.grip(index)}</td> : null}
    {numbered ? <td role="cell" data-label="#" className="dash-rank dash-pin">{index + 1}</td> : null}
    {columns.map((column, at) => {
      return <td key={column.key} role="cell" data-label={column.label} className={cn(at === 0 && "dash-pin dash-pin-end", column.align === "end" && "dash-num", column.format === "number" && "tabular-nums dash-count-cell", column.tag && "dash-tag-col", column.progress && "dash-progress-col", isTextColumn(column) && "dash-text-col",
        column.avatar && "dash-person-cell") || undefined}>
        {/* The first cell's words are the row's button for the keyboard; a link there gets a hidden one beside it. */}
        {opens && at === 0 && !column.channel ? <button type="button" className="dash-open"><Cell column={column} row={row} locale={locale} first /></button>
          : <>{<Cell column={column} row={row} locale={locale} first={at === 0} />}{opens && at === 0 ? <button type="button" className="dash-open sr-only">{t("Open")}</button> : null}</>}
        {at === youAt ? <YouTag /> : null}
      </td>;
    })}
    {node.row && acts ? <td role="cell" className={cn("dash-table-act", pinRight && "dash-pin-right")}><PlaceContext.Provider value="row"><NodeView node={node.row} scope={{ row }} /></PlaceContext.Provider></td>
      : go ? <td role="cell" className="dash-table-go" aria-hidden="true"><ChevronRight /></td>
        : node.row ? <td role="cell" className={cn("dash-table-act", pinRight && "dash-pin-right")} /> : null}
  </tr>;
}

/**
 * A List's rows: its template once for each, small and bare, by the row's rules (message.tsx). Whether its rows start
 * with a person, and which side columns they have, is decided once for the list from its template, so they line up.
 */
function ListRows({ node, props, rows, total = rows.length, dim, controlled = false }: { node: PageNode; props: Record<string, unknown>; rows: unknown[]; total?: number; dim?: boolean; controlled?: boolean }) {
  const { t, locale, config } = usePageHost();
  const mentions = useMentions();
  const opener = useOpener(props), opens = opener?.id ?? null;
  const shape = rowShape(node.row, opens !== null);
  const room = useRef<HTMLUListElement>(null);
  // Kit 3: its rows as cards, 2 or 3 across where the page has the room (`columns`, or a `<Section columns>` around it).
  // Each card is narrow whatever the list's width, so its rows keep their narrow shapes: the list is not measured.
  const inSection = useContext(ListColumnsContext);
  const cards = cardColumnsOf(node) ?? inSection;
  const unmeasured = useRef<HTMLUListElement>(null);
  useRoom(cards ? unmeasured : room);
  // Kit 4: put in order by hand (reorder.tsx), each row named for its handle by its first words. Not a grid of cards.
  const reorder = useReorder({ rows, keys: rowKeys(rows), spec: cards ? null : reorderSpec(props, rows, controlled, total),
    nameOf: (row, at) => rowWords(node.row, row, { config, locale, mentions, deleted: t("deleted-role"), locked: t("No Access") }) || t("Row {at}", { at: at + 1 }) });
  const keys = reorder.keys;
  const lit = highlightOf(props);
  useFollowRows(node, rows);
  return <RowSourceContext.Provider value={node}><ul ref={element => { room.current = element; reorder.setBody(element); reorder.setFrame(element); }}
    className={cn("dash-list", cards && `dash-cards dash-cards-${cards}`, shapeClasses(shape), dim && "is-stale", reorder.on && "has-grip")} aria-busy={dim || undefined}>
    <ListColumnsContext.Provider value={undefined}>
      <PlaceContext.Provider value="row">{reorder.rows.map((row, index) => <RowIndexContext.Provider key={keys[index]} value={index}><RowItem template={node.row} row={row} shape={shape} opens={opens} over={opener?.over} reorder={reorder} at={index} lit={isLit(lit, row)} /></RowIndexContext.Provider>)}</PlaceContext.Provider>
    </ListColumnsContext.Provider>
  </ul></RowSourceContext.Provider>;
}

/** Kit 4: a List row's first words (its first Text or Person), for the name of its handle ("Move Moderators"). */
function rowWords(template: PageNode | undefined, row: unknown, { config, locale, mentions, deleted, locked }: { config: Readonly<Record<string, unknown>>; locale: string; mentions: PageMentions; deleted: string; locked: string }): string {
  const first = rowParts(template).find(part => part.t === "Text" || part.t === "Person");
  if (!first) return "";
  const at: PageResolver = { config, row };
  if (first.t === "Person") { const name = resolveProps(first, at).name; return name === undefined || name === null ? "" : plain(name); }
  const format = resolveProps(first, at).format;
  const values = (first.c ?? []).flatMap(child => (isPageNode(child) ? [] : [resolveValue(child, at)]));
  if (format === "role") return values.map(value => roleWords(value, mentions.roles, deleted) ?? formatPageValue(value, undefined, locale)).join("");
  if (format === "channel") return values.map(value => channelWords(value, mentions.channels, locked) ?? formatPageValue(value, undefined, locale)).join("");
  const words = values.map(value => formatPageValue(value, undefined, locale)).join("");
  return format === "markdown" ? wordsOfMarkdown(words) : words === PAGE_MISSING_TEXT ? "" : words;
}

function RowItem({ template, row, shape, opens, over, reorder, at: index, lit = false }: { template?: PageNode; row: unknown; shape: RowShape; opens: string | null; over?: boolean; reorder: Reorder; at: number; lit?: boolean }) {
  const scope = { row };
  const parts = rowParts(template);
  const shown = useShown(parts, row);
  const press = useRowPress(opens, row, over);
  const titled = template?.t === "Section" && template.p?.title !== undefined;
  // A titled row's own Buttons, those that show: with none, a row that opens a window ends on the chevron too.
  const titledShown = useShown(titled && template && !isFold(template) ? kidsOf(template) : [], row);
  const message = !titled && shape.person && shown[0]?.t === "Person";
  const draw = (part: PageNode, key: number) => <NodeView key={key} node={part} scope={scope} />;
  const opener = opens ? { opens: true as const } : undefined;
  // Each row's own: it ends on the chevron when it opens a window and shows no Button (third addendum, item 13), and a
  // plain row's last Buttons that show take their own cell.
  const go = opens !== null && !(titled ? titledShown : shown).some(isControl);
  const end = !titled && !message && endButtons(parts).some(part => shown.includes(part));
  const own = reorder.rowProps(index);
  return <li {...own} className={cn("dash-item", message && "dash-msg", opens && "is-opens", message && go && "is-go", end && "has-end", !shown.some(isQuote) && "is-short", titled && template && isFold(template) && "has-fold", lit && "is-lit", own.className)}
    aria-current={lit || undefined} onClick={press}>
    {reorder.grip(index)}
    <LitRowContext.Provider value={lit}>
      {!template ? null
        : titled ? (shown.length ? <>{<NodeView node={template} scope={scope} />}{lit ? <YouTag /> : null}{opens ? <OpenHidden /> : null}{go ? <Chevron /> : null}</> : null)
          : message ? <MessageRow parts={shown} written={parts} row={row} shape={shape} draw={draw} opener={opener} go={go} />
            : <PlainRow parts={shown} written={parts} row={row} draw={draw} opener={opener} go={go} />}
    </LitRowContext.Provider>
  </li>;
}

/** A list's search found nothing, or its filters left nothing: says so, with a way back to everything. */
function NoMatches({ onClear }: { onClear: () => void }) {
  const { t } = usePageHost();
  return <div className="dash-empty">
    <span className="dash-empty-icon"><Search aria-hidden="true" /></span>
    <p className="dash-empty-title">{t("No matches.")}</p>
    <Button type="button" size="default" variant="grey" className={cn(BTN, GREY)} onClick={onClear}>{t("Show everything")}</Button>
  </div>;
}

/** Where what can be seen of `element` starts: the top of the nearest box it scrolls in, or the screen's top (0). */
function seenTop(element: Element): number {
  for (let at = element.parentElement; at; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at);
    if ((overflowY === "auto" || overflowY === "scroll") && at.scrollHeight > at.clientHeight) return Math.max(0, at.getBoundingClientRect().top);
  }
  return 0;
}

/**
 * A Table or List with a search, filters or numbered pages (docs/design/pages.md, Kit 2; spec 5.4), in one card: the
 * bar over the rows, the pager under them. Its fetch is its own, sent with what the person set; each search, filter
 * and page is an answer of its own. While a later one loads, the rows on screen stay, dimmed. The bar stays while the
 * list is loading (turned off), empty or failed. When the list got shorter under the viewer, the pager follows the
 * answer on screen and walks back to a page that has rows.
 */
function ControlledList({ node, scope }: { node: PageNode; scope: Scope }) {
  const host = usePageHost();
  const { t } = host;
  const place = useContext(PlaceContext);
  const props = resolveProps(node, { data: NO_DATA, config: host.config, row: scope?.row });
  const written = controlsOf(props) as ListControls;
  const of = node.p?.of;
  const index = dataIndexOf(of) ?? -1;
  // Kit 4: a filter whose choices the answer names takes them from the last answer the list had (`withChoices`).
  const answered = useRef<unknown>(undefined);
  const controls = withChoices(written, answered.current);
  const at = useFetchRow();
  // One state for each list, and in a Window for each row it was opened for.
  const key = `${index}:${JSON.stringify(fetchArgs(host.tree.data[index], { config: host.config, row: at.row }))}`;
  const [state, setState] = useListState(key, controls);
  const latest = useRef(state);
  latest.current = state;
  const steps = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  useRoom(box);
  const set = (next: ListState) => { latest.current = next; setState(next); };
  const timer = useMemo(() => new SearchTimer(q => {
    if (q === latest.current.q) return;
    steps.current = 0;
    set({ ...latest.current, q, page: 1, endsAt: undefined });
  }), []);
  useEffect(() => () => timer.cancel(), [timer]);
  const indexes = dataIndexes(node);
  const { states, retry } = host.useData(indexes, { ...at, args: new Map([[index, listArgs(controls, state)]]), keep: true });
  const list = states.get(index);
  const others = indexes.filter(other => other !== index).map(other => states.get(other));
  const data: unknown[] = [];
  for (const [i, one] of states) if (one.status === "ready") data[i] = one.value;
  const ready = list?.status === "ready" && others.every(one => one?.status === "ready");
  const stale = list?.status === "ready" && list.stale === true;
  const answer: Answer | null = ready ? answerOf(of, data, controls) : null;
  // The object the rows are in, for the filters whose choices it names (drawn with this answer, sent from the next).
  if (list?.status === "ready" && of && !("args" in of) && "data" in of && of.path.at(-1) === "rows") answered.current = resolvePath(list.value, of.path.slice(0, -1));
  const shown = withChoices(written, answered.current);
  // After an answer: a page past the end, or an empty page that is not the first, fetches the right one instead.
  useEffect(() => {
    if (!answer || stale) return;
    const next = settle(latest.current, answer, controls, steps.current);
    if (next) { steps.current++; set(next); } else steps.current = 0;
  });
  const onPage = (page: number) => {
    steps.current = 0;
    set({ ...latest.current, page });
    // The list's top comes into view when it is above what can be seen: the screen's top, or the top of the box the
    // page scrolls in (the chat's preview panel starts lower down the screen).
    const list = box.current;
    if (list && list.getBoundingClientRect().top < seenTop(list)) list.scrollIntoView({ block: "start" });
  };
  const clear = () => { steps.current = 0; timer.cancel(); set(firstState(controls)); };
  const failed = [list, ...others].find((one): one is Extract<DataState, { status: "error" }> => one?.status === "error");
  const first = !ready && !failed;
  const rows = answer ? answer.rows.slice(0, controls.limit) : [];
  const words = <p className="sr-only">{t("Loading…")}</p>;
  const body = failed ? <PlaceContext.Provider value="card"><DataError node={node} error={failed.error} retry={retry} /></PlaceContext.Provider>
    : first ? (node.t === "List" ? <ListLoading node={node} words={words} /> : <PlaceContext.Provider value="card"><TableLoading node={node} words={words} /></PlaceContext.Provider>)
      : !rows.length ? (narrowed(shown, state) ? <NoMatches onClear={clear} /> : <PlaceContext.Provider value="card"><Empty text={asText(props.empty)} /></PlaceContext.Provider>)
        : node.t === "List" ? <ListRows node={node} props={props} rows={rows} dim={stale} controlled />
          // Kit 5: a column's zone may read the table's own answer, which the props here were resolved without.
          : <TableRows node={node} props={node.p?.columnZones ? { ...props, columnZones: resolveProp(node.p.columnZones, { data, config: host.config, row: scope?.row }) } : props} rows={rows} dim={stale} controlled />;
  return carded(place, <div ref={box} className="dash-listbox">
    {controls.search !== undefined || controls.filters.length ? <ControlsBar controls={shown} state={state} timer={timer} off={first}
      set={next => { steps.current = 0; set(next); }} /> : null}
    <MentionsScope states={states} indexes={indexes}><PicturesScope states={states} indexes={indexes}>{body}</PicturesScope></MentionsScope>
    {controls.paged && answer && rows.length ? <Pager controls={controls} state={state} answer={answer} onPage={onPage} /> : null}
  </div>);
}

/** A list's answer: its rows, and with pages the `total` beside them (`of` reads `….rows`; the total is `….total`). */
function answerOf(of: PageProp | undefined, data: readonly unknown[], controls: ListControls): Answer {
  const rows = rowsOf(of && !("args" in of) ? resolveValue(of, { data }) : undefined);
  if (!controls.paged || !of || "args" in of || !("data" in of)) return { rows };
  const path = of.path.at(-1) === "rows" ? [...of.path.slice(0, -1), "total"] : null;
  const total = path ? resolvePath(data[of.data], path) : undefined;
  return { rows, ...(typeof total === "number" && Number.isFinite(total) && total >= 0 ? { total: Math.floor(total) } : {}) };
}

/**
 * An open row's window (spec 6.4): its head (the Person, the `<Text title>` or the title words, and the small lines
 * under it), its body, and the Buttons at its very end as its footer. The head reads only the row, so it is whole at
 * once; the parts with a fetch show their own loading. When every fetch in it is the bot's no in the same words, the
 * words say it once under the head.
 *
 * Kit 5: `back`, it is open over the window of that title (spec 2), and `under`, one is open over it. Spec 3: when
 * its content ends in its one Form, that Form's buttons are its footer's, on the right.
 */
function WindowView({ node, row, from, back, under, onClose }: { node: PageNode; row: unknown; from: HTMLElement | null; back?: string; under?: boolean; onClose: () => void }) {
  const host = usePageHost();
  const title = windowTitle(node, host.config);
  const layout = useMemo(() => windowLayout(node.row), [node]);
  return <WindowRowContext.Provider value={{ row }}>
    <WindowInside node={node} row={row} title={title} layout={layout} from={from} back={back} under={under} onClose={onClose} />
  </WindowRowContext.Provider>;
}
/** A Window's own title: fixed words. */
const windowTitle = (node: PageNode, config: Readonly<Record<string, unknown>>) => asText(resolveProps(node, { data: NO_DATA, config }).title) ?? "";
const NO_PARTS: readonly PageNode[] = [];

/** Every `tree.data` index a part reads, at any depth (not in a list's own template, whose row is its own). */
function readsOf(node: PageNode | undefined, into = new Set<number>()): Set<number> {
  if (!node) return into;
  for (const index of dataIndexes(node)) into.add(index);
  for (const condition of [node.p?.when, node.p?.unless]) {
    const index = dataIndexOf(condition);
    if (index !== undefined) into.add(index);
  }
  // Kit 3: what a closed fold holds is read when it opens, not with the window.
  if (isFold(node)) return into;
  for (const kid of kidsOf(node)) readsOf(kid, into);
  if (node.t === "Window" || node.t === "Section") readsOf(node.row, into);
  return into;
}

function WindowInside({ node, row, title, layout, from, back, under, onClose }: { node: PageNode; row: unknown; title: string; layout: ReturnType<typeof windowLayout>; from: HTMLElement | null; back?: string; under?: boolean; onClose: () => void }) {
  const host = usePageHost();
  const { t, locale } = host;
  const scope = { row };
  const sub = useShown(layout.sub, row);
  const foot = useShown(layout.foot, row);
  // Spec 3: the Form whose buttons are the footer's, while it shows.
  const form = useShown(layout.form ? [layout.form] : NO_PARTS, row)[0];
  const reads = [...readsOf(node.row)].sort((a, b) => a - b);
  const { states } = host.useData(reads, { row });
  const refusals = reads.map(index => states.get(index)).map(state => (state?.status === "error" ? refusalOf(state.error) : null));
  const refused = reads.length > 0 && refusals.every(words => words !== null && words === refusals[0]) ? refusals[0] : null;
  // Some of its data is still coming (not yet in, nor failed): the window keeps room for it (window.tsx).
  const loading = reads.some(index => { const state = states.get(index); return !state || state.status === "loading"; });
  const at: PageResolver = { config: host.config, row };
  const head = layout.head?.t === "Person" ? (() => {
    const p = resolveProps(layout.head, at);
    return <div className="dash-window-who">
      <PersonView name={p.name} avatar={p.avatar} detail={p.detail} time={layout.head.p?.time ? p.time ?? null : undefined} size="head" />
      {sub.length ? <div className="dash-window-sub is-person"><MetaLine parts={sub} row={row} /></div> : null}
    </div>;
  })() : <div className="dash-window-who">
    <h2 className="dash-window-name">{layout.head ? textParts(layout.head.c, at, undefined, locale) : title}</h2>
    {sub.length ? <div className="dash-window-sub"><MetaLine parts={sub} row={row} /></div> : null}
  </div>;
  const body = refused !== null
    ? <div role="alert" className="dash-refuse dash-window-refused"><CircleAlert aria-hidden="true" /><div className="dash-refuse-text"><p>{refused}</p></div></div>
    : <PlaceContext.Provider value="window"><LiveLine><Blocks nodes={layout.body} scope={scope} /></LiveLine></PlaceContext.Provider>;
  const footer = <PlaceContext.Provider value="foot">{foot.map(button => <NodeView key={layout.foot.indexOf(button)} node={button} scope={scope} />)}</PlaceContext.Provider>;
  const footed = refused === null ? form : undefined;
  const footedButtons = footed ? formButtons(footed, resolveProps(footed, at), t("Submit"), false, at).length : 0;
  return <RowWindow title={title} row={row} from={from} head={head} body={body} foot={refused !== null ? null : footer} buttons={refused !== null ? 0 : foot.length}
    form={footed} formButtons={footedButtons} back={back} under={under} loading={loading} onClose={onClose} />;
}

function TabsBlock({ tabs, scope, at }: { tabs: PageNode[]; scope: Scope; at: PageResolver }) {
  const [active, setActive] = useState("0");
  // Only the shown tab is mounted, so leaving it would throw away what a Settings block in it has unsaved: that press
  // is held back. A Settings block outside the tabs is not under this guard and holds no tab back.
  const guard = useUnsavedGuard();
  if (!tabs.length) return null;
  return <TabsPrimitive.Root className="dash-tabs" value={tabs[Number(active)] ? active : "0"} onValueChange={next => guard.leave(() => setActive(next))}>
    <TabsPrimitive.List className="dash-tabs-list">
      {/* Radix focuses a pressed tab from code, which browsers ring like keyboard focus. data-pointer marks a tab
          pressed with a mouse or a finger until a key or leaving it, so the ring is for the keyboard only. */}
      {tabs.map((tab, index) => <TabsPrimitive.Trigger key={index} value={String(index)} className="dash-tab"
        onPointerDown={event => { event.currentTarget.dataset.pointer = ""; }}
        onKeyDown={event => { delete event.currentTarget.dataset.pointer; }}
        onBlur={event => { delete event.currentTarget.dataset.pointer; }}>{asText(resolveProps(tab, at).title) ?? ""}<TabCount tab={tab} /></TabsPrimitive.Trigger>)}
    </TabsPrimitive.List>
    {/* Only the shown tab is mounted, so what is in the others loads when it opens. */}
    <UnsavedGuarded guard={guard}>
      {tabs.map((tab, index) => <TabsPrimitive.Content key={index} value={String(index)} className="dash-tab-panel">
        <Blocks nodes={kidsOf(tab)} scope={scope} />
      </TabsPrimitive.Content>)}
    </UnsavedGuarded>
  </TabsPrimitive.Root>;
}

/**
 * Kit 4: a Tab's `count` (spec 7), Discord's red badge after its title, for things waiting on someone: from data or a
 * setting, never the row. Its data loads with the tabs, while its tab is not shown. Nothing while it loads, when it
 * fails, or at 0; "99+" past 99.
 */
function TabCount({ tab }: { tab: PageNode }) {
  const host = usePageHost();
  const prop = tab.p?.count;
  const index = dataIndexOf(prop);
  const { states } = host.useData(index === undefined ? NO_INDEXES : [index], useFetchRow());
  if (!prop || "args" in prop || "row" in prop) return null;
  const data: unknown[] = [];
  if (index !== undefined) {
    const state = states.get(index);
    if (state?.status !== "ready") return null;
    data[index] = state.value;
  }
  const shown = countWords(resolveValue(prop, { data, config: host.config }));
  // A space before it, so the tab's name reads "Reports 3", not "Reports3".
  return shown ? <>{" "}<span className="dash-tab-count">{shown}</span></> : null;
}
const NO_INDEXES: readonly number[] = [];
/** A count as the badge says it: a whole number from 1, "99+" past 99; null for nothing to say. */
export function countWords(value: unknown): string | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 1) return null;
  return n > 99 ? "99+" : String(Math.floor(n));
}

function ImageBlock({ src, alt, width, height }: { src: unknown; alt: string; width: unknown; height: unknown }): ReactNode {
  const { t } = usePageHost();
  // Kit 5: one of the server's pictures loads from its signed link; anything else through the image proxy.
  const picture = usePictureSrc();
  const url = picture(src) ?? imageUrl(src, usePageHost().imageHost);
  const w = typeof width === "number" && width > 0 ? Math.min(width, 2000) : undefined;
  const h = typeof height === "number" && height > 0 ? Math.min(height, 2000) : undefined;
  if (!url) return <div role="img" aria-label={alt || t("Image unavailable")} className="grid min-h-16 place-items-center rounded-lg border border-dashed p-3 text-center text-xs text-muted-foreground">{alt || t("Image unavailable")}</div>;
  return <img src={url} alt={alt} width={w} height={h} loading="lazy" decoding="async" referrerPolicy="no-referrer" className="h-auto max-w-full rounded-lg" />;
}

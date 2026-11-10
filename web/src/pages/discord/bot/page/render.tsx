import { createContext, Fragment, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleAlert, Inbox, RefreshCw, Search } from "lucide-react";
import { Tabs as TabsPrimitive } from "radix-ui";
import { isPageNode, resolvePath, resolveProps, resolveValue, PAGE_LIMITS, type PageFormat, type PageNode, type PageProp, type PageResolver, type PageValue } from "@shared/pages";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { ActionButton, BTN, ErrorDetails, FormBlock, GREY } from "./actions";
import { DiscordLinkView, PersonView, TagView } from "./cells";
import { ChartView } from "./chart";
import { ControlsBar, controlsOf, listArgs, narrowed, Pager, SearchTimer, settle, useListState, type Answer, type ListControls } from "./controls";
import { formatPageValue, imageUrl, keyPath, plain } from "./format";
import { dataIndexes, describeValue, errorHeadline, isVersionChanged, dataIndexOf, fetchArgs, PageHostProvider, refusalOf, useFetchRow, usePageHost, type DataState, type ListState, type PageHost } from "./host";
import { isCut, Tip } from "./tip";
import { UnsavedGuarded, useUnsavedGuard } from "./unsaved-guard";

/**
 * The page renderer (docs/design/pages.md §4 and §7): one trusted component per node type, in a fixed switch. An
 * unknown type renders nothing and logs. Every bot string is a React text child or an alt/aria attribute: no
 * HTML, no markdown, no links, and no `style` or `className` from the tree.
 *
 * The look is the dashboard block in index.css (`dash-*`). It lays out by the width the page has (a container),
 * never the window's: the same page is right in the full-size dashboard, the chat's preview window and on a phone.
 */

/** The row inside a List's or Table's template; null outside one. */
type Scope = { row: unknown } | null;
const NO_DATA: readonly unknown[] = [];

/**
 * Where a block sits. On the page, a table, list, chart or form is its own card. In a section's card it lies flush,
 * with no second border. In a list row or a table cell it is small and bare.
 */
type Place = "page" | "card" | "row";
const PlaceContext = createContext<Place>("page");
/** What lies flush in a card, edge to edge. Everything else gets the card's padding. */
const FLUSH: ReadonlySet<string> = new Set(["Table", "List", "Chart", "Form"]);
/** What draws its own tiles or cards, so a section holding one is a heading over them, not a card around them. */
const OWN_CARDS: ReadonlySet<string> = new Set(["Stat", "Section", "Tabs", "Settings"]);

export function PageView({ host }: { host: PageHost }) {
  // The tips' provider is the page's own, so they work wherever a page is drawn. They wait as long as the app's.
  return <TooltipProvider delayDuration={300}><PageHostProvider value={host}><NodeView node={host.tree.root} scope={null} /></PageHostProvider></TooltipProvider>;
}

/** A tile's line in full, while it is cut short. */
const whole = (main: string) => (line: HTMLElement) => isCut(line) ? { main } : null;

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
  const { states, retry } = host.useData(indexes, useFetchRow());
  const failed = indexes.map(index => states.get(index)).find((state): state is Extract<DataState, { status: "error" }> => state?.status === "error");
  if (failed) return <DataError node={node} error={failed.error} retry={retry} />;
  if (indexes.some(index => states.get(index)?.status !== "ready")) return <Loading node={node} />;
  const data: unknown[] = [];
  for (const index of indexes) data[index] = (states.get(index) as Extract<DataState, { status: "ready" }>).value;
  return <Ready node={node} scope={scope} data={data} />;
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
 * A table that is loading: its heading strip and one-line rows where the page has room, each with a shape at the
 * right for every number column. On a phone, the rows a table of one or two columns has there (a number over its
 * column's name), or for a wider one a line for each column. As many rows as the table's `limit`, five at most.
 */
function TableLoading({ node, words }: { node: PageNode; words: ReactNode }) {
  const place = useContext(PlaceContext);
  const props = usePropsSoFar(node);
  const columns = columnsOf(props.columns);
  const numbered = props.numbered === true;
  const fold = columns.length > 2 || Boolean(node.row);
  const ends = columns.filter(column => column.align === "end");
  const rows = Math.min(5, limitOf(props.limit));
  const rank = numbered ? <Skel width={12} height={14} className="dash-skel-rank" /> : null;
  return carded(place, <div className={cn("dash-table-loading", fold && "is-fold")} aria-busy="true">
    {words}
    <div className="dash-skel-head">
      {numbered ? <Skel width={12} height={10} className="dash-skel-rank" /> : null}
      <Skel width={48} height={10} />
      <span className="dash-skel-ends">{ends.map(column => <span key={column.key} className="dash-skel-end"><Skel width={40} height={10} /></span>)}</span>
    </div>
    {Array.from({ length: rows }, (_, index) => <div key={index} className="dash-skel-row">
      <div className="dash-skel-line">
        {rank}
        <Skel width={LOADING_WIDTHS[index % 3]!} height={14} />
        <span className="dash-skel-ends">{ends.map(column => <span key={column.key} className="dash-skel-end"><Skel width={40} height={14} /><Skel width={32} height={10} /></span>)}</span>
      </div>
      {fold ? [...(numbered ? ["#"] : []), ...columns.map(column => column.key)].map(key => <div key={key} className="dash-skel-cell"><Skel width={56} height={10} /><Skel width={72} height={14} /></div>) : null}
    </div>)}
  </div>);
}

/** The first part of a List's row (or a Window's content): the root's, or its own first child when it is a Section with no title. */
export function firstPart(root: PageNode | undefined): PageNode | undefined {
  if (!root) return undefined;
  return root.t === "Section" && root.p?.title === undefined ? kidsOf(root)[0] : root;
}

/**
 * A List's first load (C11): three still rows, the picture (when its rows start with a person) and lines of words
 * only. No blocks for a tag or buttons, no pulse. Not ten: these lists are short far more often than full.
 */
function ListLoading({ node, words }: { node: PageNode; words?: ReactNode }) {
  const person = firstPart(node.row)?.t === "Person";
  return <div className="dash-list" aria-busy="true">
    {words}
    {LOADING_WIDTHS.map(width => <div key={width} className={cn("dash-item is-loading", person && "has-pic")}>
      {person ? <span className="dash-skel dash-skel-pic" /> : null}
      <span className="dash-skel-lines"><Skel width={width} height={14} className="my-[3px]" /><Skel width={Math.round(width * 1.4)} height={10} /></span>
    </div>)}
  </div>;
}

/** Quiet blocks in the shape of what is coming, so nothing on the page moves when it comes. */
function Loading({ node }: { node: PageNode }) {
  const { t } = usePageHost();
  const place = useContext(PlaceContext);
  const props = usePropsSoFar(node);
  const words = <p className="sr-only">{t("Loading…")}</p>;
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
      <Skel width="100%" height={168} />
      {/* More than one thing drawn: the line of names under the chart. */}
      {Array.isArray(props.y) && props.y.length > 1 ? <Skel width={120} height={10} className="dash-skel-legend" /> : null}
    </div></ChartCard>;
    case "Text": return <div aria-busy="true">{words}<Skel width={160} height={14} className="my-[3px]" /></div>;
    case "Button": return <div aria-busy="true">{words}<Skel width={96} height={32} /></div>;
    default: return padded(place, node, <div aria-busy="true">{words}<Skel width="100%" height={40} /></div>);
  }
}

function DataError({ node, error, retry }: { node: PageNode; error: { status: number; code: string; message: string; runId?: string; retryAfterMs?: number }; retry: () => void }) {
  const host = usePageHost();
  const { t } = host;
  const place = useContext(PlaceContext);
  const text = errorHeadline(error, t);
  // The owner's detail is for a crash. A refusal's words are the sentence itself.
  const detail = refusalOf(error) === null && host.isOwner && error.message ? `${error.message}${error.runId ? ` · ${t("Run {runId}", { runId: error.runId })}` : ""}` : "";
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

/** What a value reads that isn't there: a data or row field (not a setting, which a bot may leave unset). */
export function missingFields(node: PageNode, at: PageResolver, host: PageHost): string[] {
  const out: string[] = [];
  const check = (value: PageValue) => { if (("data" in value || "row" in value) && resolveValue(value, at) === undefined) out.push(describeValue(value, host.tree)); };
  for (const [name, prop] of Object.entries(node.p ?? {})) if (!("args" in prop) && name !== "of") check(prop);
  for (const child of node.c ?? []) if (!isPageNode(child)) check(child);
  return out;
}

const SIZE = { sm: "text-xs", md: "text-sm", lg: "text-base font-semibold text-dc-strong" } as const;
const TONE = { default: "", muted: "text-muted-foreground", success: "text-dc-green-text", warning: "text-warning", danger: "text-dc-red-soft" } as const;

const asText = (value: unknown) => (value === undefined || value === null ? undefined : plain(value));
const pick = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined => allowed.find(option => option === value);
const rowsOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const limitOf = (value: unknown) => Math.min(PAGE_LIMITS.rows, Math.max(1, typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : PAGE_LIMITS.rowsDefault));
const kidsOf = (node: PageNode): PageNode[] => (node.c ?? []).filter(isPageNode);

/** How many tiles go across when the page has the room: what the section asked for, else what divides them evenly. */
const tilesAcross = (count: number, asked?: 2 | 3) => asked ?? (count <= 2 ? 2 : count % 3 === 0 && count % 4 !== 0 ? 3 : 4);

/** A node's children, in order. Stats that follow each other share one row of tiles. */
function Blocks({ nodes, scope, across }: { nodes: readonly PageNode[]; scope: Scope; across?: 2 | 3 }) {
  const out: ReactNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.t !== "Stat") { out.push(<NodeView key={i} node={node} scope={scope} />); continue; }
    let end = i;
    while (nodes[end]?.t === "Stat") end++;
    const count = end - i, n = tilesAcross(count, across);
    // One or two tiles would each stretch across half the page, so they keep the width of three across. A section
    // that asks for two across and holds one or two tiles means the same thing: it has no third to give room to.
    out.push(<div key={i} className={cn("dash-stats", n > 2 && `dash-stats-${n}`, n === 2 && count <= 2 && "dash-stats-few")}>{nodes.slice(i, end).map((stat, k) => <NodeView key={k} node={stat} scope={scope} />)}</div>);
    i = end - 1;
  }
  return <>{out}</>;
}

/** A card's inside: tables, lists, charts and forms edge to edge, everything else together in the card's padding. */
function CardBlocks({ nodes, scope }: { nodes: readonly PageNode[]; scope: Scope }) {
  const out: ReactNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (FLUSH.has(node.t)) { out.push(<NodeView key={i} node={node} scope={scope} />); continue; }
    let end = i;
    while (nodes[end] && !FLUSH.has(nodes[end]!.t)) end++;
    out.push(<div key={i} className="dash-card-body">{nodes.slice(i, end).map((child, k) => <NodeView key={k} node={child} scope={scope} />)}</div>);
    i = end - 1;
  }
  return <PlaceContext.Provider value="card">{out}</PlaceContext.Provider>;
}

function SectionBlock({ node, props, scope }: { node: PageNode; props: Record<string, unknown>; scope: Scope }) {
  const place = useContext(PlaceContext);
  const title = asText(props.title), description = asText(props.description);
  const columns = props.columns === 2 || props.columns === 3 ? props.columns : undefined;
  const kids = kidsOf(node);
  // Inside a list row or a table cell: a small heading over its lines.
  if (place !== "page") return <section className="dash-row" aria-label={title}>
    {title ? <h3 className="dash-row-title">{title}</h3> : null}
    {description ? <p className="dash-sub">{description}</p> : null}
    <Blocks nodes={kids} scope={scope} across={columns} />
  </section>;
  // A titled section is a card, unless it has columns or holds things that are cards or tiles themselves.
  if (title && !columns && !kids.some(kid => OWN_CARDS.has(kid.t))) return <section className="dash-card" aria-label={title}>
    <div className="dash-card-head"><div className="dash-card-words">
      <h3 className="dash-card-title">{title}</h3>
      {description ? <p className="dash-card-note">{description}</p> : null}
    </div></div>
    <CardBlocks nodes={kids} scope={scope} />
  </section>;
  const tiles = kids.length > 0 && kids.every(kid => kid.t === "Stat");
  return <section className="dash-stack" aria-label={title}>
    {title || description ? <div className="dash-stack-head">
      {title ? <h3 className="dash-card-title">{title}</h3> : null}
      {description ? <p className="dash-card-note">{description}</p> : null}
    </div> : null}
    {columns && !tiles
      ? <div className={`dash-cols dash-cols-${columns}`}>{kids.map((kid, index) => <NodeView key={index} node={kid} scope={scope} />)}</div>
      : <Blocks nodes={kids} scope={scope} across={columns} />}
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
  const format = pick<PageFormat>(props.format, ["number", "percent", "date", "datetime", "relative", "duration", "user"]);
  switch (node.t) {
    case "Page": {
      const title = asText(props.title);
      return <div className="dash-page">
        {title ? <div className="dash-head"><h2 className="dash-title">{title}</h2></div> : null}
        <Blocks nodes={kidsOf(node)} scope={scope} />
      </div>;
    }
    case "Section": return <SectionBlock node={node} props={props} scope={scope} />;
    case "Text": {
      const text = (node.c ?? []).map(child => (isPageNode(child) ? "" : formatPageValue(resolveValue(child, at), format, locale))).join("");
      return <p className={cn("whitespace-pre-wrap break-words", SIZE[pick(props.size, ["sm", "md", "lg"]) ?? "md"], TONE[pick(props.tone, ["default", "muted", "success", "warning", "danger"]) ?? "default"])}>{text}</p>;
    }
    case "Stat": {
      const label = asText(props.label) ?? "", value = formatPageValue(props.value, format, locale), hint = asText(props.hint);
      // Each line is cut with "…" when the tile is too narrow for it. Pointing at it then shows the whole of it, in
      // the app's own tip.
      return <div className="dash-stat">
        <Tip text={whole(label)}><div className="dash-stat-label">{label}</div></Tip>
        <Tip text={whole(value)}><div className="dash-stat-value">{value}</div></Tip>
        {hint ? <Tip text={whole(hint)}><div className="dash-stat-hint">{hint}</div></Tip> : null}
      </div>;
    }
    case "Table": {
      const rows = rowsOf(props.of).slice(0, limitOf(props.limit));
      if (!rows.length) return <Empty text={asText(props.empty)} />;
      return carded(place, <TableRows node={node} props={props} rows={rows} />);
    }
    case "List": {
      const rows = rowsOf(props.of).slice(0, limitOf(props.limit));
      if (!rows.length) return <Empty text={asText(props.empty)} />;
      return carded(place, <ListRows node={node} rows={rows} />);
    }
    case "Chart": {
      const rows = rowsOf(props.of);
      const y = typeof props.y === "string" ? props.y : Array.isArray(props.y) ? props.y.filter((key): key is string => typeof key === "string") : [];
      const label = asText(props.label);
      // By itself on the page, a chart's name is its card's heading, with points to draw or without.
      return <ChartCard label={label}>
        {rows.length
          ? <ChartView rows={rows} kind={props.kind === "line" ? "line" : "bar"} x={typeof props.x === "string" ? props.x : ""} y={y} label={label} format={format} locale={locale} fallbackLabel={t("Chart")} />
          : <Empty text={asText(props.empty)} chart />}
      </ChartCard>;
    }
    case "Form": return <FormBlock node={node} at={at} props={props} place={place} />;
    case "Field": return null; // Only inside a Form (FormBlock draws it).
    case "Button": {
      if (typeof props.action !== "string") return null;
      return <ActionButton node={node} at={at} method={props.action} label={asText(props.label) ?? props.action} args={props.args && typeof props.args === "object" ? props.args as Record<string, unknown> : {}}
        confirm={asText(props.confirm) || undefined} tone={props.tone === "danger" ? "danger" : "default"} place={place} />;
    }
    case "Tabs": return <TabsBlock tabs={kidsOf(node).filter(child => child.t === "Tab")} scope={scope} at={at} />;
    case "Tab": return <Blocks nodes={kidsOf(node)} scope={scope} />;
    case "Image": return <ImageBlock src={props.src} alt={asText(props.alt) ?? ""} width={props.width} height={props.height} />;
    case "Settings": return <Fragment>{host.renderSettings(Array.isArray(props.fields) ? props.fields.filter((key): key is string => typeof key === "string") : undefined)}</Fragment>;
    case "Person": return <PersonView name={props.name} avatar={props.avatar} detail={props.detail} time={node.p?.time ? props.time ?? null : undefined} />;
    case "Tag": return <TagView text={props.text} tone={props.tone} />;
    case "DiscordLink": return <LinkPart node={node} props={props} />;
    default:
      console.warn("Unknown page component", (node as { t?: unknown }).t);
      return null;
  }
}

/** `chart`: in place of a chart, so as tall as one. */
function Empty({ text, chart }: { text?: string; chart?: boolean }) {
  const { t } = usePageHost();
  const place = useContext(PlaceContext);
  const words = text || t("Nothing here yet.");
  if (place === "row") return <p className="dash-sub">{words}</p>;
  return carded(place, <div className={cn("dash-empty", chart && "is-chart")}>
    <span className="dash-empty-icon"><Inbox aria-hidden="true" /></span>
    <p className="dash-empty-title">{words}</p>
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
interface Column { key: string; label: string; format?: PageFormat; align: "start" | "end"; avatar?: string; tag?: string; channel?: string; message?: string }
const fieldName = (value: unknown) => (typeof value === "string" && value ? value : undefined);
function columnsOf(value: unknown): Column[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((column: unknown) => {
    if (!column || typeof column !== "object") return [];
    const c = column as Record<string, unknown>;
    if (typeof c.key !== "string") return [];
    const avatar = fieldName(c.avatar), tag = avatar ? undefined : fieldName(c.tag), channel = avatar || tag ? undefined : fieldName(c.channel);
    return [{ key: c.key, label: typeof c.label === "string" ? c.label : c.key, format: avatar || tag || channel ? undefined : pick<PageFormat>(c.format, ["number", "percent", "date", "datetime", "relative", "duration", "user"]),
      align: c.align === "end" ? "end" as const : "start" as const, avatar, tag, channel, message: channel ? fieldName(c.message) : undefined }];
  });
}

/** What a cell shows: the field as text, or the cell's kind. */
function Cell({ column, row, locale }: { column: Column; row: unknown; locale: string }) {
  const field = (name: string) => resolvePath(row, keyPath(name));
  if (column.avatar) return <PersonView name={field(column.key)} avatar={field(column.avatar)} size="cell" />;
  if (column.tag) return <TagView text={field(column.key)} tone={field(column.tag)} />;
  if (column.channel) return <DiscordLinkView to={{ channel: field(column.channel), message: column.message ? field(column.message) : undefined }} name={field(column.key) ?? ""} kind="channel" />;
  return <>{formatPageValue(field(column.key), column.format, locale)}</>;
}

/**
 * A table where the page has room. Under 560px of page width a table with more than two columns (the row's number
 * aside) folds: each row is a small block and each cell a line with its column's name beside it. One with two or
 * fewer stays one line a row, and a number says what it counts under itself. The roles are spelled out because a
 * folded table is no longer laid out as one, and a browser would otherwise stop reading it as rows and cells.
 */
function TableRows({ node, props, rows, dim }: { node: PageNode; props: Record<string, unknown>; rows: unknown[]; dim?: boolean }) {
  const { t, locale } = usePageHost();
  const columns = columnsOf(props.columns);
  const numbered = props.numbered === true;
  const fold = columns.length > 2 || Boolean(node.row);
  return <div className={cn("dash-table-wrap", dim && "is-stale")} aria-busy={dim || undefined}>
    <table role="table" className={cn("dash-table", fold && "dash-table-fold", columns.length > 3 && "is-wide")}>
      <thead role="rowgroup">
        <tr role="row">
          {numbered ? <th role="columnheader" scope="col" className="dash-rank">#</th> : null}
          {columns.map(column => <th key={column.key} role="columnheader" scope="col" className={cn(column.align === "end" && "dash-num", column.tag && "dash-tag-col") || undefined}>{column.label}</th>)}
          {node.row ? <th role="columnheader" scope="col" className="dash-table-act"><span className="sr-only">{t("Actions")}</span></th> : null}
        </tr>
      </thead>
      <tbody role="rowgroup">
        {rows.map((row, index) => <tr key={index} role="row">
          {numbered ? <td role="cell" data-label="#" className="dash-rank">{index + 1}</td> : null}
          {columns.map(column => <td key={column.key} role="cell" data-label={column.label} className={cn(column.align === "end" && "dash-num", column.format === "number" && "tabular-nums dash-count-cell", column.tag && "dash-tag-col") || undefined}>
            <Cell column={column} row={row} locale={locale} />
          </td>)}
          {node.row ? <td role="cell" className="dash-table-act"><PlaceContext.Provider value="row"><NodeView node={node.row} scope={{ row }} /></PlaceContext.Provider></td> : null}
        </tr>)}
      </tbody>
    </table>
  </div>;
}

/** A List's rows: its template once for each, small and bare. */
function ListRows({ node, rows, dim }: { node: PageNode; rows: unknown[]; dim?: boolean }) {
  return <ul className={cn("dash-list", dim && "is-stale")} aria-busy={dim || undefined}>
    <PlaceContext.Provider value="row">{rows.map((row, index) => <li key={index} className="dash-item">{node.row ? <NodeView node={node.row} scope={{ row }} /> : null}</li>)}</PlaceContext.Provider>
  </ul>;
}

/** A list's search found nothing, or its filters left nothing: says so, with a way back to everything. */
function NoMatches({ onClear }: { onClear: () => void }) {
  const { t } = usePageHost();
  return <div className="dash-empty">
    <span className="dash-empty-icon"><Search aria-hidden="true" /></span>
    <p className="dash-empty-title">{t("No matches.")}</p>
    <Button type="button" size="default" variant="grey" className={cn(BTN, GREY)} onClick={onClear}>{t("Clear")}</Button>
  </div>;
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
  const controls = controlsOf(props) as ListControls;
  const of = node.p?.of;
  const index = dataIndexOf(of) ?? -1;
  const at = useFetchRow();
  // One state for each list, and in a Window for each row it was opened for.
  const key = `${index}:${JSON.stringify(fetchArgs(host.tree.data[index], { config: host.config, row: at.row }))}`;
  const [state, setState] = useListState(key, controls);
  const latest = useRef(state);
  latest.current = state;
  const steps = useRef(0);
  const box = useRef<HTMLDivElement>(null);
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
  // After an answer: a page past the end, or an empty page that is not the first, fetches the right one instead.
  useEffect(() => {
    if (!answer || stale) return;
    const next = settle(latest.current, answer, controls, steps.current);
    if (next) { steps.current++; set(next); } else steps.current = 0;
  });
  const onPage = (page: number) => {
    steps.current = 0;
    set({ ...latest.current, page });
    // The list's top comes into view when it is above the screen.
    const top = box.current?.getBoundingClientRect().top;
    if (top !== undefined && top < 0) box.current?.scrollIntoView({ block: "start" });
  };
  const clear = () => { steps.current = 0; timer.cancel(); set({ typed: "", q: "", filters: Object.fromEntries(controls.filters.map(filter => [filter.name, String(filter.choices[0]!.value)])), page: 1 }); };
  const failed = [list, ...others].find((one): one is Extract<DataState, { status: "error" }> => one?.status === "error");
  const first = !ready && !failed;
  const rows = answer ? answer.rows.slice(0, controls.limit) : [];
  const body = failed ? <PlaceContext.Provider value="card"><DataError node={node} error={failed.error} retry={retry} /></PlaceContext.Provider>
    : first ? (node.t === "List" ? <ListLoading node={node} words={<p className="sr-only">{t("Loading…")}</p>} /> : <PlaceContext.Provider value="card"><TableLoading node={node} words={<p className="sr-only">{t("Loading…")}</p>} /></PlaceContext.Provider>)
      : !rows.length ? (narrowed(controls, state) ? <NoMatches onClear={clear} /> : <PlaceContext.Provider value="card"><Empty text={asText(props.empty)} /></PlaceContext.Provider>)
        : node.t === "List" ? <ListRows node={node} rows={rows} dim={stale} /> : <TableRows node={node} props={{ ...props, of: rows }} rows={rows} dim={stale} />;
  return carded(place, <div ref={box} className="dash-listbox">
    {controls.search !== undefined || controls.filters.length ? <ControlsBar controls={controls} state={state} timer={timer} off={first}
      set={next => { steps.current = 0; if (next.q !== state.q || next.filters !== state.filters) next = { ...next, page: 1, endsAt: undefined }; set(next); }} /> : null}
    {body}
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
        onBlur={event => { delete event.currentTarget.dataset.pointer; }}>{asText(resolveProps(tab, at).title) ?? ""}</TabsPrimitive.Trigger>)}
    </TabsPrimitive.List>
    {/* Only the shown tab is mounted, so what is in the others loads when it opens. */}
    <UnsavedGuarded guard={guard}>
      {tabs.map((tab, index) => <TabsPrimitive.Content key={index} value={String(index)} className="dash-tab-panel">
        <Blocks nodes={kidsOf(tab)} scope={scope} />
      </TabsPrimitive.Content>)}
    </UnsavedGuarded>
  </TabsPrimitive.Root>;
}

function ImageBlock({ src, alt, width, height }: { src: unknown; alt: string; width: unknown; height: unknown }): ReactNode {
  const { t } = usePageHost();
  const url = imageUrl(src, usePageHost().imageHost);
  const w = typeof width === "number" && width > 0 ? Math.min(width, 2000) : undefined;
  const h = typeof height === "number" && height > 0 ? Math.min(height, 2000) : undefined;
  if (!url) return <div role="img" aria-label={alt || t("Image unavailable")} className="grid min-h-16 place-items-center rounded-lg border border-dashed p-3 text-center text-xs text-muted-foreground">{alt || t("Image unavailable")}</div>;
  return <img src={url} alt={alt} width={w} height={h} loading="lazy" decoding="async" referrerPolicy="no-referrer" className="h-auto max-w-full rounded-lg" />;
}

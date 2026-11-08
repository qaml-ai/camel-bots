import { Fragment, useEffect, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { isPageNode, resolvePath, resolveProps, resolveValue, PAGE_LIMITS, type PageFormat, type PageNode, type PageResolver, type PageValue } from "@shared/pages";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { ActionButton, FormBlock } from "./actions";
import { ChartView } from "./chart";
import { formatPageValue, imageUrl, keyPath, plain } from "./format";
import { dataIndexes, describeValue, errorHeadline, isVersionChanged, PageHostProvider, usePageHost, type DataState, type PageHost } from "./host";

/**
 * The page renderer (docs/design/pages.md §4 and §7): one trusted component per node type, in a fixed switch. An
 * unknown type renders nothing and logs. Every bot string is a React text child or an alt/aria/title attribute: no
 * HTML, no markdown, no links, and no `style` or `className` from the tree.
 */

/** The row inside a List's or Table's template; null outside one. */
type Scope = { row: unknown } | null;
const NO_DATA: readonly unknown[] = [];

export function PageView({ host }: { host: PageHost }) {
  return <PageHostProvider value={host}><NodeView node={host.tree.root} scope={null} /></PageHostProvider>;
}

function NodeView({ node, scope }: { node: PageNode; scope: Scope }) {
  const indexes = dataIndexes(node);
  return indexes.length ? <Bound node={node} scope={scope} indexes={indexes} /> : <Ready node={node} scope={scope} data={NO_DATA} />;
}

/** A node that reads data: our skeleton until it is in, an inline error if a fetch failed, else the node. */
function Bound({ node, scope, indexes }: { node: PageNode; scope: Scope; indexes: number[] }) {
  const host = usePageHost();
  const { states, retry } = host.useData(indexes);
  const failed = indexes.map(index => states.get(index)).find((state): state is Extract<DataState, { status: "error" }> => state?.status === "error");
  if (failed) return <DataError error={failed.error} retry={retry} />;
  if (indexes.some(index => states.get(index)?.status !== "ready")) return <Loading node={node} />;
  const data: unknown[] = [];
  for (const index of indexes) data[index] = (states.get(index) as Extract<DataState, { status: "ready" }>).value;
  return <Ready node={node} scope={scope} data={data} />;
}

function Loading({ node }: { node: PageNode }) {
  const { t } = usePageHost();
  const height = node.t === "Stat" ? "h-20" : node.t === "Text" ? "h-4 w-40" : node.t === "Table" || node.t === "List" || node.t === "Chart" ? "h-40" : node.t === "Button" ? "h-8 w-24" : "h-10";
  return <div aria-busy="true"><span className="sr-only">{t("Loading…")}</span><Skeleton className={cn("w-full", height)} /></div>;
}

function DataError({ error, retry }: { error: { status: number; code: string; message: string; runId?: string; retryAfterMs?: number }; retry: () => void }) {
  const host = usePageHost();
  const { t } = host;
  const changed = isVersionChanged(error);
  const text = errorHeadline(error, t);
  return <div role="alert" className="grid gap-1.5 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
    <p>{text}</p>
    {host.isOwner && error.message ? <p className="text-xs text-muted-foreground break-words">{error.message}{error.runId ? ` · ${t("Run {runId}", { runId: error.runId })}` : ""}</p> : null}
    <div className="flex flex-wrap gap-2">
      {changed && host.reload ? <Button type="button" size="sm" variant="grey" onClick={host.reload}><RefreshCw aria-hidden />{t("Reload")}</Button>
        : error.status === 403 ? null : <Button type="button" size="sm" variant="grey" onClick={retry}>{t("Retry")}</Button>}
      {host.isOwner && host.openActivity ? <Button type="button" size="sm" variant="ghost" onClick={host.openActivity}>{t("Open in Activity")}</Button> : null}
    </div>
  </div>;
}

/** What a value reads that isn't there: a data or row field (not a setting, which a bot may leave unset). */
export function missingFields(node: PageNode, at: PageResolver, host: PageHost): string[] {
  const out: string[] = [];
  const check = (value: PageValue) => { if (("data" in value || "row" in value) && resolveValue(value, at) === undefined) out.push(describeValue(value, host.tree)); };
  for (const [name, prop] of Object.entries(node.p ?? {})) if (!("args" in prop) && name !== "of") check(prop);
  for (const child of node.c ?? []) if (!isPageNode(child)) check(child);
  return out;
}

const SIZE = { sm: "text-xs", md: "text-sm", lg: "text-lg font-semibold" } as const;
const TONE = { default: "text-foreground", muted: "text-muted-foreground", success: "text-success", warning: "text-warning", danger: "text-destructive" } as const;
const COLUMNS = { 1: "", 2: "md:grid-cols-2", 3: "md:grid-cols-3" } as const;

const asText = (value: unknown) => (value === undefined || value === null ? undefined : plain(value));
const pick = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined => allowed.find(option => option === value);
const rowsOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const limitOf = (value: unknown) => Math.min(PAGE_LIMITS.rows, Math.max(1, typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : PAGE_LIMITS.rowsDefault));

function Ready({ node, scope, data }: { node: PageNode; scope: Scope; data: readonly unknown[] }) {
  const host = usePageHost();
  const { t, locale } = host;
  const at: PageResolver = { data, config: host.config, row: scope?.row };
  const props = resolveProps(node, at);
  const missing = host.preview ? missingFields(node, at, host).join("\n") : "";
  useEffect(() => {
    if (missing) for (const path of missing.split("\n")) host.reportMissing?.(path);
  }, [missing, host]);
  const children = (node.c ?? []).filter(isPageNode).map((child, index) => <NodeView key={index} node={child} scope={scope} />);
  const format = pick<PageFormat>(props.format, ["number", "percent", "date", "datetime", "relative", "duration", "user"]);
  switch (node.t) {
    case "Page": {
      const title = asText(props.title);
      return <div className="grid gap-6">{title ? <h2 className="text-lg font-semibold text-dc-strong">{title}</h2> : null}{children}</div>;
    }
    case "Section": {
      const title = asText(props.title), description = asText(props.description);
      const columns = props.columns === 2 || props.columns === 3 ? props.columns : 1;
      return <section className="grid gap-3" aria-label={title}>
        {title ? <h3 className="text-sm font-semibold text-dc-strong">{title}</h3> : null}
        {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
        {children.length ? <div className={cn("grid gap-3", COLUMNS[columns])}>{children}</div> : null}
      </section>;
    }
    case "Text": {
      const text = (node.c ?? []).map(child => (isPageNode(child) ? "" : formatPageValue(resolveValue(child, at), format, locale))).join("");
      return <p className={cn("whitespace-pre-wrap break-words", SIZE[pick(props.size, ["sm", "md", "lg"]) ?? "md"], TONE[pick(props.tone, ["default", "muted", "success", "warning", "danger"]) ?? "default"])}>{text}</p>;
    }
    case "Stat": {
      const hint = asText(props.hint);
      return <div className="grid gap-1 rounded-lg border bg-card p-4">
        <p className="text-xs text-muted-foreground">{asText(props.label) ?? ""}</p>
        <p className="text-2xl font-semibold tabular-nums text-dc-strong">{formatPageValue(props.value, format, locale)}</p>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      </div>;
    }
    case "Table": return <TableBlock node={node} props={props} />;
    case "List": {
      const rows = rowsOf(props.of).slice(0, limitOf(props.limit));
      if (!rows.length) return <Empty text={asText(props.empty)} />;
      return <ul className="grid gap-3">{rows.map((row, index) => <li key={index} className="rounded-lg border bg-card p-3">{node.row ? <NodeView node={node.row} scope={{ row }} /> : null}</li>)}</ul>;
    }
    case "Chart": {
      const rows = rowsOf(props.of);
      if (!rows.length) return <Empty text={asText(props.empty)} />;
      const y = typeof props.y === "string" ? props.y : Array.isArray(props.y) ? props.y.filter((key): key is string => typeof key === "string") : [];
      return <ChartView rows={rows} kind={props.kind === "line" ? "line" : "bar"} x={typeof props.x === "string" ? props.x : ""} y={y} label={asText(props.label)} format={format} locale={locale} fallbackLabel={t("Chart")} />;
    }
    case "Form": return <FormBlock node={node} at={at} props={props} />;
    case "Field": return null; // Only inside a Form (FormBlock draws it).
    case "Button": {
      if (typeof props.action !== "string") return null;
      return <ActionButton method={props.action} label={asText(props.label) ?? props.action} args={props.args && typeof props.args === "object" ? props.args as Record<string, unknown> : {}}
        confirm={asText(props.confirm) || undefined} tone={props.tone === "danger" ? "danger" : "default"} />;
    }
    case "Tabs": return <TabsBlock tabs={(node.c ?? []).filter(isPageNode).filter(child => child.t === "Tab")} scope={scope} at={at} />;
    case "Tab": return <>{children}</>;
    case "Image": return <ImageBlock src={props.src} alt={asText(props.alt) ?? ""} width={props.width} height={props.height} />;
    case "Settings": return <Fragment>{host.renderSettings(Array.isArray(props.fields) ? props.fields.filter((key): key is string => typeof key === "string") : undefined)}</Fragment>;
    default:
      console.warn("Unknown page component", (node as { t?: unknown }).t);
      return null;
  }
}

function Empty({ text }: { text?: string }) {
  const { t } = usePageHost();
  return <p className="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">{text || t("Nothing here yet")}</p>;
}

interface Column { key: string; label: string; format?: PageFormat; align: "start" | "end" }
function columnsOf(value: unknown): Column[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((column: unknown) => {
    if (!column || typeof column !== "object") return [];
    const c = column as Record<string, unknown>;
    if (typeof c.key !== "string") return [];
    return [{ key: c.key, label: typeof c.label === "string" ? c.label : c.key, format: pick<PageFormat>(c.format, ["number", "percent", "date", "datetime", "relative", "duration", "user"]), align: c.align === "end" ? "end" as const : "start" as const }];
  });
}

/** A table on a desktop; on a phone each row is a stacked card, with each cell's column label beside it. */
function TableBlock({ node, props }: { node: PageNode; props: Record<string, unknown> }) {
  const { t, locale } = usePageHost();
  const rows = rowsOf(props.of).slice(0, limitOf(props.limit));
  const columns = columnsOf(props.columns);
  if (!rows.length) return <Empty text={asText(props.empty)} />;
  const numbered = props.numbered === true;
  const align = (column: Column) => (column.align === "end" ? "text-end" : "text-start");
  return <div className="md:overflow-x-auto md:rounded-lg md:border">
    <table className="w-full text-sm max-md:block">
      <thead className="max-md:sr-only">
        <tr className="border-b bg-muted/40 text-xs text-muted-foreground">
          {numbered ? <th scope="col" className="px-3 py-2 text-start font-medium">#</th> : null}
          {columns.map(column => <th key={column.key} scope="col" className={cn("px-3 py-2 font-medium", column.align === "end" ? "text-end" : "text-start")}>{column.label}</th>)}
          {node.row ? <th scope="col" className="px-3 py-2"><span className="sr-only">{t("Actions")}</span></th> : null}
        </tr>
      </thead>
      <tbody className="max-md:grid max-md:gap-2">
        {rows.map((row, index) => <tr key={index} className="border-b last:border-b-0 max-md:block max-md:rounded-lg max-md:border max-md:p-3 max-md:last:border-b">
          {numbered ? <td data-label="#" className="px-3 py-2 tabular-nums text-muted-foreground max-md:flex max-md:justify-between max-md:px-0 max-md:py-1 max-md:before:content-[attr(data-label)]">{index + 1}</td> : null}
          {columns.map(column => <td key={column.key} data-label={column.label} className={cn("px-3 py-2 break-words max-md:flex max-md:justify-between max-md:gap-3 max-md:px-0 max-md:py-1 max-md:before:text-muted-foreground max-md:before:content-[attr(data-label)]", align(column), column.format === "number" && "tabular-nums")}>
            {formatPageValue(resolvePath(row, keyPath(column.key)), column.format, locale)}
          </td>)}
          {node.row ? <td className="px-3 py-2 text-end max-md:block max-md:px-0 max-md:pt-2 max-md:text-start"><NodeView node={node.row} scope={{ row }} /></td> : null}
        </tr>)}
      </tbody>
    </table>
  </div>;
}

function TabsBlock({ tabs, scope, at }: { tabs: PageNode[]; scope: Scope; at: PageResolver }) {
  const [active, setActive] = useState("0");
  if (!tabs.length) return null;
  return <Tabs value={tabs[Number(active)] ? active : "0"} onValueChange={setActive} className="gap-4">
    <TabsList variant="line" className="max-w-full justify-start overflow-x-auto">
      {tabs.map((tab, index) => <TabsTrigger key={index} value={String(index)} className="flex-none">{asText(resolveProps(tab, at).title) ?? ""}</TabsTrigger>)}
    </TabsList>
    {/* Only the shown tab is mounted, so what is in the others loads when it opens. */}
    {tabs.map((tab, index) => <TabsContent key={index} value={String(index)} className="grid gap-6">
      {(tab.c ?? []).filter(isPageNode).map((child, i) => <NodeView key={i} node={child} scope={scope} />)}
    </TabsContent>)}
  </Tabs>;
}

function ImageBlock({ src, alt, width, height }: { src: unknown; alt: string; width: unknown; height: unknown }): ReactNode {
  const { t } = usePageHost();
  const url = imageUrl(src);
  const w = typeof width === "number" && width > 0 ? Math.min(width, 2000) : undefined;
  const h = typeof height === "number" && height > 0 ? Math.min(height, 2000) : undefined;
  if (!url) return <div role="img" aria-label={alt || t("Image unavailable")} className="grid min-h-16 place-items-center rounded-md border border-dashed p-3 text-center text-xs text-muted-foreground">{alt || t("Image unavailable")}</div>;
  return <img src={url} alt={alt} width={w} height={h} loading="lazy" decoding="async" referrerPolicy="no-referrer" className="h-auto max-w-full rounded-md" />;
}

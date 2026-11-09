import { TriangleAlert } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { OpsBlockerDay, OpsRange } from "@/api";
import {
  ACTIVITY_GROUPS, ACTIVE_DAYS_FROM, BLOCKER_PARTS, TURNOVER_PARTS, cameFrom, count, countryName, duration, hourLabel, hourTick, localeName, money, spendLabel, topCounts, type Activity,
  type ActivityBar, type ActivityGroup, type CohortRow, type FunnelStep, type SignupDays, type SignupOrigins, type SignupServers, type SourceStats, type SpendDays, type SpendKind, type Turnover,
  type TurnoverPart,
} from "@/lib/ops";
import { cn } from "@/lib/utils";
import { FOCUS } from "./parts";

/**
 * The team's dashboard's charts, drawn by hand in SVG (no chart library): thin columns with a 4px rounded end on a
 * single baseline (or both ways from zero), a 2px gap between stacked parts, 2px lines, hairline grid, a legend for two
 * or more series, and a tooltip on every column (on lines, at the nearest day). Each has a table view.
 */

const HEIGHT = 200;
const MARGIN = { top: 8, right: 4, bottom: 22, left: 34 };
/** Categorical slots, in order (index.css: --chart-*); "other" is always grey. */
export const seriesColor = (source: string, index: number) => (source === "other" ? "var(--chart-other)" : `var(--chart-${(index % 5) + 1})`);

/** The container's width, as it changes. */
export function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Clean ticks from 0: steps of 1, 2 or 5 times a power of ten, about `wanted` of them, never under `least` (whole counts). */
export function ticks(max: number, wanted = 4, least = 1): number[] {
  if (max <= 0) return [0, least];
  const rough = max / wanted;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max(least, [1, 2, 5, 10].map((factor) => factor * power).find((candidate) => candidate >= rough) ?? 10 * power);
  // Rounded, so a step of 0.1 reads 0.3, not 0.30000000000000004.
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, index) => +(index * step).toPrecision(12));
}
const compact = (value: number) => (value >= 1000 ? `${+(value / 1000).toFixed(1)}K` : String(value));

/**
 * Clean ticks both ways from 0, for columns above and below it: one step for both sides (about `wanted` ticks over the
 * whole span), up to `max` and down to −`low`, lowest first.
 */
export function signedTicks(max: number, low: number, wanted = 4, least = 1): number[] {
  if (low <= 0) return ticks(max, wanted, least);
  const [, step] = ticks(max + low, wanted, least);
  const up = Math.ceil(max / step), down = Math.ceil(low / step);
  return Array.from({ length: up + down + 1 }, (_, index) => +((index - down) * step).toPrecision(12));
}
/** A tick's text with a real minus below zero. */
const signed = (axis: (value: number) => string) => (value: number) => (value < 0 ? `−${axis(-value)}` : axis(value));

/** A column's width in its band: thin, at most `maxWidth`, and 2px of the card between neighbours. */
const columnWidth = (band: number, maxWidth: number) => Math.max(1, Math.min(maxWidth, band - 2, band * 0.7 > 3 ? band * 0.7 : band - 1));
/** A chart of UTC days' widest column: 24px, 8px past 45 days. */
const dayColumn = (days: number) => (days > 45 ? 8 : 24);

/** A column's outline: its top corners rounded (r), square at the bottom. */
function column(x: number, y: number, width: number, height: number, r: number) {
  const radius = Math.min(r, width / 2, height);
  return `M${x},${y + height}V${y + radius}Q${x},${y} ${x + radius},${y}H${x + width - radius}Q${x + width},${y} ${x + width},${y + radius}V${y + height}Z`;
}
/** A column below zero: square at the top (zero), its bottom corners rounded (r). */
function columnDown(x: number, y: number, width: number, height: number, r: number) {
  const radius = Math.min(r, width / 2, height);
  return `M${x},${y}V${y + height - radius}Q${x},${y + height} ${x + radius},${y + height}H${x + width - radius}Q${x + width},${y + height} ${x + width},${y + height - radius}V${y}Z`;
}

interface Tip {
  x: number;
  y: number;
  title: string;
  /** `line`: keyed with a short stroke (a line's series), not a square. `sub`: part of the line above, indented under it. */
  lines: Array<{ label: string; value: string; color?: string; line?: boolean; sub?: boolean }>;
}

/** A series' key beside its name: a square for columns, a short stroke for a line. */
function Key({ color, line, size }: { color: string; line?: boolean; size: "tip" | "legend" }) {
  if (line) return <span aria-hidden className={cn("h-0.5 shrink-0 rounded-full", size === "tip" ? "w-2.5" : "w-3")} style={{ background: color }} />;
  return <span aria-hidden className={cn("shrink-0 rounded-[2px]", size === "tip" ? "size-2" : "size-2.5")} style={{ background: color }} />;
}

export function Tooltip({ tip, width }: { tip: Tip | null; width: number }) {
  if (!tip) return null;
  return (
    <div
      role="tooltip"
      className="pointer-events-none absolute z-10 min-w-36 rounded-md border border-input bg-popover px-2.5 py-1.5 text-xs shadow-[0_8px_24px_rgb(0_0_0/0.5)]"
      style={{ left: Math.max(0, Math.min(tip.x + 12, width - 200)), top: Math.max(0, tip.y - 12) }}
    >
      <div className="mb-0.5 text-muted-foreground">{tip.title}</div>
      {tip.lines.map((line) => (
        // A part of the line above lines up with its name, under the key's width (size-2 and the gap: 14px).
        <div key={line.label} className={cn("flex items-center gap-1.5", line.sub ? "pl-3.5 text-muted-foreground" : "text-popover-foreground")}>
          {line.color ? <Key color={line.color} line={line.line} size="tip" /> : null}
          <span className="flex-1 whitespace-nowrap">{line.label}</span>
          <span className="pl-3 tabular-nums">{line.value}</span>
        </div>
      ))}
    </div>
  );
}

/** The series' names and colours: a square for columns, `line` for a line's (a short stroke, as it is drawn). */
export function Legend({ items }: { items: Array<{ label: string; color: string; line?: boolean }> }) {
  return (
    <ul aria-label="Legend" className="mb-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {items.map((item) => (
        <li key={item.label} className="flex items-center gap-1.5">
          <Key color={item.color} line={item.line} size="legend" />
          {item.label}
        </li>
      ))}
    </ul>
  );
}

/** A table view's row: its cells, and a key of its own (a bar's time: two hours can read the same where clocks go back). */
export interface TableRow {
  key: string | number;
  cells: Array<string | number>;
}

/** The data behind a chart, as a table, closed until asked for. */
export function TableView({ head, rows }: { head: string[]; rows: TableRow[] }) {
  return (
    <details className="mt-2 text-xs text-muted-foreground">
      <summary className={cn("w-fit cursor-pointer rounded select-none hover:text-foreground", FOCUS)}>Table view</summary>
      <div className="mt-2 max-h-60 overflow-auto rounded-md border">
        <table className="w-full text-left tabular-nums">
          <thead className="sticky top-0 bg-card">
            <tr>
              {head.map((cell, index) => (
                <th key={cell} className={cn("px-2 py-1 font-medium", index && "text-right")}>{cell}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key} className="border-t">
                {row.cells.map((cell, index) => (
                  <td key={index} className={cn("px-2 py-1 text-foreground", index && "text-right")}>{typeof cell === "number" ? count(cell) : cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

interface Column {
  key: string;
  /** The x axis's label under it, if any. */
  tick?: string;
  title: string;
  /** Bottom to top. A part's own `parts` (what it adds up) are listed under it in the tooltip, those above 0. */
  parts: Array<{ label: string; value: number; color: string; parts?: Array<{ label: string; value: number }> }>;
  /** Below zero, from zero down (people lost): drawn downwards, their values given as positive numbers. */
  below?: Array<{ label: string; value: number; color: string }>;
  /** More lines for its tooltip, after the parts (a day's total). */
  more?: Array<{ label: string; value: string }>;
}

/**
 * Stacked columns over a band each, with a y axis of clean ticks and a tooltip per column. Counts by default; `format`
 * and `axis` write the values and ticks otherwise (dollars), `least` is the smallest tick step, and without `zeros` a
 * tooltip leaves out the parts that are 0. Columns with parts `below` grow down from a zero line too, the axis ticked
 * both ways.
 */
function Columns({ columns, label, maxWidth = 24, format = count, axis = compact, least = 1, zeros = true }: {
  columns: Column[]; label: string; maxWidth?: number; format?: (value: number) => string; axis?: (value: number) => string; least?: number; zeros?: boolean;
}) {
  const [ref, width] = useWidth();
  const [tip, setTip] = useState<Tip | null>(null);
  const plot = { left: MARGIN.left, right: Math.max(MARGIN.left + 1, width - MARGIN.right), top: MARGIN.top, bottom: HEIGHT - MARGIN.bottom };
  const sum = (parts: Column["parts"] = []) => parts.reduce((total, part) => total + part.value, 0);
  const max = Math.max(0, ...columns.map((entry) => sum(entry.parts)));
  const low = Math.max(0, ...columns.map((entry) => sum(entry.below)));
  const yTicks = signedTicks(max, low, 4, least);
  const top = yTicks.at(-1)!, floor = yTicks[0];
  const y = (value: number) => plot.bottom - ((value - floor) / Math.max(top - floor, Number.EPSILON)) * (plot.bottom - plot.top);
  const tickText = signed(axis);
  const band = (plot.right - plot.left) / Math.max(1, columns.length);
  const barWidth = columnWidth(band, maxWidth);
  return (
    <div ref={ref} className="relative" onMouseLeave={() => setTip(null)}>
      {width ? (
        <svg role="img" aria-label={label} width={width} height={HEIGHT} className="block overflow-visible">
          {yTicks.map((tick) => (
            <g key={tick}>
              <line x1={plot.left} x2={plot.right} y1={y(tick)} y2={y(tick)} stroke={tick ? "var(--chart-grid)" : "var(--chart-axis)"} strokeWidth={1} shapeRendering="crispEdges" />
              <text x={plot.left - 6} y={y(tick)} dy="0.32em" textAnchor="end" className="fill-muted-foreground text-[11px] tabular-nums">{tickText(tick)}</text>
            </g>
          ))}
          {columns.map((entry, index) => {
            const x = plot.left + index * band + (band - barWidth) / 2;
            const shown = entry.parts.filter((part) => part.value > 0);
            const under = (entry.below ?? []).filter((part) => part.value > 0);
            let base = 0, depth = 0;
            return (
              <g key={entry.key}>
                {shown.map((part, partIndex) => {
                  const bottom = y(base), upper = y(base + part.value);
                  base += part.value;
                  const last = partIndex === shown.length - 1;
                  // 2px of the card between stacked parts: each part but the top gives up its upper 2px.
                  const height = Math.max(0.5, bottom - upper - (last ? 0 : 2));
                  return <path key={part.label} d={column(x, bottom - height, barWidth, height, last ? 4 : 0)} fill={part.color} />;
                })}
                {under.map((part) => {
                  // Below zero, the same 2px of the card: each part gives up the 2px nearest zero (the first, its gap from
                  // the parts above), the last its end rounded.
                  const upper = y(-depth), lower = y(-(depth + part.value));
                  depth += part.value;
                  const height = Math.max(0.5, lower - upper - 2);
                  return <path key={part.label} d={columnDown(x, lower - height, barWidth, height, part === under.at(-1) ? 4 : 0)} fill={part.color} />;
                })}
                {entry.tick ? (
                  <text x={plot.left + index * band + band / 2} y={HEIGHT - 6} textAnchor="middle" className="fill-muted-foreground text-[11px]">{entry.tick}</text>
                ) : null}
                {/* The whole band is the hover target, not just the column. */}
                <rect
                  x={plot.left + index * band}
                  y={plot.top}
                  width={band}
                  height={plot.bottom - plot.top}
                  fill="transparent"
                  onMouseMove={(event) => {
                    const box = ref.current!.getBoundingClientRect();
                    setTip({
                      x: event.clientX - box.left, y: event.clientY - box.top, title: entry.title,
                      lines: [
                        ...([...entry.parts, ...(entry.below ?? [])] as Column["parts"]).filter((part) => zeros || part.value > 0).flatMap((part) => [
                          { label: part.label, value: format(part.value), color: part.color },
                          ...(part.parts ?? []).filter((sub) => sub.value > 0).map((sub) => ({ label: sub.label, value: format(sub.value), sub: true })),
                        ]),
                        ...(entry.more ?? []),
                      ],
                    });
                  }}
                />
              </g>
            );
          })}
        </svg>
      ) : (
        <div style={{ height: HEIGHT }} />
      )}
      <Tooltip tip={tip} width={width} />
    </div>
  );
}

const dayLabel = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** A sign-up source in plain words: "discord-page" is the Discord page, "camel-create" /camel create, "direct" no link tag. */
export const sourceLabel = (source: string) => (source === "other" ? "Other" : cameFrom(source));
/** The day's title in a tooltip: today's says it is still going. */
const dayTitle = (day: string, last: boolean) => `${dayLabel(day)}${last ? " (today, so far)" : ""}`;

/**
 * Sign-ups per day, stacked by source; "other"'s tooltip lists the day's sources folded into it, most first. The table
 * view has every source's own column, the folded ones in place of "other".
 */
export function SignupsChart({ data }: { data: SignupDays }) {
  const every = Math.max(1, Math.ceil(data.days.length / 5));
  const columns: Column[] = data.days.map((day, index) => ({
    key: day, title: dayTitle(day, index === data.days.length - 1),
    // Ticks from the right (today), so the last day is always labelled.
    tick: (data.days.length - 1 - index) % every === 0 ? dayLabel(day) : undefined,
    parts: data.sources.map((source, slot) => ({
      label: sourceLabel(source), value: data.counts[index][source], color: seriesColor(source, slot),
      parts: source === "other" ? [...data.folded].sort((a, b) => data.counts[index][b] - data.counts[index][a]).map((entry) => ({ label: sourceLabel(entry), value: data.counts[index][entry] })) : undefined,
    })),
    // The day's total sign-ups, below the per-source lines.
    more: [{ label: "Total", value: count(data.sources.reduce((sum, source) => sum + data.counts[index][source], 0)) }],
  }));
  const each = [...data.sources.filter((source) => source !== "other"), ...data.folded];
  return (
    <>
      {data.sources.length > 1 ? <Legend items={data.sources.map((source, slot) => ({ label: sourceLabel(source), color: seriesColor(source, slot) }))} /> : null}
      <Columns columns={columns} label={`Outside sign-ups per day: ${count(data.total)} in ${data.days.length} days`} maxWidth={dayColumn(data.days.length)} />
      <TableView
        head={["Day", ...each.map(sourceLabel), "Total"]}
        rows={data.days
          .map((day, index) => ({ key: day, cells: [dayLabel(day), ...each.map((source) => data.counts[index][source]), each.reduce((sum, source) => sum + data.counts[index][source], 0)] }))
          .filter((row) => row.cells.at(-1) !== 0)
          .reverse()}
      />
    </>
  );
}

/** A row of a sources table: "other"'s parts follow it, indented under its name and muted. */
const sourceRows = <T extends { source: string; parts?: T[] }>(rows: T[]) =>
  rows.flatMap((row) => [{ row, part: false }, ...(row.parts ?? []).map((part) => ({ row: part, part: true }))]);

/** Of `part` sign-ups among `known` ones: "21 (35%)", or a dash with none known. */
const ofKnown = (part: number, known: number) => (known ? `${count(part)} (${Math.round((part / known) * 100)}%)` : "—");

/** Each source's sign-ups, and what their Discord servers said when they signed up (the shares are of those known). */
export function SignupServersTable({ rows }: { rows: SignupServers[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm tabular-nums">
        <thead className="text-xs text-muted-foreground">
          <tr>
            {["Came from", "Sign-ups", "Known", "Manage a server", "In a server with a camel bot"].map((cell, index) => (
              <th key={cell} className={cn("px-2 py-1.5 font-medium", index && "text-right")}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sourceRows(rows).map(({ row, part }) => (
            <tr key={`${part ? "part:" : ""}${row.source}`} className={cn("border-t", part && "text-muted-foreground")}>
              <td className={cn("px-2 py-1.5", part && "pl-6")}>{sourceLabel(row.source)}</td>
              <td className="px-2 py-1.5 text-right">{count(row.signups)}</td>
              <td className="px-2 py-1.5 text-right">{count(row.known)}</td>
              <td className="px-2 py-1.5 text-right">{ofKnown(row.manages, row.known)}</td>
              <td className="px-2 py-1.5 text-right">{ofKnown(row.shares, row.known)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The three biggest of code-to-count in words, then the rest together (`more`: "elsewhere") and the ones not recorded,
 * muted: "Brazil 8, United States 5, India 2, 3 elsewhere, Not recorded 12". An item never breaks across lines.
 */
function TopList({ counts, none, name, more }: { counts: Record<string, number>; none: number; name: (key: string) => string; more: string }) {
  const { top, rest } = topCounts(counts);
  const items: Array<{ key: string; text: string; muted?: boolean }> = [
    ...top.map((entry) => ({ key: entry.key, text: `${name(entry.key)} ${count(entry.count)}` })),
    ...(rest ? [{ key: "rest", text: `${count(rest)} ${more}` }] : []),
    ...(none ? [{ key: "none", text: `Not recorded ${count(none)}`, muted: true }] : []),
  ];
  return (
    <ul className="flex flex-wrap gap-x-1">
      {items.map((item, index) => (
        <li key={item.key} className={cn("whitespace-nowrap", item.muted && "text-muted-foreground")}>
          {item.text}
          {index < items.length - 1 ? "," : null}
        </li>
      ))}
    </ul>
  );
}

/** Each source's sign-ups, the countries they signed in from and their Discord languages, biggest first; all of them last. */
export function SignupOriginsTable({ rows, all, days }: { rows: SignupOrigins[]; all: SignupOrigins; days: number }) {
  return (
    <div className="overflow-x-auto">
      <table aria-label={`Where the last ${days} days' sign-ups are from, by source`} className="w-full text-left text-sm tabular-nums">
        <thead className="text-xs text-muted-foreground">
          <tr>
            {["Came from", "Sign-ups", "Countries", "Languages"].map((cell, index) => (
              <th key={cell} className={cn("px-2 py-1.5 font-medium whitespace-nowrap", index === 1 && "text-right")}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sourceRows([...rows, all]).map(({ row, part }) => (
            <tr key={`${part ? "part:" : ""}${row.source}`} className={cn("border-t align-top", row.source === "all" && "font-medium text-dc-strong", part && "text-muted-foreground")}>
              <td className={cn("px-2 py-1.5 whitespace-nowrap", part && "pl-6")}>{row.source === "all" ? "All" : sourceLabel(row.source)}</td>
              <td className="px-2 py-1.5 text-right">{count(row.signups)}</td>
              <td className="min-w-48 px-2 py-1.5"><TopList counts={row.countries} none={row.noCountry} name={countryName} more="elsewhere" /></td>
              <td className="min-w-56 px-2 py-1.5"><TopList counts={row.locales} none={row.noLocale} name={localeName} more="in other languages" /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** `part` of `whole` as "12 (40%)", or a dash with none. */
const ofAll = (part: number, whole: number) => (whole ? `${count(part)} (${Math.round((part / whole) * 100)}%)` : "—");

/**
 * Each source's sign-ups of a window (sourceStats): how many and their share of all; of them, how many got a bot live
 * and how fast (the median), and how many came back on another day. The last row is every source together.
 */
export function SourcesTable({ rows, all, days }: { rows: SourceStats[]; all: SourceStats; days: number }) {
  const head = ["Source", "Sign-ups", "Share", "Got a bot live", "Median to first live bot", "Active 2+ days"];
  const cells = (row: SourceStats) => {
    const wait = row.medianToLive === null ? null : duration(row.medianToLive);
    return [count(row.signups), row.source === "all" ? "100%" : row.share && row.share < 0.005 ? "<1%" : `${Math.round(row.share * 100)}%`, ofAll(row.live, row.signups), wait ? `${wait.value} ${wait.unit}` : "—", ofAll(row.multiDay, row.signups)];
  };
  return (
    <div className="overflow-x-auto">
      <table aria-label={`Sign-ups of the last ${days} days by source`} className="w-full text-left text-sm tabular-nums">
        <thead className="text-xs text-muted-foreground">
          <tr>
            {head.map((cell, index) => (
              <th key={cell} className={cn("px-2 py-1.5 font-medium", index && "text-right")}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sourceRows([...rows, all]).map(({ row, part }) => (
            <tr key={`${part ? "part:" : ""}${row.source}`} className={cn("border-t", row.source === "all" && "font-medium text-dc-strong", part && "text-muted-foreground")}>
              <td className={cn("px-2 py-1.5 whitespace-nowrap", part && "pl-6")}>{row.source === "all" ? "All" : sourceLabel(row.source)}</td>
              {cells(row).map((cell, index) => (
                <td key={head[index + 1]} className="px-2 py-1.5 text-right whitespace-nowrap">{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const utcDay = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/**
 * Each group's own slot (index.css --chart-*, "other" grey), the same whichever groups a range has; what bots only saw
 * is faint grey, failures the status red.
 */
const GROUP_COLORS: Record<ActivityGroup, string> = {
  commands: "var(--chart-1)", messages: "var(--chart-2)", quiet: "var(--chart-6)", schedules: "var(--chart-3)", members: "var(--chart-4)", other: "var(--chart-other)",
};
const groupColor = (group: ActivityGroup) => GROUP_COLORS[group];
const HEARD = { label: "Saw, didn't act", color: "color-mix(in oklab, var(--chart-other) 35%, transparent)" };
const AI = { label: "AI working", color: "var(--chart-5)" };
const FAILED = { label: "Failed", color: "var(--chart-critical)" };
const groupLabel = (group: ActivityGroup) => ACTIVITY_GROUPS.find((entry) => entry.key === group)!.label;

/**
 * Outside bots' used events per hour (the viewer's time) or per UTC day, stacked by what the bot did (quiet work, done
 * without posting, its own layer by the messages it responded to), then their AI's work (never counted as use), failed
 * ones on top in the status red; with `heard`, what bots only saw as a faint layer above.
 */
export function ActivityChart({ data, by, heard }: { data: Activity; by: OpsRange["by"]; heard: boolean }) {
  const { bars, groups } = data;
  const ai = bars.some((bar) => bar.ai > 0);
  const daily = by === "day";
  const title = daily ? utcDay : hourLabel;
  const every = Math.max(1, Math.ceil(bars.length / 6));
  const columns: Column[] = bars.map((bar, index) => {
    const date = new Date(bar.at);
    return {
      key: String(bar.at), title: daily ? `${title(bar.at)} (UTC)` : title(bar.at),
      // Daily: ticks from the right (today), so the last day is always labelled. Hourly: each local midnight, or every
      // 6 hours over a single day.
      tick: daily
        ? (bars.length - 1 - index) % every === 0 ? utcDay(bar.at) : undefined
        : bars.length <= 24
          ? date.getHours() % 6 === 0 ? hourTick(bar.at) : undefined
          : date.getHours() === 0 ? date.toLocaleDateString("en-US", { month: "short", day: "numeric" }) : undefined,
      parts: [
        ...groups.map((group) => ({ label: groupLabel(group), value: bar.used[group], color: groupColor(group) })),
        ...(ai ? [{ ...AI, value: bar.ai }] : []),
        { ...FAILED, value: bar.failed },
        ...(heard ? [{ ...HEARD, value: bar.heard }] : []),
      ],
    };
  });
  const sum = (value: (bar: ActivityBar) => number) => bars.reduce((total, bar) => total + value(bar), 0);
  const used = sum((bar) => groups.reduce((total, group) => total + bar.used[group], 0)), failed = sum((bar) => bar.failed);
  const legend = [...groups.map((group) => ({ label: groupLabel(group), color: groupColor(group) })), ...(ai ? [AI] : []), FAILED, ...(heard ? [HEARD] : [])];
  return (
    <>
      <Legend items={legend} />
      <Columns
        columns={columns}
        label={`Outside bots' use per ${daily ? "day" : "hour"}: ${count(used)} times used, ${count(failed)} failed${heard ? `, ${count(sum((bar) => bar.heard))} saw but didn't act` : ""}`}
        maxWidth={daily ? 16 : 12}
      />
      <TableView
        head={[daily ? "Day (UTC)" : "Hour", ...legend.map((item) => item.label)]}
        rows={bars
          .map((bar) => ({ key: bar.at, cells: [title(bar.at), ...groups.map((group) => bar.used[group]), ...(ai ? [bar.ai] : []), bar.failed, ...(heard ? [bar.heard] : [])] }))
          .filter((row) => row.cells.slice(1).some((value) => value !== 0))
          .reverse()}
      />
    </>
  );
}

/** Each step as a bar of its own, its count and share of the step before beside it; the biggest drop says so. */
export function FunnelChart({ steps }: { steps: FunnelStep[] }) {
  const max = Math.max(1, ...steps.map((step) => step.users));
  return (
    <ol aria-label="Outside users at each step" className="grid gap-3">
      {steps.map((step) => (
        <li key={step.step} className="grid grid-cols-[6.5rem_1fr] items-center gap-2 text-[13px]">
          <span className="text-foreground">{step.step}</span>
          <span className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden
              className="h-5 shrink-0 rounded-r-[4px]"
              style={{ width: `calc(${(step.users / max) * 100}% * 0.62)`, minWidth: 2, background: step.worst ? "var(--chart-critical)" : "var(--chart-1)" }}
            />
            <span className="min-w-0 text-foreground tabular-nums">
              {count(step.users)}
              {step.share !== null ? <span className="text-muted-foreground"> ({Math.round(step.share * 100)}% of previous)</span> : null}
              {step.worst ? (
                <span className="ml-1.5 inline-flex items-center gap-1 text-xs text-dc-red-text">
                  <TriangleAlert aria-hidden className="size-3" />
                  biggest drop
                </span>
              ) : null}
            </span>
          </span>
        </li>
      ))}
    </ol>
  );
}

/** One figure per UTC day over a range: a column a day (today, so far, the last), a tooltip on each, a table view. */
export function DailyChart({ days, values, label, name, color = "var(--chart-1)" }: { days: string[]; values: number[]; label: string; name: string; color?: string }) {
  const every = Math.max(1, Math.ceil(days.length / 5));
  const columns: Column[] = days.map((day, index) => ({
    key: day, title: dayTitle(day, index === days.length - 1),
    tick: (days.length - 1 - index) % every === 0 ? dayLabel(day) : undefined,
    parts: [{ label: name, value: values[index], color }],
  }));
  return (
    <>
      <Columns columns={columns} label={label} maxWidth={dayColumn(days.length)} />
      <TableView head={["Day", name]} rows={days.map((day, index) => ({ key: day, cells: [dayLabel(day), values[index]] })).filter((row) => row.cells[1] !== 0).reverse()} />
    </>
  );
}

export interface Line {
  label: string;
  values: number[];
  color: string;
}

/**
 * Lines over UTC days (today, so far, the last; its stretch dashed, as it is still going), on one y axis of clean ticks
 * from 0. With `bars`, one series drawn as DailyChart's columns under the lines (its widths, today's column as any
 * other), the ticks from the largest value of all, and each line on a 1px ring of the card so it reads where it crosses
 * a column. Hovering anywhere over the plot snaps a hairline to the nearest day and marks each line's point there, and a
 * tooltip lists every series' value that day. A legend names them when there are two or more (a square for the columns,
 * a stroke for a line); the table view has every figure. With `dollars`, values and ticks in dollars; `height`, a
 * shorter plot than the others (a glance).
 */
export function LinesChart({ days, lines, bars, label, dollars = false, height = HEIGHT }: { days: string[]; lines: Line[]; bars?: Line; label: string; dollars?: boolean; height?: number }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<{ index: number; x: number; y: number } | null>(null);
  const plot = { left: MARGIN.left, right: Math.max(MARGIN.left + 1, width - MARGIN.right), top: MARGIN.top, bottom: height - MARGIN.bottom };
  // Every series, the columns first: the legend, the tooltip and the table list them in this order.
  const series = [...(bars ? [{ ...bars, line: false }] : []), ...lines.map((line) => ({ ...line, line: true }))];
  const max = Math.max(0, ...series.flatMap((entry) => entry.values));
  const yTicks = ticks(max, dollars ? 3 : 4, dollars ? 0.01 : 1);
  const value = dollars ? money : count;
  const top = yTicks.at(-1)!;
  const y = (value: number) => plot.bottom - (value / top) * (plot.bottom - plot.top);
  // Each day at the middle of its band, as the column charts beside it place theirs.
  const band = (plot.right - plot.left) / Math.max(1, days.length);
  const x = (index: number) => plot.left + index * band + band / 2;
  const barWidth = columnWidth(band, dayColumn(days.length));
  const every = Math.max(1, Math.ceil(days.length / 5));
  const path = (values: number[]) => values.map((value, index) => `${index ? "L" : "M"}${x(index)},${y(value)}`).join("");
  const last = days.length - 1;
  const at = hover?.index ?? null;
  return (
    <>
      {series.length > 1 ? <Legend items={series} /> : null}
      <div ref={ref} className="relative" onMouseLeave={() => setHover(null)}>
        {width ? (
          <svg role="img" aria-label={label} width={width} height={height} className="block overflow-visible">
            {yTicks.map((tick) => (
              <g key={tick}>
                <line x1={plot.left} x2={plot.right} y1={y(tick)} y2={y(tick)} stroke={tick ? "var(--chart-grid)" : "var(--chart-axis)"} strokeWidth={1} shapeRendering="crispEdges" />
                <text x={plot.left - 6} y={y(tick)} dy="0.32em" textAnchor="end" className="fill-muted-foreground text-[11px] tabular-nums">{dollars ? dollarTick(tick) : compact(tick)}</text>
              </g>
            ))}
            {days.map((day, index) =>
              (last - index) % every === 0 ? (
                <text key={day} x={x(index)} y={height - 6} textAnchor="middle" className="fill-muted-foreground text-[11px]">{dayLabel(day)}</text>
              ) : null,
            )}
            {bars?.values.map((value, index) => {
              if (value <= 0) return null;
              const height = Math.max(0.5, plot.bottom - y(value));
              return <path key={days[index]} d={column(x(index) - barWidth / 2, plot.bottom - height, barWidth, height, 4)} fill={bars.color} />;
            })}
            {at !== null ? <line x1={x(at)} x2={x(at)} y1={plot.top} y2={plot.bottom} stroke="var(--chart-axis)" strokeWidth={1} shapeRendering="crispEdges" /> : null}
            {/* The first line named on top, the last (the widest context) under it. */}
            {[...lines].reverse().map((line) => {
              const done = path(line.values.slice(0, Math.max(1, last)));
              const today = last > 0 ? `M${x(last - 1)},${y(line.values[last - 1])}L${x(last)},${y(line.values[last])}` : "";
              return (
                <g key={line.label} fill="none" strokeLinecap="round" strokeLinejoin="round">
                  {bars ? <path d={done + today} stroke="var(--card)" strokeWidth={4} /> : null}
                  <path d={done} stroke={line.color} strokeWidth={2} />
                  {today ? <path d={today} stroke={line.color} strokeWidth={2} strokeDasharray="3 4" /> : null}
                </g>
              );
            })}
            {at !== null
              ? lines.map((line) => <circle key={line.label} cx={x(at)} cy={y(line.values[at])} r={4} fill={line.color} stroke="var(--card)" strokeWidth={2} />)
              : null}
            {/* The whole plot is the hover target: the nearest day, wherever the pointer is. */}
            <rect
              x={plot.left}
              y={plot.top}
              width={plot.right - plot.left}
              height={plot.bottom - plot.top}
              fill="transparent"
              onMouseMove={(event) => {
                const box = ref.current!.getBoundingClientRect();
                const index = Math.max(0, Math.min(last, Math.floor((event.clientX - box.left - plot.left) / band)));
                setHover({ index, x: event.clientX - box.left, y: event.clientY - box.top });
              }}
            />
          </svg>
        ) : (
          <div style={{ height: height }} />
        )}
        <Tooltip
          tip={at !== null && hover ? { x: hover.x, y: hover.y, title: dayTitle(days[at], at === last), lines: series.map((entry) => ({ label: entry.label, value: value(entry.values[at]), color: entry.color, line: entry.line })) } : null}
          width={width}
        />
      </div>
      <TableView
        head={["Day", ...series.map((entry) => entry.label)]}
        rows={days
          .filter((_, index) => series.some((entry) => entry.values[index] !== 0))
          .map((day) => {
            const index = days.indexOf(day);
            return { key: day, cells: [dayLabel(day), ...series.map((entry) => (dollars ? money(entry.values[index]) : entry.values[index]))] };
          })
          .reverse()}
      />
    </>
  );
}

/** A series of one figure per UTC day, for DayColumns. */
export interface DaySeries {
  label: string;
  color: string;
  values: number[];
}

/**
 * Stacked columns by UTC day (today, so far, the last), `series` up from zero and `below` down from it (given as
 * positive values), on one axis; a legend for two or more series, a tooltip per day (the parts above 0, then `more`'s
 * lines) and a table view. Counts, or with `dollars`, money.
 */
export function DayColumns({ days, series, below = [], label, dollars = false, more }: {
  days: string[]; series: DaySeries[]; below?: DaySeries[]; label: string; dollars?: boolean; more?: (index: number) => Array<{ label: string; value: string }>;
}) {
  const every = Math.max(1, Math.ceil(days.length / 5));
  const format = dollars ? money : count;
  const columns: Column[] = days.map((day, index) => ({
    key: day, title: dayTitle(day, index === days.length - 1),
    tick: (days.length - 1 - index) % every === 0 ? dayLabel(day) : undefined,
    parts: series.map((entry) => ({ label: entry.label, value: entry.values[index], color: entry.color })),
    below: below.map((entry) => ({ label: entry.label, value: entry.values[index], color: entry.color })),
    more: more?.(index),
  }));
  const all = [...series, ...below];
  return (
    <>
      {all.length > 1 ? <Legend items={all.map((entry) => ({ label: entry.label, color: entry.color }))} /> : null}
      <Columns columns={columns} label={label} maxWidth={dayColumn(days.length)} zeros={false} {...(dollars ? { format: money, axis: dollarTick, least: 0.01 } : {})} />
      <TableView
        head={["Day (UTC)", ...all.map((entry) => entry.label)]}
        rows={days
          .flatMap((day, index) => (all.some((entry) => entry.values[index] !== 0) ? [{ key: day, cells: [dayLabel(day), ...all.map((entry) => (dollars ? format(entry.values[index]) : entry.values[index]))] }] : []))
          .reverse()}
      />
    </>
  );
}

/** The turnover chart's colours (index.css --chart-*): back after a gap violet, so it isn't taken for lost's amber. */
const TURNOVER_COLORS: Record<TurnoverPart | "lost", string> = { new: "var(--chart-1)", back: "var(--chart-6)", returning: "var(--chart-3)", lost: "var(--chart-4)" };
const LOST = "Lost";
const change = (value: number) => (value > 0 ? `+${count(value)}` : value < 0 ? `−${count(-value)}` : "±0");

/**
 * Who was active in the 7 days ending each UTC day (today, so far, the last): new, back after a gap and returning
 * stacked up from zero, lost (active the 7 days before, not these) down from it. A tooltip adds the 7 days' count and
 * its change on the 7 days before (new + back − lost).
 */
export function TurnoverChart({ data, label }: { data: Turnover; label: string }) {
  const { days } = data;
  const every = Math.max(1, Math.ceil(days.length / 5));
  const columns: Column[] = days.map((day, index) => {
    const gained = data.parts.new[index] + data.parts.back[index];
    return {
      key: day, title: dayTitle(day, index === days.length - 1),
      tick: (days.length - 1 - index) % every === 0 ? dayLabel(day) : undefined,
      parts: TURNOVER_PARTS.map((part) => ({ label: part.label, value: data.parts[part.key][index], color: TURNOVER_COLORS[part.key] })),
      below: [{ label: LOST, value: data.lost[index], color: TURNOVER_COLORS.lost }],
      more: [{ label: "Last 7 days", value: count(data.active[index]) }, { label: "vs the 7 days before", value: change(gained - data.lost[index]) }],
    };
  });
  return (
    <>
      <Legend items={[...TURNOVER_PARTS.map((part) => ({ label: part.label, color: TURNOVER_COLORS[part.key] })), { label: LOST, color: TURNOVER_COLORS.lost }]} />
      <Columns columns={columns} label={label} maxWidth={dayColumn(days.length)} />
      <TableView
        head={["Day", ...TURNOVER_PARTS.map((part) => part.label), LOST, "Last 7 days"]}
        rows={days
          .map((day, index) => ({ key: day, cells: [dayLabel(day), ...TURNOVER_PARTS.map((part) => data.parts[part.key][index]), data.lost[index], data.active[index]] }))
          .filter((row) => row.cells.slice(1).some((value) => value !== 0))
          .reverse()}
      />
    </>
  );
}

/**
 * What blocked outside builders per UTC day (today, so far, the last), stacked by what it was (BLOCKER_PARTS, each in
 * its own slot); a tooltip adds how many people it was.
 */
export function BlockersChart({ days }: { days: OpsBlockerDay[] }) {
  const every = Math.max(1, Math.ceil(days.length / 5));
  const color = (index: number) => `var(--chart-${index + 1})`;
  const columns: Column[] = days.map((day, index) => ({
    key: day.day, title: dayTitle(day.day, index === days.length - 1),
    tick: (days.length - 1 - index) % every === 0 ? dayLabel(day.day) : undefined,
    parts: BLOCKER_PARTS.map((part, slot) => ({ label: part.label, value: part.value(day), color: color(slot) })),
    more: [{ label: "People", value: count(day.people) }],
  }));
  const total = days.reduce((sum, day) => sum + BLOCKER_PARTS.reduce((parts, part) => parts + part.value(day), 0), 0);
  return (
    <>
      <Legend items={BLOCKER_PARTS.map((part, slot) => ({ label: part.label, color: color(slot) }))} />
      <Columns columns={columns} label={`What blocked builders per day: ${count(total)} times in ${days.length} days`} zeros={false} />
      <TableView
        head={["Day (UTC)", ...BLOCKER_PARTS.map((part) => part.label), "People"]}
        rows={days
          .map((day) => ({ key: day.day, cells: [dayLabel(day.day), ...BLOCKER_PARTS.map((part) => part.value(day)), day.people] }))
          .filter((row) => row.cells.at(-1) !== 0)
          .reverse()}
      />
    </>
  );
}

/** Each spend kind's own slot (index.css --chart-*), the same whichever kinds a range has; what we can't attribute is grey. */
const SPEND_COLORS: Record<SpendKind, string> = {
  builder_usd: "var(--chart-1)", previews_usd: "var(--chart-2)", bots_usd: "var(--chart-3)", profiler_usd: "var(--chart-4)", team_usd: "var(--chart-5)", other_usd: "var(--chart-other)",
};
export const spendColor = (kind: SpendKind) => SPEND_COLORS[kind];
/** A tick in dollars: "$0.5", "$20", "$1.2K". */
const dollarTick = (value: number) => `$${compact(value)}`;

/**
 * What AI cost per UTC day (today, so far, the last), stacked by what it went to, "not matched to anyone" (grey) on top: what is
 * left of camelRun's total. A tooltip says the day's total, or that it isn't known; the table view has every figure.
 */
export function SpendChart({ data }: { data: SpendDays }) {
  const { bars, kinds } = data;
  const every = Math.max(1, Math.ceil(bars.length / 5));
  const columns: Column[] = bars.map((bar, index) => ({
    key: bar.day, title: index === bars.length - 1 ? `${dayLabel(bar.day)}, today so far (UTC)` : `${dayLabel(bar.day)} (UTC)`,
    tick: (bars.length - 1 - index) % every === 0 ? dayLabel(bar.day) : undefined,
    parts: kinds.map((kind) => ({ label: spendLabel(kind), value: bar.parts[kind], color: spendColor(kind) })),
    more: [{ label: "camelRun's total", value: bar.total === null ? "not known" : money(bar.total) }, ...(bar.over > 0 ? [{ label: "We counted more by", value: money(bar.over) }] : [])],
  }));
  const known = bars.filter((bar) => bar.total !== null);
  const total = known.reduce((sum, bar) => sum + (bar.total ?? 0), 0);
  return (
    <>
      <Legend items={kinds.map((kind) => ({ label: spendLabel(kind), color: spendColor(kind) }))} />
      <Columns
        columns={columns} format={money} axis={dollarTick} least={0.01} zeros={false} maxWidth={dayColumn(bars.length)}
        label={`AI spend per day: ${known.length ? `${money(total)} in ${bars.length} days` : `camelRun's total not known for these ${bars.length} days`}`}
      />
      <TableView
        head={["Day (UTC)", ...kinds.map(spendLabel), "camelRun's total"]}
        rows={bars
          .filter((bar) => bar.total || kinds.some((kind) => bar.parts[kind] > 0))
          .map((bar) => ({ key: bar.day, cells: [dayLabel(bar.day), ...kinds.map((kind) => money(bar.parts[kind])), bar.total === null ? "not known" : money(bar.total)] }))
          .reverse()}
      />
    </>
  );
}

export interface Bar {
  key: string;
  label: string;
  /** Under the label, smaller. */
  sub?: string;
  value: number;
  /** What it means: the row's hover. */
  definition?: string;
}

/**
 * Horizontal bars of one series, to scale against `max` (the largest value, or 100 for shares), the value beside each.
 * With `onSelect`, each row is a button that picks it (pressed again, none): the others dim.
 */
export function HBars({ items, label, max, format = count, selected, onSelect, unit }: {
  items: Bar[]; label: string; max?: number; format?: (value: number) => string; selected?: string | null; onSelect?: (key: string) => void; unit?: string;
}) {
  const top = max ?? Math.max(1, ...items.map((item) => item.value));
  return (
    <ul aria-label={label} className="grid gap-0.5">
      {items.map((item) => {
        const on = selected === item.key, dim = !!selected && !on;
        const inner = (
          <>
            <span className={cn("min-w-0 text-[13px] leading-tight break-words", dim ? "text-muted-foreground" : "text-foreground")}>
              {item.label}
              {item.sub ? <small className="block text-[11px] text-muted-foreground">{item.sub}</small> : null}
            </span>
            <span className="flex h-3.5 items-center" aria-hidden>
              <span
                className={cn("block h-3.5 rounded-r-[4px] transition-opacity", dim && "opacity-35")}
                style={{ width: `${(item.value / top) * 100}%`, minWidth: item.value > 0 ? 2 : 0, background: "var(--chart-1)" }}
              />
            </span>
            <span className="text-right text-[13px] text-dc-strong tabular-nums">{format(item.value)}</span>
          </>
        );
        const grid = "grid w-full grid-cols-[minmax(6.5rem,min(11rem,38%))_minmax(0,1fr)_3.75rem] items-center gap-2.5 rounded-md px-1.5 py-1 text-left";
        return (
          <li key={item.key} title={item.definition}>
            {onSelect ? (
              <button
                type="button"
                aria-pressed={on}
                aria-label={`${item.label}: ${format(item.value)}${unit ? ` ${unit}` : ""}.${item.definition ? ` ${item.definition}.` : ""}`}
                onClick={() => onSelect(item.key)}
                className={cn(grid, "cursor-pointer hover:bg-white/[0.04] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring aria-pressed:bg-white/[0.05]")}
              >
                {inner}
              </button>
            ) : (
              <div className={grid}>{inner}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** One bar split into its parts, to scale, and a legend that carries the numbers and shares. */
export function SplitBar({ parts, unit, label }: { parts: Array<{ label: string; value: number; color: string }>; unit: string; label: string }) {
  const sum = parts.reduce((total, part) => total + part.value, 0);
  const shown = parts.filter((part) => part.value > 0);
  return (
    <>
      <div role="img" aria-label={`${label}: ${parts.map((part) => `${part.label} ${count(part.value)}`).join(", ")}`} className="my-1 flex h-4 gap-0.5">
        {shown.map((part, index) => (
          <span
            key={part.label}
            className={cn("block h-full", index === 0 && "rounded-l-[4px]", index === shown.length - 1 && "rounded-r-[4px]")}
            style={{ flex: `${part.value} 1 0`, background: part.color }}
          />
        ))}
        {!shown.length ? <span className="block h-full flex-1 rounded-[4px] bg-muted" /> : null}
      </div>
      <ul className="mt-2.5 grid gap-1.5 text-[13px]">
        {parts.map((part) => (
          <li key={part.label} className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-2">
            <span aria-hidden className="size-2.5 rounded-[2px]" style={{ background: part.color }} />
            <span className="text-foreground">{part.label}</span>
            <span className="tabular-nums">
              <b className="font-semibold text-dc-strong">{count(part.value)}</b>
              <span className="text-muted-foreground"> {unit} · {sum ? Math.round((part.value / sum) * 100) : 0}%</span>
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Blues from few to many (the dark chart slot's ramp), a table's `top` share or more the lightest. */
const RAMP = ["#0d366b", "#104281", "#184f95", "#1c5cab", "#256abf", "#2a78d6", "#3987e5", "#5598e7", "#6da7ec", "#86b6ef"];
const rampOf = (share: number, top: number) => RAMP[Math.min(RAMP.length - 1, Math.floor((share / top) * RAMP.length))];
/** Dark or white text, whichever reads on the cell. */
const inkOn = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255 > 0.55 ? "#0b0b0d" : "#ffffff";
};
const weekOf = (monday: string) => `Week of ${dayLabel(monday)}`;
/** A column's week since the group's start, in words: the first week, or "2 weeks later". */
const weekName = (week: number) => (week === 0 ? "first week" : `${week} ${week === 1 ? "week" : "weeks"} later`);

/** What a retention grid counts, in its words: people who came back, or bots used. */
export interface CohortWords {
  /** The table's name. */
  label: string;
  /** The first column's head: what each row's week is of. */
  group: string;
  /** The size column's head. */
  size: string;
  /** What a cell's members did: "came back". */
  did: string;
  /** The ramp's low end: "Fewer came back". */
  fewer: string;
  /** A dashed cell, after "Still going.". */
  going: string;
  /** The ≥ cells, after "≥ means a minimum.". */
  minimum: string;
}
export const BUILDER_WORDS: CohortWords = {
  label: "Share of each sign-up week who came back, by weeks since they signed up", group: "Signed up", size: "People", did: "came back", fewer: "Fewer came back",
  going: "That week isn't over for everyone yet.", minimum: `Before ${dayLabel(ACTIVE_DAYS_FROM)} we only know some visits.`,
};

/**
 * Do people come back (or bots stay in use): a row per week (oldest first), its size, then per week since the start the
 * share of those who had reached it and came back (were used). A week not over for everyone yet is outlined, dashed.
 * `top`: the share shaded lightest, and all above it (people rarely come back half the time; bots are often used more).
 */
export function CohortTable({ weeks, cohorts, words = BUILDER_WORDS, top = 0.5 }: { weeks: number[]; cohorts: CohortRow[]; words?: CohortWords; top?: number }) {
  return (
    <>
      <div className="overflow-x-auto overscroll-x-contain pb-1">
        <table aria-label={words.label} className="w-full border-separate border-spacing-0.5 text-xs tabular-nums">
          <thead>
            <tr>
              <th scope="col" className="sticky left-0 z-[1] bg-card px-1.5 py-1 text-left align-bottom font-medium whitespace-nowrap text-muted-foreground">{words.group}</th>
              <th scope="col" className="px-1.5 py-1 text-right align-bottom font-medium whitespace-nowrap text-muted-foreground">{words.size}</th>
              {weeks.map((week) => (
                <th key={week} scope="col" className="px-1 py-1 text-center align-bottom leading-tight font-medium text-muted-foreground">
                  {week === 0 ? "First" : `${week} ${week === 1 ? "week" : "weeks"}`}
                  <br />
                  {week === 0 ? "week" : "later"}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {cohorts.map((cohort) => (
              <tr key={cohort.cohort}>
                <th scope="row" className="sticky left-0 z-[1] bg-card px-1.5 py-1 text-left font-medium whitespace-nowrap text-foreground">{weekOf(cohort.cohort)}</th>
                <td className="px-1.5 py-1 text-right text-muted-foreground">{count(cohort.size)}</td>
                {cohort.cells.map((cell, index) => {
                  if (!cell) return <td key={index} className="min-w-14 px-1 py-2 text-center text-dc-faint">·</td>;
                  const fill = rampOf(cell.share, top);
                  const what = `${weekOf(cohort.cohort)}, ${weekName(cell.week)}: ${cell.minimum ? "at least " : ""}${count(cell.active)} of ${count(cell.reached)} ${words.did}${cell.complete ? "" : " so far"}`;
                  // A minimum (some of its week before active days were recorded): the ramp's colour as stripes, and "≥".
                  const style = cell.minimum
                    ? { background: `repeating-linear-gradient(135deg, ${fill} 0 5px, color-mix(in oklab, ${fill} 72%, var(--card)) 5px 10px)`, color: inkOn(fill) }
                    : { background: fill, color: inkOn(fill) };
                  return (
                    <td
                      key={index}
                      title={what}
                      aria-label={what}
                      className={cn("min-w-14 rounded-[4px] px-1 py-2 text-center font-medium", !cell.complete && "italic outline-1 -outline-offset-1 outline-white/60 outline-dashed")}
                      style={style}
                    >
                      {cell.minimum ? "≥" : ""}{Math.round(cell.share * 100)}%
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-2">
          {words.fewer}
          <span aria-hidden className="flex gap-0.5">
            {RAMP.map((color) => <i key={color} className="block h-2.5 w-3.5 rounded-[2px]" style={{ background: color }} />)}
          </span>
          {top >= 1 ? "100%" : `${Math.round(top * 100)}% or more`}
        </span>
        <span className="flex items-center gap-1.5">
          <i aria-hidden className="block h-2.5 w-3.5 rounded-[2px] outline-1 -outline-offset-1 outline-white/60 outline-dashed" style={{ background: RAMP[5] }} />
          Still going. {words.going}
        </span>
        {cohorts.some((cohort) => cohort.cells.some((cell) => cell?.minimum)) ? (
          <span className="flex items-center gap-1.5">
            <i aria-hidden className="block h-2.5 w-3.5 rounded-[2px]" style={{ background: `repeating-linear-gradient(135deg, ${RAMP[5]} 0 3px, color-mix(in oklab, ${RAMP[5]} 72%, var(--card)) 3px 6px)` }} />
            ≥ means a minimum. {words.minimum}
          </span>
        ) : null}
      </div>
    </>
  );
}

/** A small card's frame for one figure; `title` is its definition, on hover. */
export function Stat({ label, children, tone, sub, title, className }: { label: string; children: ReactNode; tone?: "warn" | "bad"; sub?: ReactNode; title?: string; className?: string }) {
  return (
    <div title={title} className={cn("min-w-0 rounded-xl border bg-card px-4 py-3", className)}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("mt-1 text-2xl font-semibold text-dc-strong", tone === "warn" && "text-warning", tone === "bad" && "text-dc-red-text")}>{children}</div>
      {sub ? <div className="mt-0.5 text-xs break-words text-muted-foreground">{sub}</div> : null}
    </div>
  );
}

/** How much of a cap is spent: a bar, warning from half and red from 80%, as the watcher's findings are. */
export function Meter({ share, label }: { share: number; label: string }) {
  const color = share >= 0.8 ? "var(--chart-critical)" : share >= 0.5 ? "var(--warning)" : "var(--chart-1)";
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted">
      <div className="h-full rounded-full" style={{ width: `${Math.min(100, share * 100)}%`, background: color }} />
    </div>
  );
}

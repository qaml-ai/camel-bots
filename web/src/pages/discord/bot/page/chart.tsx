import { Fragment, useEffect, useId, useRef, useState } from "react";
import { PAGE_LIMITS, resolvePath, type PageFormat } from "@shared/pages";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { dateFormat, formatPageValue, keyPath, numberFormat, plain } from "./format";
import { TIP } from "./tip";

/**
 * A Chart (docs/design/pages.md §1): a line or bar SVG drawn here, so there is no chart dependency. Colours are the
 * theme's tokens, so dark mode comes with them; it measures its own box and draws at that width, so it fits a phone
 * and the preview window alike. Kit 3: `stacked` bars (each bar the sum of its series, the first at the foot), and x
 * labels that stay readable: dates written short in the viewer's language, a name too long for its bar cut with "…"
 * (whole in its tip), and labels thinned evenly, first and last kept, only when even a cut one has no room.
 *
 * Pointing anywhere over a column (a bar's slot, or a line's nearest point, its label under it included) lights it and
 * opens one tip over the chart: the column's whole label and each series' value, a stacked bar's total last. It is the
 * dashboard's own tip (tip.tsx), never the browser's, and it is for a mouse or a pen: a tap opens nothing, so nothing
 * is left on a phone's screen (there, roomy bars keep their numbers over them). A screen reader hears the chart's name,
 * then each column's words in a list it alone gets: a picture's insides (`role="img"`) are never read.
 */

const SERIES_COLORS = ["var(--brand)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)"] as const;
/** At most this many points are drawn (docs/design/pages.md §1). */
export const CHART_POINTS = 500;
/**
 * The least room for the numbers at the left, the height of the plot (taller from 560px of width, so a full-size chart
 * is about 240px), the room for the labels under it.
 */
const GUTTER = 36, PLOT = 144, TALL = 216, BELOW = 24;
/** A chart's whole height at a width: what its loading shape and its empty state take too (index.css). */
export const chartHeight = (width: number) => (width >= 560 ? TALL : PLOT) + BELOW;
/** A line of more points than this draws no dot on each one: a dot shows where it is pointed at. */
const DOTS = 20;
/** The room under a plot for its labels, for a caller that sets the plot's height (the dashboards window's art). */
export const CHART_BELOW = BELOW;
/** About what one character of a chart's 12px numbers and names takes. */
const CHAR = 7;
/** The space kept clear at each side of the plot, and the three even steps up the side. */
const INSET = 4, STEPS = 3;
/** The fewest letters a cut name keeps before its "…"; with less room than that, labels are thinned instead. */
const LEAST_CUT = 3;
const DAY = 86_400_000;

/**
 * One step up the side of a chart, so three of them reach past the largest value: 1, 2, 3, 4 or 5 times a power of
 * ten. Whole numbers get whole steps.
 */
export function axisStep(max: number, whole = false): number {
  if (!(max > 0)) return 1;
  const raw = max / STEPS;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 3, 4, 5, 10].map(times => times * power).find(candidate => raw <= candidate * (1 + 1e-9)) ?? 10 * power;
  return whole ? Math.max(1, step) : step;
}

/** A chart's number: in the chart's format, or with the viewer's digit groups ("60,000") when it has none. */
export function chartNumber(value: number, format: PageFormat | undefined, locale: string): string {
  return format ? formatPageValue(value, format, locale) : numberFormat(locale, { maximumFractionDigits: 2 }).format(value);
}

/** About how wide some 12px words are: CJK characters take nearly twice a Latin letter. */
export const textWidth = (text: string) => [...text].reduce((sum, char) => sum + ((char.codePointAt(0) ?? 0) >= 0x2e80 ? 12 : CHAR), 0);

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * The x values' words: when every one is an ISO date or every one is epoch ms, short dates in the viewer's language
 * ("Nov 12", "3:00 PM" within two days, "Nov 2025" for months, with the year when they cross one); each one's whole
 * date for its tip. Anything else as written.
 */
export function xLabels(values: readonly unknown[], locale: string): { short: string[]; full: string[]; daily: boolean } {
  const iso = values.length > 0 && values.every(value => typeof value === "string" && ISO.test(value) && !Number.isNaN(Date.parse(value)));
  const epoch = !iso && values.length > 0 && values.every(value => typeof value === "number" && value > 1e11 && value < 8.64e15);
  if (!iso && !epoch) {
    const words = values.map(value => (value === undefined || value === null ? "" : plain(value)));
    return { short: words, full: words, daily: false };
  }
  // A date with no time is that day where the viewer is, not midnight in London.
  const dates = values.map(value => (typeof value === "string" && DATE_ONLY.test(value) ? new Date(`${value}T00:00:00`) : new Date(value as string | number)));
  const times = dates.map(date => date.getTime());
  const span = Math.max(...times) - Math.min(...times);
  const midnights = dates.every(date => date.getHours() === 0 && date.getMinutes() === 0 && date.getSeconds() === 0);
  const months = midnights && dates.length > 1 && dates.every(date => date.getDate() === 1) && span >= 55 * DAY;
  const years = new Set(dates.map(date => date.getFullYear())).size > 1;
  const clock = !midnights && span < 2 * DAY;
  // A clock as Discord writes one in the viewer's language: "3 PM"-style hours where the day has twelve, "15:00" else.
  const twelve = dateFormat(locale, { hour: "numeric" }).resolvedOptions().hour12 !== false;
  const short: Intl.DateTimeFormatOptions = clock ? { hour: twelve ? "numeric" : "2-digit", minute: "2-digit" }
    : months ? { month: "short", ...(years ? { year: "numeric" } : {}) }
      : { month: "short", day: "numeric", ...(years ? { year: "2-digit" } : {}) };
  const full: Intl.DateTimeFormatOptions = midnights ? { dateStyle: "medium" } : { dateStyle: "medium", timeStyle: "short" };
  const say = (options: Intl.DateTimeFormatOptions) => {
    const format = dateFormat(locale, options);
    return dates.map(date => format.format(date));
  };
  // Points a day apart, one after another: their ticks can be a week apart.
  const daily = midnights && times.every((at, i) => i === 0 || Math.abs(at - times[i - 1]! - DAY) < 2 * 3600_000);
  return { short: say(short), full: say(full), daily };
}

/**
 * Which of `n` labels to write, `room` px apart, each needing `width` px: all when they fit, else every few from the
 * first, the same step all along ("Oct 13, Oct 15, Oct 17"), and the last, with the one before it left out when the
 * last would touch it. Never two closer than one label's width.
 */
export function thinned(n: number, room: number, width: number): number[] {
  if (n <= 0) return [];
  const every = room > 0 ? Math.max(1, Math.ceil(width / room)) : n;
  if (every === 1 || n === 1) return Array.from({ length: n }, (_, i) => i);
  const picks: number[] = [];
  for (let i = 0; i < n; i += every) picks.push(i);
  if (picks.at(-1) !== n - 1) {
    if (picks.length > 1 && n - 1 - picks.at(-1)! < every) picks.pop();
    picks.push(n - 1);
  }
  return picks;
}

/**
 * Which dates to write along the bottom: counted back from the last, `step` apart, so the newest is always named and
 * the ticks keep one rhythm (Discord's Insights). About six where the plot is wide, four on a phone; a week apart for
 * daily points when that is near; never closer than one and a half labels.
 */
export function dateTicks(n: number, room: number, width: number, plotW: number, daily: boolean): number[] {
  if (n <= 0) return [];
  const least = room > 0 ? Math.max(1, Math.ceil((width * 1.5) / room)) : n;
  const target = plotW >= 600 ? 6 : plotW >= 360 ? 5 : 4;
  let step = Math.max(least, Math.ceil((n - 1) / (target - 1)), 1);
  if (daily && step > 4 && step < 10) step = Math.max(7, least);
  const picks: number[] = [];
  for (let i = n - 1; i >= 0; i -= step) picks.unshift(i);
  return picks;
}

/**
 * The side's numbers: from 0 up past the largest value in three even steps. A line whose values all sit in the top
 * half (a running total, 1,100 to 1,220 members) starts near its lowest value instead, so its changes show, as
 * Discord's Insights does. Bars always stand on 0.
 */
export function axisRange(kind: "line" | "bar", values: readonly number[], whole: boolean): { base: number; step: number } {
  const high = Math.max(0, ...values);
  const low = values.length ? Math.min(...values) : 0;
  if (kind !== "line" || !(low > 0) || low <= high * 0.5 || high === low) return { base: 0, step: axisStep(high, whole) };
  const rough = axisStep(high - low, whole);
  const base = Math.floor(low / rough) * rough;
  return { base, step: axisStep(high - base, whole) };
}

/** Words cut to `width` px with "…"; as they are when they fit. */
export function cutTo(text: string, width: number): string {
  if (textWidth(text) <= width) return text;
  let out = "";
  for (const char of text) {
    if (textWidth(`${out}${char}…`) > width) break;
    out += char;
  }
  return `${out.trimEnd()}…`;
}

/** The numbers of a series, 0 where a row has none. */
function seriesValues(rows: readonly unknown[], key: string): number[] {
  const path = keyPath(key);
  return rows.map(row => {
    const value = resolvePath(row, path);
    const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    return Number.isFinite(number) ? number : 0;
  });
}

export function useWidth(fallback = 560): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => { if (entry && entry.contentRect.width > 0) setWidth(Math.floor(entry.contentRect.width)); });
    observer.observe(element);
    setWidth(Math.max(1, Math.floor(element.getBoundingClientRect().width)) || fallback);
    return () => observer.disconnect();
  }, [fallback]);
  return [ref, width];
}

/** A bar with a round top and a square foot on the line. */
function barPath(x: number, y: number, width: number, bottom: number): string {
  const r = Math.max(0, Math.min(3, width / 2, bottom - y));
  return `M${x},${bottom}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${bottom}Z`;
}
/** A square block: a stacked bar's part under its top one. */
const blockPath = (x: number, y: number, width: number, bottom: number) => `M${x},${bottom}V${y}H${x + width}V${bottom}Z`;

/** `plot`: the plot's height, when something other than a page draws the chart taller (the dashboards window's art). */
export function ChartView({ rows, kind, x, y, label, format, locale, fallbackLabel, stacked = false, totalLabel = "Total", nameOf = (key: string) => key, plot }: {
  rows: readonly unknown[]; kind: "line" | "bar"; x: string; y: string | readonly string[]; label?: string; format?: PageFormat; locale: string; fallbackLabel: string;
  /** Kit 3: one bar a row, its series on top of each other. Only for bars of two series or more. */
  stacked?: boolean;
  /** The word for a stacked bar's sum in its tip. */
  totalLabel?: string;
  /** Kit 3: the words for a series (the Chart's `names`), else its field's name. */
  nameOf?: (key: string) => string;
  /** The plot's height, when something other than a page draws the chart taller (the dashboards window's art). */
  plot?: number;
}) {
  const [ref, width] = useWidth();
  // The column pointed at, and whether its tip shows: the tip keeps its column while it fades out.
  const [hover, setHover] = useState<{ i: number; open: boolean }>({ i: 0, open: false });
  // The soft fill under a line fades to nothing at the foot: its gradient's id is the chart's own.
  const fade = `dash-fade-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const keys = (Array.isArray(y) ? y : [y]).filter((key): key is string => typeof key === "string").slice(0, PAGE_LIMITS.series);
  const stack = stacked && kind === "bar" && keys.length > 1;
  const points = rows.slice(0, CHART_POINTS);
  const series = keys.map(key => seriesValues(points, key));
  const sums = stack ? points.map((_, i) => series.reduce((sum, values) => sum + Math.max(0, values[i]!), 0)) : [];
  const all = stack ? sums : series.flat();
  const whole = series.flat().every(Number.isInteger);
  const { base, step } = axisRange(kind, all, whole);
  const top = base + step * STEPS;
  const w = Math.max(width, 160);
  const plotH = plot ?? chartHeight(w) - BELOW;
  const show = (value: number) => chartNumber(value, format, locale);
  // The numbers up the side get the room their longest one needs, so "1,200" never runs out of the card's padding.
  const ticks = Array.from({ length: STEPS + 1 }, (_, k) => show(base + step * k));
  const gutter = Math.max(GUTTER, Math.max(...ticks.map(textWidth)) + 14);
  const left = gutter + INSET, plotW = Math.max(1, w - gutter - INSET * 2);
  const n = points.length;
  const slot = plotW / Math.max(n, 1);
  const xAt = (i: number) => left + (kind === "bar" ? (i + 0.5) * slot : n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const yAt = (v: number) => plotH - ((Math.max(base, Math.min(v, top)) - base) / (top - base)) * plotH;
  const { short, full, daily } = xLabels(points.map(row => resolvePath(row, keyPath(x))), locale);
  const isDates = short !== full;
  // The labels along the bottom. A bar's name gets its bar's room, cut with "…" when it is longer; dates are a few
  // ticks counted back from the last (a week apart for days, where they fit); a line's other points are thinned
  // evenly. No two labels ever touch.
  const widest = Math.max(1, ...short.map(textWidth));
  const room = kind === "bar" ? slot : plotW / Math.max(1, n - 1);
  const space = kind === "bar" ? 8 : 12;
  const cut = kind === "bar" && !isDates && widest + space > slot && slot - space >= textWidth("M".repeat(LEAST_CUT)) + CHAR;
  const picks = cut ? short.map((_, i) => i) : isDates ? dateTicks(n, room, widest, plotW, daily) : thinned(n, room, widest + space);
  const words = (i: number) => (cut ? cutTo(short[i]!, slot - 8) : short[i]!);
  /** A label's middle, kept inside the chart's box. */
  const labelX = (i: number) => {
    const half = textWidth(words(i)) / 2;
    return Math.min(Math.max(xAt(i), half), w - half);
  };
  // The first and the last label, kept inside the box, may move toward their neighbours: one that would then touch
  // its neighbour gives way.
  if (picks.length > 2) {
    const gap = (a: number, b: number) => labelX(b) - textWidth(words(b)) / 2 - (labelX(a) + textWidth(words(a)) / 2);
    if (gap(picks.at(-2)!, picks.at(-1)!) < 6) picks.splice(-2, 1);
    if (picks.length > 2 && gap(picks[0]!, picks[1]!) < 6) picks.splice(1, 1);
  }
  const shown = new Set(picks);
  const barSlot = stack ? slot * 0.58 : (slot * 0.58) / Math.max(keys.length, 1);
  const barW = Math.max(1, Math.min(40, barSlot));
  const name = label || fallbackLabel;
  // With one bar a slot and room over each bar for its number, a touch screen shows the numbers (nothing there can
  // point at a bar). index.css turns them on where there is no pointer.
  const roomy = kind === "bar" && (keys.length === 1 || stack) && slot >= Math.max(32, Math.max(0, ...all.map(value => textWidth(show(value)))) + 6);
  // The column under a point across the chart: a bar's slot, or a line's nearest point. None over the side's numbers.
  const columnAt = (px: number): number | null => {
    if (n === 0 || px < gutter || px > w) return null;
    const at = kind === "bar" ? Math.floor((px - left) / slot) : n === 1 ? 0 : Math.round(((px - left) / plotW) * (n - 1));
    return Math.min(n - 1, Math.max(0, at));
  };
  const point = (event: React.PointerEvent<SVGSVGElement>) => {
    // A finger has nothing to point with: a tap opens no tip, so none is ever left on a phone's screen.
    if (event.pointerType === "touch") return;
    const box = event.currentTarget.getBoundingClientRect();
    const i = columnAt(((event.clientX - box.left) / Math.max(1, box.width)) * w);
    setHover(was => (i === null ? (was.open ? { ...was, open: false } : was) : was.open && was.i === i ? was : { i, open: true }));
  };
  const leave = () => setHover(was => (was.open ? { ...was, open: false } : was));
  const at = hover.i < n ? hover.i : null;
  const lit = hover.open && at !== null ? at : null;
  // A lit column's band: its bars and a little room each side, in its slot (a line's: its point).
  const band = kind === "bar" ? Math.min(slot, (stack ? barW : barW * keys.length) + 12) : 12;
  /** A column's words for a screen reader: its label and value, or its label, each series' value and a stack's total. */
  const said = (i: number) => keys.length === 1
    ? [full[i], show(series[0]![i]!)].filter(Boolean).join(": ")
    : [full[i], ...keys.map((key, s) => `${nameOf(key)}: ${show(series[s]![i]!)}`), ...(stack ? [`${totalLabel}: ${show(sums[i]!)}`] : [])].filter(Boolean).join(", ");
  /** A bar's number over it hides while its column's tip shows: the tip says it. */
  const quiet = (i: number) => (lit === i ? { visibility: "hidden" as const } : undefined);
  return <div className="dash-chart">
    <div ref={ref} className="relative">
      <svg role="img" aria-label={name} className={roomy ? "is-roomy" : undefined} width={w} height={plotH + BELOW} viewBox={`0 0 ${w} ${plotH + BELOW}`}
        onPointerMove={point} onPointerLeave={leave}>
        {Array.from({ length: STEPS + 1 }, (_, k) => {
          const tick = base + step * k;
          return <g key={k}>
            <line x1={gutter} x2={w} y1={yAt(tick) + 0.5} y2={yAt(tick) + 0.5} stroke={k === 0 ? "var(--chart-axis)" : "var(--chart-grid)"} />
            <text className="dash-chart-tick" x={gutter - 10} y={yAt(tick)} textAnchor="end" dominantBaseline="central">{ticks[k]}</text>
          </g>;
        })}
        {/* The column pointed at: a soft band behind its bars, as the donut's legend lights its line, or a hairline down
            to a line's point. */}
        {lit === null ? null : kind === "bar"
          ? <rect x={xAt(lit) - band / 2} y={0} width={band} height={plotH} rx={4} fill="var(--dc-text)" fillOpacity={0.06} pointerEvents="none" />
          : <line x1={Math.round(xAt(lit)) + 0.5} x2={Math.round(xAt(lit)) + 0.5} y1={0} y2={plotH} stroke="var(--chart-axis)" pointerEvents="none" />}
        {/* A cut name is whole in its column's tip, and in the list under the picture. */}
        {short.map((_, i) => shown.has(i) ? <text key={i} className="dash-chart-tick" x={labelX(i)} y={plotH + 20} textAnchor="middle">{words(i)}</text> : null)}
        {stack
          ? points.map((_, i) => {
            // On whole pixels, so a bar's edges are sharp, never a blurred seam.
            const barX = Math.round(xAt(i) - barW / 2), bw = Math.max(1, Math.round(barW));
            const last = series.reduce((found, values, s) => (values[i]! > 0 ? s : found), -1);
            let below = 0;
            return <g key={i} className="dash-chart-bar">
              <path d={`M${xAt(i) - slot / 2},0H${xAt(i) + slot / 2}V${plotH}H${xAt(i) - slot / 2}Z`} fill="transparent" />
              {series.map((values, s) => {
                const value = Math.max(0, values[i]!);
                if (!value) return null;
                // Each part above another stands 2px clear of it (the card shows between), so the parts read apart.
                const foot = Math.round(yAt(below)) - (below > 0 ? 2 : 0), head = Math.round(yAt(below + value));
                below += value;
                if (foot - head < 1) return null;
                return <path key={s} data-series={s} d={s === last ? barPath(barX, head, bw, foot) : blockPath(barX, head, bw, foot)} fill={SERIES_COLORS[s]} />;
              })}
              <text className="dash-chart-value" x={barX + barW / 2} y={yAt(sums[i]!) - 6} textAnchor="middle" aria-hidden="true" style={quiet(i)}>{show(sums[i]!)}</text>
            </g>;
          })
          : kind === "bar"
            ? series.map((values, s) => values.map((value, i) => {
              const barX = xAt(i) - (barW * keys.length) / 2 + s * barW;
              // A tap anywhere in a bar's column shows its value over it, as on the boards (a mouse gets the column's tip
              // instead). Side by side, only its own strip.
              const reach = keys.length === 1 ? slot / 2 : barW / 2, mid = barX + barW / 2;
              return <g key={`${s}-${i}`} className="dash-chart-bar">
                <path d={`M${mid - reach},0H${mid + reach}V${plotH}H${mid - reach}Z`} fill="transparent" />
                <path data-series={s} d={barPath(Math.round(barX), Math.round(yAt(value)), Math.max(1, Math.round(barW)), plotH)} fill={SERIES_COLORS[s]} />
                <text className="dash-chart-value" x={barX + barW / 2} y={yAt(value) - 6} textAnchor="middle" aria-hidden="true" style={quiet(i)}>{show(value)}</text>
              </g>;
            }))
            : series.map((values, s) => {
              const line = values.map((value, i) => `${xAt(i)},${yAt(value)}`).join(" ");
              return <g key={s} data-series={s} className={cn(n > DOTS && "is-dense")}>
                {/* One line alone gets a soft fill under it. */}
                {keys.length === 1 && n > 1 ? <>
                  <defs><linearGradient id={fade} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={SERIES_COLORS[s]} stopOpacity={0.12} /><stop offset="1" stopColor={SERIES_COLORS[s]} stopOpacity={0} /></linearGradient></defs>
                  <polygon className="dash-chart-area" points={`${xAt(0)},${plotH} ${line} ${xAt(n - 1)},${plotH}`} fill={`url(#${fade})`} />
                </> : null}
                <polyline fill="none" stroke={SERIES_COLORS[s]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" points={line} />
                {values.map((value, i) => <circle key={i} className="dash-chart-dot" cx={xAt(i)} cy={yAt(value)} r={3} fill={SERIES_COLORS[s]} />)}
              </g>;
            })}
        {/* A line's points in the lit column, ringed in the card's colour so they stand off the line. */}
        {lit !== null && kind === "line" ? series.map((values, s) => <circle key={s} cx={xAt(lit)} cy={yAt(values[lit]!)} r={4} fill={SERIES_COLORS[s]} stroke="var(--card)" strokeWidth={2} pointerEvents="none" />) : null}
      </svg>
      {/* What the picture shows, column by column, for a screen reader alone. */}
      <ul className="sr-only">{points.map((_, i) => <li key={i}>{said(i)}</li>)}</ul>
      {/* The tip opens over the chart, above the lit column (under it where the window has no room above), so it covers
          neither the column nor the pointer. It follows the column: its place is measured again each frame it shows. */}
      <Tooltip open={lit !== null} onOpenChange={next => { if (!next) leave(); }} disableHoverableContent>
        <TooltipTrigger asChild>
          <span aria-hidden="true" className="pointer-events-none absolute top-0" style={{ left: `${(((at === null ? 0 : xAt(at)) - band / 2) / w) * 100}%`, width: `${(band / w) * 100}%`, height: plotH + BELOW }} />
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={8} collisionPadding={8} arrow={false} updatePositionStrategy="always" className={cn(TIP, "pointer-events-none")}>
          {at === null ? null : <>
            {full[at] ? <span className="block">{full[at]}</span> : null}
            {keys.length === 1
              ? <span className="block text-xs leading-4 tabular-nums">{show(series[0]![at]!)}</span>
              : <span className="mt-0.5 grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 text-xs leading-4">
                {keys.map((key, s) => <Fragment key={`${s}-${key}`}>
                  <span aria-hidden="true" className="size-2 rounded-[2px]" style={{ background: SERIES_COLORS[s] }} />
                  <span className="font-normal text-muted-foreground">{nameOf(key)}</span>
                  <span className="pl-2 text-right tabular-nums">{show(series[s]![at]!)}</span>
                </Fragment>)}
                {stack ? <>
                  <span />
                  <span className="font-normal text-muted-foreground">{totalLabel}</span>
                  <span className="pl-2 text-right tabular-nums">{show(sums[at]!)}</span>
                </> : null}
              </span>}
          </>}
        </TooltipContent>
      </Tooltip>
    </div>
    {keys.length > 1 ? <ul className="dash-chart-legend" style={{ marginLeft: gutter }}>
      {keys.map((key, s) => <li key={`${s}-${key}`}><span aria-hidden="true" className="dash-chart-key" style={{ background: SERIES_COLORS[s] }} />{nameOf(key)}</li>)}
    </ul> : null}
  </div>;
}

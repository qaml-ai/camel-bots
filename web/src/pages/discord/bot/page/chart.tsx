import { useEffect, useRef, useState } from "react";
import { PAGE_LIMITS, resolvePath, type PageFormat } from "@shared/pages";
import { formatPageValue, keyPath, plain } from "./format";

/**
 * A Chart (docs/design/pages.md §1): a line or bar SVG drawn here, so there is no chart dependency. Colours are the
 * theme's tokens, so dark mode comes with them; it measures its own box and draws at that width, so it fits a phone
 * and the preview window alike.
 */

const SERIES_COLORS = ["var(--brand)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)"] as const;
/** At most this many points are drawn (docs/design/pages.md §1). */
export const CHART_POINTS = 500;
/** The least room for the numbers at the left, the height of the plot, the room for the labels under it. */
const GUTTER = 36, PLOT = 144, BELOW = 24;
/** The room under a plot for its labels, for a caller that sets the plot's height. */
export const CHART_BELOW = BELOW;
/** About what one character of a chart's 12px numbers and names takes. */
const CHAR = 7;
/** The space kept clear at each side of the plot, and the three even steps up the side. */
const INSET = 4, STEPS = 3;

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

/** The numbers of a series, 0 where a row has none. */
function seriesValues(rows: readonly unknown[], key: string): number[] {
  const path = keyPath(key);
  return rows.map(row => {
    const value = resolvePath(row, path);
    const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    return Number.isFinite(number) ? number : 0;
  });
}

function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => { if (entry && entry.contentRect.width > 0) setWidth(Math.floor(entry.contentRect.width)); });
    observer.observe(element);
    setWidth(Math.max(1, Math.floor(element.getBoundingClientRect().width)) || 560);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** A bar with a round top and a square foot on the line. */
function barPath(x: number, y: number, width: number, bottom: number): string {
  const r = Math.max(0, Math.min(3, width / 2, bottom - y));
  return `M${x},${bottom}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${bottom}Z`;
}

/** `plot`: the plot's height, when something other than a page draws the chart taller (the dashboards window's art). */
export function ChartView({ rows, kind, x, y, label, format, locale, fallbackLabel, plot = PLOT }: {
  rows: readonly unknown[]; kind: "line" | "bar"; x: string; y: string | readonly string[]; label?: string; format?: PageFormat; locale: string; fallbackLabel: string; plot?: number;
}) {
  const [ref, width] = useWidth();
  const keys = (Array.isArray(y) ? y : [y]).filter((key): key is string => typeof key === "string").slice(0, PAGE_LIMITS.series);
  const points = rows.slice(0, CHART_POINTS);
  const series = keys.map(key => seriesValues(points, key));
  const all = series.flat();
  const step = axisStep(Math.max(0, ...all), all.every(Number.isInteger));
  const top = step * STEPS;
  const w = Math.max(width, 160);
  const show = (value: number) => formatPageValue(value, format, locale);
  // The numbers up the side get the room their longest one needs, so "1,200" never runs out of the card's padding.
  const ticks = Array.from({ length: STEPS + 1 }, (_, k) => show(step * k));
  const gutter = Math.max(GUTTER, Math.max(...ticks.map(text => text.length)) * CHAR + 14);
  const left = gutter + INSET, plotW = Math.max(1, w - gutter - INSET * 2);
  const n = points.length;
  const slot = plotW / Math.max(n, 1);
  const xAt = (i: number) => left + (kind === "bar" ? (i + 0.5) * slot : n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const yAt = (v: number) => plot - (Math.max(0, Math.min(v, top)) / top) * plot;
  const labels = points.map(row => plain(resolvePath(row, keyPath(x))));
  // The labels along the bottom that fit side by side, always the first.
  const longest = Math.max(1, ...labels.map(text => text.length));
  const every = Math.max(1, Math.ceil((longest * CHAR + 8) / (kind === "bar" ? slot : plotW / Math.max(1, n - 1))));
  const barSlot = (slot * 0.58) / Math.max(keys.length, 1);
  const barW = Math.max(1, Math.min(40, barSlot));
  const name = label || fallbackLabel;
  // With one bar a slot and room over each bar for its number, a touch screen shows the numbers (nothing there can
  // point at a bar). index.css turns them on where there is no pointer.
  const roomy = kind === "bar" && keys.length === 1 && slot >= Math.max(32, Math.max(0, ...all.map(value => show(value).length)) * CHAR + 6);
  return <div className="dash-chart">
    <div ref={ref}>
      <svg role="img" aria-label={name} className={roomy ? "is-roomy" : undefined} width={w} height={plot + BELOW} viewBox={`0 0 ${w} ${plot + BELOW}`}>
        {Array.from({ length: STEPS + 1 }, (_, k) => {
          const tick = step * k;
          return <g key={k}>
            <line x1={gutter} x2={w} y1={yAt(tick) + 0.5} y2={yAt(tick) + 0.5} stroke={k === 0 ? "var(--chart-axis)" : "var(--chart-grid)"} />
            <text className="dash-chart-tick" x={gutter - 10} y={yAt(tick)} textAnchor="end" dominantBaseline="central">{ticks[k]}</text>
          </g>;
        })}
        {labels.map((text, i) => i % every === 0 ? <text key={i} className="dash-chart-tick" x={xAt(i)} y={plot + 20} textAnchor="middle">{text}</text> : null)}
        {kind === "bar"
          ? series.map((values, s) => values.map((value, i) => {
            const barX = xAt(i) - (barW * keys.length) / 2 + s * barW;
            // Pointing anywhere in a bar's column shows its value, as on the boards. Side by side, only its own strip.
            const reach = keys.length === 1 ? slot / 2 : barW / 2, mid = barX + barW / 2;
            return <g key={`${s}-${i}`} className="dash-chart-bar">
              <path d={`M${mid - reach},0H${mid + reach}V${plot}H${mid - reach}Z`} fill="transparent" />
              <path data-series={s} d={barPath(barX, yAt(value), barW, plot)} fill={SERIES_COLORS[s]}><title>{`${labels[i]}: ${show(value)}`}</title></path>
              <text className="dash-chart-value" x={barX + barW / 2} y={yAt(value) - 6} textAnchor="middle" aria-hidden="true">{show(value)}</text>
            </g>;
          }))
          : series.map((values, s) => <g key={s} data-series={s}>
            <polyline fill="none" stroke={SERIES_COLORS[s]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" points={values.map((value, i) => `${xAt(i)},${yAt(value)}`).join(" ")} />
            {values.map((value, i) => <circle key={i} cx={xAt(i)} cy={yAt(value)} r={3} fill={SERIES_COLORS[s]}><title>{`${labels[i]}: ${show(value)}`}</title></circle>)}
          </g>)}
      </svg>
    </div>
    {keys.length > 1 ? <ul className="dash-chart-legend" style={{ marginLeft: gutter }}>
      {keys.map((key, s) => <li key={`${s}-${key}`}><span aria-hidden="true" className="dash-chart-key" style={{ background: SERIES_COLORS[s] }} />{key}</li>)}
    </ul> : null}
  </div>;
}

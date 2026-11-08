import { useEffect, useRef, useState } from "react";
import { PAGE_LIMITS, resolvePath, type PageFormat } from "@shared/pages";
import { formatPageValue, keyPath, plain } from "./format";

/**
 * A Chart (docs/design/pages.md §1): a line or bar SVG drawn here, so there is no chart dependency. Colours are the
 * theme's tokens, so dark mode comes with them; it measures its container and draws at that width, so it fits a phone.
 */

const SERIES_COLORS = ["var(--brand)", "var(--success)", "var(--warning)", "var(--destructive)"] as const;
/** At most this many points are drawn (docs/design/pages.md §1). */
export const CHART_POINTS = 500;
const HEIGHT = 240;
const PAD = { top: 12, right: 12, bottom: 28, left: 44 };

/** A round top for the y axis: 1, 2, 2.5 or 5 times a power of ten. */
export function niceMax(max: number): number {
  if (!(max > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 2.5, 5, 10]) if (max <= step * power) return step * power;
  return 10 * power;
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

export function ChartView({ rows, kind, x, y, label, format, locale, fallbackLabel }: {
  rows: readonly unknown[]; kind: "line" | "bar"; x: string; y: string | readonly string[]; label?: string; format?: PageFormat; locale: string; fallbackLabel: string;
}) {
  const [ref, width] = useWidth();
  const keys = (Array.isArray(y) ? y : [y]).filter((key): key is string => typeof key === "string").slice(0, PAGE_LIMITS.series);
  const points = rows.slice(0, CHART_POINTS);
  const series = keys.map(key => seriesValues(points, key));
  const top = niceMax(Math.max(0, ...series.flat()));
  const w = Math.max(width, 160);
  const plotW = w - PAD.left - PAD.right, plotH = HEIGHT - PAD.top - PAD.bottom;
  const n = points.length;
  const xAt = (i: number) => PAD.left + (kind === "bar" ? ((i + 0.5) / n) * plotW : n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const yAt = (v: number) => PAD.top + plotH - (v / top) * plotH;
  const labels = points.map(row => plain(resolvePath(row, keyPath(x))));
  // Labels along the bottom that fit: about one per 64px, always the first.
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 64))));
  const ticks = [0, 0.5, 1].map(f => f * top);
  const barW = Math.max(1, Math.min(48, (plotW / Math.max(n, 1)) * 0.7 / Math.max(keys.length, 1)));
  const name = label || fallbackLabel;
  return <div ref={ref} className="grid gap-2">
    <svg role="img" aria-label={name} width={w} height={HEIGHT} viewBox={`0 0 ${w} ${HEIGHT}`} className="max-w-full overflow-visible text-muted-foreground">
      {ticks.map(tick => <g key={tick}>
        <line x1={PAD.left} x2={w - PAD.right} y1={yAt(tick)} y2={yAt(tick)} stroke="currentColor" strokeOpacity={0.2} />
        <text x={PAD.left - 6} y={yAt(tick)} textAnchor="end" dominantBaseline="middle" fontSize={11} fill="currentColor">{formatPageValue(tick, format, locale)}</text>
      </g>)}
      {labels.map((text, i) => i % every === 0 ? <text key={i} x={xAt(i)} y={HEIGHT - 8} textAnchor="middle" fontSize={11} fill="currentColor">{text}</text> : null)}
      {kind === "bar"
        ? series.map((values, s) => values.map((value, i) => <rect key={`${s}-${i}`} data-series={s}
            x={xAt(i) - (barW * keys.length) / 2 + s * barW} y={yAt(value)} width={barW} height={Math.max(0, yAt(0) - yAt(value))} rx={2} fill={SERIES_COLORS[s]}>
            <title>{`${labels[i]}: ${formatPageValue(value, format, locale)}`}</title>
          </rect>))
        : series.map((values, s) => <g key={s} data-series={s}>
            <polyline fill="none" stroke={SERIES_COLORS[s]} strokeWidth={2} strokeLinejoin="round" points={values.map((value, i) => `${xAt(i)},${yAt(value)}`).join(" ")} />
            {values.map((value, i) => <circle key={i} cx={xAt(i)} cy={yAt(value)} r={3} fill={SERIES_COLORS[s]}><title>{`${labels[i]}: ${formatPageValue(value, format, locale)}`}</title></circle>)}
          </g>)}
    </svg>
    {keys.length > 1 ? <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {keys.map((key, s) => <li key={key} className="flex items-center gap-1.5"><span aria-hidden className="size-2.5 rounded-sm" style={{ background: SERIES_COLORS[s] }} />{key}</li>)}
    </ul> : null}
  </div>;
}

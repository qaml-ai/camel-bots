import { TriangleAlert } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { count, type FunnelStep, type HourBar, type SignupDays } from "@/lib/ops";
import { cn } from "@/lib/utils";

/**
 * The team's dashboard's charts, drawn by hand in SVG (no chart library): thin columns with a 4px rounded end on a
 * single baseline, a 2px gap between stacked parts, hairline grid, a legend for two or more series, and a tooltip on
 * every column. Each has a table view.
 */

const HEIGHT = 200;
const MARGIN = { top: 8, right: 4, bottom: 22, left: 34 };
/** Categorical slots, in order (index.css: --chart-*); "other" is always grey. */
export const seriesColor = (source: string, index: number) => (source === "other" ? "var(--chart-other)" : `var(--chart-${(index % 5) + 1})`);

/** The container's width, as it changes. */
function useWidth() {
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

/** Clean ticks from 0: steps of 1, 2 or 5 times a power of ten, about `wanted` of them. */
export function ticks(max: number, wanted = 4): number[] {
  if (max <= 0) return [0, 1];
  const rough = max / wanted;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max(1, [1, 2, 5, 10].map((factor) => factor * power).find((candidate) => candidate >= rough) ?? 10 * power);
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, index) => index * step);
}
const compact = (value: number) => (value >= 1000 ? `${+(value / 1000).toFixed(1)}K` : String(value));

/** A column's outline: its top corners rounded (r), square at the bottom. */
function column(x: number, y: number, width: number, height: number, r: number) {
  const radius = Math.min(r, width / 2, height);
  return `M${x},${y + height}V${y + radius}Q${x},${y} ${x + radius},${y}H${x + width - radius}Q${x + width},${y} ${x + width},${y + radius}V${y + height}Z`;
}

interface Tip {
  x: number;
  y: number;
  title: string;
  lines: Array<{ label: string; value: string; color?: string }>;
}

function Tooltip({ tip, width }: { tip: Tip | null; width: number }) {
  if (!tip) return null;
  return (
    <div
      role="tooltip"
      className="pointer-events-none absolute z-10 min-w-36 rounded-md border border-input bg-popover px-2.5 py-1.5 text-xs shadow-[0_8px_24px_rgb(0_0_0/0.5)]"
      style={{ left: Math.max(0, Math.min(tip.x + 12, width - 160)), top: Math.max(0, tip.y - 12) }}
    >
      <div className="mb-0.5 text-muted-foreground">{tip.title}</div>
      {tip.lines.map((line) => (
        <div key={line.label} className="flex items-center gap-1.5 text-popover-foreground">
          {line.color ? <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ background: line.color }} /> : null}
          <span className="flex-1">{line.label}</span>
          <span className="tabular-nums">{line.value}</span>
        </div>
      ))}
    </div>
  );
}

export function Legend({ items }: { items: Array<{ label: string; color: string }> }) {
  return (
    <ul aria-label="Legend" className="mb-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {items.map((item) => (
        <li key={item.label} className="flex items-center gap-1.5">
          <span aria-hidden className="size-2.5 rounded-[2px]" style={{ background: item.color }} />
          {item.label}
        </li>
      ))}
    </ul>
  );
}

/** The data behind a chart, as a table, closed until asked for. */
export function TableView({ head, rows }: { head: string[]; rows: Array<Array<string | number>> }) {
  return (
    <details className="mt-2 text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none hover:text-foreground">Table view</summary>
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
              <tr key={String(row[0])} className="border-t">
                {row.map((cell, index) => (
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
  /** Bottom to top. */
  parts: Array<{ label: string; value: number; color: string }>;
}

/** Stacked columns over a band each, with a y axis of clean ticks and a tooltip per column. */
function Columns({ columns, label, maxWidth = 24 }: { columns: Column[]; label: string; maxWidth?: number }) {
  const [ref, width] = useWidth();
  const [tip, setTip] = useState<Tip | null>(null);
  const plot = { left: MARGIN.left, right: Math.max(MARGIN.left + 1, width - MARGIN.right), top: MARGIN.top, bottom: HEIGHT - MARGIN.bottom };
  const max = Math.max(0, ...columns.map((entry) => entry.parts.reduce((sum, part) => sum + part.value, 0)));
  const yTicks = ticks(max);
  const top = yTicks.at(-1)!;
  const y = (value: number) => plot.bottom - (value / top) * (plot.bottom - plot.top);
  const band = (plot.right - plot.left) / Math.max(1, columns.length);
  // Thin: at most `maxWidth`, and 2px of the card between neighbours.
  const barWidth = Math.max(1, Math.min(maxWidth, band - 2, band * 0.7 > 3 ? band * 0.7 : band - 1));
  return (
    <div ref={ref} className="relative" onMouseLeave={() => setTip(null)}>
      {width ? (
        <svg role="img" aria-label={label} width={width} height={HEIGHT} className="block overflow-visible">
          {yTicks.map((tick) => (
            <g key={tick}>
              <line x1={plot.left} x2={plot.right} y1={y(tick)} y2={y(tick)} stroke={tick ? "var(--chart-grid)" : "var(--chart-axis)"} strokeWidth={1} shapeRendering="crispEdges" />
              <text x={plot.left - 6} y={y(tick)} dy="0.32em" textAnchor="end" className="fill-muted-foreground text-[11px] tabular-nums">{compact(tick)}</text>
            </g>
          ))}
          {columns.map((entry, index) => {
            const x = plot.left + index * band + (band - barWidth) / 2;
            const shown = entry.parts.filter((part) => part.value > 0);
            let base = 0;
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
                      lines: entry.parts.map((part) => ({ label: part.label, value: count(part.value), color: part.color })),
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

/** Sign-ups per day, stacked by source. */
export function SignupsChart({ data }: { data: SignupDays }) {
  const every = Math.max(1, Math.ceil(data.days.length / 5));
  const columns: Column[] = data.days.map((day, index) => ({
    key: day, title: dayLabel(day),
    // Ticks from the right (today), so the last day is always labelled.
    tick: (data.days.length - 1 - index) % every === 0 ? dayLabel(day) : undefined,
    parts: data.sources.map((source, slot) => ({ label: source, value: data.counts[index][source], color: seriesColor(source, slot) })),
  }));
  return (
    <>
      {data.sources.length > 1 ? <Legend items={data.sources.map((source, slot) => ({ label: source, color: seriesColor(source, slot) }))} /> : null}
      <Columns columns={columns} label={`Outside sign-ups per day: ${count(data.total)} in ${data.days.length} days`} />
      <TableView
        head={["Day", ...data.sources, "Total"]}
        rows={data.days
          .map((day, index) => [dayLabel(day), ...data.sources.map((source) => data.counts[index][source]), data.sources.reduce((sum, source) => sum + data.counts[index][source], 0)])
          .filter((row) => row.at(-1) !== 0)
          .reverse()}
      />
    </>
  );
}

const hourLabel = (at: number) => new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", timeZone: "UTC" }) + " UTC";

/** Outside bots' events per hour: handled, and failed on top in the status red. */
export function ActivityChart({ bars }: { bars: HourBar[] }) {
  const columns: Column[] = bars.map((bar) => {
    const date = new Date(bar.at);
    return {
      key: String(bar.at), title: hourLabel(bar.at),
      // A tick at each UTC midnight.
      tick: date.getUTCHours() === 0 ? date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : undefined,
      parts: [
        { label: "Handled", value: bar.ok, color: "var(--chart-1)" },
        { label: "Failed", value: bar.failed, color: "var(--chart-critical)" },
      ],
    };
  });
  const handled = bars.reduce((sum, bar) => sum + bar.ok, 0), failed = bars.reduce((sum, bar) => sum + bar.failed, 0);
  return (
    <>
      <Legend items={[{ label: "Handled", color: "var(--chart-1)" }, { label: "Failed", color: "var(--chart-critical)" }]} />
      <Columns columns={columns} label={`Outside bots' events per hour: ${count(handled)} handled, ${count(failed)} failed`} maxWidth={12} />
      <TableView head={["Hour", "Handled", "Failed"]} rows={bars.filter((bar) => bar.ok || bar.failed).map((bar) => [hourLabel(bar.at), bar.ok, bar.failed]).reverse()} />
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

/** A small card's frame for one figure. */
export function Stat({ label, children, tone, sub }: { label: string; children: ReactNode; tone?: "warn" | "bad"; sub?: ReactNode }) {
  return (
    <div className="min-w-0 rounded-xl border bg-card px-4 py-3">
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

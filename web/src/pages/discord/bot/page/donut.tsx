import { useState } from "react";
import { resolvePath, type PageFormat } from "@shared/pages";
import { cn } from "@/lib/utils";
import { chartNumber, useWidth } from "./chart";
import { keyPath, numberFormat, plain } from "./format";

/**
 * `<Chart kind="donut">` (docs/design/pages.md, Kit 3; spec 3): a ring of slices drawn here as SVG, the total in its
 * middle, and a legend beside it (under it where the card is narrow) with each slice's value and its share. The
 * largest slice starts at the top and the rest follow clockwise from large to small. Past seven slices, the six
 * largest keep their own colour and the rest are one grey "Other". Pointing at a slice or its legend line lights it
 * and puts its number and share in the middle; the legend is a list a screen reader reads, so nothing is only drawn.
 */

/** The slices' colours, in order: the page's own chart colours, then the grey of "Other". */
export const DONUT_COLORS = ["var(--brand)", "var(--chart-2)", "var(--chart-3)", "var(--chart-5)", "var(--chart-4)", "var(--chart-1)", "var(--chart-6)"] as const;
/** At most this many slices; with more, the last is "Other". */
export const DONUT_SLICES = 7;
const SIZE = 168, RING = 22, GAP = 2;

export interface Slice { name: string; value: number; other?: boolean }

/** The rows as slices: largest first, nothing below 0, and the small ones as one "Other" past seven. */
export function slicesOf(rows: readonly unknown[], x: string, y: string, other: string): Slice[] {
  const slices = rows.map((row, index) => {
    const raw = resolvePath(row, keyPath(y));
    const number = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
    const name = resolvePath(row, keyPath(x));
    return { name: name === undefined || name === null || name === "" ? `${index + 1}` : plain(name), value: Number.isFinite(number) && number > 0 ? number : 0, at: index };
  }).sort((a, b) => b.value - a.value || a.at - b.at).map(({ name, value }) => ({ name, value }));
  if (slices.length <= DONUT_SLICES) return slices;
  const kept = slices.slice(0, DONUT_SLICES - 1);
  return [...kept, { name: other, value: slices.slice(DONUT_SLICES - 1).reduce((sum, slice) => sum + slice.value, 0), other: true }];
}

/** One slice's ring path: from `start` to `end` (fractions of the turn, 0 at the top), the gap taken from each side. */
function arc(start: number, end: number): string {
  const r = SIZE / 2, inner = r - RING, c = SIZE / 2;
  // The gap is the same width at the outer and the inner edge, so it reads as a straight cut.
  const outerGap = GAP / 2 / r, innerGap = GAP / 2 / inner;
  const point = (turn: number, radius: number) => {
    const angle = turn * 2 * Math.PI - Math.PI / 2;
    return `${(c + radius * Math.cos(angle)).toFixed(3)},${(c + radius * Math.sin(angle)).toFixed(3)}`;
  };
  const whole = end - start >= 0.9999;
  if (whole) {
    // A full ring: two halves, so the path closes.
    return `M${point(0, r)}A${r},${r} 0 1 1 ${point(0.5, r)}A${r},${r} 0 1 1 ${point(0, r)}ZM${point(0, inner)}A${inner},${inner} 0 1 0 ${point(0.5, inner)}A${inner},${inner} 0 1 0 ${point(0, inner)}Z`;
  }
  const a0 = start + outerGap / (2 * Math.PI), a1 = end - outerGap / (2 * Math.PI);
  const b0 = start + innerGap / (2 * Math.PI), b1 = end - innerGap / (2 * Math.PI);
  if (a1 <= a0 || b1 <= b0) return "";
  const large = end - start > 0.5 ? 1 : 0;
  return `M${point(a0, r)}A${r},${r} 0 ${large} 1 ${point(a1, r)}L${point(b1, inner)}A${inner},${inner} 0 ${large} 0 ${point(b0, inner)}Z`;
}

export function DonutView({ rows, x, y, label, format, locale, fallbackLabel, t }: {
  rows: readonly unknown[]; x: string; y: string; label?: string; format?: PageFormat; locale: string; fallbackLabel: string;
  t: (source: string, values?: Record<string, string | number>) => string;
}) {
  const [lit, setLit] = useState<number | null>(null);
  // The legend goes beside the ring where the card has the room for both, under it where it doesn't.
  const [ref, width] = useWidth();
  const slices = slicesOf(rows, x, y, t("Other"));
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  const show = (value: number) => chartNumber(value, format, locale);
  const share = (value: number) => numberFormat(locale, { style: "percent", maximumFractionDigits: value > 0 && value / total < 0.01 ? 1 : 0 }).format(total > 0 ? value / total : 0);
  let turn = 0;
  const arcs = slices.map((slice, index) => {
    const start = turn, end = total > 0 ? turn + slice.value / total : turn;
    turn = end;
    return { slice, index, d: slice.value > 0 ? arc(start, end) : "" };
  });
  const color = (index: number) => (slices[index]?.other ? "var(--chart-other)" : DONUT_COLORS[index % DONUT_COLORS.length]!);
  const on = lit !== null ? slices[lit] : undefined;
  const name = label || fallbackLabel;
  return <div ref={ref} className={cn("dash-donut", width >= 400 && "is-wide", lit !== null && "is-lit")} onPointerLeave={() => setLit(null)}>
    <div className="dash-donut-ring">
      <svg role="img" aria-label={name} width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`}>
        {/* The empty ring, under the slices: what shows where a total is 0. */}
        <circle cx={SIZE / 2} cy={SIZE / 2} r={SIZE / 2 - RING / 2} fill="none" stroke="var(--chart-grid)" strokeWidth={RING} />
        {arcs.map(({ slice, index, d }) => (d ? <path key={index} d={d} fill={color(index)} fillRule="evenodd" className={cn("dash-donut-slice", lit === index && "is-on")}
          onPointerEnter={() => setLit(index)}><title>{`${slice.name}: ${show(slice.value)} (${share(slice.value)})`}</title></path> : null))}
      </svg>
      {/* The middle: the total, or the slice pointed at with its name (its share is in the legend's row beside it).
          Read out by the legend, so hidden from a screen reader. */}
      <div className="dash-donut-mid" aria-hidden="true">
        <span className="dash-donut-total">{on ? show(on.value) : show(total)}</span>
        <span className="dash-donut-what">{on ? <bdi>{on.name}</bdi> : t("Total")}</span>
      </div>
    </div>
    <ul className="dash-donut-legend">
      {slices.map((slice, index) => <li key={index} className={cn("dash-donut-key", lit === index && "is-on")} onPointerEnter={() => setLit(index)}>
        <span aria-hidden="true" className="dash-donut-dot" style={{ background: color(index) }} />
        <span className="dash-donut-name"><bdi>{slice.name}</bdi></span>
        <span className="dash-donut-value">{show(slice.value)}</span>
        <span className="dash-donut-share">{share(slice.value)}</span>
      </li>)}
    </ul>
  </div>;
}

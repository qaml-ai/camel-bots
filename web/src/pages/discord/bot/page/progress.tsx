import { useId, type ReactNode } from "react";
import type { PageFormat } from "@shared/pages";
import { cn } from "@/lib/utils";
import { toneOf, type TagTone } from "./cells";
import { durationText, numberFormat, plain } from "./format";
import { PageIcon } from "./icons";

/**
 * `<Progress>` and a Table's `progress` column (kit 3, docs/design/pages.md): Discord's own progress bar, as Server
 * Boost and Quests draw it. A round 8px track in Discord's grey, the part done in blurple (or the Tag's tones), the
 * label at the left over it and "1,240 / 2,000" at the right in numbers of one width, a small grey line under it. For a
 * screen reader it is a progressbar with its numbers and the same words. In a table cell it is a small bar with the
 * count beside it.
 */

/** How far along: the value, the most, and the share done (0 to 1). `value` null: not a number, so nothing is drawn. */
export interface ProgressMath { value: number | null; max: number; share: number }

const numberOf = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};

/**
 * The bar's numbers. `max` is 100 when none is given; a most that isn't a number above 0 draws an empty bar. The share
 * is cut to 0 and 1: more than the most is a full bar (the words still say how much), less than 0 an empty one.
 */
export function progressOf(value: unknown, max: unknown): ProgressMath {
  const n = numberOf(value);
  const top = max === undefined || max === null ? 100 : numberOf(max) ?? 0;
  if (n === null) return { value: null, max: top, share: 0 };
  return { value: n, max: top, share: top > 0 ? Math.min(1, Math.max(0, n / top)) : 0 };
}

/**
 * The bar's two number formats, the cached ones (format.ts): a Table of progress columns draws thousands of cells, and
 * building a format for each held a viewer's tab (security review b3, finding 1).
 */
const COUNT: Intl.NumberFormatOptions = { maximumFractionDigits: 2 }, PERCENT: Intl.NumberFormatOptions = { style: "percent", maximumFractionDigits: 0 };

/**
 * The numbers as the bar writes them: "1,240 / 2,000" (a percent format writes the share alone, "62%"; a duration
 * format both as lengths of time, "2h 5m / 4h"). "—" for a value that isn't a number.
 */
export function progressCount(math: ProgressMath, format: PageFormat | undefined, locale: string): string {
  if (math.value === null) return "—";
  if (format === "percent") return numberFormat(locale, PERCENT).format(math.share);
  if (format === "duration") return `${durationText(math.value)} / ${durationText(math.max)}`;
  const number = numberFormat(locale, COUNT);
  return `${number.format(math.value)} / ${number.format(math.max)}`;
}

/** What a screen reader hears for the bar: "1,240 of 2,000 XP", "62%". */
function spoken(math: ProgressMath, format: PageFormat | undefined, locale: string, unit: string | undefined, t: Translate): string {
  if (math.value === null) return "—";
  if (format === "percent") return progressCount(math, format, locale);
  const each = (n: number) => (format === "duration" ? durationText(n) : numberFormat(locale, COUNT).format(n));
  const words = t("{value} of {max}", { value: each(math.value), max: each(math.max) });
  return unit ? `${words} ${unit}` : words;
}

type Translate = (source: string, values?: Record<string, string | number>) => string;

/** A unit after the numbers ("XP", "coins"), as the bot wrote it: 1 to 16 characters, muted. */
export const unitOf = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? [...value.trim()].slice(0, 16).join("") : undefined);

/** The bar itself: its track, and the part done as wide as the share. The ARIA numbers stay inside 0 and the most. */
function Track({ math, label, labelId, text, tone, small }: { math: ProgressMath; label?: string; labelId?: string; text: string; tone: TagTone; small?: boolean }) {
  const top = Math.max(0, math.max);
  return <div role="progressbar" className={cn("dash-progress-track", small && "is-small", `is-${tone}`)} aria-valuemin={0} aria-valuemax={top}
    aria-valuenow={math.value === null ? undefined : Math.min(top, Math.max(0, math.value))} aria-valuetext={text}
    aria-labelledby={labelId} aria-label={labelId ? undefined : label}>
    {/* A little done is never too thin to see: at least a round end's width. */}
    <span className="dash-progress-fill" style={{ width: math.share > 0 ? `max(${small ? 6 : 8}px, ${(math.share * 100).toFixed(2)}%)` : "0%" }} />
  </div>;
}

/**
 * A `<Progress>`. On the page by itself it is a card (`card`), anywhere else it lies in what holds it. Its parts:
 * the label and the count over the bar, the hint under it; with neither label nor count only the bar shows.
 */
export function ProgressView({ value, max, label, hint, tone, format, unit, icon, locale, t, card, row }: {
  value: unknown; max: unknown; label?: string; hint?: string; tone: unknown; format?: PageFormat; unit?: string; icon?: unknown; locale: string; t: Translate; card?: boolean; row?: boolean;
}) {
  const labelId = useId();
  const math = progressOf(value, max);
  const count = progressCount(math, format, locale);
  const kind = toneOf(tone);
  const bar = <div className={cn("dash-progress", row && "is-row")}>
    <div className="dash-progress-head">
      {label ? <span className="dash-progress-name"><PageIcon name={icon} /><span id={labelId} className="dash-progress-label">{label}</span></span> : <span />}
      <span className="dash-progress-count" aria-hidden="true">{count}{unit && format !== "percent" ? <span className="dash-progress-unit"> {unit}</span> : null}</span>
    </div>
    <Track math={math} label={label} labelId={label ? labelId : undefined} text={spoken(math, format, locale, unit, t)} tone={kind} />
    {hint ? <p className="dash-progress-hint">{hint}</p> : null}
  </div>;
  return card ? <div className="dash-card dash-progress-card">{bar}</div> : bar;
}

/** A Table's `progress` column: a small bar of the row's `key` over its `progress` field, the count beside it. */
export function ProgressCell({ value, max, unit, label, locale, t }: { value: unknown; max: unknown; unit?: string; label: string; locale: string; t: Translate }) {
  const math = progressOf(value, max);
  const count = progressCount(math, undefined, locale);
  return <span className="dash-progress-cell">
    <Track math={math} label={label} text={spoken(math, undefined, locale, unit, t)} tone="default" small />
    <span className="dash-progress-count" aria-hidden="true">{count}{unit ? <span className="dash-progress-unit"> {unit}</span> : null}</span>
  </span>;
}

/** A Progress while its data loads: the label's and the count's lines, and the bar's own shape. */
export function ProgressLoading({ card, words }: { card: boolean; words: ReactNode }) {
  const shape = <div className="dash-progress is-loading" aria-busy="true">
    {words}
    <div className="dash-progress-head"><span className="dash-skel" style={{ width: 96, height: 14 }} /><span className="dash-skel" style={{ width: 72, height: 14 }} /></div>
    <span className="dash-skel dash-progress-skel" />
  </div>;
  return card ? <div className="dash-card dash-progress-card">{shape}</div> : shape;
}

/** A value as text, with a Table column's unit after it ("2,500 coins"). */
export const withUnit = (text: string, unit: string | undefined): ReactNode => (unit && text && text !== "—" ? <>{text}<span className="dash-progress-unit"> {unit}</span></> : text);
/** A prop as words, or nothing. */
export const textOf = (value: unknown) => (value === undefined || value === null || value === "" ? undefined : plain(value));

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { FieldSpec, ListRow, ListSpec } from "./actions";
import { emojiWords, loadUnicode } from "./field-emoji";
import { usePageHost } from "./host";
import { useOwnWidth } from "./own-width";
import { GripDots } from "./reorder";
import { landing as dragLanding, moved, useRowDrag } from "./row-drag";

/**
 * A FieldList (kit 4, spec 1): rows of a few fields inside a Form, each row a box with a grip at its start and a bin
 * at its end, "Add …" under them. After Discord's Onboarding questions and AutoMod lists.
 *
 * - The fields sit side by side when they fit the list's own width (measured, never the screen's): each its own
 *   column, their labels on a line of their own over the rows, a hidden field keeping its column empty. Words grow;
 *   a choice, a number, a time or an emoji keeps its width (kit 5, round 3: `cellSize`, by what the rows hold).
 * - Else they stack: each with its label, wrapping to the next line when one has no room left for it, so none cuts
 *   its own words (long words, chips, a colour take a line of their own), a switch on a line of its own with its
 *   label, the switch at the row's end (round 5: as kit 4 drew it, so one list keeps one row layout), and a hidden
 *   field takes no room. The grip and the bin stay at the ends of the first line, beside the fields; only when a
 *   field can't have its width beside them do they go on a line of their own at the row's top (`compact`).
 * - Add puts a row at the end and the focus in its first field. At `max` it stays, faded, with "Up to 10." beside it.
 * - The bin takes a row out at once (Undo is the Form's own reset): the focus goes to the next row's bin, else the
 *   one before, else Add.
 * - The grip moves a row with the drag a List or Table put in order by hand has (row-drag.ts, so the two look and
 *   behave the same): a mouse once it moves, a finger once held still, the page not scrolling under it; a see-through
 *   copy follows the pointer while the row stays faded in its place, and a 2px blurple line under the copy shows where
 *   it lands; Escape puts it back and never closes a window the form is in. With the keyboard, Alt and the up or down
 *   arrow on the grip, and a line only a screen reader hears says "Moved to 2 of 5."
 */

/** A row moved from one place to another, the others keeping their order. */
export function moveRow<T>(rows: readonly T[], from: number, to: number): T[] {
  return from === to || from < 0 || from >= rows.length ? [...rows] : moved(rows, from, to);
}

/** Where a dragged row lands: past every other row whose middle its own middle has passed (row-drag.ts's rule). */
export const landing = dragLanding;

/**
 * How much room a field needs beside the others, in px, from what it is (its words' `max`, its kind), before what it
 * holds is measured (`cellSize`); Infinity for one that never sits in a line (it needs a row of its own). Kit 5 (§5):
 * words by their most characters: a 24-character name 120px, a 40-character roll 144px, up to 100 characters 160px,
 * more (a note) a line of its own; words with no `max` 176px.
 */
export function fieldRoom(field: FieldSpec): number {
  if (field.type === "boolean") return 72;
  if (field.type === "color" || field.type === "picture" || (field.type === "text" && (field.multiline || field.multiple))) return Infinity;
  if (field.type === "text" && field.max !== undefined) return field.max <= 24 ? 120 : field.max <= 40 ? 144 : field.max <= 100 ? 160 : Infinity;
  if (field.type === "datetime") return 320;
  if (field.type === "duration") return 220;
  if (field.type === "number" || field.type === "time" || field.type === "emoji") return 136;
  if (field.type === "select" && !field.multiple) return SELECT_LEAST;
  if (field.multiple) return 240;
  return 176;
}
/** A field that takes a line of its own in a stacked row: long words, chips, a colour, a picture, a date with its time. */
export const fullLine = (field: FieldSpec) => fieldRoom(field) === Infinity || field.type === "datetime";
/** The least a line-of-its-own field needs before it is squeezed (a colour's two swatches and presets, a picture's drop area). */
function lineLeast(field: FieldSpec): number {
  if (field.type === "color") return 312;
  if (field.type === "datetime") return 320;
  if (field.type === "picture") return 240;
  return 160;
}

/**
 * Kit 5, round 3 (critic 1, item 2): a cell's place in a row of fields. `basis`: the width it needs, its words whole
 * (what it holds measured, `contentWidth`, or its room by its kind, whichever is more). Words grow past it (`grows`);
 * a choice, a number, a time, an emoji keep it (a select as wide as its longest choice); `line`, it takes a line of
 * its own. A cell with no room for its basis on a line goes to the next one, so no cell cuts its own words.
 */
export interface CellSize { basis: number; grows: boolean; line: boolean }
const SELECT_LEAST = 120, SELECT_MOST = 240;
export function cellSize(field: FieldSpec, content = 0): CellSize {
  if (field.type === "boolean") return { basis: 72, grows: false, line: false };
  if (fullLine(field)) return { basis: lineLeast(field), grows: true, line: true };
  const room = fieldRoom(field);
  if (field.type === "text") return { basis: Math.max(room, Math.ceil(content)), grows: true, line: false };
  if (field.type === "emoji") return { basis: Math.max(room, Math.ceil(content)), grows: false, line: false };
  if (field.type === "select" && !field.multiple) return { basis: Math.min(SELECT_MOST, Math.max(SELECT_LEAST, Math.ceil(content))), grows: false, line: false };
  return { basis: room, grows: field.multiple, line: false };
}
/** A cell's flex: a line of its own, words growing from their basis, anything else held at it (it shrinks only with no room at all). */
export function cellFlex(size: CellSize): CSSProperties {
  if (size.line) return { flex: "1 1 100%" };
  return { flex: `${size.grows ? 1 : 0} 1 ${size.basis}px` };
}

/** What a cell's box adds to its words: a text box's sides and edge, a select's and its chevron, an emoji's picture and chevron. */
const TEXT_FRAME = 28, SELECT_FRAME = 56, EMOJI_FRAME = 84;
let canvas: CanvasRenderingContext2D | null | undefined;
/**
 * How wide words are at 16px in the page's own font (a field's typed words, a choice, an emoji's `:name:`): measured on
 * a canvas in a browser, estimated where there is none (8.6px a letter, 16px a CJK one).
 */
export function textWidth(words: string, family?: string): number {
  if (!words) return 0;
  if (canvas === undefined) canvas = typeof document === "undefined" || typeof navigator === "undefined" || /jsdom/i.test(navigator.userAgent) ? null : document.createElement("canvas").getContext("2d");
  if (canvas) {
    canvas.font = `16px ${family ?? (getComputedStyle(document.documentElement).fontFamily || "sans-serif")}`;
    return canvas.measureText(words).width;
  }
  return [...words].reduce((sum, char) => sum + (/[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/.test(char) ? 16 : 8.6), 0);
}
/**
 * How wide a field's cell needs to be for what its rows hold to show whole (0 when that says nothing more than its
 * kind): the longest typed words, the longest choice of a select, the longest emoji `:name:`.
 */
export function contentWidth(field: FieldSpec, values: readonly unknown[], words: (value: unknown) => string = value => (typeof value === "string" ? value : ""), family?: string): number {
  if (field.type === "text" && !field.multiple && !field.multiline) return Math.max(0, ...values.map(value => { const text = words(value); return text ? textWidth(text, family) + TEXT_FRAME : 0; }));
  if (field.type === "select" && !field.multiple) return Math.max(0, ...field.choices.map(choice => textWidth(choice.label, family) + SELECT_FRAME));
  if (field.type === "emoji") return Math.max(0, ...values.map(value => { const text = words(value); return text ? textWidth(text, family) + EMOJI_FRAME : 0; }));
  return 0;
}

/**
 * Kit 5: a list sized by its fields' `max`: one with words whose `max` gives them a room of their own. A multi-line
 * field in it starts one line tall and grows with its words.
 */
export const isSized = (fields: readonly FieldSpec[]) => fields.some(field => field.type === "text" && !field.multiple && !field.multiline && field.max !== undefined);

/**
 * The grip, the bin, the gaps between them and the fields, and the row's padding. Round 5 (critic 2, the kit 4
 * regressions): compact icon buttons, 24px wide as Discord's own, 8px from the fields, so the fields get back the
 * width the two took.
 */
export const ROW_FRAME = 24 + 24 + 8 + 8 + 2 * 12 + 2;

/** The fields' gap in a row. */
const CELL_GAP = 12;
/** Whether cells of these sizes fit side by side in a list `width` wide, the grip and the bin beside them. */
export const fitsAcross = (sizes: readonly CellSize[], width: number) => sizes.length > 0 && width > 0 && !sizes.some(size => size.line)
  && sizes.reduce((sum, size) => sum + size.basis, 0) + (sizes.length - 1) * CELL_GAP + ROW_FRAME <= width;
/**
 * How a row's cells are laid out (kit 5, round 3: critic 1, items 2 and 6):
 * - `across`: side by side, each in its own column under the labels' line over the rows;
 * - else stacked: the cells wrap, each with its label, the grip and the bin on the first line's ends, beside its fields
 *   (no line of their own, so no row has a dead band);
 * - `compact`: when a cell can't have its width beside the grip and the bin (a long question on a phone), or the list
 *   is narrower than 480px and holds a box of words (a reply or a question on a phone or in a half-width card, round
 *   5): they go on a line of their own at the row's top, and the fields get the row's width, as kit 4 drew them.
 * `sizes`, each field's (`cellSize`), once the list is measured.
 */
export interface RowLayout { across: boolean; compact: boolean; sizes?: Readonly<Record<string, CellSize>> }
export function rowLayout(sizes: readonly CellSize[], width: number): Pick<RowLayout, "across" | "compact"> {
  if (width <= 0) return { across: false, compact: false };
  if (fitsAcross(sizes, width)) return { across: true, compact: false };
  const room = width - ROW_FRAME;
  // Round 5 (critic 2, the kit 4 regressions): in a narrow list (a phone's, a half-width card's) a box of words takes
  // the row's width, the grip and the bin on a line over it, as kit 4 drew it; choices and switches stay beside them.
  return { across: false, compact: sizes.some(size => size.basis > room || ((size.line || size.grows) && width < COMPACT_UNDER)) };
}
/**
 * Round 5: whether a press (a pointer down) is going on. A press on a button outside the list takes the focus from it
 * at once; measured then, the rows could be drawn anew between the press and its release and move the button from
 * under it, so its click would be lost (Save pressed right after typing). The measure waits for the release.
 */
let pressing = false;
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", () => { pressing = true; }, true);
  for (const end of ["pointerup", "pointercancel"]) document.addEventListener(end, () => { pressing = false; }, true);
}
/** Runs `then` now, or, during a press, once it has ended and its click has landed. */
export function afterPress(then: () => void) {
  if (!pressing || typeof document === "undefined") { then(); return; }
  const ended = () => { document.removeEventListener("pointerup", ended, true); document.removeEventListener("pointercancel", ended, true); setTimeout(then, 0); };
  document.addEventListener("pointerup", ended, true);
  document.addEventListener("pointercancel", ended, true);
}

/** Under this much list, a row's boxes of words take its whole width, the grip and the bin on a line over them (kit 4's). */
export const COMPACT_UNDER = 480;

export function FieldListBlock({ list, rows, base, busy, problem, problemId, labelId, describedBy, onRows, newRow, cells }: {
  list: ListSpec; rows: readonly ListRow[]; base: string; busy: boolean;
  /** What is wrong with the list as a whole ("Add at least 1."). */
  problem?: string; problemId: string; labelId: string; describedBy?: string;
  onRows: (next: ListRow[]) => void;
  newRow: () => ListRow;
  /**
   * A row's fields as the form draws them. `across`: each field in its own column (its label only for a screen
   * reader: the line over the rows shows it), a hidden one an empty column; else stacked, each with its label.
   */
  cells: (row: ListRow, index: number, layout: RowLayout) => ReactNode;
}) {
  const { t } = usePageHost();
  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLOListElement>(null);
  const width = useOwnWidth(root);
  const [said, setSaid] = useState("");
  // The rows as they are now, for a drop to read (a drag outlives the render it started in).
  const latest = useRef(rows);
  latest.current = rows;
  // Where the focus goes once the rows are drawn again: a new row's first field, a moved row's grip, a bin, or Add.
  const focusNext = useRef<string | null>(null);
  const full = rows.length >= list.max;

  /** Moves the focus where it was asked to go, once that is drawn (`focusNext`). */
  const focusWanted = () => {
    const want = focusNext.current;
    if (!want) return;
    const target = document.getElementById(want);
    // A row's first field: its control, whatever kind it is (a box, a picker's button, a radio group's checked one).
    const field = target?.matches("input, textarea, button, [tabindex]") ? target : target?.querySelector<HTMLElement>("input, textarea, button, [tabindex='0']");
    if (!field) return;
    focusNext.current = null;
    field.focus();
  };
  useLayoutEffect(focusWanted);
  // Kit 5, round 3: each field's cell, by what the rows hold (`cellSize`). Measured as the list is drawn, as rows come
  // and go, and as the focus leaves the list; never while the focus is in it, so a cell that grows under the typing
  // never moves the field being typed in to another line. An emoji's `:name:` is known once the emoji list is in.
  const typing = useRef(false);
  const [settled, setSettled] = useState(0);
  const hasEmoji = list.fields.some(field => field.type === "emoji");
  useEffect(() => { if (hasEmoji) void loadUnicode().then(() => setSettled(old => old + 1), () => {}); }, [hasEmoji]);
  const valuesKey = JSON.stringify(rows.map(row => list.fields.map(field => row.values[field.name] ?? null)));
  const measuredKey = useRef(valuesKey);
  if (!typing.current) measuredKey.current = valuesKey;
  const measured = width > 0;
  // The fields are read again on every draw (new objects each time): what sizes them is what is kept.
  const fieldsKey = JSON.stringify(list.fields.map(field => [field.name, field.type, field.max, field.multiline, field.multiple, field.choices.map(choice => choice.label)]));
  const sizes = useMemo(() => Object.fromEntries(list.fields.map(field => [field.name,
    cellSize(field, measured ? contentWidth(field, rows.map(row => row.values[field.name]), field.type === "emoji" ? emojiWords : undefined) : 0)])),
  // The rows are read as they are when the key says to measure again, not on every keystroke.
  [fieldsKey, measuredKey.current, rows.length, measured, settled]); // eslint-disable-line react-hooks/exhaustive-deps
  const { across, compact } = rowLayout(list.fields.map(field => sizes[field.name]!), width);
  const sized = isSized(list.fields);
  const layout: RowLayout = { across, compact, ...(measured ? { sizes } : {}) };
  const gripId = (row: ListRow) => `${base}-${list.name}-${row.key}-grip`;
  const binId = (row: ListRow) => `${base}-${list.name}-${row.key}-bin`;
  const addId = `${base}-${list.name}`;
  const fullId = `${addId}-full`;

  const move = (from: number, to: number) => {
    const now = latest.current;
    if (busy || to < 0 || to >= now.length || from === to) return;
    focusNext.current = gripId(now[from]!);
    onRows(moveRow(now, from, to));
    setSaid(t("Moved to {at} of {count}.", { at: to + 1, count: now.length }));
  };
  const add = () => {
    if (busy || full) return;
    const row = newRow();
    const first = list.fields[0];
    focusNext.current = first ? `${base}-${list.name}-${row.key}-${first.name}` : null;
    // The new row is drawn and takes the focus inside this press (kit 4 quirk): a key typed right after it (a space)
    // goes to the new row's field, never to Add a second time.
    flushSync(() => onRows([...rows, row]));
    focusWanted();
  };
  const remove = (at: number) => {
    if (busy) return;
    const next = rows.filter((_, index) => index !== at);
    const stay = next[at] ?? next[at - 1];
    focusNext.current = stay ? binId(stay) : addId;
    onRows(next);
  };
  const gripKeys = (event: KeyboardEvent<HTMLButtonElement>, at: number) => {
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    move(at, at + (event.key === "ArrowUp" ? -1 : 1));
  };

  // A drag by the grip: row-drag.ts's, a drop moving the row as Alt and an arrow do.
  const drag = useRowDrag({ body: box, frame: box, enabled: !busy && rows.length >= 2, onDrop: (_key, from, to) => move(from, to) });

  return <div ref={root} className="dash-flist" onFocus={() => { typing.current = true; }}
    onBlur={event => { if (root.current?.contains(event.relatedTarget as Node | null)) return; afterPress(() => { typing.current = false; setSettled(old => old + 1); }); }}>
    {/* Side by side, the fields' labels on a line of their own, over the rows' columns (a screen reader hears each
        field's own label). */}
    {across && rows.length ? <div className="dash-flist-head" aria-hidden="true">
      <span className="dash-flist-head-end" />
      <span className="dash-flist-head-cells">{list.fields.map(field => <span key={field.name} className={cn("dash-flist-head-cell", field.required && "is-required", field.type === "boolean" && "is-switch")} style={cellFlex(sizes[field.name]!)}>{field.label}</span>)}</span>
      <span className="dash-flist-head-end" />
    </div> : null}
    {rows.length ? <ol ref={box} className={cn("dash-flist-rows", across ? "is-across" : "is-stacked", compact && "is-compact", sized && "is-sized")} aria-labelledby={labelId}>
      {rows.map((row, index) => <li key={row.key} data-drag-key={row.key} className="dash-flist-row">
        <button id={gripId(row)} type="button" className="dash-flist-grip dash-focus" aria-label={t("Move row {number}", { number: index + 1 })}
          aria-describedby={`${addId}-grip-help`} aria-disabled={busy || rows.length < 2 || undefined}
          onPointerDown={event => drag.onPointerDown(event, row.key)} onKeyDown={event => gripKeys(event, index)} onClick={event => event.preventDefault()} onContextMenu={event => event.preventDefault()}>
          <GripDots />
        </button>
        <div className="dash-flist-cells">{cells(row, index, layout)}</div>
        <button id={binId(row)} type="button" className="dash-flist-bin dash-focus" aria-label={t("Remove row {number}", { number: index + 1 })} aria-disabled={busy || undefined} onClick={() => remove(index)}>
          <Trash2 aria-hidden="true" />
        </button>
      </li>)}
    </ol> : <p className="dash-flist-empty">{t("None yet.")}</p>}
    {/* What the grip does, for a screen reader; what moved where, said once. */}
    <span id={`${addId}-grip-help`} className="sr-only">{t("Alt and the up or down arrow move it.")}</span>
    <span className="sr-only" role="status" aria-live="polite">{said}</span>
    <div className="dash-flist-foot">
      <Button id={addId} type="button" size="default" variant="grey" className="dash-btn dash-flist-add border border-secondary bg-dc-tile text-dc-strong hover:bg-secondary" aria-disabled={full || busy || undefined}
        aria-describedby={[full ? fullId : "", describedBy ?? "", problem ? problemId : ""].filter(Boolean).join(" ") || undefined} onClick={add}>
        <Plus aria-hidden="true" />{list.add ?? t("Add")}
      </Button>
      {full ? <span id={fullId} className="dash-flist-full">{t("Up to {count}.", { count: list.max })}</span> : null}
    </div>
    {problem ? <p id={problemId} className="dash-error">{problem}</p> : null}
  </div>;
}

import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { FieldSpec, ListRow, ListSpec } from "./actions";
import { usePageHost } from "./host";
import { useOwnWidth } from "./own-width";
import { GripDots } from "./reorder";
import { landing as dragLanding, moved, useRowDrag } from "./row-drag";

/**
 * A FieldList (kit 4, spec 1): rows of a few fields inside a Form, each row a box with a grip at its start and a bin
 * at its end, "Add …" under them. After Discord's Onboarding questions and AutoMod lists.
 *
 * - The fields sit side by side when they fit the list's own width (measured, never the screen's): each its own
 *   column, their labels on a line of their own over the rows, a hidden field keeping its column empty. Words grow
 *   twice as fast as the rest; a choice, a number, a time or an emoji stops at its room and 60px more.
 * - Else they stack in a grid of columns at least 176px wide (long words, chips and a colour take a line of their own),
 *   each with its label, a switch on its label's line, and a hidden field takes no room. Under 480px of list the grip
 *   and the bin go on a line of their own at the row's top, so the fields get the row's width.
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
 * How much room a field needs beside the others, in px; Infinity for one that never sits in a line (it needs a row of
 * its own). Kit 5 (§5): words by their most characters (`max`): a 24-character name 120px, a 40-character roll 144px,
 * up to 100 characters 200px, more (a note) a line of its own; words with no `max` 176px, as before.
 */
export function fieldRoom(field: FieldSpec): number {
  if (field.type === "boolean") return 72;
  if (field.type === "color" || field.type === "picture" || (field.type === "text" && (field.multiline || field.multiple))) return Infinity;
  if (field.type === "text" && field.max !== undefined) return field.max <= 24 ? 120 : field.max <= 40 ? 144 : field.max <= 100 ? 200 : Infinity;
  if (field.type === "datetime") return 320;
  if (field.type === "duration") return 220;
  if (field.type === "number" || field.type === "time" || field.type === "emoji") return 136;
  if (field.multiple) return 240;
  return 176;
}
/** The kinds that hold a short choice or value: they stop growing at their room and 60px more. */
const SHORT: ReadonlySet<string> = new Set(["select", "number", "time", "emoji", "channel", "role", "member", "date", "duration"]);
/**
 * A field's share of a row, side by side (and its label's on the line over the rows, so the two line up): words grow
 * twice as fast as the rest, a short value stops at its room and 60px more, a switch is as wide as it is.
 */
export function cellFlex(field: FieldSpec): CSSProperties {
  if (field.type === "boolean") return { flex: "0 0 72px" };
  const room = fieldRoom(field);
  // Kit 5: words with a `max` grow as the rest do, to twice their room at most: a name never takes the whole line.
  if (field.type === "text" && !field.multiple && field.max !== undefined && room !== Infinity) return { flex: `1 1 ${room}px`, maxWidth: room * 2 };
  if (field.type === "text" && !field.multiple) return { flex: `2 1 ${room}px` };
  if (SHORT.has(field.type) && !field.multiple) return { flex: `1 1 ${room}px`, maxWidth: room + 60 };
  return { flex: `1 1 ${room}px` };
}
/** A field that takes a line of its own in a stacked row's grid: long words, chips, a colour, a date and a time. */
export const fullLine = (field: FieldSpec) => fieldRoom(field) === Infinity || field.type === "datetime";
/**
 * Kit 5 (§5): a list sized by its fields' `max`: one with words whose `max` gives them a room of their own. Its
 * stacked rows put as many of its short fields side by side as fit, each one column (`sizedColumns`), and a long
 * field a line of its own; a multi-line one starts one line tall and grows with its words. Any other list is laid out
 * as before.
 */
export const isSized = (fields: readonly FieldSpec[]) => fields.some(field => field.type === "text" && !field.multiple && !field.multiline && field.max !== undefined);
/**
 * A sized list's columns: how many of its fields that share a line fit side by side, in order, in `room` px; 1 at
 * least. On a phone (`snug`) each may give up a sixth of its room: a box narrower than its longest words still shows
 * them as they are typed, and the row is half as tall.
 */
export function sizedColumns(fields: readonly FieldSpec[], room: number, snug = false): number {
  const rooms = fields.filter(field => !fullLine(field)).map(field => fieldRoom(field) * (snug ? 5 / 6 : 1));
  // A phone's cells sit 8px apart, others 12px (index.css).
  const gap = snug ? 8 : 12;
  let count = 0, used = -gap;
  for (const one of rooms) {
    if (used + gap + one > room) break;
    used += gap + one;
    count++;
  }
  return Math.max(1, count);
}
/**
 * Kit 5 (§5): a phone's sized row keeps its grip and its bin in a column at its end, one over the other, so its short
 * fields share the row's width: only when every field that takes a line of its own is words, which fit any width.
 */
export const SIDE_FRAME = 32 + 8 + 12 + 10 + 2;
export const sideControls = (fields: readonly FieldSpec[]) => isSized(fields) && fields.every(field => !fullLine(field) || field.type === "text");

/** The grip, the bin, the gaps between them and the fields, and the row's padding. */
const ROW_FRAME = 32 + 32 + 12 + 12 + 2 * 12 + 2;
/** Whether a list's fields fit side by side in a list `width` wide. */
export const fitsAcross = (fields: readonly FieldSpec[], width: number) => fields.length > 0 && width > 0 && fields.reduce((sum, field) => sum + fieldRoom(field), 0) + (fields.length - 1) * 12 + ROW_FRAME <= width;
/**
 * How a row's cells are laid out: side by side (`across`), or stacked in a grid of `columns` (1 in a narrow list,
 * `compact`, where the grip and the bin have a line of their own).
 */
export interface RowLayout { across: boolean; compact: boolean; columns: number; sized?: boolean }
/** A stacked row's grid columns in a list `width` wide: as many as fit at 176px with 12px between, 1 at least. */
export const stackedColumns = (width: number) => Math.max(1, Math.floor((width - ROW_FRAME + 12) / (176 + 12)));
/**
 * A field's place in a stacked row's grid: long words, chips, a colour and a date with its time take the whole line;
 * words take two columns when there are three or more; the rest one.
 */
export function cellSpan(field: FieldSpec, columns: number, sized = false): string | undefined {
  if (fullLine(field)) return "1 / -1";
  // Kit 5: a sized list's columns are its short fields', one each.
  if (sized) return undefined;
  if (field.type === "text" && columns >= 3) return "span 2";
  return undefined;
}
/** Under this much list, a row's grip and bin go on a line of their own at its top. */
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
  const across = fitsAcross(list.fields, width);
  const compact = !across && width > 0 && width < COMPACT_UNDER;
  // Kit 5 (§5): a list sized by its fields' `max` shares its lines among its short fields; on a phone its grip and bin
  // go in a column at the row's end (`side`), not on a line of their own.
  const sized = isSized(list.fields);
  const side = compact && sideControls(list.fields);
  // Stacked, the grid's columns: as many 176px ones as the row's room holds, one in a narrow list. Set on every row
  // (not left to the grid's own fit), so a row's empty cells line up with the next row's fields.
  const columns = across || width <= 0 ? (across ? 0 : 1) : sized && (!compact || side) ? sizedColumns(list.fields, width - (side ? SIDE_FRAME : ROW_FRAME), side) : compact ? 1 : stackedColumns(width);
  const layout: RowLayout = { across, compact: compact && !side, columns, sized };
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

  return <div ref={root} className="dash-flist">
    {/* Side by side, the fields' labels on a line of their own, over the rows' columns (a screen reader hears each
        field's own label). */}
    {across && rows.length ? <div className="dash-flist-head" aria-hidden="true">
      <span className="dash-flist-head-end" />
      <span className="dash-flist-head-cells">{list.fields.map(field => <span key={field.name} className={cn("dash-flist-head-cell", field.required && "is-required", field.type === "boolean" && "is-switch")} style={cellFlex(field)}>{field.label}</span>)}</span>
      <span className="dash-flist-head-end" />
    </div> : null}
    {rows.length ? <ol ref={box} className={cn("dash-flist-rows", across ? "is-across" : "is-stacked", compact && !side && "is-compact", side && "is-side", sized && "is-sized")} aria-labelledby={labelId}>
      {rows.map((row, index) => <li key={row.key} data-drag-key={row.key} className="dash-flist-row">
        <button id={gripId(row)} type="button" className="dash-flist-grip dash-focus" aria-label={t("Move row {number}", { number: index + 1 })}
          aria-describedby={`${addId}-grip-help`} aria-disabled={busy || rows.length < 2 || undefined}
          onPointerDown={event => drag.onPointerDown(event, row.key)} onKeyDown={event => gripKeys(event, index)} onClick={event => event.preventDefault()} onContextMenu={event => event.preventDefault()}>
          <GripDots />
        </button>
        <div className="dash-flist-cells" style={across ? undefined : { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>{cells(row, index, layout)}</div>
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

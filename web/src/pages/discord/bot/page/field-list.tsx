import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { FieldSpec, ListRow, ListSpec } from "./actions";
import { usePageHost } from "./host";
import { useOwnWidth } from "./own-width";
import { GripDots, landing as reorderLanding, liftedCopy, LONG_PRESS_MS, MOUSE_SLOP, moved, scrollerOf, TOUCH_SLOP } from "./reorder";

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
 * - The grip moves a row, as a List or Table put in order by hand does (reorder.tsx, whose drag this is): dragged
 *   (with a finger, held a moment first, and the page doesn't scroll while it moves), a see-through copy follows the
 *   pointer while the row stays faded in its place, and a 2px blurple line under the copy, in the gap between rows,
 *   shows where it lands; Escape puts it back. With the keyboard, Alt and the up or down arrow on the grip, and a line
 *   only a screen reader hears says "Moved to 2 of 5."
 */

/** A row moved from one place to another, the others keeping their order. */
export function moveRow<T>(rows: readonly T[], from: number, to: number): T[] {
  return from === to || from < 0 || from >= rows.length ? [...rows] : moved(rows, from, to);
}

/** Where a dragged row lands: past every other row whose middle its own middle has passed (reorder.tsx's rule). */
export const landing = reorderLanding;

/** How much room a field needs beside the others, in px; Infinity for one that never sits in a line (it needs a row of its own). */
export function fieldRoom(field: FieldSpec): number {
  if (field.type === "boolean") return 72;
  if (field.type === "color" || (field.type === "text" && (field.multiline || field.multiple))) return Infinity;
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
  if (field.type === "text" && !field.multiple) return { flex: `2 1 ${room}px` };
  if (SHORT.has(field.type) && !field.multiple) return { flex: `1 1 ${room}px`, maxWidth: room + 60 };
  return { flex: `1 1 ${room}px` };
}
/** A field that takes a line of its own in a stacked row's grid: long words, chips, a colour, a date and a time. */
export const fullLine = (field: FieldSpec) => fieldRoom(field) === Infinity || field.type === "datetime";

/** The grip, the bin, the gaps between them and the fields, and the row's padding. */
const ROW_FRAME = 32 + 32 + 12 + 12 + 2 * 12 + 2;
/** Whether a list's fields fit side by side in a list `width` wide. */
export const fitsAcross = (fields: readonly FieldSpec[], width: number) => fields.length > 0 && width > 0 && fields.reduce((sum, field) => sum + fieldRoom(field), 0) + (fields.length - 1) * 12 + ROW_FRAME <= width;
/** Under this much list, a row's grip and bin go on a line of their own at its top. */
export const COMPACT_UNDER = 480;
/** The gap between rows (index.css): the drop line sits in its middle. */
const ROW_GAP = 8;

/** A pointer's drag, as the rows draw it: the row dragged (faded in its place), and the line's top in the list's box. */
interface Dragged { key: string; to: number; line: number }
/** Where each row was as the drag started, against the list's box. */
interface Spot { key: string; top: number; bottom: number }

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
  cells: (row: ListRow, index: number, layout: { across: boolean }) => ReactNode;
}) {
  const { t } = usePageHost();
  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLOListElement>(null);
  const width = useOwnWidth(root);
  const [said, setSaid] = useState("");
  const [drag, setDrag] = useState<Dragged | null>(null);
  // The rows as they are now, for a drop to read (a drag outlives the render it started in).
  const latest = useRef(rows);
  latest.current = rows;
  // Where the focus goes once the rows are drawn again: a new row's first field, a moved row's grip, a bin, or Add.
  const focusNext = useRef<string | null>(null);
  const full = rows.length >= list.max;

  useEffect(() => {
    const want = focusNext.current;
    if (!want) return;
    focusNext.current = null;
    const target = document.getElementById(want);
    // A row's first field: its control, whatever kind it is (a box, a picker's button, a radio group's checked one).
    const field = target?.matches("input, textarea, button, [tabindex]") ? target : target?.querySelector<HTMLElement>("input, textarea, button, [tabindex='0']");
    field?.focus();
  });
  const across = fitsAcross(list.fields, width);
  const compact = !across && width > 0 && width < COMPACT_UNDER;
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
    onRows([...rows, row]);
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

  /**
   * A press on a grip, as reorder.tsx takes one: with a mouse a drag once it moves, with a finger once it has been
   * held still. The copy of the row follows the pointer; near the top or the bottom of what scrolls, it scrolls.
   */
  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>, key: string) => {
    if (busy || rows.length < 2 || event.button !== 0 || drag) return;
    event.preventDefault();
    const grip = event.currentTarget, pointer = event.pointerId, touch = event.pointerType === "touch";
    const x0 = event.clientX, y0 = event.clientY;
    try { grip.setPointerCapture(pointer); } catch { /* an old browser: the moves still come while over the page */ }
    let started: { from: number; spots: Spot[]; startY: number; lastY: number; scroller: HTMLElement | null; frame: number; copy: HTMLElement } | null = null;
    let pending = 0;
    const begin = () => {
      const list = box.current;
      if (!list || started) return;
      const top = list.getBoundingClientRect().top;
      const items = [...list.children].filter((element): element is HTMLElement => element instanceof HTMLElement && element.dataset.reorderKey !== undefined);
      const spots = items.map(element => { const rect = element.getBoundingClientRect(); return { key: element.dataset.reorderKey!, top: rect.top - top, bottom: rect.bottom - top }; });
      const from = spots.findIndex(spot => spot.key === key);
      const row = items[from];
      if (from < 0 || !row) return;
      started = { from, spots, startY: y0 - top, lastY: y0, scroller: scrollerOf(list), frame: 0, copy: liftedCopy(row, list) };
      document.documentElement.classList.add("dash-dragging");
      show();
      started.frame = requestAnimationFrame(edge);
    };
    const timer = touch ? setTimeout(begin, LONG_PRESS_MS) : undefined;
    /** Where the copy is (kept between the first row's top and the last row's bottom) and where the row would land. */
    const where = (on: NonNullable<typeof started>, list: HTMLElement) => {
      const { spots, from } = on;
      const spot = spots[from]!;
      const dy = Math.max(spots[0]!.top - spot.top, Math.min(spots.at(-1)!.bottom - spot.bottom, on.lastY - list.getBoundingClientRect().top - on.startY));
      return { dy, to: landing(spots.map(one => (one.top + one.bottom) / 2), from, (spot.top + spot.bottom) / 2 + dy) };
    };
    /** Where the row is now, drawn once a frame at most: the line in the middle of the gap it lands in. */
    const show = () => {
      const list = box.current;
      if (!started || !list) return;
      const { dy, to } = where(started, list);
      started.copy.style.transform = `translateY(${dy}px)`;
      const others = started.spots.filter((_, at) => at !== started!.from);
      const line = to < others.length ? others[to]!.top - ROW_GAP / 2 : others.at(-1)!.bottom + ROW_GAP / 2;
      setDrag({ key, to, line });
    };
    const edge = () => {
      if (!started) return;
      const area = started.scroller && started.scroller !== document.scrollingElement ? started.scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      const y = started.lastY, room = 48;
      const speed = y < area.top + room ? -Math.min(16, Math.ceil((area.top + room - y) / 3)) : y > area.bottom - room ? Math.min(16, Math.ceil((y - area.bottom + room) / 3)) : 0;
      if (speed && started.scroller) { started.scroller.scrollTop += speed; show(); }
      started.frame = requestAnimationFrame(edge);
    };
    const onMove = (next: globalThis.PointerEvent) => {
      if (next.pointerId !== pointer) return;
      const far = Math.hypot(next.clientX - x0, next.clientY - y0);
      if (!started) {
        if (touch) { if (far > TOUCH_SLOP) end(false); return; }
        if (far < MOUSE_SLOP) return;
        begin();
      }
      if (!started) return;
      next.preventDefault();
      started.lastY = next.clientY;
      if (!pending) pending = requestAnimationFrame(() => { pending = 0; show(); });
    };
    const onUp = (next: globalThis.PointerEvent) => { if (next.pointerId === pointer) end(true); };
    const onCancel = (next: globalThis.PointerEvent) => { if (next.pointerId === pointer) end(false); };
    const onEscape = (next: globalThis.KeyboardEvent) => { if (next.key === "Escape" && started) { next.preventDefault(); next.stopPropagation(); end(false); } };
    // While a finger drags, the page doesn't scroll under it.
    const still = (touchMove: TouchEvent) => { if (started) touchMove.preventDefault(); };
    const end = (drop: boolean) => {
      clearTimeout(timer);
      if (pending) cancelAnimationFrame(pending);
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      grip.removeEventListener("pointercancel", onCancel);
      grip.removeEventListener("lostpointercapture", onCancel);
      window.removeEventListener("keydown", onEscape, true);
      document.removeEventListener("touchmove", still);
      try { grip.releasePointerCapture(pointer); } catch { /* already released */ }
      const was = started;
      started = null;
      if (!was) return;
      cancelAnimationFrame(was.frame);
      was.copy.remove();
      document.documentElement.classList.remove("dash-dragging");
      const list = box.current;
      setDrag(null);
      if (!drop || !list) return;
      const { to } = where(was, list);
      const from = latest.current.findIndex(row => row.key === key);
      if (from >= 0 && to !== from) move(from, to);
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
    grip.addEventListener("pointercancel", onCancel);
    grip.addEventListener("lostpointercapture", onCancel);
    window.addEventListener("keydown", onEscape, true);
    document.addEventListener("touchmove", still, { passive: false });
  };

  return <div ref={root} className="dash-flist">
    {/* Side by side, the fields' labels on a line of their own, over the rows' columns (a screen reader hears each
        field's own label). */}
    {across && rows.length ? <div className="dash-flist-head" aria-hidden="true">
      <span className="dash-flist-head-end" />
      <span className="dash-flist-head-cells">{list.fields.map(field => <span key={field.name} className={cn("dash-flist-head-cell", field.required && "is-required")} style={cellFlex(field)}>{field.label}</span>)}</span>
      <span className="dash-flist-head-end" />
    </div> : null}
    {rows.length ? <ol ref={box} className={cn("dash-flist-rows", across ? "is-across" : "is-stacked", compact && "is-compact")} aria-labelledby={labelId}>
      {rows.map((row, index) => <li key={row.key} data-reorder-key={row.key} className={cn("dash-flist-row", drag?.key === row.key && "is-ghost")}>
        <button id={gripId(row)} type="button" className="dash-flist-grip dash-focus" aria-label={t("Move row {number}", { number: index + 1 })}
          aria-describedby={`${addId}-grip-help`} aria-disabled={busy || rows.length < 2 || undefined}
          onPointerDown={event => onPointerDown(event, row.key)} onKeyDown={event => gripKeys(event, index)} onClick={event => event.preventDefault()} onContextMenu={event => event.preventDefault()}>
          <GripDots />
        </button>
        <div className="dash-flist-cells">{cells(row, index, { across })}</div>
        <button id={binId(row)} type="button" className="dash-flist-bin dash-focus" aria-label={t("Remove row {number}", { number: index + 1 })} aria-disabled={busy || undefined} onClick={() => remove(index)}>
          <Trash2 aria-hidden="true" />
        </button>
      </li>)}
      {drag && drag.to !== rows.findIndex(row => row.key === drag.key) ? <li aria-hidden="true" className="dash-drop-line" style={{ top: drag.line - 1 }} /> : null}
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

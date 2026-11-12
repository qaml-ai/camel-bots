import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { GripVertical, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { FieldSpec, ListRow, ListSpec } from "./actions";
import { usePageHost } from "./host";
import { useOwnWidth } from "./own-width";

/**
 * A FieldList (kit 4, spec 1): rows of a few fields inside a Form, each row a box with a grip at its start and a bin
 * at its end, "Add …" under them. After Discord's Onboarding questions and AutoMod lists.
 *
 * - A row's fields sit side by side when they fit the list's own width (measured, never the screen's), each its own
 *   column, the labels over the first row only (a hidden field keeps its column empty); else they stack, each with
 *   its label, and a hidden field takes no room.
 * - Add puts a row at the end and the focus in its first field. At `max` it stays, faded, with "Up to 10." beside it.
 * - The bin takes a row out at once (Undo is the Form's own reset): the focus goes to the next row's bin, else the
 *   one before, else Add.
 * - The grip moves a row: dragged (with a finger, held a moment first, and the page doesn't scroll while it moves),
 *   the row lifts and a 2px blurple line shows where it lands; or with the keyboard, Alt and the up or down arrow on
 *   the grip, and a line only a screen reader hears says "Moved to 2 of 5."
 */

/** A row moved from one place to another, the others keeping their order. */
export function moveRow<T>(rows: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= rows.length) return [...rows];
  const next = [...rows];
  const [moved] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(next.length, to)), 0, moved!);
  return next;
}

/** Where a dragged row lands: past every other row whose middle its own middle has passed. */
export function landing(middles: readonly number[], from: number, middle: number): number {
  let to = 0;
  for (let at = 0; at < middles.length; at++) if (at !== from && middles[at]! < middle) to++;
  return to;
}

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
/** The grip, the bin, the gaps between them and the fields, and the row's padding. */
const ROW_FRAME = 32 + 32 + 12 + 12 + 2 * 12 + 2;
/** Whether a list's fields fit side by side in a list `width` wide. */
export const fitsAcross = (fields: readonly FieldSpec[], width: number) => fields.length > 0 && width > 0 && fields.reduce((sum, field) => sum + fieldRoom(field), 0) + (fields.length - 1) * 12 + ROW_FRAME <= width;

const LONG_PRESS_MS = 220;

export function FieldListBlock({ list, rows, base, busy, problem, problemId, labelId, describedBy, onRows, newRow, cells }: {
  list: ListSpec; rows: readonly ListRow[]; base: string; busy: boolean;
  /** What is wrong with the list as a whole ("Add at least 1."). */
  problem?: string; problemId: string; labelId: string; describedBy?: string;
  onRows: (next: ListRow[]) => void;
  newRow: () => ListRow;
  /**
   * A row's fields as the form draws them. `across`: each field in its own column, `null` where a field is hidden;
   * `labels`: the labels show (the first row across, and every row stacked).
   */
  cells: (row: ListRow, index: number, layout: { across: boolean; labels: boolean }) => ReactNode;
}) {
  const { t } = usePageHost();
  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLOListElement>(null);
  const width = useOwnWidth(root);
  const [said, setSaid] = useState("");
  const [drag, setDrag] = useState<{ from: number; to: number; dy: number } | null>(null);
  // The drag as it is now, for its end to read (state is for drawing).
  const dragNow = useRef<{ from: number; to: number; dy: number } | null>(null);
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
  const gripId = (row: ListRow) => `${base}-${list.name}-${row.key}-grip`;
  const binId = (row: ListRow) => `${base}-${list.name}-${row.key}-bin`;
  const addId = `${base}-${list.name}`;
  const fullId = `${addId}-full`;

  const move = (from: number, to: number) => {
    if (busy || to < 0 || to >= rows.length || from === to) return;
    focusNext.current = gripId(rows[from]!);
    onRows(moveRow(rows, from, to));
    setSaid(t("Moved to {place} of {count}.", { place: to + 1, count: rows.length }));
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

  // A drag by the grip: the pointer's way. A mouse starts at once; a finger after a moment held still on the grip.
  const start = (event: ReactPointerEvent<HTMLButtonElement>, at: number) => {
    if (busy || rows.length < 2 || (event.pointerType === "mouse" && event.button !== 0)) return;
    const grip = event.currentTarget;
    const items = [...(box.current?.children ?? [])].filter((child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains("dash-flist-row"));
    const middles = items.map(item => { const rect = item.getBoundingClientRect(); return rect.top + rect.height / 2; });
    const startY = event.clientY, pointer = event.pointerId;
    let begun = false, held: ReturnType<typeof setTimeout> | null = null;
    const show = (next: { from: number; to: number; dy: number } | null) => { dragNow.current = next; setDrag(next); };
    const begin = () => {
      begun = true;
      try { grip.setPointerCapture(pointer); } catch { /* It went meanwhile. */ }
      show({ from: at, to: at, dy: 0 });
    };
    const moveTo = (y: number) => {
      const dy = y - startY;
      show({ from: at, to: landing(middles, at, middles[at]! + dy), dy });
    };
    // While a finger drags, the page doesn't scroll under it.
    const still = (touch: TouchEvent) => { if (begun) touch.preventDefault(); };
    const end = (drop: boolean) => {
      if (held) clearTimeout(held);
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      grip.removeEventListener("pointercancel", onCancel);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("touchmove", still);
      if (!begun) return;
      const last = dragNow.current;
      show(null);
      if (last && drop && last.to !== last.from) move(last.from, last.to);
    };
    const onMove = (moved: PointerEvent) => {
      if (!begun) {
        // A finger that moves before the moment is up was not meant as a drag.
        if (event.pointerType !== "mouse") { if (Math.abs(moved.clientY - startY) > 8) end(false); return; }
        if (Math.abs(moved.clientY - startY) < 3) return;
        begin();
      }
      moveTo(moved.clientY);
    };
    const onUp = () => end(true);
    const onCancel = () => end(false);
    const onKey = (key: globalThis.KeyboardEvent) => { if (key.key === "Escape" && begun) { key.preventDefault(); key.stopPropagation(); end(false); } };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
    grip.addEventListener("pointercancel", onCancel);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("touchmove", still, { passive: false });
    if (event.pointerType === "mouse") { try { grip.setPointerCapture(pointer); } catch { /* It went meanwhile. */ } }
    else held = setTimeout(begin, LONG_PRESS_MS);
  };

  // The line where a dragged row lands: over the row it goes before, or under the last.
  let line: number | null = null;
  // Where the row was while it is held: a dashed outline of its size, so the list doesn't look broken under it.
  let slot: { top: number; height: number } | null = null;
  if (drag && box.current) {
    const items = [...box.current.children].filter((child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains("dash-flist-row"));
    const held = items[drag.from];
    if (held) slot = { top: held.offsetTop, height: held.offsetHeight };
  }
  if (drag && drag.to !== drag.from && box.current) {
    const items = [...box.current.children].filter((child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains("dash-flist-row"));
    const others = items.filter((_, index) => index !== drag.from);
    const before = others[drag.to];
    line = before ? before.offsetTop - 5 : (others.at(-1)!.offsetTop + others.at(-1)!.offsetHeight + 3);
  }
  // Across, a row shows its labels when it is the first: its columns are every row's.
  return <div ref={root} className="dash-flist">
    {rows.length ? <ol ref={box} className={cn("dash-flist-rows", across ? "is-across" : "is-stacked", drag && "is-dragging")} aria-labelledby={labelId}>
      {rows.map((row, index) => {
        const labels = !across || index === 0;
        const dragged = drag?.from === index;
        return <li key={row.key} className={cn("dash-flist-row", labels && "is-labelled", dragged && "is-lifted")} style={dragged ? { transform: `translateY(${drag!.dy}px)` } : undefined}>
          <button id={gripId(row)} type="button" className="dash-flist-grip dash-focus" aria-label={t("Move row {number}", { number: index + 1 })}
            aria-describedby={`${addId}-grip-help`} aria-disabled={busy || rows.length < 2 || undefined}
            onPointerDown={event => start(event, index)} onKeyDown={event => gripKeys(event, index)} onContextMenu={event => event.preventDefault()}>
            <GripVertical aria-hidden="true" />
          </button>
          <div className="dash-flist-cells">{cells(row, index, { across, labels })}</div>
          <button id={binId(row)} type="button" className="dash-flist-bin dash-focus" aria-label={t("Remove row {number}", { number: index + 1 })} aria-disabled={busy || undefined} onClick={() => remove(index)}>
            <Trash2 aria-hidden="true" />
          </button>
        </li>;
      })}
      {slot ? <li aria-hidden="true" className="dash-flist-slot" style={slot} /> : null}
      {line !== null ? <li aria-hidden="true" className="dash-flist-line" style={{ top: line }} /> : null}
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

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

/**
 * A row dragged into a new place with a pointer (kit 4): a List's or Table's rows put in order (reorder.tsx), and a
 * FieldList's rows (field-list.tsx). One way for both, after Discord's role and channel lists:
 *
 * - The handle starts it: a mouse once it moves 3px; a finger once it has been held still 350 ms (moving 8px first is a
 *   swipe, not a drag), and while a finger drags the page doesn't scroll.
 * - A solid copy of the row follows the pointer, kept between the first row's top and the last row's bottom; the row
 *   itself stays in its place at 40% (`data-drag-ghost`); a 2px blurple line over everything shows where it lands,
 *   inside the rows. Near the top or bottom of what scrolls, it scrolls. A press on a handle takes no focus, and
 *   another row's handle that had it lets it go.
 * - Its listeners are on `document` while it lasts. A drop calls `onDrop` (only when the row lands somewhere new).
 *   Everything else ends it with nothing changed: a pointer cancel, a lost pointer capture, the row or the handle
 *   leaving the page, the hook's part unmounting, and Escape, which is caught on `window` in the capture phase and
 *   stops there, so it never also closes a window the list is in.
 * - Nothing of React's is drawn per move: the copy and the line are the drag's own elements in `frame`, added and
 *   taken away by it.
 *
 * The keyboard's way to move a row is the list's own (reorder.tsx's `gripKey`, FieldList's Alt and arrows).
 *
 * Use: give each row element `data-drag-key={key}` as a direct child of `body`; call `onPointerDown(event, key)` from
 * the handle's `onPointerDown`; style `.dash-drag-copy`, `[data-drag-ghost]` and `.dash-drop-line` (index.css has
 * them). `frame` is what the rows, the copy and the line are measured against and drawn in: the list itself, or a
 * table's scrolling box; it must be positioned.
 */

export interface RowDragOptions {
  /** The element whose direct children are the rows (a `ul`, an `ol`, a `tbody`). */
  body: RefObject<HTMLElement | null>;
  /** The positioned box the copy and the line go in (the list itself, or a table's scrolling box). */
  frame: RefObject<HTMLElement | null>;
  /** Whether a drag may start now (false while a call runs, with fewer than two rows, while a key holds a row). */
  enabled: boolean;
  /** A drop that moves the row: its key, the place it was (`from`) and the place it lands (`to`, among the others). */
  onDrop: (key: string, from: number, to: number) => void;
}

export interface RowDrag {
  /** On the handle's `onPointerDown`, with its row's key. */
  onPointerDown: (event: ReactPointerEvent<HTMLElement>, key: string) => void;
  /** The key of the row being dragged by a pointer, or null. */
  dragging: string | null;
}

/** `list` with the one at `from` moved to `to` (`to` counted in the list without it). */
export function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  const [one] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(out.length, to)), 0, one!);
  return out;
}

/** Where a dragged row lands: how many of the other rows have their middle above the dragged row's middle. */
export function landing(mids: readonly number[], from: number, center: number): number {
  let to = 0;
  mids.forEach((mid, at) => { if (at !== from && mid < center) to++; });
  return to;
}

/** A row's place as the drag started, against the frame's top. */
export interface Spot { key: string; top: number; bottom: number }

/**
 * Where the copy is (`dy`, kept between the first row's top and the last row's bottom, never over a table's heading)
 * and where the row would land (`to`, by where the pointer is, so it can go past the last row or above the first),
 * for a pointer `pointerY` down the frame that started at `startY`.
 */
export function dragPlace(spots: readonly Spot[], from: number, startY: number, pointerY: number): { dy: number; to: number } {
  const spot = spots[from]!;
  const travel = pointerY - startY;
  const dy = Math.max(spots[0]!.top - spot.top, Math.min(spots.at(-1)!.bottom - spot.bottom, travel));
  return { dy, to: landing(spots.map(one => (one.top + one.bottom) / 2), from, (spot.top + spot.bottom) / 2 + travel) };
}

/** The line's middle on the edge between two rows for a row landing at `to`, kept inside the rows. */
export function linePlace(spots: readonly Spot[], from: number, to: number): number {
  const others = spots.filter((_, at) => at !== from);
  const edge = to < others.length ? others[to]!.top : others.at(-1)!.bottom;
  return Math.max(spots[0]!.top + 1, Math.min(spots.at(-1)!.bottom - 1, edge));
}

/** How long a finger holds the handle before the row lifts, and how far it may move before that. */
export const LONG_PRESS_MS = 350;
const TOUCH_SLOP = 8;
/** How far a mouse moves before a press on the handle is a drag. */
const MOUSE_SLOP = 3;
/** The band at the top and bottom of what scrolls where a drag scrolls it, and the most it scrolls a frame. */
const EDGE = 48, EDGE_STEP = 16;

/** The nearest box that scrolls up and down around `element`, or the page. */
function scrollerOf(element: Element): HTMLElement | null {
  for (let at = element.parentElement; at; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at);
    if ((overflowY === "auto" || overflowY === "scroll") && at.scrollHeight > at.clientHeight) return at;
  }
  return document.scrollingElement instanceof HTMLElement ? document.scrollingElement : null;
}

/**
 * The copy of a row that follows the pointer: drawn from the row as it is on screen, inert and hidden from screen
 * readers, in the frame so the list's rules still shape it. A table row goes in a one-row table of the table's classes,
 * each cell as wide as the row's. A row laid in its list's columns (subgrid) keeps them, as numbers.
 */
export function liftedCopy(row: HTMLElement, frame: HTMLElement): HTMLElement {
  const frameBox = frame.getBoundingClientRect(), rowBox = row.getBoundingClientRect();
  const copy = row.cloneNode(true) as HTMLElement;
  copy.removeAttribute("data-drag-key");
  copy.removeAttribute("data-drag-ghost");
  for (const named of copy.querySelectorAll("[id]")) named.removeAttribute("id");
  let lifted: HTMLElement = copy;
  if (row.tagName === "TR") {
    const table = row.closest("table");
    ([...row.children] as HTMLElement[]).forEach((cell, at) => {
      const width = `${cell.getBoundingClientRect().width}px`;
      Object.assign((copy.children[at] as HTMLElement).style, { width, minWidth: width, maxWidth: width, boxSizing: "border-box" });
    });
    lifted = document.createElement("table");
    lifted.className = `${table?.className ?? "dash-table"} dash-drag-copy`;
    const body = document.createElement("tbody");
    body.append(copy);
    lifted.append(body);
    Object.assign(lifted.style, { left: `${table?.offsetLeft ?? 0}px`, width: `${table?.offsetWidth ?? rowBox.width}px`, tableLayout: "fixed" });
  } else {
    lifted.classList.add("dash-drag-copy");
    const style = getComputedStyle(row);
    const columns = style.gridTemplateColumns.startsWith("subgrid") ? getComputedStyle(frame).gridTemplateColumns : style.gridTemplateColumns;
    Object.assign(lifted.style, { left: `${rowBox.left - frameBox.left}px`, width: `${rowBox.width}px`, height: `${rowBox.height}px`, ...(style.display === "grid" ? { gridTemplateColumns: columns } : {}) });
  }
  lifted.style.top = `${rowBox.top - frameBox.top + frame.scrollTop}px`;
  lifted.setAttribute("aria-hidden", "true");
  lifted.inert = true;
  frame.append(lifted);
  return lifted;
}

/** The rows of `body`: its direct children that have a drag key. */
const rowsOf = (body: HTMLElement) => [...body.children].filter((element): element is HTMLElement => element instanceof HTMLElement && element.dataset.dragKey !== undefined);

export function useRowDrag({ body, frame, enabled, onDrop }: RowDragOptions): RowDrag {
  const [dragging, setDragging] = useState<string | null>(null);
  // The drag under way, ended from anywhere: a drop, a cancel, the row leaving, the part unmounting.
  const ending = useRef<((drop: boolean) => void) | null>(null);
  const dropped = useRef(onDrop);
  dropped.current = onDrop;
  useEffect(() => () => ending.current?.(false), []);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>, key: string) => {
    if (!enabled || ending.current || (event.pointerType === "mouse" && event.button !== 0)) return;
    event.preventDefault();
    const grip = event.currentTarget, pointer = event.pointerId, touch = event.pointerType !== "mouse";
    // The press takes no focus (no text is chosen as it drags), so another row's handle that has it (a key moved that
    // row) lets it go: no ring stays on a row that isn't moving.
    const focused = document.activeElement;
    const rowOf = (element: Element) => element.closest("[data-drag-key]");
    if (focused instanceof HTMLElement && focused !== grip && focused.tagName === grip.tagName && focused.className === grip.className
      && body.current?.contains(focused) && rowOf(focused) !== rowOf(grip)) focused.blur();
    const x0 = event.clientX, y0 = event.clientY;
    try { grip.setPointerCapture(pointer); } catch { /* an old browser: the moves still come to the page */ }
    let started: { row: HTMLElement; from: number; spots: Spot[]; startY: number; lastY: number; scroller: HTMLElement | null; raf: number; copy: HTMLElement; line: HTMLElement } | null = null;
    let pending = 0;
    const timer = touch ? setTimeout(() => begin(), LONG_PRESS_MS) : undefined;

    const begin = () => {
      const list = body.current, box = frame.current;
      if (!list || !box || started || !grip.isConnected) { if (!started) end(false); return; }
      const top = box.getBoundingClientRect().top;
      const rows = rowsOf(list);
      const spots = rows.map(row => { const rect = row.getBoundingClientRect(); return { key: row.dataset.dragKey!, top: rect.top - top, bottom: rect.bottom - top }; });
      const from = spots.findIndex(spot => spot.key === key);
      if (from < 0 || spots.length < 2) { end(false); return; }
      const row = rows[from]!;
      const line = document.createElement(box.tagName === "UL" || box.tagName === "OL" ? "li" : "div");
      line.className = "dash-drop-line";
      line.setAttribute("aria-hidden", "true");
      box.append(line);
      started = { row, from, spots, startY: y0 - top, lastY: y0, scroller: scrollerOf(box), raf: 0, copy: liftedCopy(row, box), line };
      row.dataset.dragGhost = "";
      document.documentElement.classList.add("dash-dragging");
      setDragging(key);
      show();
      started.raf = requestAnimationFrame(edge);
    };
    /** The copy and the line where the pointer is now, drawn once a frame at most; a row that left the page ends it. */
    const show = () => {
      const box = frame.current;
      if (!started) return;
      if (!box || !started.row.isConnected || !box.isConnected) { end(false); return; }
      const { dy, to } = dragPlace(started.spots, started.from, started.startY, started.lastY - box.getBoundingClientRect().top);
      started.copy.style.transform = `translateY(${dy}px)`;
      Object.assign(started.line.style, { top: `${linePlace(started.spots, started.from, to) - 1}px`, left: `${box.scrollLeft}px`, width: `${box.clientWidth}px` });
    };
    /** Near the top or the bottom of what scrolls, it scrolls, so a row can be taken past what is on screen. */
    const edge = () => {
      if (!started) return;
      const area = started.scroller && started.scroller !== document.scrollingElement ? started.scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      const y = started.lastY;
      const speed = y < area.top + EDGE ? -Math.min(EDGE_STEP, Math.ceil((area.top + EDGE - y) / 3)) : y > area.bottom - EDGE ? Math.min(EDGE_STEP, Math.ceil((y - area.bottom + EDGE) / 3)) : 0;
      if (speed && started.scroller) started.scroller.scrollTop += speed;
      show();
      if (started) started.raf = requestAnimationFrame(edge);
    };
    const onMove = (next: PointerEvent) => {
      if (next.pointerId !== pointer) return;
      if (!started) {
        const far = Math.hypot(next.clientX - x0, next.clientY - y0);
        if (touch) { if (far > TOUCH_SLOP) end(false); return; }
        if (far < MOUSE_SLOP) return;
        begin();
        if (!started) return;
      }
      next.preventDefault();
      started.lastY = next.clientY;
      if (!pending) pending = requestAnimationFrame(() => { pending = 0; show(); });
    };
    const onUp = (next: PointerEvent) => { if (next.pointerId === pointer) end(true); };
    const onCancel = (next: PointerEvent) => { if (next.pointerId === pointer) end(false); };
    // Caught on the window as it comes down, before a dialog's own listener on the document: it puts the row back,
    // and nothing else hears it.
    const onEscape = (next: KeyboardEvent) => { if (next.key === "Escape") { next.preventDefault(); next.stopPropagation(); end(false); } };
    // While a finger drags, the page doesn't scroll under it.
    const still = (next: TouchEvent) => { if (started) next.preventDefault(); };

    const end = (drop: boolean) => {
      clearTimeout(timer);
      if (pending) cancelAnimationFrame(pending);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onCancel);
      document.removeEventListener("lostpointercapture", onCancel, true);
      document.removeEventListener("touchmove", still);
      window.removeEventListener("keydown", onEscape, true);
      try { if (grip.hasPointerCapture?.(pointer)) grip.releasePointerCapture(pointer); } catch { /* already released */ }
      if (ending.current === end) ending.current = null;
      const was = started;
      started = null;
      if (!was) return;
      cancelAnimationFrame(was.raf);
      was.copy.remove();
      was.line.remove();
      delete was.row.dataset.dragGhost;
      document.documentElement.classList.remove("dash-dragging");
      setDragging(null);
      const box = frame.current;
      if (!drop || !box || !was.row.isConnected) return;
      const { to } = dragPlace(was.spots, was.from, was.startY, was.lastY - box.getBoundingClientRect().top);
      if (to !== was.from) dropped.current(key, was.from, to);
    };
    ending.current = end;
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onCancel);
    // Released capture (the handle left the page with its row) comes to the document.
    document.addEventListener("lostpointercapture", onCancel, true);
    document.addEventListener("touchmove", still, { passive: false });
    window.addEventListener("keydown", onEscape, true);
  };

  return { onPointerDown, dragging };
}

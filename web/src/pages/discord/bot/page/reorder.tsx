import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { usePageHost } from "./host";
import { toastEnded, useSaves } from "./saves";

/**
 * Kit 4: a List or a Table dragged into a new order (spec 11). `reorder={bot.method("moveRole")}` on a list that shows
 * all its rows (no pages, search or filters), each row with an `id` of its own, 200 at most. The method gets
 * `{ ...reorderArgs, ids }`: every row's id in the new order, once for each drop.
 *
 * A row starts with a handle, Discord's six dots, seen when the row is pointed at and always on a touch screen. Dragged,
 * a see-through copy of the row follows the pointer while the row stays faded in its place, and a 2px blurple line
 * under the copy shows where it lands, as Discord's role and channel lists do. On a phone a long press on the handle starts the drag, and the page does not scroll while it lasts.
 * The handle is a button for the keyboard: Space picks the row up, the arrows move it, Space drops it, Escape puts it
 * back; Alt with an arrow moves the row that has the focus at once. A hidden line says where it is ("Moved to 3 of
 * 7."). The new order shows at once; when the call fails the rows go back and the words show in the toast. Pointer
 * events only: no drag-and-drop library.
 */

/** The most rows a list may hold and still be put in order by hand. */
export const MOST_REORDERED = 200;

/** A row's id, when it has one a reorder can send: text or a number. */
export function reorderId(row: unknown): string | number | null {
  const id = row !== null && typeof row === "object" && !Array.isArray(row) ? (row as { id?: unknown }).id : undefined;
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) ? id : null;
}

/** Whether these rows can be put in a new order: each has an id, no two the same, and there are 200 at most. */
export function reorderable(rows: readonly unknown[]): boolean {
  if (rows.length > MOST_REORDERED) return false;
  const seen = new Set<string>();
  for (const row of rows) {
    const id = reorderId(row);
    if (id === null) return false;
    const key = JSON.stringify(id);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

export interface ReorderSpec { method: string; args: Record<string, unknown> }

/** A List's or Table's `reorder` and `reorderArgs`, when its rows can take it (a list with controls never can). */
export function reorderSpec(props: Record<string, unknown>, rows: readonly unknown[], controlled: boolean): ReorderSpec | null {
  if (controlled || typeof props.reorder !== "string" || !props.reorder || rows.length < 2 || !reorderable(rows)) return null;
  const args = props.reorderArgs && typeof props.reorderArgs === "object" && !Array.isArray(props.reorderArgs) ? props.reorderArgs as Record<string, unknown> : {};
  return { method: props.reorder, args };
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

/** A keyboard pick-up: the row held, and the order before it was picked up (Escape goes back to it). */
export interface Held { key: string; from: readonly string[] }
export interface GrabState { order: readonly string[]; held: Held | null }
/** What the hidden line says after a key: the row's name is filled in by the list. */
export interface Said { kind: "picked" | "moved" | "dropped" | "back"; key: string; at: number; count: number }
export interface KeyStep { state: GrabState; said?: Said; save?: readonly string[] }

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((key, at) => key === b[at]);

/**
 * What a key does to a list put in order by hand, on the row `key` (its handle, or anything in it with Alt). null: the
 * key is not the list's. Space and Enter pick the row up and drop it (a drop that changed the order saves it), the
 * arrows move a held row, Escape puts it back where it was picked up, and Alt with an arrow moves a row that isn't held
 * at once, saved at once.
 */
export function gripKey(state: GrabState, pressed: string, key: string, alt: boolean): KeyStep | null {
  const { order, held } = state;
  const at = order.indexOf(key);
  if (at < 0) return null;
  const count = order.length;
  const mine = held?.key === key;
  if (pressed === " " || pressed === "Enter") {
    if (alt) return null;
    if (!held) return { state: { order, held: { key, from: order } }, said: { kind: "picked", key, at: at + 1, count } };
    if (!mine) return null;
    return { state: { order, held: null }, said: { kind: "dropped", key, at: at + 1, count }, ...(same(order, held.from) ? {} : { save: order }) };
  }
  if (pressed === "Escape") {
    if (!mine) return null;
    return { state: { order: held.from, held: null }, said: { kind: "back", key, at: held.from.indexOf(key) + 1, count } };
  }
  if (pressed === "ArrowUp" || pressed === "ArrowDown") {
    if (held && !mine) return null;
    if (!held && !alt) return null;
    const to = Math.max(0, Math.min(count - 1, at + (pressed === "ArrowUp" ? -1 : 1)));
    const next = to === at ? order : moved(order, at, to);
    const said: Said = { kind: "moved", key, at: to + 1, count };
    if (held) return { state: { order: next, held }, said };
    return { state: { order: next, held: null }, said, ...(to === at ? {} : { save: next }) };
  }
  return null;
}

/** The page's (or a row window's) hidden line for a list's moves, and the words the handles are described by. */
interface Live { say: (words: string) => void; hint: string }
const LiveContext = createContext<Live | null>(null);

/**
 * The hidden line a list put in order by hand speaks through, one for the page and one inside each row's window (a
 * window is modal: a line outside it would not be heard). It is assertive, as a drag's words are, and the same words
 * twice are heard twice.
 */
export function LiveLine({ children }: { children: ReactNode }) {
  const { t } = usePageHost();
  const hint = useId();
  const [said, setSaid] = useState({ words: "", n: 0 });
  const say = useCallback((words: string) => setSaid(old => ({ words, n: old.n + 1 })), []);
  const live = useRef<Live>({ say, hint });
  return <LiveContext.Provider value={live.current}>
    {children}
    <p className="sr-only" aria-live="assertive" aria-atomic="true">{said.words}{said.n % 2 ? "​" : ""}</p>
    <span id={hint} hidden>{t("Press Space to pick it up, the arrow keys to move it, and Space to drop it. Escape puts it back.")}</span>
  </LiveContext.Provider>;
}

/** Discord's drag handle: six dots in two columns. */
export function GripDots() {
  return <svg viewBox="0 0 16 16" aria-hidden="true" className="dash-grip-dots">
    {[3.5, 8, 12.5].flatMap(y => [5.5, 10.5].map(x => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.5" fill="currentColor" />))}
  </svg>;
}

/** Where a pointer's drag is, as the rows draw it: the row dragged (faded in its place), the line at `line` in the list's box. */
interface DragShown { key: string; to: number; line: number; left: number; width: number }
/** Where each row was as the drag started, against the list's box. */
interface Spot { key: string; top: number; bottom: number }

/** The nearest box that scrolls up and down around `element`, or the page. */
export function scrollerOf(element: Element): HTMLElement | null {
  for (let at = element.parentElement; at; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at);
    if ((overflowY === "auto" || overflowY === "scroll") && at.scrollHeight > at.clientHeight) return at;
  }
  return document.scrollingElement instanceof HTMLElement ? document.scrollingElement : null;
}

/**
 * The copy of a row that follows the pointer while it is dragged (Discord drags a see-through copy): drawn from the
 * row as it is on screen, inert and hidden from screen readers, in the list's own box so the list's rules still
 * shape it. A table row goes in a one-row table of the table's classes, each cell as wide as the row's. The row
 * itself stays in its place, faded (`is-ghost`, index.css). Not React's: added and taken away by the drag. A Form's
 * FieldList drags its rows with it too (field-list.tsx), so the two drags look the same.
 */
export function liftedCopy(row: HTMLElement, frame: HTMLElement): HTMLElement {
  const frameBox = frame.getBoundingClientRect(), rowBox = row.getBoundingClientRect();
  const copy = row.cloneNode(true) as HTMLElement;
  copy.removeAttribute("data-reorder-key");
  for (const named of copy.querySelectorAll("[id]")) named.removeAttribute("id");
  let lifted: HTMLElement = copy;
  if (row.tagName === "TR") {
    const table = row.closest("table");
    const cells = [...row.children] as HTMLElement[];
    cells.forEach((cell, at) => {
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
    // A row laid in the list's columns (subgrid) keeps them, as numbers: out of the flow it has no grid of its own.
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

/** How long a finger holds the handle before the row lifts, and how far it may move before that. */
export const LONG_PRESS_MS = 350;
export const TOUCH_SLOP = 8;
/** How far a mouse moves before a press on the handle is a drag. */
export const MOUSE_SLOP = 3;

export interface Reorder {
  /** Whether the rows have handles. */
  on: boolean;
  /** The rows and their keys, in the order shown. */
  rows: unknown[];
  keys: string[];
  /** What the row element at shown place `at` takes: its key, its lift while dragged, Alt with an arrow. */
  rowProps: (at: number) => { "data-reorder-key"?: string; className?: string; onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void };
  /** The handle of the row at shown place `at`. */
  grip: (at: number) => ReactNode;
  /** The line where a dragged row lands, while one is dragged: absolutely placed in the list's box. */
  line: DragShown | null;
  /** The element the rows are in (a `ul` or a `tbody`), and the box they and the line are measured against. */
  setBody: (element: HTMLElement | null) => void;
  setFrame: (element: HTMLElement | null) => void;
}

/**
 * A List's or Table's rows put in order by hand (`spec`; null: they can't be). `nameOf` names a row for its handle.
 * The order shown is the one wanted until the server's order changes after the call; a failure shows the server's.
 */
export function useReorder({ rows, keys, spec, nameOf }: { rows: readonly unknown[]; keys: readonly string[]; spec: ReorderSpec | null; nameOf: (row: unknown, at: number) => string }): Reorder {
  const host = usePageHost();
  const { t } = host;
  const live = useContext(LiveContext);
  // The order wanted, and the server's when it was made: it shows while its calls are on their way, and after they
  // worked until the server's order changes (rows read from an open window's copy of its row never do).
  const [order, setOrder] = useState<{ keys: readonly string[]; base: readonly string[] } | null>(null);
  const [held, setHeld] = useState<Held | null>(null);
  const [drag, setDrag] = useState<DragShown | null>(null);
  const body = useRef<HTMLElement | null>(null);
  const frame = useRef<HTMLElement | null>(null);
  // The element that had the focus before a key moved its row: React may move it in the page, which can drop it.
  const refocus = useRef<HTMLElement | null>(null);
  const moving = useRef(false);
  const saves = useSaves(spec?.method ?? null, (result, more) => {
    if (result.outcome !== "ok") setOrder(null);
    else if (!more) setOrder(old => (old ? { ...old } : old));
    toastEnded(result, more, host);
  });

  const known = new Set(keys);
  const fits = order !== null && order.keys.length === keys.length && order.keys.every(key => known.has(key)) && (saves.busy || same(order.base, keys));
  const shownKeys = spec && fits ? [...order.keys] : [...keys];
  const byKey = new Map(keys.map((key, at) => [key, rows[at]]));
  const shownRows = shownKeys.map(key => byKey.get(key));
  const latest = useRef(shownKeys);
  latest.current = shownKeys;

  useLayoutEffect(() => {
    moving.current = false;
    const element = refocus.current;
    refocus.current = null;
    if (!element?.isConnected) return;
    if (document.activeElement !== element) element.focus({ preventScroll: true });
    element.scrollIntoView?.({ block: "nearest" });
  });

  if (!spec) return { on: false, rows: shownRows, keys: shownKeys, rowProps: () => ({}), grip: () => null, line: null, setBody: () => {}, setFrame: () => {} };

  const name = (key: string) => nameOf(byKey.get(key), keys.indexOf(key));
  const say = (said: Said) => {
    const words = said.kind === "picked" ? t("Picked up {name}.", { name: name(said.key) })
      : said.kind === "moved" ? t("Moved to {at} of {count}.", { at: said.at, count: said.count })
        : said.kind === "dropped" ? t("Dropped {name}.", { name: name(said.key) })
          : t("Put {name} back.", { name: name(said.key) });
    live?.say(words);
  };
  const save = (next: readonly string[]) => {
    setOrder({ keys: next, base: keys });
    saves.want({ ...spec.args, ids: next.map(key => reorderId(byKey.get(key))) });
  };
  const apply = (step: KeyStep) => {
    moving.current = true;
    // Back once React has drawn the step (the layout effect), or by the next frame when nothing needed drawing.
    requestAnimationFrame(() => { moving.current = false; });
    const active = document.activeElement;
    refocus.current = active instanceof HTMLElement && body.current?.contains(active) ? active : null;
    if (step.save) save(step.save);
    else if (!same(step.state.order, shownKeys)) setOrder(same(step.state.order, keys) ? null : { keys: step.state.order, base: keys });
    setHeld(step.state.held);
    if (step.said) say(step.said);
  };
  const onKey = (event: KeyboardEvent<HTMLElement>, key: string, fromGrip: boolean) => {
    if (drag) return;
    // In a row, Alt with an arrow is the row's, unless a field has the focus (a drop-down opens with Alt and down).
    if (!fromGrip && (event.target as Element).closest?.("input, textarea, select, [role=combobox], [role=listbox], [role=option]")) return;
    if (!fromGrip && !event.altKey) return;
    const step = gripKey({ order: shownKeys, held }, event.key, key, event.altKey);
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    apply(step);
  };
  // A held row whose handle loses the focus (a press somewhere else) goes back where it was picked up. React moving
  // the row as a key moves it is not that.
  const onBlur = (event: FocusEvent<HTMLElement>, key: string) => {
    if (held?.key !== key || moving.current) return;
    const row = event.currentTarget.closest("[data-reorder-key]");
    if (event.relatedTarget instanceof Node && row?.contains(event.relatedTarget)) return;
    const step = gripKey({ order: shownKeys, held }, "Escape", key, false);
    if (step) apply(step);
  };

  /** A press on a handle: with a mouse, a drag once it moves; with a finger, once it has been held still. */
  const onPointerDown = (event: PointerEvent<HTMLButtonElement>, key: string) => {
    if (event.button !== 0 || held || drag) return;
    event.preventDefault();
    const grip = event.currentTarget, pointer = event.pointerId, touch = event.pointerType === "touch";
    const x0 = event.clientX, y0 = event.clientY;
    try { grip.setPointerCapture(pointer); } catch { /* an old browser: the moves still come while over the page */ }
    let started: { from: number; spots: Spot[]; startY: number; lastY: number; scroller: HTMLElement | null; frame: number; copy: HTMLElement } | null = null;
    let pending = 0;
    const timer = touch ? setTimeout(() => begin(), LONG_PRESS_MS) : undefined;
    const begin = () => {
      const list = body.current, box = frame.current;
      if (!list || !box || started) return;
      const top = box.getBoundingClientRect().top;
      const spots = [...list.children].flatMap(element => {
        const at = element instanceof HTMLElement ? element.dataset.reorderKey : undefined;
        if (at === undefined) return [];
        const rect = element.getBoundingClientRect();
        return [{ key: at, top: rect.top - top, bottom: rect.bottom - top }];
      });
      const from = spots.findIndex(spot => spot.key === key);
      const row = [...list.children].find((element): element is HTMLElement => element instanceof HTMLElement && element.dataset.reorderKey === key);
      if (from < 0 || !row) return;
      started = { from, spots, startY: y0 - top, lastY: y0, scroller: scrollerOf(box), frame: 0, copy: liftedCopy(row, box) };
      document.documentElement.classList.add("dash-dragging");
      show();
      started.frame = requestAnimationFrame(edge);
    };
    /**
     * Where the lifted row is (`dy`, kept between the first row's top and the last row's bottom, never over a table's
     * heading) and where it would land (`to`).
     */
    const where = (on: NonNullable<typeof started>, box: HTMLElement) => {
      const { spots, from } = on;
      const spot = spots[from]!;
      const dy = Math.max(spots[0]!.top - spot.top, Math.min(spots.at(-1)!.bottom - spot.bottom, on.lastY - box.getBoundingClientRect().top - on.startY));
      return { dy, to: landing(spots.map(one => (one.top + one.bottom) / 2), from, (spot.top + spot.bottom) / 2 + dy) };
    };
    /** Where the row is now, drawn once a frame at most. */
    const show = () => {
      const box = frame.current;
      if (!started || !box) return;
      const { dy, to } = where(started, box);
      started.copy.style.transform = `translateY(${dy}px)`;
      const others = started.spots.filter((_, at) => at !== started!.from);
      // The line's middle on the edge between two rows, kept inside the rows so the box's edge never cuts it.
      const edge = to < others.length ? others[to]!.top : others.at(-1)!.bottom;
      const line = Math.max(started.spots[0]!.top + 1, Math.min(started.spots.at(-1)!.bottom - 1, edge));
      setDrag({ key, to, line, left: box.scrollLeft, width: box.clientWidth });
    };
    /** Near the top or the bottom of what scrolls, it scrolls, so a row can be taken past what is on screen. */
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
    const end = (drop: boolean) => {
      clearTimeout(timer);
      if (pending) cancelAnimationFrame(pending);
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      grip.removeEventListener("pointercancel", onCancel);
      grip.removeEventListener("lostpointercapture", onCancel);
      window.removeEventListener("keydown", onEscape, true);
      try { grip.releasePointerCapture(pointer); } catch { /* already released */ }
      const was = started;
      started = null;
      if (!was) return;
      cancelAnimationFrame(was.frame);
      was.copy.remove();
      document.documentElement.classList.remove("dash-dragging");
      const box = frame.current;
      setDrag(null);
      if (!drop || !box) return;
      const { to } = where(was, box);
      if (to === was.from) return;
      const now = latest.current;
      const from = now.indexOf(key);
      if (from < 0) return;
      const next = moved(now, from, to);
      save(next);
      say({ kind: "moved", key, at: to + 1, count: next.length });
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
    grip.addEventListener("pointercancel", onCancel);
    grip.addEventListener("lostpointercapture", onCancel);
    window.addEventListener("keydown", onEscape, true);
  };

  return {
    on: true,
    rows: shownRows,
    keys: shownKeys,
    rowProps: at => {
      const key = shownKeys[at]!;
      const lifted = drag?.key === key;
      return {
        "data-reorder-key": key,
        className: lifted ? "is-ghost" : held?.key === key ? "is-held" : undefined,
        onKeyDown: event => onKey(event, key, false),
      };
    },
    grip: at => {
      const key = shownKeys[at]!;
      return <button type="button" className="dash-grip dash-focus" data-grip={key} aria-label={t("Move {name}", { name: name(key) })} aria-describedby={live?.hint}
        aria-pressed={held?.key === key} onPointerDown={event => onPointerDown(event, key)} onKeyDown={event => onKey(event, key, true)} onBlur={event => onBlur(event, key)}
        onClick={event => event.preventDefault()} onContextMenu={event => event.preventDefault()}>
        <GripDots />
      </button>;
    },
    line: drag,
    setBody: element => { body.current = element; },
    setFrame: element => { frame.current = element; },
  };
}

import { createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { usePageHost } from "./host";
import { moved, useRowDrag } from "./row-drag";
import { usePressed } from "./saves";

export { landing, moved } from "./row-drag";

/**
 * Kit 4: a List or a Table dragged into a new order (spec 11). `reorder={bot.method("moveRole")}` on a list that shows
 * all its rows (no pages, search or filters), each row with an `id` of its own, 200 at most. The method gets
 * `{ ...reorderArgs, ids }`: every row's id in the new order, once for each drop.
 *
 * A row starts with a handle, Discord's six dots, seen when the row is pointed at and always on a touch screen. Dragged
 * with a pointer (row-drag.ts, shared with FieldList), a see-through copy of the row follows the pointer while the row
 * stays faded in its place, and a 2px blurple line under the copy shows where it lands, as Discord's role and channel
 * lists do. On a phone a long press on the handle starts the drag, and the page does not scroll while it lasts.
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

/**
 * A List's or Table's `reorder` and `reorderArgs`, when its rows can take it: a list with controls never can, and the
 * rows shown must be every row of the answer (`total`, code review finding 1), or a drop would send some rows' ids.
 */
export function reorderSpec(props: Record<string, unknown>, rows: readonly unknown[], controlled: boolean, total = rows.length): ReorderSpec | null {
  if (controlled || typeof props.reorder !== "string" || !props.reorder || rows.length < 2 || total !== rows.length || !reorderable(rows)) return null;
  const args = props.reorderArgs && typeof props.reorderArgs === "object" && !Array.isArray(props.reorderArgs) ? props.reorderArgs as Record<string, unknown> : {};
  return { method: props.reorder, args };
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

export interface Reorder {
  /** Whether the rows have handles. */
  on: boolean;
  /** The rows and their keys, in the order shown. */
  rows: unknown[];
  keys: string[];
  /** What the row element at shown place `at` takes: its drag key, its look while a key holds it, Alt with an arrow. */
  rowProps: (at: number) => { "data-drag-key"?: string; className?: string; onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void };
  /** The handle of the row at shown place `at`. */
  grip: (at: number) => ReactNode;
  /** The element the rows are in (a `ul` or a `tbody`), and the box a drag's copy and line are drawn in. */
  setBody: (element: HTMLElement | null) => void;
  setFrame: (element: HTMLElement | null) => void;
}

/**
 * A List's or Table's rows put in order by hand (`spec`; null: they can't be). `nameOf` names a row for its handle.
 * The order shown is the one wanted until the server's order moves or matches it after the call (saves.ts,
 * `usePressed`); a failure shows the server's at once.
 */
export function useReorder({ rows, keys, spec, nameOf }: { rows: readonly unknown[]; keys: readonly string[]; spec: ReorderSpec | null; nameOf: (row: unknown, at: number) => string }): Reorder {
  const { t } = usePageHost();
  const live = useContext(LiveContext);
  const [held, setHeld] = useState<Held | null>(null);
  const body = useRef<HTMLElement | null>(null);
  const frame = useRef<HTMLElement | null>(null);
  // The element that had the focus before a key moved its row: React may move it in the page, which can drop it.
  const refocus = useRef<HTMLElement | null>(null);
  const moving = useRef(false);
  const order = usePressed<readonly string[]>(keys, spec?.method ?? null, same);
  // What was pressed shows only while it is an order of these very rows (a row added or gone meanwhile: the server's).
  const known = new Set(keys);
  const fits = order.shown.length === keys.length && order.shown.every(key => known.has(key));
  const shownKeys = spec && fits ? [...order.shown] : [...keys];
  const byKey = new Map(keys.map((key, at) => [key, rows[at]]));
  const shownRows = shownKeys.map(key => byKey.get(key));
  const latest = useRef(shownKeys);
  latest.current = shownKeys;

  const name = (key: string) => nameOf(byKey.get(key), keys.indexOf(key));
  const say = (said: Said) => {
    const words = said.kind === "picked" ? t("Picked up {name}.", { name: name(said.key) })
      : said.kind === "moved" ? t("Moved to {at} of {count}.", { at: said.at, count: said.count })
        : said.kind === "dropped" ? t("Dropped {name}.", { name: name(said.key) })
          : t("Put {name} back.", { name: name(said.key) });
    live?.say(words);
  };
  const save = (next: readonly string[]) => {
    if (spec) order.press(next, { ...spec.args, ids: next.map(key => reorderId(byKey.get(key))) });
  };
  // A pointer's drag (row-drag.ts): one call for each drop that moves a row.
  const drag = useRowDrag({
    body, frame, enabled: Boolean(spec) && held === null,
    onDrop: (key, _from, to) => {
      const now = latest.current;
      const at = now.indexOf(key);
      if (at < 0 || at === to) return;
      const next = moved(now, at, to);
      save(next);
      say({ kind: "moved", key, at: to + 1, count: next.length });
    },
  });

  useLayoutEffect(() => {
    moving.current = false;
    const element = refocus.current;
    refocus.current = null;
    if (!element?.isConnected) return;
    if (document.activeElement !== element) element.focus({ preventScroll: true });
    element.scrollIntoView?.({ block: "nearest" });
  });

  if (!spec) return { on: false, rows: shownRows, keys: shownKeys, rowProps: () => ({}), grip: () => null, setBody: () => {}, setFrame: () => {} };

  const apply = (step: KeyStep) => {
    moving.current = true;
    // Back once React has drawn the step (the layout effect), or by the next frame when nothing needed drawing.
    requestAnimationFrame(() => { moving.current = false; });
    const active = document.activeElement;
    refocus.current = active instanceof HTMLElement && body.current?.contains(active) ? active : null;
    if (step.save) save(step.save);
    else if (!same(step.state.order, shownKeys)) order.show(same(step.state.order, keys) ? null : step.state.order);
    setHeld(step.state.held);
    if (step.said) say(step.said);
  };
  const onKey = (event: KeyboardEvent<HTMLElement>, key: string, fromGrip: boolean) => {
    if (drag.dragging) return;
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
    const row = event.currentTarget.closest("[data-drag-key]");
    if (event.relatedTarget instanceof Node && row?.contains(event.relatedTarget)) return;
    const step = gripKey({ order: shownKeys, held }, "Escape", key, false);
    if (step) apply(step);
  };

  return {
    on: true,
    rows: shownRows,
    keys: shownKeys,
    rowProps: at => {
      const key = shownKeys[at]!;
      return { "data-drag-key": key, className: held?.key === key ? "is-held" : undefined, onKeyDown: event => onKey(event, key, false) };
    },
    grip: at => {
      const key = shownKeys[at]!;
      return <button type="button" className="dash-grip dash-focus" data-grip={key} aria-label={t("Move {name}", { name: name(key) })} aria-describedby={live?.hint}
        aria-pressed={held?.key === key} onPointerDown={event => drag.onPointerDown(event, key)} onKeyDown={event => onKey(event, key, true)} onBlur={event => onBlur(event, key)}
        onClick={event => event.preventDefault()} onContextMenu={event => event.preventDefault()}>
        <GripDots />
      </button>;
    },
    setBody: element => { body.current = element; },
    setFrame: element => { frame.current = element; },
  };
}

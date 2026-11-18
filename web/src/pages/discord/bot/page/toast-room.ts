import type { ExternalToast } from "sonner";

/**
 * Kit 5, round 3 (critic 1, item 1): a page's toast never covers what was just pressed, nor a window's footer. The
 * toaster sits at the bottom of the screen (the app's own, sonner); while a page's toast shows, it is lifted above
 * whatever of these lies where the toast would be (`--dash-toast-clear`, index.css):
 * - the top window's footer (its buttons) and its unsaved changes bar;
 * - the row of buttons the press came from: a Form's buttons, a window's footer, a row's buttons, or the button
 *   itself. The one a call names (`near`), else the last one pressed with a pointer or a key, else the focused one;
 *   never one in a confirm, which closes as its call ends.
 * Measured as the toast shows, and again two frames later, once a window or confirm the call closed has gone. The
 * lift goes when the last lifted toast has.
 */

/** About as tall as a toast with a title and a line under it, and the room left between it and what it clears. */
const TOAST_HEIGHT = 76, GAP = 8;
/** The toaster's own margin at the bottom of the screen: sonner's 24px, 16px on a phone (up to 600px wide). */
const offsetOf = (width: number) => (width <= 600 ? 16 : 24);

/** The last control pressed with a pointer or Enter or Space, wherever it is. */
let pressed: Element | null = null;
if (typeof document !== "undefined") {
  const remember = (event: Event) => {
    const at = event.target instanceof Element ? event.target.closest("button, a, [role='button'], [role='switch']") : null;
    if (at) pressed = at;
  };
  document.addEventListener("pointerdown", remember, true);
  document.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") remember(event); }, true);
}

/** The row a control is in: a Form's buttons, a window's footer, the unsaved bar, a row's own buttons; else itself. */
const rowOf = (at: Element) => at.closest(".dash-form-acts, .dash-form-foot, .dash-window-foot, .dash-save-bar, .dash-row-end") ?? at;
const usable = (at: Element | null | undefined): at is Element =>
  at instanceof Element && at.isConnected && at !== document.body && at !== document.documentElement && !at.closest("[role='alertdialog']");

/** What a toast at the bottom must not cover now. */
export function toastObstacles(near?: Element | null): Element[] {
  const out: Element[] = [];
  const top = [...document.querySelectorAll<HTMLElement>(".dash-window:not(.is-under)")].at(-1);
  if (top) out.push(...top.querySelectorAll(".dash-window-foot, .dash-window-body .dash-save-box"));
  const at = [near, pressed, document.activeElement].find(usable);
  if (at) out.push(rowOf(at));
  return out;
}

/**
 * How far above the screen's bottom a toast's bottom must be to clear these: 0 when none lies where it would be, else
 * 8px over the highest of those it would cover, going up past each in turn (a window's unsaved bar just over its
 * footer). Never so far that the toast leaves the screen.
 */
export function toastClearance(obstacles: readonly Element[], view: Pick<Window, "innerHeight" | "innerWidth"> = window): number {
  const height = view.innerHeight, offset = offsetOf(view.innerWidth);
  const boxes = obstacles.map(one => one.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0 && box.top < height);
  let bottom = offset, moved = false;
  for (let again = true; again;) {
    again = false;
    for (const box of boxes) {
      // Where the toast is now, with 8px of room round it: does this lie in it?
      if (box.bottom <= height - bottom - TOAST_HEIGHT - GAP || box.top >= height - bottom + GAP) continue;
      bottom = height - box.top + GAP;
      moved = again = true;
    }
  }
  return moved ? Math.max(0, Math.min(bottom, height - TOAST_HEIGHT - 16)) : 0;
}

const live = new Set<string>();
let lifted = 0, made = 0;
function apply() {
  const root = document.documentElement.style;
  if (lifted > 0) root.setProperty("--dash-toast-clear", `${Math.round(lifted)}px`);
  else root.removeProperty("--dash-toast-clear");
}

/**
 * A page toast's options for its place (spread into sonner's): its id, and what takes its lift away when it goes.
 * `near`: the control or row of buttons whose press it answers, when the caller knows it.
 */
export function toastPlace(near?: Element | null): Pick<ExternalToast, "id" | "onDismiss" | "onAutoClose"> {
  const id = `dash-toast-${++made}`;
  if (typeof document === "undefined" || typeof window === "undefined") return { id };
  const measure = () => {
    if (!live.has(id)) return;
    const clear = toastClearance(toastObstacles(near));
    // With another lifted toast still up, the higher of the two lifts.
    lifted = live.size > 1 ? Math.max(lifted, clear) : clear;
    apply();
  };
  live.add(id);
  measure();
  requestAnimationFrame(() => requestAnimationFrame(measure));
  const gone = () => {
    live.delete(id);
    if (live.size) return;
    lifted = 0;
    apply();
  };
  return { id, onDismiss: gone, onAutoClose: gone };
}

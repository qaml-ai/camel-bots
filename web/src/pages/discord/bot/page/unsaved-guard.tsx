import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";

/**
 * What keeps a press from throwing unsaved settings away, the way Discord's own settings do: while a Settings block
 * has unsaved changes the press does not happen, and the unsaved changes bar asks for attention instead
 * (unsaved-bar.tsx). Nothing else moves, and after Save or Reset everything works again.
 *
 * One guard is made where a surface's presses are handled (the full-size view, the chat's test window, the server
 * admin's page) and handed down. Each Settings block under it says whether it has unsaved changes, and takes that
 * back when it goes away, so a block that is gone never holds a press back.
 */
export interface UnsavedGuard {
  /** A Settings block (`who`) says whether it has unsaved changes. */
  report: (who: object, dirty: boolean) => void;
  /** Runs `go`, unless something under this guard is unsaved: then nothing runs and the bar is asked to show itself. */
  leave: (go: () => void) => void;
  unsaved: () => boolean;
  /** A Settings block with unsaved changes says whether its own Save button is on screen (`undefined`: not known). */
  sight: (who: object, on: boolean | undefined) => void;
  /** True while this block's own Save button is on screen: its bar then leaves out its Save. */
  covered: (who: object) => boolean;
  /** How many blocks have unsaved changes (so how many bars show). */
  count: () => number;
  /** Hears each change of what blocks have unsaved and of what is on screen (not the presses held back: `subscribe`). */
  watch: (listener: () => void) => () => void;
  /** Counts one more press held back. */
  ask: () => void;
  /** How many presses were held back so far. The bar plays its look each time this moves. */
  asked: () => number;
  subscribe: (listener: () => void) => () => void;
}

/**
 * A guard. Under another one (`above`: a row of tabs on a page, under its surface's) it holds back only for the
 * blocks under itself, passes what they say up, so the surface's presses are held back for them too, and counts its
 * held presses on the one above, where the bar listens.
 */
export function unsavedGuard(above?: UnsavedGuard): UnsavedGuard {
  const unsaved = new Set<object>();
  const seen = new Map<object, boolean>();
  const listeners = new Set<() => void>();
  const watchers = new Set<() => void>();
  const changed = () => { for (const watcher of [...watchers]) watcher(); };
  let asked = 0;
  const ask = above ? above.ask : () => {
    asked++;
    for (const listener of [...listeners]) listener();
  };
  return {
    report: (who, dirty) => {
      if (dirty) unsaved.add(who);
      else {
        unsaved.delete(who);
        seen.delete(who);
      }
      if (above) above.report(who, dirty);
      else changed();
    },
    leave: go => {
      if (unsaved.size) ask();
      else go();
    },
    unsaved: () => unsaved.size > 0,
    sight: (who, on) => {
      if (on === undefined) seen.delete(who);
      else seen.set(who, on);
      if (above) above.sight(who, on);
      else changed();
    },
    covered: who => seen.get(who) === true,
    count: () => unsaved.size,
    watch: above ? above.watch : listener => {
      watchers.add(listener);
      return () => void watchers.delete(listener);
    },
    ask,
    asked: above ? above.asked : () => asked,
    subscribe: above ? above.subscribe : listener => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

const Guard = createContext<UnsavedGuard | null>(null);

/** The guard for what is drawn here, made once. Under another guard it is that one's (see `unsavedGuard`). */
export function useUnsavedGuard(): UnsavedGuard {
  const above = useContext(Guard);
  return useState(() => unsavedGuard(above ?? undefined))[0];
}

export function UnsavedGuarded({ guard, children }: { guard: UnsavedGuard; children: ReactNode }) {
  return <Guard.Provider value={guard}>{children}</Guard.Provider>;
}

/**
 * For a Settings block: tells the guard around it whether the block has unsaved changes. It is the same function on
 * every render, so an effect can depend on it. Where nothing guards, it does nothing.
 */
export function useUnsavedReport(): ((dirty: boolean) => void) & { who: object; sight: (on: boolean | undefined) => void } {
  const guard = useContext(Guard);
  const [who] = useState(() => ({}));
  return useMemo(() => Object.assign((dirty: boolean) => guard?.report(who, dirty), { who, sight: (on: boolean | undefined) => guard?.sight(who, on) }), [guard, who]);
}

/** For a press drawn under a guard: that guard's `leave`. Where nothing guards, the press just runs. */
export function useUnsavedLeave(): (go: () => void) => void {
  const guard = useContext(Guard);
  return useCallback((go: () => void) => (guard ? guard.leave(go) : go()), [guard]);
}

/**
 * Kit 4: in a row's window, its own presses are held back too (probe critic, "the save trap"). A Form there with
 * unsaved changes and the window's other Buttons and Switches: pressing "Update" or "Delete panel" would act on what
 * is saved and leave the edits behind, and closing the window would throw them away. Under `UnsavedHeld` those presses
 * go through the guard around them (the window's own, window.tsx), as a page tab's press does: held back while
 * something under it is unsaved, the bar turned red and shaken.
 */
const Held = createContext(false);
export function UnsavedHeld({ children }: { children: ReactNode }) {
  return <Held.Provider value={true}>{children}</Held.Provider>;
}
/** For a Button's or a Switch's press: held back under `UnsavedHeld` (a row's window) while something is unsaved; anywhere else it just runs. */
export function useHeldPress(): (go: () => void) => void {
  const guard = useContext(Guard);
  const held = useContext(Held);
  return useCallback((go: () => void) => (guard && held ? guard.leave(go) : go()), [guard, held]);
}

/**
 * For a Form with unsaved changes: watches its own Save button and tells the guard whether it is wholly on screen, in the
 * viewport and not under the unsaved changes bar (`bar`, measured when the watch starts). Returns what stops the
 * watch. Where there is no IntersectionObserver nothing is told, so the bar keeps its own Save.
 */
export function watchSave(button: Element, tell: (on: boolean | undefined) => void, bar?: Element | null): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {};
  const under = Math.max(0, Math.round(bar?.getBoundingClientRect().height ?? 0));
  const observer = new IntersectionObserver(entries => {
    const last = entries[entries.length - 1];
    if (last) tell(last.isIntersecting);
  }, { rootMargin: `0px 0px -${under}px 0px`, threshold: 1 });
  observer.observe(button);
  return () => {
    observer.disconnect();
    tell(undefined);
  };
}

/** For a bar: whether its own Form's Save is on screen (`who`: its Form's `useUnsavedReport().who`), and whether more than one bar shows. */
export function useSaveState(who: object | undefined): { covered: boolean; many: boolean } {
  const guard = useContext(Guard);
  const subscribe = guard?.watch ?? NEVER;
  const covered = useSyncExternalStore(subscribe, () => (guard && who ? guard.covered(who) : false), () => (guard && who ? guard.covered(who) : false));
  const many = useSyncExternalStore(subscribe, () => (guard?.count() ?? 0) > 1, () => (guard?.count() ?? 0) > 1);
  return { covered, many };
}

/** For a Form: starts `watchSave` on its own Save button while it has unsaved changes (`report`: its `useUnsavedReport`). */
export function useWatchSave(button: { current: Element | null }, dirty: boolean, report: { sight: (on: boolean | undefined) => void }) {
  useEffect(() => {
    const el = button.current;
    if (!dirty || !el) return;
    return watchSave(el, report.sight, document.querySelector(".dash-save-box"));
  }, [dirty, button, report]);
}

const NEVER = () => () => {};
const NONE = () => 0;

/** For the bar: how many presses the guard around it has held back. */
export function useUnsavedAsked(): number {
  const guard = useContext(Guard);
  return useSyncExternalStore(guard?.subscribe ?? NEVER, guard?.asked ?? NONE, NONE);
}

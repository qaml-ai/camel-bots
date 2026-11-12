import { createContext, useCallback, useContext, useState, useSyncExternalStore, type ReactNode } from "react";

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
  const listeners = new Set<() => void>();
  let asked = 0;
  const ask = above ? above.ask : () => {
    asked++;
    for (const listener of [...listeners]) listener();
  };
  return {
    report: (who, dirty) => {
      if (dirty) unsaved.add(who);
      else unsaved.delete(who);
      above?.report(who, dirty);
    },
    leave: go => {
      if (unsaved.size) ask();
      else go();
    },
    unsaved: () => unsaved.size > 0,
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
export function useUnsavedReport(): (dirty: boolean) => void {
  const guard = useContext(Guard);
  const [who] = useState(() => ({}));
  return useCallback((dirty: boolean) => guard?.report(who, dirty), [guard, who]);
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

const NEVER = () => () => {};
const NONE = () => 0;

/** For the bar: how many presses the guard around it has held back. */
export function useUnsavedAsked(): number {
  const guard = useContext(Guard);
  return useSyncExternalStore(guard?.subscribe ?? NEVER, guard?.asked ?? NONE, NONE);
}

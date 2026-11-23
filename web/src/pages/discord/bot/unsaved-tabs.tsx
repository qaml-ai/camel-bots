import { useCallback, useEffect, useState, type FocusEvent, type ReactNode } from "react";
import { UnsavedBarRoom } from "./page/unsaved-bar";
import { UnsavedGuarded, useUnsavedGuard, type UnsavedGuard } from "./page/unsaved-guard";

/**
 * Unsaved edits on a bot's Settings tab, the way Discord's own settings keep them: while a block there has unsaved
 * changes, a press that would throw them away (another tab, leaving the page, closing a row's window, another server
 * in Configuration's) does not happen. The block's unsaved changes bar turns red and shakes instead
 * (page/unsaved-bar.tsx, the dashboard's bar and guard). After Save or Reset everything works again.
 *
 * The page calls `useUnsavedTabs`, sends its tab presses (and Build, and leaving it) through `leave`, and puts the
 * Settings and Dashboard tabs in `<UnsavedTabs guard={…}>`, the Settings tab its blocks in `<UnsavedDock>`. A block
 * with edits calls `useUnsavedBlock(dirty)` and draws its bar: on the tab itself only Name does; the others are rows
 * whose windows (settings-window.tsx) have their own guard and dock, so the tab never shows two bars.
 */
export function useUnsavedTabs() {
  const guard = useUnsavedGuard();
  const leave = useCallback((go: () => void) => guard.leave(go), [guard]);
  // A tab opens as it takes the focus (arrow keys): while something is unsaved the focus alone opens nothing. A press,
  // Enter or Space still does, and is held back (the bar shakes).
  const onTabFocus = useCallback((event: FocusEvent) => {
    if (guard.unsaved()) event.preventDefault();
  }, [guard]);
  return { guard, leave, onTabFocus };
}

export function UnsavedTabs({ guard, children }: { guard: UnsavedGuard; children: ReactNode }) {
  return <UnsavedGuarded guard={guard}>{children}</UnsavedGuarded>;
}

/**
 * For a block with edits (Name, and in their windows Safety limits, Look in Discord, More profile options): its own
 * guard under the one around it, told whether the block has unsaved edits. Its `leave` holds back the block's own
 * presses that would throw them away (a button that saves something else). Gone, the block holds nothing back.
 */
export function useUnsavedBlock(dirty: boolean): UnsavedGuard {
  const guard = useUnsavedGuard();
  const [who] = useState(() => ({}));
  useEffect(() => guard.report(who, dirty), [guard, who, dirty]);
  useEffect(() => () => guard.report(who, false), [guard, who]);
  return guard;
}

/**
 * Where the Settings tab's unsaved changes bar docks (Name's: the tab's one block with a bar of its own on the tab):
 * after the tab's card, sticking to the bottom of the screen while any of the tab is in view, so a held-back press
 * shows its bar wherever the page is scrolled. Its own width's container (`dash-win`, as a window's dock is): the bar
 * has its long words and roomier buttons from 480px.
 */
export function UnsavedDock({ children }: { children: ReactNode }) {
  const [room, setRoom] = useState<HTMLElement | null>(null);
  return <>
    <UnsavedBarRoom room={room}>{children}</UnsavedBarRoom>
    <div ref={setRoom} className="dc-unsaved-dock pointer-events-none sticky bottom-0 z-[4] flex flex-col gap-2 pt-3 pb-4 @container/dash-win empty:hidden" />
  </>;
}

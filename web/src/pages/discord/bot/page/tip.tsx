import { useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * What a tip says: a line, a smaller grey one under it, and the side it opens on (under, unless said). `past`, for a
 * tip at the left or the right: the box it opens beside, when its own element ends short of that box's edge (a name
 * inside a row, a row inside a menu). `gap`: its distance from that box's edge, when it is not the usual one.
 */
export type TipText = { main: string; sub?: string; side?: "top" | "right" | "left"; past?: Element | null; gap?: number };
/** The look of the app's own tips (the rail's). A long name wraps inside 320px. */
export const TIP = "max-w-[min(320px,calc(100vw-16px))] rounded-md border border-input bg-popover px-3 py-[7px] text-left text-sm font-semibold break-words text-dc-strong shadow-[0_8px_24px_rgb(0_0_0/0.5)]";
/** A tip's distance from what it is on, or from the box it opens beside. */
const TIP_GAP = 6;
/** The room a tip at its widest takes beside something: its 320px, its distance, and the 8px it keeps from the window's edge. */
export const TIP_ROOM = 320 + TIP_GAP + 8;
/** Whether a name is cut short with "…" where it sits. */
export const isCut = (element: Element | null) => !!element && element.scrollWidth > element.clientWidth;
/**
 * The side a tip opens on where index.css asks for one: `--dash-tip-side: right` in the side list, so the tip sits
 * beside the list and covers none of its rows. Anywhere else: under.
 */
export const tipSide = (on: Element): "right" | undefined => getComputedStyle(on).getPropertyValue("--dash-tip-side").trim() === "right" ? "right" : undefined;

/**
 * A tip's words. Text that wraps leaves its box as wide as the box may get, with blank space after the lines, so the
 * box is set to its longest line. The lines are measured by their layout width, which the tip growing in does not
 * change.
 */
function TipWords({ main, sub }: { main: string; sub?: string }) {
  const box = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const words = box.current;
    if (!words) return;
    words.style.width = "";
    const widest = Math.max(0, ...Array.from(words.querySelectorAll<HTMLElement>("[data-line]"), line => line.offsetWidth));
    if (widest) words.style.width = `${widest + 1}px`;
  }, [main, sub]);
  return <span ref={box} className="block max-w-full">
    <span className="block"><span data-line="">{main}</span></span>
    {sub ? <span className="block text-xs font-normal text-muted-foreground"><span data-line="">{sub}</span></span> : null}
  </span>;
}

/**
 * The app's own tip, in place of the browser's. `text` is asked as the pointer or the keyboard arrives, with the
 * element the tip is on, so a name shows in full only while it is cut short. Nothing to say: no tip.
 *
 * `inMenu`: on a name inside a menu's row. The menu lights its row from the same pointer move that is stopped here
 * to keep a tip shut, so in a menu the move goes through and a tip with nothing to say just draws nothing.
 */
export function Tip({ text, inMenu, children }: { text: (on: HTMLElement) => TipText | null; inMenu?: boolean; children: ReactElement }) {
  const [tip, setTip] = useState<{ main: string; sub?: string; side: "top" | "right" | "bottom" | "left"; away: number } | null>(null);
  const has = useRef(false);
  const ask = (on: HTMLElement) => {
    const next = text(on);
    has.current = next !== null;
    if (!next) { setTip(null); return; }
    // Beside a box its element ends short of: the room between the two edges is added to the tip's distance.
    const from = next.past?.getBoundingClientRect(), at = on.getBoundingClientRect();
    const short = !from ? 0 : next.side === "right" ? from.right - at.right : next.side === "left" ? at.left - from.left : 0;
    setTip({ main: next.main, sub: next.sub, side: next.side ?? "bottom", away: (next.gap ?? TIP_GAP) + Math.max(0, short) });
  };
  // The tip opens from a pointer's move and from focus. Stopping those here keeps it shut when there is nothing to
  // say, and after a click that leaves focus behind (it is for the keyboard). Like the app's other plain tips, it
  // closes as the pointer leaves, so it never sits over the next control.
  return <Tooltip disableHoverableContent>
    <TooltipTrigger asChild onPointerEnter={event => ask(event.currentTarget)} onPointerMove={event => { if (!has.current && !inMenu) event.preventDefault(); }}
      onFocus={event => { ask(event.currentTarget); if (!has.current || !event.target.matches(":focus-visible")) event.preventDefault(); }}>
      {children}
    </TooltipTrigger>
    {tip ? <TooltipContent side={tip.side} sideOffset={tip.away} collisionPadding={8} arrow={false} className={TIP}><TipWords main={tip.main} sub={tip.sub} /></TooltipContent> : null}
  </Tooltip>;
}

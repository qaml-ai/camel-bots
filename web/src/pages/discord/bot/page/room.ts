import { useLayoutEffect, type RefObject } from "react";

/**
 * How much room a list or a table has (docs/design/pages.md, Kit 2): its card's width, or a row window's body. A row
 * and a table take their wide shapes from it, never from the page, so the chat's narrow preview window shows the
 * stacked ones. It is written on that card as `data-room` (`"560 720 840"`, each step it reaches), measured before
 * the first paint and again when the card's width changes; index.css reads it.
 *
 * Measured here, not with a CSS container query: a query container is size-contained, and around a settings row it
 * made Chrome lay the row out at no width once its Reset button came (its growing text field inside it).
 */
// 480 (kit 4): a table's actions column pins to the right from there (index.css).
const STEPS = [480, 560, 720, 840] as const;
const steps = (width: number) => STEPS.filter(step => width >= step).join(" ");

export function useRoom(at: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const element = at.current;
    if (!element) return;
    const card = element.closest<HTMLElement>(".dash-card, .dash-window-body") ?? element;
    // A card counts its whole width; a window's body the room inside its padding.
    const width = () => (card.classList.contains("dash-window-body") ? card.clientWidth - parseFloat(getComputedStyle(card).paddingLeft) - parseFloat(getComputedStyle(card).paddingRight) : card.getBoundingClientRect().width);
    const mark = () => { const room = steps(width()); if (card.dataset.room !== room) card.dataset.room = room; };
    mark();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(mark);
    observer.observe(card);
    return () => observer.disconnect();
  }, [at]);
}

/**
 * Whether opening something may put the focus in a field that is typed into (a window's first field, a picker's
 * search): only with a mouse (a fine pointer). On a phone or a tablet a field with the focus brings up the screen's
 * keyboard over what just opened, which Discord's own phone app never does; there the window opens on Cancel and the
 * picker on its list, nothing typed into (public-link.tsx's search does the same). With no way to ask (an old browser,
 * a test), a mouse.
 */
export const fieldFirst = (media: ((query: string) => { matches: boolean }) | undefined = globalThis.matchMedia?.bind(globalThis)) => media?.("(pointer: fine)").matches ?? true;

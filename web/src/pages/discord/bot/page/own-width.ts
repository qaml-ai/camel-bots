import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * How wide a part is itself (kit 4, spec 8: parts lay out by the width they are given, never the screen's): a Form, a
 * FieldList, a Settings card. Measured before the first paint and again when it changes, not with a CSS container
 * query: a query container is size-contained, and around a settings row it made Chrome lay the row out at no width
 * (room.ts says the same of a list's card).
 */

/** A part's own width steps. At 920px a form can put its 520px preview beside the fields. */
export const WIDTH_STEPS = [480, 560, 720, 920] as const;
export const widthMarks = (width: number) => WIDTH_STEPS.filter(step => width >= step).join(" ");

/** Writes the part's own width steps on it as `data-width`, so its CSS can follow them; nothing is drawn again. */
export function useWidthMarks(at: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const element = at.current;
    if (!element) return;
    const mark = () => {
      const marks = widthMarks(element.getBoundingClientRect().width);
      if (element.dataset.width !== marks) element.dataset.width = marks;
    };
    mark();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(mark);
    observer.observe(element);
    return () => observer.disconnect();
  }, [at]);
}

/** The part's own width in px, for a layout chosen in code (a FieldList's rows across or stacked); 0 before it is drawn. */
export function useOwnWidth(at: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = at.current;
    if (!element) return;
    const measure = () => setWidth(Math.round(element.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [at]);
  return width;
}

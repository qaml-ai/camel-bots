import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * A step's heading and the line under it, in the same place on every step. `focus`: a step with no field of its own
 * takes focus on its heading, so it's announced (and focus doesn't drop to the page).
 */
export function StepHead({ title, focus, children }: { title: string; focus?: boolean; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focus) heading.current?.focus({ preventScroll: true });
  }, [focus]);
  return (
    <>
      <h1 ref={heading} tabIndex={-1} className="text-[28px] leading-[1.2] font-bold text-dc-strong outline-none max-md:text-[22px]">
        {title}
      </h1>
      <p className="mb-2 text-muted-foreground max-md:mb-0.5">{children}</p>
    </>
  );
}

/** A field's small uppercase label, like Discord's. */
export function FieldLabel({ children, className, id }: { children: ReactNode; className?: string; id?: string }) {
  return (
    <span id={id} className={cn("text-xs font-bold tracking-[0.02em] text-muted-foreground uppercase", className)}>
      {children}
    </span>
  );
}

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** A step's heading and the line under it, in the same place on every step. */
export function StepHead({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <h1 className="text-[28px] leading-[1.2] font-bold text-dc-strong max-md:text-[22px]">{title}</h1>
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

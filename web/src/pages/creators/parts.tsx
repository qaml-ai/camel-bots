import { Check, ChevronDown } from "lucide-react";
import { type ComponentProps, type ReactNode, useId } from "react";
import { cn } from "@/lib/utils";
import type { VideoState } from "@shared/creators";

/**
 * The creator page's pieces, drawn as Discord draws its settings and lists (docs/discord-ui.md): a small capitals
 * heading over each group, the group on a card with hairline rows, solid status tags, and quotes with a rounded bar.
 */

/** Discord's small heading over a group or a field: bold capitals in its header grey (#b5bac1). */
export const EYEBROW = "text-xs leading-4 font-bold tracking-[0.02em] text-dc-subtle uppercase";

/** A link as Discord colours one, with the keyboard's ring. */
export const LINK = "rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** A text box as Discord draws one on a card: a shade darker than the card, 40px, rounded, its border blurple while typing. */
export const BOX = "h-10 rounded-lg border-input bg-dc-field px-3 text-base shadow-none md:text-base dark:bg-dc-field placeholder:text-muted-foreground focus-visible:border-brand";

/** A group: its heading, a line under it when it needs one, what's in it, and a footnote in the muted grey. */
export function Section({ title, line, footnote, children }: { title: string; line?: ReactNode; footnote?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid gap-2">
      <div className="grid gap-1">
        <h2 id={id} className={EYEBROW}>{title}</h2>
        {line ? <p className="text-sm leading-5 text-dc-subtle">{line}</p> : null}
      </div>
      {children}
      {footnote ? <p className="text-[13px] leading-[18px] text-muted-foreground">{footnote}</p> : null}
    </section>
  );
}

/** Discord's card: #111113 with a hairline border, rounded 8px. Rows in it are split by fainter hairlines. */
export function Card({ className, children, ...props }: ComponentProps<"div">) {
  return <div className={cn("rounded-lg border border-input bg-card", className)} {...props}>{children}</div>;
}

/** A card's own title, as Discord's My Account card has: 16px semibold white, then what it holds. */
export const CARD_TITLE = "text-base leading-5 font-semibold text-dc-strong";

/** Hairlines between a card's rows. */
export const ROWS = "divide-y divide-border";

/** A row's title and the line under it, as Discord's settings rows: 16px white over 14px grey. */
export function RowText({ title, line, children }: { title: ReactNode; line?: ReactNode; children?: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-0.5">
      <h3 className="text-base leading-5 font-medium text-dc-strong">{title}</h3>
      {line ? <p className="text-sm leading-5 text-dc-subtle">{line}</p> : null}
      {children}
    </div>
  );
}

/** Discord's status colours: positive green, danger red, and its muted grey while nothing is decided. */
const TAG: Record<VideoState, string> = {
  approved: "bg-success",
  rejected: "bg-dc-red-text",
  waiting: "bg-[#4e5058]",
};

/** What we decided about a video, as Discord's text badge (its NEW and BETA pill): 16px, bold 12px capitals, white on the status colour. */
export function StatusTag({ state, children }: { state: VideoState; children: ReactNode }) {
  return (
    <span className={cn("inline-flex h-4 flex-none items-center rounded-full px-1.5 text-xs leading-4 font-bold whitespace-nowrap text-white uppercase", TAG[state])}>
      {children}
    </span>
  );
}

/** A Discord quote: a 4px rounded bar, then the words. */
export function Quote({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex gap-3", className)}>
      <span aria-hidden className="w-1 flex-none rounded-full bg-[#4e5058]" />
      <div className="grid min-w-0 gap-0.5 py-px">{children}</div>
    </div>
  );
}

/** A native select drawn as Discord's: the text box's shape with its chevron; the keyboard's ring, like buttons. */
export function Select({ className, children, ...props }: ComponentProps<"select">) {
  return (
    <span className={cn("relative flex-none", className)}>
      <select
        {...props}
        className="h-10 w-full appearance-none rounded-lg border border-input bg-dc-field pr-9 pl-3 text-base text-dc-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {children}
      </select>
      <ChevronDown aria-hidden className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-dc-subtle" />
    </span>
  );
}

/** Discord's checkbox: a rounded square that fills blurple with a white tick. */
export function Checkbox({ checked, onChange, children }: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-3">
      <span className="relative mt-px grid size-5 flex-none place-items-center">
        <input
          type="checkbox"
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
          className="peer size-5 cursor-pointer appearance-none rounded-[6px] border border-[#4e5058] bg-dc-field transition-colors checked:border-brand checked:bg-brand hover:border-dc-subtle checked:hover:border-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        />
        <Check aria-hidden strokeWidth={3} className="pointer-events-none absolute size-3.5 text-white opacity-0 peer-checked:opacity-100" />
      </span>
      <span className="text-sm leading-5 text-dc-text">{children}</span>
    </label>
  );
}

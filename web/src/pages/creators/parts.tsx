import { Check, ChevronDown, type LucideIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useId, useState } from "react";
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
      {footnote ? <p className="text-[13px] leading-[18px] text-pretty text-muted-foreground">{footnote}</p> : null}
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

/**
 * A row's title and the line under it, as Discord's settings rows: 16px semibold white over 14px grey. `small`, a step
 * down for what's guidance (the recipe's beats): a 14px semibold title.
 */
export function RowText({ title, line, small = false, children }: { title: ReactNode; line?: ReactNode; small?: boolean; children?: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-0.5">
      <h3 className={cn("text-balance text-dc-strong", small ? "text-sm leading-5 font-semibold" : "text-base leading-5 font-semibold")}>{title}</h3>
      {line ? <p className="text-sm leading-5 text-pretty text-dc-subtle">{line}</p> : null}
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

/** Discord's text badge (its NEW and BETA pill): 16px, bold 12px capitals, white on its colour. */
const TEXT_BADGE = "inline-flex h-4 flex-none items-center rounded-full px-1.5 text-xs leading-4 font-bold whitespace-nowrap text-white uppercase";

/** What we decided about a video, as Discord's text badge on the status colour. */
export function StatusTag({ state, children }: { state: VideoState; children: ReactNode }) {
  return <span className={cn(TEXT_BADGE, TAG[state])}>{children}</span>;
}

/** The same badge in the grey of nothing decided: something that isn't theirs yet ("Once you're in"). */
export function LaterTag({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn(TEXT_BADGE, TAG.waiting, className)}>{children}</span>;
}

/**
 * An icon in a round disc, as Discord's server setup checklist starts each row: solid blurple with a white icon for what
 * every video needs, grey for what isn't theirs yet.
 */
export function Disc({ icon: Icon, tone = "solid", className }: { icon: LucideIcon; tone?: "solid" | "grey"; className?: string }) {
  return (
    <span aria-hidden className={cn("grid size-8 flex-none place-items-center rounded-full", tone === "solid" ? "bg-brand text-white" : "bg-secondary text-dc-subtle", className)}>
      <Icon className="size-4" />
    </span>
  );
}

/**
 * A step's number in a grey disc, as Discord numbers a setup's steps. It sits centred in the 32px a Disc takes, so the
 * words after it start where every other row's do.
 */
export function StepNumber({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span aria-hidden className="flex w-8 flex-none justify-center">
      <span className={cn("grid size-6 place-items-center rounded-full bg-secondary text-xs font-bold text-dc-strong tabular-nums", className)}>{children}</span>
    </span>
  );
}

/**
 * One short line of a list: a 16px icon (blurple for what's needed, grey for a tip), then 14px words. `aligned`: the
 * icon centred in the 32px a step's number takes, so the words start where the steps' do.
 */
export function Item({ icon: Icon, tone = "brand", aligned = false, children }: { icon: LucideIcon; tone?: "brand" | "grey"; aligned?: boolean; children: ReactNode }) {
  const icon = <Icon aria-hidden className={cn("mt-0.5 size-4 flex-none", tone === "brand" ? "text-dc-blurple-text" : "text-dc-subtle")} />;
  return (
    <li className={cn("flex min-w-0 items-start text-sm leading-5 text-pretty text-dc-text", aligned ? "gap-3" : "gap-2.5")}>
      {aligned ? <span className="flex w-8 flex-none justify-center">{icon}</span> : icon}
      <span className="min-w-0">{children}</span>
    </li>
  );
}

/**
 * A row that opens in place, as Discord's Nitro FAQ: the title, a chevron that turns, and what it holds under it. A real
 * button with aria-expanded; the keyboard's ring only, inside the row; no turn with reduced motion.
 */
export function Fold({ title, flush = false, children }: { title: string; flush?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    // The last fold in a card takes the card's corners, so its hover doesn't square them.
    <div className="[&:last-child>button]:rounded-b-[7px]">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        // Full width in a card, so the keyboard's ring sits just inside the row rather than over the card's edge.
        className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-dc-hover focus-visible:rounded-[7px] focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-ring motion-reduce:transition-none"
      >
        <span className="min-w-0 flex-1 text-base leading-5 font-medium text-dc-strong">{title}</span>
        <ChevronDown aria-hidden className={cn("size-5 flex-none text-dc-subtle transition-transform motion-reduce:transition-none", open && "rotate-180")} />
      </button>
      {/* Hidden, not left out, so the button always has what it controls. `flush`: card rows of its own, under a hairline. */}
      <div id={id} hidden={!open} className={flush ? "border-t border-border" : "px-4 pt-1 pb-4"}>{children}</div>
    </div>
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

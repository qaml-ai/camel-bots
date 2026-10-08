import type { ReactNode } from "react";
import type { Me } from "@/api";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Markdown } from "@/components/markdown";
import { cn } from "@/lib/utils";

/** Small pieces of Discord, for the create flow's previews: as people will see them there. */

/** The tag beside an app's name. */
export function AppTag() {
  return <span className="inline-flex h-4 items-center rounded-[4px] bg-brand px-[5px] align-middle text-[10px] leading-4 font-bold tracking-[0.02em] text-white">APP</span>;
}

/** Discord's pills for @mentions, #channels and slash commands in text. */
export function Pill({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("rounded-[3px] bg-dc-mention px-[3px] font-medium whitespace-nowrap text-dc-mention-text", className)}>{children}</span>;
}

/** A name highlighted where it's typed: in a command, or at the start of a message. */
export function Mark({ children }: { children: ReactNode }) {
  return <mark className="rounded-[3px] bg-brand/35 px-0.5 text-dc-strong">{children}</mark>;
}

/** What differs between the two choices: a soft blurple outline. */
export function Callout({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <span
      data-callout={on || undefined}
      className={cn("relative inline-flex items-center rounded-md transition-shadow duration-300", on && "shadow-[0_0_0_2px_rgb(88_101_242/0.85),0_0_0_6px_rgb(88_101_242/0.16)]")}
    >
      {children}
    </span>
  );
}

/** A small label after what it describes, so it never covers anything. */
export function Tag({ on = true, children, className }: { on?: boolean; children: ReactNode; className?: string }) {
  if (!on) return null;
  return (
    <span
      className={cn(
        "inline-flex animate-in items-center rounded-full bg-brand/22 px-2 py-px text-[11.5px] leading-normal font-semibold whitespace-nowrap text-dc-mention-text duration-250 fade-in slide-in-from-bottom-[3px]",
        className,
      )}
    >
      {children}
    </span>
  );
}

/** You, as Discord shows you: your picture, or your initial. */
export function UserFace({ me, className }: { me: Pick<Me, "name" | "avatarUrl">; className?: string }) {
  return (
    <Avatar className={cn("size-8", className)}>
      {me.avatarUrl ? <AvatarImage src={me.avatarUrl} alt="" /> : null}
      <AvatarFallback className="bg-brand text-[0.42em] font-bold text-white">{me.name.slice(0, 1).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

/** A bot's picture on Camel's app: its emoji, on the rail's round tile. */
export function EmojiFace({ emoji, className }: { emoji: string; className?: string }) {
  return (
    <span aria-hidden className={cn("grid size-8 shrink-0 place-items-center rounded-full bg-muted text-[0.55em] leading-none select-none", className)}>
      {emoji}
    </span>
  );
}

const now = () => new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/** One message as Discord shows it: picture, name (an APP tag for apps), time, an optional label, then the text. */
export function PeekMessage({ face, name, app, tag, children, className }: { face: ReactNode; name: ReactNode; app?: boolean; tag?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex gap-3 pt-1.5", className)}>
      {face}
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5 font-semibold whitespace-nowrap text-dc-strong">
          {name}
          {app ? <AppTag /> : null}
          <span className="text-xs font-normal text-muted-foreground">{now()}</span>
          {tag}
        </div>
        <div className="text-foreground [&_strong]:font-semibold [&_strong]:text-dc-strong">{typeof children === "string" ? <Markdown text={children} /> : children}</div>
      </div>
    </div>
  );
}

/** A command in Discord's "/" picker: the command, what it does, and the app it belongs to. */
export function SlashRow({ command, description, app, className }: { command: ReactNode; description: string; app: ReactNode; className?: string }) {
  return (
    <div className={cn("flex items-center gap-2.5 rounded-md bg-[#2e2f35] px-2 py-1.5", className)}>
      <span className="flex min-w-0 flex-1 items-baseline gap-2.5 overflow-hidden whitespace-nowrap">
        <b className="font-bold text-dc-strong">{command}</b>
        <span className="truncate text-[12.5px] text-muted-foreground">{description}</span>
      </span>
      <span className="flex flex-none items-center gap-1.5 text-[12.5px] text-muted-foreground">{app}</span>
    </div>
  );
}

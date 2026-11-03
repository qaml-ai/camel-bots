import type { ReactNode } from "react";
import type { Me } from "@/api";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Markdown } from "@/components/markdown";
import { cn } from "@/lib/utils";

import {T, useI18n} from "@/i18n";

/** Small pieces of Discord, for the create flow's previews: as people will see them there. */

/** The tag beside an app's name. */
export function AppTag() {
  return <span className="inline-flex h-4 items-center rounded-[4px] bg-brand px-[5px] align-middle text-[10px] leading-4 font-bold tracking-[0.02em] text-white"><T source={"APP"} /></span>;
}

/** Discord's pills for @mentions, #channels and slash commands in text. */
export function Pill({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("rounded-[3px] bg-dc-mention px-[3px] font-medium whitespace-nowrap text-dc-mention-text", className)}>{children}</span>;
}

/** A name highlighted where it's typed: in a command, or at the start of a message. */
export function Mark({ children }: { children: ReactNode }) {
  return <mark className="rounded-[3px] bg-brand/35 px-0.5 text-dc-strong">{children}</mark>;
}

/**
 * What differs between the two choices: when it's shown, its words go blue twice, holding it a moment each time, then
 * are as before (its label says the rest). It takes no room, so nothing around it moves or gets crowded.
 */
export function Callout({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <span
      data-callout={on || undefined}
      className={cn(
        "relative inline-flex items-center",
        // Its own words and its children's (a picture inside, like camel's, keeps its colour).
        on && "[animation:dc-callout_1s_ease-in-out_2] *:[animation:dc-callout_1s_ease-in-out_2]",
      )}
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
  const { t } = useI18n();
  return (
    <Avatar className={cn("size-8", className)}>
      {me.avatarUrl ? <AvatarImage src={me.avatarUrl} alt={t("")} /> : null}
      <AvatarFallback className="bg-brand text-[0.42em] font-bold text-white">{me.name.slice(0, 1).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

/** The time beside a message, as Discord shows it: now. */
export const clock = (locale = "en-US") => new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(new Date());

/** One message as Discord shows it: picture, name (an APP tag for apps), time, an optional label, then the text. */
export function PeekMessage({ face, name, app, tag, children, className }: { face: ReactNode; name: ReactNode; app?: boolean; tag?: ReactNode; children: ReactNode; className?: string }) {
  const { locale } = useI18n();
  return (
    <div className={cn("flex gap-3 pt-1.5", className)}>
      {face}
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5 font-semibold whitespace-nowrap text-dc-strong">
          {name}
          {app ? <AppTag /> : null}
          <span className="text-xs font-normal text-muted-foreground">{clock(locale)}</span>
          {tag}
        </div>
        <div className="text-foreground [overflow-wrap:anywhere] [&_strong]:font-semibold [&_strong]:text-dc-strong">{typeof children === "string" ? <Markdown text={children} /> : children}</div>
      </div>
    </div>
  );
}

/**
 * A command in Discord's "/" picker, as Discord shows it: a header with the app's picture and name, then the row: the
 * picture, the command (bold) with what it does under it, and on the right the name it shows as. On Camel's app with a
 * look, the pictures and that name are the look's, and the header still says camelBot.
 */
export function SlashRow({ picture, header, command, description, app, className }: {
  /** The picture, `px` across. */
  picture: (px: number) => ReactNode;
  header: ReactNode;
  command: ReactNode;
  description: string;
  app: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("grid gap-1", className)}>
      <div className="flex min-w-0 items-center gap-1.5 px-1 text-xs font-semibold text-muted-foreground">
        {picture(16)}
        <span className="truncate">{header}</span>
      </div>
      <div className="flex min-w-0 items-center gap-2.5 rounded-md bg-[#2e2f35] px-2 py-1.5">
        {picture(24)}
        <span className="grid min-w-0 flex-1 leading-tight">
          <b className="truncate font-bold whitespace-nowrap text-dc-strong">{command}</b>
          <span className="truncate text-[12.5px] whitespace-nowrap text-muted-foreground">{description}</span>
        </span>
        <span className="max-w-[40%] flex-none truncate text-[12.5px] text-muted-foreground">{app}</span>
      </div>
    </div>
  );
}

import { useI18n as useMessageTranslation } from "@/i18n";
import { AlarmClock, Copy, Database, LogIn, LogOut, Play, RotateCcw, FlaskConical } from "lucide-react";
import type { PreviewPlace, PreviewServer } from "@/api";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent,
  DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { copyMenuLabel, copyMenuNote } from "@/lib/server-copy";
import type { TimerRow } from "@/lib/timer-words";
import { cn } from "@/lib/utils";
import { GuildIcon } from "../add/pickers";

import { T } from "@/i18n";

/**
 * The test channel's tools (docs/discord-ui.md, "Test channel"). **Simulate** makes happen what a message can't: someone
 * joining or leaving, a timer run now instead of waiting. The ⋯ menu has the channel's own: which server it copies,
 * and what the bot saved.
 */

const toolMenu = "min-w-[240px] border-input p-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.5)]";
const separator = "mx-0.5 my-1 bg-input";

/** A menu item's name, and under it what it means. */
function TwoLines({ name, note }: { name: React.ReactNode; note: React.ReactNode }) {
  return (
    <span className="min-w-0">
      <span className="block truncate">{name}</span>
      <span className="block text-xs text-muted-foreground">{note}</span>
    </span>
  );
}

/** Who can join or leave: the two made-up members, then you. */
const MEMBERS: ReadonlyArray<{ as: PreviewPlace["as"]; name: string }> = [{ as: "alex", name: "Alex" }, { as: "sam", name: "Sam" }];

/** "Someone joins the server ▸ Alex, Sam, you". */
function MemberItems({ me, onMember }: { me: string; onMember: (action: "join" | "leave", place: PreviewPlace) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const who = (action: "join" | "leave") => (
    <DropdownMenuSubContent className={toolMenu}>
      <DropdownMenuLabel className="text-xs text-muted-foreground"><T source={"Made-up members"} /></DropdownMenuLabel>
      {MEMBERS.map((member) => (
        <DropdownMenuItem key={member.name} onSelect={() => onMember(action, { as: member.as })}>{member.name}</DropdownMenuItem>
      ))}
      <DropdownMenuSeparator className={separator} />
      <DropdownMenuItem onSelect={() => onMember(action, {})}>{translateMessage("{name} (you)", { name: me })}</DropdownMenuItem>
    </DropdownMenuSubContent>
  );
  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="gap-2.5"><LogIn aria-hidden /><T source={"Someone joins the server"} /></DropdownMenuSubTrigger>
        {who("join")}
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="gap-2.5"><LogOut aria-hidden /><T source={"Someone leaves the server"} /></DropdownMenuSubTrigger>
        {who("leave")}
      </DropdownMenuSub>
    </>
  );
}

/** The timers, each with when it runs and Run now. */
function TimerItems({ rows, onFire }: { rows: readonly TimerRow[]; onFire: (name: string) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  if (!rows.length) return null;
  return (
    <>
      <DropdownMenuLabel className="text-xs text-muted-foreground"><T source={"Run a timer now"} /></DropdownMenuLabel>
      {rows.map((row) => (
        <DropdownMenuItem key={row.name} onSelect={() => onFire(row.name)} aria-label={translateMessage("Run {name} now", { name: row.label })} className="group items-start gap-2.5">
          <AlarmClock aria-hidden className="mt-0.5" />
          <TwoLines name={<span className="text-dc-strong">{row.label}</span>} note={row.when} />
          <span aria-hidden className="mt-px ml-auto flex flex-none items-center gap-1 rounded-sm bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground group-focus:bg-dc-grey-hover">
            <Play className="size-3" />
            <T source={"Run now"} />
          </span>
        </DropdownMenuItem>
      ))}
    </>
  );
}

/** Under the timers of a bot that's live: what's done here doesn't reach it. */
function LiveNote() {
  return <p className="px-2 pt-1.5 pb-1 text-xs text-muted-foreground"><T source={"Only in this test. The live bot isn't affected."} /></p>;
}

/** "Simulate": someone joining or leaving, a timer run now. Only for a bot that hears joins or has timers. */
export function SimulateMenu({ botName, me, members, rows, live, onMember, onFire }: {
  botName: string;
  me: string;
  members: boolean;
  rows: readonly TimerRow[];
  live: boolean;
  onMember: (action: "join" | "leave", place: PreviewPlace) => void;
  onFire: (name: string) => void;
}) {
  const { t: translateMessage } = useMessageTranslation();
  if (!members && !rows.length) return null;
  const hint = members && rows.length
    ? translateMessage("See what {bot} does when someone joins or leaves, or when a timer runs.", { bot: botName })
    : members
      ? translateMessage("See what {bot} does when someone joins or leaves.", { bot: botName })
      : translateMessage("Run {bot}'s timers now, instead of waiting.", { bot: botName });
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger className="flex h-8 flex-none items-center gap-1.5 rounded-md px-2 text-[13px] font-medium hover:bg-white/5 hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=open]:bg-white/5">
            <FlaskConical aria-hidden className="size-4" />
            {/* In the chat's preview window, where its row (the `row` container) is under 334px, only the flask shows: the word stays for screen readers. */}
            <span className="@max-[334px]/row:sr-only"><T source={"Simulate"} /></span>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent className="max-w-[260px] text-pretty">{hint}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className={cn(toolMenu, "max-w-[min(340px,calc(100vw-2rem))]")}>
        {members ? <MemberItems me={me} onMember={onMember} /> : null}
        {members && rows.length ? <DropdownMenuSeparator className={separator} /> : null}
        <TimerItems rows={rows} onFire={onFire} />
        {live ? <LiveNote /> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The ⋯ menu's first item: which server the channel copies, and a way to pick another (docs/test-server-copy.md). */
export function ServerItem({ server, onPick }: { server: PreviewServer | undefined; onPick: () => void }) {
  return (
    <DropdownMenuItem onSelect={onPick} className="items-start gap-2.5">
      {server?.copying ? <GuildIcon guild={server.copying} className="mt-0.5 size-5 text-[8px]" /> : <Copy aria-hidden className="mt-0.5" />}
      <TwoLines name={copyMenuLabel(server)} note={copyMenuNote(server)} />
    </DropdownMenuItem>
  );
}

/** The ⋯ menu's "See what mochi saved" and "Clear what mochi saved" (its test data), each saying what it means. */
export function SavedItems({ botName, onLook, onReset }: { botName: string; onLook: () => void; onReset: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  return (
    <>
      <DropdownMenuItem onSelect={onLook} className="items-start gap-2.5">
        <Database aria-hidden className="mt-0.5" />
        <TwoLines name={translateMessage("See what {bot} saved", { bot: botName })} note={<T source={"Like scores or settings, from your tests"} />} />
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={onReset} className="items-start gap-2.5">
        <RotateCcw aria-hidden className="mt-0.5" />
        <TwoLines name={translateMessage("Clear what {bot} saved", { bot: botName })} note={<T source={"Only in this test. Messages stay."} />} />
      </DropdownMenuItem>
    </>
  );
}

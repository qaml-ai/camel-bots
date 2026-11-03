import { useI18n as useMessageTranslation } from "@/i18n";
import { Check, ChevronsUpDown, Hash, Loader2, Lock, RotateCw } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { chatsInDms, noServerHelp } from "@shared/no-server";
import type { Bot, Channel, Guild } from "@/api";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

import {T, useI18n} from "@/i18n";

/** How long a server's picture takes to fade in over its placeholder (its `duration-150`). */
const FADE_MS = 150;

/**
 * A server's picture, else its initials (also when the picture doesn't load). `className` sizes and shapes all of it:
 * a placeholder the same size while the picture comes (or while `loading`, before it's known whether there is one),
 * then the picture, fading in.
 */
export function GuildIcon({ guild, loading = false, className }: { guild: Pick<Guild, "name" | "iconUrl">; loading?: boolean; className?: string }) {
  const { t } = useI18n();
  // The picture that didn't load (gone from Discord since): its initials, till the server has another.
  const [broken, setBroken] = useState<string | null>(null);
  // The picture that has come (it fades in over its placeholder), and the one done fading (its placeholder gone).
  const [loaded, setLoaded] = useState<string | null>(null);
  const [settled, setSettled] = useState<string | null>(null);
  const img = useRef<HTMLImageElement>(null);
  const url = !loading && guild.iconUrl && guild.iconUrl !== broken ? guild.iconUrl : null;
  const shown = !!url && loaded === url;
  // One the browser already has shows at once, before it's painted: no placeholder, no fade.
  useLayoutEffect(() => {
    if (url && img.current?.complete && img.current.naturalWidth) {
      setLoaded(url);
      setSettled(url);
    }
  }, [url]);
  useEffect(() => {
    if (!shown || settled === url) return;
    const timer = setTimeout(() => setSettled(url), FADE_MS);
    return () => clearTimeout(timer);
  }, [shown, settled, url]);
  const box = cn("size-6 shrink-0 rounded-full", className);
  if (loading) return <Skeleton aria-hidden className={cn(box, "motion-reduce:animate-none")} />;
  if (url) {
    return (
      <span className={cn("relative block overflow-hidden", box)}>
        {/* Under the picture as it fades in, then gone (at once without motion). */}
        {settled !== url ? <Skeleton aria-hidden className={cn("absolute inset-0 rounded-none motion-reduce:animate-none", shown && "motion-reduce:invisible")} /> : null}
        <img
          ref={img}
          src={url}
          alt={t("")}
          onLoad={() => setLoaded(url)}
          onError={() => setBroken(url)}
          className={cn("relative block size-full object-cover opacity-0 transition-opacity duration-150 motion-reduce:transition-none", shown && "opacity-100")}
        />
      </span>
    );
  }
  const initials = guild.name.split(/\s+/).map((word) => word[0]).join("").slice(0, 2);
  return <span aria-hidden className={cn("grid place-items-center bg-[#5865f2] text-[10px] font-semibold text-white", box)}>{initials}</span>;
}

/**
 * In place of the server picker when the person manages no server (GET /api/guilds lists only those): who can add a
 * bot, what to do instead (src/shared/no-server.ts, which camel-builder is told too: for a bot that chats in DMs, that
 * it needs no server), and Check again, which asks for the list anew (`onCheck`, `checking` while it does). Asked again
 * and still none: it says so.
 */
export function NoServer({ bot, checking, onCheck }: { bot: Pick<Bot, "name" | "app" | "chatsInDms">; checking: boolean; onCheck: () => Promise<unknown> }) {
  const { t: translateMessage } = useMessageTranslation();
  const [checked, setChecked] = useState(false);
  return (
    <div className="rounded-xl border bg-muted/50 p-4 text-sm">
      <div className="space-y-2">
        {noServerHelp(bot.name, chatsInDms(bot)).map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5"
          disabled={checking}
          onClick={() => {
            setChecked(false);
            // Once answered: with a server now, this is gone, and the picker shows instead.
            void onCheck().then(() => setChecked(true));
          }}
        >
          {checking ? <Loader2 className="animate-spin" /> : <RotateCw />}
           <T source={"Check again"} /></Button>
        <span aria-live="polite" className="text-xs text-muted-foreground">{checked && !checking ? translateMessage("Still no server you can add it to.") : null}</span>
      </div>
    </div>
  );
}

export function GuildPicker({ guilds, loading, value, onChange }: { guilds: Guild[]; loading: boolean; value: Guild | null; onChange: (guild: Guild) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (loading) return <Skeleton className="h-11 w-full rounded-lg" />;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button id="pick-server" variant="outline" role="combobox" aria-expanded={open} className="h-11 w-full justify-between px-3 font-normal">
          {value ? (
            <span className="flex min-w-0 items-center gap-2"><GuildIcon guild={value} /><span className="truncate">{value.name}</span></span>
          ) : (
            <span className="text-muted-foreground"><T source={"Choose a server"} /></span>
          )}
          <ChevronsUpDown className="opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start">
        <Command>
          <CommandInput placeholder={t("Search servers")} />
          <CommandList>
            <CommandEmpty><T source={"No servers match."} /></CommandEmpty>
            <CommandGroup>
              {guilds.map((guild) => (
                <CommandItem
                  key={guild.id}
                  value={guild.name}
                  disabled={!guild.canManage}
                  onSelect={() => {
                    onChange(guild);
                    setOpen(false);
                  }}
                  className="gap-2 py-2"
                >
                  <GuildIcon guild={guild} />
                  <span className="flex-1 truncate">{guild.name}</span>
                  {!guild.canManage ? (
                    <span className="flex items-center gap-1 text-xs text-muted-foreground"><Lock className="size-3" /><T source={"Needs Manage Server"} /></span>
                  ) : !guild.botInstalled ? (
                    <span className="rounded-full bg-brand-soft px-2 py-0.5 text-xs font-medium text-brand"><T source={"Install"} /></span>
                  ) : null}
                  {value?.id === guild.id ? <Check className="size-4" /> : null}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Where a bot works in a server, as two radio cards (the create flow's app cards: discord/create/app-step.tsx): One
 * channel, which holds the channel picker (`children`) while it's picked, or All channels (`all`), every channel the app
 * can see there, new ones too. `allTaken`: it hears every channel there already, so All channels can't be picked.
 */
export function ChannelChoice({ all, allTaken, appName, guildName, labelledBy, onChoose, children }: {
  all: boolean;
  allTaken: boolean;
  appName: string;
  guildName: string;
  /** The id of the group's visible label. */
  labelledBy: string;
  onChoose: (all: boolean) => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const group = useRef<HTMLDivElement>(null);
  const options = [
    { all: false, title: t("One channel"), line: t("It reads messages and answers there."), disabled: false },
    { all: true, title: t("All channels"), line: allTaken ? t("It's in every channel here already.") : t("Every channel {value1} can see in {value2}, new ones too.", { value1: appName, value2: guildName }), disabled: allTaken },
  ];
  // One Tab stop, the picked card; arrows pick the next card that can be picked, as a radio group's do.
  const arrows = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const delta = ({ ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 } as Record<string, number>)[event.key];
    if (!delta) return;
    event.preventDefault();
    let at = index;
    do at = (at + delta + options.length) % options.length;
    while (options[at].disabled && at !== index);
    if (at === index) return;
    onChoose(options[at].all);
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[at]?.focus();
  };
  return (
    <div ref={group} role="radiogroup" aria-labelledby={labelledBy} className="grid gap-3 max-md:gap-2">
      {options.map((option, index) => {
        const on = all === option.all;
        return (
          <div
            key={String(option.all)}
            className={cn(
              "relative rounded-xl border border-input bg-card px-4 py-3.5 transition-[border-color,box-shadow] duration-150 has-[[role=radio]:focus-visible]:outline-2 has-[[role=radio]:focus-visible]:outline-offset-3 has-[[role=radio]:focus-visible]:outline-ring max-md:px-3.5 max-md:py-3",
              option.disabled ? "opacity-55" : "hover:border-[#4a4b53]",
              on && "border-brand shadow-[0_0_0_1px_var(--brand)] hover:border-brand",
            )}
          >
            {/* Its ::after covers the card, so a click anywhere on it picks it; the picker sits above that. */}
            <button
              type="button"
              role="radio"
              aria-checked={on}
              aria-disabled={option.disabled || undefined}
              tabIndex={on ? 0 : -1}
              onClick={() => !option.disabled && onChoose(option.all)}
              onKeyDown={(event) => arrows(event, index)}
              className={cn("flex w-full items-start gap-3 text-left outline-none after:absolute after:inset-0 after:rounded-xl after:content-['']", option.disabled ? "cursor-default" : "cursor-pointer")}
            >
              <span
                aria-hidden
                className={cn(
                  "relative mt-px size-5 flex-none rounded-full border-2 border-[#5c5e66] transition-colors after:absolute after:inset-[3px] after:scale-0 after:rounded-full after:bg-brand after:transition-transform after:content-['']",
                  on && "border-brand after:scale-100",
                )}
              />
              <span className="grid min-w-0 gap-1">
                <strong className="text-[15px] font-semibold text-dc-strong">{option.title}</strong>
                <span className="text-[13.5px] text-muted-foreground">{option.line}</span>
              </span>
            </button>
            {on && !option.all ? <div className="relative mt-3 ml-8">{children}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

/**
 * A server's channels to pick one of, by category: the One channel card's picker in Add to Discord. `taken`: channels
 * it's in already, which can't be picked.
 */
export function ChannelPicker({ channels, value, taken, onChange }: { channels: Channel[]; value: Channel | null; taken: Set<string>; onChange: (channel: Channel) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const groups = new Map<string, Channel[]>();
  for (const channel of channels) {
    const key = channel.category ?? "Channels";
    groups.set(key, [...(groups.get(key) ?? []), channel]);
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button id="pick-channel" variant="outline" role="combobox" aria-label={t("Channel")} aria-expanded={open} className="h-11 w-full justify-between px-3 font-normal">
          {value ? (
            <span className="flex items-center gap-1.5"><Hash className="size-4 text-muted-foreground" />{value.name}</span>
          ) : (
            <span className="text-muted-foreground"><T source={"Choose a channel"} /></span>
          )}
          <ChevronsUpDown className="opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start">
        <Command>
          <CommandInput placeholder={t("Search channels")} />
          <CommandList>
            <CommandEmpty><T source={"No channels match."} /></CommandEmpty>
            {[...groups].map(([group, items]) => (
              <CommandGroup key={group} heading={group}>
                {items.map((channel) => (
                  <CommandItem
                    key={channel.id}
                    value={`${channel.name} ${channel.id}`}
                    disabled={taken.has(channel.id)}
                    onSelect={() => {
                      onChange(channel);
                      setOpen(false);
                    }}
                  >
                    <Hash className="text-muted-foreground" />
                    <span className="flex-1">{channel.name}</span>
                    {taken.has(channel.id) ? <span className="text-xs text-muted-foreground"><T source={"Already here"} /></span> : null}
                    {value?.id === channel.id ? <Check className="size-4" /> : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

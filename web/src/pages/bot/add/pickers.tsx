import { useI18n as useMessageTranslation } from "@/i18n";
import { Check, ChevronsUpDown, Hash, Layers, Loader2, Lock, RotateCw } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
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
           <T source={"Check again"} /> </Button>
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
 * A server's channels to pick one of, and first (with `onAll`) All channels: every channel the app can view there, new
 * ones too (`all`: picked; `allTaken`: it hears every channel there already).
 */
export function ChannelPicker({ channels, loading, value, taken, onChange, all = false, allTaken = false, onAll }: {
  channels: Channel[]; loading: boolean; value: Channel | null; taken: Set<string>; onChange: (channel: Channel) => void;
  all?: boolean; allTaken?: boolean; onAll?: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (loading) return <Skeleton className="h-11 w-full rounded-lg" />;
  const groups = new Map<string, Channel[]>();
  for (const channel of channels) {
    const key = channel.category ?? "Channels";
    groups.set(key, [...(groups.get(key) ?? []), channel]);
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button id="pick-channel" variant="outline" role="combobox" aria-expanded={open} className="h-11 w-full justify-between px-3 font-normal">
          {all ? (
            <span className="flex items-center gap-1.5"><Layers className="size-4 text-muted-foreground" /><T source={"All channels"} /></span>
          ) : value ? (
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
            {onAll ? (
              <CommandGroup heading="Every channel">
                <CommandItem
                  value="All channels every"
                  disabled={allTaken}
                  onSelect={() => {
                    onAll();
                    setOpen(false);
                  }}
                >
                  <Layers className="text-muted-foreground" />
                  <span className="flex-1"><T source={"All channels"} /></span>
                  {allTaken ? <span className="text-xs text-muted-foreground"><T source={"Already here"} /></span> : <span className="text-xs text-muted-foreground"><T source={"New ones too"} /></span>}
                  {all ? <Check className="size-4" /> : null}
                </CommandItem>
              </CommandGroup>
            ) : null}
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

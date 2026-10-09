import { Check, ChevronsUpDown, Hash, Lock } from "lucide-react";
import { useState } from "react";
import type { Channel, Guild } from "@/api";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/** A server's picture, else its initials (also when the picture doesn't load). `className` sizes and shapes either. */
export function GuildIcon({ guild, className }: { guild: Pick<Guild, "name" | "iconUrl">; className?: string }) {
  // The picture that didn't load (gone from Discord since): its initials, till the server has another.
  const [broken, setBroken] = useState<string | null>(null);
  const url = guild.iconUrl;
  if (url && url !== broken) return <img src={url} alt="" onError={() => setBroken(url)} className={cn("size-6 shrink-0 rounded-full", className)} />;
  const initials = guild.name.split(/\s+/).map((word) => word[0]).join("").slice(0, 2);
  return <span aria-hidden className={cn("grid size-6 shrink-0 place-items-center rounded-full bg-[#5865f2] text-[10px] font-semibold text-white", className)}>{initials}</span>;
}

export function GuildPicker({ guilds, loading, value, onChange }: { guilds: Guild[]; loading: boolean; value: Guild | null; onChange: (guild: Guild) => void }) {
  const [open, setOpen] = useState(false);
  if (loading) return <Skeleton className="h-11 w-full rounded-lg" />;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button id="pick-server" variant="outline" role="combobox" aria-expanded={open} className="h-11 w-full justify-between px-3 font-normal">
          {value ? (
            <span className="flex min-w-0 items-center gap-2"><GuildIcon guild={value} /><span className="truncate">{value.name}</span></span>
          ) : (
            <span className="text-muted-foreground">Choose a server</span>
          )}
          <ChevronsUpDown className="opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start">
        <Command>
          <CommandInput placeholder="Search servers" />
          <CommandList>
            <CommandEmpty>No servers match.</CommandEmpty>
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
                    <span className="flex items-center gap-1 text-xs text-muted-foreground"><Lock className="size-3" />Needs Manage Server</span>
                  ) : !guild.botInstalled ? (
                    <span className="rounded-full bg-brand-soft px-2 py-0.5 text-xs font-medium text-brand">Install</span>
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

export function ChannelPicker({ channels, loading, value, taken, onChange }: { channels: Channel[]; loading: boolean; value: Channel | null; taken: Set<string>; onChange: (channel: Channel) => void }) {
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
          {value ? (
            <span className="flex items-center gap-1.5"><Hash className="size-4 text-muted-foreground" />{value.name}</span>
          ) : (
            <span className="text-muted-foreground">Choose a channel</span>
          )}
          <ChevronsUpDown className="opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start">
        <Command>
          <CommandInput placeholder="Search channels" />
          <CommandList>
            <CommandEmpty>No channels match.</CommandEmpty>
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
                    {taken.has(channel.id) ? <span className="text-xs text-muted-foreground">Already here</span> : null}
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

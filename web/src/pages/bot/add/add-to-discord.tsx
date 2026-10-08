import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { api, ApiError, type Bot, type Channel, type Guild } from "@/api";
import { errorText, keys, storeBot, useChannels, useGuilds } from "@/api/queries";
import { BotAvatar } from "@/components/bot-avatar";
import { DiscordIcon } from "@/components/discord-icon";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { usePending } from "../use-publish";
import { ChannelPicker, GuildPicker } from "./pickers";
import { Success } from "./success";

/** What Discord's install page sent back: the server it was added to, or why it wasn't. */
export type Returned = { guildId: string } | { error: string } | null;

/** Pick a server, pick a channel, confirm: releases the newest version and binds it in one go. */
export function AddToDiscord({ bot, open, returned, onOpenChange, onDashboard }: {
  bot: Bot;
  open: boolean;
  returned: Returned;
  onOpenChange: (open: boolean) => void;
  onDashboard: () => void;
}) {
  const guilds = useGuilds(open);
  const [guild, setGuild] = useState<Guild | null>(null);
  const [channel, setChannel] = useState<Channel | null>(null);
  const [done, setDone] = useState<{ guild: Guild; channel: Channel } | null>(null);
  const channels = useChannels(guild?.botInstalled ? guild.id : null);
  const pending = usePending(bot);
  const client = useQueryClient();

  // Back from installing the app: that server is picked already.
  const installedIn = returned && "guildId" in returned ? returned.guildId : null;
  useEffect(() => {
    if (open && installedIn && !guild && guilds.data) setGuild(guilds.data.find((candidate) => candidate.id === installedIn) ?? null);
  }, [open, installedIn, guild, guilds.data]);
  useEffect(() => {
    if (!open) {
      setDone(null);
      setChannel(null);
    }
  }, [open]);

  const install = useMutation({
    mutationFn: (target: Guild) => api.installUrl(bot.id, target.id),
    onSuccess: (url) => window.location.assign(url),
    onError: (error) => toast.error(errorText(error)),
  });
  const confirm = useMutation({
    mutationFn: async ({ guild, channel }: { guild: Guild; channel: Channel }) => {
      // Release the draft when nothing is released yet, or when it isn't in Discord and the draft moved on; adding a
      // channel to a live bot changes nothing else.
      if (bot.releasedVersion === null || (!bot.bindings.length && pending !== 0)) await api.release(bot.id);
      return api.bind(bot.id, guild.id, channel.id);
    },
    onSuccess: (next, picked) => {
      storeBot(client, next);
      void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
      setDone(picked);
    },
    onError: (error) => {
      // The app left that server since the list was loaded: show its Install button again.
      if (error instanceof ApiError && error.code === "app_not_installed") void client.invalidateQueries({ queryKey: keys.guilds });
      toast.error(errorText(error));
    },
  });

  const taken = new Set(bot.bindings.map((binding) => binding.channelId));
  const ready = guild?.botInstalled && channel;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        {done ? (
          <Success bot={bot} guild={done.guild} channel={done.channel} onClose={() => onOpenChange(false)} onDashboard={onDashboard} />
        ) : (
          <>
            <DialogHeader>
              <div className="mb-2 flex items-center gap-2">
                <BotAvatar emoji={bot.avatarEmoji} size="sm" />
                <DiscordIcon className="size-5 text-[#5865f2]" />
              </div>
              <DialogTitle>{bot.bindings.length ? `Add ${bot.name} to another channel` : `Add ${bot.name} to Discord`}</DialogTitle>
              <DialogDescription>Pick where it should live. You can add more channels later.</DialogDescription>
            </DialogHeader>
            {returned && "error" in returned ? (
              <p role="alert" className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-sm">
                Adding camel bots to that server didn't finish: {returned.error}. Pick the server and try again.
              </p>
            ) : null}
            {installedIn && guild?.id === installedIn && guild.botInstalled ? (
              <p role="status" className="rounded-xl border border-success/30 bg-success/10 px-3 py-2.5 text-sm">
                camel bots is in <strong>{guild.name}</strong> now. Pick a channel for {bot.name}.
              </p>
            ) : null}
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="pick-server" className="text-sm font-medium">Server</label>
                <GuildPicker guilds={guilds.data ?? []} loading={guilds.isPending} value={guild} onChange={(next) => { setGuild(next); setChannel(null); }} />
              </div>
              {guild && !guild.botInstalled ? (
                <div className="rounded-xl border bg-muted/50 p-4 text-sm">
                  <p>camel bots isn't in <strong>{guild.name}</strong> yet. Discord will ask you to approve it, then bring you right back.</p>
                  <Button className="mt-3 w-full gap-2 bg-[#5865f2] text-white hover:bg-[#4752c4]" onClick={() => install.mutate(guild)} disabled={install.isPending}>
                    {install.isPending ? <Loader2 className="animate-spin" /> : <ExternalLink />}
                    Install in {guild.name}
                  </Button>
                </div>
              ) : null}
              {guild?.botInstalled ? (
                <div className="space-y-1.5">
                  <label htmlFor="pick-channel" className="text-sm font-medium">Channel</label>
                  <ChannelPicker channels={channels.data ?? []} loading={channels.isPending} value={channel} taken={taken} onChange={setChannel} />
                  <p className="text-xs text-muted-foreground">{bot.name} reads messages there and answers its commands.</p>
                </div>
              ) : null}
            </div>
            <Button
              size="lg"
              disabled={!ready || confirm.isPending}
              onClick={() => ready && confirm.mutate({ guild, channel })}
              className="mt-2 w-full gap-2 bg-brand text-brand-foreground hover:bg-brand/90"
            >
              {confirm.isPending ? <Loader2 className="animate-spin" /> : null}
              {channel ? `Add ${bot.name} to #${channel.name}` : `Add ${bot.name}`}
            </Button>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

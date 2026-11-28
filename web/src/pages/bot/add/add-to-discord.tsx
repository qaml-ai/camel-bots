import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Loader2, RotateCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { api, ApiError, type Bot, type Channel, type Guild } from "@/api";
import { errorText, keys, storeBot, useApp, useAppGuilds, useChannels, useGuilds, useNextSteps } from "@/api/queries";
import { BotAvatar } from "@/components/bot-avatar";
import { DiscordIcon } from "@/components/discord-icon";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { ALL_CHANNELS, allChannelsWarning } from "@/lib/binding";
import { WAIT_MS } from "@/lib/bot-problem";
import { lastPlace, rememberPlace, suggestChannel } from "@/lib/last-place";
import { cn } from "@/lib/utils";
import { usePending } from "../use-publish";
import type { TestSetting } from "@shared/bot-config";
import { copiedWords, useInstallOffer, useReleaseAndCopy, useTestSettingsOffer } from "@/pages/discord/bot/test-settings";
import { appJoined } from "./app-joined";
import { ChannelChoice, ChannelPicker, GuildIcon, GuildPicker, NoServer } from "./pickers";
import { Success } from "./success";

import { T } from "@/i18n";

/**
 * What Discord's install screen sent back: the channel the bot was added to (ALL_CHANNELS: every channel of that
 * server); or the server the app was added to, to pick the bot's channel there (`suggest`: its system channel; `error`:
 * why the bot isn't in a channel there yet, when that failed); or why nothing happened.
 */
export type Returned = { added: { guildId: string; channelId: string } } | { guildId: string; suggest?: string; error?: string } | { error: string } | null;

/**
 * Pick a server, then where it works there, one of two cards: One channel (and which) or All channels (every one the
 * app can view there, new ones too, after a warning of what that reads and costs); confirm: releases the newest version
 * and binds it in one go. Back from Discord's screen (which picks only the server), the server shows with its picture
 * and a way to add it to another, and a channel is picked already (named after the bot, the last used, #general, the
 * server's system channel, else the first): one click adds it. A voice bot whose code reads no channel starts on All
 * channels: it needs no text channel.
 *
 * Under its own Discord app, Discord's screen opens beside this and comes back to nothing, so this watches for the app
 * to join a server it wasn't in when this opened (`appJoined`), on whichever link it was added with, and moves on to
 * that server's channel. `invited`: opened by following its invite link (Settings), which starts on no server.
 */
export function AddToDiscord({ bot, open, invited = false, returned, onOpenChange, onDashboard }: {
  bot: Bot;
  open: boolean;
  invited?: boolean;
  returned: Returned;
  onOpenChange: (open: boolean) => void;
  onDashboard: () => void;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const shared = useGuilds(open);
  const [picked, setGuild] = useState<Guild | null>(null);
  // The channel picked under One channel; it stays while All channels is picked, to go back to.
  const [channel, setChannel] = useState<Channel | null>(null);
  const [all, setAll] = useState(false);
  // One channel or All channels picked by the person: the defaults (below) don't come back over it.
  const [chose, setChose] = useState(false);
  // Back to the defaults (another server, closed), or a default's own pick.
  const pick = (next: Channel | null, every = false) => {
    setChannel(next);
    setAll(every);
    setChose(false);
  };
  // The person's pick: One channel (with the channel picked in its picker) or All channels.
  const choose = (every: boolean, next?: Channel) => {
    if (next) setChannel(next);
    setAll(every);
    setChose(true);
  };
  // Where it was added: a channel, or (null) every channel.
  const [done, setDone] = useState<{ guild: Guild; channel: Channel | null } | null>(null);
  // Where the app was just seen to join: that server's channel is the next step.
  const [joined, setJoined] = useState<string | null>(null);
  // Back from installing the app: that server is picked already.
  const installedIn = returned && "guildId" in returned ? returned.guildId : null;
  // Back from Discord's screen with the bot in a channel.
  const added = returned && "added" in returned ? returned.added : null;
  // Under its own Discord app, "installed" means that app's bot is in the server, as Discord says now. Until the app
  // is in the server picked (or a server, with none picked), ask again every few seconds, for a few minutes from when
  // this tab was last come back to. A tab out of sight asks nothing, and each ask is a call to Discord.
  const own = useApp(open && bot.app ? bot.app.id : null);
  const watching = open && bot.app?.status === "ready" && !done && !joined && !installedIn && !added;
  const [since, setSince] = useState(0);
  // Asked again as this opens (`fresh`): which servers it's in already is Discord's answer from then (below).
  const ownGuilds = useAppGuilds(open && bot.app ? bot.app.id : null, (servers) => watching && Date.now() - since < WAIT_MS && !(picked && servers?.includes(picked.id)), true);
  const appName = bot.app?.name ?? "camel bots";
  const adjust = (guild: Guild): Guild => (bot.app ? { ...guild, botInstalled: !!ownGuilds.data?.some((entry) => entry.id === guild.id) } : guild);
  const guilds = { data: shared.data?.map(adjust), isPending: shared.isPending || (!!bot.app && ownGuilds.isPending) };
  // They manage no server (the list has only those): nowhere to add it, so the help and Check again instead of a picker.
  const noServers = !!shared.data && !shared.data.some((entry) => entry.canManage);
  // As the list says now (it changes when the app joins or leaves), not as it was when picked.
  const guild = picked && (guilds.data?.find((entry) => entry.id === picked.id) ?? adjust(picked));
  const channels = useChannels(guild?.botInstalled ? guild.id : null, bot.app ? bot.id : undefined);
  const pending = usePending(bot);
  const steps = useNextSteps(bot.id, open);
  const voiceOnly = steps.data?.needsChannel === false;
  const client = useQueryClient();
  // The app left that server since the list was loaded: fetch the list again, which shows its Install button.
  const gone = channels.error instanceof ApiError && channels.error.code === "app_not_installed";
  useEffect(() => {
    if (gone) void client.invalidateQueries({ queryKey: bot.app ? keys.appGuilds(bot.app.id) : keys.guilds });
  }, [gone, client, bot.app]);

  useEffect(() => {
    if (!watching) return;
    setSince(Date.now());
    const back = () => {
      if (document.visibilityState !== "visible") return;
      setSince(Date.now());
      void ownGuilds.refetch();
    };
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, [watching, ownGuilds.refetch]);
  // Asked for a few minutes with no join: it stops asking, so the wait says Check again instead of spinning on.
  const [stopped, setStopped] = useState(false);
  useEffect(() => {
    setStopped(false);
    if (!watching || !since) return;
    const timer = setTimeout(() => setStopped(true), since + WAIT_MS - Date.now());
    return () => clearTimeout(timer);
  }, [watching, since]);
  const checkAgain = () => {
    setSince(Date.now());
    void ownGuilds.refetch();
  };
  // The servers it was in as this opened, once Discord has said (what a cache knew could be old). A server it's in
  // already never counts as just joined. The bot page's own list isn't asked for again in its first 15 seconds, so
  // without `fresh` a server the app joined in those seconds, before this opened, looked just joined: this moved on
  // to it.
  const before = useRef<Set<string> | null>(null);
  // Servers it joined that aren't in the list of those they manage, whose list was fetched again for them.
  const asked = useRef(new Set<string>());
  const servers = ownGuilds.data?.map((entry) => entry.id);
  const settled = !!servers && !ownGuilds.isFetching;
  useEffect(() => {
    if (!open || !bot.app) before.current = null;
    else if (settled && !before.current) before.current = new Set(servers);
  }, [open, bot.app, settled]);
  // Not once they picked a server it was in: that's what they're adding it to.
  const arrival = watching && !picked?.botInstalled ? appJoined(before.current, servers, shared.data, picked?.id) : { guild: null, unlisted: [] };
  const unlisted = arrival.unlisted.filter((id) => !asked.current.has(id)).join();
  // A server made just for this (or someone else's, who was given the link: not theirs to pick a channel in).
  useEffect(() => {
    if (!unlisted) return;
    unlisted.split(",").forEach((id) => asked.current.add(id));
    void client.invalidateQueries({ queryKey: keys.guilds, exact: true });
  }, [unlisted, client]);
  const moveTo = arrival.guild ? guilds.data?.find((candidate) => candidate.id === arrival.guild) : undefined;
  useEffect(() => {
    if (!moveTo) return;
    setJoined(moveTo.id);
    setGuild(moveTo);
    pick(null);
  }, [moveTo?.id]);

  // Else the server last used, when it's in the list. Not when following the invite link: that adds it somewhere new.
  const system = returned && "suggest" in returned ? (returned.suggest ?? null) : null;
  // Read as it opens: a bot added since the page loaded counts.
  const last = useMemo(() => (open && !invited ? lastPlace() : null), [open, invited]);
  const startOn = installedIn ?? last?.guildId ?? null;
  useEffect(() => {
    if (open && startOn && !picked && guilds.data) setGuild(guilds.data.find((candidate) => candidate.id === startOn) ?? null);
  }, [open, startOn, picked, guilds.data]);
  useEffect(() => {
    if (!open) {
      setDone(null);
      setJoined(null);
      pick(null);
    }
  }, [open]);
  // Back from Discord's screen with the bot in a channel: say so, as a confirm here would.
  useEffect(() => {
    if (!open || !added || done) return;
    const every = added.channelId === ALL_CHANNELS;
    const binding = bot.bindings.find((entry) => (every ? entry.guildId === added.guildId && entry.allChannels : entry.channelId === added.channelId));
    if (!binding) return;
    if (binding.channelId) rememberPlace({ guildId: added.guildId, channelId: binding.channelId });
    setDone({
      guild: { id: binding.guildId, name: binding.guildName ?? "your server", iconUrl: shared.data?.find((entry) => entry.id === binding.guildId)?.iconUrl ?? null, canManage: true, botInstalled: true },
      channel: binding.channelId ? { id: binding.channelId, name: binding.channelName ?? "your channel", category: null } : null,
    });
  }, [open, added, done, bot.bindings, shared.data]);
  // It hears every channel of that server already: every channel there is taken.
  // Every channel by its owner: every channel there is taken. The install's (a voice bot's, `auto`), or its own app's
  // joining the server (`joined`), takes none: a channel picked takes its place.
  const allHere = !!guild && bot.bindings.some((binding) => binding.guildId === guild.id && binding.allChannels && !binding.auto && !binding.joined);
  const autoHere = !!guild && bot.bindings.some((binding) => binding.guildId === guild.id && binding.auto);
  const taken = new Set([
    ...bot.bindings.flatMap((binding) => (binding.channelId ? [binding.channelId] : [])),
    ...(allHere ? (channels.data ?? []).map((entry) => entry.id) : []),
  ]);
  // A channel to start with, once the server's channels are in: one named after the bot, the last one used, #general,
  // its system channel; back from installing there, else the first. A voice bot that reads no channel: All channels,
  // and a channel suggested once the person picks One channel instead.
  const fresh = !!guild && (guild.id === installedIn || guild.id === joined);
  const startAll = voiceOnly && !allHere && !autoHere && !chose && !channel && !all && !!channels.data;
  const suggested = channels.data && !channel && !all && (!voiceOnly || autoHere || chose) ? suggestChannel(channels.data, bot.name, taken, last, { system: fresh ? system : null, fallback: fresh }) : null;
  useEffect(() => {
    if (suggested) setChannel(suggested);
  }, [suggested]);
  useEffect(() => {
    if (startAll) pick(null, true);
  }, [startAll]);

  // Every link to Discord's screen that may publish it there asks first, when there's something to offer
  // (test-settings.tsx, `useInstallOffer`), and carries what was chosen.
  const installOffer = useInstallOffer(bot);
  const toDiscord = (go: (testSettings: string[]) => Promise<unknown>) =>
    installOffer.open({ title: translateMessage("Add {name} to Discord?", { name: bot.name }), action: translateMessage("Add to Discord"), go });
  // Wrong server: Discord's screen again, with nothing preselected.
  const elsewhere = useMutation({
    mutationFn: (testSettings: string[] = []) => api.installUrl(bot.id, undefined, testSettings.length ? testSettings : undefined),
    onSuccess: (url) => window.location.assign(url),
    onError: (error) => toast.error(errorText(error)),
  });
  const canGoElsewhere = !bot.app || !!bot.app.oneScreenInstall;
  const install = useMutation({
    // Its own app's link adds the app alone (no publish), so it carries nothing.
    mutationFn: async ({ target, testSettings = [] }: { target: Guild; testSettings?: string[] }) =>
      (own.data ? api.appInstallUrl(own.data, target.id) : api.installUrl(bot.id, target.id, testSettings.length ? testSettings : undefined)),
    // The shared app's install comes back here through its redirect; an own app's opens beside this, which watches for it
    // from now (not from when this opened).
    onSuccess: (url) => {
      if (!bot.app) return window.location.assign(url);
      window.open(url, "_blank", "noopener");
      setSince(Date.now());
    },
    onError: (error) => toast.error(errorText(error)),
  });
  // Adding it releases the draft when nothing is released yet, or when it isn't in Discord and the draft moved on;
  // adding a channel to a live bot changes nothing else. A release at its first publish with settings asks first which
  // test settings go live too, in a window over this one (test-settings.tsx), its button this one's words.
  const releases = bot.releasedVersion === null || (!bot.bindings.length && pending !== 0);
  const offer = useTestSettingsOffer(bot);
  const releaseAndCopy = useReleaseAndCopy();
  // Test settings this press made live, kept for the bind's error: they're live whether or not the bind goes.
  const copiedHere = useRef(0);
  const confirm = useMutation({
    mutationFn: async ({ guild, channel, copy = [] }: { guild: Guild; channel: Channel | null; copy?: TestSetting[] }) => {
      copiedHere.current = 0;
      const copied = releases ? (await releaseAndCopy(bot, copy)).copied : 0;
      copiedHere.current = copied;
      return { next: await api.bind(bot.id, guild.id, channel ? channel.id : ALL_CHANNELS), copied };
    },
    onSuccess: ({ next, copied }, picked) => {
      storeBot(client, next);
      void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
      if (picked.channel) rememberPlace({ guildId: picked.guild.id, channelId: picked.channel.id });
      setDone(picked);
      // Its success is a screen, not a toast: the copy's one toast (a refused copy's says so itself).
      if (copied) toast.success(copiedWords(copied), { id: `test-settings-${bot.id}` });
    },
    onError: (error) => {
      // It may have been published before the bind failed: read it again, so a second press neither asks nor copies
      // again.
      void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      // The app left that server since the list was loaded: show its Install button again.
      if (error instanceof ApiError && error.code === "app_not_installed") void client.invalidateQueries({ queryKey: bot.app ? keys.appGuilds(bot.app.id) : keys.guilds });
      // Published and copied, then the bind failed: the settings did go live, and its one toast says so too.
      toast.error(errorText(error), copiedHere.current ? { description: copiedWords(copiedHere.current) } : undefined);
    },
  });

  // The channel picked under One channel stays while All channels is picked, so which card counts.
  const ready = guild?.botInstalled && (all ? !allHere : channel);
  const addWords = all ? translateMessage("Add {value1} to all channels", { value1: bot.name }) : channel ? translateMessage("Add {value1} to #{value2}", { value1: bot.name, value2: channel.name }) : translateMessage("Add {value1}", { value1: bot.name });
  // The offer window's question, the same as its button's.
  const addQuestion = all ? translateMessage("Add {name} to all channels?", { name: bot.name }) : channel ? translateMessage("Add {name} to #{channel}?", { name: bot.name, channel: channel.name }) : translateMessage("Add {name}?", { name: bot.name });
  const problem = returned && "error" in returned ? returned.error : undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        {done ? (
          <Success
            bot={bot}
            // Its picture, once the servers' list is in (back from Discord, the bot can be in before it is).
            guild={done.guild.iconUrl ? done.guild : { ...done.guild, iconUrl: shared.data?.find((entry) => entry.id === done.guild.id)?.iconUrl ?? null }}
            channel={done.channel}
            steps={steps.data}
            onClose={() => onOpenChange(false)}
            onDashboard={onDashboard}
            onElsewhere={canGoElsewhere ? () => toDiscord((testSettings) => elsewhere.mutateAsync(testSettings)) : undefined}
          />
        ) : (
          <>
            <DialogHeader>
              <div className="mb-2 flex items-center gap-2">
                <BotAvatar emoji={bot.avatarEmoji} imageUrl={bot.app?.avatarUrl} size="sm" />
                <DiscordIcon className="size-5 text-[#5865f2]" />
              </div>
              <DialogTitle>{fresh && !problem ? translateMessage("Where should {value1} work?", { value1: bot.name }) : bot.bindings.length ? translateMessage("Add {value1} to another channel", { value1: bot.name }) : translateMessage("Add {value1} to Discord", { value1: bot.name })}</DialogTitle>
              <DialogDescription>
                {fresh && !problem && autoHere ? translateMessage("{value1} went in as a voice bot, reading no channel. Pick where it reads messages and answers now. You can add more channels later.", { value1: bot.name })
                  : fresh && !problem ? (voiceOnly ? translateMessage("Last step. It's a voice bot, so it needs no text channel: All channels is picked.") : translateMessage("Last step. You can change this later."))
                  : noServers ? translateMessage("You don't manage a Discord server yet.")
                  : translateMessage("Pick where it should live. You can add more channels later.")}
              </DialogDescription>
            </DialogHeader>
            {problem ? (
              <p role="alert" className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-sm">
                {installedIn
                  ? translateMessage("{value1} is in the server, but {value2} couldn't join that channel: {value3}. Pick a channel here.", { value1: appName, value2: bot.name, value3: problem.replace(/\.$/, "") })
                  : translateMessage("Adding {value1} didn't finish: {value2}. Try again.", { value1: bot.name, value2: problem.replace(/\.$/, "") })}
              </p>
            ) : null}
            {guild && fresh && !problem && guild.botInstalled ? (
              // Which server it went to, with its picture: two servers can have near-identical names.
              <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl border border-success/30 bg-success/10 px-3 py-2.5 text-sm">
                <GuildIcon guild={guild} className="size-9" />
                <span className="grid min-w-32 flex-1">
                  <span className="text-xs text-muted-foreground">{appName}  <T source={"is in"} /></span>
                  <strong className="truncate text-dc-strong">{guild.name}</strong>
                </span>
                {joined ? (
                  // It may have joined more than one: the others are in the list now, or show once picked.
                  <Button
                    variant="link"
                    size="sm"
                    className="h-auto px-0 text-xs"
                    onClick={() => {
                      before.current = new Set(servers);
                      setJoined(null);
                      setGuild(null);
                      pick(null);
                    }}
                  >
                     <T source={"Wrong server? Pick another"} /></Button>
                ) : canGoElsewhere ? (
                  <Button variant="link" size="sm" className="h-auto px-0 text-xs" disabled={elsewhere.isPending || installOffer.checking} onClick={() => toDiscord((testSettings) => elsewhere.mutateAsync(testSettings))}>
                     <T source={"Wrong server? Add it to another"} /></Button>
                ) : null}
              </div>
            ) : null}
            <div className="space-y-4">
              {guild && fresh && !problem && guild.botInstalled ? null : shared.isError ? (
                <ChannelsProblem text={errorText(shared.error)} retrying={shared.isFetching} onRetry={() => void shared.refetch()} />
              ) : noServers ? (
                <NoServer bot={bot} checking={shared.isFetching} onCheck={() => shared.refetch()} />
              ) : (
                <div className="space-y-1.5">
                  <label htmlFor="pick-server" className="text-sm font-medium"><T source={"Server"} /></label>
                  <GuildPicker guilds={guilds.data ?? []} loading={guilds.isPending} value={guild} onChange={(next) => { setGuild(next); pick(null); }} />
                </div>
              )}
              {guild && !guild.botInstalled ? (
                <div className="rounded-xl border bg-muted/50 p-4 text-sm">
                  <p>
                    {appName}  <T source={"isn't in"} /> <strong>{guild.name}</strong>  <T source={"yet."} />{" "}
                    {bot.app ? translateMessage("Discord opens in a new tab: approve it there, and this updates by itself.") : translateMessage("Discord will ask you to approve it, then bring you right back.")}
                  </p>
                  <Button className="mt-3 w-full gap-2 bg-[#5865f2] text-white hover:bg-[#4752c4]" onClick={() => (own.data ? install.mutate({ target: guild }) : toDiscord((testSettings) => install.mutateAsync({ target: guild, testSettings })))} disabled={install.isPending || installOffer.checking || (!!bot.app && !own.data)}>
                    {install.isPending || installOffer.checking ? <Loader2 className="animate-spin" /> : <ExternalLink />}
                    {bot.app ? translateMessage("Add {value1} to {value2}", { value1: appName, value2: guild.name }) : translateMessage("Install in {value1}", { value1: guild.name })}
                  </Button>
                  {bot.app && install.isSuccess ? (
                    <JoinWait className="mt-2" stopped={stopped} checking={ownGuilds.isFetching} onCheck={checkAgain}>
                      <T source={"Waiting for"} /> {appName}  <T source={"to join…"} />
                    </JoinWait>
                  ) : null}
                </div>
              ) : null}
              {invited && !guild && !noServers ? (
                <JoinWait stopped={stopped} checking={ownGuilds.isFetching} onCheck={checkAgain}>
                  <T source={"Waiting for"} /> {appName}  <T source={"to join a server…"} />
                </JoinWait>
              ) : null}
              {guild?.botInstalled ? (
                <div className="space-y-1.5">
                  <p id="pick-channel-label" className="text-sm font-medium"><T source={"Channel"} /></p>
                  {channels.isError ? (
                    <ChannelsProblem text={gone ? translateMessage("{value1} isn't in {value2} anymore. Add it again to pick a channel.", { value1: appName, value2: guild.name }) : errorText(channels.error)} retrying={channels.isFetching} onRetry={() => void channels.refetch()} />
                  ) : channels.data && !channels.data.length ? (
                    <ChannelsProblem
                      text={translateMessage("{value1} has no text channels {value2} can see. Create one (a bot is added to text channels; a voice bot joins voice channels with its /join command), or let {value3} view one, then try again.", { value1: guild.name, value2: appName, value3: appName })}
                      retrying={channels.isFetching}
                      onRetry={() => void channels.refetch()}
                    />
                  ) : channels.isPending ? (
                    // The cards once its channels are in, picked as they start (a voice bot's All channels, say).
                    <div className="grid gap-3 max-md:gap-2">
                      <Skeleton className="h-[133px] w-full rounded-xl max-md:h-[129px]" />
                      <Skeleton className="h-[97px] w-full rounded-xl max-md:h-[93px]" />
                    </div>
                  ) : (
                    <ChannelChoice all={all} allTaken={allHere} appName={appName} guildName={guild.name} labelledBy="pick-channel-label" onChoose={(every) => choose(every)}>
                      <ChannelPicker channels={channels.data ?? []} value={channel} taken={taken} onChange={(next) => choose(false, next)} />
                    </ChannelChoice>
                  )}
                  {all && voiceOnly ? (
                    <p role="note" className="rounded-xl border bg-muted/50 px-3 py-2.5 text-sm">
                      {bot.name}  <T source={"reads no channel's messages, so this costs nothing: its commands, like the one that brings it into a voice call, work in every channel of"} /> {guild.name}.
                    </p>
                  ) : all ? (
                    <p role="note" className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-sm">
                      {allChannelsWarning(bot.name, appName, guild.name)}  <T source={"It takes the place of the channels it's in there."} /></p>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    {all ? translateMessage("Private channels {value1} can't view stay unheard: to let it hear one, open", { value1: appName }) : translateMessage("{value1} reads messages there and answers its commands. Private channels {value2} can't view aren't listed: to add it to one, open", { value1: bot.name, value2: appName })}{" "}
                     <T source={"the channel's settings in Discord, then Permissions, and allow View Channel for"} /> {appName}.
                  </p>
                </div>
              ) : null}
            </div>
            {noServers ? null : (
              <Button
                size="lg"
                disabled={!ready || confirm.isPending || offer.checking}
                onClick={() => {
                  if (!ready) return;
                  const target = { guild, channel: all ? null : channel };
                  if (releases) offer.ask({ title: addQuestion, action: addWords, run: (copy) => confirm.mutateAsync({ ...target, copy }) });
                  else confirm.mutate(target);
                }}
                className="mt-2 w-full gap-2 bg-brand text-brand-foreground hover:bg-brand/90"
              >
                {confirm.isPending || offer.checking ? <Loader2 className="animate-spin" /> : null}
                {addWords}
              </Button>
            )}
            {offer.dialog}
            {installOffer.dialog}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Waiting for its app to join (`children`), or, once that stopped being asked, Check again. */
function JoinWait({ stopped, checking, onCheck, className, children }: { stopped: boolean; checking: boolean; onCheck: () => void; className?: string; children: ReactNode }) {
  return (
    <p aria-live="polite" className={cn("flex items-center justify-center gap-1.5 text-xs text-muted-foreground", className)}>
      {stopped ? (
        <>
          <T source={"Approved it in Discord?"} />
          <Button variant="link" size="sm" className="h-auto gap-1 px-0 text-xs" onClick={onCheck} disabled={checking}>
            {checking ? <Loader2 className="size-3 animate-spin" /> : null}
            <T source={"Check again"} />
          </Button>
        </>
      ) : (
        <>
          <Loader2 className="size-3 animate-spin" />
          {children}
        </>
      )}
    </p>
  );
}

/** Why there's no channel (or server) to pick, and Try again. */
function ChannelsProblem({ text, retrying, onRetry }: { text: string; retrying: boolean; onRetry: () => void }) {
  return (
    <div role="alert" className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-sm">
      <p>{text}</p>
      <Button variant="outline" size="sm" className="mt-2 gap-1.5" onClick={onRetry} disabled={retrying}>
        {retrying ? <Loader2 className="animate-spin" /> : <RotateCw />}
         <T source={"Try again"} /></Button>
    </div>
  );
}

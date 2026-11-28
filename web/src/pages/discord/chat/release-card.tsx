import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { LoaderCircle, Plug, Rocket } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { chatsInDms } from "@shared/no-server";
import { api, type Bot } from "@/api";
import { errorText, keys } from "@/api/queries";
import { picksHere } from "@/lib/errors";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { type Anchor, dismiss, dismissed as readDismissed, publishSummary, releaseCard } from "@/lib/release-cards";
import { toast } from "sonner";
import type { TestSetting } from "@shared/bot-config";
import { Dots } from "@/components/discord/dots";
import { changesQuery, copiedWords, OFFER_WAIT_MS, TestSettingsOffer, useReleaseAndCopy, useTicks } from "@/pages/discord/bot/test-settings";
import { BLURPLE, Embed, GREEN } from "./cards";

import { T, useI18n } from "@/i18n";

/** How long a card that sent the person to Discord's screen looks for the bot in a channel (it checks every few seconds). */
const WAIT_MS = 10 * 60_000;
const POLL_MS = 3_000;

/**
 * The app's card after a bot's newest save or release in the chat (lib/release-cards.ts): Publish vN while the saved
 * code is ahead of what's live, then Add to Discord while a released bot is in no channel. Not now closes it; each goes
 * once done.
 */
export function ReleaseCard({ bot, anchor }: { bot: Bot; anchor: Anchor }) {
  const [closed, setClosed] = useState(readDismissed);
  const card = releaseCard(bot, anchor, {
    publish: closed.publish.includes(anchor.part),
    install: closed.install.includes(bot.id),
  });
  const close = (kind: "publish" | "install", id: string) => {
    dismiss(kind, id);
    setClosed(readDismissed());
  };
  if (card === "publish") return <PublishCard bot={bot} onClose={() => close("publish", anchor.part)} />;
  if (card === "install") return <InstallCard bot={bot} onClose={() => close("install", bot.id)} />;
  return null;
}

const CHANGE = {
  added: "added",
  changed: "changed",
  removed: "removed",
} as const;

/** What a manifest's capabilities let a bot do, as the publish card says it. */
const CAPABILITY = {
  channels: "make and manage threads and channels (its servers are asked for Manage Channels and Manage Threads)",
  history: "read its channels' messages, older ones too",
  moderation: "kick, ban, time out and rename members (its servers are asked for Kick Members, Ban Members, Timeout Members and Manage Nicknames)",
  roles: "give, take and make roles, and change who may use the channels it made (its servers are asked for Manage Roles)",
  messages: "delete anyone's messages in its channels and DM its servers' members (its servers are asked for Manage Messages)",
  manageChannels: "edit, lock, hide, copy and delete any channel in its servers, and set anyone's permissions there (its servers are asked for Manage Channels and Manage Roles)",
  manageRoles: "edit and delete any role in its servers below its own, not only those it made (its servers are asked for Manage Roles)",
  reactions: "see reactions in its channels and on its messages",
  members: "see members join and leave its servers, and list them (Discord's Server Members intent)",
  presence: "see members' statuses and custom statuses, and when they change (Discord's Presence intent)",
  edits: "see messages edited and deleted in its channels",
  voice: "see who joins, leaves and moves between voice channels (without joining them itself)",
  boosts: "see its servers boosted",
  audit: "read its servers' audit logs and see new entries (its servers are asked for View Audit Log)",
  invites: "read its servers' invites and how often they were used (its servers are asked for Manage Server)",
  listen: "join voice calls with its /join and hear what people say there, as text (camel posts in the channel that it is transcribing; its servers are asked for Connect)",
  speak: "talk in the voice channels it joins, in a synthetic voice (camel posts there that it may speak; its servers are asked for Speak)",
  recordVoice: "record the voice calls it is in, as audio, when its code asks (camel posts in the channel when it starts and stops, and to people who join; asking the people recorded for consent is yours to do)",
  playAudio: "play audio (music, sounds) from URLs or files in the voice calls it talks in; only audio you have the rights to",
  joinServers: "ask people to authorize its own app, and add those who did to its servers (its servers are asked for Create Invite)",
  mentionEveryone: "ping @everyone and @here in its messages, 3 per channel an hour at most (its servers are asked for Mention Everyone)",
  mentionRoles: "ping the roles its messages mention",
  moveMembers: "move members between voice channels and disconnect them (its servers are asked for Move Members and Connect)",
  robloxRanks: "change people's ranks in Roblox groups, with the group's Open Cloud key from its secrets",
  erlcCommands: "run commands in its ER:LC private server (kicks and bans too), with the server's key from its secrets",
  manageExpressions: "make and delete its servers' emojis and stickers, anyone's (its servers are asked for Create Expressions and Manage Expressions)",
  pins: "pin and unpin messages in its channels (its servers are asked for Pin Messages)",
  scheduledEvents: "make scheduled events in its servers, and change and delete the ones it made (its servers are asked for Create Events)",
  manageEvents: "change and delete anyone's scheduled events in its servers (its servers are asked for Manage Events)",
} as const;

/** While the changes load: what's live, and nothing more. */
const NO_CHANGES = { files: [], commands: { added: [], removed: [] } };

/**
 * Publish vN: what the saved code changes since live for people using the bot (its files behind Details), and one
 * click to release it (the click is the approval).
 *
 * At its first publish with settings, the settings changed while testing are offered under it, none chosen: publishing
 * without choosing starts the live bot at its defaults, as ever. Those chosen are copied to the live bot once the
 * release is done, and a toast says how that went; the bot stays published either way (Configuration offers the rest
 * again).
 */
function PublishCard({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const client = useQueryClient();
  const changes = useQuery(changesQuery(bot));
  const offered = changes.data?.testSettings ?? [];
  // The bot's ticks (the live bar's window shares them). A newer read of the changes may offer fewer: only what is
  // still offered is copied.
  const [ticked] = useTicks(bot.id);
  const chosen = offered.filter((setting) => ticked.includes(setting.key));
  const releaseAndCopy = useReleaseAndCopy();
  const publish = useMutation({
    mutationFn: (copy: TestSetting[]) => releaseAndCopy(bot, copy),
    onSuccess: (done) => {
      void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      // Its one toast: the card has no other (a refused copy's says so itself).
      if (done.copied) toast.success(copiedWords(done.copied), { id: `test-settings-${bot.id}` });
    },
  });
  // Waiting to know what it publishes (a quick press must never pass the offer by), or publishing: Publish keeps its
  // fill and width, with dots for its words, and takes no press. Not now stays as it is meanwhile, and only takes no
  // press while it publishes. If the changes can't be read, or take longer than a press waits anywhere
  // (OFFER_WAIT_MS), it publishes as ever, with nothing offered (an offer that comes in later still shows).
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    setWaited(false);
    if (!changes.isPending) return;
    const timer = setTimeout(() => setWaited(true), OFFER_WAIT_MS);
    return () => clearTimeout(timer);
  }, [changes.isPending, bot.updatedAt]);
  const busy = publish.isPending || (changes.isPending && !waited);
  // Never published: no version number (a "version 2" of a bot nobody has seen live puzzles), and the title doesn't
  // change as the changes come in.
  const first = bot.releasedVersion === null;
  const [details, setDetails] = useState(false);
  const detailsId = useId();
  const next = changes.data?.nextVersion;
  const files = changes.data?.files ?? [];
  const capabilities = changes.data?.capabilities ?? [];
  const capabilityLabels = capabilities.map((capability) => t(CAPABILITY[capability.name]));
  const capabilityText = capabilityLabels.length < 2 ? capabilityLabels[0] : t("{items} and {last}", { items: capabilityLabels.slice(0, -1).join(", "), last: capabilityLabels[capabilityLabels.length - 1] });
  return (
    <section aria-label={translateMessage("Publish @{value1}", { value1: bot.name })} className="ml-[72px] pr-4 max-md:ml-4">
      <Embed accent={GREEN}>
        {/* The card's title, an embed's (16px), over its section's heading (14px). */}
        <p className="text-base font-semibold text-dc-strong">
          {first ? t("Publish @{name}?", { name: bot.name }) : t("Publish @{name}{version}?", { name: bot.name, version: next ? t(" as version {version}", { version: next }) : "" })}
        </p>
        <p className="text-[13px] text-muted-foreground">
          {translateText(publishSummary(bot, changes.data ?? NO_CHANGES))}
          {files.length ? (
            <>
              {" "}
              <button type="button" aria-expanded={details} aria-controls={details ? detailsId : undefined} onClick={() => setDetails(!details)} className="rounded-sm text-[13px] text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
                 <T source={"Details"} /></button>
            </>
          ) : null}
        </p>
        {details && files.length ? (
          <ul id={detailsId} className="rounded-md bg-muted px-2 py-1.5 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {files.map((file) => (
              <li key={file.path}>
                {file.path} {t(CHANGE[file.change])}
              </li>
            ))}
          </ul>
        ) : null}
        {capabilities.length ? (
          <p className="text-[13px] text-muted-foreground">
             <T source={"It asks Discord to let it"} />{" "}
            {capabilityText}
            {capabilities.some((capability) => capability.added) ? <strong className="font-semibold text-dc-strong">  <T source={"(new)"} /></strong> : null}
             <T source={". Publishing approves it."} /></p>
        ) : null}
        {/* Its own block under the summary: a short heading, a line under it, and the check boxes. */}
        {offered.length ? <TestSettingsOffer bot={bot} settings={offered} size="card" disabled={publish.isPending} /> : null}
        {publish.isError ? (
          <p role="alert" className="text-sm text-dc-red-text">
            {errorText(publish.error)}
          </p>
        ) : null}
        <div className={cn("mt-1 flex flex-wrap gap-2", offered.length && "mt-2")}>
          <Button variant="green" size="sm" className="relative px-3.5" aria-busy={busy || undefined} aria-disabled={busy || undefined} onClick={() => { if (!busy) publish.mutate(chosen); }}>
            <span className={cn("inline-flex items-center gap-1.5", busy && "opacity-0")}>
              <Rocket aria-hidden />
              {first || !next ? t("Publish") : t("Publish v{version}", { version: next })}
            </span>
            {busy ? <span className="absolute inset-0 grid place-items-center"><Dots /></span> : null}
          </Button>
          <Button variant="grey" size="sm" className="px-3.5" aria-disabled={publish.isPending || undefined} onClick={() => { if (!publish.isPending) onClose(); }}>
             <T source={"Not now"} /></Button>
        </div>
      </Embed>
    </section>
  );
}

/**
 * Add to a channel, once it's published and in no channel (it answers nobody until then): Discord's own screen, in a new
 * tab, picks the server (then the bot's page there picks the channel); this card looks for the bot there meanwhile, and goes once it's in one. A bot
 * under its own app without a client secret picks on its page instead, which invites the app.
 */
function InstallCard({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [since, setSince] = useState<number | null>(null);
  // Under its own app without a client secret, Discord's screen can't take it: its page invites the app and picks.
  const onPage = !!bot.app && !bot.app.oneScreenInstall;
  const pick = () => void navigate({ to: "/bots/$botId", params: { botId: bot.id }, search: { pick: "1" } });
  const open = useMutation({
    mutationFn: () => api.installUrl(bot.id),
    onSuccess: (url) => {
      window.open(url, "_blank", "noopener");
      setSince(Date.now());
    },
    onError: (error) => {
      if (picksHere(error)) pick();
    },
  });
  // Back from Discord's tab, or not: ask for the bot again every few seconds until it's in a channel.
  useEffect(() => {
    if (since === null) return;
    const timer = setInterval(() => {
      if (Date.now() - since > WAIT_MS) return setSince(null);
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [since, client, bot.id]);
  return (
    <section aria-label={translateMessage("Add @{value1} to Discord", { value1: bot.name })} className="ml-[72px] pr-4 max-md:ml-4">
      <Embed accent={BLURPLE}>
        <p className="text-base font-semibold text-dc-strong">@{bot.name}  <T source={"is published. Add it to a channel?"} /></p>
        <p className="text-[13px] text-muted-foreground">
          {chatsInDms(bot) ? t("You can talk to it in your Discord DMs with camelBot. In a server, it only answers in the channels it's added to.") : t("A bot only answers in the channels it's added to.")}{" "}
          {onPage ? t("Its page invites {app} to your server and picks the channel.", { app: bot.app!.name }) : t("Discord's own screen picks the server, in a new tab, then its page picks the channel.")}
        </p>
        {open.isError && !picksHere(open.error) ? (
          <p role="alert" className="text-sm text-dc-red-text">
            {errorText(open.error)}
          </p>
        ) : null}
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <Button variant="blurple" size="sm" className="px-3.5" disabled={open.isPending} onClick={() => (onPage ? pick() : open.mutate())}>
            <Plug aria-hidden />
             <T source={"Add to a channel"} /></Button>
          <Button variant="grey" size="sm" className="px-3.5" onClick={onClose}>
             <T source={"Not now"} /></Button>
          {since !== null ? (
            <span aria-live="polite" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
              <LoaderCircle aria-hidden className="size-3.5 animate-spin" />
               <T source={"Waiting for Discord…"} /></span>
          ) : null}
        </div>
      </Embed>
    </section>
  );
}

import { useI18n as useMessageTranslation } from "@/i18n";
import { useBlocker, useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, Coins, Info, Loader2, MessageSquare, Plug, Rocket } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import { chatsInDms } from "@shared/no-server";
import { BOT_PAGE_PLACES, botPagePlaceOf, type BotPageTab as Section } from "@shared/bot-page-places";
import { api, ApiError, collaborates, type Bot } from "@/api";
import { errorText, useBot, useCheck, useCreditsToday, useEvents, useMe, useVersions } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CommunityCard } from "@/components/discord/community-card";
import { BotUsageTile } from "@/components/discord/usage-card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tip, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { usesToday } from "@/lib/activity";
import { ALL_CHANNELS } from "@/lib/binding";
import { botProblem } from "@/lib/bot-problem";
import { statusLine } from "@/lib/status";
import { ago } from "@/lib/time";
import { picksHere } from "@/lib/errors";
import { faceOf } from "@/lib/rail";
import { botsUsage } from "@/lib/usage";
import { cn } from "@/lib/utils";
import { AddToDiscord, type Returned } from "../../bot/add/add-to-discord";
import { useLive } from "../../bot/dashboard/use-live";
import { usePending, usePublishDraft } from "../../bot/use-publish";
import { copiedWords, refusedToast, useInstallOffer, useOpenSettings } from "./test-settings";
import { buildInChat } from "../chat/chat-store";
import { ActivityPanel } from "./activity";
import type { Setup } from "./page/in-discord/logic";
import { PageTab } from "./page/page-tab";
import { UnsavedTabs, useUnsavedTabs } from "./unsaved-tabs";
import { ChannelsPanel } from "./channels";
import { BotProblems } from "./problems";
import { showRow, showUseRow } from "./invite-link";
import { finishedPlaceSearch, linkedPlaceOf } from "./search";
import { LinkedPlaceProvider, useLinkedPlace } from "./linked-place";
import { SECRETS_ROW_ID } from "./secrets";
import { SettingsPanel } from "./settings";
import { SharePanel } from "./share";
import { EditorsSection, sharingKey } from "./sharing";
import { SwitchAppDialog } from "./switch-app";
import { TransferHost, TransferNotice } from "./transfer";
import { useAppServers } from "./use-app-servers";
import { VersionsPanel } from "./versions";

import {T, useI18n} from "@/i18n";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** Replacing a row or window address with its tab must not move focus again. */
    botPlaceHandled?: boolean;
  }
}

/** The tab an address opens (`setup` opens the Dashboard's), or null when it names none (or none there is). */
const tabOf = (search: { open?: unknown; tab?: unknown; setup?: unknown }): Section | null => {
  const place = botPagePlaceOf(search);
  return place ? BOT_PAGE_PLACES[place].tab : null;
};
/** The line under its name that says how it's doing: where the focus goes when what had it is gone. */
const STATUS_LINE = "bot-status";
/** Discord's small grey count, as beside a list's name. */
const count = "h-4 min-w-4 rounded-full bg-dc-grey-hover px-1 text-center text-xs leading-4 font-bold text-dc-strong tabular-nums";

/**
 * A bot's page in the Discord-style UI (docs/discord-ui.md): the page is its dashboard, with no Build | Dashboard tabs.
 * Who it is and how it's doing, Build and Publish changes, what stops it answering (with the fix), its uses, and its
 * Activity, Versions, Dashboard, Channels, Share (its owner's), Settings and Editors.
 */
export function DiscordBotPage({ botId }: { botId: string }) {
  const bot = useBot(botId);
  const search = useSearch({ from: "/bots/$botId" });
  const handled = useLocation({ select: location => location.state.botPlaceHandled });
  const navigate = useNavigate({ from: "/bots/$botId" });
  const done = useCallback(() => {
    if (!search.open) return;
    void navigate({ search: finishedPlaceSearch, state: prev => ({ ...prev, botPlaceHandled: true }), replace: true, resetScroll: false });
  }, [search.open, navigate]);
  return <LinkedPlaceProvider key={botId} place={linkedPlaceOf(search, handled)} server={search.server} stop={search.stop} done={done} bot={bot.isPlaceholderData ? undefined : bot.data}>
    <BotContent bot={bot} />
  </LinkedPlaceProvider>;
}

function BotContent({ bot }: { bot: ReturnType<typeof useBot> }) {
  const { t: translateMessage } = useMessageTranslation();
  const navigate = useNavigate();
  // Keep the open setup sheet during a transient background check. Access errors still close the page.
  if (bot.isError && (!bot.data || (bot.error instanceof ApiError && bot.error.status < 500))) {
    const missing = bot.error instanceof ApiError && bot.error.status === 404;
    return (
      <div className="grid min-h-dvh place-items-center p-6 text-center">
        <div>
          <h1 className="text-lg font-semibold text-dc-strong">{missing ? translateMessage("This bot isn't here anymore") : translateMessage("We couldn't load this bot")}</h1>
          <Button className="mt-4" variant="grey" size="sm" onClick={() => (missing ? navigate({ to: "/" }) : bot.refetch())}>
            {missing ? translateMessage("Back to camel-builder") : translateMessage("Try again")}
          </Button>
        </div>
      </div>
    );
  }
  if (!bot.data)
    return (
      <div aria-busy="true" className="min-h-dvh">
        <div className="h-[52px] border-b" />
        <div className="mx-auto flex max-w-[860px] items-center gap-4 px-4 pt-4 sm:px-6 sm:pt-6">
          <Skeleton className="size-16 rounded-full" />
          <div className="grid flex-1 gap-2">
            <Skeleton className="h-7 w-40" />
            <Skeleton className="h-4 w-64" />
          </div>
        </div>
      </div>
    );
  // Its transfer's dialogs, for the notice, Settings' row, the Editors tab and a link's `?open=transfer` (transfer.tsx).
  // Closed with what opened them gone, the focus goes to the line that says how it's doing.
  return (
    <TransferHost key={bot.data.id} bot={bot.data} fallback={() => document.getElementById(STATUS_LINE)?.focus()}>
      <Page key={bot.data.id} bot={bot.data} loaded={!bot.isPlaceholderData} />
    </TransferHost>
  );
}

function Page({ bot, loaded }: { bot: Bot; loaded: boolean }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t, locale } = useI18n();
  useLive(bot.id);
  const search = useSearch({ from: "/bots/$botId" });
  const navigate = useNavigate({ from: "/bots/$botId" });
  // Activity's list (without what it ignored): the uses card counts it only from a server that doesn't count them itself.
  const events = useEvents(bot.id, { hideIgnored: true }).data?.items ?? [];
  const versionList = useVersions(bot.id);
  const versions = versionList.data ?? [];
  // Back from Discord's install screen: "Add to Discord" opens on what happened (in a channel; in a server, or with
  // what went wrong).
  const returned: Returned =
    search.added && search.guildId && (search.channelId || search.allChannels) ? { added: { guildId: search.guildId, channelId: search.channelId ?? ALL_CHANNELS } }
    : search.installed && search.guildId ? { guildId: search.guildId, ...(search.suggest ? { suggest: search.suggest } : {}), ...(search.installError ? { error: search.installError } : {}) }
    : search.installError ? { error: search.installError }
    : null;
  const [adding, setAdding] = useState(!!returned || !!search.pick);
  // Add to Discord opened by following the invite link (Share): it watches for the app to join a server.
  const [invited, setInvited] = useState(false);
  // Back from Discord's screen, where the install published it and copied the test settings its link carried (a bot
  // that needs no channel): how that went, said once (the server's `testSettings`: how many, or "failed").
  const openSettings = useOpenSettings();
  useEffect(() => {
    const copied = search.testSettings;
    if (copied === undefined) return;
    if (copied === "failed") refusedToast(bot.id, () => openSettings(bot.id));
    else if (Number(copied) > 0) toast.success(copiedWords(Number(copied)), { id: `test-settings-${bot.id}` });
    void navigate({ search: (prev) => ({ ...prev, testSettings: undefined }), replace: true });
  }, [search.testSettings, bot.id, navigate, openSettings]);
  // From a link that asks camel-builder about it (a hello's DM card): the chat, with the words in its box.
  useEffect(() => {
    if (search.ask === undefined) return;
    buildInChat({ id: bot.id, name: bot.name }, search.ask);
    void navigate({ to: "/", replace: true });
  }, [search.ask, bot.id, bot.name, navigate]);
  const [switching, setSwitching] = useState(false);
  const [setup, setSetup] = useState<Setup | null>(null);
  const named = tabOf(search);
  const [section, setSection] = useState<Section>(named ?? "activity");
  // A link to another tab followed while this page is open (`?tab=editors`) switches to it too. With unsaved edits
  // that would take them with it (the browser's back to such an address too), it is held back with the page's other
  // ways out (below), so the address never names a tab other than the one shown.
  useEffect(() => {
    if (named) setSection(named);
  }, [named]);
  const setupLink = useCallback((hasPages: boolean) => {
    if (hasPages && bot.app && !collaborates(bot)) setSetup({});
    void navigate({ search: prev => ({ ...prev, tab: "dashboard", setup: undefined }), state: prev => ({ ...prev, botPlaceHandled: true }), replace: true });
  }, [bot, navigate]);
  // A press on a tab that leaves the one the address names takes `tab` out of the address in the same step (no new
  // history entry). Left in, a link to that tab again (Channels' "Open Share") would lead to the address the
  // page is already at, and nothing would happen. With unsaved edits on the Settings tab the press is held back and
  // their unsaved changes bar shakes (unsaved-tabs.tsx): the tab it leaves would take them with it.
  const unsaved = useUnsavedTabs();
  // `now`: drawn at once, for what is done with the tab right after (a row to scroll to).
  const openTab = (next: Section, now = false) => {
    if (now) flushSync(() => setSection(next));
    else setSection(next);
    setSetup(null);
    if (search.open || (search.tab && named !== next)) {
      void navigate({ search: prev => ({ ...prev, tab: undefined, open: undefined, server: undefined, stop: undefined }), replace: true });
    }
  };
  const press = (next: Section) => unsaved.leave(() => openTab(next));
  // Leaving the page with them (the rail, the browser's back, a link elsewhere) is held back the same way: the bar
  // shakes and the page stays. A change of address that keeps the page (Settings over it) is not leaving, unless it
  // names another tab: the browser's back to `?tab=activity` would open it. Held back, the address stays as it is. A
  // reload or closing the tab can only be asked about the browser's way.
  useBlocker({
    shouldBlockFn: useCallback(({ current, next }: { current: { pathname: string }; next: { pathname: string; search: object } }) => {
      if (!unsaved.guard.unsaved()) return false;
      if (current.pathname === next.pathname) {
        const named = tabOf(next.search);
        if (named === null || named === section) return false;
      }
      unsaved.guard.ask();
      return true;
    }, [unsaved.guard, section]),
    enableBeforeUnload: useCallback(() => unsaved.guard.unsaved(), [unsaved.guard]),
  });
  // Its editors (the Editors tab's list): the tab counts them once anyone besides its owner has access.
  // Only a shared bot has editors (the bot itself says whether it's shared), so an unshared bot's page asks nothing more.
  const editors = useQuery({ queryKey: sharingKey(bot.id), queryFn: () => api.sharing(bot.id), refetchOnWindowFocus: true, enabled: !!bot.sharing }).data?.collaborators.length ?? 0;
  // Share's "Add to a server" (Camel's app) starts what the header's Add to Discord does.
  const addToDiscord = useAddToDiscord(bot, () => setAdding(true), unsaved.leave);
  const { servers, waiting, waitFor } = useAppServers(bot);
  const status = statusLine(bot, servers);
  // Where focus goes once a fix makes the last notice go: the line that now says how it's doing.
  const statusRef = useRef<HTMLParagraphElement>(null);
  const onFixed = useCallback(() => statusRef.current?.focus(), []);
  const uses = usesToday(bot, events);
  // AI-using bots share the pool status; every bot keeps its own use today.
  const me = useMe().data;
  const today = useCreditsToday(!!me?.credits).data;
  const usage = botsUsage(today, Date.now(), locale);
  const usesAi = bot.status !== "draft" && today?.bots.some(row => row.bot === bot.id && row.usesAi);
  const poolStatus = usage && usesAi && usage.state !== "free" ? usage : null;
  // Versions only matter from the second one. Share is its owner's: only they turn its link on, and an editor adds it
  // with the header's Add to Discord. A banned bot has no Share: nothing there works for it (adding, its links).
  const owner = !collaborates(bot);
  const sections: Array<[Section, string]> = [
    ["activity", "Activity"], ...(versions.length > 1 ? [["versions", "Versions"] as [Section, string]] : []), ["dashboard", "Dashboard"], ["channels", "Channels"],
    ...(owner && !bot.banned ? [["share", "Share"] as [Section, string]] : []), ["settings", "Settings"], ["editors", "Editors"],
  ];
  // Share's "Let people use {name}", from another tab: open it there, then scroll to the row and light it up. Held back
  // while the tab it leaves has unsaved edits (the Dashboard's "Open Share"), as a tab press is.
  const showShare = () => unsaved.leave(() => {
    openTab("share", true);
    showUseRow();
  });
  const shown = sections.some(([id]) => id === section) ? section : "activity";

  const selectedTab = useRef<HTMLButtonElement>(null);
  // With fewer than two versions the tab stays hidden. Its link lands on the selected fallback once the count is known.
  useLinkedPlace(section, {
    ready: section === shown || (section === "versions" && !versionList.isPending),
    open: () => selectedTab.current?.focus(),
  });

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-30 flex h-[52px] flex-none items-center gap-2.5 border-b bg-background pr-3 pl-4">
        <BotPicture {...faceOf(bot)} className="size-6 text-[24px]" />
        <h1 className="truncate text-base font-semibold text-dc-strong">{bot.name}</h1>
        <div className="flex-1" />
        <HeaderActions bot={bot} onPick={() => setAdding(true)} leave={unsaved.leave} />
      </header>
      {/* 16px from the edges on a phone, as Discord's own screens. */}
      <main className="mx-auto flex w-full max-w-[860px] flex-col gap-4 px-4 pt-4 pb-16 sm:px-6 sm:pt-6">
        <div className="flex flex-wrap items-center gap-4">
          {/* The bot keeps its picture and live status; the rail bolt owns the pool ring. */}
          <div className="relative size-16 flex-none">
            <BotPicture {...faceOf(bot)} className="size-16 text-[64px]" />
          </div>
          <div className="grid min-w-60 flex-1 gap-1">
            <h2 className="text-2xl font-bold text-dc-strong">{bot.name}</h2>
            {/* Each part wraps as a whole, spaced apart rather than with "·". */}
            <p id={STATUS_LINE} ref={statusRef} tabIndex={-1} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground outline-none">
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                {status.dot ? <span aria-hidden data-dot={status.dot} className={cn("size-2.5 rounded-full", status.dot === "green" ? "bg-success" : "bg-warning")} /> : null}
                {status.text}
              </span>
              {status.changes ? <span className="rounded-full bg-brand/18 px-2 py-px text-xs font-semibold whitespace-nowrap text-dc-blurple-text">{status.changes}</span> : null}
              {poolStatus?.state === "credits" ? (
                <span className="inline-flex items-center gap-1.5 font-semibold whitespace-nowrap text-gold">
                  <Coins aria-hidden className="size-3.5" />
                  {t("On your credits")}
                </span>
              ) : poolStatus?.state === "out" ? (
                <span className="font-semibold whitespace-nowrap text-dc-red-soft">{t("Out of credits. No AI replies.")}</span>
              ) : null}
              {bot.lastActivityAt ? <span className="whitespace-nowrap"><T source={"Last used"} /> {ago(bot.lastActivityAt, Date.now(), locale)}</span> : null}
            </p>
            {bot.description ? <p className="text-sm text-muted-foreground">{bot.description}</p> : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Tip text={t("Opens the chat with camel-builder")}>
              <Button
                variant="grey"
                size="sm"
                className="px-3.5"
                aria-label={translateMessage("Build {value1} in the chat", { value1: bot.name })}
                // The chat, with "@mochi " in its message box and mochi's test channel beside it. Held back while the
                // Settings tab has unsaved edits (the bar shakes), as a tab press is.
                onClick={() => unsaved.leave(() => {
                  buildInChat({ id: bot.id, name: bot.name });
                  void navigate({ to: "/" });
                })}
              >
                <MessageSquare />
                 <T source={"Build"} /></Button>
            </Tip>
          </div>
        </div>
        {/* A transfer of its ownership, waiting: the editor it's for reviews it from here; its owner can cancel. */}
        <TransferNotice bot={bot} editorsOpen={shown === "editors"} />
        <BotProblems bot={bot} servers={servers} waiting={waiting} onWait={waitFor} onSwitchApp={() => setSwitching(true)} onFixed={onFixed} openToken={search.fix === "token"} settingsOpen={shown === "settings"} />
        <NotInDiscord bot={bot} onPick={() => setAdding(true)} leave={unsaved.leave} />
        <PickChannels
          bot={bot}
          onPick={(guildId) => {
            void navigate({ search: (prev) => ({ ...prev, installed: "1", guildId }), replace: true });
            setAdding(true);
          }}
        />
        <CommunityCard bot={bot} />
        {/* Once it's been used, as "Last used" says: never because of what it ignored. */}
        {bot.lastActivityAt || today?.botsPool ? (
          <div className="grid gap-3 md:grid-cols-2">
            <div className="grid gap-0.5 rounded-xl border bg-card px-4 py-3">
              <span className="text-xs text-muted-foreground"><T source={"Last 24 hours"} /></span>
              <b className="text-lg font-bold text-dc-strong">
                {uses} {uses === 1 ? translateMessage("use") : translateMessage("uses")}
              </b>
            </div>
            {today ? <BotUsageTile bot={bot} today={today} /> : null}
          </div>
        ) : null}
        <Tabs value={shown} onValueChange={(value) => press(value as Section)} className="gap-4">
          {/* At their own size everywhere: on a phone the row scrolls sideways (TabsList). */}
          <TabsList variant="underline" aria-label={translateMessage("{value1}'s sections", { value1: bot.name })}>
            {sections.map(([id, label]) => (
              <TabsTrigger key={id} value={id} ref={id === shown ? selectedTab : undefined} onFocus={unsaved.onTabFocus}>
                {t(label)}
                {id === "editors" && editors ? <span className={count}>{editors}</span> : null}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="activity">
            <ActivityPanel bot={bot} />
          </TabsContent>
          <TabsContent value="versions">
            <VersionsPanel bot={bot} />
          </TabsContent>
          <TabsContent value="dashboard">
            {/* Unsaved edits here hold a tab press back too, as the Settings tab's do. */}
            <UnsavedTabs guard={unsaved.guard}>
              <PageTab
                bot={bot}
                // Its link card's "Open Share": the row that turns the link on.
                onUse={bot.banned ? undefined : showShare}
                setup={setup} onSetup={setSetup} sharedActivity={me?.sharedActivity}
                setupLink={loaded && search.setup === "discord" ? setupLink : undefined}
              />
            </UnsavedTabs>
          </TabsContent>
          <TabsContent value="channels">
            <ChannelsPanel bot={bot} onAdd={() => setAdding(true)} />
          </TabsContent>
          <TabsContent value="share">
            <SharePanel
              bot={bot}
              onSwitchApp={() => setSwitching(true)}
              onInvite={() => {
                setInvited(true);
                setAdding(true);
              }}
              onAdd={addToDiscord.start}
              adding={addToDiscord.busy}
            />
          </TabsContent>
          <TabsContent value="editors">
            <div className="rounded-xl border bg-card">
              <EditorsSection
                bot={bot}
                // "Let people use it": that row is on Share, so open it there first.
                onUse={showShare}
                // From the add dialog, which closes: after Radix has put the focus back, so it stays on Secrets.
                onSecrets={() => {
                  openTab("settings", true);
                  window.setTimeout(() => showRow(SECRETS_ROW_ID), 0);
                }}
              />
            </div>
          </TabsContent>
          <TabsContent value="settings">
            <UnsavedTabs guard={unsaved.guard}>
              <SettingsPanel
                bot={bot}
                onSwitchApp={() => setSwitching(true)}
                secret={search.secret}
              />
            </UnsavedTabs>
          </TabsContent>
        </Tabs>
      </main>
      <AddToDiscord
        bot={bot}
        open={adding}
        invited={invited}
        returned={returned}
        onOpenChange={(open) => {
          setAdding(open);
          if (!open) setInvited(false);
          if (!open && (search.installed || search.added || search.installError || search.pick)) {
            void navigate({ search: (prev) => ({ ...prev, installed: undefined, suggest: undefined, added: undefined, guildId: undefined, channelId: undefined, allChannels: undefined, installError: undefined, pick: undefined }), replace: true });
          }
        }}
        // "See its activity": a tab press, held back the same way (the window closes, and the bar shakes).
        onDashboard={() => {
          setAdding(false);
          press("activity");
        }}
      />
      <SwitchAppDialog bot={bot} open={switching} onOpenChange={setSwitching} />
      {addToDiscord.dialog}
    </div>
  );
}

/**
 * The header's actions, as the classic header had them: Add to Discord always (disabled, saying why, until the bot has a
 * command or a release), Publish changes with their count whenever it's published and its saved code is ahead (in a
 * channel or not: "saved but not published" was the trap nearly everyone hit), and once it's in Discord, Up to date. Add to Discord goes
 * straight to Discord's own screen, which picks the server (none preselected), then back here for the channel; a bot under its own Discord app picks here
 * unless its app has a client secret (we need it for that screen's code grant). None for a banned bot: it can't be
 * added or published.
 */
function HeaderActions({ bot, onPick, leave }: { bot: Bot; onPick: () => void; leave: (go: () => void) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const pending = usePending(bot);
  const release = usePublishDraft(bot);
  const commands = useCheck(bot.id).data?.manifest?.commands?.length ?? 0;
  const ready = commands > 0 || bot.releasedVersion !== null;
  const inDiscord = bot.bindings.length > 0 && bot.releasedVersion !== null;
  const { busy, start, dialog } = useAddToDiscord(bot, onPick, leave);
  if (bot.banned) return null;
  const add = (
    <Button variant="blurple" size="sm" className="px-3.5" disabled={!ready || busy} onClick={start}>
      {busy ? <Loader2 className="animate-spin" /> : <Plug />}
      <span className="max-sm:hidden"><T source={"Add to Discord"} /></span>
      <span className="sm:hidden"><T source={"Add"} /></span>
    </Button>
  );
  return (
    <div className="flex items-center gap-2">
      {ready ? add : (
        <Tooltip>
          <TooltipTrigger asChild>
            <span tabIndex={0} className="rounded-md">{add}</span>
          </TooltipTrigger>
          <TooltipContent><T source={"Ready to add once camel-builder gives it a command"} /></TooltipContent>
        </Tooltip>
      )}
      {bot.releasedVersion !== null && pending ? (
        <Button variant="green" size="sm" className="px-3.5" disabled={release.pending} onClick={() => release.publish(translateMessage("Publish"))}>
          {release.pending ? <Loader2 className="animate-spin" /> : <Rocket />}
          <span className="max-sm:hidden"><T source={"Publish changes"} /></span>
          <span className="sm:hidden"><T source={"Publish"} /></span>
          <span className="rounded-full bg-white/20 px-1.5 text-xs tabular-nums" aria-label={translateMessage("{value1} unpublished {value2}", { value1: pending, value2: pending === 1 ? "change" : "changes" })}>{pending}</span>
        </Button>
      ) : inDiscord ? (
        <Button variant="grey" size="sm" className="px-3.5" disabled>
          <Check className="text-success" />
          <span className="max-sm:hidden"><T source={"Up to date"} /></span>
        </Button>
      ) : null}
      {release.dialog}
      {dialog}
    </div>
  );
}

/**
 * Add to Discord: Discord's own screen, or (its own app without a client secret) the picker here. Going to Discord
 * leaves the page: held back while the Settings tab has unsaved edits (`leave`, the bar shakes). An install that
 * publishes the bot itself (one never published that picks no channel) asks first which test settings go live too,
 * and its link carries them (test-settings.tsx, `useInstallOffer`). `busy`: getting the link; render `dialog`.
 */
function useAddToDiscord(bot: Bot, onPick: () => void, leave: (go: () => void) => void) {
  const { t } = useI18n();
  const go = useMutation({
    mutationFn: (testSettings: string[]) => api.installUrl(bot.id, undefined, testSettings.length ? testSettings : undefined),
    onSuccess: (url) => window.location.assign(url),
    onError: (error) => {
      // Its own app isn't ready for Discord's screen (no redirect yet): pick the channel here, saying why.
      if (picksHere(error)) onPick();
      toast.error(errorText(error));
    },
  });
  const offer = useInstallOffer(bot);
  return {
    busy: go.isPending || offer.checking,
    start: () => (!bot.app || bot.app.oneScreenInstall
      ? leave(() => offer.open({ title: t("Add {name} to Discord?", { name: bot.name }), action: t("Add to Discord"), go: (testSettings) => go.mutateAsync(testSettings) }))
      : onPick()),
    dialog: offer.dialog,
  };
}

/**
 * Published but in no channel: nobody can use it yet, which is where some new people stopped (one that chats in DMs,
 * only there: src/shared/no-server.ts chatsInDms). Says so, with Add to
 * Discord right there (as the header's). Not while BotProblems has something to say first (its own app's token, the app
 * turned off or not connected, paused): that notice outranks this one.
 */
function NotInDiscord({ bot, onPick, leave }: { bot: Bot; onPick: () => void; leave: (go: () => void) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { busy, start } = useAddToDiscord(bot, onPick, leave);
  // Published already: its Add to Discord never asks, so it has no window to show.
  if (bot.releasedVersion === null || bot.bindings.length > 0 || botProblem(bot) || (bot.app && bot.app.status !== "ready")) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 rounded-md border border-brand/35 bg-brand/12 px-4 py-3 text-sm text-foreground">
      <Info aria-hidden className="size-[18px] shrink-0 text-dc-blurple-text" />
      <p className="min-w-[200px] flex-1">
        {chatsInDms(bot)
          ? translateMessage("{value1} is published. You can talk to it in your Discord DMs with camelBot. It isn't in a server channel yet, so nobody in a server can use it. Add it to a server and pick its channel.", { value1: bot.name })
          : translateMessage("{value1} is published, but it isn't in a Discord channel yet, so nobody can use it: a bot only answers in the channels it's added to. Add it to a server and pick its channel.", { value1: bot.name })}
      </p>
      <Button variant="blurple" size="sm" className="h-7 gap-1.5 px-2.5 text-[13px]" disabled={busy} onClick={start}>
        {busy ? <Loader2 className="animate-spin" /> : <Plug />}
         <T source={"Add to Discord"} /></Button>
    </div>
  );
}

/**
 * In a server as a voice bot that read no channel (every channel by the install, `auto`), its live code now reads
 * messages, reactions or edits: it gets none there until its owner picks channels, so it never starts reading every
 * channel unnoticed. Says so, with Add to Discord's picker on that server.
 */
function PickChannels({ bot, onPick }: { bot: Bot; onPick: (guildId: string) => void }) {
  const servers = bot.bindings.filter((binding) => binding.pickChannels);
  if (!servers.length || bot.banned) return null;
  return (
    <>
      {servers.map((binding) => (
        <div key={binding.guildId} role="status" className="flex flex-wrap items-center gap-3 rounded-md border border-brand/35 bg-brand/12 px-4 py-3 text-sm text-foreground">
          <Info aria-hidden className="size-[18px] shrink-0 text-dc-blurple-text" />
          <p className="min-w-[200px] flex-1">
            {bot.name}  <T source={"went into"} /> {binding.guildName}  <T source={"as a voice bot, reading no channel. It reads messages now, but gets none there until you pick its channels."} /></p>
          <Button variant="blurple" size="sm" className="h-7 gap-1.5 px-2.5 text-[13px]" onClick={() => onPick(binding.guildId)}>
            <Plug />
             <T source={"Pick channels"} /></Button>
        </div>
      ))}
    </>
  );
}

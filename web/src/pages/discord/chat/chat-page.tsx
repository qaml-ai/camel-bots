import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { Bot, BuilderChat, BuilderFile, Me } from "@/api";
import { api } from "@/api";
import { errorText, keys, useBots } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { maskSecrets, secretsHiddenNotice } from "@shared/secrets";
import { cardPrompt, typedApprovalOf } from "@/lib/cards";
import { creditStopped, waitingCard } from "@/lib/chat-rows";
import { chatBot, panelBot } from "@/lib/current-bot";
import { KICKOFF_WAIT_MS, kickoff, kickoffWaitsUntil, pendingKickoff, sessionStore } from "@/lib/kickoff";
import { faceOf } from "@/lib/rail";
import { outOfFreeAi, setPaywallRetry } from "@/lib/paywall";
import { cn } from "@/lib/utils";
import { splitPreviewNews } from "@/lib/preview-news";
import { templateStartCard } from "@shared/template-starts";
import { ChatLog, TeamMessage, TemplateStartMessage } from "./chat-log";
import { buildInChat, openDashboard, openServerPicker, resetChatUi, setDraftText, setPinned, setTrying, showBot, takeRequest, useChatUi } from "./chat-store";
import { AUTOCOMPLETE_SYSTEM_PROMPT, buildAutocompleteAdditionalContext, toAutocompleteMessages } from "./autocomplete";
import { BoxBar } from "./announcement-bar";
import { AnnouncementWindow } from "./announcement-window";
import { Composer } from "./composer";
import { addPageStart } from "./dashboard-side";
import { TestPanel } from "./test-panel";
import { draftChanges } from "./turn-pages";
import { useBuilderState, useUserChat } from "./use-user-chat";

import {T, useI18n} from "@/i18n";

/** Keeps a scrolled log at its newest message while the person is there (or just sent one), as content grows. */
function useStickToBottom(force: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element) element.scrollTop = element.scrollHeight;
    atBottom.current = true;
  }, [force]);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    // Messages arriving, a card opening, the suggestions above the message box taking room: stay at the bottom.
    const keep = new ResizeObserver(() => {
      if (atBottom.current) element.scrollTop = element.scrollHeight;
    });
    keep.observe(element);
    if (element.firstElementChild) keep.observe(element.firstElementChild);
    return () => keep.disconnect();
  }, []);
  const onScroll = () => {
    const element = ref.current;
    if (element) atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
  };
  return { ref, onScroll };
}

/** "camel-builder is typing…", and a way to stop it, while it works. */
function Working({ on, onStop }: { on: boolean; onStop: () => void }) {
  return (
    <div aria-live="polite" className="flex h-6 items-center gap-1 pl-0.5 text-[13px] text-dc-text">
      {on ? (
        <>
          <span aria-hidden className="mr-1 inline-flex gap-[3px]">
            {[0, 0.15, 0.3].map((delay) => (
              <i key={delay} className="size-[5px] rounded-full bg-current [animation:dc-dots_1.4s_ease-in-out_infinite_both]" style={{ animationDelay: `${delay}s` }} />
            ))}
          </span>
          <strong className="font-semibold"><T source={"camel-builder"} /></strong>  <T source={"is working…"} /> {/* A finger-sized target on phones. */}
          <button type="button" onClick={onStop} className="ml-1 rounded-sm px-1 text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring max-md:-my-2.5 max-md:min-h-11 max-md:px-3">
             <T source={"Stop"} /></button>
        </>
      ) : null}
    </div>
  );
}

/**
 * The home page of the Discord-style UI for someone with bots (docs/discord-ui.md): the one chat with camel-builder in
 * the middle, and the test channel of the bot it's about on the right. Phones show the chat, with **Try** opening the
 * test channel over it.
 */
export function ChatPage({ me, copyServer, onCopyServer }: {
  me: Me;
  /** A bot whose test channel opens with its server picker (`/?copyServer=<bot id>`); `onCopyServer` once it's taken. */
  copyServer?: string;
  onCopyServer?: () => void;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const client = useQueryClient();
  const bots = useBots();
  const list = useMemo(() => bots.data ?? [], [bots.data]);
  const builder = useBuilderState();
  const { chat, snapshot, problem, retry } = useUserChat(list, me.id);
  const loadingChat = !snapshot.loaded && !problem;
  const [stillConnecting, setStillConnecting] = useState(false);
  useEffect(() => {
    if (!loadingChat) {
      setStillConnecting(false);
      return;
    }
    const timer = setTimeout(() => setStillConnecting(true), 5000);
    return () => clearTimeout(timer);
  }, [loadingChat]);
  const ui = useChatUi();
  const messages = snapshot.messages;
  const autocompleteHistory = useMemo(() => toAutocompleteMessages(messages), [messages]);
  const autocompleteConversationId = snapshot.agentId ?? builder.data?.agentId ?? "builder";
  const previousUser = useRef(me.id);
  useEffect(() => {
    if (previousUser.current !== me.id) {
      previousUser.current = me.id;
      resetChatUi();
    }
  }, [me.id]);

  const newest = messages.at(-1)?.id ?? null;
  // A bot opened for building (Build, ✎, a mention, another page): its words go in the box once the chat is read.
  useEffect(() => {
    if (!ui.request || !bots.data || !snapshot.loaded) return;
    // A bot just made: once it's in the list (the create flow adds it as it leaves).
    if (ui.request.quiet && !bots.data.some((bot) => bot.id === ui.request!.bot.id)) return;
    const kept = takeRequest(bots.data, newest);
    if (kept) toast(translateText("What you were writing about {value1} is kept. It comes back when you build {value2} again.", { value1: String(kept), value2: String(kept) }));
  }, [ui.request, bots.data, snapshot.loaded, newest]);

  // `/?copyServer=<bot id>`: that bot's test channel, with its server picker open, once the chat is read (so the panel
  // stays on it, whatever older messages name). Not one of theirs: the ask is just dropped.
  const tookCopy = useRef<string | null>(null);
  useEffect(() => {
    if (!copyServer) tookCopy.current = null;
    if (!copyServer || !bots.data || !snapshot.loaded || tookCopy.current === copyServer) return;
    tookCopy.current = copyServer;
    if (bots.data.some((bot) => bot.id === copyServer)) openServerPicker(copyServer, newest);
    onCopyServer?.();
  }, [copyServer, bots.data, snapshot.loaded, newest, onCopyServer]);

  // A bot just made: camel-builder starts on what was asked, "@mochi <what it should do>", once (lib/kickoff.ts). Each
  // bot is tried once per chat, as soon as the chat is up and the bot is in the list. One still on its way from before a
  // reload is looked at again as the chat's history changes (it may have arrived), and once its minute is up.
  const ready = !!chat && snapshot.loaded && snapshot.connected && snapshot.status !== "connecting" && snapshot.status !== "error";
  const tried = useRef<{ chat: BuilderChat | null; ids: Set<string> }>({ chat: null, ids: new Set() });
  const [recheck, setRecheck] = useState(0);
  const timers = useRef(new Map<string, number>());
  // Gone (the page left): what's still running sets no timer.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const waiting = timers.current;
    return () => {
      mounted.current = false;
      for (const timer of waiting.values()) window.clearTimeout(timer);
      waiting.clear();
    };
  }, []);
  // Not before they've agreed to the Terms (the dialog over the chat asks): a kickoff left from before waits for it.
  const agreed = me.termsAgreed;
  useEffect(() => {
    if (!ready || !chat || !agreed) return;
    if (tried.current.chat !== chat) tried.current = { chat, ids: new Set() };
    const fresh = list.filter((bot) => !tried.current.ids.has(bot.id));
    for (const bot of fresh) tried.current.ids.add(bot.id);
    void (async () => {
      for (const bot of fresh) {
        const named = { getSnapshot: chat.getSnapshot, send: (text: string) => chat.send(`@${bot.name} ${text}`, { data: { viewing: bot.id } }) };
        const result = await kickoff(named, bot, sessionStore());
        // Too long to send (it would fail every time): dropped, and said.
        if (result === "too-long") toast.error(translateText("What you asked {value1} to do was too long to send. Tell camel-builder again in fewer words.", { value1: String(bot.name) }));
        window.clearTimeout(timers.current.get(bot.id));
        timers.current.delete(bot.id);
        if (result !== "waiting") continue;
        // Waiting: tried again as the history or camel-builder's state changes, and once its minute is up (never more
        // than a minute away, whatever the clock says). Past the minute, it waits for camel-builder's turn to end.
        tried.current.ids.delete(bot.id);
        const until = kickoffWaitsUntil(bot.id, sessionStore());
        const delay = until === null ? null : until - Date.now();
        if (!mounted.current || delay === null || delay <= 0) continue;
        timers.current.set(bot.id, window.setTimeout(() => setRecheck((count) => count + 1), Math.min(delay, KICKOFF_WAIT_MS) + 50));
      }
    })();
  }, [ready, chat, agreed, list, recheck, messages.length, snapshot.status]);

  // The bot the panel shows: pinned, else being @mentioned in the box, else the one the chat is about (since the bot
  // last opened for building, if there was one), else the first.
  const since = ui.focus?.since ? messages.findIndex((message) => message.id === ui.focus!.since) : -1;
  const newer = ui.focus ? (ui.focus.since === null ? messages : since >= 0 ? messages.slice(since + 1) : []) : messages;
  // While a template start's opening card waits, the chat is about its bot (the card shows only then), whatever older
  // messages name, however late the history arrives, and after a reload: until the person turns to another bot since
  // it was made, by picking one or naming one in a message.
  const pendingStart = builder.data?.templateStart;
  const deliveredStart = pendingStart && messages.some(message => message.role === "user" && message.status === "sent" && splitPreviewNews(message.text).templateStart?.id === pendingStart.id);
  const startBot = pendingStart && !deliveredStart && list.some((bot) => bot.id === pendingStart.bot) ? pendingStart.bot : null;
  const madeAt = pendingStart?.madeAt ? Date.parse(pendingStart.madeAt) : NaN;
  const namedSince = startBot && !Number.isNaN(madeAt) ? chatBot(messages.filter((message) => message.role === "user" && message.createdAt > madeAt), list, null) : null;
  const turnedAway = !!startBot && ((!!ui.focus && ui.focus.id !== startBot) || (!!namedSince && namedSince !== startBot));
  const about = startBot && !turnedAway ? startBot : ui.focus ? (chatBot(newer, list, null) ?? ui.focus.id) : chatBot(messages, list, builder.data?.openBot ?? null);
  // The newest card waiting for an answer, said to screen readers.
  const waiting = waitingCard(messages);
  const asking = waiting ? cardPrompt(waiting, list) : null;
  const shown = panelBot({ bots: list, pinned: ui.pinned, typing: ui.draft.text, chat: about });
  const panel = list.find((bot) => bot.id === shown) ?? null;
  const autocompleteAdditionalContext = useMemo(
    () => buildAutocompleteAdditionalContext({ bot: panel, bots: list }),
    [panel, list],
  );

  const onMention = useCallback((bot: Bot) => buildInChat({ id: bot.id, name: bot.name }), []);
  const sent = useRef(0);
  const scroll = useStickToBottom(`${sent.current}:${snapshot.loaded}`);
  const send = async (typed: string, files: BuilderFile[] = []) => {
    // Not connected yet: the message stays in the box.
    if (!chat) return void toast(translateText("camel-builder is still connecting. Send it again in a moment."));
    // "yes" while an approval card waits answers that card (lib/cards.ts typedApprovalOf), rather than closing it.
    const approving = files.length ? null : typedApprovalOf(typed, waiting, list);
    if (approving) {
      setDraftText("");
      try {
        // A bot's hello card is a form: its yes is Post it.
        await chat.answer(approving, approving.kind === "form" ? { hello: "post" } : true);
      } catch (error) {
        setDraftText(typed);
        toast.error(errorText(error));
      }
      return;
    }
    // Keys pasted never leave the page: hidden, and the person told (the server refuses Discord tokens, with the token card).
    const masked = maskSecrets(typed, { discordTokens: false });
    const { hidden } = masked;
    // Files alone go with a few words (a message has some): the server adds what they are.
    const pictures = files.every((file) => file.contentType.startsWith("image/"));
    const text = masked.text.trim() || !files.length ? masked.text : translateText("(sent {value1})", { value1: String((files.length === 1 ? `a ${pictures ? "picture" : "file"}` : `${files.length} ${pictures ? "pictures" : "files"}`)) });
    if (hidden.length) toast.warning(secretsHiddenNotice(hidden));
    setDraftText("");
    sent.current++;
    try {
      await chat.send(text, { data: { viewing: panel?.id, ...(files.length ? { files: files.map(({ path, name }) => ({ path, name })) } : {}) } });
    } catch (error) {
      setDraftText(text);
      toast.error(errorText(error));
    }
  };
  // A message the preview window sends for the person ("Ask camel-builder to fix"): it starts with the bot's mention,
  // and keys pasted into what it quotes are hidden as in a message from the box. Its buttons are off until the chat is
  // connected. A send that could not start is said by the button that sent it; a refused message shows in the chat.
  const ask = async (text: string) => {
    if (!chat) return;
    sent.current++;
    await chat.send(maskSecrets(text, { discordTokens: false }).text, { data: { viewing: panel?.id } });
  };
  // "Open Leaderboard" under a reply: the preview window, on its Dashboard side, on that page.
  const onOpenPage = useCallback((bot: string, page: string) => openDashboard(bot, page, newest, list), [newest, list]);
  // How often camel-builder has changed the panel's bot so far: what tells its dashboard to read the pages again.
  const changes = useMemo(() => draftChanges(messages, list, panel?.id), [messages, list, panel?.id]);
  // A message refused because camel-builder's free AI is used up. The chat client doesn't throw for it: it marks the
  // message failed, with the server's code. The paywall opens for it, and once credits arrive it can be sent again.
  const refused = me.credits ? (messages.findLast((message) => message.role === "user" && message.status === "failed" && message.error?.code === "free_ai_used")?.id ?? null) : null;
  useEffect(() => {
    if (!refused || !chat) return;
    outOfFreeAi();
    setPaywallRetry(() => void chat.retry(refused));
    return () => setPaywallRetry(null);
  }, [refused, chat]);
  useEffect(() => {
    if (snapshot.error?.code === "builder_run_failed") toast.error(snapshot.error.message);
  }, [snapshot.error]);
  const working = snapshot.status === "submitted" || snapshot.status === "streaming";
  // The camel team's messages waiting for the next message (which takes them to camel-builder), at the end of the chat;
  // once one went with a message, it shows just before that message instead.
  const delivered = useMemo(() => new Set(messages.flatMap((message) => (message.role === "user" ? splitPreviewNews(message.text).team.map((note) => note.id) : []))), [messages]);
  const waitingTeam = (builder.data?.teamMessages ?? []).filter((message) => !delivered.has(message.id));
  // A message sent while some waited took them along: asked again once camel-builder has answered it.
  const refetchBuilder = builder.refetch;
  const kickoffPending = !!panel && pendingKickoff([panel], sessionStore());
  const waitingStart = pendingStart && !deliveredStart && panel?.id === pendingStart.bot && !kickoffPending ? pendingStart : null;
  const [openedAt] = useState(Date.now);
  const hadTeam = waitingTeam.length > 0 || !!pendingStart;
  const wasWorking = useRef(false);
  useEffect(() => {
    if (wasWorking.current && !working) {
      if (hadTeam) void refetchBuilder();
      void client.invalidateQueries({ queryKey: keys.builderBudget });
      if (me.credits) {
        // What they hold after this turn, and a purchase made meanwhile; the rail's and the menu's day too.
        void client.invalidateQueries({ queryKey: keys.me });
        void client.invalidateQueries({ queryKey: keys.creditsToday });
        const last = messages.at(-1);
        if (me.credits.balance !== null && me.credits.balance <= 0 && last?.role === "assistant" && last.stopReason === "error" && creditStopped(last.error)) outOfFreeAi();
      }
    }
    wasWorking.current = working;
  }, [working, hadTeam, refetchBuilder, client, me.credits, messages]);

  return (
    <div className="flex h-dvh min-w-0">
      <AnnouncementWindow me={me} bots={list} panel={panel} newest={newest}
        botsLoaded={!!bots.data} historyRead={snapshot.loaded} connected={!!chat && snapshot.connected} builderPending={builder.isPending} status={snapshot.status}
        copyServer={!!copyServer} templateWaiting={!!pendingStart && !deliveredStart} waitingCard={!!waiting} />
      <div data-chat-status={snapshot.status} className="flex min-w-0 flex-[1_1_0] flex-col">
        <header className="flex h-[52px] flex-none items-center gap-2.5 border-b pr-3 pl-4">
          <CamelAvatar className="size-6" />
          <h1 className="text-base font-semibold whitespace-nowrap text-dc-strong"><T source={"camel-builder"} /></h1>
          <span className="flex-1" />
          {panel ? (
            <Button variant="grey" size="sm" aria-label={translateMessage("Try {value1} in its test channel", { value1: panel.name })} onClick={() => setTrying(true)} className="px-2.5 min-[900px]:hidden">
              <BotPicture {...faceOf(panel)} className="size-4 text-[16px]" />
               <T source={"Try"} /></Button>
          ) : null}
        </header>
        <p aria-live="polite" className="sr-only">
          {asking ?? ""}
        </p>
        <div ref={scroll.ref} onScroll={scroll.onScroll} role="log" aria-label={t("Messages with camel-builder")} className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-width:thin]">
          <div className="mt-auto pb-4">
            {snapshot.hasOlder ? (
              <div className="flex justify-center pt-4">
                <Button variant="grey" size="sm" onClick={() => void chat?.loadOlder()}>
                   <T source={"Show earlier messages"} /></Button>
              </div>
            ) : (
              <div className="px-4 pt-4 pb-1">
                <CamelAvatar className="size-[72px]" />
                <h2 className="mt-2 mb-1 text-[28px] font-bold text-dc-strong"><T source={"camel-builder"} /></h2>
                <p className="max-w-[640px] text-muted-foreground">
                   <T source={"Tell camel-builder what you want a bot to do. It builds and tries the bot, and you publish it when you're happy."} /> {list[0] ? (
                    <>
                      {" "}
                       <T source={"Mention a bot, like"} /> <span className="rounded-[3px] bg-dc-mention px-0.5 font-medium text-dc-mention-text">@{list[0].name}</span><T source={", to change it."} /></>
                  ) : null}
                </p>
              </div>
            )}
            {loadingChat ? (
              <div aria-busy="true" aria-label={t("Loading the chat")} className="grid gap-5 px-4 pt-6">
                {[0, 1, 2].map((index) => (
                  <div key={index} className="flex gap-4">
                    <Skeleton className="size-10 rounded-full" />
                    <div className="grid flex-1 gap-2">
                      <Skeleton className="h-4 w-40" />
                      <Skeleton className="h-4 w-3/4" />
                    </div>
                  </div>
                ))}
                {stillConnecting && <p aria-live="polite" className="text-sm text-muted-foreground"><T source={"Still connecting…"} /></p>}
              </div>
            ) : chat ? (
              <ChatLog messages={messages} chat={chat} bots={list} me={me} working={working} onMention={onMention} onOpenPage={onOpenPage} />
            ) : null}
            {snapshot.loaded
              ? waitingTeam.map((message) => <TeamMessage key={message.id} note={message} at={Date.parse(message.at)} />)
              : null}
            {snapshot.loaded && waitingStart && panel ? <TemplateStartMessage
              key={waitingStart.id} card={templateStartCard(waitingStart, panel.name)} at={openedAt}
              actions={{ busy: working || !chat }}
            /> : null}
          </div>
        </div>
        <div className="flex-none px-4">
          {problem ? (
            <div role="alert" className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-input bg-dc-embed px-3 py-2 text-sm">
              <span className="text-dc-text"><T source={"We couldn't reach camel-builder."} /> {problem}</span>
              <Button variant="grey" size="sm" onClick={retry} className="ml-auto">
                 <T source={"Try again"} /></Button>
            </div>
          ) : null}
          {/* One bar: the bot's LiveBar (a must-do) wins; an announcement waits for it, and for the chat to say which bot it's about. */}
          <BoxBar bot={panel} bots={list} settled={!!bots.data && snapshot.loaded && !builder.isPending} />
          <Composer
            bots={list}
            value={ui.draft.text}
            onChange={setDraftText}
            onSend={(text, files) => void send(text, files)}
            cue={ui.cue}
            userId={me.id}
            conversationId={autocompleteConversationId}
            botId={panel?.id ?? null}
            messages={autocompleteHistory}
            systemPrompt={AUTOCOMPLETE_SYSTEM_PROMPT}
            additionalContext={autocompleteAdditionalContext}
            autocompleteEnabled={api.mode === "real" && me.termsAgreed}
          />
          <Working on={working} onStop={() => void chat?.stop()} />
        </div>
      </div>
      {panel ? (
        <TestPanel
          key={panel.id}
          bot={panel}
          bots={list}
          me={me}
          pinned={ui.pinned === panel.id}
          builder={{ send: ask, busy: working || !chat, working, changes }}
          onShow={(id) => showBot(id, newest)}
          onPin={setPinned}
          onBuild={() => buildInChat({ id: panel.id, name: panel.name })}
          onAddPage={() => buildInChat({ id: panel.id, name: panel.name }, addPageStart(panel.name, t))}
          onBack={() => setTrying(false)}
          className={cn("flex-[1.15_1_0] border-l max-[900px]:hidden", ui.trying && "max-[900px]:fixed max-[900px]:inset-0 max-[900px]:z-50 max-[900px]:flex max-[900px]:border-l-0")}
        />
      ) : null}
    </div>
  );
}

import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { Link, useNavigate } from "@tanstack/react-router";
import { AlertTriangle, ArrowLeft, Check, ChevronDown, Headphones, Lock, MoreHorizontal, Pencil, Pin, Plug } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, ApiError, type Bot, type CommandModal, type Me, type PreviewPlace } from "@/api";
import { errorText, keys, useBuilderBudget, useCamelBot, useCheck, usePreviewSchedules, usePreviewServer, useServerProfile } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CamelBotFace } from "@/components/discord/camel-bot-face";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tip, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { commandText } from "@/lib/commands";
import { slugName } from "@/lib/naming";
import { failedCopyLine, lockText, welcomeCopyLine } from "@/lib/server-copy";
import { commandPath, isFile } from "@/lib/slash";
import { statusLine } from "@/lib/status";
import { faceOf } from "@/lib/rail";
import { cn } from "@/lib/utils";
import { AddToDiscord } from "../../bot/add/add-to-discord";
import { CAMEL_APP, type PreviewAuthor } from "../../bot/preview/author";
import { aiTodayLine, costInCredits } from "@/lib/credits";
import { DiscordMessage } from "../../bot/preview/discord-message";
import { PreviewNames } from "../../bot/preview/discord-text";
import { EditDialog } from "../../bot/preview/edit-dialog";
import { SlashInput } from "../../bot/preview/slash-input";
import { timerRows } from "@/lib/timer-words";
import { SavedItems, ServerItem, SimulateMenu } from "../../bot/preview/test-tools";
import { AttachButton, StagedFiles, VoiceButton, useStaged } from "../../bot/preview/attachments";
import { FormDialog } from "../../bot/preview/form-dialog";
import { PlacePicker, ReplyingTo } from "../../bot/preview/place";
import { TestData } from "../../bot/preview/test-data";
import type { PreviewEntry } from "../../bot/preview/use-preview";
import { plain } from "../../bot/preview/preview-entries";
import { usePreview } from "../../bot/preview/use-preview";
import { VoicePanel } from "../../bot/preview/voice-panel";
import { tookServerPicker, useServerPickerAsk } from "./chat-store";
import { UnsavedGuarded, useUnsavedGuard } from "../bot/page/unsaved-guard";
import { ViewAs } from "../bot/page/view-as";
import { DashboardSide, FullSize, SideSwitch, useDashboard, usePhone, type Builder } from "./dashboard-panel";
import { ServerCopyDialog } from "./server-copy-dialog";

import {T, useI18n} from "@/i18n";

const menu = "min-w-[240px] border-input p-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.5)]";

/** A sentence with the command drawn as code where it says `{command}`: no markup in the translations, the code goes in here. */
function withCommand(sentence: string, command: ReactNode) {
  const [before = "", after = ""] = sentence.split("{command}");
  return <>{before}{command}{after}</>;
}

/** "[🎲 mochi ▾]": the bots, and "Keep testing mochi here", which pins the panel to it. */
function Picker({ bot, bots, pinned, onShow, onPin }: { bot: Bot; bots: readonly Bot[]; pinned: boolean; onShow: (id: string) => void; onPin: (id: string | null) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={translateMessage("Testing {value1}{value2}. Pick a bot to test", { value1: bot.name, value2: pinned ? ", kept here" : "" })}
        className="flex h-8 min-w-0 items-center gap-2 rounded-md border border-input pr-2 pl-1.5 text-dc-strong hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=open]:bg-white/5"
      >
        <BotPicture {...faceOf(bot)} className="size-5 text-[20px]" />
        <strong className="truncate font-semibold">{bot.name}</strong>
        {pinned ? <Pin aria-hidden className="size-3.5 text-dc-blurple-text" /> : null}
        <ChevronDown aria-hidden className="size-3.5 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className={menu}>
        {bots.map((other) => (
          <DropdownMenuItem key={other.id} onSelect={() => onShow(other.id)} className={cn("gap-2.5", other.id === bot.id && "bg-white/5")}>
            <BotPicture {...faceOf(other)} className="size-[22px] text-[22px]" />
            <span className="text-dc-strong">{other.name}</span>
            <span className="ml-auto pl-3 text-xs text-muted-foreground">{statusLine(other).text}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator className="mx-0.5 my-1 bg-input" />
        <DropdownMenuItem onSelect={() => onPin(pinned ? null : bot.id)} role="menuitemcheckbox" aria-checked={pinned} className="gap-2.5">
          <Pin aria-hidden />
           <T source={"Keep testing"} /> {bot.name}  <T source={"here"} /> {pinned ? <Check aria-hidden className="ml-auto" /> : null}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The right side of the chat (docs/discord-ui.md): the bot's preview window. It has two sides, picked in its second
 * row: the bot's private test channel (`# try-mochi`), running its draft as Discord would, and its dashboard, the
 * draft's pages as the web shows them (dashboard-panel.tsx). Its header picks the bot (and pins it), says how it's
 * doing, and opens it for building (✎) or managing. On phones it opens over the chat, with a way back.
 */
export function TestPanel({ bot, bots, me, pinned, builder, onShow, onPin, onBuild, onAddPage, onBack, className }: {
  bot: Bot;
  bots: readonly Bot[];
  me: Me;
  pinned: boolean;
  /** camel-builder: what the Dashboard side's buttons ask it, and when it changed this bot. */
  builder: Builder;
  onShow: (id: string) => void;
  onPin: (id: string | null) => void;
  onBuild: () => void;
  /** "Add a page": starts that message to camel-builder in the chat's box. */
  onAddPage: () => void;
  onBack: () => void;
  className?: string;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t, locale } = useI18n();
  // How a message addresses it in the channel, as on Discord.
  const address = bot.app ? translateText("@{value1} hi", { value1: String(bot.app.name) }) : translateText("{value1}, hi", { value1: String(slugName(bot.name)) });
  const preview = usePreview(bot.id, { command: (name) => commandText(bot, name), address });
  const check = useCheck(bot.id);
  const dash = useDashboard(bot, builder, check.data);
  // While a Settings block on the Dashboard side has unsaved changes, a press that would throw them away is held back
  // and the unsaved changes bar asks for attention instead (bot/page/unsaved-guard.tsx): the channel side, another bot,
  // another person to view as, "Manage" (it leaves the chat for the bot's own page) and, on phones, the ways back to
  // the chat: the arrow and the pencil. On a wider screen the pencil only writes in the chat's box and the window stays
  // as it is, so it is not held back there. An unpin is held back too: it can move the window to another bot, and the
  // window cannot tell.
  const guard = useUnsavedGuard();
  const phone = usePhone();
  const commands = check.data?.manifest?.commands ?? [];
  const channel = `try-${slugName(bot.name)}`;
  const status = statusLine(bot);
  const [adding, setAdding] = useState(false);
  // Files for the next message, and voice messages (sent as soon as they're recorded and uploaded).
  const upload = useCallback((file: File) => api.uploadPreviewFile(bot.id, file, { name: file.name }), [bot.id]);
  const staged = useStaged(upload);
  // Who and where you talk to it as, what you reply to, and a command's form while it's open.
  const [place, setPlace] = useState<PreviewPlace>({});
  const [replying, setReplying] = useState<PreviewEntry | null>(null);
  // A form while it's open: a command's (customId its name), or one a button opened (modal, its message).
  const [form, setForm] = useState<{ customId: string; from: string; modal: CommandModal; opened?: { modal: string; messageId?: string } } | null>(null);
  const modals = check.data?.manifest?.modals ?? {};
  // What else the saved code hears, which the channel can try (#224): joins and leaves, reactions, edits and deletes.
  const hears = { members: !!check.data?.manifest?.members, reactions: !!check.data?.manifest?.reactions, edits: !!check.data?.manifest?.edits };
  const [editing, setEditing] = useState<PreviewEntry | null>(null);
  /** Where someone's message was said, and by whom: what their edit or delete is done as. */
  const placeOf = (entry: PreviewEntry): PreviewPlace => ({
    ...(entry.as === "Alex" ? { as: "alex" as const } : entry.as === "Sam" ? { as: "sam" as const } : {}),
    ...(entry.channel === "general" ? { channel: "general" as const } : {}),
  });
  // Pip (a camel bot) only sends messages: anything else is done as you.
  const acting: PreviewPlace = place.as === "pip" ? (place.channel ? { channel: place.channel } : {}) : place;
  const names = new Map(preview.names).set(me.id, me.name);
  const [looking, setLooking] = useState(false);
  // A bot that listens in voice gets voice channel Lounge to try it in: a live call, or what's said typed.
  const listens = !!check.data?.manifest?.listen;
  const [voiceOpen, setVoiceOpen] = useState(false);
  const sendText = (text: string) => {
    void preview.sendText(text, staged.files, { ...place, ...(replying?.messageId ? { replyTo: replying.messageId } : {}) });
    staged.clear();
    setReplying(null);
  };
  const sendCommand = (command: string, options: Record<string, string | number | boolean>) => {
    // `command` is its group and name (`giveaway create`), as the server takes it too.
    const spec = commands.find((candidate) => commandPath(candidate) === command);
    const modal = typeof spec?.modal === "string" ? modals[spec.modal] : spec?.modal;
    // As live, someone without the permission it needs is refused before its form opens (#221): the server says so.
    if (spec?.modal && acting.as && spec.requires?.length) return void preview.sendCommand(command, options, acting);
    if (spec?.modal) return modal ? setForm({ customId: command, from: commandText(bot, command), modal }) : toast.error(translateText("/{value1}'s form \"{value2}\" isn't in the manifest", { value1: String(command), value2: String(spec.modal) }));
    // The attached files are its attachment options' (as Discord's file pickers), when it has any.
    const files = spec?.options?.some(isFile) ? staged.files : [];
    void preview.sendCommand(command, options, acting, files);
    if (files.length) staged.clear();
  };
  // A button that opens a form: the form, then its submit is the bot's (as the live edge opens it). The form is the
  // saved code's, and the manifest here can be from before camel-builder's latest save or still loading: one without
  // the form is fetched again (or the fetch under way awaited) before the button is said to open nothing.
  const openForm = async (customId: string, label: string, name: string, messageId?: string) => {
    const spec = modals[name] ?? (await check.refetch({ cancelRefetch: false })).data?.manifest?.modals?.[name];
    if (!spec) return void toast.error(translateText("“{value1}” opens the form \"{value2}\", which the manifest doesn't have", { value1: String(label), value2: String(name) }));
    setForm({ customId, from: `“${label}”`, modal: spec, opened: { modal: name, ...(messageId ? { messageId } : {}) } });
  };
  const sendVoice = async (file: File, seconds: number) => {
    try {
      void preview.sendText("", [await api.uploadPreviewFile(bot.id, file, { name: file.name, voiceSeconds: seconds })], place);
    } catch (error) {
      toast.error(errorText(error));
    }
  };
  const navigate = useNavigate();
  // Its replies come from who Discord shows: its own app; else, on Camel's app, its look there (camelBot taking on
  // its name, and its picture or camelBot's), or camelBot itself without one. Asked for once the channel has a message,
  // so an empty test channel (as on startup) asks for neither.
  const shown = !bot.app && preview.entries.length > 0;
  const camel = useCamelBot(shown);
  const look = useServerProfile(bot.id, shown).data?.profile ?? null;
  const author: PreviewAuthor = bot.app
    ? { name: bot.app.name, avatar: bot.app.avatarUrl ? { url: bot.app.avatarUrl } : { emoji: bot.avatarEmoji } }
    : look
      ? { name: look.displayName ?? bot.name, avatar: look.avatarUrl ? { url: look.avatarUrl } : CAMEL_APP.avatar }
      : { name: camel.name, avatar: CAMEL_APP.avatar };
  const authorFace = bot.app || look?.avatarUrl ? undefined : <CamelBotFace camel={camel} size={40} />;
  const replied = preview.entries.some((entry) => entry.author === "bot" && !entry.pending);
  const scroller = useRef<HTMLDivElement>(null);
  // At its newest message, also when the channel side comes back (it has no size while the dashboard shows).
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [preview.entries, dash.side]);
  // What previews' AI costs comes out of the person's camel-builder budget: read again as runs here spend.
  const budget = useBuilderBudget();
  const period = me.credits?.freePeriod;
  const client = useQueryClient();
  const spentHere = preview.entries.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0);
  useEffect(() => {
    if (spentHere > 0) {
      void client.invalidateQueries({ queryKey: keys.builderBudget });
      void client.invalidateQueries({ queryKey: keys.creditsToday });
    }
  }, [spentHere, client]);
  // What the bot set while it ran (and its manifest's): read again as runs end.
  const schedules = usePreviewSchedules(bot.id);
  const ended = preview.entries.filter((entry) => !entry.pending && !entry.streaming).length;
  useEffect(() => {
    if (ended) void client.invalidateQueries({ queryKey: keys.previewSchedules(bot.id) });
  }, [ended, bot.id, client]);
  const timers = timerRows(schedules.data ?? [], check.data?.manifest?.schedules ?? [], locale);
  const live = bot.releasedVersion !== null;
  // The server the channel copies (docs/test-server-copy.md), picked in ⋯; none of it where copies are off.
  const server = usePreviewServer(bot.id);
  const copies = !(server.error instanceof ApiError && server.error.code === "server_copies_unavailable");
  const [pickingServer, setPickingServer] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  // Opened with its picker (`/?copyServer=<bot id>`): it opens as the channel shows.
  const asked = useServerPickerAsk(bot.id);
  useEffect(() => {
    if (!asked) return;
    tookServerPicker();
    setPickingServer(true);
  }, [asked]);
  const failed = failedCopyLine(server.data);

  return (
    <section
      // Named for the side it shows.
      aria-label={dash.side === "dashboard" ? t("{bot}'s dashboard", { bot: bot.name }) : translateMessage("{value1}'s test channel", { value1: bot.name })}
      className={cn("flex min-h-0 min-w-0 flex-col bg-[#0c0c0e]", className)}
      // Files dropped on the channel go with the next message. On the Dashboard side the drop is only stopped (so the
      // browser does not open the file): the channel's message box is not there to show it.
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        if (dash.side !== "dashboard") staged.add([...event.dataTransfer.files]);
      }}
    ><UnsavedGuarded guard={guard}>
      <div className="flex min-h-[52px] flex-none flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b px-3 py-2">
        <Button variant="ghost" size="icon-sm" aria-label={t("Back to the chat")} onClick={() => guard.leave(onBack)} className="-ml-1 min-[900px]:hidden">
          <ArrowLeft />
        </Button>
        {bots.length > 1 ? (
          <Picker bot={bot} bots={bots} pinned={pinned} onShow={(id) => (id === bot.id ? onShow(id) : guard.leave(() => onShow(id)))} onPin={(id) => (id === null ? guard.leave(() => onPin(id)) : onPin(id))} />
        ) : (
          <span className="flex min-w-0 items-center gap-2 text-dc-strong">
            <BotPicture {...faceOf(bot)} className="size-5 text-[20px]" />
            <strong className="truncate font-semibold">{bot.name}</strong>
          </span>
        )}
        <p className="flex min-w-0 items-center gap-1.5 overflow-hidden text-[13px] whitespace-nowrap text-muted-foreground max-[900px]:order-5 max-[900px]:basis-full max-[900px]:pl-1">
          {status.dot ? <span aria-hidden className={cn("size-2 flex-none rounded-full", status.dot === "green" ? "bg-success" : "bg-warning")} /> : null}
          <span className="truncate">{status.text}</span>
          {status.changes ? <span className="rounded-full bg-brand/20 px-2 py-px text-xs font-semibold text-dc-blurple-text">{status.changes}</span> : null}
        </p>
        <span className="flex-1" />
        {replied && !bot.bindings.length && !bot.banned ? (
          <Button variant="blurple" size="sm" onClick={() => setAdding(true)} className="px-2.5">
            <Plug />
             <T source={"Add to Discord"} /></Button>
        ) : null}
        <Tip text={translateMessage("Ask camel-builder to change {value1}", { value1: bot.name })}>
          <Button variant="ghost" size="icon-sm" aria-label={translateMessage("Ask camel-builder to change {value1}", { value1: bot.name })} onClick={phone ? () => guard.leave(onBuild) : onBuild} className="text-muted-foreground hover:text-dc-strong">
            <Pencil />
          </Button>
        </Tip>
        <Button asChild variant="grey" size="sm" className="px-2.5">
          <Link
            to="/bots/$botId"
            params={{ botId: bot.id }}
            // Held back like the other ways out. A press that opens it in a new tab (a held key) throws nothing away.
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !guard.unsaved()) return;
              event.preventDefault();
              guard.ask();
            }}
          >
             <T source={"Manage"} /></Link>
        </Button>
      </div>
      {/*
        The two sides and what is beside them. Where the row is short, things give way in this order, so that nothing in
        it lies over another or is cut off, from 320px up and in every language:
        1. Under 428px "View as" shows the eye for its words, and on the channel side "Dashboard" shows only its icon.
        2. Under 338px the channel's name on the Dashboard side shows only its icon. Under 334px "Simulate" shows only ⚡.
        3. Then, cut with "…": what AI has cost today (it only ever gets the room left over), the label of the side you
           are not on, the person "View as" names, and last the label of the side you are on, never below its icon and
           about four letters (dashboard-panel.tsx, SideSwitch).
        1 and 2 go by the row's own width (it is the `row` container): above 900px the window beside the chat can be as
        narrow as a phone. 428px and 338px are the widths the Dashboard side needed in English, as the owner, before
        this row could give way: with "View as" in words at a wide screen's sizes, and at a phone's. Above them English
        looks as it did. From 428px up a voice bot's channel name stays whole beside "Dashboard" in every language (with
        "Dashboard" cut to about four letters at worst). 334px is what a voice bot's channel side needs in English with
        everything whole; under it "Simulate" makes room (at 320px German and Japanese need it). The phone's taller
        buttons stay on the browser's width: they are about fingers.
      */}
      <div className="@container/row flex h-10 flex-none items-center gap-2 border-b px-3 text-muted-foreground max-[900px]:h-12 max-[900px]:gap-1">
        <SideSwitch channel={channel} side={dash.side} unseen={dash.unseen} onSide={(side) => (side === "dashboard" ? dash.choose(side) : guard.leave(() => dash.choose(side)))} />
        {dash.side === "dashboard" ? (
          <>
            {/* On phones "Open full size" is not shown, so "View as" is the row's last thing. */}
            <ViewAs value={dash.as} onChange={(as) => (as === dash.as ? dash.viewAs(as) : guard.leave(() => dash.viewAs(as)))} me={me} phone="chat" className="ml-auto" />
            <FullSize bot={bot.id} page={dash.fullSize} as={dash.as} />
          </>
        ) : (
          <>
            <Tooltip>
              <TooltipTrigger asChild>
                <span tabIndex={0} role="img" aria-label={lockText(server.data)} className="inline-flex flex-none rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                  <Lock aria-hidden className="size-3.5" />
                </span>
              </TooltipTrigger>
              <TooltipContent className="max-w-[280px] text-pretty">{lockText(server.data)}</TooltipContent>
            </Tooltip>
            {/*
              The room left over, with what AI has cost today at its end: it only gets what the rest of the row leaves,
              so it gives way first, and in under 48px it is not shown at all (not a sliver of a letter). The room's
              margin takes back the gap before it, which an empty room would only waste, and the line keeps the gap.
            */}
            <span className="@container/room -ml-2 flex min-w-0 flex-1 justify-end max-[900px]:-ml-1">
              {/* A plan in place of free AI (monthly, none of it): no free AI line. */}
              {budget.data && !(period === "month" && budget.data.dailyUsd <= 0) ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span tabIndex={0} className="ml-2 min-w-0 truncate rounded-sm text-xs whitespace-nowrap tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-[900px]:ml-1 @max-[48px]/room:hidden">
                      {aiTodayLine(budget.data, locale, period, me.unlimited === true)}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-[260px]">
                    <T source={period === "month"
                      ? "AI in tests here (answers, images, voice) is real, and comes out of your free AI for the month, with camel-builder's own work. Tests have used"
                      : "AI in tests here (answers, images, voice) is real, and comes out of your daily camel-builder budget, with camel-builder's own work. Tests have used"} />
                    {" "}{costInCredits(budget.data.previewsUsd, locale)}{" "}
                    <T source={period === "month" ? "of it today." : "of it today. It resets at midnight UTC."} />
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </span>
            {listens ? (
              <Tip text={t("Try it in a voice call")}>
                <Button variant="ghost" size="icon-sm" aria-label={t("Voice channel Lounge")} aria-pressed={voiceOpen} onClick={() => setVoiceOpen(!voiceOpen)} className={cn("text-muted-foreground hover:text-dc-strong", voiceOpen && "text-dc-strong")}>
                  <Headphones />
                </Button>
              </Tip>
            ) : null}
            <SimulateMenu botName={bot.name} me={me.name} members={hears.members} rows={timers} live={live} onMember={(action, as) => void preview.member(action, as)} onFire={(name) => void preview.fire(name)} />
            <DropdownMenu>
              <DropdownMenuTrigger ref={more} aria-label={translateMessage("More for #{value1}", { value1: channel })} className="grid size-8 flex-none place-items-center rounded-md hover:bg-white/5 hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                <MoreHorizontal aria-hidden className="size-5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={cn(menu, "max-w-[min(340px,calc(100vw-2rem))]")}>
                {copies ? (
                  <>
                    <ServerItem server={server.data} onPick={() => setPickingServer(true)} />
                    <DropdownMenuSeparator className="mx-0.5 my-1 bg-input" />
                  </>
                ) : null}
                <SavedItems botName={bot.name} onLook={() => setLooking(true)} onReset={() => void preview.reset()} />
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </div>
      {dash.side === "dashboard" ? <DashboardSide bot={bot} me={me} builder={builder} dash={dash} onAddPage={onAddPage} onSent={onBack} /> : null}
      {/* The channel stays as it is under the dashboard (what was typed, a call in voice): only out of sight. */}
      <div className={dash.side === "dashboard" ? "hidden" : "contents"}>
        <div ref={scroller} role="log" aria-label={translateMessage("Messages in #{value1}", { value1: channel })} className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]">
          <div className="flex min-h-full flex-col justify-end pb-4">
            <div className="px-4 pt-4 pb-2">
              <BotPicture {...faceOf(bot)} className="size-14 text-[56px]" />
              {/* One sentence each, so every language puts the channel, the command and its own quotes where they go. */}
              <h2 className="mt-2 mb-1 text-[22px] font-bold text-dc-strong">{t("Welcome to #{channel}!", { channel })}</h2>
              <p className="max-w-[640px] text-muted-foreground">
                 <T source={"Only you see this."} />{welcomeCopyLine(server.data) ? ` ${welcomeCopyLine(server.data)}` : ""}{" "}
                {commands.length ? (
                  withCommand(
                    t("Try {command} or say “{name}”.", { name: address }),
                    <code className="rounded-[4px] border border-input bg-dc-embed px-1.5 py-px font-mono text-[13px] whitespace-nowrap text-dc-strong">{commandText(bot, commandPath(commands[0]))}</code>,
                  )
                ) : (
                  translateMessage("Say “{value1}”, or try a command once camel-builder makes one.", { value1: address })
                )}
                {bot.releasedVersion !== null ? translateMessage(" What it saves here is kept apart from the live bot's.") : ""}  <T source={"camel-builder sees what you try here, and what it tries shows here too."} /></p>
              {failed ? (
                <p role="status" className="mt-2 flex max-w-[640px] gap-2 text-[13px] text-dc-text">
                  <AlertTriangle aria-hidden className="mt-0.5 size-4 flex-none text-warning" />
                  {failed}
                </p>
              ) : null}
            </div>
            <PreviewNames.Provider value={names}>
              {preview.entries.map((entry) => (
                <DiscordMessage
                  key={entry.id}
                  entry={entry}
                  author={author}
                  me={me}
                  onClick={(customId, label, values, messageId, modal) => {
                    if (!modal) return void preview.click(customId, label, values, messageId, acting);
                    void openForm(customId, label, modal, messageId);
                  }}
                  onReply={setReplying}
                  {...(hears.reactions ? { onReact: (target: PreviewEntry, emoji: string, action: "add" | "remove") => void preview.react(target.messageId!, emoji, action, acting) } : {})}
                  {...(hears.edits ? { onEdit: setEditing, onDelete: (target: PreviewEntry) => void preview.remove(target.messageId!, placeOf(target)) } : {})}
                  face={authorFace}
                />
              ))}
            </PreviewNames.Provider>
          </div>
        </div>
        {listens && voiceOpen ? (
          <VoicePanel me={me.name} place={place} onSay={(text, at) => void preview.say(text, at)} onClose={() => setVoiceOpen(false)} />
        ) : null}
        <SlashInput
          commands={commands}
          channel={place.channel === "general" ? "general" : channel}
          botName={bot.name}
          onText={sendText}
          onCommand={sendCommand}
          command={(name) => commandText(bot, name)}
          above={
            <>
              {replying ? <ReplyingTo author={author.name} text={plain(replying.message.content ?? "").slice(0, 80)} onCancel={() => setReplying(null)} /> : null}
              <StagedFiles staged={staged.staged} onRemove={staged.remove} />
            </>
          }
          start={
            <>
              <PlacePicker place={place} me={me.name} channel={channel} hearsBots={!!check.data?.manifest?.hearBots} onChange={setPlace} />
              <AttachButton onFiles={staged.add} />
            </>
          }
          end={<VoiceButton onRecorded={(file, seconds) => void sendVoice(file, seconds)} />}
          ready={staged.ready}
          attached={staged.files.length}
          onFiles={staged.add}
        />
      </div>
      <TestData botId={bot.id} botName={bot.name} open={looking} onOpenChange={setLooking} />
      {copies ? <ServerCopyDialog bot={bot} open={pickingServer} onOpenChange={setPickingServer} returnFocus={more} /> : null}
      {editing?.messageId ? (
        <EditDialog
          who={editing.as ?? me.name}
          text={editing.message.content ?? ""}
          onClose={() => setEditing(null)}
          onSave={(text) => {
            void preview.edit(editing.messageId!, text, placeOf(editing));
            setEditing(null);
          }}
        />
      ) : null}
      {form ? (
        <FormDialog
          from={form.from}
          modal={form.modal}
          botId={bot.id}
          onClose={() => setForm(null)}
          onSubmit={(answers) => {
            void preview.submitForm(form.customId, answers, acting, form.opened);
            setForm(null);
          }}
        />
      ) : null}
      <AddToDiscord bot={bot} open={adding} returned={null} onOpenChange={setAdding} onDashboard={() => void navigate({ to: "/bots/$botId", params: { botId: bot.id } })} />
    </UnsavedGuarded></section>
  );
}

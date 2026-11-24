import { useQuery } from "@tanstack/react-query";
import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { TemplateStartCardBody } from "./template-start-card";
import type { StartAnswer, TemplateStartCard } from "@shared/template-starts";
import type { FilePart, ToolPart, UserChatMessage } from "@camelai/run/chat";
import { Check, ChevronRight, FlaskConical, LoaderCircle, Megaphone, Paperclip, RotateCw, Square, Users, Wrench, X } from "lucide-react";
import { watchAgent, type Watcher } from "@camelai/run/watch";
import { Fragment, type MouseEvent, type ReactNode, useEffect, useMemo, useState } from "react";
import { api, type Bot, type BuilderChat, type Me } from "@/api";
import { openPaywall } from "@/lib/paywall";
import { errorText } from "@/api/queries";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { Markdown } from "@/components/markdown";
import { usePageLinks } from "@/components/discord/page-link";
import { UserAvatar } from "@/components/user-menu";
import { type Block, chatRows, type Row } from "@/lib/chat-rows";
import { commandText } from "@/lib/commands";
import { findMentions } from "@/lib/mentions";
import { splitUserMessage, type TeamNote } from "@/lib/preview-news";
import { liveLine, rowStepLabel, workLine } from "@/lib/steps";
import { managerBriefId, workerLine } from "@/lib/workers";
import { discordTime, fullTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { releaseAnchors } from "@/lib/release-cards";
import { CARDS } from "./cards";
import { OpenPages } from "./dashboard-panel";
import { ReleaseCard } from "./release-card";
import { pageButtons, turnPages } from "./turn-pages";
import { useFileUrl } from "./use-file-url";

import { T } from "@/i18n";
import { useI18n } from "@/i18n";

const initial = "text-[0.42em] font-bold text-white";

/**
 * Text with the person's bots' @mentions as pills: clicking one opens it for building. Made in a useMemo, so it is
 * handed the translation rather than calling a hook itself.
 */
function withMentions(bots: readonly Bot[], onMention: (bot: Bot) => void, translateMessage: ReturnType<typeof useMessageTranslation>["t"]) {
  const names = bots.map((bot) => bot.name);
  return (text: string, key: string): ReactNode => {
    const mentions = findMentions(text, names);
    if (!mentions.length) return text;
    const out: ReactNode[] = [];
    let last = 0;
    for (const mention of mentions) {
      const bot = bots.find((candidate) => candidate.name === mention.name)!;
      out.push(text.slice(last, mention.start));
      out.push(
        <button
          key={`${key}-${mention.start}`}
          type="button"
          onClick={() => onMention(bot)}
          aria-label={translateMessage("@{value1}: open it for building", { value1: bot.name })}
          className="rounded-[3px] bg-dc-mention px-0.5 font-medium text-dc-mention-text hover:bg-brand hover:text-white"
        >
          @{text.slice(mention.start + 1, mention.end)}
        </button>,
      );
      last = mention.end;
    }
    out.push(text.slice(last));
    return out;
  };
}

/** Text still arriving: hide a "**" or "`" that hasn't closed yet, so half-written bold doesn't flash. */
function settle(text: string): string {
  let out = text;
  if ((out.match(/\*\*/g)?.length ?? 0) % 2) out = out.replace(/\*\*(?!.*\*\*)/s, "");
  if ((out.match(/`/g)?.length ?? 0) % 2) out = out.replace(/`(?!.*`)/s, "");
  return out;
}

const prose = "text-base leading-[1.375] break-words text-dc-text [overflow-wrap:anywhere] [&_code]:rounded-[4px] [&_code]:border [&_code]:border-input [&_code]:bg-dc-embed [&_code]:px-[3px] [&_code]:text-[85%] [&_strong]:font-semibold [&_strong]:text-dc-strong";

/** A message in Discord's layout: the avatar in a 72 px gutter, a header (name, time) unless it follows its author's last. */
function Message({ who, avatar, at, grouped, children, label }: { who: string; avatar: ReactNode; at: number; grouped: boolean; children: ReactNode; label: string }) {
  const { date, locale } = useI18n();
  return (
    <article aria-label={label} className={cn("group grid grid-cols-[72px_minmax(0,1fr)] py-0.5 pr-12 hover:bg-white/[0.025] max-md:pr-4", grouped ? "mt-0" : "mt-[17px]")}>
      <div className="flex justify-center pt-0.5">
        {grouped ? (
          <Tip text={fullTime(at, locale)} delay={300} lazy><time className="invisible text-[11px] leading-[22px] text-muted-foreground group-hover:visible">{date(at, { hour: "numeric", minute: "2-digit" })}</time></Tip>
        ) : (
          avatar
        )}
      </div>
      <div className="min-w-0">
        {grouped ? null : (
          <p className="flex flex-wrap items-baseline gap-x-1.5 leading-[22px]">
            <span className="font-medium text-dc-strong">{who}</span>
            <Tip text={fullTime(at, locale)} delay={300} lazy><time className="ml-0.5 text-xs text-muted-foreground">{discordTime(at, Date.now(), locale)}</time></Tip>
          </p>
        )}
        {children}
      </div>
    </article>
  );
}

/** Template starts use camel-builder's own message row, both pending and in history. */
export function TemplateStartMessage({ card, at, actions }: { card: TemplateStartCard; at: number; actions?: { answers: StartAnswer[]; busy: boolean; send: (text: string) => Promise<void> } }) {
  return <Message who="camel-builder" label="camel-builder" at={at} grouped={false} avatar={<CamelAvatar className="size-10" />}>
    <TemplateStartCardBody card={card} actions={actions} />
  </Message>;
}

/** A fold in the chat ("Updated mochi", "camel-builder saw what you tried"): the chevron, then its words. */
const FOLD = "flex max-w-full items-center gap-1.5 rounded-sm text-left enabled:hover:text-dc-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** How long each run of steps this page watched took (by its row's key): from its start to when it stopped being live. */
const WORK_TIMES = new Map<string, { start: number; ms?: number }>();

/**
 * camel-builder's work, folded into one line ("Updated mochi · checks passed", "Worked for 12s · 5 steps"), live while
 * it works ("Testing your bot…"); its steps inside, in plain words, with what it wrote on its way to them. A step that
 * failed and was followed by more is a snag it got past, not a failure; the line fails only when its last step did.
 */
function WorkRow({ row, bots }: { row: Extract<Row, { kind: "work" }>; bots: readonly Bot[] }) {
  const [open, setOpen] = useState(false);
  // camel-builder's links to the person's bots' pages, as pills.
  const pageLinks = usePageLinks(bots);
  const bot = bots.find((candidate) => candidate.name === row.bot);
  const words = { command: (name: string) => (bot ? commandText(bot, name) : `/${name}`), bot: row.bot };
  const live = row.live || row.parts.some((part) => part.state === "running" || part.state === "input_streaming");
  const failed = !live && row.parts.at(-1)?.state === "error";
  const [ms, setMs] = useState(() => WORK_TIMES.get(row.key)?.ms ?? null);
  useEffect(() => {
    const entry = WORK_TIMES.get(row.key);
    if (live) {
      if (!entry) WORK_TIMES.set(row.key, { start: row.startedAt ?? Date.now() });
    } else if (entry && entry.ms === undefined) {
      entry.ms = Date.now() - entry.start;
      setMs(entry.ms);
    }
  }, [live, row.key, row.startedAt]);
  const line = live ? { lead: liveLine(row.parts, words), detail: null } : workLine(row.parts, { ...words, ms });
  return (
    <div className="mt-2 grid grid-cols-[72px_minmax(0,1fr)] py-[3px] pr-12 text-[15px] text-muted-foreground hover:bg-white/[0.025] max-md:pr-4 [&+&]:mt-0">
      <span aria-hidden className="grid h-[22px] w-6 place-items-center justify-self-center">
        <Wrench className="size-4" />
      </span>
      <div className="min-w-0">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={FOLD}>
          <ChevronRight aria-hidden className={cn("size-3.5 flex-none transition-transform", open && "rotate-90")} />
          {live ? <LoaderCircle aria-hidden className="size-3.5 flex-none animate-spin" /> : null}
          <span className="min-w-0">
            <span>{translateText(line.lead)}</span>
            {line.detail ? <span className="text-muted-foreground/70"> · {translateText(line.detail)}</span> : null}
          </span>
          {live ? null : failed ? <X aria-hidden className="size-3.5 flex-none" /> : <Check aria-hidden className="size-3.5 flex-none text-dc-green-text" />}
        </button>
        {open ? (
          <ul className="mt-1.5 mb-0.5 grid max-w-[420px] gap-0.5 rounded-md border bg-dc-embed px-3 py-2 text-[13px] text-dc-text">
            {row.parts.map((part, index) => [
              // What it wrote on its way to this step, quietly, among the steps.
              ...row.notes.filter((note) => note.before === index).map((note, at) => (
                <li key={`${part.id}-note-${at}`} className="py-0.5 text-muted-foreground italic">
                  <Markdown text={note.text} link={pageLinks} />
                </li>
              )),
              <li key={part.id} className="flex items-center gap-1.5">
                {part.state === "running" || part.state === "input_streaming" ? (
                  <LoaderCircle aria-hidden className="size-3.5 flex-none animate-spin text-muted-foreground" />
                ) : part.state === "error" && (live || index < row.parts.length - 1) ? (
                  <RotateCw aria-hidden className="size-3.5 flex-none text-muted-foreground" />
                ) : part.state === "error" ? (
                  <X aria-hidden className="size-3.5 flex-none text-muted-foreground" />
                ) : (
                  <Check aria-hidden className="size-3.5 flex-none text-dc-green-text" />
                )}
                {translateText(rowStepLabel(row.parts, index, live, words))}
              </li>,
            ])}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A live worker's own messages, from its own stream (the chat's token, whose `children` scope reads camel-builder's
 * workers): its steps show wherever it runs, not only when camelRun relays them on camel-builder's stream. Null until
 * there are any.
 */
function useWorkerMessages(agentId: string | null, live: boolean): readonly unknown[] | null {
  const [messages, setMessages] = useState<readonly unknown[] | null>(null);
  useEffect(() => {
    if (!agentId || !live) return;
    let watcher: Watcher | null = null;
    let closed = false;
    api.workerToken().then(
      (first) => {
        if (closed) return;
        watcher = watchAgent({
          url: first.url, agentId, token: first.token, expiresAt: first.expiresAt,
          getToken: () => api.workerToken(),
          onChange: (state) => setMessages(state.partial ? [...state.messages, state.partial] : state.messages),
        });
      },
      // No stream of its own (mock mode, or a token refused): its sub-agent events still show its steps.
      () => {},
    );
    return () => {
      closed = true;
      watcher?.close();
    };
  }, [agentId, live]);
  return messages;
}

/**
 * A bot handed to its worker (work_on_bot): one line, live while it works ("Updating 🎲 mochi… Trying /mochi roll",
 * with a Stop for that worker only), then how it ended; what it answered inside.
 */
function WorkerRow({ row, bots }: { row: Extract<Row, { kind: "worker" }>; bots: readonly Bot[] }) {
  const { t: translateMessage } = useMessageTranslation();
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const bot = bots.find((candidate) => candidate.name === row.bot);
  const words = { command: (name: string) => (bot ? commandText(bot, name) : `/${name}`) };
  const name = bot ? `${bot.avatarEmoji} ${bot.name}` : (row.bot ?? "a bot");
  const settled = workerLine(row.part, row.notice, name, words).state !== "live";
  // A manager has no child stream. Its Stop targets this person's brief, not the shared agent.
  const briefId = row.manager ? managerBriefId(row.part) : null;
  // Reading lifecycle needs no AI turn or credit. A failed/undelivered notice must not leave "working" forever.
  const brief = useQuery({
    queryKey: ["manager-brief", briefId], queryFn: () => api.managerBrief(briefId!), enabled: !!briefId && !settled,
    refetchInterval: query => query.state.data && !["queued", "running"].includes(query.state.data.status) ? false : 10_000,
    retry: false,
  });
  const state = brief.data;
  const resolvedNotice = row.notice ?? (state && !["queued", "running"].includes(state.status) ? { agent: {
    kind: "notification" as const, agentId: row.agentId ?? "", name: `${row.bot}'s manager`, output: state.answer ?? undefined,
    status: state.status === "stopped" ? "aborted" : state.status === "failed" ? "failed" : "completed",
    ...(state.error ? { error: state.error } : {}),
  } } : null);
  const watched = useWorkerMessages(row.manager ? null : row.agentId, !settled);
  const line = workerLine(row.part, resolvedNotice, name, words, watched);
  const live = line.state === "live";
  const stop = async () => {
    if (row.manager ? !briefId : !row.agentId) return;
    setStopping(true);
    setStopError(null);
    try {
      if (briefId) { await api.stopManagerBrief(briefId); await brief.refetch(); }
      else if (row.agentId) await api.stopWorker(row.agentId);
    } catch (error) {
      setStopError(errorText(error));
      setStopping(false);
    }
  };
  const output = line.output;
  const detail = output?.summary || output?.questions?.length || resolvedNotice?.agent?.error;
  return (
    <div className="mt-2 grid grid-cols-[72px_minmax(0,1fr)] py-[3px] pr-12 text-[15px] text-muted-foreground hover:bg-white/[0.025] max-md:pr-4 [&+&]:mt-0">
      <span aria-hidden className="grid h-[22px] w-6 place-items-center justify-self-center">
        <Users className="size-4" />
      </span>
      <div className="min-w-0">
        <div className="flex max-w-full flex-wrap items-center gap-x-2">
          <button type="button" aria-expanded={open} disabled={!detail} onClick={() => setOpen(!open)} className={FOLD}>
            <ChevronRight aria-hidden className={cn("size-3.5 flex-none transition-transform", open && "rotate-90", !detail && "invisible")} />
            {live ? <LoaderCircle aria-hidden className="size-3.5 flex-none animate-spin" /> : null}
            <span className="min-w-0">{live && stopping ? translateMessage("Stopping {value1}…", { value1: name }) : line.text}</span>
            {live ? null : line.state === "done" ? <Check aria-hidden className="size-3.5 flex-none text-dc-green-text" /> : <X aria-hidden className="size-3.5 flex-none" />}
          </button>
          {live && (row.manager ? briefId : row.agentId) && !stopping ? (
            <button type="button" onClick={() => void stop()} aria-label={translateMessage("Stop working on {value1}", { value1: row.bot ?? "this bot" })} className="flex items-center gap-1 rounded-sm text-xs text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
              <Square aria-hidden className="size-3" />
               <T source={"Stop"} /></button>
          ) : null}
        </div>
        {stopError ? <p className="text-xs text-dc-red-text">{stopError}</p> : null}
        {open && detail ? (
          <div className="mt-1.5 mb-0.5 grid max-w-[520px] gap-1 rounded-md border bg-dc-embed px-3 py-2 text-[13px] text-dc-text">
            {output?.summary ? <p>{output.summary}</p> : null}
            {output?.questions?.length ? (
              <ul className="list-disc pl-4">
                {output.questions.map((question) => (
                  <li key={question}>{question}</li>
                ))}
              </ul>
            ) : null}
            {resolvedNotice?.agent?.error ? <p className="text-muted-foreground">{resolvedNotice.agent.error}</p> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** A worker's notification or message with no line above it (its call scrolled out of what's loaded). */
function NoticeRow({ row }: { row: Extract<Row, { kind: "notice" }> }) {
  const { t: translateMessage } = useMessageTranslation();
  const status = row.message.agent?.status;
  return (
    <div className="mt-2 grid grid-cols-[72px_minmax(0,1fr)] py-[3px] pr-12 text-[15px] text-muted-foreground max-md:pr-4 [&+&]:mt-0">
      <span aria-hidden className="grid h-[22px] w-6 place-items-center justify-self-center">
        <Users className="size-4" />
      </span>
      <p className="min-w-0">
        {row.message.agent?.kind === "message" ? translateMessage("A worker wrote to camel-builder ({value1})", { value1: row.message.agent.name }) : translateMessage("A worker {value1} ({value2})", { value1: status === "completed" ? "finished" : status === "aborted" ? "was stopped" : "stopped", value2: row.message.agent?.name ?? "" })}
      </p>
    </div>
  );
}

/**
 * A message from the camel team (the people who run camel bots), usually a reply to a report or a help request (HR-…):
 * never camel-builder's words, so never in its style. It waits in the chat until the person's next message, which
 * takes it to camel-builder; after that it shows just before that message.
 */
export function TeamMessage({ note, at }: { note: TeamNote; at: number }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t, locale } = useI18n();
  return (
    <article aria-label={t("camel team")} data-team-message={note.id} className="mt-[17px] grid grid-cols-[72px_minmax(0,1fr)] py-0.5 pr-12 max-md:pr-4">
      <div className="flex justify-center pt-0.5">
        <span aria-hidden className="grid size-10 place-items-center rounded-full bg-brand text-white">
          <Megaphone className="size-5" />
        </span>
      </div>
      <div className="min-w-0">
        <p className="flex flex-wrap items-baseline gap-x-1.5 leading-[22px]">
          <span className="font-medium text-dc-strong"><T source={"camel team"} /></span>
          <span className="rounded-[3px] bg-brand px-1 text-[10px] leading-4 font-semibold tracking-wide text-white uppercase"><T source={"Team"} /></span>
          <Tip text={fullTime(at, locale)} delay={300} lazy><time className="ml-0.5 text-xs text-muted-foreground">{discordTime(at, Date.now(), locale)}</time></Tip>
        </p>
        <div className="mt-0.5 max-w-[640px] rounded-md border border-l-4 border-input border-l-brand bg-dc-embed px-3 py-2">
          {note.report ? (
            <p className="mb-1 text-xs text-muted-foreground">
              {/^HR-/i.test(note.report.id) ? translateMessage("About your help request") : translateMessage("About your report")} <code className="font-mono">{note.report.id}</code>
              {note.report.summary ? `: ${note.report.summary}` : null}
            </p>
          ) : null}
          <p className={cn(prose, "whitespace-pre-wrap")}>{note.text}</p>
        </div>
      </div>
    </article>
  );
}

/** What the person tried in a test channel, sent along with their words for camel-builder: folded away under them. */
function NewsFold({ news }: { news: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-0.5 text-xs text-muted-foreground">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={FOLD}>
        <ChevronRight aria-hidden className={cn("size-3.5 flex-none transition-transform", open && "rotate-90")} />
        <FlaskConical aria-hidden className="size-3.5 flex-none" />
        <span className="min-w-0"><T source={"camel-builder saw what you tried in the test channel"} /></span>
      </button>
      {open ? <pre className="mt-1 max-w-[640px] overflow-x-auto rounded-md border border-input bg-dc-embed p-2 font-mono text-[12px] leading-snug whitespace-pre-wrap">{news}</pre> : null}
    </div>
  );
}

function UserText({ message, mentions, onRetry }: { message: UserChatMessage; mentions: ReturnType<typeof withMentions>; onRetry: () => void }) {
  const { t } = useI18n();
  // What the person tried in a test channel went along with it, for camel-builder: folded away under their words.
  const { news, text, files } = splitUserMessage(message);
  return (
    <>
      <div className={cn(prose, "whitespace-pre-wrap", message.status === "sending" && "opacity-60")}>{mentions(text, message.id)}</div>
      {files.length ? (
        <ul aria-label={t("Attached files")} className="mt-1 flex flex-wrap gap-2">
          {files.map((file) => (
            <li key={file.path} className="flex max-w-[240px] items-center gap-1.5 rounded-md border border-input bg-dc-embed px-2 py-1 text-xs text-dc-text">
              <Paperclip aria-hidden className="size-3.5 shrink-0 text-dc-muted" />
              <Tip text={file.name} cut>
                <span className="truncate">{file.name}</span>
              </Tip>
            </li>
          ))}
        </ul>
      ) : null}
      {news ? <NewsFold news={news} /> : null}
      {message.status === "failed" ? (
        <p className="flex flex-wrap items-center gap-x-2 text-sm text-dc-red-text">
           <T source={"Didn't send."} />{message.error?.message ? ` ${message.error.message}` : ""}
          {message.error?.code === "free_ai_used" ? (
            <button type="button" onClick={() => openPaywall("out")} className="rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
               <T source={"Get more AI"} /></button>
          ) : null}
          <button type="button" onClick={onRetry} className="rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
             <T source={"Try again"} /></button>
        </p>
      ) : null}
    </>
  );
}

/** An image camel-builder showed you (one it drew, say), as Discord shows one: it opens full size in a new tab. */
function PresentedImage({ part, chat }: { part: FilePart; chat: BuilderChat }) {
  const { url, state, broken, again, fresh } = useFileUrl(chat, part.path, part.url);
  if (state === "gone") return <p className="mt-1 text-sm text-muted-foreground"><T source={"This image isn't available any more. Ask camel-builder to draw a new one."} /></p>;
  if (state === "failed")
    return (
      <p className="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
         <T source={"The image didn't load."} /> <button type="button" onClick={again} className="rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
           <T source={"Try again"} /></button>
      </p>
    );
  const alt = part.caption || "Image from camel-builder";
  // Full size in a new tab, by a link asked for now: the one shown may have run out (links last 15 minutes).
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    fresh().then(
      (link) => (tab ? tab.location.replace(link) : window.open(link, "_blank", "noopener")),
      () => tab?.close(),
    );
  };
  return (
    <div className="mt-1">
      {url ? (
        <a href={url} target="_blank" rel="noreferrer" onClick={open} className="inline-block max-w-[min(100%,400px)] rounded-lg align-top focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          <img src={url} alt={alt} onError={broken} className="block h-auto max-h-[320px] w-auto max-w-full rounded-lg object-contain" />
        </a>
      ) : (
        <div role="img" aria-label={alt} className="size-[200px] rounded-lg bg-dc-embed" />
      )}
    </div>
  );
}

function BuilderBlock({ block, chat, bots, mentions, onMention }: { block: Block; chat: BuilderChat; bots: readonly Bot[]; mentions: ReturnType<typeof withMentions>; onMention: (bot: Bot) => void }) {
  const pageLinks = usePageLinks(bots);
  if (block.kind === "text")
    return (
      <div className={prose}>
        <Markdown blocks text={block.streaming ? settle(block.text) : block.text} plain={mentions} link={pageLinks} />
        {block.paywall ? <Button variant="blurple" size="sm" className="mt-1.5 h-7 px-3" onClick={() => openPaywall("out")}><T source={"Get more AI"} /></Button> : null}
      </div>
    );
  if (block.kind === "image") return <PresentedImage part={block.part} chat={chat} />;
  const Card = CARDS[block.card];
  return <Card part={block.part as ToolPart} chat={chat} bots={bots} onMention={onMention} />;
}

/**
 * The chat so far, laid out as Discord does. `working`: camel-builder is in the middle of a turn. `onOpenPage` shows a
 * bot's dashboard page in the preview window, for the "Open Leaderboard" buttons under a reply that changed one.
 */
export function ChatLog({ messages, chat, bots, me, working, onMention, onOpenPage }: {
  messages: Parameters<typeof chatRows>[0]; chat: BuilderChat; bots: readonly Bot[]; me: Me; working: boolean; onMention: (bot: Bot) => void; onOpenPage: (bot: string, page: string) => void;
}) {
  const { t } = useI18n();
  const { date } = useI18n();
  const credits = me.credits;
  const rows = useMemo(() => chatRows(messages, bots, credits), [messages, bots, credits]);
  const mentions = useMemo(() => withMentions(bots, onMention, t), [bots, onMention, t]);
  const anchors = useMemo(() => releaseAnchors(messages, bots), [messages, bots]);
  const opens = useMemo(() => pageButtons(rows, turnPages(messages, bots, working)), [rows, messages, bots, working]);
  /** The app's own parts after a row: the pages its turn changed, then the card for a bot's newest save or release. */
  const after = (row: Row) => {
    const pages = opens.get(row.key);
    const parts = row.kind === "work" ? row.parts.map((part) => part.id) : row.kind === "builder" ? row.blocks.filter((block) => block.kind === "card").map((block) => block.key) : [];
    return [
      ...(pages ? [<OpenPages key={`pages-${row.key}`} buttons={pages} working={working} onOpen={onOpenPage} />] : []),
      ...parts.flatMap((id) => {
        const anchor = anchors.get(id);
        const bot = anchor && bots.find((candidate) => candidate.id === anchor.bot);
        return anchor && bot ? [<ReleaseCard key={`release-${id}`} bot={bot} anchor={anchor} />] : [];
      }),
    ];
  };
  const view = (row: Row): ReactNode => {
    if (row.kind === "day")
      return (
        <div key={row.key} role="separator" className="mx-4 mt-6 mb-1 flex items-center gap-1 text-xs font-semibold text-muted-foreground before:h-px before:flex-1 before:bg-input after:h-px after:flex-1 after:bg-input [&+article]:mt-2">
          <span className="px-1">{date(row.at, { month: "long", day: "numeric", year: "numeric" })}</span>
        </div>
      );
    if (row.kind === "work") return <WorkRow key={row.key} row={row} bots={bots} />;
    if (row.kind === "worker") return <WorkerRow key={row.key} row={row} bots={bots} />;
    if (row.kind === "notice") return <NoticeRow key={row.key} row={row} />;
    if (row.kind === "user") {
      // The camel team's messages that went to camel-builder with it: shown as theirs, just before it.
      const { team, templateStart } = splitUserMessage(row.message);
      return (
        <Fragment key={row.key}>
          {templateStart ? <TemplateStartMessage card={templateStart} at={row.at} /> : null}
          {team.map((note) => (
            <TeamMessage key={note.id} note={note} at={row.at} />
          ))}
          <Message who={me.name} label={me.name} at={row.at} grouped={row.grouped && !team.length && !templateStart} avatar={<UserAvatar me={me} className="size-10 text-[40px]" initialClassName={initial} />}>
            <UserText message={row.message} mentions={mentions} onRetry={() => void chat.retry(row.message.id)} />
          </Message>
        </Fragment>
      );
    }
    return (
      <Message key={row.key} who="camel-builder" label={t("camel-builder")} at={row.at} grouped={row.grouped} avatar={<CamelAvatar className="size-10" />}>
        {row.blocks.map((block) => (
          <BuilderBlock key={block.key} block={block} chat={chat} bots={bots} mentions={mentions} onMention={onMention} />
        ))}
      </Message>
    );
  };
  return <>{rows.flatMap((row) => [view(row), ...after(row)])}</>;
}

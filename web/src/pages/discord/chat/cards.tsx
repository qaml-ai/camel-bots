import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import type { ChatInput, InputAnswer, InputValue, ToolPart } from "@camelai/run/chat";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Check, Lock, Rocket, Trash2, TriangleAlert, Undo2, X } from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { api, ApiError, collaborates, type Bot, type BuilderChat, type DiscordApp } from "@/api";
import { errorText, keys, storeApp, useApps, useBotSecrets, useMe, usePreviewServer, useServerProfile } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { PagePill } from "@/components/discord/page-link";
import { botPagePath } from "@shared/bot-page-places";
import { LinkField } from "../bot/invite-link";
import { Dots } from "@/components/discord/dots";
import { OwnAppPlanNote } from "@/components/discord/own-app-plan";
import { LiveAppChecks, NewAppSteps } from "@/components/discord/own-app-setup";
import { TokenField } from "@/components/discord/token-field";
import { setupFailed } from "@/lib/app-setup";
import { allChannelsWarning } from "@/lib/binding";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { type ApprovalContext, approvalWords, closedWords, type ApprovalWords } from "@/lib/approval";
import { otherLooks, otherLooksOnceSet, sharesAServer } from "@/lib/look-shown";
import { appBot, botById, choiceOptions, findBot, helloParts, pickServerChoice, pickServerText } from "@/lib/cards";
import { type CardKind, activitySetupBot, botSecretRequest, installRequestBot, secretRequestId, tokenRequestId } from "@/lib/chat-rows";
import { ClientSecretForm } from "@/components/discord/client-secret-form";
import { inputOutcome } from "@/lib/inputs";
import { ownAppLimit } from "@/lib/own-app-room";
import { pickKey } from "@/lib/server-copy";
import { UNKNOWN_BOT, editorApprovalReason, unknownBotReason } from "@shared/card-answers";
import { toolName } from "@/lib/steps";
import { faceOf } from "@/lib/rail";
import { cn } from "@/lib/utils";
import { setupProgress } from "../bot/page/in-discord/card";
import { useSetupState } from "../bot/page/in-discord/hooks";
import { firstChannel, remember, setupReady, sharedKey, type Setup } from "../bot/page/in-discord/logic";
import { SetupWindow } from "../bot/page/in-discord/setup";
import { useDashboardRows } from "../bot/page/page-tab";
import { AppTag } from "../create/discord-bits";
import { focusComposer, openServerPicker } from "./chat-store";

import {T, useI18n} from "@/i18n";

/**
 * Cards in camel-builder's messages, for the calls that wait on the person (camelRun inputs): which bot ("Which bot?"),
 * an approval (publish, roll back, delete), and a bot token (a url input at /connect/<id>). Each says how its call
 * went once it's settled, read from the call's result. Keyed by `CardKind` (`lib/chat-rows.ts`): add a kind there and
 * its card here.
 */
export interface CardProps {
  part: ToolPart;
  chat: BuilderChat;
  bots: readonly Bot[];
  /** A bot's @mention was clicked: open it for building. */
  onMention: (bot: Bot) => void;
}

export const CARDS: Record<CardKind, (props: CardProps) => ReactNode> = {
  question: QuestionCard,
  approval: ApprovalCard,
  token: TokenCard,
  install: InstallRequestCard,
  secret: SecretRequestCard,
  botSecret: BotSecretCard,
  activity: ActivitySetupCard,
  hello: HelloCard,
  pickServer: PickServerCard,
};

export const BLURPLE = "#5865f2";
export const GREEN = "#23a55a";
const RED = "#da373c";
const GREY = "#4e5058";

export function Embed({ accent, className, children }: { accent: string; className?: string; children: ReactNode }) {
  return (
    <div style={{ "--accent": accent } as CSSProperties} className={cn("mt-1.5 grid max-w-[440px] gap-1.5 rounded-[4px] border border-l-4 border-l-(--accent) bg-dc-embed pt-2.5 pr-3.5 pb-3.5 pl-3 whitespace-normal", className)}>
      {children}
    </div>
  );
}

/**
 * How a card's call ended, in a line. `todo`: not finished, and not failed either (a dashed ring, as Setup details marks
 * a step to come back to). `top`: a line that can wrap keeps its icon by the first line.
 */
export function Resolved({ tone = "ok", top, children }: { tone?: "ok" | "muted" | "warn" | "todo"; top?: boolean; children: ReactNode }) {
  const Icon = tone === "ok" ? Check : tone === "warn" ? TriangleAlert : X;
  const mark = cn("size-4 flex-none", top && "mt-0.5");
  return (
    <p className={cn("flex min-h-8 items-center gap-1.5 text-sm text-muted-foreground", top && "items-start py-1.5", tone === "warn" && "text-warning")}>
      {tone === "todo" ? (
        <span aria-hidden className={cn(mark, "rounded-full border-2 border-dashed border-[#5c5e66]")} />
      ) : (
        <Icon aria-hidden className={cn(mark, tone === "ok" && "text-dc-green-text")} />
      )}
      <span>{children}</span>
    </p>
  );
}

/** An answer that didn't go through: the card stays open to try again. */
function AnswerError({ input, local }: { input?: ChatInput; local: string | null }) {
  const text = local ?? (input?.error ? errorText(input.error) : null);
  return text ? (
    <p role="alert" className="text-sm text-dc-red-text">
      {text}
    </p>
  ) : null;
}

function Mention({ bot, onMention }: { bot: Bot; onMention: (bot: Bot) => void }) {
  return (
    <button type="button" onClick={() => onMention(bot)} className="rounded-[3px] bg-dc-mention px-0.5 font-medium text-dc-mention-text hover:bg-brand hover:text-white">
      @{bot.name}
    </button>
  );
}

/**
 * Answer an input, keeping what went wrong for the card. Once it's answered, the message box takes focus: the card's
 * buttons go away with it.
 */
function useAnswer(chat: BuilderChat) {
  const [problem, setProblem] = useState<string | null>(null);
  const answer = async (input: ChatInput, value: InputValue | null | InputAnswer) => {
    setProblem(null);
    try {
      await (value === null ? chat.decline(input) : chat.answer(input, value));
      if (!chat.getSnapshot().inputs.some((pending) => pending.id === input.id && pending.error)) focusComposer();
    } catch (error) {
      setProblem(errorText(error));
    }
  };
  return { problem, answer };
}

/** "Which bot?": camel-builder's question (ask_user), one button per answer. */
function QuestionCard({ part, chat, bots, onMention }: CardProps) {
  const { t: translateMessage } = useMessageTranslation();
  const input = part.state === "input_required" ? part.input : undefined;
  const questions = input?.detail.questions ?? (part.args?.questions as NonNullable<ChatInput["detail"]["questions"]> | undefined) ?? [];
  const question = questions[0];
  const { problem, answer } = useAnswer(chat);
  const [picked, setPicked] = useState<string | null>(null);
  const outcome = inputOutcome(part);
  if (!question) return null;
  if (input) {
    const busy = input.answering;
    return (
      <div className="mt-1.5 grid gap-2">
        <p className="font-medium text-dc-strong">{question.question}</p>
        <div className="flex flex-wrap items-center gap-2">
          {question.options.map((option) => {
            const bot = findBot(bots, option.label);
            const mine = busy && picked === option.label;
            return (
              <Tip key={option.label} text={busy ? null : option.description}>
                <Button
                  variant="grey"
                  size="sm"
                  disabled={busy && !mine}
                  aria-disabled={mine || undefined}
                  onClick={() => {
                    if (busy) return;
                    setPicked(option.label);
                    void answer(input, option.label);
                  }}
                  className="px-3"
                >
                  {bot ? <BotPicture {...faceOf(bot)} className="size-5 text-[20px]" /> : null}
                  {option.label}
                  {mine ? <Dots /> : null}
                </Button>
              </Tip>
            );
          })}
        </div>
        <AnswerError input={input} local={problem} />
      </div>
    );
  }
  const closed = closedWords(outcome);
  if (closed) return <Resolved tone="muted">{closed}</Resolved>;
  if (outcome === "declined") return <Resolved tone="muted"><T source={"Not answered"} /></Resolved>;
  if (outcome === "failed") return <Resolved tone="warn"><T source={"The question didn't go through"} /></Resolved>;
  // Answered (or on its way): what was picked.
  let label = picked;
  try {
    const answers = (JSON.parse(part.result?.text ?? "") as { answers?: Record<string, unknown> }).answers ?? {};
    const value = answers[question.question];
    label = Array.isArray(value) ? value.map(String).join(", ") : typeof value === "string" ? value : label;
  } catch {
    // Still on its way: what was clicked.
  }
  if (!label) return null;
  const bot = findBot(bots, label);
  return (
    <Resolved>
       <T source={"You picked"} /> {bot ? <Mention bot={bot} onMention={onMention} /> : label === "All bots" ? translateMessage("all bots") : label}
    </Resolved>
  );
}

/** A call's arguments in plain lines ("app: 1300…"), for a card that can't say in its own words what the call does. */
function Arguments({ input, args }: { input?: ChatInput; args: Record<string, unknown> }) {
  const preview = input?.detail.argumentsPreview;
  const entries = Object.entries(args);
  if (!entries.length && !preview) return <p className="text-[13px] text-muted-foreground"><T source={"It takes nothing else."} /></p>;
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 rounded-[4px] border border-input bg-black/20 px-2.5 py-1.5 font-mono text-[12.5px]">
      {preview && !entries.length ? (
        <dd className="col-span-2 break-all whitespace-pre-wrap">{preview}…</dd>
      ) : (
        entries.map(([key, value]) => (
          <div key={key} className="contents">
            <dt className="text-muted-foreground">{key}</dt>
            <dd className="break-all whitespace-pre-wrap text-dc-text">{typeof value === "string" ? value : JSON.stringify(value)}</dd>
          </div>
        ))
      )}
    </dl>
  );
}

/**
 * The pictures a look would get (set_bot_profile's picture and banner, files in camel-builder's workspace), shown as
 * they are through the chat's signed links; one that can't be shown says so in words.
 */
function NewPictures({ images, chat }: { images: NonNullable<ApprovalWords["images"]>; chat: BuilderChat }) {
  return (
    <div className="flex flex-wrap items-end gap-3 py-1">
      {images.map((image) => (
        <NewPicture key={image.label} label={image.label} path={image.path} chat={chat} />
      ))}
    </div>
  );
}

function NewPicture({ label, path, chat }: { label: "Picture" | "Banner"; path: string; chat: BuilderChat }) {
  const { t: translateMessage } = useMessageTranslation();
  const link = useQuery({ queryKey: ["builder", "file-url", path], queryFn: () => chat.fileUrl(path), staleTime: 60_000, retry: false });
  const [broken, setBroken] = useState(false);
  const banner = label === "Banner";
  return (
    <figure className="grid gap-1">
      {link.data && !broken ? (
        <img
          src={link.data}
          alt={banner ? translateMessage("Its new banner") : translateMessage("Its new picture")}
          onError={() => setBroken(true)}
          className={cn("border border-input bg-black/20 object-cover", banner ? "h-12 w-[120px] rounded-md" : "size-12 rounded-full")}
        />
      ) : link.isPending && !broken ? (
        <span aria-hidden className={cn("bg-black/20", banner ? "h-12 w-[120px] rounded-md" : "size-12 rounded-full")} />
      ) : null}
      <figcaption className="text-[12.5px] text-muted-foreground">{link.isError || broken ? translateMessage("{value1}: a new one", { value1: label }) : translateMessage("New {value1}", { value1: label.toLowerCase() })}</figcaption>
    </figure>
  );
}

function EditorInviteResult({ card, bot, botId }: { card: unknown; bot: Bot | null; botId: string | null }) {
  const { t } = useI18n();
  const { data } = useQuery({
    queryKey: ["editorInviteCard", botId, card],
    queryFn: () => api.editorInviteCard(botId!, card as string),
    enabled: !!bot && bot.sharing?.role !== "collaborator" && typeof card === "string" && !!card,
    retry: false,
  });
  if (!data || !bot || bot.sharing?.role === "collaborator") {
    return botId ? <PagePill bot={bot} place="editors" href={botPagePath(botId, "editors")} /> : null;
  }
  const who = "@" + data.username;
  return (
    <div className="basis-full">
      <div className="grid max-w-[440px] gap-1.5">
        <LinkField url={data.url} label={t("The link for {who}", { who })} copyText={t("Copy")} icon={<Lock aria-hidden className="size-4 flex-none text-dc-subtle" />} />
        <p className="text-[13px] text-muted-foreground">{t("Send it to {who}.", { who })}</p>
      </div>
    </div>
  );
}

/**
 * The person's one check before what can't be undone: publishing (a new version, or an earlier one again), rolling
 * back, deleting, or any other call that asks first. It runs only once they say so. Only for a bot they have: one
 * missing from their list is looked for again, and the card offers nothing until it's found.
 */
function ApprovalCard({ part, chat, bots }: CardProps) {
  const { locale } = useI18n();
  const client = useQueryClient();
  const input = part.state === "input_required" ? part.input : undefined;
  const args = (input?.detail.arguments ?? part.args ?? {}) as Record<string, unknown>;
  const data = part.result?.data as Record<string, unknown> | undefined;
  const tool = input?.detail.tool ?? part.name;
  const bot = botById(bots, args.bot) ?? appBot(bots, args.app) ?? botById(bots, (data?.bot as { id?: unknown } | undefined)?.id);
  // Its look (set_bot_profile): the servers where another bot's look shows, said only when there are some and only for
  // a bot with a look already, which stays behind it there (one without may have been added there first: not said);
  // whether a server has another Camel bot; and its look now, so removing what it doesn't have is left out.
  const looks = toolName(tool) === "set_bot_profile" && !!bot && !bot.app;
  const profile = useServerProfile(bot?.id ?? "", looks).data;
  // Its look as it was when asked: once answered, the look is the new one, so the card keeps what it said. Answered
  // before this page opened: unknown, so every change is said.
  const asked = useRef<ApprovalContext["current"]>(undefined);
  if (input && profile) asked.current = profile.profile;
  const pendingInvite = toolName(tool) === "invite_editor" && !!input && !!bot && bot.sharing?.role !== "collaborator";
  const secrets = useBotSecrets(bot?.id ?? "", pendingInvite);
  const context: ApprovalContext =
    looks && bot && profile
      ? { elsewhere: profile.profile ? otherLooks(profile.servers, bot.id) : otherLooksOnceSet(profile.servers), shared: sharesAServer(profile.servers), current: input ? profile.profile : asked.current }
      : { secrets: pendingInvite ? secrets.data?.secrets : undefined, locale };
  const words = approvalWords(tool, args, bot, data, context);
  const skippedUpdate = part.state === "done" && toolName(tool) === "update_templates" && typeof data?.status === "string" && data.status !== "applied";
  const outcome = skippedUpdate ? "failed" : inputOutcome(part);
  const { problem, answer } = useAnswer(chat);
  const [choice, setChoice] = useState<boolean | null>(null);
  // A bot the card names, not in the list: maybe made a moment ago. Read the list again, once.
  const unknown = !!input && typeof args.bot === "string" && !bot;
  const [looked, setLooked] = useState(false);
  useEffect(() => {
    if (!unknown || looked) return;
    void client.refetchQueries({ queryKey: keys.bots, exact: true }).finally(() => setLooked(true));
  }, [unknown, looked, client]);
  // Still not in the list: camel-builder named a bot they don't have (an id it made up, one deleted). Declined once,
  // with why, so it looks the bot up and asks again with a card that can be approved; Cancel stays, should that fail.
  const declined = useRef<string | null>(null);
  const missing = unknown && looked && typeof args.bot === "string" ? args.bot : null;
  const ownerOnly = bot?.sharing?.role === "collaborator" ? editorApprovalReason(toolName(tool)) : null;
  const reason = missing ? unknownBotReason(missing) : ownerOnly;
  useEffect(() => {
    if (!reason || !input || declined.current === input.id) return;
    declined.current = input.id;
    void answer(input, { action: "decline", content: { reason } });
  }, [reason, input, answer]);
  if (ownerOnly && (input || outcome === "declined")) return <AnswerError input={input} local={problem} />;
  if (unknown)
    return looked ? (
      // Nothing to approve: only a way to tell camel-builder no.
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Resolved tone="muted"><T source={"camel-builder named a bot that isn't in your list, so it's looking again."} /></Resolved>
        <Button variant="grey" size="sm" className="px-3.5" disabled={input?.answering} onClick={() => input && void answer(input, false)}>
           <T source={"Cancel"} /></Button>
        <AnswerError input={input} local={problem} />
      </div>
    ) : (
      <p aria-busy="true" className="mt-1.5 flex min-h-8 items-center gap-1.5 text-sm text-muted-foreground">
        <Dots />  <T source={"Looking for this bot…"} /></p>
    );

  // Declined for naming a bot they don't have (above): nothing was asked of them, so no card.
  if (outcome === "declined" && (part.result?.text ?? "").includes(UNKNOWN_BOT))
    return (
      <div className="mt-1.5">
        <Resolved tone="muted"><T source={"camel-builder named a bot that isn't in your list, so it looked again."} /></Resolved>
      </div>
    );

  // Done: green, except a bot deleted, which is nothing to celebrate.
  const accent = outcome === "done" ? (words.tone === "danger" ? GREY : GREEN) : words.tone === "danger" ? RED : BLURPLE;
  const closed = closedWords(outcome);
  const busy = input?.answering || part.state === "running";
  // camel-builder's own words about a release, kept apart from the card's.
  const summary = toolName(tool) === "publish_bot" && typeof args.summary === "string" && args.summary.trim() ? args.summary.trim() : null;

  const botId = bot?.id ?? (data?.bot as { id?: string } | undefined)?.id ?? (typeof args.bot === "string" ? args.bot : null);
  const hostsWarning = words.invite?.hostsWarning?.split("{link}");
  let footer: ReactNode;
  if (input && !busy) {
    footer = (
      <>
        <Button variant={words.tone} size="sm" className="px-3.5" onClick={() => (setChoice(true), void answer(input, true))}>
          {words.tone === "green" ? <Rocket aria-hidden /> : words.tone === "danger" && words.icon !== false ? <Trash2 aria-hidden /> : toolName(tool) === "rollback_bot" ? <Undo2 aria-hidden /> : null}
          {translateText(words.confirm)}
        </Button>
        <Button variant="grey" size="sm" className="px-3.5" onClick={() => (setChoice(false), void answer(input, false))}>
          {translateText(words.cancel)}
        </Button>
      </>
    );
  } else if (busy) {
    footer =
      choice === false ? (
        <Button variant="grey" size="sm" aria-disabled className="px-3.5">
          <Dots />
          <span className="sr-only"><T source={"Answering"} /></span>
        </Button>
      ) : (
        <Button variant={words.tone} size="sm" aria-disabled className="px-3.5">
          <Dots /> {translateText(words.busy)}
        </Button>
      );
  } else if (outcome === "done")
    footer = (
      <>
        <Resolved>{translateText(words.done)}</Resolved>
        {words.invite && <EditorInviteResult card={data?.card} bot={bot} botId={botId} />}
        {words.note ? <p className="basis-full text-[13px] text-muted-foreground">{translateText(words.note)}</p> : null}
      </>
    );
  else if (outcome === "declined") footer = <Resolved tone="muted">{translateText(words.declined)}</Resolved>;
  else if (closed) footer = <Resolved tone="muted">{closed}</Resolved>;
  else if (outcome === "failed") {
    const detail = skippedUpdate ? data?.whatHappened : part.result?.text;
    footer = <Resolved tone="warn">{`${translateText(words.failed)}. ${detail ?? ""}`.trim()}</Resolved>;
  }

  return (
    <>
      <Embed accent={accent}>
        <p className="font-semibold text-dc-strong">{translateText(words.title)}</p>
        {words.images ? <NewPictures images={words.images} chat={chat} /> : null}
        <p className="text-sm">{translateText(words.detail)}</p>
        {hostsWarning && bot ? (
          <p className="text-sm">{hostsWarning[0]}<PagePill bot={bot} place="secrets" href={botPagePath(bot.id, "secrets")} />{hostsWarning[1]}</p>
        ) : null}
        {/* A call it has no words for: what it would run with, as it is. */}
        {words.generic ? <Arguments input={input} args={args} /> : null}
        {summary ? (
          <p className="text-[13px] text-muted-foreground">
             <T source={"camel-builder's note:"} /> <q className="italic">{summary}</q>
          </p>
        ) : null}
      </Embed>
      <div className="mt-2 flex flex-wrap items-center gap-2">{footer}</div>
      <AnswerError input={input} local={problem} />
    </>
  );
}

/**
 * camel-builder asking for a bot token: the private token field, on this page, never in the chat. The token goes to
 * Camel (POST /api/builder/token-requests/{id}), which answers camel-builder's call; if it can't, this page does, and
 * if that fails too, the card says so, with a way to try again. A new app with no room for it on their plan (a request
 * from before camel-builder was refused it first): the plan it comes with, and See plans, instead of the steps.
 */
function TokenCard({ part, chat, bots }: CardProps) {
  const { t } = useI18n();
  const client = useQueryClient();
  const input = part.state === "input_required" ? part.input : undefined;
  const id = tokenRequestId(input?.detail.url);
  // Read again on coming back to the tab: the token may have gone in on its page meanwhile (a DM's link).
  const request = useQuery({ queryKey: ["builder", "token-requests", id], queryFn: () => api.tokenRequest(id!), enabled: !!id, retry: false, refetchOnWindowFocus: true });
  const me = useMe().data;
  const apps = useApps(false).data;
  const planFull = request.data?.purpose === "connect" ? ownAppLimit(me, apps) : null;
  const [connected, setConnected] = useState<DiscordApp | null>(null);
  const [codeGrant, setCodeGrant] = useState(false);
  const [checking, setChecking] = useState(false);
  const { problem, answer } = useAnswer(chat);
  const outcome = inputOutcome(part);
  const data = part.result?.data as { done?: boolean; app?: { id: string; name: string } } | undefined;
  const forBot = findBot(bots, request.data?.bot?.id) ?? findBot(bots, part.args?.bot);
  const title =
    request.data?.purpose === "replace"
      ? translateText("New token for {value1}", { value1: String(request.data.app?.name ?? "your Discord app") })
      : forBot
        ? translateText("Connect {value1}'s Discord app", { value1: String(forBot.name) })
        : "Connect your Discord app";

  // The token went in on the request's own page (/connect/<id>, a DM's link) while this card still waits.
  const addedThere = !connected && !!input && request.data?.state === "done" ? request.data.app : null;
  // Done: only that it came through, never the token.
  const app = connected ?? addedThere ?? (outcome === "done" && data?.done ? data.app : null);
  if (app) {
    const picture = connected?.avatarUrl ?? null;
    // Connected, but camel-builder hasn't heard: the answer that tells it didn't go through (or the page's, when the
    // server couldn't give it: the card still waits).
    const unheard = !!input && (!!input.error || !!problem || !!addedThere) && !input.answering;
    return (
      <>
        <Embed accent={GREEN} className="grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3">
          <div className="grid gap-1.5">
            <p className="flex flex-wrap items-center gap-1.5 font-semibold text-dc-strong">
               <T source={"Connected:"} /> {app.name} <AppTag />
            </p>
            <p className="flex items-start gap-1.5 text-xs leading-4 text-muted-foreground">
              <Lock aria-hidden className="mt-0.5 size-3 shrink-0" />
              <span>
                 <T source={"Token saved privately."} /> <span className="whitespace-nowrap"><T source={"camel-builder"} /></span>  <T source={"never saw it. Keep it private: don't reset it again or paste it anywhere else, or Discord turns it off."} /></span>
            </p>
          </div>
          {picture ? <img src={picture} alt={t("")} className="size-12 rounded-full" /> : null}
        </Embed>
        {connected && request.data?.purpose !== "replace" ? <ConnectedChecks app={connected} codeGrant={codeGrant} /> : null}
        {unheard ? (
          <>
            <AnswerError input={input} local={problem} />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Button variant="blurple" size="sm" className="px-3.5" onClick={() => void answer(input!, true)}>
                 <T source={"Tell camel-builder"} /></Button>
            </div>
          </>
        ) : null}
      </>
    );
  }
  if (!input) {
    const closed = closedWords(outcome);
    if (closed) return <Resolved tone="muted">{closed}</Resolved>;
    if (outcome === "declined" || (outcome === "done" && data?.done === false)) return <Resolved tone="muted"><T source={"No token added"} /></Resolved>;
    if (outcome === "failed") return <Resolved tone="warn"><T source={"The token request didn't go through"} /></Resolved>;
    return null;
  }
  return (
    <>
      <Embed accent={BLURPLE}>
        <p className="font-semibold text-dc-strong">{title}</p>
        {planFull ? <OwnAppPlanNote limit={planFull} placement="token_request" /> : null}
        {request.data && request.data.purpose !== "replace" && !planFull ? <NewAppSteps /> : null}
        {planFull ? null : <TokenField
          submitLabel="Connect"
          autoFocus
          appId={request.data?.app?.id}
          onToken={async (token) => {
            if (!id) throw new Error("This request isn't there anymore.");
            setChecking(true);
            try {
              const check = await api.checkAppToken(token).catch(setupFailed);
              const done = await api.submitTokenRequest(id, token).catch((error: unknown) => {
                // Closed meanwhile (a token went in on its page): read it again, so the card shows where it stands.
                if (error instanceof ApiError && error.status === 409) void client.invalidateQueries({ queryKey: ["builder", "token-requests", id] });
                return setupFailed(error);
              });
              setCodeGrant(check.requiresCodeGrant);
              storeApp(client, done.app);
              void client.invalidateQueries({ queryKey: keys.apps });
              setConnected(done.app);
              // The server couldn't answer camel-builder's call: this page does.
              if (!done.answered) await answer(input, true);
            } finally {
              setChecking(false);
            }
          }}
        />}
        {request.isError ? <p className="text-sm text-dc-red-text">{errorText(request.error)}</p> : null}
      </Embed>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button variant="grey" size="sm" className="px-3.5" disabled={checking || input.answering} onClick={() => void answer(input, null)}>
           <T source={"Not now"} /></Button>
      </div>
      <AnswerError input={input} local={problem} />
    </>
  );
}

/** Once the card connected a new app: its live checks (intents one click each) and the button adding it to a server. */
function ConnectedChecks({ app, codeGrant }: { app: DiscordApp; codeGrant: boolean }) {
  return (
    <div className="mt-2">
      <LiveAppChecks app={app} codeGrant={codeGrant} />
    </div>
  );
}

/**
 * request_install: camel-builder offers to add a bot to Discord. Add to Discord opens Discord's own screen (the input's
 * page) in a new tab, where the person picks a server and a channel; the app answers the call once the bot is in one,
 * so this card settles by itself. Not now declines.
 */
function InstallRequestCard({ part, chat, bots, onMention }: CardProps) {
  const { t: translateMessage } = useMessageTranslation();
  const input = part.state === "input_required" ? part.input : undefined;
  const url = input?.detail.url;
  const bot = botById(bots, installRequestBot(url)) ?? findBot(bots, part.args?.bot);
  const { problem, answer } = useAnswer(chat);
  const [opened, setOpened] = useState(false);
  const outcome = inputOutcome(part);
  const data = part.result?.data as { done?: boolean; guild?: { name?: string | null }; channel?: { name?: string | null }; allChannels?: boolean } | undefined;
  // Asked for every channel of the server (not only the one Discord's screen picks).
  const every = part.args?.allChannels === true;
  if (!input) {
    if (outcome === "done" && data?.done) {
      const where = data.allChannels ? translateText("every channel of {value1}", { value1: String(data.guild?.name ?? translateText("that server")) }) : data.channel?.name ? `#${data.channel.name}${data.guild?.name ? translateText(" on {value1}", { value1: String(data.guild.name) }) : ""}` : "Discord";
      return <Resolved>{bot ? translateMessage("@{value1} is in {value2}", { value1: bot.name, value2: where }) : translateMessage("Added to {value1}", { value1: where })}</Resolved>;
    }
    const closed = closedWords(outcome);
    if (closed) return <Resolved tone="muted">{closed}</Resolved>;
    if (outcome === "declined" || (outcome === "done" && data?.done === false)) return <Resolved tone="muted"><T source={"Not added for now"} /></Resolved>;
    if (outcome === "failed") return <Resolved tone="warn">{part.result?.text || translateMessage("It wasn't added")}</Resolved>;
    return null;
  }
  return (
    <Embed accent={BLURPLE}>
      <p className="text-sm font-semibold text-dc-strong">
         <T source={"Add"} /> {bot ? <Mention bot={bot} onMention={onMention} /> : translateMessage("it")}  <T source={"to"} /> {every ? translateMessage("every channel of a server") : translateMessage("Discord")}
      </p>
      <p className="text-[13px] text-muted-foreground">
        {every
          ? translateMessage("Discord's own screen picks the server, in a new tab: it hears all of its channels. This updates once it's in.")
          : translateMessage("Discord's own screen picks the server, in a new tab, then its page picks the channel. This updates once it's in.")}
      </p>
      {every ? (
        <p role="note" className="text-[13px] text-dc-strong">
          {allChannelsWarning(bot ? bot.name : translateText("It"), bot?.app?.name ?? "camel bots", translateText("that server"))}
        </p>
      ) : null}
      <AnswerError input={input} local={problem} />
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <Button
          variant="blurple"
          size="sm"
          className="px-3.5"
          disabled={input.answering}
          onClick={() => {
            if (url) window.open(url, "_blank", "noopener");
            setOpened(true);
          }}
        >
           <T source={"Add to Discord"} /></Button>
        <Button variant="grey" size="sm" className="px-3.5" disabled={input.answering} onClick={() => void answer(input, null)}>
           <T source={"Not now"} /></Button>
        {opened ? (
          <span aria-live="polite" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <Dots />  <T source={"Waiting for Discord…"} /></span>
        ) : null}
      </div>
    </Embed>
  );
}

/**
 * request_bot_secret: an API key or token for a bot's code (ctx.secrets.NAME). The card opens the bot's page (Settings →
 * Secrets, its form open on the name), where the value is pasted: never here, so it never sits in the chat. The server
 * answers the call once it's saved there.
 */
function BotSecretCard({ part, chat, bots, onMention }: CardProps) {
  const { t: translateMessage } = useMessageTranslation();
  const input = part.state === "input_required" ? part.input : undefined;
  const url = input?.detail.url;
  const asked = botSecretRequest(url);
  const bot = botById(bots, asked?.bot ?? null) ?? findBot(bots, part.args?.bot);
  const name = asked?.name ?? (typeof part.args?.name === "string" ? part.args.name : "the secret");
  const { problem, answer } = useAnswer(chat);
  const [opened, setOpened] = useState(false);
  const outcome = inputOutcome(part);
  const data = part.result?.data as { done?: boolean } | undefined;
  if (!input) {
    if (outcome === "done" && data?.done) return <Resolved>{name}  <T source={"is saved"} />{bot ? translateMessage(" for @{value1}", { value1: bot.name }) : ""}</Resolved>;
    const closed = closedWords(outcome);
    if (closed) return <Resolved tone="muted">{closed}</Resolved>;
    if (outcome === "declined" || (outcome === "done" && data?.done === false)) return <Resolved tone="muted">{name}  <T source={"not added for now"} /></Resolved>;
    if (outcome === "failed") return <Resolved tone="warn">{part.result?.text || translateMessage("{value1} wasn't added", { value1: name })}</Resolved>;
    return null;
  }
  return (
    <Embed accent={BLURPLE}>
      <p className="text-sm font-semibold text-dc-strong">
         <T source={"Add"} /> <code className="font-mono">{name}</code>  <T source={"for"} /> {bot ? <Mention bot={bot} onMention={onMention} /> : translateMessage("your bot")}
      </p>
      <p className="text-[13px] text-muted-foreground"><T source={"Paste it on its page, in a new tab: it's kept encrypted there and never goes into this chat. This updates once it's saved."} /></p>
      <AnswerError input={input} local={problem} />
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <Button
          variant="blurple"
          size="sm"
          className="px-3.5"
          disabled={input.answering}
          onClick={() => {
            if (url) window.open(url, "_blank", "noopener");
            setOpened(true);
          }}
        >
          <Lock aria-hidden />
           <T source={"Add it on its page"} /></Button>
        <Button variant="grey" size="sm" className="px-3.5" disabled={input.answering} onClick={() => void answer(input, null)}>
           <T source={"Not now"} /></Button>
        {opened ? (
          <span aria-live="polite" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <Dots />  <T source={"Waiting for it…"} /></span>
        ) : null}
      </div>
    </Embed>
  );
}

/** Where a line's {bot} goes, so the bot's @name shows there in bold, as an approval's title names it (`named`). */
const NAME = "\u0000";
const named = (line: string, bot: Bot): ReactNode => {
  const at = line.indexOf(NAME);
  return at < 0 ? line : <>{line.slice(0, at)}<strong className="font-semibold text-dc-strong">@{bot.name}</strong>{line.slice(at + NAME.length)}</>;
};
/** A link-style action at the end of a resolved line: a 32px hit area, for a finger, that doesn't move the line. */
const LINE_LINK = "-mx-1 -my-1.5 inline-flex items-center gap-0.5 rounded-sm px-1 py-1.5 font-medium text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring";

/** request_activity_setup's result (src/api/builder.ts): hints only, as the card shows the bot as it is now. */
type ActivitySetupResult = { done?: boolean; needsPage?: boolean; onCamelsApp?: boolean; onlyOwner?: string; already?: boolean; closed?: boolean };

/**
 * request_activity_setup: camel-builder offers to put a bot's dashboard inside Discord (a Discord Activity). On camelBot
 * there is nothing to set up. On the bot's own app its owner does 4 steps in Discord's Developer Portal, in the
 * Dashboard tab's own window, over the chat. The server answers the call once the dashboard can open there (steps 2
 * and 3), often while the owner is still on step 4, so the window lives in this card's state and stays open; closing it
 * before then, or Not now, says no for now. The card shows the bot as it is now (its query, which the window's checks
 * read again), never just the call's result.
 */
function ActivitySetupCard({ part, chat, bots }: CardProps) {
  const { t } = useI18n();
  const input = part.state === "input_required" ? part.input : undefined;
  const data = part.result?.data as ActivitySetupResult | undefined;
  const listed = botById(bots, activitySetupBot(part.input?.detail.url)) ?? findBot(bots, part.args?.bot);
  const live = useQuery({ queryKey: keys.bot(listed?.id ?? ""), queryFn: () => api.bot(listed!.id), enabled: !!listed, refetchOnWindowFocus: true });
  const bot = listed ? (live.data ?? listed) : null;
  const me = useMe();
  const { app, status, done, mark, lastChecks } = useSetupState(bot);
  const owner = !!bot && !collaborates(bot) && !data?.onlyOwner;
  const [setup, setSetup] = useState<Setup | null>(null);
  // The window names the first page (and admins' Settings), so only a card that can open it reads them.
  const { rows } = useDashboardRows(app && owner && (!done || setup) ? bot : null);
  const { problem, answer } = useAnswer(chat);
  const outcome = inputOutcome(part);
  const close = () => {
    setSetup(null);
    // Once it can open, the server answers the call; before then, closing the window is a no for now.
    if (input && !setupReady(app?.activity)) void answer(input, null);
  };
  // Ready before the card was there for the server to answer (it became ready as the call started): say so here, once.
  // The server reads the app again, so this answer can't make it look ready.
  const ready = !!input && setupReady(app?.activity);
  const answered = useRef(false);
  useEffect(() => {
    if (!ready || !input || input.answering || answered.current) return;
    answered.current = true;
    void answer(input, true);
  }, [ready, input, answer]);
  // Always the second child, whatever the card shows, so the window stays open as the call settles and the bot changes.
  const sheet = bot && app && owner && setup
    ? <SetupWindow bot={bot} app={app} rows={rows} initial={setup} statuses={status} lastChecks={lastChecks} onMark={mark} onClose={close} />
    : null;
  const { count, next } = bot ? setupProgress(t, bot, status) : { count: 0, next: "" };
  let body: ReactNode = null;
  if (outcome === "failed") body = <Resolved tone="warn">{part.result?.text || t("The setup request didn't go through")}</Resolved>;
  // Still being worked out on the server (the first round, or the replay after an answer): nothing to say yet.
  else if (!input && (part.state === "running" || part.state === "input_streaming")) body = null;
  else if (!bot || data?.needsPage) body = null;
  // It opens inside Discord, whether on camelBot (nothing to set up) or on its own app with all 4 steps done: one look.
  else if (!app ? me.data?.sharedActivity : done) {
    const channel = firstChannel(bot);
    const try_ = (
      <a href={channel ? `https://discord.com/channels/${channel.guildId}/${channel.channelId}` : "https://discord.com/app"} target="_blank" rel="noreferrer" className={LINE_LINK}
        onClick={() => { if (!app) remember(sharedKey(bot.id)); }}>
        {t("Try it in Discord")}
        <ArrowUpRight aria-hidden className="size-3.5" />
      </a>
    );
    body = (
      <Resolved top>
        {named(t("{bot}'s dashboard opens inside Discord.", { bot: NAME }), bot)}{" "}
        {/* On camelBot, how members open it comes before the link, so the link ends what's said. */}
        {app ? try_ : <span className="mt-0.5 block text-[13px] leading-[18px]">{t("Nothing to set up. Members press the App Launcher next to the message box, pick camelBot, then Launch.")}{" "}{try_}</span>}
      </Resolved>
    );
  } else if (!app) body = null;
  else if (!owner) {
    const ownerName = bot.sharing?.ownerName || data?.onlyOwner;
    body = <Resolved tone="muted">{ownerName ? t("Only {owner}, its owner, can set this up.", { owner: ownerName }) : t("Only the bot's owner can set this up.")}</Resolved>;
  } else if (input)
    body = (
      <Embed accent={BLURPLE}>
        <p className="text-sm font-semibold text-dc-strong">{named(t("Put {bot}'s dashboard inside Discord", { bot: NAME }), bot)}</p>
        <p className="text-[13px] text-muted-foreground">
          {count ? t("{n} of 4 done. {next}", { n: count, next }) : named(t("4 steps in Discord's Developer Portal, its site for bot makers. About 5 minutes. {bot} stays online.", { bot: NAME }), bot)}
        </p>
        <AnswerError input={input} local={problem} />
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {/* "Continue", short: it sits by Not now on a phone. The line above already says what's next. */}
          <Button variant="blurple" size="sm" className="px-3.5" disabled={input.answering} onClick={() => setSetup({})}>
            {count ? t("Continue") : t("Set it up")}
          </Button>
          <Button variant="grey" size="sm" className="px-3.5" disabled={input.answering} onClick={() => void answer(input, null)}>
            {t("Not now")}
          </Button>
        </div>
      </Embed>
    );
  // The call is over (Not now, closed, or an older card) and the setup isn't finished: where it stands, a way back in.
  else
    body = (
      <Resolved tone="todo" top>
        {count ? t("{n} of 4 done.", { n: count }) : t("Not set up yet.")}{" "}
        <button type="button" onClick={() => setSetup({})} className={LINE_LINK}>
          {count ? t("Continue setup") : t("Set it up")}
        </button>
      </Resolved>
    );
  return (
    <>
      {body}
      {sheet}
    </>
  );
}

/** The test server's choices, then a link to the picker when they choose Another server. */
function PickServerCard({ part, chat }: CardProps) {
  const { t } = useI18n();
  const input = part.state === "input_required" ? part.input : undefined;
  const { problem, answer } = useAnswer(chat);
  const [choice, setChoice] = useState<string | null>(null);
  const outcome = inputOutcome(part);
  const data = part.result?.data as { done?: boolean; testServer?: { copies?: string; madeUp?: boolean }; audience?: string } | undefined;
  if (!input) {
    if (outcome === "done" && data?.done) {
      if (data.testServer?.copies) return <Resolved>{t("The test channel copies {server}.", { server: data.testServer.copies })}</Resolved>;
      if (data.testServer?.madeUp) return <Resolved>{t("The test channel keeps the made-up server.")}</Resolved>;
      if (data.audience === "many") return <Resolved>{t("For lots of servers. Each server's staff pick its channels and roles.")}</Resolved>;
    }
    const closed = closedWords(outcome);
    if (closed) return <Resolved tone="muted">{closed}</Resolved>;
    if (outcome === "declined" || (outcome === "done" && data?.done === false)) return <Resolved tone="muted">{t("Not now")}</Resolved>;
    if (outcome === "failed") return <Resolved tone="warn">{part.result?.text || t("The server wasn't picked")}</Resolved>;
    return null;
  }
  const form = choiceOptions(input);
  const { intro, text } = helloParts(input.message);
  const busy = input.answering;
  const url = input.detail.url;
  // Another server, here on the web: its link is this app's test channel picker (`/?copyServer=<bot id>`), so it opens
  // in place, and picking there answers the card.
  const here = url ? pickerHere(url) : null;
  return (
    <Embed accent={BLURPLE}>
      <p className="text-sm font-semibold text-dc-strong">{pickServerText(input.kind === "url" ? input.message : intro)}</p>
      {input.kind === "form" && text ? <p className="text-[13px] text-muted-foreground">{pickServerText(text)}</p> : null}
      <AnswerError input={input} local={problem} />
      <div className="mt-1 flex flex-wrap items-center gap-2">
        {form?.options.map((option) => (
          <Button
            key={option.value}
            variant={option.value === "another" || option.value === "many" ? "grey" : "blurple"}
            size="sm"
            className="px-3.5"
            disabled={busy}
            onClick={() => (setChoice(option.value), void answer(input, { [form.field]: option.value }))}
          >
            {busy && choice === option.value ? <Dots /> : null}
            {pickServerChoice(option)}
          </Button>
        ))}
        {input.kind === "url" ? (
          <>
            <Button variant="blurple" size="sm" className="px-3.5" disabled={busy} onClick={() => (here ? openServerPicker(here, null) : url && window.open(url, "_blank", "noopener"))}>
              {t("Pick the server")}
            </Button>
            <Button variant="grey" size="sm" className="px-3.5" disabled={busy} onClick={() => (setChoice("done"), void answer(input, true))}>
              {busy && choice === "done" ? <Dots /> : null}
              {t("Done")}
            </Button>
            {here ? <AnswerOnPick bot={here} onPicked={() => (setChoice("done"), void answer(input, true))} /> : null}
          </>
        ) : null}
        <Button variant="grey" size="sm" className="px-3.5" disabled={busy} onClick={() => (setChoice("no"), void answer(input, null))}>
          {busy && choice === "no" ? <Dots /> : null}
          {t("Not now")}
        </Button>
      </div>
    </Embed>
  );
}

/** The bot whose server picker a link opens, when it's this app's own (`/?copyServer=<bot id>`); else null. */
function pickerHere(url: string): string | null {
  try {
    const link = new URL(url, window.location.origin);
    return link.origin === window.location.origin ? link.searchParams.get("copyServer") : null;
  } catch {
    return null;
  }
}

/** Answers the card once the bot's test channel copies another server, or the made-up one by choice, than it did. */
function AnswerOnPick({ bot, onPicked }: { bot: string; onPicked: () => void }) {
  const server = usePreviewServer(bot);
  const now = pickKey(server.data);
  const first = useRef<string | undefined>(undefined);
  const done = useRef(false);
  useEffect(() => {
    if (now === undefined || done.current) return;
    if (first.current === undefined) first.current = now;
    else if (now !== first.current) {
      done.current = true;
      onPicked();
    }
  }, [now, onPicked]);
  return null;
}

/**
 * post_hello: a bot's hello (src/api/first-users.ts), in its words, posted once as the bot when the person says so.
 * The card's words are the call's own (its form's message: the offer, then the hello). Post it posts it; Copy it copies
 * the words to post them yourself; Not now closes it; a reply closes it too, and camel-builder asks again with what
 * they said.
 */
function HelloCard({ part, chat }: CardProps) {
  const { t: translateMessage } = useMessageTranslation();
  const input = part.state === "input_required" ? part.input : undefined;
  const { problem, answer } = useAnswer(chat);
  const [choice, setChoice] = useState<"post" | "copy" | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const outcome = inputOutcome(part);
  const data = part.result?.data as { posted?: boolean; copied?: boolean; channel?: string; url?: string; refused?: string; text?: string } | undefined;
  if (!input) {
    const said = data?.text ? <blockquote className="border-l-4 border-dc-faint py-0.5 pl-3 whitespace-pre-wrap text-sm text-dc-text">{data.text}</blockquote> : null;
    if (outcome === "done" && data?.posted) {
      return (
        <div className="mt-1.5 grid max-w-[440px] gap-1.5">
          {said}
          <Resolved>
             <T source={"Posted in"} /> {data.channel ?? translateMessage("its channel")}.{" "}
            {data.url ? (
              <a href={data.url} target="_blank" rel="noreferrer" className="font-medium text-dc-link hover:underline">
                 <T source={"See it in Discord"} /></a>
            ) : null}
          </Resolved>
        </div>
      );
    }
    if (outcome === "done" && data?.copied) return <Resolved><T source={"Copied. You'll post it yourself."} /></Resolved>;
    if (outcome === "done" && data?.refused) return <Resolved tone="warn">{data.refused}</Resolved>;
    const closed = closedWords(outcome);
    if (closed) return <Resolved tone="muted">{closed}</Resolved>;
    if (outcome === "declined" || (outcome === "done" && data?.posted === false)) return <Resolved tone="muted"><T source={"Not now"} /></Resolved>;
    if (outcome === "failed") return <Resolved tone="warn">{part.result?.text || translateMessage("It wasn't posted")}</Resolved>;
    return null;
  }
  const { intro, text } = helloParts(input.message);
  const busy = input.answering;
  const copy = () =>
    void navigator.clipboard.writeText(text).then(
      () => {
        setChoice("copy");
        void answer(input, { hello: "copy" });
      },
      () => setCopyFailed(true),
    );
  return (
    <Embed accent={GREEN}>
      <p className="text-sm text-dc-strong">{intro}</p>
      <blockquote className="border-l-4 border-dc-faint py-0.5 pl-3 whitespace-pre-wrap text-sm text-dc-text">{text}</blockquote>
      <AnswerError input={input} local={problem} />
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <Button variant="green" size="sm" className="px-3.5" disabled={busy} onClick={() => (setChoice("post"), void answer(input, { hello: "post" }))}>
          {busy && choice === "post" ? <Dots /> : null}
           <T source={"Post it"} /></Button>
        <Button variant="grey" size="sm" className="px-3.5" disabled={busy} onClick={copy}>
          {busy && choice === "copy" ? <Dots /> : null}
          {copyFailed ? translateMessage("Select it and copy") : translateMessage("Copy it")}
        </Button>
        <Button variant="grey" size="sm" className="px-3.5" disabled={busy} onClick={() => void answer(input, null)}>
           <T source={"Not now"} /></Button>
      </div>
    </Embed>
  );
}

/**
 * request_client_secret: the person pastes their own Discord app's client secret here (or on its page, from a DM), with
 * the redirect to add first. It goes to camel bots only (POST /api/builder/secret-requests/:id), which answers the
 * call: camel-builder never sees it.
 */
function SecretRequestCard({ part }: CardProps) {
  const { t: translateMessage } = useMessageTranslation();
  const client = useQueryClient();
  const input = part.state === "input_required" ? part.input : undefined;
  const id = secretRequestId(input?.detail.url);
  const request = useQuery({ queryKey: ["builder", "secret-requests", id], queryFn: () => api.secretRequest(id!), enabled: !!id, retry: false });
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const outcome = inputOutcome(part);
  const data = part.result?.data as { done?: boolean; app?: { name?: string } } | undefined;
  if (saved || (outcome === "done" && data?.done)) {
    return (
      <Embed accent={GREEN}>
        <p className="font-semibold text-dc-strong"><T source={"Client secret saved"} />{request.data ? translateMessage(" for {value1}", { value1: request.data.app.name }) : data?.app?.name ? translateMessage(" for {value1}", { value1: data.app.name }) : ""}</p>
        <p className="flex items-start gap-1.5 text-xs leading-4 text-muted-foreground">
          <Lock aria-hidden className="mt-0.5 size-3 shrink-0" />
          <span>
             <T source={"Kept privately."} /> <span className="whitespace-nowrap"><T source={"camel-builder"} /></span>  <T source={"never saw it."} /></span>
        </p>
      </Embed>
    );
  }
  if (!input) {
    const closed = closedWords(outcome);
    if (closed) return <Resolved tone="muted">{closed}</Resolved>;
    if (outcome === "declined" || (outcome === "done" && data?.done === false)) return <Resolved tone="muted"><T source={"No client secret added"} /></Resolved>;
    if (outcome === "failed") return <Resolved tone="warn"><T source={"The client secret request didn't go through"} /></Resolved>;
    return null;
  }
  const asked = request.data;
  return (
    <Embed accent={BLURPLE}>
      <p className="font-semibold text-dc-strong">{asked ? translateMessage("{value1}'s client secret", { value1: asked.app.name }) : translateMessage("Your app's client secret")}</p>
      <p className="text-[13px] text-muted-foreground"><T source={"With it, Add to Discord is Discord's own screen for its bot. It goes straight to camel bots, not into the chat."} /></p>
      {request.isError ? <p role="alert" className="text-sm text-dc-red-text">{errorText(request.error)}</p> : null}
      {asked ? (
        <ClientSecretForm
          appName={asked.app.name}
          oauthPortalUrl={asked.oauthPortalUrl}
          installRedirectUri={asked.installRedirectUri}
          busy={busy}
          onSecret={async (secret) => {
            setBusy(true);
            try {
              const answer = await api.submitSecretRequest(asked.id, secret);
              storeApp(client, answer.app);
              setSaved(true);
            } finally {
              setBusy(false);
            }
          }}
        />
      ) : null}
    </Embed>
  );
}

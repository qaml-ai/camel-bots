import { APPROVED_TOOLS } from "@shared/card-answers";
import { translate as translateText } from "@/i18n";
import type { ChatMessage, FilePart, ToolPart, UserChatMessage } from "@camelai/run/chat";
import { type BotRef, partBot } from "./current-bot";
import { NO_ANSWER_MESSAGE, REFUSAL_MESSAGE, providerRefusal } from "./refusal";
import { shownReply } from "./reply-text";
import { toolName } from "./steps";
import { isManagerCall, isWorkerCall, managerBriefId, managerNotice, workerAgent } from "./workers";

/**
 * camel-builder's chat laid out as Discord does (docs/discord-ui.md): messages from one author a few minutes apart
 * share a header, a day starts with a divider, and the builder's work folds into its own row between its messages.
 * A call that waits on the person (or that they decide on) shows as a card, inside the builder's message.
 */

/** Which card a call shows as: keyed by what it asks (`input.kind`) and its tool, so more can join. */
export type CardKind = "question" | "approval" | "token" | "install" | "secret" | "botSecret" | "activity" | "hello" | "pickServer";

/**
 * The tools that ask before they run (camel-builder's approvals, docs/builder.md): their card stays once it's settled,
 * saying what came of it. Except its look in Discord (set_bot_profile): settled, it folds into the turn's work line
 * ("Changed its look in Discord"), as camel-builder's answer then says where the look shows.
 */
const FOLDS_WHEN_SETTLED = new Set<string>(["set_bot_profile"]);
const APPROVALS = new Set<string>(APPROVED_TOOLS.filter((tool) => !FOLDS_WHEN_SETTLED.has(tool)));
/** A url input for a bot token: `/connect/<request id>`, recognized by its path, not its origin. */
export const CONNECT_PATH = /^\/connect\/([A-Za-z0-9_-]+)$/;

/** The token request a url input is for, from its `detail.url`; null for any other url. */
export function tokenRequestId(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return CONNECT_PATH.exec(new URL(url, "https://camel.invalid").pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** A url input for a client secret (request_client_secret): `/client-secret/<request id>`; its request, else null. */
export const SECRET_PATH = /^\/client-secret\/([A-Za-z0-9_-]+)$/;
export function secretRequestId(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return SECRET_PATH.exec(new URL(url, "https://camel.invalid").pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** A url input for Discord's one screen (request_install): `/bots/<bot>/add?request=<id>`; its bot, else null. */
export const ADD_PATH = /^\/bots\/([A-Za-z0-9_-]+)\/add$/;
export function installRequestBot(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, "https://camel.invalid");
    return parsed.searchParams.has("request") ? (ADD_PATH.exec(parsed.pathname)?.[1] ?? null) : null;
  } catch {
    return null;
  }
}

/** A url input for a bot's secret (request_bot_secret): its page, `/bots/<bot>?secret=<NAME>`; the bot and name, else null. */
export const BOT_PAGE = /^\/bots\/([A-Za-z0-9_-]+)$/;
export function botSecretRequest(url: string | undefined): { bot: string; name: string } | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, "https://camel.invalid");
    const bot = BOT_PAGE.exec(parsed.pathname)?.[1];
    const name = parsed.searchParams.get("secret");
    return bot && name ? { bot, name } : null;
  } catch {
    return null;
  }
}

/**
 * A url input for the in-Discord setup (request_activity_setup): the bot's Dashboard tab with its setup open,
 * `/bots/<bot>?tab=dashboard&setup=discord`; its bot, else null.
 */
export function activitySetupBot(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, "https://camel.invalid");
    return parsed.searchParams.get("setup") === "discord" ? (BOT_PAGE.exec(parsed.pathname)?.[1] ?? null) : null;
  } catch {
    return null;
  }
}

export function cardKind(part: ToolPart): CardKind | null {
  const name = toolName(part.name);
  const kind = part.input?.kind;
  if (part.name.startsWith("bot__") && name === "pick_test_server") return "pickServer";
  // A bot's hello (a form: Post it, Copy it, Not now; src/api/first-users.ts).
  if (part.name.startsWith("bot__") && name === "post_hello") return "hello";
  if (kind === "question" || name === "ask_user") return "question";
  if (kind === "approval" || (part.name.startsWith("bot__") && APPROVALS.has(name))) return "approval";
  if ((kind === "url" && tokenRequestId(part.input?.detail.url)) || name === "request_bot_token") return "token";
  if ((kind === "url" && installRequestBot(part.input?.detail.url)) || name === "request_install") return "install";
  if ((kind === "url" && secretRequestId(part.input?.detail.url)) || name === "request_client_secret") return "secret";
  if ((kind === "url" && activitySetupBot(part.input?.detail.url)) || name === "request_activity_setup") return "activity";
  if ((kind === "url" && botSecretRequest(part.input?.detail.url)) || name === "request_bot_secret") return "botSecret";
  return null;
}

export type Block =
  | { kind: "text"; key: string; text: string; streaming: boolean; paywall?: true }
  | { kind: "card"; key: string; card: CardKind; part: ToolPart }
  /** An image camel-builder showed (present_file): one it drew, say. */
  | { kind: "image"; key: string; part: FilePart };

/** The images the chat shows inline, as Discord does: by their type, else their name. */
const IMAGE = /^image\/(png|jpeg|gif|webp)$/;
export const isImage = (part: FilePart) => (part.contentType ? IMAGE.test(part.contentType.split(";")[0]!.trim()) : /\.(png|jpe?g|gif|webp)$/i.test(part.name || part.path));

export type Row =
  | { kind: "day"; key: string; at: number }
  | { kind: "user"; key: string; at: number; grouped: boolean; message: UserChatMessage }
  | { kind: "builder"; key: string; at: number; grouped: boolean; blocks: Block[] }
  /**
   * A run of the builder's steps: `bot`, the one they're about (its name); `live` while it's the newest thing still
   * going; `notes`, what it wrote while working ("Let me check the SDK…"), each before the step at `before`;
   * `startedAt`, when it started, when its message says (its turn's first call: the turn's start), else null.
   */
  | { kind: "work"; key: string; at: number; parts: ToolPart[]; bot: string | null; live: boolean; notes: Array<{ before: number; text: string }>; startedAt: number | null }
  /**
   * A bot handed to its worker (work_on_bot): `bot`, its name; `agentId`, the worker; `notice`, its notification once it
   * ended (folded in here, not a row of its own).
   */
  | { kind: "worker"; key: string; at: number; part: ToolPart; bot: string | null; agentId: string | null; notice: UserChatMessage | null; manager?: true }
  /** A worker's notification or message no worker row above is for. */
  | { kind: "notice"; key: string; at: number; message: UserChatMessage };

/** Messages this close together, by the same author, share a header. */
const GROUP_MS = 7 * 60_000;
const day = (at: number) => new Date(at).toDateString();

/** A call that folds into a work row: not a card, nor a worker's. */
const isStep = (part: ToolPart) => !isWorkerCall(part) && !cardKind(part);

/**
 * What each of camel-builder's turns (its messages between two of the person's) shows of its text, by text part id:
 * `working`, written on its way to a step (narration: "Let me check…", "Now wiring the commands"), which folds into the
 * steps; the rest is its answer, as shownReply shows it (without a closing "publish it?" in a turn that saved, as the
 * Publish card follows). A finished turn whose only text was working text shows its last as the answer; one with nothing
 * to show at all gets NO_ANSWER_MESSAGE (`empty`, by its last message's id).
 */
function turnTexts(messages: readonly ChatMessage[]): { working: Set<string>; shown: Map<string, string>; empty: Set<string> } {
  const working = new Set<string>(), shown = new Map<string, string>(), empty = new Set<string>();
  let turn: Extract<ChatMessage, { role: "assistant" }>[] = [];
  const close = () => {
    if (!turn.length) return;
    const parts = turn.flatMap((message) => message.parts);
    const last = turn.at(-1)!;
    const texts = parts.filter((part) => part.type === "text" && part.text.trim()) as Array<Extract<(typeof parts)[number], { type: "text" }>>;
    const mine = new Set<string>();
    for (const [index, part] of parts.entries()) {
      if (part.type !== "text" || !part.text.trim()) continue;
      const next = parts.slice(index + 1).find((after) => after.type !== "text" || after.text.trim());
      if (next?.type === "tool" && isStep(next)) mine.add(part.id);
    }
    const shows = parts.some((part) => part.type === "file" || (part.type === "tool" && !isStep(part)));
    const answers = texts.filter((part) => !mine.has(part.id));
    // Finished with nothing but working text: its last is the answer it has.
    if (!last.streaming && !answers.length && !shows && texts.length) mine.delete(texts.at(-1)!.id);
    for (const id of mine) working.add(id);
    const saved = parts.some((part) => part.type === "tool" && part.state === "done" && part.name === "bot__save");
    const reply = texts.filter((part) => !mine.has(part.id)).at(-1);
    for (const part of texts) if (!mine.has(part.id)) shown.set(part.id, shownReply(part.text, { publishCard: saved && part === reply }));
    if (!last.streaming && !texts.length && !shows && last.stopReason !== "error" && last.stopReason !== "aborted") empty.add(last.id);
    turn = [];
  };
  for (const message of messages) {
    if (message.role === "assistant") turn.push(message);
    else close();
  }
  close();
  return { working, shown, empty };
}

/**
 * `credits`: the person's paid credits (/api/me), null while they are off: a turn stopped for camel-builder's day says
 * its AI is used up and when it comes back, with a button to get more AI (freeAiUsedMessage), instead of the daily
 * limit's words. `locale`: the language its date is said in.
 */
export function chatRows(messages: readonly ChatMessage[], bots: readonly BotRef[], credits: ChatCredits = null, locale = "en"): Row[] {
  const rows: Row[] = [];
  const texts = turnTexts(messages);
  /** Working text waiting for the step it leads to (in the turn's next message, maybe). */
  let notes: string[] = [];
  let lastAt: number | null = null;
  // The bot the builder's steps are about so far: its file tools don't say, but its own calls do.
  let current: string | null = null;
  const nameOf = (id: string | null) => bots.find((bot) => bot.id === id)?.name ?? null;

  const header = (author: "user" | "builder", at: number) => {
    const previous = rows.at(-1);
    return !!previous && previous.kind === author && at - previous.at < GROUP_MS;
  };
  for (const [index, message] of messages.entries()) {
    const at = message.createdAt;
    if (lastAt === null || day(lastAt) !== day(at)) rows.push({ kind: "day", key: `day-${message.id}`, at });
    lastAt = at;
    // A shared bot's manager agent's answer (camel-bots', not the person's) ends its brief's row, as a notification would.
    const managed = message.role === "user" && !message.agent ? managerNotice(message) : null;
    if (managed) {
      const briefId = (managed.agent?.output as { briefId?: string } | undefined)?.briefId;
      // Explicit ids also cover a queued brief cancelled before the running one ends. Old answers without ids
      // belong to the oldest waiting row, never the newest queued one.
      const row = rows.find((entry): entry is Extract<Row, { kind: "worker" }> => entry.kind === "worker" && !!entry.manager && entry.agentId === managed.agent!.agentId && !entry.notice && (!briefId || managerBriefId(entry.part) === briefId));
      if (row) row.notice = managed;
      else rows.push({ kind: "notice", key: message.id, at, message: managed });
      continue;
    }
    if (message.role === "user" && message.agent) {
      // The runtime's, not the person's: a worker's notification ends its row.
      const notice = message.agent;
      const row = notice.kind === "notification" ? rows.findLast((entry): entry is Extract<Row, { kind: "worker" }> => entry.kind === "worker" && entry.agentId === notice.agentId && !entry.notice) : undefined;
      if (row) row.notice = message;
      else rows.push({ kind: "notice", key: message.id, at, message });
      continue;
    }
    if (message.role === "user") {
      rows.push({ kind: "user", key: message.id, at, grouped: header("user", at), message });
      continue;
    }
    const newest = index === messages.length - 1 && message.streaming;
    let open: Extract<Row, { kind: "builder" }> | null = null;
    let work: Extract<Row, { kind: "work" }> | null = null;
    const builder = () => {
      if (!open) {
        open = { kind: "builder", key: `${message.id}-${rows.length}`, at, grouped: header("builder", at), blocks: [] };
        rows.push(open);
      }
      work = null;
      return open;
    };
    for (const part of message.parts) {
      if (part.type === "text") {
        if (texts.working.has(part.id)) notes.push(part.text.trim());
        else if (part.text.trim()) builder().blocks.push({ kind: "text", key: part.id, text: texts.shown.get(part.id) ?? part.text, streaming: part.streaming });
        continue;
      }
      if (part.type === "file") {
        if (isImage(part)) builder().blocks.push({ kind: "image", key: part.id, part });
        continue;
      }
      if (part.type !== "tool") continue;
      if (isWorkerCall(part)) {
        open = null;
        work = null;
        const ref = typeof part.args?.bot === "string" ? part.args.bot.replace(/^@/, "").toLowerCase() : null;
        const bot = bots.find((entry) => entry.id === part.args?.bot || entry.name.toLowerCase() === ref)?.name ?? (ref || null);
        rows.push({ kind: "worker", key: part.id, at, part, bot, agentId: workerAgent(part), notice: null, ...(isManagerCall(part) ? { manager: true as const } : {}) });
        continue;
      }
      current = partBot(part, bots) ?? current;
      const card = cardKind(part);
      if (card) {
        builder().blocks.push({ kind: "card", key: part.id, card, part });
        continue;
      }
      open = null;
      if (!work) {
        // Steps right after steps (the turn's next message, with only working text between) are one row.
        const last = rows.at(-1);
        if (last?.kind === "work") work = last;
        else {
          const first = message.parts.find((entry) => entry.type === "tool") === part;
          work = { kind: "work", key: part.id, at, parts: [], bot: null, live: false, notes: [], startedAt: first ? at : null };
          rows.push(work);
        }
      }
      for (const text of notes) work.notes.push({ before: work.parts.length, text });
      notes = [];
      work.parts.push(part);
      work.bot = nameOf(current);
    }
    // Ended on its steps, with no answer after them (its time limit stopped it): said, with how to go on. Not when those
    // steps hold a card: the turn waits on it (or a new message closed it), whatever step ran beside it (list_bots in
    // the same step as request_install's card ends the message, and isn't a time limit).
    const last = message.parts.findLast((part) => part.type !== "reasoning");
    const steps = message.parts.slice(message.parts.findLastIndex((part) => part.type === "text") + 1);
    const cut = !message.streaming && message.stopReason === "stop" && last?.type === "tool" && !isWorkerCall(last) && !steps.some((part) => part.type === "tool" && cardKind(part));
    // The model provider's safety filter declined it: said plainly, not in the provider's words (nor not at all).
    if (message.stopReason === "error" && providerRefusal(message.error)) builder().blocks.push({ kind: "text", key: `${message.id}-refused`, text: REFUSAL_MESSAGE, streaming: false });
    // The person's camel-builder day ran out mid-turn (camelRun's end-user credit): said as the daily limit (with paid
    // credits on, that its AI for today is used up), not in camelRun's words.
    else if (message.stopReason === "error" && creditStopped(message.error))
      builder().blocks.push({ kind: "text", key: `${message.id}-limit`, text: credits ? freeAiUsedMessage(credits, locale) : DAILY_LIMIT_MESSAGE, streaming: false, ...(credits && index === messages.length - 1 && (credits.balance === null || credits.balance <= 0) ? { paywall: true as const } : {}) });
    // Any other failure (the provider's, after camelRun's retries): said, not in its words, never a blank.
    else if (message.stopReason === "error") builder().blocks.push({ kind: "text", key: `${message.id}-failed`, text: FAILED_MESSAGE, streaming: false });
    else if (cut) builder().blocks.push({ kind: "text", key: `${message.id}-cut`, text: CUT_SHORT, streaming: false });
    // Ended with nothing to show (a model declining in silence, say): said so, never a blank.
    else if (texts.empty.has(message.id)) builder().blocks.push({ kind: "text", key: `${message.id}-empty`, text: NO_ANSWER_MESSAGE, streaming: false });
    // Still going: its last run of steps is live until something comes after it.
    const tail = rows.at(-1);
    if (newest && tail?.kind === "work") tail.live = true;
  }
  return rows;
}

/**
 * A turn camelRun's end-user credit stopped (code end_user_credit; the server's src/app/credits.ts): camelRun's words
 * for it start "This end user".
 */
export const creditStopped = (error: unknown) => typeof error === "string" && /^This end user\b/.test(error);

/** What the chat says then: the server's dailyBuilderLimit, without the amount and the hours (src/api/builder.ts). */
export const DAILY_LIMIT_MESSAGE = "camel-builder's own daily limit (separate from your bots' AI budget) is used up. It resets at midnight UTC.";

/**
 * A person's paid credits as the chat needs them (/api/me's `credits`): the balance; whether free AI comes back each
 * day or each month (`freePeriod`); and their paid plan, whose credits replace the monthly free AI.
 */
export type ChatCredits = { balance: number | null; freePeriod?: "day" | "month"; plan?: { renewsAt: string | null } | null } | null;

/** A day as people read it in `locale`, on the UTC calendar that resets run on: "December 1". */
const utcDay = (at: number, locale: string) => new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", timeZone: "UTC" }).format(at);

/**
 * What the chat says when camelRun's end-user credit stopped it, with paid credits on: when the AI comes back. Daily
 * free AI at midnight UTC; monthly free AI on the 1st; a paid plan (which replaces the free AI) on its renewal date.
 */
export function freeAiUsedMessage(credits: ChatCredits = null, locale = "en", now = Date.now()): string {
  if (credits?.freePeriod !== "month") return translateText("camel-builder's AI for today is used up. It comes back at midnight UTC.");
  if (credits.plan) {
    return credits.plan.renewsAt
      ? translateText("You're out of credits. Your plan's credits renew on {date}.", { date: utcDay(Date.parse(credits.plan.renewsAt), locale) })
      : translateText("You're out of credits.");
  }
  const at = new Date(now);
  return translateText("Your free AI for this month is used up. It comes back on {date}.", { date: utcDay(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1), locale) });
}

/** What the chat says under a turn that failed, but for the provider's safety filter and the person's credit. */
export const FAILED_MESSAGE = "camel-builder couldn't finish this: the AI service had a problem. Send your message again.";

/** What the chat says under a turn that ended on its steps, without an answer (camel-builder's time limit stopped it). */
export const CUT_SHORT = 'camel-builder stopped before it could answer: one answer has a time limit. Say "continue" and it picks up where it stopped.';

/** The newest card still waiting on the person, if any. */
export function waitingCard(messages: readonly ChatMessage[]): ToolPart | null {
  for (const message of [...messages].reverse()) {
    if (message.role !== "assistant") continue;
    for (const part of [...message.parts].reverse()) if (part.type === "tool" && part.state === "input_required" && cardKind(part)) return part;
  }
  return null;
}

import type { ChatMessage, ToolPart } from "@camelai/run/chat";
import type { Row } from "@/lib/chat-rows";
import { type BotRef, partBot } from "@/lib/current-bot";
import { toolName } from "@/lib/steps";

/**
 * Which of camel-builder's turns changed a dashboard page, and whose: what puts "Open Leaderboard" under its reply.
 *
 * Its file tools (`write`, `edit`) say the file but not the bot: they work on whichever bot is open at `/bot`
 * (src/api/builder.ts). The bot is known only from one of its own calls in the same turn that says which bot is open:
 * `open_bot` and `create_bot` open one, and `check`, `save`, `preview`, `preview_ui` and `use_template` work on the
 * open one only and name it in their answer. So a page file written after such a call is that bot's, and one written
 * before the turn's first is the bot the next `check` (or save, or preview) names, unless another bot was opened in
 * between. A page file no call in its turn places gets no button: nothing is guessed.
 *
 * What this cannot see: a worker's turn (`work_on_bot`), files written from code mode, pages a template added, and a
 * path that does not start at `/bot`.
 */

/** A page file of the open bot's draft, as the file tools name it: its page id. */
const PAGE_PATH = /^\/bot\/ui\/([a-z][a-z0-9-]{0,31})\.tsx$/;
/** Calls that open a bot at /bot, in place of the one before. */
const OPENS = new Set(["open_bot", "create_bot"]);
/** Calls that work on the bot open at /bot and no other. */
const ON_OPEN = new Set(["check", "save", "preview", "preview_ui", "use_template"]);

export interface TurnPages {
  /** The turn's messages (their ids), oldest first, and its calls. */
  messages: string[];
  parts: string[];
  /** The bots whose page files it wrote, and the pages (their ids), in the order written. */
  changed: Array<{ bot: string; pages: string[] }>;
}

type Assistant = Extract<ChatMessage, { role: "assistant" }>;

function turnChanges(turn: readonly Assistant[], bots: readonly BotRef[]): TurnPages["changed"] {
  const changed = new Map<string, string[]>();
  const add = (bot: string, page: string) => {
    const pages = changed.get(bot) ?? [];
    if (!pages.includes(page)) pages.push(page);
    changed.set(bot, pages);
  };
  let open: string | null = null;
  let waiting: string[] = [];
  for (const message of turn) {
    for (const part of message.parts) {
      if (part.type !== "tool" || part.state !== "done") continue;
      const name = toolName(part.name);
      if (!part.name.startsWith("bot__")) {
        const page = name === "write" || name === "edit" ? PAGE_PATH.exec(typeof part.args?.path === "string" ? part.args.path : "")?.[1] : undefined;
        if (!page) continue;
        if (open) add(open, page);
        else waiting.push(page);
        continue;
      }
      const bot = partBot(part as ToolPart, bots);
      if (!bot) continue;
      if (OPENS.has(name)) {
        // What was written before went to the bot open then, which nothing named.
        waiting = [];
        open = bot;
      } else if (ON_OPEN.has(name)) {
        for (const page of waiting) add(bot, page);
        waiting = [];
        open = bot;
      }
    }
  }
  return [...changed].map(([bot, pages]) => ({ bot, pages }));
}

/**
 * camel-builder's finished turns that changed a page (a turn: its messages between two that aren't its own), oldest
 * first. `working`: it is still going, so its newest turn isn't finished.
 */
export function turnPages(messages: readonly ChatMessage[], bots: readonly BotRef[], working: boolean): TurnPages[] {
  const out: TurnPages[] = [];
  let turn: Assistant[] = [];
  const close = (newest: boolean) => {
    const last = turn.at(-1);
    if (last && !last.streaming && !(newest && working)) {
      const changed = turnChanges(turn, bots);
      if (changed.length) {
        out.push({
          messages: turn.map((message) => message.id),
          parts: turn.flatMap((message) => message.parts.flatMap((part) => (part.type === "tool" ? [part.id] : []))),
          changed,
        });
      }
    }
    turn = [];
  };
  for (const message of messages) {
    if (message.role === "assistant") turn.push(message);
    else close(false);
  }
  close(true);
  return out;
}

/**
 * camel-builder's calls that only look: everything else may change a bot (its draft, settings, app, versions). One rule
 * for both readers: what reads a bot again as a call finishes (use-user-chat.ts), and `draftChanges` below.
 */
export const LOOKS: ReadonlySet<string> = new Set(["list_bots", "list_apps", "open_bot", "check", "preview", "preview_transcript", "preview_data", "read_test_server", "logs", "versions", "read_version_file", "ask_user"]);

/**
 * How many times camel-builder has changed something about a bot in the chat so far: its finished calls about that bot
 * that can change it (not the ones that only look), and every file it wrote at `/bot` (whichever bot was open: a write
 * says the file, not the bot). The number only ever goes up as the chat goes on, so a change in it during a turn means
 * the bot's draft may have moved, which is when the preview window reads the dashboard's pages again. One write too
 * many costs a read; one too few leaves a stale page.
 */
export function draftChanges(messages: readonly ChatMessage[], bots: readonly BotRef[], bot: string | undefined): number {
  if (!bot) return 0;
  let count = 0;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.type !== "tool" || part.state !== "done") continue;
      if (part.name.startsWith("bot__")) {
        if (!LOOKS.has(toolName(part.name)) && partBot(part as ToolPart, bots) === bot) count++;
        continue;
      }
      const name = toolName(part.name);
      if ((name === "write" || name === "edit") && typeof part.args?.path === "string" && part.args.path.startsWith("/bot/")) count++;
    }
  }
  return count;
}

/** Whether a row of the chat is part of a turn. */
function inTurn(row: Row, turn: TurnPages): boolean {
  if (row.kind === "builder") return turn.messages.some((id) => row.key.startsWith(`${id}-`));
  if (row.kind === "work") return row.parts.some((part) => turn.parts.includes(part.id));
  if (row.kind === "worker") return turn.parts.includes(row.part.id);
  return false;
}

export interface PageButton { bot: string; page: string }

/**
 * The buttons the chat shows, by the key of the row they go under: each bot's newest turn that changed its pages (an
 * older one's pages are a tab away once the dashboard is open), under that turn's last row: camel-builder's reply.
 */
export function pageButtons(rows: readonly Row[], turns: readonly TurnPages[]): Map<string, PageButton[]> {
  const out = new Map<string, PageButton[]>();
  const done = new Set<string>();
  for (const turn of [...turns].reverse()) {
    const row = rows.findLast((candidate) => inTurn(candidate, turn));
    if (!row) continue;
    for (const { bot, pages } of turn.changed) {
      if (done.has(bot)) continue;
      done.add(bot);
      out.set(row.key, [...(out.get(row.key) ?? []), ...pages.map((page) => ({ bot, page }))]);
    }
  }
  return out;
}

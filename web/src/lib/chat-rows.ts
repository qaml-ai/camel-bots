import type { ChatMessage, FilePart, ToolPart, UserChatMessage } from "@camelai/run/chat";
import { type BotRef, partBot } from "./current-bot";
import { REFUSAL_MESSAGE, providerRefusal } from "./refusal";
import { toolName } from "./steps";
import { isWorkerCall, workerAgent } from "./workers";

/**
 * camel-builder's chat laid out as Discord does (docs/discord-ui.md): messages from one author a few minutes apart
 * share a header, a day starts with a divider, and the builder's work folds into its own row between its messages.
 * A call that waits on the person (or that they decide on) shows as a card, inside the builder's message.
 */

/** Which card a call shows as: keyed by what it asks (`input.kind`) and its tool, so more can join. */
export type CardKind = "question" | "approval" | "token" | "install" | "secret";

/** The tools that ask before they run (camel-builder's approvals, docs/builder.md). */
const APPROVALS = new Set(["publish_bot", "rollback_bot", "delete_bot", "uninstall", "enable_server_members", "remove_app", "set_app_pictures"]);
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

export function cardKind(part: ToolPart): CardKind | null {
  const name = toolName(part.name);
  const kind = part.input?.kind;
  if (kind === "question" || name === "ask_user") return "question";
  if (kind === "approval" || (part.name.startsWith("bot__") && APPROVALS.has(name))) return "approval";
  if ((kind === "url" && tokenRequestId(part.input?.detail.url)) || name === "request_bot_token") return "token";
  if ((kind === "url" && installRequestBot(part.input?.detail.url)) || name === "request_install") return "install";
  if ((kind === "url" && secretRequestId(part.input?.detail.url)) || name === "request_client_secret") return "secret";
  return null;
}

export type Block =
  | { kind: "text"; key: string; text: string; streaming: boolean }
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
  /** A run of the builder's steps: `bot`, the one they're about (its name); `live` while it's the newest thing still going. */
  | { kind: "work"; key: string; at: number; parts: ToolPart[]; bot: string | null; live: boolean }
  /**
   * A bot handed to its worker (work_on_bot): `bot`, its name; `agentId`, the worker; `notice`, its notification once it
   * ended (folded in here, not a row of its own); `queued`, while an earlier task of the same worker is still going (a
   * worker's tasks run one at a time, in order).
   */
  | { kind: "worker"; key: string; at: number; part: ToolPart; bot: string | null; agentId: string | null; notice: UserChatMessage | null; queued: boolean }
  /** A worker's notification or message no worker row above is for. */
  | { kind: "notice"; key: string; at: number; message: UserChatMessage };

/** Messages this close together, by the same author, share a header. */
const GROUP_MS = 7 * 60_000;
const day = (at: number) => new Date(at).toDateString();

export function chatRows(messages: readonly ChatMessage[], bots: readonly BotRef[]): Row[] {
  const rows: Row[] = [];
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
    if (message.role === "user" && message.agent) {
      // The runtime's, not the person's: a worker's notification ends its row, the first still going of that worker's
      // (its tasks end in the order they were handed).
      const notice = message.agent;
      const row = notice.kind === "notification" ? rows.find((entry): entry is Extract<Row, { kind: "worker" }> => entry.kind === "worker" && entry.agentId === notice.agentId && !entry.notice) : undefined;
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
        if (part.text.trim()) builder().blocks.push({ kind: "text", key: part.id, text: part.text, streaming: part.streaming });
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
        rows.push({ kind: "worker", key: part.id, at, part, bot, agentId: workerAgent(part), notice: null, queued: false });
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
        work = { kind: "work", key: part.id, at, parts: [], bot: null, live: false };
        rows.push(work);
      }
      work.parts.push(part);
      work.bot = nameOf(current);
    }
    // The model provider's safety filter declined it: said plainly, not in the provider's words (nor not at all).
    if (message.stopReason === "error" && providerRefusal(message.error)) builder().blocks.push({ kind: "text", key: `${message.id}-refused`, text: REFUSAL_MESSAGE, streaming: false });
    // Still going: its last run of steps is live until something comes after it.
    const last = rows.at(-1);
    if (newest && last?.kind === "work") last.live = true;
  }
  // A task waits while one handed to the same worker before it hasn't ended.
  const going = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "worker" || !row.agentId) continue;
    row.queued = going.has(row.agentId);
    if (!row.notice && row.part.state !== "error" && !row.part.subagent?.status) going.add(row.agentId);
  }
  return rows;
}

/** The newest card still waiting on the person, if any. */
export function waitingCard(messages: readonly ChatMessage[]): ToolPart | null {
  for (const message of [...messages].reverse()) {
    if (message.role !== "assistant") continue;
    for (const part of [...message.parts].reverse()) if (part.type === "tool" && part.state === "input_required" && cardKind(part)) return part;
  }
  return null;
}

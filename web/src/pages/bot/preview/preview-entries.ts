import type { EventOutcome, OutgoingMessage, PreviewRequest, PreviewRun } from "@/api";

/**
 * The test channel's messages, from its runs (the person's and camel-builder's, as the server keeps them) and the
 * page's own runs still on their way: what each one said, what the bot answered (edits and reactions on the message
 * they name), errors, resets, and which code ran.
 */

export interface PreviewEntry {
  id: string;
  at: number;
  author: "me" | "bot" | "system";
  message: OutgoingMessage;
  /** For a bot reply: what it answered ("used /roll", "clicked “Roll again”"). */
  trigger?: string;
  reactions?: string[];
  pending?: boolean;
  outcome?: EventOutcome;
  /** For a failed event: what it was, in words ("/roll"). */
  failedOn?: string;
  /** The message's id as the bot knows it: a click names the message its component is on. */
  messageId?: string;
  /** camel-builder ran it (from its chat), not the person. */
  byBuilder?: boolean;
  /** On the first entry of a run: what ran, the saved code or the builder's working draft. */
  code?: "saved" | "draft";
  /** On the first entry of a run: what its AI cost, from the person's camel-builder budget. */
  costUsd?: number;
}

/** A run of the page's own, until the server has it. */
export interface LocalRun {
  clientId: string;
  at: number;
  request: PreviewRequest;
  /** What the person clicked, in words. */
  label?: string;
}

export interface EntryWords {
  /** A command as people type it (`/mochi roll`). */
  command: (name: string) => string;
  /** A message that addresses the bot, as an example ("mochi, hi"). */
  address: string;
}

/** A component's label, from the message it's on (or any message, when that isn't known). */
function labelOf(entries: readonly PreviewEntry[], customId: string, messageId?: string): string | undefined {
  const candidates = messageId ? entries.filter((entry) => entry.messageId === messageId) : entries;
  for (const entry of [...candidates].reverse()) {
    for (const row of entry.message.components ?? []) {
      for (const component of row.components) {
        if (component.customId === customId) return component.type === "button" ? component.label : (component.placeholder ?? "a menu");
      }
    }
  }
  return undefined;
}

type Asked = { kind: PreviewRequest["kind"] | "tool"; content?: string; command?: string; customId?: string; values?: string[]; messageId?: string };

/** What the run asked, as its answer's header says it, and as an error names it. */
function described(request: Asked, entries: readonly PreviewEntry[], words: EntryWords, label?: string) {
  if (request.kind === "command") {
    const command = words.command(request.command ?? "");
    return { trigger: `used ${command}`, failedOn: command };
  }
  if (request.kind === "interaction") {
    const shown = label ?? (request.customId ? labelOf(entries, request.customId, request.messageId) : undefined);
    return { trigger: `clicked ${shown ? `“${shown}”` : "a button"}`, failedOn: shown ? `“${shown}”` : "a button" };
  }
  return { trigger: undefined, failedOn: "your message" };
}

export function previewEntries(runs: readonly PreviewRun[], locals: readonly LocalRun[], words: EntryWords): PreviewEntry[] {
  const out: PreviewEntry[] = [];
  const byMessage = new Map<string, PreviewEntry>();
  const shown = new Set(runs.map((run) => run.clientId).filter(Boolean));

  for (const run of [...runs].sort((a, b) => a.seq - b.seq)) {
    const byBuilder = run.actor === "builder";
    if (run.kind === "reset") {
      out.push({ id: `${run.seq}`, at: run.at, author: "system", byBuilder, message: { content: byBuilder ? "camel-builder reset the test data. The bot starts fresh." : "Test data reset. The bot starts fresh." } });
      continue;
    }
    const request = run.request;
    if (!request || request.kind === "tool") continue;
    const code = run.code ?? undefined;
    let labelled = false;
    // The first entry of the run says which code ran, and what its AI cost.
    const push = (entry: PreviewEntry) => {
      const full = { ...entry, byBuilder, ...(labelled ? {} : { code, ...(run.costUsd > 0 ? { costUsd: run.costUsd } : {}) }) };
      labelled = true;
      out.push(full);
      if (full.messageId) byMessage.set(full.messageId, full);
      return full;
    };
    let own: PreviewEntry | undefined;
    if (request.kind === "message") own = push({ id: `${run.seq}-me`, at: run.at, author: "me", message: { content: request.content ?? "" }, messageId: request.messageId });
    const { trigger, failedOn } = described(request, out, words);
    if (!run.outcome) {
      push({ id: `${run.seq}-wait`, at: run.at, author: "bot", message: {}, pending: true, trigger });
      continue;
    }
    if (!run.outcome.ok) {
      push({ id: `${run.seq}-error`, at: run.at, author: "bot", message: {}, trigger, outcome: run.outcome, failedOn: byBuilder && request.kind === "message" ? "camel-builder's message" : failedOn });
      continue;
    }
    let first = true;
    for (const [index, action] of (run.actions ?? []).entries()) {
      if (action.type === "react" && action.emoji) {
        const target = (action.messageId && byMessage.get(action.messageId)) || own;
        if (target) target.reactions = [...(target.reactions ?? []), action.emoji];
      } else if (action.type === "edit" && action.message) {
        const target = action.messageId ? byMessage.get(action.messageId) : undefined;
        if (target) target.message = action.message;
      } else if (action.message) {
        push({ id: `${run.seq}-${index}`, at: run.at, author: "bot", message: action.message, messageId: action.id, trigger: first ? trigger : undefined, outcome: first ? run.outcome : undefined });
        first = false;
      }
    }
    if (first) {
      const content =
        request.kind !== "message" ? "The bot finished without replying."
        : request.mentionsBot === false ? `No reply. On Discord the bot only notices a message that addresses it, like “${words.address}”.`
        : "No reply.";
      push({ id: `${run.seq}-none`, at: run.at, author: "system", message: { content }, outcome: run.outcome });
    }
  }

  // The page's own runs the server hasn't shown yet: what was asked, and the bot thinking.
  for (const local of locals) {
    if (shown.has(local.clientId)) continue;
    const { request } = local;
    if (request.kind === "message") out.push({ id: `local-${local.clientId}-me`, at: local.at, author: "me", message: { content: request.content } });
    out.push({ id: `local-${local.clientId}`, at: local.at, author: "bot", message: {}, pending: true, trigger: described(request, out, words, local.label).trigger });
  }
  return out;
}

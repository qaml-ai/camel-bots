import { translate as translateText } from "@/i18n";
import type { EventOutcome, OutgoingMessage, PreviewAction, PreviewRequest, PreviewRun } from "@/api";
import { timerLabel } from "@/lib/timer-words";
import { layoutControls, layoutWords } from "./layout";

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
  /** The reactions people put on it here (the person's, Alex's or Sam's): the bot's reaction events. */
  theirs?: string[];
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
  /** An agent's answer still being written. */
  streaming?: boolean;
  /** Started by the bot, not someone (an agent's answer, an alarm going off): its trigger line names no one. */
  byBot?: boolean;
  /** A message said as someone else in the server (their name), and where, when not the test channel's own. */
  as?: string;
  channel?: string;
  /** A message's reply: what it replies to, in a few words (or that it's gone). */
  replyTo?: { id: string; author: string; text: string };
  /** The bot got this message with no text or files (its own app lacks Message Content). */
  blank?: boolean;
  /** A bot message that went somewhere other than the test channel: where, as Discord would show it (`#general`, `thread “Ticket 1”`). */
  to?: string;
  /** What would go wrong live (a channel the live bot isn't added to). */
  warning?: string;
}

/** The test channel's own channels (src/api/bots.ts PREVIEW_CHANNELS): what the bot sends there shows as its own. */
export const PREVIEW_CHANNELS = { try: "100000000000000001", general: "100000000000000002" } as const;
/** Its people and roles besides you (src/api/bots.ts PREVIEW_PEOPLE and PREVIEW_BOT, src/app/preview.ts PREVIEW_ROLES). */
export const PREVIEW_PEOPLE = { alex: "200000000000000101", sam: "200000000000000102", pip: "200000000000000103" } as const;
export const PREVIEW_ROLES = { moderator: "100000000000000011", member: "100000000000000012" } as const;

/** A run of the page's own, until the server has it. */
export interface LocalRun {
  clientId: string;
  at: number;
  request: PreviewRequest;
  /** What the person clicked, in words. */
  label?: string;
  /** A message's files, as uploaded. */
  files?: NonNullable<OutgoingMessage["files"]>;
}

export interface EntryWords {
  /** A command as people type it (`/mochi roll`). */
  command: (name: string) => string;
  /** A message that addresses the bot, as an example ("mochi, hi"). */
  address: string;
}

/** Markdown's marks off, for a quote of a message in a line. */
export const plain = (text: string) => text.replace(/[*_`~|]+/g, "").replace(/\s+/g, " ").trim();

/** A component's label, from the message it's on (or any message, when that isn't known). */
function labelOf(entries: readonly PreviewEntry[], customId: string, messageId?: string): string | undefined {
  const candidates = messageId ? entries.filter((entry) => entry.messageId === messageId) : entries;
  for (const entry of [...candidates].reverse()) {
    for (const component of [...(entry.message.components ?? []).flatMap((row) => row.components), ...layoutControls(entry.message.layout)]) {
      if (component.customId === customId) return component.type === "button" ? component.label : (component.placeholder ?? "a menu");
    }
  }
  return undefined;
}

type Asked = { kind: PreviewRequest["kind"] | "tool" | "agent" | "reaction" | "member" | "messageEdited" | "messageDeleted" | "voice" | "boost" | "audit" | "speech" | "authorized" | "presence" | "twitch" | "erlc" | "feed"; webhook?: string; emoji?: string; action?: string; auditAction?: string; agent?: string; feed?: string; schedule?: string; once?: boolean; auto?: boolean; fields?: Record<string, string>; content?: string; command?: string; customId?: string; values?: string[]; messageId?: string; modal?: string; attachments?: ReadonlyArray<string | { name: string }> };

/** What the run asked, as its answer's header says it, and as an error names it. */
function described(request: Asked, entries: readonly PreviewEntry[], words: EntryWords, label?: string) {
  if (request.kind === "command") {
    const command = words.command(request.command ?? "");
    // Its attachment options' files: by name once the server has them (a local run's are only ids).
    const files = (request.attachments ?? []).map((file) => (typeof file === "string" ? "a file" : file.name));
    return { trigger: translateText("used {value1}{value2}", { value1: String(command), value2: String((files.length ? translateText(" with {value1}", { value1: String(files.join(", ")) }) : "")) }), failedOn: command };
  }
  if (request.kind === "interaction" && request.fields && request.modal) {
    // A form a button opened: named by its button.
    const shown = label ?? (request.customId ? labelOf(entries, request.customId, request.messageId) : undefined);
    const form = shown ? translateText("“{value1}”'s form", { value1: String(shown) }) : translateText("the {value1} form", { value1: String(request.modal) });
    return { trigger: translateText("filled in {value1}", { value1: String(form) }), failedOn: form };
  }
  if (request.kind === "interaction" && request.fields) {
    const command = words.command(request.customId ?? "");
    return { trigger: translateText("filled in {value1}'s form", { value1: String(command) }), failedOn: translateText("{value1}'s form", { value1: String(command) }) };
  }
  if (request.kind === "interaction") {
    const shown = label ?? (request.customId ? labelOf(entries, request.customId, request.messageId) : undefined);
    return { trigger: translateText("clicked {value1}", { value1: String((shown ? `“${shown}”` : translateText("a button"))) }), failedOn: shown ? `“${shown}”` : "a button" };
  }
  if (request.kind === "agent") return { trigger: translateText("The {value1} agent's answer", { value1: String(request.agent) }), failedOn: translateText("the {value1} agent's answer", { value1: String(request.agent) }) };
  if (request.kind === "reaction") {
    return { trigger: request.action === "remove" ? translateText("removed the {value1} reaction", { value1: String(request.emoji) }) : translateText("reacted {value1}", { value1: String(request.emoji) }), failedOn: translateText("the {value1} reaction", { value1: String(request.emoji) }) };
  }
  if (request.kind === "messageEdited") return { trigger: "edited a message", failedOn: "an edited message" };
  if (request.kind === "messageDeleted") return { trigger: "deleted a message", failedOn: "a deleted message" };
  if (request.kind === "voice") {
    const did = request.action === "leave" ? "left voice" : request.action === "move" ? "moved voice channels" : "joined voice";
    return { trigger: did, failedOn: translateText("someone who {value1}", { value1: String(did) }) };
  }
  if (request.kind === "boost") return { trigger: "boosted the server", failedOn: "a boost" };
  if (request.kind === "speech") return { trigger: translateText("said in voice: “{value1}”", { value1: String(request.content ?? "") }), failedOn: "something said in voice" };
  if (request.kind === "audit") return { trigger: translateText("made an audit log entry ({value1})", { value1: String(request.auditAction ?? "?") }), failedOn: "an audit log entry" };
  if (request.kind === "presence") {
    const did = request.action === "leave" ? "went offline" : request.content ? translateText("set their status to “{value1}”", { value1: String(request.content) }) : "came online";
    return { trigger: did, failedOn: "a presence change" };
  }
  if (request.kind === "twitch") {
    const channel = request.content ? translateText("Twitch channel {value1}", { value1: String(request.content) }) : "A Twitch channel";
    return { trigger: translateText("{value1} went {value2}", { value1: String(channel), value2: String((request.action === "offline" ? translateText("offline") : translateText("live"))) }), failedOn: "a Twitch alert" };
  }
  if (request.kind === "authorized") return { trigger: "authorized the bot to add them to servers", failedOn: "someone authorizing it" };
  if (request.kind === "erlc") {
    const did = request.content ? translateText("ran “{value1}” in ER:LC", { value1: String(request.content) }) : request.action === "leave" ? "left the ER:LC server" : "joined the ER:LC server";
    return { trigger: did, failedOn: "an ER:LC log entry" };
  }
  if (request.kind === "member") return { trigger: request.action === "leave" ? "left the server" : "joined the server", failedOn: request.action === "leave" ? "someone leaving" : "someone joining" };
  if (request.kind === "webhook") return { trigger: translateText("sent test webhook “{value1}”", { value1: String(request.webhook) }), failedOn: "a test webhook" };
  if (request.kind === "feed") return { trigger: translateText("tested the latest feed item ({value1})", { value1: String(request.feed ?? "feed") }), failedOn: "a feed item" };
  if (request.kind === "schedule") {
    // As the Simulate menu names it: "Daily roll" for daily-roll.
    const what = translateText("timer “{name}”", { name: timerLabel(request.schedule ?? "") });
    return { trigger: request.auto ? translateText("⏰ The {value1} ran by itself", { value1: what }) : translateText("ran the ⏰ {value1}", { value1: what }), failedOn: translateText("the {value1}", { value1: what }) };
  }
  return { trigger: undefined, failedOn: "your message" };
}

/** "the timer “Remind”" at a sentence's start, in any language: "el temporizador" → "El temporizador". */
const capitalized = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

/**
 * What mentions in the test channel name (#239): its people (you, Alex, Sam), its channels and roles, and the threads,
 * channels and roles the bot made (by the names its runs gave them), by id.
 */
export function previewNames(runs: readonly PreviewRun[], me?: { id: string; name: string }): Map<string, string> {
  const names = new Map<string, string>([
    ...(me ? [[me.id, me.name] as const] : []), [PREVIEW_PEOPLE.alex, "Alex"], [PREVIEW_PEOPLE.sam, "Sam"], [PREVIEW_PEOPLE.pip, "Pip"],
    [PREVIEW_CHANNELS.try, "#try"], [PREVIEW_CHANNELS.general, "#general"], [PREVIEW_ROLES.moderator, "@Moderator"], [PREVIEW_ROLES.member, "@Member"],
  ]);
  for (const run of runs) {
    for (const action of run.actions ?? []) if (action.type === "discord" && action.id && action.name) names.set(action.id, action.name);
  }
  return names;
}

export function previewEntries(runs: readonly PreviewRun[], locals: readonly LocalRun[], words: EntryWords): PreviewEntry[] {
  const out: PreviewEntry[] = [];
  const byMessage = new Map<string, PreviewEntry>();
  // What the threads and channels the bot made are called, for what it sends there.
  const names = new Map<string, string>([[PREVIEW_CHANNELS.general, "#general"]]);
  /** Where a bot's message went, when not the test channel (or the run's own channel, for a reply without one). */
  const destination = (channel?: string) => (!channel || channel === PREVIEW_CHANNELS.try ? undefined : names.get(channel) ?? translateText("channel {value1}", { value1: String(channel) }));
  /**
   * What a run's handler did, onto the channel: its messages (wherever they went, labelled), edits and reactions on the
   * messages they name, deletes, and what it made. `first`: nothing was posted; `asked`: it did something else visible.
   */
  const apply = (run: PreviewRun, actions: readonly PreviewAction[], push: (entry: PreviewEntry) => PreviewEntry, trigger: string | undefined, outcome: EventOutcome | undefined, own?: PreviewEntry) => {
    let first = true;
    // A turn it started answers in a run of its own: no "no reply" here.
    let asked = false;
    for (const [index, action] of actions.entries()) {
      if (action.type === "agent") {
        asked = true;
        continue;
      }
      // A thread or channel it made or changed: a preview only says so.
      if (action.type === "discord") {
        if (action.id && action.name) names.set(action.id, action.name);
        if (action.note) push({ id: `${run.seq}-${index}`, at: run.at, author: "system", message: { content: action.note } });
        asked = true;
        continue;
      }
      if (action.type === "react" && action.emoji) {
        const target = (action.messageId && byMessage.get(action.messageId)) || own;
        if (target) target.reactions = [...(target.reactions ?? []), action.emoji];
      } else if (action.type === "edit" && action.message) {
        const target = action.messageId ? byMessage.get(action.messageId) : undefined;
        if (target) target.message = action.message;
      } else if (action.type === "delete") {
        // Gone, as on Discord, and a line says so (instead of "no reply").
        const target = action.messageId ? byMessage.get(action.messageId) : undefined;
        if (target) {
          out.splice(out.indexOf(target), 1);
          byMessage.delete(action.messageId!);
        }
        push({ id: `${run.seq}-${index}`, at: run.at, author: "system", message: { content: !target || target.author === "bot" ? "The bot deleted its message." : "The bot deleted a message." } });
        asked = true;
      } else if (action.message) {
        const to = destination(action.channel);
        push({
          id: `${run.seq}-${index}`, at: run.at, author: "bot", message: action.message, messageId: action.id, trigger: first ? trigger : undefined, outcome: first ? outcome : undefined,
          ...(to ? { to } : {}), ...(action.warning ? { warning: action.warning } : {}),
        });
        first = false;
      }
    }
    return { first, asked };
  };
  const shown = new Set(runs.map((run) => run.clientId).filter(Boolean));

  for (const run of [...runs].sort((a, b) => a.seq - b.seq)) {
    const byBuilder = run.actor === "builder";
    if (run.kind === "reset") {
      out.push({ id: `${run.seq}`, at: run.at, author: "system", byBuilder, message: { content: byBuilder ? "camel-builder reset the test data. The bot starts fresh." : "Test data reset. The bot starts fresh." } });
      continue;
    }
    const request = run.request;
    if (!request) continue;
    // A page method returns to the iframe, so a successful call does not need to send a Discord message.
    if (request.kind === "rpc" || request.kind === "ui") {
      const name = request.kind === "rpc" ? `Custom page method ${request.method ?? "unknown"}` : "Custom page test";
      const status = !run.outcome ? "is running…" : run.outcome.ok ? "finished." : `failed: ${run.outcome.error ?? run.outcome.reason ?? "Unknown error"}`;
      out.push({ id: `${run.seq}`, at: run.at, author: "system", byBuilder, code: run.code ?? undefined,
        ...(run.costUsd > 0 ? { costUsd: run.costUsd } : {}), ...(!run.outcome ? { pending: true } : {}), message: { content: `${name} ${status}` } });
      apply(run, run.actions ?? [], entry => {
        const full = { ...entry, byBuilder };
        out.push(full);
        if (full.messageId) byMessage.set(full.messageId, full);
        return full;
      }, undefined, undefined);
      continue;
    }
    // A tool call (by the bot's agent, or camel-builder): a line of its own, with what went wrong.
    if (request.kind === "tool") {
      const who = request.agent ? translateText("The {value1} agent", { value1: String(request.agent) }) : byBuilder ? "camel-builder" : "You";
      const failed = run.outcome && !run.outcome.ok ? translateText(", which failed: {value1}", { value1: String(run.outcome.error ?? run.outcome.reason) }) : "";
      out.push({ id: `${run.seq}`, at: run.at, author: "system", byBuilder, code: run.code ?? undefined, message: { content: translateText("{value1} used the tool {value2}{value3}", { value1: String(who), value2: String(request.tool), value3: String((run.outcome ? failed : "…")) }) } });
      // What the tool sent, edited or made shows too, as it does on Discord.
      apply(run, run.actions ?? [], (entry) => {
        out.push({ ...entry, byBuilder, ...(request.agent ? { byBot: true } : {}) });
        if (entry.messageId) byMessage.set(entry.messageId, out[out.length - 1]);
        return out[out.length - 1];
      }, undefined, undefined);
      continue;
    }
    const code = run.code ?? undefined;
    let labelled = false;
    // The first entry of the run says which code ran, and what its AI cost.
    const push = (entry: PreviewEntry) => {
      const full = { ...entry, byBuilder, ...(request.kind === "agent" || (request.kind === "schedule" && request.auto) ? { byBot: true } : {}), ...(labelled ? {} : { code, ...(run.costUsd > 0 ? { costUsd: run.costUsd } : {}) }) };
      labelled = true;
      out.push(full);
      if (full.messageId) byMessage.set(full.messageId, full);
      return full;
    };
    let own: PreviewEntry | undefined;
    if (request.kind === "message") {
      const files = (request.attachments ?? []).map((file) => ({ name: file.name, contentType: file.contentType ?? "application/octet-stream", size: file.size, url: file.url, ...(file.voice ? { voice: file.voice } : {}) }));
      const replied = request.replyTo ? byMessage.get(request.replyTo) : undefined;
      own = push({
        id: `${run.seq}-me`, at: run.at, author: "me", message: { content: request.content ?? "", ...(files.length ? { files } : {}) }, messageId: request.messageId,
        ...(request.as ? { as: request.as } : {}), ...(request.channel ? { channel: request.channel } : {}), ...(request.blank ? { blank: true } : {}),
        ...(request.replyTo ? { replyTo: { id: request.replyTo, author: replied ? (replied.author === "bot" ? "bot" : replied.as ?? "you") : "", text: plain(replied?.message.content || layoutWords(replied?.message.layout)).slice(0, 80) } } : {}),
      });
    }
    // Someone's reaction lands on the message it names (a remove takes it off), as on Discord.
    if (request.kind === "reaction" && request.messageId && request.emoji) {
      const target = byMessage.get(request.messageId);
      if (target) target.theirs = request.action === "remove" ? (target.theirs ?? []).filter((emoji) => emoji !== request.emoji) : [...new Set([...(target.theirs ?? []), request.emoji])];
    }
    // Someone's edit or delete happens to the message it names, as on Discord.
    if ((request.kind === "messageEdited" || request.kind === "messageDeleted") && request.messageId) {
      const target = byMessage.get(request.messageId);
      if (target && request.kind === "messageEdited") target.message = { ...target.message, content: request.content ?? "" };
      if (target && request.kind === "messageDeleted") {
        out.splice(out.indexOf(target), 1);
        byMessage.delete(request.messageId);
      }
    }
    const { trigger: said, failedOn } = described(request, out, words);
    // Someone else, or elsewhere: the trigger line says so.
    const place = `${request.as ? translateText(" as {value1}", { value1: String(request.as) }) : ""}${request.channel ? translateText(" in #{value1}", { value1: String(request.channel) }) : ""}`;
    const trigger = said && place ? `${said}${place}` : said;
    if (!run.outcome) {
      // An agent's answer shows as it streams; anything else, as the bot thinking.
      const streamed = request.kind === "agent" ? (run.actions ?? []).filter((action) => action.message) : [];
      if (!streamed.length) push({ id: `${run.seq}-wait`, at: run.at, author: "bot", message: {}, pending: true, trigger });
      for (const [index, action] of streamed.entries()) {
        const to = destination(action.channel);
        push({ id: `${run.seq}-${index}`, at: run.at, author: "bot", message: action.message!, messageId: action.id, trigger: index === 0 ? trigger : undefined, streaming: index === streamed.length - 1, ...(to ? { to } : {}) });
      }
      continue;
    }
    if (!run.outcome.ok) {
      // What it sent before it failed went out, as on Discord: shown, then the error.
      const { first } = apply(run, run.actions ?? [], push, trigger, undefined, own);
      push({ id: `${run.seq}-error`, at: run.at, author: "bot", message: {}, trigger: first ? trigger : undefined, outcome: run.outcome, failedOn: byBuilder && request.kind === "message" ? "camel-builder's message" : failedOn });
      continue;
    }
    const { first, asked } = apply(run, run.actions ?? [], push, trigger, run.outcome, own);
    if (first && !asked) {
      const content =
        request.kind === "agent" ? translateText("The {value1} agent's turn ended without a reply.", { value1: String(request.agent) })
        : request.kind === "schedule" ? translateText("{value1} ran without posting anything.", { value1: capitalized(described(request, out, words).failedOn) })
        : request.kind !== "message" ? "The bot finished without replying."
        // In its channels the bot gets every message (#222): the note says only that this one didn't address it.
        : request.mentionsBot === false ? translateText("No reply. This message didn't address the bot (like “{value1}”); in its channels on Discord it still gets it.", { value1: String(words.address) })
        : "No reply.";
      push({ id: `${run.seq}-none`, at: run.at, author: "system", message: { content }, outcome: run.outcome });
    }
  }

  // The page's own runs the server hasn't shown yet: what was asked, and the bot thinking.
  for (const local of locals) {
    if (shown.has(local.clientId)) continue;
    const { request } = local;
    const as = request.as ? `${request.as[0].toUpperCase()}${request.as.slice(1)}` : undefined;
    if (request.kind === "message") {
      out.push({
        id: `local-${local.clientId}-me`, at: local.at, author: "me", message: { content: request.content, ...(local.files?.length ? { files: local.files } : {}) },
        ...(as ? { as } : {}), ...(request.channel && request.channel !== "try" ? { channel: request.channel } : {}),
      });
    }
    out.push({ id: `local-${local.clientId}`, at: local.at, author: "bot", message: {}, pending: true, trigger: described(request, out, words, local.label).trigger });
  }
  return out;
}

import type { HelpBlocking, HelpRequest, HelpSent, HelpTopic, MeEmail } from "@/api/types";
import { ApiError, HELP_BLOCKING, HELP_TOPICS } from "@/api/types";

/**
 * Get help (docs/discord-ui.md): its words, the camelAI Discord, and the draft, kept in this tab while the modal is
 * closed. The labels are the server's too (src/api/help-emails.ts): the team's email says what the person picked.
 */

export const TOPIC_LABELS: Record<HelpTopic, string> = {
  bot_not_working: "My bot isn't working",
  builder_stuck: "camel-builder got stuck",
  adding_to_discord: "Adding a bot to Discord",
  account_usage: "Account & AI usage",
  feedback: "Idea or feedback",
  other: "Something else",
};
export const BLOCKING_LABELS: Record<HelpBlocking, string> = { low: "Just a question", medium: "It's slowing me down", high: "I'm blocked" };

/** The camelAI Discord server: the fastest answers, from the team and everyone else there. */
export const CAMELAI_INVITE = "https://discord.gg/7aMc7s9V3h";

/** The longest description the server takes; the counter shows from 3,500 characters. */
export const DESCRIPTION_MAX = 4_000;
const COUNTER_FROM = 3_500;
export const showCounter = (description: string) => description.length >= COUNTER_FROM;
export const counterText = (description: string, locale = "en-US") => `${new Intl.NumberFormat(locale).format(description.length)} / ${new Intl.NumberFormat(locale).format(DESCRIPTION_MAX)}`;

/** Where it was sent from, for the team: the page (the server keeps only this app's origin and path) and the window's size. */
export function clientContext(where: Pick<Window, "innerWidth" | "innerHeight"> & { location: Pick<Location, "href"> } = window): Pick<HelpRequest, "page" | "screen"> {
  return { page: where.location.href.slice(0, 2_000), screen: `${Math.round(where.innerWidth)}x${Math.round(where.innerHeight)}` };
}

/** The modal's fields as they are, and the request they make. */
export interface HelpDraft {
  /** One per draft, the same each time it's sent again: the server stores it once. */
  requestId: string;
  /** Not picked yet: null ("Make a selection"). */
  topic: HelpTopic | null;
  /** null: "Not about a specific bot". */
  botId: string | null;
  blocking: HelpBlocking;
  description: string;
  /** A send failed. It may have been stored as it was, so changing a field after that makes it a new request. */
  failed: boolean;
}

/** A v4 UUID; where crypto.randomUUID is missing (a page not on https or localhost), made from random bytes. */
export function newRequestId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A fresh draft: no topic yet, about the bot whose page is open (if any), just a question. */
export const newDraft = (botId: string | null): HelpDraft => ({ requestId: newRequestId(), topic: null, botId, blocking: "low", description: "", failed: false });

/**
 * The draft the modal opens with: the one kept from before (Cancel keeps it) when something was picked or written in
 * it, else a fresh one about the bot whose page is open.
 */
export function openDraft(kept: HelpDraft | null, botId: string | null): HelpDraft {
  return kept && (kept.topic || kept.description.trim()) ? kept : newDraft(botId);
}

/** A change to a field. After a failed send it's a new request: the old one may be stored with what it said before. */
export function editDraft(draft: HelpDraft, patch: Partial<Pick<HelpDraft, "topic" | "botId" | "blocking" | "description">>): HelpDraft {
  return draft.failed ? { ...draft, ...patch, requestId: newRequestId(), failed: false } : { ...draft, ...patch };
}

export const REQUIRED = "This field is required";
/** What's missing before it can be sent: the topic and the description. */
export function draftProblems(draft: HelpDraft): { topic?: string; description?: string } {
  return { ...(draft.topic ? {} : { topic: REQUIRED }), ...(draft.description.trim() ? {} : { description: REQUIRED }) };
}

/** The request a complete draft makes. A bot that's gone from the list since (deleted) is sent as none. */
export function helpRequest(draft: HelpDraft & { topic: HelpTopic }, context: Pick<HelpRequest, "page" | "screen">, botIds?: readonly string[]): HelpRequest {
  const botId = draft.botId && (!botIds || botIds.includes(draft.botId)) ? draft.botId : null;
  return { requestId: draft.requestId, topic: draft.topic, botId, blocking: draft.blocking, description: draft.description.trim(), ...context };
}

/** The server has this requestId already, with other words (409): it's a new request, so it needs a new id. */
const changed = (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === "request_changed";

/**
 * Send a help request. Should its requestId be stored already with other words (a 409 request_changed: edited after a
 * failed send without a new id), it goes again, once and quietly, as a new request; `renew` hears the new id first, so
 * the draft sends that one from then on.
 */
export async function sendHelpRequest(send: (request: HelpRequest) => Promise<HelpSent>, request: HelpRequest, renew: (requestId: string) => void, newId = newRequestId): Promise<HelpSent> {
  try {
    return await send(request);
  } catch (error) {
    if (!changed(error)) throw error;
    const again = { ...request, requestId: newId() };
    renew(again.requestId);
    return send(again);
  }
}

/**
 * "How we'll reply": `email`, an email on file (state A); `none`, no email (B), which still sends; `adding`, adding one
 * with a code (C), right there, the draft untouched.
 */
export type ReplyState = "email" | "none" | "adding";
export const replyState = (email: MeEmail | null | undefined, adding: boolean): ReplyState => (adding ? "adding" : email ? "email" : "none");

type Storage = Pick<globalThis.Storage, "getItem" | "removeItem" | "setItem">;
export const DRAFT_KEY = "camel-bots:help-draft";

/** The draft kept in this tab, when there's one that reads. */
export function readDraft(storage: Storage | null): HelpDraft | null {
  try {
    const value = JSON.parse(storage?.getItem(DRAFT_KEY) ?? "null") as Partial<HelpDraft> | null;
    if (!value || typeof value.requestId !== "string" || typeof value.description !== "string") return null;
    return {
      requestId: value.requestId,
      topic: HELP_TOPICS.find((topic) => topic === value.topic) ?? null,
      botId: typeof value.botId === "string" ? value.botId : null,
      blocking: HELP_BLOCKING.find((blocking) => blocking === value.blocking) ?? "low",
      description: value.description.slice(0, DESCRIPTION_MAX),
      failed: value.failed === true,
    };
  } catch {
    return null;
  }
}

export function keepDraft(storage: Storage | null, draft: HelpDraft) {
  try {
    storage?.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Storage off: the draft lasts while the page does.
  }
}

/** Sent: the next one starts fresh. */
export function forgetDraft(storage: Storage | null) {
  try {
    storage?.removeItem(DRAFT_KEY);
  } catch {
    // Storage off: nothing was kept.
  }
}

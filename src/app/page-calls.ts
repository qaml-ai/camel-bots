import { PAGE_CALL_ID, PAGE_NAME, PAGE_RIGHTS, pageCallProblem, type PageCall, type PageRights } from "../shared/bot-ui.ts";
import type { Json, PageEvent } from "../types.ts";

/**
 * Who is asking, as the server found it (GuildAccess, an Activity session): the routes (slice P4) fill this from their
 * own checks, never from the request body.
 */
export interface PageViewer {
  user: { id: string; name: string };
  rights: PageRights;
  guild: { id: string; name: string };
  surface: "web" | "activity";
  /** An Activity's channel and instance (null on the web). */
  channel?: string | null;
  instance?: string | null;
  preview: boolean;
}

/** The request's part: which handler, its args and the browser's call id. Only `callId` of it enters `call`. */
export interface PageRequest { bot: string; op: "data" | "method"; name: string; args: unknown; callId: string; version?: number }

export class PageCallError extends Error {}

/**
 * The PageEvent for one call: `call` is built here from `viewer` alone, field by field, so nothing else a browser sent
 * (extra fields, a `call` or `rights` in its args) becomes part of it. Throws PageCallError for a malformed request.
 */
export function pageEvent(request: PageRequest, viewer: PageViewer, at = Date.now()): PageEvent {
  if (request.op !== "data" && request.op !== "method") throw new PageCallError("op must be data or method");
  if (typeof request.name !== "string" || !PAGE_NAME.test(request.name)) throw new PageCallError("name must be a data or method name");
  if (typeof request.callId !== "string" || !PAGE_CALL_ID.test(request.callId)) throw new PageCallError("the call id must be 8-80 letters, digits, _ or -");
  if (!PAGE_RIGHTS.includes(viewer.rights)) throw new PageCallError("rights are malformed");
  const channel = viewer.channel ?? null;
  const call: PageCall = {
    id: request.callId,
    user: { id: String(viewer.user.id), name: String(viewer.user.name) },
    rights: viewer.rights,
    guild: { id: String(viewer.guild.id), name: String(viewer.guild.name) },
    channel,
    surface: viewer.surface,
    instance: viewer.instance ?? null,
    preview: viewer.preview === true,
  };
  const problem = pageCallProblem(call, { guild: call.guild.id, channel });
  if (problem) throw new PageCallError(problem);
  // A copy of the args as JSON: no getters, prototypes or functions reach the event.
  let args: Json;
  try { args = JSON.parse(JSON.stringify(request.args ?? {})) as Json; }
  catch { throw new PageCallError("args must be JSON"); }
  return {
    kind: "page", bot: request.bot, guild: call.guild.id, channel, at, user: { ...call.user }, op: request.op, name: request.name, args, call,
    ...(request.version !== undefined ? { version: request.version } : {}),
  };
}

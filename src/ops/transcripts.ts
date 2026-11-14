import { createHash } from "node:crypto";
import { z } from "zod";
import type { Db } from "../db.ts";
import type { CamelRun } from "../app/camelrun.ts";
import { ApiError, notFound } from "../api/http.ts";
import { maskSecrets } from "../shared/secrets.ts";
import { redactSecrets } from "./events.ts";

export const transcriptInput = z.object({
  id: z.string().min(1).max(100).describe("Exact user id for builder_transcript; exact bot id for manager_transcript (users/bots tools list them)"),
  reason: z.string().trim().min(1).max(200).describe("Why this conversation is needed; recorded with your identity"),
  limit: z.number().int().min(1).max(100).default(30).describe("History entries per page, including omitted entries (1–100; 30 by default)"),
  cursor: z.string().max(512).optional().describe("next_cursor from the preceding page, for this same conversation"),
}).strict();
type Reader = Pick<CamelRun, "history">;
const MAX_TEXT = 8_000;
/** Redact the whole value before cutting: a key may cross the cut. Preserve line breaks. */
const clean = (text: string) => redactSecrets(maskSecrets(text).text);
const clipped = (text: string, size = MAX_TEXT) => clean(text).slice(0, size);
const conversationId = (kind: string, id: string, agent: string) => createHash("sha256").update(JSON.stringify([kind, id, agent])).digest("hex");

/** Explicit projection only: no reasoning, system prompts, attachments, tool payloads or session data. */
export function transcriptRow(entry: { index: number; message: any }) {
  const message = entry.message;
  const role = ["user", "assistant", "toolResult"].includes(message?.role) ? message.role as string : "omitted";
  const parts = Array.isArray(message?.content) ? message.content : [];
  const text = role === "user" || role === "assistant"
    ? typeof message.content === "string" ? message.content : parts.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text).join("\n") : "";
  const redacted = clean(text);
  const timestamp = typeof message?.timestamp === "number" ? new Date(message.timestamp) : null;
  return {
    index: entry.index, role, at: timestamp && Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : null,
    text: redacted.slice(0, MAX_TEXT), truncated: redacted.length > MAX_TEXT,
    tools: role === "assistant" ? parts.filter((part: any) => part?.type === "toolCall" && typeof part.name === "string").slice(0, 30).map((part: any) => clipped(part.name, 100)) : [],
    tool: role === "toolResult" && typeof message.toolName === "string" ? clipped(message.toolName, 100) : null,
    failed: role === "toolResult" ? message.isError === true : null,
  };
}

/** MCP only. Resolve the current product link without creating an agent or accepting an arbitrary agent id. */
export async function readTranscript(db: Db, runtime: Reader, kind: "builder" | "manager", input: z.infer<typeof transcriptInput>, by: string, node?: string) {
  const { rows: [target] } = kind === "builder"
    ? await db.query("select u.id, a.agent from users u left join builder_agents a on a.owner = u.id where u.id = $1", [input.id])
    : await db.query("select b.bot as id, m.agent from app_bots b left join bot_managers m on m.bot = b.bot where b.bot = $1", [input.id]);
  if (!target) throw notFound(`No ${kind === "builder" ? "user" : "bot"} with that id`);
  const conversation = target.agent ? conversationId(kind, input.id, target.agent) : null;
  let before: number | undefined;
  if (input.cursor !== undefined) {
    try {
      const cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString());
      if (cursor.conversation !== conversation || !Number.isSafeInteger(cursor.before) || cursor.before < 0) throw new Error();
      before = cursor.before;
    } catch { throw new ApiError(400, "bad_cursor", "Invalid cursor, wrong conversation, or conversation replaced; start again without cursor"); }
  }
  // Unlike best-effort opsEvent, fail closed if the audit insert fails. No content or agent id in logs.
  await db.query("insert into ops_events (kind, subject, detail, node) values ('ops_content_read', $1, $2, $3)", [input.id,
    JSON.stringify({ by, via: "mcp", kind, reason: clipped(input.reason, 200), conversation, before: before ?? null, limit: input.limit }), node ?? null]);
  if (!target.agent) return { kind, id: input.id, conversation, status: "not_started", rows: [], next_cursor: null };
  let page;
  try { page = await runtime.history(target.agent, input.limit, AbortSignal.timeout(20_000), before); }
  catch { throw new ApiError(502, "history_unavailable", "Conversation history is unavailable; retry later"); }
  if (!page) return { kind, id: input.id, conversation, status: "unavailable", rows: [], next_cursor: null };
  // Whole-turn upstream pages can exceed limit. Resume at the first returned entry, including omitted entries,
  // so a large turn cannot skip entries or make paging stall.
  const entries = (page.entries ?? []).slice(-input.limit);
  const next = entries.length ? entries[0].index : null;
  return { kind, id: input.id, conversation, status: "available", order: "oldest_first", rows: entries.map(transcriptRow),
    next_cursor: next !== null && next > 0 ? Buffer.from(JSON.stringify({ conversation, before: next })).toString("base64url") : null,
    history_truncated: page.truncated === true,
  };
}

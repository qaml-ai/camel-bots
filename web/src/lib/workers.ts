import { translate as translateText } from "@/i18n";
import type { ToolPart, UserChatMessage } from "@camelai/run/chat";
import { type StepWords, stepLabel, toolName } from "./steps";
import { readManagerAnswer } from "@shared/manager-answer";

/**
 * camel-builder's workers (work_on_bot): each bot's worker works in the background, and the chat shows it as one line
 * under the call ("Updating 🎲 mochi… Trying /mochi roll"), live from its sub-agent events, until its notification
 * says how it ended ("Updated 🎲 mochi · checks passed · saved").
 */

/** Whether a tool call hands a bot to its worker. */
export const isWorkerCall = (part: ToolPart) => part.name.startsWith("bot__") && toolName(part.name) === "work_on_bot";

/** The worker a work_on_bot call started (its result's `agentId`, or the sub-agent events'); null until it has. */
export function workerAgent(part: ToolPart): string | null {
  if (part.subagent?.agentId) return part.subagent.agentId;
  const data = part.result?.data as { agentId?: unknown } | undefined;
  return typeof data?.agentId === "string" ? data.agentId : null;
}

/**
 * Whether a work_on_bot call went to a shared bot's manager agent (src/api/bot-managers.ts), not a worker: its result
 * says so. It isn't camel-builder's sub-agent, so it has no stream to watch here. Stop targets its brief only; its answer comes back as a
 * `<bot-manager>` message (managerNotice).
 */
export const isManagerCall = (part: ToolPart) => (part.result?.data as { sentTo?: unknown } | undefined)?.sentTo === "manager";

/** A shared manager must be stopped by brief id, never by its agent id (which also serves other people). */
export function managerBriefId(part: ToolPart): string | null {
  const brief = (part.result?.data as { brief?: unknown } | undefined)?.brief;
  return isManagerCall(part) && typeof brief === "string" && brief.length > 0 ? brief : null;
}

/**
 * A shared bot's manager agent's answer (a `<bot-manager>` message, @shared/manager-answer) as a worker's notification
 * would be, so it ends its row the same way; null for any other message.
 */
export function managerNotice(message: UserChatMessage): UserChatMessage | null {
  const answer = readManagerAnswer(message.text);
  if (!answer) return null;
  const status = answer.status === "completed" ? "completed" : answer.status === "stopped" ? "aborted" : "failed";
  return { ...message, agent: { kind: "notification", agentId: answer.agentId, name: `${answer.bot}'s manager`, status, output: answer, ...(answer.error ? { error: answer.error } : {}) } };
}

/** What a worker answered with (docs/bot-worker.md): its notification's structured output. */
export interface WorkerOutput {
  summary?: string;
  checks?: "passed" | "failed" | "not_run";
  saved?: boolean;
  questions?: string[];
}
export function workerOutput(notice: Pick<UserChatMessage, "agent"> | null): WorkerOutput | null {
  const value = notice?.agent?.output;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as WorkerOutput) : null;
}

export type WorkerState = "live" | "done" | "failed" | "stopped";

/**
 * A worker's line: what it's doing now (live), or how it ended; with what it answered, once it did. `watched`: the
 * worker's own messages, from its own stream (WorkerRow watches it, wherever it runs); else its sub-agent events'.
 */
export function workerLine(part: ToolPart, notice: Pick<UserChatMessage, "agent"> | null, bot: string, words: StepWords = {}, watched?: readonly unknown[] | null): { state: WorkerState; text: string; output: WorkerOutput | null } {
  const output = workerOutput(notice);
  if (part.state === "error") return { state: "failed", text: translateText("Couldn't hand {value1} to its worker", { value1: String(bot) }), output };
  const status = notice?.agent?.status ?? part.subagent?.status;
  if (status === "aborted") return { state: "stopped", text: translateText("Stopped working on {value1}", { value1: String(bot) }), output };
  if (status === "failed" || status === "input_required") return { state: "failed", text: translateText("Couldn't finish {value1}", { value1: String(bot) }), output };
  if (status === "completed" || notice) {
    const done = [output?.checks === "passed" ? "checks passed" : output?.checks === "failed" ? "checks failed" : null, output?.saved ? "saved" : null].filter(Boolean);
    return { state: output?.checks === "failed" ? "failed" : "done", text: [translateText("Updated {value1}", { value1: String(bot) }), ...done].join(" · "), output };
  }
  if (isManagerCall(part)) return { state: "live", text: translateText("{value1}'s manager is on it…", { value1: String(bot) }), output };
  const step = stepOf(watched ?? part.subagent?.messages ?? [], words);
  return { state: "live", text: translateText("Updating {value1}…{value2}", { value1: String(bot), value2: String((step ? ` ${step}` : "")) }), output };
}

/** A worker's newest step in its current task (since the task's message): "Trying /mochi roll". */
export function stepOf(messages: readonly unknown[], words: StepWords = {}): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { role?: string; content?: unknown };
    // A worker keeps its history from task to task: an earlier task's steps aren't this one's.
    if (message.role === "user") return null;
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const call = [...message.content].reverse().find((block): block is { type: "toolCall"; id: string; name: string; arguments?: Record<string, unknown> } => (block as { type?: string })?.type === "toolCall");
    if (call) return stepLabel({ type: "tool", id: call.id, name: call.name, args: call.arguments ?? {}, state: "running" }, words);
  }
  return null;
}

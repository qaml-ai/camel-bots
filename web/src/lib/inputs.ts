import type { ToolPart } from "@camelai/run/chat";

/**
 * How camelRun closes a call that waited on the person (camelai-run `src/inputs.ts`: `CLOSED` and `resolution`), as
 * the model and the chat read it in the call's result. The cards read these to say what happened.
 */
export const SUPERSEDED = "Not answered: the user sent a new message instead (next).";
export const EXPIRED = "Not answered: the request for input expired.";
export const ABORTED = "Cancelled by the application before anyone answered.";
/** Who answered and how long it waited, after a declined call or an answered question. */
export interface AnswerNote {
  answeredBy: string;
  waited: string;
}
export const declinedCall = (note: AnswerNote, reason?: string) => `The user declined this call${reason ? `: ${reason}` : ""}. It did not run. ${JSON.stringify(note)}`;
export const declinedAnswer = (note: AnswerNote) => `The user declined to answer. ${JSON.stringify(note)}`;

/** How a call that waited on the person stands: still waiting, run (or answered), or closed without running. */
export type InputOutcome = "waiting" | "done" | "declined" | "superseded" | "expired" | "cancelled" | "failed";

function extractErrorText(text: string): string {
  if (!text.trimStart().startsWith("{")) return text;
  try {
    const parsed = JSON.parse(text) as { error?: unknown } | null;
    if (parsed && typeof parsed.error === "string") return parsed.error;
  } catch {
    // Not a JSON error envelope; fall back to raw text.
  }
  return text;
}

export function inputOutcome(part: Pick<ToolPart, "state" | "result">): InputOutcome {
  if (part.state === "input_required") return "waiting";
  if (part.state !== "error") return part.state === "done" ? "done" : "waiting";
  const text = extractErrorText(part.result?.text ?? "");
  if (text.startsWith(SUPERSEDED)) return "superseded";
  if (text.startsWith(EXPIRED)) return "expired";
  if (text.startsWith(ABORTED)) return "cancelled";
  if (text.startsWith("The user declined")) return "declined";
  return "failed";
}

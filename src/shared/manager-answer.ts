/**
 * A shared bot's manager agent's answer, as camel-bots gives it to the camel-builder of the person whose brief it was
 * (src/api/bot-managers.ts): a `<bot-manager>` block, a line saying what it is and what to do with it, then the answer
 * as JSON on one line (`<` escaped), with the bot's name and the manager agent's id. The web chat shows it as how the
 * brief ended (web/src/lib/chat-rows.ts), never as the person's words, and the person's own words can't make one
 * (ownWords breaks the tag).
 *
 * No imports: the web app imports this file too, as `@shared/manager-answer`.
 */
export const MANAGER_BLOCK = "bot-manager";

/** What a manager agent answered (its output, docs/bot-manager.md), or how its run ended without one. */
export interface ManagerAnswer {
  bot: string;
  botId?: string;
  renamedFrom?: string;
  agentId: string;
  briefId?: string;
  status: "completed" | "failed" | "stopped";
  summary?: string;
  checks?: "passed" | "failed" | "not_run";
  saved?: boolean;
  questions?: string[];
  objective?: string;
  error?: string;
  note?: string;
}

/** The block for an answer. */
export function managerAnswerBlock(
  bot: string,
  agentId: string,
  answer: Record<string, unknown>,
  briefId?: string,
  meta?: { botId?: string; renamedFrom?: string },
): string {
  const json = JSON.stringify({
    ...answer,
    bot,
    ...(meta?.botId ? { botId: meta.botId } : {}),
    ...(meta?.renamedFrom ? { renamedFrom: meta.renamedFrom } : {}),
    agentId,
    ...(briefId ? { briefId } : {}),
  }).replace(/</g, "\\u003c");
  const renameNote = meta?.renamedFrom ? ` (renamed from @${meta.renamedFrom} while this brief was running)` : "";
  return [
    `<${MANAGER_BLOCK}>`,
    `@${bot}'s manager agent${renameNote} answered the brief you sent it (work_on_bot). This is not the person: summarize its result and ask its questions. If failed, stopped or incomplete, explain that clearly; never call unfinished work built or ready. Otherwise say what it did and how to try it.`,
    json,
    `</${MANAGER_BLOCK}>`,
  ].join("\n");
}

/** A `<bot-manager>` block's answer, or null for any other text. */
export function readManagerAnswer(text: string): ManagerAnswer | null {
  const found = new RegExp(`^<${MANAGER_BLOCK}>\\n[^\\n]*\\n([^\\n]*)\\n</${MANAGER_BLOCK}>`).exec(text);
  if (!found) return null;
  try {
    const value = JSON.parse(found[1]!) as ManagerAnswer;
    return value && typeof value === "object" && typeof value.bot === "string" ? value : null;
  } catch {
    return null;
  }
}

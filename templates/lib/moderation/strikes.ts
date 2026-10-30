// Strikes and the steps they climb. A strike is part of a case (1 or 2); a member's active strikes are those of the
// last "Strikes last" (30 days) not undone or removed. The "Strike steps" setting ("2 = 10m, 3 = 1h, 4 = 1d, 5 = 7d")
// says what each number brings: a time is a timeout, or kick or ban. The highest step reached is taken, on every
// strike past it; steps past the top repeat the top.
import type { Ctx } from "camel-bots";
import { parseDuration } from "../core/index.ts";
import { lengthWords } from "./copy.ts";

export type Step = { at: number; kind: "timeout" | "kick" | "ban"; ms: number };

/** The steps a setting says, lowest first, and the parts it couldn't read. */
export function parseSteps(text: string): { steps: Step[]; bad: string[] } {
  const steps: Step[] = [], bad: string[] = [];
  for (const part of text.split(/[,;\n]/).map(entry => entry.trim()).filter(Boolean)) {
    const match = /^(\d{1,3})\s*(?:=|:|→|->)\s*(.+)$/.exec(part);
    const what = match?.[2]!.trim().toLowerCase() ?? "";
    const ms = what === "kick" || what === "ban" ? 0 : parseDuration(what);
    if (!match || ms === null || (what !== "kick" && what !== "ban" && (ms < 60_000 || ms > 28 * 86_400_000))) { bad.push(part); continue; }
    steps.push({ at: Number(match[1]), kind: what === "kick" ? "kick" : what === "ban" ? "ban" : "timeout", ms });
  }
  return { steps: steps.sort((a, b) => a.at - b.at), bad };
}

/** The step `count` active strikes reach (the highest), or null. */
export const stepFor = (count: number, steps: readonly Step[]): Step | null => [...steps].reverse().find(step => count >= step.at) ?? null;

/** The next step above `count`, or null at the top. */
export const nextStep = (count: number, steps: readonly Step[]): Step | null => steps.find(step => step.at > count) ?? null;

/** Steps as a setting writes them: "2 = 10m, 3 = 1h, 6 = ban". */
export function stepsText(steps: readonly Step[]): string {
  return steps.map(step => `${step.at} = ${step.kind === "timeout" ? shortLength(step.ms) : step.kind}`).join(", ");
}

const shortLength = (ms: number) => (ms % 86_400_000 === 0 ? `${ms / 86_400_000}d` : ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : `${Math.round(ms / 60_000)}m`);

/** "timeouts of 10 minutes at 2, 1 hour at 3 and 1 day at 4", for the Moderation page. */
export function stepsWords(steps: readonly Step[]): string {
  if (!steps.length) return "nothing more than strikes";
  const parts = steps.map(step => (step.kind === "timeout" ? `${lengthWords(step.ms)} at ${step.at}` : `a ${step.kind} at ${step.at}`));
  return `timeouts of ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]}`.replace("timeouts of a ", "a ");
}

/** A member's active strikes. */
export async function activeStrikes(ctx: Ctx, guild: string, user: string, lasts: number, now = Date.now()): Promise<number> {
  const [row] = await ctx.sql.query<{ n: number | null }>(
    "select sum(strikes) as n from moderation_cases where guild_id = ? and user_id = ? and at > ? and strikes > 0 and cleared = 0 and status not in ('undone', 'accepted')",
    guild, user, now - lasts);
  return row?.n ?? 0;
}

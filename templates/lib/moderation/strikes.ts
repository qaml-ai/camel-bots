// Strikes: warnings add up. Each warning (a moderator's /mod warn, or automod's on a rule set to "Delete it and warn
// them") is kept; the member's active ones (newer than "Warnings last", 30 days by default) climb the ladder, and the
// highest step they reach is taken: by default 3 → a 1-hour timeout, 5 → a kick. A step is taken again on each warning
// past it (a 4th warning times them out again).
import type { Ctx } from "camel-bots";
import { fillTemplate, formatDuration, plural } from "../core/index.ts";
import { MESSAGES } from "./config.ts";
import type { ModerationCore, ModerationSettings } from "./settings.ts";
import { addWarning, countActive } from "./store.ts";
import { auditReason, punish, serverName, tell, type Person } from "./actions.ts";

/** A step of the ladder: at `at` active warnings or more, this. */
export type Step = { at: number } & ({ action: "timeout"; ms: number } | { action: "kick" } | { action: "ban" });

/** The ladder from a server's settings, highest step first. Add a step here (a longer timeout at 4, say). */
export function ladder(settings: ModerationSettings): Step[] {
  const steps: Step[] = [
    { at: settings.banAt, action: "ban" },
    { at: settings.kickAt, action: "kick" },
    { at: settings.timeoutAt, action: "timeout", ms: settings.timeoutFor },
  ];
  return steps.filter(step => step.at > 0).sort((a, b) => b.at - a.at);
}

/** The step `count` active warnings reach (the highest), or null. */
export function stepFor(count: number, steps: readonly Step[]): Step | null {
  return steps.find(step => count >= step.at) ?? null;
}

/** When warnings still counting began (0: all count, "Warnings last" is 0s). */
export function activeSince(settings: ModerationSettings, now = Date.now()): number {
  return settings.warnExpiry > 0 ? now - settings.warnExpiry : 0;
}

/** "timed out for 1h", "kicked", "banned". */
export function stepText(step: Step): string {
  return step.action === "timeout" ? `timed out for ${formatDuration(step.ms)}` : step.action === "kick" ? "kicked" : "banned";
}

export interface Struck {
  /** The warning's number in the server. */
  number: number;
  /** The member's active warnings, this one included. */
  active: number;
  step: Step | null;
  /** Why Discord refused the step (refusalText), or null. */
  refused: string | null;
}

/**
 * Warn a member: keep the warning, take the ladder's step, and tell them by DM (before a kick or ban, while they can
 * still get it; after a timeout, once it's done). The caller logs it (strikeNote) and answers.
 */
export async function strike(ctx: Ctx, core: ModerationCore, guild: string, settings: ModerationSettings, input: { member: Person; by: Person | null; reason: string; rule: string }): Promise<Struck> {
  const now = Date.now();
  const number = await addWarning(ctx, guild, { user: input.member.id, moderator: input.by?.id ?? "", reason: input.reason, rule: input.rule }, now);
  const active = await countActive(ctx, guild, input.member.id, activeSince(settings, now));
  const step = stepFor(active, ladder(settings));
  const tellThem = async (withStep: boolean) => {
    if (!settings.dmMembers) return;
    const server = await serverName(ctx, guild);
    const lines = [fillTemplate(MESSAGES.warned, { server, reason: input.reason, warnings: plural(active, "active warning") })];
    if (step && withStep) lines.push(stepMessage(step, server, plural(active, "warning")));
    await tell(ctx, input.member.id, lines.join("\n"));
  };
  const takeStep = (taken: Step) => punish(ctx, guild, input.member, taken, auditReason(`${plural(active, "warning")}, the last: ${input.reason}`, input.by));
  let refused: string | null = null;
  if (step?.action === "timeout") {
    refused = await takeStep(step);
    await tellThem(!refused);
  } else {
    await tellThem(step !== null);
    if (step) refused = await takeStep(step);
  }
  if (refused) core.log(`warning #${number} reached a step (${step!.action}) that Discord refused: ${refused}`);
  return { number, active, step, refused };
}

/** What a member is told of a step. */
function stepMessage(step: Step, server: string, reason: string): string {
  if (step.action === "timeout") return fillTemplate(MESSAGES.timedOut, { server, reason, duration: formatDuration(step.ms) });
  return fillTemplate(step.action === "kick" ? MESSAGES.kicked : MESSAGES.banned, { server, reason });
}

/** A strike in one line, for the mod log: "Warning #3 · 3 active · timed out for 1h". */
export function strikeNote(struck: Struck): string {
  const step = struck.step ? (struck.refused ? ` · couldn't be ${stepText(struck.step)}: ${struck.refused}` : ` · ${stepText(struck.step)}`) : "";
  return `Warning #${struck.number} · ${struck.active} active${step}`;
}

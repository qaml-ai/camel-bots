import type { OwnerProblem } from "@/api/types";

/**
 * One of the person's bots that is down, as home's banner says it (docs/discord-ui.md): the cause in plain words and the
 * one step that fixes it, on its page (`fix: "token"` opens the token card, as the offline notices' link does). One
 * that's back says so and can be dismissed; one that's down can't.
 */
export interface ProblemView {
  text: string;
  /** The fix's button: the bot's page, with its token card open for a new token. */
  fix: { label: string; botId: string; token: boolean } | null;
  dismissable: boolean;
}

/** How long it has been down: "a few minutes", "40 minutes", "3 hours", "2 days". */
export function downFor(since: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (minutes < 5) return "a few minutes";
  if (minutes < 60) return count(minutes, "minute");
  if (minutes < 48 * 60) return count(Math.floor(minutes / 60), "hour");
  return count(Math.floor(minutes / 1440), "day");
}

export function problemView(problem: OwnerProblem, now = Date.now()): ProblemView {
  const bot = `@${problem.bot.name}`;
  const lasting = downFor(problem.since, now);
  if (problem.state === "back") return { text: `${bot} is back online.`, fix: null, dismissable: true };
  if (problem.reason === "needs_token")
    return {
      text: `${bot} has been offline for ${lasting}: Discord stopped accepting ${problem.app.name}'s token (it was reset). Reset it in Discord and paste the new one to bring ${bot} back.`,
      fix: { label: "Paste a new token", botId: problem.bot.id, token: true },
      dismissable: false,
    };
  if (problem.reason === "disabled")
    return {
      text: `${bot} has been offline for ${lasting}: its Discord app ${problem.app.name} is turned off. Switch it to another app to keep it going.`,
      fix: { label: "Switch app", botId: problem.bot.id, token: false },
      dismissable: false,
    };
  return {
    text: `${bot} hasn't heard messages for ${lasting}: ${problem.app.name} can't connect to Discord${problem.detail ? ` (${problem.detail})` : ""}. camel bots keeps reconnecting it.`,
    fix: { label: `Open ${bot}`, botId: problem.bot.id, token: false },
    dismissable: false,
  };
}

// `/coins work`: one shift per cooldown, paid by the best job the member can do. Staff's jobs need a role (the
// applications template's "hired" role, a police or medic role); without one, Odd jobs (its pay is in /settings).
// Choosing a job, or promotions after a number of shifts, go here.
import { fillTemplate, isBusy, isDayBudget, privately, timestamp } from "../core/index.ts";
import { earnWork } from "./ledger.ts";
import { money, roll, safe, type Here } from "./format.ts";
import { multiplierNote } from "./daily.ts";
import { multiplierNow } from "./settings.ts";
import { listJobs, takeAi, wallet } from "./store.ts";

export const ODD_JOBS = "Odd jobs";
/** Odd jobs' lines: `{coins}` is the pay. */
export const ODD_JOB_LINES = [
  "You walked the neighbour's dogs and earned {coins}.",
  "You washed cars all morning and earned {coins}.",
  "You fixed a stranger's bike and earned {coins}.",
  "You sold lemonade on the corner and earned {coins}.",
  "You helped someone move house and earned {coins}.",
  "You delivered pizzas in the rain and earned {coins}.",
  "You tutored a kid in math and earned {coins}.",
  "You mowed three lawns and earned {coins}.",
  "You streamed for an hour and earned {coins} in tips.",
  "You found a lost cat and got {coins} as a reward.",
];
/** A staff job's line when it has none of its own (and AI couldn't write them). */
export const PLAIN_LINE = "You worked a shift as {job} and earned {coins}.";
/** The most jobs a server has. */
export const MAX_JOBS = 25;

export async function work(h: Here, user: { id: string; name: string }, ephemeral: boolean): Promise<void> {
  const w = await wallet(h.ctx, h.guild, user.id);
  const ready = w.work_at + h.s.workCooldown;
  if (h.now < ready) return void (await h.ctx.reply(privately(`You're still resting. Your next shift starts ${timestamp(ready)}.`)));
  // The best job they can do: of the jobs needing no role or one they have, the highest top pay (listJobs' order).
  // Their roles are read from Discord only when a job needs one.
  const jobs = await listJobs(h.ctx, h.guild);
  const roles = jobs.some(job => job.role_id) ? (await h.core.member(h.guild, user.id))?.roles ?? [] : [];
  const best = jobs.find(job => !job.role_id || roles.includes(job.role_id));
  const job = best
    ? { name: best.name, low: best.pay_min, high: best.pay_max, lines: best.lines ? best.lines.split("\n") : [PLAIN_LINE] }
    : { name: ODD_JOBS, low: h.s.workMin, high: h.s.workMax, lines: ODD_JOB_LINES };
  const amount = Math.round(roll(job.low, job.high) * multiplierNow(h.s, h.now));
  await earnWork(h, w, user.name, amount);
  const line = fillTemplate(job.lines[Math.floor(Math.random() * job.lines.length)]!, { coins: `**${money(h, amount)}**`, job: safe(job.name) });
  await h.ctx.reply({ content: `💼 ${line}\n-# ${safe(job.name)}. Next shift ${timestamp(h.now + h.s.workCooldown)}.${multiplierNote(h)}`, ephemeral });
}

/**
 * Eight lines for a new job, written once by AI when staff leave them empty; "" when AI isn't there. `capped`: staff
 * saves have used the server's AI for today (AI_A_DAY), so it gets the plain line.
 */
export async function writeLines(h: Here, job: string): Promise<{ lines: string; capped: boolean }> {
  if (!(await takeAi(h.ctx, h.guild, h.now))) return { lines: "", capped: true };
  try {
    const { json } = await h.ctx.ai({
      json: true,
      prompt: `Write 8 short, fun lines for a Discord bot's "work" command, for someone working as "${job}". Each line says what they did on the shift and has {coins} where the pay goes, like "You patrolled downtown and earned {coins}." Answer as JSON: {"lines": [...]}`,
    });
    const lines = (json as { lines?: unknown } | undefined)?.lines;
    return { lines: Array.isArray(lines) ? lines.filter((line): line is string => typeof line === "string" && line.includes("{coins}") && line.length <= 200).slice(0, 8).join("\n") : "", capped: false };
  } catch (error) {
    // The day's AI budget, or an AI service that is down: the plain line is better than no job. Camel saying wait is
    // neither: the event is undone and staff press save again.
    if (isBusy(error) && !isDayBudget(error, /day|daily|budget|allowance/i)) throw error;
    return { lines: "", capped: false };
  }
}

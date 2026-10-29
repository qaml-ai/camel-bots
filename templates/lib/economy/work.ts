// `/coins work`: one shift per cooldown, paid by the best job the member can do. Staff's jobs need a role (the
// applications template's "hired" role, a police or medic role); without one, Odd jobs (its pay is in /settings).
// Choosing a job, or promotions after a number of shifts, go here.
import type { Ctx } from "camel-bots";
import { fillTemplate, privately, timestamp } from "../core/index.ts";
import { book, earnWork } from "./ledger.ts";
import { money, roll, safe } from "./format.ts";
import { multiplierNote } from "./daily.ts";
import { multiplierNow, type EconomyCore } from "./settings.ts";
import { listJobs, wallet } from "./store.ts";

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

export async function work(ctx: Ctx, core: EconomyCore, guild: string, user: { id: string; name: string }, ephemeral: boolean): Promise<void> {
  const s = await core.settings(guild);
  const b = await book(ctx, core, guild);
  const w = await wallet(ctx, guild, user.id);
  if (b.now - w.work_at < s.workCooldown) {
    await ctx.reply(privately(`You're still resting. Your next shift starts ${timestamp(w.work_at + s.workCooldown)}.`));
    return;
  }
  const job = await bestJob(ctx, core, guild, user.id, s.workMin, s.workMax);
  const amount = Math.round(roll(job.min, job.max) * multiplierNow(s, b.now));
  await earnWork(b, w, user.name, amount);
  const line = job.lines[Math.floor(Math.random() * job.lines.length)] ?? PLAIN_LINE;
  const said = fillTemplate(line, { coins: `**${money(s, amount)}**`, job: safe(job.name) });
  await ctx.reply({ content: `💼 ${said}\n-# ${safe(job.name)}. Next shift ${timestamp(b.now + s.workCooldown)}.${multiplierNote(s, b.now)}`, ephemeral });
}

/** Of the jobs they can do (no role needed, or one they have), the one with the highest top pay; else Odd jobs. */
async function bestJob(ctx: Ctx, core: EconomyCore, guild: string, user: string, min: number, max: number): Promise<{ name: string; min: number; max: number; lines: string[] }> {
  const jobs = await listJobs(ctx, guild);
  // Their roles are read from Discord only when a job needs one.
  const roles = jobs.some(job => job.role_id) ? (await core.member(guild, user))?.roles ?? [] : [];
  const best = jobs.find(job => !job.role_id || roles.includes(job.role_id));
  if (!best) return { name: ODD_JOBS, min, max, lines: ODD_JOB_LINES };
  return { name: best.name, min: best.pay_min, max: best.pay_max, lines: best.lines ? best.lines.split("\n") : [PLAIN_LINE] };
}

/** Eight lines for a new job, written once by AI when staff leave them empty; "" when AI isn't there. */
export async function writeLines(ctx: Ctx, job: string): Promise<string> {
  try {
    const { json } = await ctx.ai({
      json: true,
      prompt: `Write 8 short, fun lines for a Discord bot's "work" command, for someone working as "${job}". Each line says what they did on the shift and has {coins} where the pay goes, like "You patrolled downtown and earned {coins}." Answer as JSON: {"lines": [...]}`,
    });
    const lines = (json as { lines?: unknown } | undefined)?.lines;
    if (!Array.isArray(lines)) return "";
    return lines.filter((line): line is string => typeof line === "string" && line.includes("{coins}") && line.length <= 200).slice(0, 8).join("\n");
  } catch {
    return "";
  }
}

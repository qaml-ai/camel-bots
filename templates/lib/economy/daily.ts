// `/coins daily`: the daily claim, its streak, and role pay (coins a day for having a role, collected with the daily).
// A weekly claim is a copy of this file with its own wait and amount.
import type { Ctx } from "camel-bots";
import { privately, roleMention, timestamp } from "../core/index.ts";
import { book, earnDaily } from "./ledger.ts";
import { cmd, money } from "./format.ts";
import { boostOn, multiplierNow, type EconomyCore, type Values } from "./settings.ts";
import { listPay, wallet } from "./store.ts";

/** Ready this long after the last claim: under a day, so the claim time doesn't drift later each day. */
export const READY_MS = 20 * 3_600_000;
/** The streak holds while claims are at most this far apart. */
export const STREAK_MS = 48 * 3_600_000;

/** Claim `user`'s daily. From a balance card's button (`ephemeral`), the answer is private. */
export async function daily(ctx: Ctx, core: EconomyCore, guild: string, user: { id: string; name: string }, ephemeral: boolean): Promise<void> {
  const s = await core.settings(guild);
  const b = await book(ctx, core, guild);
  const w = await wallet(ctx, guild, user.id);
  if (w.daily_at && b.now - w.daily_at < READY_MS) {
    const keep = w.streak > 1 ? ` Claim it before ${timestamp(w.daily_at + STREAK_MS, "f")} to keep your ${w.streak}-day streak.` : "";
    await ctx.reply(privately(`You already got today's daily. The next one is ready ${timestamp(w.daily_at + READY_MS)}.${keep}`));
    return;
  }
  const kept = w.daily_at > 0 && b.now - w.daily_at <= STREAK_MS;
  const streak = kept ? w.streak + 1 : 1;
  const bonus = s.streakBonus * Math.min(streak - 1, s.streakMax);
  const pays = await rolePay(ctx, core, guild, user.id);
  const x = multiplierNow(s, b.now);
  const dailyPaid = Math.round((s.dailyAmount + bonus) * x), payPaid = Math.round(pays.reduce((sum, pay) => sum + pay.amount, 0) * x);
  await earnDaily(b, w, user.name, dailyPaid, payPaid, streak);
  const parts = [`${money(s, s.dailyAmount)} daily`, ...(bonus ? [`${money(s, bonus)} streak`] : []), ...pays.map(pay => `${money(s, pay.amount)} from ${roleMention(pay.role_id)}`)];
  const lines = [
    `☀️ You got **${money(s, dailyPaid + payPaid)}** for your daily.${streak > 1 ? ` That's ${streak} days in a row.` : ""}`,
    !kept && w.streak > 1 ? `Your ${w.streak}-day streak ended, so it starts again today.` : "",
    `-# ${parts.join(", ")}.${multiplierNote(s, b.now)} Next daily ${timestamp(b.now + READY_MS)}.`,
    w.daily_at ? "" : `-# You also earn coins by chatting and with ${cmd("work")}. See them with ${cmd("balance")}.`,
  ];
  await ctx.reply({ content: lines.filter(Boolean).join("\n"), ephemeral });
}

/** " 🔥 2× boost." while a boost is on, " 2× coins." with a multiplier set, else nothing. */
export function multiplierNote(s: Values, now: number): string {
  const x = multiplierNow(s, now);
  return boostOn(s, now) ? ` 🔥 ${x}× boost.` : x !== 1 ? ` ${x}× coins.` : "";
}

/** The role pay a member gets: only servers with role pay read their roles from Discord. */
async function rolePay(ctx: Ctx, core: EconomyCore, guild: string, user: string): Promise<Array<{ role_id: string; amount: number }>> {
  const pays = await listPay(ctx, guild);
  if (!pays.length) return [];
  const roles = (await core.member(guild, user))?.roles ?? [];
  return pays.filter(pay => roles.includes(pay.role_id));
}

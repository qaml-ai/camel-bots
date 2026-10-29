// `/coins daily`: the daily claim, its streak, and role pay (coins a day for having a role, collected with the daily).
// A weekly claim is a copy of this file with its own wait and amount.
import { privately, timestamp } from "../core/index.ts";
import { earnDaily } from "./ledger.ts";
import { cmd, lines, money, roleName, type Here } from "./format.ts";
import { boostOn, multiplierNow } from "./settings.ts";
import { listPay, wallet } from "./store.ts";

/** Ready this long after the last claim: under a day, so the claim time doesn't drift later each day. */
export const READY_MS = 20 * 3_600_000;
/** The streak holds while claims are at most this far apart. */
export const STREAK_MS = 48 * 3_600_000;

/** Claim `user`'s daily. From a balance card's button (`ephemeral`), the answer is private. */
export async function daily(h: Here, user: { id: string; name: string }, ephemeral: boolean): Promise<void> {
  const w = await wallet(h.ctx, h.guild, user.id);
  if (w.daily_at && h.now - w.daily_at < READY_MS) {
    const keep = w.streak > 1 ? ` Claim it before ${timestamp(w.daily_at + STREAK_MS, "f")} to keep your ${w.streak}-day streak.` : "";
    return void (await h.ctx.reply(privately(`You already got today's daily. The next one is ready ${timestamp(w.daily_at + READY_MS)}.${keep}`)));
  }
  const kept = w.daily_at > 0 && h.now - w.daily_at <= STREAK_MS;
  const streak = kept ? w.streak + 1 : 1;
  const bonus = h.s.streakBonus * Math.min(streak - 1, h.s.streakMax);
  // Role pay: only a server that has some reads the member's roles from Discord.
  const pays = await listPay(h.ctx, h.guild);
  const roles = pays.length ? (await h.core.member(h.guild, user.id))?.roles ?? [] : [];
  const theirs = pays.filter(pay => roles.includes(pay.role_id));
  const x = multiplierNow(h.s, h.now);
  const paid = Math.round((h.s.dailyAmount + bonus) * x), rolePaid = Math.round(theirs.reduce((sum, pay) => sum + pay.amount, 0) * x);
  await earnDaily(h, w, user.name, paid, rolePaid, streak);
  const parts = [`${money(h, h.s.dailyAmount)} daily`, bonus && `${money(h, bonus)} streak`, ...theirs.map(pay => `${money(h, pay.amount)} from ${roleName(pay.role_id, pay.role_name)}`)];
  await h.ctx.reply({
    ephemeral,
    content: lines(
      `☀️ You got **${money(h, paid + rolePaid)}** for your daily.${streak > 1 ? ` That's ${streak} days in a row.` : ""}`,
      !kept && w.streak > 1 && `Your ${w.streak}-day streak ended, so it starts again today.`,
      `-# ${parts.filter(Boolean).join(", ")}.${multiplierNote(h)} Next daily ${timestamp(h.now + READY_MS)}.`,
      !w.daily_at && `-# You also earn coins by chatting and with ${cmd(h, "work")}. See them with ${cmd(h, "balance")}.`,
    ),
  });
}

/** " 🔥 2× boost." while a boost is on, " 2× coins." with a multiplier set, else nothing. */
export function multiplierNote(h: Here): string {
  const x = multiplierNow(h.s, h.now);
  return boostOn(h.s, h.now) ? ` 🔥 ${x}× boost.` : x !== 1 ? ` ${x}× coins.` : "";
}

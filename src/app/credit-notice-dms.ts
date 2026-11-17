import type { Db } from "../db.ts";
import { AppDmsStopped } from "../discord/dm-stops.ts";
import { clip } from "../ops/events.ts";

type Program = "reward" | "referral" | "creator";
type Send = (user: string, text: string) => Promise<void>;

/** The originating grant or decision is already claimed. Keep the text if Discord explicitly stopped delivery. */
export async function sendCreditDm(db: Db, program: Program, send: Send, user: string, content: string, honorOptOut = true) {
  try {
    await send(user, content);
    return true;
  } catch (error) {
    if (error instanceof AppDmsStopped) {
      await db.query(`insert into deferred_credit_dms (program, user_id, content, honor_opt_out, retry_at)
        values ($1,$2,$3,$4,$5)`, [program, user, content, honorOptOut, error.until]);
    } else {
      console.error(JSON.stringify({ type: `${program}_notice_failed`, owner: user, channel: "dm", error: clip(error) }));
    }
    return false;
  }
}

/** Claim before retrying, as with the original send. Creator decisions go even when reminders are off. */
export async function retryCreditDms(db: Db, program: Program, send: Send, covered: (user: string) => boolean) {
  const { rows } = await db.query("select id, user_id from deferred_credit_dms where program = $1 and retry_at <= now() order by id", [program]);
  for (const { id, user_id: user } of rows) {
    if (!covered(user)) continue;
    const { rows: [row] } = await db.query(`delete from deferred_credit_dms d using users u where d.id = $1 and u.id = d.user_id
      returning d.content, d.honor_opt_out, u.notify_referrals`, [id]);
    if (row && (!row.honor_opt_out || row.notify_referrals)) await sendCreditDm(db, program, send, user, row.content, row.honor_opt_out);
  }
}

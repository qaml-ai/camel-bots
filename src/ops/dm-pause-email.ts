import { escapeHtml } from "../api/http.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import type { DmStop } from "../discord/dm-stops.ts";
import { currentCamelPauseEvent, scrub } from "./events.ts";
import type { WatcherMail } from "./watcher.ts";

const discordSubject = "🚨 URGENT: Discord refused camelBot's DMs. All camelBot DMs are paused.";
const discordImpact = "This usually means Discord's anti-spam system flagged camelBot. So every DM from camelBot is now paused: bots' DMs, camel-builder's replies in DMs, and account notices. Bots in servers, slash commands, buttons and the website keep working.";
const manualImpact = "Bots' DMs, camel-builder's replies in DMs, and account notices are paused. Bots in servers, slash commands, buttons and the website keep working.";
const duration = "DMs stay paused until one of you resumes them. Nothing resumes them on its own.";
const steps = [
  "Check Discord's emails and the Developer Portal for a notice about camelBot.",
  "Look at the bots above. Ban one that was spamming: scripts/ops.ts ban bot <id> <reason>.",
  "Resume only when you know why it happened: scripts/ops.ts dms resume camel (or dm_resume in the camelBots ops connector).",
];
const status = "Status at any time: scripts/ops.ts dms";

type PauseAlert = Pick<DmStop, "stopped_at" | "stopped_by" | "reason" | "code" | "trigger"> & { id: string };

function sourceLine(stop: PauseAlert): string {
  const t = stop.trigger;
  if (t?.kind === "bot") return `a DM from the bot "${t.name ?? "unknown"}" (${t.bot})` +
    (t.owner ? `, owned by ${t.owner}` : "") + (t.guild ? `, in server ${t.guild}` : ", in a DM conversation");
  if (t?.kind === "camel-builder") return `camel-builder's reply to ${t.person}`;
  if (t?.kind === "notice") return `an owner notice (${t.notice})${t.person ? ` to ${t.person}` : ""}`;
  return "the sender was not recorded";
}

function commands(line: string) {
  return escapeHtml(line).replace(/scripts\/ops\.ts ban bot &lt;id&gt; &lt;reason&gt;|scripts\/ops\.ts dms(?: resume camel)?|dm_resume/g,
    command => `<code>${command}</code>`);
}

/** Only completed sends. Reward, referral and creator notices can record an attempt without confirming delivery. */
async function hourCounts(sql: Sql, at: string) {
  const window = "at > $1::timestamptz - interval '1 hour' and at <= $1";
  await sql.query("savepoint dm_counts");
  try {
    const { rows: bots } = await sql.query(`select a.bot, d.name, b.owner, count(*)::int as n, count(distinct target)::int as people,
        sum(count(*)) over ()::int as total_dms, count(*) over ()::int as total_bots
      from discord_actions a join discord_bots d using(bot) left join app_bots b using(bot)
      where action = 'dm' and done and d.app is null and ${window}
      group by a.bot, d.name, b.owner order by n desc, a.bot limit 10`, [at]);
    // hello and first-user cards already have message ids in discord_sent under @builder.
    const { rows: [camel] } = await sql.query(`select
      (select count(*) from discord_sent where bot in ('@builder','@camel') and sent_at > $1::timestamptz - interval '1 hour'
        and sent_at <= $1)::int as messages,
      ((select count(*) from owner_notices where channel = 'dm' and result = 'sent' and ${window}) +
       (select count(*) from placement_notices where via = 'dm' and result = 'sent' and ${window}) +
       (select count(*) from permission_notices where via = 'dm' and result = 'sent' and ${window}) +
       (select count(*) from credit_low_notices where via = 'dm' and result = 'sent' and ${window}))::int as notices`, [at]);
    const nBots = bots[0]?.total_bots ?? 0;
    const heading = `Recorded DMs from camelBot in the hour before: ${bots[0]?.total_dms ?? 0} in the bot DM ledger from ${nBots} ${nBots === 1 ? "bot" : "bots"}.`;
    const rows = bots.map(bot => ({ n: bot.n,
      label: `${scrub(bot.name ?? bot.bot)} (${bot.bot}), owner ${bot.owner ?? "unknown"}, to ${bot.people} people` }));
    const other = `Recorded camel-builder and camel messages: ${camel.messages}. Recorded owner notices: ${camel.notices}.`;
    return {
      text: [heading, ...rows.map(row => `${row.n}  ${row.label}`), other].join("\n"),
      html: `<strong>${heading}</strong><table cellpadding="5">${rows.map(row =>
        `<tr><td><b>${row.n}</b></td><td>${escapeHtml(row.label)}</td></tr>`).join("")}</table><p>${other}</p>`,
    };
  } catch (error) {
    // A ledger read must not prevent the alert or keep it pending.
    await sql.query("rollback to savepoint dm_counts");
    console.error(JSON.stringify({ type: "metric", name: "app_dm_pause_counts_failed", error: scrub(error) }));
    return null;
  }
}

/** Claim before sending. If a node dies during delivery, the watcher takes over after five minutes. */
export async function sendDmPauseAlert(db: Db, mail: WatcherMail | undefined, event?: string): Promise<boolean> {
  try {
    if (!mail) {
      console.log(JSON.stringify({ type: "metric", name: "app_dm_pause_mail_unconfigured", app: "camel" }));
      return false;
    }
    const alert = await transaction(db, async sql => {
      const { rows: [stop] } = await sql.query<PauseAlert>(`select id, at as stopped_at,
          (detail->>'code')::int as code, detail->'trigger' as trigger, detail->>'by' as stopped_by, detail->>'reason' as reason
        from ops_events e where kind = 'app_dms_stopped' and subject = 'camel'
          and id = coalesce($1::bigint, (${currentCamelPauseEvent}))
          and (coalesce(detail->>'alert', 'pending') = 'pending' or (detail->>'alert' = 'claimed'
            and coalesce((detail->>'claimed_at')::timestamptz, at) <= now() - interval '5 minutes'))
        for update skip locked`, [event ?? null]);
      if (!stop) return null;
      const at = stop.stopped_at.toISOString();
      const when = `${at.slice(11, 19)} UTC on ${at.slice(0, 10)}`;
      const subject = stop.stopped_by ? `🚨 URGENT: camelBot's DMs are paused by ${stop.stopped_by}.` : discordSubject;
      const message = stop.trigger?.message ?? "message not recorded";
      const first = stop.stopped_by ? `${stop.stopped_by} paused every DM from camelBot at ${when}. Their reason: "${stop.reason}".`
        : stop.trigger?.people ? `Discord refused camelBot's DMs to ${stop.trigger.people} different people within ${stop.trigger.minutes} minutes, with code ${stop.code}: "${message}". The last refusal was at ${when}.`
        : `Discord refused a DM from camelBot at ${when}, with code ${stop.code}: "${message}".`;
      const impact = stop.stopped_by ? manualImpact : discordImpact;
      const source = stop.stopped_by ? null : sourceLine(stop);
      const counts = await hourCounts(sql, at);
      const text = [first, impact, duration, ...(source ? [`What set it off: ${source}`] : []), ...(counts ? [counts.text] : []),
        "Before you resume:\n" + steps.map((step, i) => `${i + 1}. ${step}`).join("\n"), status].join("\n\n");
      const html = `<div style="font:16px Arial,sans-serif;color:#222"><div style="background:#b00020;color:#fff;padding:16px;font-weight:bold">URGENT: camelBot DMs are paused</div>
        <p>${escapeHtml(first)}</p><p>${escapeHtml(impact)}</p><p>${duration}</p>${source ? `<p><strong>What set it off:</strong> ${escapeHtml(source)}</p>` : ""}
        ${counts?.html ?? ""}<strong>Before you resume:</strong><ol>${steps.map(step => `<li>${commands(step)}</li>`).join("")}</ol><p>${commands(status)}</p></div>`;
      const { rows: [claim] } = await sql.query(`update ops_events set detail = coalesce(detail, '{}') ||
        jsonb_build_object('alert','claimed','claimed_at',now()) where id = $1 returning detail->>'claimed_at' as claimed_at`, [stop.id]);
      return { id: stop.id, claimedAt: claim.claimed_at, message: { from: mail.from, to: mail.to, subject, text, html } };
    });
    if (!alert) return false;
    // A sender that outlived its claim must not overwrite the next sender's result.
    const finish = (state: "pending" | "sent") => db.query(`update ops_events set detail = (detail - 'claimed_at') || $3::jsonb
      where id = $1 and detail->>'claimed_at' = $2`, [alert.id, alert.claimedAt, { alert: state }]);
    try {
      await mail.mailer.send(alert.message, AbortSignal.timeout(15_000));
    } catch (error) {
      await finish("pending");
      throw error;
    }
    await finish("sent");
    return true;
  } catch (error) {
    console.error(JSON.stringify({ type: "metric", name: "app_dm_pause_mail_failed", error: scrub(error) }));
    return false;
  }
}

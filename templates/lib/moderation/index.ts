// Moderation: the server's rules in its own words (built-in checks and AI rules, each with its own response), cards
// for staff with one-click Undo, Time out, Kick and Ban, strikes that add up to timeouts and fade, appeals, raid
// protection. A server log is the Logs module's. README.md says what to change where.
import { APPEAL_POLL } from "./appeal-inbox.ts";
import type { Manifest, Modal } from "camel-bots";
import { defineModule, idParts, privately } from "../core/index.ts";
import { ROLE_PINGS } from "./config.ts";
import { RESPONSES } from "./copy.ts";
import { SETTINGS } from "./settings.ts";
import { MIGRATIONS } from "./store.ts";
import { onDeleted, onEdit, onMessage, runBatch } from "./automod.ts";
import { readServer } from "./server.ts";
import { queueStepAgain, runJob } from "./respond.ts";
import { cardButton, deleteHeld } from "./buttons.ts";
import { answerAppeal, appealTicketClosed, checkAppeal, stopAppeals, submitAppeal, receiveAppeals } from "./appeals.ts";
import { COMMANDS, banTimeUp, command, recordStaffAction } from "./commands.ts";
import { rulesClick } from "./rules.ts";
import { setupClick } from "./setup.ts";
import { editCard, onJoin, onRaidEnded, onRaidStarted, raidBanJob, raidButton, renewHolds } from "./raid.ts";
import { postIntro, postSummary } from "./cases.ts";
import { panelText } from "./status.ts";
import { sweep } from "./sweep.ts";
import { activeStrikes } from "./strikes.ts";
import { dashboardUi } from "./dashboard.ts";

const UNUSED = "This button isn't used any more.";
const reason = { id: "reason", label: "Reason (they'll see it)", style: "short", required: false, max: 300 } as const;
const MODALS: Record<string, Modal> = {
  "moderation-timeout": { title: "Time out this member", fields: [
    { id: "length", type: "radio", label: "How long", options: [["10 minutes", 600_000], ["1 hour", 3_600_000], ["1 day", 86_400_000], ["1 week", 604_800_000], ["28 days", 28 * 86_400_000]].map(([label, ms]) => ({ label: String(label), value: String(ms), ...(ms === 3_600_000 ? { default: true } : {}) })) },
    reason,
  ] },
  "moderation-kick": { title: "Kick this member", fields: [{ type: "text", content: "They can join again with an invite." }, reason] },
  "moderation-ban": { title: "Ban this member", fields: [
    reason,
    { id: "delete", type: "radio", label: "Delete their messages from", options: [["Don't delete", 0], ["The last hour", 3600], ["The last day", 86_400], ["The last 7 days", 604_800]].map(([label, s]) => ({ label: String(label), value: String(s), ...(s === 86_400 ? { default: true } : {}) })) },
    { id: "length", type: "radio", label: "How long", options: [["Forever", 0], ["1 day", 1], ["7 days", 7], ["30 days", 30]].map(([label, days]) => ({ label: String(label), value: String(Number(days) * 86_400_000), ...(days === 0 ? { default: true } : {}) })) },
  ] },
  "moderation-note": { title: "Add a note", fields: [{ id: "note", label: "Note", description: "They aren't told about notes.", style: "paragraph", max: 500 }] },
  "moderation-rule": { title: "A rule", fields: [
    { id: "name", label: "Name", style: "short", required: false, max: 40, placeholder: "No politics" },
    { id: "meaning", label: "What it means", style: "paragraph", required: false, max: 300, placeholder: "No arguing about politics or elections. News links are fine in #news." },
    { id: "response", type: "select", label: "What happens", required: false, options: ["strike", "strike2", "delete", "watch", "timeout"].map(value => ({ label: RESPONSES[value]!, value, ...(value === "strike" ? { default: true } : {}) })) },
  ] },
  "moderation-test": { title: "Test a message", fields: [{ id: "text", label: "A message to try", style: "paragraph", max: 1000 }] },
  "moderation-appeal": { title: "Appeal", fields: [
    { id: "what", label: "What happened?", style: "paragraph", max: 1000 },
    { id: "why", label: "Why should staff change it?", style: "paragraph", required: false, max: 500 },
  ] },
  "moderation-answer": { title: "Your answer", fields: [{ id: "note", label: "A note for them (optional)", description: "They'll see it. On an accepted ban, you can paste an invite here.", style: "paragraph", required: false, max: 500 }] },
};

// `moderation`: timeouts, kicks and bans; `messages`: deleting anyone's messages, and DMs; `channels`: making
// #mod-alerts and #server-log, and reading a channel's age restriction; `history`: purge; `edits`:
// edited and deleted messages; `members`: joins (where Discord allows it); `audit`: role and server changes, staff's
// own actions; `mentionRoles` (ROLE_PINGS in config.ts, off): "Ping a role" on urgent cards.
const MANIFEST: Manifest = {
  moderation: true, messages: true, channels: true, history: true, edits: true, members: true, audit: true,
  ...(ROLE_PINGS ? { mentionRoles: true } : {}),
  commands: COMMANDS, modals: MODALS,
};

export default defineModule({
  id: "moderation",
  title: "Moderation",
  description: "The server's rules, cards for staff with Undo and Ban, strikes, appeals and raid protection.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // Staff buttons check mayPress (exempt.ts; staff.ts for the actions that are plain functions); "today" and the
  // summary's times follow the server's time zone.
  staff: true,
  timezone: true,
  manifest: MANIFEST,
  ui: dashboardUi,

  // A filter reads every person's message on purpose, those addressed to other camel bots (forOtherBot) too, and
  // returns STOP for one it deleted so later modules (leveling) don't count it.
  message: (event, ctx, core) => onMessage(event, ctx, core),
  messageEdited: (event, ctx, core) => onEdit(event, ctx, core),
  messageDeleted: (event, ctx, core) => onDeleted(event, ctx, core),
  async member(event, ctx, core) {
    await onJoin(event, ctx, core, await core.settings(event.guild));
  },
  audit: (event, ctx, core) => recordStaffAction(event, ctx, core),
  command: (event, ctx, core) => command(event, ctx, core),

  async interaction(event, ctx, core) {
    const parts = idParts(event.customId);
    const [area = "", first = "", second = ""] = parts;
    // The member's own presses on their DM (no server there): Appeal's form, and Check my appeal.
    if (area === "appeal") return event.modal ? submitAppeal(event, ctx, core, first, Number(second)) : undefined;
    if (area === "check") return checkAppeal(event, ctx, core, first, Number(second));
    if (!event.guild) return;
    if (area === "setup") return setupClick(event, ctx, core, parts);
    if (area === "rules") return rulesClick(event, ctx, core, parts);
    if (area === "raid") return raidButton(event, ctx, core, first, Number(second));
    // An appeal's Accept, Keep it and Stop their appeals: plain functions, which check the presser themselves.
    if (area === "acc" || area === "keep" || area === "noappeal") {
      const by = { id: event.user.id, name: event.user.name };
      const result = area === "noappeal" ? await stopAppeals(ctx, core, event.guild, by, first)
        : await answerAppeal(ctx, core, event.guild, by, Number(first), area === "acc", event.fields?.note ?? "", event.message?.id ?? "");
      return void (await ctx.reply(privately(result.text || UNUSED)));
    }
    if (!(await cardButton(event, ctx, core, parts))) await ctx.reply(privately(UNUSED));
  },

  async schedule(event, ctx, core) {
    if (event.name === APPEAL_POLL && event.guild) await receiveAppeals(ctx, core, event.guild);
  },

  async timer(timer, ctx, core) {
    const data = (timer.data ?? {}) as Record<string, string>;
    if (timer.kind === "notice") await ctx.discord.delete(timer.key, data.channel).catch(() => undefined);
    else if (timer.kind === "ai:batch") await runBatch(ctx, core);
    else if (timer.kind === "summary") await postSummary(ctx, core, await readServer(ctx, timer.guild), await core.settings(timer.guild), timer.due);
    else if (timer.kind === "raidcard") await editCard(ctx, core, timer.guild, Number(timer.key));
    else if (timer.kind === "minors") await deleteHeld(ctx, core, await readServer(ctx, timer.guild), Number(timer.key));
    else if (timer.kind === "step") await queueStepAgain(core, timer.guild, timer.data);
    else if (timer.kind === "raid:renew") await renewHolds(ctx, core, timer.guild);
    else if (timer.kind === "unban") await banTimeUp(ctx, await readServer(ctx, timer.guild), timer.key, data.name ?? "", Number(data.case) || 0);
  },

  async job(job, ctx, core) {
    const server = await readServer(ctx, job.guild);
    if (job.kind === "raidban") await raidBanJob(ctx, core, server, job.data as { user: string; raid: number; by: string });
    else await runJob(job, ctx, core, server);
  },

  sweep: (run, ctx, core) => sweep(run, ctx, core),

  on: {
    "raid:started": (data, ctx, core) => onRaidStarted(data, ctx, core),
    "raid:ended": (data, ctx, core) => onRaidEnded(data, ctx, core),
    // An appeal's ticket closed unanswered: the page answers the appeal (Tickets' own event; only ours are read).
    "tickets:closed": (data, ctx) => appealTicketClosed(ctx, data),
  },

  // What other modules may read: a member's active strikes (and, by its being there, that moderation is in the bot).
  api: (ctx, core) => ({ activeStrikes: async (guild, user) => activeStrikes(ctx, guild, user, (await core.settings(guild)).strikesLast) }),

  hidden: () => (ROLE_PINGS ? [] : ["pingRole"]),

  async panelText(guild, ctx, core) {
    return panelText(ctx, core, await readServer(ctx, guild), await core.settings(guild));
  },

  async settingsChanged(guild, changed, ctx, core) {
    const settings = await core.settings(guild);
    if (changed.includes("alertChannel") && settings.alertChannel) await postIntro(ctx, core, await readServer(ctx, guild), settings.alertChannel);
    // Raid protection off during raid mode ends moderation's part of it (its holds lifted); raid mode stays core's.
    if (changed.includes("raid") && settings.raid === "off") await onRaidEnded({ guild, since: 0, endedAt: Date.now(), by: "moderation", quiet: false }, ctx, core);
    if (changed.includes("keepText")) await ctx.sql.exec("update moderation_messages set until = at + ? where guild_id = ?", settings.keepText, guild);
  },
});

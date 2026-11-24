// Applications: staff and role applications. Staff make positions with their own questions in Discord; members apply
// from a panel and answer in a private thread; reviewers get one card per application and decide with a reason.
// README.md says what to change where. This file: commands, forms, and which file handles each button.
import type { Command, Ctx, InteractionEvent, Modal } from "camel-bots";
import { defineModule, idParts, privately, roleMention } from "../core/index.ts";
import { notesTimer, retryNotes } from "./ai.ts";
import { applyClick } from "./apply.ts";
import { builderClick, canBuild, positionsCommand } from "./builder.ts";
import { COPY } from "./copy.ts";
import { ROLES_BACK } from "./problems.ts";
import { ANSWERS_LEFT } from "./problem-words.ts";
import { cardJob, dropJob, recheckLeft } from "./cleanup.ts";
import { decide, giveRoleAgain, interview, reopen } from "./decide.ts";
import { cancelClick, cancelYes, draftTimer, dropTimer, kept, withdrawClick, withdrawYes } from "./end.ts";
import { dashboardUi } from "./dashboard.ts";
import { pingsClick, remindTimer } from "./pings.ts";
import { recordsClick, recordsCommand, statusCommand } from "./records.ts";
import { postCardTimer, postMissingCards, sendClick, sentTimer } from "./send.ts";
import { SETTINGS, type AppsCore } from "./settings.ts";
import { postPanel, recheckReviewChannel, settingsChanged, setupPick, syncTimer } from "./setup.ts";
import { KIND_NAMES } from "./positions.ts";
import { MIGRATIONS, appInThread, saveApp } from "./store.ts";
import { catchUp, sweep } from "./sweep.ts";
import { changeSelect, draftMessage, keepClick, pickClick, skipClick, stepTimer } from "./thread.ts";
import { fullClick, joinClick, noteSubmit, voteClick } from "./votes.ts";

const COMMANDS: Command[] = [
  { name: "post-panel", group: "apply", description: "Post the applications panel in this channel", requires: ["manageServer"], ephemeral: true },
  { name: "positions", group: "apply", description: "Open, close and change positions and their questions", requires: ["manageServer"], ephemeral: true },
  { name: "records", group: "apply", description: "Staff: a member's applications, or what's waiting", ephemeral: true, options: [{ name: "member", description: "Whose applications", type: "user" }] },
  { name: "status", group: "apply", description: "Your applications here", ephemeral: true },
];

const KEEP = "Changing one? Leave a box empty to keep what it says now.";

/** The forms (5 of the bot's 25): only where the fields are fixed. Applicants answer in the thread instead. */
const MODALS: Record<string, Modal> = {
  "applications-message": { title: "A message for them", fields: [{ id: "message", label: "Message (optional)", description: "They see it with the news. Leave it empty for the usual words.", style: "paragraph", required: false, max: 1_000 }] },
  "applications-deny": {
    title: "Deny the application", fields: [
      { id: "reason", label: "Reason they see (optional)", description: "Be kind and specific.", style: "paragraph", required: false, max: 1_000 },
      { id: "again", type: "radio", label: "Can they apply again?", options: [{ label: "After the usual wait", value: "wait", default: true }, { label: "Now", value: "now" }, { label: "Not for this position", value: "never" }] },
    ],
  },
  "applications-note": { title: "Note for the staff", fields: [{ id: "note", label: "Your note", description: "Only reviewers see notes.", style: "paragraph", max: 1_000 }] },
  "applications-position": {
    title: "Position", fields: [
      { id: "name", label: "Name", description: KEEP, style: "short", required: false, max: 40 },
      { id: "emoji", label: "Emoji", style: "short", required: false, max: 8 },
      { id: "description", label: "What it's about", style: "paragraph", required: false, max: 200 },
      { id: "criteria", label: "What staff look for", description: "The AI notes judge answers against this.", style: "paragraph", required: false, max: 500 },
    ],
  },
  "applications-question": {
    title: "Question", fields: [
      { id: "text", label: "Question", description: KEEP, style: "paragraph", required: false, max: 200 },
      { id: "help", label: "A hint under it (optional)", style: "short", required: false, max: 100 },
      { id: "kind", type: "radio", label: "Kind of answer", description: "Empty means a long answer for a new question.", required: false, options: Object.entries(KIND_NAMES).map(([value, label]) => ({ label, value })) },
      { id: "choices", label: "Choices", description: "For Pick one or Pick several. One per line, 2 to 25.", style: "paragraph", required: false, max: 1_000 },
      { id: "good", label: "What a good answer says", description: "Only reviewers and the AI notes use it.", style: "paragraph", required: false, max: 300 },
    ],
  },
};

type Click = (event: InteractionEvent, ctx: Ctx, core: AppsCore, args: string[]) => Promise<unknown>;
const n = (args: string[], at = 0) => Number(args[at]);

/** Every button, select and form, by the action after "applications:". Builder and records actions are below. */
const CLICKS: Record<string, Click> = {
  apply: (event, ctx, core, [id]) => applyClick(event, ctx, core, id ?? event.values?.[0] ?? ""),
  pick: (event, ctx, core, args) => pickClick(event, ctx, core, n(args), n(args, 1), args[2] === undefined ? undefined : n(args, 2)),
  skip: (event, ctx, core, args) => skipClick(event, ctx, core, n(args), n(args, 1)),
  keep: (event, ctx, core, args) => keepClick(event, ctx, core, n(args), n(args, 1)),
  change: (event, ctx, core, args) => changeSelect(event, ctx, core, n(args)),
  send: (event, ctx, core, args) => sendClick(event, ctx, core, n(args)),
  cancel: (event, ctx, _core, args) => cancelClick(event, ctx, n(args)),
  "cancel-yes": (event, ctx, core, args) => cancelYes(event, ctx, core, n(args)),
  "cancel-no": (event, ctx) => kept(event, ctx, COPY.keptGoing),
  withdraw: (event, ctx, _core, args) => withdrawClick(event, ctx, n(args)),
  "withdraw-yes": (event, ctx, core, args) => withdrawYes(event, ctx, core, n(args)),
  "withdraw-no": (event, ctx) => kept(event, ctx, COPY.keptIt),
  accept: (event, ctx, core, args) => decide(event, ctx, core, n(args), "accepted"),
  deny: (event, ctx, core, args) => decide(event, ctx, core, n(args), "denied"),
  interview: (event, ctx, core, args) => interview(event, ctx, core, n(args)),
  reopen: (event, ctx, core, args) => reopen(event, ctx, core, n(args)),
  role: (event, ctx, core, args) => giveRoleAgain(event, ctx, core, n(args)),
  vote: (event, ctx, core, args) => voteClick(event, ctx, core, n(args), args[1] ?? ""),
  note: (event, ctx, core, args) => noteSubmit(event, ctx, core, n(args)),
  full: (event, ctx, core, args) => (args[1] === "at" ? Promise.resolve() : fullClick(event, ctx, core, n(args), n(args, 1) || 0)),
  join: (event, ctx, core, args) => joinClick(event, ctx, core, n(args)),
  reread: (event, ctx, core, args) => retryNotes(event, ctx, core, n(args)),
  pings: (event, ctx, core) => pingsClick(event, ctx, core),
};
const BUILDER = ["positions", "pos", "p", "new", "toggle", "q-add", "pos-edit", "rules", "give", "take", "need", "revs", "rchan", "age", "joined", "q", "q-up", "q-down", "q-edit", "q-opt", "q-del", "remove", "remove-yes", "undo", "undo-yes"];
const RECORDS = ["rec", "rec-open", "rec-del", "rec-del-yes", "stats", "repost"];

export default defineModule({
  id: "applications",
  title: "Applications",
  description: "Staff and role applications: a panel, questions in a private thread, a review card, and decisions with a reason.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  ui: dashboardUi,
  staff: true,
  // roles: giving a position's roles. channels: its threads and the review channel. history: reading its threads back
  // for edited answers (it asks servers for nothing new). mentionRoles: the Ping a role setting (only that, and the
  // reminder, mention a role: every other role named in a message sits in an embed or an edit, which never ping).
  // messageEvents "all": answers in its threads aren't addressed to the bot (README.md: don't change it).
  manifest: { roles: true, channels: true, history: true, mentionRoles: true, messageEvents: "all", commands: COMMANDS, modals: MODALS },

  async message(event, ctx, core) {
    // The hot path. Applications reads every message in its channels only to find answers in its own threads: one
    // indexed query, and almost every message ends there.
    const guild = event.guild;
    if (!guild || event.message.fromBot || event.message.forOtherBot) return;
    const app = await appInThread(ctx, guild, event.channel);
    if (!app || app.user_id !== event.user.id) return;
    if (app.status === "drafting") return draftMessage(event, ctx, core, app);
    // Sent and waiting: their first message gets one answer.
    if (!app.told_waiting) {
      await saveApp(ctx, app, { told_waiting: 1 });
      await ctx.reply(COPY.waiting);
    }
  },

  async command(event, ctx, core) {
    if (!event.guild) return ctx.reply(privately(COPY.inServerOnly));
    if (event.name === "post-panel") return postPanel(event, ctx, core);
    if (event.name === "positions") return positionsCommand(event, ctx);
    if (event.name === "records") return recordsCommand(event, ctx, core);
    if (event.name === "status") return statusCommand(event, ctx, core);
  },

  async interaction(event, ctx, core) {
    if (!event.guild) return ctx.reply(privately(COPY.inServerOnly));
    const [action = "", ...args] = idParts(event.customId);
    // The builder and the setup card are Manage Server's, as the commands that made them: check a click, not only a command.
    if (action.startsWith("setup-") && !canBuild(event)) return ctx.reply(privately(COPY.onlyManagers));
    if (action.startsWith("setup-")) return setupPick(event, ctx, core, action, args[0]);
    if (BUILDER.includes(action)) return canBuild(event) ? builderClick(event, ctx, core, action, args) : ctx.reply(privately(COPY.onlyManagers));
    if (RECORDS.includes(action)) return recordsClick(event, ctx, core, action, args);
    await CLICKS[action]?.(event, ctx, core, args);
  },

  async timer(timer, ctx, core) {
    // Older continuations didn't save the remaining batch. The next hourly sweep picks up their cursors.
    if (timer.kind === "catch-up" && typeof timer.data === "number") return catchUp(ctx, core, timer.guild, timer.data);
    if (timer.kind === "notes") return notesTimer(timer, ctx, core);
    if (timer.kind === "draft") return draftTimer(timer, ctx, core);
    if (timer.kind === "step") return stepTimer(timer, ctx, core);
    if (timer.kind === "sent") return sentTimer(timer, ctx, core);
    if (timer.kind === "post-card") return postCardTimer(timer, ctx, core);
    if (timer.kind === "remind") return remindTimer(timer, ctx, core);
    if (timer.kind === "drop") return dropTimer(timer, core);
    if (timer.kind === "sync") return syncTimer(timer, ctx, core);
  },

  async job(job, ctx, core) {
    if (job.kind === "card") return cardJob(job, ctx, core);
    return dropJob(job, ctx, core);
  },

  sweep,

  settingsChanged,

  async recheck(guild, purpose, ctx, core) {
    if (purpose === "review") return COPY.postedAgain(await postMissingCards(ctx, core, guild));
    if (purpose === "review-access") return recheckReviewChannel(ctx, core, guild);
    if (purpose === ROLES_BACK) return COPY.rolesBackRecheck;
    if (purpose === ANSWERS_LEFT) return recheckLeft(ctx, core, guild);
  },

  async panelText(guild, ctx, core) {
    const lines = [COPY.settingsLine(core.command("positions"))];
    const role = (await core.settings(guild)).pingRole;
    if (role && !(await ctx.discord.listRoles(guild)).find(found => found.id === role)?.mentionable) lines.unshift(`⚠️ ${COPY.pingRoleOff(roleMention(role))}`);
    return lines.join("\n");
  },
});

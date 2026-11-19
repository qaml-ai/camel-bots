// Giveaways: staff start a timed giveaway with one command, members press Join, and at the end time the bot draws
// winners fairly, announces them with a ping and keeps a public record of every draw. No message handler: chatting
// costs this module nothing. README.md says what to change where.
import type { Command } from "camel-bots";
import { defineModule, idParts, privately, roleMention } from "../core/index.ts";
import { ENTRIES_KEPT_MS, GIVEAWAYS_DM, LEVEL_RULE, RECORDS_KEPT_MS, ROLE_PINGS, TEXT } from "./config.ts";
import { SETTINGS } from "./settings.ts";
import { MIGRATIONS, numbers, sweepOld } from "./store.ts";
import { startCommand } from "./start.ts";
import { joinClick, leaveClick, listCommand, refreshTimer, resultsClick } from "./enter.ts";
import { askCancel, cancelCommand, confirmCancel, endCommand, purgeTimer, rerollCommand, runRound } from "./finish.ts";
import { claimClick, claimTimer, dmJob, noticeJob } from "./claim.ts";
import { dashboardUi } from "./dashboard.ts";

const GIVEAWAY = { name: "giveaway", description: "Its number (newest by default)", type: "integer" } as const;

// Staff commands are shown to everyone and refused in code (core.isStaff: the owner and General's staff roles, which
// Discord's `requires` can't express), so their descriptions start "Staff:". To keep them to Manage Server instead,
// change both checks. Add `requires: ["manageServer"]` to each command and drop the isStaff check in `command` below.
// Then, in `interaction`, swap the Cancel buttons' isStaff check (anyone can send a button's id) for
// `ctx.discord.memberPermissions(guild, event.user.id)` including "manageServer", which needs `roles: true` in the
// manifest. README.md has the exact line.
const COMMANDS: Command[] = [
  {
    name: "start", group: "giveaway", description: "Staff: Start a giveaway", ephemeral: true,
    options: [
      { name: "prize", description: "What they win", type: "string", required: true },
      { name: "duration", description: "30m, 2h, 3d, or a date and time", type: "string", required: true },
      { name: "winners", description: "How many win", type: "integer" },
      { name: "channel", description: "Where to post it", type: "channel", channelTypes: ["text", "announcement"] },
      { name: "role", description: "Only this role can enter", type: "role" },
      { name: "about", description: "More about the prize", type: "string" },
      ...(LEVEL_RULE ? [{ name: "level", description: "Least level to enter", type: "integer" as const }] : []),
    ],
  },
  { name: "end", group: "giveaway", description: "Staff: End a giveaway now and draw", ephemeral: true, options: [GIVEAWAY] },
  { name: "reroll", group: "giveaway", description: "Staff: Draw a new winner in place of one", ephemeral: true, options: [GIVEAWAY, { name: "member", description: "The winner to replace", type: "user" }] },
  { name: "cancel", group: "giveaway", description: "Staff: Stop a giveaway with no winners", ephemeral: true, options: [GIVEAWAY] },
  { name: "list", group: "giveaway", description: "Running and recent giveaways", ephemeral: true },
];

export default defineModule({
  id: "giveaways",
  title: "Giveaways",
  description: "Timed giveaways with a Join button, a fair draw, rerolls, claims and a staff log.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  staff: true,
  timezone: true,
  // ROLE_PINGS adds `mentionRoles`: the start pings the Ping a role setting's role (only roles the server lets anyone
  // mention). It holds for the whole bot, so sends name other roles in words, and the post's first send leaves its
  // rules' role mentions out (views.ts, runningPost). GIVEAWAYS_DM adds `messages` (servers are asked for Manage Messages).
  manifest: { ...(ROLE_PINGS ? { mentionRoles: true } : {}), ...(GIVEAWAYS_DM ? { messages: true } : {}), commands: COMMANDS },
  hidden: () => (ROLE_PINGS ? [] : ["pingRole"]),
  // The dashboard (page.tsx): its reads and actions, and the words in PAGE (config.ts). README.md, "Dashboard".
  ui: dashboardUi,

  async command(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return ctx.reply(privately(TEXT.serverOnly));
    if (event.name === "list") return listCommand(ctx, core, guild);
    if (!(await core.isStaff(guild, event.user.id))) return ctx.reply(privately(TEXT.notStaff));
    if (event.name === "start") return startCommand(event, ctx, core, guild);
    if (event.name === "end") return endCommand(event, ctx, core, guild);
    if (event.name === "reroll") return rerollCommand(event, ctx, core, guild);
    if (event.name === "cancel") return cancelCommand(event, ctx, core, guild);
  },

  async interaction(event, ctx, core) {
    // giveaways:<action>:<number>, and a DM's claim button carries its server (a DM click has none).
    const [action, n, inDm] = idParts(event.customId);
    const number = Number(n);
    const guild = event.guild ?? (action === "claim" ? inDm : undefined);
    if (!guild || !Number.isInteger(number)) return ctx.reply(privately(TEXT.notRunning));
    if (action === "join") return joinClick(event, ctx, core, guild, number);
    if (action === "leave") return leaveClick(event, ctx, core, guild, number);
    if (action === "results") return resultsClick(event, ctx, guild, number);
    if (action === "claim") return claimClick(event, ctx, core, guild, number);
    // Cancel it and Cancel giveaway sit only on private replies to a staff command, but anyone can send their ids.
    if (action === "ask-cancel" || action === "cancel") {
      if (!(await core.isStaff(guild, event.user.id))) return ctx.reply(privately(TEXT.notStaff));
      if (action === "ask-cancel") return askCancel(ctx, core, guild, number);
      return confirmCancel(event, ctx, core, guild, number);
    }
  },

  async timer(timer, ctx, core) {
    const [number, round] = timer.key.split(":").map(Number) as [number, number | undefined];
    if (timer.kind === "end") await runRound(ctx, core, timer.guild, number);
    else if (timer.kind === "refresh") await refreshTimer(ctx, core, timer.guild, number);
    else if (timer.kind === "claim") await claimTimer(ctx, core, timer.guild, number, round ?? 1, timer.due);
    else if (timer.kind === "purge") await purgeTimer(ctx, timer.guild, number);
  },

  // Daily, across servers: entries a lost purge left, and year-old giveaways and draws (each server's newest kept).
  async sweep(sweep, ctx) {
    const now = Date.now();
    if (sweep.daily) await sweepOld(ctx, now - ENTRIES_KEPT_MS, now - RECORDS_KEPT_MS);
  },

  async job(job, ctx, core) {
    if (job.kind === "dm") await dmJob(job, ctx, core);
    else if (job.kind === "claim-notice") await noticeJob(job, ctx, core);
  },

  async panelText(guild, ctx, core) {
    const lines = [TEXT.runningNow((await numbers(ctx, guild)).running), TEXT.whoRuns];
    const ping = ROLE_PINGS ? (await core.settings(guild)).pingRole : null;
    if (ping) {
      // Whether Discord lets the bot ping it: listRoles needs `roles` or `moderation` from another module of the bot.
      const role = await ctx.discord.listRoles(guild).then(roles => roles.find(found => found.id === ping), () => null);
      if (role === null) lines.push(TEXT.pingUnknown(roleMention(ping)));
      else if (role && !role.mentionable) lines.push(TEXT.pingNotMentionable(roleMention(ping)));
    }
    return lines.join("\n");
  },
});

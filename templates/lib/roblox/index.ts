// Roblox: members link their Roblox account once on camel's page (Link with Roblox), and the server's roles follow it:
// a Role for linked members, roles from group ranks that keep themselves up to date, requirements, nicknames (in
// code), /… whois, staff rank changes in the group with an Open Cloud key, and a live game status post. README.md
// says what to change where.
import type { Command, CommandEvent, Ctx, InteractionEvent, MessageEvent, Modal } from "camel-bots";
import { defineModule, escapeMarkdown, idParts, privately, timestamp, userMention } from "../core/index.ts";
import { COOLDOWN_MS, LEFT_KEPT_MS, NICKNAMES, PENDING_DAYS, RANKING, RANKS_KEPT_MS, CARD_MS, SYNC_ON_CHAT, TEXT, UNLINKED_RECHECK } from "./config.ts";
import { SETTINGS, type RobloxCore } from "./settings.ts";
import { MIGRATIONS, claimDue, countLinked, everyoneKept, expiredPending, getServer, listBinds, markLeft, setUpServers, tidy } from "./store.ts";
import { checkMember, queueCheck } from "./sync.ts";
import { beforeSetupCard, DONE, linkCard, ME, memberCard } from "./views.ts";
import { WHO, letInPress, whoisCommand } from "./whois.ts";
import { RK, openCard, rankCommand, rankPress } from "./rankcard.ts";
import { ALL, checkJob, everyoneClick, finishIfDone, scanTimer, staffAnswer, trickle, updateCommand } from "./everyone.ts";
import { setupClick, setupCommand } from "./setup.ts";
import { statusCommand } from "./diagnose.ts";
import { BIND_DELETE, BIND_KIND, BIND_ROLE, SETUP, bindClick } from "./pages.ts";
import { GAME_TIMER, gameCommand, gameTimer, postGame } from "./game.ts";
import { LISTENERS, robloxApi } from "./seams.ts";
import { groupName, lastSyncAt, logLine, noteKeys, staffPress } from "./reads.ts";
import { settingsChanged } from "./changed.ts";
import { dashboardUi } from "./dashboard.ts";
// The seam other modules read (core.module("roblox")): core's Apis gets this shape when its registry has roblox.
export type { RobloxAccount, RobloxApi, RobloxCheck } from "./api.ts";

const member = { name: "member", description: "A member here", type: "user" } as const;
const username = { name: "username", description: "A Roblox username", type: "string" } as const;
const COMMANDS: Command[] = [
  { name: "verify", group: "roblox", description: "Link your Roblox account and get your roles", ephemeral: true },
  { name: "whois", group: "roblox", description: "Who someone is on Roblox", ephemeral: true, options: [member, username] },
  { name: "game", group: "roblox", description: "The game's players and visits", ephemeral: true },
  { name: "update", group: "roblox", description: "Staff: update someone's Roblox roles", ephemeral: true, options: [{ name: "member", description: "Who (nobody: everyone)", type: "user" }] },
  { name: "status", group: "roblox", description: "Staff: check Roblox setup, bindings and sync status", ephemeral: true, options: [member] },
  ...(RANKING ? [{
    name: "rank", group: "roblox", description: "Staff: change someone's rank in the Roblox group", ephemeral: true,
    options: [member, username, { name: "reason", description: "Shown in the rank log", type: "string" as const }],
  }] : []),
  { name: "setup", group: "roblox", description: "Set up Roblox roles, ranks and the game", requires: ["manageServer"], ephemeral: true },
];

/** Forms: a group's link (setup step 1), a rank or range (Add a role), the game (the Game page). */
const MODALS: Record<string, Modal> = {
  "roblox-group": { title: TEXT.groupForm, fields: [{ id: "group", label: TEXT.groupField, min: 3, max: 120 }] },
  "roblox-bind": {
    title: TEXT.bindForm, fields: [
      { id: "from", label: TEXT.fromRank, placeholder: "1 to 254", min: 1, max: 3 },
      { id: "to", label: TEXT.toRank, placeholder: "Empty: just that rank", required: false, max: 3 },
      { id: "group", label: TEXT.otherGroup, placeholder: "Empty: the server's group", required: false, max: 120 },
    ],
  },
  "roblox-game": { title: TEXT.gameForm, fields: [{ id: "game", label: TEXT.gameField, min: 3, max: 120 }] },
};

/** Verify with Roblox, Update and Done (`roblox:me`), and /… verify: a check of the presser, and their card. */
async function pressMe(event: CommandEvent | InteractionEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  if (await core.cooldown(guild, event.user.id, "me", COOLDOWN_MS)) return void await ctx.reply(privately(TEXT.cooldown));
  if (!(await core.settings(guild)).ready) {
    const link = await ctx.roblox.linked(event.user);
    return void await ctx.reply(link ? beforeSetupCard({ display_name: link.displayName, roblox_name: link.name }) : await linkCard(ctx));
  }
  const checked = await checkMember(ctx, core, guild, event.user.id, "press");
  const done = event.kind === "interaction" && event.customId === DONE;
  if (done && (checked.kind === "none" || checked.kind === "unlinked")) return void await ctx.reply(privately(TEXT.doneNoLink));
  await ctx.reply(await memberCard(ctx, core, guild, checked));
}

/** whois's staff buttons: Update roles, Let in anyway, Change rank. */
async function whoClick(event: InteractionEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild!;
  const [, action = "", user = ""] = idParts(event.customId);
  if (action === "r") return openCard(ctx, core, guild, event.user.id, user, "", "");
  if (!(await staffPress(event, core))) return void await ctx.reply(privately(TEXT.staffOnly));
  // Letting someone past a requirement follows role order, never on yourself (a held staff member can't let
  // themselves in) or the owner. Update on yourself is just your Update, as the panel's and `/… verify`'s are.
  if (action === "l") {
    const refused = await core.mayActOn(guild, event.user.id, user, "let in");
    if (refused) return void await ctx.reply(privately(refused));
    return letInPress(event, ctx, core, user);
  }
  if (user !== event.user.id) {
    const refused = await core.mayActOn(guild, event.user.id, user, "update");
    if (refused) return void await ctx.reply(privately(refused));
  }
  const checked = await checkMember(ctx, core, guild, user, "staff");
  await ctx.reply(privately(await staffAnswer(ctx, core, guild, user, checked)));
}

/**
 * Passive: it reads every message to notice members who are due a check (it never answers, so it needs no
 * forOtherBot check). A bot's message, or a server not set up, costs nothing of its own; any other costs one statement,
 * and a member due a check (at most once per Check ranks every) is queued, with no Roblox or Discord call here.
 */
async function onMessage(event: MessageEvent, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = event.guild;
  if (!guild || event.message.fromBot) return;
  const settings = await core.settings(guild);
  if (!settings.ready) return;
  if (await claimDue(ctx, guild, event.user.id, Date.now(), settings.checkEvery, UNLINKED_RECHECK)) await queueCheck(core, guild, [event.user.id]);
}

export default defineModule({
  id: "roblox",
  title: "Roblox",
  description: "Roblox accounts linked on camel's page, roles from group ranks, ranking, and the game's status.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  ui: dashboardUi,
  // Staff buttons (whois, Update everyone) check core.isStaff; the game post's peak is in the server's time zone.
  staff: true,
  timezone: true,
  // roles: binds and the Role for linked members. members: joins, and Update everyone's look at every member (it works
  // without). robloxRanks: shown on the publish card, asks servers for nothing. moderation: only for nicknames (NICKNAMES).
  manifest: { roles: true, members: true, ...(RANKING ? { robloxRanks: true } : {}), ...(NICKNAMES ? { moderation: true } : {}), commands: COMMANDS, modals: MODALS },

  message: SYNC_ON_CHAT ? onMessage : undefined,

  async member(event, ctx, core) {
    if (event.member.bot) return;
    if (event.action === "leave") return markLeft(ctx, event.guild, event.user.id, Date.now());
    // The joiner is the event's person, so camel's link is free to read: someone linked for another camel bot has
    // their roles before they've read the rules.
    if ((await core.settings(event.guild)).ready) await checkMember(ctx, core, event.guild, event.user.id, "join");
  },

  async command(event, ctx, core) {
    if (!event.guild) return ctx.reply(privately("Roblox roles are kept per server: use this in one."));
    if (event.name === "verify") return pressMe(event, ctx, core);
    if (event.name === "whois") return whoisCommand(event, ctx, core);
    if (event.name === "game") return gameCommand(ctx, core, event.guild);
    if (event.name === "update") return updateCommand(event, ctx, core);
    if (event.name === "status") return statusCommand(event, ctx, core);
    if (event.name === "rank") return rankCommand(event, ctx, core);
    if (event.name === "setup") return setupCommand(event, ctx, core);
  },

  async interaction(event, ctx, core) {
    if (!event.guild) return;
    const id = event.customId;
    if (id === ME || id === DONE) return pressMe(event, ctx, core);
    if (id.startsWith(`${SETUP}:`)) return setupClick(event, ctx, core);
    if (id.startsWith(`${BIND_ROLE}:`) || id.startsWith(`${BIND_DELETE}:`) || id.startsWith(`${BIND_KIND}:`)) return bindClick(event, ctx, core);
    if (id.startsWith(`${WHO}:`)) return whoClick(event, ctx, core);
    if (id.startsWith(`${RK}:`)) return rankPress(event, ctx, core);
    if (id.startsWith(`${ALL}:`)) return everyoneClick(event, ctx, core);
  },

  // With a database per server, a job's, a timer's and a sweep's event is that server's own work (core.eventGuild); with
  // one database for every server they have no server, so nothing they check ranks anyone (a pending rank waits).
  async job(job, ctx, core) {
    if (job.kind === "check") await checkJob(job, ctx, core);
  },

  async timer(timer, ctx, core) {
    if (timer.kind === GAME_TIMER.kind) await gameTimer(timer, ctx, core);
    if (timer.kind === "everyone") await scanTimer(timer, ctx, core);
  },

  async sweep(sweep, ctx, core) {
    const guilds = (await setUpServers(ctx)).map(row => row.guild_id);
    if (sweep.daily) {
      await tidy(ctx, sweep.at, LEFT_KEPT_MS, RANKS_KEPT_MS, CARD_MS);
      // Ranks from applications nobody could take up: dropped, and their role goes at their next check.
      for (const pending of await expiredPending(ctx, sweep.at - PENDING_DAYS * 86_400_000)) {
        const settings = await core.settings(pending.guild_id);
        await logLine(core, pending.guild_id, settings.rankLog, TEXT.logAppDropped(userMention(pending.user_id), pending.application, escapeMarkdown(await groupName(ctx, pending.guild_id, pending.group_id))), "ranks");
      }
      // Only servers with an Update everyone kept, and never past the calls the key look and the trickle after it need.
      for (const guild of await everyoneKept(ctx)) {
        if (core.callsLeft() < 300 || core.timeLeft() < 5_000) break;
        await finishIfDone(ctx, core, guild);
      }
    }
    await noteKeys(ctx, core, guilds);
    await trickle(sweep, ctx, core, guilds);
  },

  settingsChanged,

  async recheck(guild, purpose, ctx, core) {
    await core.problem(guild, purpose, null);
    if (purpose === "roblox-game" || purpose === "game") await postGame(ctx, core, guild);
    return TEXT.recheck;
  },

  hidden(guild, ctx, core) {
    return [
      "ready" as const,
      ...(core.module("verification") ? ["linkedRole" as const] : []),
      ...(NICKNAMES ? [] : ["nickname" as const, "keepNicknames" as const]),
      ...(RANKING ? [] : ["rankRoles" as const, "keyName" as const, "rankFromApplications" as const]),
    ];
  },

  async panelText(guild, ctx, core) {
    const settings = await core.settings(guild);
    const server = await getServer(ctx, guild);
    if (!server.setup_at) return TEXT.notSetUp(core.command("setup"));
    const ranks = (await listBinds(ctx, guild)).filter(bind => bind.kind === "rank").length;
    const name = settings.group > 0 ? escapeMarkdown(await groupName(ctx, guild, settings.group)) : TEXT.noGroup;
    const lastSync = await lastSyncAt(ctx, guild);
    return [
      TEXT.panelLine(name, ranks, await countLinked(ctx, guild)),
      `-# ${TEXT.stepLastSync(lastSync ? timestamp(lastSync, "R") : null)}`,
      server.everyone_last ? `-# ${server.everyone_last}` : "",
    ].filter(Boolean).join("\n");
  },

  on: LISTENERS,
  api: (ctx, core) => robloxApi(ctx, core),
});

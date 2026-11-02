// Verification: new members press Verify and pass a check that fits how risky the account looks before they see the
// rest of the server; staff review what the checks can't settle; raid mode makes it stricter when many new accounts
// arrive at once. By default it asks servers for Manage Roles only. README.md says what to change where.
import type { Command, Manifest, ModalField } from "camel-bots";
import { defineModule, idParts, privately, timestamp } from "../core/index.ts";
import { CHANNELS, GAME, KICKS, TEXT } from "./config.ts";
import { SETTINGS } from "./settings.ts";
import { MIGRATIONS, eventCounts, getServer, pending, tidy } from "./store.ts";
import { press } from "./check.ts";
import { pressAgree, submitAnswer, tapEmoji } from "./challenge.ts";
import { minecraftStep, robloxDone } from "./link.ts";
import { grantFromApplication, roleJob } from "./gate.ts";
import { cardJob, lookupCommand, pendingClick, pendingCommand, recordClick, reviewClick } from "./review.ts";
import { raidClick, raidCommand, raidEnded, raidStarted, raidTick } from "./raid.ts";
import { cleanupTimer, editPanel, refuseStrongRoles, seesJoins, setupClick, setupCommand } from "./setup.ts";
import { permJob, verifyChannelChanged } from "./channels.ts";
import { kickJob, memberEvent, removeTimer } from "./join.ts";
import { kickTimer } from "./kicks.ts";
import { robloxApi } from "./roblox.ts";

// Staff commands have `requires`, so Discord hides them from members (servers change who sees them in Server Settings >
// Integrations). `lookup`, not `member`, keeps clear of roster's.
const COMMANDS: Command[] = [
  { name: "setup", group: "verify", description: "Set up verification in this channel", requires: ["manageServer"], ephemeral: true },
  { name: "pending", group: "verify", description: "Who is waiting for staff", requires: ["timeout"], ephemeral: true },
  {
    name: "lookup", group: "verify", description: "Someone's verification record", requires: ["timeout"], ephemeral: true,
    options: [{ name: "member", description: "Who", type: "user", required: true }],
  },
  {
    name: "raid", group: "verify", description: "Turn raid mode on or off", requires: ["timeout"], ephemeral: true,
    options: [
      { name: "state", description: "On or off", type: "string", required: true, choices: [{ name: "On", value: "on" }, { name: "Off", value: "off" }] },
      { name: "for", description: "How long, like 1h or 2h 30m", type: "string" },
    ],
  },
];

// Forms are fixed in the manifest, so the server's own question is in the message above the form, not in it.
const DENY_FIELDS: ModalField[] = [
  { id: "reason", label: TEXT.denyReason, required: false, max: 200 },
  ...(KICKS ? [{ type: "checkbox" as const, id: "remove", label: TEXT.denyRemove }] : []),
];
const MODALS: NonNullable<Manifest["modals"]> = {
  "verification-answer": { title: "Your answer", fields: [{ id: "answer", label: "Your answer", description: "Answer the question in the message above.", style: "paragraph", min: 2, max: 300 }] },
  "verification-deny": { title: TEXT.denyTitle, fields: DENY_FIELDS },
  ...(GAME === "minecraft" ? {
    "verification-minecraft": {
      title: "Your Minecraft name",
      fields: [
        { id: "name", label: "Minecraft name", min: 3, max: 16 },
        { type: "radio", id: "edition", label: "Edition", options: [{ label: "Java", value: "java", default: true }, { label: "Bedrock", value: "bedrock" }] },
      ],
    },
  } : {}),
};

export default defineModule({
  id: "verification",
  title: "Verification",
  description: "A Verify button, a check that fits how risky the account looks, staff review and raid mode.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  staff: true,
  // `roles`: giving the Verified role (and making it), reading members' roles. `members`: joins and leaves, while the
  // app has Discord's Server Members intent (it asks servers for nothing). CHANNELS adds Manage Channels; KICKS adds
  // moderation. Never `messages`: nobody is DMed.
  manifest: {
    roles: true, members: true, commands: COMMANDS, modals: MODALS,
    ...(CHANNELS ? { channels: true, manageChannels: true } : {}), ...(KICKS ? { moderation: true } : {}),
  },

  async command(event, ctx, core) {
    if (event.name === "setup") return setupCommand(event, ctx, core);
    if (event.name === "pending") return pendingCommand(event, ctx);
    if (event.name === "lookup") return lookupCommand(event, ctx, core);
    if (event.name === "raid") return raidCommand(event, ctx, core);
  },

  // customIds: verification:go (the panel), pick, agree, answer, rbx, mc (a check's steps: the attempt's id), ok, no,
  // more (a review card: the person), pend (the pending list), rec (a record), raid (the alert), setup (its caller).
  async interaction(event, ctx, core) {
    if (!event.guild) return;
    const [kind = "", first = "", second = ""] = idParts(event.customId);
    if (kind === "go") return press(event, ctx, core);
    if (kind === "pick") return tapEmoji(event, ctx, core, first, Number(second));
    if (kind === "agree") return pressAgree(event, ctx, core, first, second === "no");
    if (kind === "answer") return submitAnswer(event, ctx, core, first);
    if (kind === "rbx") return robloxDone(event, ctx, core, second);
    if (kind === "mc") return minecraftStep(event, ctx, core, first, second);
    if (kind === "ok" || kind === "no" || kind === "more") return reviewClick(event, ctx, core, kind, first);
    if (kind === "pend") return pendingClick(event, ctx, core);
    if (kind === "rec") return recordClick(event, ctx, core, first, second);
    if (kind === "raid") return raidClick(event, ctx, core, first);
    if (kind === "setup") return setupClick(event, ctx, core);
    await ctx.reply(privately(TEXT.expired));
  },

  member: (event, ctx, core) => memberEvent(event, ctx, core),

  async timer(timer, ctx, core) {
    if (timer.kind === "unping") {
      const { channel } = (timer.data ?? {}) as { channel?: string };
      await ctx.discord.delete(timer.key, channel).catch(error => core.log("ping already gone:", String(error)));
    }
    if (timer.kind === "raidlog") await raidTick(timer, ctx, core);
    if (timer.kind === "remove") await removeTimer(timer, ctx, core);
    if (timer.kind === "kick") await kickTimer(timer, ctx, core);
    if (timer.kind === "cleanup") await cleanupTimer(timer, ctx, core);
  },

  async job(job, ctx, core) {
    if (job.kind === "role" || job.kind === "give") await roleJob(job, ctx, core);
    if (job.kind === "perm") await permJob(job, ctx, core);
    if (job.kind === "kick") await kickJob(job, ctx, core);
    if (job.kind === "card") await cardJob(job, ctx, core);
  },

  on: {
    "raid:started": (data, ctx, core) => raidStarted(data, ctx, core),
    "raid:ended": (data, ctx, core) => raidEnded(data, ctx, core),
    "verification:grant": (data, ctx, core) => grantFromApplication(data, ctx, core),
  },

  // What other modules read (core.module("verification")): the role that opens the server.
  api: (ctx, core) => ({
    verifiedRole: async guild => (await core.settings(guild)).verifiedRole,
  }),

  // Settings this bot doesn't use: by its switches, and with welcome (whose rules are the bot's) or roblox.
  hidden(guild, ctx, core) {
    return [
      ...(CHANNELS ? [] : ["hideVerify" as const]),
      ...(robloxApi(core) ? [] : ["robloxRequired" as const]),
      ...(GAME === "minecraft" ? [] : ["minecraftRequired" as const, "minecraftOnePer" as const, "minecraftNames" as const]),
      ...(KICKS ? [] : ["removeAfter" as const, "removeMisses" as const]),
      ...(core.module("welcome") ? ["rules" as const, "rulesChannel" as const] : []),
    ];
  },

  async settingsChanged(guild, changed, ctx, core) {
    const panel = ["panelMessage", "robloxRequired", "minecraftRequired"] as const;
    if (changed.some(key => (panel as readonly string[]).includes(key))) await editPanel(ctx, core, guild);
    if (changed.some(key => key === "verifiedRole" || key === "alsoGive")) await refuseStrongRoles(ctx, core, guild);
    if (CHANNELS && changed.some(key => key === "hideVerify" || key === "core.staffRoles")) await verifyChannelChanged(ctx, core, guild);
  },

  async sweep(sweep, ctx) {
    if (sweep.daily) await tidy(ctx);
  },

  // The top of the Verification page in /settings: not set up yet, or this week's numbers and whether joins are heard.
  async panelText(guild, ctx, core) {
    const server = await getServer(ctx, guild);
    if (!server?.panel_message) return TEXT.pageNotSetUp(core.command("setup"));
    const week = await eventCounts(ctx, guild, Date.now() - 7 * 86_400_000);
    const raid = await core.raid.get(guild);
    const joins = await seesJoins(ctx, guild);
    return [
      TEXT.pageWeek(week.pass, week.staff, week.miss),
      TEXT.pageWaiting((await pending(ctx, guild)).total),
      raid ? TEXT.raidOnUntil(timestamp(raid.until)) : "",
      joins ? TEXT.pageNeverVerified(Math.max(0, week.join - week.pass)) : "",
      `-# ${joins ? TEXT.seesJoins : TEXT.noJoins}`,
    ].filter(Boolean).join("\n");
  },
});

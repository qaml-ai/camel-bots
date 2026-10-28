// Leveling: members earn XP for chatting (once per cooldown), level up, get role rewards, and see /rank and a
// leaderboard. README.md says what to change where.
import type { Command } from "camel-bots";
import { defineModule, pageOf, roleMention } from "../core/index.ts";
import { SETTINGS } from "./settings.ts";
import { MIGRATIONS, getMember, listRewards } from "./store.ts";
import { earnXp } from "./earn.ts";
import { RESET_ALL, resetAll, rewardCommand, xpCommand } from "./admin.ts";
import { roleJob } from "./rewards.ts";
import { TOP, leaderboardCard, rankCard } from "./views.ts";

const COMMANDS: Command[] = [
  { name: "rank", group: "level", description: "Your level and XP, or a member's", options: [{ name: "member", description: "Whose rank", type: "user" }] },
  { name: "leaderboard", group: "level", description: "The server's top members by XP" },
  {
    name: "xp", group: "level", description: "Give, take, set or reset a member's XP", requires: ["manageServer"], ephemeral: true,
    options: [
      { name: "action", description: "What to do", type: "string", required: true, choices: [{ name: "Give", value: "give" }, { name: "Take", value: "take" }, { name: "Set", value: "set" }, { name: "Reset", value: "reset" }] },
      { name: "member", description: "Who (Reset with nobody: everyone)", type: "user" },
      { name: "amount", description: "How much XP", type: "integer" },
    ],
  },
  {
    name: "level-reward", group: "level", description: "Give a role at a level (no role: that level gives none)", requires: ["manageRoles"], ephemeral: true,
    options: [
      { name: "level", description: "The level", type: "integer", required: true },
      { name: "role", description: "The role it gives", type: "role" },
    ],
  },
];

export default defineModule({
  id: "leveling",
  title: "Leveling",
  description: "XP for chatting, levels, role rewards and a leaderboard.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // `roles`: giving reward roles, and reading members' roles for bonus and no-XP roles.
  manifest: { roles: true, commands: COMMANDS },

  async message(event, ctx, core) {
    // XP is for people talking here: bots' messages earn none, but one addressed to another camel bot (forOtherBot)
    // still does. Leveling answers no message, so it reads every one on purpose.
    if (event.message.fromBot) return;
    await earnXp(event, ctx, core);
  },

  async command(event, ctx, core) {
    const guild = event.guild;
    if (event.name === "xp") return xpCommand(event, ctx, core);
    if (event.name === "level-reward") return rewardCommand(event, ctx, core);
    if (!guild) return ctx.reply({ content: "Levels are kept per server: use this in one.", ephemeral: true });
    if (event.name === "leaderboard") return ctx.reply(await leaderboardCard(ctx, guild, 0));
    if (event.name === "rank") {
      const id = typeof event.options.member === "string" ? event.options.member : event.user.id;
      const who = id === event.user.id ? event.user : event.resolved?.users?.[id] ?? { id, name: "That member" };
      return ctx.reply(await rankCard(ctx, guild, who, await getMember(ctx, guild, id)));
    }
  },

  async interaction(event, ctx, core) {
    if (event.customId === RESET_ALL) return resetAll(event, ctx, core);
    if (event.customId.startsWith(`${TOP}:`) && event.guild && event.message) {
      await ctx.discord.edit(event.message.id, await leaderboardCard(ctx, event.guild, pageOf(event.customId, TOP)));
    }
  },

  async job(job, ctx, core) {
    if (job.kind === "role") await roleJob(job, ctx, core);
  },

  // What other modules read (core.module("leveling")): collecting gates finds by level, welcome keeps reward roles
  // out of its menus.
  api: (ctx) => ({
    levelOf: async (guild, user) => {
      const member = await getMember(ctx, guild, user);
      return member ? { level: member.level, xp: member.xp } : null;
    },
    rewardRoles: async guild => (await listRewards(ctx, guild)).map(reward => reward.role_id),
  }),

  async panelText(guild, ctx) {
    const rewards = await listRewards(ctx, guild);
    const list = rewards.length ? rewards.map(reward => `Level ${reward.level}: ${roleMention(reward.role_id)}`).join(" · ") : "none yet";
    return `**Role rewards**: ${list}\n-# Set them with \`level level-reward\`.`;
  },
});

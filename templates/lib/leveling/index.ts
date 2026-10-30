// Leveling: chat XP, role rewards, a rank card and a leaderboard. README.md says what to change where.
import type { Command } from "camel-bots";
import { defineModule, pageOf } from "../core/index.ts";
import { TEXT, WALK_ROLES_A_RUN, say } from "./config.ts";
import { SETTINGS } from "./settings.ts";
import { MIGRATIONS, getMember, listRewards, setLeft } from "./store.ts";
import { earnXp } from "./earn.ts";
import { RESET_ALL, resetAll, rewardCommand, xpCommand } from "./admin.ts";
import { healLater, healMember, ROLE_PROBLEM } from "./rewards.ts";
import { startWalk, walk, type Walk } from "./walk.ts";
import { TOP, leaderboardCard, panelText, rankCard } from "./views.ts";

const COMMANDS: Command[] = [
  { name: "rank", group: "level", description: TEXT.commands.rank, options: [{ name: "member", description: TEXT.commands.member, type: "user" }] },
  { name: "leaderboard", group: "level", description: TEXT.commands.leaderboard },
  {
    name: "xp", group: "level", description: TEXT.commands.xp, requires: ["manageServer"], ephemeral: true,
    options: [
      { name: "action", description: TEXT.commands.action, type: "string", required: true, choices: [{ name: TEXT.commands.give, value: "give" }, { name: TEXT.commands.take, value: "take" }, { name: TEXT.commands.set, value: "set" }, { name: TEXT.commands.reset, value: "reset" }] },
      { name: "member", description: TEXT.commands.who, type: "user" },
      { name: "amount", description: TEXT.commands.amount, type: "integer" },
    ],
  },
  {
    name: "level-reward", group: "level", description: TEXT.commands.reward, requires: ["manageRoles"], ephemeral: true,
    options: [
      { name: "level", description: TEXT.commands.level, type: "integer", required: true },
      { name: "role", description: TEXT.commands.role, type: "role" },
    ],
  },
];

export default defineModule({
  id: "leveling", title: TEXT.title, description: TEXT.description,
  migrations: MIGRATIONS, settings: SETTINGS,
  manifest: { roles: true, members: true, commands: COMMANDS },

  async message(event, ctx, core) {
    // Passive XP counts people talking here, including messages addressed to another camel bot.
    if (event.message.fromBot) return;
    await earnXp(event, ctx, core);
  },

  async command(event, ctx, core) {
    const guild = event.guild;
    if (event.name === "xp") return xpCommand(event, ctx, core);
    if (event.name === "level-reward") return rewardCommand(event, ctx, core);
    if (!guild) return ctx.reply({ content: TEXT.noGuildLevels, ephemeral: true });
    if (event.name === "leaderboard") return ctx.reply(await leaderboardCard(ctx, guild, 0));
    if (event.name === "rank") {
      const id = typeof event.options.member === "string" ? event.options.member : event.user.id;
      const who = id === event.user.id ? event.user : event.resolved?.users?.[id] ?? { id, name: TEXT.thatMember };
      return ctx.reply(await rankCard(ctx, guild, who, await getMember(ctx, guild, id)));
    }
  },

  async interaction(event, ctx, core) {
    if (event.customId === RESET_ALL) return resetAll(event, ctx, core);
    if (event.customId.startsWith(`${TOP}:`) && event.guild && event.message) {
      await ctx.discord.edit(event.message.id, await leaderboardCard(ctx, event.guild, pageOf(event.customId, TOP)));
    }
  },

  async member(event, ctx, core) {
    await setLeft(ctx, event.guild, event.user.id, event.action === "leave" ? Date.now() : 0);
    if (event.action !== "join" || core.has("verification")) return;
    const member = await getMember(ctx, event.guild, event.user.id);
    if (member && member.level > 0 && (await listRewards(ctx, event.guild)).length) await healLater(ctx, core, event.guild, event.user.id);
  },

  async timer(timer, ctx, core) {
    if (timer.kind === "walk") await walk(ctx, core, timer.guild);
    if (timer.kind === "heal") await healMember(ctx, core, timer.guild, timer.key);
  },

  async job(job, ctx, core) {
    if (job.kind !== "say") return;
    const { channel, text } = job.data as { channel: string; text: string };
    const result = await core.post({ guild: job.guild, channel, purpose: "level-up" }, text);
    if (!result.ok && result.problem === "busy") throw new Error(TEXT.busy);
  },

  async settingsChanged(guild, changed, ctx, core) {
    if (!changed.includes("rewardMode")) return;
    const rewards = await listRewards(ctx, guild);
    if (rewards.length) await startWalk(ctx, core, guild, { from: rewards[0]!.level, take: [] });
  },

  async recheck(guild, purpose, ctx, core) {
    if (purpose !== ROLE_PROBLEM && purpose !== "timer:walk") return TEXT.recheckPost;
    const rewards = await listRewards(ctx, guild);
    const stopped = await ctx.kv.get<Walk>(`leveling:walk:${guild}`);
    await ctx.kv.delete(`leveling:role-problem:${guild}`);
    if (!rewards.length && !stopped) return TEXT.recheckPost;
    await startWalk(ctx, core, guild, { from: rewards[0]?.level ?? stopped!.from, take: [] });
    return say(TEXT.recheckWalk, { rate: WALK_ROLES_A_RUN });
  },

  api: (ctx) => ({
    levelOf: async (guild, user) => {
      const member = await getMember(ctx, guild, user);
      return member ? { level: member.level, xp: member.xp } : null;
    },
    rewardRoles: async guild => (await listRewards(ctx, guild)).map(reward => reward.role_id),
  }),
  panelText,
});

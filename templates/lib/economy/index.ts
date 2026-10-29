// Economy: a server's own coins. Members earn them (a daily with a streak, work shifts, chat), spend them in a shop of
// roles and items, send them to each other and play a small casino with stated odds; every coin that moves leaves a
// record (ledger.ts). Coins are for fun only: never bought with money, never cashed out. README.md says what to change
// where; this file has the commands and routes events to the files that handle them.
import type { Command, InteractionEvent, Message } from "camel-bots";
import { defineModule, idParts, plural, privately, roleMention } from "../core/index.ts";
import { HIDDEN, SETTINGS, type EconomyCore } from "./settings.ts";
import { MIGRATIONS, listItems, listJobs, listPay, takePending, wallet } from "./store.ts";
import { box, cmd, forEdit, GROUP, money } from "./format.ts";
import { chatCoins } from "./earn.ts";
import { daily } from "./daily.ts";
import { work } from "./work.ts";
import { giveCommand, giveConfirmed } from "./give.ts";
import { buyClick, buyConfirmed, roleJob, roleTimer, shopCard } from "./shop.ts";
import { itemsCard, requestDone, ticketClosed, useClick, useConfirmed } from "./items.ts";
import { oddsCard, playAgain, playGame } from "./casino/play.ts";
import { balanceCard, boardCard, boardOf, historyCard } from "./views.ts";
import { endBoost, manageClick, manageCommand, MODALS } from "./manage.ts";
import { changeCommand, exportPart, resetAll, undoClick } from "./admin.ts";
import { onCharge, onLevelUp, onReward, onTrivia } from "./listen.ts";
import { sweep } from "./sweep.ts";

const member = (description: string) => ({ name: "member", description, type: "user" as const });
const amount = (description: string, required = true) => ({ name: "amount", description, type: "integer" as const, required });

const COMMANDS: Command[] = [
  { name: "balance", group: GROUP, description: "Your coins, or a member's", options: [member("Whose")] },
  { name: "daily", group: GROUP, description: "Claim your daily coins" },
  { name: "work", group: GROUP, description: "Work a shift for coins" },
  { name: "give", group: GROUP, description: "Send coins to a member", options: [{ ...member("Who gets them"), required: true }, amount("How many"), { name: "note", description: "A note with them", type: "string" }] },
  { name: "shop", group: GROUP, description: "Spend coins on roles and perks" },
  { name: "items", group: GROUP, description: "What you own" },
  { name: "coin-history", group: GROUP, description: "Where coins came from and went", options: [member("Whose (staff: anyone's)")] },
  { name: "richest", group: GROUP, description: "The richest members, and this week's top earners" },
  { name: "flip", group: GROUP, description: "Bet on a coin flip", options: [amount("Your bet"), { name: "call", description: "Heads or tails", type: "string", choices: [{ name: "Heads", value: "heads" }, { name: "Tails", value: "tails" }] }] },
  { name: "slots", group: GROUP, description: "Spin the slots", options: [amount("Your bet")] },
  {
    name: "change", group: GROUP, description: "Give, take, set, reset or freeze coins", requires: ["manageServer"], ephemeral: true,
    options: [
      { name: "action", description: "What to do", type: "string", required: true, choices: ["Give", "Take", "Set", "Reset", "Freeze", "Unfreeze"].map(name => ({ name, value: name.toLowerCase() })) },
      member("Who (Reset with nobody: everyone)"), amount("How many", false), { name: "reason", description: "Why, for the log", type: "string" },
    ],
  },
  { name: "manage", group: GROUP, description: "The shop, jobs, role pay, boosts and more", requires: ["manageServer"], ephemeral: true, options: [{ name: "name", description: "Rename the money", type: "string" }, { name: "emoji", description: "Its emoji", type: "string" }] },
];

export default defineModule({
  id: "economy",
  title: "Economy",
  description: "Coins: daily, work, chat, a shop, gifts, a small casino.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // Staff buttons (a request's Done, others' history) check core.isStaff; days follow the server's time zone.
  staff: true,
  timezone: true,
  // `roles`: giving shop roles, and reading members' roles (role pay, jobs) and join dates (the new-member rule).
  manifest: { roles: true, commands: COMMANDS, modals: MODALS },
  hidden: () => HIDDEN,

  async message(event, ctx, core) {
    // Chat coins: economy answers no message, so it reads every one on purpose. Moderation, earlier, STOPs spam.
    await chatCoins(event, ctx, core);
  },

  async command(event, ctx, core) {
    const guild = event.guild, user = event.user;
    if (!guild) return ctx.reply(privately("Coins are kept per server. Use this in one."));
    const picked = typeof event.options.member === "string" ? event.options.member : user.id;
    const who = picked === user.id ? user : event.resolved?.users?.[picked] ?? { id: picked, name: "That member" };
    switch (event.name) {
      case "daily": return daily(ctx, core, guild, user, false);
      case "work": return work(ctx, core, guild, user, false);
      case "give": return giveCommand(event, ctx, core, guild);
      case "balance":
        if ("bot" in who && who.bot) return ctx.reply(privately("Bots don't have coins."));
        return ctx.reply(await balanceCard(ctx, core, guild, who, picked === user.id));
      case "shop": return ctx.reply(await shopCard(ctx, core, guild, user.id, 0));
      case "items": return ctx.reply(await itemsCard(ctx, guild, user.id));
      case "coin-history":
        if (picked !== user.id && !(await core.isStaff(guild, user.id))) return ctx.reply(privately("You can see your own history. Staff can see anyone's."));
        return ctx.reply(await historyCard(ctx, core, guild, who, 0));
      case "richest": return ctx.reply(await boardCard(ctx, core, guild, "rich", 0));
      case "flip": case "slots": {
        const played = await playGame(ctx, core, guild, event.channel, user, event.name, Number(event.options.amount), event.name === "flip" ? String(event.options.call ?? "heads") : "");
        return ctx.reply(typeof played === "string" ? privately(played) : played);
      }
      case "change": return ctx.reply(await changeCommand(event, ctx, core, guild));
      case "manage": return ctx.reply(await manageCommand(ctx, core, guild, event.options.name, event.options.emoji));
    }
  },

  async interaction(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return;
    const parts = idParts(event.customId);
    const [what = "", a = "", b = ""] = parts;
    // A click on a private card changes that card in place; one from elsewhere (a posted button) answers privately.
    const show = (message: Message) => (event.message ? ctx.discord.edit(event.message.id, forEdit(message)) : ctx.reply(message));
    const user = event.user;
    switch (what) {
      case "daily": return daily(ctx, core, guild, user, true);
      case "work": return work(ctx, core, guild, user, true);
      case "shop": return a ? show(await shopCard(ctx, core, guild, user.id, Number(a) || 0)) : ctx.reply(await shopCard(ctx, core, guild, user.id, 0));
      case "buy": return show(await buyClick(ctx, core, guild, user.id, Number(a)));
      case "items": return ctx.reply(await itemsCard(ctx, guild, user.id));
      case "use": return show(await useClick(ctx, guild, user.id, Number(a)));
      case "ok": case "no": return confirm(event, core, guild, what === "ok", Number(a), show);
      case "req": return requestDone(event, ctx, core, guild, Number(a));
      case "top": return show(await boardCard(ctx, core, guild, ...boardOf(event.customId)));
      case "again": return playAgain(ctx, core, guild, event.channel, user, parts.slice(1), event.message?.id);
      case "odds": return ctx.reply(await oddsCard(ctx, core, guild));
      case "undo": return show({ content: await undoClick(event, ctx, core, guild, Number(a)), components: [] });
      case "reset": return show(box([await resetAll(event, ctx, core, guild, a === "roles")]));
      case "export": return ctx.reply(await exportPart(ctx, guild, Number(a) || 1));
      case "hist": {
        // From a balance card ("me"): the presser's own, as a new private card. A page button: that history, in place.
        const target = a === "me" ? user.id : a;
        if (target !== user.id && !(await core.isStaff(guild, user.id))) return ctx.reply(privately("You can see your own history. Staff can see anyone's."));
        const name = target === user.id ? user.name : (await wallet(ctx, guild, target)).name || "A member";
        const history = await historyCard(ctx, core, guild, { id: target, name }, Math.max(0, Number(b) || 0));
        return a === "me" ? ctx.reply(history) : show(history);
      }
      case "m": case "mi": case "mj": case "mp": {
        const shown = await manageClick(event, ctx, core, guild, parts);
        if (shown) await show(shown);
      }
    }

    async function confirm(click: InteractionEvent, core: EconomyCore, guild: string, yes: boolean, id: number, answer: typeof show) {
      // Each confirm's data is what its own file stored (give.ts, shop.ts, items.ts).
      const pending = await takePending<never>(ctx, guild, id, click.user.id);
      if (!pending) return ctx.reply(privately("That button was used already, or it's too old. Start again."));
      const data = pending.data;
      if (pending.kind === "give") return yes ? giveConfirmed(click, ctx, core, guild, data) : answer({ content: "Cancelled.", components: [] });
      if (pending.kind === "buy") return answer(yes ? await buyConfirmed(click, ctx, core, guild, data) : await shopCard(ctx, core, guild, click.user.id, 0));
      if (pending.kind === "use") return answer(yes ? await useConfirmed(click, ctx, core, guild, (data as { item: number }).item) : await itemsCard(ctx, guild, click.user.id));
    }
  },

  async timer(timer, ctx, core) {
    if (timer.kind === "role") await roleTimer(timer, ctx, core);
    if (timer.kind === "boost") await endBoost(core, timer.guild, (timer.data as { until: number }).until);
  },

  async job(job, ctx, core) {
    if (job.kind === "role") await roleJob(job, ctx, core);
  },

  sweep: (run, ctx, core) => sweep(run, ctx, core),

  on: {
    "economy:reward": onReward,
    "economy:charge": onCharge,
    "trivia:points": onTrivia,
    "leveling:level-up": onLevelUp,
    "tickets:closed": (data, ctx) => ticketClosed(ctx, data.guild, data.ticket, data.by),
  },

  // What other modules read (core.module("economy")): collecting's cards show a member's coins.
  api: ctx => ({ balanceOf: async (guild, user) => (await wallet(ctx, guild, user)).balance }),

  async panelText(guild, ctx, core) {
    const s = await core.settings(guild);
    const items = await listItems(ctx, guild, true), jobs = await listJobs(ctx, guild), pays = await listPay(ctx, guild);
    const pay = pays.length ? pays.map(row => `${roleMention(row.role_id)} ${money(s, row.amount)} a day`).join(", ") : "none";
    return `**Shop** ${plural(items.length, "item")} · **Jobs** ${jobs.length || "Odd jobs only"} · **Role pay** ${pay}\n-# Change them with ${cmd("manage")}.`;
  },
});

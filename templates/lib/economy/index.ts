// Economy: a server's own coins. Members earn them (a daily with a streak, work shifts, chat), spend them in a shop of
// roles and items, send them to each other and play a small casino with stated odds; every coin that moves leaves a
// record (ledger.ts). Coins are for fun only: never bought with money, never cashed out. README.md says what to change
// where; this file has the commands and routes events to the files that handle them.
import type { Command, Message } from "camel-bots";
import { defineModule, idParts, plural, privately } from "../core/index.ts";
import { HIDDEN, SETTINGS } from "./settings.ts";
import { MIGRATIONS, listItems, listJobs, listPay, takePending, wallet } from "./store.ts";
import { box, cmd, forEdit, GROUP, here, money, roleName, staffOnly } from "./format.ts";
import { chatCoins } from "./earn.ts";
import { daily } from "./daily.ts";
import { work } from "./work.ts";
import { giveCommand, giveConfirmed, type Gift } from "./give.ts";
import { buyClick, buyConfirmed, roleJob, roleTimer, shopCard } from "./shop.ts";
import { itemsCard, requestDone, useClick, useConfirmed } from "./items.ts";
import { oddsCard, playAgain, playGame } from "./casino/play.ts";
import { balanceCard, boardCard, boardOf, historyCard } from "./views.ts";
import { endBoost, manageClick, manageCommand, MODALS } from "./manage.ts";
import { changeCommand, exportPart, resetAll, undoClick } from "./admin.ts";
import { LISTENERS } from "./listen.ts";
import { sweep } from "./sweep.ts";
import { dashboardUi } from "./dashboard.ts";

const member = (description: string, required = false) => ({ name: "member", description, type: "user" as const, required });
const amount = (description: string, required = true) => ({ name: "amount", description, type: "integer" as const, required });

const COMMANDS: Command[] = [
  { name: "balance", group: GROUP, description: "Your coins, or a member's", options: [member("Whose")] },
  { name: "daily", group: GROUP, description: "Claim your daily coins" },
  { name: "work", group: GROUP, description: "Work a shift for coins" },
  { name: "give", group: GROUP, description: "Send coins to a member", options: [member("Who gets them", true), amount("How many"), { name: "note", description: "A note with them", type: "string" }] },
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
  // The dashboard page (page.tsx): members' wallet, shop and boards, staff's members, shop items, requests and settings.
  ui: dashboardUi,

  async message(event, ctx, core) {
    // Chat coins: economy answers no message, so it reads every one on purpose. Moderation, earlier, STOPs spam.
    await chatCoins(event, ctx, core);
  },

  async command(event, ctx, core) {
    if (!event.guild) return ctx.reply(privately("Coins are kept per server. Use this in one."));
    const h = await here(ctx, core, event.guild, event.channel), user = event.user;
    const picked = typeof event.options.member === "string" ? event.options.member : user.id;
    const who = picked === user.id ? user : event.resolved?.users?.[picked] ?? { id: picked, name: "That member" };
    switch (event.name) {
      case "daily": return daily(h, user, false);
      case "work": return work(h, user, false);
      case "give": return giveCommand(h, event);
      case "balance": return ctx.reply("bot" in who && who.bot ? privately("Bots don't have coins.") : await balanceCard(h, who, picked === user.id));
      case "shop": return ctx.reply(await shopCard(h, user.id, 0));
      case "items": return ctx.reply(await itemsCard(h, user.id));
      case "coin-history":
        if (picked !== user.id && !(await core.isStaff(h.guild, user.id))) return ctx.reply(privately("You can see your own history. Staff can see anyone's."));
        return ctx.reply(await historyCard(h, who, 0));
      case "richest": return ctx.reply(await boardCard(h, "rich", 0));
      case "flip": case "slots": {
        const played = await playGame(h, user, event.name, Number(event.options.amount), event.name === "flip" ? String(event.options.call ?? "heads") : "");
        return ctx.reply(typeof played === "string" ? privately(played) : played);
      }
      case "change": return ctx.reply(await changeCommand(h, event));
      case "manage": return ctx.reply(await manageCommand(h, event.options.name, event.options.emoji));
    }
  },

  async interaction(event, ctx, core) {
    if (!event.guild) return;
    const h = await here(ctx, core, event.guild, event.channel), user = event.user;
    const parts = idParts(event.customId), [what = "", a = "", b = ""] = parts;
    // The staff card, its forms and their buttons, Reset and Export: Manage Server at the command, and checked again on
    // every click (an old card, or a role taken away since). A click's Discord permissions come with it, so no lookup.
    if ((what === "m" || what === "mi" || what === "mj" || what === "mp" || what === "reset" || what === "export") && !(await staffOnly(h, event))) {
      return void (await ctx.reply(privately("Only staff can do that.")));
    }
    // A click on a private card changes that card in place; one from elsewhere (a posted button) answers privately.
    const show = (message: Message) => (event.message ? ctx.discord.edit(event.message.id, forEdit(message)) : ctx.reply(message));
    switch (what) {
      case "daily": return daily(h, user, true);
      case "work": return work(h, user, true);
      case "shop": return a ? show(await shopCard(h, user.id, Number(a) || 0)) : ctx.reply(await shopCard(h, user.id, 0));
      case "buy": return show(await buyClick(h, user.id, Number(a)));
      case "items": return ctx.reply(await itemsCard(h, user.id));
      case "use": return show(await useClick(h, user.id, Number(a)));
      case "req": return requestDone(h, event, Number(a));
      case "top": return show(await boardCard(h, ...boardOf(event.customId)));
      case "again": return playAgain(h, user, parts.slice(1), event.message?.id);
      case "odds": return ctx.reply(await oddsCard(h));
      case "undo": return show({ content: await undoClick(h, event, Number(a)), components: [] });
      case "reset": {
        // Only the two buttons resetConfirm draws: an old or forged id does nothing rather than resetting everyone.
        if (a !== "all" && a !== "roles") return void (await ctx.reply(privately("That reset button is out of date. Open the staff card again with " + cmd(h, "manage") + ".")));
        return show(box([await resetAll(h, event, a === "roles")]));
      }
      case "export": return ctx.reply(await exportPart(h, Number(a) || 1));
      case "hist": {
        // From a balance card ("me"): the presser's own, as a new private card. A page button: that history, in place.
        const target = a === "me" ? user.id : a;
        if (target !== user.id && !(await staffOnly(h, event))) return ctx.reply(privately("You can see your own history. Staff can see anyone's."));
        const history = await historyCard(h, { id: target, name: target === user.id ? user.name : (await wallet(ctx, h.guild, target)).name || "A member" }, Math.max(0, Number(b) || 0));
        return a === "me" ? ctx.reply(history) : show(history);
      }
      case "ok": case "no": {
        // A one-use confirm: its data is what its own file stored (give.ts, shop.ts, items.ts).
        const pending = await takePending<never>(ctx, h.guild, Number(a), user.id);
        const yes = what === "ok";
        if (!pending) return ctx.reply(privately("That button was used already, or it's too old. Start again."));
        if (pending.kind === "give") return yes ? giveConfirmed(h, event, pending.data as Gift) : show({ content: "Cancelled.", components: [] });
        if (pending.kind === "buy") return show(yes ? await buyConfirmed(h, event, pending.data) : await shopCard(h, user.id, 0));
        if (pending.kind === "use") return show(yes ? await useConfirmed(h, event, (pending.data as { item: number }).item) : await itemsCard(h, user.id));
        return;
      }
      case "m": case "mi": case "mj": case "mp": {
        const shown = await manageClick(h, event, parts);
        // What was done stays done, even when its card can't be redrawn: a Discord change (Starter shop made a role)
        // would otherwise outlive the event's undone rows, and a second press would make it again.
        if (shown) await show(shown).catch(() => ctx.reply({ content: "Done. I couldn't update this card, so open it again to see where it stands.", ephemeral: true }).catch(() => undefined));
      }
    }
  },

  async timer(timer, ctx, core) {
    if (timer.kind === "role") await roleTimer(timer, ctx, core);
    if (timer.kind === "boost") await endBoost(await here(ctx, core, timer.guild), (timer.data as { until: number }).until);
  },

  async job(job, ctx, core) {
    if (job.kind === "role") await roleJob(job, ctx, core);
  },

  sweep: (run, ctx, core) => sweep(run, ctx, core),
  on: LISTENERS,

  // What other modules read (core.module("economy")): collecting's cards show a member's coins.
  api: ctx => ({ balanceOf: async (guild, user) => (await wallet(ctx, guild, user)).balance }),

  async panelText(guild, ctx, core) {
    const h = await here(ctx, core, guild);
    const items = await listItems(ctx, guild, true), jobs = await listJobs(ctx, guild), pays = await listPay(ctx, guild);
    const pay = pays.map(row => `${roleName(row.role_id, row.role_name)} ${money(h, row.amount)} a day`).join(", ") || "none";
    return `**Shop** ${plural(items.length, "item")} · **Jobs** ${jobs.length || "Odd jobs only"} · **Role pay** ${pay}\n-# Change them with ${cmd(h, "manage")}.`;
  },
});

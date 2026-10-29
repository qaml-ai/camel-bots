// What a win gives, besides the announcement: nothing by default (the host hands the prize out). `onWin` runs once per
// new winner of each round, in the round's commit, so whatever it pays lands exactly once. A throw here is logged and
// undone (only its own writes), and never blocks or repeats the round. Ideas, each a few lines:
//
// - Coins (with economy in the bot):
//     await core.emit("economy:reward", { guild: win.guild, user: win.user, name: win.name, amount: 500, from: "giveaways", note: `Giveaway #${win.number}` });
// - An item (with collecting):
//     await core.emit("collecting:give", { guild: win.guild, user: win.user, name: win.name, item: "golden-camel", from: "giveaways" });
// - A winner role: queue it, `await core.queue.add(win.guild, "role", [{ user: win.user, role: "<id>" }], "moderation")`,
//   give it in index.ts's `job` with ctx.discord.addRole, and add `roles: true` to the manifest (servers are then asked
//   for Manage Roles; the bot's role must be above it). A `winnerRole` setting in settings.ts lets servers pick it.
// - A prize ticket for every winner without pressing: emit `tickets:open` here as claim.ts does, with `answer: false`.
import type { Ctx } from "camel-bots";
import type { GiveawaysCore } from "./settings.ts";

export interface Win { guild: string; number: number; prize: string; user: string; name: string; round: number }

export async function onWin(win: Win, ctx: Ctx, core: GiveawaysCore): Promise<void> {
  // Nothing by default: see above.
}

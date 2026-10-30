// Join and Leave, the post's batched entry count, Results and the list. A Join is the hot path (a rush of 1,000 in a
// minute is 1,000 events in a row): one read of the giveaway with their entry, the rules (a member read only when a
// rule or extra entries need it), one insert, one update of the counters, one private reply; the post's edit only
// while it's quiet (else one timer, at most every REFRESH_MS). Change an entry cost (economy:charge) in `joinClick`,
// before addEntry.
import type { ContentMessage, Ctx, InteractionEvent } from "camel-bots";
import { escapeMarkdown, privately } from "../core/index.ts";
import { LIST_ENDED, LIST_ENDED_MS, LIST_RUNNING, REFRESH_MS, TEXT } from "./config.ts";
import type { GiveawaySettings, GiveawaysCore } from "./settings.ts";
import { addEntry, getGiveaway, getWithEntry, listGiveaways, moveCounts, removeEntry, updateGiveaway, winnersOf, type Giveaway } from "./store.ts";
import { checkJoin } from "./rules.ts";
import { cancelGiveaway, editPost, healIfStuck, showCancelled } from "./finish.ts";
import { entryReply, listCard, resultsCard, runningPost } from "./views.ts";

/**
 * Answer a Join or Leave privately: a press on the post gets a new private reply; one on that private reply (Leave,
 * Join again) changes it in place. `undo`: the button under it (Leave after a Join, Join again after a Leave).
 */
async function answer(event: InteractionEvent, ctx: Ctx, g: Giveaway | null, text: string, undo: "leave" | "join" | null): Promise<void> {
  const message: ContentMessage = undo && g ? entryReply(text, g.number, undo === "leave") : { content: text, components: [] };
  if (event.message && g && event.message.id !== g.message_id) await ctx.discord.edit(event.message.id, message);
  else await ctx.reply({ ...message, ephemeral: true });
}

/** Why a Join or Leave can't change anything now: cancelled, gone, drawn, or past its end time. */
function closed(g: Giveaway | null, now: number): string | null {
  if (!g) return TEXT.notRunning;
  if (g.status === "cancelled") return TEXT.cancelled;
  if (g.status === "ended") return TEXT.ended;
  return now >= g.ends_at || g.step !== "" ? TEXT.drawing : null;
}

export async function joinClick(event: InteractionEvent, ctx: Ctx, core: GiveawaysCore, guild: string, number: number): Promise<void> {
  const now = Date.now();
  const g = await getWithEntry(ctx, guild, number, event.user.id);
  const shut = closed(g, now);
  if (!g || shut) {
    if (g) await healIfStuck(core, g, now);
    return answer(event, ctx, g, shut ?? TEXT.notRunning, null);
  }
  if (g.mine) return answer(event, ctx, g, TEXT.already, "leave");
  const s = await core.settings(guild);
  const check = await checkJoin(core, g, s, event.user.id, now);
  if ("refused" in check) return answer(event, ctx, g, check.refused, null);
  if (!(await addEntry(ctx, g, event.user.id, event.user.name, check.tickets, now))) return answer(event, ctx, g, TEXT.already, "leave");
  const counts = await moveCounts(ctx, g, 1, check.tickets);
  await answer(event, ctx, g, check.tickets > 1 ? `${TEXT.joined}\n${TEXT.joinedExtra(check.tickets)}` : TEXT.joined, "leave");
  await showCount(ctx, core, { ...g, ...counts }, s, now);
}

export async function leaveClick(event: InteractionEvent, ctx: Ctx, core: GiveawaysCore, guild: string, number: number): Promise<void> {
  const now = Date.now();
  const g = await getGiveaway(ctx, guild, number);
  const shut = closed(g, now);
  // After the end time Leave changes nothing.
  if (!g || shut) return answer(event, ctx, g, shut === TEXT.drawing ? TEXT.ended : shut ?? TEXT.notRunning, null);
  const tickets = await removeEntry(ctx, g, event.user.id);
  const counts = tickets ? await moveCounts(ctx, g, -1, -tickets) : null;
  await answer(event, ctx, g, TEXT.left(escapeMarkdown(g.prize)), "join");
  if (counts) await showCount(ctx, core, { ...g, ...counts }, await core.settings(guild), now);
}

/**
 * The post's entry count after a change: edited at once when it was last edited REFRESH_MS ago or more (or shows no
 * entries yet, its first), else once by a `refresh` timer at that time (`sooner`: more presses never push it later).
 * An edit Discord refused counts as one tried (`shown_at` moves), so a rush doesn't retry it on every press.
 */
async function showCount(ctx: Ctx, core: GiveawaysCore, g: Giveaway, s: GiveawaySettings, now: number): Promise<void> {
  const tried = g.shown_entries > 0 || g.shown_at > g.starts_at;
  if (tried && now - g.shown_at < REFRESH_MS) {
    await core.timers.set({ guild: g.guild_id, kind: "refresh", key: String(g.number), when: new Date(g.shown_at + REFRESH_MS), sooner: true });
    return;
  }
  await editRunning(ctx, core, g, s, now);
}

async function editRunning(ctx: Ctx, core: GiveawaysCore, g: Giveaway, s: GiveawaySettings, now: number): Promise<void> {
  const edited = await editPost(ctx, core, g, runningPost(g, s));
  // A refused edit backs off as a done one does (the next Join within REFRESH_MS sets the refresh timer).
  if (edited === "ok") await updateGiveaway(ctx, g, { shown_entries: g.entries, shown_at: now });
  if (edited === "failed" || edited === "busy") await updateGiveaway(ctx, g, { shown_at: now });
  // Its post was deleted: that cancels it.
  if (edited === "gone") await cancelGiveaway(ctx, core, g, s, null);
}

/**
 * The refresh timer: the post to the current count, only while it runs (a refresh after the end does nothing). Also the
 * retry of a cancelled giveaway's post, which Discord was slow to edit.
 */
export async function refreshTimer(ctx: Ctx, core: GiveawaysCore, guild: string, number: number): Promise<void> {
  const g = await getGiveaway(ctx, guild, number);
  const now = Date.now();
  if (g?.status === "cancelled") return showCancelled(ctx, core, g);
  if (!g || g.status !== "running" || g.step !== "" || now >= g.ends_at) return;
  await editRunning(ctx, core, g, await core.settings(guild), now);
}

/** Results, privately, on the ended post. */
export async function resultsClick(event: InteractionEvent, ctx: Ctx, guild: string, number: number): Promise<void> {
  const g = await getWithEntry(ctx, guild, number, event.user.id);
  if (!g || g.status === "cancelled") await ctx.reply(privately(g ? TEXT.cancelled : TEXT.notRunning));
  else if (g.status !== "ended" || g.step !== "") await ctx.reply(privately(TEXT.stillDrawing));
  else await ctx.reply(resultsCard(g, await winnersOf(ctx, g), g.mine, Date.now()));
}

/** `list`, for anyone: running ones soonest first, then those that ended in the last week. */
export async function listCommand(ctx: Ctx, core: GiveawaysCore, guild: string): Promise<void> {
  const now = Date.now();
  const { running, ended, names } = await listGiveaways(ctx, guild, now - LIST_ENDED_MS, LIST_RUNNING, LIST_ENDED);
  for (const g of running) await healIfStuck(core, g, now);
  await ctx.reply(listCard(running, ended, names, core.command("start")));
}

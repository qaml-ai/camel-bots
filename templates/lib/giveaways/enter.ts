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
import { accountRefusal, checkJoin, type JoinRefusal } from "./rules.ts";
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

/** Why a Join or Leave can't change anything now: gone, cancelled, drawn, or past its end time (being drawn). */
export type Shut = "gone" | "cancelled" | "ended" | "drawing";
const SHUT_TEXT: Record<Shut, string> = { gone: TEXT.notRunning, cancelled: TEXT.cancelled, ended: TEXT.ended, drawing: TEXT.drawing };

function closed(g: Giveaway | null, now: number): Shut | null {
  if (!g) return "gone";
  if (g.status === "cancelled") return "cancelled";
  if (g.status === "ended") return "ended";
  return now >= g.ends_at || g.step !== "" ? "drawing" : null;
}

/**
 * A Join, as the button makes it and the dashboard: the free checks first (this server's giveaway, running, drawn
 * nothing yet, before its end, not in yet), then `before` (the dashboard's own check, which may read Discord: after the
 * account age, which is free too), then the rules (checkJoin: a member read only when a rule needs it), then the entry
 * (its key makes a second impossible) and the counters. The card's reply and the post's count are the caller's.
 */
export type Joined =
  | { ok: true; g: Giveaway; s: GiveawaySettings; tickets: number }
  | { ok: false; why: Shut; g: Giveaway | null }
  | { ok: false; why: "already"; g: Giveaway }
  | { ok: false; why: "before"; g: Giveaway }
  | ({ ok: false; g: Giveaway } & JoinRefusal);

export async function joinGiveaway(ctx: Ctx, core: GiveawaysCore, guild: string, user: { id: string; name: string }, number: number, now: number, before?: (g: Giveaway) => Promise<boolean>): Promise<Joined> {
  const g = await getWithEntry(ctx, guild, number, user.id);
  const shut = closed(g, now);
  if (!g || shut) {
    if (g) await healIfStuck(core, g, now);
    return { ok: false, why: shut ?? "gone", g };
  }
  if (g.mine) return { ok: false, why: "already", g };
  const s = await core.settings(guild);
  if (before) {
    const account = accountRefusal(g, s, user.id, now);
    if (account) return { ok: false, g, ...account };
    if (!(await before(g))) return { ok: false, why: "before", g };
  }
  const check = await checkJoin(core, g, s, user.id, now);
  if ("refused" in check) return { ok: false, g, ...check };
  if (!(await addEntry(ctx, g, user.id, user.name, check.tickets, now))) return { ok: false, why: "already", g };
  const counts = await moveCounts(ctx, g, 1, check.tickets);
  return { ok: true, g: { ...g, ...counts }, s, tickets: check.tickets };
}

export async function joinClick(event: InteractionEvent, ctx: Ctx, core: GiveawaysCore, guild: string, number: number): Promise<void> {
  const now = Date.now();
  const joined = await joinGiveaway(ctx, core, guild, event.user, number, now);
  if (!joined.ok) {
    if (joined.why === "already") return answer(event, ctx, joined.g, TEXT.already, "leave");
    return answer(event, ctx, joined.g, "refused" in joined ? joined.refused : joined.why === "before" ? TEXT.notRunning : SHUT_TEXT[joined.why], null);
  }
  await answer(event, ctx, joined.g, joined.tickets > 1 ? `${TEXT.joined}\n${TEXT.joinedExtra(joined.tickets)}` : TEXT.joined, "leave");
  await showCount(ctx, core, joined.g, joined.s, now);
}

/**
 * A Leave, as the button makes it and the dashboard: nothing changes once it's closed (after the end time, a
 * cancel or the draw). `tickets` is what their entry had: 0 when they weren't in (the card says "You left" anyway).
 */
export type Left = { ok: true; g: Giveaway; tickets: number; counted: Giveaway | null } | { ok: false; why: Shut; g: Giveaway | null };

export async function leaveGiveaway(ctx: Ctx, guild: string, user: string, number: number, now: number): Promise<Left> {
  const g = await getGiveaway(ctx, guild, number);
  const shut = closed(g, now);
  if (!g || shut) return { ok: false, why: shut ?? "gone", g };
  const tickets = await removeEntry(ctx, g, user);
  const counts = tickets ? await moveCounts(ctx, g, -1, -tickets) : null;
  return { ok: true, g, tickets, counted: counts ? { ...g, ...counts } : null };
}

export async function leaveClick(event: InteractionEvent, ctx: Ctx, core: GiveawaysCore, guild: string, number: number): Promise<void> {
  const now = Date.now();
  const left = await leaveGiveaway(ctx, guild, event.user.id, number, now);
  // After the end time Leave changes nothing.
  if (!left.ok) return answer(event, ctx, left.g, left.why === "drawing" ? TEXT.ended : SHUT_TEXT[left.why], null);
  await answer(event, ctx, left.g, TEXT.left(escapeMarkdown(left.g.prize)), "join");
  if (left.counted) await showCount(ctx, core, left.counted, await core.settings(guild), now);
}

/**
 * The post's entry count after a change: edited at once when it was last edited REFRESH_MS ago or more (or shows no
 * entries yet, its first), else once by a `refresh` timer at that time (`sooner`: more presses never push it later).
 * An edit Discord refused counts as one tried (`shown_at` moves), so a rush doesn't retry it on every press, and it
 * marks the channel (editPost): for 10 minutes no post there is edited, so the count waits and Join and Leave go on.
 */
export async function showCount(ctx: Ctx, core: GiveawaysCore, g: Giveaway, s: GiveawaySettings, now: number): Promise<void> {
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

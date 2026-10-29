// The welcome path, one rule for every way in (a join, I agree, verification letting someone in, staff's Welcome them
// by name): the first person in a quiet spell gets a card at once; anyone after waits for the batch, due at the later
// of "the last card + BATCH" and "now + GATHER_MS", set by its first person and never moved, so a stream of joins
// can't push it back. The flush is one card: single, group (2-9) or wave (10 or more, in a raid, or right after a
// wave). Events run one at a time per bot, so the batch needs no lock. A raid costs one post a batch and no AI.
import type { Ctx, ServerInfo } from "camel-bots";
import { fillTemplate, formatNumber, userMention } from "../core/index.ts";
import { BATCH_BY_SIZE, GATHER_MS, RAID_WAVE_CARDS, REJOIN_MS, WAVE_LINE, WAVE_QUIET_MS } from "./config.ts";
import type { WelcomeCore, WelcomeSettings } from "./settings.ts";
import { cardPeople, getCard, getJoin, getState, markWelcomed, saveCard, setCardOf, setWaiting, waitingPeople, writeState, type Join, type Person, type State } from "./store.ts";
import { cardBase, footText, groupCard, singleCard, waveCard, withFoot, type Face } from "./cards.ts";
import { hiddenNames } from "./names.ts";
import { logLine } from "./log.ts";

/** The most often a card goes out, for a server of `count` members. */
export const batchMs = (count: number) => (BATCH_BY_SIZE.find(([below]) => count < below) ?? BATCH_BY_SIZE[BATCH_BY_SIZE.length - 1]!)[1];

/** Where welcome cards go: the setting, else the server's system channel (where Discord posts joins). */
export const welcomeChannel = (settings: WelcomeSettings, server: ServerInfo) => settings.channel ?? server.systemChannel;

/** What a caller of welcome may have read already in this event, so it isn't read twice. */
export type Known = { named?: boolean; join?: Join | null; state?: State & { waiting: number } };

/**
 * Welcome someone: now in a quiet spell, else in the batch. Nothing for someone welcomed in the last week, unless
 * `named` (staff's Welcome them by name: their name isn't checked again). The member number their card shows, as
 * near as is known (null before any card).
 */
export async function welcome(ctx: Ctx, core: WelcomeCore, guild: string, person: Person, joinedAt: number, known: Known = {}): Promise<number | null> {
  const now = Date.now();
  const join = known.join !== undefined ? known.join : await getJoin(ctx, guild, person.id);
  if (!known.named && join?.welcomed_at && now - join.welcomed_at < REJOIN_MS) return null;
  const state = known.state ?? (await getState(ctx, guild));
  await setWaiting(ctx, guild, person, join?.joined_at ?? joinedAt, known.named === true);
  if (state.batchDue === null && now - state.lastCard >= batchMs(state.count) && state.waveUntil <= now && !(await core.raid.get(guild))) {
    return flush(ctx, core, guild, { ...state, waiting: state.waiting + 1 });
  }
  if (state.batchDue === null) {
    const due = Math.max(state.lastCard + batchMs(state.count), now + GATHER_MS);
    await writeState(ctx, guild, state, { batchDue: due });
    await core.timers.set({ guild, kind: "flush", key: guild, when: new Date(due) });
  }
  return state.count ? state.count + state.waiting + 1 : null;
}

/**
 * The batch is due (its `flush` timer, or a quiet spell's join, which passes the state it read): one card for everyone
 * waiting. Safe to run twice.
 */
export async function flush(ctx: Ctx, core: WelcomeCore, guild: string, read?: State & { waiting: number }): Promise<number | null> {
  const { waiting: n, ...state } = read ?? (await getState(ctx, guild));
  if (!n) {
    if (state.batchDue !== null) await writeState(ctx, guild, state, { batchDue: null });
    return null;
  }
  const settings = await core.settings(guild);
  const server = await ctx.discord.getServer(guild);
  const raid = await core.raid.get(guild);
  const now = Date.now();
  const channel = welcomeChannel(settings, server);
  const wave = raid !== null || state.waveUntil > now || n >= WAVE_LINE;
  // Discord's estimate can lag or count bots: a card never shows less than the last number shown plus one.
  const count = Math.max(server.members, state.count) + n;
  if (!channel || (raid && !RAID_WAVE_CARDS)) {
    await markWelcomed(ctx, guild, now, []);
    await writeState(ctx, guild, state, { batchDue: null });
    if (!channel) await core.problem(guild, "welcome", `There's no welcome channel. Pick one with /${core.command("setup")}.`);
    return null;
  }
  const base = await cardBase(ctx, guild, settings, server, state);
  const people = wave ? [] : await waitingPeople(ctx, guild, WAVE_LINE);
  const hidden = settings.checkNames ? await hiddenNames(ctx, people.map(join => ({ name: join.name, named: join.named === 1 }))) : [];
  const faces = people.map((join, index): Face => ({ ...faceOf(join), hidden: hidden[index] === true }));
  const drawn = wave ? null : faces.length === 1 ? singleCard(base, faces[0]!, count) : groupCard(base, faces, count);

  // Written first, as a post can't be undone: they are welcomed, then the card goes out.
  await markWelcomed(ctx, guild, now, faces.filter(face => face.hidden).map(face => face.id));
  const posted = await core.post({ guild, channel, purpose: "welcome" }, drawn?.message ?? waveCard(base, n, count));
  if (!posted.ok) {
    // Discord said wait: back into the batch, 30 s on. Refused (not added there, no permission): they stay welcomed,
    // so nobody gets a late card, and the next join tries at once (and post() stops after 3 refusals).
    const busy = posted.problem === "busy";
    if (busy) await setCardOf(ctx, guild, now, null);
    await writeState(ctx, guild, state, busy ? { batchDue: now + 30_000 } : { batchDue: null, postProblem: posted.text });
    if (busy) await core.timers.set({ guild, kind: "flush", key: guild, when: 30_000 });
    return null;
  }
  await writeState(ctx, guild, state, {
    count, lastCard: now, batchDue: null, postProblem: null,
    ...(n >= WAVE_LINE ? { waveUntil: now + WAVE_QUIET_MS } : {}), ...(wave ? { lastWave: { at: now, n } } : {}),
  });
  if (!drawn) {
    const line = raid ? "🌊 A raid is on, so I welcomed {n} people without names or pings. Their roles wait until it's over."
      : "🌊 {n} people joined since the last welcome. I welcomed them in one message, without names or pings.";
    await logLine(ctx, core, guild, settings, raid ? "raid" : "wave", "", fillTemplate(line, { n: formatNumber(n) }));
    return count;
  }
  // A single or group card: kept for Say hi and quick leaves, hidden names logged, other modules told.
  await setCardOf(ctx, guild, now, posted.id);
  await saveCard(ctx, guild, posted.id, { channel, kind: faces.length === 1 ? "single" : "group", users: faces.map(face => face.id), count, foot: drawn.foot, layout: JSON.stringify(drawn.message), edited: 0, hiDue: null, hi: [] });
  for (const face of faces.filter(found => found.hidden)) {
    await logLine(ctx, core, guild, settings, "hidden", face.id, `🙈 I left ${userMention(face.id)}'s name out of the welcome. It looked rude or like an ad.`);
  }
  const shown = faces.filter(face => !face.hidden).map(face => ({ id: face.id, name: face.name }));
  if (shown.length) await core.emit("welcome:welcomed", { guild, channel, people: shown });
  return count;
}

const faceOf = (join: Join): Face => ({ id: join.user_id, name: join.name, avatar: join.avatar, hidden: join.state === "hidden" });

/**
 * Someone left soon after joining: off their card. A single card is deleted; a group card is drawn again for the rest
 * (deleted when nobody is left). A wave card names nobody, so it stays.
 */
export async function takeOffCard(ctx: Ctx, core: WelcomeCore, guild: string, user: string, id: string): Promise<void> {
  const card = await getCard(ctx, guild, id);
  if (!card) return;
  const rest = (await cardPeople(ctx, guild, id)).filter(join => join.user_id !== user).map(faceOf);
  if (!rest.length) {
    await saveCard(ctx, guild, id, null);
    await ctx.discord.delete(id, card.channel).catch(error => core.log(`couldn't delete a welcome card: ${String(error)}`));
    return;
  }
  const base = await cardBase(ctx, guild, await core.settings(guild), await ctx.discord.getServer(guild));
  const drawn = rest.length === 1 ? singleCard(base, rest[0]!, card.count) : groupCard(base, rest, card.count);
  const layout = JSON.stringify(drawn.message);
  await saveCard(ctx, guild, id, { ...card, kind: rest.length === 1 ? "single" : "group", users: rest.map(face => face.id), foot: drawn.foot, layout });
  await ctx.discord.edit(id, withFoot(layout, footText(drawn.foot, card.hi.map(([, name]) => name))), card.channel)
    .catch(error => core.log(`couldn't edit a welcome card: ${String(error)}`));
}

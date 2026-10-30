// The welcome path, one rule for every way in (a join, I agree, verification letting someone in, staff's Welcome them
// by name): the first person in a quiet spell gets a card at once; anyone after waits for the batch, due at the later
// of "the last card + BATCH" and "now + GATHER_MS", set by its first person and never moved, so a stream of joins
// can't push it back. The flush is one card: single, group (2-9) or wave (10 or more, in a raid, or right after a
// wave). Events run one at a time per bot, so the batch needs no lock. A raid costs one post a batch and no AI.
//
// Discord or camel saying wait (isBusy) never loses anyone. Before the post the batch is held and due again in RETRY_MS
// (nobody is marked welcomed, and no name is posted that wasn't checked); a post that waits puts everyone back. A join
// or I agree that flushes is part of an event that is never run again, so flush never throws a wait.
import type { Ctx, ServerInfo } from "camel-bots";
import { errorText, fillTemplate, formatNumber, isBusy, userMention } from "../core/index.ts";
import { BATCH_BY_SIZE, GATHER_MS, NAMES_BUSY_MS, RAID_WAVE_CARDS, REJOIN_MS, RETRY_MS, WAVE_LINE, WAVE_QUIET_MS } from "./config.ts";
import type { WelcomeCore, WelcomeSettings } from "./settings.ts";
import { cardPeople, getCard, getJoin, getState, markWelcomed, saveCard, setCardOf, setWaiting, waitingPeople, writeState, type Join, type Person, type State } from "./store.ts";
import { cardBase, footText, groupCard, singleCard, waveCard, withFoot, type Face } from "./cards.ts";
import { hiddenNames } from "./names.ts";
import { logLine } from "./log.ts";
import { unlessBusy } from "./later.ts";

/** The most often a card goes out, for a server of `count` members. */
export const batchMs = (count: number) => (BATCH_BY_SIZE.find(([below]) => count < below) ?? BATCH_BY_SIZE[BATCH_BY_SIZE.length - 1]!)[1];

/** Where welcome cards go: the setting, else the server's system channel (where Discord posts joins). */
export const welcomeChannel = (settings: WelcomeSettings, server: ServerInfo) => settings.channel ?? server.systemChannel;

/** What a caller of welcome may have read already in this event, so it isn't read twice. */
export type Known = { named?: boolean; join?: Join | null };

/**
 * Welcome someone: now in a quiet spell, else in the batch. Nothing for someone welcomed in the last week, unless
 * `named` (staff's Welcome them by name: their name isn't checked again). The member number their card shows, as
 * near as is known (null before any card).
 */
export async function welcome(ctx: Ctx, core: WelcomeCore, guild: string, person: Person, joinedAt: number, known: Known = {}): Promise<number | null> {
  const now = Date.now();
  const join = known.join !== undefined ? known.join : await getJoin(ctx, guild, person.id);
  if (!known.named && join?.welcomed_at && now - join.welcomed_at < REJOIN_MS) return null;
  const state = await getState(ctx, guild);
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

/** Discord or camel said wait before anything was posted: nobody is marked welcomed, and the batch is due again in RETRY_MS. */
async function holdBatch(ctx: Ctx, core: WelcomeCore, guild: string, state: State, now: number, change: Partial<State> = {}): Promise<null> {
  await writeState(ctx, guild, state, { ...change, batchDue: now + RETRY_MS });
  await core.timers.set({ guild, kind: "flush", key: guild, when: RETRY_MS });
  return null;
}

/**
 * The batch is due (its `flush` timer, or a quiet spell's join, which passes the state it read): one card for everyone
 * waiting. Safe to run twice. Reads first (the server, the name check), then writes, then posts.
 */
export async function flush(ctx: Ctx, core: WelcomeCore, guild: string, read?: State & { waiting: number }): Promise<number | null> {
  const { waiting: n, ...state } = read ?? (await getState(ctx, guild));
  if (!n) {
    if (state.batchDue !== null || state.namesBusySince) await writeState(ctx, guild, state, { batchDue: null, namesBusySince: 0 });
    return null;
  }
  const settings = await core.settings(guild);
  const now = Date.now();
  let server: ServerInfo;
  try {
    server = await ctx.discord.getServer(guild);
  } catch (error) {
    if (isBusy(error)) return holdBatch(ctx, core, guild, state, now);
    // Not a wait: the bot isn't in this server any more. Nobody can be welcomed, so the batch is cleared (those waiting stay
    // in the table for when it is added again). Left set, the sweep would start it again every hour for ever.
    core.log(`the server couldn't be read, so the batch is cleared: ${errorText(error)}`);
    await writeState(ctx, guild, state, { batchDue: null, namesBusySince: 0 });
    return null;
  }
  const raid = await core.raid.get(guild);
  const channel = welcomeChannel(settings, server);
  const wave = raid !== null || state.waveUntil > now || n >= WAVE_LINE;
  if (!channel || (raid && !RAID_WAVE_CARDS)) {
    await markWelcomed(ctx, guild, now, []);
    await writeState(ctx, guild, state, { batchDue: null, namesBusySince: 0, count: Math.max(server.members, state.count + n) });
    if (!channel) await core.problem(guild, "welcome", `There's no welcome channel. Pick one with /${core.command("setup")}.`);
    return null;
  }
  const base = await cardBase(ctx, guild, settings, server, state);
  const people = wave ? [] : await waitingPeople(ctx, guild, WAVE_LINE);
  const patternOnly = state.namesBusySince > 0 && now - state.namesBusySince >= NAMES_BUSY_MS;
  const checks = settings.checkNames ? await hiddenNames(ctx, people.map(join => ({ name: join.name, named: join.named === 1 })), patternOnly) : null;
  if (checks === "busy") return holdBatch(ctx, core, guild, state, now, { namesBusySince: state.namesBusySince || now });
  const hidden = checks?.hidden ?? [];
  const unchecked = new Set(people.filter((_, index) => checks?.unchecked[index]).map(join => join.user_id));
  // The member number: Discord's estimate can lag or already count the joiners, so a card never shows less than the last
  // number plus the people it counts for the first time (staff's Welcome them by name was counted on their first card).
  const fresh = wave ? n : people.filter(join => join.named !== 1).length;
  const count = Math.max(server.members, state.count + fresh);
  const faces = people.map((join, index): Face => ({ ...faceOf(join), hidden: hidden[index] === true }));
  const drawn = wave ? null : faces.length === 1 ? singleCard(base, faces[0]!, count) : groupCard(base, faces, count);

  // Written first, as a post can't be undone: they are welcomed, then the card goes out.
  await markWelcomed(ctx, guild, now, faces.filter(face => face.hidden).map(face => face.id));
  const posted = await core.post({ guild, channel, purpose: "welcome" }, drawn?.message ?? waveCard(base, n, count));
  if (!posted.ok) {
    // Discord said wait: back into the batch, RETRY_MS on. Refused (not added there, no permission): they stay welcomed,
    // so nobody gets a late card, and the next join tries at once (and post() stops after 3 refusals).
    if (posted.problem === "busy") {
      await setCardOf(ctx, guild, now, null);
      return holdBatch(ctx, core, guild, state, now, { namesBusySince: 0 });
    }
    await writeState(ctx, guild, state, { batchDue: null, namesBusySince: 0, postProblem: posted.text });
    return null;
  }
  await writeState(ctx, guild, state, {
    count, lastCard: now, batchDue: null, postProblem: null, namesBusySince: 0,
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
    const why = unchecked.has(face.id) ? "I couldn't check it." : "It looked rude or like an ad.";
    await logLine(ctx, core, guild, settings, "hidden", face.id, `🙈 I left ${userMention(face.id)}'s name out of the welcome. ${why}`);
  }
  const shown = faces.filter(face => !face.hidden).map(face => ({ id: face.id, name: face.name }));
  if (shown.length) await core.emit("welcome:welcomed", { guild, channel, people: shown });
  return count;
}

const faceOf = (join: Join): Face => ({ id: join.user_id, name: join.name, avatar: join.avatar, hidden: join.state === "hidden" });

/**
 * Bring a posted card in line with who is still on it (people who left come off): a single card is deleted, a group card
 * is drawn again for the rest (deleted when nobody is left). A wave card names nobody, so it stays. Throws when Discord
 * says wait, with the card as it was: a leave runs this through `orLater` (a `card` timer runs it again). Safe to run
 * twice, as it compares the card's people with the database's.
 */
export async function syncCard(ctx: Ctx, core: WelcomeCore, guild: string, id: string): Promise<void> {
  const card = await getCard(ctx, guild, id);
  if (!card) return;
  const rest = (await cardPeople(ctx, guild, id)).map(faceOf);
  if (rest.map(face => face.id).join() === card.users.join()) return;
  if (!rest.length) {
    await unlessBusy(core, "couldn't delete a welcome card", () => ctx.discord.delete(id, card.channel));
    await saveCard(ctx, guild, id, null);
    return;
  }
  const base = await cardBase(ctx, guild, await core.settings(guild), await ctx.discord.getServer(guild));
  const drawn = rest.length === 1 ? singleCard(base, rest[0]!, card.count) : groupCard(base, rest, card.count);
  const layout = JSON.stringify(drawn.message);
  await unlessBusy(core, "couldn't edit a welcome card", () => ctx.discord.edit(id, withFoot(layout, footText(drawn.foot, card.hi.map(([, name]) => name))), card.channel));
  await saveCard(ctx, guild, id, { ...card, kind: rest.length === 1 ? "single" : "group", users: rest.map(face => face.id), foot: drawn.foot, layout });
}

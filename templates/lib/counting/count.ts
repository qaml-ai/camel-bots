// A message in the counting channel: count it, call a tie, or (after one look back, in case the bot missed something)
// call a mistake. The count is written first and the reaction or reply comes after, best effort: a refused one (the 200
// actions cap, a 5xx, a message deleted at once, no Add Reactions) never undoes the count. A counted number costs three
// queries (the channel's row, writing it, the member's count) and one reaction; talk costs nothing.
import type { Ctx, MessageEvent } from "camel-bots";
import { card, channelMention, classifyRefusal, errorText, escapeMarkdown, isBusy, type PostResult } from "../core/index.ts";
import { COPY } from "./copy.ts";
import { LOOKBACK_EVERY_MS, LOOKBACK_FROM, LOOKBACK_MESSAGES, SAVE_EVERY, SAVES_MAX, isNewer, judge, lookBack, nextNumber, parseCount, type CountState } from "./rules.ts";
import type { CountingCore, CountingSettings } from "./settings.ts";
import { addToMember, countBlank, getChannel, saveChannel, setBlanks, type Channel } from "./store.ts";

/** Blank messages in a row before /settings says the bot can't read messages. */
const BLANKS_TO_WARN = 3;
/** Messages read to see whether anyone's text can be read here (a blank run may be stickers and polls). */
const READ_CHECK = 25;

export const RESTORE_MAX = 10_000_000;
export const INTRO_TRIES = 6;
const INTRO_AGAIN_MS = 30_000;

/** How counting works, posted in the channel; Discord saying "slow down" posts it again soon. */
export async function postIntro(ctx: Ctx, core: CountingCore, guild: string, channel: string, tries: number): Promise<PostResult> {
  const settings = await core.settings(guild);
  const row = await getChannel(ctx, guild, channel);
  const posted = await core.post({ guild, channel, purpose: "counting-intro" }, card({ title: COPY.intro.title, text: introText(settings, row.current) }));
  if (!posted.ok && posted.problem === "busy" && tries < INTRO_TRIES) await core.timers.set({ guild, kind: "intro", key: channel, when: INTRO_AGAIN_MS, data: { tries: tries + 1 } });
  return posted;
}

/** The same setting-change path for the Discord panel and the dashboard; rules do not edit an existing intro. */
export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: CountingCore): Promise<PostResult | undefined> {
  if (!changed.includes("channel")) return;
  const settings = await core.settings(guild);
  if (settings.channel) return postIntro(ctx, core, guild, settings.channel, 0);
}

export type RestoreResult = { ok: true; channel: string; number: number; next: number } | { ok: false; why: "channel" | "range" };

/** Set where the count is, as /count restore does. The caller chooses the words for its result. */
export async function restoreCount(ctx: Ctx, core: CountingCore, guild: string, number: number, at: number): Promise<RestoreResult> {
  const channel = (await core.settings(guild)).channel;
  if (!channel) return { ok: false, why: "channel" };
  if (!Number.isInteger(number) || number < 0 || number > RESTORE_MAX) return { ok: false, why: "range" };
  const row = await getChannel(ctx, guild, channel);
  // Anyone may count next: nobody is "the last counter" after a fix.
  await saveChannel(ctx, guild, channel, {
    ...row, current: number, last_user_id: "", last_name: "", last_message_id: "", guard_id: "", last_at: at,
    best: Math.max(row.best, number), best_at: number > row.best ? at : row.best_at, beaten: number >= row.best ? 1 : 0,
  });
  return { ok: true, channel, number, next: nextNumber(number) };
}

export async function onCountingMessage(event: MessageEvent, ctx: Ctx, core: CountingCore, settings: CountingSettings): Promise<void> {
  const guild = event.guild!;
  const message = event.message;
  const said = parseCount(message.content);
  if (said === null) {
    if (!message.content && !message.attachments?.length && !message.embeds?.length && !message.stickers?.length) await noteBlank(ctx, core, guild, event.channel);
    return;
  }
  const row = await getChannel(ctx, guild, event.channel);
  // A number no newer than the last one judged has been seen (the look-back counted it, or it came late): not judged again.
  if (row.guard_id && !isNewer(message.id, row.guard_id)) return;
  const state: CountState = { current: row.current, lastUser: row.last_user_id, lastAt: row.last_at, lastMessage: row.last_message_id };
  const verdict = judge(state, said, event.user.id, event.at, settings.twice);
  if (verdict === "count") return void (await countIt(event, ctx, core, settings, row, said));
  if (verdict === "tie") return void (await softly(core, event, "react", () => ctx.discord.react("⏱️")));
  const looked = await explained(event, ctx, core, settings, row, state, said);
  if (looked === true) return;
  await mistake(event, ctx, core, settings, looked, said, verdict === "twice");
}

/**
 * A reaction or a reply, best effort: the count is written already, and a refusal must not undo it. Busy ones are only
 * logged; a missing permission shows on the Counting page (Recheck clears it), as Add Reactions or as Send Messages.
 */
async function softly(core: CountingCore, event: MessageEvent, what: "react" | "reply", run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    core.log(`couldn't ${what} in ${event.channel}: ${errorText(error)}`);
    const refusal = classifyRefusal(errorText(error));
    if (refusal === "no_permission" || refusal === "no_access") {
      await core.problem(event.guild!, `counting-${what}`, what === "react" ? COPY.cantReact(channelMention(event.channel)) : COPY.cantReply(channelMention(event.channel)));
    }
  }
}

/** Whether `said` is the first number past the best run, in a run that has not been given its 🏆 yet. */
const passesRecord = (row: Channel, said: number) => row.best > 0 && said === row.best + 1 && !row.beaten;

/**
 * A right number: the count goes on, the best moves, every 100th earns a save. The channel's row after it. `quiet`: no
 * reaction (a number the look-back counted); `trophy`: an earlier number of the same look-back passed the record.
 */
async function countIt(event: MessageEvent, ctx: Ctx, core: CountingCore, settings: CountingSettings, row: Channel, said: number, how: { quiet?: boolean; trophy?: boolean } = {}): Promise<Channel> {
  const guild = event.guild!;
  // The first number past the best run gets a 🏆, once a run.
  const trophy = how.trophy === true || passesRecord(row, said);
  const earned = settings.saves && settings.onMistake === "reset" && said % SAVE_EVERY === 0 && row.saves < SAVES_MAX;
  const after: Channel = {
    ...row, current: said, last_user_id: event.user.id, last_name: event.user.name, last_message_id: event.message.id, guard_id: event.message.id, last_at: event.at,
    best: Math.max(row.best, said), best_at: said > row.best ? event.at : row.best_at, beaten: trophy || row.beaten ? 1 : 0,
    saves: row.saves + (earned ? 1 : 0), blanks: 0,
  };
  await saveChannel(ctx, guild, event.channel, after);
  await addToMember(ctx, guild, event.user.id, event.user.name, 1);
  if (how.quiet) return after;
  if (trophy) await softly(core, event, "react", () => ctx.discord.react("🏆"));
  else if (settings.react || earned) await softly(core, event, "react", () => ctx.discord.react("✅"));
  if (earned) await softly(core, event, "reply", () => ctx.reply(COPY.saveEarned(said, after.saves)));
  return after;
}

/**
 * Before calling a mistake, read back once (runs of LOOKBACK_FROM or more, at most every LOOKBACK_EVERY_MS): numbers the
 * bot missed, a deleted or edited last count, or the bot far behind. True when that explains this number (or when camel
 * was too busy to read back: the number is then neither counted nor called wrong); else the channel's row as it is now
 * (for the mistake).
 */
async function explained(event: MessageEvent, ctx: Ctx, core: CountingCore, settings: CountingSettings, row: Channel, state: CountState, said: number): Promise<Channel | true> {
  if (row.current < LOOKBACK_FROM || event.at - row.looked_at < LOOKBACK_EVERY_MS) return row;
  const guild = event.guild!;
  const looked: Channel = { ...row, looked_at: event.at };
  let messages;
  try {
    messages = await ctx.discord.fetchMessages(event.channel, { before: event.message.id, limit: LOOKBACK_MESSAGES });
  } catch (error) {
    core.log(`couldn't read back in ${event.channel}: ${errorText(error)}`);
    // Busy: nothing was learned, so the number isn't called wrong, and the next one may look again at once.
    if (isBusy(error)) return true;
    await saveChannel(ctx, guild, event.channel, looked);
    await core.problem(guild, "counting-history", COPY.cantReadBack(channelMention(event.channel)));
    return looked;
  }
  await saveChannel(ctx, guild, event.channel, looked);
  const found = lookBack(messages, state, said, event.user.id, settings.twice);
  if (!found) return looked;
  const lastName = escapeMarkdown(row.last_name);
  const mine = { last_user_id: event.user.id, last_name: event.user.name, last_message_id: event.message.id, guard_id: event.message.id, last_at: event.at };
  if (found.kind === "missed") {
    // Every number the bot missed counts, silently, in turn; then this one, with its ✅ (or 🏆, if one of them passed the record).
    let at = looked, trophy = false;
    for (const message of found.counted) {
      const number = parseCount(message.content)!;
      trophy = trophy || passesRecord(at, number);
      const missed = { ...event, user: { id: message.author.id, name: message.author.name }, at: message.at, message: { ...event.message, id: message.id, content: message.content } };
      at = await countIt(missed, ctx, core, settings, at, number, { quiet: true });
    }
    await countIt(event, ctx, core, settings, at, said, { trophy });
  } else if (found.kind === "deleted") {
    await saveChannel(ctx, guild, event.channel, { ...looked, ...mine });
    await addToMember(ctx, guild, event.user.id, event.user.name, 1);
    await softly(core, event, "reply", () => ctx.reply(COPY.deleted(lastName, row.current, nextNumber(row.current))));
  } else if (found.kind === "edited") {
    // Forgiven once: the edited message is forgotten (so the next wrong number is a mistake), but this one is judged.
    await saveChannel(ctx, guild, event.channel, { ...looked, last_message_id: "", guard_id: event.message.id });
    await softly(core, event, "reply", () => ctx.reply(COPY.edited(lastName, row.current, nextNumber(row.current))));
  } else {
    await saveChannel(ctx, guild, event.channel, {
      ...looked, ...mine, current: said, best: Math.max(row.best, said), best_at: said > row.best ? event.at : row.best_at, beaten: said >= row.best ? 1 : looked.beaten,
    });
    await addToMember(ctx, guild, event.user.id, event.user.name, 1);
    await softly(core, event, "reply", () => ctx.reply(COPY.behind(said, nextNumber(said))));
  }
  return true;
}

/** A wrong number, or the same person twice: ignored, saved, or the count starts again. The row is written before the ❌. */
async function mistake(event: MessageEvent, ctx: Ctx, core: CountingCore, settings: CountingSettings, row: Channel, said: number, twice: boolean): Promise<void> {
  const guild = event.guild!;
  const name = escapeMarkdown(event.user.name);
  const next = nextNumber(row.current);
  const cross = () => softly(core, event, "react", () => ctx.discord.react("❌"));
  // At the very start there is no count to lose and no save to spend: just the ❌.
  if (row.current === 0 || settings.onMistake === "ignore") return void (await cross());
  await addToMember(ctx, guild, event.user.id, event.user.name, 0, 1);
  if (settings.saves && row.saves > 0) {
    await saveChannel(ctx, guild, event.channel, { ...row, saves: row.saves - 1, guard_id: event.message.id });
    await cross();
    await softly(core, event, "reply", () => ctx.reply(twice ? COPY.savedTwice(name, next, row.saves - 1) : COPY.saved(name, said, next, row.saves - 1)));
    return;
  }
  await saveChannel(ctx, guild, event.channel, { ...row, current: 0, last_user_id: "", last_name: "", last_message_id: "", guard_id: event.message.id, last_at: event.at, beaten: 0, runs: row.runs + 1 });
  await cross();
  const first = nextNumber(0);
  const reached = row.current >= 10 ? COPY.runReached(row.current, row.best) : "";
  await softly(core, event, "reply", () => ctx.reply((twice ? COPY.resetTwice(name, first) : COPY.reset(name, said, next, first)) + reached));
}

/**
 * Three blank messages in a row: the bot may not read message text here (an own app without Message Content), or they
 * are stickers and polls. Before saying so, look at the channel's recent messages: any text from a person means it can.
 */
async function noteBlank(ctx: Ctx, core: CountingCore, guild: string, channel: string): Promise<void> {
  if ((await countBlank(ctx, guild, channel)) !== BLANKS_TO_WARN) return;
  let recent;
  try {
    recent = await ctx.discord.fetchMessages(channel, { limit: READ_CHECK });
  } catch (error) {
    // Couldn't look (busy, no history): not a reason to say anything, and the next blank message looks again.
    core.log(`couldn't check that messages can be read in ${channel}: ${errorText(error)}`);
    return void (await setBlanks(ctx, guild, channel, BLANKS_TO_WARN - 1));
  }
  if (recent.some(message => !message.author.bot && message.content.trim())) return void (await setBlanks(ctx, guild, channel, 0));
  await core.problem(guild, "message-content", COPY.noContent);
}

/** How counting works, posted when staff pick the channel: its sentences follow the settings. */
export function introText(settings: CountingSettings, current: number): string[] {
  const intro = COPY.intro;
  const rules = [intro.start(nextNumber(0))];
  if (!settings.twice) rules.push(intro.turns);
  if (settings.onMistake === "ignore") rules.push(intro.ignored);
  else if (settings.saves) rules.push(`${intro.resets}${intro.resetsUnlessSave}.`, intro.earns);
  else rules.push(`${intro.resets}.`);
  return [rules.join(" "), intro.next(nextNumber(current))];
}

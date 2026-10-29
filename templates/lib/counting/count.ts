// A message in the counting channel: count it, call a tie, or (after one look back, in case the bot missed something)
// call a mistake. A counted number costs three queries (the channel's row, writing it, the member's count) and one
// reaction; talk costs nothing.
import type { Ctx, MessageEvent } from "camel-bots";
import { channelMention, errorText, escapeMarkdown } from "../core/index.ts";
import { COPY } from "./copy.ts";
import { LOOKBACK_EVERY_MS, LOOKBACK_FROM, LOOKBACK_MESSAGES, SAVE_EVERY, SAVES_MAX, judge, lookBack, nextNumber, parseCount, type CountState } from "./rules.ts";
import type { CountingCore, CountingSettings } from "./settings.ts";
import { addToMember, countBlank, getChannel, saveChannel, type Channel } from "./store.ts";

/** Blank messages in a row before /settings says the bot can't read messages. */
const BLANKS_TO_WARN = 3;

export async function onCountingMessage(event: MessageEvent, ctx: Ctx, core: CountingCore, settings: CountingSettings): Promise<void> {
  const guild = event.guild!;
  const content = event.message.content;
  const said = parseCount(content);
  if (said === null) {
    if (!content && !event.message.attachments?.length && !event.message.embeds?.length) await noteBlank(ctx, core, guild, event.channel);
    return;
  }
  const row = await getChannel(ctx, guild, event.channel);
  const state: CountState = { current: row.current, lastUser: row.last_user_id, lastAt: row.last_at, lastMessage: row.last_message_id };
  const verdict = judge(state, said, event.user.id, event.at, settings.twice);
  if (verdict === "count") return void (await countIt(event, ctx, settings, row, said));
  if (verdict === "tie") return void (await ctx.discord.react("⏱️"));
  const looked = await explained(event, ctx, core, settings, row, state, said);
  if (looked === true) return;
  await mistake(event, ctx, settings, looked, said, verdict === "twice");
}

/** A right number: the count goes on, the best moves, every 100th earns a save. The channel's row after it. */
async function countIt(event: MessageEvent, ctx: Ctx, settings: CountingSettings, row: Channel, said: number, quiet = false): Promise<Channel> {
  const guild = event.guild!;
  // The first number past the best run gets a 🏆, once a run.
  const trophy = row.best > 0 && said === row.best + 1 && !row.beaten;
  const earned = settings.saves && settings.onMistake === "reset" && said % SAVE_EVERY === 0 && row.saves < SAVES_MAX;
  const after: Channel = {
    ...row, current: said, last_user_id: event.user.id, last_name: event.user.name, last_message_id: event.message.id, last_at: event.at,
    best: Math.max(row.best, said), best_at: said > row.best ? event.at : row.best_at, beaten: trophy || row.beaten ? 1 : 0,
    saves: row.saves + (earned ? 1 : 0), blanks: 0,
  };
  await saveChannel(ctx, guild, event.channel, after);
  await addToMember(ctx, guild, event.user.id, event.user.name, 1);
  if (quiet) return after;
  if (trophy) await ctx.discord.react("🏆");
  else if (settings.react || earned) await ctx.discord.react("✅");
  if (earned) await ctx.reply(COPY.saveEarned(said, after.saves));
  return after;
}

/**
 * Before calling a mistake, read back once (runs of LOOKBACK_FROM or more, at most every LOOKBACK_EVERY_MS): numbers the
 * bot missed, a deleted or edited last count, or the bot far behind. True when that explains this number; else the
 * channel's row as it is now (for the mistake).
 */
async function explained(event: MessageEvent, ctx: Ctx, core: CountingCore, settings: CountingSettings, row: Channel, state: CountState, said: number): Promise<Channel | true> {
  if (row.current < LOOKBACK_FROM || event.at - row.looked_at < LOOKBACK_EVERY_MS) return row;
  const guild = event.guild!;
  const looked: Channel = { ...row, looked_at: event.at };
  await saveChannel(ctx, guild, event.channel, looked);
  let messages;
  try {
    messages = await ctx.discord.fetchMessages(event.channel, { before: event.message.id, limit: LOOKBACK_MESSAGES });
  } catch (error) {
    core.log(`couldn't read back in ${event.channel}: ${errorText(error)}`);
    await core.problem(guild, "counting-history", COPY.cantReadBack(channelMention(event.channel)));
    return looked;
  }
  const found = lookBack(messages, state, said, event.user.id, settings.twice);
  if (!found) return looked;
  const lastName = escapeMarkdown(row.last_name);
  const mine = { last_user_id: event.user.id, last_name: event.user.name, last_message_id: event.message.id, last_at: event.at };
  if (found.kind === "missed") {
    // Every number the bot missed counts, silently, in turn; then this one, with its ✅.
    let at = looked;
    for (const message of found.counted) {
      const missed = { ...event, user: { id: message.author.id, name: message.author.name }, at: message.at, message: { ...event.message, id: message.id, content: message.content } };
      at = await countIt(missed, ctx, settings, at, parseCount(message.content)!, true);
    }
    await countIt(event, ctx, settings, at, said);
  } else if (found.kind === "deleted") {
    await saveChannel(ctx, guild, event.channel, { ...looked, ...mine });
    await addToMember(ctx, guild, event.user.id, event.user.name, 1);
    await ctx.reply(COPY.deleted(lastName, row.current, nextNumber(row.current)));
  } else if (found.kind === "edited") {
    await ctx.reply(COPY.edited(lastName, row.current, nextNumber(row.current)));
  } else {
    await saveChannel(ctx, guild, event.channel, { ...looked, ...mine, current: said, best: Math.max(row.best, said), beaten: said >= row.best ? 1 : looked.beaten });
    await addToMember(ctx, guild, event.user.id, event.user.name, 1);
    await ctx.reply(COPY.behind(said, nextNumber(said)));
  }
  return true;
}

/** A wrong number, or the same person twice: ignored, saved, or the count starts again. */
async function mistake(event: MessageEvent, ctx: Ctx, settings: CountingSettings, row: Channel, said: number, twice: boolean): Promise<void> {
  const guild = event.guild!;
  const name = escapeMarkdown(event.user.name);
  const next = nextNumber(row.current);
  await ctx.discord.react("❌");
  if (settings.onMistake === "ignore") return;
  await addToMember(ctx, guild, event.user.id, event.user.name, 0, 1);
  if (settings.saves && row.saves > 0) {
    await saveChannel(ctx, guild, event.channel, { ...row, saves: row.saves - 1 });
    await ctx.reply(twice ? COPY.savedTwice(name, next, row.saves - 1) : COPY.saved(name, said, next, row.saves - 1));
    return;
  }
  await saveChannel(ctx, guild, event.channel, { ...row, current: 0, last_user_id: "", last_name: "", last_message_id: "", last_at: event.at, beaten: 0, runs: row.runs + 1 });
  const reached = row.current >= 10 ? COPY.runReached(row.current, row.best) : "";
  await ctx.reply((twice ? COPY.resetTwice(name) : COPY.reset(name, said, next)) + reached);
}

/** Three blank messages in a row: the bot can't read message text here (an own app without Message Content). */
async function noteBlank(ctx: Ctx, core: CountingCore, guild: string, channel: string): Promise<void> {
  if ((await countBlank(ctx, guild, channel)) === BLANKS_TO_WARN) await core.problem(guild, "message-content", COPY.noContent);
}

/** How counting works, posted when staff pick the channel: its sentences follow the settings. */
export function introText(settings: CountingSettings, current: number): string[] {
  const intro = COPY.intro;
  const rules = [intro.start];
  if (!settings.twice) rules.push(intro.turns);
  if (settings.onMistake === "ignore") rules.push(intro.ignored);
  else if (settings.saves) rules.push(`${intro.resets}${intro.resetsUnlessSave}.`, intro.earns);
  else rules.push(`${intro.resets}.`);
  return [rules.join(" "), intro.next(nextNumber(current))];
}

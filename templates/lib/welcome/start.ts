// The Start here card: staff post it from setup where new people land (they usually pin it). It works without
// Discord's members intent, and keeps itself up to date with one edit whenever the guide, notes, rules, menus or its
// text change. Posting it again deletes the old one. An edit that Discord refuses marks it "post it again" in setup;
// one that Discord or camel says wait to is a `start` timer, so the card never stays out of date.
import type { Ctx } from "camel-bots";
import { channelMention, classifyRefusal, errorText, fitMessage } from "../core/index.ts";
import type { WelcomeCore } from "./settings.ts";
import { getState, setState } from "./store.ts";
import { cardBase, startCard } from "./cards.ts";
import { couldntPost, isWait, orLater, takeDown } from "./later.ts";

async function drawStart(ctx: Ctx, core: WelcomeCore, guild: string) {
  const card = startCard(await cardBase(ctx, guild, await core.settings(guild), await ctx.discord.getServer(guild)));
  return fitMessage(card) ?? card;
}

/** Post the card in `channel` (the old one deleted): what to tell the staff member. */
export async function postStart(ctx: Ctx, core: WelcomeCore, guild: string, channel: string): Promise<string> {
  return (await putStartCard(ctx, core, guild, channel)).text;
}

/** Post the card and report whether it replaced one here or in another channel. */
export async function putStartCard(ctx: Ctx, core: WelcomeCore, guild: string, channel: string): Promise<{ ok: boolean; text: string; replaced: "none" | "same" | "other" }> {
  const posted = await core.post({ guild, channel, purpose: "start-here" }, await drawStart(ctx, core, guild));
  if (!posted.ok) return { ok: false, text: couldntPost("I couldn't post it here.", posted), replaced: "none" };
  const old = (await getState(ctx, guild)).start;
  await setState(ctx, guild, { start: { channel, message: posted.id, ok: true } });
  if (!old) return { ok: true, text: "Posted.", replaced: "none" };
  await takeDown(ctx, core, guild, old.message, old.channel);
  return old.channel === channel
    ? { ok: true, text: "Posted. I removed the old one.", replaced: "same" }
    : { ok: true, text: `Posted. I removed the old one from ${channelMention(old.channel)}.`, replaced: "other" };
}

/** Bring the posted card up to date (one edit). Nothing when none is posted. Throws when Discord says wait. */
export async function redrawStart(ctx: Ctx, core: WelcomeCore, guild: string): Promise<void> {
  const { start } = await getState(ctx, guild);
  if (!start?.ok) return;
  try {
    await ctx.discord.edit(start.message, await drawStart(ctx, core, guild), start.channel);
  } catch (error) {
    if (isWait(error)) throw error;
    core.log(`the Start here card couldn't be edited: ${errorText(error)}`);
    // A card that is gone (deleted in Discord) is "not posted", not a fault of the page's save that redrew it.
    // The message, or its whole channel (deleted, or the bot no longer added there), is gone too.
    const said = errorText(error), problem = classifyRefusal(said);
    const gone = /10008|Unknown Message|isn't in that channel/i.test(said) || problem === "gone" || problem === "not_added";
    await setState(ctx, guild, { start: { ...start, ok: false, ...(gone ? { gone: true } : {}) } });
  }
}

/** Bring it up to date now, or in RETRY_MS when Discord or camel says wait (the `start` timer). */
export async function refreshStart(ctx: Ctx, core: WelcomeCore, guild: string): Promise<void> {
  await orLater(core, guild, "start", guild, () => redrawStart(ctx, core, guild));
}

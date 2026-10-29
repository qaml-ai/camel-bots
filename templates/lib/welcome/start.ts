// The Start here card: staff post it from setup where new people land (they usually pin it). It works without
// Discord's members intent, and keeps itself up to date with one edit whenever the guide, notes, rules, menus or its
// text change. Posting it again deletes the old one. An edit that fails marks it "post it again" in setup.
import type { Ctx } from "camel-bots";
import { channelMention, errorText } from "../core/index.ts";
import type { WelcomeCore } from "./settings.ts";
import { getState, setState } from "./store.ts";
import { cardBase, startCard } from "./cards.ts";
import { BUSY } from "./roles.ts";

async function drawStart(ctx: Ctx, core: WelcomeCore, guild: string) {
  return startCard(await cardBase(ctx, guild, await core.settings(guild), await ctx.discord.getServer(guild)));
}

/** Post the card in `channel` (the old one deleted): what to tell the staff member. */
export async function postStart(ctx: Ctx, core: WelcomeCore, guild: string, channel: string): Promise<string> {
  const posted = await core.post({ guild, channel, purpose: "start-here" }, await drawStart(ctx, core, guild));
  if (!posted.ok) return `I couldn't post it here. ${posted.text}`;
  const old = (await getState(ctx, guild)).start;
  await setState(ctx, guild, { start: { channel, message: posted.id, ok: true } });
  if (!old) return "Posted.";
  await ctx.discord.delete(old.message, old.channel).catch(() => undefined);
  return old.channel === channel ? "Posted. I removed the old one." : `Posted. I removed the old one from ${channelMention(old.channel)}.`;
}

/** Bring the posted card up to date (one edit). Nothing when none is posted. */
export async function refreshStart(ctx: Ctx, core: WelcomeCore, guild: string): Promise<void> {
  const { start } = await getState(ctx, guild);
  if (!start?.ok) return;
  try {
    await ctx.discord.edit(start.message, await drawStart(ctx, core, guild), start.channel);
  } catch (error) {
    core.log(`the Start here card couldn't be edited: ${errorText(error)}`);
    // Discord saying wait isn't the card being gone: the next change edits it again.
    if (!BUSY.test(errorText(error))) await setState(ctx, guild, { start: { ...start, ok: false } });
  }
}

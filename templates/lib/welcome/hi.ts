// Say hi (`welcome:hi`, anyone): each press adds a name to the card's last line ("👋 Ann, Bo and 3 others said hi") by
// editing it, so nobody gets a new message or a ping. A card edited in the last HI_EDIT_GAP_MS is edited again by a
// `hi` timer that long after its last edit (set once, never moved), so 30 quick presses are a handful of edits:
// Discord slows a bot that edits one channel more than about 5 times in 5 s.
import type { Ctx, InteractionEvent } from "camel-bots";
import { fillTemplate, privately } from "../core/index.ts";
import { COPY, HI_EDIT_GAP_MS } from "./config.ts";
import type { WelcomeCore } from "./settings.ts";
import { getCard, getJoin, saveCard, type Card } from "./store.ts";
import { footText, withFoot } from "./cards.ts";
import { looksLikeAd, shownName } from "./names.ts";

export async function sayHi(event: InteractionEvent, ctx: Ctx, core: WelcomeCore): Promise<void> {
  const guild = event.guild!;
  const id = event.message?.id ?? "";
  const card = await getCard(ctx, guild, id);
  if (!card || card.users.includes(event.user.id)) {
    await ctx.reply(privately(card ? COPY.hiOwn : COPY.hiOld));
    return;
  }
  const group = card.kind === "group";
  const newcomer = group ? null : await getJoin(ctx, guild, card.users[0] ?? "");
  const name = newcomer && newcomer.state !== "hidden" ? shownName(newcomer.name) : "them";
  if (card.hi.some(([user]) => user === event.user.id)) {
    await ctx.reply(privately(group ? COPY.hiAgainGroup : fillTemplate(COPY.hiAgain, { name })));
    return;
  }
  // A greeter's name that is a link or an invite isn't shown either.
  card.hi.push([event.user.id, looksLikeAd(event.user.name) ? "someone" : event.user.name]);
  const now = Date.now();
  if (now - card.edited >= HI_EDIT_GAP_MS) await editHi(ctx, core, guild, id, card, now);
  else {
    if (card.hiDue === null) {
      card.hiDue = card.edited + HI_EDIT_GAP_MS;
      await core.timers.set({ guild, kind: "hi", key: id, when: new Date(card.hiDue) });
    }
    await saveCard(ctx, guild, id, card);
  }
  await ctx.reply(privately(group ? COPY.hiDoneGroup : fillTemplate(COPY.hiDone, { name })));
}

/** The card's foot with everyone who said hi so far. */
async function editHi(ctx: Ctx, core: WelcomeCore, guild: string, id: string, card: Card, now: number): Promise<void> {
  await saveCard(ctx, guild, id, { ...card, edited: now, hiDue: null });
  const message = withFoot(card.layout, footText(card.foot, card.hi.map(([, name]) => name)));
  await ctx.discord.edit(id, message, card.channel).catch(error => core.log(`couldn't edit a welcome card for Say hi: ${String(error)}`));
}

/** The `hi` timer: one edit for the presses it gathered. Safe to run twice (it shows everyone who said hi). */
export async function hiTimer(ctx: Ctx, core: WelcomeCore, guild: string, id: string): Promise<void> {
  const card = await getCard(ctx, guild, id);
  if (card) await editHi(ctx, core, guild, id, card, Date.now());
}

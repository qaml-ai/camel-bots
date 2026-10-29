// Dice: roll dice with notation (2d6+3, 4d6kh3, adv), flip a coin, pick one of a list at random. Each answer is public
// and has a do-again button anyone may press (once every 2 seconds a person). No tables, no settings, no message
// handler. README.md says what to change where.
import type { Command, Ctx, Row } from "camel-bots";
import { defineModule, escapeMarkdown, privately, type Core } from "../core/index.ts";
import { COPY } from "./copy.ts";
import { diceText, keptD20, parseNotation, roll, singleDie, splitOptions } from "./notation.ts";

const COMMANDS: Command[] = [
  { name: "roll", group: "fun", description: "Roll dice", options: [{ name: "dice", description: "Like d20, 2d6 or 3d8+2 (d20 if empty)", type: "string" }] },
  { name: "coinflip", group: "fun", description: "Flip a coin" },
  { name: "pick", group: "fun", description: "Pick one at random", options: [{ name: "options", description: "Split them with commas", type: "string", required: true }] },
];

/** Do-again buttons carry what to do again in their customId, so they work on any old message. */
const AGAIN = { roll: "dice:roll:", flip: "dice:flip", pick: "dice:pick:" } as const;
/** A notation or a list of options longer than this gets no do-again button (customIds stay under 60 characters). */
const NOTATION_MAX = 40;
const OPTIONS_MAX = 45;
const PICK_MAX = 25;
const AGAIN_COOLDOWN_MS = 2_000;

const button = (customId: string, label: string): Row => ({ type: "row", components: [{ type: "button", customId, label, style: "secondary", emoji: "🔁" }] });

async function rollDice(ctx: Ctx, name: string, typed: string): Promise<void> {
  const parsed = parseNotation(typed || "d20");
  if ("error" in parsed) {
    await ctx.reply(privately(parsed.error === "big" ? COPY.tooMany : COPY.cantRoll(typed)));
    return;
  }
  const rolled = roll(parsed.terms);
  const d20 = keptD20(rolled);
  const text = (singleDie(rolled) ? COPY.rolledOne(name, parsed.shown, rolled.total) : COPY.rolled(name, parsed.shown, rolled.total, diceText(rolled)))
    + (d20 === 20 ? COPY.natural20 : d20 === 1 ? COPY.natural1 : "");
  const again = parsed.notation.length <= NOTATION_MAX ? [button(`${AGAIN.roll}${parsed.notation}`, COPY.rollAgain)] : [];
  await ctx.reply({ content: text, components: again });
}

async function flipCoin(ctx: Ctx, name: string): Promise<void> {
  await ctx.reply({ content: COPY.flipped(name, Math.random() < 0.5), components: [button(AGAIN.flip, COPY.flipAgain)] });
}

async function pickOne(ctx: Ctx, typed: string): Promise<void> {
  const options = splitOptions(typed);
  if (options.length < 2) return void (await ctx.reply(privately(COPY.pickTooFew)));
  if (options.length > PICK_MAX) return void (await ctx.reply(privately(COPY.pickTooMany)));
  const choice = options[Math.floor(Math.random() * options.length)]!;
  const list = options.join(",");
  const again = list.length <= OPTIONS_MAX ? [button(`${AGAIN.pick}${list}`, COPY.pickAgain)] : [];
  await ctx.reply({ content: COPY.picked(escapeMarkdown(choice)), components: again });
}

/** A do-again button: anyone may press it, once every 2 seconds a person. */
async function doAgain(customId: string, guild: string | null, user: { id: string; name: string }, ctx: Ctx, core: Core): Promise<void> {
  if (guild && (await core.cooldown(guild, user.id, "again", AGAIN_COOLDOWN_MS)) > 0) return void (await ctx.reply(privately(COPY.wait)));
  const name = escapeMarkdown(user.name);
  if (customId.startsWith(AGAIN.roll)) return rollDice(ctx, name, customId.slice(AGAIN.roll.length));
  if (customId === AGAIN.flip) return flipCoin(ctx, name);
  if (customId.startsWith(AGAIN.pick)) return pickOne(ctx, customId.slice(AGAIN.pick.length));
}

export default defineModule({
  id: "dice",
  title: "Dice",
  description: "Dice rolls with notation, coin flips and random picks.",
  manifest: { commands: COMMANDS },

  async command(event, ctx) {
    const name = escapeMarkdown(event.user.name);
    if (event.name === "roll") return rollDice(ctx, name, String(event.options.dice ?? "").trim());
    if (event.name === "coinflip") return flipCoin(ctx, name);
    if (event.name === "pick") return pickOne(ctx, String(event.options.options ?? ""));
  },

  async interaction(event, ctx, core) {
    await doAgain(event.customId, event.guild, event.user, ctx, core);
  },
});

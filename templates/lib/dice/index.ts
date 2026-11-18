// Dice: roll dice with notation (2d6+3, 4d6kh3, adv), flip a coin, pick one of a list at random. Each answer is public
// and has a do-again button anyone may press (once every 2 seconds a person). Saved rolls and history live in kv,
// per server, for the dashboard. No message handler. README.md says what to change where.
import type { Command, Ctx, Row } from "camel-bots";
import { defineModule, escapeMarkdown, fitText, privately, type Core } from "../core/index.ts";
import { COPY } from "./copy.ts";
import { diceText, keptD20, parseNotation, roll, singleDie, splitOptions } from "./notation.ts";
import { dashboardUi } from "./dashboard.ts";
import { isName, logRoll, NOTATION_MAX, readSaved, type Roller, type SavedRoll } from "./store.ts";

const COMMANDS: Command[] = [
  { name: "roll", group: "fun", description: "Roll dice", options: [{ name: "dice", description: "Like d20, 2d6 or a saved roll (d20 if empty)", type: "string" }] },
  { name: "rolls", group: "fun", description: "See the saved rolls", ephemeral: true },
  { name: "coinflip", group: "fun", description: "Flip a coin" },
  { name: "pick", group: "fun", description: "Pick one at random", options: [{ name: "options", description: "Split them with commas", type: "string", required: true }] },
];

/** Do-again buttons carry what to do again in their customId, so they work on any old message. */
const AGAIN = { roll: "dice:roll:", flip: "dice:flip", pick: "dice:pick:" } as const;
/** A notation or a list of options longer than this gets no do-again button (customIds stay under 60 characters). */
const OPTIONS_MAX = 45;
const PICK_MAX = 25;
const AGAIN_COOLDOWN_MS = 2_000;
/** What a reply repeats of what someone typed: a name or a roll the bot can't read (40 characters), a pick's option (100). */
const SHOW_TEXT = 40;
const SHOW_OPTION = 100;
const USER_MENTION = /(<@!?\d{15,25}>)/;

/**
 * Text a person typed, safe to say back: cut to `max` characters, @everyone, @here and role mentions broken with a
 * zero-width space (they would ping), and markdown escaped. `keepUsers`: a member's mention (<@id>) stays one.
 */
function echo(text: string, max: number, keepUsers = false): string {
  const quiet = fitText(text, max).replace(/@(everyone|here)/g, "@\u200B$1").replace(/<@&/g, "<@\u200B&");
  if (!keepUsers) return escapeMarkdown(quiet);
  return quiet.split(USER_MENTION).map((part, index) => (index % 2 ? part : escapeMarkdown(part))).join("");
}

const button = (customId: string, label: string): Row => ({ type: "row", components: [{ type: "button", customId, label, style: "secondary", emoji: "🔁" }] });

async function rollDice(ctx: Ctx, core: Core, guild: string | null, user: Roller, typed: string, fromList = false): Promise<void> {
  const name = echo(user.name, SHOW_TEXT);
  let parsed = parseNotation(typed || "d20"), saved: SavedRoll | undefined;
  if ("error" in parsed && parsed.error === "bad" && guild && isName(typed.trim().toLowerCase())) {
    const rolls = await readSaved(ctx.kv, guild);
    saved = rolls.find(row => row.name === typed.trim().toLowerCase());
    if (saved) parsed = parseNotation(saved.dice);
    else {
      const list = `/${core.command("rolls", "fun")}`;
      await ctx.reply(privately(fromList ? COPY.savedGone(list) : rolls.length ? COPY.cantRollSaved(echo(typed, SHOW_TEXT), list) : COPY.cantRoll(echo(typed, SHOW_TEXT))));
      return;
    }
  }
  if ("error" in parsed) {
    await ctx.reply(privately(parsed.error === "big" ? COPY.tooMany : COPY.cantRoll(echo(typed, SHOW_TEXT))));
    return;
  }
  // A roll of a great many terms ("1+1+1…") is cut where it is shown; the button below still rolls all of it.
  const shown = fitText(parsed.shown, SHOW_OPTION);
  const rolled = roll(parsed.terms);
  const d20 = keptD20(rolled);
  const text = (saved ? COPY.rolledSaved(name, escapeMarkdown(saved.name), parsed.notation, rolled.total, diceText(rolled))
    : singleDie(rolled) ? COPY.rolledOne(name, shown, rolled.total) : COPY.rolled(name, shown, rolled.total, diceText(rolled)))
    + (d20 === 20 ? COPY.natural20 : d20 === 1 ? COPY.natural1 : "");
  const again = parsed.notation.length <= NOTATION_MAX ? [button(`${AGAIN.roll}${parsed.notation}`, COPY.rollAgain)] : [];
  await ctx.reply({ content: text, components: again });
  if (guild) await logRoll(ctx, guild, await core.timezone(guild), user, { x: parsed.notation, t: rolled.total,
    ...(saved ? { s: saved.name } : {}), ...(d20 === 20 || d20 === 1 ? { f: d20 } : {}) });
}

async function flipCoin(ctx: Ctx, core: Core, guild: string | null, user: Roller): Promise<void> {
  const heads = Math.random() < 0.5;
  await ctx.reply({ content: COPY.flipped(echo(user.name, SHOW_TEXT), heads), components: [button(AGAIN.flip, COPY.flipAgain)] });
  if (guild) await logRoll(ctx, guild, await core.timezone(guild), user, { c: heads ? "h" : "t" });
}

async function listSaved(ctx: Ctx, guild: string | null): Promise<void> {
  const rolls = guild ? await readSaved(ctx.kv, guild) : [];
  if (!rolls.length) return void (await ctx.reply(privately(COPY.noSaved)));
  await ctx.reply({ content: COPY.savedList(rolls.length), ephemeral: true, components: [{ type: "row", components: [{ type: "select", customId: "dice:saved",
    placeholder: COPY.pickSaved, options: rolls.map(row => ({ label: row.name, value: row.name, description: fitText(COPY.savedLine(row.dice, row.note ?? ""), 100) })) }] }] });
}

async function pickOne(ctx: Ctx, typed: string): Promise<void> {
  const options = splitOptions(typed);
  if (options.length < 2) return void (await ctx.reply(privately(COPY.pickTooFew)));
  if (options.length > PICK_MAX) return void (await ctx.reply(privately(COPY.pickTooMany)));
  const choice = options[Math.floor(Math.random() * options.length)]!;
  const list = options.join(",");
  const again = list.length <= OPTIONS_MAX ? [button(`${AGAIN.pick}${list}`, COPY.pickAgain)] : [];
  await ctx.reply({ content: COPY.picked(echo(choice, SHOW_OPTION, true)), components: again });
}

/** A do-again button: anyone may press it, once every 2 seconds a person. */
async function doAgain(customId: string, guild: string | null, user: Roller, ctx: Ctx, core: Core, values?: string[]): Promise<void> {
  if (guild && (await core.cooldown(guild, user.id, "again", AGAIN_COOLDOWN_MS)) > 0) return void (await ctx.reply(privately(COPY.wait)));
  if (customId === "dice:saved") {
    const value = values?.[0] ?? "";
    if (!isName(value)) return void (await ctx.reply(privately(COPY.savedGone(`/${core.command("rolls", "fun")}`))));
    return rollDice(ctx, core, guild, user, value, true);
  }
  if (customId.startsWith(AGAIN.roll)) return rollDice(ctx, core, guild, user, customId.slice(AGAIN.roll.length));
  if (customId === AGAIN.flip) return flipCoin(ctx, core, guild, user);
  if (customId.startsWith(AGAIN.pick)) return pickOne(ctx, customId.slice(AGAIN.pick.length));
}

export default defineModule({
  id: "dice",
  title: "Dice",
  description: "Dice rolls with notation, coin flips and random picks.",
  manifest: { commands: COMMANDS },
  // No `timezone: true`: that would give a dice-only bot /settings for one field. core.timezone still answers the
  // server's zone when another module shows it (trivia, in the games combo), and UTC otherwise.
  ui: dashboardUi,

  async command(event, ctx, core) {
    if (event.name === "roll") return rollDice(ctx, core, event.guild, event.user, String(event.options.dice ?? "").trim());
    if (event.name === "rolls") return listSaved(ctx, event.guild);
    if (event.name === "coinflip") return flipCoin(ctx, core, event.guild, event.user);
    if (event.name === "pick") return pickOne(ctx, String(event.options.options ?? ""));
  },

  async interaction(event, ctx, core) {
    await doAgain(event.customId, event.guild, event.user, ctx, core, event.values);
  },
});

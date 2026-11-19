// The name check, before a name is broadcast on a card: a pattern first (links, invites, @everyone, "nitro"), free;
// then one ctx.decide for all the names of a card (a group is one call; a wave names nobody, so it needs none). When
// the AI budget is used up (or camel refuses the request), ctx.decide throws and the pattern alone decides. Any other
// failure is camel not answering now (its 429, an outage, a timeout, decisions being down, an item that failed): the
// answer is "busy", the card waits and asks again, and only after NAMES_BUSY_MS does the pattern decide alone. When camel
// answers for some names and not others, the card doesn't wait: those answers stand, and only the names it couldn't read
// are left out (one may be exactly what its filter refuses). Staff can still name them from the join log.
// Avatars aren't checked (ctx.decide reads text): that is why group cards show at most GALLERY_MAX of them and wave
// cards none.
import type { Ctx, Questions } from "camel-bots";
import { isDayBudget, errorText, escapeMarkdown, fitText, isBusy } from "../core/index.ts";
import { NAME_LINE } from "./config.ts";

const NAME_CHECK = {
  unfit: { type: "noul", instructions: "This is a Discord member's display name. It is a slur, hateful, sexual, a threat, or an advertisement (a link, a server invite, a shop, free Nitro). Ordinary names, nicknames, jokes, emoji and names in other languages are not." },
} satisfies Questions;

/** Hidden without asking: a link, an invite, a mass mention, free Nitro. */
const AD = /(https?:|www\.|discord\.gg|discord(app)?\.com\/invite|\.gg\/|\b[a-z0-9-]+\.(com|net|org|gg|io|xyz|ru|shop|store|link)\b|@everyone|@here|\bn[i1]tro\b)/i;
/** The only camel errors that leave the pattern to decide alone: the AI budget or camel's spending limit used up, or a request it refused. */
const BUDGET_OR_REFUSED = /AI budget|spending limit|request was refused/i;
/** Nothing to read: spaces and invisible characters. */
const BLANK = /^[\s\u200b-\u200f\u2028-\u202f\u205f-\u206f\u3164\uffa0\u115f\u1160\u2800\ufeff]*$/;

/** A name as a card shows it: markdown escaped, cut at 80, and "new member" for a blank one. */
export function shownName(name: string): string {
  // A zero-width joiner after each "@": a member named "@everyone" or "@here" can't ping when welcomed by name.
  return BLANK.test(name) ? "new member" : escapeMarkdown(fitText(name.trim(), 80)).replace(/@/g, "@‍");
}

/** A name that is a link, an invite or a mass mention: never shown (Say hi's greeters are checked this way, for free). */
export function looksLikeAd(name: string): boolean {
  return AD.test(name);
}

/** Which names to leave out of a card (`hidden`), and which of those only because camel couldn't read them (`unchecked`). */
export interface NameChecks { hidden: boolean[]; unchecked: boolean[] }

/**
 * Which of these names to leave out of a card, or "busy" when camel said wait and the AI hasn't looked at any of them
 * yet. `named`: staff already said this one is fine. `patternOnly`: the AI isn't asked (it has been busy too long).
 */
export async function hiddenNames(ctx: Ctx, people: ReadonlyArray<{ name: string; named?: boolean }>, patternOnly = false): Promise<NameChecks | "busy"> {
  const hidden = people.map(person => !person.named && AD.test(person.name));
  const unchecked = people.map(() => false);
  const ask = people.map((person, index) => ({ person, index })).filter(({ person, index }) => !person.named && !hidden[index] && !BLANK.test(person.name));
  if (!ask.length || patternOnly) return { hidden, unchecked };
  try {
    const { results } = await ctx.decide({ items: ask.map(({ person }) => ({ state: fitText(person.name, 100), questions: NAME_CHECK })) });
    const answered = ask.filter((_, at) => results[at]?.answers);
    // None answered: camel isn't answering now, so wait. Some: their answers stand, and only the names it couldn't read are left out.
    if (!answered.length) return "busy";
    ask.forEach(({ index }, at) => {
      const answers = results[at]?.answers;
      if (!answers) hidden[index] = unchecked[index] = true;
      else if (answers.unfit.noul >= NAME_LINE) hidden[index] = true;
    });
    return { hidden, unchecked };
  } catch (error) {
    // Anything but the budget (a 429, an outage, a timeout, decisions down) is camel not answering now: wait, don't guess.
    if ((isBusy(error) && !isDayBudget(error)) || !isDayBudget(error, BUDGET_OR_REFUSED)) return "busy";
    console.warn(`[welcome] the name check had no answer, so names were checked by the pattern only: ${errorText(error)}`);
    return { hidden, unchecked };
  }
}

import { PICKED_ANSWER, TEMPLATE_STARTS, type StartAnswer, type TemplateStart } from "@shared/template-starts";
import type { Api, Bot, TemplateStarted } from "@/api";
import { allAddOns, startScreen } from "./start-screens";
import { ideaBot, STARTING_TRIES, STARTING_WAIT_MS } from "./idea";
import { KICKOFF_KEY, sessionStore } from "./kickoff";
import { uniqueName } from "./naming";
import { RESERVED_NAMES, usedPictures, pictureKey, freeColor, pictureColor } from "./create-flow";

/** The known add-ons, once each, in the link's order. Unknown ids never become words. */
export function pickedMessage(slug: string, picks: readonly string[]): string {
  const addOns = allAddOns(startScreen(slug));
  return [...new Set(picks)].flatMap(id => {
    const addOn = addOns.find(addOn => addOn.id === id);
    return addOn ? [addOn.sentence] : [];
  }).join("\n");
}

export function templateAnswers(slug: string, picks: readonly string[]): StartAnswer[] {
  const picked = pickedMessage(slug, picks);
  return [...(picked ? [{ ...PICKED_ANSWER, message: picked }] : []), ...(TEMPLATE_STARTS[slug]?.answers ?? [])];
}

export const templateAnswerMessage = (name: string, message: string) => `@${name} ${message}`;

/**
 * The bot a template makes: the page's own name, numbered when taken (as suggestName does), and its own picture when
 * none of their bots shows it, else the seed's (as an idea's); the description from the seed.
 */
export function templateBot(entry: TemplateStart, bots: readonly Bot[]) {
  const idea = ideaBot(entry.seed, bots);
  const used = usedPictures(bots);
  const name = entry.name ? uniqueName(entry.name, [...bots.map((bot) => bot.name), ...RESERVED_NAMES]) : idea.name;
  const own = entry.emoji && !used.includes(pictureKey(entry.emoji)) ? entry.emoji : null;
  return { ...idea, name, ...(own ? { avatarEmoji: own, avatarColor: freeColor(own, used) ?? pictureColor(own) ?? idea.avatarColor } : {}) };
}

/** A template bot opens silently. Only a failed copy/save needs the idea flow's builder kickoff. */
export async function startTemplate(
  api: Pick<Api, "templateStart" | "startTemplate">,
  id: string,
  bots: readonly Bot[],
  storage: Pick<Storage, "setItem"> | null = sessionStore(),
  wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<TemplateStarted> {
  const start = await api.templateStart(id);
  const entry = TEMPLATE_STARTS[start.slug];
  if (!entry) throw new Error("This start expired. Open its link again.");
  const picked = pickedMessage(start.slug, start.picks);
  for (let attempt = 1; ; attempt++) {
    try {
      const made = await api.startTemplate(id, { ...templateBot(entry, bots), ...(picked ? { pickedMessage: picked } : {}) });
      if (made.created && !made.templated) {
        try { storage?.setItem(KICKOFF_KEY(made.bot.id), entry.seed); }
        catch { /* Without storage camel-builder waits for the first message. */ }
      }
      return made;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "start_starting" || attempt >= STARTING_TRIES) throw error;
      await wait(STARTING_WAIT_MS);
    }
  }
}

import { PICKED_ANSWER, TEMPLATE_STARTS, type StartAnswer } from "@shared/template-starts";
import type { Api, Bot, TemplateStarted } from "@/api";
import { allAddOns, startScreen } from "./start-screens";
import { ideaBot, STARTING_TRIES, STARTING_WAIT_MS } from "./idea";
import { KICKOFF_KEY, sessionStore } from "./kickoff";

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
      const made = await api.startTemplate(id, { ...ideaBot(entry.seed, bots), ...(picked ? { pickedMessage: picked } : {}) });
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

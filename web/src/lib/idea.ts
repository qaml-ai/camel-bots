import type { Api, Bot, IdeaStarted } from "@/api";
import { suggestName, suggestPicture } from "./create-flow";
import { KICKOFF_KEY, sessionStore } from "./kickoff";
import { shortDescription } from "./naming";

/**
 * A new bot from an idea's link (`/new?prompt=<idea>`, which the server answers with `/new?idea=<id>`, after sign-in
 * when signed out): its bot is made as the create flow makes one, named and pictured from the idea, and camel-builder
 * starts on the idea (the chat page sends it, `kickoff.ts`). Pure apart from `api` and `storage`, so it's tested
 * without a browser.
 */

/** How often a start already under way (409 idea_starting, another tab or a reload mid-call) is waited on. */
export const STARTING_TRIES = 5;
export const STARTING_WAIT_MS = 1_500;

/** The name, picture and description the create flow would suggest for the idea, beside the person's other bots. */
export function ideaBot(prompt: string, bots: readonly Pick<Bot, "name" | "avatarEmoji" | "app">[]) {
  const used = bots.filter((bot) => !bot.app?.avatarUrl).map((bot) => bot.avatarEmoji);
  return { name: suggestName(prompt, bots.map((bot) => bot.name)), description: shortDescription(prompt), avatarEmoji: suggestPicture(prompt, used) };
}

type Storage = Pick<globalThis.Storage, "setItem">;

/**
 * Make the idea's bot, once, and leave its kickoff for the chat page: only when this call made it, so going back to
 * the link after the bot was made opens that bot and sends nothing again. A start under way elsewhere is waited for.
 */
export async function startIdea(
  api: Pick<Api, "idea" | "startIdea">,
  id: string,
  bots: readonly Pick<Bot, "name" | "avatarEmoji" | "app">[],
  storage: Storage | null = sessionStore(),
  wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<IdeaStarted> {
  const idea = await api.idea(id);
  for (let attempt = 1; ; attempt++) {
    try {
      const started = await api.startIdea(id, ideaBot(idea.prompt, bots));
      if (started.created) {
        try {
          storage?.setItem(KICKOFF_KEY(started.bot.id), idea.prompt);
        } catch {
          // Without storage camel-builder waits for the first message.
        }
      }
      return started;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== "idea_starting" || attempt >= STARTING_TRIES) throw error;
      await wait(STARTING_WAIT_MS);
    }
  }
}

// Picking up edited answers. Editing a message is the first thing a phone user tries, but hearing edits would need
// `edits: true` (an event for every edit in every channel). So when the check card is built, and again at Send, the
// thread is read back (`history: true`: the newest 100 messages, then older pages, READ_PAGES at most) and every answer
// whose message was edited after it was saved takes the newest text, checked as a new answer is. An edit that fails a
// check (a short answer now over 200) keeps the saved answer. None of this is on the message path.
import type { Ctx, FetchedMessage } from "camel-bots";
import { errorText } from "../core/index.ts";
import { READ_PAGES } from "./config.ts";
import type { AppsCore } from "./settings.ts";
import { listAnswers, saveAnswer, type Answer, type App } from "./store.ts";
import { readAnswer } from "./thread.ts";

/** The application's answers, with edits picked up (and saved). */
export async function rereadEdits(ctx: Ctx, core: AppsCore, app: App): Promise<Map<string, Answer>> {
  const answers = await listAnswers(ctx, app.guild_id, app.number);
  const wanted = new Map([...answers.values()].filter(answer => answer.message_id).map(answer => [answer.message_id, answer]));
  let before: string | undefined;
  for (let page = 0; page < READ_PAGES && wanted.size; page++) {
    let messages: FetchedMessage[];
    try {
      messages = await ctx.discord.fetchMessages(app.thread_id, { limit: 100, ...(before ? { before } : {}) });
    } catch (error) {
      core.log(`application ${app.number}: thread not read back: ${errorText(error)}`);
      break;
    }
    for (const message of messages) {
      const saved = wanted.get(message.id);
      if (!saved) continue;
      wanted.delete(message.id);
      const question = app.questions.find(found => found.id === saved.question_id);
      if (!question || !message.editedAt || message.editedAt <= saved.at) continue;
      const edited = readAnswer(question, message, saved.files?.link ?? "");
      if (typeof edited === "string") continue;
      edited.at = message.editedAt;
      await saveAnswer(ctx, app.guild_id, app.number, edited);
      answers.set(question.id, edited);
    }
    if (messages.length < 100) break;
    before = messages[0]!.id;
  }
  return answers;
}

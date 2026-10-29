// What other modules read through core's registry (`core.module("helpdesk")`): tickets reads its FAQ here, so a bot
// with both keeps one FAQ, and the question someone passed on when they open a ticket from Ask the staff.
import type { Ctx } from "camel-bots";
import type { Apis } from "../core/index.ts";
import { LIMITS } from "./config.ts";
import type { HelpdeskCore } from "./settings.ts";
import { allNotes, getQuestion, readState } from "./store.ts";
import { search } from "./words.ts";
import { handoffKey, isAnswer, messageLink } from "./answers.ts";
import { ensureState } from "./notes.ts";

export function helpdeskApi(ctx: Ctx, core: HelpdeskCore): Apis["helpdesk"] {
  return {
    /** The notes that best answer `text` (every note while they fit), as "Q: …\nA: …" blocks, `maxChars` at most. */
    async notesFor(guild, text, maxChars) {
      // The starter notes exist from the first time anything asks, tickets included.
      await ensureState(ctx, core, guild);
      const state = await readState(ctx, guild);
      if (!state?.notes) return "";
      const notes = state.chars <= maxChars ? await allNotes(ctx, guild) : await search(ctx, guild, text, LIMITS.searchNotes);
      const blocks: string[] = [];
      let room = maxChars;
      for (const note of notes) {
        const block = `Q: ${note.title}\nA: ${note.body}`;
        if (block.length + 2 > room) continue;
        room -= block.length + 2;
        blocks.push(block);
      }
      return blocks.join("\n\n");
    },
    /**
     * Their latest Ask the staff in the last 15 minutes (a ticket they're opening first): the question, what the bot
     * said, and a link to it.
     */
    async handoffFor(guild, user) {
      const since = Date.now() - LIMITS.handoffMs;
      const pending = await ctx.kv.get<{ q: number; at: number }>(handoffKey(guild, user));
      const [row] = pending && pending.at > since ? [await getQuestion(ctx, guild, pending.q)] : await ctx.sql.query<{ text: string; mode: string; answer: string; channel_id: string; message_id: string }>(
        "select * from helpdesk_questions where guild_id = ? and user_id = ? and handed_at > ? order by handed_at desc limit 1", guild, user, since);
      if (!row) return null;
      return { question: row.text, answer: isAnswer(row.mode) ? row.answer : "", link: row.message_id ? messageLink(guild, row.channel_id, row.message_id) : "" };
    },
    noteCount: async guild => (await readState(ctx, guild))?.notes ?? 0,
  };
}

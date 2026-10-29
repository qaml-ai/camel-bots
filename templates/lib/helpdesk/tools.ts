// Tools for other modules' agents: the AI character's and voice's (seams.md, section 2). camel-builder adds their names
// to that agent's tools (the character's EXTRA_TOOLS, voice's TOOL_NAMES). The help desk's own agent has none.
import type { ModuleTool } from "../core/index.ts";
import { COPY } from "./config.ts";
import type { SETTINGS } from "./settings.ts";
import { addQuestion, allNotes, getQuestion, nextQuestionId } from "./store.ts";
import { normalize, search } from "./words.ts";
import { ensureState } from "./notes.ts";
import { passToStaff, staffWay } from "./answers.ts";

/** At most this many notes go back to the agent. */
const NOTES_BACK = 5;

export const TOOLS: Record<string, ModuleTool<typeof SETTINGS>> = {
  search_notes: {
    description: "Search this server's help desk notes, which its staff wrote, for what someone asked. Answer only from what it returns.",
    input: { type: "object", properties: { query: { type: "string", description: "What they asked, in a few words" } }, required: ["query"] },
    async run(args: { query?: unknown }, ctx, call, core) {
      const guild = call.guild;
      if (!guild) return { notes: [], hint: COPY.toolNothing };
      await ensureState(ctx, core, guild);
      let found: Array<{ id: number; title: string; body: string; source: string }> = await search(ctx, guild, String(args.query ?? ""), NOTES_BACK);
      // No word in common (another language, other words): a FAQ this small goes back whole.
      if (!found.length) found = (await allNotes(ctx, guild)).slice(0, NOTES_BACK + 1);
      if (!found.length || found.length > NOTES_BACK) return { notes: [], hint: COPY.toolNothing };
      return { notes: found.map(note => ({ number: note.id, title: note.title, text: note.body, source: note.source })) };
    },
  },
  ask_staff: {
    description: "Pass someone's question to the server's staff, when they ask for a person or the notes don't help. Say what it returns.",
    input: { type: "object", properties: { question: { type: "string", description: "Their question, in their words" } }, required: ["question"] },
    async run(args: { question?: unknown }, ctx, call, core) {
      const guild = call.guild;
      const question = String(args.question ?? "").trim();
      if (!guild || !question) return { ok: false, say: COPY.toolNoStaff };
      const settings = await core.settings(guild);
      // An agent can't show a ticket's button: the help requests channel, or nothing.
      const way = { tickets: false, channel: staffWay(core, settings, await ensureState(ctx, core, guild)).channel };
      if (!way.channel) return { ok: false, say: COPY.toolNoStaff };
      // A voice tool call carries the server but not the channel: the card then says it came from a call.
      const id = await nextQuestionId(ctx, guild);
      await addQuestion(ctx, guild, id, {
        user: call.user ?? { id: "", name: "" }, channel: call.channel ?? "", message: "", text: question, norm: normalize(question), status: "staff", mode: "agent",
      });
      const passed = await passToStaff(ctx, core, guild, (await getQuestion(ctx, guild, id))!, settings, way);
      return passed === "posted" ? { ok: true, say: COPY.toolPassed } : { ok: false, say: COPY.toolNoStaff };
    },
  },
};

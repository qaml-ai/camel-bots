// The help desk: answers members' questions from the staff's notes, says where each answer came from, says "I don't
// know" instead of guessing, and puts a person one press away. README.md says what to change where.
import type { Command, Modal } from "camel-bots";
import { defineModule, idParts, pageOf, privately } from "../core/index.ts";
import { ADDRESSED_ONLY, LIMITS, ROLE_PINGS } from "./config.ts";
import { SETTINGS } from "./settings.ts";
import { MIGRATIONS, questionBy, readState, setStaffDown, utcDay } from "./store.ts";
import { askCommand, asked, onMessage, reaskEdited, reaskTimer } from "./ask.ts";
import { AGENT, AGENT_NAME, agentTimer, aiPaused, onAgentEnd } from "./agent.ts";
import { answerClick, eraseQuestion, questionsDeleted, ticketOpened } from "./answers.ts";
import { cardClick, cardTimer, redrawTimer, settingsChanged, staffPress, weeklySummary, workQuestion } from "./staff.ts";
import { noteFormSent, notesClick, notesCommand, saveTicked, tipFor } from "./notes.ts";
import { exportCommand, importCommand, importTimer, syncDeleted, syncEdited } from "./importer.ts";
import { panelLines, unansweredCard } from "./views.ts";
import { helpdeskApi } from "./api.ts";
import { TOOLS } from "./tools.ts";
import { dashboardUi } from "./dashboard.ts";

const STAFF = { requires: ["manageMessages" as const], ephemeral: true };
const COMMANDS: Command[] = [
  { name: "ask", group: "faq", description: "Ask the help desk privately", ephemeral: true, options: [{ name: "question", description: "What you want to know", type: "string", required: true }] },
  { name: "note", group: "faq", description: "Add a note the help desk answers from", requires: ["manageMessages"], modal: "helpdesk-note" },
  { name: "notes", group: "faq", description: "See, replace or remove the notes", ...STAFF },
  {
    name: "import-notes", group: "faq", description: "Make notes from a channel or a file", ...STAFF, options: [
      { name: "channel", description: "A channel like #rules", type: "channel", channelTypes: ["text", "announcement"] },
      { name: "file", description: "A .txt or .md file", type: "attachment", fileTypes: [".txt", ".md"] },
    ],
  },
  { name: "export-notes", group: "faq", description: "Download every note as a file", ...STAFF },
  { name: "unanswered", group: "faq", description: "Questions the help desk couldn't answer", ...STAFF },
];

/** The forms: a note (`faq note`, Replace), a staff answer (Answer on a help request), Teach me the answer. */
const FORMS: Record<string, Modal> = {
  "helpdesk-note": { title: "Help desk note", fields: [
    { id: "title", label: "Question or topic", style: "short", max: 100, required: true, placeholder: "How do I get verified?" },
    { id: "body", label: "Answer", style: "paragraph", max: LIMITS.noteChars, required: true, description: "Everyone can get this answer, so leave out anything private." },
    { id: "also", label: "Other ways people ask", style: "short", max: 300, required: false, placeholder: "verify, verification, member role" },
  ] },
  "helpdesk-reply": { title: "Answer the question", fields: [
    { id: "answer", label: "Your answer", style: "paragraph", max: LIMITS.noteChars, required: true, description: "I'll post it in their channel and mention them." },
    { type: "checkbox", id: "save", label: "Save it as a note for everyone", default: false },
    { id: "title", label: "Note title", style: "short", max: 100, required: false, description: "If you save a note, give it a title." },
  ] },
  "helpdesk-teach": { title: "Teach me the answer", fields: [
    { id: "answer", label: "The answer", style: "paragraph", max: LIMITS.noteChars, required: true },
    { id: "title", label: "Note title", style: "short", max: 100, required: true, description: "What the note answers, in a few words." },
    { type: "checkbox", id: "tell", label: "Tell the person who asked", default: true, description: "Only for questions from the last 7 days." },
  ] },
  // A question asked privately (`faq ask`): they can't be told where they asked, so the answer helps only as a note,
  // which starts unticked, and its title is the staff's own (their words stay out).
  "helpdesk-teach-private": { title: "Teach me the answer", fields: [
    { id: "answer", label: "The answer", style: "paragraph", max: LIMITS.noteChars, required: true },
    { type: "checkbox", id: "save", label: "Save it as a note for everyone", default: false, description: "Everyone can get a note's answer, so leave out anything private." },
    { id: "title", label: "Note title", style: "short", max: 100, required: true, description: "They asked privately, so write your own. I won't use their words." },
  ] },
};

export default defineModule({
  id: "helpdesk",
  title: "Help desk",
  description: "Answers members' questions from the staff's notes.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  ui: dashboardUi,
  // Its staff buttons check core.isStaff (no flag needed); its weekly summary follows the server's time zone.
  staff: true,
  timezone: true,
  // history: imports. edits: synced notes and deleted questions. mentionRoles (with ROLE_PINGS): Ping a role on staff
  // cards. Help channels and their threads need every message ("all"), unless ADDRESSED_ONLY.
  manifest: {
    history: true, edits: true, commands: COMMANDS, modals: FORMS, agents: { [AGENT_NAME]: AGENT },
    ...(ROLE_PINGS ? { mentionRoles: true as const } : {}),
    ...(ADDRESSED_ONLY ? { messageEvents: "addressed" as const } : {}),
  },
  hidden: () => [...(ADDRESSED_ONLY ? ["helpChannels" as const] : []), ...(ROLE_PINGS ? [] : ["pingRole" as const])],

  message: (event, ctx, core) => onMessage(event, ctx, core),

  async command(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return;
    if (event.name === "ask") return askCommand(event, ctx, core);
    if (event.name === "notes") return notesCommand(guild, ctx, core);
    if (event.name === "import-notes") return importCommand(event, ctx, core);
    if (event.name === "export-notes") return exportCommand(event, ctx, core);
    if (event.name === "unanswered") return void (await ctx.reply(await unansweredCard(ctx, core, guild, 0, await tipFor(ctx, core, guild))));
  },

  async interaction(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return;
    const [action = "", id, page] = idParts(event.customId);
    if (action === "helped" || action === "unhelped" || action === "staff") return answerClick(event, ctx, core);
    if (action === "card") return cardClick(event, ctx, core);
    // Everything below is `faq note`'s form (it submits with the command's name), or a button on `faq unanswered`'s or
    // `faq notes`' private reply (or Replace's form): the command was allowed when it ran, and a form or reply stays
    // open, so each press checks the presser fresh, as the help requests cards do (staffPress), before anything is
    // read, shown or written. Manage Messages on the press counts here as well: it's what the commands take.
    if (!(await staffPress(event, ctx, core, true))) return;
    if (event.customId === "note" || action === "replace") return noteFormSent(event, ctx, core);
    if (action === "unans") {
      if (event.message) await ctx.discord.edit(event.message.id, await unansweredCard(ctx, core, guild, pageOf(event.customId, "helpdesk:unans")));
      return;
    }
    if (action === "teach" || action === "dismiss") {
      // The same plain function as the help requests cards and the page: shown, still unanswered (so a stale list can't
      // answer or dismiss a question twice), the cards marked. staffPress has checked the presser.
      const result = await workQuestion(ctx, core, guild, event.user, Number(id), action, {
        answer: event.fields?.answer, title: event.fields?.title, tell: event.checked?.tell, save: action === "teach" ? saveTicked(event) : false,
      }, { manager: true, say: text => ctx.reply(privately(text)) });
      if (action === "dismiss" && result.ok && event.message) await ctx.discord.edit(event.message.id, await unansweredCard(ctx, core, guild, Number(page) || 0));
      return;
    }
    return notesClick(event, ctx, core);
  },

  agent: (event, ctx, core) => onAgentEnd(event, ctx, core),

  timer: (timer, ctx, core) => (timer.kind === "weekly" ? weeklySummary(timer, ctx, core) : timer.kind === "card" ? cardTimer(timer, ctx, core)
    : timer.kind === "redraw" ? redrawTimer(timer, ctx, core)
    : timer.kind === "reask" ? reaskTimer(timer, ctx, core)
    : timer.kind === "import" ? importTimer(timer, ctx, core) : agentTimer(timer, ctx, core)),

  // A ticket opened from Ask the staff's button: the question it carries is with the staff now.
  on: { "tickets:opened": (data, ctx, core) => ticketOpened(data.guild, data.ticket.opener, ctx, core) },

  async messageEdited(event, ctx, core) {
    if (!event.guild || !event.message?.id) return;
    const { id, content } = event.message;
    const row = await questionBy(ctx, event.guild, "message_id", id);
    const question = row?.channel_id === event.channel;
    if (row && question) {
      const text = asked(content, true);
      // Keep a quiet question's mentions for the same skip check a new help-channel message gets.
      const wording = row.quiet && text ? content.trim() : text;
      if (!(await reaskEdited(event, ctx, core, row, wording))) await eraseQuestion(ctx, core, event.guild, row, !text);
    }
    await syncEdited(event, ctx, core, question);
  },

  async messageDeleted(event, ctx, core) {
    await syncDeleted(event, ctx, core);
    await questionsDeleted(event, ctx, core);
  },

  settingsChanged,

  // /settings' Recheck on the help requests channel: offer it on answers again.
  recheck: async (guild, _purpose, ctx) => setStaffDown(ctx, guild, ""),

  async sweep(sweep, ctx) {
    if (!sweep.daily) return;
    // Questions hold members' messages: 30 days, answered or not. Daily counts: 180 days. A person's day: until it is over.
    await ctx.sql.exec("delete from helpdesk_questions where asked_at < ?", Date.now() - LIMITS.keepMs);
    await ctx.sql.exec("delete from helpdesk_days where day < ?", utcDay(Date.now() - LIMITS.daysKept * 86_400_000));
    await ctx.sql.exec("delete from helpdesk_people where day < ? and told < ?", utcDay(), utcDay());
  },

  panelText: async (guild, ctx, core) => panelLines(ctx, core, guild, aiPaused(await readState(ctx, guild))),

  api: (ctx, core) => helpdeskApi(ctx, core),

  tools: TOOLS,
});

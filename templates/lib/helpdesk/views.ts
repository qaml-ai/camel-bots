// What staff see privately: the notes list and a note, the questions it couldn't answer, and the lines on its
// /settings page. Change the look here; the words are COPY's (config.ts). Built without `ephemeral`, since a page
// button edits them (an edit takes none): a reply to a click adds it.
import type { Ctx, LayoutComponent, LayoutContainer, LayoutMessage, Row } from "camel-bots";
import { COLORS, card, channelMention, escapeMarkdown, fillTemplate, fitText, pager, roleMention, timestamp } from "../core/index.ts";
import { COPY, LIMITS } from "./config.ts";
import type { HelpdeskCore } from "./settings.ts";
import { allNotes, unansweredGroups, weekCounts, type Note } from "./store.ts";

const NOTES_PAGE = 10;
const QUESTIONS_PAGE = 5;

/** Whether a role lets everyone mention it: null when the bot can't read roles (listRoles needs `roles` or `moderation`). */
async function mentionable(ctx: Ctx, guild: string, role: string): Promise<boolean | null> {
  try {
    return (await ctx.discord.listRoles(guild)).find(found => found.id === role)?.mentionable ?? null;
  } catch {
    return null;
  }
}

/** The Help desk page's lines under its settings: the notes, this week, and what to know. */
export async function panelLines(ctx: Ctx, core: HelpdeskCore, guild: string, paused: boolean): Promise<string> {
  const groups = await ctx.sql.query<{ source: string; channel: string; n: number }>(
    "select source, source_channel as channel, count(*) as n from helpdesk_notes where guild_id = ? group by source, source_channel order by n desc", guild);
  const total = groups.reduce((sum, group) => sum + group.n, 0);
  // "9 from #rules, 5 added by staff": one part per channel imported, and one per other kind of source.
  const templates: Record<string, string> = { setup: COPY.countSetup, file: COPY.countFile, tickets: COPY.countTickets };
  const parts = new Map<string, { template: string; channel: string; n: number }>();
  for (const { source, channel, n } of groups) {
    const key = source === "import" ? `#${channel}` : templates[source] ? source : "staff";
    const part = parts.get(key) ?? { template: source === "import" ? COPY.countChannel : templates[source] ?? COPY.countStaff, channel, n: 0 };
    parts.set(key, { ...part, n: part.n + n });
  }
  const sources = [...parts.values()].map(part => fillTemplate(part.template, { n: part.n, channel: channelMention(part.channel) })).join(", ");
  const week = await weekCounts(ctx, guild);
  const lines = [
    total ? fillTemplate(COPY.panelNotes, { n: total, sources }) : COPY.panelNoNotes,
    fillTemplate(COPY.panelWeek, { a: week.answered, h: week.helpful, u: week.unhelpful, k: week.unanswered }),
    COPY.panelHear,
  ];
  if (paused) lines.push(COPY.panelPaused);
  const role = (await core.settings(guild)).pingRole;
  if (role) {
    const can = await mentionable(ctx, guild, role);
    if (can !== true) lines.push(fillTemplate(can === false ? COPY.panelRoleMuted : COPY.panelRoleMaybe, { role: roleMention(role) }));
  }
  return lines.join("\n");
}

/** Where a note came from: "from #rules", "added by Sam", "from the bot's setup". */
export function sourceLabel(note: Note): string {
  if (note.source === "import") return fillTemplate(COPY.sourceImport, { channel: channelMention(note.source_channel) });
  if (note.source === "setup") return COPY.sourceSetup;
  if (note.source === "file") return fillTemplate(COPY.sourceFile, { file: escapeMarkdown(note.source_file) });
  if (note.source === "tickets") return COPY.sourceTickets;
  return fillTemplate(COPY.sourceStaff, { name: escapeMarkdown(note.author_name || "staff") });
}

/** One page of `faq notes`, ten notes a page, with a select to see one. */
export async function notesCard(ctx: Ctx, guild: string, page: number, tip: string): Promise<LayoutMessage> {
  const notes = await allNotes(ctx, guild);
  const pages = Math.max(1, Math.ceil(notes.length / NOTES_PAGE));
  const at = Math.min(Math.max(0, page), pages - 1);
  const shown = notes.slice(at * NOTES_PAGE, (at + 1) * NOTES_PAGE);
  const lines = shown.map(note => {
    const warn = note.unhelpful >= note.helpful + 3 ? "⚠️ " : "";
    const head = fillTemplate(COPY.noteLine, { number: note.id, title: escapeMarkdown(note.title), source: sourceLabel(note) });
    return `${warn}${head}\n${fillTemplate(COPY.noteStats, { uses: note.uses, helpful: note.helpful, unhelpful: note.unhelpful })}`;
  });
  const select: Row | null = shown.length ? {
    type: "row", components: [{
      type: "select", customId: "helpdesk:pick", placeholder: COPY.pickNote,
      options: shown.map(note => ({ label: fitText(`${note.id}. ${note.title}`, 100), value: String(note.id) })),
    }],
  } : null;
  return card({
    title: fillTemplate(COPY.notesTitle, { n: notes.length }), text: [...(lines.length ? lines : [COPY.noNotesYet]), ...(tip ? [tip] : [])],
    rows: [select, pager("helpdesk:notes", at, pages)], footer: COPY.notesFooter,
  });
}

/** One note, privately, with Replace (the form) and Remove. */
export function noteView(guild: string, note: Note): LayoutMessage {
  const source = sourceLabel(note);
  const text = [
    note.body,
    ...(note.also ? [fillTemplate(COPY.noteAlso, { also: escapeMarkdown(note.also) })] : []),
    fillTemplate(COPY.noteUsed, { source: source.charAt(0).toUpperCase() + source.slice(1), n: note.uses }),
    COPY.formEmpty,
    ...(note.source === "import" && note.source_message ? [fillTemplate(COPY.fromChannel, { channel: channelMention(note.source_channel) })] : []),
  ];
  return card({
    title: escapeMarkdown(note.title), text,
    rows: [{ type: "row", components: [
      { type: "button", customId: `helpdesk:replace:${note.id}`, label: COPY.replace, style: "secondary", modal: "helpdesk-note" },
      { type: "button", customId: `helpdesk:remove:${note.id}`, label: COPY.remove, style: "danger" },
    ] }],
  });
}

/** `faq unanswered`: the questions it couldn't answer in the last 30 days, five a page, each with Answer and Dismiss. */
export async function unansweredCard(ctx: Ctx, guild: string, page: number, tip = ""): Promise<LayoutMessage> {
  const groups = await unansweredGroups(ctx, guild, Date.now() - LIMITS.keepMs);
  if (!groups.length) return card({ title: COPY.unansweredHeading, text: [COPY.unansweredEmpty, ...(tip ? [tip] : [])] });
  const pages = Math.ceil(groups.length / QUESTIONS_PAGE);
  const at = Math.min(Math.max(0, page), pages - 1);
  const components: Array<Exclude<LayoutComponent, LayoutContainer>> = [
    { type: "text", content: `## ${COPY.unansweredHeading}` },
    { type: "text", content: fillTemplate(COPY.unansweredSub, { n: groups.length }) },
  ];
  for (const row of groups.slice(at * QUESTIONS_PAGE, (at + 1) * QUESTIONS_PAGE)) {
    const question = escapeMarkdown(fitText(row.text.replace(/\s+/g, " "), 300));
    components.push({ type: "text", content: fillTemplate(COPY.unansweredItem, { question, name: escapeMarkdown(row.user_name), time: timestamp(row.asked_at), k: row.times }) });
    components.push({ type: "row", components: [
      { type: "button", customId: `helpdesk:teach:${row.id}`, label: COPY.answer, style: "primary", modal: "helpdesk-teach" },
      { type: "button", customId: `helpdesk:dismiss:${row.id}:${at}`, label: COPY.dismiss, style: "secondary" },
    ] });
  }
  const paging = pager("helpdesk:unans", at, pages);
  if (paging) components.push(paging);
  if (tip) components.push({ type: "text", content: tip });
  return { layout: [{ type: "container", accentColor: COLORS.brand, components }] };
}

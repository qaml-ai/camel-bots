// The help requests channel: help requests (Ask the staff), each unanswered question (with Tell staff "Each one"),
// safety alerts and the weekly summary, all through core.post. Every button on these cards is `helpdesk:card:…` and
// checks core.isStaff (General's staff roles, or the owner), since anyone who can see the channel can press them.
// Staff who press Ping me are mentioned on new help requests and safety alerts, and so is Ping a role when it's set.
import type { Ctx, InteractionEvent, LayoutComponent, LayoutContainer, LayoutMessage, Row } from "camel-bots";
import {
  COLORS, card, channelMention, escapeMarkdown, fillTemplate, fitText, idParts, nextRepeat, privately, roleMention, timestamp, userMention, type Timer,
} from "../core/index.ts";
import { COPY, LIMITS } from "./config.ts";
import type { HelpdeskCore, HelpdeskSettings } from "./settings.ts";
import { closeSameWording, getQuestion, readState, setStaffDown, unansweredGroups, updateQuestion, weekCounts, type Question } from "./store.ts";
import { isAnswer, messageLink, refreshAnswer, staffWay } from "./answers.ts";
import { saveNote, teach } from "./notes.ts";
import { unansweredCard } from "./views.ts";

export type CardKind = "request" | "unanswered" | "safety";
/** Refusals that mean the channel won't work until staff fix it: answers stop offering it until then. */
const DOWN: readonly string[] = ["stopped", "not_added", "no_permission", "no_access", "gone"];

/** "> " before each line. */
export const quoted = (text: string) => text.split("\n").map(line => `> ${line}`).join("\n");

/** The ping list: up to LIMITS.pings people who pressed Ping me. */
async function pingList(ctx: Ctx, guild: string): Promise<string[]> {
  const rows = await ctx.sql.query<{ user_id: string }>("select user_id from helpdesk_pings where guild_id = ? order by rowid limit ?", guild, LIMITS.pings);
  return rows.map(row => row.user_id);
}

/** Where a question was asked, as a card's small line. */
function whereLine(guild: string, row: Question, kind: CardKind): string {
  const time = timestamp(row.asked_at);
  if (row.mode === "private") return COPY.askedPrivately;
  if (row.message_id) {
    const link = messageLink(guild, row.channel_id, row.message_id);
    return fillTemplate(kind === "safety" ? COPY.safetyIn : COPY.askedIn, { channel: channelMention(row.channel_id), time, link });
  }
  return row.channel_id ? fillTemplate(COPY.askedThrough, { channel: channelMention(row.channel_id), time }) : fillTemplate(COPY.askedInVoice, { time });
}

/** Whether staff can answer back in the question's channel (not a private question, nor a voice call's). */
const canAnswer = (row: Question) => row.mode !== "private" && row.channel_id !== "" && row.user_id !== "";

function cardButtons(row: Question, kind: CardKind): Row | null {
  if (row.card_done) return null;
  const button = (action: string, label: string, style: "primary" | "secondary" | "success", modal?: string) =>
    ({ type: "button" as const, customId: `helpdesk:card:${action}`, label, style, ...(modal ? { modal } : {}) });
  const buttons = kind === "unanswered"
    ? [button(`teach:${row.id}`, COPY.answer, "primary", "helpdesk-teach"), button(`dismiss:${row.id}`, COPY.dismiss, "secondary")]
    : [
      ...(row.claimed_by ? [] : [button(`take:${row.id}`, COPY.take, "primary")]),
      ...(kind === "request" && canAnswer(row) ? [button(`answer:${row.id}`, COPY.answer, "secondary", "helpdesk-reply")] : []),
      button(`done:${row.id}`, COPY.done, "success"),
    ];
  return { type: "row", components: [...buttons, button("ping", COPY.pingMe, "secondary")] };
}

/** A card, from its question's row. `mentions`: the line above its heading, when it's first posted. */
export function cardMessage(guild: string, row: Question, kind: CardKind, mentions = ""): LayoutMessage {
  const name = escapeMarkdown(row.user_name);
  const title = kind === "safety" ? fillTemplate(COPY.safetyTitle, { name })
    : kind === "unanswered" ? fillTemplate(COPY.unansweredTitle, { name })
    : row.user_id ? fillTemplate(COPY.requestTitle, { name }) : COPY.someoneInVoice;
  const texts = [...(mentions ? [mentions] : []), `## ${title}`, quoted(fitText(row.text, 500))];
  if (kind !== "safety") texts.push(`${COPY.iSaid}\n${isAnswer(row.mode) && row.answer ? fitText(row.answer, 300) : COPY.iDidntKnow}`);
  texts.push(whereLine(guild, row, kind));
  const lines = JSON.parse(row.card_lines || "[]") as string[];
  if (lines.length) texts.push(lines.join("\n"));
  const buttons = cardButtons(row, kind);
  const components: Array<Exclude<LayoutComponent, LayoutContainer>> = texts.map(content => ({ type: "text", content }));
  if (buttons) components.push(buttons);
  return { layout: [{ type: "container", accentColor: row.card_done ? COLORS.muted : COLORS.brand, components }] };
}

/** Post a card for a question in the help requests channel; false when there is none or it refused. */
export async function postCard(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, kind: CardKind, settings: HelpdeskSettings): Promise<boolean> {
  const channel = settings.staffChannel;
  if (!channel) return false;
  const people = kind === "unanswered" ? [] : await pingList(ctx, guild);
  const mentions = [...people.map(userMention), ...(settings.pingRole ? [roleMention(settings.pingRole)] : [])].join(" ");
  const posted = await core.post({ guild, channel, purpose: kind }, cardMessage(guild, row, kind, mentions));
  if (!posted.ok) {
    if (DOWN.includes(posted.problem)) await setStaffDown(ctx, guild, channel);
    return false;
  }
  await updateQuestion(ctx, guild, row.id, { card_id: posted.id, card_kind: kind });
  return true;
}

/** Show a card's row as it is now (its message is the click's). */
async function refreshCard(event: InteractionEvent, ctx: Ctx, guild: string, row: Question, lines: string[], change: { card_done?: number; claimed_by?: string; status?: string }) {
  const next = { ...row, ...change, card_lines: JSON.stringify(lines) };
  await updateQuestion(ctx, guild, row.id, { card_lines: next.card_lines, ...change });
  if (event.message) await ctx.discord.edit(event.message.id, cardMessage(guild, next, (row.card_kind || "request") as CardKind));
}

/** A button on a card in the help requests channel (`helpdesk:card:<action>[:<question>]`): staff only. */
export async function cardClick(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  const [, action = "", id] = idParts(event.customId);
  if (!(await core.isStaff(guild, event.user.id))) return void (await ctx.reply(privately(COPY.onlyStaffCan)));
  if (action === "ping") return togglePing(ctx, guild, event.user.id);
  if (action === "list") return void (await ctx.reply({ ...(await unansweredCard(ctx, guild, 0)), ephemeral: true }));
  const row = await getQuestion(ctx, guild, Number(id));
  if (!row) return void (await ctx.reply(privately(COPY.gone)));
  const staff = escapeMarkdown(event.user.name);
  const lines = JSON.parse(row.card_lines || "[]") as string[];
  if (action === "take") {
    if (row.claimed_by) return refreshCard(event, ctx, guild, row, lines, {});
    return refreshCard(event, ctx, guild, row, [...lines, fillTemplate(COPY.onIt, { staff })], { claimed_by: event.user.name });
  }
  if (action === "done") return refreshCard(event, ctx, guild, row, [...lines, fillTemplate(COPY.doneBy, { staff })], { card_done: 1 });
  if (action === "dismiss") {
    await closeSameWording(ctx, guild, row.norm, "dismissed");
    return refreshCard(event, ctx, guild, row, [...lines, fillTemplate(COPY.dismissedBy, { staff })], { card_done: 1, status: "dismissed" });
  }
  if (action === "answer") return staffAnswer(event, ctx, core, row, lines);
  if (action === "teach" && (await teach(event, ctx, core, row))) {
    return refreshCard(event, ctx, guild, row, [...lines, fillTemplate(COPY.answeredBy, { staff }), COPY.savedAsNote], { card_done: 1 });
  }
}

async function togglePing(ctx: Ctx, guild: string, user: string): Promise<void> {
  const removed = await ctx.sql.exec("delete from helpdesk_pings where guild_id = ? and user_id = ?", guild, user);
  if (!removed.changes) await ctx.sql.exec("insert into helpdesk_pings (guild_id, user_id) values (?, ?) on conflict do nothing", guild, user);
  await ctx.reply(privately(removed.changes ? COPY.pingOff : COPY.pingOn));
}

/**
 * Answer the question (the form on a help request): posted in the question's channel with a mention, or, where the
 * bot can't post, added to its own earlier reply there. Ticked, it's saved as a note too.
 */
async function staffAnswer(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore, row: Question, lines: string[]): Promise<void> {
  const guild = event.guild!;
  const answer = (event.fields?.answer ?? "").trim();
  if (!answer || !canAnswer(row)) return;
  const staff = escapeMarkdown(event.user.name);
  const saved = event.checked?.save === true
    && (await saveNote(ctx, guild, { title: fitText(row.text, 100), body: fitText(answer, LIMITS.noteChars), also: fitText(row.text, 300), source: "staff", author: event.user })) !== null;
  if (saved) await closeSameWording(ctx, guild, row.norm, "answered");
  const said = [...lines, fillTemplate(COPY.answeredBy, { staff }), ...(saved ? [COPY.savedAsNote] : [])];
  await refreshCard(event, ctx, guild, row, said, { status: "answered" });
  const text = `${fillTemplate(COPY.staffAnswered, { member: userMention(row.user_id), staff })}\n${quoted(fitText(row.text, 500))}\n${answer}`;
  try {
    await ctx.discord.send(row.channel_id, fitText(text, 2_000));
    return;
  } catch (error) {
    console.warn(`[helpdesk] staff answer not posted in ${row.channel_id}: ${error}`);
  }
  // It can't post there (only mentioned, never added): the answer goes on its own reply, and staff get the link.
  const where = channelMention(row.channel_id);
  if (!row.answer_id) return void (await ctx.reply(privately(fillTemplate(COPY.couldntReach, { channel: where }))));
  const block = `${fillTemplate(COPY.staffAnsweredHere, { staff })}\n${fitText(answer, 1_200)}`;
  await updateQuestion(ctx, guild, row.id, { staff_answer: block });
  await refreshAnswer(ctx, guild, { ...row, staff_answer: block }, staffWay(core, await core.settings(guild), await readState(ctx, guild)));
  await ctx.reply(privately(fillTemplate(COPY.couldntPost, { channel: where, link: messageLink(guild, row.channel_id, row.answer_id) })));
}

/** The next Monday 10:00 in the server's time zone: the weekly summary's timer. */
export async function armWeekly(core: HelpdeskCore, guild: string, after = Date.now()): Promise<void> {
  const at = nextRepeat({ kind: "weekly", time: "10:00", days: [1] }, after, await core.timezone(guild));
  await core.timers.set({ guild, kind: "weekly", key: "summary", when: new Date(at) });
}

/** The weekly summary (Tell staff "Once a week"), when the week had a question. */
export async function weeklySummary(timer: Timer, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = timer.guild;
  await armWeekly(core, guild, Math.max(Date.now(), timer.due) + 60_000);
  const settings = await core.settings(guild);
  if (settings.unknownToStaff !== "weekly" || !settings.staffChannel) return;
  const week = await weekCounts(ctx, guild);
  if (!week.asked) return;
  const top = (await unansweredGroups(ctx, guild, Date.now() - 7 * 86_400_000)).sort((a, b) => b.times - a.times).slice(0, 5);
  const asked = top.map(row => fillTemplate(COPY.weeklyLine, { question: fitText(row.text, 100).replace(/\n/g, " "), n: row.times }));
  await core.post({ guild, channel: settings.staffChannel, purpose: "weekly" }, card({
    title: COPY.weeklyTitle,
    text: [
      fillTemplate(COPY.weeklyAnswered, { a: week.answered, h: week.helpful, u: week.unhelpful }),
      [fillTemplate(COPY.weeklyUnknown, { k: week.unanswered }), ...asked].join("\n"),
    ],
    rows: [{ type: "row", components: [{ type: "button", customId: "helpdesk:card:list", label: COPY.seeUnanswered, style: "secondary" }] }],
  }));
}

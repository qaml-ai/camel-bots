// What tickets shows: the panel, the welcome card in a ticket, the staff card, the AI's answer, the close request, the
// closed card and the transcript's log card, all from a ticket's row (core's `card`). Change the look here; the words
// are TEXT in config.ts. `refreshCards` edits a ticket's two cards after a change; `sendIn` posts into a ticket.
import type { BotFile, Ctx, LayoutMessage, Message, Row } from "camel-bots";
import { COLORS, card, channelMention, errorText, fillTemplate, fitText, timestamp, userMention } from "../core/index.ts";
import { CLOSED_WINDOW, PRIORITIES, TEXT, TICKET_TYPES, type Panel, type TicketType } from "./config.ts";
import { teamOf, type TicketSettings, type TicketsCore } from "./settings.ts";
import { getState, info, updateTicket, type Ticket } from "./store.ts";

export const fill = fillTemplate;
export const typeOf = (id: string): TicketType | undefined => TICKET_TYPES.find(type => type.id === id);
export const typeName = (t: Ticket) => typeOf(t.type)?.name ?? t.type_name ?? t.type;
export const formName = (type: TicketType) => `tickets-${type.id}`;
/** Mentions of people (and a role's), for a ping line. */
export const mentions = (ids: readonly string[], role = "") => [...ids.map(userMention), role].filter(Boolean).join(" ");
export const stars = (n: number) => "★".repeat(n) + "☆".repeat(5 - n);
/** A sentence with its full stop: "Refund sent" → "Refund sent." */
export const sentence = (text: string) => (/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
/** Mentions typed into forms are shown, never pinged: a zero-width space after the "<". */
export const noPings = (text: string) => text.replace(/<@/g, "<​@").replace(/@(everyone|here)/g, "@​$1");

/** 15 minutes, 1 hour, a day, 2 days: a wait in words. */
export function span(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(ms / 3_600_000);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(ms / 86_400_000);
  return days === 1 ? "a day" : `${days} days`;
}

const button = (customId: string, label: string, emoji?: string, style: "primary" | "secondary" | "success" | "danger" = "secondary", modal?: string) =>
  ({ type: "button" as const, customId, label, style, ...(emoji ? { emoji } : {}), ...(modal ? { modal } : {}) });
const row = (...components: Row["components"]): Row => ({ type: "row", components });
export const joinClaimRow = (n: number) => row(button(`tickets:join:${n}`, TEXT.join, "👋"), button(`tickets:claim:${n}`, TEXT.claim, "🙋", "primary"));
export const pingMeButton = (style: "primary" | "secondary" = "primary") => button("tickets:pingme", TEXT.pingMeLong, "🔔", style);

/** A type's panel button: it opens the type's form when it has questions. */
export function openButton(type: TicketType, primary: boolean, label = type.name): Row["components"][number] {
  return button(`tickets:open:${type.id}`, label, type.emoji, primary ? "primary" : "secondary", type.questions?.length ? formName(type) : undefined);
}

/** A panel's buttons (up to 5 types) or its select (6 to 25). */
export function panelRows(panel: Panel): Row[] {
  const types = panel.types.map(typeOf).filter((type): type is TicketType => !!type).slice(0, 25);
  if (types.length <= 5) return [row(...types.map((type, index) => openButton(type, index === 0)))];
  return [row({
    type: "select", customId: "tickets:open", placeholder: TEXT.pickType,
    options: types.map(type => ({ label: fitText(`${type.emoji} ${type.name}`, 100), value: type.id, description: fitText(type.description, 100) })),
  })];
}

export function panelMessage(panel: Panel): LayoutMessage {
  const types = panel.types.map(typeOf).filter((type): type is TicketType => !!type);
  const lines = types.length <= 5 ? types.map(type => fill(TEXT.typeLine, { emoji: type.emoji, name: type.name, description: type.description })).join("\n") : "";
  const message = card({ title: panel.title, text: [panel.text, lines], rows: panelRows(panel), ...(panel.color !== undefined ? { color: panel.color } : {}) });
  const box = message.layout[0];
  if (panel.image && box?.type === "container") box.components.unshift({ type: "gallery", items: [{ url: panel.image }] });
  return message;
}

/** A short hash of a panel's layout: a stored panel whose hash differs is drawn again when clicked. */
export function panelVersion(panel: Panel): string {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify(panelMessage(panel))) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  return (hash >>> 0).toString(16);
}

/** The private "Fill in the form" card: a select can open only one form, so a type with questions asks this way. */
export function fillInCard(type: TicketType): LayoutMessage {
  return card({ title: `${type.emoji} ${type.name}`, text: TEXT.fillText, ephemeral: true, rows: [row(button(`tickets:open:${type.id}`, TEXT.fillButton, "📝", "primary", formName(type)))] });
}

/** A form's answers and another module's heading and lines, each answer as a quote cut to `max`. */
export function answerBlocks(t: Pick<Ticket, "answers" | "extra">, max: number): string[] {
  const quote = (text: string) => noPings(fitText(text, max)).split("\n").map(line => `> ${line}`).join("\n");
  const answers = t.answers.map(answer => `**${answer.label}**\n${quote(answer.value)}`).join("\n");
  return [
    t.extra.heading ? `**${t.extra.heading}**\n${answers}` : answers,
    (t.extra.lines ?? []).map(line => noPings(fitText(line, 300))).join("\n"),
    (t.extra.tooBig ?? []).map(name => `📎 ${name}: ${TEXT.tooBig}`).join("\n"),
  ];
}

/** When a close request's ticket closes by itself. */
export const closesAt = (t: Ticket, s: TicketSettings) => t.close_asked_at + (s.quietClose ? s.quietClose / 2 : 86_400_000);
/** Whether it waits on the staff (the member wrote last, or only the form's answers are there). */
export const waitsOnStaff = (t: Ticket) => t.last_side === "member";
const aiAnswering = (t: Ticket) => t.ai_state === "waiting" || t.ai_state === "answering";
/** Whether its type's handlers are a team (Ticket staff or the type's own team): only then is there anything to claim. */
const hasTeam = (t: Ticket, s: TicketSettings) => s.staffRoles.length > 0 || teamOf(s, t.type).length > 0;

function memberStatus(t: Ticket, s: TicketSettings): string {
  if (t.status === "closed") return fill(TEXT.closedAt, { when: timestamp(t.closed_at) });
  if (t.close_asked_at) return fill(TEXT.closesUnless, { when: timestamp(closesAt(t, s)) });
  if (aiAnswering(t)) return TEXT.checkingFaq;
  if (t.claimed_by) return fill(TEXT.helping, { staff: userMention(t.claimed_by) });
  return fill(TEXT.waitingSince, { since: timestamp(t.asked_at || t.opened_at) });
}

/** A file the form brought, shown in the welcome card (the message keeps it on every edit). */
function withFiles(message: LayoutMessage, names: readonly string[] = []): LayoutMessage {
  const box = message.layout[0];
  if (box?.type === "container") box.components.splice(1, 0, ...names.map(name => ({ type: "file" as const, url: `attachment://${name}` })));
  return message;
}

/** The welcome card: the first message in a ticket. Edits never ping. */
export function welcomeCard(t: Ticket, s: TicketSettings): LayoutMessage {
  const type = typeOf(t.type);
  const open = t.status === "open";
  const welcome = fill(type?.welcome ?? (t.answers.length ? TEXT.welcomeAnswers : TEXT.welcomeEmpty), { user: userMention(t.opener_id) });
  const buttons = !open ? null : row(
    ...(t.claimed_by ? [button(`tickets:unclaim:${t.number}`, TEXT.unclaim)] : hasTeam(t, s) ? [button(`tickets:claim:${t.number}`, TEXT.claim, "🙋", "primary")] : []),
    button(`tickets:close:${t.number}`, TEXT.close, "🔒", "secondary", "tickets-close"),
  );
  return withFiles(card({
    title: fill(TEXT.welcomeTitle, { emoji: type?.emoji ?? "🎫", name: typeName(t), number: t.number }),
    text: [welcome, ...answerBlocks(t, 700), t.extra.timedOut ? TEXT.timedOut : "", memberStatus(t, s)],
    rows: [buttons, open && !t.staff_message_id ? t.extra.rows?.[0] ?? null : null],
    footer: TEXT.privateLine, color: open ? COLORS.brand : COLORS.muted,
  }), t.extra.files);
}

function staffStatus(t: Ticket, s: TicketSettings): string {
  if (t.close_asked_at) return fill(TEXT.staffCloses, { when: timestamp(closesAt(t, s)) });
  if (aiAnswering(t) && !t.asked_at) return TEXT.staffAi;
  const waiting = waitsOnStaff(t)
    ? fill(TEXT.staffWaiting, { since: timestamp(Math.max(t.last_at, t.asked_at)) })
    : fill(TEXT.answered, { user: userMention(t.opener_id), since: timestamp(t.last_at) });
  return t.claimed_by ? `${fill(TEXT.hasItLine, { staff: userMention(t.claimed_by) })} ${waiting}` : waiting;
}

function notesBlock(t: Ticket): string {
  if (!t.notes.length) return "";
  const newest = t.notes.slice(-3).map(note => fill(TEXT.noteLine, { name: note.name, note: noPings(fitText(note.text, 300)), when: timestamp(note.at) }));
  return [TEXT.notesTitle, ...newest, t.notes.length > 3 ? fill(TEXT.notesMore, { n: t.notes.length - 3 }) : ""].filter(Boolean).join("\n");
}

const ACCENTS = [COLORS.muted, COLORS.brand, COLORS.warn, COLORS.bad];
/** Its file's name: the transcript. */
export const transcriptName = (t: Ticket) => `${t.type}-${t.number}.txt`;
/** Whether it can be reopened (or rated, or copied) now. */
export const inWindow = (t: Ticket, s: TicketSettings, now = Date.now()) =>
  t.status === "closed" && now < t.closed_at + (t.kind === "channel" ? s.deleteAfter : CLOSED_WINDOW);
const closedLine = (t: Ticket) => (t.closed_by ? fill(TEXT.closedBy, { user: userMention(t.closed_by), when: timestamp(t.closed_at), took: span(t.closed_at - t.opened_at) })
  : fill(TEXT.closedByTimer, { when: timestamp(t.closed_at), took: span(t.closed_at - t.opened_at) }));
const ratedLines = (t: Ticket) => (t.rating > 0 ? [fill(TEXT.rated, { stars: stars(t.rating), user: userMention(t.opener_id) }), t.rating_note ? `> ${noPings(fitText(t.rating_note, 500))}` : ""] : []);

/** How a staff card is drawn: `pings`, the lines its first post pings with (an edit never pings), with a Ping me row. */
export interface StaffView { aiOff?: boolean; pings?: string[]; pingMe?: boolean; now?: number }

/** The staff card, one per ticket in the staff channel, edited as the ticket goes. `aiOff`: today's AI budget is used up. */
export function staffCard(t: Ticket, s: TicketSettings, view: StaffView = {}): LayoutMessage {
  const type = typeOf(t.type);
  const name = typeName(t);
  if (t.status === "closed") {
    const message = card({
      title: fill(TEXT.closedTitle, { name, number: t.number }), color: COLORS.muted,
      text: [closedLine(t), t.close_reason ? fill(TEXT.reason, { reason: sentence(t.close_reason) }) : "", t.outcome ? fill(TEXT.outcome, { outcome: t.outcome }) : "",
        ...ratedLines(t), t.summary ? fill(TEXT.summary, { summary: t.summary }) : "",
        s.transcriptChannel && t.transcript_message_id && t.transcript_message_id !== t.staff_message_id ? fill(TEXT.transcriptIn, { channel: channelMention(s.transcriptChannel) }) : ""],
      rows: [inWindow(t, s, view.now) ? row(button(`tickets:reopen:${t.number}`, TEXT.reopen, "🔓")) : null],
    });
    return t.transcript_message_id && t.transcript_message_id === t.staff_message_id ? withFiles(message, [transcriptName(t)]) : message;
  }
  const buttons = row(
    button(`tickets:join:${t.number}`, TEXT.join, "👋"),
    t.claimed_by ? button(`tickets:unclaim:${t.number}`, TEXT.unclaim) : button(`tickets:claim:${t.number}`, TEXT.claim, "🙋", "primary"),
    button(`tickets:note:${t.number}`, TEXT.note, "📝", "secondary", "tickets-note"),
    ...(TICKET_TYPES.length > 1 ? [button(`tickets:move:${t.number}`, TEXT.move, "↪️")] : []),
    button(`tickets:sclose:${t.number}`, TEXT.close, "🔒", "danger", "tickets-staff-close"),
  );
  const priority = row({
    type: "select", customId: `tickets:prio:${t.number}`, placeholder: fill(TEXT.priorityPick, { current: PRIORITIES[t.priority]! }),
    options: PRIORITIES.map((label, index) => ({ label: label.slice(label.indexOf(" ") + 1), value: String(index), ...(index === t.priority && t.priority_by === "ai" ? { description: TEXT.setByAi } : {}) })),
  });
  return card({
    title: fill(TEXT.staffTitle, { emoji: type?.emoji ?? "🎫", name, number: t.number, priority: PRIORITIES[t.priority]! }),
    text: [fill(TEXT.openedBy, { user: userMention(t.opener_id), when: timestamp(t.opened_at), channel: channelMention(t.channel_id) }),
      ...answerBlocks(t, 400), staffStatus(t, s), notesBlock(t), ...(view.pings ?? [])],
    rows: [buttons, priority, view.pingMe ? row(button("tickets:pingme", TEXT.pingMe, "🔔")) : null, t.extra.rows?.[0] ?? null],
    color: ACCENTS[t.priority] ?? COLORS.brand, ...(view.aiOff ? { footer: TEXT.aiOff } : {}),
  });
}

/** The staff channel's first message: one for all staff, so its button shows nobody's state (its answer does). */
export function staffChannelFirst(): LayoutMessage {
  return card({ title: TEXT.firstTitle, text: [TEXT.firstText, TEXT.firstPress], rows: [row(pingMeButton())], footer: TEXT.firstTip });
}

/** The AI's answer in the ticket; without its buttons once the member asked for a person. */
export function aiCard(n: number, answer: string, buttons = true): LayoutMessage {
  return card({
    text: [TEXT.aiTitle, answer, buttons ? TEXT.aiAsk : ""], footer: TEXT.aiDisclaimer,
    rows: buttons ? [row(button(`tickets:solved:${n}`, TEXT.solved, "✅", "success"), button(`tickets:human:${n}`, TEXT.human, "🙋"))] : [],
  });
}

export function closeRequest(n: number, text: string): LayoutMessage {
  return card({ text, rows: [row(button(`tickets:done:${n}`, TEXT.yesClose, "✅", "success"), button(`tickets:keep:${n}`, TEXT.stillNeed, "💬"))] });
}

/**
 * The closed card in the ticket: who closed it and why, a rating (or thanks for one), Reopen and Get a copy while the
 * window lasts; after it, no buttons.
 */
export function closedCard(t: Ticket, s: TicketSettings, now = Date.now()): LayoutMessage {
  const open = inWindow(t, s, now);
  const asks = open && s.ratings && typeOf(t.type)?.rating !== false && t.rating >= 0;
  const reason = t.closed_by ? (t.close_reason ? fill(TEXT.closedByReason, { user: userMention(t.closed_by), reason: sentence(t.close_reason) }) : fill(TEXT.closedByOnly, { user: userMention(t.closed_by) }))
    : sentence(t.close_reason);
  const rate = !asks ? null : t.rating > 0 ? row(button(`tickets:rnote:${t.number}`, TEXT.addComment, "💬", "secondary", "tickets-rating"))
    : row(...[1, 2, 3, 4, 5].map(n => button(`tickets:rate:${t.number}:${n}`, "★".repeat(n))));
  return card({
    title: TEXT.closedCard, color: COLORS.muted,
    text: [reason, t.outcome ? fill(TEXT.outcome, { outcome: t.outcome }) : "", asks ? (t.rating > 0 ? fill(TEXT.thanksRating, { stars: stars(t.rating) }) : TEXT.rateAsk) : ""],
    rows: [rate, open ? row(button(`tickets:reopen:${t.number}`, TEXT.reopen, "🔓"), button(`tickets:copy:${t.number}`, TEXT.getCopy, "📄")) : null],
    footer: open ? fill(TEXT.window, { when: timestamp(t.closed_at + (t.kind === "channel" ? s.deleteAfter : CLOSED_WINDOW)) }) : fill(TEXT.closedLast, { when: timestamp(t.closed_at) }),
  });
}

/** The transcript's card in the Transcripts channel. */
export function logCard(t: Ticket): LayoutMessage {
  const first = t.first_reply_at ? fill(TEXT.logStats, { first: span(t.first_reply_at - (t.asked_at || t.opened_at)), count: t.message_count }) : fill(TEXT.logNoAnswer, { count: t.message_count });
  return withFiles(card({
    title: fill(TEXT.logTitle, { type: typeName(t), number: t.number }), color: COLORS.muted,
    text: [
      fill(TEXT.logOpened, { opener: userMention(t.opener_id), when: timestamp(t.opened_at), by: t.closed_by ? userMention(t.closed_by) : "the bot", took: span(t.closed_at - t.opened_at) }),
      t.close_reason ? fill(TEXT.reason, { reason: sentence(t.close_reason) }) : "", t.outcome ? fill(TEXT.outcome, { outcome: t.outcome }) : "",
      t.summary ? fill(TEXT.summary, { summary: t.summary }) : "", first, ...ratedLines(t), t.kind === "thread" ? fill(TEXT.logLink, { channel: channelMention(t.channel_id) }) : "",
    ],
  }), [transcriptName(t)]);
}

/** Show a private card: in place of the one clicked (an edit can't say `ephemeral`), else as the answer. */
export async function showPrivately(ctx: Ctx, event: { message?: { id: string } }, card: LayoutMessage): Promise<void> {
  const { ephemeral: _, ...shown } = card;
  await (event.message ? ctx.discord.edit(event.message.id, shown) : ctx.reply({ ...shown, ephemeral: true }));
}

/** Whether today's AI budget is used up in this server. */
export const aiOffToday = (day: string) => day === new Date().toISOString().slice(0, 10);

/** Edit a ticket's welcome card and staff card to how it is now (a failed edit is logged: the ticket goes on). */
export async function refreshCards(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, files?: BotFile[]): Promise<void> {
  const s = await core.settings(guild);
  const log = (what: string) => (error: unknown) => core.log(`ticket #${t.number}: its ${what} wasn't updated: ${errorText(error)}`);
  if (t.message_id) await ctx.discord.edit(t.message_id, welcomeCard(t, s), t.channel_id).catch(log("welcome card"));
  if (t.staff_message_id) {
    const staff = staffCard(t, s, { aiOff: aiOffToday((await getState(ctx, guild)).ai_off_day) });
    await ctx.discord.edit(t.staff_message_id, files ? { ...staff, files } : staff, t.staff_channel_id).catch(log("staff card"));
  }
}

/** Whether Discord said the thread or channel is gone. */
export const isGone = (error: unknown) => /Unknown Channel|10003|doesn't exist|Unknown Thread/i.test(errorText(error));

/** A ticket whose thread or channel was deleted by hand: closed, its staff card edited, no transcript. */
export async function markGone(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket): Promise<void> {
  const fields = { status: "closed" as const, closed_at: Date.now(), close_reason: TEXT.deletedReason };
  if (!(await updateTicket(ctx, guild, t.number, fields, "open"))) return;
  Object.assign(t, fields);
  if (t.staff_message_id) await ctx.discord.edit(t.staff_message_id, staffCard(t, await core.settings(guild)), t.staff_channel_id).catch(() => undefined);
  await core.emit("tickets:closed", { guild, ticket: info(t), by: "", reason: TEXT.deletedReason });
}

/**
 * Post into a ticket's thread or channel (the bot's own, so not through core.post). A ticket whose thread was deleted
 * by hand is closed then; other refusals are logged. The message's id, or null.
 */
export async function sendIn(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, message: Message): Promise<string | null> {
  try {
    return (await ctx.discord.send(t.channel_id, message)).id;
  } catch (error) {
    if (isGone(error) && t.status === "open") await markGone(ctx, core, guild, t);
    core.log(`ticket #${t.number}: not sent in its ${t.kind}: ${errorText(error)}`);
    return null;
  }
}

// What tickets shows: the panel, the welcome card in a ticket, the staff card, the AI's answer, the close request, the
// closed card and the transcript's log card, each drawn from a ticket's row (core's `card`). Change the look here; the
// words are TEXT in config.ts. `refreshCards` redraws a ticket's two cards after a change; `sendIn` posts in a ticket.
import type { BotFile, Ctx, LayoutMessage, Message, Row } from "camel-bots";
import { COLORS, card, channelMention, errorText, fillTemplate, fitMessage, fitText, isBusy, privately, timestamp, userMention } from "../core/index.ts";
import { CLOSED_WINDOW, PRIORITIES, TEXT, TICKET_TYPES, type Panel, type TicketType } from "./config.ts";
import { teamOf, type TicketSettings, type TicketsCore } from "./settings.ts";
import { getState, info, save, type Ticket } from "./store.ts";

export const fill = fillTemplate;
export const typeOf = (id: string): TicketType | undefined => TICKET_TYPES.find(type => type.id === id);
/** Its type's name now, or as it was (a type taken out of TICKET_TYPES since). */
export const typeName = (t: Pick<Ticket, "type" | "type_name">) => typeOf(t.type)?.name ?? t.type_name;
export const formName = (type: TicketType) => `tickets-${type.id}`;
/** Mentions of people (and a role's), for a ping line. */
export const mentions = (ids: readonly string[], role = "") => [...ids.map(userMention), role].filter(Boolean).join(" ");
export const stars = (n: number) => "★".repeat(n) + "☆".repeat(5 - n);
/** A sentence with its full stop: "Refund sent" → "Refund sent." */
export const sentence = (text: string) => (/[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
/** Mentions typed into forms, reasons, outcomes and summaries are shown, never pinged: a zero-width space after the "<" (and the "@"). */
export const noPings = (text: string) => text.replace(/<@/g, "<​@").replace(/@(everyone|here)/g, "@​$1");
/** Whether naming someone in the ticket adds nobody to it: they are in it, or it is a channel (a mention adds no one there). */
export const isIn = (t: Pick<Ticket, "kind" | "opener_id" | "members" | "joined" | "helpers">, user: string) =>
  t.kind === "channel" || [t.opener_id, ...t.members, ...t.joined, ...t.helpers].includes(user);
/** Who a message in the ticket may mention: them, or the word "Staff" for someone who isn't in it yet. */
export const named = (t: Ticket, user: string) => (isIn(t, user) ? userMention(user) : TEXT.staffWord);
/** For a `.catch`: null for a Discord error that is a plain "no". A busy one is thrown again, so the run happens later. */
export const orNull = (error: unknown): null => {
  if (isBusy(error)) throw error;
  return null;
};
/** A last answer to a click or command, which a busy Discord must not undo: after Discord was changed, core would undo the writes and the change would stay. Other errors throw. */
export const orBusy = (work: Promise<unknown>): Promise<void> => work.then(() => undefined, error => { if (!isBusy(error)) throw error; });
/** A last touch (a card edited) that must not throw at all, for the same reason. */
export const quietly = (work: Promise<unknown>): Promise<void> => work.then(() => undefined, () => undefined);
/** A private answer to a click or command. */
export const tell = (ctx: Ctx, text: string) => orBusy(ctx.reply(privately(text)));
/**
 * The setup card drawn and shown after a setup step changed Discord (ruling 59): any failure there, busy or not, is
 * logged and never fails the event, so a retry makes nothing twice; they're told the change is saved instead.
 */
export async function showAfterChange(ctx: Ctx, core: TicketsCore, show: () => Promise<unknown>): Promise<void> {
  try {
    await show();
  } catch (error) {
    core.log(`the setup card wasn't shown again: ${errorText(error)}`);
    await ctx.reply(privately(TEXT.setupSaved)).catch(() => undefined);
  }
}
/** After the bot runs out of AI, it waits for the next UTC clock hour to try again. */
export const aiHour = () => new Date().toISOString().slice(0, 13);

/** 15 minutes, 1 hour, a day, 2 days: a wait in words. */
export function span(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000)), hours = Math.round(ms / 3_600_000), days = Math.round(ms / 86_400_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return days === 1 ? "a day" : `${days} days`;
}

type Style = "primary" | "secondary" | "success" | "danger";
export const button = (customId: string, label: string, emoji?: string, style: Style = "secondary", modal?: string) =>
  ({ type: "button" as const, customId, label, style, emoji, modal });
export const row = (...components: Row["components"]): Row => ({ type: "row", components });
export const joinClaimRow = (n: number) => row(button(`tickets:join:${n}`, TEXT.join, "👋"), button(`tickets:claim:${n}`, TEXT.claim, "🙋", "primary"));
export const pingMeButton = (style: Style = "primary", customId = "tickets:pingme") => button(customId, TEXT.pingMeLong, "🔔", style);

const panelTypes = (panel: Panel) => panel.types.map(typeOf).filter((type): type is TicketType => !!type).slice(0, 25);

/** A panel's buttons (up to 5 types; each opens its form when it has questions), or its select (6 to 25). */
export function panelRows(panel: Panel): Row[] {
  const types = panelTypes(panel);
  if (types.length <= 5) {
    return [row(...types.map((type, index) => button(`tickets:open:${type.id}`, type.name, type.emoji, index ? "secondary" : "primary", type.questions?.length ? formName(type) : undefined)))];
  }
  const options = types.map(type => ({ label: fitText(`${type.emoji} ${type.name}`, 100), value: type.id, description: fitText(type.description, 100) }));
  return [row({ type: "select", customId: "tickets:open", placeholder: TEXT.pickType, options })];
}

export function panelMessage(panel: Panel): LayoutMessage {
  const types = panelTypes(panel);
  const lines = types.length > 5 ? "" : types.map(type => fill(TEXT.typeLine, { emoji: type.emoji, name: type.name, description: type.description })).join("\n");
  const message = card({ title: panel.title, text: [panel.text, lines], rows: panelRows(panel), color: panel.color });
  const box = message.layout[0];
  if (panel.image && box?.type === "container") box.components.unshift({ type: "gallery", items: [{ url: panel.image }] });
  return message;
}

/** A short hash of a panel's layout: a stored panel whose hash differs is drawn again when it's clicked. */
export function panelVersion(panel: Panel): string {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify(panelMessage(panel))) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  return (hash >>> 0).toString(16);
}

/** The private "Fill in the form" card: a select opens no form, so a type with questions asks this way. */
export function fillInCard(type: TicketType): LayoutMessage {
  return card({ title: `${type.emoji} ${type.name}`, text: TEXT.fillText, ephemeral: true, rows: [row(button(`tickets:open:${type.id}`, TEXT.fillButton, "📝", "primary", formName(type)))] });
}

/** A form's answers (each a quote, "> " on every line, cut to `max` characters and the first "> ") under another module's heading, then its lines. */
export function answerBlocks(t: Pick<Ticket, "answers" | "extra">, max: number): string[] {
  const quote = (text: string) => fitText(noPings(text).replace(/^/gm, "> "), max + 2);
  const answers = t.answers.map(answer => `**${answer.label}**\n${quote(answer.value)}`).join("\n");
  return [
    t.extra.heading ? `**${t.extra.heading}**\n${answers}` : answers,
    (t.extra.lines ?? []).map(line => noPings(fitText(line, 300))).join("\n"),
    (t.extra.tooBig ?? []).map(name => `📎 ${name}: ${TEXT.tooBig}`).join("\n"),
  ];
}

/** When a close request's ticket closes by itself. */
export const closesAt = (t: Pick<Ticket, "close_asked_at">, s: TicketSettings) => t.close_asked_at + (s.quietClose ? s.quietClose / 2 : 86_400_000);
/** How long staff took to answer first, from when they were asked. Never below 0, whatever a reopen did. */
export const firstAnswer = (t: Pick<Ticket, "first_reply_at" | "asked_at" | "opened_at">) => Math.max(0, t.first_reply_at - (t.asked_at || t.opened_at));
/** Whether it waits on staff (the member wrote last, or only the form's answers are there). */
export const waitsOnStaff = (t: Pick<Ticket, "last_side">) => t.last_side === "member";
/** How long a closed ticket can be reopened, rated or copied. */
const windowMs = (t: Ticket, s: TicketSettings) => (t.kind === "channel" ? s.deleteAfter : CLOSED_WINDOW);
export const inWindow = (t: Ticket, s: TicketSettings, now = Date.now()) => t.status === "closed" && now < t.closed_at + windowMs(t, s);
const aiAnswering = (t: Ticket) => t.ai_state === "waiting" || t.ai_state === "answering";

function memberStatus(t: Ticket, s: TicketSettings): string {
  if (t.status === "closed") return fill(TEXT.closedAt, { when: timestamp(t.closed_at) });
  if (t.close_asked_at) return fill(TEXT.closesUnless, { when: timestamp(closesAt(t, s)) });
  if (t.ai_state === "waiting") return TEXT.checkingFaq;
  if (t.claimed_by) return fill(TEXT.helping, { staff: userMention(t.claimed_by) });
  // Answered from the FAQ: staff haven't been asked, so there is nothing to wait for yet.
  if (t.ai_state === "answering") return "";
  return fill(TEXT.waitingSince, { since: timestamp(Math.max(t.asked_at, t.last_at) || t.opened_at) });
}

/** Files on a card (`attachment://`): a message keeps its files through every edit that shows them. */
function withFiles(message: LayoutMessage, names: readonly string[] = []): LayoutMessage {
  const box = message.layout[0];
  if (box?.type === "container") box.components.splice(1, 0, ...names.map(name => ({ type: "file" as const, url: `attachment://${name}` })));
  return message;
}

/** A card's paragraphs after its title, uncut: card() gives every paragraph an equal share of the layout's 4,000 characters, which cuts a member's report. */
function withText(message: LayoutMessage, texts: readonly string[]): LayoutMessage {
  const box = message.layout[0];
  if (box?.type === "container") box.components.splice(1, 0, ...texts.filter(text => text.trim()).map(content => ({ type: "text" as const, content })));
  return message;
}

/** What the welcome card gives the form's answers of the layout's 4,000 characters (each answer at most 1,000); its own words take the rest. */
const ANSWERS_ROOM = 2_800;

/** The welcome card: the ticket's first message, with the form's answers in full. Claim shows only when a team handles it (one person has nothing to claim). */
export function welcomeCard(t: Ticket, s: TicketSettings): LayoutMessage {
  const type = typeOf(t.type);
  const open = t.status === "open";
  const team = s.staffRoles.length > 0 || teamOf(s, t.type).length > 0;
  const claim = t.claimed_by ? button(`tickets:unclaim:${t.number}`, TEXT.unclaim) : team ? button(`tickets:claim:${t.number}`, TEXT.claim, "🙋", "primary") : null;
  const welcome = fill(type?.welcome ?? (t.answers.length ? TEXT.welcomeAnswers : TEXT.welcomeEmpty), { user: userMention(t.opener_id) });
  const message = card({
    title: fill(TEXT.welcomeTitle, { emoji: type?.emoji ?? "🎫", name: typeName(t), number: t.number }),
    rows: open ? [row(...(claim ? [claim] : []), button(`tickets:close:${t.number}`, TEXT.close, "🔒", "secondary", "tickets-close")), t.staff_message_id ? null : t.extra.rows?.[0] ?? null] : [],
    footer: TEXT.privateLine, color: open ? COLORS.brand : COLORS.muted,
  });
  const answers = answerBlocks(t, Math.min(1_000, Math.floor(ANSWERS_ROOM / Math.max(1, t.answers.length))));
  return withFiles(withText(message, [welcome, ...answers, t.extra.timedOut ? TEXT.timedOut : "", memberStatus(t, s)]), t.extra.files);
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
  const lines = t.notes.slice(-3).map(note => fill(TEXT.noteLine, { name: note.name, note: noPings(fitText(note.text, 300)), when: timestamp(note.at) }));
  if (t.notes.length > 3) lines.push(fill(TEXT.notesMore, { n: t.notes.length - 3 }));
  return [TEXT.notesTitle, ...lines].join("\n");
}

/** How a closed ticket ended, for the closed staff card and the log card. */
function endLines(t: Ticket): string[] {
  return [
    t.close_reason ? fill(TEXT.reason, { reason: noPings(sentence(t.close_reason)) }) : "", t.outcome ? fill(TEXT.outcome, { outcome: noPings(t.outcome) }) : "",
    t.rating > 0 ? fill(TEXT.rated, { stars: stars(t.rating), user: userMention(t.opener_id) }) : "", t.rating_note ? `> ${noPings(fitText(t.rating_note, 500))}` : "",
    t.summary ? fill(TEXT.summary, { summary: noPings(t.summary) }) : "",
  ];
}

/** Its transcript file's name. */
export const transcriptName = (t: Ticket) => `${t.type}-${t.number}.txt`;
const ACCENTS = [COLORS.muted, COLORS.brand, COLORS.warn, COLORS.bad];

/** How a staff card is drawn: `pings`, the lines its first post pings with (an edit never pings), with a Ping me row. */
export interface StaffView { aiOff?: boolean; pings?: string[]; pingMe?: boolean; now?: number }

/** The staff card: one per ticket in the staff channel, edited as the ticket goes. */
export function staffCard(t: Ticket, s: TicketSettings, view: StaffView = {}): LayoutMessage {
  const type = typeOf(t.type), name = typeName(t), n = t.number;
  if (t.status === "closed") {
    const took = span(t.closed_at - t.opened_at), when = timestamp(t.closed_at);
    const onCard = t.transcript_message_id !== "" && t.transcript_message_id === t.staff_message_id;
    return withFiles(card({
      title: fill(TEXT.closedTitle, { name, number: n }), color: COLORS.muted,
      text: [t.closed_by ? fill(TEXT.closedBy, { user: userMention(t.closed_by), when, took }) : fill(TEXT.closedByTimer, { when, took }), ...endLines(t),
        t.transcript_message_id && !onCard && s.transcriptChannel ? fill(TEXT.transcriptIn, { channel: channelMention(s.transcriptChannel) }) : ""],
      rows: [inWindow(t, s, view.now) && !t.extra.gone ? row(button(`tickets:reopen:${n}`, TEXT.reopen, "🔓")) : null],
    }), onCard ? [transcriptName(t)] : []);
  }
  const buttons = row(
    button(`tickets:join:${n}`, TEXT.join, "👋"),
    t.claimed_by ? button(`tickets:unclaim:${n}`, TEXT.unclaim) : button(`tickets:claim:${n}`, TEXT.claim, "🙋", "primary"),
    button(`tickets:note:${n}`, TEXT.note, "📝", "secondary", "tickets-note"),
    ...(TICKET_TYPES.length > 1 ? [button(`tickets:move:${n}`, TEXT.move, "↪️")] : []),
    button(`tickets:sclose:${n}`, TEXT.close, "🔒", "danger", "tickets-staff-close"),
  );
  const options = PRIORITIES.map((label, index) => ({ label: label.slice(label.indexOf(" ") + 1), value: String(index), description: index === t.priority && t.priority_by === "ai" ? TEXT.setByAi : undefined }));
  return card({
    title: fill(TEXT.staffTitle, { emoji: type?.emoji ?? "🎫", name, number: n, priority: PRIORITIES[t.priority]! }),
    text: [fill(TEXT.openedBy, { user: userMention(t.opener_id), when: timestamp(t.opened_at), channel: channelMention(t.channel_id) }),
      ...answerBlocks(t, 400), staffStatus(t, s), notesBlock(t), ...(view.pings ?? [])],
    rows: [buttons, row({ type: "select", customId: `tickets:prio:${n}`, placeholder: fill(TEXT.priorityPick, { current: PRIORITIES[t.priority]! }), options }),
      view.pingMe ? row(button("tickets:pingme", TEXT.pingMe, "🔔")) : null, t.extra.rows?.[0] ?? null],
    color: ACCENTS[t.priority], footer: view.aiOff ? TEXT.aiOff : undefined,
  });
}

/** The staff channel's first message: one for all staff, so its button shows nobody's state (its answer does). */
export const staffChannelFirst = () => card({ title: TEXT.firstTitle, text: [TEXT.firstText, TEXT.firstPress], rows: [row(pingMeButton())], footer: TEXT.firstTip });

/** The AI's answer in the ticket; without its buttons once the member asked for a person. */
export function aiCard(n: number, answer: string, buttons = true): LayoutMessage {
  const rows = buttons ? [row(button(`tickets:solved:${n}`, TEXT.solved, "✅", "success"), button(`tickets:human:${n}`, TEXT.human, "🙋"))] : [];
  return card({ text: [TEXT.aiTitle, answer, buttons ? TEXT.aiAsk : ""], footer: TEXT.aiDisclaimer, rows });
}

export const closeRequest = (n: number, text: string) =>
  card({ text, rows: [row(button(`tickets:done:${n}`, TEXT.yesClose, "✅", "success"), button(`tickets:keep:${n}`, TEXT.stillNeed, "💬"))] });

/** The closed card in the ticket: who closed it and why, a rating (or thanks), Reopen and Get a copy while the window lasts. */
export function closedCard(t: Ticket, s: TicketSettings, now = Date.now()): LayoutMessage {
  const open = inWindow(t, s, now), n = t.number;
  const asks = open && s.ratings && typeOf(t.type)?.rating !== false && t.rating >= 0;
  const by = t.extra.closedHere ? userMention(t.closed_by) : named(t, t.closed_by), reason = noPings(sentence(t.close_reason));
  const said = !t.closed_by ? reason : t.close_reason ? fill(TEXT.closedByReason, { user: by, reason }) : fill(TEXT.closedByOnly, { user: by });
  const rate = !asks ? null : t.rating > 0 ? row(button(`tickets:rnote:${n}`, TEXT.addComment, "💬", "secondary", "tickets-rating"))
    : row(...[1, 2, 3, 4, 5].map(stars => button(`tickets:rate:${n}:${stars}`, "★".repeat(stars))));
  return card({
    title: TEXT.closedCard, color: COLORS.muted,
    text: [said, t.outcome ? fill(TEXT.outcome, { outcome: noPings(t.outcome) }) : "", asks ? (t.rating > 0 ? fill(TEXT.thanksRating, { stars: stars(t.rating) }) : TEXT.rateAsk) : ""],
    rows: [rate, open ? row(button(`tickets:reopen:${n}`, TEXT.reopen, "🔓"), button(`tickets:copy:${n}`, TEXT.getCopy, "📄")) : null],
    footer: open ? fill(TEXT.window, { when: timestamp(t.closed_at + windowMs(t, s)) }) : fill(TEXT.closedLast, { when: timestamp(t.closed_at) }),
  });
}

/** The transcript's card in the Transcripts channel. */
export function logCard(t: Ticket): LayoutMessage {
  const values = { count: t.message_count, first: span(firstAnswer(t)) };
  return withFiles(card({
    title: fill(TEXT.logTitle, { type: typeName(t), number: t.number }), color: COLORS.muted,
    text: [
      fill(TEXT.logOpened, { opener: userMention(t.opener_id), when: timestamp(t.opened_at), by: t.closed_by ? userMention(t.closed_by) : "the bot", took: span(t.closed_at - t.opened_at) }),
      ...endLines(t), fill(t.first_reply_at ? TEXT.logStats : TEXT.logNoAnswer, values), t.kind === "thread" ? fill(TEXT.logLink, { channel: channelMention(t.channel_id) }) : "",
    ],
  }), [transcriptName(t)]);
}

/** Show a private card: in place of the one clicked (an edit can't say `ephemeral`), else as the answer. */
export async function showPrivately(ctx: Ctx, event: { message?: { id: string } }, shown: LayoutMessage): Promise<void> {
  const { ephemeral: _, ...edit } = shown;
  await orBusy(event.message ? ctx.discord.edit(event.message.id, edit) : ctx.reply({ ...edit, ephemeral: true }));
}

/** Redraw a ticket's welcome card and staff card (`files`: the transcript onto the staff card). A failed edit is logged. */
export async function refreshCards(ctx: Ctx, core: TicketsCore, t: Ticket, files?: BotFile[]): Promise<void> {
  const s = await core.settings(t.guild_id);
  const log = (error: unknown) => core.log(`ticket #${t.number}: a card wasn't updated: ${errorText(error)}`);
  if (t.message_id) await ctx.discord.edit(t.message_id, welcomeCard(t, s), t.channel_id).catch(log);
  if (!t.staff_message_id) return;
  const staff = staffCard(t, s, { aiOff: (await getState(ctx, t.guild_id)).ai_off_day === aiHour() });
  await ctx.discord.edit(t.staff_message_id, files ? { ...staff, files } : staff, t.staff_channel_id).catch(log);
}

/** Whether Discord said the thread or channel is gone. */
export const isGone = (error: unknown) => /Unknown Channel|10003|doesn't exist|Unknown Thread/i.test(errorText(error));

/** A ticket whose thread or channel was deleted by hand: closed, its staff card edited, no transcript. */
export async function markGone(ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  if (!(await save(ctx, t, { status: "closed", closed_at: Date.now(), close_reason: TEXT.deletedReason, extra: { ...t.extra, gone: true } }, "open"))) return;
  await refreshCards(ctx, core, { ...t, message_id: "" });
  await core.emit("tickets:closed", { guild: t.guild_id, ticket: info(t), by: "", reason: TEXT.deletedReason });
}

/** Post in a ticket's thread or channel (the bot's own, so not through core.post, but cut to Discord's limits as it does): its message's id, or null. A busy Discord throws, so it runs again later. */
export async function sendIn(ctx: Ctx, core: TicketsCore, t: Ticket, message: Message): Promise<string | null> {
  try {
    const fitted = fitMessage(message);
    return fitted ? (await ctx.discord.send(t.channel_id, fitted)).id : null;
  } catch (error) {
    if (isBusy(error)) throw error;
    core.log(`ticket #${t.number}: not sent in its ${t.kind}: ${errorText(error)}`);
    if (isGone(error) && t.status === "open") await markGone(ctx, core, t);
    return null;
  }
}

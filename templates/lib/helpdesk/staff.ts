// The help requests channel: help requests (Ask the staff), each unanswered question (Tell staff "Each one") and the
// weekly summary, all through core.post. Every button on these cards is `helpdesk:card:…` and checks that the person
// is staff (General's staff roles, the owner, or Manage Server on the press) and not timed out (staffPress's rule),
// since anyone who can see the channel can press them.
// Staff who press Ping me are mentioned on new help requests, and so is Ping a role when it's set.
import type { Button, Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import {
  COLORS, card, channelMention, errorText, escapeMarkdown, fillTemplate, fitText, idParts, isBusy, nextRepeat, privately, roleMention, timestamp, userMention, type Timer,
} from "../core/index.ts";
import { COPY, LIMITS, PAGE, ROLE_PINGS, times } from "./config.ts";
import type { HelpdeskCore, HelpdeskSettings } from "./settings.ts";
import {
  STAFF_POSTED, aiPending, answerHandled, askedPrivately, closeSameWording, discordBusy, dropFinishedDeletion, erasedLine, forgetQuestion, getQuestion, helpRequest, questionMessage, readState, setQuestionCheck,
  setStaffDown, shownRow, teachForm, unansweredGroups, unlessBusy, updateQuestion, waiting, weekCounts, withoutClaim, type Question, type QuestionChange,
} from "./store.ts";
import { isAnswer, messageLink, refreshAnswer, staffWay, unmentioned } from "./answers.ts";
import { saveNote, saveTicked, teachQuestion } from "./notes.ts";
import { forgetUnsynced } from "./importer.ts";
import { named, unansweredCard } from "./views.ts";

/** Who is acting: their Discord id, and their name as cards and notes keep it. */
export type Actor = { id: string; name: string };
/**
 * Why not. staff: not staff here. timedOut: Discord has them timed out. gone: no such question or note in this server.
 * handled: someone did it first, or a newer card took over. cap: the server is at its notes cap. nothing: nothing to do.
 * unsaved, untitled: Teach on a question asked privately, with no note asked for, or no title of the staff's own.
 * done: a help request that's done (or went to a ticket). claimed: Take on a request someone has already.
 */
export type Why = "staff" | "timedOut" | "gone" | "handled" | "done" | "claimed" | "cap" | "nothing" | "unsaved" | "untitled" | "noteNeedsTitle" | "answering";
export type Refused = { ok: false; why: Why; text: string };
/** Done (`text`: what the card or command says to the presser, "" for nothing), or refused (`text`: the card's words). */
export type Result<T = unknown> = ({ ok: true; text: string } & T) | Refused;
export const refuse = (why: Why, text: string): Refused => ({ ok: false, why, text });

/** Staff here, or a page's server manager, and not timed out. Discord's member read is cached for the event. */
export async function mayStaff(core: HelpdeskCore, guild: string, actor: string, manager = false): Promise<Refused | null> {
  if (!manager && !(await core.isStaff(guild, actor))) return refuse("staff", COPY.onlyStaffCan);
  const member = await core.member(guild, actor).catch(error => { if (isBusy(error)) throw error; return null; });
  return (member?.timedOutUntil ?? 0) > Date.now() ? refuse("timedOut", COPY.timedOut) : null;
}

/** Manage Server or Administrator, as the press itself carries them (free, and fresh). */
const managesNow = (event: InteractionEvent) => event.permissions?.some(permission => permission === "manageServer" || permission === "administrator") ?? false;

/**
 * A press on a staff card or a staff command's private reply (the help requests cards, `faq unanswered`'s list,
 * `faq notes`): mayStaff, fresh at each press, with Manage Server (or Administrator) as the press itself carries it
 * (`event.permissions`) counting as the page's manager. On a command's reply (`commandReply`), Manage Messages on the
 * press counts too: it's what the commands take, so whoever may run the command may press its buttons. Never timed
 * out either way. A reply stays pressable after its command was allowed, so being let run the command is no pass. Said
 * privately when refused; true when the press may go on.
 */
export async function staffPress(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore, commandReply = false): Promise<boolean> {
  const commandsTake = commandReply && (event.permissions?.includes("manageMessages") ?? false);
  const refused = await mayStaff(core, event.guild!, event.user.id, managesNow(event) || commandsTake);
  if (refused) await ctx.reply(privately(refused.text));
  return !refused;
}

/** Join or leave the help-request ping list; without `on`, toggle as the card does. */
export async function setPing(ctx: Ctx, guild: string, user: string, on?: boolean): Promise<boolean> {
  if (on === true) {
    await ctx.sql.exec("insert into helpdesk_pings (guild_id, user_id) values (?, ?) on conflict (guild_id, user_id) do nothing", guild, user);
    return true;
  }
  const removed = await ctx.sql.exec("delete from helpdesk_pings where guild_id = ? and user_id = ?", guild, user);
  if (on === false || removed.changes) return false;
  await ctx.sql.exec("insert into helpdesk_pings (guild_id, user_id) values (?, ?)", guild, user);
  return true;
}

/** "request": someone asked the staff; "unanswered": a question it couldn't answer. */
export type CardKind = "request" | "unanswered";
type Card = [message: string, kind: CardKind];
export const cardsOf = (row: Pick<Question, "cards">) => JSON.parse(row.cards || "[]") as Card[];
// A question has at most one card of each kind. Only the older cards list identifies Discord messages.
// The archived lines are bot-written action receipts (with staff display names). The question, answer
// and staff's form fields never go here. The current card's lines and done flag remain the older fields.
type CardState = Partial<Record<CardKind, { channel?: string; done?: number; lines?: string }>>;
const cardState = (row: Question): CardState => JSON.parse(row.card_state);

const STAFF_LABELS = [COPY.onIt, COPY.answeredBy, COPY.doneBy, COPY.dismissedBy].map(label => label.split("{staff}"));
// Keep only the bot's own action labels, which interpolate a staff display name, or the fixed saved-note label.
function actionLines(lines: string): string {
  return JSON.stringify((JSON.parse(lines) as string[]).filter(line => line === COPY.savedAsNote
    || STAFF_LABELS.some(([before, after]) => line.startsWith(before!) && line.endsWith(after!))));
}

/** An erased card still needs its original channel and closed look. Drop any other saved text or message keys. */
export function erasedCardState(row: Question): string {
  const saved = cardState(row), kept: CardState = {};
  for (const kind of ["unanswered", "request"] as const) {
    const state = saved[kind];
    if (state) kept[kind] = { channel: state.channel, done: state.done, lines: state.lines ? actionLines(state.lines) : undefined };
  }
  return JSON.stringify(kept);
}

/** Refusals that mean the channel won't work until staff fix it: answers stop offering it until then. */
const DOWN: readonly string[] = ["stopped", "not_added", "no_permission", "no_access", "gone"];

/** "> " before each line. */
export const quoted = (text: string) => unmentioned(text).split("\n").map(line => `> ${line}`).join("\n");
/** Staff can answer back in the question's channel: not a private question (by its mode or its shape), nor a voice call's. */
const canAnswer = (row: Question) => !askedPrivately(row) && row.channel_id !== "" && row.user_id !== "";

/** Where a question was asked, as a card's small line. */
function whereLine(core: HelpdeskCore, guild: string, row: Question): string {
  const values = { channel: channelMention(row.channel_id), time: timestamp(row.asked_at), link: messageLink(guild, row.channel_id, row.message_id) };
  if (row.mode === "private") return named(core, COPY.askedPrivately);
  if (questionMessage(row)) return fillTemplate(COPY.askedIn, values);
  return fillTemplate(row.channel_id ? COPY.askedThrough : COPY.askedInVoice, values);
}

/** A card, from its question's row. `mentions`: the line above its heading, when it's first posted. */
function cardMessage(core: HelpdeskCore, guild: string, row: Question, kind: CardKind, mentions = ""): LayoutMessage {
  const title = { unanswered: COPY.unansweredTitle, request: row.user_id ? COPY.requestTitle : COPY.someoneInVoice }[kind];
  const texts = [mentions, `## ${fillTemplate(title, { name: escapeMarkdown(row.user_name) })}`, erasedLine(row) || quoted(fitText(row.text, 500))];
  if (!erasedLine(row)) texts.push(`${COPY.iSaid}\n${isAnswer(row.mode) && row.answer ? fitText(row.answer, 300) : COPY.iDidntKnow}`);
  texts.push(whereLine(core, guild, row), (JSON.parse(row.card_lines || "[]") as string[]).join("\n"));
  const button = (action: string, label: string, style: Button["style"], modal?: string): Button =>
    ({ type: "button", customId: `helpdesk:card:${action}`, label, style, ...(modal ? { modal } : {}) });
  const buttons = kind === "unanswered"
    ? [button(`teach:${row.id}`, COPY.answer, "primary", teachForm(row)), button(`dismiss:${row.id}`, COPY.dismiss, "secondary")]
    : [
      ...(row.claimed_by ? [] : [button(`take:${row.id}`, COPY.take, "primary")]),
      ...(canAnswer(row) ? [button(`answer:${row.id}`, COPY.answer, "secondary", "helpdesk-reply")] : []),
      button(`done:${row.id}`, COPY.done, "success"),
    ];
  return { layout: [{ type: "container", accentColor: row.card_done ? COLORS.muted : COLORS.brand, components: [
    ...texts.filter(Boolean).map(content => ({ type: "text" as const, content })),
    ...(row.card_done ? [] : [{ type: "row" as const, components: [...buttons, button("ping", COPY.pingMe, "secondary")] }]),
  ] }] };
}

/**
 * Post a card for its question: "posted" (the card went), "refused" (it didn't), or "busy" (a `card` timer tries in
 * 30 s).
 */
export async function postCard(ctx: Ctx, core: HelpdeskCore, guild: string, id: number, kind: CardKind, settings: HelpdeskSettings): Promise<"posted" | "busy" | "refused"> {
  const channel = settings.staffChannel;
  const row = await getQuestion(ctx, guild, id);
  if (!row || !channel) return "refused";
  const people = kind === "unanswered" ? [] : await ctx.sql.query<{ user_id: string }>("select user_id from helpdesk_pings where guild_id = ? order by rowid limit ?", guild, LIMITS.pings);
  // The one place a role is mentioned, where the ping is meant (mentionRoles makes role mentions ping bot-wide).
  const role = ROLE_PINGS && settings.pingRole ? [roleMention(settings.pingRole)] : [];
  const mentions = [...people.map(person => userMention(person.user_id)), ...role].join(" ");
  // A new card gets its own history. A claim already made in Waiting still belongs to the question.
  const claim = kind === "request" && row.claimed_by ? [fillTemplate(COPY.onIt, { staff: escapeMarkdown(row.claimed_by) })] : [];
  const fresh = { card_done: 0, card_lines: JSON.stringify(claim) };
  const posted = await core.post({ guild, channel, purpose: kind }, cardMessage(core, guild, { ...row, ...fresh }, kind, mentions));
  if (posted.ok) {
    const cards = cardsOf(row);
    const state = cardState(row);
    const previous = cards[cards.length - 1]?.[1];
    if (previous) state[previous] = { ...state[previous], done: row.card_done, lines: actionLines(row.card_lines) };
    state[kind] = { channel };
    await updateQuestion(ctx, guild, id, { cards: JSON.stringify([...cards, [posted.id, kind]]), card_state: JSON.stringify(state), ...fresh });
    // A person asked for help: the "I couldn't answer" card for the same question has done its job, so its buttons go.
    if (kind !== "unanswered") for (const [message, before] of cards) if (before === "unanswered") {
      await ctx.discord.edit(message, supersededCard(core, guild, row, state[before]?.lines), state[before]?.channel ?? channel).catch(() => undefined);
    }
    return "posted";
  }
  if (posted.problem === "busy") {
    await core.timers.set({ guild, kind: "card", key: `${id}-${kind}`, when: 30_000 });
    return "busy";
  }
  if (DOWN.includes(posted.problem)) await setStaffDown(ctx, guild, channel);
  return "refused";
}

/** An "I couldn't answer" card made moot by a help request: greyed, no buttons. Best effort, since it is only tidying. */
function supersededCard(core: HelpdeskCore, guild: string, row: Question, lines = "[]"): LayoutMessage {
  const next = { ...row, card_done: 1, card_lines: JSON.stringify([...(JSON.parse(lines) as string[]), `-# ${COPY.cardSuperseded}`]) };
  return cardMessage(core, guild, next, "unanswered");
}

type CardEdit = { channel: string; body: LayoutMessage };
async function redraw(ctx: Ctx, core: HelpdeskCore, guild: string, key: string, message: string, edit: CardEdit, erased: boolean): Promise<void> {
  await ctx.discord.edit(message, edit.body, edit.channel).catch(async error => {
    if (!discordBusy(error)) return void console.warn(`[helpdesk] card ${message} not redrawn: ${errorText(error)}`);
    // A deletion can retire the row before Discord is ready. Its redacted card is safe to keep for that retry.
    await core.timers.set({ guild, kind: "redraw", key, when: 30_000, data: erased ? edit : null });
  });
}

async function redrawCard(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, [message, kind]: Card): Promise<void> {
  const state = cardState(row)[kind];
  const channel = state?.channel ?? (await core.settings(guild)).staffChannel;
  if (!channel) return void console.warn(`[helpdesk] card ${message} not redrawn: no help requests channel`);
  const body = kind === "unanswered" && cardsOf(row).some(([, other]) => other === "request")
    ? supersededCard(core, guild, row, state?.lines)
    : cardMessage(core, guild, { ...row, card_done: state?.done ?? row.card_done, card_lines: state?.lines ?? row.card_lines }, kind);
  await redraw(ctx, core, guild, `${row.id}-${message}`, message, { channel, body }, Boolean(erasedLine(row)));
}

export async function redrawErasedCards(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question): Promise<void> {
  for (const card of cardsOf(row)) {
    // A pending edit notice must never replace a later deletion notice once the row is gone.
    await core.timers.cancel({ guild, kind: "redraw", key: `${row.id}-${card[0]}` });
    await redrawCard(ctx, core, guild, row, card);
  }
}

export async function redrawTimer(timer: Timer, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const [id, message = ""] = timer.key.split("-");
  const row = await getQuestion(ctx, timer.guild, Number(id));
  const card = row && cardsOf(row).find(([posted]) => posted === message);
  if (row && card) await redrawCard(ctx, core, timer.guild, row, card);
  else if (timer.data) await redraw(ctx, core, timer.guild, timer.key, message, timer.data as unknown as CardEdit, true);
}

/** A card Discord was too busy for (`<question>-<kind>`): posted now, unless it was posted since (or, busy again, in another 30 s). */
export async function cardTimer(timer: Timer, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const [id, kind] = timer.key.split("-") as [string, CardKind];
  const row = await getQuestion(ctx, timer.guild, Number(id));
  if (row && !cardsOf(row).some(([, posted]) => posted === kind)) await postCard(ctx, core, timer.guild, row.id, kind, await core.settings(timer.guild));
}

/** A button on a card in the help requests channel (`helpdesk:card:<action>[:<question>]`): staff only. */
export async function cardClick(event: InteractionEvent, ctx: Ctx, core: HelpdeskCore): Promise<void> {
  const guild = event.guild!;
  const [, action = "", id] = idParts(event.customId);
  const say = (text: string) => ctx.reply(privately(text));
  if (action === "ping" || action === "list") {
    if (!(await staffPress(event, ctx, core))) return;
    if (action === "ping") return void (await say((await setPing(ctx, guild, event.user.id)) ? COPY.pingOn : COPY.pingOff));
    return void (await ctx.reply({ ...(await unansweredCard(ctx, core, guild, 0)), ephemeral: true }));
  }
  // A card press without a message still refuses as gone; it must not become a page action. workQuestion checks the
  // presser (staffPress's rule: Manage Server as the press carries it counts as the page's manager).
  await workQuestion(ctx, core, guild, event.user, Number(id), action as QuestionAction, {
    answer: event.fields?.answer, title: event.fields?.title, tell: event.checked?.tell, save: action === "teach" ? saveTicked(event) : event.checked?.save === true,
  }, { pressed: event.message?.id ?? "", say, manager: managesNow(event) });
}

type QuestionAction = "take" | "done" | "dismiss" | "teach" | "answer";
/** `fallback` (an answer it couldn't post): "reply" when it went into the bot's own reply there, else "none". */
export type Worked = { posted?: boolean; saved?: boolean; told?: boolean; title?: string; same?: number; fallback?: "reply" | "none" };

/** A staff action from a card or page. `say` keeps private card replies at the same point as the work they describe. */
export async function workQuestion(
  ctx: Ctx, core: HelpdeskCore, guild: string, actor: Actor, id: number, action: QuestionAction,
  work: { answer?: string; save?: boolean; title?: string; tell?: boolean },
  options: { pressed?: string; manager?: boolean; followUp?: boolean; say?: (text: string) => Promise<unknown> } = {},
): Promise<Result<Worked>> {
  /**
   * Set once a post Discord can't take back has gone out (an answer, or a tell). From then on Discord being busy never
   * fails the press: that would undo what it saved and leave the post, and a retry would post again. A card edit then
   * waits for a `redraw` timer, and a private reply is skipped.
   */
  let delivered = false;
  const afterPost = (what: string, message: string) => async (error: unknown) => {
    if (!delivered) throw error;
    console.warn(`[helpdesk] ${what} after a post: ${errorText(error)}`);
    if (message && discordBusy(error)) await core.timers.set({ guild, kind: "redraw", key: `${id}-${message}`, when: 30_000 });
  };
  const finish = async (result: Result<Worked>): Promise<Result<Worked>> => {
    if (result.text && options.say) await options.say(result.text).catch(afterPost("private reply", ""));
    return result;
  };
  const refused = await mayStaff(core, guild, actor.id, options.manager);
  if (refused) return finish(refused);
  const row = await getQuestion(ctx, guild, id), helpChannels = (await core.settings(guild)).helpChannels;
  // A question the lists don't show (SHOWN) is gone here too, card or page: Teach would put its words in a note.
  if (!row || !shownRow(row, helpChannels)) return finish(refuse("gone", COPY.gone));
  const cards = cardsOf(row);
  const pressed = options.pressed;
  // The card must be one of this question's own (an old card never acts on another question).
  const current = pressed !== undefined ? cards.find(([message]) => message === pressed) : cards[cards.length - 1];
  const kind = current?.[1];
  if (pressed !== undefined && !kind) return finish(refuse("gone", COPY.gone));
  // An old "I couldn't answer" card (its edit failed) of a question that went on to the staff: its buttons do nothing now.
  if (pressed !== undefined && kind === "unanswered" && cards.some(([, other]) => other !== "unanswered")) return finish(refuse("handled", COPY.cardSuperseded));
  // The question's state now, whoever presses (a card, `faq unanswered`'s list, the page): a stale one can't answer,
  // dismiss or take it twice. The page can also answer a question explicitly marked for follow-up in this call's server.
  if (action === "teach" || action === "dismiss") {
    if (row.status !== "unknown" && row.status !== "unsure") return finish(refuse("handled", COPY.handledAlready));
  } else {
    if (action === "answer" && aiPending(row)) return finish(refuse("answering", PAGE.refusal.answering));
    if (!options.followUp && !waiting(row)) return finish(refuse("done", COPY.doneAlready));
    if (action === "take" && row.claimed_by) return finish(refuse("claimed", fillTemplate(COPY.claimedAlready, { staff: escapeMarkdown(row.claimed_by) })));
    if (action === "answer" && answerHandled(row, options.followUp === true)) return finish(refuse("handled", COPY.handledAlready));
  }
  const closesUnanswered = options.followUp && !helpRequest(row) && action === "answer" && kind === "unanswered" && !row.card_done;
  const fits = closesUnanswered || kind === (action === "teach" || action === "dismiss" ? "unanswered" : "request");
  const staff = escapeMarkdown(actor.name);
  /** The card with more lines (and changes), saved, then shown. */
  const update = async (added: string[], change: QuestionChange) => {
    const release = delivered && !helpRequest(row) && row.claimed_by !== "";
    if (release) change.claimed_by = "";
    const lines = release ? withoutClaim(row) : JSON.parse(row.card_lines || "[]") as string[];
    // A delayed unanswered card can arrive after the request. A press on that older request still closes it.
    if (current && current[0] !== cards.at(-1)?.[0] && change.card_done !== undefined) {
      const state = cardState(row);
      state[current[1]] = { ...state[current[1]], done: change.card_done, lines: actionLines(JSON.stringify([...lines, ...added])) };
      change.card_state = JSON.stringify(state);
    }
    const next = { ...row, ...change, card_lines: JSON.stringify([...lines, ...added]) };
    await updateQuestion(ctx, guild, row.id, { card_lines: next.card_lines, ...change });
    if (change.card_done || delivered) await forgetQuestion(ctx, core, guild, row);
    if (delivered) await setQuestionCheck(ctx, guild, next, "", helpChannels);
    if (next.prompt === "deleted") await redrawErasedCards(ctx, core, guild, next);
    else if (pressed !== undefined && kind) await ctx.discord.edit(pressed, cardMessage(core, guild, next, kind)).catch(afterPost("card", pressed));
    else if (current && fits) {
      const settings = await core.settings(guild);
      await ctx.discord.edit(current[0], cardMessage(core, guild, next, current[1]), cardState(row)[current[1]]?.channel ?? settings.staffChannel ?? undefined)
        .catch(unlessBusy("staff card not updated")).catch(afterPost("card", current[0]));
    }
    await dropFinishedDeletion(ctx, guild, next, helpChannels);
  };
  if (action === "take") {
    await update([fillTemplate(COPY.onIt, { staff })], { claimed_by: actor.name });
    return { ok: true, text: "" };
  }
  if (action === "done") {
    await update([fillTemplate(COPY.doneBy, { staff })], { card_done: 1 });
    return { ok: true, text: "" };
  }
  if (action === "dismiss") {
    const same = await closeSameWording(ctx, core, guild, row, "dismissed", helpChannels);
    await update([fillTemplate(COPY.dismissedBy, { staff })], { card_done: 1, status: "dismissed" });
    return { ok: true, text: "", same };
  }
  if (action === "teach") {
    const result = await teachQuestion(ctx, core, guild, actor, row, { ...work, answer: work.answer ?? "", save: work.save ?? true });
    delivered = result.ok && result.told;
    await finish(result);
    if (result.ok) await update([fillTemplate(delivered ? COPY.answeredBy : COPY.doneBy, { staff }), ...(result.saved ? [COPY.savedAsNote] : [])],
      { card_done: 1, ...(delivered ? { staff_answer: STAFF_POSTED } : {}) });
    return result;
  }
  if (action !== "answer" || !canAnswer(row)) return refuse("nothing", "");

  // Answer the question (its form): posted in the question's channel with a mention, or, where the bot can't post
  // (it was only mentioned there), added to its own reply there. Ticked, it's saved as a note too.
  const answer = (work.answer ?? "").trim();
  if (!answer) return refuse("nothing", "");
  const title = work.title?.trim() ?? "";
  const untitled = work.save === true && !title;
  if (untitled && pressed === undefined) return finish(refuse("noteNeedsTitle", COPY.noteNeedsTitle));
  const saved = work.save === true && !untitled
    && (await saveNote(ctx, guild, { title, body: answer, also: row.text, source: "staff", author: actor })) !== null;
  if (saved) await closeSameWording(ctx, core, guild, row, "answered", helpChannels);
  const text = `${fillTemplate(COPY.staffAnswered, { member: userMention(row.user_id), staff })}\n${answer}`;
  // Posted before the card says "Answered by": Discord too busy for the post stops the event with the card as it was.
  const posted = await ctx.discord.send(row.channel_id, fitText(text, 2_000)).then(() => true, error => {
    unlessBusy("staff answer not posted")(error);
    return false;
  });
  delivered = posted;
  const where = channelMention(row.channel_id);
  const block = `${fillTemplate(COPY.staffAnsweredHere, { staff })}\n${fitText(answer, 1_200)}`;
  if (!posted && row.answer_id) {
    delivered = await refreshAnswer(ctx, guild, { ...row, staff_answer: block }, staffWay(core, await core.settings(guild), await readState(ctx, guild)));
  }
  if (delivered || saved) {
    const change: QuestionChange = {};
    const added: string[] = [];
    if (delivered) {
      change.status = "answered";
      change.staff_answer = posted ? STAFF_POSTED : block;
      if (closesUnanswered || row.prompt === "deleted") change.card_done = 1;
      added.push(fillTemplate(COPY.answeredBy, { staff }));
    }
    if (saved) added.push(COPY.savedAsNote);
    await update(added, change);
  }
  if (posted) return finish({ ok: true, text: untitled ? COPY.answeredWithoutTitle : "", posted, saved });
  const feedback = delivered ? fillTemplate(COPY.couldntPost, { channel: where, link: messageLink(guild, row.channel_id, row.answer_id) })
    : fillTemplate(COPY.couldntReach, { channel: where });
  return finish({ ok: true, text: untitled && delivered ? `${COPY.answeredWithoutTitle} ${feedback}` : feedback, posted, saved, fallback: delivered ? "reply" : "none" });
}

/**
 * Keep synced channels, staff availability and the weekly timer in step with settings. A new help requests channel
 * starts with no problems: the old channel's were about that channel.
 */
export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: HelpdeskCore): Promise<void> {
  if (changed.includes("syncChannels")) await forgetUnsynced(ctx, guild, (await core.settings(guild)).syncChannels);
  if (changed.includes("staffChannel")) await recheckRequests(ctx, core, guild);
  if (changed.includes("core.timezone")) await armWeekly(core, guild);
}

/** Clear the help requests channel's problems and offer staff help on answers again. */
export async function recheckRequests(ctx: Ctx, core: HelpdeskCore, guild: string): Promise<void> {
  for (const purpose of ["request", "unanswered", "weekly"]) await core.problem(guild, purpose, null);
  await setStaffDown(ctx, guild, "");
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
  const week = await weekCounts(ctx, guild, settings.helpChannels);
  if (settings.unknownToStaff !== "weekly" || !settings.staffChannel || !week.asked) return;
  const top = (await unansweredGroups(ctx, guild, Date.now() - 7 * 86_400_000, settings.helpChannels)).sort((a, b) => b.times - a.times).slice(0, 5);
  const asked = top.map(row => fillTemplate(COPY.weeklyLine, {
    question: erasedLine(row) || `“${unmentioned(fitText(row.text.replace(/\s+/g, " "), 100))}”`, times: times(row.times),
  }));
  await core.post({ guild, channel: settings.staffChannel, purpose: "weekly" }, card({
    title: COPY.weeklyTitle,
    text: [fillTemplate(COPY.weeklyAnswered, { a: week.answered, h: week.helpful, u: week.unhelpful }), [fillTemplate(COPY.weeklyUnknown, { k: week.unanswered }), ...asked].join("\n")],
    rows: [{ type: "row", components: [{ type: "button", customId: "helpdesk:card:list", label: COPY.seeUnanswered, style: "secondary" }] }],
  }));
}

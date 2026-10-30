// The help requests channel: help requests (Ask the staff), each unanswered question (Tell staff "Each one"), safety
// alerts and the weekly summary, all through core.post. Every button on these cards is `helpdesk:card:…` and checks
// core.isStaff (General's staff roles, or the owner), since anyone who can see the channel can press them. Staff who
// press Ping me are mentioned on new help requests and safety alerts, and so is Ping a role when it's set.
import type { Button, Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import {
  COLORS, card, channelMention, errorText, escapeMarkdown, fillTemplate, fitText, idParts, isBusy, nextRepeat, privately, roleMention, timestamp, userMention, type Timer,
} from "../core/index.ts";
import { COPY, CRISIS_EVERY_MS, LIMITS, ROLE_PINGS, times } from "./config.ts";
import type { HelpdeskCore, HelpdeskSettings } from "./settings.ts";
import { closeSameWording, endAlert, getQuestion, markSafety, readState, setStaffDown, unansweredGroups, unlessBusy, updateQuestion, weekCounts, type Question } from "./store.ts";
import { isAnswer, messageLink, refreshAnswer, staffWay, unmentioned } from "./answers.ts";
import { saveNote, teach } from "./notes.ts";
import { named, unansweredCard } from "./views.ts";

/** "safety": someone may need help; "again": they wrote again while the staff already knew. */
export type CardKind = "request" | "unanswered" | "safety" | "again";
const alertKind = (kind: CardKind) => kind === "safety" || kind === "again";
/** A question's cards in the help requests channel, oldest first: each message's id and kind. */
export const cardsOf = (row: Pick<Question, "cards">) => JSON.parse(row.cards || "[]") as Array<[string, CardKind]>;
/** A card's state before staff did anything: not done, no lines. The row keeps its newest card's. */
const CLEAN = { card_done: 0, card_lines: "[]" };
/** Refusals that mean the channel won't work until staff fix it: answers stop offering it until then. */
const DOWN: readonly string[] = ["stopped", "not_added", "no_permission", "no_access", "gone"];

/** "> " before each line. */
export const quoted = (text: string) => unmentioned(text).split("\n").map(line => `> ${line}`).join("\n");
/** Staff can answer back in the question's channel: not a private question, nor a voice call's. */
const canAnswer = (row: Question) => row.mode !== "private" && row.channel_id !== "" && row.user_id !== "";

/** Where a question was asked, as a card's small line. */
function whereLine(core: HelpdeskCore, guild: string, row: Question, kind: CardKind): string {
  const values = { channel: channelMention(row.channel_id), time: timestamp(row.asked_at), link: messageLink(guild, row.channel_id, row.message_id) };
  if (row.mode === "private") return named(core, COPY.askedPrivately);
  if (row.message_id) return fillTemplate(alertKind(kind) ? COPY.safetyIn : COPY.askedIn, values);
  return fillTemplate(row.channel_id ? COPY.askedThrough : COPY.askedInVoice, values);
}

/** A card, from its question's row. `mentions`: the line above its heading, when it's first posted. */
function cardMessage(core: HelpdeskCore, guild: string, row: Question, kind: CardKind, mentions = ""): LayoutMessage {
  const title = { safety: COPY.safetyTitle, again: COPY.safetyAgainTitle, unanswered: COPY.unansweredTitle, request: row.user_id ? COPY.requestTitle : COPY.someoneInVoice }[kind];
  const texts = [mentions, `## ${fillTemplate(title, { name: escapeMarkdown(row.user_name) })}`, quoted(fitText(row.text, 500))];
  if (!alertKind(kind)) texts.push(`${COPY.iSaid}\n${isAnswer(row.mode) && row.answer ? fitText(row.answer, 300) : COPY.iDidntKnow}`);
  texts.push(whereLine(core, guild, row, kind), (JSON.parse(row.card_lines || "[]") as string[]).join("\n"));
  const button = (action: string, label: string, style: Button["style"], modal?: string): Button =>
    ({ type: "button", customId: `helpdesk:card:${action}`, label, style, ...(modal ? { modal } : {}) });
  const buttons = kind === "unanswered"
    ? [button(`teach:${row.id}`, COPY.answer, "primary", "helpdesk-teach"), button(`dismiss:${row.id}`, COPY.dismiss, "secondary")]
    : [
      ...(row.claimed_by || kind === "again" ? [] : [button(`take:${row.id}`, COPY.take, "primary")]),
      ...(kind === "request" && canAnswer(row) ? [button(`answer:${row.id}`, COPY.answer, "secondary", "helpdesk-reply")] : []),
      button(`done:${row.id}`, COPY.done, "success"),
    ];
  return { layout: [{ type: "container", accentColor: row.card_done ? COLORS.muted : COLORS.brand, components: [
    ...texts.filter(Boolean).map(content => ({ type: "text" as const, content })),
    ...(row.card_done ? [] : [{ type: "row" as const, components: [...buttons, button("ping", COPY.pingMe, "secondary")] }]),
  ] }] };
}

/**
 * Post a card for a question: "posted" (the card or an owner DM went); "busy" (a `card` timer tries in 30 s);
 * "refused" (neither could go). A safety card that posts notes `alert_at`, and clears the problem; an
 * alert or "wrote again" that is refused is a problem in /settings and the owner is told (`unreached`).
 */
export async function postCard(ctx: Ctx, core: HelpdeskCore, guild: string, id: number, kind: CardKind, settings: HelpdeskSettings): Promise<"posted" | "busy" | "refused"> {
  const channel = settings.staffChannel;
  const row = await getQuestion(ctx, guild, id);
  if (!row) return "refused";
  if (!channel) return alertKind(kind) && await unreached(ctx, core, guild, row, kind, "No staff channel is set.") ? "posted" : "refused";
  // A "wrote again" card pings no one: the first alert did, and a troll or a raid could ping all day.
  const people = kind === "unanswered" || kind === "again" ? [] : await ctx.sql.query<{ user_id: string }>("select user_id from helpdesk_pings where guild_id = ? order by rowid limit ?", guild, LIMITS.pings);
  // The one place a role is mentioned, where the ping is meant (mentionRoles makes role mentions ping bot-wide).
  const role = ROLE_PINGS && settings.pingRole && kind !== "again" ? [roleMention(settings.pingRole)] : [];
  const mentions = [...people.map(person => userMention(person.user_id)), ...role].join(" ");
  // A new card starts clean: the done state and lines on the row are the question's newest card's, not an older one's.
  const posted = await core.post({ guild, channel, purpose: kind }, cardMessage(core, guild, { ...row, ...CLEAN }, kind, mentions));
  if (posted.ok) {
    const cards = cardsOf(row);
    await updateQuestion(ctx, guild, id, { cards: JSON.stringify([...cards, [posted.id, kind]]), ...CLEAN });
    // A person asked for help: the "I couldn't answer" card for the same question has done its job, so its buttons go.
    if (kind !== "unanswered") for (const [message, before] of cards) if (before === "unanswered") await closeCard(ctx, core, guild, channel, message, row);
    if (kind === "safety") {
      await markSafety(ctx, guild, row.user_id, "alert_at");
      await core.problem(guild, "safety-alert", null);
    }
    return "posted";
  }
  if (posted.problem === "busy") {
    await core.timers.set({ guild, kind: "card", key: `${id}-${kind}`, when: 30_000 });
    return "busy";
  }
  if (DOWN.includes(posted.problem)) await setStaffDown(ctx, guild, channel);
  if (alertKind(kind) && await unreached(ctx, core, guild, row, kind, posted.text)) return "posted";
  return "refused";
}

/**
 * No one on the staff could be told that someone may need help: a problem in /settings, and the server's owner told in
 * a DM, at most once per crisis cooldown for a person. The platform also limits owner DMs without `messages`.
 */
async function unreached(ctx: Ctx, core: HelpdeskCore, guild: string, row: Question, kind: CardKind, why: string): Promise<boolean> {
  const name = escapeMarkdown(row.user_name);
  await core.problem(guild, "safety-alert", `${fillTemplate(COPY.unreached, { name })} ${why}`);
  const [cooldown] = await ctx.sql.query<{ until: number }>("select until from core_cooldowns where guild = ? and module = 'helpdesk' and name = 'owner' and user_id = ?", guild, row.user_id);
  if ((cooldown?.until ?? 0) > Date.now()) return false;
  try {
    const server = await ctx.discord.getServer(guild);
    const headline = fillTemplate(COPY.unreachedOwner, { name: userMention(row.user_id), server: escapeMarkdown(server.name) });
    const lines = [headline, quoted(fitText(row.text, 500)), whereLine(core, guild, row, "safety"), `${why} ${COPY.unreachedFix}`];
    await ctx.discord.dm(server.owner, fitText(lines.join("\n"), 2_000), { guild });
    await core.cooldown(guild, row.user_id, "owner", CRISIS_EVERY_MS);
    if (kind === "safety") await markSafety(ctx, guild, row.user_id, "alert_at");
    return true;
  } catch (error) {
    core.log(`Couldn't tell the owner: ${errorText(error)}`);
    if (isBusy(error) && !/already DMed in the last 10 minutes/.test(errorText(error))) {
      await core.timers.set({ guild, kind: "card", key: `${row.id}-${kind}`, when: 30_000 });
    }
    return false;
  }
}

/** An "I couldn't answer" card made moot by a help request: greyed, no buttons. Best effort, since it is only tidying. */
async function closeCard(ctx: Ctx, core: HelpdeskCore, guild: string, channel: string, message: string, row: Question): Promise<void> {
  const next = { ...row, card_done: 1, card_lines: JSON.stringify([...(JSON.parse(row.card_lines || "[]") as string[]), `-# ${COPY.cardSuperseded}`]) };
  await ctx.discord.edit(message, cardMessage(core, guild, next, "unanswered"), channel).catch(() => undefined);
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
  if (!(await core.isStaff(guild, event.user.id))) return void (await say(COPY.onlyStaffCan));
  if (action === "ping") {
    const removed = await ctx.sql.exec("delete from helpdesk_pings where guild_id = ? and user_id = ?", guild, event.user.id);
    if (!removed.changes) await ctx.sql.exec("insert into helpdesk_pings (guild_id, user_id) values (?, ?)", guild, event.user.id);
    return void (await say(removed.changes ? COPY.pingOff : COPY.pingOn));
  }
  if (action === "list") return void (await ctx.reply({ ...(await unansweredCard(ctx, guild, 0)), ephemeral: true }));
  const row = await getQuestion(ctx, guild, Number(id));
  // The card must be one of this question's own (an old card never acts on another question).
  const kind = row ? cardsOf(row).find(([message]) => message === event.message?.id)?.[1] : undefined;
  if (!row || !kind) return void (await say(COPY.gone));
  // An old "I couldn't answer" card (its edit failed) of a question that went on to the staff: its buttons do nothing now.
  if (kind === "unanswered" && cardsOf(row).some(([, other]) => other !== "unanswered")) return void (await say(COPY.cardSuperseded));
  const staff = escapeMarkdown(event.user.name);
  const lines = JSON.parse(row.card_lines || "[]") as string[];
  /** The card with more lines (and changes), saved, then shown. */
  const update = async (added: string[], change: { card_done?: number; claimed_by?: string; status?: string }) => {
    const next = { ...row, ...change, card_lines: JSON.stringify([...lines, ...added]) };
    await updateQuestion(ctx, guild, row.id, { card_lines: next.card_lines, ...change });
    if (event.message) await ctx.discord.edit(event.message.id, cardMessage(core, guild, next, kind));
  };
  if (action === "take") return update(row.claimed_by ? [] : [fillTemplate(COPY.onIt, { staff })], row.claimed_by ? {} : { claimed_by: event.user.name });
  if (action === "done") {
    // Done with someone who may need help: what they write next is a new alert.
    if (alertKind(kind)) await endAlert(ctx, guild, row.user_id);
    return update([fillTemplate(COPY.doneBy, { staff })], { card_done: 1 });
  }
  if (action === "dismiss") {
    await closeSameWording(ctx, guild, row.norm, "dismissed");
    return update([fillTemplate(COPY.dismissedBy, { staff })], { card_done: 1, status: "dismissed" });
  }
  if (action === "teach" && (await teach(event, ctx, core, row))) return update([fillTemplate(COPY.answeredBy, { staff }), COPY.savedAsNote], { card_done: 1 });
  if (action !== "answer" || !canAnswer(row)) return;

  // Answer the question (its form): posted in the question's channel with a mention, or, where the bot can't post
  // (it was only mentioned there), added to its own reply there. Ticked, it's saved as a note too.
  const answer = (event.fields?.answer ?? "").trim();
  if (!answer) return;
  const saved = event.checked?.save === true
    && (await saveNote(ctx, guild, { title: row.text, body: answer, also: row.text, source: "staff", author: event.user })) !== null;
  if (saved) await closeSameWording(ctx, guild, row.norm, "answered");
  const text = `${fillTemplate(COPY.staffAnswered, { member: userMention(row.user_id), staff })}\n${quoted(fitText(row.text, 500))}\n${answer}`;
  // Posted before the card says "Answered by": Discord too busy for the post stops the event with the card as it was.
  const posted = await ctx.discord.send(row.channel_id, fitText(text, 2_000)).then(() => true, error => {
    unlessBusy("staff answer not posted")(error);
    return false;
  });
  await update([fillTemplate(COPY.answeredBy, { staff }), ...(saved ? [COPY.savedAsNote] : [])], { status: "answered" });
  if (posted) return;
  const where = channelMention(row.channel_id);
  if (!row.answer_id) return void (await say(fillTemplate(COPY.couldntReach, { channel: where })));
  const block = `${fillTemplate(COPY.staffAnsweredHere, { staff })}\n${fitText(answer, 1_200)}`;
  await updateQuestion(ctx, guild, row.id, { staff_answer: block });
  await refreshAnswer(ctx, guild, { ...row, staff_answer: block }, staffWay(core, await core.settings(guild), await readState(ctx, guild)));
  await say(fillTemplate(COPY.couldntPost, { channel: where, link: messageLink(guild, row.channel_id, row.answer_id) }));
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
  const week = await weekCounts(ctx, guild);
  if (settings.unknownToStaff !== "weekly" || !settings.staffChannel || !week.asked) return;
  const top = (await unansweredGroups(ctx, guild, Date.now() - 7 * 86_400_000)).sort((a, b) => b.times - a.times).slice(0, 5);
  const asked = top.map(row => fillTemplate(COPY.weeklyLine, { question: unmentioned(fitText(row.text.replace(/\s+/g, " "), 100)), times: times(row.times) }));
  await core.post({ guild, channel: settings.staffChannel, purpose: "weekly" }, card({
    title: COPY.weeklyTitle,
    text: [fillTemplate(COPY.weeklyAnswered, { a: week.answered, h: week.helpful, u: week.unhelpful }), [fillTemplate(COPY.weeklyUnknown, { k: week.unanswered }), ...asked].join("\n")],
    rows: [{ type: "row", components: [{ type: "button", customId: "helpdesk:card:list", label: COPY.seeUnanswered, style: "secondary" }] }],
  }));
}

// What applications shows: the thread's intro, questions and check card, the review card staff decide on, and the
// Full answers pages. Every change re-renders a whole message from the stored rows. What people wrote is shown with
// `safe` (markdown escaped, mentions broken), so an answer can't ping or format anyone.
import type { Button, Ctx, LayoutComponent, LayoutContainer, LayoutMessage, Row } from "camel-bots";
import { COLORS, escapeMarkdown, fitText, joinList, pager, roleMention, userMention } from "../core/index.ts";
import { COPY, inWords } from "./copy.ts";
import type { Question } from "./positions.ts";
import type { AppsSettings } from "./settings.ts";
import { listAnswers, listNotes, listVotes, type Answer, type App, type Note, type Vote } from "./store.ts";

export type Part = Exclude<LayoutComponent, LayoutContainer>;
export const text = (content: string): Part => ({ type: "text", content });
export const small = (content: string): Part => text(`-# ${content}`);
export const SEPARATOR: Part = { type: "separator" };
export const row = (...components: Row["components"]): Row => ({ type: "row", components });
export const button = (customId: string, label: string, style: Button["style"] = "secondary", modal?: string): Button =>
  ({ type: "button", customId, label: fitText(label, 80), style, ...(modal ? { modal } : {}) });
export const linkButton = (url: string, label: string): Button => ({ type: "button", url, label, style: "link" });
/** One container: what every card here is. */
export const box = (color: number, parts: ReadonlyArray<Part | null | false | "">, ephemeral = false): LayoutMessage => ({
  layout: [{ type: "container", accentColor: color, components: parts.filter((part): part is Part => !!part) }], ...(ephemeral ? { ephemeral: true } : {}),
});

/** A private page shown again in place: an edit can't say "ephemeral" (the message is private already). */
export function inPlace(message: LayoutMessage): LayoutMessage {
  const { ephemeral: _, ...shown } = message;
  return shown;
}

/** What someone wrote, shown as written: markdown escaped and mentions broken. */
export const safe = (value: string) => escapeMarkdown(value).replace(/@/g, "@​");
export const quote = (value: string) => value.split("\n").map(line => `> ${line}`).join("\n");
export const roleList = (roles: readonly string[]) => joinList(roles.map(roleMention));
export const titleOf = (position: { emoji: string; name: string }) => `${position.emoji} ${position.name}`.trim();
export const messageLink = (guild: string, channel: string, message?: string) => `https://discord.com/channels/${guild}/${channel}${message ? `/${message}` : ""}`;
/** Who is pinged, as mentions: user ids, and a role as "&id". */
export const mentionsOf = (pinged: readonly string[]) => joinList(pinged.map(id => (id.startsWith("&") ? roleMention(id.slice(1)) : userMention(id))));
/** When a Discord account was made, from its id. */
export const createdAt = (id: string) => Number(BigInt(id) >> 22n) + 1_420_070_400_000;

/** Texts cut to fit `budget` characters together: an even share each (shorter ones keep theirs), and whether any was cut. */
export function fitEvenly(texts: string[], budget: number): { texts: string[]; cut: boolean } {
  if (texts.reduce((sum, item) => sum + item.length, 0) <= budget) return { texts, cut: false };
  const share = Math.max(60, Math.floor(budget / texts.length));
  return { texts: texts.map(item => fitText(item, share)), cut: true };
}

/** Lines put together into at most `max` texts (a layout has 40 components). */
export function grouped(lines: string[], max: number): string[] {
  const size = Math.ceil(lines.length / max) || 1;
  const groups: string[] = [];
  for (let i = 0; i < lines.length; i += size) groups.push(lines.slice(i, i + size).join("\n\n"));
  return groups;
}

/** An answer as people read it: its text, its choices, or its files with a link to the message. */
export function answerText(answer: Answer | undefined): string {
  if (!answer) return COPY.skipped;
  const said = safe(answer.text);
  return answer.files ? `[${COPY.files(answer.files.names.length)}](${answer.files.link})${answer.text ? ` ${said}` : ""}` : said;
}

export const choicesOf = (question: Question) => (question.kind === "yesno" ? [COPY.yes, COPY.no] : question.choices ?? []);

// The thread ---------------------------------------------------------------------------------------------------------

export function introMessage(app: App, settings: AppsSettings): LayoutMessage {
  return box(COLORS.brand, [
    text(`## ${COPY.introTitle(titleOf({ emoji: app.emoji, name: app.position_name }))}`),
    text(COPY.introHi(userMention(app.user_id))),
    text(COPY.introHow(app.questions.length, inWords(settings.timeToFinish))),
    small(COPY.introChange),
    settings.aiNotes && small(COPY.introAi),
    row(button(`applications:cancel:${app.number}`, COPY.cancelApplication)),
  ]);
}

/** Question `i`, with its answer marked once given (the chosen button green, or the picks under a select). */
export function questionMessage(app: App, i: number, answer?: Answer, changing = false): LayoutMessage {
  const question = app.questions[i]!;
  const id = `applications:pick:${app.number}:${i}`;
  const choices = choicesOf(question);
  const picked = answer?.text.split("\n") ?? [];
  const parts: Array<Part | false | undefined> = [
    small(`${COPY.questionOf(i + 1, app.questions.length)}${changing ? `\n-# ${COPY.changingAnswer}` : ""}`),
    text(`### ${question.text}`),
    !!question.help && small(question.help),
  ];
  if (question.kind === "long") parts.push(small(COPY.hintLong));
  if (question.kind === "short") parts.push(small(COPY.hintShort));
  if (question.kind === "file") parts.push(small(COPY.hintFile));
  if ((question.kind === "one" || question.kind === "yesno") && choices.length <= 5) {
    parts.push(row(...choices.map((choice, k) => button(`${id}:${k}`, choice, picked.includes(choice) ? "success" : "secondary"))));
  } else if (choices.length) {
    const many = question.kind === "many";
    parts.push(row({
      type: "select", customId: id, placeholder: many ? COPY.pickAny : COPY.pickOne, min: 1, max: many ? choices.length : 1,
      options: choices.map((choice, k) => ({ label: fitText(choice, 100), value: String(k) })),
    }));
    if (answer) parts.push(small(safe(picked.join(", "))));
  }
  if (question.optional) parts.push(row(button(`applications:skip:${app.number}:${i}`, COPY.skip)));
  return box(COLORS.brand, parts.filter((part): part is Part => !!part));
}

/** The check card after the last question; once sent, without its buttons. */
export function checkCard(app: App, answers: Map<string, Answer>, sentAt?: number): LayoutMessage {
  const lines = app.questions.map((question, i) => `**${i + 1}. ${safe(question.text)}**\n${quote(answerText(answers.get(question.id)))}`);
  const fitted = fitEvenly(lines, 3_200);
  const n = app.number;
  return box(COLORS.brand, [
    text(`## ${COPY.checkTitle}`),
    ...grouped(fitted.texts, 8).map(text),
    fitted.cut && small(COPY.shortened),
    small(sentAt ? COPY.sentAt(sentAt) : COPY.pressSend),
    !sentAt && row(button(`applications:send:${n}`, COPY.sendApplication, "success"), button(`applications:cancel:${n}`, COPY.cancel)),
    !sentAt && app.questions.length > 0 && row({
      type: "select", customId: `applications:change:${n}`, placeholder: COPY.changeAnswer,
      options: app.questions.slice(0, 25).map((question, i) => ({ label: fitText(`${i + 1}. ${question.text}`, 100), value: String(i) })),
    }),
  ]);
}

// The review card -----------------------------------------------------------------------------------------------------

export interface CardData { app: App; answers: Map<string, Answer>; votes: Vote[]; notes: Note[] }

const ACCENT: Record<string, number> = { waiting: COLORS.brand, interview: COLORS.warn, accepted: COLORS.good, denied: COLORS.bad };

/** The flags and fit after a question on the card and in Full answers: " · fair · ⚠️ low effort". */
function marks(app: App, question: Question): string {
  const fit = app.ai?.state === "done" ? app.ai.fit[question.id] : undefined;
  const flags = app.ai?.flags[question.id] ?? [];
  return `${fit === undefined ? "" : ` · ${COPY.fits[fit]}`}${flags.map(flag => ` · ⚠️ ${flag}`).join("")}`;
}

function factsLine(app: App): string {
  const facts = app.facts;
  const user = userMention(app.user_id);
  if (!facts) return user;
  const now = Date.now();
  const earlier = facts.before ? COPY.appliedBefore(facts.before, facts.lastOutcome, facts.lastAt) : COPY.firstApplication;
  return COPY.facts(user, inWords(now - createdAt(app.user_id)), facts.joinedAt ? inWords(now - facts.joinedAt) : null, earlier);
}

function aiBlock(app: App): Part[] {
  const ai = app.ai;
  if (!ai || ai.state === "off") return [];
  if (ai.state === "reading") return [text(COPY.aiReading)];
  if (ai.state === "failed") return [text(COPY.aiMissing(ai.why ?? "time"))];
  const toCheck = Object.values(ai.flags).filter(flags => flags.length).length;
  return [
    text(ai.overall === undefined ? COPY.aiOnly(toCheck) : COPY.aiNotes(ai.overall + 1, toCheck)),
    ...(ai.summary ? [text(safe(ai.summary))] : []),
    small(COPY.aiCaveat),
  ];
}

/** Who decided and why, the roles it gave and took, and anything that went wrong. */
function decisionLines(app: App): string[] {
  const lines: string[] = [];
  if (app.status === "accepted" || app.status === "denied") {
    lines.push(`${COPY.decidedBy(COPY.statusNames[app.status]!, userMention(app.decided_by), app.decided_at ?? 0)}${app.reason ? `\n${quote(safe(app.reason))}` : ""}`);
    const outcome = app.outcome ?? {};
    if (app.given_roles.length) lines.push(COPY.gave(roleList(app.given_roles)));
    if (app.taken_roles.length) lines.push(COPY.tookAway(roleList(app.taken_roles)));
    if (outcome.noRole) lines.push(COPY.noRoleSet(safe(app.position_name)));
    if (outcome.left) lines.push(COPY.leftServer(userMention(app.user_id)));
    const takeFailed = outcome.takeFailed ?? [];
    const giveFailed = app.failed_roles.filter(role => !takeFailed.includes(role));
    if (giveFailed.length) lines.push(COPY.roleFailed(roleList(giveFailed)));
    if (takeFailed.length) lines.push(COPY.roleTakeFailed(roleList(takeFailed)));
    if (outcome.grantFailed) lines.push(COPY.grantFailed);
    if (outcome.threadGone) lines.push(COPY.threadGone(userMention(app.user_id)));
  } else if (app.reopened_by) {
    lines.push(COPY.reopenedBy(userMention(app.reopened_by), app.reopened_at ?? 0));
  }
  return lines;
}

function cardRows(app: App): Part[] {
  const n = app.number;
  const open = app.status === "waiting" || app.status === "interview";
  if (!open) {
    return [row(
      button(`applications:reopen:${n}`, COPY.reopen), button(`applications:full:${n}:0`, COPY.fullAnswers), button(`applications:join:${n}`, COPY.joinThread),
      ...(app.failed_roles.length ? [button(`applications:role:${n}`, app.failed_roles.every(role => (app.outcome?.takeFailed ?? []).includes(role)) ? COPY.tryRoles : COPY.giveRole, "primary")] : []),
    )];
  }
  const rows: Part[] = [
    row(
      button(`applications:accept:${n}`, COPY.accept, "success", "applications-message"),
      button(`applications:deny:${n}`, COPY.deny, "danger", "applications-deny"),
      ...(app.status === "waiting" ? [button(`applications:interview:${n}`, COPY.interviewButton, "primary", "applications-message")] : []),
      button(`applications:join:${n}`, COPY.joinThread),
    ),
    row(
      button(`applications:vote:${n}:up`, COPY.voteFor), button(`applications:vote:${n}:down`, COPY.voteAgainst),
      button(`applications:note:${n}`, COPY.note, "secondary", "applications-note"), button(`applications:full:${n}:0`, COPY.fullAnswers),
    ),
  ];
  if (app.ai?.state === "failed") rows.push(row(button(`applications:reread:${n}`, COPY.tryAgain)));
  if (app.status === "waiting") {
    rows.push({ type: "section", text: `-# ${app.pinged.length ? COPY.pinged(mentionsOf(app.pinged)) : COPY.nobodyPinged}`, accessory: button("applications:pings", COPY.pingMe) });
  }
  return rows;
}

/** The review card as the stored rows say now. */
export async function renderCard(ctx: Ctx, app: App) {
  const guild = app.guild_id;
  if (app.answers_deleted_at !== null || app.status === "withdrawn") return reviewCard({ app, answers: new Map(), votes: [], notes: [] });
  return reviewCard({ app, answers: await listAnswers(ctx, guild, app.number), votes: await listVotes(ctx, guild, app.number), notes: await listNotes(ctx, guild, app.number) });
}

/** The card reviewers decide on: facts, AI notes, answers, votes, notes, the decision, and its buttons. */
export function reviewCard({ app, answers, votes, notes }: CardData): LayoutMessage {
  const header = `## ${titleOf({ emoji: app.emoji, name: app.position_name })} · #${app.number} · ${COPY.statusNames[app.status] ?? ""}`;
  if (app.status === "withdrawn") return box(COLORS.muted, [text(header), text(COPY.withdrawnBy(userMention(app.user_id), app.decided_at ?? 0))]);
  const facts = factsLine(app);
  const top: Part = app.facts?.avatar ? { type: "section", text: [header, facts], accessory: { type: "thumbnail", url: app.facts.avatar } } : text(`${header}\n${facts}`);
  const decision = decisionLines(app).map(text);
  if (app.answers_deleted_at) return box(ACCENT[app.status] ?? COLORS.muted, [top, ...decision, small(COPY.answersDeleted(app.answers_deleted_at))]);

  const finished = app.sent_at ? COPY.finishedIn(inWords(app.sent_at - app.started_at)) : "";
  const newHere = app.facts?.joinedAt && (app.sent_at ?? 0) - app.facts.joinedAt < 86_400_000 ? ` ${COPY.newHere}` : "";
  const ai = aiBlock(app);
  const up = votes.filter(vote => vote.vote > 0).map(vote => userMention(vote.user_id));
  const down = votes.filter(vote => vote.vote < 0).map(vote => userMention(vote.user_id));
  const before: Part[] = [top, ...(finished ? [small(finished + newHere)] : []), ...(ai.length ? [SEPARATOR, ...ai] : []), SEPARATOR];
  const after: Part[] = [
    SEPARATOR,
    text(votes.length ? COPY.votes(up.length, up.join(", "), down.length, down.join(", ")) : COPY.noVotes),
    text(notes.length ? COPY.notes(notes.slice(0, 2).map(note => `${userMention(note.user_id)}. ${fitText(safe(note.text), 150)}`), notes.length - 2) : COPY.noNotes),
    ...decision,
    ...cardRows(app),
  ];
  // The answers get what the rest leaves of the layout's 4,000 characters.
  const lines = app.questions.map((question, i) => `**${i + 1}. ${safe(question.text)}**${marks(app, question)}\n${quote(answerText(answers.get(question.id)))}`);
  const fitted = fitEvenly(lines, 3_850 - textLength(before) - textLength(after));
  return box(ACCENT[app.status] ?? COLORS.muted, [...before, ...grouped(fitted.texts, 6).map(text), ...(fitted.cut ? [small(COPY.cutToFit)] : []), ...after]);
}

/** Characters of text in parts (Discord counts a layout's text, 4,000 at most). */
const textLength = (parts: Part[]) => parts.reduce((sum, part) => sum + (part.type === "text" ? part.content.length : part.type === "section" ? [part.text].flat().join("").length : 0), 0);

// Full answers --------------------------------------------------------------------------------------------------------

/** Every question and full answer, with the AI's fit and flags, in pages of about 3,500 characters. */
export function answerPages(app: App, answers: Map<string, Answer>): string[] {
  const pages: string[] = [];
  let page = "";
  for (const [i, question] of app.questions.entries()) {
    const line = `**${i + 1}. ${safe(question.text)}**${marks(app, question)}\n${quote(answerText(answers.get(question.id)))}`;
    for (let at = 0; at < line.length; at += 3_400) {
      const part = line.slice(at, at + 3_400);
      if (page && page.length + part.length > 3_400) {
        pages.push(page);
        page = "";
      }
      page += `${page ? "\n\n" : ""}${part}`;
    }
  }
  return page || !pages.length ? [...pages, page] : pages;
}

/** A page of Full answers (private), with lines above the first page (records' votes, notes and AI notes). */
export function fullAnswers(app: App, pages: string[], page: number, above: string[] = []): LayoutMessage {
  const at = Math.max(0, Math.min(page, pages.length - 1));
  return box(COLORS.brand, [
    text(`## ${titleOf({ emoji: app.emoji, name: app.position_name })} · #${app.number}`),
    ...(at === 0 ? above.map(text) : []),
    text(pages[at] || COPY.skipped),
    pager(`applications:full:${app.number}`, at, pages.length),
  ], true);
}

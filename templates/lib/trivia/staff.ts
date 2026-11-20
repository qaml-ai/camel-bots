// Staff's side: the server's own questions (`trivia questions`: add, import a file, remove, look at benched ones and
// keep or remove them), reports benching questions, and `trivia points` (give, take, reset, reset everyone). The
// commands have `requires` (Discord keeps them to staff), and their cards are private to whoever ran them.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage, Row } from "camel-bots";
import { COLORS, card, errorText, fitText, pageOf, pager, privately, userMention } from "../core/index.ts";
import { IMPORT_MAX_BYTES, OWN_MAX, REPORTS_TO_BENCH } from "./config.ts";
import { COPY } from "./copy.ts";
import { normalize } from "./judge.ts";
import { addQuestions, findOwn, newQuestionProblem, questionByKey, type NewQuestion } from "./questions.ts";
import type { TriviaCore } from "./settings.ts";
import { addPoints, periodsAt } from "./store.ts";

const PAGE = 10;

/** The questions card: this page's questions, Add and Import, Remove, the benched ones, pages. */
export async function questionsCard(ctx: Ctx, guild: string, page: number, notice?: string): Promise<LayoutMessage> {
  const [count] = await ctx.sql.query<{ count: number }>("select count(*) as count from trivia_questions where guild_id = ? and source = 'own'", guild);
  const total = count?.count ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE));
  const at = Math.min(Math.max(0, page), pages - 1);
  const rows = await ctx.sql.query<{ id: number; question: string; answer: string; state: string | null }>(
    `select q.id, q.question, q.answer, b.state from trivia_questions q left join trivia_benched b on b.guild_id = q.guild_id and b.qkey = 'q:' || q.id
     where q.guild_id = ? and q.source = 'own' order by q.id limit ? offset ?`, guild, PAGE, at * PAGE);
  const benched = await ctx.sql.query<{ qkey: string }>("select qkey from trivia_benched where guild_id = ? and state = 'benched' order by qkey limit 25", guild);
  const buttons: Row = { type: "row", components: [
    { type: "button", customId: "trivia:q:add", label: COPY.addButton, style: "primary", modal: "trivia-add" },
    { type: "button", customId: "trivia:q:import", label: COPY.importButton, style: "secondary", modal: "trivia-import" },
  ] };
  const remove: Row | null = rows.length ? { type: "row", components: [{
    type: "select", customId: `trivia:q:remove:${at}`, placeholder: COPY.removePlaceholder,
    options: rows.map(row => ({ label: fitText(`${row.id}. ${row.question}`, 100), value: String(row.id) })),
  }] } : null;
  const bench: Row | null = benched.length ? { type: "row", components: [{
    type: "select", customId: "trivia:q:bench", placeholder: COPY.benchedPlaceholder,
    options: await Promise.all(benched.map(async row => ({ label: fitText((await questionByKey(ctx, guild, row.qkey))?.q ?? row.qkey, 100), value: row.qkey }))),
  }] } : null;
  return card({
    title: COPY.ownTitle,
    text: [
      notice ?? "", total ? COPY.ownCount(total) : COPY.ownNone, benched.length ? COPY.ownBenched(benched.length) : "",
      rows.map(row => COPY.ownLine(row.id, fitText(row.question, 80), fitText(row.answer, 40), row.state === "benched")).join("\n"),
    ],
    rows: [buttons, remove, bench, pager("trivia:q:page", at, pages)],
  });
}

/** One benched question, with Keep it and Remove it. */
async function benchedCard(ctx: Ctx, guild: string, key: string): Promise<LayoutMessage> {
  const question = await questionByKey(ctx, guild, key);
  const [reports] = await ctx.sql.query<{ count: number }>("select count(*) as count from trivia_reports where guild_id = ? and qkey = ?", guild, key);
  return card({
    title: COPY.ownTitle,
    text: question ? COPY.benchedView(question.q, question.a, question.wrong.join(", "), reports?.count ?? 0) : [key],
    rows: [{ type: "row", components: [
      { type: "button", customId: `trivia:q:keep:${key}`, label: COPY.keepButton, style: "success" },
      { type: "button", customId: `trivia:q:drop:${key}`, label: COPY.dropButton, style: "danger" },
    ] }],
  });
}

/** The questions card's buttons, selects and forms. */
export async function questionsClick(event: InteractionEvent, ctx: Ctx, guild: string): Promise<void> {
  const id = event.customId;
  const edit = async (message: LayoutMessage) => (event.message ? ctx.discord.edit(event.message.id, message) : ctx.reply(message));
  if (id === "trivia:q:add" && event.modal) return void (await ctx.reply(privately(await addOne(ctx, guild, event.fields ?? {}, event.user.id, event.at))));
  if (id === "trivia:q:import" && event.modal) return void (await ctx.reply(privately(await importFile(ctx, guild, event.files?.file?.[0], event.user.id, event.at))));
  if (id.startsWith("trivia:q:page:")) return void (await edit(await questionsCard(ctx, guild, pageOf(id, "trivia:q:page"))));
  if (id.startsWith("trivia:q:remove:")) {
    const removed = Number(event.values?.[0]);
    await forgetOwn(ctx, guild, removed);
    return void (await edit(await questionsCard(ctx, guild, Number(id.split(":")[3]), COPY.removed(removed))));
  }
  if (id === "trivia:q:bench") return void (await edit(await benchedCard(ctx, guild, event.values?.[0] ?? "")));
  const key = id.replace(/^trivia:q:(keep|drop):/, "");
  if (id.startsWith("trivia:q:keep:")) {
    await keepReported(ctx, guild, key);
    return void (await edit(await questionsCard(ctx, guild, 0, COPY.kept)));
  }
  if (id.startsWith("trivia:q:drop:")) {
    await removeReported(ctx, guild, key);
    return void (await edit(await questionsCard(ctx, guild, 0, COPY.dropped)));
  }
}

/** Keep it, on a benched or reported question: back in this server's rounds, its reports cleared. */
export async function keepReported(ctx: Ctx, guild: string, key: string): Promise<void> {
  await ctx.sql.exec("update trivia_benched set state = 'kept' where guild_id = ? and qkey = ?", guild, key);
  await ctx.sql.exec("delete from trivia_reports where guild_id = ? and qkey = ?", guild, key);
}

/** Remove it: an own question goes with everything about it; a built-in or AI one is never asked in this server again. */
export async function removeReported(ctx: Ctx, guild: string, key: string): Promise<void> {
  if (key.startsWith("q:")) await forgetOwn(ctx, guild, Number(key.slice(2)));
  else await ctx.sql.exec("insert into trivia_benched (guild_id, qkey, state) values (?, ?, 'removed') on conflict (guild_id, qkey) do update set state = 'removed'", guild, key);
}

/** An own question gone for good: its benched, report and seen rows go with it (its id never comes back). */
export async function forgetOwn(ctx: Ctx, guild: string, id: number): Promise<void> {
  await ctx.sql.exec("delete from trivia_questions where guild_id = ? and source = 'own' and id = ?", guild, id);
  await ctx.sql.exec("delete from trivia_benched where guild_id = ? and qkey = ?", guild, `q:${id}`);
  await ctx.sql.exec("delete from trivia_reports where guild_id = ? and qkey = ?", guild, `q:${id}`);
  await ctx.sql.exec("delete from trivia_seen where guild_id = ? and qkey = ?", guild, `q:${id}`);
}

/** The Add a trivia question form. */
async function addOne(ctx: Ctx, guild: string, fields: Record<string, string>, by: string, at: number): Promise<string> {
  const item = questionOf({
    question: fields.question ?? "", answer: fields.answer ?? "", category: fields.category ?? "",
    also: (fields.also ?? "").split(","), wrong: (fields.wrong ?? "").split("\n"),
  });
  return addedWords(await addQuestion(ctx, guild, item, by, at));
}

/** A new question's parts as the add form takes them: trimmed, empty options dropped, the category 40 characters at most. */
export function questionOf(parts: { question: string; answer: string; category: string; also: readonly string[]; wrong: readonly string[] }): NewQuestion {
  return {
    question: parts.question.trim(), answer: parts.answer.trim(), category: parts.category.trim().slice(0, 40),
    also: parts.also.map(text => text.trim()).filter(Boolean), wrong: parts.wrong.map(text => text.trim()).filter(Boolean),
  };
}

/** What adding one of the server's own questions did: its new id, or why it wasn't added. */
export type Added = { ok: true; id: number; typed: boolean } | { ok: false; why: "count" | "right" | "full" | "duplicate"; id?: number };

/** Add one of the server's own questions (the add form, and the page): checked first, 500 at most, no repeats. */
export async function addQuestion(ctx: Ctx, guild: string, item: NewQuestion, by: string, at: number): Promise<Added> {
  const problem = newQuestionProblem(item);
  if (problem === "wrong is right") return { ok: false, why: "right" };
  if (problem) return { ok: false, why: "count" };
  if ((await ownCount(ctx, guild)) >= OWN_MAX) return { ok: false, why: "full" };
  const already = await findOwn(ctx, guild, item.question);
  if (already !== null) return { ok: false, why: "duplicate", id: already };
  const [id] = await addQuestions(ctx, guild, [{ ...item, source: "own", d: "m", by }], at);
  return { ok: true, id: id!, typed: !item.wrong.length };
}

/** The add form's answer, in the card's words. */
export function addedWords(added: Added): string {
  if (added.ok) return added.typed ? COPY.addedTyped(added.id) : COPY.added(added.id);
  return added.why === "right" ? COPY.wrongIsRight : added.why === "full" ? COPY.full : added.why === "duplicate" ? COPY.duplicate(added.id!) : COPY.needThree;
}

const ownCount = async (ctx: Ctx, guild: string) => (await ctx.sql.query<{ count: number }>("select count(*) as count from trivia_questions where guild_id = ? and source = 'own'", guild))[0]?.count ?? 0;

/** A line of an import file: what it says, or why it can't be used. */
export type ImportLine = { line: number; item: NewQuestion } | { line: number; skip: string };

/**
 * An import file's lines: question, right answer (other right answers after it with ;), then three wrong options or
 * none, and a category if wanted. Split by | or tabs, else read as CSV. A first line starting "question" is a header.
 */
export function parseImport(text: string): ImportLine[] {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const out: ImportLine[] = [];
  lines.forEach((raw, index) => {
    const line = index + 1;
    if (!raw.trim() || (index === 0 && /^\s*"?question/i.test(raw))) return;
    const cells = (raw.includes("|") ? raw.split("|") : raw.includes("\t") ? raw.split("\t") : csvCells(raw)).map(cell => cell.trim());
    const [question = "", answers = "", ...rest] = cells;
    while (rest.length && !rest[rest.length - 1]) rest.pop();
    const [answer = "", ...also] = answers.split(";").map(part => part.trim()).filter(Boolean);
    if (!question || !answer) return void out.push({ line, skip: COPY.importNoAnswer(line) });
    // After the answer: nothing, a category, three wrong options, or three and a category.
    if (rest.length === 2 || rest.length > 4) return void out.push({ line, skip: rest.length === 2 ? COPY.importTwoWrong(line) : COPY.importWrongCount(line, rest.length) });
    const wrong = rest.length >= 3 ? rest.slice(0, 3) : [];
    const category = rest.length === 1 ? rest[0]! : rest[3] ?? "";
    const item: NewQuestion = { question: question.slice(0, 300), answer: answer.slice(0, 80), also, wrong: wrong.map(option => option.slice(0, 80)), category: category.slice(0, 40) };
    if (newQuestionProblem(item) === "wrong is right") return void out.push({ line, skip: COPY.importWrongIsRight(line) });
    out.push({ line, item });
  });
  return out;
}

/** A CSV line's cells ("a, ""quoted"", b" style quotes). */
function csvCells(line: string): string[] {
  const cells: string[] = [];
  let cell = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quoted && char === '"' && line[i + 1] === '"') { cell += '"'; i++; }
    else if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) { cells.push(cell); cell = ""; }
    else cell += char;
  }
  return [...cells, cell];
}

/** The Import form: read the file (1 MB at most), add what's new, and say what was skipped and why. */
async function importFile(ctx: Ctx, guild: string, file: { url: string; size: number; name: string } | undefined, by: string, at: number): Promise<string> {
  let text: string;
  try {
    if (!file || file.size > IMPORT_MAX_BYTES || !/\.(txt|csv)$/i.test(file.name)) throw new Error("not a .txt or .csv file under 1 MB");
    const response = await ctx.fetch(file.url);
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    text = response.body;
  } catch (error) {
    console.warn(`[trivia] import: ${errorText(error)}`);
    return COPY.importUnreadable;
  }
  return importText(ctx, guild, text, by, at);
}

/** Add an import file's questions: what's new is stored, duplicates and bad lines are skipped with a reason. */
async function importText(ctx: Ctx, guild: string, text: string, by: string, at: number): Promise<string> {
  return (await importQuestions(ctx, guild, text, by, at)).reply;
}

/** An import's questions stored (the file, and the page's paste): what was added and skipped, as planImport says. */
export async function importQuestions(ctx: Ctx, guild: string, text: string, by: string, at: number): Promise<ReturnType<typeof planImport>> {
  const known = (await ctx.sql.query<{ question: string }>("select question from trivia_questions where guild_id = ? and source = 'own'", guild)).map(row => row.question);
  const plan = planImport(text, known);
  await addQuestions(ctx, guild, plan.adding.map(item => ({ ...item, source: "own" as const, d: "m" as const, by })), at);
  return plan;
}

/**
 * What an import adds (new questions, while there is room) and its reply: the count, then up to 5 reasons for skips.
 * `skipped`: every reason, in line order.
 */
export function planImport(text: string, known: readonly string[]): { adding: NewQuestion[]; reply: string; skipped: string[] } {
  const seen = new Set(known.map(normalize));
  let room = OWN_MAX - seen.size;
  const skipped: string[] = [];
  const adding: NewQuestion[] = [];
  for (const parsed of parseImport(text)) {
    if ("skip" in parsed) { skipped.push(parsed.skip); continue; }
    if (seen.has(normalize(parsed.item.question))) { skipped.push(COPY.importDuplicate(parsed.line)); continue; }
    if (room <= 0) { skipped.push(COPY.importFull(parsed.line)); continue; }
    seen.add(normalize(parsed.item.question));
    adding.push(parsed.item);
    room--;
  }
  const reasons = skipped.slice(0, 5);
  if (skipped.length > 5) reasons.push(COPY.importMore(skipped.length - 5));
  return { adding, reply: [COPY.imported(adding.length, skipped.length), ...reasons].join("\n"), skipped };
}

/** Report a question from a round's end card: 2 people (or the server's owner) bench it in this server. */
export async function report(ctx: Ctx, core: TriviaCore, guild: string, user: string, key: string, at: number): Promise<string> {
  if (!key) return COPY.roundOver;
  await ctx.sql.exec("insert into trivia_reports (guild_id, qkey, user_id, at) values (?, ?, ?, ?) on conflict do nothing", guild, key, user, at);
  const [reports] = await ctx.sql.query<{ count: number }>("select count(*) as count from trivia_reports where guild_id = ? and qkey = ?", guild, key);
  const owner = (await ctx.discord.getServer(guild)).owner === user;
  if ((reports?.count ?? 0) < REPORTS_TO_BENCH && !owner) return COPY.reported(core.command("questions"));
  await ctx.sql.exec("insert into trivia_benched (guild_id, qkey, state) values (?, ?, 'benched') on conflict (guild_id, qkey) do update set state = 'benched' where state <> 'removed'", guild, key);
  // A built-in question benched: the template's team drops it from the bank for new bots.
  if (key.startsWith("b:")) core.log(`benched built-in question ${key.slice(2)} after reports`);
  return COPY.reportedBenched;
}

/** `trivia points`: give or take points (all time, this week, this month; never below 0), or reset one member or all. */
export async function pointsCommand(event: CommandEvent, ctx: Ctx, core: TriviaCore, guild: string): Promise<void> {
  const action = String(event.options.action ?? "");
  const member = typeof event.options.member === "string" ? event.options.member : null;
  const amount = Number(event.options.amount);
  if (member && event.resolved?.users?.[member]?.bot) return void (await ctx.reply(privately(COPY.noBots)));
  if (action === "reset" && !member) {
    return void (await ctx.reply(card({ title: COPY.resetAllTitle, text: COPY.resetAllText, color: COLORS.bad, ephemeral: true,
      rows: [{ type: "row", components: [{ type: "button", customId: "trivia:reset-all", label: COPY.resetAllButton, style: "danger" }] }] })));
  }
  if (!member) return void (await ctx.reply(privately(COPY.pointsPickMember)));
  if (action === "reset") {
    await resetMember(ctx, guild, member);
    return void (await ctx.reply(privately(COPY.pointsReset(userMention(member)))));
  }
  if (!Number.isInteger(amount) || amount < 1 || amount > 100_000) return void (await ctx.reply(privately(COPY.pointsAmount)));
  const after = await changePoints(ctx, core, guild, { id: member, name: event.resolved?.users?.[member]?.name ?? "" }, action === "give" ? amount : -amount, event.at);
  await ctx.reply(privately(COPY.pointsNow(userMention(member), after.all, after.week)));
}

/**
 * Give (`change` above 0) or take points (below 0): all time, this week and this month, never below 0. Their points
 * after, all time and this week. Giving keeps `name` on their row; taking leaves the row's name as it is.
 */
export async function changePoints(ctx: Ctx, core: TriviaCore, guild: string, member: { id: string; name: string }, change: number, at: number): Promise<{ all: number; week: number }> {
  const zone = await core.timezone(guild);
  const { week, month } = periodsAt(at, zone);
  if (change > 0) {
    await addPoints(ctx, guild, zone, at, [{ user: member.id, name: member.name, points: change, right: 0, answered: 0 }]);
  } else {
    await ctx.sql.exec("update trivia_scores set points = max(0, points - ?) where guild_id = ? and user_id = ?", -change, guild, member.id);
    await ctx.sql.exec("update trivia_periods set points = max(0, points - ?) where guild_id = ? and user_id = ? and period in (?, ?)", -change, guild, member.id, week, month);
  }
  const [all] = await ctx.sql.query<{ points: number }>("select points from trivia_scores where guild_id = ? and user_id = ?", guild, member.id);
  const [thisWeek] = await ctx.sql.query<{ points: number }>("select points from trivia_periods where guild_id = ? and user_id = ? and period = ?", guild, member.id, week);
  return { all: all?.points ?? 0, week: thisWeek?.points ?? 0 };
}

/** One member's trivia points and streaks, gone: all time, and every week and month. */
export async function resetMember(ctx: Ctx, guild: string, member: string): Promise<void> {
  await ctx.sql.exec("delete from trivia_scores where guild_id = ? and user_id = ?", guild, member);
  await ctx.sql.exec("delete from trivia_periods where guild_id = ? and user_id = ?", guild, member);
}

/** Everyone's trivia points and streaks, gone: how many members had them. */
export async function resetEveryone(ctx: Ctx, guild: string): Promise<number> {
  const { changes } = await ctx.sql.exec("delete from trivia_scores where guild_id = ?", guild);
  await ctx.sql.exec("delete from trivia_periods where guild_id = ?", guild);
  return changes;
}

/** The Reset everyone button (on a private card only the staff member who asked sees). */
export async function resetAll(event: InteractionEvent, ctx: Ctx, guild: string): Promise<void> {
  const done = card({ text: COPY.resetAllDone(await resetEveryone(ctx, guild)), color: COLORS.good });
  if (event.message) await ctx.discord.edit(event.message.id, done);
  else await ctx.reply(done);
}

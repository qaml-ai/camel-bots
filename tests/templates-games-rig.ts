// Helpers for the games templates' round-1 tests (trivia, counting, dice): small readers of a Run, firing a round's
// timers, starting rounds, and making the AI answer or fail. Nothing here changes the shared harness.
import assert from "node:assert/strict";
import { BOT, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";

export type User = { id: string; name: string };
export const ada: User = { id: IDS.ada, name: "Ada" }, bo: User = { id: IDS.bo, name: "Bo" }, cy: User = { id: IDS.cy, name: "Cy" };

/** Discord's and camel's words for "slow down" and "briefly out", as the platform gives them. */
export const BUSY = "camel's AI service is busy right now: try again in a moment";
export const SLOW = "slow down: this bot made 200 Discord actions in 10 seconds";
export const BUDGET = "This bot has used today's AI budget ($2.00); it resets at midnight UTC";

export const ok = (run: Run | undefined): Run => { assert.ok(run, "no alarm was set"); assert.equal(run.outcome.ok, true, run.outcome.error); return run; };
export const sends = (run: Run) => run.actions.flatMap(action => (action.type === "send" ? [action] : []));
export const edits = (run: Run) => run.actions.flatMap(action => (action.type === "edit" ? [action] : []));
export const replies = (run: Run) => run.actions.flatMap(action => (action.type === "reply" ? [textOf(action.message)] : []));
export const reply = (run: Run) => { ok(run); const [text] = replies(run); assert.ok(text !== undefined, "no reply"); return text; };
export const logged = (run: Run, pattern: RegExp) => run.logs.filter(line => pattern.test(line));
export const called = (run: Run, method: string) => run.calls.filter(call => call.method === method);

export const setTrivia = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'trivia', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
export const roundRow = (rig: TemplateRig, channel: string = IDS.general) =>
  rig.query<{ round_id: string; state: string; n: number; total: number; message_id: string; lobby_id: string; note: string; source: string; ai_note: number; due_at: number; hinted_at: number; batches: number; blanks: number }>(
    "select * from trivia_rounds where guild_id = ? and channel_id = ?", IDS.guildA, channel)[0];
export const points = (rig: TemplateRig, user: string) => rig.query<{ points: number }>("select points from trivia_scores where guild_id = ? and user_id = ?", IDS.guildA, user)[0]?.points ?? 0;
export const guesses = (rig: TemplateRig) => rig.query<{ user_id: string; state: string }>("select user_id, state from trivia_guesses order by at");
export const timers = (rig: TemplateRig, kind?: string) =>
  rig.query<{ kind: string; key: string; due: number; data: string }>("select kind, key, due, data from core_timers where module = 'trivia'" + (kind ? " and kind = ?" : ""), ...(kind ? [kind] : []));

/** The rig keeps real time, which a test cannot wait out: make a kind of trivia timer due now. */
export const dueNow = (rig: TemplateRig, kind: string) => rig.exec("update core_timers set due = ? where module = 'trivia' and kind = ?", Date.now() - 1, kind);

/** Fire alarms until a run did what `until` looks for (a round's steps are timers): that run. */
export async function fireUntil(rig: TemplateRig, until: (run: Run) => boolean, most = 10): Promise<Run> {
  for (let i = 0; i < most; i++) {
    const run = ok(await rig.alarm());
    if (until(run)) return run;
  }
  throw new Error("nothing happened");
}
export const asksQuestion = (n: number) => (run: Run) => sends(run).some(send => textOf(send.message).includes(`Question ${n} of`));
export const REVEAL = /The answer is \*\*|got it|Nobody got this one|No answers this time/;
export const reveals = (run: Run) => edits(run).some(edit => REVEAL.test(textOf(edit.message)));
export const revealText = (run: Run) => textOf(edits(run).find(edit => REVEAL.test(textOf(edit.message)))!.message);

/** Start a round (Bo by default) and ask question 1: the card's send. */
export async function startRound(rig: TemplateRig, options: Record<string, string | number> = {}, user = bo, channel: string = IDS.general) {
  const play = await rig.command("trivia play", options, { user, channel });
  ok(play);
  const card = await fireUntil(rig, asksQuestion(1));
  return { play, card, cardId: sends(card)[0]!.id };
}

/** An own question to play, typed-only unless it has wrong options. */
export const ownQuestion = (rig: TemplateRig, id: number, question: string, answer: string, wrong: string[] = [], also: string[] = []) =>
  rig.exec(`insert into trivia_questions (guild_id, id, source, category, difficulty, kind, question, answer, also, wrong, why, at)
    values (?, ?, 'own', '', 'm', ?, ?, ?, ?, ?, 'A fact.', 0)`, IDS.guildA, id, wrong.length ? "any" : "typed", question, answer, JSON.stringify(also), JSON.stringify(wrong));

/** A typed round of one own question (a round asks what it has): the question card's id. Earlier own questions go. */
export async function typedRound(rig: TemplateRig, question: string, answer: string, also: string[] = [], wrong: string[] = []): Promise<string> {
  rig.exec("delete from trivia_questions where guild_id = ? and source = 'own'", IDS.guildA);
  ownQuestion(rig, 1, question, answer, wrong, also);
  return (await startRound(rig, { category: "own", mode: "typed" })).cardId;
}

/** ctx.decide as camelRun answers it: `noul` for every question of every item. */
export function decideWith(noul: number): TemplateRig["decide"] {
  const answer = (item: { questions: Record<string, unknown> }) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul }])) });
  return (async (request: { items?: Array<{ questions: Record<string, unknown> }>; questions?: Record<string, unknown> }) =>
    request.items ? { results: request.items.map(answer) } : answer(request as { questions: Record<string, unknown> })) as unknown as TemplateRig["decide"];
}
/** ctx.decide failing with this text for its next `times` calls (all of them when left out), then answering `then`. */
export function decideFailing(text: string, times = Infinity, then = 0.95): { decide: TemplateRig["decide"]; calls: () => number } {
  let count = 0;
  const after = decideWith(then);
  return {
    decide: (async (request: never, options: never) => { count++; if (count <= times) throw new Error(text); return (after as (a: never, b: never) => unknown)(request, options); }) as unknown as TemplateRig["decide"],
    calls: () => count,
  };
}

/** A message with more than the rig's `message` takes (stickers, attachments, its own id): any field of a message event. */
let counter = 0;
export const messageWith = (rig: TemplateRig, content: string, extra: Record<string, unknown> = {}, user: User = bo, channel: string = IDS.general, at: number = Date.now()): Promise<Run> =>
  (rig as unknown as { run(event: unknown): Promise<Run> }).run({
    kind: "message", bot: BOT, guild: IDS.guildA, channel, user, at,
    message: { id: `9100000000000${String(++counter).padStart(5, "0")}`, content, mentionsBot: false, ...extra },
  });

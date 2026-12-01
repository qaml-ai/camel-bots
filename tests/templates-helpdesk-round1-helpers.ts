// Shared helpers and server/bot storage regression suite split out of tests/templates-helpdesk-round1.test.ts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { Rpc, type WireMessage } from "../src/runtime/rpc.ts";
import { assembleTemplate, botTs, templateModule } from "../src/templates/assemble.ts";
import { fileHash } from "../src/templates/record.ts";
import { readReleased } from "../src/templates/released.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { COPY, LIMITS } from "../templates/lib/helpdesk/config.ts";

export const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const pool = new LocalWorkerdExec();
export function registerHelpdeskRound1Lifecycle() {
  test.after(() => pool.close());
}

export const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
export const HELP = IDS.general, STAFF = IDS.levels, RULES = IDS.spam;
export const KEY = (message: string) => `hd-message-${IDS.guildA}-${message}`;
export const ROLE = "400000000000000002";

export const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error}\n${run.logs.join("\n")}`);
export const replies = (run: Run) => run.actions.filter(action => action.type === "reply");
export const sends = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel));
export const edits = (run: Run) => run.actions.filter(action => action.type === "edit");
export const text = (action: unknown) => textOf((action as { message?: unknown }).message);
export const later = (rig: TemplateRig) => rig.exec("delete from core_cooldowns");

/** A bot with the help desk (and probe modules of its own), its config.ts changed by `config`. */
export async function start(options: { storage?: "bot" | "server"; more?: string[]; probes?: Record<string, string>; config?: Array<[string, string]> } = {}): Promise<TemplateRig> {
  const { files, modules } = await assembleTemplate(["helpdesk", ...(options.more ?? [])]);
  for (const [from, to] of options.config ?? []) {
    assert.ok(files["lib/helpdesk/config.ts"]!.includes(from), from);
    files["lib/helpdesk/config.ts"] = files["lib/helpdesk/config.ts"]!.replace(from, to);
  }
  for (const [id, code] of Object.entries(options.probes ?? {})) files[`lib/${id}/index.ts`] = code;
  if (options.probes || options.storage) files["bot.ts"] = botTs([...modules, ...Object.keys(options.probes ?? {})], Boolean(options.storage), options.storage);
  const rig = await TemplateRig.start(files, pool);
  ok(await rig.command("help"));
  return rig;
}

export const settings = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
export function staffCy(rig: TemplateRig) {
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ staffRoles: [IDS.roleA] }));
  rig.roles.set(IDS.cy, new Set([IDS.roleA]));
}

export type Given = number | [string, number];
/** ctx.decide answers by question id (a choice as [option, confidence]); every state and question set asked is kept. */
export function decide(rig: TemplateRig, answers: Record<string, Given> | ((state: any) => Record<string, Given>)) {
  const asked: Array<{ state: any; questions: Record<string, any> }> = [];
  rig.decide = async (request: any) => {
    const one = (item: any) => {
      asked.push(item);
      const given = typeof answers === "function" ? answers(item.state) : answers;
      return { answers: Object.fromEntries(Object.entries(item.questions as Record<string, { type: string }>).map(([id, question]) => {
        const value = given[id];
        if (question.type === "choice") {
          const [choice, confidence] = Array.isArray(value) ? value : ["none", 0.9];
          return [id, { type: "choice", choice, confidence, probabilities: {} }];
        }
        return [id, { type: "noul", noul: typeof value === "number" ? value : 0.01 }];
      })) };
    };
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
  return asked;
}

export function raw(rig: TemplateRig, event: Record<string, unknown>): Promise<Run> {
  return (rig as unknown as { run(event: unknown): Promise<Run> }).run({ bot: "btemplatetest0001", guild: IDS.guildA, channel: HELP, at: Date.now(), ...event });
}
export const submit = (rig: TemplateRig, customId: string, options: { modal: string; fields: Record<string, string>; checked?: Record<string, boolean>; user?: { id: string; name: string }; messageId?: string; channel?: string }) =>
  raw(rig, {
    kind: "interaction", customId, user: options.user ?? ada, channel: options.channel ?? HELP,
    interaction: { id: String(Math.random()), token: "rig" }, modal: options.modal, fields: options.fields, checked: options.checked ?? {},
    ...(options.messageId ? { message: { id: options.messageId } } : {}),
  });
export const deleted = (rig: TemplateRig, ...messages: string[]) => raw(rig, { kind: "messageDeleted", channel: HELP, user: null, messages });
export const corrected = (rig: TemplateRig, row: QuestionRow, content: string, channel: string = HELP, editedAt = Date.now()) => raw(rig, {
  kind: "messageEdited", channel, user: bo, message: { id: row.message_id, content, editedAt },
});

export const helpBot = { id: "810000000000000001", name: "Help desk", bot: true };
export function placeholderHistory(rig: TemplateRig, row: QuestionRow, channel: string) {
  Object.assign(rig.addHistory(channel, COPY.looking, { user: helpBot }), { id: row.answer_id });
}
export function correctedToBot(rig: TemplateRig, row: QuestionRow, words: string, channel: string = HELP) {
  placeholderHistory(rig, row, channel);
  return corrected(rig, row, `<@${helpBot.id}> ${words}`, channel);
}

export async function note(rig: TemplateRig, title: string, body: string, also = "") {
  ok(await rig.click("note", { modal: "helpdesk-note", fields: { title, body, also } }));
}
export const notes = (rig: TemplateRig) => rig.query<{ id: number; title: string; body: string; also: string; uses: number; helpful: number; unhelpful: number; source: string; source_file: string }>(
  "select id, title, body, also, uses, helpful, unhelpful, source, source_file from helpdesk_notes where guild_id = ? order by id", IDS.guildA);
export type QuestionRow = { id: number; user_id: string; text: string; status: string; mode: string; message_id: string; answer_id: string; card_id: string; people_at: number; rating: number; handed_at: number; asked_at: number; quiet: number };
export const questions = (rig: TemplateRig) => rig.query<QuestionRow>("select *, json_extract(cards, '$[#-1][0]') as card_id from helpdesk_questions where guild_id = ? order by id", IDS.guildA);
export const lastQuestion = (rig: TemplateRig) => questions(rig).at(-1)!;
export const unansweredText = async (rig: TemplateRig) => textOf(lastMessage(await rig.command("faq unanswered")));

export const CHECKED = { asks: 0.95, answered: 0.9, best: ["n1", 0.9] as [string, number], topic: 0.9, supported: 0.9, refuses: 0.05 };

/** Overlay the released files, including the page. The pool runs a git archive without repository history. */
export async function release32(t: TestContext, storage: "server" | "bot") {
  const { files, modules } = await assembleTemplate(["helpdesk"]);
  files["bot.ts"] = botTs(modules, true, storage);
  const old: Record<string, string> = { "bot.ts": files["bot.ts"], "NOTES.md": files["NOTES.md"] };
  for (const [path, hash] of Object.entries(readReleased().versions[32]!)) {
    if (!["core", "helpdesk"].includes(templateModule(path) ?? "")) continue;
    const fixture = new URL(`./fixtures/templates-v32/${path}.txt`, import.meta.url);
    old[path] = existsSync(fixture) ? readFileSync(fixture, "utf8") : files[path];
    assert.equal(fileHash(old[path]), hash, `version 32 needs its released copy of ${path}`);
  }
  const rig = await TemplateRig.start(old, pool);
  t.after(() => rig.close());
  ok(await rig.command("help"));
  settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each" });
  await note(rig, "Bookings", "Contact the host.");
  return { rig, old, files };
}

export async function answeredQuestion(rig: TemplateRig, words: string) {
  decide(rig, CHECKED);
  const ask = await rig.message(words, { user: bo, mentionsBot: true }); ok(ask);
  const answer = await rig.agent({ key: ask.agentSends[0]!.key, text: "Contact the host.\nNotes: 1" }); ok(answer);
  const row = lastQuestion(rig);
  assert.equal(row.status, "answered");
  assert.ok(edits(answer).some(e => e.messageId === row.answer_id && text(e).includes("Contact the host.")));
  return row;
}

export async function pageQuestions(rig: TemplateRig, view = "all") {
  const run = await rig.pageAs("owner", "data", "helpdesk_questions", { view }); ok(run);
  return (run.outcome.result as { rows: { id: number; text?: string; said: string; checked: boolean; where_line?: string }[] }).rows;
}

export const newColumns = ["edits", "prior_replies", "reply_to", "changed_reply", "card_state"];
export const columnInfo = (rig: TemplateRig) => rig.query<{ name: string; required: number; dflt_value: string }>(
  `select name, "notnull" as required, lower(dflt_value) as dflt_value from pragma_table_info('helpdesk_questions') order by cid`).filter(c => newColumns.includes(c.name));
export const defaults = { edits: 0, prior_replies: 0, reply_to: null, changed_reply: "", card_state: "{}" };
export const questionDefaults = (rig: TemplateRig) => rig.query(`select ${newColumns.join(", ")} from helpdesk_questions order by id`);

/** Observe the real runtime boundary. A reset refusal leaves the key live until another alarm succeeds. */
function agentCalls(t: TestContext) {
  const calls = { resets: [] as string[], sends: [] as string[], refuse: false };
  const receive = Rpc.prototype.receive;
  t.mock.method(Rpc.prototype, "receive", async function (this: Rpc, m: WireMessage) {
    if (m.type === "request" && m.params?.name === "agent_reset") {
      calls.resets.push(m.params.args.key);
      if (calls.refuse) return this.send({ type: "response", id: m.id, error: "camelRun refused the reset" });
    }
    if (m.type === "request" && m.params?.name === "agent_send") calls.sends.push(m.params.args.key);
    return receive.call(this, m);
  });
  return calls;
}

const resetDue = (rig: TemplateRig, key: string) => rig.query<{ due: number }>(
  "select due from core_timers where module = 'helpdesk' and guild = ? and kind = 'forget' and key = ?", IDS.guildA, key)[0]?.due;

/** Fire the core timers of one kind (all, when none is named), as if their time came. */
export async function nextTimer(rig: TemplateRig, kind?: string): Promise<Run> {
  if (kind) rig.exec("update core_timers set due = ? where kind = ?", Date.now() - 1_000, kind);
  else rig.exec("update core_timers set due = ?", Date.now() - 1_000);
  rig.alarms.set("core:timer", Date.now() - 1_000);
  const run = await rig.alarm();
  assert.ok(run, "a timer was set");
  ok(run);
  return run;
}

export const SERVICE_BUSY = "The AI service is busy; try again in a moment";
/** Make ctx.decide throw `error` while `down.on` is set, and otherwise answer as `rig.decide` did before. */
export function flaky(rig: TemplateRig, error = SERVICE_BUSY) {
  const inner = rig.decide;
  const down = { on: false };
  rig.decide = (request, options) => (down.on ? Promise.reject(new Error(error)) : inner(request, options));
  return down;
}

export function registerHelpdeskRound1StorageSuite(storage: "server" | "bot") {
  test(`Update: version 32 questions, cards and Check on them survive the first version 33 event (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const { rig, files } = await release32(t, storage);
      const answered = await answeredQuestion(rig, "How do I change booking 5814?");
      const request = await answeredQuestion(rig, "Can the host change the date?");
      ok(await rig.click(`helpdesk:staff:${request.id}`, { user: bo, messageId: request.answer_id }));
      const requestCard = lastQuestion(rig).card_id;
      assert.ok(requestCard);
      const marked = await answeredQuestion(rig, "Can I speak to the host?");
      ok(await rig.pageAs("owner", "method", "helpdesk_question", { action: "check", question: marked.id }));
      const closed = await answeredQuestion(rig, "Can I leave early?");
      ok(await rig.click(`helpdesk:staff:${closed.id}`, { user: bo, messageId: closed.answer_id }));
      const closedCard = lastQuestion(rig).card_id;
      ok(await rig.click(`helpdesk:card:done:${closed.id}`, { user: ada, channel: STAFF, messageId: closedCard }));
      decide(rig, { asks: 1, topic: 1 });
      ok(await rig.message("Do you allow dogs?", { user: cy, mentionsBot: true }));
      const unknown = lastQuestion(rig);
      assert.ok(unknown.card_id);
      assert.equal(unknown.status, "unknown");
      const before = await pageQuestions(rig);
      assert.equal(before.length, 5);
      const waiting = await pageQuestions(rig, "waiting");
      assert.deepEqual(waiting.map(q => q.id).sort(), [request.id, marked.id].sort());
      assert.ok(waiting.find(q => q.id === marked.id)?.checked);
      assert.deepEqual((await pageQuestions(rig, "unanswered")).map(q => q.id), [unknown.id]);
      await rig.update(files);
      assert.deepEqual(columnInfo(rig), []);
      const first = await rig.command("help"); ok(first);
      assert.equal(first.sql.filter(s => /^alter table helpdesk_questions add column/i.test(s)).length, 5);
      assert.deepEqual(columnInfo(rig).map(c => [c.name, c.required, c.dflt_value]), [
        ["edits", 1, "0"], ["prior_replies", 1, "0"], ["reply_to", 0, "null"], ["changed_reply", 1, "''"], ["card_state", 1, "'{}'"],
      ]);
      assert.deepEqual(questionDefaults(rig), before.map(() => defaults));
      assert.deepEqual(await pageQuestions(rig), before);
      assert.deepEqual(await pageQuestions(rig, "waiting"), waiting);
      const take = await rig.click(`helpdesk:card:take:${request.id}`, { user: ada, channel: STAFF, messageId: requestCard }); ok(take);
      assert.ok(edits(take).some(e => e.messageId === requestCard && text(e).includes("Ada is on it.")));
      const dismiss = await rig.click(`helpdesk:card:dismiss:${unknown.id}`, { user: ada, channel: STAFF, messageId: unknown.card_id }); ok(dismiss);
      assert.ok(edits(dismiss).some(e => e.messageId === unknown.card_id && components(e.message).length === 0));
      assert.deepEqual(await pageQuestions(rig, "unanswered"), []);
      const edit = await corrected(rig, answered, "Different words."); ok(edit);
      assert.deepEqual([edit.agentSends, edits(edit)], [[], []]);
      assert.deepEqual(rig.query("select text, norm, answer, prompt, answer_id from helpdesk_questions where id = ?", answered.id),
        [{ text: "", norm: "", answer: "", prompt: "edited", answer_id: answered.answer_id }]);
      const erased = (await pageQuestions(rig)).find(q => q.id === answered.id)!;
      assert.deepEqual([erased.where_line, erased.text, erased.said], [COPY.editedMessage, undefined, ""]);
      const closedEdit = await corrected(rig, closed, "Changed."); ok(closedEdit);
      const redrawn = edits(closedEdit).find(e => e.messageId === closedCard);
      assert.ok(redrawn && text(redrawn).includes("Done by Ada."));
      assert.deepEqual(components(redrawn.message), []);
    });

  test(`Undo: version 32 answers a new question and reads its dashboard on the migrated database (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const { rig, old, files } = await release32(t, storage);
      await rig.update(files);
      const before = await answeredQuestion(rig, "Can I book before noon?");
      // A v33 reply is still being written when the owner undoes the update.
      ok(await rig.message("What about Saturday?", { user: bo, mentionsBot: true, replyTo: before.answer_id }));
      const pending = lastQuestion(rig);
      const prompt = () => rig.query<{ prompt: string }>("select prompt from helpdesk_questions where id = ?", pending.id)[0]!.prompt;
      assert.equal(JSON.parse(prompt()).replyTo, before.answer_id);
      await rig.update(old);
      ok(await corrected(rig, pending, "Never mind."));
      assert.equal(prompt(), "edited");
      assert.ok(!JSON.stringify(questionDefaults(rig)).includes(before.answer_id));
      const after = await answeredQuestion(rig, "Can I book after noon?");
      assert.deepEqual(columnInfo(rig).map(c => c.name), newColumns);
      assert.deepEqual(questionDefaults(rig).at(-1), defaults);
      const rows = await pageQuestions(rig);
      for (const q of [before, after]) {
        const shown = rows.find(row => row.id === q.id);
        assert.deepEqual([shown?.text, shown?.said], [q.text, "Contact the host."]);
      }
    });

  test(`A later edit keeps the changed-message notice and deletion removes it (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
      await note(rig, "Bookings", "Contact the host.");
      const source = await answeredQuestion(rig, "Where is my booking?");
      for (const remove of [false, true]) {
        ok(await rig.message("Is booking 5814 ready?", { user: bo, mentionsBot: true, replyTo: source.answer_id }));
        const row = lastQuestion(rig);
        const saved = () => rig.query<{ text: string; prompt: string; reply_to: string; changed_reply: string }>(
          "select text, prompt, reply_to, changed_reply from helpdesk_questions where id = ?", row.id)[0]!;
        assert.equal(saved().reply_to, "reply");
        assert.equal(JSON.parse(saved().prompt).replyTo, source.answer_id);
        // Keep the erased row so a missing clear cannot pass just because the row was dropped.
        rig.exec("update helpdesk_questions set status = 'answered' where id = ?", row.id);
        ok(await rig.pageAs("owner", "method", "helpdesk_question", { action: "check", question: row.id }));
        rig.exec("update helpdesk_questions set status = 'answering' where id = ?", row.id);
        const busy = `edit:${row.answer_id}`;
        rig.refusals.set(busy, "You are being rate limited.");
        ok(await corrected(rig, row, "A different booking."));
        assert.deepEqual(saved(), { text: "", prompt: "edited", reply_to: "", changed_reply: "" });
        const checks = decide(rig, CHECKED);
        const duringRetry = await rig.message("Which desk?", { user: bo, mentionsBot: true, replyTo: row.answer_id }); ok(duringRetry);
        assert.equal(checks[0]!.state.earlier, undefined);
        assert.doesNotMatch(duringRetry.agentSends[0]!.text, /Earlier, they asked|5814/);
        rig.refusals.delete(busy);
        const shown = await nextTimer(rig, "show");
        assert.deepEqual(edits(shown).map(e => [e.messageId, text(e)]), [[row.answer_id, COPY.changedWhileAnswering]]);
        assert.equal(saved().changed_reply, row.answer_id);
        const erased = remove ? await deleted(rig, row.message_id) : await corrected(rig, row, "Changed again."); ok(erased);
        assert.equal(erased.actions.some(a => a.type === "delete" && a.messageId === row.answer_id), remove);
        assert.deepEqual(saved(), { text: "", prompt: remove ? "deleted" : "edited", reply_to: "", changed_reply: remove ? "" : row.answer_id });
      }
      ok(await rig.message("What about Sunday?", { user: bo, mentionsBot: true, replyTo: source.answer_id }));
      const row = lastQuestion(rig);
      ok(await rig.click(`helpdesk:staff:${row.id}`, { user: bo, messageId: row.answer_id }));
      assert.equal(JSON.parse(rig.query<{ prompt: string }>("select prompt from helpdesk_questions where id = ?", row.id)[0]!.prompt).replyTo, source.answer_id);
      ok(await deleted(rig, row.message_id));
      assert.deepEqual(rig.query("select text, prompt, reply_to, changed_reply from helpdesk_questions where id = ?", row.id),
        [{ text: "", prompt: "deleted", reply_to: "", changed_reply: "" }]);
    });

  test(`Private reply targets, card history and notices stay out of public checks, queued turns and delivery (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each" });
      await note(rig, "Bookings", "Contact the host.");
      decide(rig, { asks: 1, topic: 1 });
      ok(await rig.command("faq ask", { question: "Who can see private booking 5814?" }, { user: bo }));
      const privateRow = lastQuestion(rig);
      assert.ok(privateRow.card_id);
      assert.deepEqual(rig.query<{ card_state: string }>("select card_state from helpdesk_questions where id = ?", privateRow.id).map(q => JSON.parse(q.card_state)),
        [{ unanswered: { channel: STAFF } }]);
      const notice = "730000000000000001";
      const privateAnswer = privateRow.answer_id || "730000000000000002";
      // Exercise a row with all the references present, including an older private row known only by its shape.
      rig.exec("update helpdesk_questions set mode = 'reply', reply_to = 'reply', answer_id = ?, changed_reply = ?, card_state = ? where id = ?",
        privateAnswer, notice, JSON.stringify({ unanswered: { channel: STAFF, lines: '["Private staff receipt 5814"]' } }), privateRow.id);
      const checks = decide(rig, CHECKED);
      rig.refusals.set("agent.send", SERVICE_BUSY);
      ok(await rig.message("Where is the booking desk?", { user: bo, mentionsBot: true, replyTo: notice }));
      assert.equal(checks.at(-1)!.state.earlier, undefined);
      assert.doesNotMatch(JSON.stringify(checks.at(-1)!.state), /5814/);
      const queued = lastQuestion(rig);
      rig.exec(`update helpdesk_questions set reply_to = 'reply',
        prompt = json_set(prompt, '$.earlierId', ?, '$.replyTo', ?) where id = ?`, privateRow.id, privateAnswer, queued.id);
      rig.refusals.delete("agent.send");
      const send = (await nextTimer(rig, "drain")).agentSends[0]!;
      assert.equal(send.options.data?.earlier, "0");
      assert.match(send.text, /Where is the booking desk/);
      assert.doesNotMatch(send.text, /Earlier, they asked|5814/);
      for (const id of [privateRow.card_id, notice]) assert.ok(!send.text.includes(id));
      const running = await rig.message("Is the desk open?", { user: bo, mentionsBot: true }); ok(running);
      rig.exec("update helpdesk_questions set prompt = json_set(prompt, '$.earlierId', ?) where id = ?", privateRow.id, lastQuestion(rig).id);
      const before = checks.length;
      const end = await rig.agent({ key: running.agentSends[0]!.key, text: "Private draft about 5814.\nNotes: 1" }); ok(end);
      assert.equal(checks.length, before, "the private draft never reaches the after-check");
      assert.deepEqual(end.actions, []);
      assert.doesNotMatch(JSON.stringify(end.agentSends), /5814/);
    });

  test(`Card state keeps routing and staff action receipts through an edit and a deletion (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each" });
      decide(rig, { asks: 1, topic: 1 });
      ok(await rig.message("Can I change reservation 5814?", { user: bo, mentionsBot: true }));
      const row = lastQuestion(rig);
      const teach = await rig.pageAs("owner", "method", "helpdesk_question", {
        action: "teach", question: row.id, answer: "The staff code is lantern.", tell: true, save: false,
      }); ok(teach);
      assert.ok(sends(teach, HELP).some(a => text(a).includes("lantern")));
      const pass = await rig.click(`helpdesk:staff:${row.id}`, { user: bo, messageId: row.answer_id }); ok(pass);
      const request = lastQuestion(rig).card_id;
      assert.ok(request && request !== row.card_id);
      const metadata = () => JSON.parse(rig.query<{ card_state: string }>("select card_state from helpdesk_questions where id = ?", row.id)[0]!.card_state);
      const expected = { unanswered: { channel: STAFF, done: 1, lines: JSON.stringify(["-# Answered by Ada."]) }, request: { channel: STAFF } };
      assert.deepEqual(metadata(), expected);
      settings(rig, { helpChannels: [HELP], staffChannel: RULES });
      for (const remove of [false, true]) {
        // A cached message key and free-form card line must both disappear, even on a retained deletion.
        const saved = metadata();
        saved[row.card_id] = { channel: STAFF, lines: '["Private booking 5814"]' };
        saved.unanswered.lines = JSON.stringify(["-# Answered by Ada.", "The staff code is lantern."]);
        rig.exec("update helpdesk_questions set card_state = ? where id = ?", JSON.stringify(saved), row.id);
        const run = remove ? await deleted(rig, row.message_id) : await corrected(rig, row, "Changed words."); ok(run);
        assert.deepEqual(metadata(), expected);
        const cards = edits(run).filter(e => e.channel === STAFF);
        assert.deepEqual(cards.map(e => e.messageId), [row.card_id, request]);
        for (const card of cards) {
          assert.ok(text(card).includes(remove ? COPY.deletedMessage : COPY.editedMessage));
          assert.doesNotMatch(text(card), /5814|lantern|Changed words/);
        }
      }
    });

  test(`question keys are freed on answer, staff closure and 30 minutes idle (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "never" });
      await note(rig, "Bookings", "Contact the host.");
      const calls = agentCalls(t);
      const ask = async (words: string, answered = false) => {
        decide(rig, { ...CHECKED, refuses: answered ? 0.05 : 0.95 });
        ok(await rig.message(words, { user: bo, mentionsBot: true }));
        const row = lastQuestion(rig), key = KEY(row.message_id);
        assert.ok(resetDue(rig, key)! > Date.now(), "a running turn has an idle deadline");
        ok(await rig.agent({ key, text: answered ? "Contact the host.\nNotes: 1" : "I don't know.\nNotes: none" }));
        assert.ok(resetDue(rig, key)! <= Date.now());
        return row;
      };
      const freed = async (...rows: QuestionRow[]) => {
        const before = calls.resets.length;
        const run = await rig.alarm(); assert.ok(run); ok(run);
        const keys = rows.map(row => KEY(row.message_id));
        assert.deepEqual(calls.resets.slice(before).sort(), keys.sort());
        for (const key of keys) assert.equal(resetDue(rig, key), undefined);
      };
      await freed(await ask("Where can I book?", true));
      await freed(await ask("Where is the host?"));

      // A still-open conversation from before the update may have time left on its idle timer.
      const hold = (row: QuestionRow) => rig.exec("update core_timers set due = ? where kind = 'forget' and key = ?", Date.now() + 30 * 60_000, KEY(row.message_id));
      const idle = await ask("Where does the host work?");
      hold(idle);
      rig.alarms.set("core:timer", resetDue(rig, KEY(idle.message_id))! - 1);
      const early = await rig.alarm(); assert.ok(early); ok(early);
      assert.equal(rig.alarms.get("core:timer"), resetDue(rig, KEY(idle.message_id)));
      await freed(idle);
      for (const action of ["done", "answer"]) {
        const row = await ask(`How can the host help with ${action}?`);
        hold(row);
        ok(await rig.click(`helpdesk:staff:${row.id}`, { user: bo, messageId: row.answer_id }));
        ok(await rig.pageAs("owner", "method", "helpdesk_question", { action, question: row.id, ...(action === "answer" ? { answer: "Contact the host." } : {}) }));
        assert.ok(resetDue(rig, KEY(row.message_id))! <= Date.now());
        await freed(row);
      }
      for (const action of ["dismiss", "teach"]) {
        const first = await ask("Where do we meet?"), second = await ask("Where do we meet?");
        hold(first); hold(second);
        const fields = action === "teach" ? { answer: "Meet the host.", save: true, title: "Meeting point", tell: false } : {};
        ok(await rig.pageAs("owner", "method", "helpdesk_question", { action, question: second.id, ...fields }));
        for (const row of [first, second]) assert.ok(resetDue(rig, KEY(row.message_id))! <= Date.now());
        await freed(first, second);
      }
    });

  test(`a rolled-back turn releases its own Discord key when the row is missing or reused (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Bookings", "Contact the host.");
      const checks = decide(rig, CHECKED), calls = agentCalls(t);
      let next = 710000000000000001n;
      const ask = (privateAsk: boolean, user: { id: string; name: string }, channel: string, words: string) => {
        const id = String(next++);
        const run = privateAsk
          ? raw(rig, { kind: "command", name: "ask", user, channel, options: { question: words }, interaction: { id, token: "rig", ephemeral: true } })
          : raw(rig, { kind: "message", user, channel, message: { id, content: words, mentionsBot: true } });
        return { id, run };
      };
      for (const [wasPrivate, isPrivate] of [[false, false], [true, true], [true, false], [false, true], [true, null]] as const) {
        const count = questions(rig).length;
        // The final daily tally is local. Refusing it rolls the event back after the real host accepted the send.
        rig.exec("create trigger refuse_tally before insert on helpdesk_days begin select raise(abort, 'tally unavailable'); end");
        const original = ask(wasPrivate, bo, RULES, "Who can change booking 5814?");
        const failed = await original.run;
        rig.exec("drop trigger refuse_tally");
        assert.equal(questions(rig).length, count);
        const old = failed.agentSends[0]!;
        assert.equal(old.key, `hd-${wasPrivate ? "interaction" : "message"}-${IDS.guildA}-${original.id}`);
        assert.equal(resetDue(rig, old.key), undefined);
        if (isPrivate !== null) {
          const replacement = ask(isPrivate, cy, HELP, "What time does the desk open?");
          const accepted = await replacement.run; ok(accepted);
          const fresh = accepted.agentSends[0]!;
          assert.equal(fresh.options.data?.q, old.options.data?.q, "the old database number was reused");
          assert.equal(fresh.key, `hd-${isPrivate ? "interaction" : "message"}-${IDS.guildA}-${replacement.id}`);
          assert.notEqual(fresh.key, old.key);
          assert.doesNotMatch(fresh.text, /5814/);
        }
        const before = checks.length;
        const orphan = await rig.agent({ key: old.key, text: "Booking 5814 is ready.\nNotes: 1" }); ok(orphan);
        assert.deepEqual([orphan.actions, orphan.agentSends, checks.length], [[], [], before]);
        assert.ok(resetDue(rig, old.key)! <= Date.now());
        const cleanup = await rig.alarm(); assert.ok(cleanup); ok(cleanup);
        assert.ok(calls.resets.includes(old.key));
        if (isPrivate !== null) {
          const fresh = rig.agentSends.at(-1)!;
          assert.equal(lastQuestion(rig).status, "answering");
          assert.ok(!calls.resets.includes(fresh.key));
          const answered = await rig.agent({ key: fresh.key, text: "Contact the host.\nNotes: 1" }); ok(answered);
          assert.equal(lastQuestion(rig).status, "answered");
          assert.doesNotMatch(JSON.stringify(answered.actions), /booking 5814/i); // not /5814/: a random message id can hold those digits
        }
      }
    });

  test(`refused, quiet and empty turns release their key at completion (${storage} storage)`,
    { skip, timeout: 60_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP], whenUnknown: "quiet", unknownToStaff: "never" });
      await note(rig, "Bookings", "Contact the host.");
      const calls = agentCalls(t);
      for (const path of ["refused", "quiet", "empty"]) {
        decide(rig, { ...CHECKED, refuses: 0.95, best: ["n1", 0.5] });
        const sent = await rig.message("Where do I go for help?", { user: bo, mentionsBot: path !== "quiet" }); ok(sent);
        const key = sent.agentSends[0]!.key;
        const end = await rig.agent({ key, text: path === "empty" ? "" : "I don't know.\nNotes: none" }); ok(end);
        assert.equal(lastQuestion(rig).status, path === "empty" ? "unsure" : "unknown");
        if (path === "quiet") assert.ok(end.actions.some(a => a.type === "delete"));
        else assert.ok(edits(end).length);
        assert.ok(resetDue(rig, key)! <= Date.now());
        const cleanup = await rig.alarm(); assert.ok(cleanup); ok(cleanup);
        assert.ok(calls.resets.includes(key));
        assert.equal(resetDue(rig, key), undefined);
      }
    });

  test(`a reply can use and rate its older answer (${storage} storage)`,
    { skip, timeout: 60_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Bookings", "Contact the host.");
      for (const rating of [1, -1]) {
        decide(rig, CHECKED);
        ok(await rig.message("Can the host change booking 5814?", { user: bo, mentionsBot: true }));
        ok(await rig.agent({ text: "Contact the host.\nNotes: 1" }));
        const old = lastQuestion(rig);
        rig.exec("update helpdesk_questions set asked_at = ?", Date.now() - 31 * 60_000);
        if (rating === -1) {
          ok(await rig.message("Does the desk open at noon?", { user: bo, mentionsBot: true }));
          ok(await rig.agent({ text: "Ask the host.\nNotes: 1" }));
        }
        const checks = decide(rig, rating === 1 ? { thanks: 1 } : { unhappy: 1 });
        const reply = await rig.message(rating === 1 ? "Thanks!" : "That didn't help.", { user: bo, mentionsBot: true, replyTo: old.answer_id }); ok(reply);
        assert.equal(checks[0]!.state.earlier, old.text);
        assert.ok("thanks" in checks[0]!.questions);
        assert.equal(questions(rig).find(q => q.id === old.id)!.rating, rating);
        assert.equal(edits(reply)[0]?.messageId, old.answer_id);
        assert.deepEqual(reply.agentSends, []);
        if (rating === -1) assert.equal(lastQuestion(rig).rating, 0);
      }
    });

  for (const stage of ["during a turn", "in the queue", "while delivery is pending"]) {
    test(`a correction ${stage} reuses the original placeholder (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Gate", "Meet at the north gate.");
      const checks = decide(rig, CHECKED), calls = agentCalls(t);
      if (stage === "in the queue") rig.refusals.set("agent.send", SERVICE_BUSY);
      ok(await rig.message("Is it the south gate?", { user: bo, mentionsBot: stage !== "during a turn" }));
      const row = lastQuestion(rig), original = KEY(row.message_id);
      if (stage === "while delivery is pending") {
        rig.refusals.set("edit", "You are being rate limited.");
        ok(await rig.agent({ text: "Old draft about the south gate.\nNotes: 1" }));
        rig.refusals.delete("edit");
        assert.equal(rig.query("select key from core_timers where kind = 'show'").length, 1);
      }
      const before = calls.sends.length;
      const edit = await (stage === "during a turn" ? corrected : correctedToBot)(rig, row, "Is it the north gate?"); ok(edit);
      assert.deepEqual([edit.actions, calls.sends.length, calls.resets], [[], before, []]);
      assert.equal(lastQuestion(rig).text, "Is it the north gate?");
      assert.ok(resetDue(rig, original)! <= Date.now());
      assert.deepEqual(rig.query("select key from core_timers where kind in ('show', 'late', 'recheck')"), []);
      if (stage === "during a turn") {
        const before = checks.length;
        const cooling = await nextTimer(rig, "reask");
        assert.deepEqual([cooling.agentSends, checks.length], [[], before]);
        later(rig);
      }
      let replacement = await nextTimer(rig, "reask");
      if (stage === "in the queue") {
        assert.equal(lastQuestion(rig).status, "waiting");
        rig.refusals.delete("agent.send");
        replacement = await nextTimer(rig, "drain");
      }
      const turn = replacement.agentSends[0]!;
      assert.ok(calls.resets.includes(original));
      assert.equal(checks.at(-1)!.state.question, "Is it the north gate?");
      assert.match(turn.text, /Question from Bo: Is it the north gate/);
      assert.doesNotMatch(turn.text, /south gate|Earlier, they asked/);
      assert.ok(turn.key.startsWith("hd-") && turn.key.includes(row.message_id) && turn.key !== original);
      assert.deepEqual(questions(rig).map(q => [q.id, q.answer_id]), [[row.id, row.answer_id]]);
      const stale = await rig.agent({ key: original, data: { q: String(row.id), guild: IDS.guildA }, text: "Old draft.\nNotes: 1" }); ok(stale);
      assert.deepEqual(stale.actions, []);
      const answer = await rig.agent({ key: turn.key, text: "Meet at the north gate.\nNotes: 1" }); ok(answer);
      assert.deepEqual(edits(answer).map(e => e.messageId), [row.answer_id]);
      assert.match(text(edits(answer)[0]), /Meet at the north gate/);
      assert.equal(replies(answer).length, 0);
    });
  }

  test(`a re-ask that exhausts its retries erases the question and shows the changed-message notice (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message("Which gat?", { user: bo, mentionsBot: true }));
    const row = lastQuestion(rig);
    ok(await correctedToBot(rig, row, "Which gate?"));
    rig.exec("create trigger refuse_tally before insert on helpdesk_days begin select raise(abort, 'tally unavailable'); end");
    for (let i = 0; i < 4; i++) {
      const retry = await nextTimer(rig, "reask");
      assert.equal(retry.agentSends.length, 1);
      assert.equal(lastQuestion(rig).status, "answering");
    }
    const last = await nextTimer(rig, "reask");
    assert.deepEqual(rig.query("select status, text, norm, prompt, changed_reply from helpdesk_questions"),
      [{ status: "unknown", text: "", norm: "", prompt: "edited", changed_reply: row.answer_id }]);
    assert.equal(text(edits(last).at(-1)), COPY.changedWhileAnswering);
    assert.deepEqual(rig.query("select kind from core_timers where kind in ('reask','late','recheck','show')"), []);
    const stale = await rig.agent({ text: "Old draft.\nNotes: 1" }); ok(stale);
    assert.deepEqual(stale.actions, []);
  });

  test(`a correction that cannot start a turn restores the changed-message notice (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message("Which gat?", { user: bo, mentionsBot: true }));
    const row = lastQuestion(rig);
    ok(await correctedToBot(rig, row, "Which gate?"));
    const refused = `edit:${row.answer_id}`;
    rig.refusals.set(refused, "Missing Permissions (50013)");
    const get = rig.refusals.get.bind(rig.refusals);
    t.mock.method(rig.refusals, "get", (key: string) => {
      const error = get(key);
      if (key === refused) rig.refusals.delete(key);
      return error;
    });
    const run = await nextTimer(rig, "reask");
    assert.deepEqual(run.agentSends, []);
    assert.deepEqual(edits(run).map(e => [e.messageId, text(e)]), [[row.answer_id, COPY.changedWhileAnswering]]);
    assert.deepEqual([lastQuestion(rig).text, lastQuestion(rig).status], ["", "unknown"]);
  });

  test(`quiet corrections recheck member mentions, raid mode and the help channel (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    await note(rig, "Gate", "Meet at the north gate.");
    const checks = decide(rig, CHECKED);
    for (const gate of ["member mention", "raid", "channel removed"]) {
      settings(rig, { helpChannels: [HELP] });
      later(rig);
      ok(await rig.message("Which gate do we meet at?", { user: bo }));
      const row = lastQuestion(rig);
      const words = gate === "member mention" ? `<@${ada.id}> can you help me with the gate?` : "Is the north gate open?";
      const edit = await corrected(rig, row, words); ok(edit);
      if (gate === "raid") rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?)", IDS.guildA, JSON.stringify({ on: { until: Date.now() + 60_000 } }));
      if (gate === "channel removed") settings(rig, { helpChannels: [] });
      later(rig);
      const before = checks.length;
      const run = await nextTimer(rig, "reask");
      assert.deepEqual([checks.length, run.agentSends], [before, []], gate);
      assert.deepEqual([lastQuestion(rig).text, lastQuestion(rig).status, text([...edits(edit), ...edits(run)][0])], ["", "unknown", COPY.changedWhileAnswering]);
      if (gate === "raid") rig.exec("delete from core_settings where module = 'core.raid'");
    }
  });

  for (const chat of [false, true]) {
    test(`addressed corrections follow current channel and mention settings with chat ${chat ? "on" : "off"} (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
      const rig = await start({ storage, config: chat ? [["CHAT_MODULE = false", "CHAT_MODULE = true"]] : [] }); t.after(() => rig.close());
      await note(rig, "Gate", "Meet at the north gate.");
      const checks = decide(rig, CHECKED);
      for (const [channel, parent, allowed] of [[HELP, undefined, false], [RULES, HELP, true]] as const) {
        settings(rig, { helpChannels: [HELP], answerAddressed: true });
        ok(await rig.message("Which gate?", { user: bo, channel, parent, mentionsBot: true }));
        const row = lastQuestion(rig);
        ok(await correctedToBot(rig, row, "Which north gate?", channel));
        settings(rig, { helpChannels: allowed ? [HELP] : [], answerAddressed: chat });
        const before = checks.length;
        const run = await nextTimer(rig, "reask");
        assert.deepEqual([checks.length - before, run.agentSends.length], allowed ? [1, 1] : [0, 0]);
        if (!allowed) assert.equal(text(edits(run)[0]), COPY.changedWhileAnswering);
      }
    });
  }

  test(`a thread keeps its parent through queued corrections, and older turns use the mention setting (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP], answerAddressed: false });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message("Which gate?", { user: bo, channel: RULES, parent: HELP, mentionsBot: true }));
    const row = lastQuestion(rig);
    ok(await correctedToBot(rig, row, "Which north gate?", RULES));
    rig.refusals.set("agent.send", SERVICE_BUSY);
    ok(await nextTimer(rig, "reask"));
    rig.refusals.delete("agent.send");
    assert.equal((await nextTimer(rig, "drain")).agentSends.length, 1);
    ok(await correctedToBot(rig, row, "When does the north gate open?", RULES));
    assert.equal((await nextTimer(rig, "reask")).agentSends.length, 1);

    for (const answerAddressed of [true, false]) {
      ok(await rig.message("Is the gate open today?", { user: bo, channel: RULES, parent: HELP, mentionsBot: true }));
      const older = lastQuestion(rig);
      rig.exec("update helpdesk_questions set prompt = json_remove(prompt, '$.parent') where id = ?", older.id);
      ok(await correctedToBot(rig, older, "Is it open on Mondays?", RULES));
      settings(rig, { helpChannels: [HELP], answerAddressed });
      const run = await nextTimer(rig, "reask");
      assert.equal(run.agentSends.length, Number(answerAddressed));
      if (!answerAddressed) assert.equal(text(edits(run)[0]), COPY.changedWhileAnswering);
    }
  });

  test(`a chat correction clears the words and replaces or deletes the placeholder (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    for (const addressed of [true, false]) {
      decide(rig, CHECKED);
      ok(await rig.message("Which gate do we meet at?", { user: bo, mentionsBot: addressed }));
      const row = lastQuestion(rig);
      ok(await (addressed ? correctedToBot : corrected)(rig, row, "Hi there, never mind!"));
      later(rig);
      decide(rig, { asks: 0 });
      const run = await nextTimer(rig, "reask");
      assert.deepEqual(run.agentSends, []);
      if (addressed) {
        assert.equal(edits(run)[0]?.messageId, row.answer_id);
        assert.match(text(edits(run)[0]), /Hi Bo!/);
      } else assert.deepEqual(run.actions.map(a => a.type === "delete" && a.messageId), [row.answer_id]);
      assert.deepEqual(rig.query("select text, norm, answer from helpdesk_questions where id = ?", row.id), [{ text: "", norm: "", answer: "" }]);
      assert.match(await unansweredText(rig), /Nothing waiting/);
      for (const view of ["unanswered", "waiting"]) {
        const page = await rig.pageAs("owner", "data", "helpdesk_questions", { view }); ok(page);
        assert.deepEqual((page.outcome.result as { rows: unknown[] }).rows, []);
      }
    }
  });

  test(`unrecorded follow-ups, limits and busy checks retire the corrected question (${storage} storage)`, { skip, timeout: 120_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    const normal = { helpChannels: [HELP], perPerson: 100 };
    settings(rig, normal);
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message("Which gate is open?", { user: bo, mentionsBot: true }));
    const source = lastQuestion(rig);
    ok(await rig.agent({ text: "Meet at the north gate.\nNotes: 1" }));
    for (const reason of ["thanks", "unhappy", "off topic", "already told", "checks used", "step back", "busy check", "cooldown"]) {
      const quiet = reason === "step back" || reason === "cooldown";
      later(rig);
      settings(rig, normal);
      decide(rig, CHECKED);
      ok(await rig.message("Which gate opens first?", { user: bo, mentionsBot: !quiet }));
      const row = lastQuestion(rig);
      ok(await (quiet ? corrected : correctedToBot)(rig, row, "Can someone help me here?"));
      if (reason !== "cooldown") later(rig);
      if (reason === "already told") {
        settings(rig, { ...normal, perPerson: 1 });
        rig.exec("update helpdesk_people set told = day where user_id = ?", bo.id);
      }
      if (reason === "checks used") rig.exec("update helpdesk_people set checks = ? where user_id = ?", LIMITS.checksPerPerson, bo.id);
      if (reason === "step back") rig.exec("update helpdesk_questions set people_at = ? where id = ?", Date.now(), source.id);
      if (reason === "busy check") rig.decide = async () => { throw new Error(SERVICE_BUSY); };
      if (reason === "off topic") decide(rig, { asks: 1, topic: 0 });
      if (reason === "thanks" || reason === "unhappy") decide(rig, { [reason]: 1 });
      if (reason === "cooldown") await nextTimer(rig, "reask"); // The original cooldown gets one wait.
      const run = await nextTimer(rig, "reask");
      assert.deepEqual(run.agentSends, [], reason);
      const visible = reason === "unhappy" ? COPY.sorryNoStaff : reason === "busy check" ? COPY.answeringMany : null;
      const post = edits(run).find(e => e.messageId === row.answer_id);
      if (reason === "off topic") assert.match(text(post), /I can only help with questions about/);
      else if (visible) assert.equal(text(post), visible, reason);
      else assert.ok(run.actions.some(a => a.type === "delete" && a.messageId === row.answer_id), reason);
      assert.deepEqual(rig.query("select text, norm, answer, status from helpdesk_questions where id = ?", row.id),
        [{ text: "", norm: "", answer: "", status: "removed" }], reason);
      rig.exec("update helpdesk_people set checks = 0, told = '' where user_id = ?", bo.id);
      rig.exec("update helpdesk_questions set people_at = 0 where id = ?", source.id);
    }
  });

  test(`a busy correction retries its placeholder twelve times with one notes check (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    const checks = decide(rig, CHECKED);
    ok(await rig.message("Which gat?", { user: bo }));
    const row = lastQuestion(rig);
    ok(await corrected(rig, row, "Which gate?"));
    later(rig);
    rig.refusals.set("edit", "You are being rate limited.");
    const checked = await nextTimer(rig, "reask");
    assert.equal(checked.agentSends.length, 1);
    assert.deepEqual(rig.query("select kind from core_timers where kind = 'reask'"), []);
    for (let i = 0; i < 12; i++) {
      assert.deepEqual(rig.query("select tries from core_timers where kind = 'show'"), [{ tries: 0 }]);
      assert.deepEqual((await nextTimer(rig, "show")).agentSends, []);
    }
    assert.equal(checks.length, 2, "one original check and one corrected check");
    assert.deepEqual(rig.query("select checks from helpdesk_people where user_id = ?", bo.id), [{ checks: 2 }]);
    assert.deepEqual(rig.query("select checked, asked from helpdesk_days"), [{ checked: 2, asked: 2 }]);
    rig.refusals.clear();
    const shown = await nextTimer(rig, "show");
    assert.deepEqual(edits(shown).map(e => [e.messageId, text(e)]), [[row.answer_id, COPY.looking]]);
  });

  for (const verdict of ["thanks", "unhappy"] as const) {
    test(`a ${verdict} correction keeps its check and rating while Discord is busy (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Bookings", "Contact the host.");
      const source = await answeredQuestion(rig, "Who can change my booking?");
      ok(await rig.message("Where can I find the host?", { user: bo, mentionsBot: true }));
      const row = lastQuestion(rig);
      const thanks = verdict === "thanks";
      ok(await correctedToBot(rig, row, thanks ? "Thanks, that worked!" : "That didn't help."));
      const checks = decide(rig, { [verdict]: 1 });
      const counted = () => rig.query<{ checks: number }>("select checks from helpdesk_people where user_id = ?", bo.id)[0]!.checks;
      const before = counted();
      rig.refusals.set(`edit:${source.answer_id}`, "Discord failed: 503 Service Unavailable");
      if (thanks) rig.refusals.set("react", "You are being rate limited.");
      const checked = await nextTimer(rig, "reask");
      assert.equal(counted(), before + 1);
      assert.equal(questions(rig).find(q => q.id === source.id)!.rating, thanks ? 1 : -1);
      assert.equal(notes(rig)[0]![thanks ? "helpful" : "unhelpful"], 1);
      assert.deepEqual(rig.query("select kind from core_timers where kind = 'reask'"), []);
      if (thanks) {
        assert.ok(checked.calls.some(c => c.method === "react"));
        assert.ok(checked.actions.some(a => a.type === "delete" && a.messageId === row.answer_id));
      } else assert.deepEqual(edits(checked).map(e => [e.messageId, text(e)]), [[row.answer_id, COPY.sorryNoStaff]]);

      assert.deepEqual((await nextTimer(rig, "rating")).actions, []);
      rig.refusals.clear();
      const shown = await nextTimer(rig, "rating");
      assert.deepEqual(shown.actions.map(a => a.type === "edit" && a.messageId), [source.answer_id]);
      assert.match(text(edits(shown)[0]), thanks ? /This helped Bo/ : /This didn't help Bo/);
      assert.equal(checks.length, 1);
      assert.equal(counted(), before + 1);
    });
  }

  test(`a redelivered edit preserves a deferred greeting or quoted note (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    await note(rig, "Gate", "Meet at the north gate.");
    for (const quote of [false, true]) {
      settings(rig, { helpChannels: [HELP] });
      decide(rig, CHECKED);
      ok(await rig.message("Which gat?", { user: bo, mentionsBot: true }));
      const row = lastQuestion(rig);
      const words = quote ? "Which gate?" : "Hello!";
      ok(await correctedToBot(rig, row, words));
      settings(rig, { helpChannels: [HELP], dailyAnswers: 0 });
      const checks = decide(rig, quote ? CHECKED : { asks: 0 });
      rig.refusals.set("edit", "You are being rate limited.");
      const checked = await nextTimer(rig, "reask");
      assert.deepEqual(checked.agentSends, []);
      assert.equal(lastQuestion(rig).status, quote ? "quoted" : "removed");
      assert.deepEqual((await nextTimer(rig, "show")).actions, []);
      rig.refusals.clear();
      const before = lastQuestion(rig);
      const timer = () => rig.query("select * from core_timers where kind = 'show' and key = ?", String(row.id));
      const waiting = timer();
      assert.equal(waiting.length, 1);
      const content = `<@${helpBot.id}> ${words}`;
      for (const [at, body] of [[before.asked_at, content], [before.asked_at, "Other words"], [before.asked_at - 1, "Older words"]] as const) {
        const again = await corrected(rig, row, body, HELP, at); ok(again);
        assert.deepEqual(again.actions, []);
        assert.deepEqual(lastQuestion(rig), before);
        assert.deepEqual(timer(), waiting);
      }
      const shown = await nextTimer(rig, "show");
      const [reply] = edits(shown);
      assert.equal(reply?.messageId, row.answer_id);
      assert.match(text(reply), quote ? /Meet at the north gate/ : /Hi Bo!/);
      assert.equal(checks.length, 1);
      assert.equal(notes(rig)[0]!.uses, Number(quote));
    }
  });

  test(`a second edit replaces a deferred greeting or quoted note and keeps it off the unanswered lists (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    await note(rig, "Gate", "Meet at the north gate.");
    for (const quote of [true, false]) {
      settings(rig, { helpChannels: [HELP] });
      decide(rig, CHECKED);
      ok(await rig.message("Which gat?", { user: bo, mentionsBot: true }));
      const row = lastQuestion(rig);
      ok(await correctedToBot(rig, row, quote ? "Which gate?" : "Hello!"));
      settings(rig, { helpChannels: [HELP], dailyAnswers: 0 });
      const checks = decide(rig, quote ? CHECKED : { asks: 0 });
      rig.refusals.set("edit", "You are being rate limited.");
      await nextTimer(rig, "reask");
      assert.equal(lastQuestion(rig).status, quote ? "quoted" : "removed");
      assert.deepEqual(rig.query("select key from core_timers where kind = 'show'"), [{ key: String(row.id) }]);
      if (!quote) rig.refusals.clear();
      const edited = await corrected(rig, row, `<@${helpBot.id}> Which gate is it?`, HELP, lastQuestion(rig).asked_at + 1); ok(edited);
      rig.refusals.clear();
      const retried = await nextTimer(rig, "show");
      assert.deepEqual([...edits(edited), ...edits(retried)].map(e => [e.messageId, text(e)]), [[row.answer_id, COPY.changedWhileAnswering]]);
      assert.deepEqual([lastQuestion(rig).text, lastQuestion(rig).status, checks.length], ["", quote ? "quoted" : "removed", 1]);
      assert.ok((await unansweredText(rig)).includes(COPY.unansweredEmpty));
      assert.deepEqual(await pageQuestions(rig, "unanswered"), []);
      assert.deepEqual(rig.query("select kind from core_timers where kind in ('show', 'reask')"), []);
    }
  });

  test(`a second edit while a corrected written answer waits on Discord leaves an unanswered question (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message("Which gat?", { user: bo, mentionsBot: true }));
    const row = lastQuestion(rig);
    ok(await correctedToBot(rig, row, "Which gate?"));
    const turn = (await nextTimer(rig, "reask")).agentSends[0]!;
    rig.refusals.set("edit", "You are being rate limited.");
    ok(await rig.agent({ key: turn.key, text: "Meet at the north gate.\nNotes: 1" }));
    assert.equal(lastQuestion(rig).status, "answering");
    assert.equal(rig.query("select key from core_timers where kind = 'show'").length, 1);
    rig.refusals.clear();
    const edited = await corrected(rig, row, `<@${helpBot.id}> Which gate is it?`, HELP, lastQuestion(rig).asked_at + 1); ok(edited);
    assert.deepEqual(edits(edited).map(e => [e.messageId, text(e)]), [[row.answer_id, COPY.changedWhileAnswering]]);
    assert.deepEqual(rig.query("select kind from core_timers where kind in ('show', 'reask')"), []);
    assert.deepEqual([lastQuestion(rig).text, lastQuestion(rig).status], ["", "unknown"]);
    assert.ok((await unansweredText(rig)).includes(COPY.editedMessage));
    assert.deepEqual((await pageQuestions(rig, "unanswered")).map(q => [q.id, q.where_line]), [[row.id, COPY.editedMessage]]);
  });

  test(`a correction addressed to a member is erased before the notes check (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each" });
    await note(rig, "Gate", "Meet at the north gate.");
    for (const channel of [HELP, RULES]) {
      const parent = channel === RULES ? HELP : undefined;
      decide(rig, CHECKED);
      ok(await rig.message("Which gate?", { user: bo, channel, parent, mentionsBot: true }));
      const row = lastQuestion(rig);
      const words = `<@${cy.id}> can you help me report what Dee said in voice last night?`;
      const checks = decide(rig, { asks: 1, topic: 1 });
      const edit = await corrected(rig, row, words, channel); ok(edit);
      const run = await nextTimer(rig, "reask");
      assert.deepEqual([checks.length, lastQuestion(rig).text, sends(edit, STAFF), sends(run, STAFF)], [0, "", [], []]);
      assert.deepEqual([...edits(edit), ...edits(run)].map(e => [e.messageId, text(e)]), [[row.answer_id, COPY.changedWhileAnswering]]);
    }
  });

  test(`a corrected reply stays addressed only when its reply target belongs to the bot (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    const checks = decide(rig, CHECKED);
    ok(await rig.message("Which gate do we use?", { user: bo, mentionsBot: true }));
    const botReply = lastQuestion(rig).answer_id;
    const memberReply = rig.addHistory(HELP, "Ask me about the gate", { user: cy }).id;
    for (const target of [botReply, memberReply]) {
      ok(await rig.message(`<@${helpBot.id}> Is the gate open?`, { user: bo, mentionsBot: true, replyTo: target }));
      const row = lastQuestion(rig);
      Object.assign(rig.addHistory(HELP, "Is the gate open?", { user: bo }), { id: row.message_id, replyTo: target });
      placeholderHistory(rig, row, HELP);
      const before = checks.length;
      ok(await corrected(rig, row, `<@${cy.id}> is the gate open today?`));
      const run = await nextTimer(rig, "reask");
      assert.equal(checks.length - before, Number(target === botReply));
      assert.equal(run.agentSends.length, Number(target === botReply));
      assert.equal(lastQuestion(rig).text, target === botReply ? "is the gate open today?" : "");
    }
  });

  test(`a quiet question edited to mention the bot or its role gets an addressed answer (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    const checks = decide(rig, CHECKED);
    rig.roles.set(helpBot.id, new Set([ROLE]));
    t.mock.method(RecordingDiscordHost.prototype, "getRole", async () => ({ id: ROLE, name: helpBot.name, managed: true, mentionable: true }));
    for (const tag of [`<@!${helpBot.id}>`, `<@&${ROLE}>`]) {
      later(rig);
      ok(await rig.message("Which gate is open?", { user: bo }));
      const row = lastQuestion(rig);
      assert.equal(row.quiet, 1);
      placeholderHistory(rig, row, HELP);
      ok(await corrected(rig, row, `${tag} Which gate opens early?`));
      const run = await nextTimer(rig, "reask"); // Addressing the bot bypasses the quiet cooldown.
      assert.equal(run.agentSends.length, 1);
      assert.equal(lastQuestion(rig).quiet, 0);
      assert.equal(checks.at(-1)?.state.question, "Which gate opens early?");
    }
  });

  test(`removing the bot mention makes the correction a quiet question (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message(`<@${helpBot.id}> Which gate is open?`, { user: bo, mentionsBot: true }));
    const row = lastQuestion(rig);
    ok(await corrected(rig, row, "Which gate opens early?"));
    assert.equal((await nextTimer(rig, "reask")).agentSends.length, 1);
    assert.equal(lastQuestion(rig).quiet, 1);
  });

  test(`a quiet correction steps back when someone replied to that question (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    const checks = decide(rig, CHECKED);
    ok(await rig.message("Which gate is open?", { user: bo }));
    const row = lastQuestion(rig);
    ok(await rig.message("I can help", { user: cy, replyTo: row.message_id }));
    const helped = lastQuestion(rig).people_at;
    assert.ok(helped > 0);
    ok(await corrected(rig, row, "Is the north gate open?"));
    later(rig);
    const run = await nextTimer(rig, "reask");
    assert.deepEqual([lastQuestion(rig).people_at, checks.length, run.agentSends], [helped, 1, []]);
    assert.deepEqual([lastQuestion(rig).text, lastQuestion(rig).status], ["", "removed"]);
  });

  test(`a corrected turn retries its fallback in a fresh message after the placeholder is deleted (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    for (const quote of [true, false]) {
      decide(rig, { ...CHECKED, best: ["n1", quote ? 0.95 : 0.5] });
      later(rig);
      ok(await rig.message("Which gate?", { user: bo }));
      const row = lastQuestion(rig);
      ok(await corrected(rig, row, "Which gate is open?"));
      later(rig);
      const turn = (await nextTimer(rig, "reask")).agentSends[0]!;
      ok(await deleted(rig, row.answer_id));
      rig.refusals.set(`send:${HELP}`, "You are being rate limited.");
      ok(await rig.agent({ key: turn.key, phase: "error", error: { code: "failed", message: "turn failed" } }));
      assert.equal(lastQuestion(rig).status, quote ? "quoted" : "unsure");
      assert.deepEqual((await nextTimer(rig, "show")).actions, []);
      rig.refusals.clear();
      const shown = await nextTimer(rig, "show");
      const [reply] = sends(shown, HELP);
      assert.ok(reply?.type === "send" && text(reply).includes(quote ? "Meet at the north gate." : COPY.couldntWrite));
      assert.equal(lastQuestion(rig).answer_id, reply.id);
      assert.deepEqual(rig.query("select key from core_timers where kind = 'show'"), []);
    }
  });

  test(`a refused Looking retry logs the refusal and leaves settings clear (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    rig.refusals.set("agent.send", SERVICE_BUSY);
    ok(await rig.message("Which gate?", { user: bo }));
    const row = lastQuestion(rig);
    ok(await corrected(rig, row, "Which gate is open?"));
    later(rig);
    ok(await nextTimer(rig, "reask"));
    rig.refusals.delete("agent.send");
    rig.refusals.set("edit", "You are being rate limited.");
    assert.equal((await nextTimer(rig, "drain")).agentSends.length, 1);
    rig.refusals.set("edit", "Missing Access (50001)");
    const refused = await nextTimer(rig, "show");
    assert.match(refused.logs.join("\n"), /placeholder not edited.*Missing Access/);
    assert.deepEqual(rig.query("select key from core_timers where kind = 'show'"), []);
    assert.deepEqual(rig.query("select purpose from core_problems where module = 'helpdesk'"), []);
  });

  test(`a missing placeholder gets a fresh reply without a settings problem (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message("Which gat?", { user: bo, mentionsBot: true }));
    const row = lastQuestion(rig);
    ok(await correctedToBot(rig, row, "Which gate?"));
    settings(rig, { helpChannels: [HELP], dailyAnswers: 0 });
    rig.refusals.set(`edit:${row.answer_id}`, "Discord failed: 404 (10008): Unknown Message");
    const run = await nextTimer(rig, "reask");
    const fresh = run.actions.find(a => a.type === "send");
    assert.ok(fresh);
    assert.equal(fresh.channel, HELP);
    assert.match(text(fresh), /north gate/);
    assert.equal(lastQuestion(rig).answer_id, fresh.id);
    assert.deepEqual(rig.query("select purpose from core_problems where module = 'helpdesk'"), []);
  });

  test(`deleting only the placeholder during a corrected turn delivers its answer in a fresh message (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message("Which gat?", { user: bo, mentionsBot: true }));
    const row = lastQuestion(rig);
    ok(await correctedToBot(rig, row, "Which gate?"));
    const turn = (await nextTimer(rig, "reask")).agentSends[0]!;
    ok(await deleted(rig, row.answer_id));
    const answer = await rig.agent({ key: turn.key, text: "Meet at the north gate.\nNotes: 1" }); ok(answer);
    const fresh = answer.actions.find(a => a.type === "send");
    assert.ok(fresh);
    assert.equal(fresh.channel, HELP);
    assert.match(text(fresh), /Meet at the north gate/);
    assert.deepEqual([lastQuestion(rig).status, lastQuestion(rig).answer_id], ["answered", fresh.id]);
  });

  test(`a corrected queued placeholder shows when the new turn starts (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    for (const waitsAgain of [false, true]) {
      rig.refusals.set("agent.send", SERVICE_BUSY);
      const ask = await rig.message("Which gat?", { user: bo, mentionsBot: true }); ok(ask);
      const row = lastQuestion(rig);
      assert.equal(text(edits(ask).at(-1)), COPY.lookingQueued);
      ok(await correctedToBot(rig, row, "Which gate?"));
      if (!waitsAgain) rig.refusals.delete("agent.send");
      let running = await nextTimer(rig, "reask");
      if (waitsAgain) {
        assert.equal(text(edits(running).at(-1)), COPY.lookingQueued);
        rig.refusals.delete("agent.send");
        running = await nextTimer(rig, "drain");
      }
      assert.equal(running.agentSends.length, 1);
      assert.deepEqual([edits(running).at(-1)?.messageId, text(edits(running).at(-1))], [row.answer_id, COPY.looking]);
    }
  });

  test(`deletion in the re-ask window cancels the correction (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    const checks = decide(rig, CHECKED);
    ok(await rig.message("Which gat?", { user: bo, mentionsBot: true }));
    const row = lastQuestion(rig);
    ok(await correctedToBot(rig, row, "Which gate?"));
    const gone = await deleted(rig, row.message_id); ok(gone);
    assert.deepEqual(gone.actions.map(a => a.type === "delete" && a.messageId), [row.answer_id]);
    assert.deepEqual(questions(rig), []);
    assert.deepEqual(rig.query("select key from core_timers where kind = 'reask'"), []);
    const timer = await nextTimer(rig, "reask");
    const stale = await rig.agent({ key: KEY(row.message_id), text: "Old draft.\nNotes: 1" }); ok(stale);
    assert.deepEqual([checks.length, timer.agentSends, stale.actions], [1, [], []]);
  });

  test(`a handoff, a claim or a staff answer prevents a re-ask (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    for (const guard of ["handed_at", "claimed_by", "staff_answer"]) {
      ok(await rig.message("Which gat?", { user: bo, mentionsBot: true }));
      const row = lastQuestion(rig);
      rig.exec(`update helpdesk_questions set ${guard} = ? where id = ?`, guard === "handed_at" ? Date.now() : "Ada", row.id);
      const edit = await correctedToBot(rig, row, "Which gate?"); ok(edit);
      assert.deepEqual([lastQuestion(rig).text, lastQuestion(rig).status, text(edits(edit)[0])], ["", "unknown", COPY.changedWhileAnswering], guard);
      assert.deepEqual(rig.query("select key from core_timers where kind = 'reask'"), []);
    }
  });

  test(`a corrected source invalidates a queued, running or undelivered follow-up (${storage} storage)`, { skip, timeout: 120_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Bookings", "Ask the host.");
    const checks = decide(rig, CHECKED);
    for (const stage of ["queued", "running", "undelivered"]) {
      ok(await rig.message("Can I change booking 5814?", { user: bo, mentionsBot: true }));
      const source = lastQuestion(rig);
      if (stage === "queued") rig.refusals.set("agent.send", SERVICE_BUSY);
      const follow = await rig.message("Who handles that?", { user: bo, mentionsBot: true, replyTo: source.answer_id }); ok(follow);
      rig.refusals.delete("agent.send");
      const row = lastQuestion(rig), key = KEY(row.message_id);
      assert.equal(checks.at(-1)!.state.earlier, source.text);
      const draft = { key, text: "Ask about booking 5814.\nNotes: 1" };
      if (stage === "undelivered") {
        rig.refusals.set("edit", "You are being rate limited.");
        ok(await rig.agent(draft));
        rig.refusals.delete("edit");
      }
      ok(await correctedToBot(rig, source, "Can I change the venue?"));
      const replacement = await nextTimer(rig, "reask");
      const answered = await rig.agent({ key: replacement.agentSends[0]!.key, text: "Contact the host.\nNotes: 1" }); ok(answered);
      const before = checks.length;
      const dropped = stage === "undelivered" ? await nextTimer(rig, "show") : await rig.agent({ ...draft, data: { guild: IDS.guildA, q: String(row.id) } }); ok(dropped);
      assert.deepEqual([dropped.actions, checks.length], [[], before]);
      const retry = answered.agentSends[0] ?? dropped.agentSends[0] ?? (await nextTimer(rig, "drain")).agentSends[0]!;
      assert.notEqual(retry.key, key);
      assert.match(retry.text, /Who handles that/);
      assert.doesNotMatch(retry.text, /Earlier, they asked|5814|venue/);
      const done = await rig.agent({ key: retry.key, text: "Ask the host.\nNotes: 1" }); ok(done);
      assert.deepEqual(edits(done).map(e => e.messageId), [row.answer_id]);
    }
  });

  test(`a third correction retries the changed-message notice and deletion removes it (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message("Which gate?", { user: bo, mentionsBot: true }));
    const row = lastQuestion(rig), keys = [KEY(row.message_id)];
    for (const gate of ["North", "South"]) {
      ok(await correctedToBot(rig, row, `${gate} gate?`));
      keys.push((await nextTimer(rig, "reask")).agentSends[0]!.key);
    }
    assert.equal(new Set(keys).size, 3);
    rig.refusals.set("edit", "You are being rate limited.");
    ok(await corrected(rig, row, "West gate?"));
    assert.deepEqual([lastQuestion(rig).text, lastQuestion(rig).status], ["", "unknown"]);
    assert.deepEqual((await nextTimer(rig, "show")).actions, []);
    const fourth = await corrected(rig, row, "East gate?"); ok(fourth);
    assert.deepEqual(fourth.actions, [], "a later edit leaves the pending notice in place");
    const blank = await corrected(rig, row, ""); ok(blank);
    assert.deepEqual(blank.actions, []);
    rig.refusals.delete("edit");
    const shown = await nextTimer(rig, "show");
    assert.deepEqual(edits(shown).map(e => [e.messageId, e.message.content]), [[row.answer_id, "You changed your message, so ask again and I'll look."]]);
    const editedAgain = await corrected(rig, row, ""); ok(editedAgain);
    assert.deepEqual(editedAgain.actions, []);
    const gone = await deleted(rig, row.message_id); ok(gone);
    assert.deepEqual(gone.actions.map(a => a.type === "delete" && a.messageId), [row.answer_id]);
    assert.deepEqual(questions(rig), []);
  });

  test(`corrections count towards personal limits and quote a note at the daily AI limit (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP], perPerson: 2 });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message("Which gat?", { user: bo, mentionsBot: true }));
    const row = lastQuestion(rig);
    ok(await correctedToBot(rig, row, "Which gate?"));
    settings(rig, { helpChannels: [HELP], perPerson: 2, dailyAnswers: 0 });
    const quote = await nextTimer(rig, "reask");
    assert.deepEqual([quote.agentSends, edits(quote)[0]?.messageId, lastQuestion(rig).status], [[], row.answer_id, "quoted"]);
    assert.match(text(edits(quote)[0]), /Meet at the north gate/);
    assert.deepEqual(rig.query("select asked, checked, quoted from helpdesk_days"), [{ asked: 2, checked: 2, quoted: 1 }]);
    const limited = await rig.message("When does it open?", { user: bo, mentionsBot: true }); ok(limited);
    assert.match(text(replies(limited)[0]), /asked a lot of questions today/);
  });

  test(`a reply selects its 45-minute-old question through the queue (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Bookings", "Ask the host.");
    const checks = decide(rig, CHECKED);
    ok(await rig.message("May I bring a bicycle?", { user: bo, mentionsBot: true }));
    const old = lastQuestion(rig);
    ok(await rig.agent({ text: "Ask the host.\nNotes: 1" }));
    rig.exec("update helpdesk_questions set asked_at = ? where id = ?", Date.now() - 45 * 60_000, old.id);
    ok(await rig.message("Is breakfast included?", { user: bo, mentionsBot: true }));
    rig.refusals.set("agent.send", SERVICE_BUSY);
    ok(await rig.message("What about two?", { user: bo, mentionsBot: true, replyTo: old.answer_id }));
    assert.equal(checks.at(-1)!.state.earlier, old.text);
    rig.refusals.delete("agent.send");
    const sent = (await nextTimer(rig, "drain")).agentSends[0]!;
    assert.ok(sent.text.includes(`Earlier, they asked: ${old.text}`));
    assert.doesNotMatch(sent.text, /breakfast/);
    assert.equal(sent.options.data?.earlier, String(old.id));
    const reply = lastQuestion(rig);
    Object.assign(rig.addHistory(HELP, "Stale history copy", { user: bo }), { id: reply.message_id, replyTo: old.answer_id });
    ok(await corrected(rig, reply, "What about three?"));
    const [correcting] = rig.query<{ reply_to: string | null; prompt: string }>("select reply_to, prompt from helpdesk_questions where id = ?", reply.id);
    assert.equal(correcting!.reply_to, null);
    assert.equal(JSON.parse(correcting!.prompt).replyTo, undefined);
    const revised = (await nextTimer(rig, "reask")).agentSends[0]!;
    assert.equal(checks.at(-1)!.state.earlier, old.text);
    assert.ok(revised.text.includes(`Earlier, they asked: ${old.text}`));
    assert.doesNotMatch(revised.text, /breakfast|What about two/);
    // A question already in flight at upgrade can recover the reference. Discord supplies no prompt words.
    const row = lastQuestion(rig);
    rig.exec("update helpdesk_questions set reply_to = null where id = ?", row.id);
    ok(await corrected(rig, row, "And four?"));
    const recovered = (await nextTimer(rig, "reask")).agentSends[0]!;
    assert.ok(recovered.text.includes(`Earlier, they asked: ${old.text}`));
    assert.doesNotMatch(recovered.text, /breakfast|Stale history copy/);
  });

  test(`a recorded answer uses its question, while replies to a member or Sorry use recent context (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message("Which gate is open?", { user: bo, mentionsBot: true }));
    const old = lastQuestion(rig);
    ok(await rig.agent({ text: "Meet at the north gate.\nNotes: 1" }));
    decide(rig, { unhappy: 1 });
    const reply = await rig.message("That didn't help.", { user: bo, mentionsBot: true, replyTo: old.answer_id }); ok(reply);
    const sorry = replies(reply)[0]!;
    assert.match(text(sorry), /Sorry about that/);
    rig.exec("update helpdesk_questions set asked_at = ? where id = ?", Date.now() - 45 * 60_000, old.id);
    const checks = decide(rig, CHECKED);
    for (const target of [old.answer_id, old.message_id, rig.addHistory(HELP, "I can help", { user: ada }).id, sorry.id]) {
      ok(await rig.message("Where is the booking desk?", { user: bo, mentionsBot: true }));
      const recent = lastQuestion(rig);
      const source = target === old.answer_id ? old : recent;
      rig.refusals.set("agent.send", SERVICE_BUSY);
      ok(await rig.message("What about tomorrow?", { user: bo, mentionsBot: true, replyTo: target }));
      assert.equal(checks.at(-1)!.state.earlier, source.text);
      rig.refusals.delete("agent.send");
      const turn = (await nextTimer(rig, "drain")).agentSends[0]!;
      assert.ok(turn.text.includes(`Earlier, they asked: ${source.text}`));
    }
  });

  test(`a reply to another member, a private ask or an erased question gets no context (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Bookings", "Ask the host.");
    const checks = decide(rig, CHECKED);
    ok(await rig.message("Where does Cy go?", { user: cy, mentionsBot: true }));
    const other = lastQuestion(rig);
    ok(await rig.command("faq ask", { question: "Where do private guests go?" }, { user: bo }));
    const privateAnswer = "730000000000000001";
    rig.exec("update helpdesk_questions set answer_id = ? where id = ?", privateAnswer, lastQuestion(rig).id);
    ok(await rig.message("Where is locker 5814?", { user: bo, mentionsBot: true }));
    const erased = lastQuestion(rig);
    ok(await rig.agent({ text: "Ask the host.\nNotes: 1" }));
    ok(await corrected(rig, erased, "Updated."));
    ok(await rig.message("Where is the meeting room?", { user: bo, mentionsBot: true }));
    const changed = lastQuestion(rig);
    ok(await corrected(rig, changed, "Where is meeting room two?"));
    settings(rig, { helpChannels: [], answerAddressed: false });
    ok(await nextTimer(rig, "reask"));
    assert.equal(rig.query<{ changed_reply: string }>("select changed_reply from helpdesk_questions where id = ?", changed.id)[0]!.changed_reply, changed.answer_id);
    settings(rig, { helpChannels: [HELP] });
    ok(await rig.message("Where is breakfast?", { user: bo, mentionsBot: true }));
    for (const replyTo of [other.answer_id, privateAnswer, erased.answer_id, changed.answer_id]) {
      const follow = await rig.message("What time?", { user: bo, mentionsBot: true, replyTo }); ok(follow);
      assert.equal(checks.at(-1)!.state.earlier, undefined);
      assert.doesNotMatch(follow.agentSends[0]!.text, /Earlier, they asked/);
    }
  });

  test(`replaying a rolled-back correction cannot adopt its orphaned turn (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, CHECKED);
    ok(await rig.message("Which gat?", { user: bo, mentionsBot: true }));
    const row = lastQuestion(rig);
    ok(await correctedToBot(rig, row, "Which gate?"));
    rig.exec("create trigger refuse_tally before insert on helpdesk_days begin select raise(abort, 'tally unavailable'); end");
    const orphan = (await nextTimer(rig, "reask")).agentSends[0]!;
    rig.exec("drop trigger refuse_tally");
    const replay = (await nextTimer(rig, "reask")).agentSends[0]!;
    assert.notEqual(orphan.key, replay.key);
    const stale = await rig.agent({ key: orphan.key, text: "Orphaned draft.\nNotes: 1" }); ok(stale);
    assert.deepEqual(stale.actions, []);
    assert.ok(resetDue(rig, orphan.key)! <= Date.now());
    const answer = await rig.agent({ key: replay.key, text: "North gate.\nNotes: 1" }); ok(answer);
    assert.equal(edits(answer)[0]!.messageId, row.answer_id);
  });

  test(`edits and deletions redact both staff cards and preserve their buttons (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each" });
    await note(rig, "Bookings", "Contact the host.");
    decide(rig, { asks: 1, topic: 1 });
    for (const remove of [false, true]) {
      const ask = await rig.message("Where is booking 5814?", { user: bo, mentionsBot: true }); ok(ask);
      const row = lastQuestion(rig), unanswered = row.card_id;
      const handoff = await rig.click(`helpdesk:staff:${row.id}`, { user: bo, messageId: row.answer_id }); ok(handoff);
      const request = lastQuestion(rig).card_id;
      const erase = remove ? await deleted(rig, row.message_id) : await corrected(rig, row, "Booking changed."); ok(erase);
      const cards = edits(erase).filter(e => e.channel === STAFF);
      assert.deepEqual(cards.map(e => e.messageId), [unanswered, request]);
      for (const card of cards) {
        assert.ok(text(card).includes(remove ? "They deleted their message." : "They edited their message."));
        assert.doesNotMatch(text(card), /5814|Booking changed|I said/i);
      }
      assert.match(text(cards[0]), /They asked for a person too/);
      assert.deepEqual(components(cards[0]!.message), []);
      assert.match(text(cards[1]), /Bo needs help/);
      assert.ok(components(cards[1]!.message).some(button => button.customId === `helpdesk:card:done:${row.id}`));
    }
  });

  test(`a purge that hits the Discord action cap retries the remaining card redraws (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each" });
    await note(rig, "Bookings", "Contact the host.");
    decide(rig, { asks: 1, topic: 1 });
    for (const name of ["first", "second"]) ok(await rig.message(`Where is the ${name} booking?`, { user: bo, mentionsBot: true }));
    const rows = questions(rig);
    rig.discordActionCap = 1;
    const purge = await deleted(rig, ...rows.map(row => row.message_id)); ok(purge);
    const redrawn = edits(purge).map(e => e.messageId);
    assert.equal(redrawn.length, 1);
    const remaining = rows.filter(row => !redrawn.includes(row.card_id));
    assert.equal(remaining.length, 1);
    const [pending] = remaining;
    assert.deepEqual(rig.query("select key from core_timers where kind = 'redraw'"), [{ key: `${pending!.id}-${pending!.card_id}` }]);
    rig.discordActionCap = 200;
    const redraw = await nextTimer(rig, "redraw");
    assert.deepEqual(edits(redraw).map(e => e.messageId), [pending!.card_id]);
    assert.ok(text(edits(redraw)[0]).includes(COPY.deletedMessage));
    assert.doesNotMatch(text(edits(redraw)[0]), /first booking|second booking/i);
  });

  test(`a superseded unanswered card keeps its own history on redraw (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each" });
    await note(rig, "Gate", "Meet at the north gate.");
    decide(rig, { asks: 1, topic: 1 });
    ok(await rig.message("Which gate?", { user: bo, mentionsBot: true }));
    const row = lastQuestion(rig);
    ok(await rig.click(`helpdesk:card:dismiss:${row.id}`, { user: ada, channel: STAFF, messageId: row.card_id }));
    const passed = await rig.click(`helpdesk:staff:${row.id}`, { user: bo, messageId: row.answer_id }); ok(passed);
    const closed = edits(passed).find(e => e.messageId === row.card_id)!;
    const request = lastQuestion(rig).card_id;
    ok(await rig.click(`helpdesk:card:take:${row.id}`, { user: ada, channel: STAFF, messageId: request }));
    const erase = await corrected(rig, row, "Changed."); ok(erase);
    const [before, after] = edits(erase);
    assert.deepEqual([before?.messageId, after?.messageId], [row.card_id, request]);
    assert.match(text(before), /Dismissed by Ada/);
    assert.ok(text(before).includes(COPY.cardSuperseded));
    assert.doesNotMatch(text(before), /Ada is on it/);
    assert.match(text(after), /Ada is on it/);
    assert.deepEqual(components(before!.message), []);
    const redrawn = before!.message.layout?.[0], original = closed.message.layout?.[0];
    assert.ok(redrawn?.type === "container" && original?.type === "container");
    assert.equal(redrawn.accentColor, original.accentColor);
  });

  test(`a busy erased card redraws after its question row is gone (${storage} storage)`, { skip, timeout: 60_000 }, async t => {
    const rig = await start({ storage }); t.after(() => rig.close());
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
    await note(rig, "Bookings", "Contact the host.");
    decide(rig, CHECKED);
    ok(await rig.message("Where is booking 5814?", { user: bo, mentionsBot: true }));
    ok(await rig.agent({ text: "Ask for booking 5814.\nNotes: 1" }));
    const row = lastQuestion(rig);
    ok(await rig.click(`helpdesk:staff:${row.id}`, { user: bo, messageId: row.answer_id }));
    const card = lastQuestion(rig).card_id;
    ok(await rig.click(`helpdesk:card:done:${row.id}`, { user: ada, channel: STAFF, messageId: card }));
    settings(rig, { helpChannels: [HELP], staffChannel: RULES });
    rig.refusals.set(`edit:${card}`, "You are being rate limited.");
    const gone = await deleted(rig, row.message_id); ok(gone);
    assert.deepEqual(questions(rig), []);
    const timers = () => rig.query<{ key: string; data: string; due: number }>("select key, data, due from core_timers where kind = 'redraw'");
    assert.deepEqual(timers().map(t => t.key), [`${row.id}-${card}`]);
    assert.doesNotMatch(timers()[0]!.data, /5814/);
    assert.ok(timers()[0]!.due > Date.now() + 25_000 && timers()[0]!.due <= Date.now() + 30_000);
    assert.deepEqual((await nextTimer(rig, "redraw")).actions, []);
    rig.refusals.delete(`edit:${card}`);
    const shown = await nextTimer(rig, "redraw");
    assert.deepEqual(edits(shown).map(e => [e.channel, e.messageId]), [[STAFF, card]]);
    assert.match(text(edits(shown)[0]), /They deleted their message/);
    assert.doesNotMatch(text(edits(shown)[0]), /5814|I said/i);
    assert.deepEqual(components(edits(shown)[0]!.message), []);
    assert.deepEqual(timers(), []);
  });

  test(`a late timer from main without data discards the draft and frees the member key (${storage} storage)`,
    { skip, timeout: 60_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Bookings", "Contact the host.");
      decide(rig, CHECKED);
      ok(await rig.message("When is the desk open?", { user: bo, mentionsBot: true }));
      const row = lastQuestion(rig), memberKey = `hd-${IDS.guildA}-${bo.id}`;
      rig.exec("update helpdesk_questions set prompt = '', answer = 'Untracked words' where id = ?", row.id);
      rig.exec("delete from core_timers where kind = 'forget'");
      rig.exec("update core_timers set data = null where kind = 'late'");
      const calls = agentCalls(t);
      const late = await nextTimer(rig, "late");
      assert.deepEqual(late.actions, []);
      assert.equal(lastQuestion(rig).status, "waiting");
      assert.ok(resetDue(rig, memberKey)! <= Date.now());
      const drain = await nextTimer(rig, "drain");
      assert.ok(calls.resets.includes(memberKey));
      assert.equal(drain.agentSends.length, 1);
      assert.notEqual(drain.agentSends[0]!.key, memberKey);
      assert.doesNotMatch(drain.agentSends[0]!.text, /Earlier, they asked|Untracked words/);
      const done = await rig.agent({ text: "Contact the host.\nNotes: 1" }); ok(done);
      assert.equal(lastQuestion(rig).status, "answered");
    });

  test(`an erased question gets its reset by timer after a refusal, even without a turn end (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Bookings", "Contact the host.");
      decide(rig, CHECKED);
      const calls = agentCalls(t);
      const asked = await rig.message("Can I change booking 5814?", { user: bo, mentionsBot: true }); ok(asked);
      const row = lastQuestion(rig), key = KEY(row.message_id);
      assert.ok(resetDue(rig, key)! > Date.now());
      ok(await deleted(rig, row.message_id));
      assert.ok(resetDue(rig, key)! <= Date.now());
      assert.deepEqual(calls.resets, []);
      calls.refuse = true;
      const first = await rig.alarm(); assert.ok(first); ok(first);
      assert.deepEqual(calls.resets, [key]);
      assert.ok(resetDue(rig, key)! > Date.now(), "the refused reset waits for a retry");
      calls.refuse = false;
      const retry = await rig.alarm(); assert.ok(retry); ok(retry);
      assert.deepEqual(calls.resets, [key, key]);
      assert.equal(resetDue(rig, key), undefined);
      const end = await rig.agent({ key, text: "Booking 5814.\nNotes: 1" }); ok(end);
      assert.deepEqual(end.actions, []);
      assert.ok(resetDue(rig, key)! <= Date.now(), "the orphaned end releases its own key again");
      const fresh = await rig.message("How do I reach the host?", { user: bo, mentionsBot: true }); ok(fresh);
      assert.deepEqual(calls.sends, [key, KEY(lastQuestion(rig).message_id)]);
      assert.notEqual(calls.sends[1], key);
      assert.doesNotMatch(fresh.agentSends[0]!.text, /5814/);
    });

  test(`an owner's helpdesk agent conversation survives orphan cleanup (${storage} storage)`,
    { skip, timeout: 60_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      const calls = agentCalls(t), key = "owner-conversation";
      const end = await rig.agent({ name: "helpdesk", key, text: "An answer for the owner." }); ok(end);
      assert.deepEqual(rig.query("select key from core_timers where module = 'helpdesk' and kind = 'forget'"), []);

      // A timer saved before the fix must also leave the owner's conversation alone.
      const wrapped = `key:${key}`;
      rig.exec("insert into core_timers (module, guild, kind, key, due) values ('helpdesk', ?, 'forget', ?, 0)", IDS.guildA, wrapped);
      await nextTimer(rig, "forget");
      assert.deepEqual(calls.resets, []);
      assert.equal(resetDue(rig, wrapped), undefined);
    });

  test(`a follow-up retries once without erased context at completion, recheck, late timeout or delivery (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP], staffChannel: STAFF, perPerson: 100 });
      await note(rig, "Bookings", "Contact the host.");
      const verdict = { ...CHECKED };
      const checks = decide(rig, verdict), down = flaky(rig);
      for (const scenario of ["edit", "queued then delete", "recheck", "retained deletion", "late", "show"]) {
        const sourceWords = "Can I change booking 5814?", followUp = "Who can change it?";
        ok(await rig.message(sourceWords, { user: bo, mentionsBot: true }));
        const source = lastQuestion(rig);
        ok(await rig.agent({ text: "Contact the host.\nNotes: 1" }));
        if (scenario === "retained deletion") ok(await rig.pageAs("owner", "method", "helpdesk_question", { action: "check", question: source.id }));
        if (scenario === "queued then delete") rig.refusals.set("agent.send", SERVICE_BUSY);
        let sent = await rig.message(followUp, { user: bo, mentionsBot: true, replyTo: source.answer_id }); ok(sent);
        const row = lastQuestion(rig);
        if (scenario === "queued then delete") {
          rig.refusals.delete("agent.send");
          sent = await nextTimer(rig, "drain");
        }
        assert.ok(sent.agentSends[0]!.text.includes(`Earlier, they asked: ${sourceWords}`));
        const result = { key: KEY(row.message_id), text: "Ask about booking 5814.\nNotes: 1" };
        if (scenario === "recheck" || scenario === "show") {
          down.on = scenario === "recheck";
          if (scenario === "show") rig.refusals.set("edit", "You are being rate limited.");
          ok(await rig.agent(result));
          down.on = false;
          rig.refusals.delete("edit");
          assert.doesNotMatch(rig.query<{ answer: string }>("select answer from helpdesk_questions where id = ?", row.id)[0]!.answer, /5814/);
        }
        const edited = ["edit", "recheck", "show"].includes(scenario);
        ok(edited ? await raw(rig, { kind: "messageEdited", user: bo, message: { id: source.message_id, content: "New words.", editedAt: Date.now() } })
          : await deleted(rig, source.message_id));
        const before = checks.length;
        const dropped = ["late", "recheck", "show"].includes(scenario) ? await nextTimer(rig, scenario) : await rig.agent(result);
        ok(dropped);
        assert.equal(checks.length, before, "no erased material goes to the after-check");
        assert.deepEqual(dropped.actions, [], "the intact follow-up keeps its own placeholder");
        const retry = dropped.agentSends.length ? dropped : await nextTimer(rig, "drain");
        assert.equal(retry.agentSends.length, 1);
        const fresh = retry.agentSends[0]!;
        assert.notEqual(fresh.key, result.key, "the first conversation still holds the erased words");
        assert.match(fresh.text, /Who can change it/);
        assert.doesNotMatch(fresh.text, /Earlier, they asked|5814|New words/);
        assert.deepEqual([lastQuestion(rig).answer_id, lastQuestion(rig).status], [row.answer_id, "answering"]);
        // A delayed end for the first attempt cannot finish the second, or enqueue a third.
        const stale = await rig.agent(result); ok(stale);
        assert.deepEqual([stale.actions, stale.agentSends], [[], []]);
        assert.equal(lastQuestion(rig).status, "answering");
        const refuses = scenario === "late";
        verdict.refuses = refuses ? 1 : CHECKED.refuses;
        const complete = await rig.agent({ key: fresh.key, text: refuses ? "I don't know.\nNotes: none" : "The host can help.\nNotes: 1" }); ok(complete);
        assert.equal(edits(complete)[0]?.messageId, row.answer_id);
        assert.match(text(edits(complete)[0]), refuses ? /don't have anything about that in my notes/ : /The host can help/);
        assert.equal(lastQuestion(rig).status, refuses ? "unknown" : "answered");
        assert.deepEqual(complete.agentSends, []);
        verdict.refuses = CHECKED.refuses;
      }
      // The source is still intact when a different question is erased, even if it has since aged out of context.
      ok(await rig.message("Which days are walk-ins welcome?", { user: cy, mentionsBot: true }));
      const unrelated = lastQuestion(rig);
      ok(await rig.agent({ text: "Ask the host.\nNotes: 1" }));
      ok(await rig.message("Which gate do I use?", { user: bo, mentionsBot: true }));
      const original = lastQuestion(rig);
      ok(await rig.agent({ text: "Contact the host.\nNotes: 1" }));
      const follow = await rig.message("Is that also true on Sundays?", { user: bo, mentionsBot: true });
      ok(follow);
      assert.ok(follow.agentSends[0]!.text.includes(`Earlier, they asked: ${original.text}`));
      ok(await deleted(rig, unrelated.message_id));
      rig.exec("update helpdesk_questions set asked_at = ? where id = ?", Date.now() - 31 * 60_000, original.id);
      const shown = await rig.agent({ text: "Ask the host on Sundays.\nNotes: 1" }); ok(shown);
      assert.match(text(edits(shown)[0]), /Ask the host on Sundays/);
    });

  test(`at the key cap a strong note is quoted and other questions get the busy reply (${storage} storage)`,
    { skip, timeout: 60_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Bookings", "Contact the host.");
      const cap = "This bot has 1000 agents; reset some (agent.reset()) or reuse their keys";
      const busy = "I'm answering a lot of questions right now. Ask me again in a minute.";
      for (const strong of [true, false]) {
        decide(rig, { ...CHECKED, best: ["n1", strong ? 0.9 : 0.5] });
        for (const path of ["public", "private", "queue"]) {
          rig.refusals.set("agent.send", path === "queue" ? SERVICE_BUSY : cap);
          let run = path === "private" ? await rig.command("faq ask", { question: "Where do we meet?" }, { user: bo })
            : await rig.message("Where do we meet?", { user: bo, mentionsBot: true });
          ok(run);
          if (path === "queue") {
            rig.refusals.set("agent.send", cap);
            run = await nextTimer(rig, "drain");
          }
          const shown = text((path === "private" ? replies(run) : edits(run)).at(-1));
          if (strong) assert.match(shown, /Contact the host\./);
          else assert.equal(shown, busy);
          if (path === "private") assert.equal(replies(run).at(-1)?.message.ephemeral, true);
          assert.doesNotMatch(run.actions.map(text).join(" "), /1000|agent\.reset|keys/);
          assert.deepEqual(run.agentSends, []);
          assert.equal(lastQuestion(rig).status, strong ? "quoted" : "unsure");
        }
      }
    });

  test(`refused sends get cleanup and a successful drain keeps its key until the turn ends (${storage} storage)`,
    { skip, timeout: 60_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Bookings", "Contact the host.");
      decide(rig, CHECKED);
      const calls = agentCalls(t);
      rig.refusals.set("agent.send", "This bot has 4 agent turns running; try again when one ends");
      ok(await rig.command("faq ask", { question: "Who can help with bookings?" }, { user: bo }));
      const privateKey = calls.sends.at(-1)!;
      const cleanup = await rig.alarm(); assert.ok(cleanup); ok(cleanup);
      assert.deepEqual(calls.resets, [privateKey]);
      ok(await rig.message("Who takes bookings?", { user: bo, mentionsBot: true }));
      const row = lastQuestion(rig), key = KEY(row.message_id);
      assert.equal(row.status, "waiting");
      assert.ok(resetDue(rig, key)! <= Date.now());
      // Both timers are in core's due batch, and the drain runs first.
      rig.refusals.delete("agent.send");
      const drained = await nextTimer(rig, "drain");
      assert.equal(drained.agentSends[0]!.key, key);
      assert.deepEqual(calls.resets, [privateKey]);
      assert.ok(resetDue(rig, key)! > Date.now());
      ok(await rig.agent({ key, text: "Contact the host.\nNotes: 1" }));
      const closed = await rig.alarm(); assert.ok(closed); ok(closed);
      assert.deepEqual(calls.resets, [privateKey, key]);
    });

  test(`an edit or deletion finishes when camelRun is slow, refuses or never replies (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Bookings", "Contact the host.");
      decide(rig, CHECKED);
      const timers = () => rig.query("select key, due from core_timers where kind = 'forget' order by key");
      for (const service of ["slow", "refusing", "hanging"]) {
        for (const remove of [false, true]) {
          const ask = await rig.message("Can I change booking 5814?", { user: bo, mentionsBot: true });
          ok(ask);
          ok(await rig.agent({ text: "Ask about booking 5814 at the desk.\nNotes: 1" }));
          const row = lastQuestion(rig), before = timers();
          const receive = Rpc.prototype.receive;
          const calls: string[] = [];
          const bridge = t.mock.method(Rpc.prototype, "receive", async function (this: Rpc, m: WireMessage) {
            if (m.type === "request" && m.params?.name?.startsWith("agent_")) {
              calls.push(m.params.name);
              if (service === "hanging") return; // camelRun never sends a response
              if (service === "refusing") return this.send({ type: "response", id: m.id, error: "camelRun refused" });
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            return receive.call(this, m);
          });
          const erased = remove ? await deleted(rig, row.message_id) : await raw(rig, {
            kind: "messageEdited", user: bo, message: { id: row.message_id, content: "Which desk?", editedAt: Date.now() },
          });
          bridge.mock.restore();
          assert.deepEqual(calls, [], service);
          ok(erased);
          assert.deepEqual(rig.query("select text, norm, answer, prompt from helpdesk_questions where id = ?", row.id),
            remove ? [] : [{ text: "", norm: "", answer: "", prompt: "edited" }]);
          assert.deepEqual(timers(), before, "an answered question was already due for cleanup");
          const next = await rig.message("How do I reach the host?", { user: bo, mentionsBot: true });
          ok(next);
          assert.equal(next.agentSends[0]!.key, KEY(lastQuestion(rig).message_id));
          assert.notEqual(next.agentSends[0]!.key, ask.agentSends[0]!.key);
          assert.doesNotMatch(next.agentSends[0]!.text, /5814|Which desk/);
          ok(await rig.agent({ text: "Contact the host.\nNotes: 1" }));
        }
      }
    });

  test(`a purge of 100 questions erases every row without calling camelRun (${storage} storage)`,
    { skip, timeout: 60_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      const messages = Array.from({ length: 100 }, (_, i) => String(710000000000000001n + BigInt(i)));
      rig.exec(`insert into helpdesk_questions (guild_id, id, user_id, user_name, channel_id, message_id, text, norm, status, mode, answer_id, answer, asked_at, prompt)
        select ?, key + 1, value, 'Member', ?, value, 'Their words', 'their words', 'answered', 'notes',
          cast(720000000000000001 + key as text), 'An answer', ?, json_object('key', ? || value) from json_each(?)`,
        IDS.guildA, HELP, Date.now(), KEY(""), JSON.stringify(messages));
      assert.equal(questions(rig).length, 100);
      // Half still have a conversation. The other half have already had their reset.
      rig.exec(`insert into core_timers (module, guild, kind, key, due)
        select 'helpdesk', guild_id, 'forget', json_extract(prompt, '$.key'), ?
        from helpdesk_questions where id % 2 = 0`, Date.now() + 30 * 60_000);
      const bridge = t.mock.method(Rpc.prototype, "receive");
      ok(await deleted(rig, ...messages));
      const agentCalls = bridge.mock.calls.filter(({ arguments: [m] }) => m.type === "request" && m.params?.name?.startsWith("agent_"));
      assert.equal(agentCalls.length, 0);
      assert.deepEqual(questions(rig), []);
      assert.deepEqual(rig.query<{ key: string }>("select key from core_timers where kind = 'forget' and due <= ?", Date.now()).map(t => t.key).sort(),
        messages.filter((_, i) => i % 2 === 1).map(KEY).sort());
    });

  test(`an edited question's public answer survives rating, thanks, handoff and a failed staff post (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
      await note(rig, "Bookings", "Contact the host.");
      decide(rig, CHECKED);
      ok(await rig.message("How do I change a booking?", { user: bo }));
      const answered = await rig.agent({ text: "Contact the host.\nNotes: 1" });
      ok(answered);
      const row = lastQuestion(rig);
      assert.match(text(edits(answered)[0]), /Contact the host/);
      const kept = (run: Run) => {
        ok(run);
        assert.ok(!run.calls.some(c => c.method === "edit" && c.args[1] === row.answer_id));
      };
      kept(await raw(rig, { kind: "messageEdited", user: bo, message: { id: row.message_id, content: "Changed words", editedAt: Date.now() } }));
      const rated = await rig.click(`helpdesk:helped:${row.id}`, { user: bo, messageId: row.answer_id });
      kept(rated);
      assert.equal(lastQuestion(rig).rating, 1);
      decide(rig, { thanks: 0.95 });
      const thanks = await rig.message("Thanks!", { user: bo, mentionsBot: true, replyTo: row.answer_id });
      kept(thanks);
      assert.ok(thanks.actions.some(a => a.type === "react" && a.emoji === "✅"));
      const passed = await rig.click(`helpdesk:staff:${row.id}`, { user: bo, messageId: row.answer_id });
      kept(passed);
      assert.equal(sends(passed, STAFF).length, 1);
      rig.refuse.set(HELP, "Missing Permissions");
      const staff = await rig.pageAs("owner", "method", "helpdesk_question", { action: "answer", question: row.id, answer: "Meet the host at the desk." });
      kept(staff);
      assert.ok(staff.calls.some(c => c.method === "send" && c.args[0] === HELP));
      assert.deepEqual(rig.query("select staff_answer, card_done from helpdesk_questions where id = ?", row.id), [{ staff_answer: "", card_done: 0 }]);
    });

  test(`private faq asks remember earlier private wording and keep it out of public turns (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Bookings", "Contact the host.");
      const checks = decide(rig, CHECKED);
      const keys: string[] = [];
      const calls = agentCalls(t);
      const firstPrivate = "when are you open?";
      for (const queued of [false, true]) {
        const privateWords = queued ? "And on holidays?" : firstPrivate;
        const privateAsk = await rig.command("faq ask", { question: privateWords }, { user: bo });
        ok(privateAsk);
        const privateSend = privateAsk.agentSends[0]!;
        assert.equal(privateSend.options.stream, true);
        assert.ok(privateSend.text.includes(privateWords));
        assert.equal(checks.at(-1)!.state.earlier, queued ? firstPrivate : undefined);
        if (queued) assert.ok(privateSend.text.includes(`Earlier, they asked: ${firstPrivate}`));
        assert.ok(!privateSend.text.includes("Where do I meet the host?"));
        ok(await rig.agent({ text: "The private-booking desk opens at noon.\n-# From the notes. Bookings" }));
        const privateId = lastQuestion(rig).id;
        if (queued) {
          // Some older /faq ask rows retain only the private shape (no source message in their channel).
          rig.exec("update helpdesk_questions set mode = 'reply' where id = ?", privateId);
          rig.refusals.set("agent.send", SERVICE_BUSY);
        }
        const question = queued ? "What about on Saturdays?" : "Where do I meet the host?";
        let publicAsk = await rig.message(question, { user: bo, mentionsBot: true });
        ok(publicAsk);
        const { state } = checks.at(-1)!;
        assert.equal(state.question, question);
        assert.equal(state.earlier, queued ? "Where do I meet the host?" : undefined);
        assert.doesNotMatch(JSON.stringify(state), /when are you open|on holidays|private-booking/);
        if (queued) {
          const row = lastQuestion(rig);
          assert.equal(row.status, "waiting");
          // A prompt queued before the update can still point at the private row.
          rig.exec("update helpdesk_questions set prompt = ? where id = ?", JSON.stringify({ earlierId: privateId }), row.id);
          rig.refusals.delete("agent.send");
          publicAsk = await nextTimer(rig, "drain");
        }
        const sent = publicAsk.agentSends[0]!;
        assert.ok(sent.text.includes(question));
        assert.doesNotMatch(sent.text, /when are you open|on holidays|private-booking/);
        assert.notEqual(sent.key, privateSend.key);
        assert.notEqual(sent.key, `hd-${IDS.guildA}-${bo.id}`, "older conversations may contain a private exchange");
        ok(await rig.agent({ text: "Contact the host.\nNotes: 1" }));
        keys.push(sent.key, privateSend.key);
        assert.equal(new Set(keys).size, keys.length, "each question starts a fresh conversation");
        assert.ok(resetDue(rig, sent.key)! <= Date.now());
      }
      // A timer from before the public/private split still cleans up the old mixed history.
      rig.exec("insert into core_timers (module, guild, kind, key, due) values ('helpdesk', ?, 'forget', ?, 0)", IDS.guildA, bo.id);
      await nextTimer(rig, "forget");
      assert.deepEqual([...new Set(calls.resets)].sort(), [`hd-${IDS.guildA}-${bo.id}`, ...keys].sort());

      rig.exec("update helpdesk_questions set asked_at = ? where message_id = ''", Date.now() - 31 * 60_000);
      const laterPrivate = await rig.command("faq ask", { question: "Can I book today?" }, { user: bo });
      ok(laterPrivate);
      assert.equal(checks.at(-1)!.state.earlier, undefined);
      assert.doesNotMatch(laterPrivate.agentSends[0]!.text, /Earlier, they asked/);
    });

  test(`mentions and replies in another channel or thread stay out of a help turn (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Bookings", "Contact the host.");
      const checks = decide(rig, CHECKED);
      const ask = async (words: string, channel: string = HELP, options: { replyTo?: string; parent?: string } = {}) => {
        const run = await rig.message(words, { user: bo, channel, mentionsBot: true, ...options });
        ok(run);
        return run;
      };
      await ask("How do I contact the host?");
      const local = lastQuestion(rig);
      await ask("Where is my order 7731?", RULES);
      const elsewhere = lastQuestion(rig);
      assert.equal(checks.at(-1)!.state.earlier, undefined);
      const thread = "200000000000000031";
      const inThread = await ask("Can I change booking 7722?", thread, { parent: HELP });
      assert.equal(checks.at(-1)!.state.earlier, undefined);
      assert.doesNotMatch(inThread.agentSends[0]!.text, /Earlier, they asked/);
      const threadRow = lastQuestion(rig);

      const inHelp = await rig.message("When is the desk staffed?", { user: bo, channel: HELP });
      ok(inHelp);
      assert.equal(checks.at(-1)!.state.earlier, local.text);
      assert.ok(inHelp.agentSends[0]!.text.includes(`Earlier, they asked: ${local.text}`));
      assert.doesNotMatch(inHelp.agentSends[0]!.text, /7731|7722/);
      assert.notEqual(inHelp.agentSends[0]!.key, inThread.agentSends[0]!.key);
      const recent = lastQuestion(rig);

      // Replies stay in their own channel. Queue entries predating reply tracking keep their 30-minute window.
      for (const source of [elsewhere, threadRow, local]) {
        if (source === local) rig.exec("update helpdesk_questions set asked_at = ? where id = ?", Date.now() - 31 * 60_000, local.id);
        rig.refusals.set("agent.send", SERVICE_BUSY);
        await ask(recent.text, HELP, { replyTo: source.answer_id });
        assert.equal(checks.at(-1)!.state.earlier, source === local ? local.text : undefined);
        const queued = lastQuestion(rig);
        assert.equal(queued.status, "waiting");
        rig.exec("update helpdesk_questions set prompt = ?, reply_to = '' where id = ?", JSON.stringify({ earlierId: source.id }), queued.id);
        rig.refusals.delete("agent.send");
        const drained = await nextTimer(rig, "drain");
        assert.equal(drained.agentSends[0]!.key, KEY(queued.message_id));
        assert.doesNotMatch(drained.agentSends[0]!.text, /Earlier, they asked|7731|7722/);
      }
    });

  test(`deleting a question in the queue or mid-answer deletes its placeholder and drops the turn (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP] });
      await note(rig, "Opening hours", "Open at noon.");
      const judged = decide(rig, CHECKED);
      for (const queued of [false, true]) {
        if (queued) rig.refusals.set("agent.send", SERVICE_BUSY);
        ok(await rig.message("When do you open?", { user: bo, mentionsBot: true }));
        const row = lastQuestion(rig);
        assert.equal(row.status, queued ? "waiting" : "answering");
        if (queued) rig.refusals.set("delete", "slow down: Discord is rate limiting this bot");
        let gone = await deleted(rig, row.message_id);
        ok(gone);
        if (queued) {
          assert.deepEqual(gone.actions, []);
          rig.refusals.delete("delete");
          gone = await nextTimer(rig, "show");
        }
        assert.deepEqual(gone.actions.map(a => a.type === "delete" ? [a.type, a.channel, a.messageId] : a.type),
          [["delete", HELP, row.answer_id]]);
        assert.deepEqual(questions(rig), []);
        rig.refusals.delete("agent.send");
        const before = judged.length;
        const end = queued ? await nextTimer(rig, "drain") : await rig.agent({ text: "It's open at noon.\nNotes: 1" });
        ok(end);
        assert.deepEqual([end.actions, end.agentSends, judged.length], [[], [], before]);
      }
    });

  test(`erasing a question clears its answer from the page, the card and later turn inputs (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
      await note(rig, "Bookings", "Contact the host.");
      decide(rig, CHECKED);
      ok(await rig.message("Can I change booking 5814?", { user: bo }));
      ok(await rig.agent({ text: "Ask the host about booking 5814.\nNotes: 1" }));
      const row = lastQuestion(rig);
      ok(await rig.click(`helpdesk:staff:${row.id}`, { user: bo, messageId: row.answer_id }));
      const card = lastQuestion(rig).card_id;
      for (const deletedNow of [false, true]) {
        const followUp = () => rig.message("What time is the next walk?", { user: bo, mentionsBot: true });
        if (!deletedNow) {
          rig.refusals.set("agent.send", SERVICE_BUSY);
          ok(await followUp());
          assert.equal(lastQuestion(rig).status, "waiting");
          const [{ prompt }] = rig.query<{ prompt: string }>("select prompt from helpdesk_questions where id = ?", lastQuestion(rig).id);
          assert.doesNotMatch(prompt, /5814/);
          rig.refusals.delete("agent.send");
        }
        const erased = deletedNow ? await deleted(rig, row.message_id) : await raw(rig, {
          kind: "messageEdited", user: bo, message: { id: row.message_id, content: "New words", editedAt: Date.now() },
        });
        ok(erased);
        assert.deepEqual(rig.query("select text, norm, answer from helpdesk_questions where guild_id = ? and id = ?", IDS.guildA, row.id),
          [{ text: "", norm: "", answer: "" }]);
        const page = await rig.pageAs("owner", "data", "helpdesk_questions", { view: "waiting" });
        ok(page);
        const notice = deletedNow ? "They deleted their message." : "They edited their message.";
        const redacted = edits(erased).find(edit => edit.messageId === card);
        assert.ok(redacted && text(redacted).includes(notice));
        assert.doesNotMatch(JSON.stringify(redacted.message), /5814|I said/i);
        const [listed] = (page.outcome.result as { rows: Array<{ said: string; where_line: string; text?: string }> }).rows;
        assert.deepEqual([listed!.said, listed!.where_line, listed!.text], ["", notice, undefined]);
        const next = deletedNow ? await followUp() : await nextTimer(rig, "drain");
        ok(next);
        const message = lastQuestion(rig).message_id;
        assert.equal(next.agentSends[0]!.key, deletedNow ? KEY(message) : `hd-retry-${IDS.guildA}-${message}`);
        assert.match(next.agentSends[0]!.text, /What time is the next walk\?/);
        assert.doesNotMatch(next.agentSends[0]!.text, /5814|New words/);
        ok(await rig.agent({ text: "Contact the host.\nNotes: 1" }));
        if (!deletedNow) {
          const redraw = await rig.click(`helpdesk:card:take:${row.id}`, { user: ada, channel: STAFF, messageId: card });
          ok(redraw);
          assert.ok(text(edits(redraw)[0]).split("\n").includes(notice));
          assert.doesNotMatch(text(edits(redraw)[0]), /5814|> They edited/);
        }
      }
    });

  test(`editing a marked active or queued question changes its placeholder and discards the turn (${storage} storage)`,
    { skip, timeout: 120_000 }, async t => {
      const rig = await start({ storage }); t.after(() => rig.close());
      settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each" });
      await note(rig, "Opening hours", "Open at noon.");
      const judged = decide(rig, CHECKED);
      for (const scenario of ["active", "queued", "queued with a busy edit"]) {
        const queued = scenario !== "active";
        if (queued) rig.refusals.set("agent.send", SERVICE_BUSY);
        const asked = await rig.message("When do you open?", { user: bo, mentionsBot: true });
        ok(asked);
        const q = lastQuestion(rig);
        assert.equal(q.status, queued ? "waiting" : "answering");
        // The page only sets marks on finished questions. Exercise a pending row that already carries one.
        rig.exec("update helpdesk_questions set status = 'answered' where id = ?", q.id);
        ok(await rig.pageAs("owner", "method", "helpdesk_question", { action: "check", question: q.id }));
        rig.exec("update helpdesk_questions set status = ? where id = ?", q.status, q.id);
        if (scenario === "queued with a busy edit") rig.refusals.set(`edit:${q.answer_id}`, "slow down: Discord is rate limiting this bot");
        let changed = await raw(rig, {
          kind: "messageEdited", user: bo, message: { id: q.message_id, content: "Changed words", editedAt: Date.now() },
        });
        ok(changed);
        if (scenario === "queued with a busy edit") {
          assert.deepEqual(changed.actions, []);
          rig.refusals.delete(`edit:${q.answer_id}`);
          changed = await nextTimer(rig, "show");
        }
        assert.deepEqual(changed.actions.map(a => a.type), ["edit"]);
        const [edit] = edits(changed);
        assert.deepEqual([edit!.channel, edit!.messageId, edit!.message.content], [HELP, q.answer_id, "You changed your message, so ask again and I'll look."]);
        assert.deepEqual(components(edit!.message), []);
        assert.deepEqual(rig.query("select answer_id, changed_reply from helpdesk_questions where id = ?", q.id),
          [{ answer_id: "", changed_reply: q.answer_id }]);
        rig.refusals.delete("agent.send");
        if (!queued) {
          const fresh = await rig.message("How do I book a visit?", { user: bo, mentionsBot: true });
          ok(fresh);
          assert.notEqual(fresh.agentSends[0]!.key, KEY(q.message_id));
          assert.doesNotMatch(fresh.agentSends[0]!.text, /When do you open|Changed words/);
        }
        const checks = judged.length;
        const late = queued ? await nextTimer(rig, "drain") : await rig.agent({ key: KEY(q.message_id), text: "Old words from the discarded turn.\nNotes: 1" });
        ok(late);
        assert.deepEqual([late.actions, late.agentSends, judged.length], [[], [], checks]);
        const rows = rig.query("select text, answer, prompt, status from helpdesk_questions where guild_id = ? and id = ?", IDS.guildA, q.id);
        assert.deepEqual(rows, [{ text: "", answer: "", prompt: "edited", status: "unknown" }]);
        const cleanup = rig.query<{ due: number }>("select due from core_timers where kind = 'forget' and key = ?", KEY(q.message_id));
        if (queued) assert.deepEqual(cleanup, []);
        else {
          assert.ok(cleanup[0]!.due <= Date.now(), "the erased turn's cleanup stays due after its late result");
          assert.equal(lastQuestion(rig).status, "answering", "the late result did not finish the newer question");
          ok(await rig.agent({ text: "Ask at the desk.\nNotes: 1" }));
        }
      }
    });
}

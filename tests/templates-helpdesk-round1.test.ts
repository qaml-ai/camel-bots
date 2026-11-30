// The help desk, after its first review: one test for each finding it fixed, run through the real runtime like
// tests/templates-helpdesk.test.ts. Its helpers are a smaller copy of that file's.
// Bo asks, Cy is staff or another member, Ada owns the server. #general is the help channel, #levels the help requests
// channel, #spam the rules channel.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { TURN_LIMITS } from "../src/app/agents.ts";
import { checkTypes } from "../src/runtime/typecheck.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { Rpc, type WireMessage } from "../src/runtime/rpc.ts";
import { assembleTemplate, botTs, templateModule } from "../src/templates/assemble.ts";
import { fileHash } from "../src/templates/record.ts";
import { readReleased } from "../src/templates/released.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { cleanAnswer, parseUsed } from "../templates/lib/helpdesk/agent.ts";
import { COPY, LIMITS } from "../templates/lib/helpdesk/config.ts";
import { exportText, parseFile, splitNotes } from "../templates/lib/helpdesk/importer.ts";
import type { Note } from "../templates/lib/helpdesk/store.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const pool = new LocalWorkerdExec();
test.after(() => pool.close());

const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const HELP = IDS.general, STAFF = IDS.levels, RULES = IDS.spam;
const KEY = (message: string) => `hd-message-${IDS.guildA}-${message}`;
const ROLE = "400000000000000002";

const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error}\n${run.logs.join("\n")}`);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply");
const sends = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel));
const edits = (run: Run) => run.actions.filter(action => action.type === "edit");
const text = (action: unknown) => textOf((action as { message?: unknown }).message);
const later = (rig: TemplateRig) => rig.exec("delete from core_cooldowns");

/** A bot with the help desk (and probe modules of its own), its config.ts changed by `config`. */
async function start(options: { storage?: "bot" | "server"; more?: string[]; probes?: Record<string, string>; config?: Array<[string, string]> } = {}): Promise<TemplateRig> {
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

const settings = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
function staffCy(rig: TemplateRig) {
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ staffRoles: [IDS.roleA] }));
  rig.roles.set(IDS.cy, new Set([IDS.roleA]));
}

type Given = number | [string, number];
/** ctx.decide answers by question id (a choice as [option, confidence]); every state and question set asked is kept. */
function decide(rig: TemplateRig, answers: Record<string, Given> | ((state: any) => Record<string, Given>)) {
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

function raw(rig: TemplateRig, event: Record<string, unknown>): Promise<Run> {
  return (rig as unknown as { run(event: unknown): Promise<Run> }).run({ bot: "btemplatetest0001", guild: IDS.guildA, channel: HELP, at: Date.now(), ...event });
}
const submit = (rig: TemplateRig, customId: string, options: { modal: string; fields: Record<string, string>; checked?: Record<string, boolean>; user?: { id: string; name: string }; messageId?: string; channel?: string }) =>
  raw(rig, {
    kind: "interaction", customId, user: options.user ?? ada, channel: options.channel ?? HELP,
    interaction: { id: String(Math.random()), token: "rig" }, modal: options.modal, fields: options.fields, checked: options.checked ?? {},
    ...(options.messageId ? { message: { id: options.messageId } } : {}),
  });
const deleted = (rig: TemplateRig, ...messages: string[]) => raw(rig, { kind: "messageDeleted", channel: HELP, user: null, messages });
const corrected = (rig: TemplateRig, row: QuestionRow, content: string, channel: string = HELP, editedAt = Date.now()) => raw(rig, {
  kind: "messageEdited", channel, user: bo, message: { id: row.message_id, content, editedAt },
});

const helpBot = { id: "810000000000000001", name: "Help desk", bot: true };
function placeholderHistory(rig: TemplateRig, row: QuestionRow, channel: string) {
  Object.assign(rig.addHistory(channel, COPY.looking, { user: helpBot }), { id: row.answer_id });
}
function correctedToBot(rig: TemplateRig, row: QuestionRow, words: string, channel: string = HELP) {
  placeholderHistory(rig, row, channel);
  return corrected(rig, row, `<@${helpBot.id}> ${words}`, channel);
}

async function note(rig: TemplateRig, title: string, body: string, also = "") {
  ok(await rig.click("note", { modal: "helpdesk-note", fields: { title, body, also } }));
}
const notes = (rig: TemplateRig) => rig.query<{ id: number; title: string; body: string; also: string; uses: number; helpful: number; unhelpful: number; source: string; source_file: string }>(
  "select id, title, body, also, uses, helpful, unhelpful, source, source_file from helpdesk_notes where guild_id = ? order by id", IDS.guildA);
type QuestionRow = { id: number; user_id: string; text: string; status: string; mode: string; message_id: string; answer_id: string; card_id: string; people_at: number; rating: number; handed_at: number; asked_at: number; quiet: number };
const questions = (rig: TemplateRig) => rig.query<QuestionRow>("select *, json_extract(cards, '$[#-1][0]') as card_id from helpdesk_questions where guild_id = ? order by id", IDS.guildA);
const lastQuestion = (rig: TemplateRig) => questions(rig).at(-1)!;
const unansweredText = async (rig: TemplateRig) => textOf(lastMessage(await rig.command("faq unanswered")));

const CHECKED = { asks: 0.95, answered: 0.9, best: ["n1", 0.9] as [string, number], topic: 0.9, supported: 0.9, refuses: 0.05 };

/** Overlay the released files, including the page. The pool runs a git archive without repository history. */
async function release32(t: TestContext, storage: "server" | "bot") {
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

async function answeredQuestion(rig: TemplateRig, words: string) {
  decide(rig, CHECKED);
  const ask = await rig.message(words, { user: bo, mentionsBot: true }); ok(ask);
  const answer = await rig.agent({ key: ask.agentSends[0]!.key, text: "Contact the host.\nNotes: 1" }); ok(answer);
  const row = lastQuestion(rig);
  assert.equal(row.status, "answered");
  assert.ok(edits(answer).some(e => e.messageId === row.answer_id && text(e).includes("Contact the host.")));
  return row;
}

async function pageQuestions(rig: TemplateRig, view = "all") {
  const run = await rig.pageAs("owner", "data", "helpdesk_questions", { view }); ok(run);
  return (run.outcome.result as { rows: { id: number; text?: string; said: string; checked: boolean; where_line?: string }[] }).rows;
}

const newColumns = ["edits", "prior_replies", "reply_to", "changed_reply", "card_state"];
const columnInfo = (rig: TemplateRig) => rig.query<{ name: string; required: number; dflt_value: string }>(
  `select name, "notnull" as required, lower(dflt_value) as dflt_value from pragma_table_info('helpdesk_questions') order by cid`).filter(c => newColumns.includes(c.name));
const defaults = { edits: 0, prior_replies: 0, reply_to: null, changed_reply: "", card_state: "{}" };
const questionDefaults = (rig: TemplateRig) => rig.query(`select ${newColumns.join(", ")} from helpdesk_questions order by id`);

for (const storage of ["server", "bot"] as const) {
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
}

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

test("the documented busy-server example uses the host turn limit and the help desk queue", () => {
  const doc = readFileSync(new URL("../docs/templates/ai-helpdesk.md", import.meta.url), "utf8");
  const limits = doc.split("**Keys and limits.**")[1]!.split("**When the turn ends**")[0]!;
  const active = TURN_LIMITS.perBot + LIMITS.waiting;
  const combined = active + 900 + 1;
  assert.ok(limits.includes(`${TURN_LIMITS.perBot} simultaneous turns per bot`));
  assert.ok(limits.includes(`${active} keys`));
  const withEdits = (1 + LIMITS.reasks) * active;
  assert.ok(limits.includes(`${withEdits} keys`));
  assert.ok(limits.includes(`${2 * withEdits} keys`));
  assert.ok(limits.includes(`${combined} keys`));
  assert.ok(limits.includes(`${TURN_LIMITS.agentsPerBot - combined} of 1,000`));
  assert.doesNotMatch(limits, /4 running|all-in-one/i);
});

test("ordinary question changes can only erase wording", async () => {
  const { files } = await assembleTemplate(["helpdesk"]);
  files["guard.ts"] = `import type { QuestionChange } from "./lib/helpdesk/store.ts";
    const erase: QuestionChange = { text: "", norm: "" };
    // @ts-expect-error Only a re-ask can replace the words.
    const words: QuestionChange = { text: "Which gate?" };
    // @ts-expect-error Only a re-ask can replace the search wording.
    const norm: QuestionChange = { norm: "gate" };
    // @ts-expect-error Only a re-ask can move the time the question was asked.
    const time: QuestionChange = { asked_at: 123 };
    // @ts-expect-error The Discord message id belongs only in a pending prompt.
    const target: QuestionChange = { reply_to: "730000000000000001" };`;
  assert.deepEqual(checkTypes(files), []);
});

test("the retention notice explains what happens when Discord refuses a card redraw", () => {
  const doc = readFileSync(new URL("../docs/templates/ai-helpdesk.md", import.meta.url), "utf8");
  const kept = doc.split("**What is kept, and for how long**")[1]!.replace(/\s+/g, " ");
  assert.match(kept, /old words until staff delete (it|the card)/i);
});

test("the retention notice covers cards whose questions were erased before version 33", () => {
  const doc = readFileSync(new URL("../docs/templates/ai-helpdesk.md", import.meta.url), "utf8");
  const kept = doc.split("**What is kept, and for how long**")[1]!.replace(/\s+/g, " ");
  assert.match(kept, /cards of questions erased before version 33 keep their old words until staff delete them/i);
});

test("both help desk guides list the rating timer and explain edits during deferred replies", () => {
  for (const path of ["../templates/lib/helpdesk/README.md", "../docs/templates/ai-helpdesk.md"]) {
    const paragraphs = readFileSync(new URL(path, import.meta.url), "utf8").split("\n\n").map(p => p.replace(/\s+/g, " "));
    const timers = paragraphs.find(p => p.includes("`drain`"));
    assert.match(timers ?? "", /`rating`/, path);
    const notice = paragraphs.find(p => p.includes(COPY.changedWhileAnswering));
    assert.match(notice ?? "", /correction's reply (is waiting|waits) on Discord/, path);
  }
});

for (const storage of ["server", "bot"] as const) {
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

const ROLE_ON: Array<[string, string]> = [["export const ROLE_PINGS: boolean = false;", "export const ROLE_PINGS: boolean = true;"]];

test("S3. role pings are off by default: no mentionRoles, no Ping a role, and a role mention in an answer is left alone", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    assert.equal(rig.version.manifest.mentionRoles, undefined);
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, pingRole: ROLE });
    await note(rig, "Verify", `Press the button. Ping <@&${ROLE}> if it fails.`);
    decide(rig, CHECKED);
    ok(await rig.message("how do I verify myself?", { user: bo }));
    const ended = await rig.agent({ text: `Press the button. Ping <@&${ROLE}> if it fails, or ask <@${IDS.ada}>.\nNotes: 1` });
    const content = (edits(ended)[0] as { message: { content: string } }).message.content;
    assert.match(content, new RegExp(`Ping <@&${ROLE}> if it fails, or ask \\.`), "a role mention stays (it pings nobody); a person's goes");
    // The setting is hidden, and a help request's card has no role mention above it (the one that would ping).
    const opened = await rig.command("settings");
    const panel = textOf(lastMessage(await rig.click("core:s:go", { values: ["helpdesk"], messageId: rig.lastMessageId(opened) })));
    assert.doesNotMatch(panel, /Ping a role/);
    const staffPress = await rig.click(`helpdesk:staff:${lastQuestion(rig).id}`, { user: bo, messageId: lastQuestion(rig).answer_id });
    assert.ok(text(sends(staffPress, STAFF)[0]).startsWith("## 🙋 Bo needs help"));
  } finally { rig.close(); }
});

test("S3. with ROLE_PINGS on, only the Ping a role mention pings: answers, quoted notes and cards drop role mentions", { skip, timeout: 60_000 }, async () => {
  const rig = await start({ config: ROLE_ON });
  try {
    assert.equal(rig.version.manifest.mentionRoles, true);
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, pingRole: ROLE });
    await note(rig, "Verify", `Press the button. Ping <@&${ROLE}> if it fails.`);
    const opened = await rig.command("settings");
    assert.match(textOf(lastMessage(await rig.click("core:s:go", { values: ["helpdesk"], messageId: rig.lastMessageId(opened) }))), /Ping a role/);
    decide(rig, CHECKED);
    ok(await rig.message("how do I verify myself?", { user: bo }));
    const ended = await rig.agent({ text: `Press the button. Ping <@&${ROLE}> if it fails.\nNotes: 1` });
    const content = (edits(ended)[0] as { message: { content: string } }).message.content;
    assert.doesNotMatch(content, /<@&/);
    // The note as written (the daily cap) drops the role mention too.
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, pingRole: ROLE, dailyAnswers: 0 });
    later(rig);
    const quoted = await rig.message("how can I verify?", { user: cy });
    assert.match(text(replies(quoted)[0]), /Ping \(role removed\) if it fails\./);
    // A member's question with a role and a person in it, on its card: nobody but the Ping a role mention is pinged.
    decide(rig, { asks: 0.95, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    later(rig);
    await rig.message(`mochi, tell <@${IDS.ada}> and <@&${ROLE}> about the bug`, { user: bo, mentionsBot: true });
    const pressed = await rig.click(`helpdesk:staff:${lastQuestion(rig).id}`, { user: bo, messageId: lastQuestion(rig).answer_id });
    const card = text(sends(pressed, STAFF)[0]);
    assert.ok(card.startsWith(`<@&${ROLE}>\n## 🙋 Bo needs help`), card);
    assert.equal(card.match(/<@&/g)?.length, 1, "the one ping is the Ping a role mention");
    assert.doesNotMatch(card, new RegExp(`<@${IDS.ada}>`));
    assert.match(card, /> tell @member and \(role removed\) about the bug/);
  } finally { rig.close(); }
});

test("S3. cleanAnswer: people are removed, @everyone is broken, and a role mention stays while role pings are off", () => {
  assert.equal(cleanAnswer(`Hi <@123> <@!456> @everyone @here <@&${ROLE}>.`, []), `Hi @​everyone @​here <@&${ROLE}>.`);
});

test("B2. short numbered rules and short headed notes each make a note; chatter still makes none", () => {
  const rule = (piece: { title: string; body: string }) => [piece.title, piece.body];
  assert.deepEqual(splitNotes("1. No ads.\n2. No spam.\n3. Be kind.").map(rule), [["Rule 1: No ads.", "No ads."], ["Rule 2: No spam.", "No spam."], ["Rule 3: Be kind.", "Be kind."]]);
  assert.deepEqual(splitNotes("Rule 1 - No NSFW\nRule 2 - Be nice\nRule 3 - Listen to staff").map(piece => piece.title), ["Rule 1: No NSFW", "Rule 2: Be nice", "Rule 3: Listen to staff"]);
  assert.deepEqual(splitNotes("**Hours**\n9 to 5.\n**IP**\nplay.net").map(rule), [["Hours", "9 to 5."], ["IP", "play.net"]]);
  assert.deepEqual(splitNotes("hi"), []);
  assert.deepEqual(splitNotes("lol ok that works"), []);
  // The intro line of a rules post is still no note.
  assert.deepEqual(splitNotes("Server rules\n1. No ads.\n2. No spam.").map(piece => piece.title), ["Rule 1: No ads.", "Rule 2: No spam."]);
});

test("B2. importing #rules written as short numbered rules makes a note for every rule", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.addHistory(RULES, "1. No NSFW.\n2. No ads.\n3. No spam.\n4. Be kind.\n5. English only.", { user: ada });
    const run = await rig.command("faq import-notes", { channel: RULES });
    ok(run);
    assert.deepEqual(notes(rig).map(found => found.title), ["Rule 1: No NSFW.", "Rule 2: No ads.", "Rule 3: No spam.", "Rule 4: Be kind.", "Rule 5: English only."]);
    assert.match(text(replies(run)[0]), /^Made \*\*5\*\* notes from 1 message in /);
  } finally { rig.close(); }
});

test("S10. a FAQ written as Q: and A: lines makes a note for each question, in a message and in a file", () => {
  const faq = "Q: How do I join?\nA: Use play.example.net on Java 1.21.\nQ: Is it free?\nA: Yes, always free to play.\nQ: Can I use cracked clients?\nA: No, premium accounts only.";
  const expected = [["How do I join?", "Use play.example.net on Java 1.21."], ["Is it free?", "Yes, always free to play."], ["Can I use cracked clients?", "No, premium accounts only."]];
  assert.deepEqual(splitNotes(faq).map(piece => [piece.title, piece.body]), expected);
  assert.deepEqual(parseFile(faq).map(piece => [piece.title, piece.body]), expected);
});

/** A test module that runs the help desk's file merge on text it is given (the rig's ctx.fetch reads nothing back). */
const MERGE_PROBE = `import { defineModule } from "../core/index.ts";
import { mergeFile } from "../helpdesk/importer.ts";
export default defineModule({
  id: "probe", title: "Probe",
  manifest: { commands: [{ name: "merge", description: "mergeFile", options: [{ name: "text", description: "The file", type: "string", required: true }, { name: "name", description: "Its name", type: "string" }] }] },
  async command(event, ctx, core) {
    const out = await mergeFile(ctx, core as never, event.guild!, String(event.options.text), String(event.options.name ?? "help-desk-notes.md"), event.user);
    await ctx.reply({ content: JSON.stringify(out), ephemeral: true });
  },
});`;
/** What `merge` said: the reply text and whether the merge went on later. */
const merged = async (rig: TemplateRig, fileText: string, name?: string) => {
  const run = await rig.command("merge", { text: fileText, ...(name ? { name } : {}) });
  ok(run);
  return JSON.parse(text(replies(run)[0])) as { said: string; more: boolean };
};
/** The text `faq export-notes` attaches (the preview keeps only the file's size, which is checked against it). */
async function exported(rig: TemplateRig): Promise<string> {
  const run = await rig.command("faq export-notes");
  ok(run);
  const file = exportText(rig.query<Note>("select * from helpdesk_notes where guild_id = ? order by id", IDS.guildA));
  assert.equal((replies(run)[0] as unknown as { message: { files: Array<{ name: string; size: number }> } }).message.files[0]!.size, Buffer.byteLength(file));
  return file;
}

test("B3. export, change a note, import the file: the note changes in place, nothing doubles, its counts stay", { skip, timeout: 60_000 }, async () => {
  const rig = await start({ probes: { probe: MERGE_PROBE } });
  try {
    await note(rig, "Opening hours", "We're open 9 to 5 UTC, Monday to Friday.", "hours, open");
    await note(rig, "Server IP", "play.example.net");
    rig.exec("update helpdesk_notes set uses = 5, helpful = 2 where id = 1");
    const file = await exported(rig);
    assert.equal(file, "## Opening hours\nWe're open 9 to 5 UTC, Monday to Friday.\nAlso asked as: hours, open\n\n## Server IP\nplay.example.net\n");

    // Imported as it came: nothing changes, and it says so.
    const same = await merged(rig, file);
    assert.match(same.said, /^Nothing changed\. Every note in help\\-desk\\-notes\.md was here already\.$/);
    assert.equal(notes(rig).length, 2);

    // One body edited, one note's other ways added: both change in place, under their ids.
    const edited = file.replace("9 to 5 UTC", "10 to 6 UTC").replace("## Server IP\nplay.example.net", "## server ip\nplay.example.net\nAlso asked as: address, join");
    const changed = await merged(rig, edited);
    assert.equal(changed.said, "Updated 2, added 0 and removed 0 notes from help\\-desk\\-notes.md.");
    assert.deepEqual(notes(rig).map(found => [found.id, found.body, found.also, found.source]), [
      [1, "We're open 10 to 6 UTC, Monday to Friday.", "hours, open", "staff"], [2, "play.example.net", "address, join", "staff"],
    ]);
    assert.deepEqual([notes(rig)[0]!.uses, notes(rig)[0]!.helpful], [5, 2]);
    // Its words follow: the new "other ways" find the note.
    assert.ok(rig.query("select term from helpdesk_terms where note_id = 2 and term = 'address'").length);

    // A new title makes a note (from the file); left out of the file next time, it goes again. Staff notes stay.
    const added = await merged(rig, `${edited}\n## Parking\nIn the lot behind the hall.\n`);
    assert.equal(added.said, "Made **1** note from help\\-desk\\-notes.md.");
    assert.deepEqual(notes(rig).map(found => [found.title, found.source]), [["Opening hours", "staff"], ["server ip", "staff"], ["Parking", "file"]]);
    const dropped = await merged(rig, edited);
    assert.equal(dropped.said, "Updated 0, added 0 and removed 1 notes from help\\-desk\\-notes.md.");
    assert.deepEqual(notes(rig).map(found => found.title), ["Opening hours", "server ip"]);
  } finally { rig.close(); }
});

test("B3. two notes with one title keep their own words when a file with both comes back", { skip, timeout: 60_000 }, async () => {
  const rig = await start({ probes: { probe: MERGE_PROBE } });
  try {
    await note(rig, "Rules", "Be kind.");
    await note(rig, "Rules", "No ads.");
    const same = await merged(rig, await exported(rig));
    assert.match(same.said, /^Nothing changed/);
    const edited = await merged(rig, "## Rules\nBe kind to everyone.\n\n## Rules\nNo ads at all.\n");
    assert.match(edited.said, /^Updated 2, added 0 and removed 0 notes/);
    assert.deepEqual(notes(rig).map(found => found.body), ["Be kind to everyone.", "No ads at all."]);
  } finally { rig.close(); }
});

test("B3. a note that came from a channel is kept in step with it unless the file changes it", { skip, timeout: 60_000 }, async () => {
  const rig = await start({ probes: { probe: MERGE_PROBE } });
  try {
    rig.addHistory(RULES, "**No spam**\nDon't post ads.", { user: ada });
    ok(await rig.command("faq import-notes", { channel: RULES }));
    const file = await exported(rig);
    assert.match((await merged(rig, file)).said, /^Nothing changed/);
    assert.equal(notes(rig)[0]!.source, "import");
    await merged(rig, file.replace("Don't post ads.", "No ads anywhere."));
    assert.deepEqual(notes(rig).map(found => [found.body, found.source]), [["No ads anywhere.", "staff"]], "changed by hand, it stops following the message");
  } finally { rig.close(); }
});

/** Platform calls a run made: its queries and its Discord calls (kv is a table, so its queries count). */
const callsOf = (run: Run) => run.sql.length + run.calls.length;
/** Fire the core timers of one kind (all, when none is named), as if their time came. */
async function nextTimer(rig: TemplateRig, kind?: string): Promise<Run> {
  if (kind) rig.exec("update core_timers set due = ? where kind = ?", Date.now() - 1_000, kind);
  else rig.exec("update core_timers set due = ?", Date.now() - 1_000);
  rig.alarms.set("core:timer", Date.now() - 1_000);
  const run = await rig.alarm();
  assert.ok(run, "a timer was set");
  ok(run);
  return run;
}
const importTimers = (rig: TemplateRig) => rig.query("select key from core_timers where module = 'helpdesk' and kind = 'import'").length;

test("E1. a long channel import stays inside a run's 1,000 platform calls and goes on from a timer", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    for (let n = 1; n <= 230; n++) rig.addHistory(RULES, `**Topic ${n}**\nThe answer to topic number ${n} is in the pinned post.`, { user: ada });
    const first = await rig.command("faq import-notes", { channel: RULES });
    ok(first);
    console.log(JSON.stringify({ helpdesk: "import of 230 messages, first run", calls: callsOf(first), notes: notes(rig).length }));
    assert.equal(notes(rig).length, 230);
    assert.ok(callsOf(first) < 900, `${callsOf(first)} calls to make 230 notes`);
    assert.equal(importTimers(rig), 0);
    const stored = JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'helpdesk'")[0]!.value);
    assert.deepEqual(stored.syncChannels, [RULES]);
    // Imported again, nothing is new.
    const same = await rig.command("faq import-notes", { channel: RULES });
    assert.match(text(replies(same)[0]), /^Updated 0, added 0 and removed 0 notes from /);
    assert.ok(callsOf(same) < 100, `${callsOf(same)} calls to read 230 messages again`);

    // Every message edited: 230 changes cost more than a run has, so the import stops early and goes on from a timer.
    rig.history.set(RULES, rig.history.get(RULES)!.map(message => ({ ...message, content: `${message.content} Updated.` })));
    const edited = await rig.command("faq import-notes", { channel: RULES });
    ok(edited);
    const done = () => notes(rig).filter(found => found.body.endsWith("Updated.")).length;
    console.log(JSON.stringify({ helpdesk: "import of 230 edited messages, first run", calls: callsOf(edited), changed: done() }));
    assert.ok(callsOf(edited) < 1_000, `${callsOf(edited)} calls`);
    assert.ok(done() > 100 && done() < 230, `${done()} notes changed in the first run`);
    assert.match(text(replies(edited)[0]), /still reading\. The rest of the notes will be there in a minute or two\./);
    assert.equal(importTimers(rig), 1);
    // The timer goes on from the start: what changed is skipped, and the rest changes, until it is all done.
    for (let round = 0; importTimers(rig) && round < 5; round++) {
      const next = await nextTimer(rig, "import");
      assert.ok(callsOf(next) < 1_000, `${callsOf(next)} calls`);
    }
    assert.equal(importTimers(rig), 0);
    assert.equal(done(), 230);
    assert.equal(notes(rig).length, 230, "no doubles");
  } finally { rig.close(); }
});

test("E1. a long file import goes on from a timer too (the merge says when it needs one)", { skip, timeout: 120_000 }, async () => {
  const rig = await start({ probes: { probe: MERGE_PROBE } });
  try {
    await note(rig, "Seed", "A note to make the server's state.");
    const file = Array.from({ length: 240 }, (_, index) => `## Topic ${index + 1}\nThe answer to topic number ${index + 1}.`).join("\n\n");
    const run = await rig.command("merge", { text: file });
    ok(run);
    assert.equal(JSON.parse(text(replies(run)[0])).more, false);
    assert.equal(notes(rig).length, 241);
    const edited = file.replaceAll("The answer", "The new answer");
    const second = await rig.command("merge", { text: edited });
    ok(second);
    const out = JSON.parse(text(replies(second)[0]));
    assert.equal(out.more, true);
    assert.match(out.said, /still reading/);
    assert.ok(callsOf(second) < 1_000, `${callsOf(second)} calls`);
    const changed = () => notes(rig).filter(found => found.body.startsWith("The new answer")).length;
    assert.ok(changed() > 100 && changed() < 240, `${changed()} changed`);
    // Run again, as the timer does, until it says it is done.
    for (let round = 0; round < 5 && changed() < 240; round++) ok(await rig.command("merge", { text: edited }));
    assert.equal(changed(), 240);
    assert.equal(notes(rig).length, 241);
  } finally { rig.close(); }
});

test("S9. an import checks each author for a staff role once, however many messages they posted", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    staffCy(rig);
    // Bo posts 35 times, then Cy (staff) once: Bo's messages spent no more than one check, so Cy's still counts.
    for (let n = 1; n <= 35; n++) rig.addHistory(RULES, `**Bo's rule ${n}**\nPost whatever you like, number ${n}.`, { user: bo });
    rig.addHistory(RULES, "**Be kind**\nTreat everyone well.", { user: cy });
    const run = await rig.command("faq import-notes", { channel: RULES });
    ok(run);
    assert.deepEqual(notes(rig).map(found => found.title), ["Be kind"]);
    assert.match(text(replies(run)[0]), /I skipped 35 messages by other people\./);
    assert.equal(run.calls.filter(call => call.method === "fetchMember").length, 2, "Bo once, Cy once");
  } finally { rig.close(); }
});

test("S9. an import checks 30 authors at most", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    staffCy(rig);
    for (let n = 1; n <= 40; n++) rig.addHistory(RULES, `**Rule ${n}**\nSomething about rule ${n}.`, { user: { id: `3000000000001${String(n).padStart(2, "0")}`, name: `Member ${n}` } });
    const run = await rig.command("faq import-notes", { channel: RULES });
    ok(run);
    assert.equal(run.calls.filter(call => call.method === "fetchMember").length, 30);
    assert.match(text(replies(run)[0]), /I skipped 40 messages by other people\./);
  } finally { rig.close(); }
});

test("E1. a busy Discord while reading a channel asks the person to try again; nothing is half-made", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.addHistory(RULES, "**No spam**\nDon't post ads.", { user: ada });
    rig.refusals.set("fetchMessages", "slow down: Discord is rate limiting this bot");
    const busy = await rig.command("faq import-notes", { channel: RULES });
    ok(busy);
    assert.match(text(replies(busy)[0]), /^Discord is busy right now\. Try again in a moment\./);
    assert.equal(notes(rig).length, 0);
    rig.refusals.delete("fetchMessages");
    ok(await rig.command("faq import-notes", { channel: RULES }));
    assert.deepEqual(notes(rig).map(found => found.title), ["No spam"]);
  } finally { rig.close(); }
});

test("B1. a question's id is never used twice: a deleted question's old card can't act on the next one", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, whenUnknown: "say" });
    staffCy(rig);
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, { asks: 0.95, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    await rig.message("can I bring my dog to the meetup?", { user: bo });
    const first = lastQuestion(rig);
    assert.equal(first.id, 1);
    const passed = await rig.click(`helpdesk:staff:${first.id}`, { user: bo, messageId: first.answer_id });
    const oldCard = (sends(passed, STAFF)[0] as { id: string }).id;
    assert.equal(lastQuestion(rig).card_id, oldCard);

    // Bo deletes his question. The open request stays until Done, then its old id is gone for good.
    ok(await deleted(rig, first.message_id));
    assert.equal(lastQuestion(rig).text, "");
    ok(await rig.click(`helpdesk:card:done:${first.id}`, { user: cy, channel: STAFF, messageId: oldCard }));
    assert.equal(questions(rig).length, 0);
    later(rig);
    await rig.message("is there a voice chat on weekends?", { user: cy });
    const second = lastQuestion(rig);
    assert.equal(second.id, 2);
    const newCard = (sends(await rig.click(`helpdesk:staff:${second.id}`, { user: cy, messageId: second.answer_id }), STAFF)[0] as { id: string }).id;

    // The old card, and each card on the other's question: "That question isn't here any more", and nothing changes.
    const gone = "That question isn't here any more.";
    assert.equal(text(replies(await rig.click(`helpdesk:card:take:${first.id}`, { user: cy, channel: STAFF, messageId: oldCard }))[0]), gone);
    assert.equal(text(replies(await rig.click(`helpdesk:card:take:${second.id}`, { user: cy, channel: STAFF, messageId: oldCard }))[0]), gone, "another question's card");
    const answered = await submit(rig, `helpdesk:card:answer:${second.id}`, { modal: "helpdesk-reply", fields: { answer: "Yes." }, user: cy, messageId: oldCard, channel: STAFF });
    assert.equal(text(replies(answered)[0]), gone);
    assert.equal(sends(answered, HELP).length, 0, "nothing posted to the member");
    assert.equal(lastQuestion(rig).status, "handed");
    // The right card still works.
    const take = await rig.click(`helpdesk:card:take:${second.id}`, { user: cy, channel: STAFF, messageId: newCard });
    assert.match(text(edits(take)[0]), /Cy is on it\./);
  } finally { rig.close(); }
});

test("B4. asked directly, the bot answers every time; the 15 s wait is only for help-channel questions it wasn't asked", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC, Monday to Friday.");
    await note(rig, "Weekends", "On weekends we open 10 to 2 UTC.");
    decide(rig, CHECKED);
    const first = await rig.message("mochi, when are you open?", { user: bo, mentionsBot: true });
    assert.equal(first.agentSends.length, 1);
    await rig.agent({ text: "9 to 5 UTC on weekdays.\nNotes: 1" });
    decide(rig, { ...CHECKED, best: ["n2", 0.9] });
    // Five seconds later, a follow-up that mentions the bot, one that replies to its answer, and `faq ask`: all answered.
    const follow = await rig.message("mochi, and on weekends?", { user: bo, mentionsBot: true, replyTo: (first.actions[0] as { id: string }).id });
    assert.equal(follow.agentSends.length, 1);
    assert.match(follow.agentSends[0]!.text, /\[1\] Weekends/);
    const again = await rig.message("mochi, what about holidays?", { user: bo, mentionsBot: true });
    assert.equal(again.agentSends.length, 1);
    const privately = await rig.command("faq ask", { question: "when are you open on holidays?" }, { user: bo });
    assert.equal(privately.agentSends.length, 1);
    // In the help channel, unasked: one answer in 15 s; the next question waits, and is no row at all.
    later(rig);
    const rows = questions(rig).length;
    assert.equal((await rig.message("how long are the weekend hours?", { user: cy })).agentSends.length, 1);
    const quick = await rig.message("and the weekday hours?", { user: cy });
    assert.equal(quick.agentSends.length, 0);
    assert.equal(quick.actions.length, 0);
    assert.equal(questions(rig).length, rows + 1, "only the first of the two was kept");
  } finally { rig.close(); }
});

for (const [why, ends] of [["refuses", { supported: 0.9, refuses: 0.95 }], ["is not supported", { supported: 0.1, refuses: 0.05 }]] as const) {
  test(`B5. a help channel set to stay quiet: an answer that ${why} takes its placeholder away and the question stays listed`, { skip, timeout: 60_000 }, async () => {
    const rig = await start();
    try {
      settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
      await note(rig, "Refunds", "Refunds take 3 days.");
      decide(rig, { ...CHECKED, ...ends, best: ["n1", 0.5] });
      const run = await rig.message("how long do refunds take for gifts?", { user: bo });
      const placeholder = (replies(run)[0] as { id: string }).id;
      const ended = await rig.agent({ text: "Gifts take a week.\nNotes: 1" });
      ok(ended);
      assert.ok(ended.actions.some(action => action.type === "delete" && action.messageId === placeholder), "the placeholder is deleted");
      const row = lastQuestion(rig);
      assert.deepEqual([row.mode, row.answer_id], ["", ""], "no link to a message that is gone");
      assert.ok(["unknown", "unsure"].includes(row.status));
      // Discord reports the bot's own delete: the question is still listed, and no note is marked 👎.
      ok(await deleted(rig, placeholder));
      assert.equal(lastQuestion(rig).status, row.status);
      assert.equal(notes(rig)[0]!.unhelpful, 0);
      assert.match(await unansweredText(rig), /how long do refunds take for gifts/);
    } finally { rig.close(); }
  });
}

test("B5. staff deleting a posted answer still marks its question removed and counts a 👎 for its notes", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Refunds", "Refunds take 3 days.");
    decide(rig, CHECKED);
    await rig.message("how long do refunds take?", { user: bo });
    await rig.agent({ text: "3 days.\nNotes: 1" });
    ok(await deleted(rig, lastQuestion(rig).answer_id));
    assert.equal(lastQuestion(rig).status, "removed");
    assert.equal(notes(rig)[0]!.unhelpful, 1);
  } finally { rig.close(); }
});

test("S1. the 'refuses' question asks only about an answer that gives nothing from the notes", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], whenUnknown: "say" });
    await note(rig, "Refunds", "Refunds take 3 days. Ask in a ticket.");
    const asked = decide(rig, { ...CHECKED, refuses: 0.4 });
    await rig.message("how long do refunds take, and do you take crypto?", { user: bo });
    // Part of the answer is from the notes: it is shown, though it also says what it doesn't know.
    const part = await rig.agent({ text: "Refunds take 3 days. I don't know about crypto.\nNotes: 1" });
    assert.match((edits(part)[0] as { message: { content: string } }).message.content, /^Refunds take 3 days\. I don't know about crypto\./);
    const after = asked.at(-1)!.questions;
    assert.match(after.refuses.instructions, /only says it doesn't know/);
    assert.match(after.refuses.instructions, /gives nothing from the notes/);
    assert.doesNotMatch(after.refuses.instructions, /can't help/);

    // Nothing from the notes: "I don't know", and it is listed for the staff.
    decide(rig, { ...CHECKED, refuses: 0.9 });
    later(rig);
    await rig.message("do you ship to the moon?", { user: cy });
    const none = await rig.agent({ text: "I don't know that one.\nNotes: none" });
    assert.match((edits(none)[0] as { message: { content: string } }).message.content, /^I don't have anything about that in my notes yet\./);
    assert.equal(lastQuestion(rig).status, "unknown");
  } finally { rig.close(); }
});

test("S2. parseUsed takes off only 'Notes: none' or note numbers, and a note line of other words stays in the answer", () => {
  const given = [3, 7];
  assert.deepEqual(parseUsed("You need level 5.\nNote: ask in #help.", given), { answer: "You need level 5.\nNote: ask in #help.", used: [3, 7] });
  assert.deepEqual(parseUsed("See the rules.\nNotes: see #rules", given), { answer: "See the rules.\nNotes: see #rules", used: [3, 7] });
  assert.deepEqual(parseUsed("I don't know that one.\nNotes: none", given), { answer: "I don't know that one.", used: [] });
  assert.deepEqual(parseUsed("Both.\nNotes: 2, 1", given), { answer: "Both.", used: [7, 3] });
  assert.deepEqual(parseUsed("Both.\nNotes: 1 and 2", given), { answer: "Both.", used: [3, 7] });
  assert.deepEqual(parseUsed("One.\n**Notes: 2**", given), { answer: "One.", used: [7] });
  // A note it wasn't given: every note it was given stands in.
  assert.deepEqual(parseUsed("One.\nNotes: 9", given), { answer: "One.", used: [3, 7] });
});

test("S2. an answer's source line shows three titles at most", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    for (const title of ["Alpha", "Bravo", "Charlie", "Delta", "Echo"]) await note(rig, title, `${title} says to press the button in the lobby.`, "button lobby");
    decide(rig, CHECKED);
    await rig.message("where is the button in the lobby?", { user: bo });
    const ended = await rig.agent({ text: "Press the button in the lobby.\nNotes: 1, 2, 3, 4, 5" });
    const content = (edits(ended)[0] as { message: { content: string } }).message.content;
    assert.match(content, /\n-# From the notes\. [A-Za-z]+ · [A-Za-z]+ · [A-Za-z]+$/);
    assert.equal(content.split(" · ").length, 3);
    assert.equal(JSON.parse(rig.query<{ notes: string }>("select notes from helpdesk_questions")[0]!.notes).length, 5, "all five still count as used");
  } finally { rig.close(); }
});

test("S4. with the AI paused, only a help-channel message with a question mark goes on the unanswered list", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
    await note(rig, "Server IP", "play.example.net");
    rig.decide = async () => { throw new Error("This bot's AI budget for today is used"); };
    for (const [who, chat] of [[bo, "lol that boss fight was insane"], [cy, "anyone want to play later tonight"], [bo, "i love the new update so much"], [cy, "what time do you open on monday?"]] as const) {
      later(rig);
      const run = await rig.message(chat, { user: who });
      ok(run);
      assert.equal(run.actions.length, 0, `silent in the help channel: ${chat}`);
    }
    assert.deepEqual(questions(rig).map(found => found.status), ["unknown"]);
    const listed = await unansweredText(rig);
    assert.match(listed, /what time do you open on monday\?/);
    assert.doesNotMatch(listed, /boss fight|play later|new update/);
    // Asked directly, a message without a question mark is still answered with "I can't answer right now".
    later(rig);
    const direct = await rig.message("mochi, tell me about the server", { user: bo, mentionsBot: true });
    assert.match(text(replies(direct)[0]), /^I can't answer right now\. /);
  } finally { rig.close(); }
});

const CHARACTER_PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "character", title: "Character", manifest: { agents: { character: { instructions: "Chat." } } },
  async message(event, ctx) { if (event.message.forOtherBot) return; await ctx.reply("character here"); },
});`;

test("S5. past a person's questions for the day, a help channel stays silent and doesn't stop a chat module; addressed, they are told once", { skip, timeout: 60_000 }, async () => {
  const rig = await start({ probes: { character: CHARACTER_PROBE } });
  try {
    settings(rig, { helpChannels: [HELP], perPerson: 2 });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, CHECKED);
    for (const question of ["when are you open?", "what are the hours today?"]) {
      later(rig);
      const run = await rig.message(question, { user: bo });
      assert.ok(!replies(run).some(action => text(action) === "character here"), "the help desk stopped the chain");
      await rig.agent({ text: "9 to 5 UTC.\nNotes: 1" });
    }
    later(rig);
    const third = await rig.message("when do you close tonight?", { user: bo });
    assert.deepEqual(replies(third).map(text), ["character here"], "the help desk said nothing and left the message to the chat module");
    assert.equal(third.agentSends.length, 0);
    assert.equal(questions(rig).length, 2);
    // Asked directly: told once, then silent.
    later(rig);
    const told = await rig.message("mochi, and on Sundays?", { user: bo, mentionsBot: true });
    assert.equal(text(replies(told)[0]), "You've asked a lot of questions today. Ask again tomorrow.");
    later(rig);
    const again = await rig.message("mochi, and on Mondays?", { user: bo, mentionsBot: true });
    assert.ok(!replies(again).some(action => /asked a lot/.test(text(action))));
  } finally { rig.close(); }
});

test("S7. Ask the staff on the 'Sorry…' reply edits the answer it was about, not the Sorry message", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
    await note(rig, "Verify", "Use the green button in #verify.");
    decide(rig, CHECKED);
    await rig.message("how do I verify myself?", { user: bo });
    await rig.agent({ text: "Press the green button in #verify.\nNotes: 1" });
    const answered = lastQuestion(rig);
    decide(rig, { asks: 0.1, unhappy: 0.9 });
    later(rig);
    const sorry = await rig.message("mochi, that didn't help", { user: bo, mentionsBot: true, replyTo: answered.answer_id });
    ok(sorry);
    const sorryId = (replies(sorry)[0] as { id: string }).id;
    assert.deepEqual(components((replies(sorry)[0] as { message: unknown }).message).map(button => button.customId), [`helpdesk:staff:${answered.id}`]);
    const pressed = await rig.click(`helpdesk:staff:${answered.id}`, { user: bo, messageId: sorryId });
    ok(pressed);
    assert.deepEqual(edits(pressed).map(edit => (edit as { messageId: string }).messageId), [answered.answer_id], "only the answer is edited");
    const shown = (edits(pressed)[0] as { message: { content: string } }).message.content;
    assert.match(shown, /^Press the green button in #verify\./);
    assert.match(shown, /-# Passed to the staff\.$/);
    assert.equal(sends(pressed, STAFF).length, 1);
    assert.equal(text(replies(pressed)[0]), "I've passed your question to the staff. Someone will answer you here.");
    // Pressed again: with the staff already.
    const twice = await rig.click(`helpdesk:staff:${answered.id}`, { user: bo, messageId: sorryId });
    assert.equal(text(replies(twice)[0]), "Your question is with the staff already.");
  } finally { rig.close(); }
});

const TICKETS = [["TICKETS_TYPE: string | null = null", 'TICKETS_TYPE: string | null = "support"']] satisfies Array<[string, string]>;
const TICKETS_PROBE_ROUND1 = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "tickets", title: "Tickets", manifest: {},
  api: () => ({ isTicketStaff: async () => false, ticketIn: async () => null, getTicket: async () => null, faqText: async () => "" }),
  async interaction(event, ctx, core) {
    await core.emit("tickets:opened", { guild: event.guild!, ticket: { number: 1, type: "support", opener: event.user.id, channel: "1", from: null, ref: null, status: "open", claimedBy: null, outcome: null, rating: null } });
    await ctx.reply({ content: "ticket opened", ephemeral: true });
  },
});`;

test("S8. with tickets, Ask the staff hands a question over only when the person's ticket opens, and the answer then says so", { skip, timeout: 60_000 }, async () => {
  const rig = await start({ probes: { tickets: TICKETS_PROBE_ROUND1 }, config: TICKETS });
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Refunds", "Refunds take 3 days.");
    decide(rig, CHECKED);
    await rig.message("how long do refunds take?", { user: bo });
    await rig.agent({ text: "3 days.\nNotes: 1" });
    const question = lastQuestion(rig);
    ok(await rig.click(`helpdesk:staff:${question.id}`, { user: bo, messageId: question.answer_id }));
    // Not opened yet: nothing is handed over, and the buttons stay.
    assert.deepEqual([lastQuestion(rig).status, lastQuestion(rig).handed_at], ["answered", 0]);
    assert.equal(rig.query("select day from helpdesk_days where handed > 0").length, 0);
    // Someone else's ticket doesn't count for Bo's question.
    ok(await rig.click("tickets:open:support", { user: cy }));
    assert.equal(lastQuestion(rig).handed_at, 0);
    // His own ticket, opened too late (after 15 minutes), doesn't either.
    rig.exec("update helpdesk_questions set handoff_at = ? where id = ?", Date.now() - 16 * 60_000, question.id);
    ok(await rig.click("tickets:open:support", { user: bo }));
    assert.equal(lastQuestion(rig).handed_at, 0);
    // Pressed again, then his ticket opens: handed, and the answer says so and loses the button.
    ok(await rig.click(`helpdesk:staff:${question.id}`, { user: bo, messageId: question.answer_id }));
    const opened = await rig.click("tickets:open:support", { user: bo });
    ok(opened);
    assert.equal(lastQuestion(rig).status, "handed");
    const shown = (edits(opened)[0] as { message: { content: string } }).message.content;
    assert.match(shown, /-# Passed to the staff\.$/);
    assert.deepEqual(components(edits(opened)[0]!.message).map(button => button.customId), ["helpdesk:helped:1", "helpdesk:unhelped:1"], "rating stays, Ask the staff goes");
    assert.equal(rig.query<{ handed: number }>("select handed from helpdesk_days")[0]!.handed, 1);
  } finally { rig.close(); }
});

test("S11. cleanAnswer keeps a link only when a note has exactly that link", () => {
  const notes = [{ id: 1, title: "Invite", body: "Our server: https://discord.gg/abcdef. Rules: https://example.com/rules", also: "" }] as never;
  assert.equal(cleanAnswer("Join https://discord.gg/abc now", notes), "Join (link removed) now");
  assert.equal(cleanAnswer("Join https://discord.gg/abcdefgh now", notes), "Join (link removed) now");
  assert.equal(cleanAnswer("Join https://discord.gg/abcdef, then read https://example.com/rules.", notes), "Join https://discord.gg/abcdef, then read https://example.com/rules.");
  assert.equal(cleanAnswer("Try https://evil.example/x.", notes), "Try (link removed).");
});

const SERVICE_BUSY = "The AI service is busy; try again in a moment";
/** Make ctx.decide throw `error` while `down.on` is set, and otherwise answer as `rig.decide` did before. */
function flaky(rig: TemplateRig, error = SERVICE_BUSY) {
  const inner = rig.decide;
  const down = { on: false };
  rig.decide = (request, options) => (down.on ? Promise.reject(new Error(error)) : inner(request, options));
  return down;
}

test("E2. the AI service busy for the check: no guess, nothing kept, the asker is told to ask again, a help channel stays quiet", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.", "open hours");
    decide(rig, CHECKED);
    const down = flaky(rig);
    down.on = true;
    const addressed = await rig.message("mochi, when are you open?", { user: bo, mentionsBot: true });
    ok(addressed);
    assert.equal(text(replies(addressed)[0]), "I'm answering a lot of questions right now. Ask me again in a minute.");
    assert.equal(questions(rig).length, 0, "nothing kept, and no note quoted as a guess");
    assert.equal(addressed.agentSends.length, 0);
    later(rig);
    const quiet = await rig.message("when do you open?", { user: cy });
    ok(quiet);
    assert.equal(quiet.actions.length, 0);
    assert.equal(questions(rig).length, 0);
    const privately = await rig.command("faq ask", { question: "when are you open?" }, { user: cy });
    assert.equal(text(replies(privately)[0]), "I'm answering a lot of questions right now. Ask me again in a minute.");
    assert.equal(rig.query<{ ai_off: string }>("select ai_off from helpdesk_state")[0]!.ai_off, "", "a busy service doesn't pause the AI for the hour");
    // A minute later it works as before.
    down.on = false;
    later(rig);
    assert.equal((await rig.message("mochi, when are you open?", { user: bo, mentionsBot: true })).agentSends.length, 1);
  } finally { rig.close(); }
});

test("E2. a turn the AI service is too busy to take waits in line, and the drain timer sends it", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, CHECKED);
    rig.refusals.set("agent.send", SERVICE_BUSY);
    const run = await rig.message("when are you open?", { user: bo });
    ok(run);
    assert.equal(text(edits(run)[0]), "-# 🔎 Looking through the notes… A few questions are ahead of yours.");
    assert.equal(lastQuestion(rig).status, "waiting");
    rig.refusals.delete("agent.send");
    const drained = await nextTimer(rig, "drain");
    assert.equal(drained.agentSends.length, 1);
    assert.equal(lastQuestion(rig).status, "answering");
  } finally { rig.close(); }
});

test("E2. the AI service busy for the after-check: the answer is kept and judged again in 30 s, then shown", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, CHECKED);
    const down = flaky(rig);
    const run = await rig.message("when are you open?", { user: bo });
    const placeholder = (replies(run)[0] as { id: string }).id;
    down.on = true;
    const ended = await rig.agent({ text: "9 to 5 UTC.\nNotes: 1" });
    ok(ended);
    assert.equal(edits(ended).length, 0, "the placeholder stays");
    assert.equal(lastQuestion(rig).status, "answering");
    assert.equal(rig.query("select key from core_timers where module = 'helpdesk' and kind = 'recheck'").length, 1);
    assert.equal(rig.query("select key from core_timers where module = 'helpdesk' and kind = 'late'").length, 1, "the late timer still ends it in 2 minutes");
    // Still busy: tried again later. Then it works.
    assert.equal(edits(await nextTimer(rig, "recheck")).length, 0);
    down.on = false;
    const shown = await nextTimer(rig, "recheck");
    assert.equal((edits(shown)[0] as { messageId: string }).messageId, placeholder);
    assert.match((edits(shown)[0] as { message: { content: string } }).message.content, /^9 to 5 UTC\.\n-# From the notes\. Opening hours$/);
    assert.equal(lastQuestion(rig).status, "answered");
    assert.equal(rig.query("select key from core_timers where module = 'helpdesk' and kind in ('recheck', 'late')").length, 0);
  } finally { rig.close(); }
});

test("E2. out of AI allowance for the check: every server's AI is paused for the hour, and notes are quoted as written", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.", "open hours times");
    rig.exec("insert into helpdesk_state (guild_id, seeded) values (?, 1)", IDS.guildB);
    rig.decide = async () => { throw new Error("This bot's AI budget for today is used"); };
    const run = await rig.message("mochi, what are the opening hours?", { user: bo, mentionsBot: true });
    assert.match(text(replies(run)[0]), /^\*\*Opening hours\*\*/);
    assert.deepEqual(rig.query<{ ai_off: string }>("select ai_off from helpdesk_state order by guild_id").map(row => row.ai_off), [new Date().toISOString().slice(0, 13), new Date().toISOString().slice(0, 13)]);
  } finally { rig.close(); }
});

test("E3. a person's day is one row: checks are counted and capped, 'asked too much' is told once, and the sweep clears old days", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    const asked = decide(rig, CHECKED);
    await rig.message("mochi, when are you open?", { user: bo, mentionsBot: true });
    const people = () => rig.query<{ user_id: string; day: string; checks: number; told: string }>("select user_id, day, checks, told from helpdesk_people order by user_id");
    const today = new Date().toISOString().slice(0, 10);
    assert.deepEqual(people(), [{ user_id: IDS.bo, day: today, checks: 1, told: "" }]);
    later(rig);
    await rig.message("mochi, and on Monday?", { user: bo, mentionsBot: true });
    assert.equal(people()[0]!.checks, 2);
    // At the day's 40 checks: nothing more is asked of the AI; a help channel stays silent, `faq ask` says why.
    rig.exec("update helpdesk_people set checks = 40");
    const before = asked.length;
    later(rig);
    assert.equal((await rig.message("when do you close tonight?", { user: bo })).actions.length, 0);
    assert.equal(text(replies(await rig.command("faq ask", { question: "when are you open?" }, { user: bo }))[0]), "You've asked a lot of questions today. Ask again tomorrow.");
    assert.equal(asked.length, before);
    // Yesterday's count starts again from one.
    rig.exec("update helpdesk_people set day = '2020-01-01', checks = 39");
    later(rig);
    await rig.message("mochi, are you open on Friday?", { user: bo, mentionsBot: true });
    assert.deepEqual([people()[0]!.day, people()[0]!.checks], [today, 1]);
    // The sweep drops a person whose day and told-day are both over.
    rig.exec("insert into helpdesk_people (guild_id, user_id, day, checks, told) values (?, ?, '2020-01-01', 3, '2020-01-02')", IDS.guildA, IDS.cy);
    rig.exec("insert into helpdesk_people (guild_id, user_id, day, checks, told) values (?, ?, '2020-01-01', 3, ?)", IDS.guildA, IDS.ada, today);
    rig.exec("delete from core_state where name = 'sweep_day'");
    ok(await rig.schedule("core:sweep"));
    assert.deepEqual(people().map(row => row.user_id), [IDS.ada, IDS.bo].sort());
  } finally { rig.close(); }
});

test("E2. a server name Discord was too busy to give is read again in 5 minutes, not kept as empty for a day", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const name = () => rig.query<{ server_name: string; name_at: number }>("select server_name, name_at from helpdesk_state")[0]!;
    rig.refusals.set("getServer", "slow down: Discord is rate limiting this bot");
    ok(await rig.command("faq notes"));
    assert.equal(name().server_name, "");
    assert.ok(name().name_at < Date.now() - 86_400_000 + 6 * 60_000, "due again within minutes");
    rig.refusals.delete("getServer");
    ok(await rig.command("faq notes"));
    assert.equal(name().server_name, "", "not yet: 5 minutes");
    rig.exec("update helpdesk_state set name_at = name_at - ?", 6 * 60_000);
    ok(await rig.command("faq notes"));
    assert.notEqual(name().server_name, "");
    assert.ok(name().name_at > Date.now() - 60_000, "read, and kept for a day");
  } finally { rig.close(); }
});

test("N1. the weekly summary is armed for the next Monday at 10:00 in the server's time zone", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ timezone: "Asia/Tokyo" }));
    ok(await rig.command("faq notes"));
    const [timer] = rig.query<{ due: number }>("select due from core_timers where module = 'helpdesk' and kind = 'weekly' and guild = ?", IDS.guildA);
    const tokyo = new Date(timer!.due + 9 * 3_600_000);
    assert.deepEqual([tokyo.getUTCDay(), tokyo.getUTCHours(), tokyo.getUTCMinutes()], [1, 10, 0]);
    assert.ok(timer!.due > Date.now() && timer!.due <= Date.now() + 7 * 86_400_000);
  } finally { rig.close(); }
});

test("N2. ask_staff makes the question, posts it through the same path as the button, and keeps its card", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { staffChannel: STAFF });
    const passed = await rig.tool("ask_staff", { question: "Can a person help me with my order?" }, { user: bo });
    assert.deepEqual(passed.outcome.result, { ok: true, say: "I've passed it to the staff." });
    const row = lastQuestion(rig);
    assert.deepEqual([row.id, row.status, row.user_id, row.mode], [1, "handed", IDS.bo, "agent"]);
    assert.equal(row.card_id, (sends(passed, STAFF)[0] as { id: string }).id);
    assert.ok(row.handed_at > 0);
    assert.equal(rig.query<{ handed: number }>("select handed from helpdesk_days")[0]!.handed, 1);
    const next = await rig.tool("ask_staff", { question: "And my refund?" }, { user: bo });
    assert.equal(lastQuestion(rig).id, 2);
    assert.ok(next.outcome.ok);
  } finally { rig.close(); }
});

test("N3. a count of one says 'time', not 'times', in the notes list, a note and the unanswered list", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    rig.exec("update helpdesk_notes set uses = 1");
    assert.match(textOf(lastMessage(await rig.command("faq notes"))), /Used 1 time · 👍 0 · 👎 0/);
    assert.match(text(replies(await rig.click("helpdesk:pick", { values: ["1"] }))[0]), /Used 1 time\./);
    rig.exec("update helpdesk_notes set uses = 2");
    assert.match(textOf(lastMessage(await rig.command("faq notes"))), /Used 2 times · /);
    decide(rig, { asks: 0.9, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    await rig.message("can I bring my dog?", { user: bo });
    assert.match(await unansweredText(rig), /asked 1 time\n?/);
    later(rig);
    await rig.message("can I bring my dog?", { user: cy });
    assert.match(await unansweredText(rig), /asked 2 times/);
  } finally { rig.close(); }
});

test("N4. the name in front of a question is not stored with it", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    decide(rig, { asks: 0.9 });
    const texts: string[] = [];
    for (const message of ["mochi, can I bring my dog?", `<@${IDS.ada}> can I bring my cat?`, "Mochi: can I bring my bird?", "can I bring my fish, mochi?"]) {
      later(rig);
      ok(await rig.message(message, { user: bo, mentionsBot: true }));
      texts.push(lastQuestion(rig).text);
    }
    assert.deepEqual(texts, ["can I bring my dog?", "can I bring my cat?", "can I bring my bird?", "can I bring my fish, mochi?"]);
  } finally { rig.close(); }
});

test("N5. at the notes cap an import says so in one sentence, and does not say it made 0 notes", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    await note(rig, "Seed", "A note to make the state.");
    rig.exec("update helpdesk_state set notes = 250");
    rig.addHistory(RULES, "**No spam**\nDon't post ads.", { user: ada });
    const run = await rig.command("faq import-notes", { channel: RULES });
    ok(run);
    const said = text(replies(run)[0]);
    assert.doesNotMatch(said, /Made \*\*0\*\*/);
    assert.match(said, /^This server has 250 notes, the most I keep\. Remove some with `\/notes` first\./);
  } finally { rig.close(); }
});

const cardsOfRow = (rig: TemplateRig) => JSON.parse(rig.query<{ cards: string }>("select cards from helpdesk_questions order by id desc limit 1")[0]!.cards) as Array<[string, string]>;

test("C1. Tell staff 'each one' and then Ask the staff: the first card is greyed out, both cards belong to the question", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each", whenUnknown: "say" });
    staffCy(rig);
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, { asks: 0.95, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    const run = await rig.message("can I bring my dog to the meetup?", { user: bo });
    const unansweredCard = (sends(run, STAFF)[0] as { id: string }).id;
    const question = lastQuestion(rig);
    assert.deepEqual(cardsOfRow(rig), [[unansweredCard, "unanswered"]]);
    const pressed = await rig.click(`helpdesk:staff:${question.id}`, { user: bo, messageId: question.answer_id });
    const requestCard = (sends(pressed, STAFF)[0] as { id: string }).id;
    assert.deepEqual(cardsOfRow(rig), [[unansweredCard, "unanswered"], [requestCard, "request"]]);
    // The first card loses its buttons and says why.
    const greyed = edits(pressed).find(edit => (edit as { messageId: string }).messageId === unansweredCard);
    assert.ok(greyed, "the first card was edited");
    assert.deepEqual(components(greyed.message), []);
    assert.match(text(greyed), /They asked for a person too, so look for their help request\./);
    // Each card works as the kind it is: Take on the request, Done on it; the request card's Answer saves a note.
    const take = await rig.click(`helpdesk:card:take:${question.id}`, { user: cy, channel: STAFF, messageId: requestCard });
    assert.match(text(edits(take)[0]), /^## 🙋 Bo needs help/m);
    assert.match(text(edits(take)[0]), /Cy is on it\./);
    // An old click on the first card (round 2, B2) only points to the help request, and changes nothing.
    const dismissed = await rig.click(`helpdesk:card:dismiss:${question.id}`, { user: cy, channel: STAFF, messageId: unansweredCard });
    assert.match(text(replies(dismissed)[0]), /They asked for a person too, so look for their help request\./);
    assert.equal(edits(dismissed).length, 0);
    assert.equal(lastQuestion(rig).status, "handed");
  } finally { rig.close(); }
});

test("C1. a help request Discord was too busy for is posted later, even when the question already has another card", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each", whenUnknown: "say" });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, { asks: 0.95, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    rig.refuse.set(STAFF, "slow down: Discord is rate limiting this bot");
    ok(await rig.message("can I bring my dog to the meetup?", { user: bo }));
    const question = lastQuestion(rig);
    assert.deepEqual(cardsOfRow(rig), [], "busy: no card yet");
    const pressed = await rig.click(`helpdesk:staff:${question.id}`, { user: bo, messageId: question.answer_id });
    ok(pressed);
    assert.equal(rig.query<{ key: string }>("select key from core_timers where module = 'helpdesk' and kind = 'card' order by key").length, 2, "one timer for each card");
    rig.refuse.delete(STAFF);
    const first = await nextTimer(rig, "card");
    assert.equal(sends(first, STAFF).length, 2);
    assert.deepEqual(cardsOfRow(rig).map(([, kind]) => kind).sort(), ["request", "unanswered"]);
  } finally { rig.close(); }
});

test("E4. Discord too busy for an answer's last edit: the answer stays recorded and a timer shows it 30 s later", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, CHECKED);
    const run = await rig.message("when are you open?", { user: bo });
    const placeholder = (replies(run)[0] as { id: string }).id;
    rig.refusals.set("edit", "slow down: Discord is rate limiting this bot");
    const ended = await rig.agent({ text: "9 to 5 UTC.\nNotes: 1" });
    ok(ended);
    assert.equal(lastQuestion(rig).status, "answering");
    assert.equal(notes(rig)[0]!.uses, 0);
    rig.refusals.delete("edit");
    const shown = await nextTimer(rig, "show");
    assert.equal((edits(shown)[0] as { messageId: string }).messageId, placeholder);
    assert.match(text(edits(shown)[0]), /^9 to 5 UTC\.\n-# From the notes\. Opening hours/);
    assert.equal(lastQuestion(rig).status, "answered");
    assert.equal(notes(rig)[0]!.uses, 1);
    assert.deepEqual(components(edits(shown)[0]!.message).map(button => button.customId), ["helpdesk:helped:1", "helpdesk:unhelped:1"]);
  } finally { rig.close(); }
});

test("E4. a quiet help channel's placeholder that Discord was too busy to delete is deleted 30 s later", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Refunds", "Refunds take 3 days.");
    decide(rig, { ...CHECKED, supported: 0.9, refuses: 0.95, best: ["n1", 0.5] });
    const run = await rig.message("how long do refunds take for gifts?", { user: bo });
    const placeholder = (replies(run)[0] as { id: string }).id;
    rig.refusals.set("delete", "slow down: Discord is rate limiting this bot");
    ok(await rig.agent({ text: "Gifts take a week.\nNotes: 1" }));
    assert.equal(lastQuestion(rig).status, "unknown");
    rig.refusals.delete("delete");
    const gone = await nextTimer(rig, "show");
    assert.ok(gone.actions.some(action => action.type === "delete" && action.messageId === placeholder));
  } finally { rig.close(); }
});

// ---- end ----

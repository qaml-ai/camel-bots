// The help desk, critic round 1: one test for each finding it fixed (docs/templates/work/findings.md, "helpdesk: round
// 1"), run through the real runtime like tests/templates-helpdesk.test.ts. Its helpers are a smaller copy of that file's.
// Bo asks, Cy is staff or another member, Ada owns the server. #general is the help channel, #levels the help requests
// channel, #spam the rules channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { cleanAnswer, parseUsed } from "../templates/lib/helpdesk/agent.ts";
import { exportText, parseFile, splitNotes } from "../templates/lib/helpdesk/importer.ts";
import type { Note } from "../templates/lib/helpdesk/store.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const ada = { id: IDS.ada, name: "Ada" }, bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const HELP = IDS.general, STAFF = IDS.levels, RULES = IDS.spam;
const KEY = (user: string) => `hd-${IDS.guildA}-${user}`;
const ROLE = "400000000000000002";

const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error}\n${run.logs.join("\n")}`);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply");
const sends = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel));
const edits = (run: Run) => run.actions.filter(action => action.type === "edit");
const text = (action: unknown) => textOf((action as { message?: unknown }).message);
const later = (rig: TemplateRig) => rig.exec("delete from core_cooldowns");

/** A bot with the help desk (and probe modules of its own), its config.ts changed by `config`. */
async function start(options: { more?: string[]; probes?: Record<string, string>; config?: Array<[string, string]> } = {}): Promise<TemplateRig> {
  const { files, modules } = await assembleTemplate(["helpdesk", ...(options.more ?? [])]);
  for (const [from, to] of options.config ?? []) {
    assert.ok(files["lib/helpdesk/config.ts"]!.includes(from), from);
    files["lib/helpdesk/config.ts"] = files["lib/helpdesk/config.ts"]!.replace(from, to);
  }
  for (const [id, code] of Object.entries(options.probes ?? {})) files[`lib/${id}/index.ts`] = code;
  if (options.probes) files["bot.ts"] = botTs([...modules, ...Object.keys(options.probes)]);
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

async function note(rig: TemplateRig, title: string, body: string, also = "") {
  ok(await rig.click("note", { modal: "helpdesk-note", fields: { title, body, also } }));
}
const notes = (rig: TemplateRig) => rig.query<{ id: number; title: string; body: string; also: string; uses: number; helpful: number; unhelpful: number; source: string; source_file: string }>(
  "select id, title, body, also, uses, helpful, unhelpful, source, source_file from helpdesk_notes where guild_id = ? order by id", IDS.guildA);
type QuestionRow = { id: number; user_id: string; text: string; status: string; mode: string; message_id: string; answer_id: string; card_id: string; people_at: number; rating: number; handed_at: number; quiet: number };
const questions = (rig: TemplateRig) => rig.query<QuestionRow>("select * from helpdesk_questions where guild_id = ? order by id", IDS.guildA);
const lastQuestion = (rig: TemplateRig) => questions(rig).at(-1)!;
const unansweredText = async (rig: TemplateRig) => textOf(lastMessage(await rig.command("faq unanswered")));

const CHECKED = { asks: 0.95, answered: 0.9, best: ["n1", 0.9] as [string, number], topic: 0.9, supported: 0.9, refuses: 0.05 };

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
/** Fire the next due core timer, as if its time came. */
async function nextTimer(rig: TemplateRig): Promise<Run> {
  rig.exec("update core_timers set due = ?", Date.now() - 1_000);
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
      const next = await nextTimer(rig);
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

    // Bo deletes his question: its row, and the bot's reply, go. The next question is not number 1.
    ok(await deleted(rig, first.message_id));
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

// ---- end ----

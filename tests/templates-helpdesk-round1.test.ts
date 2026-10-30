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
import { parseFile, splitNotes } from "../templates/lib/helpdesk/importer.ts";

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

// ---- end ----

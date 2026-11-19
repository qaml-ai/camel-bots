// The help desk, after its second review: one test for each finding fixed,
// run through the real runtime like tests/templates-helpdesk-round1.test.ts. Bo asks, Cy is staff or another member, Ada
// owns the server. #general is the help channel, #levels the help requests channel, #spam the rules channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { ChannelInfo } from "../src/types.ts";
import { components, IDS, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };
const HELP = IDS.general, STAFF = IDS.levels;

const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error}\n${run.logs.join("\n")}`);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply");
const sends = (run: Run, channel?: string) => run.actions.flatMap(action => (action.type === "send" && (!channel || action.channel === channel) ? [action] : []));
const text = (action: unknown) => textOf((action as { message?: unknown }).message);

/** A bot with the help desk, its #general the help channel and #levels the help requests channel. */
async function start(): Promise<TemplateRig> {
  const { files } = await assembleTemplate(["helpdesk"]);
  const rig = await TemplateRig.start(files, pool);
  ok(await rig.command("help"));
  settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
  return rig;
}
const settings = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));

type Given = number | [string, number];
/** ctx.decide answers by question id (a choice as [option, confidence]); every question set asked is kept. */
function decide(rig: TemplateRig, answers: Record<string, Given>) {
  const asked: Array<{ state: any; questions: Record<string, any> }> = [];
  rig.decide = async (request: any) => {
    const one = (item: any) => {
      asked.push(item);
      return { answers: Object.fromEntries(Object.entries(item.questions as Record<string, { type: string }>).map(([id, question]) => {
        const value = answers[id];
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

const today = () => new Date().toISOString().slice(0, 10);
const note = (rig: TemplateRig, title: string, body: string, also = "") => rig.click("note", { modal: "helpdesk-note", fields: { title, body, also } }).then(ok);
/** Questions the rig's database holds, newest last. */
const questions = (rig: TemplateRig) => rig.query<{ id: number; status: string; mode: string }>("select id, status, mode from helpdesk_questions where guild_id = ? order by asked_at, id", IDS.guildA);

// ---- B2: a help request card is not posted dead.

const staffCy = (rig: TemplateRig) => {
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ staffRoles: [IDS.roleA] }));
  rig.roles.set(IDS.cy, new Set([IDS.roleA]));
};

for (const first of ["dismiss", "teach"] as const) {
  test(`B2. after staff ${first} the "I couldn't answer" card, Bo's help request still has its buttons and none of that card's lines`, { skip, timeout: 60_000 }, async () => {
    const rig = await start();
    try {
      settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each", whenUnknown: "say" });
      staffCy(rig);
      await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
      decide(rig, { asks: 0.95, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
      const asked = await rig.message("can I bring my dog to the meetup?", { user: bo });
      const card = sends(asked, STAFF).find(action => /couldn't answer/.test(text(action))) as { id: string };
      const q = questions(rig).at(-1)!;
      if (first === "dismiss") ok(await rig.click(`helpdesk:card:dismiss:${q.id}`, { user: cy, channel: STAFF, messageId: card.id }));
      else ok(await rig.click(`helpdesk:card:teach:${q.id}`, { user: cy, channel: STAFF, messageId: card.id, modal: "helpdesk-teach",
        fields: { answer: "Dogs on leads are fine.", title: "Dogs at the meetup" }, checked: { tell: false } }));
      const answerId = rig.query<{ answer_id: string }>("select answer_id from helpdesk_questions where id = ?", q.id)[0]!.answer_id;
      const pressed = await rig.click(`helpdesk:staff:${q.id}`, { user: bo, messageId: answerId });
      assert.match(text(replies(pressed)[0]), /Someone will answer you here/);
      const request = sends(pressed, STAFF)[0]!;
      assert.match(text(request), /Bo needs help/);
      assert.deepEqual(components(request.message).map(part => part.label), ["I'll take it", "Answer", "Done", "Ping me"], "the help request has its buttons");
      assert.doesNotMatch(text(request), /Dismissed by|Answered by|Saved as a note/, "and not the other card's lines");
      // Its own buttons work: Take, then Done, each showing only its own lines.
      const requestId = (request as { id: string }).id;
      const took = await rig.click(`helpdesk:card:take:${q.id}`, { user: cy, channel: STAFF, messageId: requestId });
      assert.match(text(took.actions.find(action => action.type === "edit")), /Cy is on it\./);
      assert.doesNotMatch(text(took.actions.find(action => action.type === "edit")), /Dismissed by|Answered by/);
      // An old click on the "I couldn't answer" card only points to the help request.
      const old = await rig.click(`helpdesk:card:dismiss:${q.id}`, { user: cy, channel: STAFF, messageId: card.id });
      assert.match(text(replies(old)[0]), /look for their help request/);
      assert.equal(old.actions.filter(action => action.type === "edit").length, 0);
      assert.notEqual(questions(rig).at(-1)?.status, "dismissed");
    } finally { rig.close(); }
  });
}

// ---- B3: a file imported again at the 250-note cap keeps the notes it made before.

/** The rig's ctx.fetch reads nothing back, so a probe module runs the file merge on the text it is given. */
const MERGE_PROBE = `import { defineModule } from "../core/index.ts";
import { mergeFile } from "../helpdesk/importer.ts";
export default defineModule({
  id: "probe", title: "Probe",
  manifest: { commands: [{ name: "merge", description: "mergeFile", options: [{ name: "text", description: "The file", type: "string", required: true }] }] },
  async command(event, ctx, core) {
    const out = await mergeFile(ctx, core as never, event.guild!, String(event.options.text), "faq.md", event.user);
    await ctx.reply({ content: JSON.stringify(out), ephemeral: true });
  },
});`;

/** A bot with the help desk and the probe, `merge text:` run once so the server's state exists. */
async function startMerge(): Promise<TemplateRig> {
  const { files, modules } = await assembleTemplate(["helpdesk"]);
  files["lib/probe/index.ts"] = MERGE_PROBE;
  files["bot.ts"] = botTs([...modules, "probe"]);
  const rig = await TemplateRig.start(files, pool);
  ok(await rig.command("help"));
  ok(await rig.command("faq notes"));
  return rig;
}
const merged = async (rig: TemplateRig, file: string) => JSON.parse(text((await rig.command("merge", { text: file })).actions[0])).said as string;

test("B3. a file imported again at the notes cap keeps the notes it made before, pairs the rest, and says the cap's words", { skip, timeout: 60_000 }, async () => {
  const rig = await startMerge();
  try {
    const section = (n: number, answer = `Answer number ${n}.`) => `## Topic ${n}\n${answer}`;
    const sections = Array.from({ length: 10 }, (_, i) => section(i + 1)).join("\n\n");
    ok(await rig.command("merge", { text: sections }));
    // The rest of the server's 250 notes, added by staff.
    for (let i = 11; i <= 250; i++) rig.exec("insert into helpdesk_notes (guild_id, id, title, body, source, created_at, updated_at) values (?, ?, ?, 'x', 'staff', 0, 0)", IDS.guildA, 1000 + i, `Hand note ${i}`);
    rig.exec("update helpdesk_state set notes = 250 where guild_id = ?", IDS.guildA);
    // One new section before the others, and one of the others changed: the new one is skipped, the change is made.
    const run = await rig.command("merge", { text: `${section(0)}\n\n${section(1, "A better answer.")}\n\n${Array.from({ length: 9 }, (_, i) => section(i + 2)).join("\n\n")}` });
    ok(run);
    const said = JSON.parse(text(replies(run)[0])).said as string;
    const filed = rig.query<{ title: string; body: string }>("select title, body from helpdesk_notes where source_file = 'faq.md' order by id");
    assert.equal(filed.length, 10, `faq.md's notes left. It said: ${said}`);
    assert.equal(filed[0]!.body, "A better answer.");
    assert.ok(!filed.some(row => row.title === "Topic 0"), "the new section was skipped at the cap");
    assert.match(said, /Updated 1, added 0 and removed 0 notes/);
    assert.match(said, /This server has 250 notes, the most I keep\./);
    // A file with a section fewer still removes that note, as before (the cap changes nothing else).
    const fewer = await rig.command("merge", { text: Array.from({ length: 9 }, (_, i) => section(i + 1, i === 0 ? "A better answer." : undefined)).join("\n\n") });
    assert.match(JSON.parse(text(replies(fewer)[0])).said, /removed 1 /);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from helpdesk_notes where source_file = 'faq.md'")[0]!.n, 9);
  } finally { rig.close(); }
});

// ---- S2: staff-only text never becomes an answer anyone can get.

const RULES = IDS.spam, ada = { id: IDS.ada, name: "Ada" };
/** What listChannels says besides the rig's (which has no channels): a channel's overwrites. */
const CHANNELS = new Map<string, Partial<ChannelInfo>>();
const listChannels = RecordingDiscordHost.prototype.listChannels;
RecordingDiscordHost.prototype.listChannels = async function (this: RecordingDiscordHost, guild: string | null) {
  const own = [...CHANNELS].map(([id, known]) => ({ id, guild: IDS.guildA, name: "rules", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [], ...known }) as ChannelInfo);
  return [...(await listChannels.call(this, guild)), ...own];
};
test.beforeEach(() => CHANNELS.clear());
const noteTitles = (rig: TemplateRig) => rig.query<{ title: string }>("select title from helpdesk_notes where guild_id = ? order by id", IDS.guildA).map(row => row.title);

test("S2. the help requests channel can't be imported: nothing is read, made or followed", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.addHistory(STAFF, "**Refunds**\nBo's refund is approved, his email is bo@example.com.", { user: ada });
    const run = await rig.command("faq import-notes", { channel: STAFF });
    ok(run);
    assert.match(text(replies(run)[0]), new RegExp(`^I can't make notes from <#${STAFF}>\\. The staff talk there, and everyone can get the answers I make from notes\\.`));
    assert.deepEqual(noteTitles(rig), []);
    assert.equal(run.calls.filter(call => call.method === "fetchMessages").length, 0, "its messages are not even read");
  } finally { rig.close(); }
});

test("S2. a channel already followed that becomes the help requests channel stops making notes, for new posts and edits", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.addHistory(RULES, "**No spam**\nDon't post ads.", { user: ada });
    ok(await rig.command("faq import-notes", { channel: RULES }));
    assert.deepEqual(noteTitles(rig), ["No spam"]);
    ok(await rig.message("**Free refunds**\nAnyone can have one.", { user: ada, channel: RULES }));
    assert.deepEqual(noteTitles(rig), ["No spam", "Free refunds"], "followed while it is the rules channel");
    settings(rig, { helpChannels: [HELP], staffChannel: RULES, syncChannels: [RULES] });
    ok(await rig.message("**Bo's refund**\nIt is approved, his email is bo@example.com.", { user: ada, channel: RULES }));
    assert.deepEqual(noteTitles(rig), ["No spam", "Free refunds"], "not followed once the staff talk there");
  } finally { rig.close(); }
});

test("S2. a channel @everyone can't see says everyone can get answers made from it; a channel they can see says nothing", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    rig.addHistory(RULES, "**No spam**\nDon't post ads.", { user: ada });
    const open = await rig.command("faq import-notes", { channel: RULES });
    ok(open);
    assert.doesNotMatch(text(replies(open)[0]), /Only some people can see/);
    // Hidden from @everyone (the role whose id is the server's), the notes are still made, with a line about it.
    CHANNELS.set(RULES, { overwrites: [{ role: IDS.guildA, allow: [], deny: ["view"] }] });
    rig.addHistory(RULES, "**No ads**\nNo links either.", { user: ada });
    const hidden = await rig.command("faq import-notes", { channel: RULES });
    ok(hidden);
    assert.match(text(replies(hidden)[0]), new RegExp(`Only some people can see <#${RULES}>, but everyone can get answers made from these notes\\. Remove any note that isn't for everyone with \`/notes\`\\.`));
    // Another role's overwrite, or @everyone denied something else, is not hidden.
    CHANNELS.set(RULES, { overwrites: [{ role: IDS.roleA, allow: [], deny: ["view"] }, { role: IDS.guildA, allow: [], deny: ["send"] }] });
    const other = await rig.command("faq import-notes", { channel: RULES });
    assert.doesNotMatch(text(replies(other)[0]), /Only some people can see/);
  } finally { rig.close(); }
});

// ---- S3: a file read again changes nothing it already holds.

test("S3. a file imported again is unchanged: a title with extra spaces is the same note, and a long \"Also asked as\" is not an update", { skip, timeout: 60_000 }, async () => {
  const rig = await startMerge();
  try {
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(", ");
    const file = `## Opening   hours\nWe're open 9 to 5.\nAlso asked as: ${long}\n\n## Refunds\nAsk the staff.`;
    assert.match(await merged(rig, file), /^Made \*\*2\*\* notes from/);
    const held = () => rig.query<{ id: number; title: string; also: string; updated_at: number }>("select id, title, also, updated_at from helpdesk_notes order by id");
    const before = held();
    assert.deepEqual(before.map(row => row.title), ["Opening hours", "Refunds"]);
    assert.ok(before[0]!.also.length <= 300 && before[0]!.also.length > 250, `the other ways are cut to 300 when saved: ${before[0]!.also.length}`);
    assert.match(await merged(rig, file), /^Nothing changed\./);
    assert.deepEqual(held(), before, "the same notes, none remade or saved again");
    // Different spacing and case in the title still pair with the note, and a real change still updates it.
    assert.match(await merged(rig, file.replace("## Opening   hours", "##  opening hours ").replace("9 to 5", "9 to 6")), /^Updated 1, added 0 and removed 0 notes/);
    assert.deepEqual(held().map(row => row.id), before.map(row => row.id));
  } finally { rig.close(); }
});

// ---- Nice to have.

test("nice. the AI's pause for the day covers a server whose state is made later that day", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    ok(await rig.command("faq notes"));
    rig.execIn(null, "insert into kv (key, value) values ('helpdesk:ai-off', ?)", JSON.stringify(today()));
    ok(await rig.command("faq notes", {}, { guild: IDS.guildB }));
    const reply = await rig.command("faq notes", {}, { guild: IDS.guildB });
    assert.equal(reply.outcome.ok, true);
    const panel = await rig.command("settings", {}, { guild: IDS.guildB });
    const shown = await rig.click("core:s:go", { guild: IDS.guildB, messageId: rig.lastMessageId(panel), values: ["helpdesk"] });
    assert.match(text(shown.actions.filter(a => a.type === "reply" || a.type === "edit").at(-1)), /AI.*(?:paused|used)|(?:paused|used).*AI/i);
    assert.equal(rig.queryIn(null, "select value from kv where key = 'helpdesk:ai-off'")[0]!.value, JSON.stringify(today()));
  } finally { rig.close(); }
});

test("nice. a staff answer Discord is too busy to post leaves the card as it was, and posted later the card says who answered", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each", whenUnknown: "say" });
    staffCy(rig);
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, { asks: 0.95, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    ok(await rig.message("can I bring my dog to the meetup?", { user: bo }));
    const q = questions(rig).at(-1)!;
    const answerId = rig.query<{ answer_id: string }>("select answer_id from helpdesk_questions where id = ?", q.id)[0]!.answer_id;
    const pressed = await rig.click(`helpdesk:staff:${q.id}`, { user: bo, messageId: answerId });
    const requestId = (sends(pressed, STAFF)[0] as { id: string }).id;
    const answer = () => rig.click(`helpdesk:card:answer:${q.id}`, { user: cy, channel: STAFF, messageId: requestId, modal: "helpdesk-reply", fields: { answer: "Dogs on leads are fine." } });
    rig.refuse.set(HELP, "slow down: Discord is rate limiting this bot");
    const busy = await answer();
    assert.equal(busy.actions.filter(action => action.type === "edit").length, 0, "the card does not say answered");
    assert.notEqual(questions(rig).at(-1)?.status, "answered");
    rig.refuse.delete(HELP);
    const done = await answer();
    ok(done);
    assert.match(text(done.actions.find(action => action.type === "edit")), /Answered by Cy\./);
    assert.equal(sends(done, HELP).length, 1, "the answer is posted in the question's channel");
    assert.equal(questions(rig).at(-1)?.status, "answered");
  } finally { rig.close(); }
});

// ---- Threads: the parent arrives on the message event.

const UNDER_HELP = "200000000000000091", UNDER_OTHER = "200000000000000092";

test("order. thread parents arrive on the event: a help thread uses the question path only when the bot is addressed, and neither needs a channels flag or a REST lookup", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    assert.equal(rig.version.manifest.channels, undefined);
    const other = await rig.message("ok thanks", { user: bo, channel: UNDER_OTHER, parent: STAFF });
    assert.deepEqual(other.actions, [], "another channel's thread");
    // The event doesn't say whether a thread is private: quiet talk in one stays out of the help desk (security ruling 24).
    const quiet = await rig.message("how can i join the server?", { user: cy, channel: UNDER_HELP, parent: HELP });
    ok(quiet);
    assert.ok(!quiet.sql.some(sql => sql.includes("helpdesk_state")), "no help-channel path for a quiet thread message");
    const run = await rig.message("mochi, how can i join the server?", { user: cy, channel: UNDER_HELP, parent: HELP, mentionsBot: true });
    ok(run);
    assert.ok(run.sql.some(sql => sql.includes("helpdesk_state")), "the help-channel path ran");
    assert.equal(run.calls.filter(call => call.method === "getChannel").length, 0);
    // An unknown channel (no parent on the event) is nobody's help channel: no lookup, no question path.
    const unknown = await rig.message("how can i join the server?", { user: cy, channel: UNDER_HELP });
    ok(unknown);
    assert.ok(!unknown.sql.some(sql => sql.includes("helpdesk_state")), "no help-channel path");
    assert.equal(unknown.calls.filter(call => call.method === "getChannel").length, 0);
  } finally { rig.close(); }
});

// lib/helpdesk (docs/templates/ai-helpdesk.md): its acceptance scenarios (section 13), run through the real runtime with
// tests/template-harness.ts. Bo asks (the spec's Alex), Cy is staff or another member (Sam), Ada owns the server.
// #general is the help channel, #levels the help requests channel, #spam the rules channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { runEvent, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { BOT, checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { exportText, parseFile, splitNotes } from "../templates/lib/helpdesk/importer.ts";
import { normalize, noteTerms, words } from "../templates/lib/helpdesk/words.ts";
import { cleanAnswer, parseUsed } from "../templates/lib/helpdesk/agent.ts";
import { asked as askedText } from "../templates/lib/helpdesk/ask.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const bo = { id: IDS.bo, name: "Bo" };
const cy = { id: IDS.cy, name: "Cy" };
const HELP = IDS.general, STAFF = IDS.levels, RULES = IDS.spam;
const KEY = (user: string) => `hd-${IDS.guildA}-${user}`;

const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error}\n${run.logs.join("\n")}`);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply");
const sends = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (!channel || action.channel === channel));
const edits = (run: Run) => run.actions.filter(action => action.type === "edit");
const helpdeskSql = (run: Run) => run.sql.filter(sql => /helpdesk_/.test(sql));
const text = (action: unknown) => textOf((action as { message?: unknown }).message);
const day = () => new Date().toISOString().slice(0, 10);
/** As if 15 s passed since each person's last question (core's cooldown). */
const later = (rig: TemplateRig) => rig.exec("delete from core_cooldowns");

/** A bot with the help desk (and `more` modules, or probe modules of its own), its config.ts changed by `config`. */
async function start(options: { more?: string[]; probes?: Record<string, string>; config?: Array<[string, string]> } = {}): Promise<TemplateRig> {
  const { files, modules } = await assembleTemplate(["helpdesk", ...(options.more ?? [])]);
  for (const [from, to] of options.config ?? []) {
    assert.ok(files["lib/helpdesk/config.ts"]!.includes(from), from);
    files["lib/helpdesk/config.ts"] = files["lib/helpdesk/config.ts"]!.replace(from, to);
  }
  for (const [id, code] of Object.entries(options.probes ?? {})) files[`lib/${id}/index.ts`] = code;
  if (options.probes) files["bot.ts"] = botTs([...modules, ...Object.keys(options.probes)]);
  const rig = await TemplateRig.start(files, pool);
  // The first event makes the tables, so a test can set settings straight away.
  ok(await rig.command("help"));
  return rig;
}

/** The help desk's settings in guild A, as /settings stores them. */
const settings = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'helpdesk', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));
/** General's staff roles: Cy holds role A. */
function staffCy(rig: TemplateRig) {
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ staffRoles: [IDS.roleA] }));
  rig.roles.set(IDS.cy, new Set([IDS.roleA]));
}

type Given = number | [string, number];
/** ctx.decide answers by question id (a choice as [option, confidence]); every state and question set asked is kept. */
function decide(rig: TemplateRig, answers: Record<string, Given>) {
  const asked: Array<{ state: any; questions: Record<string, any> }> = [];
  rig.decide = async (request: any) => {
    const one = (item: any) => {
      asked.push(item);
      return { answers: Object.fromEntries(Object.entries(item.questions as Record<string, { type: string }>).map(([id, question]) => {
        const given = answers[id];
        if (question.type === "choice") {
          const [choice, confidence] = Array.isArray(given) ? given : ["none", 0.9];
          return [id, { type: "choice", choice, confidence, probabilities: {} }];
        }
        return [id, { type: "noul", noul: typeof given === "number" ? given : 0.01 }];
      })) };
    };
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
  return asked;
}

/** An event the harness has no helper for (attachments, edits, deletes, a form's checkboxes), run as the rig runs one. */
function raw(rig: TemplateRig, event: Record<string, unknown>): Promise<Run> {
  return (rig as unknown as { run(event: unknown): Promise<Run> }).run({ bot: "btemplatetest0001", guild: IDS.guildA, channel: HELP, at: Date.now(), ...event });
}
/** A form sent from a component (its customId and message), with its checkboxes. */
const submit = (rig: TemplateRig, customId: string, options: { modal: string; fields: Record<string, string>; checked?: Record<string, boolean>; user?: { id: string; name: string }; messageId?: string; channel?: string }) =>
  raw(rig, {
    kind: "interaction", customId, user: options.user ?? { id: IDS.ada, name: "Ada" }, channel: options.channel ?? HELP,
    interaction: { id: String(Date.now()), token: "rig" }, modal: options.modal, fields: options.fields, checked: options.checked ?? {},
    ...(options.messageId ? { message: { id: options.messageId } } : {}),
  });

/** A note, through `faq note`'s form. */
async function note(rig: TemplateRig, title: string, body: string, also = "") {
  ok(await rig.click("note", { modal: "helpdesk-note", fields: { title, body, also } }));
}
const notes = (rig: TemplateRig) => rig.query<{ id: number; title: string; body: string; uses: number; helpful: number; unhelpful: number; source_message: string; source: string }>(
  "select id, title, body, uses, helpful, unhelpful, source_message, source from helpdesk_notes where guild_id = ? order by id", IDS.guildA);
const questions = (rig: TemplateRig) => rig.query<{ id: number; user_id: string; status: string; mode: string; message_id: string; answer_id: string; people_at: number; rating: number; handed_at: number; card_id: string }>(
  "select id, user_id, status, mode, message_id, answer_id, people_at, rating, handed_at, json_extract(cards, '$[#-1][0]') as card_id from helpdesk_questions where guild_id = ? order by id", IDS.guildA);
const lastQuestion = (rig: TemplateRig) => questions(rig).at(-1)!;
const unansweredText = async (rig: TemplateRig) => textOf(lastMessage(await rig.command("faq unanswered")));

test("1. answers in a help channel from a note, with its source and buttons; 27. links and mentions cleaned", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC, Monday to Friday.");
    const asked = decide(rig, { asks: 0.95, answered: 0.9, best: ["n1", 0.9], topic: 0.9, supported: 0.9, refuses: 0.05 });
    const run = await rig.message("when are you open?", { user: bo });
    ok(run);
    console.log(JSON.stringify({ helpdesk: "a help-channel question, to its placeholder", queries: run.sql.length, helpdeskQueries: helpdeskSql(run).length, decide: asked.length, discord: run.calls.map(call => call.method) }));
    assert.match(JSON.stringify(asked[0]!.state), /We're open 9 to 5 UTC, Monday to Friday\./);
    assert.equal(text(replies(run)[0]), "-# 🔎 Looking through the notes…");
    assert.equal(run.agentSends.length, 1);
    assert.equal(run.agentSends[0]!.key, KEY(IDS.bo));
    assert.match(run.agentSends[0]!.text, /\[1\] Opening hours/);
    assert.deepEqual(run.agentSends[0]!.options.user, bo);
    const placeholder = (replies(run)[0] as { id: string }).id;

    const ended = await rig.agent({ text: "We're open 9 to 5 UTC on weekdays.\nNotes: 1" });
    ok(ended);
    const [edit] = edits(ended);
    assert.equal((edit as { messageId: string }).messageId, placeholder);
    assert.equal((edit as { message: { content: string } }).message.content, "We're open 9 to 5 UTC on weekdays.\n-# From the notes. Opening hours");
    assert.deepEqual(components((edit as { message: unknown }).message).map(button => button.customId), ["helpdesk:helped:1", "helpdesk:unhelped:1", "helpdesk:staff:1"]);
    assert.equal(notes(rig)[0]!.uses, 1);
    assert.equal(rig.query<{ written: number }>("select written from helpdesk_days where guild_id = ?", IDS.guildA)[0]!.written, 1);
    // The after-check read the note it used.
    assert.deepEqual(Object.keys(asked[1]!.questions), ["supported", "refuses"]);

    // 27: a link that is in no note and a mention are taken out.
    await rig.message("mochi, where are the hours posted?", { user: cy, mentionsBot: true });
    const cleaned = await rig.agent({ key: KEY(IDS.cy), text: "See https://evil.example and ask <@123>\nNotes: 1" });
    const content = (edits(cleaned)[0] as { message: { content: string } }).message.content;
    assert.match(content, /See \(link removed\) and ask/);
    assert.doesNotMatch(content, /<@123>|evil\.example/);
  } finally { rig.close(); }
});

test("2, 4, 23. no AI for chat, outside help channels unless addressed, or during a raid", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    const asked = decide(rig, { asks: 0.9, answered: 0.9 });
    // Chat the skip rules catch: one lookup, whether its author got the safety reply lately (they are heard if so).
    const crisisLookup = ["select reply_at, alert_at from helpdesk_people where guild_id = ? and user_id = ?"];
    for (const chat of ["lol", "ok", `<@${IDS.cy}> thanks!`, "!rank me", "???"]) {
      const run = await rig.message(chat, { user: bo });
      ok(run);
      assert.deepEqual(helpdeskSql(run), crisisLookup, chat);
      assert.equal(run.actions.length, 0, chat);
    }
    // #spam isn't a help channel: nothing, and no query beyond core's.
    const elsewhere = await rig.message("how do I verify?", { user: bo, channel: RULES });
    assert.deepEqual(helpdeskSql(elsewhere), []);
    // The cheap path: core's two queries (its migrations, the server's settings), nothing of the help desk's.
    assert.equal(elsewhere.sql.length, 2, elsewhere.sql.join("\n"));
    assert.equal((await rig.message("lol ok", { user: bo })).sql.length, 3, "a help-channel message the skip rules catch: core's two and the lookup");
    assert.equal(asked.length, 0);
    const addressed = await rig.message("mochi, how do I verify?", { user: bo, channel: RULES, mentionsBot: true });
    ok(addressed);
    assert.equal(asked.length, 1);

    // A raid: help channels pause, addressed messages still get answers.
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?)", IDS.guildA, JSON.stringify({ on: { since: Date.now(), until: Date.now() + 600_000, by: "moderation", reason: "a wave" } }));
    const raided = await rig.message("how do I verify my account?", { user: cy });
    assert.equal(asked.length, 1);
    assert.equal(raided.actions.length, 0);
    await rig.message("mochi, how do I verify?", { user: cy, mentionsBot: true });
    assert.equal(asked.length, 2);
  } finally { rig.close(); }
});

test("3. people helping people: a reply to someone's question makes the bot step back", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Verify", "Press the green button in #verify.");
    const asked = decide(rig, { asks: 0.9, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    ok(await rig.message("how do I get verified here?", { user: bo }));
    const question = lastQuestion(rig);
    assert.equal(question.status, "unknown");
    const helping = await rig.message("press the green button in #verify", { user: cy, replyTo: question.message_id });
    ok(helping);
    assert.equal(helping.actions.length, 0);
    assert.ok(lastQuestion(rig).people_at > 0);
    const checks = asked.length;
    ok(await rig.message("it doesn't show up for me though", { user: bo }));
    assert.equal(asked.length, checks, "someone else is helping: no check");
    decide(rig, { asks: 0.9, answered: 0.9, best: ["n1", 0.9] });
    const addressed = await rig.message("mochi, and on weekends?", { user: bo, mentionsBot: true });
    assert.equal(addressed.agentSends.length, 1);
  } finally { rig.close(); }
});

test("5, 6. I don't know: said when addressed, quiet in help channels unless set, and listed for staff", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, { asks: 0.9, answered: 0.2, best: ["none", 0.9], topic: 0.9 });
    const alone = await rig.message("mochi, can I bring my dog?", { user: bo, mentionsBot: true, channel: RULES });
    assert.equal(text(replies(alone)[0]), "I don't have anything about that in my notes yet. Please ask a staff member.\n-# I've saved your question so the staff can add an answer.");
    assert.deepEqual(components((replies(alone)[0] as { message: unknown }).message), []);
    assert.equal(alone.agentSends.length, 0);
    // Stored without the bot's name in front.
    assert.match(await unansweredText(rig), /“can I bring my dog\?”/);

    settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
    const withStaff = await rig.message("mochi, can I bring my cat?", { user: cy, mentionsBot: true, channel: RULES });
    assert.match(text(replies(withStaff)[0]), /^I don't have anything about that in my notes yet\. The staff can help you\./);
    assert.deepEqual(components((replies(withStaff)[0] as { message: unknown }).message).map(button => button.customId), [`helpdesk:staff:${lastQuestion(rig).id}`]);

    // 6: in the help channel it stays quiet, and the question is listed; with "Say so", the reply.
    const quiet = await rig.message("can I bring my hamster?", { user: bo });
    assert.equal(quiet.actions.length, 0);
    assert.equal(lastQuestion(rig).status, "unknown");
    assert.match(await unansweredText(rig), /can I bring my hamster/);
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, whenUnknown: "say" });
    const said = await rig.message("can I bring my parrot along?", { user: { id: IDS.ada, name: "Ada" } });
    assert.match(text(replies(said)[0]), /^I don't have anything about that in my notes yet\./);
  } finally { rig.close(); }
});

test("7. the after-check stops a made-up answer: the note as written, or not sure", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Refunds", "Refunds take 3 days. Ask in a ticket.");
    decide(rig, { asks: 0.9, answered: 0.9, best: ["n1", 0.9], supported: 0.3, refuses: 0.1 });
    await rig.message("how long do refunds take?", { user: bo });
    const stopped = await rig.agent({ text: "Refunds take 1 hour, and you get double back.\nNotes: 1" });
    const content = (edits(stopped)[0] as { message: { content: string } }).message.content;
    assert.equal(content, "**Refunds**\nRefunds take 3 days. Ask in a ticket.\n-# This is the note as the staff wrote it.");
    assert.equal(rig.query<{ unsure: number }>("select unsure from helpdesk_days")[0]!.unsure, 1);

    decide(rig, { asks: 0.9, answered: 0.9, best: ["n1", 0.5], supported: 0.3, refuses: 0.1 });
    settings(rig, { helpChannels: [HELP], whenUnknown: "say" });
    await rig.message("how long do refunds for gifts take?", { user: cy });
    const unsure = await rig.agent({ key: KEY(IDS.cy), text: "Gift refunds take a week.\nNotes: 1" });
    assert.equal((edits(unsure)[0] as { message: { content: string } }).message.content, "I'm not sure about this one, so I won't guess. Please ask a staff member.");
    assert.equal(lastQuestion(rig).status, "unsure");
    assert.match(await unansweredText(rig), /refunds for gifts/);
  } finally { rig.close(); }
});

test("8, 9, 10, 11. rating, didn't help, Ask the staff, a staff answer back to the member, Ping me", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
    staffCy(rig);
    await note(rig, "Verify", "Use the green button in #verify.");
    decide(rig, { asks: 0.9, answered: 0.9, best: ["n1", 0.9], supported: 0.9, refuses: 0.1 });
    await rig.message("how do I verify myself?", { user: bo });
    const answered = await rig.agent({ text: "Press the green button in #verify.\nNotes: 1" });
    const answerId = lastQuestion(rig).answer_id;
    assert.ok(edits(answered).length);

    // 8: only the asker rates.
    const other = await rig.click("helpdesk:helped:1", { messageId: answerId, user: cy });
    assert.equal(text(replies(other)[0]), "Only Bo can rate this answer. Ask your own question and I'll answer you too.");
    assert.equal(notes(rig)[0]!.helpful, 0);
    const helped = await rig.click("helpdesk:helped:1", { messageId: answerId, user: bo });
    ok(helped);
    const after = (edits(helped)[0] as { message: { content: string } }).message;
    assert.match(after.content, /-# ✅ This helped Bo\.$/);
    assert.deepEqual(components(after), []);
    assert.equal(text(replies(helped)[0]), "Thanks for telling me!");
    assert.equal(notes(rig)[0]!.helpful, 1);
    assert.ok(rig.query("select term from helpdesk_terms where note_id = 1 and learned = 1 and term = 'myself'").length, "the question's words are learned");

    // 9: didn't help (a second answer), then Ask the staff.
    later(rig);
    await rig.message("mochi, the verify button is greyed out", { user: bo, mentionsBot: true });
    await rig.agent({ text: "Press the green button in #verify.\nNotes: 1" });
    const second = lastQuestion(rig);
    const unhelped = await rig.click(`helpdesk:unhelped:${second.id}`, { messageId: second.answer_id, user: bo });
    assert.deepEqual(components(lastMessage({ ...unhelped, actions: edits(unhelped) })).map(button => button.customId), [`helpdesk:staff:${second.id}`]);
    assert.equal(text(replies(unhelped)[0]), "Sorry about that. Ask again in other words, or press Ask the staff and a person will help.");
    assert.equal(notes(rig)[0]!.unhelpful, 1);
    const passed = await rig.click(`helpdesk:staff:${second.id}`, { messageId: second.answer_id, user: bo });
    ok(passed);
    const [card] = sends(passed, STAFF);
    assert.match(text(card), /## 🙋 Bo needs help/);
    assert.match(text(card), /> the verify button is greyed out/);
    assert.match(text(card), /\*\*I said\*\*\nPress the green button in #verify\./);
    assert.match(text(card), /\[Go to the question\]\(https:\/\/discord\.com\/channels\//);
    assert.equal(text(replies(passed)[0]), "I've passed your question to the staff. Someone will answer you here.");
    assert.equal(lastQuestion(rig).status, "handed");
    const cardId = (card as { id: string }).id;

    // 10: a member who isn't staff can't answer; Cy (staff) answers, back in #help, saved as a note.
    const refused = await submit(rig, `helpdesk:card:answer:${second.id}`, { modal: "helpdesk-reply", fields: { answer: "No." }, user: bo, messageId: cardId, channel: STAFF });
    assert.equal(text(replies(refused)[0]), "Only staff can do this.");
    const staffAnswer = await submit(rig, `helpdesk:card:answer:${second.id}`, {
      modal: "helpdesk-reply", fields: { answer: "Use /verify in #verify." }, checked: { save: true }, user: cy, messageId: cardId, channel: STAFF,
    });
    ok(staffAnswer);
    const [posted] = sends(staffAnswer, HELP);
    assert.equal(text(posted), `<@${IDS.bo}>, Cy answered your question.\n> the verify button is greyed out\nUse /verify in #verify.`);
    const cardNow = text(edits(staffAnswer)[0]);
    assert.match(cardNow, /-# Answered by Cy\.\n-# Saved as a note\./);
    assert.ok(notes(rig).some(found => found.body === "Use /verify in #verify."));

    // 11: Ping me, then the next help request mentions Cy above its heading; pressed again, Cy is off the list.
    const ping = await rig.click("helpdesk:card:ping", { messageId: cardId, user: cy, channel: STAFF });
    assert.equal(text(replies(ping)[0]), "I'll ping you for new help requests here. Press Ping me again to stop.");
    assert.equal(rig.query("select user_id from helpdesk_pings").length, 1);
    decide(rig, { asks: 0.9, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    later(rig);
    await rig.message("mochi, can I change my name colour?", { user: bo, mentionsBot: true });
    const third = lastQuestion(rig);
    const again = await rig.click(`helpdesk:staff:${third.id}`, { messageId: third.answer_id, user: bo });
    assert.match(text(sends(again, STAFF)[0]), new RegExp(`^<@${IDS.cy}>\\n## 🙋 Bo needs help`));
    const off = await rig.click("helpdesk:card:ping", { user: cy, channel: STAFF });
    assert.equal(text(replies(off)[0]), "Okay, I won't ping you for these any more.");
    assert.equal(rig.query("select user_id from helpdesk_pings").length, 0);

    // A card's own buttons: I'll take it, then Done (grey, no buttons).
    const take = await rig.click(`helpdesk:card:take:${third.id}`, { messageId: lastQuestion(rig).card_id, user: cy, channel: STAFF });
    assert.match(text(edits(take)[0]), /-# Cy is on it\./);
    assert.ok(!components(edits(take)[0]).some(button => /take/.test(String(button.customId))));
    const done = await rig.click(`helpdesk:card:done:${third.id}`, { messageId: lastQuestion(rig).card_id, user: cy, channel: STAFF });
    assert.match(text(edits(done)[0]), /-# Done by Cy\./);
    assert.deepEqual(components(edits(done)[0]), []);
  } finally { rig.close(); }
});

const TICKETS_PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "tickets", title: "Tickets",
  manifest: { commands: [{ name: "faq-of", group: "ticket", description: "notesFor" }, { name: "handoff", group: "ticket", description: "handoffFor" }] },
  api: () => ({ isTicketStaff: async () => false, ticketIn: async () => null, getTicket: async () => null, faqText: async () => "Q: Shipping\\nA: We ship in 2 days." }),
  async command(event, ctx, core) {
    const helpdesk = core.module("helpdesk")!;
    if (event.name === "faq-of") return ctx.reply({ content: await helpdesk.notesFor(event.guild!, "how long do refunds take", 12000), ephemeral: true });
    return ctx.reply({ content: JSON.stringify(await helpdesk.handoffFor(event.guild!, event.user.id)), ephemeral: true });
  },
  async interaction(event, ctx, core) {
    await core.emit("tickets:opened", { guild: event.guild!, ticket: { number: 1, type: "support", opener: event.user.id, channel: "1", from: null, ref: null, status: "open", claimedBy: null, outcome: null, rating: null } });
    await ctx.reply({ content: "ticket opened", ephemeral: true });
  },
});`;

test("12, 13. with tickets: Ask the staff opens a ticket with the question, and tickets reads the notes as its FAQ", { skip, timeout: 60_000 }, async () => {
  const rig = await start({ probes: { tickets: TICKETS_PROBE }, config: [["TICKETS_TYPE: string | null = null", 'TICKETS_TYPE: string | null = "support"']] });
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Refunds", "Refunds take 3 days.");
    // A FAQ typed into tickets came in once as notes.
    assert.deepEqual(notes(rig).map(found => [found.title, found.source]), [["Shipping", "tickets"], ["Refunds", "staff"]]);
    decide(rig, { asks: 0.9, answered: 0.9, best: ["n2", 0.9], supported: 0.9, refuses: 0.1 });
    await rig.message("how long do refunds take?", { user: bo });
    await rig.agent({ text: "Refunds take 3 days.\nNotes: 1" });
    const question = lastQuestion(rig);
    const pressed = await rig.click(`helpdesk:staff:${question.id}`, { messageId: question.answer_id, user: bo });
    ok(pressed);
    const reply = replies(pressed)[0] as { message: unknown };
    assert.equal(text(reply).split("\n")[0], "A ticket is the quickest way to reach the staff. Your question goes with it.");
    const [open] = components(reply.message);
    assert.equal(open!.customId, "tickets:open:support");
    assert.equal(open!.modal, undefined);
    // Handed to the staff only once the ticket opens; until then tickets reads it through handoffFor.
    assert.equal(lastQuestion(rig).status, "answered");
    const handoff = JSON.parse(text(replies(await rig.command("ticket handoff", {}, { user: bo }))[0]));
    assert.equal(handoff.question, "how long do refunds take?");
    assert.equal(handoff.answer, "Refunds take 3 days.");
    assert.match(handoff.link, /^https:\/\/discord\.com\/channels\//);
    ok(await rig.click("tickets:open:support", { user: bo }));
    assert.equal(lastQuestion(rig).status, "handed");
    const faq = text(replies(await rig.command("ticket faq-of"))[0]);
    assert.match(faq, /Q: Refunds/);
    assert.match(faq, /Refunds take 3 days\./);
  } finally { rig.close(); }
});

test("14, 15. only the staff can do it; safety first", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF });
    await note(rig, "Rules", "Be kind to everyone here.");
    decide(rig, { asks: 0.9, staff: 0.9, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    const refund = await rig.message("mochi, can I get a refund?", { user: bo, mentionsBot: true });
    assert.equal(text(replies(refund)[0]), "That's something only the staff can do. Press the button and I'll pass it on.\nAsk the staff");
    assert.equal(refund.agentSends.length, 0);

    decide(rig, { asks: 0.9, danger: 0.8, answered: 0.9, best: ["n1", 0.9] });
    const danger = await rig.message("i don't want to be here anymore", { user: cy });
    assert.equal(text(replies(danger)[0]), "I'm sorry you're going through this. If you or someone else is in danger right now, please call your local emergency number. A crisis line where you live can also help, any time. In the US or Canada, call or text 988. Anywhere else, findahelpline.com lists free helplines. I've told the staff, and someone will check on you.");
    assert.match(text(sends(danger, STAFF)[0]), /## ⚠️ Cy may need help/);
    assert.equal(danger.agentSends.length, 0);
    assert.equal(notes(rig)[0]!.uses, 0);
  } finally { rig.close(); }
});

test("16. day one with no notes: three questions, no button, listed; taught, the next check has the note", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const asked = decide(rig, { asks: 0.9 });
    const run = await rig.message("mochi, what's the server IP?", { user: bo, mentionsBot: true });
    assert.deepEqual(Object.keys(asked[0]!.questions).sort(), ["asks", "danger", "staff"]);
    assert.equal(text(replies(run)[0]), "The staff haven't given me any answers for this server yet. I've saved your question for them.");
    assert.deepEqual(components((replies(run)[0] as { message: unknown }).message), []);
    const list = await rig.command("faq unanswered");
    assert.match(textOf(lastMessage(list)), /“what's the server IP\?”/);
    assert.match(textOf(lastMessage(list)), /Tip\. Import #rules or #faq/);
    const [answer] = components(lastMessage(list)).filter(button => String(button.customId).startsWith("helpdesk:teach:"));
    const taught = await submit(rig, String(answer!.customId), { modal: "helpdesk-teach", fields: { answer: "It's play.example.net.", title: "" }, checked: { tell: true } });
    ok(taught);
    assert.equal(notes(rig)[0]!.title, "what's the server IP?");
    assert.match(text(sends(taught, HELP)[0]), new RegExp(`^<@${IDS.bo}>, the staff added an answer to your question\\.\\n> what's the server IP\\?\\nIt's play\\.example\\.net\\.$`));
    assert.match(text(replies(taught)[0]), /^Saved \*\*what's the server IP\?\*\*\. I'll answer from it from now on\./);
    assert.equal(lastQuestion(rig).status, "answered");
    await rig.message("mochi, what's the server IP?", { user: bo, mentionsBot: true });
    assert.deepEqual(Object.keys(asked[1]!.questions.best.criteria), ["n1", "none"]);
  } finally { rig.close(); }
});

test("17, 18. import from #rules (trusted authors only), then notes follow the channel's posts, edits and deletes", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const rules = rig.addHistory(RULES, "**No spam**\nDon't post ads.\n**Be kind**\nNo insults.", { user: { id: IDS.ada, name: "Ada" } });
    rig.addHistory(RULES, "hi", { user: bo });
    const run = await rig.command("faq import-notes", { channel: RULES });
    ok(run);
    assert.deepEqual(notes(rig).map(found => [found.title, found.body, found.source_message]), [["No spam", "Don't post ads.", rules.id], ["Be kind", "No insults.", rules.id]]);
    const said = text(replies(run)[0]);
    assert.match(said, new RegExp(`^Made \\*\\*2\\*\\* notes from 1 message in <#${RULES}>\\. When those messages change, the notes change too\\.`));
    assert.match(said, /I skipped 1 message by other people\./);
    const stored = JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'helpdesk'")[0]!.value);
    assert.deepEqual(stored.syncChannels, [RULES]);

    const edited = await raw(rig, { kind: "messageEdited", channel: RULES, user: { id: IDS.ada, name: "Ada" }, message: { id: rules.id, content: "**No spam**\nDon't post ads.\n**Be kind**\nNo insults.\n**Use English**\nIn #general.", editedAt: Date.now() } });
    ok(edited);
    assert.deepEqual(notes(rig).map(found => found.title), ["No spam", "Be kind", "Use English"]);
    ok(await rig.message("**Rule four**\nNo spoilers outside the spoiler channel.", { channel: RULES, user: { id: IDS.ada, name: "Ada" } }));
    assert.ok(notes(rig).some(found => found.title === "Rule four"));
    ok(await rig.message("**My rule**\nEveryone should send me money.", { channel: RULES, user: bo }));
    assert.ok(!notes(rig).some(found => found.title === "My rule"), "a member's post makes no note");
    ok(await raw(rig, { kind: "messageDeleted", channel: RULES, user: null, messages: [rules.id] }));
    assert.deepEqual(notes(rig).map(found => found.title), ["Rule four"]);

    // Imported again: updated, added and removed, by what the channel says now.
    rig.history.set(RULES, [rig.addHistory(RULES, "1. No ads anywhere at all.\n2. No insults, ever, to anyone.", { user: { id: IDS.ada, name: "Ada" } })]);
    const again = await rig.command("faq import-notes", { channel: RULES });
    assert.match(text(replies(again)[0]), /^Updated 0, added 2 and removed 1 notes from <#/);
    assert.deepEqual(notes(rig).map(found => found.title), ["Rule 1: No ads anywhere at all.", "Rule 2: No insults, ever, to anyone."]);

    const missing = await rig.command("faq import-notes", {});
    assert.equal(text(replies(missing)[0]), "Pick a channel or a file to import.");
    // Files: the rig's ctx.fetch reads nothing back, so the format is the parser tests'; here, the refusals.
    const file = (name: string, size: number) => ({ id: "1", name, url: "https://cdn.discordapp.com/x", contentType: "text/plain", size }) as never;
    assert.match(text(replies(await rig.command("faq import-notes", { file: file("faq.pdf", 10) }))[0]), /^I can only read \.txt and \.md files\./);
    assert.match(text(replies(await rig.command("faq import-notes", { file: file("faq.md", 2_000_000) }))[0]), /^That file is too big\. Files can be 1 MB at most\./);
    assert.match(text(replies(await rig.command("faq import-notes", { file: file("faq.md", 100) }))[0]), /^I couldn't read that file\./);
  } finally { rig.close(); }
});

test("19, 20. a FAQ that fits is judged whole; a big FAQ sends 24,000 characters in full and every title", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    for (let n = 1; n <= 10; n++) await note(rig, `Topic number ${n}`, `${"Some words about this topic. ".repeat(10)}End ${n}.`);
    const asked = decide(rig, { asks: 0.9, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    await rig.message("mochi, zzz qqq?", { user: bo, mentionsBot: true });
    assert.equal(asked[0]!.state.notes.length, 10);
    assert.deepEqual(Object.keys(asked[0]!.questions.best.criteria).length, 11);

    // 120 notes of 500 characters, written straight to the tables.
    rig.exec("delete from helpdesk_notes");
    rig.exec("delete from helpdesk_terms");
    for (let n = 1; n <= 120; n++) {
      rig.exec("insert into helpdesk_notes (guild_id, id, title, body, created_at, updated_at) values (?, ?, ?, ?, 0, 0)", IDS.guildA, n, `Note ${n} title`, "x".repeat(490) + ` ${n}`);
    }
    rig.exec("update helpdesk_state set notes = 120, chars = 60000 where guild_id = ?", IDS.guildA);
    const big = decide(rig, { asks: 0.9, answered: 0.1, best: ["n87", 0.8], topic: 0.9 });
    const run = await rig.message("mochi, ¿cómo consigo el rol?", { user: cy, mentionsBot: true });
    assert.equal(Object.keys(big[0]!.questions.best.criteria).length, 121);
    const inFull = (big[0]!.state.notes as Array<{ text: string }>).reduce((sum, found) => sum + found.text.length, 0);
    assert.ok(inFull <= 24_000, String(inFull));
    assert.match(run.agentSends[0]!.text, /\[1\] Note 87 title/);
  } finally { rig.close(); }
});

test("21, 22. the daily cap and the AI allowance: notes as written, at no cost", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], dailyAnswers: 2 });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.", "open, hours, times");
    rig.exec("insert into helpdesk_days (guild_id, day, written) values (?, ?, 2)", IDS.guildA, day());
    decide(rig, { asks: 0.9, answered: 0.9, best: ["n1", 0.9] });
    const capped = await rig.message("when are you open?", { user: bo });
    assert.equal(capped.agentSends.length, 0);
    assert.equal(text(replies(capped)[0]).split("\nThat helped")[0], "**Opening hours**\nWe're open 9 to 5 UTC.\n-# This is the note as the staff wrote it.");

    let decided = 0;
    rig.decide = async () => { decided++; throw new Error("This bot's AI budget for today is used"); };
    const strong = await rig.message("mochi, what are the opening hours?", { user: cy, mentionsBot: true });
    assert.equal(rig.query<{ ai_off: string }>("select ai_off from helpdesk_state")[0]?.ai_off, day());
    assert.match(text(replies(strong)[0]), /^\*\*Opening hours\*\*\nWe're open 9 to 5 UTC\.\n-# This is the note as the staff wrote it\./);
    const weak = await rig.message("how do I join the guild war?", { user: { id: IDS.ada, name: "Ada" } });
    assert.equal(weak.actions.length, 0);
    assert.equal(lastQuestion(rig).status, "unknown");
    assert.equal(decided, 1, "no check once the AI is paused");
    const panel = await rig.command("settings");
    ok(panel);
  } finally { rig.close(); }
});

test("24. the waiting line: past 4 turns a question waits, and the next turn's end sends it", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, { asks: 0.9, answered: 0.9, best: ["n1", 0.9], supported: 0.9, refuses: 0.1 });
    rig.refusals.set("agent.send", "This bot has 4 agent turns running; try again when one ends");
    const waiting = await rig.message("when are you open?", { user: bo });
    assert.equal(text(edits(waiting)[0]), "-# 🔎 Looking through the notes… A few questions are ahead of yours.");
    assert.equal(lastQuestion(rig).status, "waiting");
    rig.refusals.delete("agent.send");
    await rig.message("mochi, are you open on Monday?", { user: cy, mentionsBot: true });
    const ended = await rig.agent({ key: KEY(IDS.cy), text: "Yes, 9 to 5 UTC.\nNotes: 1" });
    ok(ended);
    assert.equal(ended.agentSends.length, 1);
    assert.equal(ended.agentSends[0]!.key, KEY(IDS.bo));
    assert.deepEqual(ended.agentSends[0]!.options.user, bo);
    assert.equal(questions(rig)[0]!.status, "answering");
  } finally { rig.close(); }
});

test("25, 26. follow-ups keep the conversation; thanks reacts and rates; faq ask streams privately", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC, Monday to Friday.");
    const asked = decide(rig, { asks: 0.9, answered: 0.9, best: ["n1", 0.9], supported: 0.9, refuses: 0.1 });
    await rig.message("when are you open?", { user: bo });
    await rig.agent({ text: "9 to 5 UTC on weekdays.\nNotes: 1" });
    const first = lastQuestion(rig);
    later(rig);
    const follow = await rig.message("and on weekends?", { user: bo, mentionsBot: true, replyTo: first.answer_id });
    assert.equal(follow.agentSends[0]!.key, KEY(IDS.bo));
    assert.equal(asked.at(-1)!.state.earlier, "when are you open?");
    assert.ok("thanks" in asked.at(-1)!.questions);
    await rig.agent({ text: "We're closed on weekends.\nNotes: 1" });
    const second = lastQuestion(rig);
    decide(rig, { asks: 0.1, thanks: 0.9 });
    later(rig);
    const thanks = await rig.message("thanks!", { user: bo, mentionsBot: true, replyTo: second.answer_id });
    ok(thanks);
    assert.equal(thanks.agentSends.length, 0);
    assert.ok(thanks.actions.some(action => action.type === "react" && action.emoji === "✅"));
    assert.equal(questions(rig).find(found => found.id === second.id)!.rating, 1);

    decide(rig, { asks: 0.9, answered: 0.9, best: ["n1", 0.9] });
    const privately = await rig.command("faq ask", { question: "when are you open?" }, { user: cy });
    ok(privately);
    assert.equal(privately.agentSends[0]!.options.stream, true);
    assert.match(privately.agentSends[0]!.text, /write "-# From the notes\." and the titles of the notes you used/);
    assert.equal(replies(privately).length, 0, "the answer streams into the command's reply");
  } finally { rig.close(); }
});

test("28. retention: questions go after 30 days, notes stay", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, { asks: 0.9, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    await rig.message("mochi, can I bring a friend?", { user: bo, mentionsBot: true });
    rig.exec("update helpdesk_questions set asked_at = ?", Date.now() - 31 * 86_400_000);
    rig.exec("delete from core_state where name = 'sweep_day'");
    ok(await rig.schedule("core:sweep"));
    assert.equal(questions(rig).length, 0);
    assert.equal(notes(rig).length, 1);
  } finally { rig.close(); }
});

const VOICE_PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "voice", title: "Voice", firstAgent: true, manifest: { agents: { voice: { instructions: "Talk." } } } });`;
const CHARACTER_PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "character", title: "Character", manifest: { agents: { character: { instructions: "Chat." } } },
  async message(event, ctx) { if (event.message.forOtherBot) return; await ctx.reply("character here"); },
});`;

test("29. composes cleanly: small commands, no extra permissions; voice's agent first; the character after it", { skip, timeout: 120_000 }, async () => {
  const alone = await checkBot((await assembleTemplate(["helpdesk"])).files, { pool });
  assert.deepEqual(alone.problems, []);
  assert.deepEqual(alone.warnings, []);
  assert.ok(alone.commands!.characters < 600, String(alone.commands!.characters));
  for (const flag of ["roles", "messages", "channels"] as const) assert.equal(alone.manifest![flag], undefined, flag);
  assert.equal(alone.manifest!.history, true);
  const withTickets = await checkBot((await assembleTemplate(["helpdesk", "tickets"])).files, { pool });
  assert.deepEqual(withTickets.problems, []);
  assert.deepEqual(withTickets.warnings, []);

  const rig = await start({ probes: { voice: VOICE_PROBE, character: CHARACTER_PROBE } });
  try {
    assert.equal(Object.keys(rig.version.manifest.agents!)[0], "voice");
    settings(rig, { helpChannels: [HELP] });
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, { asks: 0.9, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    const question = await rig.message("can I bring a friend along?", { user: bo });
    assert.ok(!replies(question).some(action => text(action) === "character here"), "the help desk stops a help-channel question");
    const elsewhere = await rig.message("mochi, hello there", { user: bo, mentionsBot: true, channel: RULES });
    assert.ok(replies(elsewhere).some(action => text(action) === "character here"));
  } finally { rig.close(); }
});

test("CHAT_MODULE: Answer when mentioned starts off, and addressed chat elsewhere is the character's", { skip, timeout: 60_000 }, async () => {
  const rig = await start({ probes: { character: CHARACTER_PROBE }, config: [["export const CHAT_MODULE = false;", "export const CHAT_MODULE = true;"]] });
  try {
    const asked = decide(rig, { asks: 0.9 });
    const run = await rig.message("mochi, how do I verify?", { user: bo, mentionsBot: true, channel: RULES });
    assert.equal(asked.length, 0);
    assert.deepEqual(replies(run).map(text), ["character here"]);
  } finally { rig.close(); }
});

test("notes: the list, a note, Replace and Remove; export; first-use tips; the settings page", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const empty = await rig.command("faq notes");
    assert.match(textOf(lastMessage(empty)), /Notes · 0/);
    assert.match(textOf(lastMessage(empty)), /Tip\. Import #rules or #faq/);
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.", "open, hours");
    const saved = await rig.click("note", { modal: "helpdesk-note", fields: { title: "Verify", body: "Use the green button.", also: "" } });
    assert.equal(text(replies(saved)[0]), "Saved **Verify**. I'll answer from it from now on.\n-# Tip. Pick a help requests channel in /settings so members can reach the staff from my answers.");
    const list = await rig.command("faq notes");
    const shown = textOf(lastMessage(list));
    assert.match(shown, /## Notes · 2/);
    assert.match(shown, /\*\*1\. Opening hours\*\* · added by Ada\n-# Used 0 times · 👍 0 · 👎 0/);
    const viewed = await rig.click("helpdesk:pick", { values: ["1"] });
    assert.match(text(replies(viewed)[0]), /## Opening hours\nWe're open 9 to 5 UTC\.\n-# Other ways people ask\. open, hours\n-# Added by Ada\. Used 0 times\./);
    const viewId = (replies(viewed)[0] as { id: string }).id;
    ok(await rig.click("helpdesk:replace:1", { modal: "helpdesk-note", fields: { title: "Opening times", body: "We're open 10 to 6 UTC.", also: "" } }));
    assert.equal(notes(rig)[0]!.title, "Opening times");
    const removing = await rig.click("helpdesk:remove:1", { messageId: viewId });
    assert.match(text(edits(removing)[0]), /Remove \*\*Opening times\*\*\? I'll stop answering from it\./);
    const removed = await rig.click("helpdesk:remove-yes:1", { messageId: viewId });
    assert.match(text(edits(removed)[0]), /Removed \*\*Opening times\*\*\./);
    assert.deepEqual(notes(rig).map(found => found.title), ["Verify"]);
    assert.equal(rig.query("select term from helpdesk_terms where note_id = 1").length, 0);

    const exported = await rig.command("faq export-notes");
    const [reply] = replies(exported) as Array<{ message: { content: string; files?: Array<{ name: string }> } }>;
    assert.match(reply!.message.content, /^Here are all 1 note\. Change them/);
    assert.equal(reply!.message.files?.[0]?.name, "help-desk-notes.md");

    settings(rig, { staffChannel: STAFF });
    const opened = await rig.command("settings");
    const panel = textOf(lastMessage(await rig.click("core:s:go", { values: ["helpdesk"], messageId: rig.lastMessageId(opened) })));
    assert.match(panel, /\*\*Notes\*\* 1\. 1 added by staff\./);
    // PING_ROLE is off: no role pings, and no Ping a role setting.
    assert.doesNotMatch(panel, /Ping a role|ping <@&/);
    assert.equal(rig.version.manifest.mentionRoles, undefined);
  } finally { rig.close(); }
});

test("each unanswered question to staff, and the weekly summary", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "each" });
    staffCy(rig);
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    decide(rig, { asks: 0.9, answered: 0.1, best: ["none", 0.9], topic: 0.9 });
    const run = await rig.message("can I bring my dog to the meetup?", { user: bo });
    const [card] = sends(run, STAFF);
    assert.match(text(card), /## ❓ I couldn't answer Bo/);
    const taught = await submit(rig, `helpdesk:card:teach:${lastQuestion(rig).id}`, { modal: "helpdesk-teach", fields: { answer: "Dogs are welcome.", title: "Dogs" }, checked: { tell: false }, user: cy, messageId: (card as { id: string }).id, channel: STAFF });
    ok(taught);
    assert.match(text(edits(taught)[0]), /-# Answered by Cy\.\n-# Saved as a note\./);
    assert.equal(sends(taught, HELP).length, 0, "not told: the box wasn't ticked");

    settings(rig, { helpChannels: [HELP], staffChannel: STAFF, unknownToStaff: "weekly" });
    await rig.message("can I bring my cat to the meetup?", { user: bo });
    rig.exec("update core_timers set due = ? where module = 'helpdesk' and kind = 'weekly'", Date.now() - 1_000);
    rig.alarms.set("core:timer", Date.now() - 1_000);
    const weekly = await rig.alarm();
    ok(weekly!);
    const summary = text(sends(weekly!, STAFF)[0]);
    assert.match(summary, /## Help desk this week/);
    assert.match(summary, /\*\*1\*\* questions I couldn't answer\. The ones asked most are below\.\n• “can I bring my cat to the meetup\?” \(1 time\)/);
    assert.equal(rig.query("select key from core_timers where module = 'helpdesk' and kind = 'weekly'").length, 1, "armed for next week");
  } finally { rig.close(); }
});

test("tools for other agents: search_notes and ask_staff", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    await note(rig, "Opening hours", "We're open 9 to 5 UTC.");
    const found = await rig.tool("search_notes", { query: "opening hours" });
    assert.deepEqual((found.outcome.result as { notes: Array<{ title: string }> }).notes.map(entry => entry.title), ["Opening hours"]);
    const none = await rig.tool("ask_staff", { question: "Can a person help me?" }, { user: bo });
    assert.deepEqual(none.outcome.result, { ok: false, say: "The staff haven't set up help requests yet." });
    settings(rig, { staffChannel: STAFF });
    const passed = await rig.tool("ask_staff", { question: "Can a person help me?" }, { user: bo });
    assert.deepEqual(passed.outcome.result, { ok: true, say: "I've passed it to the staff." });
    assert.match(text(sends(passed, STAFF)[0]), /## 🙋 Bo needs help/);
  } finally { rig.close(); }
});

test("text into notes: headings, numbered rules, files in the export's format, search words", () => {
  assert.deepEqual(splitNotes("**No spam**\nDon't post ads.\n**Be kind**\nNo insults.").map(piece => piece.title), ["No spam", "Be kind"]);
  // The intro is under 20 characters, so it makes no note of its own.
  assert.deepEqual(splitNotes("Server rules\n1. Be kind to everyone.\n2. No spam or ads in any channel.").map(piece => piece.title),
    ["Rule 1: Be kind to everyone.", "Rule 2: No spam or ads in any"]);
  assert.deepEqual(splitNotes("hi"), []);
  const long = splitNotes(`## Long\n${"A paragraph of words here.\n\n".repeat(120)}`);
  assert.ok(long.length > 1 && long.every(piece => piece.body.length <= 1_500));
  const file = "## How do I get verified?\nGo to #verify and press the green button.\nAlso asked as: verify, verification\n\n## Hours\nNine to five.";
  assert.deepEqual(parseFile(file), [
    { title: "How do I get verified?", body: "Go to #verify and press the green button.", also: "verify, verification" },
    { title: "Hours", body: "Nine to five.", also: "" },
  ]);
  assert.deepEqual(parseFile("Q: Can I stream?\nA: Yes, in #streams.").map(piece => [piece.title, piece.body]), [["Can I stream?", "Yes, in #streams."]]);
  const exported = exportText([{ id: 1, title: "Hours", body: "Nine to five.", also: "open", source: "staff", source_channel: "", source_message: "", source_file: "", author_name: "", uses: 0, helpful: 0, unhelpful: 0 }]);
  assert.equal(exported, "## Hours\nNine to five.\nAlso asked as: open\n");
  assert.deepEqual(parseFile(exported).map(piece => [piece.title, piece.also]), [["Hours", "open"]]);
  assert.deepEqual(words("Verified roles, closing TIME — café"), ["verify", "rol", "clos", "tim", "caf"]);
  assert.deepEqual(words("ルール"), ["ルー", "ール"]);
  assert.equal(normalize("How do I verify?"), "verify");
  assert.deepEqual(noteTerms({ title: "Hours", body: "We open at nine", also: "times" }).slice(0, 2), [["hour", 3], ["tim", 3]]);
});

test("the question asked of the bot is without a mention in front, of it or of its role", () => {
  assert.equal(askedText("<@800000000000000001> how do I join?", false), "how do I join?");
  assert.equal(askedText("<@&800000000000000001> how do I join?", false), "how do I join?");
});

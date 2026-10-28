// The tickets template (templates/lib/tickets/): it checks clean, and its main paths run through the real runtime as a
// preview runs a bot (tests/template-harness.ts): the panel, opening with and without a form, the cap, claim, close,
// the transcript, threads and channels, servers apart. Composed with welcome and leveling: tests/templates-welcome.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { FetchedMessage } from "../src/types.ts";
import { checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const LOG = "200000000000000021";
const CATEGORY = "200000000000000031";
const bo = { id: IDS.bo, name: "Bo" }, cy = { id: IDS.cy, name: "Cy" };

const setTickets = (rig: TemplateRig, guild: string, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'tickets', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
const sends = (run: Run, channel?: string) => run.calls.filter(call => call.method === "send" && (channel === undefined || call.args[0] === channel));
const notes = (run: Run) => run.actions.flatMap(action => (action.type === "discord" ? [action.note] : []));
const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
/** The id of the run's first message sent to `channel`. */
function sentId(run: Run, channel: string): string {
  const sent = run.actions.find(action => action.type === "send" && action.channel === channel);
  assert.ok(sent?.type === "send", `nothing sent to ${channel}`);
  return sent.id;
}
const ticketRow = (rig: TemplateRig, guild: string, number: number) =>
  rig.query<{ type: string; opener_id: string; channel_id: string; message_id: string; status: string; claimed_by: string; kind: string; members: string }>(
    "select type, opener_id, channel_id, message_id, status, claimed_by, kind, members from tickets_tickets where guild_id = ? and number = ?", guild, number)[0];

test("tickets checks clean: no problems, no warnings; sizes and times", { skip, timeout: 60_000 }, async () => {
  const { files, problems } = await assembleTemplate(["tickets"]);
  assert.deepEqual(problems, []);
  const checked = await checkBot(files, { pool });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.warnings, []);
  const budget = checked.commands!;
  assert.ok(budget.characters <= 1_000, JSON.stringify(budget));
  console.log(JSON.stringify({ template: "tickets", files: Object.keys(files).length, sourceBytes: checked.sourceBytes, bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: { total: budget.total, top: budget.top, characters: budget.characters }, handlers: checked.handlers }));
});

/** A ticket's thread or channel, made by the run: its id. */
function madeChannel(run: Run): string {
  const made = run.actions.find(action => action.type === "discord" && /^Made a private (thread|channel)/.test(action.note));
  assert.ok(made && made.type === "discord" && made.id, `nothing made: ${notes(run).join(" | ")} ${textOf(lastMessage(run))}`);
  return made.id;
}

/** `count` messages in a ticket, oldest first, as fetchMessages reads them back. */
function history(count: number, from = 700000000000000000n): FetchedMessage[] {
  return Array.from({ length: count }, (_, n) => ({
    id: String(from + BigInt(n)), content: `message ${n + 1}`, at: Date.UTC(2026, 9, 28, 12, 0, n),
    author: { id: n % 2 ? IDS.bo : IDS.cy, name: n % 2 ? "Bo" : "Cy", avatar: "", bot: false },
  }));
}

test("tickets: a panel of buttons; opening with and without a form, a private thread with Claim and Close, staff alerted; the cap; servers apart", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    // Before anything is set: the panel posts, and says what to set.
    const panel = await rig.command("panel");
    ok(panel);
    assert.equal(sends(panel, IDS.general).length, 1);
    assert.match(textOf(lastMessage(panel)), /Posted the ticket panel in <#200000000000000001>\. Set ticket staff roles .* and a log channel/);
    const posted = sends(panel)[0]!.args[1];
    assert.match(textOf(posted), /Need help\?[\s\S]*🛟 \*\*Support\*\*: Help with anything/);
    assert.deepEqual(components(posted).map(button => [button.customId, button.modal ?? null]),
      [["tickets:open:support", null], ["tickets:open:report", "tickets-report"], ["tickets:open:appeal", "tickets-appeal"]]);
    assert.deepEqual(Object.keys(rig.version.manifest.modals ?? {}).filter(name => name.startsWith("tickets-")).sort(), ["tickets-appeal", "tickets-report"]);
    const panelId = sentId(panel, IDS.general);

    setTickets(rig, IDS.guildA, { staffRoles: [IDS.roleA], logChannel: LOG });
    // Without a form: a private thread for Cy in the panel's channel, its first message, the staff's alert, a private answer.
    const opened = await rig.click("tickets:open:support", { messageId: panelId, user: cy });
    ok(opened);
    const thread = madeChannel(opened);
    assert.match(notes(opened)[0]!, /Made a private thread “support-1” in .* for Cy/);
    const [first] = sends(opened, thread);
    assert.match(textOf(first!.args[1]), /Support ticket #1[\s\S]*Thanks for opening a ticket, <@300000000000000003>[\s\S]*Staff: <@&400000000000000001>/);
    assert.deepEqual(components(first!.args[1]).map(button => button.customId), ["tickets:claim:1", "tickets:close:1"]);
    const alert = sends(opened, LOG)[0]!.args[1];
    assert.match(textOf(alert), /New 🛟 Support ticket #1[\s\S]*\*\*Cy\*\* opened <#\d+>/);
    assert.deepEqual(components(alert).map(button => button.customId), ["tickets:join:1"]);
    const answer = opened.actions.at(-1)!;
    assert.ok(answer.type === "reply" && answer.message.ephemeral);
    assert.match(textOf(lastMessage(opened)), new RegExp(`Your ticket is open: <#${thread}>`));
    assert.deepEqual(ticketRow(rig, IDS.guildA, 1), {
      type: "support", opener_id: IDS.cy, channel_id: thread, message_id: sentId(opened, thread), status: "open", claimed_by: "", kind: "thread", members: JSON.stringify([IDS.cy]),
    });

    // The cap: one open Support ticket each; another type is fine.
    const again = await rig.click("tickets:open:support", { messageId: panelId, user: cy });
    assert.match(textOf(lastMessage(again)), new RegExp(`You have a Support ticket open already: <#${thread}>`));
    assert.deepEqual(notes(again), [], "nothing made");
    // With a form: its answers on the first message, a mention typed in one not pinging anyone.
    const reported = await rig.click("tickets:open:report", { messageId: panelId, user: cy, modal: "tickets-report", fields: { who: "Mallory", what: "Spam links, ask <@300000000000000002>" } });
    ok(reported);
    assert.match(notes(reported)[0]!, /“report-2”/);
    const reportText = textOf(sends(reported, madeChannel(reported))[0]!.args[1]);
    assert.match(reportText, /\*\*Who or what are you reporting\?\*\*\nMallory/);
    assert.match(reportText, /ask <\u200b@300000000000000002>/);
    assert.doesNotMatch(reportText, /<@300000000000000002>/);
    // A bigger cap lets a second one open.
    setTickets(rig, IDS.guildA, { staffRoles: [IDS.roleA], logChannel: LOG, maxOpen: 2 });
    assert.match(notes(await rig.click("tickets:open:support", { messageId: panelId, user: cy }))[0]!, /“support-3”/);

    // Another server counts its own tickets, with its own settings (no log channel there).
    const elsewhere = await rig.click("tickets:open:support", { guild: IDS.guildB, channel: IDS.otherGeneral, messageId: panelId, user: cy });
    assert.match(notes(elsewhere)[0]!, /“support-1”/);
    assert.equal(sends(elsewhere, LOG).length, 0);
    // The bot not added to the panel's channel: the panel isn't posted, and staff are told why.
    rig.refuse.set(IDS.spam, `this bot isn't added to channel ${IDS.spam} (#spam): it can only use the channels it is added to`);
    assert.match(textOf(lastMessage(await rig.command("panel", {}, { channel: IDS.spam }))), /I couldn't post the panel here: The bot isn't added to <#200000000000000003>/);
  } finally { rig.close(); }
});

test("tickets: claim is staff's (refused for others), add-member, close asks first; then a transcript, the thread locked, and no reopening", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    await rig.command("help");
    setTickets(rig, IDS.guildA, { staffRoles: [IDS.roleA], logChannel: LOG });
    const opened = await rig.click("tickets:open:support", { user: cy });
    const thread = madeChannel(opened);
    const firstId = sentId(opened, thread);
    const inTicket = { channel: thread, messageId: firstId };

    // Bo has no staff role yet: refused. With the ticket staff role: claimed, the first message says so.
    assert.match(textOf(lastMessage(await rig.click("tickets:claim:1", { ...inTicket, user: bo }))), /Only the staff can claim tickets/);
    assert.equal(ticketRow(rig, IDS.guildA, 1)!.claimed_by, "");
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    const claimed = await rig.click("tickets:claim:1", { ...inTicket, user: bo });
    ok(claimed);
    const edit = claimed.actions.find(action => action.type === "edit");
    assert.ok(edit && edit.type === "edit" && edit.messageId === firstId);
    assert.match(textOf(edit.message), /🙋 Claimed by <@300000000000000002>/);
    assert.deepEqual(components(edit.message).map(button => [button.customId, button.disabled ?? false]), [["tickets:claim:1", true], ["tickets:close:1", false]]);
    assert.match(textOf(lastMessage(claimed)), /<@300000000000000002> will help you with this ticket/);
    assert.equal(ticketRow(rig, IDS.guildA, 1)!.claimed_by, IDS.bo);
    // The server's owner (staff too) can't claim it again.
    assert.match(textOf(lastMessage(await rig.click("tickets:claim:1", inTicket))), /<@300000000000000002> has claimed this ticket already/);

    // Staff let Ada in; Cy (no staff) can't.
    assert.match(textOf(lastMessage(await rig.command("add-member", { member: IDS.ada }, { channel: thread, user: cy }))), /Only the staff can add or remove people/);
    const added = await rig.command("add-member", { member: IDS.ada }, { channel: thread, user: bo });
    assert.equal(notes(added)[0], `Added user ${IDS.ada} to channel ${thread} (a preview changes nothing in Discord)`);
    assert.match(textOf(lastMessage(added)), /Added <@300000000000000001> to this ticket/);
    assert.deepEqual(JSON.parse(ticketRow(rig, IDS.guildA, 1)!.members), [IDS.cy, IDS.ada]);
    assert.match(textOf(lastMessage(await rig.command("add-member", { member: IDS.ada }, { channel: IDS.general, user: bo }))), /Use this in an open ticket/);

    // Close: someone else is refused; who opened it is asked first.
    rig.roles.delete(IDS.bo);
    assert.match(textOf(lastMessage(await rig.click("tickets:close:1", { ...inTicket, user: bo }))), /Only the staff, or who opened this ticket, can close it/);
    const asked = await rig.click("tickets:close:1", { ...inTicket, user: cy });
    const confirm = asked.actions.at(-1)!;
    assert.ok(confirm.type === "reply" && confirm.message.ephemeral);
    assert.match(textOf(lastMessage(asked)), /Close ticket #1\?[\s\S]*thread is locked/);
    assert.equal(ticketRow(rig, IDS.guildA, 1)!.status, "open", "nothing yet");

    // Closed: 250 messages read back in three pages, posted to the log as a file; the first message loses its buttons; locked.
    rig.history.set(thread, history(250));
    const closed = await rig.click("tickets:close-yes:1", { channel: thread, messageId: rig.lastMessageId(asked), user: cy });
    ok(closed);
    assert.equal(ticketRow(rig, IDS.guildA, 1)!.status, "closed");
    const shut = closed.actions.find(action => action.type === "edit" && action.messageId === firstId);
    assert.ok(shut && shut.type === "edit");
    assert.match(textOf(shut.message), /🔒 Closed by <@300000000000000003>/);
    assert.deepEqual(components(shut.message), []);
    const notice = closed.actions.find(action => action.type === "reply");
    assert.ok(notice?.type === "reply" && !notice.message.ephemeral);
    assert.match(textOf(notice.message), /Ticket closed by <@300000000000000003>\. This thread is locked now/);
    assert.equal(closed.calls.filter(call => call.method === "fetchMessages").length, 3);
    const log = sends(closed, LOG)[0]!.args[1] as { files: Array<{ name: string; data: Uint8Array }> };
    assert.match(textOf(log), /🛟 Support ticket #1 closed[\s\S]*Opened by \*\*Cy\*\*, closed by \*\*Cy\*\* · 250 messages$/m);
    assert.equal(log.files[0]!.name, "support-1.txt");
    const file = Buffer.from(log.files[0]!.data).toString("utf8");
    assert.match(file, /^🛟 Support ticket #1\nOpened by Cy \(300000000000000003\) on \d{4}-\d\d-\d\d \d\d:\d\d UTC\nClosed by Cy/);
    assert.match(file, /Claimed by 300000000000000002/);
    assert.match(file, /\n\n\[2026-10-28 12:00 UTC\] Cy: message 1\n/);
    assert.match(file, /\[2026-10-28 12:04 UTC\] Bo: message 250\n$/);
    assert.equal(file.split("\n").filter(line => line.startsWith("[")).length, 250);
    assert.match(notes(closed).at(-1)!, /archived it, locked it/);

    // Closed for good: its buttons and a second confirm say so; a new ticket gets the next number.
    for (const customId of ["tickets:claim:1", "tickets:close:1", "tickets:close-yes:1", "tickets:join:1"]) {
      const late = await rig.click(customId, { ...inTicket, user: cy });
      assert.match(textOf(lastMessage(late)), /This ticket is closed/, customId);
      assert.deepEqual(late.calls.map(call => call.method), ["reply"], customId);
    }
    assert.match(notes(await rig.click("tickets:open:support", { user: cy }))[0]!, /“support-2”/);
  } finally { rig.close(); }
});

test("tickets: a transcript keeps the newest 1,000 messages and says so; Join lets staff into a thread", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    await rig.command("help");
    setTickets(rig, IDS.guildA, { logChannel: LOG });
    const opened = await rig.click("tickets:open:support", { user: cy });
    const thread = madeChannel(opened);
    // Bo isn't staff: Join refused. Ada owns the server: joined.
    assert.match(textOf(lastMessage(await rig.click("tickets:join:1", { channel: LOG, user: bo }))), /Only the staff can join tickets/);
    const joined = await rig.click("tickets:join:1", { channel: LOG });
    assert.match(notes(joined)[0]!, /Added Ada to/);
    assert.match(textOf(lastMessage(joined)), new RegExp(`You're in <#${thread}>`));
    rig.history.set(thread, history(1_050));
    const closed = await rig.click("tickets:close-yes:1", { channel: thread, user: cy });
    ok(closed);
    assert.equal(closed.calls.filter(call => call.method === "fetchMessages").length, 10);
    const log = sends(closed, LOG)[0]!.args[1] as { files: Array<{ data: Uint8Array }> };
    assert.match(textOf(log), /1,000 messages \(the oldest left out\)/);
    const file = Buffer.from(log.files[0]!.data).toString("utf8");
    assert.match(file, /Older messages were left out: this keeps the newest 1000/);
    assert.match(file, /\] Bo: message 1050\n$/);
    assert.doesNotMatch(file, /: message 50\n/);
    assert.match(file, /: message 51\n/);
  } finally { rig.close(); }
});

test("tickets as private channels: made in the category with the staff roles; closed: read-only, then deleted by a timer", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets"], pool);
  try {
    await rig.command("help");
    setTickets(rig, IDS.guildA, { where: "channel", category: CATEGORY, staffRoles: [IDS.roleA, IDS.roleB], transcripts: false, logChannel: LOG });
    const opened = await rig.click("tickets:open:support", { user: cy });
    ok(opened);
    const channel = madeChannel(opened);
    assert.match(notes(opened)[0]!, /Made a private channel #support-1 for Cy, role 400000000000000001, role 400000000000000002/);
    const create = opened.calls.find(call => call.method === "createChannel")!.args[0] as Record<string, unknown>;
    assert.equal(create.category, CATEGORY);
    assert.equal(ticketRow(rig, IDS.guildA, 1)!.kind, "channel");
    // Staff in a ticket channel add someone (the bot made the channel: `roles` lets it).
    rig.roles.set(IDS.bo, new Set([IDS.roleB]));
    assert.match(notes(await rig.command("add-member", { member: IDS.ada }, { channel, user: bo }))[0]!, new RegExp(`^Added user ${IDS.ada} to channel ${channel}`));
    const closed = await rig.click("tickets:close-yes:1", { channel, user: bo });
    ok(closed);
    assert.deepEqual(notes(closed).filter(note => /permissions/.test(note)).map(note => note.replace(/ \(a preview.*$/, "")),
      [IDS.cy, IDS.ada].map(user => `Set user ${user}'s permissions in channel ${channel}: allowed view, history, denied send (reason: Ticket #1 closed)`));
    assert.match(textOf(lastMessage(closed)), /This channel is deleted <t:\d+:R>/);
    assert.equal(sends(closed, LOG).length, 0, "transcripts off");
    const due = rig.alarms.get("core:timer")!;
    assert.ok(Math.abs(due - (Date.now() + 3_600_000)) < 10_000, "an hour on");
    const deleted = (await rig.alarm())!;
    ok(deleted);
    assert.match(notes(deleted).join("\n"), new RegExp(`Deleted channel ${channel} \\(reason: Ticket #1 closed\\)`));
  } finally { rig.close(); }
});

test("tickets: past BUTTONS_UP_TO the panel is a select; a type with a form then gets a button that opens it", { skip, timeout: 60_000 }, async () => {
  const { files } = await assembleTemplate(["tickets"]);
  const config = files["lib/tickets/config.ts"]!;
  assert.match(config, /export const BUTTONS_UP_TO = 4;/);
  const rig = await TemplateRig.start({ ...files, "lib/tickets/config.ts": config.replace("export const BUTTONS_UP_TO = 4;", "export const BUTTONS_UP_TO = 2;") }, pool);
  try {
    const panel = await rig.command("panel");
    const select = components(sends(panel)[0]!.args[1]);
    assert.deepEqual(select.map(component => component.customId), ["tickets:open"]);
    assert.deepEqual((select[0]!.options as Array<{ value: string }>).map(option => option.value), ["support", "report", "appeal"]);
    const picked = await rig.click("tickets:open", { values: ["appeal"], user: cy });
    assert.deepEqual(notes(picked), [], "nothing made yet");
    assert.deepEqual(components(lastMessage(picked)).map(button => [button.customId, button.modal]), [["tickets:open:appeal", "tickets-appeal"]]);
    const sent = await rig.click("tickets:open:appeal", { messageId: rig.lastMessageId(picked), modal: "tickets-appeal", fields: { action: "My mute", why: "It was a mistake" }, user: cy });
    assert.match(notes(sent)[0]!, /“appeal-1”/);
    assert.match(notes(await rig.click("tickets:open", { values: ["support"], user: cy }))[0]!, /“support-2”/);
  } finally { rig.close(); }
});

/** A template file's exports, run in Node (template code imports only types from camel-bots). */
const lib = (path: string) => import(new URL(`../templates/lib/${path}`, import.meta.url).href);

test("tickets' helpers: UTF-8 bytes for the transcript file, and its lines", async () => {
  const { utf8, transcriptText } = await lib("tickets/transcript.ts");
  assert.deepEqual([...utf8("a é 🎫")], [...Buffer.from("a é 🎫", "utf8")]);
  const ticket = { number: 4, type: "report", opener_id: IDS.cy, opener_name: "Cy", kind: "thread", channel_id: "", message_id: "", status: "closed", claimed_by: "", answers: [{ label: "What happened?", value: "Spam" }], members: [], opened_at: Date.UTC(2026, 9, 28, 9, 5), closed_at: Date.UTC(2026, 9, 28, 10, 0), closed_by: IDS.bo };
  const text = transcriptText(ticket, "Bo", [{ id: "1", content: "", at: Date.UTC(2026, 9, 28, 9, 6), author: { id: IDS.cy, name: "Cy", avatar: "", bot: false }, attachments: [{ id: "2", name: "shot.png", url: "https://cdn.example/shot.png", contentType: "image/png", size: 1 }] }], true);
  assert.equal(text, "🚩 Report ticket #4\nOpened by Cy (300000000000000003) on 2026-10-28 09:05 UTC\nClosed by Bo on 2026-10-28 10:00 UTC\nWhat happened?: Spam\n\n[2026-10-28 09:06 UTC] Cy: \n  📎 shot.png: https://cdn.example/shot.png\n");
});

// The logs template (templates/lib/logs): a server log, alone (its own message cache) and with moderation (which keeps
// the cache and tells it, `moderation:deleted` and `moderation:edited`). Moderation's spec scenarios 39-42 (§13) are
// here, run through the real runtime as a preview runs a bot (tests/template-harness.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { BotEvent } from "../src/types.ts";
import { BOT, checkBot, IDS, TemplateRig, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

type Person = { id: string; name: string };
const BO: Person = { id: IDS.bo, name: "Bo" };
const CY: Person = { id: IDS.cy, name: "Cy" };
const LOG = IDS.levels;
const A = "200000000000000031", B = "200000000000000032";
const DAY = 86_400_000;

let serial = 0;
/** A Discord id made `ago` ms ago (a message's, or an account's: its age is in its id). */
const snowflake = (ago = 0) => (((BigInt(Date.now() - ago) - 1_420_070_400_000n) << 22n) + BigInt(++serial % 4_000_000)).toString();
const send = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as unknown as BotEvent);
const message = (rig: TemplateRig, content: string, options: { user?: Person; channel?: string; id?: string } = {}) => send(rig, {
  kind: "message", guild: IDS.guildA, channel: options.channel ?? IDS.general, user: options.user ?? BO,
  message: { id: options.id ?? snowflake(), content, mentionsBot: false },
});
const deleted = (rig: TemplateRig, messages: string[], channel: string = IDS.general) => send(rig, { kind: "messageDeleted", guild: IDS.guildA, channel, user: null, messages });
const edited = (rig: TemplateRig, id: string, content: string, channel: string = IDS.general) => send(rig, { kind: "messageEdited", guild: IDS.guildA, channel, user: BO, message: { id, content, editedAt: Date.now() } });
const audit = (rig: TemplateRig, entry: Record<string, unknown>) => send(rig, { kind: "audit", guild: IDS.guildA, channel: null, user: { id: IDS.ada, name: "" }, entry: { id: snowflake(), type: 0, user: IDS.ada, reason: null, at: Date.now(), ...entry } });

type Sent = { embeds?: Array<{ title?: string; description?: string; fields?: Array<{ name: string; value: string }> }>; files?: Array<{ name: string }> };
const calls = (run: Run, method: string) => run.calls.filter(call => call.method === method);
/** What the log posted: its flush timer made due and fired. */
async function flushed(rig: TemplateRig): Promise<Sent[]> {
  rig.exec("update core_timers set due = ? where kind = 'flush'", Date.now() - 1);
  rig.alarms.set("core:timer", Date.now() - 1);
  const run = await rig.alarm();
  return run ? calls(run, "send").filter(call => call.args[0] === LOG).map(call => call.args[1] as Sent) : [];
}
const embeds = (sent: Sent[]) => sent.flatMap(one => one.embeds ?? []);
const field = (embed: { fields?: Array<{ name: string; value: string }> } | undefined, name: string) => embed?.fields?.find(found => found.name === name)?.value ?? "";
const setModule = (rig: TemplateRig, module: string, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, module, JSON.stringify(values));

async function rigWith(ids: string[]): Promise<TemplateRig> {
  const rig = await TemplateRig.start(ids, pool);
  await rig.command("help");
  setModule(rig, "logs", { logChannel: LOG });
  if (ids.includes("moderation")) {
    setModule(rig, "moderation", { alertChannel: IDS.spam });
    rig.exec("insert into moderation_server (guild_id, key, value) values (?, 'ended_gentle', '1')", IDS.guildA);
  }
  return rig;
}

test("the catalog entry checks clean alone and with moderation; alone, a message costs nothing until a log channel is set", { skip, timeout: 180_000 }, async () => {
  for (const ids of [["logs"], ["moderation", "logs"]]) {
    const { files, problems, modules } = await assembleTemplate(ids);
    assert.deepEqual(problems, []);
    assert.equal(modules.at(-1), "logs", "after moderation");
    const checked = await checkBot(files, { pool });
    assert.deepEqual(checked.problems, [], `${ids}: problems`);
    assert.deepEqual(checked.warnings, [], `${ids}: warnings`);
    console.log(JSON.stringify({ template: ids.join("+"), bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs }));
  }
  const rig = await TemplateRig.start(["logs"], pool);
  try {
    await rig.command("help");
    const run = await message(rig, "hello there");
    assert.equal(run.sql.length, 2, `no log channel: core's queries only\n${run.sql.join("\n")}`);
  } finally { rig.close(); }
});

for (const ids of [["logs"], ["moderation", "logs"]]) {
  const alone = ids.length === 1;
  test(`39, 40, 41 (${alone ? "logs alone" : "with moderation"}): a deleted message with its text; edits only when the text changed; a bulk delete as one entry with a .txt`, { skip, timeout: 60_000 }, async () => {
    const rig = await rigWith(ids);
    try {
      const id = snowflake();
      await message(rig, "this will be deleted later", { id });
      await deleted(rig, [id]);
      const [entry] = embeds(await flushed(rig));
      assert.equal(entry?.title, "Message deleted");
      assert.match(entry?.description ?? "", /this will be deleted later/);
      assert.match(field(entry, "By"), /<@300000000000000002> Bo/);
      assert.equal(field(entry, "In"), `<#${IDS.general}>`);

      const changed = snowflake();
      await message(rig, "see you at noon", { id: changed, channel: A });
      await edited(rig, changed, "see you at noon", A);
      assert.deepEqual(await flushed(rig), [], "an embed loading changes nothing");
      await edited(rig, changed, "see you at one instead", A);
      const [edit] = embeds(await flushed(rig));
      assert.equal(edit?.title, "Message edited");
      assert.match(field(edit, "Before"), /see you at noon/);
      assert.match(field(edit, "After"), /see you at one instead/);

      const many = Array.from({ length: 50 }, () => snowflake());
      for (const [i, one] of many.entries()) await message(rig, `line number ${i} of the chat`, { id: one, channel: B, user: { id: snowflake(400 * DAY), name: `P${i}` } });
      await deleted(rig, many, B);
      const bulk = await flushed(rig);
      assert.equal(bulk.length, 1, "one entry, not 50");
      assert.equal(bulk[0]!.embeds?.[0]?.title, `50 messages deleted in <#${B}>`);
      assert.equal(bulk[0]!.files?.[0]?.name, "deleted-messages.txt");
    } finally { rig.close(); }
  });

  test(`42 (${alone ? "logs alone" : "with moderation"}): role changes and staff's bans in Discord are logged; this bot's own entries skipped; joins of new accounts logged`, { skip, timeout: 60_000 }, async () => {
    const rig = await rigWith(ids);
    try {
      await audit(rig, { action: "memberRoleUpdate", target: IDS.bo, changes: [{ key: "$add", new: [{ id: IDS.roleA, name: "Helper" }] }] });
      await audit(rig, { action: "ban", target: IDS.cy, reason: "spamming" });
      await audit(rig, { action: "ban", target: IDS.bo, reason: `camel bot Mod (${BOT}): spam bot (by Ada) [case 4]` });
      await rig.member("join", { user: { id: snowflake(2 * DAY), name: "Newbie" } });
      await rig.member("join", { user: CY });
      const lines = embeds(await flushed(rig)).map(embed => `${embed.title}: ${embed.description}`);
      assert.deepEqual(lines.slice(0, 2), [`Roles changed: <@${IDS.ada}> gave <@${IDS.bo}> **Helper**.`, `Member banned: Banned in Discord. <@${IDS.cy}>, by <@${IDS.ada}>, who said 'spamming'.`]);
      assert.match(lines[2] ?? "", /^Joined: <@\d+> Newbie · account made 2 days ago$/);
      assert.equal(lines.length, 3, "an old account's join isn't logged by default");
      if (!alone) {
        assert.deepEqual(rig.query("select kind from moderation_cases where user_id = ?", IDS.cy), [{ kind: "discord-ban" }], "moderation keeps it as a case");
        assert.deepEqual(rig.query("select kind from moderation_cases where user_id = ?", IDS.bo), [], "this bot's own ban isn't a case either");
      }
    } finally { rig.close(); }
  });
}

test("with moderation: the bot's own deletes aren't logged; an edit is checked again; /mod setup's Make a private #server-log sets the log", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation", "logs"]);
  try {
    const scam = snowflake();
    await message(rig, "free nitro https://dlscord-gift.com/claim", { id: scam, user: CY });
    await deleted(rig, [scam]);
    assert.deepEqual(await flushed(rig), [], "the bot's own delete isn't logged");
    const id = snowflake();
    await message(rig, "see you at noon", { id, channel: A });
    const run = await edited(rig, id, "free nitro https://dlscord-gift.com/claim", A);
    assert.equal(calls(run, "deleteMessage").length, 1, "the new text is checked");

    setModule(rig, "logs", {});
    const setup = await rig.command("mod setup");
    const made = await rig.click("moderation:setup:makelog", { messageId: (setup.actions.find(action => action.type === "reply") as { id: string }).id });
    assert.equal(made.outcome.ok, true, made.outcome.error);
    const channel = (calls(made, "createChannel")[0]!.args[0] as { name: string }).name;
    assert.equal(channel, "server-log");
    const logs = JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'logs'", IDS.guildA)[0]!.value);
    assert.match(String(logs.logChannel), /^\d+$/);
  } finally { rig.close(); }
});

// ── The critic's round 1 (docs/templates/work/findings.md, "moderation + logs"): B8, the flush ──

/** Ten long edits are buffered, as in a busy channel. */
async function longEdits(rig: TemplateRig, count = 10): Promise<void> {
  const long = (n: number) => `v${n} ${"a long message about the raid boss strategy and who brings what ".repeat(16)}`;
  for (let i = 0; i < count; i++) {
    const id = snowflake();
    await message(rig, long(i), { id, user: CY });
    await edited(rig, id, `${long(i)} edited`);
  }
}
const bufferRows = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from logs_buffer")[0]!.n;
const chars = (sent: Sent) => (sent.embeds ?? []).reduce((sum, embed) => sum + (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.fields ?? []).reduce((all, one) => all + one.name.length + one.value.length, 0), 0);
/** Fire the flush timer: the run. */
async function flushRun(rig: TemplateRig): Promise<Run> {
  rig.exec("update core_timers set due = ? where kind = 'flush'", Date.now() - 1);
  rig.alarms.set("core:timer", Date.now() - 1);
  return (await rig.alarm())!;
}
const logSends = (run: Run) => calls(run, "send").filter(call => call.args[0] === LOG).map(call => call.args[1] as Sent);

test("B8: ten long edits within five seconds are packed under Discord's 6,000 characters a message, all of them posted, and the buffer emptied", { skip, timeout: 60_000 }, async () => {
  for (const ids of [["logs"], ["moderation", "logs"]]) {
    const rig = await rigWith(ids);
    try {
      await longEdits(rig);
      const run = await flushRun(rig);
      assert.equal(run.outcome.ok, true, run.outcome.error);
      const sent = logSends(run);
      assert.ok(sent.length >= 4, `packed into several messages (${sent.length})`);
      assert.ok(sent.every(one => chars(one) <= 6000 && (one.embeds?.length ?? 0) <= 10), JSON.stringify(sent.map(chars)));
      assert.equal(sent.flatMap(one => one.embeds ?? []).length, 10, "every entry went");
      assert.deepEqual([bufferRows(rig), rig.query("select * from core_problems")], [0, []]);
    } finally { rig.close(); }
  }
});

test("B8: a row leaves the buffer only after its message was posted: a busy Discord posts it later, once, in order", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["logs"]);
  try {
    await longEdits(rig, 6);
    rig.refusals.set("send", "slow down: Discord asked the bot to wait");
    const waits = await flushRun(rig);
    assert.equal(waits.outcome.ok, true, waits.outcome.error);
    assert.equal(bufferRows(rig), 6, "nothing was lost");
    assert.equal(rig.query("select * from core_timers where kind = 'flush'").length, 1, "and it tries again soon");
    rig.refusals.delete("send");
    const later = await flushRun(rig);
    const sent = logSends(later);
    assert.deepEqual([sent.flatMap(one => one.embeds ?? []).length, bufferRows(rig)], [6, 0]);
    const afters = sent.flatMap(one => one.embeds ?? []).map(embed => field(embed, "After").match(/v(\d+) a long/)?.[1]);
    assert.deepEqual(afters, ["0", "1", "2", "3", "4", "5"], "in order");
  } finally { rig.close(); }
});

test("B8: a refusal for size is dropped and isn't counted against the log; three in a row do not stop it", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["logs"]);
  try {
    for (let round = 1; round <= 4; round++) {
      await longEdits(rig, 1);
      rig.refusals.set("send", "invalid message: embeds have 7000 characters in all; the limit is 6000");
      const refused = await flushRun(rig);
      assert.equal(refused.outcome.ok, true, refused.outcome.error);
      assert.deepEqual([bufferRows(rig), rig.query("select * from core_problems")], [0, []], `round ${round}: dropped, no problem kept`);
      rig.refusals.delete("send");
    }
    await longEdits(rig, 1);
    assert.equal(embeds(logSends(await flushRun(rig))).length, 1, "the log still posts");
  } finally { rig.close(); }
});

test("N: a message Discord refuses for no reason about the channel is dropped, so the entries after it still post", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["logs"]);
  try {
    await longEdits(rig, 10);
    // Only the first send is refused, with something that is neither a permission, a size nor a wait.
    let once = true;
    const real = rig.refusals.get.bind(rig.refusals);
    rig.refusals.get = (key: string) => (key === "send" && once ? ((once = false), "Discord said something unusual (code 99999)") : real(key));
    const run = await flushRun(rig);
    assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.equal(bufferRows(rig), 0, "the refused message left the buffer and the rest were posted");
    assert.ok(logSends(run).length >= 4, "the later messages were sent in the same flush");
    assert.deepEqual(rig.query("select * from core_problems"), [], "one refusal among successes leaves no problem");
  } finally { rig.close(); }
});

test("B8: a log Discord won't take (no permission) keeps its entries for the hour and posts them once it can", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["logs"]);
  try {
    await longEdits(rig, 2);
    rig.refusals.set("send", "Missing Permissions (50013)");
    await flushRun(rig);
    assert.equal(bufferRows(rig), 2);
    rig.refusals.delete("send");
    await longEdits(rig, 1);
    assert.equal(embeds(logSends(await flushRun(rig))).length, 3, "the next entry brings the two kept ones with it");
    assert.equal(bufferRows(rig), 0);
  } finally { rig.close(); }
});

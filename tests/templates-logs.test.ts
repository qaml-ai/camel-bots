// The logs template (templates/lib/logs): a server log, alone (its own message cache) and with moderation (which keeps
// the cache and tells it, `moderation:deleted` and `moderation:edited`). Moderation's spec scenarios 39-42 (§13) are
// here, run through the real runtime as a preview runs a bot (tests/template-harness.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { LOG as WORDS, STAFF_ACTIONS } from "../templates/lib/logs/copy.ts";
import { A, B, C, BO, CY, DAY, LOG, armFlush, audit, bufferRows, calls, chars, deleted, edited, embeds, field, flushRun, flushed, logSends, longEdits, message, pool, rigWith, sentTo, setModule, skip, snowflake } from "./templates-logs-rig.ts";
import { BOT, checkBotClean, IDS, TemplateRig } from "./template-harness.ts";

test("the catalog entry checks clean alone and with moderation; alone, a message costs nothing until a log channel is set", { skip, timeout: 180_000 }, async () => {
  for (const ids of [["logs"], ["moderation", "logs"]]) {
    const { files, problems, modules } = await assembleTemplate(ids);
    assert.deepEqual(problems, []);
    assert.equal(modules.at(-1), "logs", "after moderation");
    const checked = await checkBotClean(files, { pool });
    assert.deepEqual(checked.problems, [], `${ids}: problems`);
    assert.deepEqual(checked.warnings, [], `${ids}: warnings`);
    console.log(JSON.stringify({ template: ids.join("+"), bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs }));
  }
  const rig = await TemplateRig.start(["logs"], pool);
  try {
    await rig.command("help");
    const run = await message(rig, "hello there");
    assert.equal(run.sql.length, 4, `no log channel: core's queries only\n${run.sql.join("\n")}`);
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
      assert.equal(entry?.title, WORDS.deleted);
      assert.equal(entry?.footer?.text, WORDS.messageId(id));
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
      const by = `<@${IDS.ada}>`;
      assert.deepEqual(lines.slice(0, 2), [
        `${WORDS.roles}: ${WORDS.gave(by, `<@${IDS.bo}>`, "Helper")}`,
        `${WORDS.staffTitle(STAFF_ACTIONS.ban!)}: ${WORDS.staffAction(`<@${IDS.cy}>`, by, "spamming")}`,
      ]);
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

// ── From the first review: B8, the flush ──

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

test("groups send messages to their own channel and joins, roles, server changes and old rows to the server log", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["logs"]);
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A });
    const id = snowflake();
    await message(rig, "The lobby is open.", { id });
    await deleted(rig, [id]);
    await rig.member("join", { user: { id: snowflake(2 * DAY), name: "Kit" } });
    await audit(rig, { action: "memberRoleUpdate", target: IDS.bo, changes: [{ key: "$add", new: [{ name: "Helper" }] }] });
    await audit(rig, { action: "channelCreate", target: B, changes: [{ key: "name", new: "announcements" }] });
    rig.exec("insert into logs_buffer (guild_id, id, data, at) values (?, 100, ?, ?)", IDS.guildA, JSON.stringify({ embed: { title: "Before groups", description: "An older queued entry." } }), Date.now());
    const run = await flushRun(rig);
    assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.deepEqual(embeds(sentTo(run, A)).map(embed => embed.title), ["Message deleted"]);
    const serverLog = embeds(sentTo(run, LOG));
    assert.deepEqual(serverLog.map(embed => embed.title), ["Joined", "Roles changed", "Channel created", "Before groups"]);
    assert.equal(serverLog[2]!.description, WORDS.server("announcements", `<@${IDS.ada}>`));
    assert.equal(calls(run, "send").length, 2, "one packed message per channel");
    assert.equal(bufferRows(rig), 0);
  } finally { rig.close(); }
});

test("a group channel equal to the server log packs with it under the log purpose", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["logs"]);
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: LOG });
    const id = snowflake();
    await message(rig, "Meet at the checkpoint.", { id });
    await deleted(rig, [id]);
    await rig.member("join", { user: { id: snowflake(2 * DAY), name: "Kit" } });
    rig.refuse.set(LOG, "Missing Permissions (50013)");
    const refused = await flushRun(rig);
    assert.equal(refused.outcome.ok, true, refused.outcome.error);
    assert.equal(calls(refused, "send").length, 1);
    assert.equal(embeds(sentTo(refused, LOG)).length, 2);
    assert.deepEqual(rig.query("select purpose, channel_id, failures from core_problems"), [{ purpose: "log", channel_id: LOG, failures: 1 }]);
    rig.refuse.delete(LOG);
    armFlush(rig);
    const sent = await flushRun(rig);
    assert.equal(sentTo(sent, LOG).length, 1);
    assert.equal(embeds(sentTo(sent, LOG)).length, 2);
    assert.equal(bufferRows(rig), 0);
  } finally { rig.close(); }
});

test("a refusing group keeps its rows and its own problem while the other channels continue", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["logs"]);
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A, rolesChannel: B });
    const id = snowflake();
    await message(rig, "Save my spot.", { id });
    await deleted(rig, [id]);
    await rig.member("join", { user: { id: snowflake(2 * DAY), name: "Kit" } });
    await audit(rig, { action: "ban", target: IDS.cy, reason: "Invite spam" });
    rig.refuse.set(A, "Missing Permissions (50013)");
    const run = await flushRun(rig);
    assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.deepEqual(run.actions.filter(action => action.type === "send").map(action => action.channel), [LOG, B]);
    assert.deepEqual(rig.query("select json_extract(data, '$.to') as destination from logs_buffer"), [{ destination: "messages" }]);
    assert.deepEqual(rig.query("select purpose, channel_id, failures, kind from core_problems"), [{ purpose: "log-messages", channel_id: A, failures: 1, kind: "no_permission" }]);
    rig.refuse.delete(A);
    armFlush(rig);
    const later = await flushRun(rig);
    assert.equal(embeds(sentTo(later, A)).length, 1);
    assert.deepEqual(sentTo(later, LOG), []);
    assert.equal(bufferRows(rig), 0);
    assert.deepEqual(rig.query("select * from core_problems"), []);
  } finally { rig.close(); }
});

test("two groups sharing an own channel pack together and share that channel's refusal purpose", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["logs"]);
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A, rolesChannel: A });
    const id = snowflake();
    await message(rig, "I'll be there at nine.", { id });
    await deleted(rig, [id]);
    await audit(rig, { action: "ban", target: IDS.cy, reason: "Invite spam" });
    rig.refuse.set(A, "Missing Permissions (50013)");
    const run = await flushRun(rig);
    assert.equal(calls(run, "send").length, 1);
    assert.equal(embeds(sentTo(run, A)).length, 2);
    assert.equal(bufferRows(rig), 2);
    assert.deepEqual(rig.query("select purpose, failures from core_problems"), [{ purpose: "log-messages", failures: 1 }]);
    rig.refuse.delete(A);
    armFlush(rig);
    const later = await flushRun(rig);
    assert.equal(sentTo(later, A).length, 1);
    assert.deepEqual(embeds(sentTo(later, A)).map(embed => embed.title), ["Message deleted", "Member banned"]);
    assert.equal(bufferRows(rig), 0);
  } finally { rig.close(); }
});

test("messages in any group's own channel are never cached, edited or logged as deletes", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["logs"]);
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A, joinsChannel: B, rolesChannel: C, serverChannel: IDS.spam });
    for (const channel of [LOG, A, B, C, IDS.spam]) {
      const id = snowflake();
      await message(rig, "This is a log's message.", { id, channel });
      await edited(rig, id, "This is still a log's message.", channel);
      await deleted(rig, [id], channel);
    }
    assert.deepEqual(rig.query("select * from logs_messages"), []);
    assert.equal(bufferRows(rig), 0);
    assert.deepEqual(calls(await flushRun(rig), "send"), []);
  } finally { rig.close(); }
});

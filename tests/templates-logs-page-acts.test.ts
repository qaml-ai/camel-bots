// Each page action beside /settings or the timer, then its refusals and returned words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDS, lastMessage, textOf, type Run, type TemplateRig } from "./template-harness.ts";
import { PAGE, LOG as WORDS } from "../templates/lib/logs/copy.ts";
import { GROUPS, GROUP_CHANNEL, PURPOSES } from "../templates/lib/logs/entries.ts";
import { SETTINGS } from "../templates/lib/logs/settings.ts";
import {
  A, B, C, D, DAY, F, HOUR, LOG, act, armFlush, audit, bufferRows, calls, deleted, edited, embeds, endTestCooldown, flushRun, message, ok,
  pageWords, read, rigWith, sentTo, setModule, settingsRow, skip, snowflake, stateOf,
} from "./templates-logs-rig.ts";

const options = { skip, timeout: 180_000 };
const NO_PERMISSION = "Missing Permissions (50013)", BUSY = "slow down: Discord asked the bot to wait";
const done = (run: Run, words: string) => {
  ok(run);
  assert.deepEqual(run.outcome.result, { done: words });
};
const refused = (run: Run, words: string) => {
  assert.equal(run.outcome.ok, false);
  assert.equal(run.outcome.reason, "refused");
  assert.equal(run.outcome.error, words);
  assert.deepEqual(run.actions, []);
};
const posts = (run: Run) => calls(run, "send").map(call => call.args);
/** Send a test entry, its minute over first: these tests press it again and again in one server. */
const testPress = (rig: TemplateRig) => {
  endTestCooldown(rig);
  return act(rig, "post", { action: "test" });
};

/** The same events after each twin's change. Times and message ids are shared, so embeds compare whole. */
function events() {
  const at = Date.now(), gone = snowflake(), changed = snowflake(), skipped = snowflake(), own = snowflake();
  const newcomer = { id: snowflake(2 * DAY), name: "Kit" };
  return async (rig: TemplateRig) => {
    ok(await message(rig, "See you at game night.", { id: gone, at }));
    ok(await deleted(rig, [gone]));
    ok(await message(rig, "Starting at eight.", { id: changed, at }));
    ok(await edited(rig, changed, "Starting at nine."));
    ok(await message(rig, "This channel may be skipped.", { id: skipped, at, channel: B }));
    ok(await deleted(rig, [skipped], B));
    ok(await message(rig, "This may be a log channel.", { id: own, at, channel: A }));
    ok(await deleted(rig, [own], A));
    ok(await rig.member("join", { user: newcomer }));
    ok(await rig.member("leave", { user: newcomer }));
    ok(await audit(rig, { action: "memberRoleUpdate", target: IDS.bo, changes: [{ key: "$add", new: [{ name: "Event host" }] }] }));
    ok(await audit(rig, { action: "channelCreate", target: C, changes: [{ key: "name", new: "announcements" }] }));
    return posts(await flushRun(rig));
  };
}
type Args = Record<string, unknown>;
type Click = { id: string; values?: string[]; fields?: Record<string, string>; modal?: string };
async function twins(initial: Args, args: Args, clicks: Click[], words: string, prepare?: (rig: TemplateRig) => void | Promise<void>) {
  const happen = events();
  const results = [];
  for (const surface of ["panel", "page"]) {
    const rig = await rigWith();
    try {
      setModule(rig, "logs", initial);
      await prepare?.(rig);
      if (surface === "page") done(await act(rig, "settings", args), words);
      else for (const { id, ...options } of clicks) ok(await rig.click(`core:s:${id}`, options));
      results.push({
        row: settingsRow(rig),
        kept: rig.query("select message_id, at, until from logs_messages where guild_id = ? order by message_id", IDS.guildA),
        problems: rig.query("select purpose from core_problems where guild = ? and module = 'logs' order by purpose", IDS.guildA),
        posted: await happen(rig),
      });
    } finally { rig.close(); }
  }
  assert.deepEqual(results[1], results[0], "the same settings, kept messages, problems and subsequent posts");
  return results[0]!;
}

const toggles = ["logDeletes", "logEdits", "logRoles", "logServer"] as const;
for (const key of toggles) {
  test(`${key} on and off store the same row and post the same entries as the settings flip`, options, async () => {
    for (const on of [false, true]) await twins({ logChannel: LOG, [key]: !on }, { action: "switch", key, on },
      [{ id: `flip:logs:${key}` }], on ? PAGE.on(PAGE.switched[key]!, true) : PAGE.off(PAGE.switched[key]!));
    await twins({ [key]: false }, { action: "switch", key, on: true }, [{ id: `flip:logs:${key}` }], PAGE.on(PAGE.switched[key]!, false));
  });
}

test("switching joins off saves off and switching them back on saves new accounts", options, async () => {
  const rig = await rigWith();
  try {
    const toggle = (on: boolean) => act(rig, "settings", { action: "switch", key: "logJoins", on });
    assert.equal((await read(rig)).logJoins, "new");
    done(await toggle(false), PAGE.off(PAGE.switched.logJoins!));
    assert.equal(settingsRow(rig).logJoins, "off");
    done(await toggle(true), PAGE.joinsOn("new", true));
    assert.equal(settingsRow(rig).logJoins, "new");

    setModule(rig, "logs", { logJoins: "off", joinsChannel: B });
    done(await toggle(true), PAGE.joinsOn("new", false));
    assert.deepEqual(settingsRow(rig), { logJoins: "new", joinsChannel: B });
    assert.equal((await read(rig)).unset_line, PAGE.unsetOwn);
  } finally { rig.close(); }
});

for (const group of GROUPS) test(`${group} saves its own channel and clears it for the server log exactly as the settings picker does`, options, async () => {
  const key = GROUP_CHANNEL[group], extra = group === "joins" ? { logJoins: "new" } : {};
  await twins({ logChannel: LOG }, { action: "save", group, post: "own", [`logs_${key}`]: A, ...extra },
    [{ id: `set:logs:${key}`, values: [A] }], group === "joins" ? PAGE.joinsSaved("new", true, true) : PAGE.saved(group, true));
  await twins({ logChannel: LOG, [key]: A }, { action: "save", group, post: "log", ...extra },
    [{ id: `set:logs:${key}`, values: [] }], group === "joins" ? PAGE.joinsSaved("new", false, true) : PAGE.saved(group, false));
});

test("joins choices, skipped channels and two-hour retention match the settings choice, channels picker and typed 2h", options, async () => {
  for (const logJoins of ["all", "off", "new"] as const) {
    await twins({ logChannel: LOG, logJoins: logJoins === "new" ? "all" : "new" }, { action: "save", group: "joins", post: "log", logJoins },
      [{ id: "set:logs:logJoins", values: [logJoins] }], logJoins === "off" ? PAGE.savedOff : PAGE.joinsSaved(logJoins, false, true));
  }
  await twins({ logChannel: LOG }, { action: "save", group: "messages", post: "log", logs_logSkip: [B, C] },
    [{ id: "set:logs:logSkip", values: [B, C] }], PAGE.saved("messages", false));
  await twins({ logChannel: LOG }, { action: "save", group: "messages", post: "log", logs_keepText: 7_200_000 },
    [{ id: "ask:logs:keepText", modal: "core-value", fields: { value: "2h" } }], PAGE.saved("messages", false));
});

test("the joins form saves the choice and its own channel together", options, async () => {
  const { row } = await twins({ logChannel: LOG }, { action: "save", group: "joins", logJoins: "all", post: "own", logs_joinsChannel: B },
    [{ id: "set:logs:logJoins", values: ["all"] }, { id: "set:logs:joinsChannel", values: [B] }], PAGE.joinsSaved("all", true, true));
  assert.deepEqual(row, { logChannel: LOG, logJoins: "all", joinsChannel: B });
});

for (const [from, logJoins, live] of [
  ["new", "all", true], ["off", "new", true], ["all", "off", true], ["off", "new", false],
] as const) test(`an older tab saving only ${logJoins} ${live ? "with" : "without"} a server log keeps the joins channel`, options, async () => {
  const initial = { ...(live ? { logChannel: LOG } : {}), joinsChannel: B, logJoins: from };
  const { row } = await twins(initial, { action: "save", group: "joins", logJoins }, [{ id: "set:logs:logJoins", values: [logJoins] }],
    logJoins === "off" ? PAGE.savedOff : PAGE.joinsSaved(logJoins, null, live));
  assert.deepEqual(row, { ...initial, logJoins });
});

test("saving only the joins channel keeps the joins choice", options, async () => {
  const initial = { logChannel: LOG, logJoins: "all" };
  const { row } = await twins(initial, { action: "save", group: "joins", post: "own", logs_joinsChannel: B },
    [{ id: "set:logs:joinsChannel", values: [B] }], PAGE.saved("joins", true));
  assert.deepEqual(row, { ...initial, joinsChannel: B });
  await twins(row, { action: "save", group: "joins", post: "log" },
    [{ id: "set:logs:joinsChannel", values: [] }], PAGE.saved("joins", false));
});

for (const hours of [48, 1]) test(`Keep message text for ${hours}h moves kept text's expiry from when it was sent on both surfaces`, options, async () => {
  const id = snowflake(), at = Date.now() - 20 * 60_000;
  const { kept } = await twins({ logChannel: LOG }, { action: "save", group: "messages", post: "log", logs_keepText: hours * HOUR },
    [{ id: "ask:logs:keepText", modal: "core-value", fields: { value: `${hours}h` } }], PAGE.saved("messages", false), async rig => {
      ok(await message(rig, "The next round starts at nine.", { id, at }));
      assert.deepEqual(rig.query("select until from logs_messages where message_id = ?", id), [{ until: at + DAY }]);
    });
  assert.deepEqual(kept, [{ message_id: id, at, until: at + hours * HOUR }]);
});

test("starting, moving and stopping the server log match its settings picker and No log", options, async () => {
  await twins({}, { action: "save", group: "log", logs_logChannel: LOG }, [{ id: "set:logs:logChannel", values: [LOG] }], PAGE.logStarted);
  await twins({ logChannel: LOG }, { action: "save", group: "log", logs_logChannel: A }, [{ id: "set:logs:logChannel", values: [A] }], PAGE.logMoved);
  await twins({ logChannel: LOG, messagesChannel: A, logEdits: false, logSkip: [B] }, { action: "off" }, [{ id: "set:logs:logChannel", values: [] }], PAGE.stopped);
});

test("saving unchanged values and an already-on switch write no settings rows", options, async () => {
  const rig = await rigWith();
  try {
    setModule(rig, "logs", { logChannel: LOG, logSkip: [B, C], logJoins: "all" });
    for (const [args, words] of [
      [{ action: "save", group: "log", logs_logChannel: LOG }, PAGE.nothing],
      [{ action: "save", group: "messages", post: "log", logs_logSkip: [B, C, B], logs_keepText: DAY }, PAGE.nothing],
      [{ action: "switch", key: "logDeletes", on: true }, PAGE.on(PAGE.switched.logDeletes!, true)],
      [{ action: "switch", key: "logJoins", on: true }, PAGE.joinsOn("all", true)],
    ] as Array<[Args, string]>) {
      const before = settingsRow(rig), run = await act(rig, "settings", args);
      done(run, words);
      assert.deepEqual(settingsRow(rig), before);
      assert.ok(!run.sql.some(sql => /^(insert|update|delete).*core_settings/i.test(sql)));
    }
  } finally { rig.close(); }
});

/** A stop as three refusals leave it. */
function stop(rig: TemplateRig, purpose: string, channel: string) {
  rig.exec("insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'logs', ?, ?, 3, 'no_permission', 'Missing Permissions (50013)', ?)", IDS.guildA, purpose, channel, Date.now());
}

test("moving messages back to the server log and stopping logging clear both channel problems on both surfaces", options, async () => {
  const initial = { logChannel: LOG, messagesChannel: A };
  const stops = (rig: TemplateRig) => {
    stop(rig, "log", LOG);
    stop(rig, "log-messages", A);
  };
  const moved = await twins(initial, { action: "save", group: "messages", post: "log" },
    [{ id: "set:logs:messagesChannel" }], PAGE.saved("messages", false), stops);
  assert.deepEqual(moved.problems, []);
  const off = await twins(initial, { action: "off" }, [{ id: "set:logs:logChannel" }], PAGE.stopped, stops);
  assert.deepEqual(off.problems, []);
});

async function queue(rig: TemplateRig, count = 1) {
  for (let i = 0; i < count; i++) {
    const id = snowflake();
    ok(await message(rig, `A place for player ${i + 1}.`, { id }));
    ok(await deleted(rig, [id]));
  }
}

/** Recheck's notice is a quoted line in the panel's heading. */
async function recheck(rig: TemplateRig, purpose: string, words: string) {
  const run = await rig.click(`core:s:recheck:logs:${purpose}`);
  ok(run);
  assert.deepEqual(textOf(lastMessage(run)).split("\n").filter(line => line.startsWith("> ")), [`> ${words}`]);
  return run;
}

test("Post them now and Recheck send the same stopped entries in the presses themselves", options, async () => {
  const id = snowflake(), at = Date.now(), results: unknown[] = [];
  for (const surface of ["panel", "page"]) {
    const rig = await rigWith();
    try {
      setModule(rig, "logs", { logChannel: LOG, messagesChannel: A });
      ok(await message(rig, "The team is ready.", { id, at }));
      ok(await deleted(rig, [id]));
      ok(await audit(rig, { action: "channelCreate", target: B, changes: [{ key: "name", new: "announcements" }] }));
      rig.refusals.set("send", NO_PERMISSION);
      for (let i = 0; i < 3; i++) { armFlush(rig); await flushRun(rig); }
      assert.deepEqual(rig.query("select purpose, failures from core_problems order by purpose"), [{ purpose: "log", failures: 3 }, { purpose: "log-messages", failures: 3 }]);
      rig.refusals.delete("send");
      if (surface === "page") {
        const run = await act(rig, "post", { action: "now" });
        done(run, PAGE.posted(2));
        results.push(posts(run));
      } else {
        const messages = await recheck(rig, "log-messages", WORDS.recheck.posted(1, 1));
        assert.deepEqual(posts(messages).map(args => args[0]), [A]);
        const server = await recheck(rig, "log", WORDS.recheck.posted(1, 0));
        assert.deepEqual(posts(server).map(args => args[0]), [LOG]);
        results.push([...posts(messages), ...posts(server)]);
      }
      assert.equal(bufferRows(rig), 0);
      assert.deepEqual(rig.query("select * from core_problems"), []);
    } finally { rig.close(); }
  }
  assert.deepEqual(results[1], results[0]);
});

for (const [what, count, error, words, left] of [
  ["posts every waiting entry", 2, null, WORDS.recheck.posted(2, 0), 0],
  ["keeps the entries when Discord is busy", 2, BUSY, WORDS.recheck.busy, 2],
  ["drops entries Discord calls invalid", 2, "invalid message: too many embeds", WORDS.recheck.dropped, 0],
  ["clears the stop when nothing is waiting", 0, null, WORDS.recheck.none, 0],
] as const) test(`Recheck ${what} and shows the result in /settings`, options, async () => {
  const rig = await rigWith();
  try {
    await queue(rig, count);
    stop(rig, "log", LOG);
    if (error) rig.refuse.set(LOG, error);
    const run = await recheck(rig, "log", words);
    assert.equal(embeds(sentTo(run, LOG)).length, count);
    assert.equal(bufferRows(rig), left);
    assert.deepEqual(rig.query("select purpose from core_problems"), []);
  } finally { rig.close(); }
});

for (const [what, purpose, channel, words] of [
  ["counts the entries still waiting on another channel", "log", LOG, WORDS.recheck.posted(1, 2)],
  ["reports that its channel still refuses even when another posts", "log-messages", A, WORDS.recheck.still],
] as const) test(`Recheck ${what}`, options, async () => {
  const rig = await rigWith();
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A });
    await queue(rig, 2);
    ok(await audit(rig, { action: "channelCreate", target: B, changes: [{ key: "name", new: "announcements" }] }));
    stop(rig, purpose, channel);
    rig.refuse.set(A, NO_PERMISSION);
    const run = await recheck(rig, purpose, words);
    assert.deepEqual(run.actions.filter(action => action.type === "send").map(action => action.channel), [LOG]);
    assert.equal(bufferRows(rig), 2);
    assert.deepEqual(rig.query("select purpose, kind from core_problems"), [{ purpose: "log-messages", kind: "no_permission" }]);
  } finally { rig.close(); }
});

test("Recheck for an unknown purpose or without a server log leaves the waiting entries alone", options, async () => {
  const rig = await rigWith();
  try {
    await queue(rig, 2);
    const before = stateOf(rig).buffer;
    assert.equal(before.length, 2);
    for (const purpose of ["unrelated", "log"]) {
      if (purpose === "log") setModule(rig, "logs", { logChannel: null });
      stop(rig, purpose, LOG);
      const run = await recheck(rig, purpose, "Cleared. The bot tries again now.");
      assert.deepEqual(posts(run), []);
      assert.deepEqual(stateOf(rig).buffer, before);
      assert.deepEqual(rig.query("select purpose from core_problems"), []);
    }
  } finally { rig.close(); }
});

test("test entries clear every purpose's stop and send one embed to the server log and every on group's own channel", options, async () => {
  const rig = await rigWith();
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A, joinsChannel: B, rolesChannel: C, serverChannel: D });
    const channels = [LOG, A, B, C, D];
    PURPOSES.forEach((purpose, i) => stop(rig, purpose, channels[i]!));
    const run = await testPress(rig);
    done(run, PAGE.testSent(5));
    assert.deepEqual(posts(run).map(args => args[0]), channels);
    for (const channel of channels) {
      const sent = sentTo(run, channel);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.embeds?.length, 1);
      assert.equal(sent[0]!.embeds![0]!.title, WORDS.test);
      assert.ok(sent[0]!.embeds![0]!.description?.includes(`<@${IDS.ada}>`));
    }
    assert.deepEqual(rig.query("select * from core_problems"), []);
    // A refusal kept after some sends proves which purpose each target actually used.
    for (const [i, channel] of channels.entries()) {
      rig.refuse.set(channel, NO_PERMISSION);
      const partial = await testPress(rig);
      done(partial, PAGE.testSome(4, 5, PAGE.why("no_permission", PURPOSES[i]!)));
      assert.deepEqual(rig.query("select purpose, channel_id, failures from core_problems"), [{ purpose: PURPOSES[i], channel_id: channel, failures: 1 }]);
      rig.refuse.delete(channel);
      done(await testPress(rig), PAGE.testSent(5));
    }
  } finally { rig.close(); }
});

test("two on groups sharing a channel get one test entry; an off group gets none", options, async () => {
  const rig = await rigWith();
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A, rolesChannel: A, joinsChannel: B, serverChannel: C, logJoins: "off", logServer: false });
    const run = await testPress(rig);
    done(run, PAGE.testSent(2));
    assert.deepEqual(posts(run).map(args => args[0]), [LOG, A]);
    const description = embeds(sentTo(run, A))[0]!.description!;
    assert.ok(description.includes(WORDS.group.messages));
    assert.ok(description.includes(WORDS.group.roles));
    assert.equal(embeds(sentTo(run, LOG))[0]!.description, WORDS.testLine(`<@${IDS.ada}>`, WORDS.ownChannels));
    setModule(rig, "logs", { logChannel: LOG, logDeletes: false, logEdits: false, logJoins: "off", logRoles: false, logServer: false });
    const off = await testPress(rig);
    done(off, PAGE.testSent(1));
    assert.deepEqual(posts(off).map(args => args[0]), [LOG]);
    assert.equal(embeds(sentTo(off, LOG))[0]!.description, WORDS.testLine(`<@${IDS.ada}>`, WORDS.allOff));
  } finally { rig.close(); }
});

test("a single test uses the one-channel words and a channel shared with the server log gets one embed", options, async () => {
  const rig = await rigWith();
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: LOG });
    const run = await testPress(rig);
    done(run, PAGE.testSent(1));
    assert.equal(embeds(sentTo(run, LOG)).length, 1);
    assert.equal(embeds(sentTo(run, LOG))[0]!.description, WORDS.testLine(`<@${IDS.ada}>`, WORDS.gets(GROUPS.map(group => WORDS.group[group]))));
  } finally { rig.close(); }
});

test("a test refusal gives PAGE.why when none send and testSome when the other channel sends", options, async () => {
  const rig = await rigWith();
  try {
    for (const [error, problem] of [
      ["The bot isn't added to channel", "not_added"], [NO_PERMISSION, "no_permission"], ["Missing Access (50001)", "no_access"],
      ["Unknown Channel (10003)", "gone"], ["Discord said something unusual (code 99999)", "other"],
    ] as const) {
      rig.refuse.set(LOG, error);
      const before = stateOf(rig);
      refused(await testPress(rig), PAGE.why(problem, "log"));
      assert.deepEqual(stateOf(rig), before);
      setModule(rig, "logs", { logChannel: LOG, messagesChannel: A });
      done(await testPress(rig), PAGE.testSome(1, 2, PAGE.why(problem, "log")));
      const overview = await read(rig);
      assert.deepEqual(overview.problems, [{ text: PAGE.problem(problem, "log"), steps: PAGE.steps(problem), channel: LOG }]);
      assert.equal(overview.problems_hint, PAGE.problemsHint.test);
      rig.refuse.delete(LOG);
      done(await testPress(rig), PAGE.testSent(2));
      setModule(rig, "logs", { logChannel: LOG });
    }
  } finally { rig.close(); }
});

test("when nothing posts a refusal or busy Discord rolls back problems, buffered rows, timers and alarms", options, async () => {
  for (const action of ["now", "test"]) for (const error of [NO_PERMISSION, BUSY]) {
    const rig = await rigWith();
    try {
      await queue(rig, 2);
      stop(rig, "log", LOG);
      rig.refuse.set(LOG, error);
      const before = stateOf(rig);
      refused(await act(rig, "post", { action }), error === BUSY ? PAGE.refusal.busy : PAGE.why("no_permission", "log"));
      assert.deepEqual(stateOf(rig), before, `${action}: ${error}`);
    } finally { rig.close(); }
  }
});

test("Post them now reports partial sends and remaining rows, and tests report partial sends when Discord becomes busy", options, async () => {
  const rig = await rigWith();
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A });
    await queue(rig, 2);
    ok(await audit(rig, { action: "channelCreate", target: B, changes: [{ key: "name", new: "announcements" }] }));
    rig.refuse.set(A, NO_PERMISSION);
    done(await act(rig, "post", { action: "now" }), PAGE.postedSome(1, 2, PAGE.why("no_permission", "log-messages")));
    assert.equal(bufferRows(rig), 2);
    rig.refuse.set(A, BUSY);
    done(await testPress(rig), PAGE.testSome(1, 2, PAGE.refusal.busy));
    rig.refuse.delete(A);
    done(await act(rig, "post", { action: "now" }), PAGE.posted(2));
    done(await act(rig, "post", { action: "now" }), PAGE.nothingWaiting);
  } finally { rig.close(); }
});

test("Post them now reports a bounded batch and schedules the rest, or explains when all invalid entries were dropped", options, async () => {
  const rig = await rigWith();
  try {
    await queue(rig, 51);
    done(await act(rig, "post", { action: "now" }), PAGE.postedMore(50));
    assert.equal(bufferRows(rig), 1);
    assert.equal(rig.query("select * from core_timers where module = 'logs' and kind = 'flush'").length, 1);
    rig.refuse.set(LOG, "invalid message: embeds have too many characters");
    done(await act(rig, "post", { action: "now" }), PAGE.droppedAll);
    assert.equal(bufferRows(rig), 0);
    assert.deepEqual(rig.query("select * from core_problems"), []);
  } finally { rig.close(); }
});

test("a channel that belongs to another server is refused in the page's words and nothing is saved", options, async () => {
  const rig = await rigWith();
  try {
    for (const args of [
      { action: "save", group: "log", logs_logChannel: F },
      { action: "save", group: "messages", post: "own", logs_messagesChannel: F },
      { action: "save", group: "messages", post: "own", logs_messagesChannel: A, logs_logSkip: [F] },
    ] as Args[]) {
      const before = stateOf(rig), settings = rig.query("select guild, module, value from core_settings order by guild, module"), run = await act(rig, "settings", args);
      refused(run, args.logs_logSkip ? PAGE.refusal.channels : PAGE.refusal.channel);
      assert.ok(!run.sql.some(sql => /^(insert|update|delete).*core_settings/i.test(sql)), "nothing is written");
      assert.deepEqual(rig.query("select guild, module, value from core_settings order by guild, module"), settings);
      assert.deepEqual(stateOf(rig), before);
    }
  } finally { rig.close(); }
});

test("missing picks, already off, no log and rejected setting values use the exact refusal words and keep no writes", options, async () => {
  const rig = await rigWith();
  try {
    for (const [args, words] of [
      [{ action: "save", group: "messages", post: "own" }, PAGE.refusal.pickChannel],
      [{ action: "save", group: "log" }, PAGE.refusal.pickLog],
      [{ action: "save", group: "log", logs_logChannel: "not-a-channel" }, PAGE.refusal.channel],
      [{ action: "save", group: "messages", post: "own", logs_messagesChannel: A, logs_logSkip: ["bad"] }, PAGE.refusal.channels],
    ] as Array<[Args, string]>) {
      const before = stateOf(rig), run = await act(rig, "settings", args);
      refused(run, words);
      assert.ok(!run.sql.some(sql => /^(insert|update|delete).*core_settings/i.test(sql)), "every value is checked before any setting is written");
      assert.deepEqual(stateOf(rig), before);
    }
    done(await act(rig, "settings", { action: "off" }), PAGE.stopped);
    const before = stateOf(rig);
    refused(await act(rig, "settings", { action: "off" }), PAGE.refusal.alreadyOff);
    for (const action of ["test", "now"]) refused(await act(rig, "post", { action }), PAGE.refusal.noLog);
    assert.deepEqual(stateOf(rig), before);
    assert.equal((await read(rig)).unset_line, PAGE.unset);
  } finally { rig.close(); }
  const mod = await rigWith(["moderation", "logs"]);
  try {
    const before = stateOf(mod);
    refused(await act(mod, "settings", { action: "save", group: "messages", post: "own", logs_messagesChannel: A, logs_keepText: 2 * HOUR }), PAGE.refusal.keepModeration);
    assert.deepEqual(stateOf(mod), before);
    assert.equal((await read(mod)).keep_line, PAGE.keepModeration);
    const settings = settingsRow(mod);
    done(await act(mod, "settings", { action: "save", group: "messages", post: "own", logs_messagesChannel: A, logs_keepText: SETTINGS.keepText.default }), PAGE.saved("messages", true));
    assert.deepEqual(settingsRow(mod), { ...settings, messagesChannel: A });
  } finally { mod.close(); }
});

test("bad actions and setting values are rejected by the schema and refused by the handlers", options, async () => {
  const rig = await rigWith();
  try {
    const tries: Array<["settings" | "post", Args, string?]> = [
      ["settings", { action: "bad" }], ["settings", { action: "switch", key: "bad", on: true }],
      ["settings", { action: "save", group: "bad" }], ["settings", { action: "save", group: "messages", post: "bad" }],
      ["settings", { action: "switch", key: "logDeletes", on: "yes" }], ["post", { action: "bad" }],
      ["settings", { action: "save", group: "joins", post: "log", logJoins: "bad" }],
      ["settings", { action: "save", group: "messages", post: "log", logs_keepText: 1000 }, PAGE.refusal.keep("1 hour", "3 days")],
    ];
    const before = stateOf(rig);
    for (const [method, args] of tries) {
      const run = await act(rig, method, args);
      assert.equal(run.outcome.reason, "request");
      assert.deepEqual([run.sql, run.calls, run.actions], [[], [], []]);
    }
    // Reach the handler's defensive checks without changing its code. Live calls keep the closed input schema.
    const version = rig.version, ui = version.manifest.ui!;
    const defend = async (method: "settings" | "post", args: Args, words = PAGE.refusal.reload) => {
      const name = `logs_${method}`;
      const properties = Object.fromEntries(Object.entries(args).map(([key, value]) => {
        const type = typeof value === "boolean" ? "boolean" : typeof value === "number" ? "integer" : "string";
        return [key, { type }] as const;
      }));
      rig.version = { ...version, manifest: { ...version.manifest, ui: { ...ui, methods: { ...ui.methods, [name]: { ...ui.methods[name]!, input: { type: "object", properties } } } } } };
      refused(await act(rig, method, args), words);
    };
    try {
      for (const [method, args, words] of tries) await defend(method, args, words);
      for (const args of [{ action: "switch", key: "logDeletes" }, { action: "save" }, { action: "save", group: "messages" }, { action: "save", group: "joins" }]) await defend("settings", args);
    } finally { rig.version = version; }
    assert.deepEqual(stateOf(rig), before);
  } finally { rig.close(); }
});

test("Send a test entry waits a minute per server: a second press, anyone's, says when and posts nothing", options, async () => {
  const rig = await rigWith();
  try {
    done(await act(rig, "post", { action: "test" }), PAGE.testSent(1));
    for (const who of ["owner", "manager"] as const) {
      const before = stateOf(rig), run = await act(rig, "post", { action: "test" }, who);
      ok(run);
      const words = (run.outcome.result as { done: string }).done, seconds = Number(/in (\d+) seconds?\.$/.exec(words)?.[1]);
      assert.ok(seconds >= 1 && seconds <= 60, words);
      assert.deepEqual(run.outcome.result, { done: PAGE.testWait(seconds) });
      assert.deepEqual(calls(run, "send"), [], `${who}: nothing posts`);
      assert.deepEqual(stateOf(rig), before);
    }
    endTestCooldown(rig);
    done(await act(rig, "post", { action: "test" }), PAGE.testSent(1));
  } finally { rig.close(); }
});

test("a test that posts nothing starts no cooldown, so after a fix it can be sent at once", options, async () => {
  const rig = await rigWith();
  try {
    rig.refuse.set(LOG, NO_PERMISSION);
    refused(await act(rig, "post", { action: "test" }), PAGE.why("no_permission", "log"));
    rig.refuse.delete(LOG);
    done(await act(rig, "post", { action: "test" }), PAGE.testSent(1));
  } finally { rig.close(); }
});

test("all returned refusals, done words and notice lines are short complete sentences with no Discord mentions or bare ids", options, async () => {
  const rig = await rigWith();
  try {
    setModule(rig, "logs", { logChannel: LOG, messagesChannel: A });
    await queue(rig);
    rig.refuse.set(A, NO_PERMISSION);
    await flushRun(rig);
    rig.exec("update logs_buffer set at = ?", Date.now() - 20 * 60_000);
    const overview = await read(rig);
    assert.equal(overview.waiting_line, PAGE.waiting(1, "20 minutes ago"));
    assert.deepEqual(overview.problems, [{ text: PAGE.problem("no_permission", "log-messages"), steps: PAGE.steps("no_permission"), channel: A }]);
    assert.equal(overview.problems_hint, PAGE.problemsHint.waiting);
  } finally { rig.close(); }
  // Samples are exempt: Message previews deliberately carry Discord's own markup.
  for (const expected of [
    ...Object.values(PAGE.refusal).filter((value): value is string => typeof value === "string"),
    PAGE.refusal.keep("1 hour", "3 days"), PAGE.joinsOn("new", true), PAGE.joinsOn("all", true), PAGE.joinsOn("new", false),
    ...(["new", "all"] as const).flatMap(choice => [true, false, null].map(own => PAGE.joinsSaved(choice, own, true))),
    PAGE.joinsSaved("new", null, false), PAGE.off(PAGE.switched.logJoins!),
    PAGE.unset, PAGE.unsetOwn, PAGE.keepModeration, PAGE.waiting(1, "20 minutes ago"), PAGE.problem("no_permission", "log-messages"),
    PAGE.problemsHint.waiting, PAGE.problemsHint.test,
    ...["not_added", "no_permission", "no_access", "gone", "other"].flatMap(kind => [PAGE.why(kind, "log"), PAGE.problem(kind, "log"), PAGE.steps(kind)]),
    PAGE.logStarted, PAGE.logMoved, PAGE.stopped, PAGE.nothing, PAGE.savedOff, PAGE.nothingWaiting, PAGE.droppedAll,
    PAGE.posted(2), PAGE.postedMore(50), PAGE.postedSome(1, 2, PAGE.why("no_permission", "log-messages")),
    PAGE.testSent(1), PAGE.testSent(2), PAGE.testSome(1, 2, PAGE.refusal.busy),
    ...GROUPS.flatMap(group => [PAGE.saved(group, true), PAGE.saved(group, false)]),
    ...toggles.flatMap(key => {
      const what = PAGE.switched[key]!;
      return [PAGE.on(what, true), PAGE.on(what, false), PAGE.off(what)];
    }),
  ]) assert.ok(pageWords.has(expected), `a handler returned: ${expected}`);
  for (const words of pageWords) {
    assert.ok(words.length <= 200, `${words.length}: ${words}`);
    assert.match(words, /\.$/);
    assert.doesNotMatch(words, /<@|<#|<t:|<\/|<a?:|\*|`|__|~~|\|\||\[[^\]]*\]\(|\d{15,}/);
    assert.ok(words.slice(0, -1).split(/[.!?]/).every(sentence => /\p{L}/u.test(sentence)), words);
  }
});

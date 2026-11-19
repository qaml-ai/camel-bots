// Counting's methods against /count restore and the settings panel on twin rigs, plus every refusal's words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import type { ChannelInfo, JsonSchema } from "../src/types.ts";
import { IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
const options = { skip, timeout: 180_000 };
const GUILD = IDS.guildA, STAMP = 1_600_000_000_000;
const words: string[] = [];
const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}\n${run.logs.join("\n")}`);

// TemplateRig's recording host has no channel inventory. Give it this server's channels; its own guild permission
// calculation is unchanged, and rig.inServer supplies the caller's View/Send permissions when a test changes them.
const host = RecordingDiscordHost.prototype;
const realPermissions = host.memberPermissions, realChannels = host.listChannels;
host.memberPermissions = function (guild, user, _channel) { return realPermissions.call(this, guild, user, null); };
host.listChannels = async function (guild) {
  return [IDS.general, IDS.levels, IDS.lounge].map((id, position) => ({
    id, guild, name: id === IDS.general ? "counting" : "next-counting", type: id === IDS.lounge ? "voice" : "text",
    topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [],
  } as ChannelInfo));
};
test.after(() => { host.memberPermissions = realPermissions; host.listChannels = realChannels; pool.close(); });

const RULE_WORDS = {
  turns: ["Turns are off. Members may count twice in a row.", "Turns are on."],
  resets: ["Wrong numbers are ignored. The count stays.", "A wrong number starts again from 1."],
  saves: ["Saves are off.", "Saves are on."],
  react: ["Reactions to right numbers are off. Records, ties, mistakes and earned saves still get one.", "Reactions to right numbers are on."],
};
const REFUSALS = {
  saves: "Saves only work when a wrong number starts again. Turn that on first.",
  channel: "You can't send messages in that channel, so you can't make the bot count there.",
  permissions: "Couldn't check your permissions there. Try again.",
  same: "Counting is already in that channel.",
  invalid: "Pick a text channel in this server.",
  noChannel: "Pick a counting channel first.",
  range: "Give a number from 0 to 10,000,000.",
  reload: "That choice no longer fits. Reload the page and try again.",
};

function plainSentence(text: string) {
  assert.ok(text.trim(), "no words");
  assert.doesNotMatch(text, /<@|<#|<t:|<\/|\d{15,}|\*\*|ECONNRESET|Discord refused/);
  assert.match(text, /[.!?]$/, "a complete sentence");
  assert.ok(text.split(/(?<=[.!?])\s+/).every(sentence => /[\p{L}\p{N}]/u.test(sentence)), "no empty sentence");
}
function done(rig: TemplateRig, short: string, run: Run, expected: string) {
  ok(run);
  assert.deepEqual(run.outcome.result, { done: expected });
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.methods[`counting_${short}`]!.output!, run.outcome.result), null);
  words.push(expected);
}
function refused(run: Run, expected: string) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", expected]);
  assert.deepEqual(run.actions, []);
  assert.deepEqual(run.logs.filter(line => /^error:|\b[A-Z][a-zA-Z]*Error\b|\n\s+at /.test(line)), []);
  assert.ok(expected.length <= 200);
  words.push(run.outcome.error!);
}
const settings = (rig: TemplateRig) => JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'counting'", GUILD)[0]?.value ?? "{}");
const channels = (rig: TemplateRig) => rig.query<Record<string, string | number>>("select * from counting_channels where guild_id = ? order by channel_id", GUILD);
const members = (rig: TemplateRig) => rig.query("select * from counting_members where guild_id = ? order by user_id", GUILD);
const state = (rig: TemplateRig) => ({ settings: settings(rig), channels: channels(rig), members: members(rig),
  problems: rig.query("select * from core_problems order by guild, module, purpose"), timers: rig.query("select * from core_timers order by module, kind, key") });
const sends = (run: Run) => run.actions.flatMap(action => action.type === "send" ? [{ channel: action.channel, message: action.message }] : []);
const method = (rig: TemplateRig, name: string, args: Record<string, unknown>) => rig.pageAs("owner", "method", `counting_${name}`, args);

async function start(withChannel = true) {
  const rig = await TemplateRig.start(["counting"], pool);
  const panel = await rig.command("settings");
  ok(panel);
  const messageId = rig.lastMessageId(panel);
  if (withChannel) ok(await rig.click("core:s:set:counting:channel", { messageId, values: [IDS.general] }));
  return { rig, messageId };
}
async function seed(rig: TemplateRig) {
  for (const [number, user] of [[1, { id: IDS.ada, name: "Ada" }], [2, { id: IDS.bo, name: "Bo" }], [3, { id: IDS.cy, name: "Cy" }]] as const) ok(await rig.message(String(number), { user }));
  rig.exec("update counting_channels set current = 2, best = 5, best_at = ?, last_at = ?, saves = 2, runs = 3, beaten = 0, looked_at = ? where guild_id = ?", STAMP, STAMP, STAMP, GUILD);
}

test("Set the count matches /count restore for zero, below the best, a new best and the maximum: the whole row and leaderboard", options, async () => {
  for (const number of [0, 2, 1234, 10_000_000]) {
    const card = await start(), page = await start();
    try {
      await seed(card.rig); await seed(page.rig);
      const before = members(page.rig), began = Date.now();
      const command = await card.rig.command("count restore", { number });
      ok(command);
      const called = await method(page.rig, "set", { number });
      const ended = Date.now();
      done(page.rig, "set", called, `The count is at ${number.toLocaleString("en-US")}. The next number is ${(number + 1).toLocaleString("en-US")}.`);
      assert.equal(textOf(lastMessage(command)), `<#${IDS.general}> is at ${number.toLocaleString("en-US")} now. The next number is ${(number + 1).toLocaleString("en-US")}.`);
      const rows = [card.rig, page.rig].map(rig => channels(rig)[0]!);
      for (const row of rows) {
        assert.deepEqual([row.current, row.best, row.saves, row.runs, row.last_user_id, row.last_name, row.last_message_id, row.guard_id, row.beaten], [number, Math.max(5, number), 2, 3, "", "", "", "", number >= 5 ? 1 : 0]);
        assert.ok(Number(row.last_at) >= began && Number(row.last_at) <= ended);
        if (number > 5) assert.ok(Number(row.best_at) >= began && Number(row.best_at) <= ended);
        else assert.equal(row.best_at, STAMP, "an older record keeps its time");
      }
      const steady = (row: Record<string, string | number>) => ({ ...row, last_at: "now", best_at: row.best_at === STAMP ? STAMP : "now" });
      assert.deepEqual(steady(rows[1]!), steady(rows[0]!), "same complete row apart from the two real event times");
      assert.deepEqual(members(page.rig), before);
      assert.deepEqual(members(page.rig), members(card.rig));
      assert.deepEqual(called.actions, []);
    } finally { card.rig.close(); page.rig.close(); }
  }
});

test("starting and moving counting match the channel picker: the same intro and rows, including returning to an existing count", options, async () => {
  const card = await start(false), page = await start(false);
  try {
    for (const channel of [IDS.general, IDS.levels, IDS.general]) {
      const picked = await card.rig.click("core:s:set:counting:channel", { messageId: card.messageId, values: [channel] });
      ok(picked);
      const called = await method(page.rig, "channel", { counting_channel: channel });
      done(page.rig, "channel", called, "Counting is on. The bot posted how it works in the channel.");
      assert.equal(sends(called).length, 1);
      assert.deepEqual(sends(called), sends(picked), "the intro is the settings hook's own message");
      assert.deepEqual(state(page.rig), state(card.rig));
      const expected = channel === IDS.general && channels(page.rig).length === 2 ? 43 : 1;
      assert.match(textOf(sends(called)[0]!.message), new RegExp(`The next number is \\*\\*${expected}\\*\\*\\.`));
      if (channels(page.rig).length === 1) for (const rig of [card.rig, page.rig]) {
        rig.exec("update counting_channels set current = 42, best = 42, best_at = ? where guild_id = ? and channel_id = ?", STAMP, GUILD, IDS.general);
        rig.exec("insert into counting_members (guild_id, user_id, name, counts) values (?, ?, 'Ada', 42)", GUILD, IDS.ada);
      }
    }
  } finally { card.rig.close(); page.rig.close(); }
});

test("all four rule switches match /settings in both directions, and leave the existing intro alone", options, async () => {
  const card = await start(), page = await start();
  try {
    const before = channels(page.rig);
    for (const rule of ["turns", "resets", "saves", "react"] as const) for (const on of [false, true]) {
      const key = rule === "turns" ? "twice" : rule === "resets" ? "onMistake" : rule;
      const picked = await card.rig.click(`core:s:${rule === "resets" ? "set" : "flip"}:counting:${key}`, {
        messageId: card.messageId, ...(rule === "resets" ? { values: [on ? "reset" : "ignore"] } : {}),
      });
      ok(picked);
      const called = await method(page.rig, "rule", { rule, on });
      done(page.rig, "rule", called, RULE_WORDS[rule][on ? 1 : 0]!);
      assert.deepEqual(settings(page.rig), settings(card.rig));
      assert.equal(settings(page.rig)[key], rule === "turns" ? !on : rule === "resets" ? on ? "reset" : "ignore" : on);
      assert.deepEqual(channels(page.rig), before);
      assert.deepEqual([called.actions, sends(picked)], [[], []], "no new or edited intro from a rule change");
      assert.deepEqual(picked.calls.filter(call => call.method === "edit").map(call => call.args[1]), [card.messageId], "only the settings panel is redrawn");
    }
  } finally { card.rig.close(); page.rig.close(); }
});

test("Turn counting off matches clearing the picker, keeps all counts, and stops counting messages", options, async () => {
  for (const args of [{ off: true }, { counting_channel: "" }]) {
    const card = await start(), page = await start();
    try {
      await seed(card.rig); await seed(page.rig);
      const before = { channels: channels(page.rig), members: members(page.rig) };
      ok(await card.rig.click("core:s:set:counting:channel", { messageId: card.messageId, values: [] }));
      const called = await method(page.rig, "channel", args);
      done(page.rig, "channel", called, "Counting is off.");
      assert.equal(settings(page.rig).channel, null);
      assert.deepEqual(state(page.rig), state(card.rig));
      const ignored = await page.rig.message("3");
      ok(ignored);
      assert.deepEqual(ignored.calls, []);
      assert.deepEqual({ channels: channels(page.rig), members: members(page.rig) }, before);
      assert.deepEqual(called.actions, []);
    } finally { card.rig.close(); page.rig.close(); }
  }
});

test("each reachable method refusal has its exact words and leaves settings, counts, members, problems and timers alone", options, async () => {
  const { rig } = await start();
  try {
    const attempt = async (name: string, args: Record<string, unknown>, expected: string, as: "owner" | "manager" = "owner") => {
      const before = state(rig);
      refused(await rig.pageAs(as, "method", `counting_${name}`, args), expected);
      assert.deepEqual(state(rig), before, `${name}: nothing saved`);
    };
    await attempt("channel", { counting_channel: IDS.general }, REFUSALS.same);
    for (const channel of ["abc", "123", "1".repeat(16), "1".repeat(21), `<#${IDS.general}>`]) await attempt("channel", { counting_channel: channel }, REFUSALS.invalid);
    await attempt("channel", {}, REFUSALS.invalid);
    await attempt("channel", { off: true, counting_channel: IDS.levels }, REFUSALS.reload);
    rig.refusals.set(`memberPermissions:${IDS.levels}`, `Missing Access <#${IDS.levels}>`);
    await attempt("channel", { counting_channel: IDS.levels }, REFUSALS.permissions);
    rig.refusals.clear();
    for (const held of [["manageServer", "view"], ["manageServer", "send"], ["manageServer"]] as const) {
      rig.inServer.set(`${GUILD}:${IDS.bo}`, held);
      await attempt("channel", { counting_channel: IDS.levels }, REFUSALS.channel, "manager");
    }
    done(rig, "rule", await method(rig, "rule", { rule: "resets", on: false }), RULE_WORDS.resets[0]);
    await attempt("rule", { rule: "saves", on: true }, REFUSALS.saves);
    // Turning saves off is still allowed while wrong numbers are ignored.
    done(rig, "rule", await method(rig, "rule", { rule: "saves", on: false }), RULE_WORDS.saves[0]);
    done(rig, "channel", await method(rig, "channel", { off: true }), "Counting is off.");
    await attempt("set", { number: 1 }, REFUSALS.noChannel);
  } finally { rig.close(); }
});

test("bad rule arguments, out-of-range counts and the old channel argument are stopped by the input schemas before any bot code", options, async () => {
  const { rig } = await start();
  try {
    const before = state(rig);
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["set", { number: -1 }, "$.number: use at least 0"], ["set", { number: 10_000_001 }, "$.number: use at most 10000000"],
      ["set", { number: 1.5 }, "$.number: expected a finite integer"], ["set", { number: "2" }, "$.number: expected a finite integer"],
      ["set", {}, "$.number: required"], ["rule", { rule: "wrong", on: true }, "$.rule: choose one of the declared values"],
      ["rule", { rule: "saves", on: "true" }, "$.on: expected a boolean"], ["rule", { rule: "react" }, "$.on: required"],
      ["rule", { on: true }, "$.rule: required"], ["channel", { off: false }, "$.off: choose one of the declared values"],
      ["channel", { counting_channel: 123 }, "$.counting_channel: expected text"],
      ["channel", { channel: IDS.levels }, "$.channel: no such field"],
    ];
    for (const [short, args, error] of cases) {
      const run = await method(rig, short, args);
      assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "request", `The method's args: ${error}`]);
      assert.deepEqual([run.calls, run.sql, run.actions], [[], [], []]);
    }
    assert.deepEqual(state(rig), before);
  } finally { rig.close(); }
});

test("the handlers also refuse invalid counts and rule arguments in page words if the input gate is bypassed", options, async () => {
  const { rig } = await start();
  try {
    const before = state(rig);
    // Only the rig's host-side schema is relaxed. The bundled handler is unchanged; the previous test checks the
    // actual public schemas. This reaches its defensive refusals, which normal page calls cannot reach.
    for (const [short, args, expected] of [
      ["set", { number: -1 }, REFUSALS.range], ["set", { number: 10_000_001 }, REFUSALS.range],
      ["set", { number: 1.5 }, REFUSALS.range], ["set", { number: "2" }, REFUSALS.range], ["set", {}, REFUSALS.range],
      ["rule", { rule: "wrong", on: true }, REFUSALS.reload], ["rule", { rule: "saves", on: "true" }, REFUSALS.reload],
      ["rule", {}, REFUSALS.reload], ["channel", { off: false }, REFUSALS.reload],
    ] as Array<[string, Record<string, unknown>, string]>) {
      const spec = rig.version.manifest.ui!.methods[`counting_${short}`]!, input = spec.input;
      spec.input = { type: "object", properties: Object.fromEntries(Object.entries(args).map(([key, value]) => [key, { type: typeof value } as JsonSchema])), additionalProperties: false };
      try { refused(await method(rig, short, args), expected); } finally { spec.input = input; }
      assert.deepEqual(state(rig), before);
    }
  } finally { rig.close(); }
});

test("a failed or busy intro reports what happened in page words, and keeps the channel as /settings does", options, async () => {
  for (const [error, expected, retry] of [
    [`Missing Permissions <#${IDS.general}> <@${IDS.bo}>`, "Counting is on, but the bot couldn't post how it works. Check the channel's permissions and Counting's settings in Discord.", false],
    [`Discord rate limited this request <t:123:R> ${IDS.general}`, "Counting is on. The bot will try posting how it works again shortly.", true],
  ] as const) {
    const { rig } = await start(false);
    try {
      rig.refuse.set(IDS.general, error);
      const run = await method(rig, "channel", { counting_channel: IDS.general });
      done(rig, "channel", run, expected);
      assert.deepEqual(sends(run), []);
      assert.equal(settings(rig).channel, IDS.general);
      assert.equal(channels(rig)[0]?.current, 0);
      assert.equal(rig.query("select * from core_timers where module = 'counting' and kind = 'intro'").length, retry ? 1 : 0);
    } finally { rig.close(); }
  }
});

test("every method answer and refusal reached above is a nonempty sentence with no Discord markup or bare ID", options, () => {
  for (const expected of [...Object.values(REFUSALS), ...Object.values(RULE_WORDS).flat(), "Counting is off.", "Counting is on. The bot posted how it works in the channel."]) {
    assert.ok(words.includes(expected), `never reached: ${expected}`);
  }
  for (const text of words) plainSentence(text);
});
